# Provider 适配器

> 对应代码：`packages/core/src/providers/`、`packages/core/src/types.ts`。

## 1. 接口

```ts
interface Provider {
  readonly id: string;
  readonly model: string;
  complete(request: CompletionRequest): Promise<CompletionResult>;
}

interface CompletionRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];       // name + description + JSON Schema
  signal?: AbortSignal;
}

interface CompletionResult {
  message: AssistantMessage;   // text / tool_call blocks
  usage?: Usage;               // input/output/cache tokens
  stopReason: "end" | "tool_calls" | "length" | "aborted";
  provider: string;
  model: string;
}
```

为什么 `complete` 而不是 `chat` / `generate`：它只承诺“一次补全”，不承诺对话状态。会话状态在 `Session` 里，provider 必须无状态，才能随时换模型、重放和测试。

## 2. M0 的两个实现

### OpenAI 兼容

- 端点：`POST {OPENAI_BASE_URL}/chat/completions`，默认 `https://api.openai.com/v1`。
- 认证：`Authorization: Bearer $OPENAI_API_KEY`。
- 工具：`tools: [{ type: "function", function: { name, description, parameters } }]`，`tool_choice: "auto"`。
- 响应：`choices[0].message.content` + `tool_calls[].function.arguments`（JSON 字符串）。
- 用量：`usage.prompt_tokens` / `completion_tokens` / `prompt_tokens_details.cached_tokens`。
- 超时：默认 120s，通过 `AbortSignal.any` 与外部 signal 合并。

适配器不依赖 OpenAI SDK，只用 `fetch`。代价是要自己处理错误体和格式差异；收益是零运行时依赖、可指向任何兼容网关（vLLM、LiteLLM、OpenRouter 等）。

### Mock

- 构造时可传脚本 `turns`，测试用它精确控制每一步。
- 没有脚本时走启发式：`say hi` → `hi`；`read <path>` / `list` / `glob ...` / `bash ...` → 对应的 tool_call；工具返回后输出摘要。没有密钥也能演示完整循环。
- 记录所有 `requests`，测试可断言 provider 实际看到的消息与工具 schema。

Mock 不是“假的 OpenAI”，它是**确定性的测试替身**；不要用它验证真实模型的推理能力。

## 3. 消息与工具格式差异

| 概念 | OpenAI chat/completions | Anthropic Messages | 备注 |
| --- | --- | --- | --- |
| system | 独立的 `role: "system"` 消息 | 顶层 `system` 字符串 | 适配器负责搬移 |
| assistant 文本 | `content: string` | `content: [{type:"text"}]` | 内部统一为 blocks |
| 工具调用 | `tool_calls[]`，arguments 是 JSON **字符串** | `content: [{type:"tool_use", input: object}]` | 需要解析/序列化 |
| 工具结果 | `role: "tool", tool_call_id` | `content: [{type:"tool_result", tool_use_id}]` | 内部统一为 role=tool |
| 停止原因 | `finish_reason: "tool_calls"` | `stop_reason: "tool_use"` | 映射到内部 StopReason |
| 流式 | SSE `data: {...}` | SSE 事件类型更多 | M1 |

M0 只实现 OpenAI。接口刻意保持 provider 中立：`Message` 不出现 `tool_call_id` 之外的厂商字段；转换逻辑集中在适配器，Agent 不知道厂商。

## 4. 流式（M1 设计，M0 未实现）

M0 的 `complete` 一次性返回，原因：

- 事件日志按完整消息落盘，流式只影响 UI 延迟；
- 工具调用必须等完整 JSON 参数才能校验，流式解析增加复杂度；
- M0 的目标是可运行骨架，不是交互体验。

M1 计划增加可选接口：

```ts
interface StreamingProvider extends Provider {
  stream(request: CompletionRequest): AsyncIterable<ProviderDelta>;
}

type ProviderDelta =
  | { type: "text_delta"; text: string }
  | { type: "tool_call_delta"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "usage"; usage: Usage }
  | { type: "done"; stopReason: StopReason };
```

