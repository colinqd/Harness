# 会话、轨迹与恢复

> 对应代码：`packages/core/src/session/event-log.ts`、`packages/core/src/session/store.ts`。

## 1. 为什么事件溯源

会话不是“一串消息”，而是“发生过的事情”。两者的区别在出问题时才显现：

- 用户说“继续”，需要知道上一轮为什么停下（completed / max_steps / aborted）。
- 工具报错，需要知道是权限拒绝、参数错误，还是执行失败。
- 想复现一次 bug，需要知道当时模型看到的消息、用了哪个 provider、压缩丢了多少条。
- 想从中间换一条路，需要能复制前缀而不是重放副作用。

所以 M0 选择 append-only JSONL 事件日志，而不是保存可变的消息数组或 SQLite 表。消息只是事件的一个投影。

## 2. 事件模型

所有事件共享 `seq`（从 1 递增）与 `at`（ISO 8601）：

| type | 关键字段 | 用途 |
| --- | --- | --- |
| `session` | `v, id, workspace, provider, model, parentId?` | 文件头；恢复时校验 |
| `user_message` | `text` | 用户输入 |
| `assistant_message` | `blocks, usage?, provider?, model?` | 模型输出（文本 + tool_call） |
| `permission_asked` | `callId, tool, risk, target?` | 审批前记录，与决定成对 |
| `permission` | `callId, tool, decision, allowed, ruleId?, approver?, target?, reason` | 策略/审批决定 |
| `tool_result` | `callId, name, ok, content, durationMs?` | 工具结果（含错误） |
| `compaction` | `droppedMessages, elidedToolResults, estimatedTokens` | 压缩发生过的证据 |
| `turn_end` | `reason` | 终止原因 |
| `error` | `message, code?` | 系统级错误（provider 等） |

设计细节：

- `callId` 由模型/provider 生成；Mock 生成 `mock-<n>-<ts>`。它是关联 tool_call / permission / tool_result 的唯一键。
- `assistant_message` 保存完整 `blocks`，包括 tool_call 的 input。这样恢复后不需要重新解析模型文本。
- `tool_result` 的 `content` 是**已经过结果预算处理**的内容；完整大输出在 overflow 文件里。日志不应无限膨胀。
- `compaction` 不保存被丢弃的消息内容；原始消息仍在更早的事件里，压缩只是运行时的投影决策。恢复后会重新计算压缩。
- `turn_end` 是每个 turn 的边界；没有它说明进程在 turn 中崩溃。

## 3. JSONL 与文件布局

```
<workspace>/.harness/
  sessions/
    20261212-120155-52b364.jsonl
  overflow/
    <session-id>/
      call_abc.txt
```

一行一个 JSON 对象，UTF-8，`\n` 分隔。示例：

```json
{"type":"session","v":1,"id":"20261212-120155-52b364","workspace":"D:\\Prog\\harness\\harness","provider":"mock","model":"mock-1","seq":1,"at":"2026-12-12T12:01:55.000Z"}
{"type":"user_message","text":"say hi","seq":2,"at":"2026-12-12T12:01:55.010Z"}
{"type":"assistant_message","blocks":[{"type":"text","text":"hi"}],"usage":{"inputTokens":3,"outputTokens":1},"provider":"mock","model":"mock-1","seq":3,"at":"2026-12-12T12:01:55.020Z"}
{"type":"turn_end","reason":"completed","seq":4,"at":"2026-12-12T12:01:55.030Z"}
```

为什么是 JSONL：

- 追加写是 O(1)，崩溃最多丢最后一行；解析可以逐行跳过损坏行。
- 人类可读，`tail -f` 就能观察 agent 在做什么。
- 不需要数据库/迁移工具；评测脚本可以直接读。
- 代价：没有索引，按 session 列表要扫描目录；单文件很大时读取慢。M2 可加 `session.meta.json` 或 SQLite 索引，但日志仍是真相。

为什么用 `appendFileSync` 而不是异步：M0 的事件量小，同步写保证“append 返回即落盘到 OS 缓存”，避免 turn 结束后进程退出丢事件。**注意没有 fsync**：机器断电仍可能丢最后几行；需要强持久化时在 Store 层加 `fsync` 选项，而不是每个事件都 fsync。

