# 变更门禁（L4）

> 状态：L4 第 2 步——本地门禁 + 可插拔远端 + 批准令牌事件化（`gate_approved` / `recover`）+ CLI（`harness gate approve|merge`）+ `pnpm demo`。GitHub 适配器（REST v3、纯 fetch、fake-fetch 测试）已实现，仍需真实 token 实测。

## 0. 结论

门禁只做一件事：**没有满足三条硬前提，就不许合并**。

1. 分支 head sha 等于批准令牌里记录的 sha；
2. 检查全绿（默认 build + test，命令可配）；
3. 批准令牌未过期（默认 15 分钟）。

任一条不满足就抛错，错误码固定；合并只做 fast-forward，任何需要强制的情况都直接失败。

## 1. 为什么先做本地门禁

这台机器没有 `gh` CLI，也没有配置凭据助手，做真实 GitHub 集成只能靠 token 手工配置——那不是能测试、能复现的路径。所以先做三件确定的事：

- **门禁逻辑本地化**：sha、检查、批准、合并都在同一个仓库与进程里，测试可以真跑 git，不依赖网络。
- **远端可插拔**：`GateRemote` 接口固定五个动作，本地实现之外留 GitHub 空实现；接远端时只换适配器，门禁的判定逻辑不动。
- **错误显式**：拒绝时给错误码，而不是「合并失败，请重试」。

代价：本地门禁保护不了远端分支（GitHub 的 branch protection 仍然需要另配）；本地检查跑在本机环境，和 CI 环境可能有差异。

## 2. 流程与错误码

```mermaid
flowchart LR
  A[分支就绪] --> B[跑检查 build + test]
  B -->|红| X1[拒绝 gate_checks_failed]
  B -->|绿| C[人工批准：记录 sha + 批准人 + 过期时间]
  C --> D[请求合并]
  D -->|无令牌| X2[拒绝 gate_not_approved]
  D -->|令牌过期| X3[拒绝 gate_approval_expired]
  D -->|head sha 变了| X4[拒绝 gate_sha_mismatch]
  D -->|检查红| X1
  D -->|历史分叉| X5[拒绝 gate_not_fast_forward]
  D -->|全部满足| E[fast-forward 合并 + gate_merged 事件]
```

| 错误码 | 含义 |
| --- | --- |
| `gate_not_approved` | 没有该分支的批准令牌 |
| `gate_approval_expired` | 令牌过期，需要重新批准 |
| `gate_sha_mismatch` | 批准后 head 变了（新提交、amend、rebase 都算） |
| `gate_checks_failed` | 至少一条检查失败 |
| `gate_not_fast_forward` | 历史分叉，fast-forward 不成立 |
| `gate_no_checks` | 本地适配器没配检查命令（不允许「零检查即通过」） |
| `gate_unknown_ref` | 分支或基线不存在 |
| `gate_path_not_allowed` | 分支改了 `allowedPaths` 之外的路径（见 §2.1） |

检查失败时错误信息列出失败项名字；合并前会再跑一次检查，不复用批准时可能过期的结果。

### 2.1 `allowedPaths`：别让绿测试替文件清单背书

真实轨迹：模型干完活，在仓库根留下 `_tmp_check.mjs`、`_tmp_peek.mjs`、`tests/_peek.mjs`；`npm test` 照样绿，门禁就把它们**一起快进进了 main**。测试绿只回答「现有断言没红」，不回答「这次改动属于谁」。

配置（`.harness/config.json`）：

```json
{ "allowedPaths": ["src/**", "tests/**", "docs/**"] }
```

