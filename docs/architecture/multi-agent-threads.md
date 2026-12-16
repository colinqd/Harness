# 多线程协同（Capy 式）线程运行时

> 状态：L1 最小运行时已实现。对应代码 `packages/core/src/thread/`，CLI `packages/cli/src/thread.ts`，测试 `tests/thread.test.ts`。
> 本阶段只做**单进程运行时**：线程对象、事件日志、三种唤醒源、并发上限、重启恢复。跨机器、任务图、预算传播不在本阶段。

## 1. 目标

父线程把一个可独立完成的目标交给子线程，子线程在自己的工作区里完成，最后只交回一份结构化 Report。父线程不读子线程的过程日志；它可以从磁盘事件日志恢复，并在子线程完成、收到消息或定时器到期时被唤醒。

四个硬要求：

1. **Thread 是一等对象**：id、标题、父子关系、独立工作区、模型、事件日志路径、成本。
2. **状态由事件推导**：`working / waiting / idle / failed / archived`，没有 `setStatus()`；进程重启后从日志重建。
3. **唤醒源只有三种**：人/父线程消息、子线程完成、定时器。没有轮询循环，也没有调度数据库。
4. **Task 进、Report 出**：子线程只拿到 Task，父线程只消费 Report；中间过程不进入父上下文。

## 2. 与 subagent 的区别

| 维度 | subagent | thread（本骨架） |
| --- | --- | --- |
| 工作区 | 与父共享，没有独立 checkout | 每条线程一个独立 workspace；子线程优先 `git worktree`，失败退化为独立目录 |
| 事件日志 | 通常没有独立可恢复日志，只回摘要 | 每条线程一个 JSONL：`.harness/threads/<id>/events.jsonl` |
| 上下文 | 父的上下文可能被注入子过程 | 父只拿到 Report，不共享子上下文 |
| 生命周期 | 随父 turn 存活 | 可 waiting/idle，跨 turn、跨进程恢复 |
| 成本 | 汇总到父 | 每线程独立统计，Report 带成本；父的 `cost` 含全部子孙，`ownCost` 只含自己 |
| 唤醒 | 父等待子返回 | 事件驱动：消息 / 子完成 / 定时器 |
| 失败 | 父看到异常或空结果 | 子写 `failure`，父收到失败 Report，不会静默 |

一句话：**subagent 是“父进程里的一个并行函数”，thread 是“有自己工作区和日志的协作对象”。**

## 3. Thread 对象与状态机

```ts
interface Thread {
  id: string;
  title: string;
  parentId?: string;
  workspace: string;
  workspaceKind: "root" | "worktree" | "directory";
  model: string;
  eventLogPath: string;   // <threadRoot>/<id>/events.jsonl
  messages(): ThreadMessage[];
  readonly status: ThreadStatus;  // projection, never assigned
  readonly cost: ThreadCost;
}
```

`ThreadStatus` 五态：

```ts
type ThreadStatus = "working" | "waiting" | "idle" | "failed" | "archived";
```

```mermaid
stateDiagram-v2
  [*] --> working: thread(created) / run_started
  working --> waiting: waiting(reason, timerAt?)
  waiting --> working: wake(message|child_completed|timer)
  working --> idle: report(Report)
  working --> failed: failure(error)
  idle --> working: message
  failed --> working: message (retry)
  waiting --> archived: archived
  idle --> archived: archived
  failed --> archived: archived
  archived --> [*]
```

推导规则：顺序扫描事件，`run_started→working`、`waiting→waiting`、`wake→working`、`report→idle`、`failure→failed`、`archived→archived`；`archived` 是终态。`child_completed` / `child_failed` 本身不改父状态，它们后面的 `wake` 才把父从 waiting 拉回 working。

## 4. 事件日志

每条线程一个 append-only JSONL，`seq` 从 1，`at` 为 ISO 时间。目录布局：

```text
.harness/threads/
  <thread-id>/
    events.jsonl      # 唯一事实源
    workspace/        # 默认独立工作区（或外部 worktree 路径）
```

