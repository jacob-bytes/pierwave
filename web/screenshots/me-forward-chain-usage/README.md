# 近 7 天用量卡：端口转发 + 转发链 / Forward + chain usage card

**中文**：`/me/forwards` 的「近 7 天用量」卡。卡头两段汇总（转发 / 转发链）与
双线折线图都使用 `weighted`（计费口径）：普通转发 `--primary`、转发链
`--warning`；x 轴 7 个业务日，悬停 tooltip 同时给出两条线的值。明细表仍只列
普通转发——链没有 `by_chain`，不伪造逐链明细。

- `usage-{1440,390}-{dark,light}.png`：滚动到用量卡的页面截图（保留上下文）；
  `card-usage-*.png`：卡片近景；
- `tooltip-*.png` / `tooltip-only-*.png`：悬停 2026-11-28，tooltip 显示
  转发 256 MB · 转发链 48 MB；
- `chain-only-*.png`：只有链有数据——普通转发线贴底为 0，链线正常起伏；
- `empty-*.png`：空数据两条线都不画，只留空态；
- `usage-390-light-en.png` / `card-usage-390-light-en.png`：390 英文。

**English**: The "Usage · last 7 days" card on `/me/forwards`. The two header
figures (forwards / chains) and both lines use the billed (`weighted`) figure:
forwards in `--primary`, chains in `--warning`. Seven business-day x labels and
a hover tooltip list both values. The detail table still lists port forwards
only — chains have no `by_chain` breakdown and none is invented.

Readings: forward 1.44 GB, chain 328 MB (0.32 GB, auto-scaled by the shared
byte formatter). Checks in `report.json`: two paths, distinct primary/warning
strokes, legend, 7 date labels, header figures, tooltip date + two values,
chain-only flat zero forward line, empty state with no paths, no horizontal
overflow at 1440 / 390, and no console errors.

Generated: 2026-12-03T13:55:21.521Z
Checks: 113/113 passed
