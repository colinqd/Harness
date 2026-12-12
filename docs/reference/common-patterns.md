# 跨 Harness 通用模式清单

> **摘要**：把 15 个 harness 的实现拆开后，会反复看到 13 个模式：从最外层的 agent loop，到权限、压缩、恢复与评测。每条统一按"解决什么问题 / 代表实现 / 最小实现建议"三段写，目的是能直接映射到我们自己的设计，而不是做名词解释。代表实现都附一手来源，推断处单独标注。

## 读法

- "最小实现建议"默认按**一个季度内能落地**的粒度写：两到三句话，说清数据结构、触发点与失败行为。
- 模式之间有依赖：2、3、6 是 1 的扩展；7、8 依赖 2；10、11 依赖 1 的事件模型。建议按 1 → 2/3 → 10/11 → 6/7/8 的顺序实现。

## 1. Agent loop（turn / step）

- **解决什么问题**：把"模型只能一问一答"变成"能连续行动直到目标达成"，并给每一步一个可审计的边界。
- **代表实现**：dsh 把循环拆成 turn（一次输入领取到无欠账）与 step（一次模型请求 + 其工具执行），并在 `agent/pre-step`、`agent/request`、`tools/pre|execute|post` 留 waterfall 钩子（来源：docs/architecture.md#turn-flow）。Pi 的循环更朴素：消息进活动分支 → 请求 → 执行工具 → 有结果就再来一轮（来源：pi docs/how-pi-works.md）。Codex 用 Rust 的 app-server 把同一循环暴露给 TUI 与 exec 两种前端（来源：github.com/openai/codex）。
- **最小实现建议**：先定 `turn` 与 `step` 两个 id，所有事件都挂在其上；循环里只做四件事——组装请求、流式接收、执行工具、判断是否继续。把"是否继续"做成显式函数（工具结果欠账 / 新输入 / 终止策略），不要散落在 `while` 条件里。

## 2. 文件系统即外部记忆

- **解决什么问题**：上下文窗口装不下长任务的全部状态，且进程会重启；需要一个模型天生会用、人类也能检查的外部存储。
- **代表实现**：LangChain 把文件系统列为"最基础的 harness 原语"，理由是它可以增量写入、跨会话保留、作为多 agent 的协作面（来源：langchain.com/blog/the-anatomy-of-an-agent-harness）。Claude Code 用 `CLAUDE.md`/`AGENTS.md` 做持久指令，启动即注入（来源：code.claude.com/docs/en/memory.md）。WorkBuddy 把"写入"列为上下文工程五动作之首：目标、规则、环境、任务状态都显式写盘（来源：hub.baai.ac.cn/view/56311）。
- **最小实现建议**：约定三类文件——`AGENTS.md`（稳定规则）、`plan.md` 或 todo 文件（任务状态）、`notes/`（中间产物）。每次会话启动只注入前两类，第三类按需读；写入走原子替换，避免半写状态被下轮读到。

## 3. bash + 代码即通用工具

- **解决什么问题**：不可能为每个任务预置工具；给模型一台"计算机"，它可以自己写脚本组合出现场工具。
- **代表实现**：LangChain 称之为"给模型一台计算机"，并指出 bash 已成为自主解决问题的默认通用策略（来源：同上的 LangChain 文章）。dsh 的 bash 工具是执行器缝的消费者，每次调用解析一次 sandbox 策略，后台命令注册到通用 job 运行时（来源：docs/tool-catalog.md）。OpenCode 的 shell 以宿主权限运行，但用扫描器把命令拆成子命令做权限匹配（来源：opencode.ai/docs/permissions）。
- **最小实现建议**：提供 `bash`（POSIX）与 `pwsh`（Windows）二选一，不要同时暴露；每次调用带超时、输出上限与退出码。把"后台任务"做成独立 job 抽象（list/output/kill），不要让模型用 `&` 自己管进程。

## 4. 计划模式