## 4. 投影：从事件到消息

`eventsToMessages(events)` 只处理三类事件：

- `user_message` → `{ role: "user", content: text }`
- `assistant_message` → `{ role: "assistant", content: blocks }`
- `tool_result` → `{ role: "tool", toolCallId, name, content, isError? }`

其余事件不进入 provider 上下文。这样做的后果：

- 权限拒绝会以 `tool_result` 的形式进入上下文（模型能看到原因），这正是我们想要的。
- `compaction` 不进入上下文；压缩后由 ContextManager 重新计算，摘要通过 system 注入。
- `error` 不进入上下文；系统错误不是模型的学习材料。

## 5. 恢复、回放、fork

### 恢复（resume）

```ts
const store = new SessionStore(config.sessionDir);
const session = store.resume(id);      // 解析 JSONL，校验 session 头
const messages = session.messages();  // 投影
// 继续 append 同一个文件
```

边界：

- 最后一行损坏 → 跳过并 `process.emitWarning`，不丢弃整个会话。
- 没有 session 头 → 抛 `session_corrupt`，拒绝恢复（不知道 workspace/provider）。
- workspace 不同 → M0 不阻止，但工具会用**当前** workspace 执行；CLI 应在 M1 提示并确认。
- 工具副作用不回滚。恢复后看到“tool_call 无 tool_result”说明上次执行结果未知。

### 回放（replay）

M0 的“回放”就是投影 + 重新渲染事件；没有独立的回放 CLI。测试里可以直接读事件断言行为。M2 计划：

- `harness replay <id>`：按 seq 重放事件到终端，支持暂停/单步。
- `harness export <id>`：导出为评测用例（prompt + workspace fixture + 期望断言），自动脱敏。

### fork

`store.fork(id, upToSeq?)`：

1. 读取源 session；
2. 新建 session 文件，`parentId` 指向源；
3. 复制 `seq <= upToSeq` 的非 `session` 事件，重新编号、重新打时间戳。

用途：从某一步换模型、换提示词、换工具结果，比较轨迹。限制：复制的是**逻辑事件**，不复制 overflow 文件与工作区状态；如果 fork 后要重跑工具，需要同一份工作区快照。

## 6. 与 UI 的关系

CLI 的渲染是事件的消费者：

```mermaid
flowchart LR
  A["Agent"] -->|onEvent| R["renderEvent"]
  A -->|append| L["JSONL"]
  L -->|resume| A
  L -->|tail/replay| R
```

- `AgentEvent` 是**实时 UI 事件**（tool_start/tool_end/permission/assistant），比会话事件更细（有“开始”没有“结束”的配对）。它不落盘，避免日志里出现两套时间线。
- 会话事件是**持久真相**，渲染器可以用它重建历史，但 M0 的 REPL 不重绘历史。
- 未来的 Web UI 可以直接订阅 `AgentEvent`，同时从 JSONL 拉历史；两者通过 `callId` 关联。
- 流式输出（M1）会增加 `assistant_delta` 实时事件，但落盘仍然只在流结束后写一条完整 `assistant_message`，避免日志被 token 级事件撑爆。

## 7. Schema 演进

- `session.v` 是格式版本，当前为 1。
- 新增字段必须可选；删除/改义字段必须升 `v` 并提供迁移器。
- 未知 `type` 的事件被解析器跳过（前向兼容），但不会静默改写文件。
- M0 没有迁移器；在 M1 引入 `migrations/` 与 `harness session migrate`。

## 8. 代价与风险

| 选择 | 代价 | 缓解 |
| --- | --- | --- |
| 每事件同步 append | 高频工具调用时 I/O 抖动 | M0 事件少；M2 批量写 + fsync 策略 |
| 日志含工具 target 摘要 | 路径/命令仍可能含隐私 | 不记录完整 permission input；target 截断；M3 脱敏 |
| 单文件无索引 | 大目录 list 慢 | M2 元数据索引 |
| fork 不复制工作区 | 复现需要额外快照 | M2 工作区快照/内容寻址 |
| 损坏行跳过 | 可能掩盖 bug | warning + 评测里断言 skippedLines |
