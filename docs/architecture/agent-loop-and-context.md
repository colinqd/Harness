# Agent 主循环与上下文

> 对应代码：`packages/core/src/agent/agent.ts`、`packages/core/src/context/manager.ts`。

## 1. 状态机

一次 `runTurn` 是一个显式状态机，不做递归、不依赖事件循环的隐式调度。

```mermaid
stateDiagram-v2
  [*] --> RecordUser
  RecordUser --> FitContext
  FitContext --> CallProvider
  CallProvider --> RecordAssistant
  RecordAssistant --> HasToolCalls
  HasToolCalls --> Finish: 否
  HasToolCalls --> Authorize: 是
  Authorize --> ExecuteTool: allow / 审批通过
  Authorize --> RecordToolResult: deny / 审批拒绝
  ExecuteTool --> RecordToolResult
  RecordToolResult --> CheckBudget
  CheckBudget --> FitContext: steps < maxSteps 且未中断
  CheckBudget --> MaxSteps: steps >= maxSteps
  FitContext --> Aborted: signal.aborted
  CallProvider --> Aborted: AbortError
  CallProvider --> Error: provider 异常
  Finish --> [*]
  MaxSteps --> [*]
  Aborted --> [*]
  Error --> [*]
```

终止原因（`TurnEndReason`）：

| 值 | 触发条件 | CLI 退出码 |
| --- | --- | --- |
| `completed` | 模型返回无 tool_call 的消息 | 0 |
| `max_steps` | 达到 `maxSteps`（默认 24） | 1 |
| `length` | provider 报告输出被截断 | 1 |
| `aborted` | `AbortSignal` 触发（Ctrl+C） | 1 |
| `error` | provider 抛错，已写 `error` 事件 | 1 |

## 2. 消息模型

```ts
type Role = "system" | "user" | "assistant" | "tool";

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown };

type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: ContentBlock[] }
  | { role: "tool"; toolCallId: string; name: string; content: string; isError?: boolean };
```

约束：

- 一个 assistant 消息可以同时包含文本和多个 tool_call；工具结果必须逐个对应 `id`。
- 工具结果作为独立的 `role: "tool"` 消息，保持 OpenAI 的配对顺序；不把结果塞回 assistant 内容。
- 日志里不存 system prompt，只存用户/助手/工具。system prompt 属于运行时配置，这样换提示词不会污染历史。
- `tool_call.input` 保持为解析后的对象；适配器负责序列化（OpenAI 要求 arguments 是 JSON 字符串）。

## 3. 一次循环的伪代码

```ts
async runTurn(input, { signal }) {
  session.append({ type: "user_message", text: input });

  for (let step = 0; step < config.maxSteps; step++) {
    if (signal?.aborted) return finish("aborted");

    const fit = context.fit(session.messages());
    if (fit.droppedMessages > lastDropped) {
      session.append({ type: "compaction", ...fit });
    }

    const completion = await provider.complete({
      system: fit.summary ? config.systemPrompt + "\n[context] " + fit.summary : config.systemPrompt,
      messages: fit.messages,
      tools: registry.specs(),
      signal,
    });
    session.append({ type: "assistant_message", blocks: completion.message.content, usage: completion.usage });

    const calls = completion.message.content.filter(isToolCall);
    if (calls.length === 0) return finish("completed");

    for (const call of calls) {
      const permission = await permissions.authorize({ tool, input: call.input, callId: call.id });
      session.append({ type: "permission", ...permission });
      if (!permission.allowed) {
        session.append({ type: "tool_result", ok: false, content: "permission denied: ..." });
        continue;
      }
      const result = await registry.execute(call.name, call.input, ctx, call.id);
      session.append({ type: "tool_result", ok: !result.isError, content: result.content });
    }
  }
  return finish("max_steps");
}
```

注意：**每一轮都从日志重新投影消息**，而不是维护一份可变的 `messages` 数组。代价是每步多做一次 fold；收益是内存状态永远不会和磁盘真相分叉，压缩、恢复、fork 共用同一条路径。

## 4. Token 预算

M0 不引入 tokenizer。估算函数：

```ts
// 每个 CJK 字符按 1 token，ASCII 按 3.5 字符/token，另加 4 token/消息
estimateTextTokens("你好世界") // 4
estimateTextTokens("hello world") // 4
```

为什么不用 tiktoken / provider tokenizer：

- 不同模型、不同厂商的 tokenizer 不同；精确计数会把 core 绑定到某个 SDK。
- 预算是软限制，不是计费；留 20% 余量比精确更重要。
- 代价：中文长文本可能高估 10–30%，英文代码可能低估；M0 用 `tokenBudget=64000` 的保守默认值吸收误差。

配置入口：`HARNESS_TOKEN_BUDGET` 或 `loadConfig({ tokenBudget })`。最小 1000，防止误配成 0 导致每轮只剩一条消息。

## 5. 压缩策略

三层，按成本从低到高：

### 5.1 微压缩（micro-compaction）

