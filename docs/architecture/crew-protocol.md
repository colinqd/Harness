# 队长与船员协议（L3）

> 状态：L3 第 3 步——契约已接到工具层（`spawn_crew_thread` + `CrewRuntime`），artifacts 有上报通道，ask 有 30 分钟超时、owner 有 60 分钟 lease，两者都从事件日志恢复。仍然没有 UI、没有跨机器。

## 0. 结论

L3 把「线程 + 子代理」收成三层，但这一轮只固定四样东西：

1. **Task 契约**：`goal` + `done_criteria` 必填，验收标准必须可判定。
2. **Report 契约**：`conclusion` / `artifacts` / `needs_parent` / `cost` 必填，成功失败同构。
3. **ask 升格协议**：需要人拍板的事必须走结构化 `asks[]`，不许藏进结论。
4. **单一所有者**：同一单元同一时刻只有一个写者，所有权变更必须显式转移。

为什么不一次做完执行器：契约一旦定错，执行器会把错误固化进日志 schema；纯函数与 schema 可以先被测试和评审，接执行器只是接线。

## 1. 三层结构

| 维度 | Captain（队长） | Crew thread（船员） | Subagent（L2 子代理） |
| --- | --- | --- | --- |
| 载体 | 一个编排线程 + 多个 thread | `ThreadRuntime` 的线程 | `SubagentPool` 的工具调用 |
| 工作区 | 自己的 | 独立 `.harness/threads/<id>/workspace` | 与父共享 |
| 生命周期 | 跨 turn / 跨进程 | 跨 turn，可 waiting/idle 恢复 | 父 turn 内，等 Promise |
| 上下文 | 全量 | 冷启动：只有 Task | 冷启动：只有 task 文本 |
| 父侧日志 | 全部 | `child_spawned` / `child_completed|child_failed` | `subagent_spawned` / `subagent_report` |
| 写权限 | 分发，不写业务文件 | 唯一写者（owner） | 与父共享，无独立写锁 |
| 适合 | 拆任务、拍板、汇总 | 长任务、独立工作区、需要等待 | 一次性调研/实现切片 |

Captain 不是新的运行时对象：它是一个承担分发与决策职责的线程。L3 只规定它与船员之间交换什么。

## 2. Task 契约（brief）

`packages/core/src/crew/types.ts` 的 `crewTaskSchema`：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `goal` | 是 | 一句话目标 |
| `done_criteria` | 是 | 至少一条**可判定**的完成标准 |
| `scope_out` | 否 | 明确不做的事，防越界 |
| `context_files` | 否 | 子单元需要的文件清单（相对 workspace） |
| `model_hint` | 否 | 只是建议，不是约束；执行器可忽略 |

### 2.1 brief 必须自足

子单元是冷启动的：看不到父的历史、看不到父的推理、看不到「刚才说的那个方案」。**Task 里没写的，等于不存在。**

三条推论：

- 不能引用对话（「按上面讨论的做」「和之前一样」）。子单元没有「上面」。
- 需要的文件必须进 `context_files`。不写，子单元就得自己找，找错或找不到的代价由父承担。
- 验收标准必须进 `done_criteria`，不能留给父「看着办」。子单元无法知道父心里那条线。

代价：父要把上下文压缩成 brief，花 token，也可能压漏信息导致返工。这是有意的取舍——把全量历史塞给子单元，token 成本和跑偏概率都更高，而且父无法判断子单元到底看到了什么。

### 2.2 done_criteria 必须是可判定的陈述

`validateTask` 对每条标准做两项检查，缺一即拒绝（错误码 `crew_task_vague_criterion`）：

- **可观测目标**：文件/路径/命令/接口/数字/引号内字面量/已知文档名。
- **可验证条件**：全绿、通过、退出码、返回、包含、阈值、存在与否。

| 标准 | 判定 | 原因 |
| --- | --- | --- |
| 修好 bug | ❌ | 没有目标，也没有判定「修好」的方法 |
| 优化性能 | ❌ | 没有基线、没有阈值 |
| 完成任务 | ❌ | 不可判定 |
| 代码质量提升 | ❌ | 不可判定 |
| `tests/foo.test.ts` 全绿 | ✅ | 目标 + 条件 |
| `pnpm build` 退出码 0 | ✅ | 命令 + 退出码 |
| GET /health 返回 200 | ✅ | 接口 + 状态码 |
| README 里包含 crew-protocol 链接 | ✅ | 文档 + 包含关系 |
| 错误率 < 1% | ✅ | 指标 + 阈值 |

