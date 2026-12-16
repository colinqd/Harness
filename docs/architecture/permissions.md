# 权限与审批

> 对应代码：`packages/core/src/permissions/`、`packages/core/src/tools/path.ts`、`packages/core/src/tools/bash-guard.ts`。
> 对齐状态：已按 [guardrails-report](../reference/guardrails-report.md)（2026-12-12，15 个 harness 的权限/沙箱/审批调研）完成对齐。第 9 节把报告附录的 7 个结论落成具体决定，并列出与报告的偏离及取舍；ADR-0003 记录了同一批取舍。
> 2026-12-12 更新：新增 `safety.mode` 四档（`strict`/`standard`/`permissive`/`off`），CLI 默认使用 `createSafetyPolicy`；第 3.1 节是工具 × 四档矩阵。第 3 节的 `createDefaultPolicy` 保留为库 API 与旧测试兼容层。

## 1. 目标

权限层回答三个不同的问题，必须分开：

1. **策略**：这个工具 + 这组参数，在当前工作区里属于 allow / ask / deny？
2. **审批**：如果策略说 ask，谁来批准？批准结果是什么？
3. **审计**：这次决定和结果是否可追溯？

把三者混在一个 `confirm()` 里，会导致测试必须模拟 UI、headless 无法运行、审计字段缺失。M0 的拆分：

```mermaid
flowchart LR
  A["Agent"] -->|"PermissionRequest"| B["PermissionEngine"]
  B --> C["PermissionPolicy.evaluate"]
  C -->|allow| D["allowed"]
  C -->|deny| E["denied + ruleId + reason"]
  C -->|ask| F["ApprovalHandler"]
  F -->|true/false| D
  D --> G["permission_asked → permission 事件"]
  E --> G
```

## 2. 接口

```ts
type PermissionDecision = "allow" | "ask" | "deny";

interface PermissionRequest {
  tool: ToolDefinition<unknown>;
  input: unknown;
  workspace: string;
}

interface PolicyVerdict {
  decision: PermissionDecision;
  reason: string;
  ruleId?: string;                 // 审计与规则对齐
}

interface PermissionPolicy {
  evaluate(request: PermissionRequest): PolicyVerdict | Promise<PolicyVerdict>;
}

type ApprovalHandler = (
  request: AuthorizeRequest,
  verdict: PolicyVerdict,
) => Promise<boolean> | boolean;

interface AuthorizeResult {
  allowed: boolean;
  decision: PermissionDecision;   // 原始策略决定，不是最终 allowed
  reason: string;
  ruleId?: string;
  approver?: "policy" | "user" | "none";
  approved?: boolean;             // 仅 ask 路径存在
}
```

关键设计：`decision` 与 `allowed` 分离。审计需要知道“策略本来要求审批，但用户拒绝了”，而不是只看到一个 false。`ruleId` 让日志能回答“是哪条规则放行/拒绝的”，`approver` 让日志能回答“是谁批的”。

## 3. 默认策略（legacy：`createDefaultPolicy`）

> 本节描述 M0 的 `ask|allow|deny` 旧策略，仍作为库 API 与旧测试存在；CLI 与 Agent 默认走 3.1 的 `safety.mode`。

`createDefaultPolicy({ mode })` 的判定顺序是固定的：**硬 deny 先于 mode**。

1. **bash 预检**：`inspectBashCommand` 失败 → deny。
2. **bash 凭据引用**：命令里出现 `.env`、`.ssh/`、`.aws/`、`id_rsa`、`id_ed25519`、`.npmrc`、`.git-credentials` → deny。
3. **路径预检**：read/write/edit/list/glob 的 `path` 越界 → deny。
4. **凭据读取**：`read` 的目标命中凭据路径 → deny（`.env`、`.env.local`、`.ssh/**`、`.aws/**`、`id_rsa`、`*.pem`、`*.key`、`.npmrc`、`.git-credentials`）。
5. **按 mode 处理**：

| mode | low risk（read/list/glob） | medium risk（write/edit） | high risk（bash） |
| --- | --- | --- | --- |
| `ask`（默认） | allow | ask | ask |
| `allow`（`--yes` / `/approve on`） | allow | allow | allow（仍受 1–4 的 deny 约束） |
| `deny` | allow | deny | deny |

