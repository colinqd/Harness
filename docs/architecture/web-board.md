# `harness web`：本地看板，默认只读；`--allow-write` 才是控制台

一句话：`harness web` 把 `threads` / `thread logs` / `auto list` / `memory list` 合成一个可在浏览器里翻的页面。**默认没有任何写入口**；只有 `--allow-write` 才生成一次性令牌、开出三个写接口（cancel / message / decision），而且写入必须同时满足「回环绑定 + 令牌 + 同源」三件事。

```bash
harness web                       # http://127.0.0.1:7788，只读
harness web --port 0              # 任何空闲端口，启动日志打印实际端口
harness web --cwd /path/to/repo   # 看另一个工作区的 .harness/
harness web --allow-write         # 控制台：打印带令牌的 URL
```

只读启动输出：

```text
harness web  http://127.0.0.1:7788
workspace    D:\Prog\harness\harness
binding      loopback only
mode         read-only (no write route exists; --allow-write enables cancel/message/decision)
routes       GET /  GET /t/<id>  GET /api/threads  GET /api/threads/<id>  GET /api/automations  GET /api/memory
stop         Ctrl+C
```

`--allow-write` 启动输出（令牌只在此处打印一次）：

```text
harness web  http://127.0.0.1:7799/?token=VGpnZQXlNnJk1xzo5GLAsE1gkii8zuQ7
workspace    D:\tmp\webwrite
binding      loopback only
mode         read + write (token in the URL; X-Harness-Token required on every POST)
routes       GET /  GET /t/<id>  GET /api/threads  GET /api/threads/<id>  GET /api/automations  GET /api/memory
write        POST /api/threads/<id>/cancel · /message · /decision
audit        every write appends .harness/web-actions.jsonl (action, threadId, ip, ok)
token        printed once above; the page keeps it in memory and never renders it into HTML
stop         Ctrl+C
```

## 0. 界面结构（V1 设计走查后）

单页应用，三块：

```
┌──────────────────────────────────────────────────────────────┐
│ harness │ repo <路径> │ model │ cost │ daemon │ 模式 │ live     │
├────────────────────┬─────────────────────────────────────────┤
│ 搜索 + 线程数       │ 线程标题 / id / 状态 / 成本               │
│ working   (n)      ├─────────────────────────────────────────┤
│ needs-you (n)      │ ask 卡片（选项 + ★ recommended）          │
│ waiting   (n)      │ 过滤下拉 + 事件计数                       │
│ idle      (n)      │ 时间线：类型徽章/时间/工具名+耗时+成败     │
│ failed    (n)      │   长输出默认折叠（前 5 行 + 展开全文）      │
├────────────────────┴─────────────────────────────────────────┤
│ 取消线程 │ 给线程发消息 │ 发送 │ 操作结果                       │
└──────────────────────────────────────────────────────────────┘
```

- 侧栏按 `working / needs-you / waiting / idle / failed` 分组；`needs-you` = 有未决 ask 的线程（`/api/threads` 的 `needsYou` 映射）。
- 顶部状态条：仓库路径、当前模型、成本合计、daemon 是否在跑、只读/可写、轮询状态。
- 视觉：默认深色，`prefers-color-scheme: light` 自动切浅色；设计变量 `--bg/--surface/--surface-2/--border/--text/--muted/--accent/--ok/--warn/--err/--info/--hook`；字体 `Segoe UI → Microsoft YaHei → PingFang SC → system-ui`，工具参数用等宽。
- 窄窗口（`max-width: 900px`）折叠成单列，侧栏变横向区块、输入框吸底。
- 三态：加载中（`loading`）、空（没有线程/没有事件/没有匹配）、错误（接口失败、线程 404）都有文案。
- 键盘：`j`/`k` 切换线程、`/` 聚焦搜索、`Esc` 离开输入框/关面板、`r` 刷新、`?` 快捷键面板。
- 可访问性：`:focus-visible` 描边、按钮带 `aria-label`、线程项 `aria-current`、状态不只靠颜色（配 ◐ ! ◔ ● ✕ 与文字）。
- 自动滚到底部；用户往上滚超过 40px 后暂停，滚回底部恢复。

## 1. 读接口与页面