错误码：`crew_task_missing_goal`、`crew_task_missing_criteria`、`crew_task_vague_criterion`、`crew_task_invalid`（结构问题）。

为什么用启发式而不是语义判定：真正的「可判定」判定需要模型或人，协议层只能做便宜的结构检查。它挡住的是最常见的「形容词验收」，挡不住刻意绕过的句子。代价是可能误拒——例如「输出与 golden 文件逐字节一致」没有路径也没有数字，会被拒；写成「输出与 `fixtures/golden.json` 逐字节一致」就通过。误拒是显式失败，父能看到错误码并改写；误放行则是子单元跑完才发现验收不了，代价更高。

## 3. Report 契约

`crewReportSchema`：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `conclusion` | 是 | 结论本身，不是过程叙述 |
| `artifacts` | 是 | `[{ path, kind, bytes }]`，path 必须是 workspace 相对路径；没有就是空数组 |
| `needs_parent` | 是 | 父必须知道或必须做的事；不是疑问句 |
| `cost` | 是 | `inputTokens` / `outputTokens`，可选 `dollars` |
| `asks` | 否 | 需要拍板的事项，见第 4 节 |

- 成功与失败**同构**：失败报告 `conclusion` 说明失败原因，`needs_parent` 给出父要处理的点，不让父写两套解析。这与 L2 的失败 Report 语义一致。
- `conclusion` 不写过程。过程在子单元的日志里，父需要细节按 id 去读，而不是把步骤倒进自己的上下文。
- `cost` 必填是为了让父做预算：没有数字就无法判断这次分工是否值得。
- `artifacts` 由子单元里的 `report_artifact` 工具上报：校验 realpath 后必须落在 workspace 内、必须是已存在的普通文件；大于 10MB 的文件只记录 `bytes`、不读内容；`readArtifact(workspace, artifact)` 供父按需读取（超限抛 `artifact_too_large`）。错误码 `artifact_outside_workspace` / `artifact_missing` / `artifact_not_file`。

## 4. ask 升格协议

子单元遇到需要人拍板的事（选方案、要不要越界、歧义取舍），产出：

```json
{
  "title": "选哪个 store",
  "context": "两个方案都能满足验收，代价不同。",
  "options": [
    { "label": "SQLite", "does": "单文件、无并发写" },
    { "label": "JSONL", "does": "零依赖、查询弱" }
  ],
  "recommended": 0
}
```

校验规则（`validateAsk`）：

- `options` 1–4 条，`label` 唯一。
- ask 默认 30 分钟过期（`expiresAt` 随 ask 记录）；到期未结算由 `pendingAsks` / `expiredAsks` 触发一次 `crew_ask_expired` 事件，状态是 `expired` 而不是 `rejected`——「没人答」和「明确否掉」是两回事。过期后 `assertAsksSettled` 不再阻塞，但再回答会得到 `crew_ask_expired`。
- 两条及以上选项时 `recommended` 必填，且下标必须在范围内（`crew_ask_missing_recommended` / `crew_ask_invalid_recommended`）。
- 结构不合法 → `crew_ask_invalid`。

父收到后只有两个选择：

1. **自答**：写 `decision` 事件 `{ askTitle, decision, by: "parent", rationale? }`，继续推进。
2. **上报**：同样写 `decision` 事件，`by: "user"`，把问题交给真正的人。

**禁止把问题塞进 `conclusion` 或 `needs_parent`。** `validateReport` 会拒绝以问号结尾的 `conclusion` / `needs_parent`（`crew_report_buried_ask`），并要求这类事项进 `asks[]`。

为什么：结论里的问号在下游会被当噪声吞掉，没人回答也没人记录；结构化 ask 可以计数、可以回放、可以评测「该问的时候有没有问」。代价是多一跳交互，父不回答就卡住——超时与回收属于执行器（未实现），启发式也只查结尾问号，句中夹问句仍会漏。

## 5. 单一所有者

每个工作单元有 `owner` 字段和 60 分钟 lease，同一时刻只有一个写者：

- `claimOwnership(state, claimant)`：空位可占用；同一人重复 claim 幂等；被他人占用时抛 `crew_owner_conflict`。
- `transferOwnership({ state, from, to })`：只有当前 owner 能转交；空位不能 transfer（应先 claim）；`to` 不能为空。
- `CrewRuntime.renewOwner`：续租写 `crew_owner_renewed` 并延长 lease；lease 到期后第一次有人 claim，先写 `crew_owner_released` 再完成认领。
- 其他角色（队长、观察者、其他船员）只读，产出 Report，不改工作区。

