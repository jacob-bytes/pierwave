# 链模板图标 / Chain-template icons

链模板的 `{}`（`BracesIcon`）换成 `RouteIcon`：模板描述的是「流量走哪条路径」，
不是代码块。只改图标组件，尺寸、对齐与 aria 不变。

## 覆盖 / Coverage

| 位置 | 文件 | 尺寸 |
|---|---|---|
| 管理端侧栏「链模板」 | `src/components/AppShell.tsx` | `icon-md` = **16px** |
| 转发链列表「从模板创建」 | `src/pages/Chains.tsx` | `size-3.5` = **14px** |
| 链模板列表行 / 空态 | `src/pages/ChainTemplates.tsx` | 行 **16px**，空态用 `EmptyState` |
| 套餐「允许的链模板」多选 | `src/components/chains/ChainTemplateMultiSelectField.tsx` | Alert 默认图标位 |
| 用户端「我的链」空态 | `src/components/me/MyChainsCard.tsx` | `EmptyState`；改用 **WaypointsIcon**（卡片已有的链节点符号，不是模板符号） |

## 截图 / Shots

- `chains-1440-{dark,light}.png`：侧栏 RouteIcon + 「从模板创建」按钮；
- `templates-1440-{dark,light}.png`：模板列表行 RouteIcon；
- `chains-390-dark.png` / `templates-390-dark.png`：390 列表（卡片式）；
- `nav-390-dark-{chains,templates}.png`：390 抽屉导航里的「链模板」入口。

## 断言 / Assertions

`shots.mjs` 在浏览器里读 SVG 的 `class` 与 `getBoundingClientRect()`：

- 侧栏 / 列表行图标 `lucide-route` 且 **16 × 16**，`aria-hidden="true"`；
- 「从模板创建」按钮图标 **14 × 14**；
- 页面里 `svg.lucide-braces` 数量为 **0**；
- 390 抽屉打开后入口仍为 16px；页面 `scrollWidth <= clientWidth`。

源码层守卫在 `web/src/components/chainTemplateIcons.test.mjs`。

## 怎么跑 / How to run

```bash
cd web
npm run build
npx vite preview --port 4173 --strictPort
BASE_URL=http://localhost:4173 node screenshots/chain-template-icons/shots.mjs
```

脚本用 Playwright route 注入 `/api/v1/auth/me`、`/api/v1/chains`、
`/api/v1/chain-templates` 等响应，不需要 master 或数据库。
