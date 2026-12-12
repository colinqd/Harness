# 工程约定

## 1. 语言与模块

- TypeScript strict，ESM（`"type": "module"`），NodeNext 解析。
- 相对导入必须带 `.js` 扩展名（编译后指向 `dist/*.js`），例如 `import { Agent } from "./agent/agent.js"`。
- 只导入类型时用 `import type`；`verbatimModuleSyntax` 已开启。
- 包内导出用命名导出，不用 default export；公共 API 汇总在 `packages/core/src/index.ts`。
- `@harness/core` 不得 import `@harness/cli`；core 不得依赖 `process.stdout`、readline、CLI 参数。
- 新增依赖前先问：能否用 Node 内置模块？M0 的运行时依赖只有 `zod`，这是刻意的。

## 2. 命名与结构

- 文件名小写 kebab-case（`bash-guard.ts`、`event-log.ts`）；导出的类型 PascalCase，函数/变量 camelCase。
- 一个文件一个主要概念；工具实现放 `tools/builtin/<name>.ts`，不要塞进 registry。
- 纯函数（路径判断、token 估算、事件投影）与 I/O 分开，便于单测。
- 不写“万能 utils”；`util.ts` 是坏味道，按领域放置。

## 3. 错误处理

- 系统错误用 `HarnessError` 子类，带稳定的 `code`：`tool_input`、`path_escape`、`provider_http`、`session_corrupt` 等。
- 工具的可恢复错误**不要抛**，返回 `{ content, isError: true }`；模型需要看到原因。
- 不要吞异常；如果必须降级，写日志并说明降级原因。
- 面向模型的错误信息用英文短句（模型与日志都稳定）；面向用户的 CLI 文案用中文。
- 禁止把 API key、完整 prompt、用户文件内容写进错误消息。

## 4. 日志与输出

- **stdout 只放最终答案**（headless 可管道）；工具轨迹、警告、审批提示走 stderr。
- core 不直接 `console.log`；通过 `AgentEvent` 或返回结果表达。
- 会话事件是审计真相；调试日志不能替代事件。
- 不在循环里打印完整工具输出；用长度、摘要、overflow 路径。

## 5. 测试

- 所有测试必须离线：不访问网络、不需要 API key、不依赖用户目录。
- 文件操作使用 `mkdtemp` 临时工作区，测试结束清理。
- 工具测试覆盖：happy path、越界/非法输入、错误语义。
- Agent 测试用 `MockProvider` 脚本化 turn，断言事件与 provider 请求，不只断言最终文本。
- 修 bug 先写失败测试；不要为了让测试通过而弱化断言。
- 测试命名描述行为（`refuses to read outside the workspace`），不写 `test1`。

## 6. 提交信息

使用 Conventional Commits：

```
feat(core): add append-only session store
fix(cli): keep stdout clean in headless mode
docs(architecture): document permission mount points
test(tools): cover bash workspace guard
chore: pin pnpm workspace
```

- subject 用英文、祈使句、不超过 72 字符；正文可中文，说明“为什么”和取舍。
- 一个提交一件事；不要把格式化与行为变更混在一起。
- 不提交 `node_modules`、`dist`、`.harness`、`.env`、个人路径。
- 不 amend 别人的提交，不改写已推送历史（除非明确协调）。

## 7. 分支与 PR

- `main` 保持可构建、测试绿。
- 功能分支：`feat/<short-name>`、`fix/<short-name>`、`docs/<short-name>`。
- PR 描述包含：问题、方案、取舍、验证命令与真实输出；UI 变更附截图。
- 合并前必须：`pnpm check` 通过；至少一位 reviewer；不引入密钥/隐私数据。
- 不 force push 共享分支；需要时用 `--force-with-lease`。

## 8. 文档

- 设计文档用中文，代码标识符/命令/协议名保留英文。
- 每个设计决定写“为什么”和“代价”；不要只列功能。
- 架构图用 mermaid，不贴无法维护的 ASCII 图。
- 新增/修改架构决策时更新 ADR；不要悄悄改变已记录的决策。
- 文档中的命令必须真实可跑；输出示例要与当前版本一致。

## 9. 安全

- 永不提交密钥、token、cookie、私钥；`.env` 已在 `.gitignore`。
- 工具输出可能包含敏感信息；日志默认本地，导出前脱敏。
- 新增网络/进程能力时，明确 `capabilities` 与 `risk`，并在权限策略里评估。
- bash 的静态检查不是沙箱；不要在文档或 UI 中暗示它是。

## 10. 平台差异

- 路径处理统一用 `node:path`，不要手拼 `/`；Windows 大小写与盘符由 `resolveWorkspacePath` 处理。
- 测试里的 shell 命令要兼容 `cmd.exe`（Windows）与 `/bin/sh`；优先用 `node -e` 而非 `echo -e`。
- 文件编码 UTF-8；换行由 `.gitattributes` 统一为 LF。
- 时间统一用 ISO 8601 UTC；本地时区只在 UI 层转换。
