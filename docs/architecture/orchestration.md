# 编排、子代理与续跑

> M0 状态：单 agent、串行工具、单写者日志。本文描述 M4 的目标形态与现在必须遵守的约束，避免未来设计与已有 schema 冲突。
> 2026-12-12 更新：最小 thread 骨架已落地（`packages/core/src/thread/`，见 [multi-agent-threads](multi-agent-threads.md)），覆盖独立 worktree、独立事件日志、Task/Report、三种唤醒、并发上限与重启恢复；本文的 handoff、任务图与跨机器仍是目标态。

## 1. 为什么 M0 不编排

编排（多 agent、并行、handoff）会引入三个新维度：

- **并发写**：多个 agent 同时改工作区，需要锁/合并/冲突策略。
- **预算传播**：父 agent 的 token/时间/成本预算如何分配给子 agent，超支怎么办。
- **权限继承**：子 agent 是否自动获得父的批准？能否提权？

在单写者事件日志、权限模型、上下文压缩尚未稳定时做编排，会把不确定性固化进 schema。M0 的验收是“一条 turn 可信”，不是“能开 10 个 agent”。

## 2. 目标形态

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant O as Orchestrator
  participant A as 主 Agent
  participant S1 as 子 Agent A（只读调研）
  participant S2 as 子 Agent B（实现）
  participant W as 工作区

  U->>O: 任务
  O->>A: plan / 拆分
  A->>S1: handoff(任务, 上下文切片, 预算)
  A->>S2: handoff(任务, 上下文切片, 预算)
  par 并行只读
    S1->>W: read/glob/grep
    S1-->>A: 调研报告 + 引用
  and 串行写
    S2->>W: write/edit（独占）
    S2-->>A: diff + 测试结果
  end
  A->>A: 汇总/验证
  A-->>O: 最终结果
  O-->>U: 报告
