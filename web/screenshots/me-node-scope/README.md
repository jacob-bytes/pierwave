# 主套餐限速文案与节点用量 in_scope / Primary plan limit & node in_scope

**中文**：`/me` 的验收截图（1440 / 390 × 暗 / 亮），脚本用 Playwright
直接服务 `web/dist` 并 mock `/api/v1/**`，不需要主控 / 数据库。

- `plan-limit-*`：套餐卡第一格脚注
  「剩余 51% · 主套餐限速 2 Mbps」，`me-plan-speed` 的 `title` 为
  「节点实际限速取所有可用套餐中最严格的一档」；
- `plan-unlimited-390-dark.png`：`speed_limit_kbps = null` 时仍显示
  「不限速」，不出现「主套餐」；
- `node-usage-*`：5 行覆盖 in_scope = true / false、node_deleted = true /
  false、两者同时、旧后端缺字段；失效行显示低调「已失效」徽章，用量与
  占比照常；已删除行名称仍为「已删除」，两者同时为真时只显示「已删除」
  （删除优先），每行最多一个状态标记；
- `node-usage-en-390-dark.png`：英文 `Out of scope` / `Deleted`；
- `overview-*`：整页。

断言（`report.json`）：限速文案与 title、不限速保持原样、`data-limited`；
每行的 `data-scope` / `data-deleted` / `data-status` / 名称 / 徽章 /
用量与占比；徽章 11px 且取 `--muted-foreground`；每行徽章数量 ≤ 1；
已删除 + 失效同时出现时只保留「已删除」；缺字段不显示徽章；页面 / 卡片 /
行 / 徽章均无横向溢出、无 console 错误。共
70 项检查，失败 0 项。

**English**: Acceptance screenshots for the member overview at 1440 / 390 in
dark and light themes. The speed footnote reads "51% left · Primary plan limit
2 Mbps" with a title explaining that the node's actual cap is the strictest
tier among all active packages; "Unlimited" is unchanged. The node-usage strip
covers in_scope true / false, deleted rows, both flags together, and a legacy
row without the field: out-of-scope rows get a muted 11px "Out of scope" badge
while still showing bytes and share. When both flags are true only "Deleted"
is shown (deleted wins), so every row carries at most one status marker and at
most one badge. No horizontal overflow or console errors in any scenario.
70 checks in total, 0 failed.
