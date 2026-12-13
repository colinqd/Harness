# `harness doctor`：一屏看清这台机器缺什么

```bash
harness doctor                # 人读的一行一项
harness doctor --json         # 给脚本/CI 用的结构化结果
harness doctor --model <id>   # 用一次最小对话证明这个模型能用（比列模型更接近真活）
```

本机真实输出（这台 Windows、没有 key）：

```text
ok    node         v22.14.0 (needs >= 22.12)
ok    git          git version 2.54.0.windows.1; inside D:/Prog/harness/harness
warn  api-key      OPENAI_API_KEY is not set; every command falls back to the mock provider
                   → export OPENAI_API_KEY=sk-... (optional OPENAI_BASE_URL=https://your-gateway/v1) for real runs
warn  gateway      skipped: no key to test with
warn  model-price  gpt-4o-mini has no price entry; costs show "unknown" instead of a number
                   → add gpt-4o-mini to .harness/pricing.json (models or aliases), or pass --model with a priced id
ok    daemon       no lock: the automation daemon is not running
ok    worktree     git worktree add/remove works in a temp repository
ok    harness-dir  D:\Prog\harness\harness\.harness is writable

5 ok · 3 warn · 0 fail — nothing blocking
```

## 1. 检查项与判定

| 项 | ok | warn | fail |
| --- | --- | --- | --- |
| `node` | 版本 ≥ 22.12 | — | 版本过低 |
| `git` | git 可执行**且**当前目录在仓库内 | git 可用但不在仓库内（新线程会拿到空目录） | git 跑不起来 |
| `api-key` | `OPENAI_API_KEY` 已设置 | 未设置（一切回落 mock） | — |
| `gateway`（默认，列模型） | `/models` 返回了模型列表，并显示数量与其中多少个有价格 | 没有 key / `HARNESS_FORCE_MOCK=1` 跳过；**HTTP 401/403**：令牌列不出模型但可能仍能对话；列表为空 | 网络层失败（连不上 / 超时）或网关 5xx |
| `gateway`（给了 `--model` / `MODEL`） | 对该模型发一次 `max_tokens: 1` 的对话请求并成功 | — | 网络层失败，或对话请求 401/403 / 其它非 2xx |
| `model-price` | 当前 `model` 在价格表里 | 没有价格（成本显示 `unknown`） | — |
| `daemon` | 没有锁，或锁里的 pid 还活着 | 锁存在但 pid 已死（陈旧锁） | — |
| `worktree` | 在临时 git 仓库里 `worktree add` + `remove` 成功 | 调用方显式跳过 | `worktree add` 失败（线程只能拿到空目录） |
| `harness-dir` | `.harness` 可创建、可写 | — | 不可写 |

退出码：**任何一项 `fail` → 3；否则 0**（warn 不失败）。与 `docs/dev/cli-contract.md` 的约定一致。

## 2. gateway 为什么要分层

同一个网关可能「列不出模型但能对话」：new-api 这类网关按令牌分组授权，`GET /models` 常被 403，而 `POST /chat/completions` 正常。把 403 当成「网关不可达」是误报（第一版就是这么错的，还把错误体里的占位符当成模型名打印出来）。现在的规则：

- **连接层失败**（fetch 抛错 / 超时）→ `fail`：真的连不上，什么都干不了。
- **HTTP 401/403** → `warn`：令牌权限问题；文案写「模型列表不可用」并建议 `--model` 指定已知模型，**不打印错误体里的任何占位符**。
- **给了模型** → 直接发一次 `max_tokens: 1` 的对话请求：成功才算真的能干活；403 才 `fail`，并建议先跑 `harness models`。

这就是 `--model` 值得多打一次请求的原因：它能区分「这个网关的权限分组很别扭」和「这个模型根本不能用」。

## 3. 为什么这些是 warn、那些是 fail

判定标准只有一条：**「这台机器现在能不能跑真活」被挡住了没有？**

- 缺 key、模型没价格、gateway 跳过：harness 仍然能跑（mock、`unknown` 成本），属于「能用但不够好」→ warn。
- worktree 不可用、`.harness` 不可写、git 不可用、node 太旧、有 key 但网关连不上：核心能力直接缺一块 → fail。
- daemon 没运行是正常状态（不是每个人都开常驻），只有陈旧锁才是 warn。

## 4. 设计约束

- **只读/可回收**：唯一写入是 `.harness/.doctor-probe`（写完立刻删）和系统临时目录里的探测仓库（结束时递归删除）。不改 PATH、不装包、不动全局配置。
- **worktree 用真仓库验**：临时目录里 `git init` → commit → `worktree add -b doctor-check` → `worktree remove --force`。只查 `git --version` 证明不了 worktree 能用，而 worktree 是「线程能不能看到代码」的前提。
- **每项独立**：一项失败不短路后面的检查，一次跑完能看到全部问题。
- **`--json`**：`{ checks: [{name,status,detail,hint?}], summary: {ok,warn,fail}, exitCode }`；`hint` 只在需要动作时出现。

## 5. 测试

`tests/doctor.test.ts`（8 条）：

1. 全 ok → 退出 0（真 git、桩 `/models`、有 key）；
2. 缺 key 是 warn 不是 fail → 退出 0，`summary.fail === 0`；
3. worktree 失败 → `fail` + 建议里含 `--workspace`，退出码 3（注入 git runner 让 `worktree add` 失败）；
4. `--json` 可解析、检查项顺序稳定、`summary` 与 `checks` 数量一致；
5. `/models` 403 → `warn`，文案是「模型列表不可用」且不含占位符；
6. 连不上 → `fail` 且建议检查 `OPENAI_BASE_URL`；
7. 指定 `--model` 且对话成功 → `ok`，请求体是 `max_tokens: 1`、`stream: false`；
8. 指定 `--model` 但对话 403 → `fail` 且建议里带 `harness models`。

## 6. 未做

- 不检查 GitHub token / 门禁远端连不连得上：那是 `harness gate` 自己的报错路径（`gate_adapter_unavailable` / `gate_adapter_forbidden` 都带 scopes 提示）。
- 不探测真实模型的对话能力（要花钱、要等），只测 `/models` 可达。
- 不自动修复任何东西：doctor 只报告。
