# 运行环境卡的 CPU 环 / Runtime CPU ring

`web/screenshots/status-detail/shots.mjs` 会额外裁剪「运行环境」卡写到本目录。
只改 `web/`，数据来自公开状态接口已有的 `server.cpu_percent` 与 `server.load1`。

## 截图矩阵 / Matrix

| 状态 | CPU | 环色 | 副行 |
|---|---|---|---|
| `healthy` | **45%** | `--primary`（`<80`） | `1 分钟负载 0.44` |
| `incident` | **85%** | `--warning`（`≥80`） | `1 分钟负载 0.44` |
| `cpu97` | **97%** | `--destructive`（`≥95`） | `1 分钟负载 0.44` |
| `unknown` | `—`（空环） | 无 | `1 分钟负载 0.44` |
| `nodata` | `—`（空环） | 无 | `—`（没有 load1） |

每个状态 × **1440 / 390** × **dark / light**。另有 `offline` / `xray` 的同款裁切图，
用于回归既有状态。`healthy-dark-1440-en.png` 是英文排版。

## 读数 / Measured

1440（卡片宽 420，p-5 后内容 380）：

- 三环一行，组宽 **244px**（76 × 3 + 8 × 2），环 **76px**；
- 环 x = **64 / 148 / 232**，彼此间距 **8px**，都在卡片内；
- 系统信息仍在右侧（竖排 OS / 虚拟化 / 架构），`sm:border-l` 分隔。

390（卡片宽 358，p-4 后内容 326）：

- 三环仍并排一行（选择三列而不是两行：CPU / 内存 / 硬盘是同一组资源指标，
  拆行会让「运行环境」多出一块空白；390 每环 70px、列宽约 103px，
  `1 分钟负载 0.44` 中文一行放得下）；
- 环 **70px**，系统信息在环区下方（`flex-col`），`发行版` 独占一行后
  虚拟化 / 架构两列；
- 页面无横向滚动。

## 契约 / Contract

- CPU 0 是有效读数；`cpu_percent` 为 null 时数字写 `—`、环不画弧，**不写 0%**。
- 只有 CPU 环传 `tone`（`ok` / `warn` / `severe`），内存 / 硬盘沿用
  `var(--primary)`；`Ring` 的 `tone` 是可选参数。
- 负载从卡片头移到 CPU 环副行；没有 `load1` 时写 `—`，不编造 `0.00`。
- 详情页的 KPI 区没有新增 CPU，只有运行环境卡变化。

## 怎么跑 / How to run

```bash
cd web
npm run build
npx vite preview --port 4173 --strictPort
# 另一个终端
BASE_URL=http://localhost:4173 node screenshots/status-detail/shots.mjs
```

断言在 `web/src/components/statusRuntimeCpu.test.mjs`（源码形状）与
`screenshots/status-detail/shots.mjs`（浏览器实测：三环、tone、`—`、负载副行、
无横向溢出）。
