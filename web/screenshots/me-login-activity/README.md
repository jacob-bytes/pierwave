# 登录活动：一份横向时间线 / Sign-in activity: one horizontal time line

**中文**：`/me` 概览下方的登录卡是一份按时间倒序的列表。活跃会话行与历史
登录行混排：当前设备固定第一，其余按最近活跃 / 登录时间倒序，最多 12 行。

- **sm+ 单行**：设备名 + 当前设备徽章 ｜ IP（等宽）｜ 登录于 X ｜ 最后活跃 Y ｜
  右侧动作；五列 grid，列宽固定，长设备名只截断自己那一列；
- **390 两行**：第一行设备 + 徽章 + 退出；第二行 `IP · 登录于 X · 活跃 Y`；
- 历史行同样单行：浏览器 · OS ｜ IP ｜ 时间（右对齐）｜ 新 IP 徽章；
- 当前设备没有退出按钮；卡头保留「退出其他设备」；
- 历史行若与某条活跃会话 `user_agent`、`ip` 完全相同就不再单独出现
  （由会话行代表）；同 UA 不同 IP 仍保留。

**改前 / 改后卡高（10 行混合列表）**：

| 视口 | 改前三行布局 | 改后横向布局 | 节省 |
|---|---:|---:|---:|
| 1440 亮 / 暗 | 532px | 472px | 60px |
| 390 亮 / 暗 / 英文 | 504px | 444px | 60px |

行高：1440 最大 45px（目标 ≤64），390 最大 69px（目标 ≤72）。列表内容上限
12 行，视口限高 390 → 360px、sm+ → 400px，超出在卡内滚动。

- 去重读数 / Dedupe readout：会话 5 条、历史 7 条，
  去掉 2 条重复（h-dup-win, h-dup-iphone），
  混合列表应有 10 行；
- `before/card-*.png` / `before/report.json`：改前三行布局的卡与读数（同一份 fixture）；
- `page-*.png` / `card-*.png`：改后 1440 / 390、亮 / 暗的整页与卡；
- `limit-card-*.png`：24 条数据只保留 12 行；
- `history-error-*.png`：历史 500，会话行照常显示，底部一行「登录历史暂不可用」+ 重试；
- `sessions-error-*.png`：会话 500，整卡错误 + 重试；
- `empty-card-*.png`：单条空态；
- `focus-390-light.png`：列表键盘焦点环（PageDown 已滚动）。

`report.json` 的断言：卡内只有一个列表、没有两个小标题 / 分隔线 / 两条 section；
行高在 1440 ≤64px、390 ≤72px；390 显示第二行元信息、sm+ 显示独立列；卡高比改前
三行布局小；历史去重按 UA + IP 精确匹配；当前设备行没有退出按钮；「退出其他设备」
可打开确认框；列表 390 限高 360px / 1440 限高 400px、`overflow-y: auto`、
`tabindex=0` 且 PageDown 可滚；历史失败只出底部提示并只重拉历史，会话失败整卡
错误；空态只有一条；390 / 1440 全程无横向溢出、无未预期 console / page 错误。

**English**: The sign-in card under `/me` is one newest-first list mixing active
sessions and finished sign-ins. The current device is always first, the rest sort
by latest activity / sign-in time, at most 12 rows.

- **sm+ single row**: device + current-device badge | IP (monospace) | signed-in
  time | last-active time | action; a five-column grid with stable widths, so a
  long device name truncates only its own column;
- **390 two lines**: device + badge + sign-out on the first line, then
  `IP · signed-in time · active time`;
- history rows are one line: browser · OS | IP | time (right-aligned) | new-IP badge;
- the current device has no sign-out action; the card header keeps “Sign out other devices”;
- a history row whose `user_agent` and `ip` exactly match an active session is
  dropped (the session row represents it); same UA with a different IP survives.

**Card height, before / after (10-row mixed list)**:

| Viewport | Three-line layout | Horizontal layout | Saved |
|---|---:|---:|---:|
| 1440 light / dark | 532px | 472px | 60px |
| 390 light / dark / English | 504px | 444px | 60px |

Row heights: at most 45px at 1440 (target ≤64), 69px at 390 (target ≤72). The
list keeps at most 12 rows and is viewport-capped at 360px (390) / 400px (sm+),
scrolling inside the card.

- Dedupe: 5 sessions + 7 history −
  2 duplicates (h-dup-win, h-dup-iphone) =
  10 rows;
- `before/card-*.png` / `before/report.json`: the previous three-line card and
  readouts from the same fixture;
- `page-*.png` / `card-*.png`: full page and card at 1440 / 390, light / dark;
- `limit-card-*.png`: 24 records capped at 12 rows;
- `history-error-*.png`: history 500 while sessions stay usable, with a one-line
  “Sign-in history is unavailable” + retry footer;
- `sessions-error-*.png`: sessions 500 turns the whole card into an error + retry;
- `empty-card-*.png`: a single empty state;
- `focus-390-light.png`: keyboard focus ring on the list (PageDown already scrolled it).

Checks in `report.json`: one list and no section headings / divider / two
sections; every row ≤64px at 1440 and ≤72px at 390; the mobile meta line is shown
at 390 while separate columns are shown at sm+; the card is shorter than the
three-line layout; dedupe by exact UA + IP; no sign-out on the current device;
“Sign out other devices” opens its confirmation; the list is capped at 360px at
390 / 400px at 1440, uses `overflow-y: auto`, is focusable with PageDown
scrolling; a history failure only renders the footer and refetches history, while
a sessions failure errors the whole card; empty state is a single one; no
horizontal overflow and no unexpected console / page errors.

Generated: 2026-12-03T11:03:25.354Z
Checks: 347/347 passed

Mixed geometry:
```
mixed-zh-CN-1440-light: 10 rows (5 sessions + 5 history), card 472px (before 532px, -60px), max row 45px
mixed-zh-CN-1440-dark: 10 rows (5 sessions + 5 history), card 472px (before 532px, -60px), max row 45px
mixed-zh-CN-390-light: 10 rows (5 sessions + 5 history), card 444px (before 504px, -60px), max row 69px
mixed-zh-CN-390-dark: 10 rows (5 sessions + 5 history), card 444px (before 504px, -60px), max row 69px
mixed-en-390-light: 10 rows (5 sessions + 5 history), card 444px (before 504px, -60px), max row 69px
```