为什么 `deny` 模式仍允许读：它表达的是“不允许有副作用的操作”，不是“完全禁用工具”。如果用户要完全禁用，应该不注册工具；M1 的规则文件会支持 `deny: ["*"]`。

为什么 bash 永远 ask（即使命令看起来无害）：静态检查无法证明安全，权限层不能假装能。报告里 dsh 的 `workspace-write + ask` 预设能免问，是因为它**先有 OS 沙箱**；harness M0.5 只有 `restricted-direct`（进程/策略边界），没有 OS 沙箱，所以不能把“在工作区内”当作安全证明。`permissive` 档是用户显式承担这个风险的选项：常规命令放行，只保留硬禁清单的审批。

为什么凭据读是 deny 而不是 ask：密钥一旦进入 transcript 就收不回（报告引用的 Capy 文档明确“没有输出脱敏”）。误报的代价是用户改一次命令；漏报的代价是凭据泄露，不对称。

### 3.1 safety.mode 四档矩阵

`safety.mode` 是 CLI 实际使用的策略（`createSafetyPolicy`）；`createDefaultPolicy` 保留为库 API 与旧测试兼容层。优先级是**配置文件 < 环境变量 < CLI 参数**；`--resume` 默认沿用会话事件里记录的模式，只有显式 `--safety` 才能覆盖。

四档语义：

| 模式 | 一句话 | 审批 | 路径边界 | 网络 |
| --- | --- | --- | --- | --- |
| `strict` | 写与执行全部批准 | 写/执行 ask | 工作区外 deny | 默认 deny |
| `standard`（默认） | 读自动、写在规则内批准 | 读 allow，写/执行 ask | 工作区外 deny | 网络命令 ask |
| `permissive` | 工作区内自动，硬禁清单才问 | 常规 allow，硬禁 ask | 工作区外 ask | allow |
| `off` | 不审批、不做路径/命令限制 | 全部 allow | 不限制 | allow |

下表是**工具 × 四档 → allow/ask/deny** 的完整矩阵（`deny` 表示策略直接拒绝，审批也无法放行；`ask` 在无审批人时按拒绝处理）：

| 工具 / 情况 | strict | standard | permissive | off |
| --- | --- | --- | --- | --- |
| `read`, `list`, `glob`：工作区内、非凭据 | allow | allow | allow | allow |
| `read`, `list`, `glob`：凭据路径（`.env`、`.ssh/**`、`.aws/**`、`id_rsa`、`*.pem`、`*.key`、`.npmrc`、`.git-credentials`） | deny | deny | ask | allow |
| `read`, `list`, `glob`：工作区外 | deny | deny | ask | allow |
| `write`, `edit`：工作区内、非凭据 | ask | ask | allow | allow |
| `write`, `edit`：凭据路径 | ask | ask | ask | allow |
| `write`, `edit`：工作区外 | deny | deny | ask | allow |
| `write`, `edit`, `bash`：修改 safety 配置或会话审计日志 | deny | deny | deny | deny |
| `bash`：工作区内常规命令 | ask | ask | allow | allow |
| `bash`：凭据引用 | deny | deny | ask | allow |
| `bash`：网络命令（curl/wget/ssh/git fetch/npm install…） | deny | ask | allow | allow |
| `bash`：破坏性删除（`rm -rf`、`del /s`、`rd /s`、`git clean -xfd`…） | deny | deny | ask | allow |
| `bash`：git 历史改写（force push、`reset --hard`、`filter-branch`、`commit --amend`…） | deny | deny | ask | allow |
| `bash`：后台/常驻（`nohup`、`setsid`、`crontab`、`schtasks`、`start /b`、尾随 `&`…） | deny | deny | ask | allow |
| `bash`：工作区逃逸（绝对路径、`..`、`~`、`$HOME`） | deny | deny | ask | allow |
| 其他工具：low risk | allow | allow | allow | allow |
| 其他工具：medium/high risk | ask | ask | allow | allow |

三条实现约束：

