# 用户门户：数字 / 布局 / 文案打磨

> 本轮覆盖 6（数字样式）、8（390 套餐卡两列）、13（订阅卡一行）、14（节点磁贴）、
> 15（解释性文案）以及追加的「登录设备」卡头对齐。
> This round covers items 6 / 8 / 13 / 14 / 15 plus the login-devices header alignment.

## 复现 / Reproduce

```bash
cd web
npm run build
PHASE=after node screenshots/me-polish/shots.mjs
```

脚本自起静态服务并在 Playwright 内 mock `/api/v1/**`，不需要主控 / 数据库。
Before 截图用同一脚本在改动前执行 `PHASE=before` 生成；断言写在
`after/report.json`（失败时脚本退出码为 1）。Playwright 复用
`.npm-cache/_npx` 的缓存，不新增依赖。

The script serves `web/dist` and mocks `/api/v1/**` inside Playwright; no
controller or database is needed. `PHASE=before` captured the baseline before
the code changes, `PHASE=after` asserts the new contract and writes
`after/report.json` (non-zero exit on failure).

## 读数 / Measurements

| 项目 / Item | 改前 / Before | 改后 / After | 结果 / Result |
|---|---|---|---|
| 390 套餐卡高度 / plan card height | **397.98px** | **334.38px** | **−63.61px**（≥60px ✓） |
| 390 套餐指标列数 / stats columns | 3 | **2（第三格 314px 跨两列）** | ✓ |
| 1440 套餐指标列数 / stats columns | 3 | 3（328px × 3） | 不变 ✓ |
| 390 数字 / number | 24.7 GB（22px 全串） | **22px / 600 / tabular，GB 12px muted** | ✓ |
| 390 订阅卡 / subscription card | 3 行（格式 / 地址 / 更新） | **地址 1 行 + 操作 1 行** | ✓ |
| 1440 订阅卡 / subscription card | 3 行 | **1 行**（格式/地址/复制/二维码中心线同一 y=278.28） | ✓ |
| 节点网格 / node tiles | 竖排列表 | **1440 3 列 / 768 2 列 / 390 1 列** | ✓ |
| 登录设备卡头 / sessions header | 标题左上、按钮右下 | **标题/按钮 top 同为 786.77 / 928.66；按钮右缘 = 内容右缘** | ✓ |
| 横向溢出 / overflow | — | 所有场景文档宽 ≤ 视口 | ✓ |
| 断言 / checks | — | **75/75** | ✓ |

详细数字在 `after/report.json` 的 `metrics` / `checks` 中。
Exact numbers live in `after/report.json`.

## 解释性小字清单 / Explanatory copy inventory

判断标准来自 `AGENTS.md`：删掉这句话，用户会不会做错事或无法理解？
会，就保留（不可逆后果 / 事实边界 / 环境前置）；不会，就删掉。
Rule: keep only destructive consequences, easy-to-misread facts, or
environment prerequisites; delete the rest.

### 删除 / Removed

