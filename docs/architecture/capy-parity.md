# 与 Capy 的能力对照（capy-parity）

> 状态：2026-12-13。左边是 Capy 的能力面，右边是 harness 目前的实现程度与代码位置。**未做的照实写**，不拿「设计里写了」冒充「已经能用」。

## 0. 结论

harness 已经具备 Capy 六层里的**协议与本地执行**：事件日志、线程、子代理、crew 契约、指令分层、本地门禁、自动化。差距集中在**外部世界**：GitHub 集成、常驻调度、UI、云端机器、Slack/Linear 连接，以及记忆与技能的自动发现。

## 1. 对照表

| Capy 能力 | harness 状态 | 代码 / 文档 | 差距 |
| --- | --- | --- | --- |
| 会话事件日志与恢复 | ✅ 已实现 | `packages/core/src/session/`、`docs/architecture/session-and-trajectory.md` | 无 |
| Agent 主循环（步数预算、中断、压缩） | ✅ 已实现 | `packages/core/src/agent/agent.ts`、`context/` | 无流式（重试与超时已实现，见 providers.md §4） |
| 工具与权限（allow/ask/deny、审计） | ✅ 已实现 | `packages/core/src/tools/`、`permissions/` | 不是 OS 级沙箱 |
| 线程（独立工作区、三种唤醒、重启恢复） | ✅ 已实现 | `packages/core/src/thread/`、`docs/architecture/multi-agent-threads.md` | 队列 runner 是内存回调，重启不续跑 |
| 子代理（冷启动、深度、并发、失败 Report） | ✅ 已实现 | `packages/core/src/subagents/`、`docs/architecture/orchestration.md` §3.1 | 共享工作区无写锁 |
| 队长/船员（Task/Report/ask/owner、事件恢复） | ✅ 已实现（库 + CLI） | `packages/core/src/crew/`、`docs/architecture/crew-protocol.md` | 无 UI；ask 超时/owner lease 靠调用时惰性清扫 |
| artifacts 上报与读取 | ✅ 已实现 | `packages/core/src/artifacts/` | 只有库 API，没有 CLI/UI |
| 指令分层（会话/AGENTS.md/规则/全局/技能索引） | ✅ 已实现（库 + Agent 循环 + CLI） | `packages/core/src/instructions/`、`docs/architecture/instructions.md` | 无热加载；`targetPath` 由调用方给 |
| 变更门禁（sha/检查/批准/fast-forward） | ✅ 本地 + GitHub | `packages/core/src/gate/`、`docs/architecture/change-gate.md` | GitHub 适配器已实现，未用真 token 实测 |
| 自动化（间隔/每日、去重、补偿） | ✅ 库 + CLI + daemon | `packages/core/src/automations/`、`docs/architecture/automations.md` | 单机常驻，没有跨机器调度 |
| 记忆（跨会话长期记忆） | 🚧 部分 | 指令分层里的全局 `~/.harness/AGENTS.md` 是唯一跨会话载体 | 没有条目化记忆、写入/去重/检索 |
| 技能（发现 + frontmatter + 索引 + 按需读取） | ✅ 已实现（库 + CLI） | `packages/core/src/skills/`、`docs/architecture/skills.md` | 没有安装/市场通道；`allowed-tools` 只是声明；`when` 只做 glob |
| GitHub PR / review / checks 集成 | ❌ 未做 | `gate/github.ts` 是抛 `gate_adapter_unavailable` 的空壳 | 需要 gh CLI 或 token（`contents:write`、`pull_requests:write`），以及 PR/check runs/review 的映射 |
| 常驻调度（automation daemon） | ✅ 已实现 | `packages/core/src/automations/daemon.ts`、`docs/architecture/automations.md` §6 | 由系统 supervisor 拉起前需自己保活 |
| UI（threads/pulls/drive 浏览与预览） | ❌ 未做 | 只有 CLI 与 JSONL | 无前端、无预览服务 |
| 云端机器 / 远程执行 | ❌ 未做 | 无 | 没有传输协议与信任模型 |
| Slack / Linear 集成 | ❌ 未做 | 无 | 没有 webhook、消息回写与身份映射 |
| MCP 客户端 | ✅ 已实现（库 + CLI） | `packages/core/src/mcp/`、`docs/architecture/mcp.md` | 只做 tools；不做 resources/prompts；失败不自动重启 server |
| Hooks | ✅ 已实现（库 + Agent 循环） | `packages/core/src/hooks/`、`docs/architecture/hooks.md` | 只有 preToolUse/postToolUse/userPrompt；无 CLI 命令、无进程外隔离 |
| 插件（`.harness/plugins/*.mjs` 提供工具） | ✅ 已实现（库 + CLI） | `packages/core/src/plugins/`、`docs/architecture/plugins.md` | 同进程无隔离；无安装/版本/依赖管理；schema 只支持子集 |

## 2. 「部分」具体差在哪

- **记忆**：全局指令文件能承担「长期偏好」，但它是整文件注入，没有条目、没有检索、没有写入通道；要补齐需要：条目 schema、写入事件、去重与过期、按相关性注入。
- **技能**：索引与按需读取已经有了（只注入 name + description），缺的是发现渠道（从仓库/市场安装）、触发策略（什么时候该读正文）与版本管理。
- **门禁**：本地判定完整，远端只差适配器；但 GitHub 的 approval 由平台校验，接上后本地的「令牌」概念应改为读 review 状态，而不是自己造。

## 3. 如果按 Capy 的顺序补齐

1. **GitHub 门禁适配器**：最小可用是 token + REST（创建/查询 PR、读 check runs、读 review、merge 带 sha）。风险最低，收益立刻可见。
2. **常驻调度**：一个 `harness auto daemon`（循环 `tick` + 信号退出）即可，不需要新协议。
3. **记忆条目化**：先把「写入事件 + 检索注入」做出来，再谈压缩与遗忘。
4. **UI/云端/集成**：都属于新边界，需要各自的 ADR；不建议在协议稳定前动。
