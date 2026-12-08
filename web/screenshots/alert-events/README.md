# 告警事件新增两项：设置页验收截图

**中文**：设置 → 通知 →「事件」列表从 9 项扩到 11 项，新增
`server_cpu_sustained`（CPU 持续高）与 `server_conn_spike`（连接暴涨），
顺序与后端契约一致并排在现有事件之后，两项默认开启。旧的逗号分隔
`alert_events` 数据解析、序列化与去抖字段保持不变：旧四事件列表只会勾选
原来的四项，不会把新事件悄悄打开。

- `alert-events-1440-{dark,light}.png`：1440 下默认值，两个新事件默认勾选；
- `alert-events-390-{dark,light}.png`：390 单列，11 项完整可见；
- `alert-events-1440-dark-en.png`：英文标签与说明；
- `alert-events-legacy-390-light.png`：旧四事件数据解析，新事件保持未勾选；
- `alert-events-new-switches-{1440-dark,390-light}.png`：两个新事件单独开关。

`report.json` 断言：事件数恰为 11 且新事件在末尾；缺省 `alert_events`
时默认包含两项新事件、升级失败仍默认关闭；旧四事件列表原样解析且新事件
不被打开；点击两个新事件开关后 aria-checked 变化、保存栏置脏；保存
PATCH 的 `alert_events` 为 `server_cpu_sustained,server_conn_spike`；
1440 / 390 无横向溢出、无 page / console 错误。

**English**: Settings → Notifications → "Events" grows from 9 to 11 entries.
The new `server_cpu_sustained` (sustained high CPU) and `server_conn_spike`
(connection spike) events follow the backend contract order, are appended after
the existing events, and default on. Legacy comma-separated `alert_events`
parsing, serialization and the cooldown field are unchanged: a legacy four-event
list still selects only those four and never silently enables the new events.

- `alert-events-1440-{dark,light}.png`: defaults at 1440, both new events on;
- `alert-events-390-{dark,light}.png`: 390 single column, all 11 entries visible;
- `alert-events-1440-dark-en.png`: English labels and descriptions;
- `alert-events-legacy-390-light.png`: legacy four-event data, new events off;
- `alert-events-new-switches-{1440-dark,390-light}.png`: the two new switches.

Checks in `report.json`: exactly 11 events with the new ones last; with a
missing `alert_events` both new events default on while upgrade failure stays
off; a legacy four-event list parses unchanged and does not enable the new
events; toggling the two new switches updates aria-checked and dirties the save
bar; the save PATCH serializes `alert_events` as
`server_cpu_sustained,server_conn_spike`; no horizontal overflow and no page or
console errors at 1440 / 390.

Generated: 2026-12-08T17:18:17.013Z
Checks: 92/92 passed
