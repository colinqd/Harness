# CLI 契约：`--json` 与退出码

管道用 CLI 只有两件事会咬人：输出格式和退出码。这两条在 harness 里是**契约**，不是顺手实现。

## 1. 退出码

| 码 | 含义 | 例子 | 调用方该怎么处理 |
| --- | --- | --- | --- |
| `0` | 命令完成了它承诺的事 | `threads`、`gate merge` 合并成功、`crew new` 报告 `failed:false` | 继续 |
| `1` | 命令跑完了，但**任务或检查失败** | 线程 `status=failed`；`gate merge` 的检查没通过 / 没有批准 / 不能快进；`crew new` 的 `failed:true` | 读 stderr 与日志，按业务失败处理，不要当成脚本 bug |
| `2` | **用法错误**，什么都没跑 | 未知子命令、`--port` 不是数字、缺必需参数 | 修命令行；不要重试 |
| `3` | **环境错误** | 缺 `OPENAI_API_KEY`、网关连不上/超时、端口被占、权限拒绝 | 可能需要人介入（补 key、起网络、换端口），重试有意义但要限次 |

实现位置：`packages/cli/src/exit.ts`

- `EXIT.ok|task|usage|environment` 是唯一来源，命令里不再写裸数字。
- `exitCodeFor(error)` 做分类：`HarnessError.code` 以 `provider*` / `models*` / `network*` 开头，或属于 `web_port_in_use` / `web_listen_failed` / `api_key_missing` / `permission_denied` / `sandbox_unavailable`，或者消息里有网络特征（`fetch failed`、`ECONNRESET`、`ETIMEDOUT`…）→ **3**；其它异常 → **1**。
- `describeError(error)` 拼一行 `code: message`，**永不打印 stack**。

为什么把「环境」单独分出来：`1` 意味着「你的代码/任务没通过」，`3` 意味着「这台机器现在跑不了」。CI 里前者该红、后者该重试或要人补环境；混在一个码里，只能靠 grep 消息字符串，那是不可靠的。

## 2. `--json`

作用范围：列表类与结果类命令。输出是**一行** JSON（`JSON.stringify` 后加 `\n`），没有进度行混在里面。

| 命令 | 输出 |
| --- | --- |
| `harness threads --json`（=`thread --list --json`） | `{"threads":[ThreadRow…],"total":{"cost":CostInfo,"text":"59 tok (in 44 / out 15 / cached 0) · unknown"}}` |
| `harness thread list --json` | 同上 |
| `harness memory list --json` | `{"entries":[MemoryEntry…],"path":"…/.harness/memory/entries.jsonl"}` |
| `harness auto list --json` | `{"automations":[{"id","prompt","enabled","spec","nextRunAt","lastRunAt?","lastRunCostText?","runningSince?"}…]}` |
| `harness models --json` | `{"gateway":"https://…/v1","models":[{"id","price":"$0.6/1M in · $2.4/1M out"｜null}…],"count":2,"warning"?:"…"}` |
| `harness desktop [--port] [--allow-write] [--no-open]` | 起同一个服务；默认用 `msedge`/`chrome --app=<url> --window-size=1280,860` 开窗，找不到就退回默认浏览器并打印 URL；Ctrl+C 关闭服务，退出码 0 |
| `harness desktop shortcut [--name] [--yes] [--force]` | 默认只打印 `.cmd`/`.lnk` 路径与内容，`--yes` 才落盘；已存在且没有 `--force` → 不覆盖并提示 |
| `harness web --allow-write` | 启动时打印带 `?token=` 的 URL；写接口 `POST /api/threads/<id>/{cancel,message,decision}` 需要 `X-Harness-Token`；缺令牌/错令牌/外来 Origin → 403，默认只读 → 403 |
| `harness init` | 无 `--json`：输出是人读的写入清单与 next 步骤；非交互且没有 `--yes` 时退出码 1（列出计划、不写文件） |
| `harness plugins list --json` | `{"plugins":[{"name","path","status","toolCount","tools","error?","code?"}…]}` |
| `harness skills list --json` | `{"skills":[{"name","description","source","path","when?","allowedTools?","relevant"}…],"invalid":[{"path","reason","code":"skill_invalid"}…]}` |
| `harness skills show <name> --json` | `{"name","description","source","path","relevant","body"}`；找不到或文件坏了 → 退出码 1、stdout 为空 |
| `harness crew new "<task>" --json` | `{"threadId","status","failed","workspace","workspaceKind","conclusion","artifacts":[…],"needs":[…],"asks":n,"cost":CostInfo,"costText":"…"}` |

`ThreadRow` 与 `harness web` 的 `/api/threads` 完全同构（`id,title,status,model,parentId?,workspace,workspaceKind,updatedAt,events,cost,costText`），所以同一个 jq 表达式能同时吃 CLI 和 HTTP 两边：

```bash
harness threads --json | jq -r '.threads[] | select(.status=="failed") | .id'
harness models --json | jq -r '.models[] | select(.price==null) | .id'   # 没有价格的模型
harness crew new "summarize the repo" --json | jq -r '.conclusion'
```

约定：

- **成功时 stdout 只有那一行 JSON**，可以 `JSON.parse` 整段输出；进度、警告、`provider …` 这类提示在 `--json` 下一律不出现在 stdout（crew 的 provider 行直接省略）。
- **失败时 stdout 为空**，错误仍在 stderr 一行人类可读文本（含退出码 3 的命令会给可操作提示，例如 `export OPENAI_API_KEY=sk-...`）。这样 `cmd --json | jq` 不会拿到半截 JSON 再解析失败。
- 字段只增不改：新增字段是兼容的，改名字要当破坏性变更处理。
- `--json` 不是全局前置开关（`harness --json threads` 不接受），它属于子命令参数；这样它与该子命令的其它 flag 一起解析，不会出现「谁吃掉了参数」。

## 3. 测试

`tests/cli-json-exit.test.ts`（5 条）：

1. 五类 `--json` 输出都能 `JSON.parse`，且字段集合被锁死（threads/memory/automations/models/crew）；
2. 0/1/2/3 四类结果各自的实际退出码（1 用「检查失败的 gate merge」真跑）；
3. 用法错误只输出 `error: unknown …`，stderr 无 stack 帧（`/\n\s+at /` 不命中）；
4. 环境错误（缺 key）消息带 `OPENAI_API_KEY` 与 `export OPENAI_API_KEY` 的可操作提示，stdout 为空；
5. `exitCodeFor` 的分类：`provider_timeout`、`fetch failed` → 3；普通错误与 `thread_not_found` → 1。

## 4. 未做

- 不做 `--json` 的错误对象（`{"error":{code,message}}`）：错误一律走 stderr 文本，因为契约是「stdout 要么一行 JSON、要么空」；需要结构化错误的分两类退出码 + 消息前缀已经够用。
- 没有 `-q/--quiet`、没有表格/CSV 输出；要别的格式请用 `--json` 再 `jq`。
