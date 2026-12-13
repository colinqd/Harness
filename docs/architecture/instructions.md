# 指令与记忆分层（L5）

> 状态：L5 第 2 步——加载器已接 Agent 主循环（`instruction_loaded` 事件）与 `harness instructions` 子命令。没有 hooks、没有远程来源、没有热加载。

## 0. 结论

模型只看得到「被注入的文本」。所以指令系统只回答三个问题：

1. **哪些来源**参与（会话、记忆、就近 AGENTS.md、项目根、全局、内置默认、作用域规则、技能索引）。
2. **冲突时谁赢**（高优先级覆盖低优先级，注入时逐层标注来源）。
3. **放不下怎么办**（超预算按优先级从低到高整层丢弃，并在文本里明示哪一层没加载）。

三个问题都有确定答案，排错时才能只看一段上下文就知道「这条规则为什么没生效」。

## 1. 为什么分层

没有分层的常见做法是把所有能找到的说明文件拼成一段。三个后果：来源不可见（改错了不知道改哪个文件）、顺序不可控（谁覆盖谁靠文件系统顺序）、预算不可控（一个目录下塞 20 个 md 就把上下文吃光）。

分层的代价是多一次文件扫描和一次排序，但换来的是可解释的注入结果。

## 2. 来源与优先级

| 来源 | 优先级 | 位置 | 说明 |
| --- | --- | --- | --- |
| 会话内显式指令 | 100 | `sessionInstructions` | 本次会话里用户/上层直接给的约束 |
| 记忆条目 | 90 | `.harness/memory/entries.jsonl` | 跨会话长期偏好；按预算注入最近 N 条，见 [memory](memory.md) |
| 子目录 AGENTS.md | 80 + 目录深度 | `<workspace>/<sub>/AGENTS.md` | 越近的文件优先级越高 |
| 作用域规则 | 78 | `.harness/rules/*.md` | frontmatter 里 `paths:` 命中时才注入 |
| 项目根 AGENTS.md | 70 | `<workspace>/AGENTS.md` | 整个仓库的约定 |
| 全局 AGENTS.md | 60 | `~/.harness/AGENTS.md`（可覆盖） | 跨项目偏好 |
| 内置默认 | 10 | 代码常量 | 兜底安全与规范 |

为什么会话指令最高：它是本次任务的特例，和具体代码无关；特例必须能压过仓库的通用规则。

为什么作用域规则排在「子目录 AGENTS.md」之下、「项目根 AGENTS.md」之上：作用域规则是项目级文件（放在 `.harness/rules/`），但它按路径声明适用范围，比根文件更具体；而子目录 AGENTS.md 是物理上离代码最近的文件，人改它时预期它赢。

冲突处理是「叠加 + 顺序」而不是「替换」：高优先级层排在前面，模型按顺序读；真正的语义覆盖交给模型。代码里不做文本合并——合并规则文件会制造第三种事实，排错更难。

## 3. 作用域

- **就近 AGENTS.md**：给定 `targetPath`（workspace 相对路径），从该文件所在目录向上走到 workspace 根，收集沿途每个 `AGENTS.md`；根目录那个按「项目根」计算，不重复。
- **glob 规则**：扫描 `.harness/rules/*.md`，读 frontmatter 的 `paths:`（支持内联数组 `paths: ["src/api/**"]` 与块列表 `paths:\n  - src/api/**`），只有当前 `targetPath` 命中其中任意一条才注入。没有 `targetPath` 时不注入作用域规则——不知道要去哪，就不猜。
- 通配符只支持 `*`（不跨 `/`）、`**`（跨 `/`）、`?`（单字符），路径按 `/` 归一化。不引入 glob 依赖。

## 4. 预算与截断

