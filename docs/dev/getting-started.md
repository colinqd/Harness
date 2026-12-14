# 快速开始

## 1. 环境要求

| 组件 | 版本 | 说明 |
| --- | --- | --- |
| Node.js | **24 LTS 推荐**，最低 22.12 | 依赖 `node:fs.globSync`、内置 fetch；仓库在 24.24.0 上验证 |
| pnpm | 10.x | workspace 与 `workspace:*` 协议 |
| 操作系统 | Windows 10/11、macOS、Linux | Windows 10 1809 可用（受限直跑）；OS 级沙箱仅在 Linux/CI 计划 |

如果 `pnpm` 不在 PATH：

```bash
corepack enable          # Node 自带；或
npm install -g pnpm@10   # 全局安装
```

本仓库的 `package.json` 固定 `packageManager: pnpm@10.18.3`，避免不同小版本产生不同 lockfile。

## 1.5 在新仓库里从零开始（`harness init`）

装好之后，在自己的仓库根目录跑一次：

```bash
harness init --yes      # 已存在的文件不覆盖；--force 才覆盖
```

它写出一套最小可用骨架：`.harness/config.json`（`safety.mode: standard`）、`pricing.json`（内置价格 + 怎么加模型）、`AGENTS.md`（项目规则模板）、`skills/example/SKILL.md`（带 `name`/`description`/`when`）、`plugins/example.mjs`（`plugin__example__word_count`，`risk: low`）、`hooks/log-tools.mjs`（`preToolUse` 只记录不拦截）、`mcp.json`（空 `servers`）。

生成后立刻可验证（都不需要 key）：

```bash
harness doctor
harness skills list
harness plugins list
harness --headless "word count of README.md"
```

最后一条会用 mock provider 真的调到 `plugin__example__word_count`，输出 `<n> words in README.md`。

`.gitignore` 只排除运行时产物，配置要进 git：

```gitignore
.harness/threads/
.harness/sessions/
.harness/gate/
.harness/automations.log
```

`.harness/config.json`、`pricing.json`、`mcp.json`、`AGENTS.md`、`skills/`、`plugins/`、`hooks/` 都应保留（团队共享的配置，不是本机状态）。

## 2. 安装与第一次运行

```bash
git clone https://github.com/colinqd/MyHarness.git
cd harness
pnpm install
pnpm build
pnpm test
pnpm cli --headless "say hi"
```

没有 `OPENAI_API_KEY` 时，CLI 自动使用 MockProvider，输出 `hi`。这条路径不需要网络，适合验证环境。

启动交互式 REPL：

```bash
pnpm dev
```

```
harness 0.1.0 | M0
session  20261212-120155-52b364
provider mock (mock-1)
workspace D:\Prog\harness\harness
log      D:\Prog\harness\harness\.harness\sessions\20261212-120155-52b364.jsonl
› 
```

REPL 命令：

| 命令 | 作用 |
| --- | --- |
| `/help` | 命令列表 |
| `/session` | 会话 id、日志路径、事件数、token |
| `/history` | 最近 12 条消息预览 |
| `/tools` | 内置工具、风险等级、说明 |
| `/safety [mode]` | 查看或切换四档安全模式 |
| `/approve on\|off` | 本次会话自动批准开关 |
| `/new` | 新建会话 |
| `/exit` | 退出（日志已落盘） |

Mock 模式下可以直接试工具循环：

```
› read package.json
› list
› glob **/*.ts
› bash echo hello
```

写操作是否触发审批取决于 `safety.mode`：`standard`/`strict` 下写与执行会 ask（`/approve on` 或启动时 `--yes` 可自动批准），`permissive` 下工作区内写自动放行，`off` 不审批。

## 3. 安全边界开关（safety.mode）

四档开关决定「哪些工具调用自动放行、哪些要批准、哪些直接拒绝」。默认 `standard`。

| 模式 | 适合场景 | 行为 |
| --- | --- | --- |
| `strict` | 不可信仓库、第一次跑新项目 | 读自动；写与执行全部要批准；网络命令 deny；工作区外/凭据 deny |
| `standard` | 日常（默认） | 读自动；工作区写与执行按规则批准；危险命令/工作区外/凭据读 deny；网络命令 ask |
| `permissive` | 信任的仓库、批量改动 | 工作区内写与常规命令自动；凭据、工作区外、git 历史改写、破坏性删除、后台常驻仍要批准 |
| `off` | 明确知道后果的本地自动化 | 不审批、不做路径与命令限制；仍写审计、仍受循环/成本上限、仍不能改 safety 配置、子代理仍不能提级 |