| key | 改前中文 / old zh | 改前 English / old en | 理由 / Why |
|---|---|---|---|
| `me.overview.desc` | 当前套餐与流量使用情况 | Your current package and traffic usage | 页面标题已说明；纯功能导语，且已无引用 / dead pure-function subtitle |
| `me.packagesHint` | 含生效中与已结束的套餐 | Includes active and finished packages | 死键；列表本身已分「已开通 / 历史」 / dead key, layout already explains |
| `me.todayHint` | 今天 0:00 起累计 | Since 00:00 today | 死键；纯口径说明 / dead key |
| `me.monthHint` | 本月 1 日起累计 | Since the 1st of this month | 死键；纯口径说明 / dead key |
| `me.subscription.formatHint` | 复制、二维码与导入链接都会使用这个格式 | Copy, QR code and import links all use this format | 纯功能说明；选择格式后结果自明 / tooltip explained the feature, not a boundary |
| `me.packagesPage.currentEmptyDesc` | 过期的套餐已归入下方历史。 | Expired packages are listed under package history below. | 纯功能导语；历史区标题已经说明 / pure feature intro |
| `me.packagesPage.historyEmpty` | 暂无历史套餐 | No package history | 死键，且与 historyEmptyLine 重复 / dead duplicate |
| `me.packagesPage.historyEmptyDesc` | 套餐过期后会归入这里。 | Expired packages are listed here. | 用户点名的纯功能介绍 / the exact pattern called out in the brief |
| `me.events.emptyDesc` | 一切正常时这里不会出现记录；断流或恢复后会自动显示。 | Nothing is recorded while everything is healthy; cut-off or restore events appear here automatically. | 纯功能介绍；空态标题「暂无事件」足够 / pure feature intro |
| `me.forwards.emptyDesc` | 新建后，入口地址会显示在这里。 | The entry address appears here after you create one. | 纯功能介绍；「新建转发」按钮已在空态里 / pure feature intro |
| `me.forwards.createDesc` | 选择服务器与目标。 | Choose a server and target. | 表单 label 已逐项说明，纯重复 / redundant form instruction |
| `me.forwards.createdDesc` | 入口地址如下，请复制使用。 | Copy the entry address below. | 地址 + primary「复制」按钮已说明 / address and primary button explain it |
| `me.chains.emptyDesc` | 选择转发链模板并填写目标后，入口地址会显示在这里。 | Pick a forward chain template and enter a target; the entry address will appear here. | 纯功能介绍；空态动作按钮已给出 / pure feature intro |

删除后已 grep 源码确认无引用，并在 `zh-CN.ts` / `en.ts` 同步移除；
`src/components/mePolish.test.mjs` 会对两边字典与源码做回归。
After deletion both dictionaries were grepped for references and the key list is
asserted in `src/components/mePolish.test.mjs`.

### 保留并缩短 / Kept, shortened

| key | 改后中文 / new zh | 改后 English / new en | 为什么保留 / Why keep |
|---|---|---|---|
| `me.subscription.hint` | 修改套餐请联系管理员。 | Contact an administrator to change packages. | 用户点名的管理员边界；删掉「自动更新」的功能尾巴 / named boundary, dropped auto-update tail |
| `me.nodes.desc` | 不显示服务器地址。 | Server addresses are not shown. | 用户点名的隐私边界；删掉「节点来自套餐」的功能导语 / named privacy boundary |
| `me.nodes.emptyDesc` | 请联系管理员开通套餐。 | Ask an administrator to enable a package. | 空态可执行动作；删掉「会自动出现」 / actionable empty state |
| `me.emptyPackagesDesc` | 请联系管理员开通套餐。 | Ask an administrator to enable a package. | 页面级空态动作 / page-level empty action |
| `me.overview.noPackageDesc` | 请联系管理员开通套餐。 | Ask an administrator to enable a package. | 概览空态动作 / overview empty action |
| `me.packagesPage.historyEmptyLine` | 暂无历史套餐。 | No package history yet. | 状态事实；删掉「过期后会归入这里」 / state fact only |
| `me.chains.form.desc` | 入口端口留空由系统分配。 | Leave the entry port empty to assign it automatically. | 环境事实，避免用户以为必须填端口 / environment fact |
| `forwardUsage.meEmptyDesc` | 开启计费的自助转发产生流量后即可看到用量。 | Enable billing on a self-service forward to see its usage. | 空态给出让数据出现的动作，不说「这里会显示」 / actionable empty state |
| `me.forwards.desc` | 入口端口由系统自动分配；关闭开关会暂停转发。 | Entry ports are assigned automatically; turning the switch off pauses forwarding. | 两条事实边界，用户点名的「关闭开关会暂停转发」 / two fact boundaries |
| `me.chains.desc` | 转发链模板与跳数由管理员定义；入口端口可留空由系统自动分配。 | Forward chain templates and hops are defined by the administrator; leave the entry port empty to assign it automatically. | 管理员定义 + 端口自动分配，都是环境事实 / environment facts |

