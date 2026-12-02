# 概览：资源概览卡（方案 2）

**中文**：`/me` 概览页「近 7 天用量 + 资源概览」两栏布局与数据验收截图。

- `overview-{1440,390}-{dark,light}.png`：整页（1440 两栏 / 390 单列）；
- `pair-1440-{dark,light}.png`：两栏行特写（左卡约占一半、底边对齐）；
- `resources-card-{1440,390}-{dark,light}.png`：资源概览卡（节点 / 可转发服务器 / 转发链模板）；
- `empty-overview-{1440,390}-{dark,light}.png` / `empty-pair-1440-{dark,light}.png` /
  `empty-resources-card-{1440,390}-{dark,light}.png`：三块空态；
- `fallback-1440-dark.png`：旧后端缺 `summary.forward_servers` 时回落到
  `/me/forwards` 的 `available_servers`。

断言（`report.json`）：1440 下两张卡同一行、底边差 ≤1px，左卡宽度占
两栏行 45%–55%；390 单列，资源卡在流量卡下方且同宽；登录设备保持整宽在
两卡下方；节点数 / 协议 chips（VLESS 3、TROJAN 2、VMESS 1）/ 可转发服务器
（4 台、已授权、3 个名字 + +1）/ 转发链模板（3 个、3 个名字、额度 5）都与
mock 接口一致；卡片不出现「在线 / 离线」；空态分别为「— + 暂无可用节点」、
「未授权」、「未绑定」；所有场景无横向溢出、无 console 错误。

**English**: Acceptance screenshots for the overview "Last 7 days usage +
Resource overview" two-column layout.

- `overview-{1440,390}-{dark,light}.png`: full page (two columns at 1440,
  stacked at 390);
- `pair-1440-{dark,light}.png`: close-up of the two-column row;
- `resources-card-{1440,390}-{dark,light}.png`: the resource card (nodes /
  forward servers / chain templates);
- `empty-*`: all three empty states;
- `fallback-1440-dark.png`: old backends without `summary.forward_servers`
  fall back to `/me/forwards`.

Checks in `report.json`: at 1440 both cards share a row with bottoms within
1px and the left card covers 45%–55% of the row; at 390 the resource card
stacks below the traffic card at the same width; login devices stay full-width
below the pair; node count, protocol chips, forward servers and chain templates
match the mocked API; no online/offline state is shown; empty states are
"— / No nodes available", "Not authorized" and "Not bound"; no scenario
overflows horizontally or logs a console error.

Generated: 2026-12-02T15:16:52.403Z
Checks: 98/98 passed
