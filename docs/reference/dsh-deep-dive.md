# dsh 深度拆解：Cordis 微内核与"一切皆插件"

> **摘要**：dsh 是 DeepSeek AI 开源的 agent harness，用 Cordis 把 agent loop、工具、会话日志都做成可替换插件，再用 profile + bundle + patch 三层组合出不同形态的应用。本文拆它的内核、组合方式、循环、轨迹、preset/profile、工具集、插件开发与协议面，最后给出值得抄与不该抄各五点。所有结论以仓库 master 分支（2026-12-12）的文档与代码为准。

## 0. 版本与成熟度

- 仓库 `deepseek-ai/deepseek-harness`，MIT，TypeScript；2026-12-12 采集时 293,757 stars、36,957 forks（GitHub API）。
- npm 包 `@deepseek-ai/dsh`：`latest` 为 `0.2.2-rc.5`，`next` 为 `0.3.0-rc.1`，`alpha` 为 `0.3.0-alpha.1`；2026-08-10 首次发布，至今 52 个版本；近一周下载 711,020 次（npm registry，2026-12-05 至 12-11）。
- README 明确标注 **developer preview**，并写了大写警告"THERE WILL BE COMPATIBILITY-BREAKING CHANGES"，要求先读 `SAFETY.md`。
- 判断：架构已经稳定（日志格式有版本迁移机制），API 与配置仍在快速变动。适合作为研究底本或二次开发底座，不适合直接嵌入需要长期稳定契约的产品。

## 1. Cordis 微内核

Cordis 是 dsh 之下的一层插件框架，仓库在 `cordiverse/cordis`（MIT，TypeScript，10,227 stars），设计论文为《A Programming Paradigm for Spatiotemporal Composability》（arXiv:2608.25512，README 引用）。

**五个核心概念**（来源：docs/cordis-primer.md）：

1. **插件是一个实现 Service 的对象**：可以是带 `apply(ctx)` 的函数、带 `inject` 的对象，或 `Service` 子类。
2. **context 是服务仓库**：服务以稳定的 `ctx.<key>` 挂载，例如 `ctx.tools`、`ctx.llm`、`ctx.sessions`；其他插件按键查找，而不是 import 具体实现。
3. **依赖用 `inject` 声明**：声明了必需服务的插件会等待服务出现，加载顺序由依赖表达，而不是手写启动序列。
4. **类型化事件通信**：通过 TypeScript 声明合并注册事件名，再按语义选择 `emit`（观察）、`waterfall`（环绕中间件）、`parallel`（并行）、`serial`（串行）、`bail`（首个返回值即停）五种派发方式。
5. **注册即副作用（effect）**：prompt section、工具 schema、适配器、provider、监听器都通过 `ctx.effect()` 或 `ctx.on()` 安装，卸载时按 disposer 反向回收。

**挂载与卸载**：`apply(ctx)` 在依赖就绪后被调用；插件卸载时，通过 `ctx` 注册的一切（监听器、工具、定时器）自动清理，需要显式清理的资源用 `ctx.effect(() => { ...; return dispose })`。配置热重载（`dsh-hmr`）会重新组合 profile 的所有层，"一次串行 reload"完成重载；失败按非致命处理并报告。

**"一切皆插件"的边界**（来源：docs/architecture.md）：

- 插件侧：模型适配器、工具注册表、会话日志、agent loop、prompt 组装、sandbox/approval 策略、设置、凭据、遥测——全部是插件，可被同 id 的 patch 整块替换。
- 非插件侧：`dsh` **启动器**（命令语法、profile 解析、boot）不在插件树内；profile 的 `package.json` 与 `cordis.patch.yml` 是**配置**而非代码；bundle 只是"配置行 + 其挂载代码"的**分发格式**；YAML loader 本身是框架层。
- 这意味着"替换"的粒度是**行（row）**：patch 按 id 命中一行并替换其整份 config，或插入新行；没有"继承后合并"的语义，覆盖必须重述全部字段。

## 2. profile 与 bundle 的组合方式