1. **safety 配置与审计日志的不可变性先于模式判断**：`harness.config.json`、`.harness/config.json`、`.harness/safety.json`、`.harness/sessions/**` 在四档下都不能被 `write`/`edit` 修改；`bash` 只要提到这些路径就拒绝。`off` 不是“关掉一切”，它保留这条边界。
2. **`off` 仍然写审计**：每个 tool_call 照常产生 `permission_asked` + `permission`，`safety_mode_changed` 照常写；`eventsToMessages` 忽略这些事件，不进入模型上下文。
3. **子代理只能收窄**：`assertSubagentSafety(parent, requested)` 在 `requested` 排序高于 `parent` 时抛 `safety_escalation`；`off` 只影响策略，不影响这条继承规则。

模式切换（启动、`--resume`、REPL `/safety`）都写 `safety_mode_changed` 事件：

```json
{"seq":2,"at":"2026-12-12T14:20:00.000Z","type":"safety_mode_changed","from":null,"to":"standard","source":"cli"}
```

`source` 取值：`cli` / `env` / `config` / `resume` / `interactive` / `default`。该事件只进审计，`eventsToMessages` 不会把它投影成消息。

## 4. 挂载点

权限不是工具内部的分支，而是**执行器边界的装饰**。M0 的挂载点：

| 挂载点 | 现状 | 用途 |
| --- | --- | --- |
| `Agent` 调 `PermissionEngine.authorize` | 已实现 | 每次 tool_call 的唯一必经路径 |
| 路径解析钩子（policy 内） | 已实现 | 越界/凭据在 strict/standard deny、permissive ask；safety 配置与审计日志始终 deny |
| 命令解析钩子（policy 内） | 已实现 | 危险命令/凭据引用按档位 deny 或 ask；safety 配置/审计日志始终 deny |
| `onAudit` | 接口已实现，CLI 未接线 | 外部审计 sink（SIEM、本地审计文件）；会话事件已覆盖本地审计 |
| 工具执行后的结果审查 | 未实现 | 防止工具输出泄露密钥；M3 |
| 审批 UI 抽象 | 由 CLI 提供 `ApprovalHandler` | REPL 问答 / headless 自动拒绝 / 未来 Web 弹窗 |

## 5. 审批交互

### REPL

```
[approval] write {"path":"src/a.ts","content":"..."}
  risk: medium | medium risk tool requires approval
  allow? [y/N]
```

- 默认 N（回车即拒绝），避免误触。
- 60 秒无响应按拒绝处理，stderr 写 `approval timed out after 60s; denied`，并写回一个 `n` 让 readline 继续。
- `/approve on` 在当前会话内自动批准；这不是持久配置，退出即失效。它是**会话级粗开关**，不等于“记住这一条命令”（见第 9 节）。
- `/safety [mode]` 切换四档安全模式；切换写 `safety_mode_changed` 审计事件，并重建当前 agent 的策略。
- Ctrl+C 在审批中会中断整个 turn（AbortSignal），不是“拒绝后继续”。

### headless 与非交互运行：`approvalPolicy`

headless、线程、crew、自动化都没有「终端前的人」，所以 ask 级调用必须由策略自己回答，否则模型会撞上一堵它猜不透的墙。三档：

| 策略 | 谁会批准 | 适用 |
| --- | --- | --- |
| `interactive`（默认） | 终端上的人 | REPL、`--headless` 里有人看着的场合 |
| `auto-read` | 只读工具（`risk === "low"` 且 capabilities 不含 `fs.write` / `process.exec`） | 自动化里「看」的部分 |
| `auto` | 除 high-risk 之外的一切（high-risk 仅在 `permissive`/`off` 下放行） | 无人值守的完整运行 |

- **优先级**：`--approval <policy>` > `HARNESS_APPROVAL`（只认这三个词；`ask`/`allow`/`deny` 仍是旧的四档映射）> `.harness/config.json` 的 `approvalPolicy` > 默认 `interactive`。生效来源记在 `config.approvalPolicySource`。
- **反例必须守住**：approver 只在 `ask` verdict 上被调用，`deny` 根本不经过它——所以 `auto` 绕不过凭证路径、越界路径、bash guard，也绕不过 `off` 档仍保留的安全配置/审计日志；`risk === "high"` 在 `standard`/`strict` 下即使 `auto` 也不批。
- **不许静默**：线程的 `thread` 起始事件带 `approvalPolicy` 字段，子线程继承父线程（未指定时用运行时的策略）。看板/时间线读的是同一份日志，所以「这次是谁批的」可查。
- **`--yes` 保留**：等价于 `auto`，仍然不能突破 deny。
- **错误文案**：`interactive` 下没人可问时，reason 是 `approval required but no approver is available — no approver is available in this run; use --approval auto-read to approve read-only tools, --approval auto to approve every tool, or --yes`，直接给出可执行的下一步。
- `--safety <mode>` 仍决定「什么会被问」；`approvalPolicy` 只决定「谁来答」。非交互使用 `off` 必须加 `--yes-off`。规则文件与更细的命令前缀记忆在 M1。

