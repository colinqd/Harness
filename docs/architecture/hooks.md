# Hooks：`.harness/hooks/` 里的三个拦截点

一句话：把「工具调用前后」和「每条 prompt 之前」交给项目自己的 ESM 模块决定——`preToolUse` 能改写参数或直接拒绝，`postToolUse` 能改写回给模型的结果，`userPrompt` 只追加上下文。拒绝、报错、超时都写进事件日志，不是隐形行为。

## 1. 文件与配置

```
.harness/
  hooks.json
  hooks/
    redact.mjs
    protect-writes.mjs
```

`.harness/hooks/*.mjs`（`.js` 也行）每个文件一个模块，导出：

```js
export const name = "protect-writes";
export const timeoutMs = 500;   // 可选，覆盖 hooks.json
export const failOpen = false;  // 可选，覆盖 hooks.json

export const events = {
  preToolUse(context) { /* context: { tool, input, workspace, sessionId } */ },
  postToolUse(context) { /* + { content, isError } */ },
  userPrompt(context) { /* { prompt, workspace, sessionId } */ },
};
```

`.harness/hooks.json`（可选）：

```json
{ "failOpen": false, "timeoutMs": 500, "disabled": ["redact"] }
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `failOpen` | `false` | hook 抛异常或超时时，是「放过这次调用」还是「挡住」。默认挡住 |
| `timeoutMs` | `500` | 每个 hook 每次调用的预算，模块里的 `timeoutMs` 与 hooks.json 的单条覆盖优先 |
| `disabled` | `[]` | 按 `name` 禁用；文件仍在，加载时跳过 |

加载规则：缺 `.harness/hooks/` 就是没有 hook；**目录里有文件但不导出 `events`、或没有任何一个事件处理函数、或 import 失败 → `hooks_invalid`，直接报错**。悄悄跳过写法错的 hook，用户会以为它生效了。

## 2. 三个事件

| 事件 | 何时 | 能返回 | 失败后果 |
| --- | --- | --- | --- |
| `preToolUse` | 权限判定**之前** | `{ deny: true, reason }` 或 `{ input }`（改写后的参数） | fail-closed：拒绝该次调用 |
| `postToolUse` | 工具执行完、写 `tool_result` 之前 | `{ content }` / `{ isError }` | fail-closed：结果变成 hook 失败（`isError: true`），不假装成功 |
| `userPrompt` | 每条 prompt 开始、组装 system prompt 之前 | `{ context }` | 只记审计、本轮继续（它只加上下文，没有「拒绝」语义） |

语义细节：

- **`preToolUse` 在权限之前**：目录守卫和 `safety.mode` 看到的是**改写后**的参数，所以 hook 改不出一条绕过权限的路径——它先把参数改掉，再交给同一套规则判定。
- 多个 hook 按文件名排序依次跑；`preToolUse` 里任意一个 `deny` 立刻停止后续 hook。
- 改写参数后，`permission_asked` / `permission` / `tool_result` / 审计事件里记录的都是改写后的值，回放能还原「模型本来想做什么、最终做了什么」。
- `userPrompt` 的上下文拼到 system prompt 末尾的 `[hook context]` 段，不写进 `user_message`，所以 `--resume` 不会把它当成用户说过的话重复注入。

## 3. 失败与审计

每个 hook 每次运行都写一条 `hook_event` 事件：

```json
{ "type": "hook_event", "hook": "protect-writes", "event": "preToolUse", "outcome": "timeout", "ms": 501 }
```

`outcome` 四值：`ok` / `deny` / `error` / `timeout`；带 `reason` 时一并写入，`failOpen: true` 的 hook 失败时额外带 `failOpen: true`。

被 hook 拒绝的调用另写一条：

```json
{ "type": "hook_denied", "hook": "protect-writes", "tool": "write", "reason": "no writes under src/generated" }
```

工具结果本身是 `isError: true`、内容 `hook <name> denied <tool>: <reason>`，模型能看见是谁挡的、为什么。

超时用 `Promise.race` 实现：hook 永远不 resolve 也不会挂住 agent（测试里 2s 的 hook 在 50ms 预算下被切断）。

## 4. 与 safety.mode 四档的关系

hook 判定发生在模式表**之前**，所以：

| safety.mode | hook deny | hook 改写参数 |
| --- | --- | --- |
| `permissive` | 照样拒绝 | 照样生效 |
| `standard` | 照样拒绝 | 改写后照常走模式表 |
| `strict` | 照样拒绝 | 改写后走更严的模式表 |
| `readonly` | 照样拒绝 | 只可能更严，不可能解锁 |

换句话说：hook 只会让判定**更严或换参数**，不能把 `deny` 变成 `allow`。

## 5. 启动与加载

`harness` / `harness --headless` / REPL 启动时在 MCP 之后加载 hook，命中时在 stderr 打一行：

```
[harness] 2 hook(s) loaded from .harness/hooks
```

配置坏了打 `[harness] hooks disabled: …` 并**继续启动**（hook 是增强，不是启动依赖）；核心库调用方也可以选择让 `hooks_invalid` 直接抛错。当前没有 `harness hooks list` 命令。

## 6. 测试

`tests/hooks.test.ts`（6 条，全离线、MockProvider）：

1. `preToolUse` 把 `read a.txt` 改写为 `read b.txt`，`tool_result` 里是 `beta`；
2. `deny` 挡住调用：`tool_result.ok = false`，写 `hook_denied`；
3. `postToolUse` 把结果替换成 `[redacted N chars]`；
4. `userPrompt` 的 context 出现在 system prompt 的 `[hook context]` 段；
5. hook 抛异常 → fail-closed，`hook_event.outcome = "error"`，错误原文进 `tool_result`；
6. hook 超时 → fail-closed（`outcome = "timeout"`，总耗时远小于 hook 自己的 2s），同一 hook 在 `failOpen: true` 下放行。

## 7. 未做

- 不做 `sessionStart` / `turnEnd` / `subagentSpawn` 这类生命周期事件，只有工具与 prompt 三个点。
- 不做 hook 的隔离执行（同一进程内 import），也没有 `harness hooks list`。
- 不做 hook 输出的大小限制以外的清洗；`postToolUse` 返回的 `content` 仍走既有的输出截断。