- **解决什么问题**：长任务容易走偏或提前宣布完成；需要一个"先写方案、人批准、再执行"的软闸门。
- **代表实现**：dsh 的 `plan` 是 log-only 的 per-agent 状态，激活时注入 `plan:policy` prompt section，`exit_plan_mode` 要求提交以 `#` 开头的完整 Markdown 计划并走用户审批；它明确是"软引导"，真正的限制由 sandbox/approval 独立执行（来源：docs/subsystems/plan.md）。Cline 用 Plan/Act 双模把"想"和"做"分成两个可切换的 agent（来源：docs.cline.bot/core-workflows/plan-and-act）。OpenCode 的 plan agent 拒编辑普通项目文件，shell 仍受权限规则控制（来源：opencode.ai/docs/agents）。
- **最小实现建议**：计划状态存日志而非内存，恢复后仍生效；进入计划模式时只减权（禁写、命令需批准），不要加权。退出必须走一次人工批准，批准动作本身也落日志。

## 5. 子代理与并行

- **解决什么问题**：大读取会污染主上下文；独立子任务可以并行；主 agent 需要保留"指挥"的上下文预算。
- **代表实现**：Claude Code 的子代理在独立上下文窗口运行，只把摘要与小段元数据带回（来源：code.claude.com/docs/en/context-window.md）；它还提供 agent teams 与 dynamic workflows 做更大规模编排（来源：code.claude.com/docs/en/agents.md）。dsh 有 `subagent`/`subagent_fork`、`send_message`/`wait_agent`/`interrupt_agent`，以及 Team 任务板与 `ralph` 工作流（来源：docs/tool-catalog.md）。Capy 支持最多三层的子代理树（来源：docs.capy.ai/subagents）。
- **最小实现建议**：先做"一个父 → N 个子"的扁平树，子代理只回传结构化摘要（状态、结论、证据、下一步），不回传原始 transcript；父侧提供 send/wait/list 三个控制动作即可。并发上限与取消传播要在第一版就有，否则会出现孤儿进程。

## 6. hooks / middleware（含 Ralph loop 续跑）

- **解决什么问题**：模型行为不可靠，需要在固定生命周期点插入确定性逻辑：拦截危险命令、改写入参、补上下文、阻止提前结束。
- **代表实现**：Claude Code 的 PreToolUse hook 可以在权限规则之外再拦一次，hook 由 harness 执行而非模型（来源：code.claude.com/docs/en/permissions.md、hooks.md）。Capy 的 hooks 有六个点：sessionStart、userPrompt、beforeTool、afterTool、stop、beforeCompact，可返回 `block`/`input`/`context`，在独立 Node 子进程运行（来源：docs.capy.ai/plugins/hooks）。Ralph loop 是 stop 点的典型用法：拦截模型的退出，把原始目标重新注入一个干净上下文继续跑（来源：LangChain 文章；dsh 的 `ralph` 工具把它做成"每轮一个全新子会话 + 有界 handoff"，来源：docs/glossary.md）。
- **最小实现建议**：只开四个点——beforeTool、afterTool、stop、beforeCompact；handler 统一签名 `(event) => { block?, input?, context? }`，带超时与失败策略（fail-open 或 fail-closed 必须显式选）。Ralph 循环要设轮次上限与"无进展即停"的判据，否则会烧钱。

## 7. Context compaction 与微压缩

- **解决什么问题**：上下文会满，模型在长上下文里推理质量下降（context rot）；整段丢弃会丢事实，全量保留会爆窗。
- **代表实现**：LangChain 把压缩分为 compaction（接近满窗时摘要）与 tool call offloading（保留头尾 token、全文外置到文件系统）（来源：LangChain 文章）。dsh 的压缩是一个能力缝：`compaction/start|summary|end` 三个 log-only 事件包住整个操作，摘要是 `user/message` 上的 `surfaceOp: replace`，原事件仍在日志里；压缩前可选跑 tool-result pruner，失败恢复只在 surface generation 前进时重试（来源：docs/subsystems/compaction.md）。Claude Code 的 `/compact` 用结构化摘要替换对话，启动内容与 SessionStart hook 输出会重新加载（来源：code.claude.com/docs/en/context-window.md）。Pi 把摘要作为新条目插入会话树，原条目保留（来源：pi docs/how-pi-works.md）。
- **最小实现建议**：先做"微压缩"——单条工具结果超过阈值就截断并写盘，返回"已截断 + 总量 + 读取路径"；再做整段压缩，摘要是日志里的一条新事件而不是删除旧事件。压缩触发点放在请求组装前与上下文溢出错误后两处，且要有并发锁。

