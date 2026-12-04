# 会员端限速 / 节点状态 / 按节点用量

**中文**：`/me` 与 `/me/subscription` 的验收截图（1440 / 390 × 暗 / 亮）。

- `plan-limited-*`：主套餐限速 2048 kbps，第一格脚注
  「剩余 51% · 限速 2 Mbps」；
- `plan-unlimited-null-*` / `plan-unlimited-zero-*`：`speed_limit_kbps` 为
  null / 0，第一格脚注「剩余 51% · 不限速」；
- `nodes-status-*`：6 枚磁贴分别覆盖在线 / 离线 / 无数据（延迟与 24h 可用率
  显示 `—`），可见延迟 / 可用率带 `24h` 限定；卡头汇总
  「在线 4 / 6 · 在线节点 24h 平均 48 ms」；
- `node-usage-*`：近 7 天 Top 5，名称 + 用量 + 占比条，已删除节点标「已删除」；
- `overview-*` / `subscription-*`：整页（含 390 单列）；
- `en-overview-390-dark.png` / `en-overview-390-dark-unlimited.png` /
  `en-nodes-390-dark.png`：英文 390 冒烟，`Unlimited` 与
  `Speed limit 2 Mbps` 两种状态都验。

断言（`report.json`）：限速三态文案与 `data-limited`；三处脚注
（剩余 % / 日均倍数 / 7 天累计）共用同一条行轨道、top 差 ≤1px；限速在其
第一格脚注内（`me-plan-stat-foot`），不再是统计区后的独立块；到期行仍
在卡内且 390 不被挤压；卡高不超过旧版（1440 ≤244px、390 ≤359px）；节点
状态 6 枚磁贴的文案、`data-tone`、`data-has-data` 与状态点 aria-label；
Top 5 数量、顺序、已删除标记与占比条宽度；所有场景无横向溢出、无 console
错误。共 221 项检查，结果见 `report.json`。

**English**: Acceptance screenshots for the member speed-limit, per-node
status and per-node usage surfaces at 1440 / 390 in dark and light themes.
The first stat footnote now reads "51% left · Speed limit 2 Mbps" (or
"51% left · Unlimited"); all three footnotes share one subgrid row track.
Checks cover the three speed-limit states, the aligned footnotes, the status
row on every tile (online / offline / no data with `—`, values carrying a
24h qualifier), the header summary (48 ms, online sampled nodes only),
the Top 5 usage strip with its share bars and "Deleted" marker, card height
not increasing, and the absence of horizontal overflow or console errors.
The three `en-*-390-dark*.png` shots repeat the 390 smoke in English.
221 checks in total; see `report.json` for results.
