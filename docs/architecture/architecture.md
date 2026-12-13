# 总体架构

> 状态：M0（可运行骨架）+ M0.5（执行后端）。本文描述当前代码的真实分层，以及有意留到后续里程碑的部分。每个“为什么”都对应一个真实约束；代价写在每节末尾。

## 1. 目标与不变量

harness 是一个跑在用户机器上的终端编码代理。M0 只解决一件事：**把一次用户请求变成可审计、可恢复、可替换模型的工具调用循环**。

四条不变量：

1. **工作区是唯一文件边界。** 所有文件工具把路径解析到工作区根目录内；bash 的 cwd 固定为工作区根目录，做静态逃逸检查，并通过 SandboxBackend 执行。
2. **事件日志是唯一会话真相。** 内存里的消息只是日志的投影；恢复、回放、fork 都从 JSONL 重建。
3. **所有工具调用经过权限层。** 工具注册表本身不判断风险；Agent 在调用前向 `PermissionEngine` 要一个决定。
4. **core 不依赖 CLI。** `@harness/core` 可在 REPL、headless、测试、未来的 HTTP 服务中复用；`@harness/cli` 只负责参数、渲染和审批交互。

## 2. 分层与组件

```mermaid
flowchart TB
  subgraph Surface["交互层 packages/cli"]
    REPL["REPL\n(args / 渲染 / 审批)"]
    HEADLESS["headless\n单次运行"]
  end

  subgraph Core["核心 packages/core"]
    AGENT["Agent\n循环 / 步骤预算 / 中断"]
    CTX["ContextManager\n预算 / 压缩"]
    PERM["PermissionEngine\n策略 + 审批 + 审计"]
    REG["ToolRegistry\n校验 / 执行 / 结果预算"]
    SBOX["SandboxBackend\n受限直跑 / 未来沙箱"]
    SESSION["Session + SessionStore\nappend-only JSONL"]
    PROV["Provider 接口"]
  end

  subgraph Adapters["适配器"]
    OPENAI["OpenAI 兼容\nchat/completions"]
    MOCK["Mock\n确定性脚本"]
    TOOLS["内置工具\nread/write/edit/list/glob/bash"]
    FS["工作区文件系统\n.harness/sessions + overflow"]
  end

  REPL --> AGENT
  HEADLESS --> AGENT
  AGENT --> CTX
  AGENT --> PERM
  AGENT --> REG
  AGENT --> SESSION
  AGENT --> PROV
  PROV --> OPENAI
  PROV --> MOCK
  REG --> TOOLS
  AGENT --> SBOX
  TOOLS --> SBOX
  TOOLS --> FS
  SESSION --> FS
  PERM -. "路径 / 命令钩子" .-> TOOLS
```

### 组件职责

| 组件 | 职责 | 明确不负责 |
| --- | --- | --- |
| `Agent` | 驱动一次 turn：取上下文、调 provider、执行工具、落事件 | 不认识具体工具，不解析路径 |
| `ContextManager` | 按 token 预算裁剪消息、微压缩旧工具输出 | 不决定保留哪一轮业务语义 |
| `PermissionEngine` | 把 policy 的 allow/ask/deny 变成可执行决定，调用审批，写审计 | 不实现沙箱 |
| `ToolRegistry` | 注册、zod 校验、执行、异常归一、大输出落盘 | 不做权限判断 |
| `SandboxBackend` | 执行命令：realpath、树回收、输出预算、env 白名单 | 不做策略审批；restricted-direct 不是安全沙箱 |
| `Session` / `SessionStore` | 追加事件、投影消息、恢复、fork、列表 | 不做压缩（压缩也记成事件） |
| `Provider` | 把消息 + 工具 schema 变成一次模型补全 | 不执行工具，不管理会话 |
| CLI | 参数、stdout/stderr 分工、审批问答、REPL 命令 | 不含业务规则 |

## 3. 一次 turn 的时序

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 / 脚本
  participant CLI
  participant A as Agent
  participant S as Session(JSONL)
  participant C as ContextManager
  participant P as Provider
  participant PE as PermissionEngine
  participant T as Tool

  U->>CLI: 输入 prompt
  CLI->>A: runTurn(prompt, signal)
  A->>S: append user_message
  loop 直到没有 tool_call 或达到 maxSteps
    A->>S: 读取事件并投影为 messages
    A->>C: fit(messages, tokenBudget)
    C-->>A: 裁剪后的消息 + 压缩摘要
    A->>P: complete(system, messages, tool specs)
    P-->>A: assistant blocks + usage
    A->>S: append assistant_message
    alt 有 tool_call
      A->>PE: authorize(tool, input, callId)
      PE->>T: 路径 / 命令静态检查（policy）
      PE-->>A: allow / deny / ask→审批结果
      A->>S: append permission_asked / permission
      alt allowed
        A->>T: execute(validated input)
        T-->>A: ToolResult
        A->>S: append tool_result
      else denied
        A->>S: append tool_result(isError=true)
      end
    else 没有 tool_call
      A->>S: append turn_end(completed)
    end
  end
  A-->>CLI: TurnResult(reason, text, steps, usage)
  CLI-->>U: 最终文本 / 退出码
