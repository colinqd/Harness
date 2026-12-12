# 主流 Agent Harness 全景对比

> **摘要**：把 15 个 agent harness 放在同一张表里对照后会发现，模型之外的循环、工具、上下文管理、权限、持久化与扩展机制，才是工程差异所在。本文先给一张横向总表，再单列"保护与禁止"一节，最后逐个项目点评。星级与下载量采集于 2026-12-12，来源为 GitHub REST API 与 npm registry；事实与推断分开标注。

## 口径与数据说明

"Harness = 模型之外的一切"这一定义取自 LangChain 的《The Anatomy of an Agent Harness》（2026-03-10，https://www.langchain.com/blog/the-anatomy-of-an-agent-harness ）。本文按这一定义选取对象：能独立跑 agent 循环、带工具与权限层的产品，而非 agent 框架或纯编辑器。

- **星级**：`api.github.com/repos/<owner>/<repo>` 的 `stargazers_count`，读取时间 2026-12-12。
- **下载量**：npm `api.npmjs.org/downloads/point/last-week/<pkg>`，区间 2026-12-05 至 2026-12-11。
- **标注约定**：正文中"来源称"表示有一手文档或代码支撑；"推断"表示我的判断；"待验证"表示我没能直读一手页面，并给出验证路径。
- 闭源产品（Cursor、Trae、WorkBuddy、Capy、Claude Code 本体）没有可比的开源指标，只用官方文档说明机制。

## 总览表

| 项目（出品方） | 语言/许可 | 架构风格 | 扩展点 | 上下文与压缩 | 子代理/编排 | 持久化与可观测 | 模型支持 | 适用场景 |
|---|---|---|---|---|---|---|---|---|
| **dsh**（DeepSeek AI） | TS / MIT | Cordis 微内核，"一切皆插件"，profile + bundle 分层组合 | Cordis 插件与 bundle、MCP、skills、plugin_manager | append-only 日志派生上下文；压力/溢出压缩、工具结果裁剪、图像外置 | subagent、subagent_fork、send_message、Agent Teams、Ralph、workflow | 版本化 JSONL 会话日志、投影、OTel、Trajectory 视图 | DeepSeek 默认，适配器可换 | 自建/白标 harness、插件生态 |
| **Claude Code**（Anthropic） | TS / 专有 | CLI 单体 + 工具/权限层，另有 Agent SDK | CLAUDE.md、skills、subagents、hooks、plugins、MCP | 自动压缩 + `/compact` 结构化摘要；子代理隔离大读取 | subagents、agent teams、dynamic workflows、worktrees | 本地 transcript、resume、hooks 审计 | Anthropic 系（Bedrock/Vertex） | 终端/IDE 日常开发 |
| **Codex CLI**（OpenAI） | Rust / Apache-2.0 | Rust CLI + app-server + 原生沙箱执行器 | AGENTS.md、skills、MCP、exec policy、受管 hooks | 自动 compact（仓库内含 compact 提示模板）、resume | orchestrator 模板；子代理深度待验证 | rollout trace、会话恢复 | OpenAI，兼容端点 | 终端、CI、云任务 |
| **OpenCode**（anomalyco） | TS / MIT | client/server，TUI + 桌面 + SDK | agents、plugins、MCP、LSP、skills | 会话压缩；provider 无关 | build/plan/general 子代理 | 本地会话、share 链接 | 多 provider（models.dev） | 开源、可换模型 |
| **OpenHands**（OpenHands） | TS + Python / MIT | agent server + 沙箱 workspace，SDK 化 | Software Agent SDK、skills、plugins、MCP、hooks | condenser（摘要压缩） | 多 agent 委托（SDK） | 事件流、会话持久化、浏览器录制回放 | LiteLLM 多模型 | 容器内自主开发、云端 |
| **Pi**（Earendil） | TS / MIT | 极简内核 + 扩展，刻意不做大而全 | extensions、skills、prompt templates、Pi packages | 摘要条目压缩；会话树 | **无内置子代理**（设计取舍） | JSONL 会话树、分支/fork、RPC 与 TS SDK | 多 provider | 想改造小内核的人 |
| **Cline**（Cline） | TS / Apache-2.0 | IDE 扩展 + CLI + SDK + 桌面 | .clinerules、skills、MCP、plugins、hooks | 上下文窗口管理、checkpoints | 多 agent teams（SDK/云） | 本地任务、checkpoints、云沙箱 | 多 provider | IDE 内人机协同 |
| **goose**（AAIF/Linux 基金会） | Rust / Apache-2.0 | 桌面 + CLI；以 ACP 作为后端；oi-kit 组件化 | extensions（即 MCP）、recipes、subagents | 自动压缩 | subagents、recipes | 会话持久化、ACP 事件 | 多 provider | 本地自动化、嵌入自有应用 |
| **Aider**（Aider-AI） | Python / Apache-2.0 | 终端结对编程 | 编辑格式、lint/test 命令、`/run` | repo map 选文件；压缩能力待验证 | 无 | git 自动提交、`/undo` | 多 provider | 小步结对编辑 |
| **Gemini CLI / Antigravity CLI**（Google） | TS / Apache-2.0（Gemini CLI） | ReAct CLI；Antigravity 为 agent-first IDE + CLI | GEMINI.md、skills、hooks、MCP、extensions | checkpointing、压缩 | subagents（Gemini CLI） | 会话恢复、checkpoint | Gemini 系 | Google 生态 |
| **OpenClaw**（OpenClaw Foundation） | TS / MIT | 常驻 Gateway + 多渠道 + 设备节点 | tools、skills、plugins、ClawHub | 会话与记忆（细节待验证） | 多 agent/子代理（待验证） | 本地状态、网关 | 多 provider，harness 可插 | 个人助理、跨渠道 |
| **Cursor**（Anysphere） | 闭源 | IDE + Agent/后台代理 | rules、hooks、MCP、plugins | 自动摘要（待验证） | 后台/多 agent | 本地 + 云 | 多 provider | IDE 内 AI 开发 |
| **WorkBuddy**（腾讯） | 闭源 | 桌面工作台 + Web，多任务并行 | skills、MCP、connectors、plugins | 五类上下文动作、渐进加载、截断 | 多任务并行、Teams 分工 | 本地文件、任务记录 | 多模型（待验证） | 办公交付物 |
| **Trae**（字节跳动） | 闭源 | IDE + Agent 窗口 + SOLO 模式 | skills、MCP、规则、插件 | 上下文管理（细节待验证） | 多 agent 并行、云任务 | 本地 + 云任务 | 多 provider | IDE/任务型开发 |
| **Capy**（Capy） | 闭源 SaaS | 线程 + 子代理 + Captain；云 VM 或本机设备 | skills、MCP、plugins + hooks、Drive | 压缩细节待验证；子代理隔离上下文 | 三层子代理、Captain 编排 | 云端 thread 记录、PR/CI 唤醒 | 多 provider（含订阅） | 团队并行交付 |