| 路由 | 内容 |
| --- | --- |
| `GET /` | 线程表（状态 / 模型 / 成本 / 最后活动）、自动化与下次触发、记忆条目、最近门禁与自动化事件 |
| `GET /t/<id>` | 单线程：未决 ask 卡片 + 时间线（线程事件 + 在该工作区跑过的会话事件，按时间升序） |
| `GET /api/threads` | `{ threads, generatedAt }`，每行 `{id,title,status,model,parentId?,workspace,workspaceKind,updatedAt,events,cost,costText}` |
| `GET /api/threads/<id>` | `{ thread, events, asks }`；`asks` 是尚未被 `ask_resolved` 结掉的 `{askId,title,context,options,recommended?,at}` |
| `GET /board` | 任务看板：按 workspace 分组（仓库 / 分支 / 线程数 / 活跃 / 待你决定 / 成本 / 最近活动），每组可展开看线程 |
| `GET /api/board` | `{ workspace, generatedAt, groups, totals, gate, automations }`，每组 `{workspace,repo,branch?,kind,threadIds,active,needsYou,cost,costText,lastActivity}` |
| `GET /api/automations` | `{ automations }` |
| `GET /api/memory` | `{ entries }` |

页面 3 秒轮询这些 JSON 接口：首屏服务端渲染，之后客户端用 DOM API + `textContent` 重建（刷新路径本身不拼 HTML）。写模式下打开写入口后，操作成功会立刻重取一次，所以状态变化在一个轮询周期内就能看到。

### 看板（`/board`）与线程页的分工

- `/` 回答「现在这个线程在干什么」，`/board` 回答「我有几个工作区、各自堆了多少活」。看板按 `thread.workspace` 的绝对路径分组，和线程页读同一份日志（`readBoard` 内部就是 `readOverview` + 按路径分桶），所以两个页面不会互相矛盾。
- 分组上的仓库名与分支是**现读**的：`git -C <ws> rev-parse --abbrev-ref HEAD` 和 `--show-toplevel` 的 basename。日志里没有存分支，编一个出来就是撒谎；不是 git 仓库（或 git 不可用、超时 5s）时直接省略分支，仓库名退化成目录名。
- 每组聚合成本、活跃数、待决 ask 数、最近活动时间；页脚给门禁记录与自动化下次触发。
- 看板自身**没有任何写入口**（没有 composer、没有 cancel 按钮）：写操作只在单线程页 `/t/<id>`，一眼能看出「看板炸不出事件」。`/api/board` 也从不回传 `writable`，令牌同样不进 HTML/JSON。
- 客户端 3 秒轮询 `/api/board`，用 DOM API 重建分组；失败时只把右上角状态徽标改成 `refresh failed: <msg>`，页面不清空（服务重启的空窗期仍能看到上一次的快照）。

## 2. 写接口与三件套鉴权

只有 `--allow-write` 时这三个路由存在，全部 `POST` + JSON body：

| 路由 | body | 写入的事件 |
| --- | --- | --- |
| `/api/threads/<id>/cancel` | `{reason?}` | `thread_cancelled { by: "web", reason? }` |
| `/api/threads/<id>/message` | `{text}` | `message { from: "user", text }` +（线程不在运行时）`wake { source: "message" }` |
| `/api/threads/<id>/decision` | `{askId, answer}` | `ask_resolved { decision: "answered", answer }` + `wake` |

写入必须同时满足：

1. **回环绑定**：`--allow-write` 配非回环 `--host` 直接拒绝启动（`web_write_host`，退出码 3）。写控制台不该被网络访问。
2. **令牌**：`X-Harness-Token` 必须等于本次启动生成的 `randomBytes(24)` 令牌。`--allow-write` 启动时生成一次，打印在 URL 的 `?token=` 里；页面 JS 从 `location.search` 读一次、只放在内存里，**不写进 HTML、也不写进 cookie**。比较用长度安全的逐字符异或，避免前缀泄漏。
3. **同源**：如果请求带 `Origin`，必须是这一台看板的 `http://127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`；其它 `Origin`（包括同机其它端口）一律 403。浏览器对同源 `fetch` 会带 `Origin`，而别的网页打本地端口正是 CSRF 的入口。

默认只读时，任何非 GET/HEAD 请求都是 403（错误文案点明 `--allow-write`），而且**不写任何事件**：只读是结构性保证，不是「记得别写」。

## 3. 走现有事件层，不新造状态

- `cancel` 只追加 `thread_cancelled`，线程状态仍是 `Thread.status` 从事件推导出来的 `failed`（新增事件类型也加了推导分支）。**注意**：`harness web` 进程不拥有那些线程的运行，所以这个事件记录的是「用户取消」的意图，另一个进程里正在跑的 turn 不会因此被中断；要在同一个进程里真停，得用 `ThreadRuntime.cancel()`（它同时 abort 运行中的 turn）。
- `message` 复用 `ThreadRuntime.sendMessage`：写 `message`，线程不是在跑就补一条 `wake`。
- `decision` 复用 `ThreadRuntime.resolveAsk`：写 `ask_resolved` + `wake`，子线程有父线程时还会往父线程写 `ask_answered`。
- 三者都不引入新状态字段：页面上看到的一切仍然是事件日志的投影。

