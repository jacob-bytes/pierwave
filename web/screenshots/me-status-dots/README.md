# 新建转发 / 新建转发链下拉状态点验收

**中文**：两种下拉在 1440 / 390、亮暗下的截图与读数。

- `{forward,chain}-{1440,390}-{dark,light}.png`：共 8 张，打开下拉后的整屏；
- 转发服务器：绿（在线）/ 红（离线）/ 灰（状态未知）；
- 链模板：绿（3/3 全部在线）/ 琥珀（1/3 部分在线）/ 红（0/3 全部离线）/ 灰（旧后端缺字段）；
- 状态点 8px，只有绿点带 `status-breathe`（2s 呼吸，reduced-motion 下关闭）；
- 每个点都有 `aria-label`（在线 / 离线 / 状态未知 / 全部在线 / 部分离线 / 全部离线）；
- 选项 `title` 是悬停 tooltip：例如「3 台服务器全部在线」「1/3 台在线」；
- 链模板选项右侧显示「3/3 在线」「1/3 在线」「0/3 在线」「状态未知」；
- 390 下名称截断、状态点与小字都在选项内，页面无横向溢出；
- 触发器仍只显示名称，不因状态点 / 小字被撑开。

**English**: Evidence for the status dots in the two self-service create dialogs,
at 1440 / 390 in dark and light.

- `{forward,chain}-{1440,390}-{dark,light}.png`: 8 full-screen shots with the
  dropdown open;
- Forward servers: green (online) / red (offline) / gray (unknown);
- Chain templates: green (3/3 all online) / amber (1/3 partially online) /
  red (0/3 all offline) / gray (legacy backend without the fields);
- Dots are 8px; only the green dot breathes via `status-breathe` (2s, disabled
  under reduced motion);
- Every dot has an `aria-label` (Online / Offline / Status unknown / All online /
  Partially offline / All offline);
- The option `title` is the hover tooltip, e.g. "All 3 servers online" /
  "1/3 servers online";
- Chain option shows a visible summary on the right: "3/3 online", "1/3 online",
  "0/3 online", "Status unknown";
- At 390 names truncate; dots and summary stay inside the option and the page
  never overflows horizontally;
- The trigger still shows the name only.

Generated: 2026-11-30T16:50:46.470Z
Checks: 348/348 passed