- 合并前对**这条分支相对 base 改动的全部文件**逐个匹配（本地适配器用 `git log --name-only base..head`，GitHub 适配器用 compare API）。有一个不匹配就拒绝，错误码 `gate_path_not_allowed`，信息里列出违规路径**与它来自哪个提交**：`_tmp_check.mjs (from 3bdfdd4 "chore: scratch file, do not merge this")`。
- **默认空数组 = 不检查**，保持向后兼容；`harness init` 的模板写成 `["src/**","tests/**","docs/**"]` 并加了注释——新项目开箱就有这条约束。
- glob 语义刻意小：`**` 跨目录，`*`/`?` 不跨；`src/**` 覆盖 `src/a/b.js` 不覆盖 `srcx/a.js`；`src/*` 不覆盖 `src/a/b.js`。匹配不区分路径分隔符（Windows 的 `\` 归一成 `/`）。
- 拒绝**发生在合并之前**，base 不动（测试里有断言）；被拒的分支保持原样，供人查看与修复。
- 远端适配器如果不会列改动文件（`changedFiles` 未实现），配置了 `allowedPaths` 时会直接拒绝而不是默默放过。

### 2.2 内建最小规则：空配置也不让仓库根变成垃圾场

`allowedPaths` 空数组的语义是「不按清单检查」，但如果它同时意味着「什么都不查」，等于把默认配置变成没有门禁。所以另有一层**内建最小 deny**，**只作用于仓库根**：

| 命中 | 说明 |
| --- | --- |
| 根目录 `_*` | `_tmp_check.mjs`、`_peek.mjs` 这类手滑文件 |
| 根目录 `tmp*` | `tmp_peek.mjs` |
| 根目录 `*.tmp` / `*.log` / `*.bak` / `*.orig` | 临时输出与本地备份 |
| `.harness/` 下（`.harness/tmp/` 之外）的 `_*` 与上述扩展名 | `.harness/skills/…`、`hooks/` 是正常内容，`.harness/_draft.json`、`.harness/sessions.log` 不是 |

- 命中即拒，错误码仍是 `gate_path_not_allowed`，信息里明确标注 `(built-in rule: repo-root scratch file)`——让人知道这条不是自己配的。
- **窄是硬要求**：子目录里的同名文件一律不动（`src/_internal.js` 是谁的文件，由人判断）；只按路径与文件名判断，不看内容。
- 想放行就在配置里写 `"allowRootScratchFiles": true`（**默认 false**）。默认关着的原因：这一层是给「没人配过门禁」的仓库兜底的，一个随手能关、又没人记得关的规则等于没有规则；而真需要 root 级 scratch 的项目是少数，写一行配置就够。
- 配了 `allowedPaths` 时内建规则**仍然叠加生效**（两条都查，信息里会标出是哪一条拒绝的）。
- 适配器不会列改动文件时内建规则跳过（它只是安全网；用户配的 `allowedPaths` 才是硬约束，那种情况照旧拒绝）。

## 3. 只看快进

本地适配器合并时：

1. 校验分支 head 仍是批准的那个 sha；
2. 用 `git merge-base --is-ancestor <base> <head>` 判断能否快进；
3. 成立才 `git update-ref refs/heads/<base> <head>`。

没有 `git merge --ff`、没有 `--force`、不碰工作区。`update-ref` 只移动分支引用，等价于「`--ff-only` 且必然成功」的那一步；不可快进时在移动之前就失败。

代价：不支持 squash / rebase merge / merge commit，这些都要新的适配器动作与新的判定；当前刻意不提供，避免「门禁放过了什么」说不清。

## 4. 远端适配器

```ts
interface GateRemote {
  kind: string;
  open(input: { branch; base }): GateOpenResult | Promise<GateOpenResult>;
  checks(input: { branch; sha }): Promise<{ ok; results: Array<{ name; ok; exitCode; output? }> }>;
  approve(input: { branch; sha; approver; ttlSeconds }): GateApproval | Promise<GateApproval>;
  merge(input: { branch; base; sha }): GateMergeResult | Promise<GateMergeResult>;
  close(input: { branch; reason }): void | Promise<void>;
}
```

- **local**：`open` 解析 git ref；`checks` 用 `spawnSync(command, { shell: true })` 逐条跑，超时默认 120s，输出只保留末尾 2000 字符；`approve` 生成令牌（id / sha / approver / approvedAt / expiresAt）；`merge` 做第 3 节的快进；`close` 目前是空操作。
- **github**：REST v3，纯 `fetch`，不引 octokit、不依赖 `gh` CLI（见下一节）。

为什么接口里 `open/approve/merge/close` 都允许返回 Promise：本地适配器是同步的（git 命令 + 内存），GitHub 每一步都是网络请求；把接口定成同步，就等于逼 GitHub 适配器在内部用同步 HTTP，那是自欺。因此 `ChangeGate` 的 `open/approve/merge/close` 全部是 `async`，所有调用点（CLI、demo、e2e 脚本、测试）都 `await`。

## 4.1 GitHub 适配器

`GitHubGateRemote`（`packages/core/src/gate/github.ts`）：

- **凭据**：`GITHUB_TOKEN` 或 `GH_TOKEN`（也可 `--token`）。缺 token 时任何动作都抛 `gate_adapter_unavailable`，消息里写清需要 **repo scope（classic）** 或 **contents:write + pull_requests:write（fine-grained）**。
- **仓库**：`--repo owner/name`，否则 `detectGitHubRepo()` 解析 `git remote get-url origin`（支持 `git@github.com:o/r.git`、`https://github.com/o/r(.git)`、GHES 前缀路径）；解析不出来就报错让人指定，不猜。
- **API 基址**：`GITHUB_API_URL`（GHES 是 `https://ghe.example/api/v3`），默认 `https://api.github.com`；所有请求带 `accept: application/vnd.github+json` 与 `x-github-api-version: 2022-11-28`。

