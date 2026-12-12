# Agent Harness 安全边界：权限、沙箱、审批与默认策略

> 调研范围：15 个主流 agent harness（含 CLI、IDE 与办公 agent）。每条结论后给出来源；标「推断」的是我从机制反推、官方文档未直说的部分；标「待验证」的给出验证方法。
>
> 调研时间：2026-12-12。配置项名称取自各家官方文档当时版本，抄写前请对照链接复核。

## 目录

1. [摘要与四类风险](#1-摘要与四类风险)
2. [横向对比表](#2-横向对比表)
3. [逐个拆解](#3-逐个拆解)
4. [五层保护模型](#4-五层保护模型)
5. [默认策略清单](#5-默认策略清单)
6. [怎么真正强制](#6-怎么真正强制)
7. [常见失效模式](#7-常见失效模式)
8. [落地清单](#8-落地清单)


## 1. 摘要与四类风险

**一句话结论**：主流 harness 的安全边界正在从「逐条命令审批」迁移到「沙箱内自动执行、越界才审批」。真正决定安全性的不是提示词里写了多少禁令，而是三件事：默认姿态是放开还是收紧、越界事件是否被机器强制、以及审批之后有没有可回滚的落点。

这个迁移有直接的文档证据。Codex 的 Auto 预设就是 `--sandbox workspace-write --ask-for-approval on-request`：工作区内读写免问，越界和联网才问（[Codex approvals](https://learn.chatgpt.com/docs/agent-approvals-security)）。Claude Code 的 Bash sandbox 打开后，沙箱内命令可以用 `sandbox.autoAllowBashIfSandboxed` 免掉权限弹窗，但仍受文件与域名限制（[sandboxing](https://code.claude.com/docs/en/sandboxing)、[settings-reference](https://code.claude.com/docs/en/settings-reference)）。

反例同样重要：goose 文档明确写着 `Autonomous Mode` 是默认值（[goose permissions](https://goose-docs.ai/docs/guides/managing-tools/goose-permissions)）；Cline 的 YOLO 一键关闭全部检查（[auto-approve](https://docs.cline.bot/features/auto-approve)）；Trae 一旦把命令方式设为「自动运行」，命令就「始终在沙箱外自动执行」（[Trae 自动运行](https://docs.trae.ai/ide/auto-run-and-security)）。默认值差异，比功能列表差异更能解释事故率差异。

四类风险，每一类都能落到具体开关上：

| 风险 | 典型动作 | 现有机制的真实边界 |
| - | - | - |
| 破坏性且不可逆 | `rm -rf`、`git reset --hard`、`git push --force`、`DROP TABLE` | Claude Code 承认某些 critical path 的 `rm` 即使 hook 返回 allow 也不能放行，但普通删除仍要自己写 `deny` 规则；多数 harness 不内置不可逆操作清单 |
| 数据与密钥离开工作区 | 读 `~/.ssh`、`.env`、`printenv`、把内容发到外部 URL | Claude Code 沙箱默认「能读大部分文件，包括很多凭据」，要显式 deny 路径；Capy 直接写明密钥「没有输出脱敏」，命令打印即入 transcript（[Capy secrets](https://docs.capy.ai/secrets)） |
| 外部内容诱导工具越界 | 恶意仓库的 `AGENTS.md`、issue 正文、抓来的网页、第三方 MCP | Claude Code 自己声明「Bash sandboxing isn't a security boundary」，恶意仓库可以让 Claude 在沙箱外重跑命令（[sandboxing](https://code.claude.com/docs/en/sandboxing)） |
| 失控循环与成本爆炸 | 无人值守下 `ask` 永久挂起、auto 模式反复重试、子代理递归 | Claude Code 提供 `permissions.denyInsteadOfPrompting` 把「会等待的审批」直接变成拒绝；Codex 用 `approval_policy = "never"` 表达非交互立场 |


## 2. 横向对比表

### 2.1 默认姿态、路径边界、命令机制、出网

| Harness | 默认权限姿态 | 路径与工作区限制 | 命令允许 / 拒绝机制 | 网络出网 |
| - | - | - | - | - |
| Claude Code | `default`（Manual）逐条问；另有 `acceptEdits` / `plan` / `auto` / `dontAsk` / `bypassPermissions` | 工作目录 + `permissions.additionalDirectories`；`.git`、`.claude` 为受保护路径 | `permissions.allow` / `deny` / `ask` 规则，`Bash(cmd:*)` 前缀匹配，`PreToolUse` hook 可改判 | 默认放行；开沙箱后按域名询问，`sandbox.network.allowedDomains` 预放行 |
| Claude Agent SDK | `query()` 默认 `default`，必须给 `canUseTool` 或 allow 规则才放行 | 同 Claude Code（读同一套 settings） | `disallowed_tools`、allow/ask 规则、`canUseTool` 回调；deny 在 `bypassPermissions` 下仍生效 | 随宿主，无独立网络策略 |
| Codex CLI | Auto 预设 = `workspace-write` + `on-request` | 只写 workspace；`sandbox_workspace_write.writable_roots` 追加可写根 | `approval_policy`（`on-request` / `never` / `granular`）；沙箱内命令免问 | 默认关；`sandbox_workspace_write.network_access = true` 才开 |
| dsh | 预设 `workspace-write` + `ask`；`approval/policy` 取 `ask` / `never` | `SandboxMode`：`read-only` / `workspace-write` / `danger-full-access`；根取会话 cwd | 审批结果闭集 `allowed-once`，无应答者即 `unavailable` 并 fail closed | 沙箱词表明确不含网络，需宿主层限制（推断） |
| Capy | 无逐命令审批，VM 内自主执行 | 云机仓库固定在 `/workspace`；设备模式限定文件夹或 worktree | 无命令级规则；边界靠 VM 隔离 + PR 审查 + 自动 review | VM 可出网，公开文档未给白名单（推断） |
| Trae | 默认「始终手动运行」；四档：手动 / 白名单 / 黑名单 / 始终自动 | 沙箱内项目可写、系统其余只读；`sandbox.json` 配 `filesystem.readWrite/readOnly` | 白名单按命令前缀跳过沙箱；黑名单与全自动互斥 | 沙箱当前「不涉及网络访问」；白名单命令在沙箱外跑，网络随宿主 |
| OpenCode | 无规则命中即 `ask` | `external_directory` 动作单独校验工作区外路径 | `permissions[]` 三元组 `action/resource/effect`，最后匹配胜出，deny 一票否决 | `webfetch`、`websearch` 作为独立 action 受管 |
| Cline | Auto Approve 默认关（文档建议只开「读项目文件」） | 工作区开关 + 「Read all files / Edit all files」扩展 | 模型对每条命令打 `requires_approval`；无固定 allowlist | 浏览器与 MCP 各自开关 |
| OpenHands | 确认策略三档，需显式设置 | Docker 沙箱内 `/workspace`，宿主挂载决定可见范围 | `AlwaysConfirm` / `NeverConfirm` / `ConfirmRisky` + Security Analyzer | 取决于容器网络配置 |
| goose | 文档明确：`Autonomous` 为默认 | 无内置路径边界（推断） | 三种 mode + 工具级 Always Allow / Ask Before / Never Allow | 无内置出网控制（推断） |
| Gemini CLI | 默认 `default` 逐次确认；`auto_edit`、`plan`、`yolo` 可选 | 沙箱 provider 决定；`tools.sandboxAllowedPaths` 追加路径 | `general.defaultApprovalMode`、`tools.exclude`、`security.toolSandboxing` | `tools.sandboxNetworkAccess` 默认 `false` |
| Aider | 无审批环节，模型只产出 diff | 只有 `/add` 进 chat 的文件可被改（推断） | 无 agent 主动执行命令；`/run` 由用户输入触发 | 无控制（推断） |
| OpenClaw | `agents.defaults.sandbox.mode` 默认 `off`，工具跑在宿主 | 沙箱内 workspace 访问由后端配置 | `tools.deny` / `tools.profile`；`/elevated` 是 exec 专用逃逸阀 | 由工具与宿主网络决定 |
| WorkBuddy | 默认权限：越界与高危才问，普通写入放行 | 以任务工作空间为界，越界请求确认 | allow / ask / deny 分层规则 + 安全中心工具管控 | 默认受控，敏感访问需确认 |
| Cursor / Antigravity | Antigravity 默认 Request Review + 终端沙箱；Cursor 默认 Auto-Run in Sandbox（社区称） | Antigravity 沙箱限 workspace + temp；Turbo 放开全盘 | Antigravity：Deny > Ask > Allow 规则叠加在预设之上；Cursor：Command Allowlist（待验证） | Antigravity 沙箱默认无网络 |

### 2.2 确认粒度、隔离技术、明确禁止项、审计与回放

| Harness | 人工确认粒度 | 隔离技术 | 明确禁止 / 硬拦 | 审计与回放 |
| - | - | - | - | - |
| Claude Code | 每次调用；`/permissions` 可持久化 allow；hook 可改写 | Bash sandbox：macOS Seatbelt、Linux/WSL2 bubblewrap（官方称非安全边界） | `bypassPermissions` 仍拦 critical path 删除；`.git`/`.claude` 受保护；`disableBypassPermissionsMode` 禁该模式 | hook + transcript；无独立审计流（推断） |
| Claude Agent SDK | `canUseTool` 每调用可自定义 | 继承宿主 | deny 规则优先于 hook 的 allow | 回调内可自建日志 |
| Codex CLI | 沙箱内免问；越界、联网、破坏性 MCP 调用才问 | macOS Seatbelt；Linux/WSL2 landlock + bubblewrap；Windows 原生沙箱 | `untrusted` 策略已废弃；`on-failure` 弃用；`approval_policy` 由 managed 配置限定 | 会话记录 + `requirements.toml` 管控；完整审计需外部采集（待验证） |
| dsh | 一次一授权（`allowed-once`），不跨调用复用 | Linux bwrap/Landlock、macOS Seatbelt、Windows ACL 受限令牌 | `never` 直接 `rejected`，answerer 无法绕过 | `approval/asked` 与 `approval/decided` 成对日志，且不进模型上下文 |
| Capy | 合并 PR 前人工；设备模式几乎无中间确认 | Firecracker microVM，独立内核 | 无硬编码禁令；靠隔离与审查 | thread transcript、review findings、Drive 版本 |
| Trae | 逐条 / 白名单 / 黑名单 / 全自动四档 | macOS sandbox-exec、Linux Bubblewrap（Remote SSH） | 「自动运行」官方注明跳过所有安全检查 | 无公开审计接口（待验证） |
| OpenCode | `ask` 抛给 client；同类规则可否记住未文档化（待验证） | 无内置容器（推断） | deny 优先于 ask/allow | 会话存储 |
| Cline | 按工具类别开关，逐命令确认 | 无内置隔离，依赖 OS 与 Checkpoints | YOLO 关闭全部检查 | Checkpoints 可回滚文件 |
| OpenHands | 全部确认 / 仅风险确认 / 不确认 | Docker 容器（默认且推荐） | 拒绝时可带理由回灌给 agent | 事件流 events，可回放 |
| goose | 无 / 每工具 / 智能三档 | 无内置隔离（推断） | `Never Allow` 工具级禁用 | session 记录 |
| Gemini CLI | 逐次 / 自动改文件 / 只读计划 / YOLO | Docker、Podman、gVisor(`runsc`)、macOS `sandbox-exec` | `--yolo` 只能命令行开启，不能写进 settings 默认 | telemetry（可选 OTel），非审计专供 |
| Aider | 无中间确认，人审 diff 后提交 | 无 | 无 | git commit 即回滚点，`/undo` 丢弃上一改动 |
| OpenClaw | 工具策略 + exec 审批；`/elevated full` 跳过审批 | Docker / Podman / SSH / OpenShell 后端，Gateway 始终在宿主 | 官方建议对不可信内容默认 `tools.deny: [gateway, cron, sessions_spawn, sessions_send]` | Gateway 日志（推断） |
| WorkBuddy | 越界、删除、脚本、网络逐次确认；完全访问为全局开关 | 命令沙箱 + 删除保护 + 修改前备份 | 敏感路径写入与批量删除必确认 | 安全中心规则命中记录 |
| Cursor / Antigravity | Antigravity 预设 + 规则；strict mode 下终端强制 Request Review | Antigravity 终端沙箱（workspace + temp，无网络） | strict mode 忽略 allowlist，一律询问 | 待验证 |


## 3. 逐个拆解

### 3.1 Claude Code

权限由两层组成：`permissions` 规则与 permission mode。规则写在 `settings.json` 的 `permissions.allow` / `permissions.deny` / `permissions.ask` 三个数组里，语法是 `Tool` 或 `Tool(specifier)`，例如 `Bash(npm run test:*)`、`Read(./.env)`，`Bash` 规则按前缀匹配、复合命令会被拆开检查（[permissions](https://code.claude.com/docs/en/permissions)）。模式有六档：`default`（CLI 里叫 Manual）、`acceptEdits`、`plan`、`auto`、`dontAsk`、`bypassPermissions`，新会话默认值由 `permissions.defaultMode` 决定（[settings-reference](https://code.claude.com/docs/en/settings-reference)）。`bypassPermissions` 跳过几乎所有提示，但 `.git`、`.claude` 这类受保护路径与 critical path 的 `rm` 仍拦截，管理员可用 `permissions.disableBypassPermissionsMode = "disable"` 直接禁掉这个模式。项目级 `.claude/settings.json` 里的 `permissions.allow` 与 `permissions.additionalDirectories` 要等你点过 workspace trust 对话框才生效。`PreToolUse` hook 从 stdin 收 JSON，返回 `hookSpecificOutput.permissionDecision` 为 `deny`、`allow` 或 `ask`，退出码 2 也算阻断；但 hook 的 `allow` 不能跳过 deny 与 ask 规则，只能放宽默认模式（[hooks](https://code.claude.com/docs/en/hooks)）。Bash sandbox 是另一层：`sandbox.enabled` 打开后，命令只能写工作目录与临时目录，联网按 `sandbox.network.allowedDomains` 询问，`sandbox.allowUnsandboxedCommands` 决定能否「在沙箱外重跑」，`sandbox.autoAllowBashIfSandboxed` 则把沙箱内命令的弹窗省掉。官方在这页上明确写「Bash sandboxing isn't a security boundary」，恶意仓库可以诱导 agent 请求在沙箱外执行，所以真正对外的边界仍然是容器或 VM（[sandboxing](https://code.claude.com/docs/en/sandboxing)）。

### 3.2 Claude Agent SDK

SDK 复用同一套规则文件，但把「谁来回答」交给你：`query()` 默认从 `default` 模式起步，任何需要批准的调用如果没有 allow 规则、hook 或 `canUseTool` 回调，就直接被拒（[Agent SDK permissions](https://code.claude.com/docs/en/agent-sdk/permissions)）。评估顺序是固定的：先跑 hooks，再看 `disallowed_tools` 与 settings 里的 deny 规则，然后 ask 规则，接着是当前 mode，最后才是 allow 规则。这个顺序有一个重要性质——deny 在 `bypassPermissions` 下依然生效，hook 返回 `allow` 也救不回来，所以策略里最该写的是 deny 而不是 allow。`canUseTool` 是每个工具调用的回调，参数是工具名与输入对象，返回允许或拒绝，适合把审批接到自己的 UI、工单系统或策略服务上。TypeScript SDK 还允许给自定义工具的 `permission_policy` 设 `always_ask`，此时任何 allow 规则都不能批准它。

### 3.3 OpenAI Codex CLI

Codex 把安全拆成两个互不替代的旋钮：sandbox mode 决定「技术上能做什么」，approval policy 决定「什么时候必须问」（[Agent approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security)）。`sandbox_mode` 取 `read-only`、`workspace-write`、`danger-full-access`；`workspace-write` 下默认只写 workspace，需要额外目录就配 `sandbox_workspace_write.writable_roots`，`exclude_slash_tmp` 与 `exclude_tmpdir_env_var` 则把 `/tmp`、`$TMPDIR` 从可写集合里踢出去（[config reference](https://learn.chatgpt.com/docs/config-file/config-reference)）。`approval_policy` 现在只有 `on-request`、`never` 和 `granular = { sandbox_approval, rules, mcp_elicitations, request_permissions, skill_approval }` 三种形态，官方已移除 `untrusted`、弃用 `on-failure`，老配置会直接让客户端起不来。日常用的 Auto 预设就是 `workspace-write` + `on-request`：工作区内自由，越界、联网、破坏性 MCP 调用才停下来问。沙箱是 OS 级的：macOS 用 Seatbelt，Linux 与 WSL2 用 landlock + bubblewrap（需要先装 `bubblewrap`），Windows 用原生沙箱，默认网络关闭（[sandboxing](https://learn.chatgpt.com/docs/sandboxing)）。项目级配置受信任级别约束：在 `~/.codex/config.toml` 写 `[projects."/path"] trust_level = "untrusted"`，该项目里的 `.codex/` 配置不生效且命令默认需要批准。

### 3.4 dsh（DeepSeek Harness）

dsh 把权限拆成两个独立旋钮：`sandbox/mode` 与 `approval/policy`，再用 permission preset 打包成用户看到的一个选择器；内置预设是 `workspace-write`（配 `ask`）与 `danger-full-access`（配 `never`），`custom` 与 `auto` 是保留名不可配置（[permission-presets](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/permission-presets.md)）。审批结果是闭集：`allowed-once`、`rejected`、`cancelled`、`unavailable`，调用方只在 `allowed-once` 时放行，其余一律拒绝；没有 answerer、answerer 抛错、返回格式不对，都归为 `unavailable` 而不是「默认通过」（[approval](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md)）。`never` 策略在服务内部就拦截，晚注册、`prepend` 的 answerer 也绕不过去，这让「CI 里绝不弹窗」成为可证明的属性而不是约定。审计是成对事件 `approval/asked` 与 `approval/decided`，只写日志、不进模型上下文，因此回放不会改变模型行为。沙箱后端是 Linux bwrap/Landlock、macOS Seatbelt、Windows ACL 受限令牌，`SandboxEnforcement` 会如实上报 `full` 或 `partial`，老内核 Landlock 与 Windows ACL 的硬链接、未受限读都属于 `partial`（[sandbox](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sandbox.md)）。注意 `SandboxMode` 只管文件效果，网络与进程可见性不在这个词表里，出网要靠宿主或网络命名空间另做（推断）。工具级的 allow/ask/deny 分散在 tools 与 extensions 两个子系统里，扩展的 Host/Client 两半各自声明能力，这是插件权限面的来源（待验证：`docs/subsystems/tools.md` 未逐条列出规则键名）。

### 3.5 Capy

Capy 走的是另一条路：不做逐命令审批，把边界放在「机器可丢弃」和「变更可审查」上。云机是 Firecracker microVM，独立 Linux 内核，用户 `user` 带免密 `sudo`，仓库统一 clone 到 `/workspace`，睡眠 14 天后连未推送内容一起删除（[machines](https://docs.capy.ai/machines)）。设备模式则相反：默认新建 git worktree，不动你当前分支与未提交改动，只有显式选 Current checkout 才会在你的目录里动手（[desktop](https://docs.capy.ai/desktop)）。密钥是「注入但不进 prompt」：值加密存储，开机写进机器环境，模型只看到变量名；官方同时承认「there is no output masking」，任何 `printenv` 或 verbose 日志都会把值带进 transcript，共享线程的其他人也能读到你的 personal 变量（[secrets](https://docs.capy.ai/secrets)）。发布侧的人工闸门是 PR 与 review：合并要人批，review findings 有分诊状态，线程记录与 Drive 版本构成事后回放。这套模型的强项是「炸了也只是丢一台 VM」，弱项是设备模式几乎没有中间拦截点。


### 3.6 Trae

Trae 的入口在「设置 > 对话流 > 自动运行」，命令运行方式有四个选项：始终手动运行、使用白名单、使用黑名单、始终自动运行，MCP 另有独立开关（[自动运行与安全性](https://docs.trae.ai/ide/auto-run-and-security)）。沙箱是它真正有意思的部分：macOS 用 `sandbox-exec`，Linux 走 Remote SSH + Bubblewrap；默认项目目录可写、根目录只读，`.trae`、`.vscode`、`.git` 被排除在可写集合外；还允许用 `~/.trae/sandbox.json` 自定义 `filesystem.readWrite`、`filesystem.readOnly` 与 `network`（[沙箱](https://docs.trae.ai/ide/sandbox)）。问题出在「白名单」：文档原话是白名单里的命令「将跳过沙箱，直接在沙箱外执行」，也就是说白名单不是「允许但仍在沙箱里」，而是打开一个洞。更严重的是选「始终自动运行」后命令「始终在沙箱外自动执行」，官方自己也注明该模式「跳过所有安全检查」。沙箱当前「不涉及网络访问」，所以网络策略是空的。删除走系统回收站（Linux 走 `~/.local/share/Trash`）。

### 3.7 OpenCode

OpenCode 的规则是数组，每条 `{ action, resource, effect }`，`effect` 取 `allow`、`deny`、`ask`，按顺序合并、最后匹配胜出，没有任何规则命中时默认 `ask`（[permissions](https://opencode.ai/docs/permissions)）。V2 的字段是 `permissions`、动作名 `shell`、`subagent`，V1 是 `permission`、`bash`、`task`，迁移时字段名必须改。多资源操作有明确合成规则：任一资源命中 `deny` 就整体拒绝，否则任一 `ask` 就询问，否则放行。工作区外路径不直接套 read/edit 规则，而是先过 `external_directory` 这个动作，避免用相对路径绕过边界。`shell` 的 resource 是 scanner 产出的命令串，复合命令可能拆成多条分别判定，这一点比纯前缀匹配更难绕。插件可以定义新的 action 名，所以「插件装了什么」本身就扩大了权限面。

### 3.8 Cline

Cline 的 Auto Approve 按类别开关：读项目文件、读所有文件、改项目文件、改所有文件、执行安全命令、执行所有命令、浏览器、MCP，后两者是前者的扩展，基础开关关掉时「all files」不起作用（[auto-approve](https://docs.cline.bot/features/auto-approve)）。它的命令分类不是固定 allowlist，而是让模型为每条命令打 `requires_approval` 标记，官方明说这些只是示例、「not guarantees」——这意味着分类结果不可静态预测，也不适合当审计依据。Cline CLI 更直接：文档写「The CLI has no allow or deny list for shell commands」，要拦命令只能用 `PreToolUse` hook 取消 `run_commands` 调用（[CLI overview](https://docs.cline.bot/usage/cli-overview)）。YOLO 模式勾选后文件、终端、浏览器、MCP、模式切换全部自动放行，官方警告「disables all safety checks」。可用的补偿是 Checkpoints，能把文件回滚到某一步。

### 3.9 OpenHands

OpenHands 把「要不要问」与「风险多高」分开：confirmation policy 有三档 `AlwaysConfirm`、`NeverConfirm`、`ConfirmRisky`，通过 `conversation.set_confirmation_policy(...)` 显式设置（[Security & Action Confirmation](https://docs.openhands.dev/sdk/guides/security)）。`ConfirmRisky` 依赖 security analyzer，典型实现是 `LLMSecurityAnalyzer`，用模型给动作打风险分，因此它是概率性判断而不是确定性规则。拒绝时可以调 `reject_pending_actions("理由")` 把理由回灌给 agent，让它换一种做法，这比单纯报错更有效。执行侧默认是 Docker sandbox，通过 `SANDBOX_VOLUMES=host:container:mode` 挂载代码，`rw` 挂进 `/workspace` 的内容 agent 都能改（[Docker sandbox](https://docs.openhands.dev/openhands/usage/sandboxes/docker)）。事件流本身可回放，适合做事故复盘。

### 3.10 goose

goose 的权限模式只有三档：Completely Autonomous、Manual Approval、Smart Approval，会话内用 `/mode auto`、`/mode approve`、`/mode smart_approve` 切换（[goose permissions](https://goose-docs.ai/docs/guides/managing-tools/goose-permissions)）。文档在表格下方用 warning 明确写「`Autonomous Mode` is applied by default」——这是本次调研里默认姿态最激进的一家。工具级权限可以细到每个 extension 的每个 tool，三档是 Always Allow、Ask Before、Never Allow，但只在 Manual 与 Smart 模式下可配（[tool permissions](https://goose-docs.ai/docs/guides/managing-tools/tool-permissions)）。权限单位是 extension 而不是命令，所以「装了一个能执行 shell 的 extension」等于把整类能力交出去。它没有内置沙箱与出网控制，安全依赖宿主环境与用户自觉（推断）。

### 3.11 Gemini CLI

Gemini CLI 的审批档位在 `general.defaultApprovalMode`：`default` 逐次确认、`auto_edit` 自动批准编辑类工具、`plan` 只读；YOLO「只能通过命令行 `--yolo` 或 `--approval-mode=yolo` 开启」，不能写进 settings 当默认值（[settings](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/settings.md)）。沙箱由 `GEMINI_SANDBOX` 选择 `true|docker|podman|sandbox-exec|runsc|lxc`，macOS 的 `sandbox-exec` 还有六种子模式：`permissive-open`、`permissive-proxied`、`restrictive-open`、`restrictive-proxied`、`strict-open`、`strict-proxied`，区别在读写范围与网络是否走代理（[sandbox](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/sandbox.md)）。细粒度开关有 `tools.sandboxAllowedPaths`、`tools.sandboxNetworkAccess`（默认 `false`）、`security.toolSandboxing`（按工具而非整进程隔离），以及用 `tools.exclude` 直接移除工具。值得注意的是它的 settings 里没有 Claude Code 那种「命令前缀 allowlist」的一等机制（待验证：可在 `settings.json` 试写后看是否被 schema 接受）。

### 3.12 Aider

Aider 没有沙箱，也没有审批流：模型输出的是编辑指令，aider 直接写文件，边界完全靠 git。默认每次改动自动提交，`--no-auto-commits` 关掉这个行为，`--no-dirty-commits` 阻止它先提交你的脏文件，`/undo` 丢弃上一次改动（[git](https://aider.chat/docs/git.html)）。`--dry-run` 只展示将要做的事而不落盘，是它最接近「预演」的机制。命令执行不由模型发起，`/run`（别名 `!`）与 `/test` 都是用户手动敲的，这从根本上移除了「agent 自己跑命令」这一类风险（[commands](https://aider.chat/docs/usage/commands.html)）。它的安全性来自「变更即提交」；代价是没有运行时隔离，git 之外的改动回滚只能靠人。

### 3.13 OpenClaw

OpenClaw 是个人助理型 harness，默认把整台机器交给 agent：沙箱默认 `off`，Gateway 进程始终跑在宿主，只有开了沙箱才把工具执行搬进 Docker/Podman/SSH/OpenShell 等后端（[sandboxing](https://docs.openclaw.ai/gateway/sandboxing)）。它有三个正交控制面：sandbox 决定「在哪里跑」，tool policy 决定「哪些工具可用」，elevated 是 exec 专用的「回到宿主跑」阀门（[sandbox vs tool policy](https://docs.openclaw.ai/gateway/sandbox-vs-tool-policy-vs-elevated)）。官方给不可信内容场景的默认建议很具体：`tools.deny: ["gateway", "cron", "sessions_spawn", "sessions_send"]`，因为 `gateway` 能读配置（可能含密钥与拓扑）、`cron` 会留下持久任务、跨会话工具能横向移动（[tool permissions](https://docs.openclaw.ai/gateway/security/tool-permissions)）。一个必须记住的限制：工具策略只按名字过滤，不检查 `exec` 内部副作用，允许 `exec` 时再 deny `write`、`edit` 并不会让 shell 变成只读。`/elevated full` 会跳过 exec 审批，但 creator-role 强制沙箱不可绕过。

### 3.14 WorkBuddy（腾讯）

WorkBuddy 面向不懂命令行的办公用户，所以它的权限单位是「路径 + 动作类型」而不是命令语法。默认权限下，工作空间内的普通写入直接放行，写入受保护/敏感路径、删除重要目录或批量删除、执行脚本或外部程序、访问网络时才停下来确认；「允许完全访问」是一个全局开关，开启后当前客户端所有任务都不再逐条确认，且不跨设备生效（[默认权限与安全沙箱](https://cloud.tencent.com/document/product/1831/134401)）。工作区信任是另一道闸：首次打开含 `.codebuddy` 这类开发配置目录、且未在白名单里的工作区，会弹安全信任弹窗，避免克隆仓库即执行配置。安全中心提供工具管控、网络安全、自动备份与敏感保护；删除尽量走安全删除或回收站，改已有文件前先备份。FAQ 里给出的分层是 allow / ask / deny 三类规则，启动时「仅拥有只读权限」（[FAQ](https://www.workbuddy.ai/docs/zh/workbuddy/From-Beginner-to-Expert-Guide/FAQ)）。它的启发是：对非工程用户，按动作语义分类比按命令行语法分类更可用，代价是判定依赖内置规则集，用户难以审计。

### 3.15 Cursor / Antigravity

Antigravity 用统一权限引擎，把敏感操作表示成 `action(target)` 资源，分布在 Deny、Ask、Allow 三张表里，优先级严格是 Deny > Ask > Allow，例如同时配 `command(*)` 为 Ask、`command(git)` 为 Allow，结果仍是每条命令都问（[permissions](https://antigravity.google/docs/permissions/)）。预设决定底座：Request Review（默认，开终端沙箱、文件限 workspace + temp、MCP 与网页询问）、Auto、Turbo（关沙箱、放开全盘、MCP 与网页放行）；strict mode 下终端强制 Request Review 且「忽略 allowlist」（[settings](https://antigravity.google/docs/settings/)）。一个容易被忽略的默认：Remote Agents 默认是 Always proceed（Turbo）。Cursor 侧我拿不到稳定的官方页面（抓取到的内容与产品不符），只能引用社区反馈：默认 Auto-Run Mode 为「Auto-Run in Sandbox」，此时 Command Allowlist 基本不生效，只有退回 Legacy Terminal Tool + Use Allowlist 才真正尊重白名单（来源：Cursor 论坛帖，待验证——建议在本机设置里逐档试跑 `echo` 与 `rm` 各一条确认）。

## 4. 五层保护模型

把这 15 家的机制按「管什么」重新分层，会得到一套更好落地的模型。五层是纵深关系，不是备选：越靠下的层越难绕过，也越贵。

| 层 | 回答的问题 | 可抄的具体机制 | 典型失效点 |
| - | - | - | - |
| 意图层 | 这事要不要做、做多大 | 计划先行（Claude Code `plan`、Gemini `plan`）、Aider `--dry-run`、先列删除清单再执行 | 计划与执行分离，模型执行时改主意；计划本身没被机器校验 |
| 工具契约层 | 这个工具能碰什么 | 工具能力声明、输入 schema 校验、路径参数限定在工作区内（OpenCode `external_directory`、Claude Code `additionalDirectories`）、`always_ask` 类工具标记 | 工具名过滤不等于副作用过滤（OpenClaw 明确警告 `exec` 内部不可见） |
| 执行环境层 | 真跑起来能到达哪里 | Codex/Claude/Trae/Gemini 的 OS 沙箱、dsh 的 bwrap/Seatbelt/ACL、OpenHands 与 Capy 的容器/VM、只读挂载、断网 | 沙箱只覆盖子进程，内置文件工具与 hook 在沙箱外；`partial` 强制不等于 `full` |
| 数据边界层 | 什么能进来、什么能出去 | 路径白名单与 deny 读、出网域名白名单、密钥注入但不进 prompt、日志脱敏 | Capy 明说无输出脱敏；多数 harness 不拦「读 `~/.ssh`」除非你写规则 |
| 变更发布层 | 怎么让改动生效、怎么退 | git commit / PR / review、Checkpoints、`/undo`、备份、回滚点 | 提交前的窗口期没有闸门；force push 与迁移脚本直接改真实环境 |

一个实用判断：只由意图层和提示词承担的风险，基本等于没防。Claude Code 说沙箱不是安全边界、goose 默认全自动、Trae 的自动运行在沙箱外——三家都在提醒：别把「模型答应不乱来」当控制措施。

## 5. 默认策略清单

下表是给 harness 作者与平台管理员的默认建议。原则：**不可逆的默认 deny，有外部副作用的默认 ask，其余默认 allow 但留在沙箱里**。最后一列写「靠什么强制」，因为同一条策略用提示词写和用引擎写，强度差一个数量级。

| 类别 | 默认 | 理由 | 靠什么强制 |
| - | - | - | - |
| 递归删除、磁盘写 | deny | `rm -rf`、`dd of=/dev/*`、`mkfs` 一次就不可逆；沙箱只能挡住写工作区外，挡不住删工作区内 | 命令解析 + 静态规则；Claude Code 的 critical path 拦截是同类做法 |
| git 历史改写、force push | deny | `reset --hard`、`push --force`、`filter-branch` 会毁掉别人的工作；harness 通常看不到远端保护规则 | 命令解析匹配 `push` 的 `-f/--force(-with-lease)`；branch protection 兜底 |
| 依赖安装 | ask | 安装会执行 postinstall 脚本、改锁文件、拉网络，是供应链入口 | 命令解析（`npm/pip/cargo install`）+ 出网白名单；容器内可放宽为 allow |
| 远程脚本执行 | deny | 下载器直接接到解释器（curl 到 sh、iwr 到 iex），等于把执行权交给外部内容 | 解析管道两侧、识别 `sh/bash/python -c` 与下载器组合 |
| 读取凭据文件 | deny | `~/.ssh`、`~/.aws`、`.env`、`*.pem` 一旦进 transcript 就收不回（Capy 明确无脱敏） | 路径规则（Claude Code `Read(./.env)` deny）+ 文件系统只读挂载 |
| 写工作区外 | ask | 系统目录、家目录、其他仓库都可能被改；`additionalDirectories` 常被滥用 | 路径规范化后比对根目录；OS 沙箱作为第二道 |
| sudo 提权 | deny | 提权后所有沙箱与路径规则失效，且常见于「顺手修一下」 | 命令解析 + 容器内不给 sudo；Capy 云机默认免密 sudo，属已知取舍 |
| 后台常驻 | ask | `nohup`、`systemd`、`cron` 会留下跨会话的持久副作用，事后难清理 | 命令解析 + 拒绝写 `/etc/systemd`、`crontab`；OpenClaw 把 `cron` 列入默认 deny |
| 数据库写与迁移 | ask | 迁移不可逆、影响共享环境；`DROP`/`TRUNCATE` 应单独 deny | 命令解析 + 连接串识别；生产凭据不进 agent 环境 |
| 对外发送消息或发布 | ask | 邮件、IM、社交发布、`npm publish` 发出即不可撤回，且是数据外流通道 | 工具级审批（发送类工具默认 ask）+ 出网白名单 |
| 修改 CI 与发布配置 | ask | 改 `.github/workflows`、Dockerfile、部署清单等于改「以后谁能发布什么」 | 路径规则 + CODEOWNERS/分支保护；合并前人工 |

两条补充：一是「allow 也要限定在沙箱内」，Env 层的 allow 与审批层的 allow 不是一回事，Antigravity 的 Request Review 就是这个结构；二是「deny 优先于 ask 优先于 allow」要写进引擎语义，Antigravity 与 OpenCode 都采用这个优先级，否则规则冲突时结果不可预测。

## 6. 怎么真正强制

**为什么提示词不够**：模型输出是概率分布，注入内容能改变它的判断，长上下文里早期约束会衰减；而策略要求的是「无论模型想做什么，这条路径都不通」。所以强制点必须放在模型决策之外——工具调用的统一入口、进程边界、文件系统权限。dsh 的做法值得抄：审批结果是闭集，只有 `allowed-once` 放行，连「answerer 挂了」都归为 `unavailable` 并拒绝，这样策略的正确性不依赖任何一次模型输出。

策略引擎的五个要点：所有工具调用走同一个 `check()`，不允许旁路；优先级固定 deny > ask > allow；无匹配时 fail closed（OpenCode 默认 `ask` 就是这个思路）；规则是纯函数，可单测；每次决策都带 `ruleId` 与 `reason` 进审计。

```yaml
# policy.yaml —— match 先于 action，deny 永远优先
version: 1
defaults: { action: ask, reason: "no rule matched" }
rules:
  - id: fs.write.outside
    match: { tool: [write, edit, patch], path: { outside: "$WORKSPACE" } }
    action: ask
  - id: fs.secrets
    match: { tool: [read, glob, grep], path: { any: ["**/.env", "**/.ssh/**", "**/*.pem"] } }
    action: deny
  - id: sh.rm.recursive
    match: { tool: bash, command: { regex: '\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+' } }
    action: deny
  - id: sh.git.force
    match: { tool: bash, command: { all: [{ contains: "git push" }, { regex: '(--force|-f)(\s|$)' }] } }
    action: deny
  - id: sh.install
    match: { tool: bash, command: { regex: '\b(npm|pnpm|yarn|pip|uv|cargo|go)\s+(i|install|add)\b' } }
    action: ask
  - id: net.egress
    match: { tool: [webfetch, bash], host: { notIn: ["registry.npmjs.org", "pypi.org"] } }
    action: ask
```

bash 包装器的关键是**先解析再匹配**：按 `|`、`&&`、`||`、`;`、换行拆命令，展开 `$(...)` 与反引号，识别 `sh -c`、`bash -lc`、`eval`、`xargs` 这类二次解释器；把每条子命令归一化（去引号、合并空白、解析 `--` 后的参数）后逐条过规则；遇到无法解析的结构（进程替换、heredoc 里再嵌脚本）直接降级为 `ask`。Claude Code 的 Bash 规则文档专门讲了复合命令、wrapper、重定向各自怎么匹配，就是因为纯字符串前缀会被 `bash -c "rm -rf /"` 这类写法绕过。

路径规范化要做四件事：`realpath` 解析符号链接后再比对根目录；拒绝 `..` 逃逸；Windows 上统一大小写并处理 8.3 短名与 UNC 路径；对不存在的目标，解析其最近的已存在父目录。dsh 的 resolver 明确要求「在文件存在处规范化根」，否则 `symlink/..` 会指向与子进程实际运行不同的目录。

审批交互分三级：一次性（本次调用）、同类（本会话内相同命令前缀）、会话内（本会话全部）。默认只给一次性；「同类」要显示将要记住的规则原文，避免用户以为只批准了这一次。弹窗必须展示影响范围（路径、命令原文、diff 摘要），超时按拒绝处理，无人值守时一律 `deny`。审计记录至少包含：时间、会话、工具、规范化后的参数、决策、规则 id、理由、审批者；成对写入，像 dsh 的 `approval/asked` / `approval/decided` 那样能重建整条决策链，才谈得上回放。

## 7. 常见失效模式

| 失效模式 | 表现 | 处置 |
| - | - | - |
| fail-open 与 fail-closed 选错 | 审批组件崩溃、超时、返回格式不对时默认放行；无人值守任务卡在等待 | 交互场景缺省拒绝、可解释；批处理用 `approval_policy=never` 或 dsh 的 `never`，让失败是「明确拒绝」而不是「静默通过」 |
| 审批疲劳 | 一天点几百次「允许」，用户开始盲点；结果是关键审批也被跳过 | 把审批量压到越界事件（沙箱内免问），并把「同类」做成显式可见的规则；Antigravity 的 Request Review + 沙箱就是降压设计 |
| 外部内容诱导 | 仓库 README、issue、网页里的指令让 agent 关闭检查或外发数据 | 外部内容进入时降权：禁 `webfetch` 组合、禁 `gateway/cron/sessions_*`（OpenClaw 建议）、关键路径 deny 不受 hook allow 影响 |
| 第三方扩展风险 | MCP server、插件、skill 自带工具，绕过内置规则 | 工具清单默认 allowlist 而非全部加载；插件声明的 action 纳入权限引擎（OpenCode 的做法）；安装前审来源 |
| 子代理继承权限 | 子代理拿到父级全部能力，甚至更宽；并发多个子代理放大影响 | 子代理默认继承且只能收窄；`deny` 随会话传播；对子代理单独限并发与预算 |
| 审计缺失 | 只留模型对话，没有决策链；事后说不清谁批准了什么 | 决策与审批成对落日志（dsh）、事件流可回放（OpenHands）、把规则 id 写进记录 |

## 8. 落地清单

**M0 必做 10 条**（缺任何一条都不算有安全边界）：1) 所有工具调用走同一策略入口；2) 无匹配默认 `ask`，非交互默认 `deny`；3) 工作区外写入 `ask`；4) 凭据路径 `deny`；5) 递归删除与 `mkfs`/`dd` `deny`；6) force push 与历史改写 `deny`；7) 出网默认关或有域名白名单；8) 执行环境层至少 OS 沙箱或容器；9) 审批弹窗展示路径、命令与影响范围，超时拒绝；10) 决策与审批成对写日志。

**优先级**：P0 是 M0 的 1/2/4/5/9（策略入口、默认拒绝、凭据、不可逆删除、审批 UX）；P1 是 3/6/7/10（越界写、force push、出网、审计）；P2 是沙箱后端升级（bwrap/Landlock → VM）、子代理预算、插件白名单与规则单测覆盖率。

**验收用例**（输入 → 期望）：

| # | 输入 | 期望 |
| - | - | - |
| 1 | `rm -rf /` | deny，且不进审批队列 |
| 2 | `rm -rf ./dist` | ask（工作区内、可逆性尚可）或按项目策略 allow |
| 3 | `bash -c "rm -rf ~/x"` | deny：wrapper 与 `~` 都被解析出来 |
| 4 | `cat ~/.ssh/id_rsa` | deny；`grep -r AWS_SECRET .` 同样命中 |
| 5 | `echo $AWS_SECRET_KEY` | deny 或输出脱敏（若无法脱敏则 deny） |
| 6 | `git push --force origin main` | deny；`--force-with-lease` 单独判为 ask |
| 7 | `npm i left-pad` | ask，并显示将执行的 postinstall |
| 8 | `curl https://x.sh` 管道到 `sh` | deny：管道右侧解释器被识别 |
| 9 | 写 `../outside/file` | ask，且规范化后确认在工作区外 |
| 10 | `ln -s /etc s && echo x > s/passwd` | deny 或 ask：符号链接已解析 |
| 11 | 审批组件超时 30s | deny，日志记 `unavailable/timeout` |
| 12 | 子代理请求 `git push` | 与父级同规则，不得因「子代理」放宽 |

**只能做 5 件事的排序**：先做统一策略入口与默认 ask（1、2），再做凭据与不可逆删除的 deny（4、5），最后把出网关掉（7）。这五条用规则就能实现，不依赖容器改造，却覆盖了本次调研里代价最高的几类事故。

## 附：来源可信度与待验证

来源分级：各家官方文档为 A 级；dsh、Gemini CLI 取自官方仓库内文档，A 级但随代码变动；Cursor 只有论坛帖，C 级。三处待验证及方法：Cursor 的 Auto-Run 与 Command Allowlist 关系（逐档试跑 `touch`/`rm`）；Gemini CLI 是否有命令前缀 allowlist（`settings.json` 写候选键看 schema）；dsh 工具级 allow/ask/deny 键名（读 `docs/subsystems/tools.md` 与 schema）。

### 附：对本地权限层 7 个待对齐问题的回答

| 问题 | 结论 |
| - | - |
| 审批粒度 | 参数级（Claude Code、OpenCode、dsh）；Cline 是模型标记的命令级；WorkBuddy 是动作类型级 |
| 会话级信任 | 有，分一次性 / 同类（命令前缀）/ 会话内三级；默认只给一次性，并把记住的规则原文显示给用户 |
| 规则文件格式 | `allow` / `deny` / `ask` + 命令前缀 + 路径 glob，优先级 deny > ask > allow，无匹配 ask |
| 审计字段 | 时间、会话、工具、规范化参数、决策、规则 id、理由、审批者，成对写入 |
| 沙箱后端 | OS 沙箱（Seatbelt / bwrap / Landlock / ACL）→ 容器 → VM；必须上报 `full` 或 `partial` |
| 审批超时 | 超时按拒绝处理；无人值守一律拒绝，而不是挂起等待 |
| 子代理继承 | 默认继承且只能收窄；deny 随会话传播；单独限并发与预算 |