## 规模数据（2026-12-12）

| 项目 | GitHub stars | npm 周下载 | 备注 |
|---|---|---|---|
| dsh | 293,757 | 711,020 | `@deepseek-ai/dsh`；2026-08 首发 |
| Claude Code | 159,042 | 11,714,455 | `@anthropic-ai/claude-code`；本体闭源 |
| Codex CLI | 138,035 | 29,838,920 | `@openai/codex`，Rust 重写后下载最高 |
| OpenCode | 232,570 | 3,219,263 | `opencode-ai` |
| OpenHands | 95,404 | — | Python 包走 PyPI，未采集 |
| Pi | 126,864 | 427,565 | 旧 scope `@mariozechner/pi-coding-agent`；新包为 `@earendil-works/...` |
| Cline | 72,194 | 212 | `@cline/cli` 下载量不代表安装量，以 stars 为准 |
| goose | 57,560 | — | 二进制/安装脚本分发 |
| Aider | 50,445 | — | PyPI 分发；最后 push 2026-05-22 |
| Gemini CLI | 109,910 | 620,993 | `@google/gemini-cli` |
| Antigravity CLI | 3,381 | — | 数字来自 Revyl（2026-12-01），未自采 |
| OpenClaw | 396,034 | — | 安装脚本/npm `openclaw`，未采集下载 |
| Cursor | — | — | 闭源；`cursor/cursor` 仓库非产品源码 |
| WorkBuddy | — | — | 闭源桌面应用 |
| Trae | — | — | 闭源；`bytedance/trae-agent`（12,245★）是另一开源项目 |
| Capy | — | — | 闭源 SaaS |

> 说明：stars 来自 GitHub REST API，npm 下载为 last-week（2026-12-05 至 12-11）。闭源产品没有可比的开源指标，留空而不是估算。


## 保护与禁止要点