所有权变更写 `crew_owner_changed` 事件 `{ threadId, from?, to, by?, reason?, leaseUntil? }`，初始 owner 与 lease 记在 `crew_spawned.owner` / `ownerLeaseUntil`；续租写 `crew_owner_renewed`，到期回收写 `crew_owner_released`。回放时能还原「谁在什么时候写过、lease 什么时候到期」。

为什么：两个写者同时改同一文件，冲突要到 git 合并或测试失败才暴露，代价远高于一次显式转移。代价是 owner 线程失败或超时后没人能接手，必须有人显式 transfer——超时回收和心跳同样留给执行器。

## 6. 执行接线（L3 第 2 步）

`CrewRuntime` 把前面的契约接进 `ThreadRuntime`：

- **工具**：`spawn_crew_thread`，入参是 Task。`execute` 里再做一次 `validateTask`（可判定性无法写进 JSON schema）。
- **线程**：`ThreadRuntime.createThread` 建独立工作区；runner 里构造 crew 的 `Agent`，system prompt 是 `CREW_SYSTEM_PROMPT`，user message 是 `renderCrewBrief(task)`——只含 goal / done_criteria / scope_out / context_files。
- **父日志**：只写 `crew_spawned` 与 `crew_report` 两条，子线程的 assistant/tool 事件在它自己的日志里。
- **深度**：captain 的 `crewDepth` 是 0，可以派；crew runner 里注册的 `spawn_crew_thread` 固定 `crewDepth: 1`，调用直接得到 `crew_depth`（“a crew thread cannot spawn another crew thread”），不建线程。
- **crew 内仍可派子代理**：crew 的 registry 注册了 `spawn_subagent`（depth 0，子代理仍可嵌套到深度 3）。
- **ask 流**：crew 里 `raise_ask` 收集 ask → `crew_report.asks`。父三选一，全部写事件：
  - `answerAsk` → `crew_decision`（含 answer、by、rationale）；
  - `rejectAsk` → `crew_ask_rejected`（含 reason）；
  - `escalateAsk` → `crew_ask_escalated`（交给上层）。
  `assertAsksSettled` 在还有未结算 ask 时抛 `crew_ask_unresolved`，这就是“不许静默丢弃”的执行点。
- **owner**：创建线程时 `claimOwnership(unitId=threadId, "crew:<threadId>")` 并写进 `crew_spawned.owner`，结束后不自动释放；`claimOwner` / `transferOwner` 成功时写 `crew_owner_changed`，换人会得到 `crew_owner_conflict`，只能显式转交。
- **重启恢复**：`CrewRuntime.recover(parentSession)` 扫父日志的 `crew_spawned` / `crew_report` / `crew_decision` / `crew_ask_rejected` / `crew_ask_escalated` / `crew_ask_expired` / `crew_owner_changed` / `crew_owner_renewed` / `crew_owner_released`，重建 asks、结算状态、owner 与 lease 截止时间；到期时间取自事件，不重新计时。
- **失败语义**：provider 抛错或 turn 非 `completed` 时返回失败 Report（`conclusion: "crew thread failed: ..."`，`needs_parent` 带原因），父拿到 `isError: true` 的 tool result 与 `crew_report.failed`。

代价与缺口：恢复依赖父会话日志，换一个父会话就重建不出原来的 crew；crew 线程用独立工作区，父要访问产物得走 `artifacts` 路径；没有 UI，ask 只能由上层代码或队长 agent 处理。

## 7. CLI

- `harness crew new "<task>" [--cwd <dir>]`：用 `spawn_crew_thread` 起一个 crew 线程跑完，打印线程 id、conclusion、artifacts、needs_parent、asks 与 token 成本；没有 API key 时自动回退 mock provider。
- crew 命令的验收标准固定为「`harness crew new` 输出包含 Report 结论」，保证 CLI 传进来的 Task 能过 `validateTask`。

## 8. 边界与下一步

- 已接工具层，但没接 CLI：`spawn_crew_thread` 只注册给调用方（队长 agent 或库使用者）。
- 未定：队长自身的执行器、跨机器信任模型、ask 超时后的自动重派。
- owner lease 与 ask 超时都需要有人触发清扫：目前是在 `pendingAsks` / `claimOwner` 这类调用里惰性执行，没有后台定时器。
- 恢复只覆盖父会话里出现过的 crew；crew 线程自己的日志还没有接回放。