## 4. 审计

每次写尝试（成功或失败）都追加一行 `.harness/web-actions.jsonl`：

```json
{"type":"web_action","at":"2026-12-14T02:22:45.426Z","action":"message","threadId":"th-20261214-022224-65a431","ip":"127.0.0.1","ok":true,"detail":"wake=false"}
```

用独立文件而不是塞进线程/会话日志：它是「谁在什么时候点了什么」的审计，不是线程状态，混进去会污染时间线投影（`automations.events.jsonl` 同思路）。

## 5. 为什么是这个设计

- **零框架、零构建**：`node:http` + 模板字符串；代价是手写路由和 HTML，收益是装好的包里直接能跑。
- **写权限是开关，不是默认**：默认路径连路由都不存在（403 而不是 405），评审时一眼能看出「只读版没有写入口」。
- **令牌随进程生灭**：不落盘、不重放；重启即失效。放 URL 而不是 cookie，是因为不需要跨刷新保持，本地单用户场景用 `?token=` 最直接，同时避免被别的站点带着 cookie 打进来。
- **拒绝同机其它端口**：只看「是不是 127.0.0.1」不够，任何本地页面都能伪造来源地址；比较完整 origin（协议 + 主机 + 端口）才把「别的本地服务」也挡在外面。
- **日志文本一律转义**：`escapeHtml` 覆盖 `& < > " '`，页面带 `CSP: default-src 'none'`，即使有渲染遗漏也无法外联。
- **轮询而不是 SSE**：3 秒一次 GET 的心智负担最小，断线自动恢复。

## 6. 测试

`tests/web.test.ts`（6 条，只读契约）+ `tests/web-write.test.ts`（7 条，写控制台）+ `tests/web-board.test.ts`（4 条，看板），全部离线、端口 0：

1. 默认只读：`POST .../cancel` → 403、错误文案含 `--allow-write`，且线程日志里没有 `thread_cancelled`、审计文件为空；
2. 令牌缺失 / 错误 → 403 且不写事件；正确令牌 → 200，`thread_cancelled` 落盘、状态变 `failed`；
3. `message` → 线程日志里 `message { from: "user" }` + `wake`，审计最后一行是 `action: "message", ok: true`；
4. `decision` → `ask_resolved { decision: "answered", answer }`，`/api/threads/<id>` 的 `asks` 变空，页面渲染 ask 卡片且推荐项高亮；
5. 外来 `Origin` + 正确令牌 → 403 且不写事件；同源 `Origin` → 200；
6. `/`、`/t/<id>`、`/api/threads/<id>` 的 HTML/JSON 里都不出现令牌；页面有 `data-writable="true"` 与 cancel 按钮；
7. 审计：三次尝试（成功 message、空 text 失败、cancel 成功）各写一行，含 `at` / `ip` / `ok`。

看板 4 条（`tests/web-board.test.ts`）：

1. `/board` 200，HTML 里有分组容器（`#board-rows` / `.ws`）、导航高亮 `/board`，且没有 composer / cancel 这类写入口；
2. 两个工作区各一条线程 → `/api/board` 返回 2 组、`totals.threads = 2`，各组的 `threadIds` 只含自己的线程，非 git 目录不编造 `branch`，页面上两条线程都能点到；
3. 没有线程的工作区 → `groups: []`、`totals` 全 0，页面渲染 `#board-empty` 空状态文案；
4. 写模式下 `/board` 的 HTML 与 `/api/board` 的 JSON 都不含令牌，`/api/board` 的字段集合固定（没有 `writable`）。

## 7. 未做

- 不做跨进程取消：`thread_cancelled` 是意图记录，不会中断另一个进程里的 turn（见 §3）。
- 不做跨工作区聚合：看板分组的是**同一个** `.harness/` 里记录的线程工作区（worktree / 子目录），不是去扫别的仓库；一次仍只看 `--cwd` 那一个日志根。
- 不做 `memory forget` / `automation pause` 之类的写操作（同一套鉴权可以复用，但没有需求）。
- 不渲染会话里完整的 assistant 文本与工具输出（只给一行摘要），完整内容仍看 JSONL。
