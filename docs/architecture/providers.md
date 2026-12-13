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
  onRetry?: (info: ProviderRetryInfo) => void;   // 每次重试前回调一次
  onDelta?: (delta: ProviderDelta) => void;      // 流式文本片段；不支持流式的 provider 不调用
}

type ProviderDelta = { type: "text"; text: string };

interface ProviderRetryInfo {
  attempt: number;   // 第几次重试（1 = 首次失败之后的那次）
  reason: string;    // "HTTP 429" | "network error" | "timeout" | "non-JSON body"
  waitMs: number;    // 实际等待时间（Retry-After 或退避值）
  status?: number;   // HTTP 状态码，网络错误时缺省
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
- 流式：默认 `stream: true`，请求里带 `stream: true` + `stream_options: { include_usage: true }`；SSE 增量只通过 `onDelta` 实时发给 UI，`complete()` 仍然返回**聚合后的完整消息**。网关忽略 `stream` 直接回 JSON、或回的不是 SSE 时自动按一次性响应解析。
- 超时：默认 120s（`HARNESS_TIMEOUT_MS` / `loadConfig().timeoutMs` 可改），用独立的 `AbortController` 计时，通过 `AbortSignal.any` 与外部 signal 合并；超时抛 `provider_timeout`，消息里带实际毫秒数与 `HARNESS_TIMEOUT_MS` 提示。
- 重试：429 / 5xx / 网络错误 / 非 JSON / 空 choices 各最多 3 次（`maxRetries`），指数退避 500ms → 1s → 2s（封顶 8s），有 `Retry-After`（秒数或 HTTP 日期）时以它为准；400 / 401 / 403 / 404 一次都不重试，消息直接写清该改什么（密钥、base URL、模型名）。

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
| 流式 | SSE `data: {...}` + `[DONE]` | SSE 事件类型更多 | 已实现增量文本 |

M0 只实现 OpenAI。接口刻意保持 provider 中立：`Message` 不出现 `tool_call_id` 之外的厂商字段；转换逻辑集中在适配器，Agent 不知道厂商。

## 4. 超时与重试

真实网关的失败大多是瞬时的：429 限流、502/503 上游抖动、连接被重置。一次失败就让整个 turn 报错，代价是用户重跑一遍还要重新付上文已经花掉的 token；因此适配器内部重试，而不是把错误抛给上层。

### 4.1 规则

| 失败类型 | 重试 | 最终错误码 | 消息里写什么 |
| --- | --- | --- | --- |
| HTTP 429 | 是 | `provider_http` | 状态码 + 截断响应体 + 「gave up after N attempts」 |
| HTTP 5xx | 是 | `provider_http` | 同上 |
| 网络 / DNS / 连接重置 | 是 | `provider_network` | 原始 error.message |
| 响应非 JSON、无 choices | 是 | `provider_decode` | 前 300 字符响应体 |
| 超时（本请求计时器触发） | 是 | `provider_timeout` | 「provider timeout after 120000ms — raise HARNESS_TIMEOUT_MS…」 |
| HTTP 400 | 否 | `provider_http` | 「the request itself is invalid…; not retried」 |
| HTTP 401 | 否 | `provider_http` | 「check OPENAI_API_KEY and OPENAI_BASE_URL; not retried」 |
| HTTP 403 | 否 | `provider_http` / `provider_model_forbidden` | 「check that model "x" is enabled for this key; not retried」 |
| HTTP 404 | 否 | `provider_http` | 「check OPENAI_BASE_URL (expects a .../v1 base); not retried」 |
| 用户中断（外部 signal） | 否 | `provider_aborted` | 「provider request aborted」 |

退避：`attempt` 从 1 起按 500ms、1s、2s 翻倍，封顶 8s（`retryMaxDelayMs`）。响应头带 `Retry-After`（秒数或 HTTP 日期）时直接用它，忽略退避值——网关比客户端更清楚什么时候能收。

为什么 400 不重试：同样的请求体重发一次只会得到同样的 400，白等 3.5 秒。为什么 403 区分子类：模型无权限是配置问题（`harness models` 能查可用模型），密钥无效是凭据问题，两者的修复动作不同，消息必须分开。

### 4.2 可观测性

每次重试先写一条会话事件、再向 UI 发一个同名运行时事件：

```json
{"type":"provider_retry","attempt":1,"reason":"HTTP 429","waitMs":1000,"status":429}
```

CLI 渲染成 `[provider] retry 1 after HTTP 429, waiting 1000ms`。为什么落盘：事后要判断「这次慢是因为重试」而不是模型变慢；同一个 reason 连续出现 3 次就是网关故障的信号。

### 4.3 代价

- 最坏情况一次调用变成 4 次请求、约 3.5 秒额外等待；对限流严重的网关反而可能加剧压力（没有 jitter，也没有 circuit breaker）。
- 重试对非幂等 HTTP 方法是危险的；`/chat/completions` 重复提交只会多产生一次补全费用，不改服务器状态，因此这里可接受。
- 超时也参与重试：一个真的卡死的模型会耗时 `4 × 120s`。要更快失败就调低 `HARNESS_TIMEOUT_MS` 或 `maxRetries`。

## 5. 流式

`complete()` 的契约没有变：它仍然返回聚合好的 `AssistantMessage`。流式是**同一份响应**的增量视图：

- 请求带 `stream: true` 与 `stream_options: { include_usage: true }`（最后一块才带 usage）。
- `SseDecoder` 只认 `data:` 行，`[DONE]` 结束；帧可以在任意字节处被切开，解码器自带缓冲，`\r\n` 与 `\n` 都接受，注释与 keep-alive 被丢弃。
- 每个文本增量先回调 `request.onDelta`，再累加进最终消息；Agent 把它转成 `assistant_delta` 运行时事件，只喂给 UI，**不落盘**。
- `tool_calls` 的增量按 `index` 聚合：`id` 取首个非空值，`name` 与 `arguments` 都是字符串拼接；流结束后才 `JSON.parse`，失败仍走 `{ __raw }` 路径，由 Registry 的 zod 校验报 invalid input。
- 流结束后仍然只写一条完整的 `assistant_message`，所以事件日志、压缩、重放与 mock 路径完全一致。

### 5.1 网关不配合时

| 网关行为 | 处理 |
| --- | --- |
| 无视 `stream: true`，直接回 JSON | 读完整响应体，按非流式解析（`sawData === false` 分支） |
| 回 `content-type: application/json` | 直接走非流式解析，不进 SSE 解码器 |
| 没有响应体 | 同上 |
| 帧里夹注释 / 空行 | 解码器丢弃 |
| 流中断（连接被重置） | 抛 `ProviderStreamError(code="provider_stream_broken")`，`partialText` 带已收到的文本，消息提示用 `--no-stream` 重试；**不重试**，因为文本已经显示给用户，重发会重复输出 |

### 5.2 中断时保留内容

流断在句子中间时，Agent 在写 `error` 事件**之前**先补一条只含已收到文本的 `assistant_message`。为什么：日志里如果只有一条 `error`，重放时无法解释屏幕上那半句话从哪来；补一条截断的 assistant 消息，历史自洽，模型下一轮也能看到自己说过什么。代价是这条消息在 API 重放时是不完整的句子，但不完整比丢失更好解释。

### 5.3 关闭

`--no-stream`（或 `HARNESS_STREAM=0`、`config.stream=false`）回到一次性请求。为什么保留：老网关、代理或公司网络会把 SSE 缓冲到结束才吐出，看起来比非流式更慢；出错时也需要一个可对照的路径。mock provider 永远不流式——它是确定性的测试替身，不需要模拟分块。

## 6. 路由与降级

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
- **只有一个工厂**：`packages/cli/src/runtime.ts` 的 `setupProvider()`。`harness`、`harness thread`、`harness crew`、`harness auto` 都走它，解析顺序统一为 `--model` > `MODEL`/`HARNESS_MODEL` > `/models` 自动探测 > `gpt-4o-mini`。线程/船员/自动化把**解析后的真实模型 id** 写进 `thread` 事件与 `provider_usage` 事件；此前线程路径用了 `mock-1` 之类的裸默认值，真模型下会直接 403。管理类子命令（`threads`、`thread logs`、`auto list/status`）不再构造 provider，因此不发 `/models` 请求，也就不会联网。
- 显式 `--provider openai` 但无密钥也会回退，这是 M0 的便利优先；M1 应改为报错，避免用户以为在用真实模型。
- 按错误类型重试已实现（见第 4 节）；仍没有多 provider 负载均衡、按预算降级、circuit breaker。

## 7. 成本统计

- 每次 `assistant_message` 事件记录 `usage`；`Session.usage()` 累加。
- OpenAI 的 cached tokens 映射到 `cacheReadTokens`；`cacheWriteTokens` 目前只有部分厂商支持，保留字段。
- M0 **不计算美元成本**：价格表会变，且不同网关加价不同。CLI 的 `/session` 只显示 token。
- M2 计划：`pricing.json` 可配置，按 model 匹配；成本作为事件字段写入，便于按会话/项目聚合。
- 估算 token（`estimateTokens`）只用于上下文预算，不用于计费；两者不要混。

## 8. 错误语义

| 错误 | 适配器行为 | Agent 行为 |
| --- | --- | --- |
| HTTP 4xx/5xx | 先按第 4 节重试；耗尽后抛 `ProviderError(code="provider_http")`，含截断响应体与尝试次数 | 写 `error` 事件，turn 失败 |
| 响应非 JSON | `provider_decode`（重试） | 同上 |
| 无 choices | `provider_decode`（重试） | 同上 |
| 网络/DNS | `provider_network`（重试） | 同上 |
| 超时（计时器触发） | `provider_timeout`，消息带毫秒数与 `HARNESS_TIMEOUT_MS` 提示（重试） | 同上 |
| 用户中断 | `provider_aborted`（不重试） | turn 记为 aborted |
| 工具参数 JSON 非法 | 不抛错，返回 `{ __raw: "..." }` | Registry 的 zod 校验会报 invalid input |

为什么非法工具参数不在适配器抛错：这是模型输出问题，应该让模型看到错误并重试；抛错会让整个 turn 失败，损失已完成的步骤。

## 9. 测试

- **不访问网络**：`OpenAIProvider` 接受 `fetchImpl`，测试注入返回固定 JSON 的假 fetch。
- 断言请求体：system 消息位置、assistant tool_calls 的 arguments 序列化、tool 结果的 `tool_call_id`。
- 断言响应解析：文本、多个 tool_call、usage、stopReason。
- 断言错误：HTTP 401 → `ProviderError`，且消息里给出可执行的修复提示。
- 重试相关测试（`tests/provider-resilience.test.ts`）注入假 `fetchImpl` 与假 `sleepImpl`，不真的等：429 后成功、5xx 连续失败后 `gave up after 4 attempts (3 retries)`、403/401 不重试、`Retry-After` 覆盖退避、超时映射成 `provider_timeout`、网络错误重试一次、Agent 把 `provider_retry` 同时写进会话与事件流。
- 流式测试（`tests/provider-stream.test.ts`）用 `ReadableStream` 造 SSE：增量与最终消息、跨块拆帧、`tool_calls` 按 index 聚合、流中断保留 `partialText`、网关忽略 `stream` 时回退 JSON、`stream: false` 不发流式字段；另测 Agent 的 `assistant_delta` 与断流后历史里的部分文本。
- Mock 测试 Agent 循环，不测真实模型；评测（M5）才需要录制真实轨迹。

## 10. 已知限制

- 只支持 `/chat/completions`，不支持 Responses API / Anthropic / Gemini 原生格式。
- 不支持图片、音频、结构化输出（JSON schema response_format）。
- 不支持并发请求；一个 turn 内 provider 调用严格串行。
- 不支持 tokenizer 精确计数，上下文预算可能偏差。
- 超时是全局值（`HARNESS_TIMEOUT_MS`），没有按请求类型分级。
- 退避没有 jitter；没有 circuit breaker，网关持续 5xx 时每次调用都会重试满 3 次。
- 只转发文本增量：思考内容、工具调用增量都等到流结束才出现，UI 上看不到"正在准备工具调用"。
- 断流不重试也不续传：已收到的文本会保留，但需要人重新发起。
