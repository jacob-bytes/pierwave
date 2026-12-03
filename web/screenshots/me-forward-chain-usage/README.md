# 近 7 天用量卡：端口转发 + 转发链 / Forward + chain usage card

**中文**：`/me/forwards` 的「近 7 天用量」卡。卡头两段汇总（转发 / 转发链）与
双线折线图都使用 `weighted`（计费口径）：普通转发 `--primary`、转发链
`--warning`；左侧 y 轴按两条线的最大日用量取 3–4 档（含 0，1024 进位），
每档一条极淡虚线网格，0 档是基线不画；x 轴 7 个业务日，悬停 tooltip 同时给出
两条线的值。明细表仍只列普通转发——链没有 `by_chain`，不伪造逐链明细。

- `usage-{1440,390}-{dark,light}.png`：有数据（转发峰值 256 MB），y 轴 0 / 100 /
  200 / 300 MB；页面截图保留上下文，`card-usage-*.png` 为卡片近景；
- `tooltip-*.png` / `tooltip-only-*.png`：悬停 2026-11-28，tooltip 显示
  转发 256 MB · 转发链 48 MB；
- `forward-only-*.png`：链为 0——转发线正常起伏，链线贴底为 0，y 轴仍按
  转发峰值取 0 / 100 / 200 / 300 MB；
- `chain-only-*.png`：只有链有数据——普通转发线贴底为 0，y 轴按链峰值取
  0 / 25 / 50 / 75 MB；
- `zero-*.png`：两条线都为 0 但仍有明细——只留 0 一档刻度、0 条网格，
  两条线都贴底，不折叠成空态；
- `empty-*.png`：空数据两条线都不画，左下角保留 0 一档刻度 + 空态；
- `usage-390-light-en.png` / `card-usage-390-light-en.png`：390 英文。

**English**: The "Usage · last 7 days" card on `/me/forwards`. The two header
figures (forwards / chains) and both lines use the billed (`weighted`) figure:
forwards in `--primary`, chains in `--warning`. The left y-axis has 3–4 ticks
(including zero, 1024-based units) derived from the largest daily value of
either line, one very faint dashed grid per non-zero tick, and 7 business-day x
labels; a hover tooltip lists both values. The detail table still lists port
forwards only — chains have no `by_chain` breakdown and none is invented.

Readings: forward 1.44 GB, chain 328 MB (0.32 GB, auto-scaled by the shared
byte formatter); with data the y-axis reads 0 / 100 / 200 / 300 MB, chain-only
0 / 25 / 50 / 75 MB. Checks in `report.json`: 3–4 ticks with zero, top tick
covering the line peak and the peak drawn at its true height, grid count =
ticks - 1 (none when both lines are zero), 11px muted right-aligned labels in a
fixed 48px gutter (longer ticks borrow card padding; the plot stays ≥ 200px at
390), two paths, distinct
primary/warning strokes, legend, 7 date labels, header figures, tooltip date +
two values, flat zero lines, empty state with only the zero tick, no horizontal
overflow at 1440 / 390, and no console errors.

Generated: 2026-12-03T14:13:37.938Z
Checks: 335/335 passed