| 方法 | 行为 | 关键判定 |
| --- | --- | --- |
| `open` | `GET /pulls?head=owner:branch&state=all` 找已有 PR；没有就 `POST /pulls`（title/body/head/base） | 幂等：同一个分支不会开出第二个 PR |
| `checks` | `GET /commits/{sha}/check-runs` + `GET /commits/{sha}/status` | 见下方「全绿判定」 |
| `approve` | 本地批准令牌 +（若 PR 已存在）`POST /issues/{n}/comments` 留一条可见记录 | PR 还不存在时只记本地，`commented:false`，CLI 打印「GitHub review 规则未满足」 |
| `merge` | `PUT /pulls/{n}/merge`，body 只有 `{sha, merge_method}` | 默认 `squash`；`merge`/`rebase` 可配；**任何情况下都不带 force**；已合并的 PR 直接返回原 merge sha（幂等，不再调 merge） |
| `close` | 留一条原因评论后 `PATCH {state:"closed"}` | 不删分支：拒绝合并时要让人能看、能修 |

**全绿判定**（与本地门禁语义一致）：

- 每条 check run：`status !== "completed"` → **pending，不算绿**；`conclusion` 为 `success`/`neutral`/`skipped` → ok；其余（`failure`/`timed_out`/`cancelled`/`action_required`）→ 红。
- commit status：`state === "success"` → ok；`pending` 不算绿；`failure`/`error` 红。合并成一条 `github-status` 结果，方便在终端一眼看到是「等待中」还是「有红」。
- `HARNESS_REQUIRED_CHECKS`（或 `--required-check`，可重复）：列表里的名字必须出现在结果里且为绿；缺了算不绿（`required check missing`）。默认空——GitHub 分支保护里的 required checks 没有对第三方开放的读接口，硬猜会造出「假装检查过」的假绿。
- 一条检查都没报（刚 push、CI 还没开始）也算不绿，避免「没检查 = 通过」。

**权限与分支保护下的行为**：

- 需要 token 能读 checks/status、写 issue comment、合并 PR。`401/403/404` 统一映射成 `gate_adapter_forbidden` 并附上 scopes 提示（404 也可能是 token 看不到私有仓库，不区分）。
- 分支保护仍然生效：如果保护要求 review approval 或更多检查，`PUT /merge` 会返回 `405`，门禁转成 `gate_not_mergeable` 并把 GitHub 的原话带上。**门禁的本地批准不满足 GitHub 的 review 规则**——它只是我们自己的令牌，加上一条 PR 评论；不会、也不能伪造 code owner 批准。
- head 在批准后动了：`409` 或 head sha 不一致 → `gate_sha_mismatch`，与本地门禁的「新 commit 让 approval 过期」等价。

**为什么不用 force**：force push / 强制合并会让「检查跑在哪个 commit 上」和「合并的是哪个 commit」脱钩——那正是门禁要防的东西。GitHub 的合并接口本身也没有 force 字段；如果在本地实现里加 `--force`，等于把唯一的护栏拆掉。

**失败怎么回滚**：不自动删分支、不自动关 PR、不自动重跑。检查红或合并被拒时，PR 保持打开、分支保留、原因写在终端与事件里；人修完继续用同一个 PR。自动清理会让「为什么被拒」消失在历史里。

