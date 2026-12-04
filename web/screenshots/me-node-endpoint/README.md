# 节点连接端点与「从我的节点选择」验收

**中文**：`/me/subscription` 的节点磁贴与 `/me/forwards` 两个新建弹窗的端点 /
选择器截图与断言。

- `tiles-{1440,390}-{dark,light}.png`：整页（含订阅卡 + 节点磁贴）；
- `nodes-{1440,390}-{dark,light}.png`：节点磁贴特写；
- `forward-picker-open-1440-dark.png`：新建转发 → 选择器展开（含禁用项与原因）；
- `forward-picker-selected-{1440,390}-dark.png`：选中节点后回填目标地址 / 端口；
- `forward-picker-manual-cleared-{1440,390}-dark.png`：选中「手动填写」后目标字段
  清空，选择器保持「手动填写」而不是弹回刚选中的节点；
- `forward-picker-manual-after-edit-1440-dark.png`：手改地址后选择器回到「手动填写」；
- `forward-picker-disabled-390-dark.png`：390 下选择器展开，禁用项原因仍可见；
- `chain-picker-open-390-dark.png` / `chain-picker-selected-390-dark.png`：
  新建转发链的同一选择器。

断言（`report.json`）：磁贴用等宽 `address:port`（如 `hk.example.com:443`）；
地址为空或端口非法显示 `—`；长地址单行省略、`title` 保留完整端点且不越出磁贴；
1440 / 390、亮 / 暗均无横向溢出。选择器可留空手填；选中节点回填
`target_host` / `target_port` 后仍可手改，手改后选择器自动显示「手动填写」；
选择「手动填写」会清空目标字段，选择器不会因反推又弹回刚才的节点；
地址缺失 / 端口非法的节点禁用并分别注明「地址缺失」「端口无效」；
390 下选择器、输入框与弹窗均无横向溢出。

**English**: Screenshots and assertions for node endpoints on
`/me/subscription` and the picker in both self-service create dialogs.

- `tiles-{1440,390}-{dark,light}.png`: full page (subscription + node tiles);
- `nodes-{1440,390}-{dark,light}.png`: node tiles close-up;
- `forward-picker-open-1440-dark.png`: new-forward picker open, including
  disabled options and their reasons;
- `forward-picker-selected-{1440,390}-dark.png`: target host / port filled from
  a node;
- `forward-picker-manual-cleared-{1440,390}-dark.png`: choosing "Enter manually"
  clears both fields and the picker does not snap back to the node;
- `forward-picker-manual-after-edit-1440-dark.png`: hand-editing returns the
  picker to "Enter manually";
- `forward-picker-disabled-390-dark.png`: picker open at 390 with disabled
  reasons still visible;
- `chain-picker-open-390-dark.png` / `chain-picker-selected-390-dark.png`:
  the same picker in the new-chain dialog.

Checks in `report.json`: tiles show a monospace `address:port`
(`hk.example.com:443`); missing addresses or invalid ports show `—`; long
addresses truncate to one line with the full endpoint in `title` and never
cross the tile edge; no horizontal overflow at 1440 / 390 in either theme. The
picker may be left unset for manual entry; picking a node fills
`target_host` / `target_port`, the fields remain editable, and manual editing
returns the picker to "Enter manually". Choosing "Enter manually" clears both
fields, so the derived value cannot snap back to the node just picked. Nodes
with a missing address or invalid port are disabled with a visible reason. At 390 the picker, inputs and dialogs
have no horizontal overflow.

Generated: 2026-12-04T14:05:15.771Z
Checks: 53/53 passed
