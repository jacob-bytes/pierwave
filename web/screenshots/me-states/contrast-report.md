# 用户门户对比度实测报告 / Portal contrast report

生成时间 / Generated：2026-12-01T13:49:36.067Z

用 headless Chrome 读取真实渲染后的前景色 / 背景色（含半透明叠加），按 WCAG 2.x 计算对比度；正文与次要文字阈值 4.5:1（大字 3:1）。

Measured in headless Chrome from rendered colours (including alpha compositing) and computed with the WCAG 2.x formula; body and supporting text use the 4.5:1 threshold (3:1 for large text).

| 场景 | 文本节点 | 最低比例 | 结果 |
| --- | ---: | ---: | --- |
| normal-overview-1440-dark | 106 | 5.35:1 | ✅ 全部达标 |
| normal-subscription-1440-dark | 43 | 5.25:1 | ✅ 全部达标 |
| normal-forwards-1440-dark | 44 | 6.18:1 | ✅ 全部达标 |
| normal-packages-1440-dark | 25 | 5.35:1 | ✅ 全部达标 |
| normal-overview-1440-light | 106 | 5.32:1 | ✅ 全部达标 |
| normal-subscription-1440-light | 43 | 4.96:1 | ✅ 全部达标 |
| normal-forwards-1440-light | 44 | 4.83:1 | ✅ 全部达标 |
| normal-packages-1440-light | 25 | 4.96:1 | ✅ 全部达标 |
| normal-overview-390-dark | 103 | 5.35:1 | ✅ 全部达标 |
| normal-subscription-390-dark | 42 | 5.25:1 | ✅ 全部达标 |
| normal-forwards-390-dark | 41 | 6.18:1 | ✅ 全部达标 |
| normal-packages-390-dark | 25 | 5.35:1 | ✅ 全部达标 |
| normal-overview-390-light | 103 | 5.32:1 | ✅ 全部达标 |
| normal-subscription-390-light | 42 | 4.96:1 | ✅ 全部达标 |
| normal-forwards-390-light | 41 | 4.83:1 | ✅ 全部达标 |
| normal-packages-390-light | 25 | 4.96:1 | ✅ 全部达标 |
| dialog-forward-dark | 17 | 4.56:1 | ✅ 全部达标 |
| dialog-chain-template-dark | 2 | 14.66:1 | ✅ 全部达标 |
| dialog-qr-dark | 6 | 6.4:1 | ✅ 全部达标 |
| dialog-forward-light | 17 | 4.96:1 | ✅ 全部达标 |
| dialog-qr-light | 6 | 4.96:1 | ✅ 全部达标 |

## 未达标明细 / Failures

无 / None.

## 最差样本 / Worst samples

| 场景 | 比例 | 字号 | 文本 | 前景 / 背景 |
| --- | ---: | ---: | --- | --- |
| dialog-forward-dark | 4.56:1 | 14px | * | #e64343 / #151517 |
| dialog-forward-dark | 4.56:1 | 12px | 请选择服务器 | #e64343 / #151517 |
| dialog-forward-dark | 4.56:1 | 14px | * | #e64343 / #151517 |
| dialog-forward-dark | 4.56:1 | 12px | 请输入目标地址 | #e64343 / #151517 |
| dialog-forward-dark | 4.56:1 | 14px | * | #e64343 / #151517 |
| dialog-forward-dark | 4.56:1 | 12px | 端口需为 1–65535 的整数 | #e64343 / #151517 |
| normal-forwards-1440-light | 4.83:1 | 14px | 自助创建转发链配额已用尽 | #ac4b00 / #f6ede5 |
| normal-forwards-1440-light | 4.83:1 | 14px | 删除不再使用的转发链后即可新建。 | #ac4b00 / #f6ede5 |
| normal-forwards-390-light | 4.83:1 | 14px | 自助创建转发链配额已用尽 | #ac4b00 / #f6ede5 |
| normal-forwards-390-light | 4.83:1 | 14px | 删除不再使用的转发链后即可新建。 | #ac4b00 / #f6ede5 |
| normal-subscription-1440-light | 4.96:1 | 12px | http://127.0.0.1:54965/api/v1/sub/d3adbeef01 | #5f697e / #f1f3f7 |
| normal-packages-1440-light | 4.96:1 | 12px | 额度用尽 | #5f697e / #f1f3f7 |
| normal-subscription-390-light | 4.96:1 | 12px | http://127.0.0.1:54965/api/v1/sub/d3adbeef01 | #5f697e / #f1f3f7 |
| normal-packages-390-light | 4.96:1 | 12px | 额度用尽 | #5f697e / #f1f3f7 |
| dialog-forward-light | 4.96:1 | 14px | * | #d72830 / #ffffff |
| dialog-forward-light | 4.96:1 | 12px | 请选择服务器 | #d72830 / #ffffff |
| dialog-forward-light | 4.96:1 | 14px | * | #d72830 / #ffffff |
| dialog-forward-light | 4.96:1 | 12px | 请输入目标地址 | #d72830 / #ffffff |
| dialog-forward-light | 4.96:1 | 14px | * | #d72830 / #ffffff |
| dialog-forward-light | 4.96:1 | 12px | 端口需为 1–65535 的整数 | #d72830 / #ffffff |
| dialog-qr-light | 4.96:1 | 12px | http://127.0.0.1:54965/api/v1/sub/d3adbeef01 | #5f697e / #f1f3f7 |
| normal-subscription-1440-light | 5.01:1 | 12px | 3 | #5f697e / #f2f4f8 |
| normal-packages-1440-light | 5.01:1 | 12px | 1 张 | #5f697e / #f2f4f8 |
| normal-packages-1440-light | 5.01:1 | 12px | 最近 1 条 | #5f697e / #f2f4f8 |
| normal-subscription-390-light | 5.01:1 | 12px | 3 | #5f697e / #f2f4f8 |
| normal-packages-390-light | 5.01:1 | 12px | 1 张 | #5f697e / #f2f4f8 |
| normal-packages-390-light | 5.01:1 | 12px | 最近 1 条 | #5f697e / #f2f4f8 |
| dialog-forward-dark | 5.07:1 | 14px | 创建转发 | #0f1218 / #5481e9 |
| normal-subscription-1440-light | 5.19:1 | 12px | Shadowrocket | #5f697e / #f7f8fa |
| normal-subscription-1440-light | 5.19:1 | 12px | sing-box | #5f697e / #f7f8fa |
