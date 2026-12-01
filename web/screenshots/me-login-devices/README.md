# 登录设备卡：限高滚动验收 / Login-devices card: capped scrolling

**中文**：`/me` 概览页的「登录设备」卡，设备多（9 条）时列表在卡内滚动，
卡头（标题 + 退出其他设备）留在滚动区外。1440 / 390、亮 / 暗，含英文。

- `devices-*.png`：9 条设备、未滚动的初始状态；
- `devices-scroll-*.png`：列表滚到中部，卡头位置不变；
- `devices-bottom-*.png`：滚到底，最后一行（最旧设备）完整可见，下沿保留 8px 内边距；
- `devices-few-*.png`：只有 2 条设备时列表不滚动（滚动条按需出现）；
- `empty-*.png`：0 条设备的空态回归，不受限高影响；
- `error-*.png`：会话接口 500 的错误态回归，错误文案与重试按钮完整；
- `menu-*.png` / `entry-dialog-1440-light.png`：改密入口只剩顶栏账号菜单一处。

`report.json` 的断言：列表 `scrollHeight > clientHeight` 且高度受限
（1440 ≤ 360px、390 ≤ 320px）；`overflow-y: auto`、`scrollbar-width: thin`、
可键盘聚焦（`tabindex=0`，PageDown 能滚动）；卡头不在滚动容器内且滚动时坐标不变；
滚到底时最后一行完整可见并与下沿保留 6–14px 间距；2 条设备时不出现滚动；
空态 / 错误态不挂滚动容器、高度自然；概览无「账户安全」卡、账号菜单里
「修改密码」只有一个入口且只打开一个对话框；全程无横向溢出、无未预期 console 错误。

**English**: The "Sign-in devices" card on `/me`. With many sessions (9), the
list scrolls inside the card while the card header (title + sign out other
devices) stays outside the scroll area. 1440 / 390, dark / light, English included.

- `devices-*.png`: 9 devices, initial state;
- `devices-scroll-*.png`: list scrolled to the middle, header unmoved;
- `devices-bottom-*.png`: scrolled to the bottom, last row fully visible with the 8px inner padding;
- `devices-few-*.png`: only 2 devices, no scrollbar (on-demand scrolling);
- `empty-*.png`: empty-state regression, unaffected by the height cap;
- `error-*.png`: 500 regression for the sessions endpoint, message + retry intact;
- `menu-*.png` / `entry-dialog-1440-light.png`: the single change-password entry in the account menu.

Checks in `report.json`: the list overflows and is capped (≤360px at 1440,
≤320px at 390) with `overflow-y: auto`, a thin scrollbar and keyboard access
(`tabindex=0`, PageDown scrolls); the header is outside the scroller and does not
move; at the bottom the last row is fully visible with 6–14px of padding below it;
2 devices do not scroll; empty / error states have no scroll container and keep
natural height; no account-security card remains and the account menu has exactly
one change-password entry opening exactly one dialog; no horizontal overflow and no
unexpected console errors at 1440 / 390.

Generated: 2026-12-01T15:12:16.999Z
Checks: 225/225 passed
