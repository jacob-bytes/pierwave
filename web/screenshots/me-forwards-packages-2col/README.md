# 我的转发表格 + 套餐两栏：截图与断言

**中文**：需求 9（我的转发：表头 + 列对齐）与 12（套餐页改两栏）的验收截图。
脚本通过 Playwright 打开真实前端构建（`web/dist`），只把 `/api/v1/me/*`
的响应替换成固定的演示数据，用来验证布局与文案；不写数据库、不改其它页面。

**English**: Acceptance screenshots for items 9 (My Forwards table header and
column alignment) and 12 (two-column Packages page). The script drives the real
front-end build (`web/dist`) and only stubs the `/api/v1/me/*` responses with
fixed demo data to verify layout and copy; it never writes to the database.

## 复现 / Reproduce

```bash
# 1. 起一个独立的主控（专用库，不碰 data/preview.db 与 data/pierwave.db）
PIERWAVE_DB='sqlite://data/lane-9-12.db?mode=rwc' \
PIERWAVE_ADMIN_PASSWORD='lane-pass-123456' \
PIERWAVE_ADDR=127.0.0.1:8814 \
PIERWAVE_WEB_DIR=web/dist \
  ./target/debug/pierwave-master

# 2. 取会话 cookie 的值（不是整行）
TOKEN=$(curl -s -c /tmp/lane-cookie.txt \
  -X POST http://127.0.0.1:8814/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"lane-pass-123456"}' >/dev/null && \
  awk '$6=="pierwave_session"{print $7}' /tmp/lane-cookie.txt)

# 3. 截图 + 断言
ME_SESSION="$TOKEN" LANE_BASE=http://127.0.0.1:8814 \
  node web/screenshots/me-forwards-packages-2col/shots.mjs
```

输出 `/readout.json` 记录每张图的几何读数；断言失败时脚本以非零码退出。
The script writes per-shot geometry to `/readout.json` and exits non-zero on a
failed assertion.

## 覆盖 / Coverage

| 截图 / Shot | 内容 / What it proves |
|---|---|
| `forwards-1440-dark.png` / `forwards-1440-light.png` | 转发表格：`入口 / 目标 / 协议 / 计费 / 启用`（+ 操作列），表头与单元格同列同对齐，计费开关旁可见状态 + 原因 |
| `forwards-390-dark.png` / `forwards-390-light.png` | 390 卡片视图：入口 + 复制、服务器副标题、`目标 / 协议 / 计费 / 启用` 字段标签 |
| `packages-1440-dark.png` / `packages-1440-light.png` | 两栏：左栏套餐卡（进度条 / 额度 / 到期）+ 历史套餐，右栏事件时间线 |
| `packages-390-dark.png` / `packages-390-light.png` | 390 单列堆叠，不横向溢出 |
| `packages-empty-1440-light.png` | 无套餐：单栏页面级空态 |
| `packages-no-events-390-dark.png` | 有套餐无事件：右栏「暂无事件」空态 |
| `forwards-390-en-light.png` | 英文 390 卡片，标签不溢出 |
| `packages-1440-en-light.png` | 英文两栏 + 历史套餐，恢复事件不重复 |

## 关键读数 / Key readings

- 1440 表头：`入口 / 目标 / 协议 / 计费 / 启用 / 操作`；表头对齐
  `left / left / left / center / center / right`；首行每个单元格与表头列的
  `x` 差值 ≤ 1px；每行 2 个开关；计费开关旁显示 `计费中 · 仅管理员可关闭` /
  `不计费 · 管理员已关闭`，启用开关容器 `innerText === ""`（不重复文案）。
- 套餐页：1440 `grid-template-columns` = 2 列，390 = 1 列；4 条事件渲染 4 行
  时间线；正文不出现「已恢复」，恢复事件只出现一次「恢复」。
- 无横向溢出：所有 1440 / 390 / 暗 / 亮组合均 `scrollWidth === innerWidth`。
- 历史套餐 `试用 · 10G` 在左栏可见。