当总量超预算时，先把**较早的工具结果**替换成一行占位符，保留最近 `keepRecentToolResults`（默认 4）条完整结果：

```
[earlier tool output elided: 48213 chars; re-run the tool if the content is still needed]
```

- 只处理超过 `elideAboveChars`（默认 240 字符）的结果，避免把小结果也打碎。
- 不删除消息，保留 tool_call 配对，provider 不会报“tool result 缺失”。
- 代价：模型可能忘记文件内容的细节；占位符明确提示“需要就重跑”，把决定权交还模型。

### 5.2 阈值压缩（drop oldest）

仍然超预算时，从最旧的消息开始丢，直到估算值低于预算。规则：

- 不丢 system（system 不在 messages 里，由调用方传入）。
- 如果丢到某条 assistant tool_call 后，下一条是孤立的 tool 结果，一并丢掉，避免孤儿工具消息。
- 保留最近的一整轮对话（至少最后一条消息）。
- 生成 `compaction` 事件，记录丢弃条数、省略条数、压缩后估算值；摘要文本注入下一轮 system：`[context note] context compacted: N earlier messages omitted`。

### 5.3 文件系统当外部记忆

大输出不靠上下文硬扛：

- 工具结果超过 `toolOutputLimit`（默认 12000 字符）时，Registry 把**完整内容**写到
  `<workspace>/.harness/overflow/<sessionId>/<callId>.txt`。
- 模型看到的是头 70% + 尾 20% + 一行指针（相对工作区路径）。
- 模型可以用 `read` 精确重读，或用 `glob` 找到它；这比在 prompt 里塞 100KB 更可控。
- 代价：工作区出现 `.harness/` 目录（已 gitignore）；清理策略留给 M2。

### 5.4 顺序与为什么

```mermaid
flowchart LR
  A["估算 <= 预算"] -->|是| Z["原样返回"]
  A -->|否| B["微压缩：省略旧工具输出"]
  B --> C{"仍超预算?"}
  C -->|否| Z
  C -->|是| D["丢弃最旧消息，保留最近一轮"]
  D --> E{"仍超预算?"}
  E -->|否| Z
  E -->|是| F["截断最后一条消息"]
  F --> Z
```

先省略再丢弃，是因为工具输出通常占比最大、信息密度最低；先丢整轮会丢失用户意图。最后才截断单条消息，这是“预算已经不可能满足”的兜底，会在内容里留下 `[truncated]`。

## 6. 中断与续跑

- CLI 在 REPL 中把 Ctrl+C 映射为 `AbortController.abort()`；headless 由进程信号或测试注入。
- 中断检查点：每轮开始、每次 provider 调用前、每个工具调用前。bash 子进程通过 `ctx.signal` 收到 abort 并终止。
- provider 抛 `AbortError` 时，Agent 写 `turn_end(aborted)`，**不写 error 事件**（用户主动中断不是故障）。
- 已发生的工具副作用不会回滚；`tool_result` 事件在工具返回后才写。如果进程在工具执行中崩溃，恢复后会看到“有 tool_call、无 tool_result”，这是刻意保留的不确定状态；M2 的 resume 策略会把这类调用标记为 `unknown` 并要求模型重试或人工确认。
- `--resume <id>` 从日志重建完整消息，再继续同一个文件；`store.fork(id, seq)` 复制到新文件，用于“从第 N 步换一条路”。

## 7. 失败语义

| 情况 | 行为 | 是否重试 |
| --- | --- | --- |
| provider 网络/HTTP 错 | 写 `error` + `turn_end(error)`，向 CLI 抛错 | M0 不重试 |
| 模型返回未知工具 | 写 `tool_result(ok=false, "unknown tool")`，继续循环 | 模型可自行改正 |
| 工具参数不合法 | Registry 返回 `isError=true`，不执行 | 模型可修正参数 |
| 权限拒绝 | 写 `tool_result(ok=false, "permission denied")` | 模型可换方案或询问用户 |
| 工具执行抛异常 | 归一为 `isError=true`，不中断 turn | 模型可见错误 |
| 同一调用（工具名 + 参数）连续失败 3 次 | 写 `error(code=tool_failures)` + `turn_end(error)`，turn 结束 | 不重试：同一个调用同样参数再试也只是烧 token |
| 达到 maxSteps | 写 `turn_end(max_steps)`，返回已有文本 | 用户可继续发消息 |

设计原则：**模型造成的错误变成工具结果，系统造成的错误变成 error 事件**。前者模型能自我修复；后者需要人看日志。

## 8. M0 的边界

- 流式已实现：provider 的 `onDelta` 转成 `assistant_delta` 实时事件（不落盘），流结束后仍只写一条完整 `assistant_message`；断流时先补一条部分文本再写 `error`。
- 没有并行工具调用：同一 assistant 消息里的多个 tool_call 串行执行；顺序稳定，便于审计。
- 没有自动重试/降级路由：provider 失败即 turn 失败。
- 压缩不做语义摘要：只做“省略/丢弃”，不调用模型生成摘要，避免额外成本与不可复现。