这一节只写可被检验的机制，供 HARN-3 深挖时作为索引；每条都能在对应文档里找到原文。逐项深挖（默认策略清单、失效模式、落地清单）见同目录的 [guardrails-report.md](./guardrails-report.md)。

| 项目 | 核心机制 | 默认姿态与禁区 |
|---|---|---|
| **dsh** | 沙箱三档 `read-only` / `workspace-write` / `danger-full-access`，审批策略 `ask` / `never`，二者打包成 permission preset；审批结果闭集且 fail-closed | 默认写入限制在工作区并询问；审批无应答即视为不可用（拒绝）；`plugin_manager` 需 full-access 或单次批准；网络不在沙箱词表内（来源：docs/subsystems/sandbox.md、approval.md、permission-presets.md） |
| **Claude Code** | 权限模式（manual/acceptEdits/plan/auto/dontAsk/bypassPermissions）+ 规则 `deny > ask > allow` + PreToolUse hook 可拦截；可选 Bash 沙箱 | 规则由 harness 执行而非模型；裸工具名 deny 会把工具从上下文移除；Bash 沙箱默认关闭，官方明说不是安全边界（来源：code.claude.com/docs/en/permissions.md、sandboxing.md） |
| **Codex CLI** | `approval_policy`（unless-trusted/on-request/never）+ 沙箱三档（read-only/workspace-write/danger-full-access）+ execpolicy 命令前缀规则 | Linux 用 bubblewrap+seccomp，文件系统默认 `--ro-bind / /`，`.git`、`.codex` 被重新挂为只读；受限网络策略直接拦网络系统调用（来源：codex-rs/linux-sandbox/README.md、prompts/templates/permissions/*） |
| **OpenCode** | 有序规则 `allow/deny/ask`，**最后匹配者胜**；动作覆盖 read/edit/shell/subagent/skill/webfetch 等 | 文档写"无规则匹配即 `ask`"，但每个 agent 都带一条 `* → allow` 的基线规则，实际只对 `.env` 读取提问；`external_directory` 默认允许；shell 以宿主权限运行，扫描器对 `eval` 等动态命令判为不可分析并拒绝（来源：opencode.ai/docs/permissions） |
| **OpenHands** | confirmation policy（Always/Never/ConfirmRisky）+ LLM security analyzer 评风险；Docker workspace 隔离 | 默认推荐 Docker 沙箱；`ConfirmRisky` 依赖分析器打分；分析器不可用时按策略回退（来源：docs.openhands.dev/sdk/guides/security.md、docker-sandbox.md） |
| **Pi** | 无内置沙箱；项目 trust 决定是否加载项目资源；扩展与工具以进程权限执行 | 官方定位是"用你的用户权限跑"，安全靠容器化（可选）；扩展在进程内执行，无隔离（来源：pi docs/how-pi-works.md、containerization.md） |
| **Cline** | 按工具调用逐项 auto-approve（读/写/命令/浏览器/MCP），另有 YOLO 全放行 | 没有固定 allowlist：由模型给命令标"安全/需批准"，官方明说只是示例不是保证；工作区外读写要单独开关（来源：docs.cline.bot/features/auto-approve） |
| **goose** | 三种模式：Completely Autonomous（默认）/ Manual Approval / Smart Approval，另有工具级权限 | 默认自治；审批只针对被判为 write 的工具，读写分类由模型判断、属 best-effort（来源：goose-docs.ai/docs/guides/managing-tools/goose-permissions） |
| **Aider** | 不做沙箱；每次修改自动 git commit，`/undo` 回退 | 安全靠可回滚而非隔离；shell 命令需显式 `/run`、`/test` 才执行（来源：github.com/Aider-AI/aider README） |
| **Gemini CLI / Antigravity**（Google） | Gemini CLI：审批模式 `default` / `auto_edit` / `plan`，可 `--yolo`；沙箱可选，支持 Seatbelt、Docker/Podman、Windows 原生、gVisor、LXC。Antigravity：终端沙箱默认开启；`allow/ask/deny` 规则且 **Deny > Ask > Allow**；权限授予动态填充沙箱读写路径与出网白名单 | Gemini CLI 沙箱默认不开、受信目录默认关闭；Antigravity 沙箱默认只能访问工作区与系统临时目录、无网络，越界命令需出沙箱执行并获批（来源：docs/cli/sandbox.md、docs/reference/configuration.md、antigravity.google/docs/permissions、/docs/sandbox） |
| **OpenClaw** | 主会话工具直接跑在宿主，除非配置 sandboxing；未知私聊默认走配对审批 | 官方安全指南要求把入站消息当不可信输入；远程暴露 Gateway 前必须读 exposure runbook（来源：OpenClaw README、docs.openclaw.ai/gateway/security） |
| **Cursor** | `sandbox.json` 三档：`workspace_readwrite` / `workspace_readonly` / `insecure_none`；macOS 用 Seatbelt | 沙箱内只能读写工作区与 `/tmp`、读文件系统，**不能出网、不能读 cursorignore 的文件**；越界需批准；企业策略与硬编码规则不可被本地文件削弱（来源：cursor.com/docs/reference/sandbox.md、Cursor 2.0 沙箱公告） |
| **WorkBuddy** | 两档：Default Permissions 与 Full Access | 默认在工作区内高效执行，跨越重要边界的高风险操作要确认；Full Access 只建议用于可信、可恢复、隔离的任务（来源：workbuddy.ai/docs/zh/workbuddy/Overview） |
| **Trae** | 三档 Manual Approval / Auto Approval / Full Access，另有 Custom；沙箱 + 命令 allowlist + 危险命令拦截 | 前两档默认开沙箱；Auto 模式由内置 LLM Guardian 逐条判定（自定义模型时改由该模型判定）；Full Access 关沙箱、关检查、不审批；美国区不可用 Auto（来源：docs.trae.ai/ide/permission-and-approval、/ide/sandbox） |
| **Capy** | 云线程各自独立 VM；设备线程以你的身份读写文件；设备接入、MCP server、合并 PR 都要显式批准 | 官方明说"链接的文件夹不是沙箱"；合并只在用户当次要求时执行，无长期授权（来源：docs.capy.ai/admin/security、/faq、/pull-requests） |

## 逐个点评

**dsh（DeepSeek AI）**：把 harness 本身做成插件树，连 agent loop、工具注册表、会话日志都是可替换插件，这在 15 个对象里是唯一的彻底做法。代价是概念密度高：profile、bundle、patch、preset、scope 五套名词要先学。它最强的是"模型可见即可重放"——会话日志是唯一事实源， inspect、replay、fork 都从日志派生。当前是 developer preview，npm `latest` 仍是 `0.2.2-rc.5`，破坏性变更写在 README 里。适合做二次开发底座，不适合直接当成品用。

**Claude Code（含 Agent SDK）**：产品成熟度最高，权限模型也最细：deny/ask/allow 三层规则、通配符与参数匹配、PreToolUse hook、六种权限模式，几乎覆盖了企业能提出的所有约束。它的取舍是"默认不做系统级隔离"——Bash 沙箱要手动开，官方还明确说它不是安全边界，真正的隔离要靠容器或 VM。Agent SDK 把同一套工具与权限以编程方式暴露（`canUseTool`、hooks、settingSources），是"把 CLI 变成库"的范本。缺点是闭源、绑定 Anthropic 模型。

**Codex CLI（OpenAI）**：唯一把沙箱做进语言运行时的：Rust 实现、bubblewrap + seccomp、文件系统默认全只读再按 writable roots 放开、`.git`/`.codex` 强制只读、网络按命名空间隔离。审批策略与沙箱档位正交组合，execpolicy 还能按命令前缀放行。它的"沙箱优先、审批兜底"路线与 Claude Code 的"规则优先、沙箱可选"正好相反。仓库里同时有 app-server、exec、TUI 多入口，工程复杂度高，二次开发门槛也高。

**OpenCode（anomalyco）**：开源阵营里产品完成度最高的一个，TUI、桌面端、SDK 共用一套 server。权限系统用"有序规则 + 最后匹配者胜"，比 Claude 的 deny 优先更接近防火墙直觉，但也更容易写出意外放行。内置 build/plan 双 agent 与 general 子代理；plan 拒编辑普通项目文件，shell 仍受权限规则控制。它的 provider 无关做得最彻底（models.dev），适合不想被单一模型锁定的团队；shell 以宿主权限运行，安全边界仍然靠人。

**OpenHands（Software Agent SDK）**：把"agent 跑在容器里"当成默认而不是选项，Docker workspace 提供与宿主隔离的执行环境，再叠加 confirmation policy 与 LLM security analyzer 做风险分级。SDK 化程度高，事件流、condenser、skills、MCP 都能在代码里组合，适合把 agent 嵌进平台或做评测。代价是本地体验偏重，轻量任务不划算。

**Pi（Earendil）**：反其道而行——明确不做子代理、不做 plan mode，只提供内核、扩展、skills 与会话树。会话是按树存储的 JSONL，能从任意节点继续、分支或 fork，压缩是插入摘要节点而不删历史，这个设计比多数 harness 干净。安全上完全交给你：工具用进程权限跑，项目 trust 决定是否加载项目资源，官方建议用容器。适合想"自己长出一个 harness"的人，不适合要开箱即用的团队。

**Cline（Cline）**：人机协同做得最细的 IDE 系 harness：Plan/Act 双模、逐工具 auto-approve、checkpoints 回滚、YOLO 模式。它的坦诚值得注意——官方直接说命令的"安全/需批准"是模型判断，不是固定 allowlist，只是示例不是保证。这等于把风险显式交还给用户。SDK 与云 agent 让它不只活在 VS Code 里。

**goose（AAIF/Linux 基金会）**：Rust 内核 + 桌面/CLI 双前端，用 ACP 把 agent 能力暴露给任意客户端，`goose acp` 就能当别人家的后端。权限是三档模式（默认完全自治），粒度靠工具级权限补。extensions 就是 MCP server，recipes 把流程固化成 YAML。它的定位更像"可嵌入的 agent runtime"，而不是一个 CLI 产品。

**Aider（Aider-AI）**：最老派的结对编程：repo map 选文件、编辑格式约束模型输出、每次改动自动 commit、`/undo` 回退。README 里没有沙箱、子代理或 MCP 的条目，安全模型是"可回滚"而不是"可隔离"。仓库最后 push 是 2026-05-22，活跃度明显低于其他对象（来源：GitHub API）。它的价值在于把"小步、可审查、可回滚"做到了极致，适合保守团队。

**Gemini CLI / Antigravity CLI（Google）**：Gemini CLI 是开源 Apache-2.0 的 ReAct CLI，能力面很全（skills、hooks、subagents、MCP、checkpointing），沙箱是可选增强，支持五种后端。Antigravity 则是 Google 的 agent-first IDE 与 CLI，终端沙箱默认开启，细粒度 allow/ask/deny 与"权限授予自动填充沙箱白名单"的设计很值得抄。Revyl 称 Antigravity CLI 是 Gemini CLI 的后继（来源：revyl.com/blog/best-agent-harness），两者当前并存。

**OpenClaw（OpenClaw Foundation）**：不是编码 harness，而是"跑在自己机器上的个人助理"：常驻 Gateway、20+ 消息渠道、设备节点、插件与 ClawHub。它的安全模型很清楚——入站消息一律不可信、未知私聊先配对、主会话工具默认跑在宿主。39.6 万星说明"跨渠道个人 agent"是比编码更大的市场，但它的工具权限粒度远不如编码系 harness。

**Cursor（Anysphere）**：闭源 IDE 里把沙箱做得最实的：`sandbox.json` 三档、macOS Seatbelt、沙箱内不能出网、不能读 cursorignore 的文件，企业策略还能压在本地配置之上。它的产品判断是"与其做极细的 allowlist，不如做强沙箱减少打扰"（来源：Cursor 2.0 沙箱公告）。缺点是闭源、可观测性弱，出了事只能看日志。

**WorkBuddy（腾讯）**：面向办公交付物的桌面 agent，和编码 harness 的差别在验收标准——交付的是文档、表格、PPT，而不是 diff。它的公开文章把 harness 拆成五层（运行环境、引导、约束、反馈、编排），并提出"能用确定性程序解决的就不交给模型"的原则，这套框架比多数英文文章更系统。权限只有 Default/Full Access 两档，偏产品化而非可编程。

**Trae（字节跳动）**：IDE + Agent 窗口 + SOLO 三形态，权限设计是 15 个对象里最"产品化"的：三档预设 + Custom、沙箱 + allowlist、危险命令拦截、Auto 模式用 LLM Guardian 逐条判定。把"审批"从人转移到一个小模型上，效率高但引入了新的信任问题（Guardian 判错怎么办），文档没有给兜底策略。云任务跑在隔离环境里，不需要权限模式。

**Capy（Capy）**：云端 agent 平台的代表：每个云线程一台独立 VM，子代理最多三层，Captain 负责编排整个 crew。它的权限模型混合了两种世界——云上是 VM 隔离，设备上是"以你的身份执行、链接文件夹不是沙箱"。合并 PR 必须当次显式要求、没有长期授权，这条比多数 harness 保守。hooks 提供六个生命周期点（sessionStart、userPrompt、beforeTool、afterTool、stop、beforeCompact），可以拦截与改写工具调用。

## 横向观察

1. **权限模型正在收敛为三件套**：档位（沙箱模式）× 策略（审批/自动）× 规则（allow/deny/ask）。差异只在默认值与执行位置：Codex、Antigravity 默认沙箱，Claude Code、Gemini CLI 默认不沙箱；Cursor 把规则压在企业策略之下，OpenCode 把规则交给用户排序。
2. **"默认值"比能力更能说明立场**：goose 默认完全自治，OpenCode 基线放行、只对 .env 读取提问，dsh 默认 workspace-write + ask，Trae 默认沙箱 + 人审。默认值决定了产品假设的用户是谁。
3. **上下文管理的战场从"压缩"转向"按需加载"**：compaction 已是标配，真正的差异在 skills 的渐进披露、工具结果的截断与外置、子代理的上下文隔离。
4. **扩展机制分成两派**：MCP 是所有人的下限；上限则分化为"插件内核"（dsh/Cordis、OpenClaw、Capy）与"配置文件 + hooks"（Claude Code、Codex、Cline）。

## 对我们自己的 harness 的启示

1. **先把权限三件套定死再写循环**：沙箱档位、审批策略、规则匹配顺序要在第一版就有明确语义，后补会污染所有工具实现。
2. **默认值就是产品定位**：默认 workspace-write + ask 适合通用开发；默认沙箱 + 自动批准适合云端无人值守。不要留"看情况"的默认。
3. **会话日志要是唯一事实源**：dsh 的"模型可见即可重放"和 Pi 的会话树都证明，先定日志格式再谈压缩、fork、可观测，返工成本最低。
4. **扩展点宁少勿滥**：MCP + skills + 一种进程内插件（带 disposer）足以覆盖 90% 需求；四种扩展机制并存会让权限模型无法收敛。
5. **把"不可分析的命令"当拒绝处理**：OpenCode 对 `eval` 这类动态命令直接拒绝，比"尽力猜测"更安全，也更可解释。

## 来源

- dsh：https://github.com/deepseek-ai/deepseek-harness ；架构 https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md ；CLI https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md
- Cordis：https://github.com/cordiverse/cordis
- LangChain：https://www.langchain.com/blog/the-anatomy-of-an-agent-harness
- Vercel：https://vercel.com/i/best-agent-harness
- Revyl：https://revyl.com/blog/best-agent-harness/
- dsh 分析文：https://luby.co/blog/deepseek-harness-inside-the-open-source-agent-runtime/
- Claude Code：https://code.claude.com/docs/en/permissions.md 、https://code.claude.com/docs/en/sandboxing.md 、https://code.claude.com/docs/en/sub-agents.md
- Codex：https://github.com/openai/codex （docs/config.md、codex-rs/linux-sandbox/README.md、codex-rs/prompts/templates/permissions/）
- OpenCode：https://opencode.ai/docs/permissions/
- OpenHands：https://docs.openhands.dev/sdk/guides/security.md 、https://docs.openhands.dev/sdk/guides/agent-server/docker-sandbox.md
- Pi：https://github.com/earendil-works/pi （packages/coding-agent/docs/how-pi-works.md、containerization.md）
- Cline：https://docs.cline.bot/features/auto-approve
- goose：https://goose-docs.ai/docs/guides/managing-tools/goose-permissions
- Aider：https://github.com/Aider-AI/aider
- Gemini CLI：https://github.com/google-gemini/gemini-cli （docs/cli/sandbox.md、docs/reference/configuration.md）
- Antigravity：https://antigravity.google/docs/permissions/ 、https://antigravity.google/docs/sandbox/
- OpenClaw：https://github.com/openclaw/openclaw 、https://docs.openclaw.ai/gateway/security
- Cursor：https://cursor.com/docs/reference/sandbox.md 、https://forum.cursor.com/t/agent-sandboxing-available-in-cursor-2-0/139449
- WorkBuddy：https://www.workbuddy.ai/docs/zh/workbuddy/Overview 、https://hub.baai.ac.cn/view/56311
- Trae：https://docs.trae.ai/ide/permission-and-approval 、https://docs.trae.ai/ide/sandbox 、https://docs.trae.ai/ide/what-is-trae
- Capy：https://docs.capy.ai/admin/security 、https://docs.capy.ai/plugins/hooks 、https://docs.capy.ai/machines
