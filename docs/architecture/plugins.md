# 插件（plugins）：`.harness/plugins/*.mjs` 提供额外工具

一句话：一个 ESM 模块声明若干工具，harness 把它们注册成 `plugin__<plugin>__<tool>`，和内置工具走**同一条**权限、审计、输出预算；插件拿到的上下文只有工作区路径、会话 id 和 logger，没有权限引擎、没有工具网关，也没有绕路。

## 1. 模块形态

```js
// .harness/plugins/wordcount.mjs
export const name = "wordcount";
export const timeoutMs = 30000; // 可选，本插件每个工具的默认预算

export const tools = [
  {
    name: "count",
    description: "Count whitespace-separated words",
    // 只支持一个 JSON Schema 子集（见 §3）
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    risk: "low",                 // low | medium | high（缺省 high）
    capabilities: ["fs.read"],   // fs.read | fs.write | process.exec | network
    timeoutMs: 5000,             // 可选，覆盖插件默认
    run(args, ctx) {             // 同步或 async 均可
      return { content: `${args.text.split(/\s+/).length} words` };
    },
  },
];
```

- 工具名 `plugin__<plugin>__<tool>`；非 `[A-Za-z0-9_-]` 一律换成 `_`，权限规则可以写成 `plugin__wordcount__*`。
- `run` 的返回值：字符串 → 直接作为结果文本；`{ content, isError? }` → 原样采用；其它 → `JSON.stringify(null, 2)`，避免把 `undefined` 当空回答。
- 描述前缀 `[plugin:<name>]`，模型能看出工具来自哪个插件。

## 2. 加载与校验

`.harness/plugins/*.mjs`（`.js` 也行）按文件名排序加载。每个模块先整体校验，任一项不合法 → **该插件整体跳过**，原因写进 `invalid`（`code: "plugin_invalid"`），其它插件与启动都不受影响：

| 检查 | 不合法时的原因 |
| --- | --- |
| 模块能 import、导出 `name` 与 `tools` | `cannot load plugin: …` / `plugin must export { name, tools }` |
| `name` 全局唯一 | `duplicate plugin name wordcount (already loaded from a.mjs)` |
| `tools` 非空数组、每个工具有 `name` 与 `run()` | `plugin X tool Y has no run() function` |
| 同一插件内工具名唯一 | `plugin X declares tool Y twice` |
| `risk ∈ {low, medium, high}` | `risk must be one of low, medium, high` |
| `capabilities ⊆ {fs.read, fs.write, process.exec, network}` | `capabilities must be one of …` |
| `parameters` 属于子集（§3） | `tool Y: parameters.properties.p uses unsupported keyword $ref` |

启动时（`harness` / `--headless` / REPL）每个被跳过的插件在 stderr 打一行：

```
[harness] plugin broken skipped: plugin broken: tool x: parameters.properties.a uses unsupported keyword $ref (plugin_invalid)
```

**为什么整体跳过而不是只丢一个坏工具**：插件是以模块为单位被信任的，半加载的插件让人无法回答「这个插件到底生效了没」。代价是一个工具的 schema 写错会连带它同族的工具，所以原因里点明是哪个工具哪一行。

## 3. parameters 的子集

只支持：

```json
{ "type": "object", "properties": { … }, "required": ["…"], "additionalProperties": false }
```

- 顶层关键字仅 `type`（必须是 `"object"`）、`properties`、`required`、`description`、`title`、`additionalProperties`。
- 每个属性：`type ∈ {string, number, integer, boolean, array}`，可选 `description`、`title`、`enum`、`default`；`array` 必须给 `items.type`（标量）。
- `required` 必须是字符串数组、必须都在 `properties` 里；必填属性不能带 `default`。
- `additionalProperties` 缺省按 **false** 处理（多传的参数会被当成错误，早暴露拼写错误）；写 `true` 才放行。

**为什么不用完整 JSON Schema**：harness 会把这份 schema 转成 zod 在注册表入口校验（模型看到的 tool spec 也来自同一份）。支持 `$ref`/`anyOf` 意味着要维护一个半吊子的求值器，「声明了却校验不了」比「不支持」危险——校验不了就拒绝加载，模型不会看到它。

## 4. 调用路径

```
registry.execute → zod 校验参数 → 权限层（safety.mode + .harness/permissions.json）→ plugin.run(args, ctx) → 超时/异常 → ToolResult
```

