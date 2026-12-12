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

## 4. 调度与并发

M4 的最小调度器：

- **任务图**：节点 = 子任务；边 = 依赖。无依赖的只读任务可并行。
- **并发上限**：默认 4；每个子 agent 一个进程内协程（Promise），共享事件循环。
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
