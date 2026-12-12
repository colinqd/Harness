# 工具系统

> 对应代码：`packages/core/src/tools/`。

## 1. 工具契约

```ts
interface ToolDefinition<Input> {
  name: string;
  description: string;                 // 给模型看的能力说明
  inputSchema: ZodType<Input>;         // 运行时校验 + 生成 JSON Schema
  risk: "low" | "medium" | "high";     // 权限策略的主要输入
  capabilities: Capability[];          // fs.read / fs.write / process.exec / network
  idempotent: boolean;                 // 重试/回放时的语义提示
  timeoutMs?: number;
  execute(input: Input, ctx: ToolContext): Promise<ToolResult>;
}
```

四个字段各有明确用途，不是装饰：

- **inputSchema**：既是运行时校验，也是 provider 的 function schema 来源（`z.toJSONSchema`）。一份定义，两处使用，避免 schema 漂移。
- **risk**：默认策略只按风险决定 allow/ask/deny。把“这个工具危险吗”写进工具定义，而不是散落在 Agent 里。
- **capabilities**：给人看的权限声明，也是未来沙箱/审计的匹配维度；M0 不据此做强制。
- **idempotent**：M0 只用于文档与测试断言；M2 的重试策略会据此决定是否自动重放。

## 2. 内置工具矩阵

| 工具 | 输入 | 风险 | 能力 | 幂等 | 关键限制 |
| --- | --- | --- | --- | --- | --- |
| `read` | path, offset?, limit? | low | fs.read | 是 | 5 MiB、拒绝二进制、行号输出 |
| `write` | path, content | medium | fs.write | 是 | 只允许工作区内；自动建父目录 |
| `edit` | path, old_string, new_string, replace_all? | medium | fs.read+write | 否 | 默认要求唯一匹配，否则报错 |
| `list` | path?, limit? | low | fs.read | 是 | 非递归，目录优先排序 |
| `glob` | pattern, path?, limit? | low | fs.read | 是 | 禁止绝对/含 `..` 的模式；跳过 node_modules/.git/.harness |
| `bash` | command, timeout_ms? | high | process.exec+fs | 否 | 经 SandboxBackend；cwd realpath；静态守卫；超时树回收；64KB 落盘 |

为什么没有 `grep` / `apply_patch` / `web_fetch`：M0 的六个工具足够完成“读—改—跑—验证”闭环；增加工具会扩大权限面。`grep` 可由 bash 表达，`apply_patch` 等到 M1 再评估。

## 3. 执行流水线

```mermaid
flowchart LR
  A["模型 tool_call"] --> B["Agent 查注册表"]
  B -->|未知| X["tool_result: unknown tool"]
  B --> C["PermissionEngine.authorize"]
  C -->|deny / 拒绝| Y["tool_result: permission denied"]
  C -->|allow / 批准| D["Registry.execute"]
  D --> E["zod 校验输入"]
  E -->|失败| Z["tool_result: invalid input"]
  E --> F["tool.execute"]
  F -->|抛错| W["tool_result: tool failed"]
  F --> G["结果预算"]
  G --> H["tool_result 事件"]
```

Agent 只负责编排，不认识具体工具；Registry 只负责“参数对不对、怎么执行、输出多大”，不认识权限。这样任何一层都可以单独测试。

## 4. 输入校验

- 所有输入先经过 zod `safeParse`；失败返回 `invalid input for <tool>: path: Expected string`，**不执行**。
- 缺少可选字段用默认值补齐，不让工具内部出现 `undefined` 分支。
- 数字上限写进 schema（`limit` 最大 2000/500/1000），避免模型一次要求读 10 万行。
- 未知字段默认被 zod 剥离（不是严格模式）；这是有意的：模型多传字段不应导致整次调用失败。

## 5. 路径与命令边界

### 5.1 路径

`resolveWorkspacePath(workspace, input)`：

1. 拒绝含 NUL 的输入。
2. 以工作区根目录解析相对路径；绝对路径只有落在工作区内才接受。
3. 用 `path.relative` 判断是否越界；Windows 下大小写不敏感由上层比较保证（M0 使用真实路径比较）。
4. 目标存在时再取 `realpath` 校验，防止符号链接跳出。
5. 写入前对“最近的已存在祖先”再做一次校验，防止 `a/../../x` 这类路径在父目录创建后才生效。

### 5.2 bash

`inspectBashCommand` 做四类检查：

- 破坏性命令黑名单：`rm -rf /`、`mkfs`、`dd of=/dev/...`、关机、格式化、fork bomb、无 lease 的 force push。
- 绝对路径：Windows 盘符、POSIX `/...`、UNC；一律拒绝。
- 家目录引用：`~`、`$HOME`、`%USERPROFILE%`。
- 父目录穿越：任何 `..` 路径片段。