| 事件 | 关键字段 | 用途 |
| --- | --- | --- |
| `thread` | `id,title,parentId?,workspace,workspaceKind,model` | 头事件；`open()` 以它校验 |
| `task` | `task` | 子线程拿到的唯一输入 |
| `run_started` | `runner?` | 调度器占用并发额度、线程进入 working |
| `waiting` | `reason,timerAt?` | 进入 waiting；`timerAt` 是定时唤醒时刻；`queued: ...` 表示排队 |
| `wake` | `source: message\|child_completed\|timer, from?, detail?` | 三种唤醒源的统一落点 |
| `message` | `from: parent\|user\|child,text` | 人/父消息；可唤醒 waiting/idle |
| `child_spawned` | `childId,title` | 父记录“我起了谁” |
| `child_completed` | `childId,report` | **父只在这里消费 Report** |
| `child_failed` | `childId,error,report` | 失败也走 Report，不静默 |
| `report` | `report` | 子线程产出 |
| `failure` | `error` | 子线程失败/取消 |
| `ask` | `askId,ask` | 子线程请求父级拍板 |
| `child_ask` | `childId,askId,ask` | 父收到 ask |
| `ask_resolved` | `askId,decision,answer?` | 子记录 ask 已解决 |
| `ask_answered` / `ask_escalated` | `childId,askId,...` | 父自答 / 上报给用户 |
| `provider_usage` | `usage,model?,cost?` | 成本来源；`model` 让混合模型的线程能逐条定价（见 cost-and-pricing.md） |
| `archived` | `reason?` | 终态 |

没有调度数据库：`waiting + timerAt` 就是定时器；`listThreads()` 扫描目录即可重建所有线程。

## 5. 三种唤醒源

1. **人/父线程消息**：`sendMessage(threadId, text, "parent"|"user")`。写 `message`；若线程不在 working 且不在并发队列，追加 `wake(source:"message", from)`，状态回 working。
2. **子线程完成**：`complete(childId, report)` 写子的 `report`，再向父写 `child_completed` + `wake(source:"child_completed")`。失败走 `child_failed` + `wake`，父拿到的仍是一份 Report（`conclusion` 说明失败）。
3. **定时器**：`wait(threadId, reason, timerAt)` 写带 `timerAt` 的 waiting；`tick(now)` 扫描所有 waiting（跳过并发队列）且 `timerAt <= now` 的线程，追加 `wake(source:"timer", detail:timerAt)`。没有后台 scheduler；调用方按自己的节奏 tick。

`WakeSource` 只有三个值；父/用户消息的差异放在 `from` 字段，避免把“来源分类”和“谁发的”混成一个枚举。

## 6. Task、Report 与 Ask

### Task（父 → 子）

```ts
interface Task {
  goal: string;                 // 目标
  completionCriteria: string[]; // 完成标准，至少一条
  boundaries: string[];         // 不做什么
  prerequisites: string[];      // 可依赖的前提
}
```

`completionCriteria` 为空时 **createThread 直接报错**（`thread_invalid_task`）；父线程 spawn 子线程必须提供 Task，不允许“先跑起来再说”。

### Report（子 → 父）

```ts
interface Report {
  conclusion: string;      // 结论
  artifacts: string[];     // 产出路径
  asks: Ask[];             // 需要父级决定的事
  cost: ThreadCost;        // 输入/输出 token，可选美元
  notes: string[];         // 退化说明等
}
```

父线程只从 `child_completed.report` / `child_failed.report` 读取 Report；子线程的 `run_started`、消息、中间文件不会进入父上下文。`artifacts` 是路径字符串，不内联大内容。

### Ask（子 → 父，父决定自答或上报）

```ts
interface Ask {
  title: string;
  context: string;
  options: string[];   // 至少两个
  recommended: number; // options 下标，必须合法
}
```

- `ask(childId, ask)`：子日志写 `ask` 并进入 waiting；父日志写 `child_ask`。
- `resolveAsk(childId, askId, { answer })`：父自答，子 `ask_resolved` + `wake(source:"message", from:"parent")`。
- `resolveAsk(childId, askId, { escalate: true })`：父写 `ask_escalated` 并进入 waiting，把结构化 ask 交给用户。

## 7. 工作区与隔离

