# 订阅动态 / 登录记录：验收截图 / Subscription activity & sign-in history

**中文**：`/me/subscription` 的「订阅动态」卡与 `/me` 概览的「登录记录」卡。
有记录时订阅动态 8 条（首屏约 5 行，卡内限高滚动），登录记录展示最近 10 条；
1440 / 390、亮 / 暗，含 390 英文、空态、错误态。

- `activity-*.png`：订阅动态 8 条记录、新客户端标记、卡头最近拉取时间；
- `activity-bottom-*.png`：滚动到底，最后一条完整可见；
- `login-history-*.png`：最近 10 条登录、浏览器 · OS、IP、新 IP 标记；
- `login-history-bottom-*.png`：滚动到底；
- `activity-empty-*.png` / `login-history-empty-*.png`：空态；
- `activity-error-*.png` / `login-history-error-*.png`：500 错误态 + 重试。

`report.json` 的断言：两个新接口带 `limit=50` 且各调用一次；所有行内时间
相对显示、`title` 为 `YYYY-MM-DD HH:mm:ss`（UTC+8）、`<time datetime>` 为 ISO；
「新客户端 / 新 IP」只在布尔 `true` 时出现，数字 `1` 不点亮；浏览器 / OS 缺失
显示 `—`；列表限高（订阅动态 320px、登录记录 390px 下 360px / 1440px 下 400px）、
`overflow-y: auto`、细滚动条、可键盘聚焦，卡头在滚动区外且滚动时不动；
空态 / 错误态不挂滚动容器、保持自然高度且错误态有唯一重试按钮；
1440 / 390 全程无横向溢出、无未预期 console 错误。

**English**: The "Subscription activity" card on `/me/subscription` and the
"Sign-in history" card on `/me`. Activity shows 8 records (about 5 visible rows,
capped scrolling); history shows the latest 10 rows. 1440 / 390, dark / light,
plus English at 390, empty and error states.

- `activity-*.png`: 8 fetch records, new-client badge, last-fetch header;
- `activity-bottom-*.png`: scrolled to the bottom, last row fully visible;
- `login-history-*.png`: latest 10 sign-ins with browser · OS, IP, new-IP badge;
- `login-history-bottom-*.png`: scrolled to the bottom;
- `activity-empty-*.png` / `login-history-empty-*.png`: empty states;
- `activity-error-*.png` / `login-history-error-*.png`: 500 errors with retry.

Checks in `report.json`: both endpoints are called once with `limit=50`; every row
shows a relative time with an absolute `title` and ISO `<time datetime>`; the
new-client / new-IP badges only appear for boolean `true` (numeric `1` does not
qualify); missing browser / OS render `—`; lists are capped (320px for activity,
360px / 400px for history), use `overflow-y: auto` with a thin scrollbar and
keyboard focus, and the header stays outside and immobile; empty / error states have
no scroll container, keep natural height, and the error state has exactly one retry
button; no horizontal overflow and no unexpected console errors at 1440 / 390.

Generated: 2026-12-01T15:31:13.470Z
Checks: 345/345 passed