一个运行中的 dsh 是"启动时按有序层组合出的插件树"（来源：docs/architecture.md、apps/cli/README.md）。

- **profile**：`$DSH_HOME/profiles/<name>/` 下的一个目录，含 `package.json`（`dsh.profile.bundles` 有序列表 + 树外插件依赖）与 `cordis.patch.yml`（用户自己的补丁层）。
- **bundle**：一个 npm 包，`package.json` 的 `dsh.bundle` 指向其 patch 文件；bundle 把自己插入的行留给上层继续 patch。
- **组合顺序**（作用在空根上）：profile 的 bundles 依序 → profile 的 `cordis.patch.yml` → 家目录 `$DSH_HOME/cordis.patch.yml` → 命令行 `--patch` overlay。后层按 row id 覆盖前层。
- **插件安装**：`dsh plugin --profile <name> add <pkg>` 转发给 pnpm 在该 profile 目录安装，并记录导出了 `dsh.bundle` 的包；包更新保留被禁用的 bundle 选择。
- **检查而不启动**：`dsh --profile web --dump-config` 打印组合后的树，`--dump-default-config` 看模板默认值。
- **内置 bundle**：`dsh-base`（模型、工具、持久化、sandbox/approval、设置、凭据、遥测）、`dsh-web-app`、`dsh-headless`、`dsh-sdk-app`、`dsh-sdk-preset`、`dsh-sdk-minimal`（唯一不使用 base 的独立树）、`dsh-acp-app`。
- **版本约束**：安装与启动会校验 `engines.dsh` 或 DSH peer 范围，不兼容插件需要显式确认精确版本豁免（`version-exemptions`）。

## 3. Agent loop 的组成

dsh 把循环拆成 **turn** 与 **step**：一个 step 是"一次模型请求 + 它引发的工具执行"；一个 turn 是零个或多个 step，从领取输入开始，到没有任何欠账为止（来源：docs/architecture.md#turn-flow）。

主流程（简化）：

```text
turn/start
  领取 next-step 输入与一条排队消息
  快照模型选择；捕获 ToolStep；组装 prompt sections 与工具 schema
  agent/pre-step（waterfall，可 reject 或改写消息）
  step/start
  agent/request → prepareCall 绑定适配器
  提交 system/message；追加 user/message；记录 request/header
  从日志派生并冻结模型历史
  llm/stream → 流式 assistant 增量
  tool/call → tools/pre-execute → tools/execute → tools/post-execute → tool/result
  step/end
  若工具结果或新输入要求继续 → 下一个 step
  agent/turn-stopping（串行终检）
turn/end
```

关键设计：

- **三类事件**：Session 事件（持久事实，进日志）、Agent 事件（`agent/*`，观察/拦截进行中的工作）、能力事件（`fs/*`、`tools/*`、`telemetry/*`，把策略挂到缝上而不 import 循环）。
- **waterfall 即中间件**：`agent/pre-step`、`agent/request`、`llm/stream`、`tools/pre|execute|post` 都是环绕式，监听器必须调用 `next()` 才委派；`agent/turn-stopping` 是串行且没有 `next()`。
- **取消语义**：在 `prepareCall` 或准入阶段取消，既不提交 system 候选也不提交用户消息；失败 step 会补齐缺失的工具结果。
- **重试**：重试复用同一次组装与 ToolStep；只有 surface replacement（如压缩）推进 generation 时才允许换面重试。

## 4. 统一 append-only execution trajectory

这是 dsh 最值得研究的部分。