#### `auto-read` 下的 `bash`：命令三分类

`auto-read` 不能只看工具名——`bash` 既可以是 `ls` 也可以是 `rm -rf`。`classifyBashCommand`（`tools/bash-classify.ts`）把命令分成三类，只有 `read-only` 会被自动批准：

| 类别 | 例子 | `auto-read` |
| --- | --- | --- |
| `read-only` | `ls -la`、`cat a`、`head/tail/wc`、`grep`/`rg`、`find`、`pwd`、`echo`、`git status`/`log`/`diff`/`show`、`node --version`、`npm ls` | 批准 |
| `mutating` | `>`/`>>` 重定向、`tee`、`rm`/`mv`/`cp`/`touch`/`mkdir`、`sed`、`git commit`/`push`/`checkout`/`reset` 等、`npm i`/`npm test`（跑脚本）、`node script.js`、`curl`/`wget` | 拒绝 |
| `unknown` | `./script.sh`、`sudo ls`、命令替换 `$(...)` 与反引号、绝对路径/`~`/`..`、`find -delete`/`-exec`、其它不在白名单里的程序 | 拒绝 |

规则细节：

- 按 `|`、`||`、`&&`、`;`、换行切段（引号内的不算分隔符），**每一段**都必须 `read-only` 才算只读——`cat a | grep b` 可以，`cat a | tee b` 不行。
- 出现任一 `mutating` 段即 `mutating`，否则出现任一 `unknown` 段即 `unknown`；两者都不自动批准。
- 白名单程序上出现 `-delete`/`-exec` 这类会写或执行任意命令的参数，直接降级成 `mutating`。
- **不确定即拒绝**：漏判的代价是模型多问一次，误判的代价是无人值守时悄悄写了文件。所以分类器只用「明确安全」的白名单，没见过的程序一律 `unknown`。
- 分类器与 `inspectBashCommand` 是两层：后者是 deny 规则（凭证路径、越界、危险命令），前者只回答「能不能在无人值守时自动批准」。分类失败**不会**降级成批准。

#### `allowedCommands`：把项目自己的命令显式授权

分类器再保守也判不出「这个仓库的 `npm test` 意味着跑测试」——`npm` 跑脚本可以是任何事。所以 `.harness/config.json` 允许**人**写下一份命令前缀清单：

```json
{ "approvalPolicy": "auto-read", "allowedCommands": ["npm test", "npm run build", "node --test"] }
```

匹配规则是**逐词前缀全等**，不是 pattern：

