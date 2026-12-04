# 账户动态 / 一键防护 / 泄露预警：验收截图

**中文**：`/me` 概览的「账户动态」卡把登录（活跃会话 + 历史）、订阅拉取、
断流 / 恢复合成一条时间线（最近 20 条，卡内滚动）。卡头「一键防护」二次确认后
先退出其他设备、再重置订阅链接；顶部泄露预警条只在 `suspected === true` 时出现。

- `activity-mixed-*.png`：混合时间线（1440 / 390、亮 / 暗；另含 390 英文）；
- `activity-mixed-bottom-*.png`：滚到底部，最后一条完整可见；
- `activity-empty-*.png` / `activity-error-*.png`：空态 / 500 错误态 + 重试；
- `alert-*.png`：泄露预警条（多 IP / 爬虫 UA + 计数 + 重置链接）；
- `alert-reset-confirm-*.png`：预警条「重置链接」的二次确认；
- `protect-confirm-*.png`：一键防护确认（所有其他设备下线 + 订阅链接重置）；
- `protect-success-*.png`：成功 toast，会话 / 摘要已刷新；
- `protect-revoke-fail-*.png` / `protect-reset-fail-*.png`：两步失败分别明确报错。

`report.json` 断言：三类记录合并且严格倒序、活跃会话 UA+IP 去重、最多 20 条；
新设备 / 新 IP / 新客户端只在布尔 `true` 时出现；相对时间 + 绝对 `title` + ISO
`datetime`；列表 420px 限高、可键盘聚焦；一键防护调用顺序固定为
`revoke others → reset subscription`，成功刷新会话 / 摘要，revoke 失败不调用 reset，
reset 失败保留已下线的会话并提示链接未重置；预警条仅在 suspected 时出现、
原因与计数正确、可关闭且本次会话内保持关闭、快捷重置走二次确认；
1440 / 390 全程无横向溢出、无未预期 console 错误。

**English**: The "Account activity" card on `/me` merges sign-ins (active sessions +
history), subscription fetches and cut-off / restore events into one reverse-chronological
timeline (latest 20, scrolling inside the card). The header action "One-click protect"
revokes other sessions first and then resets the subscription link; the warning strip only
appears when `suspected === true`.

- `activity-mixed-*.png`: mixed timeline (1440 / 390, dark / light; plus English at 390);
- `activity-mixed-bottom-*.png`: scrolled to the last fully visible row;
- `activity-empty-*.png` / `activity-error-*.png`: empty / 500 error with retry;
- `alert-*.png`: leak warning (multiple IPs / crawler UA + counts + reset link);
- `alert-reset-confirm-*.png`: reset confirmation opened from the warning;
- `protect-confirm-*.png`: one-click protect confirmation (other devices + link reset);
- `protect-success-*.png`: success toast after sessions and summary refresh;
- `protect-revoke-fail-*.png` / `protect-reset-fail-*.png`: explicit failures per step.

Checks in `report.json`: three categories merged and strictly descending; active-session
UA+IP deduped; at most 20 rows; new-device / new-IP / new-client only for boolean `true`;
relative text plus absolute `title` and ISO `datetime`; 420px list cap with keyboard focus;
protect order is always `revoke others → reset subscription`; success refreshes sessions and
summary; revoke failure never calls reset; reset failure keeps the revoked sessions and says
the link was not reset; warning only for suspected, correct reasons and counts, dismissible
for the browser session, and quick reset goes through confirmation; no horizontal overflow
and no unexpected console errors at 1440 / 390.

Generated: 2026-12-04T14:05:35.872Z
Checks: 255/255 passed