## 8. Skills（渐进披露）

- **解决什么问题**：工具与说明太多会挤占上下文、降低选择准确率；需要"先给目录，按需展开正文"。
- **代表实现**：LangChain 把 skills 定义为用渐进披露解决"启动即加载全部工具"的原语（来源：LangChain 文章）。Claude Code 启动时只加载 skill 描述，正文按需读（来源：code.claude.com/docs/en/skills.md）。dsh 的 `skill` 工具在加载后替换 catalog，并通过 `agent.inject()` 发通知（来源：docs/tool-catalog.md）。WorkBuddy 明确"先给名称与简述，再按任务加载详细说明"（来源：hub.baai.ac.cn/view/56311）。
- **最小实现建议**：skill 用目录 + `SKILL.md`（front-matter 含 name/description/触发词）；启动只注入 name 与一行描述，模型调用 `skill` 工具时才读正文与附属文件。把 skill 的加载做成一次事件，方便 UI 展示"当前生效的技能"。

## 9. MCP

- **解决什么问题**：外部系统（GitHub、Jira、数据库）接入不该每个 harness 重写一遍；需要标准协议与权限边界。
- **代表实现**：Claude Code 把 MCP server 当工具来源，但 MCP 工具在权限规则里用 `mcp__<server>__<tool>` 命名，且 deny 规则可整段禁用（来源：code.claude.com/docs/en/permissions.md）。dsh 的 MCP client 以配置行挂载，无配置时不注入任何工具或 prompt（来源：docs/subsystems/mcp.md）。goose 直接把 extensions 定义为 MCP server（来源：goose-docs.ai/docs/getting-started/using-extensions）。Capy 对新增 MCP server 走审批（来源：docs.capy.ai/threads）。
- **最小实现建议**：MCP client 做成可选插件，启动时只连显式配置的 server；工具名统一加 `mcp__<server>__` 前缀以便权限规则匹配。连接失败要降级为"该 server 不可用"，不要阻塞整个会话启动。

## 10. 分级权限审批

- **解决什么问题**：既要让 agent 自主干活，又不能让一次误判造成不可逆损失；需要可解释、可组合、默认安全的授权模型。
- **代表实现**：Codex 用 `approval_policy`（unless-trusted/on-request/never）× `sandbox_mode`（read-only/workspace-write/danger-full-access）两个正交维度，外加 execpolicy 的命令前缀规则（来源：codex-rs/prompts/templates/permissions/）。Claude Code 用 `deny > ask > allow` 的规则顺序 + 权限模式，裸工具名 deny 会把工具移出上下文（来源：code.claude.com/docs/en/permissions.md）。dsh 把沙箱档位与审批策略打包成 permission preset，审批结果是闭集且 `allowed-once` 是唯一授权，缺应答即 `unavailable` 并拒绝（来源：docs/subsystems/approval.md、permission-presets.md）。Trae 的三档 + Custom 把 Auto 模式交给内置 LLM Guardian 逐条判定（来源：docs.trae.ai/ide/permission-and-approval）。
- **最小实现建议**：三个维度分开建模——能力（工具/路径/域名）、档位（沙箱模式）、策略（ask/never/auto）。规则匹配顺序写死为 deny → ask → allow，且"无规则"与"规则不可判定"都要落到 ask 或 deny，不允许静默放行；每次决策写一对审计事件（asked/decided）。

## 11. Session 恢复与事件溯源

- **解决什么问题**：进程会崩、用户会关电脑、任务要跨天；恢复必须精确到"模型当时看到了什么"，否则重放会漂移。
- **代表实现**：dsh 的会话日志是 append-only 的 `SessionEvent` 流，`deriveMessages()` 投影模型历史，格式带版本与相邻迁移链；"Model-visible means logged"是硬约束（来源：docs/architecture.md#session-log）。Pi 的会话是按树存储的 JSONL，每个条目有 id 与 parent，可从任意节点继续或 fork（来源：pi docs/how-pi-works.md）。OpenHands 用事件流承载动作、会话持久化负责恢复（来源：docs.openhands.dev/sdk/guides/convo-persistence）。
- **最小实现建议**：日志条目只追加、带单调序号与 schema 版本；恢复时先校验版本再投影，迁移写成 `vN -> vN+1` 的独立函数。把"模型请求"本身也记成事件（含 system、工具清单、参数），否则无法解释线上 diff。

