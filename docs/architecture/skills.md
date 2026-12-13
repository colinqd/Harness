# 技能（skills）：三层发现、frontmatter 契约与按需读取

一句话：`SKILL.md` 是可复用的工作流，harness 只把它的 **name + description** 注入指令层，正文按需读；同名技能按「仓库 `.harness/` → 仓库 `skills/` → `~/.harness/`」的优先级覆盖，解析失败的文件单独报 `skill_invalid`，不牵连其他技能。

## 1. 发现路径与优先级

| 优先级 | 路径 | `source` |
| --- | --- | --- |
| 1（最高） | `<workspace>/.harness/skills/<name>/SKILL.md` | `workspace` |
| 2 | `<workspace>/skills/<name>/SKILL.md` | `repo` |
| 3 | `~/.harness/skills/<name>/SKILL.md` | `global` |

- 同名时高优先级胜出，低优先级的那份**完全不进索引**（`list` 里只出现一次，并标注 `source`）。这样仓库可以订正一条共享技能，而不用删掉全局那份。
- 目录名不必等于 `name`：`name` 以 frontmatter 为准，目录名只在没有 frontmatter 名时作兜底（但缺 `name` 本身是错误，见下）。
- 只扫一层：`<root>/<name>/SKILL.md`，不做递归、不扫 `*.md`（一个目录只认 `SKILL.md`，避免 README 之类被当技能）。
- `skillsDir` 选项（库 API / `AgentInstructionOptions.skillsDir`）给了就**只**扫那一个根，作为覆盖入口；`home` 选项覆盖 `~`，测试用它保证不读开发机上真实的 `~/.harness`。

## 2. frontmatter 契约

```markdown
---
name: deploy
description: Ship the service and verify /health
when: ["src/api/**", "deploy/**"]
allowed-tools: [read, bash]
---

# deploy

1. pnpm build
2. run the smoke script
```

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| `name` | ✅ | 索引里的名字，`show <name>` 用它 |
| `description` | ✅ | 唯一会被注入的内容。写「什么时候用它、做什么」，不要写步骤 |
| `when` | 可选 | 一个 glob 或列表；命中当前 `targetPath` 时在索引里标 `【相关】` |
| `allowed-tools` | 可选 | 该技能声明需要的工具。**目前只是声明**：没有强制，工具权限仍由 `safety.mode` + `.harness/permissions.json` 决定 |

支持 `[a, b]` 行内列表、`- a` 多行列表与裸字符串；值两侧的引号会被去掉。未知字段忽略（向前兼容），已知字段写了空值算缺失。

**解析失败 = 报错，但不是致命错误**：文件进 `invalid` 列表，原因写清楚（`missing frontmatter: the file must start with ---`、`missing description` 等），`code` 固定 `skill_invalid`，路径相对 workspace 打印。其余技能照常加载、照常注入。理由：静默跳过写错的技能，用户会以为它生效了（与 hooks 的取舍一致）；但一个坏文件不该让整个工作区不可用（与 hooks 不同——hook 会拦截执行，技能只是文本）。

`loadSkill(workspace, name)` 命中坏文件时抛 `HarnessError`（`code: "skill_invalid"`），`harness skills show <name>` 于是以退出码 1 打印原因与文件路径。

## 3. 注入

指令层只注入索引，不注入正文：

```text
## skills index (load on demand)

- deploy: Ship the service and verify /health (workspace · .harness/skills/deploy/SKILL.md)
- api: Add an endpoint the house way 【相关: src/api/**】 (repo · skills/api/SKILL.md)
```

- 只有 `name`、`description`、来源与路径；正文永远不进 system prompt（否则几十个技能会把预算吃干）。
- `when` 命中当前 `targetPath`（`AgentInstructionOptions.targetPath` / `harness instructions <path>` / `harness skills list --path`）时，该条加 `【相关: <命中的 glob>】`，并在 `--json` 里是 `relevant: true`。这是**提示**，不是过滤器：不相关的不隐藏，避免模型因为一条没写对的 glob 而看不见技能。
- 解析失败的文件在指令层末尾的 `## skill problems` 段里列一行，同样只给路径与原因。

## 4. CLI

```bash
harness skills list                      # 名字、来源、when、描述；末尾列 invalid
harness skills list --path src/api/users.ts   # 命中 when 的标 【相关】
harness skills list --json               # { skills: [...], invalid: [{ path, reason, code }] }
harness skills show deploy               # 打印正文（frontmatter 之后的部分）
harness skills show deploy --json        # { name, description, source, path, when?, allowedTools?, relevant, body }
```

退出码沿用 CLI 契约：`list` 恒为 `0`（有问题也只在输出里说），`show` 找不到或文件坏了是 `1`，参数错是 `2`。`--json` 失败时 stdout 为空、错误只在 stderr。

## 5. 测试

`tests/skills.test.ts`（6 条，全离线）：

1. 三层优先级：同名 `deploy` 在三个根里都存在时取 `.harness/skills` 那份，`source` 正确，`release`/`shared` 分别来自 `repo`/`global`，`loadSkill` 拿到的是胜出那份的正文；
2. 缺 `description` → `invalid` 带路径与原因，`loadSkill` 抛 `skill_invalid`；
3. 索引注入只含 `name` + `description`，正文（`STEP-ONE-SECRET-BODY`）不出现；
4. `when` 命中 `src/api/users.ts` → `relevant: true` + `【相关` 出现在文本里；不命中则没有；
5. `harness skills show deploy` 输出正文、不输出 frontmatter；`list` 显示来源；
6. 一个坏文件不牵连其他技能：`discoverSkills` 仍有 `good`，`invalid` 一条；`--json` 里 `code` 是 `skill_invalid`；`show nope` 退出码 1 并提示 `unknown skill`。

## 6. 未做

- 没有安装/更新通道（不会从市场或远程仓库拉技能），只认本地文件。
- `allowed-tools` 不强制，也没有「技能激活后缩小可用工具集」的行为。
- `when` 不做语义匹配，只有 glob；不相关技能不隐藏（见 §3）。
- 没有技能版本、依赖或执行（技能是文本，不是脚本；要执行就用 hook 或工具）。