运行时不再直接 spawn，而是 `ctx.sandbox.exec(...)`（默认 `RestrictedDirectBackend`）：

- cwd 再次 realpath 校验，拒绝 `..` 与符号链接/junction 逃逸。
- `taskkill /T /F`（Windows）或进程组 kill（POSIX）回收整棵进程树。
- 每流 64 KiB 返回上限，完整输出写 `.harness/overflow`；UTF-8 码点边界截断，中文不乱码。
- env 白名单，默认不把 `OPENAI_API_KEY` 等密钥传给子进程。
- `AbortSignal` 与超时走同一条树回收路径。

**这不是安全沙箱。** 解释器可以绕过静态检查，网络也没有隔离；`restricted-direct` 的 `enforcement` 是 `partial`、`network` 是 `none`。真正的隔离在 M2 的 Linux bwrap/容器或 Windows Job Object 后端，详见 [sandbox-backend](sandbox-backend.md) 与 [ADR-0005](../decisions/ADR-0005-sandbox-backend.md)。

## 6. 错误语义

`ToolResult` 只有两种结局：

- `isError` 缺省/false：执行成功，内容给模型。
- `isError: true`：可恢复错误，内容是一句人/模型都能读懂的原因。

不抛异常到 Agent 的原因：工具错误是**模型可观察的反馈**。如果 `read` 找不到文件就中断 turn，模型永远学不会换路径。只有 provider 故障、进程被杀这类系统错误才写 `error` 事件。

特殊约定：

- `bash` 非零退出码 → `isError: true`，但 stdout/stderr 仍然完整返回，模型可以据此修复。
- `edit` 找到多处匹配 → 错误信息包含次数，提示加更多上下文或 `replace_all`。
- 权限拒绝 → `permission denied: <reason>`，reason 来自 policy，不含敏感信息。

## 7. 结果预算

| 参数 | 默认 | 位置 |
| --- | --- | --- |
| `toolOutputLimit` | 12000 字符 | `HarnessConfig` / `HARNESS_TOOL_OUTPUT_LIMIT` |
| head 比例 | 70% | Registry |
| tail 比例 | 20% | Registry |
| 完整文件 | 100% | `<workspace>/.harness/overflow/<sessionId>/<callId>.txt` |

bash 还有一层更早的预算：SandboxBackend 每流 64 KiB 返回 + 完整 spill，Registry 再按 12,000 字符截断到模型上下文。两层职责不同：后端保护内存/日志，Registry 保护上下文。

截断后的内容形如：

```
<前 8400 字符>

[output truncated: 48321 chars total; full output saved to .harness/overflow/<session>/call_abc.txt]

<后 2400 字符>
```

为什么保留尾部：编译错误、测试失败摘要、命令退出信息通常在末尾。为什么不直接拒绝大输出：模型需要知道“确实有输出”，指针让它能自己决定是否重读。

## 8. 并发

M0 **串行**执行同一 assistant 消息里的多个 tool_call。原因：

- 事件日志是单写者，串行让 `seq` 与真实发生顺序一致，回放无歧义。
- 写工具并发会引入同一文件的竞态；M0 没有锁。
- 审批交互在并发下难以呈现。

未来（M2）：只读工具（read/list/glob）可以并行，写工具与 bash 仍然串行；并行结果按 call id 排序后落盘，保证日志可复现。这个优化需要 provider 支持并行 tool result，收益主要在多次读文件时。

## 9. 新增一个工具

```ts
import { z } from "zod";
import type { ToolDefinition } from "@harness/core";

const input = z.object({ path: z.string() });

export const statTool: ToolDefinition<z.infer<typeof input>> = {
  name: "stat",
  description: "Return file size and mtime.",
  inputSchema: input,
  risk: "low",
  capabilities: ["fs.read"],
  idempotent: true,
  async execute(args, ctx) {
    const target = resolveWorkspacePath(ctx.workspace, args.path);
    // ... 读取并返回 ToolResult
  },
};
```

然后在 `createDefaultRegistry` 里 `register(statTool)`。权限策略默认按 risk 处理，无需改 Agent；如果工具有特殊输入（例如 URL），在 policy 里加一条预检。

## 10. 测试策略

- 每个工具至少一个 happy path + 一个边界（越界、歧义、超时、非法参数）。
- 文件工具用临时目录，不依赖仓库状态；bash 测试使用短命令，避免 CI 抖动。
- 结果预算测试断言：`metadata.truncated`、overflow 文件存在、完整内容长度。
- 权限拒绝测试断言：文件未创建、tool_result 为 `isError`。