## 12. Eval 与可观测

- **解决什么问题**：harness 改动（换个工具名、改 patch 格式、改压缩策略）会显著改变模型表现；没有评测就只能凭感觉迭代。
- **代表实现**：LangChain 指出同一模型换 harness 后 Terminal Bench 2.0 排名会大幅变化，并给出"只改 harness 从 Top 30 到 Top 5"的案例（来源：LangChain 文章）。dsh 用 OTel 上传会话遥测（默认 `FEEDBACK_ONLY`），并有 Trajectory 视图做逐请求 token/耗时/TTFT 检查（来源：docs/subsystems/otel.md、packages/client/ui-trajectory/README.md）。WorkBuddy 把反馈分成计算型（LSP、类型检查、linter、测试）与推断型（review agent、AI judge），优先用确定性信号（来源：hub.baai.ac.cn/view/56311）。
- **最小实现建议**：先埋三类指标——每 turn 的 token/耗时/工具成功率、每次压缩的压缩比与信息损失抽检、每个任务的"是否一次通过"。评测集用真实仓库任务（10-30 条）而不是合成题，跑 harness A/B 时固定模型与提示。

## 13. 插件化能力装配（补充）

- **解决什么问题**：同一套内核要服务 CLI、IDE、云、SDK 多种形态，且不同客户要不同工具集；硬编码组合会让分支爆炸。
- **代表实现**：dsh 用 profile + bundle + patch 三层组合，patch 按 row id 替换整份配置（来源：docs/architecture.md#profiles-and-bundles）。goose 把运行时抽成 oi-kit，goose 本身只是其中一个装配（来源：goose README）。OpenClaw 用插件 SDK + ClawHub 分发（来源：github.com/openclaw/openclaw）。
- **最小实现建议**：把"能力清单"做成数据（YAML/JSON 行），启动时按层合并；每行有稳定 id 与整份 config，覆盖即替换。先支持"禁用/替换"两种操作，不要一上来做深度合并。

## 对我们自己的 harness 的启示

1. **按依赖顺序实现**：loop → 日志/事件 → 权限三件套 → 压缩 → 子代理/技能，前一步的抽象不稳，后一步一定返工。
2. **每个模式都要有失败行为**：审批无应答、压缩失败、MCP 连不上、子代理崩溃，默认行为必须写进设计文档，否则实现者会各自发明。
3. **评测集与日志同期建设**：没有"模型当时看到什么"的记录，eval 只能测最终结果，无法定位是 harness 还是模型的锅。
4. **只抄机制，不抄名词**：turn/step、effect、seam 这些词在本项目里要重新定义，避免团队用 dsh 的语义讨论我们自己的代码。

## 来源

- LangChain《The Anatomy of an Agent Harness》：https://www.langchain.com/blog/the-anatomy-of-an-agent-harness
- dsh 架构与子系统：https://github.com/deepseek-ai/deepseek-harness/tree/master/docs
- dsh 工具目录：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-catalog.md
- Claude Code 文档：https://code.claude.com/docs/en/permissions.md 、https://code.claude.com/docs/en/context-window.md 、https://code.claude.com/docs/en/hooks.md
- Codex 仓库：https://github.com/openai/codex
- OpenCode 权限：https://opencode.ai/docs/permissions/
- OpenHands SDK：https://docs.openhands.dev/sdk/guides/convo-persistence
- Pi：https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/how-pi-works.md
- Cline：https://docs.cline.bot/core-workflows/plan-and-act
- goose：https://goose-docs.ai/docs/getting-started/using-extensions
- Trae：https://docs.trae.ai/ide/permission-and-approval
- Capy：https://docs.capy.ai/plugins/hooks 、https://docs.capy.ai/subagents
- WorkBuddy 复盘：https://hub.baai.ac.cn/view/56311
