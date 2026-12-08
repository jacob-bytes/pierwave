# 服务器异常检测告警 / Server anomaly alerts

本文说明服务器异常检测的两条规则：**持续高 CPU** 与**连接数暴涨**，包括采样
窗口、阈值、冷却与告警事件名。规则只读 `server_samples`（1 分钟采样），不写
告警历史表，判定结果只通过现有 `alerts::notify` 通道投递。

This document covers the two server anomaly rules — **sustained high CPU** and
**connection spikes** — including sample windows, thresholds, cooldown and the
alert event names. The rules read only `server_samples` (one-minute samples),
never write an alert-history table, and deliver through the existing
`alerts::notify` channel.

## 1. 事件 / Alert events

| 事件名 / Event | `AlertKind` | 默认开启 / Default |
| --- | --- | --- |
| `server_cpu_sustained` | `CpuSustained` | 是 / yes |
| `server_conn_spike` | `ConnSpike` | 是 / yes |

两个事件加入 `alert_events` 白名单，顺序排在已有事件之后（后端
`AlertKind::ALL`、默认串与前端 `ALERT_EVENTS` 三处一致）。设置页可以单独
取消；取消后检测仍然运行，只是 `notify` 不再投递。

迁移 **0081** 只向**已保存且非空**的 `alert_events` 追加这两个事件：

- 显式保存过空列表的实例保持为空（管理员关闭了全部告警）；
- 从未保存过事件列表的实例不写库，读取侧的新默认值已经包含它们；
- 已经存在的同名事件不会重复追加。

English: both events are part of the `alert_events` allow-list and are placed
after the existing events (backend `AlertKind::ALL`, the default string and the
frontend `ALERT_EVENTS` keep the same order). They can be disabled
individually; detection keeps running and `notify` simply drops the alert.
Migration **0081** appends them only to a stored, non-empty `alert_events`
list — an explicitly empty list stays empty, an instance that never saved the
key stays untouched, and duplicates are not appended.

## 2. 持续高 CPU / Sustained high CPU

| 项 / Item | 值 / Value |
| --- | --- |
| 采样窗口 / Window | 最近 **10 个 1 分钟采样**（10 分钟）/ latest 10 one-minute samples |
| 单点阈值 / Per-sample threshold | `cpu_percent >= 90`（含等于 / inclusive） |
| 数据缺失 / Missing data | 任意一个样本为 NULL 或不足 10 个 → 不触发 / any NULL or fewer than 10 samples → no alert |
| 消息内容 / Message | 服务器名、当前 CPU、10 个样本平均 CPU、持续分钟数 / server name, current CPU, 10-sample average, duration in minutes |

判定按时间倒序取最新 10 行；第 11 个更早的样本不影响结果。NULL 是「未知」
（旧 Agent / macOS / 首次采样 / 读取失败），**不能当成 0**，因此会让连续
计数中断。

English: take the latest ten rows newest-first; an eleventh, older row does not
affect the verdict. NULL means "unknown" (old agent, macOS, first sample, read
failure) and is never treated as 0, so it breaks the streak.

## 3. 连接数暴涨 / Connection spike

| 项 / Item | 值 / Value |
| --- | --- |
| 连续样本 / Consecutive samples | 最近 **3 个 1 分钟采样** / latest 3 one-minute samples |
| 基线 / Baseline | 这 3 个样本**之前** 30 分钟的 `AVG(conn_count)` / `AVG(conn_count)` over the 30 minutes before those 3 samples |
| 基线门槛 / Baseline floor | 基线无数据或 `< 10` → 不触发 / missing or `< 10` → no alert |
| 触发阈值 / Threshold | 每个样本 `>= max(50, 基线 × 3)` / every sample `>= max(50, baseline × 3)` |
| 消息内容 / Message | 当前连接、基线均值、当前 / 基线倍数 / current connections, baseline mean, current÷baseline multiple |

基线刻意**不包含**这 3 个暴涨样本，否则 3 个尖峰会把自己算进分母，倍数被
稀释。阈值里的绝对下限 50 避免低基线时 1 → 3 这类微小波动触发告警。
任意一个样本为 NULL 同样不触发。

English: the baseline deliberately excludes the three spike samples, otherwise
the spike would be part of its own denominator. The absolute floor of 50 keeps
tiny fluctuations (1 → 3) from alerting on low baselines. A NULL sample also
prevents the alert.