**测试**（`tests/gate-github.test.ts`，8 条，全部 fake fetch、不联网）：open 的请求与 body；success/skipped 算绿；running 不算绿；失败检查按名字报红 + 缺必需检查；merge 用 squash 且 body 无 force；已合并不重复合并；缺 token 报 `gate_adapter_unavailable` 且不发请求；`repoFromRemoteUrl` 四种 URL 形态。

## 5. 批准令牌的事件源

批准不是内存状态：`ChangeGate.approve` 成功时写 `gate_approved` 事件（`branch / sha / approver / approvedAt / expiresAt`），`ChangeGate.recover(session)` 启动时重放这些事件重建令牌表。CLI 把门禁日志固定在同一条 session JSONL（`.harness/gate/session.id` 存 id），所以 `gate approve` 与 `gate merge` 是两个进程也能对上。

- 合并仍然每次做完整校验：sha、检查、过期时间，一个都不省。
- 过期不是删除：令牌留在日志里，只是合并时被拒（`gate_approval_expired`），审计能看到「谁在什么时候批过、后来失效了」。
- 代价：`recover` 取同一分支最后一条 `gate_approved`；同一分支多次批准会留下多条事件，回放以最新一条为准。

## 6. 事件

合并成功写一条 `gate_merged`：

```json
{
  "type": "gate_merged",
  "branch": "feature",
  "base": "main",
  "sha": "…",
  "approver": "colin",
  "approvedAt": "2026-12-13T00:30:00.000Z",
  "checks": [{ "name": "build", "ok": true }]
}
```

只记摘要（谁批的、批的哪个 sha、哪些检查绿了），不记检查输出——完整输出在终端或 CI 里，事件日志不做第二份存储。

## 7. 与 GitHub PR 的对应关系

| 本地门禁 | GitHub PR |
| --- | --- |
| 分支 `feature` 与基线 `main` | PR 的 head / base |
| `open` 返回 head sha | PR 的 `head.sha` |
| 检查命令（build / test） | required status checks |
| 批准令牌（sha + 批准人 + 过期） | 本地令牌 + PR 评论；**不**等于 review approval |
| `gate_not_approved` | 缺 required review |
| `gate_sha_mismatch` | 新 commit 让 approval 过期（dismiss stale approvals） |
| `gate_checks_failed` | required checks 红 |
| fast-forward merge | merge 方式为 fast-forward / rebase |
| `close` | 关闭 PR |

差别：GitHub 的批准由平台校验且不可伪造；本地令牌只是事件日志里的记录。接 GitHub 后，`approve` 应改为读平台 review 状态，而不是自己造令牌。

## 8. CLI 与 demo

- `harness gate approve <sha> [--branch feature] [--approver <name>] [--ttl 900] [--cwd <dir>]`：生成令牌并写事件，打印 sha、批准人与过期时间；GitHub 远端下若 PR 已存在会额外留一条评论，CLI 会打印 `comment recorded on the pull request`，否则打印「本批准不满足 GitHub review 规则」。
- `harness gate merge <branch> [--base main] [--check name=command] [--cwd <dir>]`：先 `recover`，打印 head 与每条检查结果（合并前复述），再走完整校验并合并。
- 远端选择：`--remote local|github`（或 `HARNESS_GATE_REMOTE`），GitHub 侧还有 `--repo owner/name`、`--merge-method squash|merge|rebase`、`--token`、`--required-check <name>`。
- 默认检查是 `npx --yes pnpm@10.18.3 build` 与 `... test`；`--check` 可覆盖。
- `pnpm demo`（`scripts/demo.ts`）：临时 git 仓库里串「建 crew 线程 → 派子代理 → 子代理报告 → 门禁批准 → 快进合并」，五个阶段各打一行，全程 mock、不联网，结束清理临时目录。

## 9. 边界与下一步

- GitHub 适配器的**真实网关行为未实测**：所有断言都在 fake fetch 上，没有用真 token 打过 GitHub。已知未覆盖：分支保护下的 405 原文格式、GHES 的路径差异、check runs 分页（只取第一页 100 条）。
- 门禁令牌的恢复只认 `gate_approved` 事件；如果日志被截断或换了 session 文件，需要重新批准。
- 没有并发保护：两个进程同时 `merge` 同一 base 仍有极小的竞争窗口。
- 检查串行、超时固定、输出截尾，没有缓存与跳过规则。