```

关键：**并行只读，串行写**。这是 M0 单写者日志的自然延伸，不需要文件锁；只有读操作可以并发。

## 3. 子代理契约

每个子代理是一个独立的 `Session`，通过 `parentId` 关联：

```json
{"type":"session","id":"child-...","parentId":"parent-...","workspace":"...","provider":"...","model":"..."}
```

handoff 输入（由父 agent 生成，写入子会话的第一条 user_message）：

| 字段 | 说明 |
| --- | --- |
| `task` | 一句话目标 + 验收标准 |
| `context` | 父会话的切片（相关文件、决策、约束），不是完整历史 |
| `tools` | 允许的工具子集；默认继承父，只能收窄（见 permissions 9.1 #7） |
| `budget` | token、步数、时间上限 |
| `output` | 期望输出格式（文本/JSON/diff） |

handoff 输出：子 agent 的 `TurnResult.text` + 可选的产物（文件路径、diff、报告）。父 agent 只把**摘要**放回自己的上下文，不把子会话全量拼进来；需要细节时按 id 读取子会话日志。

为什么用“上下文切片”而不是共享内存：子 agent 的上下文应该围绕任务，而不是父的完整历史；切片迫使父 agent 做信息压缩，降低 token 成本，也减少子 agent 被无关信息干扰。

### 3.1 L2 子代理（已实现）

M4 的目标契约还没有全部落地；L2 先实现了一个可测试的最小闭环：

- **工具**：`spawn_subagent`。入参：

  | 字段 | 必填 | 说明 |
  | --- | --- | --- |
  | `task` | 是 | 自足的任务描述 |
  | `done_criteria` | 是 | 完成标准数组，至少一条；缺失/为空直接拒绝（`subagent_invalid_task`） |
  | `scope_out` | 否 | 不做什么 |
  | `max_steps` | 否 | provider 调用上限，默认 12 |

- **冷启动**：子代理是一个新的 `Agent` + 新的 `Session`，上下文只有 `renderSubagentTask(task)` 这一条 user message，拿不到父会话消息。父会话的 `parentId` 只用于关联日志；测试断言子 provider 的第一次请求只有 1 条消息。
- **共享工作区**：子代理与父使用同一个 `workspace`（和 Capy 一致）；不创建 worktree。这是与 thread 的关键区别。
- **独立日志**：子会话是独立 JSONL（`parentId` 指向父 session）。父日志只追加两条子代理事件：`subagent_spawned` 与 `subagent_report`；子代理的中间 assistant/tool 事件不进父日志。`subagent_spawned` 表示“已抢到并发槽、开始执行”，不是“已被接受”，排队期间不写事件。这两套事件分属不同层，不要互认：`child_*` 是 thread 运行时的线程生命周期，`subagent_*` 是工具层的一次调用。
- **只回 Report**：`spawn_subagent` 的 tool result 是结构化 Report：`{conclusion, artifacts[], needs_parent[], cost}`。父模型只看到这条 tool result，不看到子代理的中间步骤；父消息数不会随子代理步数增长（测试用 3 步子代理验证父消息恒为 4）。
- **深度上限 3**：父 depth=0，子/孙/曾孙 depth=1/2/3；`depth >= 3` 再 spawn 返回 `subagent_depth`，错误信息含 max depth。第 4 层不会创建子会话。
- **并发**：`SubagentPool` 使用与 `ThreadRuntime` 相同的 FIFO 队列语义，默认并发 3；超出的 spawn 排队而不是丢弃；`activeCount` / `queuedCount` 可观测。
- **失败语义**：子代理 provider 抛错、`max_steps`、`aborted`、`length` 都转成失败 Report（`conclusion: "subagent failed: ..."`，`needs_parent` 带原因），父收到 `isError: true` 的 tool result 与 `subagent_report.failed`，不会静默。
- **安全**：子代理的 `PermissionEngine` 使用父 `config.safety.mode`；`off` 下工具放行，`strict` 下写/执行 ask 且无审批人时拒绝。测试各验一次。

Report 的形状只有这四个字段，成功与失败同构（失败只是 `conclusion` 前缀 `subagent failed:` 且 `needs_parent` 给出原因），父不需要分支解析：

```json
{
  "conclusion": "child conclusion",
  "artifacts": [],
  "needs_parent": [],
  "cost": { "inputTokens": 1200, "outputTokens": 300 }
}
```

```json
{
  "conclusion": "subagent failed: max_steps (12)",
  "artifacts": [],
  "needs_parent": ["max_steps (12)"],
  "cost": { "inputTokens": 2400, "outputTokens": 900 }
}
```

注册方式（父 Agent 的 registry）：

```ts
const pool = new SubagentPool({ config, provider, sessionStore });
const tools = createDefaultRegistry();
tools.register(createSpawnSubagentTool({ pool, parentSession: session, depth: 0 }));
```

`SubagentPool` 自己会在每个子代理 registry 里注册同一工具并把 `depth + 1` 传下去，所以孙/曾孙的 spawn 仍受同一个深度上限约束。

子代理还可以调 `report_artifact` 上报产物：`Report.artifacts` 变成 `[{ path, kind, bytes }]`，路径经 realpath 校验必须留在 workspace 内；父用 `readArtifact(workspace, artifact)` 按需读取。

与 thread 的区别：

| 维度 | L2 subagent | thread runtime |
| --- | --- | --- |
| 工作区 | 与父共享 | 独立 `.harness/threads/<id>/workspace` 或 worktree |
| 生命周期 | 父 turn 内等待结果，不跨 turn | 可 waiting/idle，跨 turn/跨进程恢复 |
| 上下文 | 只有 task，冷启动 | 只有 task，冷启动 |
| 父日志 | `subagent_spawned` + `subagent_report` | `child_spawned` + `child_completed/child_failed` |
| 唤醒 | 父等待 Promise，无 timer | 消息 / 子完成 / timer |
| 并发 | `SubagentPool` FIFO 3 | `ThreadRuntime` FIFO 3 |
| 适合 | 一次性的调研/实现切片 | 需要独立工作区与长时间等待的协作对象 |

M4 仍缺：handoff 的 `context` 切片、工具子集收窄、token/时间预算传播、取消树、任务图。L2 只固定了“冷启动 + Report + 深度 + 并发 + 失败”这五个最容易把错误固化进 schema 的点。

## 4. 调度与并发

M4 的最小调度器：

- **任务图**：节点 = 子任务；边 = 依赖。无依赖的只读任务可并行。
- **并发上限**：目标默认 4；已实现的 L2 `SubagentPool` 与 thread runtime 一致取 **3**（FIFO，可配）。每个子 agent 一个进程内协程（Promise），共享事件循环。
- **写锁**：工作区级单写锁；需要写时排队，避免两个子 agent 改同一文件。
- **取消树**：父取消 → 所有子 `AbortController.abort()`；子失败不自动取消兄弟，除非任务图声明 `fail_fast`。
- **预算**：父预留总额；子超支先压缩，再中止并返回部分结果；父决定是否续跑。
- **日志**：每个子会话独立 JSONL；父会话记录 `subagent_started/finished` 事件（新增类型，需 `v` 兼容）。

## 5. Hooks 与续跑

“续跑类模式”指：turn 因为 maxSteps / 压缩 / 可恢复错误停下后，自动再开一段，而不是等用户说“继续”。

候选 hook：

```ts
interface ContinuationPolicy {
  shouldContinue(result: TurnResult, state: SessionState): boolean;
  buildPrompt(result: TurnResult): string;
  maxContinuations: number;
}
```

规则：

- 只在 `max_steps` / `length` / 明确的工具错误后触发；`aborted` 和 `error` 不自动续跑。
- 每次续跑写一条新的 `user_message`（来源标记 `system`），保持日志可解释；不要偷偷改历史。
- 续跑次数上限（默认 2）与总预算上限同时生效，防止无限循环。
- 续跑提示应包含“上次停在哪、还差什么”，而不是简单重复“continue”。

M0 没有实现；当前用户手动再发一条消息即可，效果等价但多一次交互。

## 6. 任务计划（Plan）

计划不是新的真相源，而是会话事件的投影：

```json
{"type":"plan","items":[{"id":"1","text":"读代码","status":"done"},{"id":"2","text":"改实现","status":"doing"}]}
```

设计约束：

- 计划项的状态变更也写事件（`plan_updated`），可回放。
- 计划由模型提出、用户/策略确认；M0 不自动执行计划。
- 计划与 todo 工具的区别：计划是**面向用户的进度**，todo 是模型的工作记忆；M4 先做计划，todo 后置。

## 7. 风险清单

| 风险 | 后果 | 缓解 |
| --- | --- | --- |
| 子 agent 权限提升 | 越权写/执行 | 默认继承且只能收窄；deny 随会话传播；提权需用户显式批准并新开审批 |
| 并发写冲突 | 文件损坏/覆盖 | 工作区单写锁；只读并行 |
| 预算失控 | 成本爆炸 | 父预留 + 子硬上限 + 取消树 |
| 日志膨胀 | 磁盘/恢复变慢 | 子会话独立文件；摘要回传 |
| 回放不确定 | 评测失效 | 记录 provider/model/prompt 版本；子会话 id 链 |
| handoff 信息丢失 | 子 agent 重复劳动 | 强制摘要 + 相关文件清单；父可读子日志 |

## 8. 里程碑

- **M4.1**：单层子代理（只读调研），独立 session，摘要回传。
- **M4.2**：写任务串行 + 工作区锁；handoff 契约固化。
- **M4.3**：任务图并行、预算传播、取消树。
- **M4.4**：续跑策略与计划事件。
- **M5**：跨机器/远程 agent（需要传输协议与信任模型，另立 ADR）。