- **日志是唯一事实源**：`core/session` 拥有 `SessionEvent` 定义与 append-only 日志；`deriveMessages()` 从日志投影出模型历史。原则写得很直白："**Model-visible means logged**"——每个模型请求都必须能从日志重建（来源：docs/architecture.md#session-log）。
- **两种 assistant 记录**：`assistant/message` 记录每次成功调用，并内嵌产生它的完整紧凑流；`assistant/attempt` 保留失败、重试、取消、流错误的结算，但不进入模型历史。硬进程丢失且未结算的尝试不会留下持久流。
- **inspect**：Web 的 Trajectory 视图（`@deepseek-ai/dsh-client-ui-trajectory`）是纯投影——按 turn/step 分组 User/Assistant/Tool/Subtool/压缩记录，带 token、耗时、TTFT、输入输出、图像与附件检查器；长历史从尾部打开、按页加载、只渲染可见行。模型侧另有 `session_event_read/search/trace`、`session_search/trace` 五个只读工具（`dsh-tool-session-query`）。
- **replay**：transcript、telemetry、持久化都从同一批结算事件派生；日志格式有版本号与相邻迁移链（`vN -> vN+1` 独立迁移包），只读打开不发布后继，写入打开才编码新版本。
- **fork**：`ctx.agents` 统一负责 create/resume/fork，交给 loop 注册的工厂；`subagent_fork` 复制父前缀到共享后端后创建子会话。子代理的运行时树成员关系由 "Subagent Activations" 拥有。
- 判断：把"可观测"做成日志的投影而不是旁路埋点，是这套架构最大的结构性优势；代价是任何模型可见的新输入都必须新增 Session 事件，插件改消息内容要注册纯投影。

## 5. preset 与 profile：先纠正一个说法

任务描述里写"四种 preset（standard / code / minimal / creator）与四种 profile（web / headless / acp / sdk）"。按仓库 master 的实际内容，这个说法需要修正（来源：packages/bundle/web-app/presets/、apps/cli/README.md）：

- **preset 实际是五个 patch**：`standard`（默认）、`minimal`、`chat`、`ptc`、`cordis`，位于 `packages/bundle/web-app/presets/` 与 `sdk-preset` 的同名目录。
  - `standard`：完整工具面，默认 preset，启用 plugin_manager（需可编辑 profile）。
  - `ptc`：以 `run_code` 为根工具，把其他工具生成为 TypeScript SDK 在程序里调用（PTC = programmatic tool calling）。
  - `cordis`：偏"改 harness 本身"的组合，persona 直接写 "You help the user customize dsh itself"，带 `cordis_inspect`、插件管理与 dsh-doc skill（来源：presets/cordis.patch.yml）。
  - `chat`：轻量对话向——persona + latest-reminder + web 工具 + 压缩，没有文件与 shell 工具（来源：presets/chat.patch.yml）。
  - `minimal`：持久 shell + `read_image` + 固定 persona，自动压缩与 `/compact`，不含文本文件工具与 Office 工具。
- **Creator 不是 preset，是 mode**：Desktop 的 Standard/Creator 模式，以及 Web 里 Standard、PTC、Creator 三种模式；Creator 打开 `plugin_manager`，允许 agent 在同一次对话里生成并 `install_bundle` 安装插件（来源：`.agents/notes/implemented/architecture/2026-09-16-creator-persistent-plugin-management.md`）。
- **profile 实际是六个 + 一个保留名**：`web`、`headless`、`sdk`、`sdk-preset`、`sdk-minimal`、`acp`，外加 Desktop 独占的 `desktop`（CLI 拒绝 boot 或 dump 该名字的请求）。
- 判断：任务描述可能来自某篇二手分析或旧版本。写文档时应以仓库为准，并在团队内同步这一纠正，否则后续设计讨论会引用不存在的 preset。

## 6. 工具集

按 `docs/tool-catalog.md`（生成的工具目录）归纳：