### 未改动：事实边界 / 后果 / 校验 / Kept as-is

| key | 中文 / zh | English / en | 理由 / Why |
|---|---|---|---|
| `me.subscription.resetDesc` | 旧链接会立即失效… | The old link stops working immediately… | 不可逆操作后果 / destructive consequence |
| `me.traffic.chipTitle` | 按 UTC+8 自然日统计 | Counted by UTC+8 calendar day | 口径定义，删掉会误读 / semantic definition |
| `me.overview.overQuota` | 已超出套餐额度，节点将暂停使用 | You have exceeded the package quota; nodes are paused | 状态后果 / consequence |
| `me.nodes.emptyActiveDesc` | 请联系管理员检查套餐范围。 | Ask an administrator to check the package scope. | 可执行动作 / actionable |
| `me.nodes.unavailableDesc` | 当前套餐已过期、用尽或停用；恢复后节点会自动出现，请联系管理员处理。 | Your package is expired, exhausted or disabled. Nodes reappear once it is restored; contact an administrator. | 断流原因 + 恢复条件 / status + action |
| `me.nodes.unavailableCount` | 另有 {n} 个节点暂无法生成配置 | {n} more nodes cannot be configured right now | 数据事实 / data fact |
| `me.forwards.countTrafficHint` | 开启后，这条转发的流量会从 Agent 心跳采样并累加到你的套餐用量。 | When enabled, this forward's traffic is sampled from Agent heartbeats and added to your package usage. | 计费语义易误解 / billing semantics |
| `me.forwards.serverHint` | 只能选择当前套餐允许的服务器。 | Only servers allowed by your current package can be selected. | 为什么选项少 / environment constraint |
| `me.forwards.portAuto` | 入口端口由系统自动分配。 | The entry port is assigned automatically by the system. | 表单没有端口字段，需要事实说明 / why no port field |
| `me.chains.editDesc` | 转发链模板与入口端口由系统固定；换转发链模板请删除后重建。 | The forward chain template and entry port are fixed by the system; delete and recreate to switch templates. | 不可变约束 / immutable constraint |
| `me.chains.enableHint` | 重新启用后会重新分配入口端口，可能与之前不同。 | Enabling allocates a new entry port, which may differ from the previous one. | 端口会变的边界 / port may change |
| `me.chains.disableConfirmDesc` | 停用会从服务器移除该转发链，已连接的客户端立即断开；重新启用时入口端口可能变化。 | Disabling removes this forward chain from the server and disconnects connected clients; the entry port may change when you re-enable it. | 破坏性后果 / destructive consequence |
| `sessions.emptyDesc` | 当前设备是唯一在线的会话。 | The current device is the only active session. | 空态事实，不是功能导语 / state fact |
| `me.forwards.serverEmptyDesc` | 当前套餐没有授权任何服务器用于自助转发，请联系管理员。 | Your current package does not allow any server for self-service forwards; contact an administrator. | 不可建原因 + 动作 / blocker + action |
| `me.chains.unsupportedDesc` / `noTemplateDesc` / `exhaustedDesc` / `stockDesc` | 请联系管理员 / 删除后可再建 / 存量仍可管理… | Ask an administrator / delete an unused one / existing ones can still be managed… | 阻塞原因 + 下一步 / blocker + next step |
| `me.forwards.deleteDesc` / `me.chains.deleteDesc` | 删除后入口地址立即失效，且无法恢复… | The entry address stops working immediately and cannot be recovered… | 不可逆操作后果 / destructive consequence |
| `me.*.form.*Range` / `*Required` | 端口范围 / 必填校验 | Port range / required validation | 校验规则 / validation |

## 截图 / Screenshots

所有截图在 `before/`（改前）与 `after/`（改后）；同名的并排 / 上下对照图在根目录。
All shots live in `before/` and `after/`; side-by-side / stacked comparisons are in this folder.