- 默认预算 **2000 tokens**，可配；token 估算复用 `estimateTextTokens`（CJK 每字 1 token，其他字符约 3.5 字符/token）。
- 按优先级从高到低装填；装不下的层**整层丢弃**，不截半句。
- 渲染文本里固定写「已截断」段落，逐条注明 `not loaded: <来源> (<tokens> tokens, over budget); source=<source>`，同时顶部写 `budget X tokens, used Y tokens`。
- 注入总 token 只统计层内容，不统计标题行与截断说明（它们很小，且统计它们会引入「元信息挤压内容」的怪循环）。

为什么整层丢弃而不是截断到剩余预算：半句规则比没有规则更危险（「除非……否则」丢了后半句就变成相反的意思）。代价是可能浪费剩余预算——低优先级层整层放不下，但预算还剩几十个 token；这是有意的保守。

## 5. 技能索引

扫 `skills/<name>/SKILL.md`（可配目录），只注入 `name` + `description`，正文不注入；`loadSkill(workspace, name)` 按需返回全文。frontmatter 缺 `name` 时用目录名，缺 `description` 时用正文第一段。

理由和 Capy 一致：技能正文可能很长（几百到几千 token），先注入索引让模型自己判断「这次要不要读」，比每个技能都塞进上下文便宜得多；索引很小，可以全量常驻。代价：技能能不能被发现取决于 description 写得好不好；而且「该读技能的时候没读」只能靠提示词约束，加载器管不了。多一次读取 IO，可接受。

## 6. 注入长什么样

```text
# Instructions (harness)

budget 2000 tokens, used 143 tokens

## session instructions

session rule: answer in Chinese

## directory src/api/AGENTS.md

api rule: validate every input

## rule .harness/rules/api.md

api rule body: never log tokens

## project AGENTS.md

project rule: run tests before commit

## global ~/.harness/AGENTS.md

global rule: prefer pnpm

## built-in default

Follow the repository's existing conventions before inventing new ones.
...

## skills index (load on demand)

- deploy: Ship the service and verify the health endpoint (workspace · .harness/skills/deploy/SKILL.md)
- api: Add an endpoint the house way 【相关: src/api/**】 (repo · skills/api/SKILL.md)
```

技能索引来自 `packages/core/src/skills/`（三层发现、frontmatter 与 `when` 标注），详见 [skills](skills.md)；这里只放 name + description + 来源，正文按需读取。

每层都有 `##` 标题写明来源，模型和人都能对上号；截断时多一个 `## truncated` 段落。

## 7. 接入点

指令默认开启：`Agent` 每轮都会加载（调用方给 `{ enabled: false }` 才关）。此前 CLI 没传 `instructions` 参数，导致 `AGENTS.md` 与记忆在真实运行里静默失效，现已修正。

- **Agent 主循环**：`AgentOptions.instructions` 传 `{ targetPath?, globalPath?, sessionInstructions?, budgetTokens?, skillsDir? }`；`targetPath` 可以是字符串或返回字符串的函数（工具改完文件后可换目标）。每次 `runTurn` 开始时重新加载（不缓存），指令段拼在 `systemPrompt` 之后、context note 之前，因此同一 turn 内每个 provider 调用都看得到。
- **事件**：每次 turn 写一条 `instruction_loaded`，字段只有 `sources`（层标签）、`skipped`（被丢弃的层标签）、`tokens`、`budgetTokens`、`truncated`；正文不进日志，避免事件日志变成第二份规则副本。
- **CLI**：`harness instructions [--cwd <dir>] [--budget <n>] [<path>]` 打印每层来源、优先级、token 数、截断列表与技能索引，用于回答“这条规则为什么没生效”。

## 8. 边界与下一步

- `targetPath` 由调用方决定（Agent 选项或模型上下文），加载器不猜“当前在改哪个文件”。
- 没有热加载/缓存，每次 turn 重新读盘；文件量小，先不优化。
- 会话指令一旦很长会挤掉所有仓库规则（优先级最高），需要在调用侧约束长度。
- **没有 hooks / 远程指令**：L6 再说。
- 已知取舍：会话指令一旦很长会挤掉所有仓库规则（优先级最高）；这是设计意图，但需要在调用侧约束会话指令的长度。