- 默认每条线程目录 `<workspace>/.harness/threads/<id>/`，其中 `events.jsonl` 是日志，`workspace/` 是独立工作区。
- **默认给一个 worktree**：当前目录在 git 仓库内时，用 `git worktree add -b harness/<id> <path> HEAD` 从当前 HEAD 拉一个分支，线程因此能看到仓库内容。为什么这是默认：真模型跑「读 README 总结一句」时，空目录只能得到「这里没有仓库」，等于白跑。
- 不在仓库内时退化为空目录，线程头写 `workspaceKind:"directory"`，CLI 打印「当前目录不是 git 仓库，线程工作区为空：<path>（用 --workspace <dir> 指定目录）」。不允许静默共享父目录，也不允许假装有仓库。
- 在仓库内但 `git worktree add` 失败时**也必须**说清原因：线程日志写 `workspace_fallback {path, reason}`（reason 是 git 的 stderr 原文，例如分支已存在），CLI 打印「工作区退化：git worktree 失败，改用空目录 …」加原因。E2E（`scripts/e2e-task.mjs`）在仓库内断言 `workspaceKind === "worktree"`，退化即失败并打印 reason——退化可以是用户可接受的降级，但绝不允许静默发生。
- `--workspace <dir>` 显式指定目录（`workspaceKind:"directory"`，该目录不会被 `thread rm` 删除）。
- `harness thread rm <id>`：删记录 + `git worktree remove --force` + 删 `harness/<id>` 分支；git 拒绝时只删记录，并把残留路径打印成 `leftover <path>`。跑着的线程必须先 cancel。
- 父日志只保留 `child_spawned` 与 `child_completed/child_failed` 摘要，不复制子过程事件。
- **运行留下的垃圾要报出来**：每次 run 前后各取一次 `git status --porcelain -uall`，把「本次新增的未跟踪文件」写成 `workspace_dirty {files:[{path,bytes,origin}]}`。**不自动删**——删掉 agent 写的东西是没人要求的破坏性动作。非 git 目录跳过（没有可比较的基线）。为什么要有：真模型跑完常把自己的临时测试文件留在 `tests/`，用户看到的是「它偷偷留了垃圾」，而 worktree 里这些文件在 `git add` 之前都是未跟踪状态，不说就没人知道。
- **临时文件约定写进系统提示**：`WORKSPACE_CONVENTIONS`（`packages/core/src/thread/conventions.ts`）拼进 `DEFAULT_SYSTEM_PROMPT`、`CHILD_SYSTEM_PROMPT`、`CREW_SYSTEM_PROMPT`、`SUBAGENT_SYSTEM_PROMPT` 与自动化提示——要求把 scratch 放进 `.harness/tmp/`（已建议 gitignore）、结束前删掉、不要在仓库根建文件、不要用 `_` 前缀或 `tmp` 前缀命名。子代理与子线程因此**天然继承**同一条约定，而不是靠父线程转述。
- **合并前还会再拦一次**：`allowedPaths`（见 `change-gate.md` §2.1）对分支改动的全部文件做 glob 匹配，越界即 `gate_path_not_allowed`。约定是「别做」，门禁是「不许」，两者都要有：只有约定，模型忘了就进主干；只有门禁，每一步都在撞墙。
- **每个文件要带来源**（`origin`）：运行时回读本次在该工作区跑过的会话日志，取成功的 `write`/`edit` 工具调用的 `path` 记为 `write`/`edit`（同一文件后写的工具胜出）；其余若本次跑过成功的 `bash` 记 `shell`，否则 `unknown`。这样任务要求建的 `src/format.js` 不会被说成「留下的垃圾」——它只是「已创建、未提交」；真正值得警觉的是「只有 shell 可能产生」的文件。CLI 收尾把两类分开写（shell 类在 TTY 下黄色），`harness web` 时间线只在出现 `shell`/`unknown` 时才把这条记录放进 `warn` 组。

## 8. 调度与并发

`ThreadRuntime` 是单进程调度器：

- 并发上限 `maxConcurrent`，默认 **3**，可通过构造参数或 `setMaxConcurrent()` 调整。
- 只有 `active`（已 `run_started`）的线程占额度；`waiting` 不占。
- 超过上限的线程写 `waiting` 事件，`reason` 以 `queued:` 开头，并进入内存队列；不是丢弃。
- 任一运行槽释放后 `pump()` 取出队首，写 `run_started` 并继续；`activeCount` / `queuedCount` 可观测。
- `cancel(threadId)`：运行中的线程 abort，写 `failure("cancelled")`；排队中的线程出队并写 failure；不会让父线程永远等待。

```mermaid
flowchart LR
  A["createThread(runner)"] --> B{"active < max?"}
  B -->|yes| C["run_started -> runner"]
  B -->|no| D["waiting(queued) -> queue"]
  C --> E["report / failure"]
  E --> F["active--, pump()"]
  F --> B
```

## 9. ThreadRuntime API