## 4. 检测范围与调度 / Scope and scheduling

- 只检测当前 `status = 'online'` 的服务器；离线 / 未知状态不检测。离线采样
  可能停在掉线前的最后一帧，拿它判断会把「已经断开」误报成「CPU 持续过高」。
- 后台任务每 **1 分钟**跑一轮，启动后先等 **30 秒**再进入循环，与 1 分钟
  采样错开半个周期（采样先写整分钟的行，检测再读）。
- 单台服务器的采样查询失败只 `warn`，继续检查下一台 / 下一条规则；异常检测
  是旁路，不影响采样、rollup、心跳等其它后台任务。
- 检测不写告警历史表；`alerts::notify` 已有的落库行为保持不变（当前只有
  Telegram / Webhook 投递，没有历史表）。

English: only servers whose current `status = 'online'` are evaluated; offline
or unknown servers are skipped because their samples may still hold the last
frame from before disconnection. The background job runs every **minute** and
waits **30 seconds** after startup, so it is offset by half a sample period from
the one-minute sampler. A failed sample query for one server only logs a warning
and the round continues; anomaly detection is a side path and never blocks other
background tasks. No alert-history table is written.

## 5. 冷却 / Cooldown

- 去重键：`(服务器 id, 事件名)`，即同服务器 + 同类异常。
- 冷却窗口：**30 分钟**。窗口内命中同样条件只提醒一次，不会每分钟刷屏。
- 状态只在主控进程内存里，重启后重置；重启最多让一条告警多发一次，不会漏发。
- 这与投递层的 `alert_cooldown_secs`（默认 600 秒）是**两张独立的表**：
  检测冷却固定 30 分钟，即使管理员把投递冷却调成 0 也不会让异常告警刷屏；
  投递冷却只会在此基础上进一步减少重复。

English: the dedupe key is `(server id, event)` and the window is **30 minutes**.
State lives in process memory and resets on restart; a restart can at most send
one extra alert, never miss one. This is independent of the delivery-level
`alert_cooldown_secs` (default 600 s): detection cooling is always 30 minutes,
so setting the delivery cooldown to 0 still cannot flood anomaly alerts.

## 6. 代码位置 / Where the code lives

| 位置 / Location | 职责 / Responsibility |
| --- | --- |
| `crates/domain/src/server_anomaly.rs` | 阈值常量、纯判定函数、基线窗口 / thresholds, pure rules, baseline window |
| `crates/domain/src/repo.rs` → `server_samples` | 读取最近样本与基线均值 / recent samples and baseline query |
| `crates/domain/src/repo.rs` → `servers::list_online` | 只取在线服务器 / online-only server list |
| `crates/master/src/scheduler.rs` → `run_server_anomaly_round` | 每轮检测、去重、调用 `notify` / round orchestration |
| `crates/master/src/alerts.rs` | 事件名、`alert_events` 解析、30 分钟检测冷却表 / event names, allow-list, detection cooldown |
| `crates/domain/migrations/0081_alert_events_server_anomaly.sql` | 迁移追加两个事件 / append the two events |

## 7. 已知取舍 / Known trade-offs

- 冷却状态不落库：多实例部署时每台主控各自冷却，最坏情况重复发一次；
  当前主控是单实例，按内存表实现更简单。
- 连接基线用**采样表**而不是当前心跳值：采样是 1 分钟粒度，检测与采样
  错开 30 秒，最坏晚 1 分钟发现；换来的是判定函数完全可单测、与采样口径一致。
- 不自动处置（限流 / 重启 / 摘除节点），只发告警：避免把一次误报升级成
  真实的可用性事故。
- 规则不读 `servers` 的瞬时值做 CPU 判定：要求「最近 10 个采样」必须来自
  同一张表，才能保证窗口语义与测试可复现。

English: the cooldown is not persisted (multi-instance deployments cool down
per master; worst case one duplicate alert). The connection baseline reads the
sample table rather than the live heartbeat, so detection can lag by at most
one minute — this keeps the rule pure and consistent with the sampling
pipeline. Nothing is remediated automatically; only alerts are sent, so a false
positive cannot turn into an availability incident. CPU detection reads the
sample table only, so the ten-sample window is reproducible and testable.
