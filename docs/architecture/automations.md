# 自动化（L6）

> 状态：L6 第 2 步——调度器、文件持久化、CLI、常驻 daemon（锁/日志轮转/优雅退出）与 11 条测试。`tick` 既可手动也可由 daemon 驱动。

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

## 6. 常驻 daemon

```bash
harness auto daemon --interval 30s   # 常驻，SIGINT/SIGTERM 优雅退出
harness auto status                  # daemon 是否在跑 + 每条自动化的 next/last/cost/running
```

- **单实例锁**：`.harness/automations.pid` 写 `{ pid, startedAt }`；启动时探活（`process.kill(pid, 0)`），活跃就拒绝并打印现有 pid，进程不存在则接管旧锁。退出（含 SIGINT/SIGTERM）删锁。
- **优雅退出**：收到信号后停止取新 tick，等 `scheduler.whenIdle()`；最多等 30 秒，超时由 CLI 强制 `process.exit(1)`。
- **日志**：`.harness/automations.log`，每次 tick 一行（时间 / scanned / fired / skipped / caughtUp）；异常单独一行带 stack。超过 1MB 轮转，保留 `.log`、`.1`、`.2` 三份。
- **status**：读锁文件并探活，打印 `running / stale pid / not running`，再逐条打印 `nextRunAt`、`lastRunAt`、`running since`。

代价：daemon 是单进程单线程，一个慢 run 会推迟后续 tick（错误隔离靠 try/catch 与线程并发 3）；没有跨机器选主，锁只在同一文件系统内有效。

## 7. 服务化（print-only）

daemon 要有东西在开机时拉起它，但 harness **不替你装系统服务**：

```bash
harness auto install-service                       # 打印当前平台的定义（默认行为）
harness auto install-service --write ./harness.service
harness auto install-service --write ./harness.service --force   # 覆盖已存在的文件
```

- Linux：systemd unit（`Type=simple`、`WorkingDirectory`、`ExecStart="<node>" "<cli>" auto daemon …`、`Restart=on-failure`、`KillSignal=SIGTERM`/`TimeoutStopSec=40` 与 daemon 的优雅停机对齐）。
- macOS：launchd plist（`ProgramArguments`、`WorkingDirectory`、`RunAtLoad`、`KeepAlive.SuccessfulExit=false`、日志路径）。
- Windows：PowerShell 脚本，用 `Register-ScheduledTask` 注册「登录时启动 + 失败重启 3 次」的计划任务，并靠 `-WorkingDirectory` 固定工作目录。
- 其他平台：`HarnessError(code="service_platform_unsupported")`，消息列出支持的三类。
- 默认只打印，`--write <path>` 才落盘；目标已存在且没 `--force` 时退出码 1 并保留原文件（不覆盖别人的配置）。

**为什么不做真正的安装**：写 `/etc/systemd/system`、用户的 `LaunchAgents` 或计划任务都需要提权或改动系统状态，而且一旦装错，用户很难发现它是谁装的、怎么卸。生成一段可审阅的文本，把「装」留给用户（或用户自己的配置管理），代价是多一步复制粘贴——对一个本地优先的工具，这个代价远小于偷偷改系统。

## 8. 边界

- daemon 需手动启动（`auto install-service` 只生成服务定义）；进程死掉后靠服务管理器的重启策略，harness 自己不守护。
- **时区是固定偏移**：没有 IANA 时区与 DST；`09:00+08:00` 在夏令时切换地区会偏移一小时。
- **没有并发上限**：同一 tick 里多个自动化会同时起线程，由 `ThreadRuntime` 的并发 3 排队兜底。
- **没有重试**：一次运行失败只体现在线程的失败 Report 里，自动化本身不重试、不告警。
- **没有 git 门禁接线**：L4 的 `ChangeGate` 与自动化互不知情；需要时由 prompt 自己调用。
- 没有跨机器调度，也没有服务状态查询：`auto status` 读的是 pid 锁，不理解 systemd 的 active/failed。
- unit 里的路径是生成时的绝对路径；移动仓库或换 Node 版本后要重新生成。
- `--write` 不会创建目录以外的任何东西（不会 `systemctl enable`，也不会 `schtasks /Run`）。