约束：

- Agent 仍然只在流结束后写 `assistant_message`；实时 `assistant_delta` 只发给 UI，不落盘。
- 中断时保留已收到的文本，写一条“partial”标记（新增事件字段），避免日志里出现无法解释的半条消息。
- 工具调用参数在 `done` 后统一解析；解析失败走现有的 invalid input 路径。

## 5. 路由与降级

M0 的选择逻辑（`loadConfig` + `createProvider`）：

```mermaid
flowchart TD
  A["--provider / HARNESS_PROVIDER"] -->|openai| B{"OPENAI_API_KEY?"}
  A -->|mock| M["MockProvider"]
  A -->|未指定| C{"OPENAI_API_KEY?"}
  C -->|有| B
  C -->|无| M
  B -->|有| O["OpenAIProvider"]
  B -->|无| M2["MockProvider + stderr 警告"]
```

- 没有密钥时自动回退 mock，是为了让 `pnpm cli --headless "say hi"` 在全新机器上也能跑通；警告写到 stderr，不污染 stdout。
- 显式 `--provider openai` 但无密钥也会回退，这是 M0 的便利优先；M1 应改为报错，避免用户以为在用真实模型。
- 没有重试、没有多 provider 负载均衡、没有成本上限。M2 计划：按错误类型重试（429/5xx，指数退避）、按预算降级到更便宜模型、circuit breaker。

## 6. 成本统计

- 每次 `assistant_message` 事件记录 `usage`；`Session.usage()` 累加。
- OpenAI 的 cached tokens 映射到 `cacheReadTokens`；`cacheWriteTokens` 目前只有部分厂商支持，保留字段。
- M0 **不计算美元成本**：价格表会变，且不同网关加价不同。CLI 的 `/session` 只显示 token。
- M2 计划：`pricing.json` 可配置，按 model 匹配；成本作为事件字段写入，便于按会话/项目聚合。
- 估算 token（`estimateTokens`）只用于上下文预算，不用于计费；两者不要混。

## 7. 错误语义

| 错误 | 适配器行为 | Agent 行为 |
| --- | --- | --- |
| HTTP 4xx/5xx | 抛 `ProviderError(code="provider_http")`，含截断的响应体 | 写 `error` 事件，turn 失败 |
| 响应非 JSON | `provider_decode` | 同上 |
| 无 choices | `provider_decode` | 同上 |
| 网络/DNS | `provider_network` | 同上 |
| 超时/中断 | `provider_aborted`（AbortError 映射） | 若用户中断 → aborted；否则 error |
| 工具参数 JSON 非法 | 不抛错，返回 `{ __raw: "..." }` | Registry 的 zod 校验会报 invalid input |

为什么非法工具参数不在适配器抛错：这是模型输出问题，应该让模型看到错误并重试；抛错会让整个 turn 失败，损失已完成的步骤。

## 8. 测试

- **不访问网络**：`OpenAIProvider` 接受 `fetchImpl`，测试注入返回固定 JSON 的假 fetch。
- 断言请求体：system 消息位置、assistant tool_calls 的 arguments 序列化、tool 结果的 `tool_call_id`。
- 断言响应解析：文本、多个 tool_call、usage、stopReason。
- 断言错误：HTTP 401 → `ProviderError`。
- Mock 测试 Agent 循环，不测真实模型；评测（M5）才需要录制真实轨迹。

## 9. 已知限制

- 只支持 `/chat/completions`，不支持 Responses API / Anthropic / Gemini 原生格式。
- 不支持图片、音频、结构化输出（JSON schema response_format）。
- 不支持并发请求；一个 turn 内 provider 调用严格串行。
- 不支持 tokenizer 精确计数，上下文预算可能偏差。
- 没有重试和超时分级；120s 是全局值。