- 按空白分词、引号感知；条目里的每个词必须与命令对应位置的词**完全相等**，且是前缀。`npm test` 命中 `npm test` 与 `npm test -- --watch`，不命中 `npm testx`、`npm run test`。
- 不支持通配、正则、子命令推断：想让 `npm run build` 可跑就写它，不要写 `npm *`。理由与 deny 规则同源——一条能被模式绕过的授权等于没有授权。
- 命令里出现 `;`、`|`、`&`、`>`、`<`、`$()`、反引号（引号外）时**一律不算命中**，因为那已经不是清单里写的那条命令；条目自身写了这些字符也会被忽略。
- 命中后在**除 `interactive` 之外**的所有策略下自动批准（人在场就让人决定），并在审计里记 `allowedBy: allowedCommands[n]`。
- **deny 规则优先**：approver 只在 `ask` verdict 上被调用，凭证路径、越界、bash guard、`off` 档保留的四条脊柱根本不会走到这里；被 deny 的命令即使前缀命中也不会批。
- 一条命令被拒时，审计记录里 `allowed: false` + `reason`，`harness web` 的时间线与 `scripts/e2e-hard.mjs` 的 `[approvals]` 阶段都会把它打出来，而不是含糊失败。
- **拒绝文案要给出能直接抄的那一条**：原本只写「add the command prefix to allowedCommands」，读的人还得自己猜前缀是什么。现在按同一条只读规则推算最紧的前缀并写进原因，例如 `rejected: command execution requires approval under standard; not allowlisted — add "node --test" to allowedCommands to run it unattended`。推前缀时**不会把唯一参数一起删掉**：`node --test tests/` 建议的是 `node --test`，不是裸 `node`（裸 `node` 等于放行仓库里任何脚本）。

  建议分四档，因为「照抄建议」本身有风险——模型探索时的命令里有两类，写进白名单等于开了大洞：

  | 档 | 例子 | 建议 |
  | --- | --- | --- |
  | 普通项目命令 | `npm test`、`npm run build`、`node --test`、`node scripts/migrate.mjs` | 照旧给精确前缀：`add "npm run build" to allowedCommands` |
  | 破坏性命令 | `del`/`rm`/`rmdir`/`rd`/`mv`/`format`、`>` 重定向、`git reset`/`clean`/`restore`（`git checkout -- <path>`） | **不建议加白名单**：文件操作请用 `write`/`edit` 工具，或把这两个工具写进 `allowedTools` |
  | 任意代码执行 | `node -e`、`python -c`、`powershell -Command`、`bash -c` | 说明「这条等于放行任意代码」，要就**改成脚本文件**再 `add "node <path>" to allowedCommands` |
  | 组合命令 | `npm test | tee out.log` | 提示「白名单条目不能含 `; | & > $( )`，拆成多次调用」 |

  判断顺序是 **组合 → 任意代码 → 破坏性 → 前缀**：组合命令的「拆成多次调用」优先级最高，因为拆开是唯一可行的修法；如果拆开后每一段里还有危险动作，**两条提示都给**（`node -e "…" && node -e "…"` 会同时说「拆开」和「这等于任意代码」），否则读者会以为只要拆开就好了。注意 `>` 重定向被归到破坏性档而不是组合档——`echo x > f` 只有一条命令，拆无可拆。

  为什么破坏性命令不给白名单建议：`del tests_parent_verify.test.js` 这种一次性清理命令一旦进了 `allowedCommands`，就等于允许无人值守时删任何同名文件；真模型正是会为了收拾自己的垃圾这么干。代码执行同理：`add "node -e" to allowedCommands` 等于放行任何脚本。**建议的可用性不如建议的安全性重要**。

为什么不用 pattern：`.harness` 里的策略要能被人一眼读出「这台机器允许跑什么」。`npm *` 这样的写法在 `npm publish` 面前和有求必应的 `auto` 没有区别。

`harness init` 生成的模板默认写入三个**测试运行器**：`["npm test", "node --test", "npx vitest run"]`。它们跑的是项目自己的测试，是模型最常跑、也最容易被误解成「随便执行命令」的三条。模板**没有**写裸 `node`——那等于放行任意脚本——也没有写 `npm install`（会联网改依赖）。

`scripts/e2e-hard.mjs` 有一个专门的 `[approvals]` 阶段跑这条路径：`standard` 安全档 + `auto-read` 策略 + `allowedCommands: ["npm test", "node --test", "npx vitest run"]`，断言 `npm test` 的审计记录带 `allowedBy: allowedCommands[0]`、而 `npm run build` 被拒并带原因与建议。

#### `allowedTools`：把工具本身显式授权

`allowedCommands` 只管 shell；有些工具根本不经 shell——`spawn_subagent`、`spawn_crew_thread`，以及 `mcp__server__tool` / `plugin__p__t` 这类外部工具。它们需要同一套显式授权：

```json
{ "allowedTools": ["spawn_subagent", "write", "edit", "mcp__github__search"] }
```

- 规则与 `allowedCommands` 同源：**工具名全等**，不支持通配与前缀（`spawn_*` 不算命中 `spawn_subagent`）。外部工具的完整名字（`mcp__…`、`plugin__…`）可以写进来，它们在运行时才知道是否存在。
- 命中后在**除 `interactive` 之外**的所有策略下自动批准，审计记 `allowedBy: allowedTools[n]`。
- **deny 规则优先**：approver 只在 `ask` verdict 上运行，凭证路径、越界、`bash` 的静态守卫、`off` 档保留的四条脊柱都不会走到这里——写进 `allowedTools` 也解不开它们。
- 名字写错不会报错，只 warn（`allowedTools lists unknown tool(s): …`）：未知名字可能是没接的 MCP server，也可能只是打错。它的后果是「这条调用仍然要审批」，不是「悄悄放行」。

