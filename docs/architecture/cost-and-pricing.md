# 成本统计与价格表

> 对应代码：`packages/core/src/cost.ts`、`packages/core/src/pricing.ts`、`packages/core/src/thread/store.ts`、`packages/core/src/session/store.ts`。
> 状态：L6 之后的第一个「可观测」补齐项——Report、线程列表、自动化状态都带成本。

## 1. 数据形状

```ts
interface TokensByKind { input: number; output: number; cached: number }

interface CostInfo {
  tokens: number;          // input + output + cached
  tokensByKind: TokensByKind;
  dollars?: number;        // 缺省 = 不知道，不是 0
}
```

`Report.cost`、`ThreadCost`、`SubagentCost`、`CrewCost`、`AutomationRecord.lastRunCost` 都是这一个形状（`costSchema`）。

为什么 `dollars` 可以缺省而不是填 0：0 会被读成「这次不要钱」，既掩盖真实支出，也让「未配置价格」和「token 为 0」无法区分。缺省在 CLI 里显示 `unknown`，一眼能看出是缺信息。

**兼容**：`costSchema` 用 `z.preprocess` 接受旧日志里的 `{ inputTokens, outputTokens }`，转成 `{ tokens, tokensByKind }`。旧线程/会话日志因此仍能打开，不需要迁移脚本。

## 2. 价格表

价格单位是**美元 / 百万 token**，和网关报价的写法一致，免得人肉换算。

### 内置

同一个模型，网关可能用好几个 id 暴露出来（裸名、带厂商前缀、有时还带版本后缀）。内置表把已知拼写都收进去，值完全相同：

```ts
{
  "deepseek-v4.1-flash":            { input: 0.30, output: 1.20, cached: 0.006 },
  "deepseek-ai/deepseek-v4.1-flash": { input: 0.30, output: 1.20, cached: 0.006 }
}
```

为什么不是「归一化 id 再查表」：id 的差异没有统一规律（前缀、斜杠、后缀都可能出现），猜归一会把两个真的不同的模型搞混；显式列出更安全，代价是新增一个 id 要改一处表。

### 覆盖：`.harness/pricing.json`

```json
{
  "models": {
    "gpt-4o-mini": { "input": 0.15, "output": 0.60, "cached": 0.075 }
  },
  "aliases": {
    "openai/gpt-4o-mini": "gpt-4o-mini",
    "gateway/gpt-4o-mini-2024-07-18": "gpt-4o-mini",
    "vendor/deepseek-flash": "deepseek-v4.1-flash"
  },
  "fallback": { "input": 0, "output": 0, "cached": 0 }
}
```

- `aliases`：把额外 id 指到某个模型 id，价格按目标解析——先查文件的 `models`，再查**内置表**，所以 `vendor/deepseek-flash → deepseek-v4.1-flash` 这类引用不需要重复抄价格。目标不存在时该 alias 被忽略（不产生 0 价）。
- 查表顺序：`models`／别名命中的价格 → `fallback` → `unknown`。

- `models` 里没有的模型 → 若文件给了 `fallback`，用它；否则 `unknown`。
- 文件不存在 → 用内置表（`source: "builtin"`）。
- 文件坏了（JSON 非法、字段不是数字）→ **回落内置表**并在 `PriceTable.warning` 里带原因。为什么失败不抛错：价格是观测信息，不该因为一个手写 JSON 打错就让整轮任务失败；警告会被 CLI 打印出来。

为什么不做自动抓取价格：网关的定价页会变、也不一定公开 API；把价格当配置，用户想改就改，比内置一张很快过期的表更诚实。

## 3. 聚合规则

| 层级 | 来源 | 说明 |
| --- | --- | --- |
| 会话（session） | `assistant_message.usage` + `subagent_report.cost` | 子代理报告里的成本带它自己的整棵子树，父会话只加一次 |
| 线程（thread） | `provider_usage` 事件（`usage` + 可选 `model`） | 混合模型按每条事件的 `model` 定价 |
| 父线程 | 自身 + 所有子孙线程 | `ThreadStore.list()/info()` 的 `cost` 是汇总值，`ownCost` 是它自己 |
| 子代理 | 子会话 `cost()` | `SubagentPool` 用子会话成本填 Report |
| 自动化 | 那次 run 的线程成本 | 存进 `AutomationRecord.lastRunCost`，`auto status` 展示 |

**未知传播**：`addCost` 只有在所有加数都有 `dollars` 时才给出总价。一个已定价的线程加一个未定价的子线程，总价就是 `unknown`——部分相加会给出一个偏小的数字，比不给更危险。

`cached` 记的是 cache read 的 token（`usage.cacheReadTokens`），单价通常是最低的；cache write 目前没有单独计价，算进 `input`。

## 4. 展示

### `harness models` 标价

```text
$ harness models
gateway https://gateway.example/v1
deepseek-ai/deepseek-v4.1-flash  $0.3 in / $1.2 out / $0.006 cached per Mtok
mystery-model  unknown (no price entry; costs show unknown)
(2 models; pass --model <id> to use one)
```

一眼能看出哪个模型会被计费、哪个只会计 token；`pricing.json` 坏掉时警告走 stderr，列表照常打印（价格是观测信息，不该阻断命令）。

```text
$ harness threads
th-20261213-040426-581236  idle     12 tok (in 9 / out 3 / cached 0) · <$0.0001  say hi
th-20261213-040419-62ed96  idle     12 tok (in 9 / out 3 / cached 0) · unknown    say hi --model …
                                                   total  24 tok (in 18 / out 6 / cached 0) · unknown
```

- 只汇总没有父线程的线程：父线程的 `cost` 已经含子线程，直接相加会重复计数。
- `formatDollars`：非零但小于 `$0.0001` 显示 `<$0.0001`，避免把 4 位小数四舍五入成 `$0.0000` 又变相显示成零。
- `harness thread new` 与 `harness crew new` 的 Report 里也打印同格式的一行。
- `harness auto status` 每个自动化带 `cost …`，没跑过显示 `cost (unknown)`。

## 5. 测试

`tests/cost.test.ts`：

- `sums usage into input, output and cached tokens`：两条 `provider_usage` 事件的 token 与美元数；
- `reports unknown, never zero, for a model without a price`：`formatCost` 含 `unknown` 且不含 `$0`；
- `rolls a child thread's cost into its parent`：父 `cost` = 自身 + 子，`ownCost` = 自身；
- `falls back to builtin prices when the pricing file is missing`；
- `prefers .harness/pricing.json and reports a broken file`：文件优先级、`fallback`、坏文件警告；

`tests/pricing.test.ts`（E 项补充）：

- `prices the bare and vendor-prefixed deepseek ids the same way`；
- `applies aliases from .harness/pricing.json`（含指向内置 id 的别名）；
- `shows unknown, not zero, for an unpriced model in models and threads`。
- `counts a subagent report in the parent session cost`；
- `counts cached tokens in the token total`。

`tests/crew.test.ts` 用新形状构造 Report.cost，旧的 `{inputTokens, outputTokens}` 只由兼容测试隐含覆盖。

## 6. 边界

- 价格表按 workspace 读，切换 `--cwd` 会读到不同的 `.harness/pricing.json`；没有全局价格表。
- 不估算美元到小数位以下：token 数来自网关 `usage`，网关不返回 usage 时（部分兼容实现）成本就是 0 token，无从推断。
- 没有预算上限与告警：成本只是记录，不阻断。要做「超过预算就停」，需要在 Agent 循环里读累加值并抛错，那是另一层策略。
- mock provider 的 usage 是按字符数估的，只用于让测试有非零值，不代表真实 token。
