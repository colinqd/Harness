# 记忆条目化（memory）

> 对应代码：`packages/core/src/memory/`、`packages/cli/src/memory.ts`、`packages/core/src/instructions/loader.ts`。
> 状态：L5 之后补齐「跨会话长期记忆」的第一个可用版本——条目化 + 注入 + 增删查，**没有**向量检索、没有自动写入。

## 1. 数据形状

` .harness/memory/entries.jsonl`，一行一条：

```json
{"id":"mem-5c20602f","text":"always answer in Chinese","tags":["style"],"createdAt":"2026-12-13T04:48:14.512Z","source":"cli"}
```

| 字段 | 说明 |
| --- | --- |
| `id` | `mem-<8 hex>`，注入时随条目一起给模型，便于让它引用「按 mem-xxxx 那条来」 |
| `text` | 一条可执行的偏好或事实，一句话 |
| `tags` | 小写去重的自由标签，用于过滤 |
| `createdAt` | ISO 时间；注入按它倒序 |
| `source` | 谁写的：`cli` / `run` / 以后接自动化时的来源 |

为什么是 JSONL 而不是一个 Markdown 文件：条目要能被单独 `forget`、要能算条数、要能跳过坏行。整文件 Markdown 做不到这三点，而它正是现在全局 `~/.harness/AGENTS.md` 的问题。

## 2. CLI

```bash
harness memory add "prefer pnpm 10.18.3" --tag tooling
# mem-a8f3e580  #tooling
harness memory list --tag style
# - [mem-5c20602f 2026-12-13] always answer in Chinese #style
# - [mem-59b0fe34 2026-12-13] no trailing punctuation in reports #style
# (2 entries in …/.harness/memory/entries.jsonl)
harness memory search pnpm
# - [mem-a8f3e580 2026-12-13] prefer pnpm 10.18.3 #tooling
# (1 match)
harness memory forget mem-a8f3e580
# forgot mem-a8f3e580
```

- `add` 是 append；`forget` 需要重写文件（临时文件 + rename），因此它是唯一会重写整个 JSONL 的操作。
- `search` 是**子串**匹配（text 与 tag，忽略大小写）。没有向量、没有分词、没有排序打分——命中就是命中，结果按时间正序输出，方便人读。

## 3. 注入

记忆是独立一层，优先级 **90**：低于会话指令（100），高于目录/规则/项目 `AGENTS.md`（80/78/70）：

```
## memory (3 entries)
memory entries (newest first; 152/400 tokens)
- [mem-a8f3e580 2026-12-13] prefer pnpm 10.18.3 #tooling
- [mem-5c20602f 2026-12-13] always answer in Chinese #style
- [mem-59b0fe34 2026-12-13] no trailing punctuation in reports #style
```

- 预算默认 400 token（`DEFAULT_MEMORY_BUDGET`，可被 `Agent` 的 `instructions.memory.budgetTokens` 覆盖）；超了就从**最旧**的开始丢，并在块尾写 `(已省略 N 条更早的条目 / N older entries omitted)`。丢旧的而不是新的：最近的偏好更可能仍然成立。
- 每条带 `id` 与日期，模型引用时能给出可核对的锚点；日志里也能反查到条目。
- 注入发生在 `Agent` 每一轮；`instruction_loaded` 事件记录 `sources`（含 `memory (N entries)`）与 token 数，所以「这轮到底看没看到记忆」可查。
- **指令默认开启**：`Agent` 不再要求调用方传 `instructions: {}` 才注入（`enabled: false` 才关）。此前 CLI 从未传这个参数，导致 `AGENTS.md` 与记忆在真实运行里根本没生效——这是个静默缺陷，2 条 memory 测试之外，本轮顺手修掉。

## 4. 为什么先不做向量检索

- 记忆条目数量级是几十到几百，子串匹配 + 时间倒序在这个规模上够用，且行为可解释（用户能预期「search 到就是有」）。
- 向量检索需要 embedding 提供方、索引文件、维度版本管理；在没有真实数据前做，只是增加失败面。
- 触发时机也没解决：现在注入的是「最近 N 条」，不是「与本轮相关」。等真实使用暴露出「记忆太多、最近的不相关」时再做，那时才知道该按什么排序。

## 5. 测试（`tests/memory.test.ts`，5 条）

- `adds, lists, searches and forgets entries`：增/列/搜/删 + CLI 输出；
- `filters by tag`：`byTag` 与 `list --tag` 一致；
- `injects memory below session instructions and above project AGENTS.md`：层顺序与内容；
- `truncates to the budget and annotates how many entries were dropped`：按新→旧截断、`已省略 N 条`、极小程序预算下退化为 0 条；
- `skips corrupt lines instead of failing`：手写坏 JSONL（半截 JSON、缺字段）被跳过，后续 `add` 仍可用。

## 6. 边界

- 没有自动写入：模型不会「记住」什么，只有人或 future 的流程调用 `memory add`。
- 没有作用域：一份记忆对整个工作区生效，没有 per-thread / per-agent 的隔离；多项目共享一个 `$HOME` 时不会串（记忆存 workspace 内），但同一个仓库的父子线程共用。
- 没有去重与过期：同一句话加两次就是两条；旧偏好不会被自动淘汰，只能人 `forget` 或让它在预算截断里被挤出去。
- 注入按时间，不按相关性；`query`/`tags` 过滤是给调用方的接口，默认注入不带过滤。
