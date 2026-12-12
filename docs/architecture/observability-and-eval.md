# 可观测性与评测

> M0 状态：轨迹即日志；CLI 提供 `/session` 用量；没有指标端点、没有评测 runner。本文定义指标口径与 M5 的评测设计。

## 1. 轨迹即日志

会话 JSONL 同时承担三种角色：

1. **运行时日志**：出问题时看最后几条事件就知道卡在哪。
2. **审计记录**：谁批准了什么、工具做了什么。
3. **评测样本**：一次真实任务就是一条可回放的轨迹。

因此不需要另建一套“trace”格式；需要的是**稳定的字段口径**与**脱敏导出**。M0 的事件字段见 `session-and-trajectory.md`。

## 2. 指标

从事件流可以离线计算，不需要埋点：

| 指标 | 口径 | 用途 |
| --- | --- | --- |
| turns | `turn_end` 数量 | 使用频率 |
| steps/turn | `assistant_message` 数 / turn | 循环效率 |
| tool calls/turn | `tool_result` 数 / turn | 工具依赖度 |
| tool error rate | `ok=false` / 总 tool_result | 工具/模型质量 |
| permission deny rate | `allowed=false` / permission 事件 | 策略是否过严 |
| provider error rate | `error` 事件 / turns | 稳定性 |
| tokens | 累加 `usage` | 成本 |
| context compactions | `compaction` 数 / turn | 上下文压力 |
| overflow files | `metadata.truncated` 的 tool_result 数 | 输出预算是否合理 |
| turn duration | `turn_end.at - user_message.at` | 延迟 |
| abort rate | `turn_end(aborted)` / turns | 交互体验 |

M0 已有：事件里的 `durationMs`（工具）、`usage`（token）、`compaction`（压缩）、`/session` 汇总。没有：聚合、时间序列、告警。

## 3. 失败分类

评测与线上分析共用一套分类，避免“失败了但不知道为什么”：

```mermaid
flowchart TD
  A["turn 未完成"] --> B{"turn_end.reason"}
  B -->|max_steps| C["循环未收敛"]
  B -->|length| D["输出被截断"]
  B -->|aborted| E["用户/系统中断"]
  B -->|error| F["provider/系统错误"]
  C --> G["工具错误多 / 任务太大 / 提示词不清"]
  D --> H["预算太小 / 回答太长"]
  E --> I["超时 / 误触"]
  F --> J["网络 / 认证 / 限流"]
```

工具层面的失败再分：参数错误（模型）、权限拒绝（策略）、执行错误（环境）、超时（环境/命令）。

## 4. 评测集

### 4.1 用例格式

一条用例 = 初始工作区 + 提示词 + 期望：

```json
{
  "id": "edit-001",
  "workspace": "fixtures/edit-001",
  "prompt": "把 src/a.ts 的 add 改成支持负数",
  "expect": {
    "turnEnd": "completed",
    "finalTextContains": ["add"],
    "files": { "src/a.ts": { "contains": ["-1"] } },
    "toolCalls": { "mustInclude": ["read", "edit"], "maxSteps": 8 },
    "maxTokens": 20000
  }
}
```

### 4.2 运行器（M5）

```
tests/evals/
  runner.ts        # 遍历用例，复制 fixture 到临时目录，跑 Agent
  fixtures/        # 每个用例一个工作区
  cases/*.json     # 用例定义
  reports/         # 结果（gitignore）
```

- 默认用 MockProvider 做**逻辑回归**（循环、权限、事件），不评模型能力。
- 真实模型评测需要显式开关（`HARNESS_EVAL_PROVIDER=openai`）与预算上限；CI 默认不跑。
- 每个用例在独立临时目录运行，结束后保留失败工作区供排查。
- 断言分级：硬断言（文件内容、turnEnd）失败即失败；软断言（步数、token）只报告。

### 4.3 录制-回放

真实轨迹录制后可作为回放用例：

```json
{"role":"user","content":"..."}
{"role":"assistant","content":[{"type":"tool_call","name":"read","input":{"path":"a.ts"}}]}
{"role":"tool","toolCallId":"c1","name":"read","content":"..."}
```

回放 provider 按顺序返回 assistant 消息，工具仍然真实执行（验证工作区），但不再调用模型。这样既能复现，又能测工具/权限回归。录制时必须脱敏：API key、用户路径、私有代码。

## 5. 轨迹对比

对同一用例比较两次运行：

- **语义 diff**：工具调用序列、最终文件、turnEnd；忽略时间戳与 token 细节。
- **文本 diff**：最终回答的相似度；只作为提示，不做硬断言。
- **事件 diff**：压缩次数、权限决定、错误；用于定位回归原因。

M0 没有工具；可以用简单脚本读 JSONL。M5 提供 `harness eval diff <a> <b>`。

## 6. 线上观测（M5）

- OpenTelemetry：把 `turn` 作为 span，`tool_call` 作为 child span；属性包含 tool、risk、ok、duration、tokens。
- 日志导出：JSONL → 采集器；默认本地，不上传。
- 隐私：工具输出可能含代码/密钥；默认只导出事件元数据（type、时长、token、错误码），内容需显式开启。
- 告警：provider error rate、tool error rate、p95 turn duration、abort rate；按项目/模型分组。

## 7. 反模式

- **只看最终文本**：会漏掉“工具没执行但模型编造结果”的情况；必须断言事件。
- **用真实模型做 CI 回归**：不稳定、贵、慢；CI 用 Mock/回放。
- **追求 100% 轨迹一致**：时间戳、随机 id、模型非确定性都会不同；比较语义字段。
- **把 token 估算当计费**：估算只用于预算，成本以 provider usage 为准。
- **无上限评测**：必须设置用例数、token、时间上限，否则一次评测可能烧掉大量预算。

## 8. M0 可观测性清单

- [x] 每个 turn 的事件完整落盘
- [x] 工具耗时 `durationMs`
- [x] token usage（provider 返回时）
- [x] 压缩事件
- [x] 权限决定事件
- [x] `/session` 查看 id、日志路径、事件数、token
- [ ] 指标聚合/导出
- [ ] 评测 runner
- [ ] 轨迹脱敏导出
- [ ] OpenTelemetry