- **参数校验**：注册表按 schema 校验，失败时返回 `invalid input for plugin__x__y: text: Required`（`isError: true`），不会调到插件代码。
- **权限**：`risk` 参与 safety 四档（`low` 直接放行，`medium`/`high` 在 `standard`/`strict` 下是 `ask`）；`.harness/permissions.json` 的 `allow` / `deny` 前缀规则先于模式表，`deny` 优先。所以「高风险插件默认要审批」和「某个插件前缀被 allowlist」可以同时成立。
- **超时**：默认 30s（`HARNESS_PLUGIN_TIMEOUT_MS` 或插件/工具的 `timeoutMs`）。超时返回 `isError: true`、内容 `plugin tool plugin__x__y did not answer within Nms`、`metadata.pluginErrorCode = "plugin_timeout"`；**超时不会取消插件内部的 promise**（Node 里没有抢占式取消），只是不再等它。
- **异常**：`run` 抛错 → `plugin tool … failed: <message>`、`metadata.pluginErrorCode = "plugin_error"`，循环继续，模型能看见并改策略。
- **审计**：插件调用与内置工具一样写 `permission_asked` / `permission` / `tool_result`；没有单独的插件事件，避免出现第二套日志。

## 5. ctx：插件能拿到什么

```js
run(args, ctx)
// ctx = Object.freeze({
//   workspace: "D:\\proj\\app",  // 绝对路径，只读
//   sessionId: "…",
//   logger: { info, warn, error } // 写到 stderr，前缀 [plugin:<name>]
// })
```

- **没有**权限引擎、沙箱句柄、工具注册表、事件写入接口。插件要读写文件得自己用 `node:fs`，而它写什么、读了什么不会经过 harness 的路径守卫——**这就是为什么默认 `risk: high`、默认要审批**。
- 冻结对象挡住的是「顺手改 ctx」这种笔误，不是恶意代码：同进程 import 意味着插件拥有本进程的全部能力。信任边界在「谁能写 `.harness/plugins/`」，文档里必须说清楚。

## 6. CLI

```bash
harness plugins list                  # 名字、状态、工具数、模块路径；invalid 附原因
harness plugins list --json           # { plugins: [{ name, path, status, toolCount, tools, error?, code? }] }
```

`plugins list` 恒退 0（问题写在输出里）；参数错退 2。启动路径（`harness`/`--headless`/REPL）会把通过校验的工具并进注册表，与 MCP 工具同一批 `extraTools`。

## 7. 与 MCP / hooks 的边界

| 扩展点 | 形态 | 名字 | 失败语义 |
| --- | --- | --- | --- |
| MCP | 外部进程/HTTP server | `mcp__<server>__<tool>` | server 挂了只标 `failed` |
| 插件 | 同进程 ESM 模块 | `plugin__<plugin>__<tool>` | 校验不合法跳过该插件；调用异常转结构化错误 |
| hooks | 同进程 ESM 模块 | 无工具 | 抛异常/超时 fail-closed 拦调用 |

## 8. 测试

`tests/plugins.test.ts`（6 条，全离线）：

1. 合法插件工具能被注册表调用（`3 words in <workspace>`），并按 schema 拒绝缺参数；
2. `parameters` 用 `anyOf` → `plugin_invalid` 跳过该插件，同目录另一个插件照常加载；
3. 两个模块同名 → 只留一个，另一个写 `duplicate plugin name wordcount`；
4. `risk: "high"` 在 `standard` 下判定 `ask`（`allowed: false`）；
5. `allow: ["plugin__danger__*"]` 放行（`ruleId = rules.allow`），`deny` 同一前缀则拒绝（`rules.deny`）；
6. `run` 抛错 → `plugin_error`；`run` 永挂（25ms 预算）→ `plugin_timeout` 且远早于 5s 返回；`plugins list --json` 字段齐全。

## 9. 未做

- 不做插件安装/版本/依赖管理（`.harness/plugins/` 里放什么就是什么）。
- 不做进程外隔离或权限降级：插件是同进程代码。
- 不支持 `$ref`/`anyOf`/`patternProperties` 等 schema 关键字；也不支持 `outputSchema`。
- 插件不能注册 hooks 或新的 MCP server（各自有各自的目录）。