```

要点：**先落日志，再继续**。assistant 消息、权限决定、工具结果各自成为事件；即使进程随后崩溃，恢复时也能看到“模型说过什么、工具做没做”。

## 4. 依赖方向

```mermaid
flowchart LR
  CLI["@harness/cli"] --> CORE["@harness/core"]
  CORE --> ZOD["zod"]
  CORE --> NODE["node:fs / child_process / crypto"]
  AGENT["agent/agent"] --> CTX["context/manager"]
  AGENT --> PERM["permissions/engine"]
  AGENT --> REG["tools/registry"]
  AGENT --> SESSION["session/store"]
  AGENT --> TYPES["types.ts"]
  PERM --> POLICY["permissions/policy"]
  POLICY --> GUARD["tools/path + bash-guard"]
  REG --> BUILTIN["tools/builtin/*"]
  BUILTIN --> SANDBOX["sandbox/restricted-direct"]
  SESSION --> LOG["session/event-log"]
```

规则：

- 依赖只能向下，不能反向：`tools` 不 import `permissions`，`session` 不 import `agent`。
- 类型集中在 `types.ts`，适配器只依赖接口，不互相依赖。
- CLI 是唯一知道 `process.stdout` / `readline` 的层。
- `permissions/policy.ts` 复用 `tools/path.ts` 与 `tools/bash-guard.ts` 做预检，这是“策略知道工具风险”的唯一跨界点；工具执行器自己也会再校验一次路径（纵深防御）。

## 5. 为什么这样切

**为什么 core / cli 两个包，而不是单包？** M0 的复用场景已经存在：vitest 直接驱动 core，未来还要加 HTTP/IDE 前端。两个包足以验证边界，又不会让人花时间维护 8 个包的发布关系。

**为什么把权限放在 Agent，而不是工具内部？** 权限是“这次调用是否被允许”的会话级决策，需要审批交互和审计；工具只应该关心“参数合法时怎么做”。这样新增工具不需要重复实现审批。

**为什么会话日志独立于 provider 格式？** 日志记录 provider 中立的 `ContentBlock`。换模型、换厂商、甚至换语言实现时，历史仍然可读。代价是每次调用 provider 要做一次格式转换（`toOpenAIMessage`）。

**为什么 M0 不做子代理、插件、沙箱？** 它们各自会引入新的状态维度（多写者、动态代码、内核隔离），在单写者日志和权限模型稳定之前做，会把错误固化进 schema。M0 的验收是“一条 turn 可信地跑完”，不是功能清单。M1 已落独立 worktree + 独立事件日志的 thread 运行时（`packages/core/src/thread/`），带 CLI、并发上限与重启恢复；尚未接入 Agent 工具循环与跨机器调度，详见 [multi-agent-threads](multi-agent-threads.md)。

## 6. 代码地图

| 路径 | 内容 |
| --- | --- |
| `packages/core/src/agent/agent.ts` | 主循环、turn 状态、事件发射 |
| `packages/core/src/context/manager.ts` | token 估算、阈值压缩、微压缩 |
| `packages/core/src/permissions/` | policy、engine、审计记录 |
| `packages/core/src/tools/` | 注册表、路径守卫、bash 守卫、六个内置工具 |
| `packages/core/src/cost.ts`、`pricing.ts`（成本与价格表）
`packages/core/src/session/` | 事件类型、JSONL 解析、Session/Store |
| `packages/core/src/thread/` | Thread 事件日志、状态推导、Task/Report、三种唤醒 |
| `packages/core/src/subagents/` | spawn_subagent、冷启动子代理、深度/并发/失败 Report |
| `packages/core/src/crew/` | L3 Task/Report/ask/owner 契约与纯函数校验 |
| `packages/core/src/instructions/` | L5 指令分层、glob 作用域、预算截断、技能索引 |
| `packages/core/src/gate/` | L4 变更门禁、local 适配器、GitHub 空壳 |
| `packages/core/src/automations/` | L6 间隔/每日调度、持久化、tick 去重与补偿 |
| `packages/core/src/providers/` | OpenAI 兼容适配器、Mock provider |
| `packages/cli/src/` | 参数、REPL、headless、渲染 |
| `packages/core/src/sandbox/` | 执行后端接口、受限直跑、树回收、输出预算 |
| `tests/` | 189 个行为测试，全部离线 |

## 7. 已知代价与下一步

- 单进程、单写者：thread 运行时已有独立日志、并发上限与 FIFO 队列（默认 3），但没有优先级/任务图，跨机器未做；父进程内的 Agent 仍串行。
- `ThreadSupervisor.runChild` 目前只把 Task 交给 provider 并收集文本 Report；子线程的工具循环与预算传播是 M1/M4。
- bash 走 `SandboxBackend`（默认 restricted-direct），有 realpath、树回收、64KB 落盘、env 白名单；仍**不是安全沙箱**，真正的隔离（bwrap/容器/job object）放在 M2，见 [sandbox-backend](sandbox-backend.md)。
- 流式输出默认开启：`Provider.complete` 通过 `onDelta` 转发增量（`assistant_delta`），返回值仍是完整消息，日志按完整消息落盘；`--no-stream` 关闭。
- token 估算是字符启发式，不是真实 tokenizer；对中文更保守，但会浪费预算。
- 会话日志没有 schema 迁移器，只有 `v: 1` 字段；M2 前保持向后兼容的加法式演进。