| 文件 / File | 内容 / Contents |
|---|---|
| `plan-card-390-compare.png` | 390 套餐卡：398px → 334px，三格 → 两列（第三格跨列）/ plan card before/after |
| `overview-390-compare.png` | 390 概览整页：套餐卡变矮，流量卡上移 / full 390 overview |
| `subscription-card-1440-compare.png` | 1440 订阅卡：三行 → 一行 / subscription, three rows to one |
| `subscription-390-compare.png` | 390 订阅：地址一行、操作一行；文案删减 / 390 subscription and copy trim |
| `nodes-card-1440-compare.png` | 节点：竖排列表 → 3 列磁贴 / nodes list to 3-col tiles |
| `after/plan-card-{1440,390}-{dark,light}.png` | 套餐卡近景 / plan card close-ups |
| `after/traffic-card-{1440,390}-{dark,light}.png` | 流量卡近景（布局未改）/ traffic card close-ups (layout unchanged) |
| `after/login-devices-{1440,390}-dark.png` | 登录设备卡：标题左、按钮右同一行 / sessions header |
| `after/{overview,subscription,packages,forwards}-{1440,390}-{dark,light}.png` | 四页整页 / full pages |
| `after/empty-*.png` | 空态文案对照 / empty-state copy |
| `after/nodes-card-768-dark.png` | 768 两列磁贴 / 2-col tiles at 768 |
| `before/` | 同角度改前基线 / same baseline shots |

> 截图使用 mock 数据（6 个节点、2 条转发、2 条链、2 张历史套餐），
> 不依赖真实数据库；长订阅地址刻意用了 120 字符 token 验证截断。
> Shots use deterministic mocks; the subscription URL is deliberately long.

## 断言 / Assertions

`after/report.json`：**75/75 passed**。

- 390 套餐卡高度 397.984 → 334.375（−63.61px，≥60px）；
- 390 指标 `grid-template-columns` 2 列，第三格宽 = 父容器宽 314px；1440 仍 3 列；
- 套餐卡 4 个数字均为 `22px / 600 / tabular-nums`，单位 12px muted；
- 390 登录设备标题 top = 按钮 top = 928.66，按钮右缘 350 = 内容右缘 350；
  1440 标题/按钮 top 同为 786.77，按钮右缘 1332 = 内容右缘 1332；
- 1440 订阅格式/地址/复制/二维码中心线均为 y=278.28，地址 `nowrap + ellipsis`，
  复制按钮 `bg-primary`；390 地址一行、操作一行；
- 节点网格 1440 3 列 / 768 2 列 / 390 1 列，6 枚磁贴都含节点名、协议、服务器名；
- 被删文案在修正后不在 DOM；保留的「不显示服务器地址」「修改套餐请联系管理员」
  「入口端口由系统自动分配」「关闭开关会暂停转发」仍在 DOM；
- 所有场景无横向溢出、无 console / page 错误。

English: 75/75 checks pass — plan card height drop, 2/3-column metrics, 22px
numbers with 12px muted units, single-row subscription at 1440 and two rows at
390 with truncation + primary copy, 3/2/1-column node tiles, sessions header
alignment, removed/kept copy DOM checks, no overflow and no console errors.

## 说明 / Notes

- 只改 `web/`（含 `web/screenshots/`）；未改 Rust、未 commit、未发版。
- 流量卡与会话卡的布局结构未改；流量卡只是总量数字随 #6 换成 22px 字阶。
- 390 套餐卡：环由 136px 收紧到 120px、卡片内边距 14px；三格脚注
  （剩余 % / 日均倍数 / 7 天总量）在 <sm 隐藏，桌面恢复。这是为了在
  不挤字的前提下把卡片压到 334px；主数字、标签、到期行都保留。
  On mobile the ring tightens to 120px, padding to 14px and the three data
  footnotes hide below `sm`; labels, primary values and the expiry row stay.
- 数字组件 `components/me/MeNumber.tsx` 是唯一入口；`lib/meNumbers.ts`
  负责拆分数值/单位，便于单测。
- Only `web/` changed (including screenshots); no Rust edits, no commit, no release.
