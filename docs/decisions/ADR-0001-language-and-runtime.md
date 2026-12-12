# ADR-0001：语言与运行时

- 状态：已接受
- 日期：2026-12-12
- 决策者：harness 初始实现

## 背景

harness 是一个本地终端编码代理：读文件、改文件、跑命令、调用模型 API，并把过程记录下来。它需要：

- 在 Windows/macOS/Linux 上一致运行；
- 快速迭代工具与提示词；
- 处理 HTTP/SSE、JSON Schema、子进程、文件系统；
- 让贡献者能在一小时内跑起来；
- 为未来的 TUI/Web UI、评测、插件留出空间。

候选：Rust、Python、TypeScript（Node.js）。

## 选项

### A. Rust

优点：性能与内存可控；单二进制分发；类型安全；无 GC；适合做沙箱/进程管理。

缺点：开发速度慢（编译、借用检查、异步生态选择）；LLM/JSON Schema/SSE 生态不如脚本语言成熟；工具与提示词需要频繁改动，编译反馈循环长；团队（当前主要是 colin）对 TS 生态更熟；跨平台子进程/PTY 仍需平台代码。

### B. Python

优点：LLM 生态最丰富；原型快；脚本化工具方便；数据/评测库多。

缺点：打包与分发（尤其是 Windows 单文件）麻烦；类型系统弱，重构靠测试；GIL 对并发子代理不友好；依赖冲突常见；终端 UI 生态分散。

### C. TypeScript + Node.js

优点：与前端/工具链同语言；`fetch`、`stream`、`child_process`、`fs` 内置；zod 同时做运行时校验与 JSON Schema；vitest/tsx 开发体验好；pnpm workspace 天然适合多包；未来 Web UI 可复用类型。

缺点：需要 Node 运行时（不是单二进制）；内存/启动开销高于 Rust；npm 供应链风险；CPU 密集任务（tokenizer、本地推理）不占优；动态类型需要严格约束。

## 决定

采用 **TypeScript（strict）+ Node.js 24 LTS + ESM + pnpm workspace**。

具体约束：

- `module`/`moduleResolution` 使用 NodeNext，相对导入带 `.js`。
- 运行时校验与 schema 统一用 zod；不引入 ORM/Web 框架/DI 容器。
- 测试用 vitest，开发运行用 tsx，构建用 `tsc -b`。
- 运行时依赖只有 zod；其他能力优先用 Node 内置模块。
- 包边界：`@harness/core`（无 UI 依赖）+ `@harness/cli`。
- 不使用 `ts-node`、不使用 CommonJS、不使用 `experimental-strip-types` 作为生产运行方式。

## 后果

正面：

- 迭代速度快，工具与文档可以在同一天完成并验证。
- 一套类型贯穿 core、CLI、测试与未来 UI；zod 让“模型输出不可信”变成可执行校验。
- 开发机只需 Node + pnpm，CI 简单。
- Node 24 的 `fs.globSync`、内置 fetch、`AbortSignal.any` 减少了依赖。

负面：

- 分发需要 Node 或打包器（M5 解决：`pkg`/SEA/单文件打包）。
- 内存占用与冷启动不如 Rust；对本地大模型推理不友好。
- npm 依赖需要审计与锁文件；M0 把依赖压到最少。
- 单线程事件循环不适合 CPU 密集任务；需要时用 worker/子进程/native addon。

## 复审条件

- 需要单二进制分发且打包器无法满足 → 评估 Rust 重写核心或 sidecar。
- 需要本地 tokenizer/推理且 JS 实现性能不可接受 → native addon 或独立进程。
- 团队主要语言变化 → 重新评估，但事件日志与接口设计应保持语言中立。
