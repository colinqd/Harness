# harness 文档地图

harness 是一个本地终端编码代理的 M0 骨架：TypeScript + Node 24 + pnpm workspace。文档用中文写设计，代码标识符与命令保留英文。

## 从哪里开始

### 第一次接触项目

1. [根 README](../README.md) — 项目是什么、一分钟跑起来。
2. [getting-started](dev/getting-started.md) — 环境、命令、目录、FAQ。
3. [architecture](architecture/architecture.md) — 分层、组件、一次 turn 的时序。

### 想理解核心机制

按依赖顺序读：

1. [agent-loop-and-context](architecture/agent-loop-and-context.md) — 主循环、消息模型、预算与压缩。
2. [tools](architecture/tools.md) — 工具契约、执行器、路径/命令边界、结果预算。
3. [permissions](architecture/permissions.md) — 策略、审批、审计、信任边界。
4. [session-and-trajectory](architecture/session-and-trajectory.md) — 事件模型、恢复、回放、fork。
5. [multi-agent-threads](architecture/multi-agent-threads.md) — 线程对象、三种唤醒源、Task/Report、工作区隔离。
6. [providers](architecture/providers.md) — 适配器、格式差异、流式与降级。
7. [sandbox-backend](architecture/sandbox-backend.md) — 执行后端、三条沙箱路径、Windows 边界。

### 想扩展或规划

- [extensions](architecture/extensions.md) — 工具/Provider/策略/hook/技能/插件的边界。
- [orchestration](architecture/orchestration.md) — 子代理、并行、handoff、续跑。
- [observability-and-eval](architecture/observability-and-eval.md) — 轨迹指标、评测、回归。
- [desktop](architecture/desktop.md) — `harness desktop`：app 窗口（msedge/chrome --app）、生命周期、快捷方式生成与不覆盖规则。
- [web-board](architecture/web-board.md) — `harness web` 只读看板：路由、只读边界、为什么零框架。
- [mcp](architecture/mcp.md) — MCP 客户端：配置、stdio/http、`mcp__<server>__<tool>`、权限前缀规则、失败语义。
- [hooks](architecture/hooks.md) — Hooks：`.harness/hooks/` 的三个拦截点、fail-closed 与 `hook_event`/`hook_denied` 审计。
- [skills](architecture/skills.md) — 技能：三层发现与优先级、frontmatter 契约、`when` 相关标注、`harness skills list|show`。
- [plugins](architecture/plugins.md) — 插件：`.harness/plugins/*.mjs` 的工具形态、schema 子集、权限/超时/异常语义、ctx 边界。
- [roadmap](dev/roadmap.md) — M0 到 M5 的目标、验收、风险。

### 想贡献代码

- [conventions](dev/conventions.md) — 代码风格、错误、日志、提交、PR。
- [testing](dev/testing.md) — 单测、Mock、会话断言、录制回放、评测。
- [cli-contract](dev/cli-contract.md) — `--json` 输出契约与 0/1/2/3 退出码。
- [doctor](dev/doctor.md) — `harness doctor` 检查项、warn/fail 判定、为什么只报告不修复。
- [packaging](dev/packaging.md) — 打包成可 npx / 全局安装的形态，冒烟与 CI。
- [ADR-0001](decisions/ADR-0001-language-and-runtime.md) — 语言与运行时。
- [ADR-0002](decisions/ADR-0002-event-sourced-session.md) — 事件溯源会话。
- [ADR-0003](decisions/ADR-0003-permission-model.md) — 权限模型。
- [ADR-0004](decisions/ADR-0004-package-and-extension-boundary.md) — 包与扩展边界。
- [ADR-0005](decisions/ADR-0005-sandbox-backend.md) — 执行后端与沙箱选型。

## 文档状态

| 文档 | 状态 | 说明 |
| --- | --- | --- |
| architecture | ✅ 已实现 | M0 的真实分层 |
| agent-loop-and-context | ✅ 已实现 | 压缩/中断/恢复均有代码 |
| tools | ✅ 已实现 | 六个内置工具与预算 |
| permissions | ✅ 已按报告对齐 | guardrails-report 的 7 个结论见第 9 节；safety.mode 四档见第 3.1 节 |
| session-and-trajectory | ✅ 已实现 | JSONL、恢复、fork |
| multi-agent-threads | ✅ 最小骨架 | ThreadRuntime/CLI/并发上限/重启恢复；跨机器未做 |
| memory | ✅ 可用 | `docs/architecture/memory.md`；JSONL 条目 + 独立指令层 + add/list/search/forget |
| cost | ✅ 可用 | `docs/architecture/cost-and-pricing.md`；价格表 + unknown 规则 + 父子汇总 |
| providers | ✅ 可用 | OpenAI 兼容（含 SSE 流式、超时与重试）、mock |
| sandbox-backend | ✅ M0.5 | SandboxBackend + restricted-direct；硬隔离 M2 |
| extensions | 🧭 设计 | 静态扩展已实现；hook/插件未实现 |
| orchestration | 🧭 部分 | L2 subagent（冷启动/Report/深度 3/并发排队）已实现；任务图与 handoff 仍 M4 |
| crew-protocol | 🧭 部分 | L3 契约 + spawn_crew_thread 接线已实现；CLI 与 ask 超时未做 |
| instructions | 🧭 部分 | L5 分层加载器已接 Agent 循环与 instructions 子命令；hook/远程未做 |
| change-gate | ✅ 本地 + GitHub | L4 本地门禁 + 令牌事件化 + GitHub REST 适配器 + CLI + demo；GitHub 侧未用真 token 实测 |
| automations | 🧭 部分 | L6 间隔/每日调度、文件持久化、重叠跳过与停机补偿；无常驻进程 |
| capy-parity | 🧭 对照 | 与 Capy 的能力对照，未做项如实标注 |
| observability-and-eval | 🚧 计划 | M5 |
| getting-started | ✅ 可用 | 命令已在 Node 24.24.0 上验证 |
| conventions | ✅ 可用 | 团队约定 |
| roadmap | 🧭 计划 | 随实现更新 |
| testing | ✅ 可用 | 207 个离线测试 |
| ADR 0001–0005 | ✅ 已接受 | 决策与代价 |

标记含义：✅ 与代码一致；🧭 有设计、部分实现；🚧 只有计划，不要按它写代码。

## 写作约定

- **现状与设计分开**：文档在开头标注状态；未实现的接口明确写“未实现”，不把计划写成事实。
- **每个决定写代价**：不只写“我们选择了 X”，还要写“因此失去了 Y，怎么缓解”。
- **图用 mermaid**：流程图/时序图/状态图，便于维护；不要贴 ASCII 大图。
- **命令必须可跑**：新增/修改命令时，在干净环境验证并更新输出示例。
- **链接用相对路径**：文档之间互相链接，避免死链。
- **ADR 不可静默改写**：决策变化时新增 ADR 或标注“已被 ADR-xxxx 取代”。

## 目录

```
docs/
  README.md                 本文件
  architecture/             架构设计（11 篇）
  dev/                      开发指南（5 篇）
  decisions/                ADR（4 篇）
  reference/                外部参考调研（由其他线程维护，不属于本目录的作者范围）
```

> `docs/reference/` 是调研材料，不是实现规范；当它与 `architecture/` 冲突时，以实现与 ADR 为准，并在 permissions 第 9 节记录差异。
