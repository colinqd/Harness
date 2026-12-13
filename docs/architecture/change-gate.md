# 变更门禁（L4）

> 状态：L4 第 2 步——本地门禁 + 可插拔远端 + 批准令牌事件化（`gate_approved` / `recover`）+ CLI（`harness gate approve|merge`）+ `pnpm demo`。GitHub 适配器仍是显式不可用的空壳，不联网。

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

检查失败时错误信息列出失败项名字；合并前会再跑一次检查，不复用批准时可能过期的结果。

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
  open(input: { branch; base }): { branch; base; sha };
  checks(input: { branch; sha }): Promise<{ ok; results: Array<{ name; ok; exitCode; output? }> }>;
  approve(input: { branch; sha; approver; ttlSeconds }): GateApproval;
  merge(input: { branch; base; sha }): { branch; base; sha };
  close(input: { branch; reason }): void;
}
```

- **local**：`open` 解析 git ref；`checks` 用 `spawnSync(command, { shell: true })` 逐条跑，超时默认 120s，输出只保留末尾 2000 字符；`approve` 生成令牌（id / sha / approver / approvedAt / expiresAt）；`merge` 做第 3 节的快进；`close` 目前是空操作。
- **github（空壳）**：所有方法直接抛 `gate_adapter_unavailable`。要接上，需要满足其一：
  - 安装 `gh` CLI 并 `gh auth login`（repo scope）；
  - 或提供 token（`contents:write`、`pull_requests:write`）。

  然后按映射实现：`open` → 创建/查询 PR；`checks` → 查 check runs / commit status；`approve` → 记录 review approval（GitHub 自己没有「令牌」概念，需要在 PR body 或 label 记 sha）；`merge` → `PUT /repos/{owner}/{repo}/pulls/{n}/merge` 且 `merge_method: "merge"`（或 `rebase`，看策略）+ `sha` 校验；`close` → 关闭 PR。还要处理：分支保护是否强制、批准是否被 dismiss（新 commit 会让 approval 失效——本地门禁用 sha 对比模拟了这一点）。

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
| 批准令牌（sha + 批准人 + 过期） | review approval（绑定 head sha） |
| `gate_not_approved` | 缺 required review |
| `gate_sha_mismatch` | 新 commit 让 approval 过期（dismiss stale approvals） |
| `gate_checks_failed` | required checks 红 |
| fast-forward merge | merge 方式为 fast-forward / rebase |
| `close` | 关闭 PR |

差别：GitHub 的批准由平台校验且不可伪造；本地令牌只是事件日志里的记录。接 GitHub 后，`approve` 应改为读平台 review 状态，而不是自己造令牌。

## 8. CLI 与 demo

- `harness gate approve <sha> [--branch feature] [--approver <name>] [--ttl 900] [--cwd <dir>]`：生成令牌并写事件，打印 sha、批准人与过期时间。
- `harness gate merge <branch> [--base main] [--check name=command] [--cwd <dir>]`：先 `recover`，打印 head 与每条检查结果（合并前复述），再走完整校验并快进合并。
- 默认检查是 `npx --yes pnpm@10.18.3 build` 与 `... test`；`--check` 可覆盖。
- `pnpm demo`（`scripts/demo.ts`）：临时 git 仓库里串「建 crew 线程 → 派子代理 → 子代理报告 → 门禁批准 → 快进合并」，五个阶段各打一行，全程 mock、不联网，结束清理临时目录。

## 9. 边界与下一步

- GitHub 适配器仍未实现（需要 gh CLI 或 token）。
- 门禁令牌的恢复只认 `gate_approved` 事件；如果日志被截断或换了 session 文件，需要重新批准。
- 没有并发保护：两个进程同时 `merge` 同一 base 仍有极小的竞争窗口。
- 检查串行、超时固定、输出截尾，没有缓存与跳过规则。
