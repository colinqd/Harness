# ADR-0003：权限模型

- 状态：已接受
- 日期：2026-12-12

## 背景

模型会生成不可信的工具参数：路径可能穿越、命令可能破坏系统、写入可能覆盖文件。需要：

- 默认安全，用户能理解为什么被问；
- headless/CI 可自动运行；
- 决定可审计；
- 未来能接入沙箱与规则文件。

候选：工具内部各自确认；全局 allowlist（允许/拒绝工具）；策略 + 审批 + 审计的分层管道。

## 选项

### A. 工具内部确认

实现分散；每个工具重复写 UI；测试要 mock 输入；无法统一审计；新增工具容易忘记。

### B. 全局 allowlist

只按工具名允许/拒绝；简单，但无法区分 `bash echo hi` 与 `bash rm -rf /`；用户要么全开要么全关。

### C. 策略 + 审批 + 审计

策略根据工具、风险、路径/命令预检给出 allow/ask/deny；ask 交给 ApprovalHandler；结果写事件。灵活、可测试、可扩展，但实现与配置更复杂。

## 决定

采用 **C：分层权限管道**。

- `PermissionPolicy` 纯函数式策略，默认按 `risk`：low→allow，medium/high→ask。
- 硬性 deny：路径越界、破坏性 bash、绝对路径、`..`、家目录引用；`mode=allow` 不能覆盖。
- `mode=deny`：只允许 low risk；用于无人值守的只读场景。
- `ApprovalHandler` 由 surface 提供：REPL 问答、headless `--yes` 或拒绝。
- 每次决定写成对事件：`permission_asked`（tool、callId、risk、target 摘要）+ `permission`（decision、allowed、ruleId、approver、reason）。
- 不记录完整 input（隐私）；需要时从 assistant_message 关联。
- bash 的静态检查放在 policy 内，工具执行前还会再检查一次（纵深防御）。

## 后果

正面：

- 权限逻辑可单测（allow/ask/deny 三分支）；headless 行为明确。
- 新增工具只需声明 risk/capabilities，不必改 Agent。
- 审计与回放天然关联。

负面：

- 默认策略偏保守：headless 不加 `--yes` 时写操作会被拒绝，用户可能困惑。
- 静态 bash 检查不是沙箱；解释器可绕过。
- 没有规则文件/会话级信任；重复审批烦人。
- `mode=allow` 仍不能覆盖硬 deny，可能让用户觉得“开关没用”。

## 复审条件

- 引入沙箱后，策略需要感知 `sandbox` 能力，可能新增 `sandboxed-allow` 决定。
- 规则文件落地后，优先级必须明确（deny > ask > allow），并写入 ADR 更新。
- 子代理出现后，需要定义权限继承与提权流程。

## 对齐记录（2026-12-12，guardrails-report）

本 ADR 的原决定不变；在读完 `docs/reference/guardrails-report.md` 后补充以下取舍（正文见 `docs/architecture/permissions.md` 第 9 节）：

- **审批粒度**：保持参数级（每次 tool_call 带完整 input 进 policy）。这是报告结论，也是现有接口的自然结果。
- **会话级信任**：M0 只做一次性审批；`--yes` / `/approve on` 是会话级粗开关，不伪装成“同类命令记忆”。报告建议的三级信任延到 M1，因为需要规则存储与“显示将记住的规则”的 UI。
- **审计**：已实现 `permission_asked` + `permission` 成对事件、`ruleId`、`approver`；但只记录 target 摘要，不记录报告要求的“规范化后的完整参数”。理由是隐私与日志体积；M2 可加规范化 target + hash，仍不存完整内容。
- **工作区外写**：报告建议 ask，本实现选择 deny（更严格）。M0 没有 additional roots，ask 会让用户以为可以在工作区外写；M2 支持显式根目录后再降级。
- **沙箱**：M0.5 已实现 `SandboxBackend` + restricted-direct（`enforcement: partial`、`network: none`），仍不是安全边界；硬隔离在 Linux/CI 或 Windows Job Object 后端落地（见 ADR-0005）。请求硬隔离但后端不可用即 deny，不静默降级。
- **审批超时**：REPL 60s 超时拒绝，headless 无审批人直接拒绝；engine 级超时延迟到 M1（当前超时在 CLI，程序化 handler 仍可能挂起）。
- **出网**：报告要求默认关/白名单；M0 只有 bash high-risk → ask，`--yes` 可放行。这是已知缺口，M2 补网络策略。
- **凭据**：已对 `read` 与 bash 命令引用做硬 deny；write/glob 尚未覆盖，M1 补齐。

这些取舍的共同原则：**M0 宁可更严格、更少承诺，也不把“没有沙箱”包装成“有权限边界”。**
