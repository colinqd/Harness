# `harness web`：只读本地看板

一句话：把 `harness threads` / `thread logs` / `auto list` / `memory list` 这四条排查命令合成一个能在浏览器里翻的页面，但**它只读**——没有任何写入口，也没有文件下载入口。

```bash
harness web                       # http://127.0.0.1:7788
harness web --port 0              # 任何空闲端口，启动日志打印实际端口
harness web --cwd /path/to/repo   # 看另一个工作区的 .harness/
```

启动输出：

```text
harness web  http://127.0.0.1:7788
workspace    D:\Prog\harness\harness
binding      loopback only (read-only board)
routes       GET /  GET /t/<id>  GET /api/threads  GET /api/threads/<id>  GET /api/automations  GET /api/memory
stop         Ctrl+C
```

## 1. 页面与接口

| 路由 | 内容 |
| --- | --- |
| `GET /` | 线程表（状态 / 模型 / 成本 / 最后活动）、自动化与下次触发、记忆条目、最近门禁与自动化事件 |
| `GET /t/<id>` | 单线程时间线：线程事件 + 在该线程工作区里跑过的会话事件，按时间升序 |
| `GET /api/threads` | `{ threads, generatedAt }`，每行 `{id,title,status,model,parentId?,workspace,workspaceKind,updatedAt,events,cost,costText}` |
| `GET /api/threads/<id>` | `{ thread, events }`，每条事件 `{seq,at,type,source,group,summary}` |
| `GET /api/automations` | `{ automations }`（来自 `.harness/automations.json`） |
| `GET /api/memory` | `{ entries }`（来自 `.harness/memory/entries.jsonl`） |

页面 3 秒轮询上面这些 JSON 接口（不用 SSE）：首屏由服务端渲染，之后客户端只用 DOM API + `textContent` 重建，所以刷新路径本身也不拼 HTML。

事件分组（`group`）决定左侧色条：`user` / `assistant` / `tool` / `permission` / `error` / `gate` / `automation` / `meta`。线程事件按类型、会话事件按类型各自映射，`failure`、`workspace_fallback` 归到 `error`。

时间线的 `source` 说明这条来自线程日志（`thread`）还是某个会话日志（`session`）；会话与线程的关联方式是「会话头里的 `workspace` 等于该线程工作区」——一个线程工作区只有它的线程在跑，这个对应关系是可靠的，且不需要改日志格式。

## 2. 为什么是这个设计

- **零框架、零构建**：`node:http` + 模板字符串。代价是手写路由和 HTML；收益是 `harness web` 不需要 `vite`/`react`、不需要额外产物，装好的包里直接能跑。看板本来就是读 JSON 再排版，框架在这里只增加体积和构建面。
- **只读是结构性的，不是「记得别写」**：整个 `createServer` 里只有 GET/HEAD 分支，其它方法在入口就返回 405 + `Allow: GET, HEAD`；没有任何静态文件或下载路由，路径参数只用来查线程 id（不拼进文件系统）。想加写操作必须显式新增分支，代码评审时一眼能看见。
- **默认只绑 127.0.0.1**：线程日志里有模型输出、用户消息、文件内容片段。`--host` 允许显式放开，但启动日志会写明「reachable from the network」，让人知道自己刚刚把什么放到了网上。
- **日志文本一律转义**：`escapeHtml` 覆盖 `& < > " '`；页面还带 `Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'`，即使有渲染遗漏也无法外联。测试里塞一条 `<script>alert(1)</script>` 的事件，断言 HTML 里是 `&lt;script&gt;`。
- **轮询而不是 SSE**：3 秒一次 GET 的心智负担最小，断线自动恢复；SSE 需要处理重连、代理缓冲和连接生命周期，为一个本地看板不值得。
- **错误要能定位**：端口被占时给 `127.0.0.1:7788 is already in use — stop the other process or pass --port <n>`（退出码 3），而不是抛一个裸 `EADDRINUSE`。

## 3. 读旧日志的一个副作用修复

做这个看板时，`GET /api/threads` 在真实仓库上 500：一条 C 之前的旧线程日志里 `report.cost` 是 `{inputTokens, outputTokens}` 形状，`Thread.report()` 直接把它当 `Report` 返回，`formatCost` 读 `tokensByKind.input` 就炸了（`harness threads` 同样会崩）。

修法是在读取的唯一下沉口做归一：`Thread.report()` 用 `reportSchema.safeParse`（`costSchema` 的 preprocess 会把旧字段映射成新的三类 token），解析失败就当没有 Report。回归测试写在 `tests/thread.test.ts`：手写一条旧形状日志，断言列表能读出来、`tokensByKind` 被归一成 `{44,15,0}`。

原则：**日志格式只会往前走，读取端必须能吃旧行**——事件溯源系统里，一条历史日志让今天的命令崩掉，比新功能缺失严重得多。

## 4. 测试

`tests/web.test.ts`（6 条，全部离线、端口 0）：

1. `/api/threads` 的字段集合稳定（`cost`、`costText`、`model`、`updatedAt` 等）；
2. 单线程事件接口：线程事件的 `seq` 升序、整体按时间升序、`report`/`tool_result` 出现在该在的位置；
3. `POST/PUT/PATCH/DELETE` 全部 405 + `Allow` 头，`/etc/passwd` 与线程日志路径都 404；
4. HTML 转义：线程消息与会话 `error` 里的 `<script>` 都变成 `&lt;script&gt;`；
5. 端口占用：`HarnessError.code === "web_port_in_use"`，消息含端口号与 `--port`；
6. 空工作区（没有 `.harness/`）也能开页面，线程列表为空。

## 5. 未做

- 不写任何东西（没有 `thread cancel` 按钮、没有 `memory forget`）：需要写就用 CLI。做写入口要连带做 CSRF、来源校验和二次确认，那是另一个量级的东西。
- 不做跨工作区聚合，一次只看 `--cwd` 那一个 `.harness/`。
- 不渲染会话里的完整 assistant 文本与工具输出（只给一行摘要），完整内容仍然去看 JSONL。
