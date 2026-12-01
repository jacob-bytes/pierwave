# 我的订阅：导入体验与节点磁贴验收

**中文**：`/me/subscription` 的订阅导入与节点筛选验收截图与断言。

- `subscription-{1440,390}-{dark,light}.png`：整页（订阅卡 + 节点卡）；
- `clients-{1440,390}-dark.png`：常用客户端快捷选择与 deep link 按钮；
- `deeplink-1440-dark.png`：sing-box deep link 特写；
- `qr-dialog-1440-dark.png`：二维码对话框（含「下载 PNG」）；
- `qr-download-shadowrocket.png`：实际导出的 Shadowrocket PNG（512×512）；
- `nodes-{1440,390}-{dark,light}.png`：节点磁贴默认态；
- `nodes-search-*.png` / `nodes-filter-*.png` / `nodes-empty-*.png`：
  搜索、协议筛选 + 排序、空结果。

断言（`report.json`）：常用客户端映射到 clash / shadowrocket / singbox /
v2ray 四个现有格式；clash 与 sing-box deep link 对整段地址做
`encodeURIComponent`，Shadowrocket 做标准 base64；v2ray 等无 scheme 的格式
不渲染按钮。二维码下载通过 Playwright download 事件验证，文件名带格式
（`subscription-kenji-shadowrocket.png`）。节点默认按名称排序；搜索节点名 /
服务器名（大小写不敏感）、协议 chips 带数量、名称 / 协议排序、筛选计数
（`显示 2 / 6 个节点`）、空结果「没有匹配的节点」与一键清除筛选全部通过。
1440 / 390、亮 / 暗均无横向溢出；390 下筛选 chips 换行。

**English**: Acceptance screenshots and assertions for `/me/subscription`.

- `subscription-{1440,390}-{dark,light}.png`: full page (subscription + nodes);
- `clients-{1440,390}-dark.png`: quick client selection and deep-link button;
- `deeplink-1440-dark.png`: sing-box deep-link close-up;
- `qr-dialog-1440-dark.png`: QR dialog with "Download PNG";
- `qr-download-shadowrocket.png`: the actual exported Shadowrocket PNG (512x512);
- `nodes-{1440,390}-{dark,light}.png`: node tiles at rest;
- `nodes-search-*.png` / `nodes-filter-*.png` / `nodes-empty-*.png`:
  search, protocol filter + sort, and empty result.

Checks in `report.json`: common clients map to the existing clash /
shadowrocket / singbox / v2ray formats; clash and sing-box deep links
percent-encode the whole URL while Shadowrocket uses standard base64; formats
without a scheme (v2ray) render no button. QR download is verified through the
Playwright download event and the filename carries the format
(`subscription-kenji-shadowrocket.png`). Node tiles sort by name by default;
search by node / server name (case-insensitive), protocol chips with counts,
name / protocol sorting, filtered counts (`Showing 2 of 6`), the "No matching
nodes" empty state and one-click clear all pass. No horizontal overflow at
1440 / 390 in either theme; the filter chips wrap at 390.

Generated: 2026-12-01T12:46:12.872Z
Checks: 65/65 passed
