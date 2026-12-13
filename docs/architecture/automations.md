# 自动化（L6）

> 状态：L6 第 1 步——调度器、文件持久化、CLI（`harness auto`）与 6 条测试已实现。没有常驻后台进程：`tick` 由调用方驱动（CLI 手动、未来由 cron/事件循环驱动）。

## 0. 结论

自动化只回答一个问题：**这个 prompt 下一次什么时候该跑，跑过没有**。

- 两种调度：`interval`（每 N 分钟）与 `daily`（HH:MM + 固定时区偏移）。
- 状态落盘 `.harness/automations.json`，事件落盘 `.harness/automations.events.jsonl`。
- 到期由 `tick(now)` 发现；跑之前先记 `runningSince`，所以同一自动化不会重叠。
- 离线跨过多个触发点时只补跑一次，并写 `automation_caught_up`（含 `missed`），不连环补跑。

## 1. 调度语义

| 形态 | 输入 | 语义 |
| --- | --- | --- |
| 间隔 | `--every 30m` / `2h` / `90` | 从 `nextRunAt` 起每 N 分钟一个点；不跟随日历 |
| 每日 | `--daily 09:00+08:00` | 每天本地 09:00（固定偏移 +480 分钟）一个点 |

`nextRunAt(spec, from)` 永远返回**严格晚于** `from` 的下一个点；`dueSlots(spec, next, now)` 返回从 `next` 到 `now`（含）一共错过了几个点。

为什么不用 cron 库：只需要两种形态，cron 表达式带来的解析与边界（DST、步进、`L`/`W`）都是负担；固定偏移 + 每日一个点足够覆盖「每天跑一次」与「每 N 分钟跑一次」。代价是：没有 DST 处理（偏移是常量），没有「每月 1 号」这类日历规则——需要时再加。

## 2. 持久化

`.harness/automations.json`：

```json
{
  "automations": [
    {
      "id": "auto-1a2b3c4d",
      "prompt": "summarize the repo",
      "spec": { "kind": "interval", "minutes": 30 },
      "enabled": true,
      "lastRunAt": "2026-12-13T00:00:00.000Z",
      "nextRunAt": "2026-12-13T00:30:00.000Z",
      "runningSince": "2026-12-13T00:00:00.000Z"
    }
  ]
}
```

- `runningSince` 存在即代表「上一次还没跑完」；跑完清空并重新落盘。
- `nextRunAt` 是唯一调度事实；**重启不重算**，直接读文件，所以进程重启不会把节奏重置。
- 事件独立 JSONL，只追加：`automation_fired` / `automation_skipped` / `automation_caught_up`。

## 3. tick 与重叠

```ts
const result = scheduler.tick(now);   // 同步发现，异步派发
await scheduler.whenIdle();           // 等本次派发的线程跑完
```

对每个 `enabled` 且 `nextRunAt <= now` 的自动化：

1. `runningSince` 非空 → 写 `automation_skipped`（reason 写明「still running since …」），把 `nextRunAt` 推到下一个点，跳过。
2. 计算错过的点数；`missed > 1` 先写 `automation_caught_up { missed }`。
3. 写 `automation_fired`，设置 `lastRunAt` / `runningSince`，推进 `nextRunAt`，异步起线程跑 prompt。
4. 线程结束（成功或失败）清 `runningSince` 并落盘。

为什么「跳过」而不是排队：自动化的价值是周期性地看一眼，积压的旧触发点没有意义；排 N 个迟到的任务只会互相踩工作区。代价是一次触发被跳过，要等下一个周期；skip 事件保证这件事在日志里可见。

## 4. 停机补偿

离线 90 分钟、间隔 30 分钟：`nextRunAt` 停在 3 个点之前，`dueSlots` 得到 `missed = 3`。恢复后 `tick` 只跑 **1 次**，写 `automation_caught_up { missed: 3 }` + `automation_fired`，然后把 `nextRunAt` 推到现在之后。

为什么只补一次：补跑 N 次会把同一份 prompt 连发 N 遍，工作区与成本都不可控；漏掉的次数写进事件，人能看到「这三次里只补了一次」。代价是丢掉了中间几次的观测点，这是有意的取舍。

## 5. CLI

```bash
harness auto add "summarize the repo" --every 30m
harness auto add "daily digest" --daily 09:00+08:00
harness auto list
harness auto pause <id>
harness auto resume <id>
harness auto remove <id>
harness auto tick        # 手动推一次，测试与排错用
```

`auto tick` 打印 `fired / skipped / caught up` 数量与最近 10 条事件。prompt 通过 `ThreadRuntime` 建独立线程、独立工作区执行；没有 API key 时回退 mock provider。

## 6. 边界与下一步

- **没有常驻调度进程**：`tick` 必须有人调（cron、编辑器插件或未来的 daemon）；不调用就不会触发，也不会自己写 skip。
- **时区是固定偏移**：没有 IANA 时区与 DST；`09:00+08:00` 在夏令时切换地区会偏移一小时。
- **没有并发上限**：同一 tick 里多个自动化会同时起线程，由 `ThreadRuntime` 的并发 3 排队兜底。
- **没有重试**：一次运行失败只体现在线程的失败 Report 里，自动化本身不重试、不告警。
- **没有 git 门禁接线**：L4 的 `ChangeGate` 与自动化互不知情；需要时由 prompt 自己调用。
