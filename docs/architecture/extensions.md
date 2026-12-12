# 扩展点与插件边界

> 对应代码：`ToolRegistry`、`PermissionPolicy`、`Provider`、CLI 的 `ApprovalHandler` / `renderEvent`。

## 1. M0 的扩展点（静态）

| 扩展点 | 接口 | M0 状态 | 装配位置 |
| --- | --- | --- | --- |
| 工具 | `ToolDefinition` | 已实现 | `createDefaultRegistry` 或自建 Registry |
| Provider | `Provider` | 已实现 | CLI `createProvider` / 测试 |
| 权限策略 | `PermissionPolicy` | 已实现 | `createDefaultPolicy` |
| 审批交互 | `ApprovalHandler` | 已实现 | CLI REPL / headless |
| 事件渲染 | `AgentEvent` 回调 | 已实现 | CLI `renderEvent` |
| 中间件 hook | 无 | 未实现 | 计划 M3 |
| 技能（提示词包） | 无 | 未实现 | 计划 M4 |
| 动态插件 | 无 | 未实现 | 计划 M4/M5，需先有沙箱 |

“静态”指：扩展在**进程启动时**由 TypeScript 代码注册，随构建产物发布。没有运行时 `import()`、没有清单文件、没有版本协商。这是 M0 的刻意选择，不是遗漏。

## 2. 为什么不做 fully-dynamic plugin

参考实现里常见“微内核 + 动态插件”的路线（dsh 一类）：核心只提供事件总线/服务注册，插件在运行时加载，甚至可以替换 UI、模型、工具、存储。它适合生态，但对 harness 的当前阶段代价过高：

1. **权限模型会被绕过。** 插件的代码和核心同进程运行，能直接 `fs.readFileSync`、`child_process.exec`，不需要经过 `PermissionEngine`。除非插件跑在独立进程/沙箱里，否则“插件声明能力”只是君子协定。
2. **回放不再确定。** 动态插件可以在启动时改变工具集合、prompt、行为；同一份轨迹在不同插件组合下回放结果不同。事件溯源需要“代码 + 配置 + 插件版本”都进入可复现范围。
3. **API 稳定性不够。** M0 的 Agent 接口还在变；此时冻结插件 API，会把早期设计错误变成兼容负担。
4. **分发与支持成本。** 插件作者需要 SDK、版本矩阵、调试工具；用户需要信任链。M0 没有这些基础设施。
5. **收益可以后置。** 大多数扩展需求（新工具、换模型、换审批）用静态注册 + 重新构建就能满足；真正需要运行时插件的场景（多人共享、市场）尚未出现。

所以：**比微内核简单一档**——保留“可替换组件”的接口，去掉“运行时装配”的复杂度。代价是生态扩展慢：用户想加工具必须改代码/重新构建；我们接受这个代价，换取权限与回放的确定性。

## 3. 工具扩展（现在就能做）

```ts
import { ToolRegistry } from "@harness/core";
import { httpGetTool } from "./my-tools/http-get.js";

const registry = new ToolRegistry({ maxOutputChars: 12_000 })
  .register(readTool)
  .register(httpGetTool);

const agent = new Agent({ config, provider, tools: registry, permissions, session });
```

要求：

- 工具必须声明 `risk` 与 `capabilities`；policy 默认按 risk 处理。
- 路径型工具必须调用 `resolveWorkspacePath`；命令型工具必须有静态守卫。
- 新增网络工具时，默认 risk 应为 high，并考虑在 policy 里加域名白名单（M1 规则）。

## 4. 中间件 hook（M3 设计，未实现）

目标：不修改 Agent 源码就能观察/改写循环。候选接口：

```ts
interface AgentHooks {
  beforeTurn?(ctx: TurnContext): Promise<void>;
  beforeProvider?(request: CompletionRequest): Promise<CompletionRequest>;
  afterProvider?(result: CompletionResult): Promise<CompletionResult>;
  beforeTool?(call: ToolCallBlock): Promise<ToolCallBlock | { skip: true; result: ToolResult }>;
  afterTool?(call: ToolCallBlock, result: ToolResult): Promise<ToolResult>;
  onTurnEnd?(result: TurnResult): Promise<void>;
}
```

约束：

- hook 是**同步链**，按注册顺序执行；出错即 turn 失败（不允许静默吞）。
- `afterTool` 可以改结果，但必须落盘最终版本；hook 不能删除事件。
- 每个 hook 有独立超时（默认 5s），防止插件卡死主循环。
- hook 不获得 `Session` 的写权限；只能通过返回值影响循环，审计由 Agent 统一写。

为什么现在不做：hook 会扩大必须测试的状态空间（组合爆炸），且 M0 还没有真实的扩展需求来验证接口。

## 5. 技能（M4 设计）

“技能”是提示词 + 工具使用说明 + 可选脚本的打包，不执行任意代码：

```
skills/pdf/
  SKILL.md        # 触发条件、步骤、注意事项
  scripts/        # 可选，必须显式调用
```

装配方式：启动时扫描 `.harness/skills/`，把 SKILL.md 的摘要加入 system prompt 或按需注入。与插件的区别：技能不能新增工具、不能改权限，只是“怎样用现有工具”的知识。

## 6. 动态插件（M4/M5，前置条件）

如果未来确实需要，最小可行设计：

```mermaid
flowchart LR
  H["harness core"] -->|"JSON-RPC over stdio"| P["plugin process"]
  P -->|"tool 调用请求"| H
  H -->|"权限决定"| P
  P -->|"结果/事件"| H
```

- 插件是**独立进程**，通过 stdio JSON-RPC 通信；核心不 `import` 插件代码。
- 清单声明 `name/version/apiVersion/capabilities/tools`；能力必须被权限层再次校验。
- 插件默认无文件/网络权限；需要时由用户显式授予，审计记录插件 id。
- 回放时记录插件版本；缺失版本视为不可复现，明确报错。
- 分发信任：签名/校验和、首次运行确认。

前置条件：M2 的沙箱与规则系统、M3 的 hook 稳定、版本化 API。没有这些就做动态插件，只会得到一个能绕过权限的 `eval`。

## 7. 扩展点的测试要求

- 新工具：单测覆盖 happy path + 越界 + 非法参数；在 Agent 测试里至少出现一次。
- 自定义 policy：单测 allow/ask/deny 三分支；确认 deny 优先于 mode。
- 自定义 provider：实现 `complete`，用 Mock 的请求断言验证消息格式；不得在测试里访问网络。
- hook（未来）：组合顺序、异常传播、超时、事件不丢失。

## 8. 决策摘要

| 选项 | 决定 | 原因 |
| --- | --- | --- |
| 运行时动态插件 | 暂不做 | 权限、回放、API 稳定性、分发成本 |
| 静态工具/Provider 注册 | 做 | 满足当前需求，边界清晰 |
| 中间件 hook | M3 | 需要真实需求验证接口 |
| 技能包 | M4 | 先有稳定的工具集与评测 |
| 插件进程协议 | M5 | 依赖沙箱与版本化 API |