**把 `spawn_subagent` 放进 `allowedTools` 等于允许无人值守时无限派活。** 一个 crew 可以就此递归地派出更多子代理，成本按子代理实际用量累加。所以要同时配上成本上限（`.harness/pricing.json` + 线程级成本汇总）与并发上限（`--max-concurrent` / `HARNESS_THREAD_CONCURRENCY`），并且只在确实需要无人值守代理编排的仓库里开。

`harness init` 生成的模板里 `allowedTools` 是**空数组**，只在 `$comment` 里提到 `spawn_subagent` 作为示例。模板**不会**默认写入 `bash`、`write`、`edit`：这三个工具一旦默认授权，`standard` 档就等于 `permissive`，而使用者不会意识到自己刚把审批关掉了。

拒绝文案会指出该加的配置项，例如 `rejected: high risk tool requires approval under standard; add "spawn_subagent" to allowedTools (or run --safety permissive) to allow it unattended`——无人值守的失败必须能自己说明白下一步。

### 程序化

`PermissionEngine` 接受任意 `ApprovalHandler`；测试里用 `async () => false` 验证拒绝路径，不需要 mock readline。

## 6. 审计

每次工具调用写**成对事件**：

```json
{"seq":6,"at":"2026-12-12T12:01:55.000Z","type":"permission_asked","callId":"call_1","tool":"write","risk":"medium","target":"src/a.ts"}
{"seq":7,"at":"2026-12-12T12:01:55.010Z","type":"permission","callId":"call_1","tool":"write","decision":"ask","allowed":true,"ruleId":"risk.medium","approver":"user","target":"src/a.ts","reason":"approved: medium risk tool requires approval"}
```

字段口径：

| 字段 | 说明 |
| --- | --- |
| `seq` / `at` | 事件序号与决策时间（不是工具完成时间） |
| `callId` | 关联 assistant 的 tool_call 与 tool_result |
| `tool` / `risk` | 工具名与声明的风险等级 |
| `target` | 路径/命令/模式的**摘要**（路径最多 300 字符，命令压缩空白后最多 500 字符），不是完整 input |
| `decision` | 原始策略决定：allow / ask / deny |
| `allowed` | 最终结果（ask 可能被拒） |
| `ruleId` | 命中的规则 id（见第 9 节的命名） |
| `approver` | `policy`（策略直接决定）/ `user`（审批人）/ `none`（无审批人） |
| `reason` | 人类可读的决策说明，不序列化 policy 内部对象 |

取舍：

- **不记录完整 input**：可能包含密钥、隐私文件内容。需要细节时从 `assistant_message` 的 tool_call 取，但导出前必须脱敏。
- 报告建议记录“规范化后的参数”。M0 只记录 target 摘要（原始路径/命令，未 realpath、未完整解析），这是隐私与日志体积的折中；M2 可以增加规范化 target 与其 hash，仍不存完整内容。
- `permission_asked` 与 `permission` 成对，才能重建“问了什么、谁答的、答了什么”；只写最终结果会丢掉审批链。
- `onAudit` 是给外部 sink 的同步回调；M0 CLI 没接，因为会话事件已经覆盖。接入外部系统时要决定审计写失败是 fail-open 还是 fail-closed；默认应 fail-closed。

## 7. 信任边界

```mermaid
flowchart TB
  U["用户输入"] --> M["模型"]
  M -->|"tool_call 参数不可信"| P["权限层"]
  P -->|"allow"| T["工具"]
  T -->|"文件/进程"| OS["操作系统"]
  P -.->|"静态检查 ≠ 沙箱"| OS
```

必须明确：

