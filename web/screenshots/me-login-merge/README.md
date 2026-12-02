# 登录设备与记录合并卡：验收截图 / Merged sign-in card

**中文**：`/me` 概览下方原「登录设备」与「登录记录」两张卡合并为一张
「登录设备与记录」卡：上半是已登录设备（当前设备标记、单条退出、退出其他设备），
中间细分隔线 + 小标题「最近登录」，下半是最近 10 条登录记录（浏览器 · OS、IP、
时间、新 IP 标记）。两个列表各自限高滚动，卡整体 ≤ 560px。

- `page-*.png` / `card-*.png`：1440 / 390、亮 / 暗的整页与合并卡；
- `devices-section-*.png` / `history-section-*.png`：两个区块分别截图；
- `history-error-*.png`：登录记录 500，设备列表、退出按钮仍可用；
- `devices-error-*.png`：会话 500，登录记录照常显示（反向隔离）；
- `history-loading-*.png` / `devices-loading-*.png`：一侧加载中不阻塞另一侧；
- `empty-card-*.png`：两个区块都为空；
- `devices-focus-390-light.png` / `history-focus-390-light.png`：键盘焦点环。

`report.json` 的断言：概览只有一张登录卡、旧卡槽位不存在、两个小标题各出现一次；
设备 9 行 / 记录最近 10 行；两个列表 `scrollHeight > clientHeight` 且分别限高
（设备 390 190px / 1440 210px，记录 390 170px / 1440 190px），`overflow-y: auto`、
细滚动条、`tabindex=0` 且 PageDown 可滚；卡高 ≤ 560px；设备操作能打开确认框；
历史失败时设备仍可用且重试只重拉历史；设备失败时历史照常；两区空态不出现滚动容器；
全程无横向溢出、无未预期 console / page 错误。

**English**: The former "Sign-in devices" and "Sign-in history" cards under
`/me` are now one "Sign-in devices & history" card. The top half lists signed-in
devices (current-device badge, per-device sign-out, sign out other devices), a thin
divider and the "Recent sign-ins" heading follow, and the bottom half shows the latest
10 sign-ins (browser · OS, IP, time, new-IP badge). Each list is height-capped and
scrolls internally; the card stays at or below 560px.

- `page-*.png` / `card-*.png`: full page and merged card at 1440 / 390, light / dark;
- `devices-section-*.png` / `history-section-*.png`: the two sections;
- `history-error-*.png`: history 500 while devices and their actions stay usable;
- `devices-error-*.png`: sessions 500 while history still renders (reverse isolation);
- `history-loading-*.png` / `devices-loading-*.png`: one section loading does not block the other;
- `empty-card-*.png`: both sections empty;
- `devices-focus-390-light.png` / `history-focus-390-light.png`: keyboard focus rings.

Checks in `report.json`: exactly one login card and no legacy card slots; both
section headings appear once; 9 device rows and the latest 10 history rows; both
lists overflow their caps (devices 190px at 390 / 210px at 1440, history 170px /
190px), use `overflow-y: auto` with a thin scrollbar, are keyboard focusable
(`tabindex=0`, PageDown scrolls); the card is ≤ 560px tall; device actions open
their confirmations; a history failure leaves devices usable and its retry refetches
only history; a devices failure leaves history intact; empty sections have no scroll
container; no horizontal overflow and no unexpected console / page errors.

Generated: 2026-12-02T15:05:05.681Z
Checks: 314/314 passed

Card heights:
```
merged-zh-CN-1440-light: 555.890625px
merged-zh-CN-1440-dark: 555.890625px
merged-zh-CN-390-light: 527.890625px
merged-zh-CN-390-dark: 527.890625px
merged-en-390-light: 527.890625px
```
