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
- **工作区外写**：报告建议 ask，`standard`/`strict` 选择 deny（更严格），`permissive` 为 ask、`off` 放行。M0 没有 additional roots；M2 支持显式根目录后再细化。
- **沙箱**：M0.5 已实现 `SandboxBackend` + restricted-direct（`enforcement: partial`、`network: none`），仍不是安全边界；硬隔离在 Linux/CI 或 Windows Job Object 后端落地（见 ADR-0005）。请求硬隔离但后端不可用即 deny，不静默降级。
- **审批超时**：REPL 60s 超时拒绝，headless 无审批人直接拒绝；engine 级超时延迟到 M1（当前超时在 CLI，程序化 handler 仍可能挂起）。
- **出网**：报告要求默认关/白名单；`standard` 下网络命令 ask、`strict` deny、`permissive`/`off` allow。这是命令级策略，不是内核网络隔离；M2 补真实网络策略。
- **凭据**：`read`/`list`/`glob` 与 bash 命令引用已 deny（`permissive` 降为 ask）；`write`/`edit` 对凭据路径 ask；更细的规则在 M1。

这些取舍的共同原则：**M0 宁可更严格、更少承诺，也不把“没有沙箱”包装成“有权限边界”。**

## 安全边界开关 safety.mode（2026-12-12）

### 背景

M0 的 `approvalMode=ask|allow|deny` 只能表达「按风险等级问不问」，无法表达用户最常用的三种意图：在不可信仓库里全部先问；日常在工作区内按规则批准；在信任的仓库里只拦真正的硬边界。一个布尔开关会让用户要么被审批疲劳逼到 `allow`，要么在需要自动化时关掉全部保护。

### 决定

权限策略增加四档 `safety.mode`，CLI 与 Agent 默认使用：

| 模式 | 语义 | 典型场景 |
| --- | --- | --- |
| `strict` | 读自动；写与执行全部 ask；网络命令 deny；工作区外/凭据 deny；危险命令 deny | 第一次跑不可信仓库 |
| `standard`（默认） | 读自动；工作区写与执行 ask；网络 ask；工作区外/凭据/危险命令 deny | 日常 |
| `permissive` | 工作区内写与常规命令 allow；凭据、工作区外、git 历史改写、破坏性删除、后台常驻 ask | 信任仓库里的批量改动 |
| `off` | 不审批、不做路径与命令限制 | 用户明确承担风险的本地自动化 |

优先级固定为**配置文件 `harness.config.json` < 环境变量 `HARNESS_SAFETY` < CLI `--safety`**。`--resume` 默认沿用会话事件里记录的模式，显式 `--safety` 才能覆盖。每次启动或切换（含 REPL `/safety`）写 `safety_mode_changed` 事件（`from`/`to`/`source`/`at`），只进审计，`eventsToMessages` 不投影给模型。

### 不变量（四档都保留）

1. **审计**：每个 tool_call 仍写成对 `permission_asked` + `permission`；切换写 `safety_mode_changed`。
2. **循环与成本上限**：`maxSteps`、`tokenBudget`、工具输出预算不随模式变化。
3. **开关自身不可变**：`write`/`edit` 不得修改 `harness.config.json`、`.harness/config.json`、`.harness/safety.json`、`.harness/sessions/**`；`bash` 只要提到这些路径就拒绝。策略层与工具层各检查一次（纵深防御），`off` 也不例外。
4. **子代理不得提级**：`assertSubagentSafety(parent, requested)` 在 `requested` 排序高于 `parent` 时抛 `safety_escalation`；父模式是基线。

### 备选方案与取舍

- **布尔 `--dangerously-skip-permissions`**：实现简单，但无法表达「工作区内自动、硬边界仍问」，用户只能在审批疲劳与全关之间二选一。否决。
- **继续扩 `approvalMode`**：`ask|allow|deny` 与 `strict|standard|permissive|off` 语义重叠且不兼容，会让日志与文档出现两套真值。保留为 deprecated 别名（`allow→permissive`、`deny→strict`、`ask→standard`），新行为只由 `safety.mode` 驱动。
- **把 `off` 做成完全无边界**：会丢掉审计和「工具不能改开关」这两条最便宜的保险。否决；`off` 只关闭审批与路径/命令限制。
- **在 `off` 下也跳过工具级路径守卫**：是 `off` 的字面要求，但 safety 配置/审计日志的不可变性是更高优先级的不变量，因此保留这两个例外。

### 后果

正面：默认 `standard` 比旧 `ask` 更安全（网络与危险命令不再只靠「问」）；`permissive` 把审批量压到硬禁清单；`off` 的残余保证让审计与预算仍可追溯；模式切换可回放。

负面：四档语义需要文档与测试维护；`off` 下网络与解释器仍无内核隔离（`restricted-direct` 只是策略/进程边界）；`standard` 的网络命令是命令前缀启发式，脚本内发起的连接不可见。这些限制在 `docs/architecture/permissions.md` 第 3.1 节与第 7 节明确写出，不当作已解决。

### 验证

`tests/safety.test.ts` 覆盖四档各至少 3 条、`off` 下审计仍写入、工具改配置被拒（策略层与直接工具调用）、子代理不能提级、启动优先级与 `--resume` 沿用、`--yes-off` 与横幅。全部使用 `MockProvider`，不联网。