```ts
const runtime = new ThreadRuntime({
  workspaceRoot,
  threadRoot: join(workspaceRoot, ".harness", "threads"), // default
  maxConcurrent: 3,
});

const parent = runtime.createThread({ title: "重构权限层" });
const child = runtime.createThread({
  title: "调研 policy 模块",
  parentId: parent.id,
  task: {
    goal: "列出 policy 模块的 5 个风险点",
    completionCriteria: ["5 条风险点，每条有文件:行号"],
    boundaries: ["不改代码"],
    prerequisites: ["仓库已 checkout"],
  },
  runner: childRunner, // (thread, task, signal) => Promise<ReportInput | string>
});

runtime.getStatus(parent.id);  // { status:"waiting", messages, pendingTimer?, cost, eventLogPath... }
runtime.getStatus(child.id);   // { status:"working"|"queued"... }
runtime.sendMessage(child.id, "继续", "parent");
runtime.cancel(child.id);
runtime.tick();                // 定时器到点 -> wake(source:"timer")
await runtime.whenIdle();      // 队列与 active 都清空
runtime.listThreads();         // 状态 + 成本 + 事件日志路径
```

`runner` 是注入点：测试用 `MockProvider`，CLI 用配置的 provider。`ThreadRuntime` 不绑定 Agent 循环；真正的工具循环与预算传播是后续里程碑。

## 10. 重启恢复

事件日志是唯一事实源。新的 `ThreadRuntime` 实例不读内存：

- `listThreads()` 扫描 `<threadRoot>/*/events.jsonl`，逐条投影出 `status`、`cost`、`updatedAt`。
- `getStatus(id)` 返回 `messages()`（所有 `message` 事件）与 `pendingTimer`（最近一次 waiting 的 `timerAt`，且其后没有 wake）。
- 进程退出时正在 `working` 的线程，重启后仍显示 `working`（没有 report/failure）；`waiting` 的定时器可被新的 `tick()` 唤醒。
- 队列中的 runner 是内存回调，无法从磁盘重建；重启后线程保留 `waiting(queued)` 状态，但需要宿主重新安排 runner。这是本阶段的明确边界，文档与测试都不把它说成“自动续跑”。

## 11. CLI

```bash
harness thread new "summarize the repo"   # 创建并运行（默认 worktree），打印 id/status/workspace/log/report
harness thread rm <id>                    # 删记录并清理 worktree/分支
harness thread send <id> "continue"       # 发消息；waiting 线程会被唤醒
harness threads                           # 列出 id/status/成本/标题
harness thread logs <id>                  # 打印 JSONL 事件日志
harness thread cancel <id>                # 取消运行/排队
```

`harness thread new` 使用当前 workspace 的 provider；无 `OPENAI_API_KEY` 时自动回退 MockProvider。`HARNESS_THREAD_CONCURRENCY` 可覆盖默认并发 3。

## 12. 测试

`tests/thread.test.ts`（全部使用 MockProvider 或本地 runner，不联网）：

1. 两条线程并行，各自写自己的 `events.jsonl` 与 workspace。
2. 父 spawn 子 → 父 waiting；子写 Report → 父收 `child_completed` + wake。
3. 定时器到点 `tick()` 把 waiting 拉回 working，日志留 `wake(source:"timer")`。
4. 子 runner 抛错 → 子 failed；父收 `child_failed.report` + wake，不静默。
5. 重启：新 `ThreadRuntime` 从磁盘恢复 waiting 状态、消息与 `pendingTimer`；已完成线程恢复为 idle。
6. 并发上限：`maxConcurrent=2` 时第 3/4 条 waiting 排队，释放槽位后全部执行，没有丢弃。

## 13. 为什么先不做跨机器

- **工作区语义**：跨机器需要代码同步/远端 checkout、凭据与网络；本地 `git worktree` 已能验证隔离假设。
- **事件日志一致性**：跨机器需要传输、去重、冲突解决与可信时钟；本地单写者 append-only 是更小的正确性基础。
- **唤醒语义**：远端完成通知需要消息总线；本阶段三种唤醒源都能在本地事件日志内闭合。
- **成本归属**：跨机器会把 token/费用归属变成分布式问题；先把单机口径固定。

等本地协议稳定后，把 `ThreadStore` 换成远端实现、把 `wake` 换成消息总线事件即可；Task/Report/状态推导不需要改。

## 14. 非目标

- 不实现跨机器/远端 worktree。
- 不实现线程池优先级、配额与任务图；只有并发上限与 FIFO 队列。
- 不把子过程流式转发给父。
- 不替代 sandbox / safety.mode：线程工作区是文件边界，不是安全边界。