- 模型输出是**不可信输入**。工具参数可能包含路径穿越、命令注入、超长内容。
- 权限层是**策略边界**，不是**安全边界**。M0.5 的 bash 仍以用户权限运行；`SandboxBackend` 的 restricted-direct 只做进程/策略控制，不能防解释器绕过。
- 真正的安全边界需要操作系统级隔离：独立低权限账户、Job Object / cgroup、只读挂载、网络策略。这是 M2 的验收项，不是 M0 的隐含承诺。
- 出网在 `strict` 下由策略拒绝、`standard` 下 ask、`permissive`/`off` 下放行；这仍是**命令级策略**，不是内核网络隔离。`--yes` 会放行 `standard` 的 ask，但不会把 `strict` 的 deny 变成 allow。M2 增加网络策略前，不要把 `permissive`/`off` 用在不可信仓库上。

## 8. 错误与降级

| 情况 | 行为 |
| --- | --- |
| policy 抛异常 | `authorize` 向上抛，turn 以 error 结束；不默认 allow |
| approval handler 抛异常 | 同上；不会静默放行 |
| 没有 approval handler 且 verdict=ask | 拒绝，`approver: "none"`，reason 说明原因 |
| 审批超时（REPL） | 拒绝，写 stderr；turn 继续，模型看到 permission denied |
| mode=permissive/off 但命令被 safety 不可变性或硬性检查拒绝 | 仍然拒绝；模式不能覆盖 safety 配置/审计日志的不可变性 |
| 审计 sink 抛异常 | M0 未接线；接入时默认 fail-closed，需显式配置 |

## 9. 与 guardrails-report 的对齐（2026-12-12）

报告结论来自 [guardrails-report](../reference/guardrails-report.md) 第 4–8 节与附录。下面 7 条是**决定**，不是待办；与报告不一致的地方在 9.3 说明。

### 9.1 七个问题的决定

| # | 问题 | 报告结论 | harness 决定 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | 审批粒度 | 参数级（Claude Code、OpenCode、dsh） | 每次 tool_call 带完整 input 进 policy；路径先解析到工作区绝对路径，bash 先做命令预检；审计记录 target 摘要 | ✅ M0 |
| 2 | 会话级信任 | 一次性 / 同类（命令前缀）/ 会话内三级，默认一次性，记住规则要显示原文 | M0 **只做一次性**；`--yes` 与 `/approve on` 是会话级粗开关，明确标为高风险，不伪装成“同类记忆”；M1 在规则文件上实现三级 scope，并在审批 UI 显示将要记住的规则 | ⚠️ 部分 |
| 3 | 规则格式 | `{version, defaults:{action:ask}, rules:[{id,match,action}]}`；deny > ask > allow；无匹配 ask | M0 硬编码规则集，`ruleId` 命名与报告对齐；M1 加载 `.harness/permissions.json`，采用报告的三元组结构与优先级 | ⚠️ 硬编码 |
| 4 | 审计字段 | 时间、会话、工具、规范化参数、决策、规则 id、理由、审批者；asked/decided 成对 | `permission_asked` + `permission` 成对；含 seq/at/会话文件/tool/callId/risk/target/decision/ruleId/approver/reason/allowed。不存完整 input；target 是摘要 | ✅ M0（参数摘要为折中） |
| 5 | 沙箱后端 | OS 沙箱（Seatbelt/bwrap/Landlock/ACL）→ 容器 → VM；必须上报 full/partial | M0.5 已有 `SandboxBackend` 接口 + `RestrictedDirectBackend`（partial，network none）；硬隔离（bwrap/容器/Job Object）在 Linux/CI 与 M2 落地；请求硬隔离但后端不可用即 deny | ⚠️ 接口已实现，硬隔离 M2 |
| 6 | 审批超时 | 超时按拒绝；无人值守一律拒绝 | headless 无审批人 → deny；REPL 60s 超时 → deny 并写 stderr；`--yes` 显式放行不受超时影响；engine 级超时 M1 下移 | ✅ M0（CLI 层） |
| 7 | 子代理继承 | 默认继承且只能收窄；deny 随会话传播；单独限并发与预算 | M0 无子代理；M4 按此实现：父 policy 是基线，子只能把 allow 降为 ask/deny，不能反向；`--yes` 不自动传给子代理；审计带 parentSessionId | 🚧 M4 |

### 9.2 五层保护模型的映射