| 类别 | 代表工具 | 说明 |
|---|---|---|
| 文件 | `read`、`write`、`edit`、`apply_patch`、`read_image`、`glob`、`grep` | `apply_patch` 随 `edit` 默认开启；读后写策略由可选的 `fs-observation-policy` 提供，默认关闭；`grep`/`glob` 走打包的 ripgrep，不经 shell |
| Shell | `bash`（POSIX）、`pwsh`（Windows）、`bash` 持久 PTY 变体 | 每次调用解析一次 sandbox 策略；`run_in_background` 注册到通用 `ctx.jobs`，用 `job_list/output/kill` 管理 |
| 子代理 | `subagent`、`subagent_fork`、`send_message`、`wait_agent`、`list_agents`、`interrupt_agent` | 委派立即返回子代理名字；`send_message` 可转向或续聊；Team 模式另有 `team_task_*` 四件套 |
| 计划 | `exit_plan_mode` + `/plan` 命令 | 软引导，只加 `plan:policy` prompt section；状态是 log-only 的 `plan/mode` 事件，重启可恢复 |
| 调度 | `schedule_create/edit/list/view` | 存 RFC 5545 递归规则，可指定新会话或复用会话；**子代理不能调用** |
| MCP | `list_mcp_resources`、`read_mcp_resource`、`list_mcp_resource_templates` | MCP client 以配置行挂载；无配置时不注入任何工具或 prompt |
| 其他 | `todo_write`、`create_goal/update_goal`、`skill`、`web_search/web_fetch`、`lsp`、`terminal_*`、`enter_worktree/exit_worktree`、`workflow`、`ralph`、`plugin_manager`、`plugin_market`、`cordis_inspect`、`session_*` | 其中 `ralph` 是"每轮起一个全新子会话、只传有界 handoff"的 Ralph loop 实现；`workflow` 是脚本化多子代理编排 |

## 7. 插件开发路径

1. **最小插件**：一个导出 `apply(ctx)` 的 TypeScript 模块；`cordis.yml` 用 `- insert: [{ id, name: '/abs/path/to/plugin.ts' }]` 挂载；`pnpm dsh web --patch ./cordis.yml` 启动即生效（来源：docs/user/develop/basic/index.md）。
2. **三种形态**：函数、对象（`{ name, inject, apply }`）、类（`extends Service`，构造时 `super(ctx, 'myService')`）。提供服务的插件用类形态。
3. **工具 DSL**：`docs/user/develop/basic/tool.md` 给出工具定义方式；工具通过 `ctx.tools.register` 注册，自动进入 `tools/*` 管道与权限检查。
4. **Creator 模式（面向最终用户）**：agent 把插件写成 workspace 里的包与 Loader YAML，再调用 `plugin_manager.install_bundle` 安装；profile 锁、安装、启用与 HMR 由 Plugin Manager 负责。整个 `plugin_manager` 工具需要 `danger-full-access` 或**逐次审批**——因为 profile 变更能以宿主权限加载代码并影响其他会话；低 sandbox 模式下 `ask` 会询问、`never` 直接拒绝，full-access 会话无需额外批准。
5. **插件市场**：`plugin_market` 提供发现与安装入口；插件仓库可加 `dsh-plugin` topic 便于检索。
6. **知识随包分发**：`dsh-doc` skill 内附 `references/plugin-development.md`（路径：`packages/preset/agent-preset/skills/dsh-doc/references/plugin-development.md`）。任务描述里提到的 "cordis-plugin-development skill" 在仓库中不存在同名 skill，应以此路径为准。

## 8. 协议与集成面

- **ACP**：`dsh --profile acp` 启动一个 automation-only 的 ACP（Agent Client Protocol，agentclientprotocol.com）server，走 JSON-RPC stdio。能力：创建/恢复会话、选模型与 reasoning effort、挂 MCP server、提交/取消工作、接收语义更新、独立关闭会话；持久化支持跨进程 list/resume/close。明确不支持：删除、fork、transcript replay、附加目录（来源：packages/acp/acp/README.md）。
- **Python SDK**：`pip install deepseek-harness-sdk`，wheel 内含对应平台的 `dsh` 运行时（`deepseek-harness-sdk-runtime-<platform>-<arch>`），普通使用不需要系统 Node。客户端默认拉起 `dsh --profile sdk`，用 JSON-RPC over stdio 通信；`minimal.py` 选 `sdk-minimal`。Python 侧只暴露 profile 选择与有序 patch 文件，不暴露完整 Cordis 树。
- **Desktop**：Electron 应用内嵌同一套生产运行时，拥有保留 profile `desktop`；Electron 以 Node 模式启动私有 Desktop Host，Host 调用共享 CLI profile runner 与完整 Web 应用；窗口先加载打包的 Web 资源，等 boot injection 到位后在同一文档激活 client 插件。
- **风险提示**：`sdk-minimal` 明确"钉死 `danger-full-access`"，平台选择的持久 shell 可修改运行时可见的任意路径；官方建议用一次性 checkout 或容器。