完整矩阵（工具 × 四档）见 [permissions.md 第 3.1 节](../architecture/permissions.md#31-safetymode-四档矩阵)。

### 配置入口与优先级

从低到高：

1. 配置文件 `<workspace>/harness.config.json`
2. 环境变量 `HARNESS_SAFETY`
3. CLI 参数 `--safety <mode>`

```json
{
  "safety": {
    "mode": "standard"
  }
}
```

```bash
HARNESS_SAFETY=strict pnpm cli --headless "read package.json"
pnpm cli --headless "fix the tests" --safety permissive
pnpm cli --safety strict
```

`--resume` 默认沿用会话事件里记录的模式；只有显式 `--safety` 才能覆盖，避免改环境变量后悄悄放宽已有会话。

### 启动、切换与审计

- `permissive` 与 `off` 启动时在 stderr 打横幅，REPL 头部也会显示 `safety <mode>`。
- 交互式 REPL 用 `/safety` 查看当前模式，`/safety permissive` 等切换。每次切换写 `safety_mode_changed` 事件（`from`/`to`/`source`/`at`），只进审计，不进模型上下文。
- 非交互模式（`--headless` 或 stdin 不是 TTY）使用 `off` 必须同时给 `--yes-off`，否则启动即退出码 2：

```bash
pnpm cli --headless "run the migration" --safety off --yes-off
```

- `off` 仍保留：审计事件、`HARNESS_MAX_STEPS` / token 预算、工具不得修改 `harness.config.json` / `.harness/safety.json` / `.harness/sessions/**`、子代理模式不得高于父级。
- 网络是**命令级策略**（`strict` deny、`standard` ask），不是内核网络隔离；`restricted-direct` 后端仍以当前用户权限运行。真正的隔离见 `docs/architecture/sandbox-backend.md`。

`HARNESS_APPROVAL=ask|allow|deny` 仍可用，但只是旧版别名（`allow→permissive`、`deny→strict`、`ask→standard`）；新代码请用 `HARNESS_SAFETY`。

## 4. 接入真实模型

```bash
export OPENAI_API_KEY=sk-...
export OPENAI_BASE_URL=https://api.openai.com/v1   # 可选
export MODEL=gpt-4o-mini                            # 可选
pnpm cli --headless "列出 src 下的 TypeScript 文件"
```

兼容任意 OpenAI `/chat/completions` 网关（vLLM、LiteLLM、OpenRouter 等）。如果网关路径不是 `/v1`，把 `OPENAI_BASE_URL` 指到包含 `/v1` 的基地址。

注意：

- 工具调用依赖模型的 function calling 能力；不支持 tool call 的模型只会返回文本。
- 没有密钥时会回退 mock 并在 stderr 警告；不要误以为在用真实模型。
- provider 失败不会自动重试（M0），turn 直接失败并写 `error` 事件。

## 5. 命令一览

| 命令 | 作用 |
| --- | --- |
| `pnpm install` | 安装 workspace 依赖 |
| `pnpm dev` | 启动 REPL（tsx，无需先 build） |
| `pnpm cli --headless "..."` | 单次运行；`--yes` 自动批准 ask 级工具 |
| `pnpm cli --safety strict` | 用指定安全模式启动（覆盖配置/环境变量） |
| `pnpm cli --headless "..." --safety off --yes-off` | 非交互下显式关闭审批与路径/命令限制 |
| `pnpm cli --no-stream` | 关闭 SSE 流式，改回一次性响应（老网关/代理会缓冲 SSE 时用） |
| `pnpm cli --resume <id>` | 恢复会话并继续 |
| `pnpm cli thread new "<task>"` | 创建并运行线程，打印 id/status/workspace/log/report |
| `pnpm cli thread send <id> "..."` | 给线程发消息；waiting 线程会被唤醒 |
| `pnpm cli threads` | 列出线程状态、成本与事件日志路径 |
| `pnpm cli thread logs <id>` | 打印线程 JSONL 事件日志 |
| `pnpm cli thread cancel <id>` | 取消运行/排队中的线程 |
| `pnpm build` | `tsc -b`，输出 `packages/*/dist` |
| `pnpm e2e` | 端到端真实任务：坏测试 → 线程修 → 门禁合并 → 断言干净且通过（mock，离线） |
| `pnpm e2e:real` | 同上但走真实模型（需要 key，会打印真实成本） |
| `pnpm pack:smoke` | 打包 → 离线安装 → `npx harness` 冒烟（见 [packaging](packaging.md)） |
| `pnpm test` | vitest，全部离线 |
| `pnpm test:watch` | 监听模式 |
| `pnpm typecheck` | 源码 + 测试类型检查 |
| `pnpm check` | typecheck + test |
| `pnpm sandbox:poc` | 执行后端四场景 PoC（越界/树回收/中文截断/路径） |

headless 示例：

```bash
pnpm cli --headless "say hi"
pnpm cli --headless "list" --yes
pnpm cli --headless "read package.json" --provider mock
pnpm cli --headless "bash echo hello" --yes
pnpm cli --headless "list" --safety strict
pnpm cli --headless "bash echo hello" --safety permissive
```

CLI 参数完整列表见 `pnpm cli --help`。

线程运行时（详见 [multi-agent-threads](../architecture/multi-agent-threads.md)）：

```bash
pnpm cli thread new "summarize the repo"
pnpm cli threads
pnpm cli thread send <id> "continue"
pnpm cli thread logs <id>
```

线程状态由 `<workspace>/.harness/threads/<id>/events.jsonl` 推导；进程重启后用 `harness threads` 可直接看到恢复后的状态、成本与未到期的定时器。

## 6. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `OPENAI_API_KEY` | 无 | 存在时默认使用 OpenAI provider |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | 兼容网关地址 |
| `MODEL` / `HARNESS_MODEL` | 自动探测或 `gpt-4o-mini` | 模型 id；`--model` 优先 |
| `HARNESS_PROVIDER` | 自动 | `openai` / `mock` |
| `HARNESS_FORCE_MOCK` | 未设置 | `1` 时强制 mock provider，即使有 key 也不联网（测试用） |
| `HARNESS_SAFETY` | `standard` | `strict` / `standard` / `permissive` / `off` |
| `HARNESS_APPROVAL` | 未设置 | **已弃用**的旧别名：`allow→permissive`、`deny→strict`、`ask→standard` |
| `HARNESS_MAX_STEPS` | 24 | 每个 turn 的 provider 调用上限 |
| `HARNESS_TOKEN_BUDGET` | 64000 | 上下文估算预算 |
| `HARNESS_TIMEOUT_MS` | 120000 | 单次 provider 请求超时；429/5xx/网络错误自动重试最多 3 次 |
| `HARNESS_STREAM` | 未设置 | `0` 时关闭流式（等同 `--no-stream`） |
| `HARNESS_TOOL_OUTPUT_LIMIT` | 12000 | 工具结果字符上限，超出落盘 |
| `HARNESS_SESSION_DIR` | `<workspace>/.harness/sessions` | 事件日志目录 |

## 7. 目录导航

```
harness/
  packages/
    core/src/
      agent/            主循环
      context/          token 预算与压缩
      permissions/      策略、审批、审计
      providers/        OpenAI / Mock
      sandbox/          SandboxBackend、受限直跑、树回收
      session/          JSONL 事件、恢复、fork
      thread/           Thread 事件日志、Task/Report、三种唤醒
      subagents/        spawn_subagent、冷启动子代理、深度/并发
      crew/             L3 Task/Report/ask/owner 契约与校验
      instructions/     指令分层、glob 作用域、预算截断、技能索引
      gate/             变更门禁、local 适配器、GitHub 空壳
      automations/      间隔/每日调度、持久化、tick 去重与补偿
      tools/            注册表、路径/命令守卫、内置工具
      config.ts         环境变量与默认值
      types.ts          消息、工具、provider 接口
    cli/src/            args / REPL / headless / 渲染
  scripts/              sandbox-poc
  tests/                207 个离线行为测试
  docs/
    architecture/       设计文档（先读这里）
    dev/                开发指南
    decisions/          ADR
  .harness/             运行时生成（gitignored）
```

更细的代码地图见 `docs/architecture/architecture.md` 第 6 节。

## 8. 常见问题

**`pnpm install` 报 `Unsupported engine`**
Node 低于 22.12。升级 Node 或使用 nvm/fnm 切换；不要用 Node 18。

**Windows 上 `pnpm dev` 中文乱码**
把终端代码页设为 UTF-8（`chcp 65001`），或使用 Windows Terminal。源码与日志都是 UTF-8。

**`pnpm cli` 打印的是 mock 回复**
没有 `OPENAI_API_KEY`，或显式 `--provider mock`。看 stderr 是否有回退警告。

**工具调用被拒绝**

先看 `safety.mode`：`standard`/`strict` 下写与执行会 ask，headless 没有审批人时需要 `--yes`，REPL 输入 `y` 或 `/approve on`；`standard` 的网络命令、`permissive` 的凭据/工作区外/git 历史改写等硬禁项也要批准；`strict` 会直接拒绝网络命令与工作区外路径。只有 `off` 不审批，但非交互下必须显式 `--yes-off`。

**为什么 `--safety off` 还要 `--yes-off`**

`off` 关掉审批与路径/命令限制，风险最高。非交互运行（CI、脚本、管道）必须同时给 `--yes-off`，防止环境变量或配置里的 `off` 静默生效；交互式 REPL 不需要。

**bash 命令被拒绝（absolute path / parent-directory）**
M0 的静态守卫不允许绝对路径、`..`、家目录引用。改用工作区内相对路径；这是限制，不是 bug。

**会话在哪里**
`<workspace>/.harness/sessions/<id>.jsonl`。REPL 启动时打印路径；`/session` 也能看到。删除该文件即删除会话。

**能否在子目录运行**
可以。`--cwd` 指定工作区根目录；默认是当前目录。工具与 bash 都以该目录为边界。

**测试需要网络或密钥吗**
不需要。MockProvider 与 fake fetch 覆盖全部测试；真实 provider 只在手动运行时使用。

## 9. 下一步

- 想改代码：读 `docs/dev/conventions.md` 与 `docs/dev/testing.md`。
- 想理解设计：读 `docs/architecture/architecture.md`，再按 `docs/README.md` 的顺序。
- 想知道还缺什么：读 `docs/dev/roadmap.md`。