| 层 | 报告要求 | harness M0 |
| --- | --- | --- |
| 意图层 | 计划先行、删除清单 | 无 plan；用户直接下指令 |
| 工具契约层 | 能力声明、schema、路径限定 | ✅ `risk`/`capabilities`/`zod`/工作区路径守卫 |
| 执行环境层 | OS 沙箱/容器/VM、只读挂载、断网 | ⚠️ `restricted-direct`（partial）；无 OS 隔离/断网 |
| 数据边界层 | 凭据 deny、出网白名单、日志脱敏 | ⚠️ 凭据读/命令引用 deny；`strict` 网络命令 deny、`standard` ask（命令级，不是内核隔离）；无输出脱敏 |
| 变更发布层 | git/PR/review/回滚 | 不在 harness 内；git 历史改写与 force push 已 deny |

### 9.3 与报告的偏离（取舍）

| 偏离 | 报告建议 | harness M0 | 原因 / 后续 |
| --- | --- | --- | --- |
| 工作区外写入 | ask | **deny** | 工作区是唯一边界，M0 没有 additional roots；更严格但更简单。M2 支持显式 additional roots 后再降为 ask |
| 审计参数 | 规范化后的参数 | target 摘要，不存完整 input | 隐私与日志体积；M2 增加规范化 target + hash |
| 会话级信任 | 三级 | 一次性 + 会话级粗开关 | M0 没有规则存储；M1 做三级，且必须显示记住的规则原文 |
| 出网 | 默认关/域名白名单 | `strict` deny 网络命令、`standard` ask、`permissive`/`off` allow；命令级，不是内核隔离 | M2 增加内核网络隔离/域名白名单；当前文档明确警告 |
| 依赖安装 | ask | high risk → ask（未专门识别） | 结果一致；M1 规则文件用命令前缀显式表达 |
| 规则文件 | 报告示例是 policy.yaml | 硬编码；M1 用 `.harness/permissions.json`，结构相同 | 与现有 JSON 配置一致；`ruleId` 已按报告命名，迁移时不用改日志字段 |
| 审批 UI | 展示路径/命令/影响范围 | 展示工具 + input JSON + risk/reason | 没有 diff/影响分析；M2 |
| 沙箱 | OS 沙箱/容器 | 接口 + 受限直跑（partial） | 硬隔离 M2；M0.5 明确不是安全边界 |

### 9.4 报告“M0 必做 10 条”核对

| # | 要求 | 状态 |
| --- | --- | --- |
| 1 | 所有工具调用走同一策略入口 | ✅ Agent 唯一入口 |
| 2 | 无匹配默认 ask；非交互默认 deny | ⚠️ 工具都声明 risk，不存在“无匹配”；headless 对 ask 默认 deny |
| 3 | 工作区外写入 ask | ⚠️ 实现为 deny（更严格） |
| 4 | 凭据路径 deny | ⚠️ read + bash 命令引用已覆盖；write/glob 尚未覆盖 |
| 5 | 递归删除、mkfs、dd deny | ✅ bash 静态规则 |
| 6 | force push、历史改写 deny | ✅ `-f`/`--force`（保留 `--force-with-lease`）、`reset --hard`、`filter-branch`、`rebase --root` |
| 7 | 出网默认关/白名单 | ⚠️ 命令级策略：`strict` deny、`standard` ask；无内核隔离 |
| 8 | 执行环境层 OS 沙箱/容器 | ⚠️ 接口 + restricted-direct；无 OS 沙箱 |
| 9 | 审批展示路径/命令/影响，超时拒绝 | ⚠️ 展示工具+参数，60s 超时；无影响分析/diff |
| 10 | 决策与审批成对写日志 | ✅ `permission_asked` + `permission` |

## 10. 演进

- **M1**：规则文件（`.harness/permissions.json`）采用报告结构；三级会话信任；engine 级审批超时；凭据 write/glob 覆盖；出网域名白名单。
- **M2**：在既有 `SandboxBackend` 上增加 OS 后端（Linux bwrap/容器、Windows Job Object/ACL、macOS Seatbelt），上报 full/partial；additional roots 的越界写降为 ask；网络命名空间。
- **M3**：工具输出脱敏（API key 正则、高熵字符串）；审批 UI 抽象成事件，支持 Web/IDE；审计 sink fail-closed。
- **M4**：子代理权限继承（只能收窄）、预算、parentSessionId 关联。
