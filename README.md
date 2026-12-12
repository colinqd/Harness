# harness

本地优先的终端编码代理骨架：**一次请求 → 模型 → 工具 → 权限 → 可恢复的事件日志**。M0/M0.5 用 TypeScript + Node 24 + pnpm workspace 实现，目标是先把“可信的一轮”和“可控的执行后端”跑通，再逐步加流式、硬隔离、扩展与编排。

- 当前里程碑：**M0（骨架）/ M0.5（执行后端）**
- 测试：47 个离线测试，不需要网络或 API key
- 运行时依赖：仅 `zod`
- 文档：[docs/README.md](docs/README.md)

## 一分钟跑起来

```bash
pnpm install
pnpm build
pnpm test
pnpm cli --headless "say hi"     # 没有密钥时自动使用 mock，输出 hi
```

交互式 REPL：

```bash
pnpm dev
```

```
harness 0.1.0 | M0.5
session  20261212-120155-52b364
provider mock (mock-1)
workspace D:\Prog\harness\harness
log      .../.harness/sessions/20261212-120155-52b364.jsonl
› read package.json
› /exit
```

接入真实模型：

```bash
export OPENAI_API_KEY=sk-...
export OPENAI_BASE_URL=https://api.openai.com/v1   # 可选，兼容任意 OpenAI 网关
export MODEL=gpt-4o-mini                            # 可选
pnpm cli --headless "列出 src 下的 TypeScript 文件"
```

> 要求 Node.js ≥ 22.12（推荐 24 LTS）与 pnpm 10。仓库在 Node 24.24.0 上验证。

## 现在能做什么

| 能力 | 状态 |
| --- | --- |
| Agent 主循环（步骤预算、Ctrl+C 中断、终止原因） | ✅ |
| 工具：read / write / edit / list / glob / bash | ✅ |
| 路径守卫（工作区边界、符号链接、绝对路径） | ✅ |
| bash 静态守卫（cwd 固定、拒绝绝对路径、父目录穿越、破坏性命令） | ✅（不是沙箱） |
| SandboxBackend：realpath / taskkill 树回收 / 64KB 落盘 / env 白名单 | ✅ restricted-direct（partial） |
| 权限：allow / ask / deny、审批接口、审计事件 | ✅ |
| 会话：append-only JSONL、恢复、fork、token 用量 | ✅ |
| 上下文：token 预算、微压缩、阈值压缩、大输出落盘 | ✅ |
| Provider：OpenAI 兼容、Mock、无密钥回退 | ✅ |
| CLI：REPL、headless、`--resume`、`--yes` | ✅ |
| 流式 / 重试 / OS 沙箱 / hook / 子代理 / 评测 | 🚧 见路线图 |

## 架构一图

```mermaid
flowchart LR
  CLI["@harness/cli\nREPL / headless"] --> AGENT["Agent\n循环"]
  AGENT --> CTX["Context\n预算/压缩"]
  AGENT --> PERM["Permission\n策略/审批"]
  AGENT --> REG["ToolRegistry\n校验/执行"]
  AGENT --> SESS["Session\nJSONL 事件"]
  AGENT --> PROV["Provider\nOpenAI / Mock"]
  REG --> TOOLS["read/write/edit/list/glob/bash"]
  AGENT --> SBOX["SandboxBackend\nrestricted-direct"]
  SESS --> FS[".harness/sessions + overflow"]
```

设计要点：

- **工作区是唯一文件边界**：文件工具解析路径并拒绝越界；bash 的 cwd 固定在工作区。
- **日志是唯一会话真相**：消息从事件投影，恢复/fork/回放共用一条路径。
- **工具调用必经权限层**：策略给出 allow/ask/deny，审批与结果写审计事件。
- **core 不依赖 CLI**：可在测试、未来 HTTP/IDE surface 中复用。

## 命令

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 启动 REPL（tsx，无需 build） |
| `pnpm cli --headless "..."` | 单次运行 |
| `pnpm cli --resume <id>` | 恢复会话 |
| `pnpm build` | `tsc -b` |
| `pnpm test` | vitest，全离线 |
| `pnpm sandbox:poc` | 四条执行后端场景（越界/树回收/中文截断/路径） |
| `pnpm typecheck` | 源码 + 测试类型检查 |
| `pnpm check` | typecheck + test |

环境变量：`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`MODEL`、`HARNESS_PROVIDER`、`HARNESS_APPROVAL`、`HARNESS_MAX_STEPS`、`HARNESS_TOKEN_BUDGET`、`HARNESS_TOOL_OUTPUT_LIMIT`、`HARNESS_SESSION_DIR`。完整说明见 [getting-started](docs/dev/getting-started.md)。

## 文档

- [文档地图与推荐阅读顺序](docs/README.md)
- [总体架构](docs/architecture/architecture.md)
- [主循环与上下文](docs/architecture/agent-loop-and-context.md)
- [工具系统](docs/architecture/tools.md)
- [权限与审批](docs/architecture/permissions.md)
- [会话与轨迹](docs/architecture/session-and-trajectory.md)
- [Provider](docs/architecture/providers.md)
- [执行后端与沙箱](docs/architecture/sandbox-backend.md)
- [快速开始](docs/dev/getting-started.md) · [工程约定](docs/dev/conventions.md) · [测试](docs/dev/testing.md) · [路线图](docs/dev/roadmap.md)
- [ADR-0001 语言与运行时](docs/decisions/ADR-0001-language-and-runtime.md) · [ADR-0002 事件溯源](docs/decisions/ADR-0002-event-sourced-session.md) · [ADR-0003 权限模型](docs/decisions/ADR-0003-permission-model.md) · [ADR-0004 包与扩展边界](docs/decisions/ADR-0004-package-and-extension-boundary.md) · [ADR-0005 执行后端](docs/decisions/ADR-0005-sandbox-backend.md)

## 仓库结构

```
packages/
  core/    agent, context, permissions, providers, sandbox, session, tools, config
  cli/     args, REPL, headless, rendering
scripts/   sandbox-poc
tests/     47 个离线行为测试
docs/      architecture / dev / decisions
```

## M0/M0.5 的边界

M0 证明的是“循环与记录可信”，M0.5 证明的是“执行后端可替换、进程可控”，都不是“功能齐全”：

- bash 走受限直跑后端：realpath/树回收/输出预算/env 白名单，但**不是安全沙箱**；真实隔离在 M2（Linux bwrap/容器、Windows Job Object）。
- 没有流式、重试、多 provider 路由；provider 失败即 turn 失败。
- 没有 hook、插件、技能包；扩展需要编译期注册。
- 没有子代理、并行工具、任务计划；M4 设计见文档。
- token 估算是字符启发式，不是精确 tokenizer。

路线图与验收标准见 [docs/dev/roadmap.md](docs/dev/roadmap.md)。