## 9. 包结构与发布形态

- 唯一受支持的应用启动器是 `dsh`（`@deepseek-ai/dsh`）；SDK 与 ACP 都是 profile，不是独立 bin。仓库用 `verify-application-entrypoints` 拒绝任何绕过 `dsh` 的 Node 应用路径。
- 发布 tarball 含 `lib/`（打包运行时）、`src/`（TypeScript）、声明与 source map、`docs/`（文档站页面 + 全部 upgrade guide）。`docs/` 是构建产物，打包时发布暂存副本。
- bundle 是独立 npm 包（`@deepseek-ai/dsh-base` 等），profile 从安装目录优先解析，其次 profile 自己的 `node_modules`。
- Python wheel 打包同一 CLI；Desktop 在 `app.asar` 内携带同一份 `docs/` 与 `src/`。

## 10. 值得抄的 5 点

1. **日志即事实源**：所有模型可见输入必须落成事件，inspect/replay/fork/telemetry 都做投影。理由：一次性解决可观测、可复现、可分支三个需求，避免四套旁路。
2. **能力缝三角**：Service Definition / Provider / Consumer 分包，服务用抽象类而不是 interface。理由：换实现不动消费者，策略可以挂事件而不 import 循环。
3. **注册即 effect**：所有注册返回 disposer，卸载自动回收。理由：插件热重载与多 agent scope 隔离的前提。
4. **审批闭集 + fail-closed**：结果只有 `allowed-once`/`rejected`/`cancelled`/`unavailable`，缺应答即拒绝，审计成对写入。理由：安全语义可推理，不会因 UI 掉线而默认放行。
5. **Trajectory 视图**：turn-aware 账本 + 时间轴 + 记录检查器，全量从日志投影。理由：调试长任务时，"哪一步花了多少 token、哪个工具卡住"是第一需求。

## 11. 不该抄的 5 点

1. **概念密度过高**：profile、bundle、patch、preset、mode、scope、activation、seam、effect 同时存在，新人要读五份文档才能改一行配置。理由：认知成本会转化为集成 bug。
2. **沙箱词表只覆盖文件系统**：`SandboxMode` 不含网络与进程可见性，官方明说"Network and process visibility are outside this vocabulary"。理由：对编码 agent，出网与进程逃逸是同等重要的风险面。
3. **发布节奏与稳定性**：四个月 52 个版本、`latest` 长期停在 rc、破坏性变更写进 README。理由：生态伙伴无法承诺兼容性，插件作者会被迫追版本。
4. **插件即宿主代码**：`plugin_manager` 安装的包能以宿主权限运行，只靠一次审批把关。理由：供应链攻击面与"审批疲劳"叠加，需要签名、来源与权限清单。
5. **单一 launcher 的强约束**：所有应用必须走 `dsh <profile>`，vendored CLI 与进程内挂载被显式拒绝。理由：嵌入他人产品时，进程模型与生命周期往往不能由 harness 决定。

## 来源

- 仓库与 README：https://github.com/deepseek-ai/deepseek-harness
- 架构：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md
- Cordis 入门：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-primer.md
- CLI 与 profile：https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md
- 工具目录：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-catalog.md
- 沙箱：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sandbox.md
- 审批：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md
- 权限预设：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/permission-presets.md
- 压缩：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/compaction.md
- Python SDK：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/python-sdk.md
- ACP：https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md
- Cordis：https://github.com/cordiverse/cordis
- npm 元数据：https://registry.npmjs.org/@deepseek-ai/dsh
- 第三方分析：https://luby.co/blog/deepseek-harness-inside-the-open-source-agent-runtime/
