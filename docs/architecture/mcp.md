# MCP 客户端：把外部 server 变成 `mcp__<server>__<tool>`

一句话：harness 能连 MCP server（stdio 或 streamable HTTP），把它们的工具注册进同一个工具循环，权限、审计、输出截断全部复用既有机制；一个 server 挂了只让它自己变 `failed`。

## 1. 配置

`.harness/mcp.json`：

```json
{
  "servers": [
    { "name": "fake", "transport": "stdio", "command": "node", "args": ["tests/fixtures/fake-mcp-server.mjs"], "enabled": true },
    { "name": "remote", "transport": "http", "url": "https://mcp.example/rpc", "enabled": true, "timeoutMs": 10000 }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `name` | 工具前缀。`fake` → `mcp__fake__*` |
| `transport` | `stdio` 或 `http` |
| `command` / `args` | stdio：要 spawn 的命令 |
| `url` | http：POST 的地址（streamable HTTP） |
| `env` | 追加到子进程环境（不覆盖 `process.env` 之外的东西） |
| `enabled` | `false` 时只在 `mcp list` 里显示 `disabled`，不连接 |
| `timeoutMs` | 该 server 每个请求的超时；默认 `HARNESS_MCP_TIMEOUT_MS` 或 30s |

缺文件 = 没有 server（绝大多数项目没有）；JSON 坏了或字段不合法 → `mcp_config_invalid`，报错里带具体字段。

## 2. 协议

三步，stdio 与 http 相同：

1. `initialize`（`protocolVersion: "2024-11-05"`、`clientInfo`），随后 `notifications/initialized`；
2. `tools/list` → 每个工具的 `name/description/inputSchema`；
3. `tools/call { name, arguments }` → `{ content: [{type:"text",...}], isError? }`。

- **stdio**：JSON-RPC 2.0 按行（`\n` 分隔）走子进程 stdin/stdout；stderr 只读不缓冲丢弃（否则子进程的日志会把管道写满）。子进程退出时所有 pending 请求立刻以 `mcp_server_exited` 失败——不会留下一个等到超时的空转 turn。
- **http**：每个请求一次 `POST`，`accept: application/json, text/event-stream`；响应可能是 JSON，也可能是 SSE（取最后一条 `data:`）。`initialize` 响应头里的 `Mcp-Session-Id` 会带到后续请求上。
- **超时**：每个请求一个 `timeoutMs`，超时抛 `mcp_timeout`；工具层把它变成结构化 `isError: true` + `metadata.mcpErrorCode`，循环继续。
- 服务端主动发来的请求（sampling/roots）一律回 `-32601 not implemented`，不让它挂住。

## 3. 工具与权限

- 名字：`mcp__<server>__<tool>`，`[^A-Za-z0-9_-]` 一律换成 `_`；描述前缀 `[mcp:<server>]`，模型能看出工具来自哪个 server。
- `risk: "high"`、`capabilities: ["network"]`：外部工具默认要审批。
- 参数 schema 原样透传（`z.record(string, unknown)`）：harness 不知道外部工具的 schema，猜一个只会误伤。
- **前缀规则**：`.harness/permissions.json`：

```json
{ "allow": ["mcp__github__*"], "deny": ["mcp__evil__*"] }
```

  规则在模式表之前判定：`deny` 优先（硬拒绝），然后 `allow`（跳过模式表），其余照旧走 safety 的四档。`bash` 这类内置工具也能被同名规则覆盖，但默认文件里不写它们。

## 4. 失败语义

| 情况 | 行为 |
| --- | --- |
| server 起不来 / 握手失败 | 该 server 标记 `failed` + 原因，其余 server 与内置工具照常 |
| 工具调用超时 | `isError: true`，内容写「did not answer within Nms」，`metadata.mcpErrorCode = "mcp_timeout"` |
| 子进程中途崩溃 | pending 请求全部 `mcp_server_exited`；后续调用同样失败，不阻塞 |
| 工具返回 `isError: true` | 原样交给模型（模型能看见并改策略） |

`harness --headless` / REPL 启动时会连接所有 server；失败的 server 在 stderr 打一行 `[harness] mcp server X failed: …`，然后继续。当前未做的：不做调用重试、不做 server 健康检查、不对工具输出做二次清洗（与内置工具一样只截断长度）。

## 5. CLI

```bash
harness mcp list                 # 每个 server：status / transport / 工具数（失败的带原因）
harness mcp tools <server>       # 该 server 的工具与描述
harness mcp add --name fake --command node --args tests/fixtures/fake-mcp-server.mjs
harness mcp add --name remote --url https://mcp.example/rpc --transport http
harness mcp remove fake
harness mcp list --json          # { servers: [{ name, transport, status, error?, tools, prefix }] }
```

`add` 按 `name` upsert，不会写出重复项；`remove` 找不到时退出码 1（不是 2——命令是对的，只是没有这个 server）。

## 6. 测试

`tests/mcp.test.ts`（7 条，全部离线，用 `tests/fixtures/fake-mcp-server.mjs` 这个 stdio server）：

1. stdio 全链路：initialize → tools/list → tools/call（`echo`/`boom`）；
2. 外部工具默认 `ask`，`mcp__fake__*` 的 allow 规则生效、deny 规则优先；
3. 一个 server 启动即退出时只把它标记 `failed`，另一个 server 的工具照常可用；
4. `slow` 工具（60s 后才回答）触发 1s 超时，返回结构化错误且不挂住；断言的是错误码而不是墙钟，避免并行跑测试时因机器负载偶发失败；
5. http：stub fetch 验 initialize / SSE 的 tools/list / tools/call，并断言第二个请求带上了会话 id；
6. 命名与解析（`mcp__<server>__<tool>`、`parseMcpToolName`）；
7. Agent 循环里真正调用 `mcp__fake__echo` 并把结果写进 `tool_result`。

## 7. 未做

- 不做 MCP 的 resources / prompts / sampling，只做 tools。
- 不做 stdio 之外的本地传输（socket、WS）。
- 不在工具调用失败时自动重启 server（重启策略属于产品决策，先把「失败可见」做对）。
