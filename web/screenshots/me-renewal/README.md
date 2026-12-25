# 概览续费提醒截图 / Overview renewal notice

本次验收覆盖「我的 → 概览」套餐卡上方的到期 / 流量提醒。
This evidence covers the expiry / traffic notice above the plan card on **My → Overview**.

## 重新生成 / Regenerate

```bash
cd web && npm run build
cd .. && node web/scripts/shots-me-renewal.mjs
```

脚本自带静态服务器与 API mock，不需要主控或数据库。
The script starts its own static server and mocks the API; no master process or database is required.

可选环境变量 / Optional env: `DIST_DIR`, `OUT_DIR`, `PLAYWRIGHT_MODULE`, `CHROME_PATH`, `HEADED=1`。

## 截图 / Screenshots

四种条件 × 1440/390 × 亮暗，整页与提醒特写：
Four conditions × 1440/390 × light/dark, full page and notice crop:

| 条件 / Condition | 文件前缀 / Prefix | 文案 / Copy |
|---|---|---|
| 已过期 / Expired | `notice-expired-*` | 套餐已过期，转发与订阅可能已停止 |
| 已用尽 / Exhausted | `notice-exhausted-*` | 套餐流量已用尽 |
| 7 天内到期 / Expiring soon | `notice-expiring-*` | 套餐将在 3 天后到期 |
| 用量 ≥90% / High usage | `notice-usage-*` | 本月流量已用 90% |

关闭与重现 / Dismissed and reappeared:

- `dismissed-1440-dark.png`、`dismissed-390-dark.png`：点击关闭后提醒消失，套餐卡上移。
- `reappeared-1440-dark.png`、`reappeared-390-dark.png`：注入 25 小时前的关闭时间后刷新，提醒重新出现。
- `*-crop.png`：提醒本身的特写，便于看 CTA 与关闭按钮。

`report.json` 记录全部断言、元素坐标、CLS 与截图表。
`report.json` contains every check, element box, CLS sample and screenshot list.

## 本次读数 / Readouts

- 断言 / Checks：193/193 通过，37 张截图（`report.json`）。
- 优先级 / Priority：expired > exhausted > expiring > usage；四条件同时命中时 DOM 只渲染 `expired` 一条。
- 数值 / Values：`3 天后到期`、`本月流量已用 90%`；90% 边界命中，89.99% 不渲染。
- 占位高度 / Reserved height：1440 下四种提醒均为 48px；390 下均为 58px（最小高度 56px + 上下边框）。
- CLS：稳定后采样为 0.0000；首屏累计约 0.0004（来自流量卡 chip，与提醒无关）。
- 关闭 / Dismiss：写按用户隔离的 `pierwave.me.renewalNotice.dismissed:<userId>`（mock 为
  `...:u-kenji`），值为 `{"kind":"expiring","at":<ms>}`；同一种提醒隐藏 24 小时，条件升级
  （expiring → expired）会立即重新出现。旧共享 key 仅作一次性迁移来源。
- 可访问性 / A11y：`role="status"`、`aria-live="polite"`、`aria-atomic="true"`；
  关闭按钮 `aria-label="关闭提醒"`；CTA 是真实链接 `/me/packages`。
- 去重 / Dedupe：概览不再重复壳层（标签栏上方）的 expired/exhausted 告警；
  套餐页等其它分页仍保留「节点暂时不可用」告警（脚本有断言）。

## i18n 键 / Keys

`me.renewal.*`，中英同时存在：
`expired`, `exhausted`, `expiringSoon`, `expiringSoonOne`, `usageHigh`, `viewPackages`, `dismiss`.
