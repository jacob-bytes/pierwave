# 视觉与交互方向

不复刻妙妙屋X。基线是 **shadcn/ui（radix-nova 预设）** 的克制感，加一点「有生命」的细节：
动效短、幅度小、只在状态变化时出现。目标观感：像一个 2025 年的专业运维工具，而不是后台模板。

## 一、色彩

全部走 CSS 变量（`--background` / `--foreground` / `--card` / `--border` / `--muted` / `--ring` / `--primary`），
禁止在组件里写死颜色值。默认深色，亮色通过 `[data-theme="light"]` 覆盖同一批变量；**新增亮色样式必须限定在 `light:` 或 `[data-theme=light]` 下**，暗色基线（`:root, .dark`）不动。

| 角色 | 暗色（`:root, .dark`，oklch） | 亮色（`[data-theme=light]`，oklch） | 用途 |
|---|---|---|---|
| background | `0.145 0.004 285` | `0.979 0.003 264.5` | 页面底；亮色下为内容画布 |
| card | `0.175 0.005 285` | `1 0 0` | 卡片 / 表格；亮色下也用于侧栏、顶栏 |
| foreground | `0.965 0.003 285` | `0.253 0.03 267.4` | 正文 |
| muted-foreground | `0.70 0.015 285` | `0.52 0.035 265.1` | 次要文本 |
| primary | `0.662 0.179 264.6` | `0.424 0.199 265.638` | 主按钮、选中态、链接、焦点、图表与进度条（交互 / 数据） |
| success | `0.73 0.16 152` | `0.52 0.14 152` | 亮色在线 / 健康圆点、正向状态；暗色在线点保留 primary |
| warning | `0.82 0.16 80` | `0.53 0.146 49` | 告警、降级、即将到期 |
| destructive | `0.62 0.2 25` | `0.57 0.208 25.3` | 删除、离线、错误 |
| border | `1 0 0 / 8%` | `0.94 0.009 264.5` | 1px 分隔；亮色卡片另加极轻落影 |

规则：

1. **一屏最多一个 primary 实心按钮**；概览 / 设置等默认 tabs 的选中态保持实心深蓝胶囊（本轮明确保留），不把页签重新改成浅色胶囊。
2. **亮色语义**：蓝色只做交互与数据；绿色表示在线 / 健康 / 正向状态。带圆点的状态胶囊（服务器 Online、用户 Active、公开状态）用**白底描边 + 绿色圆点**；无圆点的正向状态（套餐 active、订单 paid / fulfilled、订阅 bound）用 **5% 绿底 + 绿色文字**；警示 / 错误色不变。暗色维持原有品牌蓝在线点与状态胶囊。
3. **暗色不动**：亮色精修用 `light:` 或 `dark:` 回退表达，暗色 token 与组件底色保持原基线。
4. KPI 继续使用 28px 大数字与紧凑表格；亮色只把图标块收为中性并把数字字重提到 semibold，字号与密度不变。
5. **数据系列不借用警示色**：亮色下累计线 / 第二条数据系列使用 `--chart-secondary`（解析为 `--chart-4` 蓝紫），`warning` / `destructive` 只表达告警、降级与错误；暗色仍解析为原 warning 橙，保持基线。
6. **地图 / 地球语义**：亮色下在线为绿色实心点、部分离线为琥珀空心圈、离线为红点；主控连线（数据）保持品牌蓝。图例使用“实心点 / 空心圈 / 红点”的形状描述，不写死颜色名；暗色保留品牌蓝在线 / 部分离线圈。

**English.** All colours come from CSS variables (`--background` / `--foreground`
/ `--card` / `--border` / `--muted` / `--ring` / `--primary`). Dark is the default; light
overrides the same variables through `[data-theme="light"]`. Light-only polish
must be scoped with `light:` or `[data-theme=light]`; never change the dark
baseline (`:root, .dark`).

Colour rules: at most one solid primary button per screen; the default
overview/settings tabs keep their solid deep-blue active pill (explicitly
retained). In light mode, blue is reserved for interaction and data, while green
marks online / healthy / positive states: status chips with a dot (Server
Online, User Active, public status) use a white outline chip plus a green dot;
text-only positive chips (package active, order paid / fulfilled, subscription
bound) use a 5% green tint with green text. Warning and error colours stay
unchanged. Dark keeps its existing brand-blue online dots and status chips.
KPI values stay 28px and tables stay compact; light only neutralises the KPI
icon tile and raises the value weight to semibold — no size or density change.
Charts never borrow warning/error colours for neutral data series: in light,
cumulative and secondary data lines use `--chart-secondary` (resolved to
`--chart-4` violet); in dark it still resolves to the original warning orange.
On maps and the globe in light, online is a green filled dot, partial offline an
amber hollow ring and offline a red dot; the master connection arc stays brand
blue as data. Legends describe the shape (filled dot / hollow ring / red dot)
rather than naming a colour; dark keeps its brand-blue online/partial rings.

## 二、形状与密度

- 圆角 `--radius: 0.75rem`；卡片 `rounded-xl`（由 token 派生），按钮 / 输入 `rounded-md`，徽章全圆。
- 表格行高 40px，`text-sm`，表头 `text-xs uppercase tracking-wide text-muted-foreground`。
- 宽屏核心表格按列优先级收纳，**1440 起 Servers（10 列）与 Forward chains（8 列）完整显示且不横向滚动**：1280–1439 收起 Servers 的最后心跳 / Agent 版本，以及 Forward chains 的策略徽标；Servers 的「模式 + 配置版本」推迟到 1680。链名与策略徽标只铺第一个，其余收成 `+N`（完整标签在 title）；Entry / Target 用 11px 等宽并截断进 title；状态详情在桌面行收进 title，移动卡片保持完整。气泡提示（“左右滑动查看更多”）只在真正溢出时出现。
- 卡片用 1px ring（`ring-foreground/10`）+ 极轻落影 `shadow-card`；亮色下可交互卡片 hover 抬升到 `shadow-card-hover`，弹层使用 `shadow-pop`；暗色保持原有阴影，不跟随亮色加厚。
- 亮色壳层：侧栏与顶栏纯白，内容画布用 `--background`，卡片纯白；暗色保持「侧栏同底、内容抬一档」的原分层。
- 间距走 4 的倍数，页面内边距 24px，卡片内 16–20px。

**English**: Cards use a 1px ring (`ring-foreground/10`) plus the very light
`shadow-card` elevation. In light mode, interactive cards lift to
`shadow-card-hover` on hover and overlays use `shadow-pop`; dark keeps its
existing shadows. The light shell uses white sidebar and header over a cool
`--background` canvas with white cards; dark keeps its original “sidebar on the
page ground, content lifted” layers.

Wide tables are prioritised by column so that at **1440** the Servers table (10
columns) and Forward chains table (8 columns) fit without horizontal scrolling:
at 1280–1439 the Servers heartbeat / agent-version columns and the Forward
chains strategy chips are collapsed, and Servers’ mode + config-version columns
wait until 1680. Chain names and strategy chips show the first badge plus `+N`
(the full list lives in the title); Entry / Target use 11px monospace with
ellipsis and a title; status details live in the row title on desktop while
mobile cards stay complete. The “swipe to see more” hint only appears when a
table genuinely overflows.

## 三、字号 / Typography

字号负责第一层主次，但**不是唯一手段**；到 11px 就停止继续缩小，改用颜色与字重
区分层级。全站字阶固定为四档：

| 用途 | 字号 | 说明 |
|---|---|---|
| 图表刻度 / 极密数字标签 | **11px** | 全站下限：任何 UI 文字不得低于 11px |
| 常用辅助信息 | **12px** | 行内元信息、时间戳、说明、图例正文；语义类 `.type-micro` |
| 需要被读的次要数据 | **13px** | 列表第二行、表格非主列数据、详情字段值、空态/错误态正文 |
| 正文 / 表单 label | **14px** | `text-sm`，保持现状，不因密度缩小 |

规则：

1. **最小 11px**：任何 UI 文字不得低于 11px（recharts 刻度可以正好 11px）；
   不接受 8 / 9 / 10px，也不设「极小图例」白名单。
2. **常用辅助信息 12px**：行内元信息、时间戳、说明、图例正文统一 12px；
   密集场景用 `.type-micro`（12px + 0.01em 字距），不要再临时写更小字号。
3. **正文 14px**：正文与表单 label 保持 14px，不缩小。
4. **13px 用于「需要被读的次要数据」**：列表第二行（服务器 IP / 端口 / 分组、
   链路路由与最近样本、转发目标、用户/套餐次要字段）、表格非主列数据
   （心跳时间、版本、延迟等）、详情字段值（最近样本、探测次数、窗口丢包）
   以及空态/错误态正文。图表刻度、图例、Badge 内部文字和表头仍保持 11–12px。
5. **层级靠颜色与字重，不靠继续缩小字号**：低对比用 `text-muted-foreground`，
   强调用 `font-medium` / `text-foreground`，而不是 10px 灰字。

源码级约束：`web/src/components/typeFloor.test.mjs` 扫描 `web/src`，禁止
`text-[8px]` / `text-[9px]` / `text-[10px]` 与 `fontSize: 9|10`；新增字号必须
落在这四档内。放大字号后若列宽 / 折叠标签 / Badge / tooltip 被截断，优先调
列宽与最小宽度，不把字缩回去。

**English**: Type carries the first layer of hierarchy but is **not the only
tool**; stop shrinking at 11px and switch to colour and weight. The scale has
four steps:

| Purpose | Size | Notes |
|---|---|---|
| Chart ticks / very dense numeric labels | **11px** | global floor: no UI text below 11px |
| Common supporting text | **12px** | inline metadata, timestamps, descriptions, legend body; `.type-micro` |
| Secondary data meant to be read | **13px** | list second line, non-primary table data, detail field values, empty/error body |
| Body / form labels | **14px** | `text-sm`, unchanged, never reduced for density |

Rules:

1. **11px minimum**: no UI text below 11px (recharts ticks may be exactly
   11px). 8 / 9 / 10px are not allowed, and there is no "tiny legend" exemption.
2. **12px for common supporting text**: inline metadata, timestamps,
   descriptions and legend body are 12px; use `.type-micro` (12px + 0.01em
   tracking) in dense spots instead of inventing a smaller size.
3. **14px body**: body copy and form labels stay at 14px.
4. **13px for secondary data meant to be read**: list second lines (server
   IP / port / group, chain route and latest sample, forward target, user and
   package secondary fields), non-primary table data (heartbeat time, version,
   latency), detail field values (latest sample, probe count, window loss) and
   empty/error body copy. Chart ticks, legends, text inside badges and table
   headers stay at 11–12px.
5. **Hierarchy through colour and weight, not smaller type**: use
   `text-muted-foreground` for lower contrast and `font-medium` /
   `text-foreground` for emphasis, never 10px grey text.

The source-level guard `web/src/components/typeFloor.test.mjs` scans `web/src`
and rejects `text-[8px]` / `text-[9px]` / `text-[10px]` and `fontSize: 9|10`.
When the larger type truncates a column, fold label, badge or tooltip, widen the
column or its minimum width — do not shrink the text back.

### 画布缩放与字号下限 / Canvas zoom and the type floor

**中文**：拓扑画布（React Flow）默认 **适应窗口**：按内容包围盒 + **24px**
内边距计算缩放并居中，打开时就能看到全部列与行；「适应窗口」按钮与首屏完全
一致。卡片字号以 **100% 为基准**：卡片标题 **13px**，状态、卡片第二行与时延
药丸 **12px**（全站下限仍是 11px），画布缩放后字号按比例显示。缩放范围
**0.4–1.6**（按钮按 25% 整档步进），自适应缩放最低 0.4、最高 100%：内容再大
也只缩到 0.4，内容很小时不放大超过 100%。当自适应缩放 **<0.9** 时，缩放栏旁
显示「已缩小到 X%，可点击 + 放大」的轻提示，界面始终给出当前百分比；因此
**不再承诺默认缩放 ≥0.9**。列间距 **80px**，卡片 **192×64**；画布高度上限
**min(640px, 视口高度 × 0.52)**，避免把弹窗撑到看不见标题。缩到 0.4 仍放不下、
或用户放大后，右侧 / 下方还有内容时画布边缘渐隐并显示「右侧还有 N 列」/
「下方还有内容」，点击平移一屏；渐隐只盖内容，右下角的 React Flow 署名始终
在渐隐之上、保持可读可点。同一竖线超过 **6 个**时延药丸默认隐藏，悬停该竖线
或聚焦药丸才显示。**触屏只保留按钮缩放；Safari 的捏合手势未验证**，不承诺
画布内双指缩放。React Flow 的署名保留，**12px + 中性 muted 灰**（不跟随强调色），
不隐藏，也不低于 11px。

每列顶部有一条 **32px** 高的列头：从顶端 **24px** 处开始、与卡片同宽，卡片从
**56px** 起；列名与台数（目标列写「个」）都在这里给出，折叠时写 `4 / 7 台`。
卡片第二行只保留链数与用户数，不再重复列名（列头已经说明）；aria-label 与
折叠卡 tooltip 仍带列名。列头随画布缩放平移，**不可点击、不可 Tab、不参与高亮**，
右缘 / 下缘提示只按卡片判断。连线宽度 **1.5–4**（按链数），脉冲亮划 = 线宽 × **0.7**
且不粗于线，连接点半径 **2**、描边 **1.2**。

**English**: The topology canvas (React Flow) defaults to **fit to view**: the
zoom is derived from the content bounding box plus a **24px** padding and the
result is centred, so every column and row is visible on open; the "Fit to view"
button behaves exactly like the initial view. Card type is measured at **100%**:
**13px** card titles and **12px** for status, the card's second line and the
latency pill (11px is still the global floor), and it scales proportionally with
the canvas. Zoom is limited to **0.4–1.6** (buttons step in whole 25% steps);
fit stops at 0.4 on the low end and at 100% on the high end, so large graphs
shrink only to 0.4 and small ones never enlarge past 100%. When the fit zoom is
**<0.9**, a lightweight hint next to the zoom bar reads "Zoomed to {percent}%;
use + to zoom in", and the current percentage is always shown — the UI no longer
promises a default **≥0.9**. Columns are **80px** apart with **192×64** cards;
the canvas height is capped at **min(640px, viewport height × 0.52)** so it never
pushes the dialog title off screen. When content still overflows at 0.4, or after
the user zooms in, the right edge fades and shows "{n} more columns" while the
bottom edge shows "More content below"; clicking pans one screen. The fades
cover only the content, so the React Flow attribution in the bottom-right corner
always stays above them and remains readable and clickable. More than **6**
latency pills on one vertical rail are hidden by default and appear on rail hover
or pill focus. **Touch devices keep button zoom only; Safari pinch gestures are
unverified**, so in-canvas two-finger zoom is not promised. The React Flow
attribution stays visible at **12px in neutral muted grey** (never the accent
colour), never hidden, never below 11px.

Each column starts with a **32px** header at y **24px**, the same width as a
card, and cards begin at **56px**. The header carries the column name and the
node count ("targets" on the target column), or `4 / 7 nodes` when folded. The
card's second line keeps only chains and users and no longer repeats the column
name (the header does); the aria-label and the folded-card tooltip still include
it. Headers scale and pan with the canvas, are **not clickable, not tabbable
and never highlighted**, and the right/bottom hints count cards only. Links are
**1.5–4px** wide by chain count, the pulse stroke is **0.7×** the link width and
never wider than the link, and the connection dots are **r 2** with a **1.2**
stroke.

### 链路详情复用画布 / The chain detail reuses the canvas

**中文**：链路详情弹窗的「完整链路」复用模板拓扑的 React Flow 画布，但走
**紧凑尺寸档**：卡片 **136×60**、列距 **60**、行距 **12**、内边距 **16**、
列头 **32**、时延药丸 **56×18**、画布最低 **160px**；自适应缩放最低
**0.9** —— 内容再大也只缩到 90%，右侧出现「右侧还有 N 列」的平移入口。
每台成员一张卡、按跳成列、直角折线；**每段一个药丸**，显示该段时延与
丢包，多成员组的估算段在数值前加 `≈`。默认点亮**首选路径**（多成员列里
`server_id` 匹配的那台，缺失时第一台），其余卡片与连线压到 **35%**；
点亮连线带 **1s** 前进虚线，`prefers-reduced-motion` 下静止。目标卡与
未知状态不画状态点，目标卡是虚线框并显示「链目标」。一列超过 4 台仍折叠
成 4 + 1 张卡，列头写 `4 / 6 台`，有展开时给「恢复默认」。

**English**: The "Full chain" section of the chain detail dialog reuses the
template topology React Flow canvas in a **compact size class**: **136×60**
cards, **60** column gap, **12** row gap, **16** padding, **32** column header,
**56×18** latency pills and a **160px** canvas floor. Fit-to-view bottoms out
at **0.9**, so a long chain never shrinks below 90%; the right edge then offers
"{n} more columns" to pan. Every member gets a card, columns follow the hops and
links are orthogonal; there is **one pill per segment**, showing that
segment's latency and loss, with `≈` in front of estimated multi-member
segments. The **preferred path** is lit by default (the member whose
`server_id` matches, else the first one), while every other card and link drops
to **35%**; lit links carry a **1s** forward dashed march that becomes static
under `prefers-reduced-motion`. Target cards and unknown states draw no status
dot; the target card is dashed and reads "Chain target". Columns with more than
4 members still fold to 4 + 1 cards and the header reads `4 / 6 nodes`, with
"Reset view" once anything is expanded.

## 四、动效（「灵动」的唯一来源）

时长 150–220ms，`ease-out`；位移动画不超过 4px；锚定浮层沿用自身的 8px 滑入、
Sheet 沿用 2.5rem，均不计入此限；Toast 的 8px 滑入同理。只用在这几处：

1. 页面/卡片进入：`opacity 0→1` + `translateY(4px→0)`，120ms。
2. 行 hover：背景 `bg-muted/40`，80ms。
3. 按钮按下：`scale(0.98)`，100ms。
4. Toast：从右上角滑入 8px，带轻微 spring（sonner 默认即可）。
5. 状态点：在线时 2s 一次的柔和呼吸（`opacity 1→0.55`），离线不动。
6. 骨架屏：shimmer 1.2s 循环。
7. 浮层进出：进入 200ms、退出 150ms，`ease-out-soft`；居中弹层（Dialog /
   AlertDialog）落下 4px，锚定浮层（Dropdown / Popover / Select）沿所在方向
   滑入 8px，Sheet 从边缘滑入 2.5rem。Tooltip 保持轻快：进 150ms、出 100ms。
8. 选中指示器：复选框对勾 / 单选圆点 / 开关滑块 200ms、`ease-spring`，从
   50% 缩放 + 透明到 100%；未选中时 `opacity: 0` 且 `aria-hidden`，不新增
   可聚焦节点。
9. 列表行按下：`bg-muted/60`；行尾箭头在 hover 与键盘 `:focus-visible` 时
   同样右移 2px，按下不改变任何静止画面。
10. 选中指示器滑动：tab、分段控件、二级子页与侧栏导航共用一个
    `SlidingIndicator`。实心胶囊（pill）与选中项同尺寸、同偏移；下划线
    （underline）与选中项同宽、高 2px、贴容器底边；`left/top/width/height`
    200ms `ease-out-soft`。首次出现、以及容器从隐藏变可见时不滑（位置先
    落定，下一帧才启用过渡）；`prefers-reduced-motion` 下没有过渡。选中
    底色 / 边框 / 阴影 / 下划线只由指示器画，触发器本身不再各自涂色。
11. KPI 数值淡入：数字的 `key` 变化（值真的变了）时重挂载并播放 150ms
    `value-settle`（`opacity 0.55→1`）；拿回同样的数字不重播、不闪。外层
    卡片 / 链接不重挂载，布局不跳。
12. 图表入场：首次挂载时 220ms `ease-out` 生长一次；入场完成后再次刷新
    数据直接呈现终值，不重播。空数据不触发 `animationend` 时用 620ms
    兜底；`prefers-reduced-motion` 下首帧即终值。

禁止：整屏渐变、发光、弹跳、超过 300ms 的过渡、滚动视差。
唯一的过冲例外是第 8 条的选中指示器；整屏渐变的例外见下（登录页整屏径向光晕）。

### 动效契约（英文）/ Motion contract (English)

Duration 150–220ms, `ease-out`. Displacement animations stay at or under 4px;
anchored overlays keep their own 8px slide-in, sheets their 2.5rem, and the
Toast its 8px entry — none of these count against that limit. Motion is used
only here:

1. Page / card entrance: `opacity 0→1` + `translateY(4px→0)`, 120ms.
2. Row hover: `bg-muted/40`, 80ms.
3. Button press: `scale(0.98)`, 100ms.
4. Toast: slides in 8px from the top-right with a slight spring (sonner defaults).
5. Status dot: a soft 2s breathing `opacity 1→0.55` when online; offline dots stay still.
6. Skeleton: a 1.2s shimmer loop.
7. Overlays: 200ms in, 150ms out, `ease-out-soft`. Centered dialogs (Dialog /
   AlertDialog) drop 4px; anchored overlays (Dropdown / Popover / Select) slide
   8px in from their side; sheets slide 2.5rem in from the edge. The Tooltip
   stays light and quick: 150ms in, 100ms out.
8. Selection indicators: checkbox tick / radio dot / switch thumb use 200ms
   `ease-spring`, scaling in from 50% while fading in; when unselected they stay
   at `opacity: 0` and `aria-hidden` and never add a focusable node.
9. List-row press: `bg-muted/60`. The trailing arrow also nudges 2px right on
   hover and keyboard `:focus-visible`; pressing changes no resting frame.
10. Sliding selection indicator: tabs, segmented controls, sub-page tabs and
    the sidebar share one `SlidingIndicator`. The pill matches the selected
    item's offset and size; the underline matches its width, is 2px tall and
    sits on the container's bottom edge; `left/top/width/height` animate over
    200ms `ease-out-soft`. It never slides on first appearance or when the
    container goes from hidden to visible (position first, transitions enabled
    on the next frame); under `prefers-reduced-motion` there is no transition.
    The selected background / border / shadow / underline are painted only by
    the indicator; triggers no longer paint their own.
11. KPI value fade: when a number's `key` changes (the value actually changed),
    the node remounts and plays `value-settle` — `opacity 0.55→1` over 150ms.
    The same number never replays or flashes, and the enclosing card / link does
    not remount, so the layout never jumps.
12. Chart entrance: the first mount grows over 220ms `ease-out`; once entered,
    later data refreshes show the final value immediately and never replay the
    animation. When empty data never fires `animationend`, a 620ms timeout
    settles it; under `prefers-reduced-motion` the first frame is the final
    value.

Forbidden: full-screen gradients, glow, bounce, transitions over 300ms, scroll parallax.
The only overshoot exception is the selection indicator in item 8; the full-screen
gradient exception follows (login-page radial glow).

### 例外：登录页允许整屏径向光晕 / Exception: full-screen radial glow on the login page

**中文**：`/login` 是唯一允许整屏渐变（同时也就是唯一允许「发光」）的一屏。
使用一到两层 `primary` 低透明度的 `radial-gradient`（`.auth-glow`，`inset-0`），
不引入第二种颜色，不加动画。

- 理由：登录页是用户进入产品的第一印象，需要一层品牌氛围；它是全站唯一
  只承载品牌、不承载信息的页面，渐变不会与数据抢注意力。
- 约束：**只此一处，不得扩散**到控制台或其它页面；光晕层必须
  `pointer-events: none` + `aria-hidden="true"`，不遮挡、不拦截交互；亮/暗
  主题各自取值（暗色不过亮、亮色不过蓝），表单文字与背景对比度不得低于
  4.5:1；`prefers-contrast: more` 下降低不透明度；不新增动画，未来若加动效
  必须尊重 `prefers-reduced-motion`。

**English**: `/login` is the only screen allowed to use a full-viewport gradient
(and therefore the only place where a "glow" is allowed). Use one or two
low-opacity `primary` `radial-gradient` layers (`.auth-glow`, `inset-0`) with no
second color and no animation.

- Why: the login screen is the product's first impression and needs a layer of
  brand atmosphere; it is the only screen that carries brand and no
  information, so the gradient never competes with data.
- Constraints: **this one place only — never spread it** to the console or any
  other page; the glow layer must set `pointer-events: none` and
  `aria-hidden="true"` so it never blocks or intercepts interaction; light and
  dark themes get their own strength (not too bright in dark, not too blue in
  light) and form text must stay at or above 4.5:1 against its background;
  reduce opacity under `prefers-contrast: more`; add no animation, and any
  future motion must respect `prefers-reduced-motion`.

## 五、组件策略

- 一律用 `@/components/ui/*`（shadcn 生成），业务里**不手写** Button/Dialog/Toast。
- 组合优先：`Card` + `Table` + `Badge` 拼页面，不新造布局组件。
- 反馈三件套：操作成功用 toast（sonner），失败用 toast + 表单内联错误，破坏性操作用 `AlertDialog` 二次确认。
- 每个列表页必须实现四态：loading（骨架）/ empty（一句话 + 主操作）/ error（可重试）/ 正常。

## 六、文案

- 简体中文，动词开头，不用感叹号，不用「亲」。
- 错误信息说「为什么 + 怎么办」：`Token 已失效，请在服务器页重新生成` 而不是 `错误 401`。
- 数字带单位与千分位；时间优先相对时间（`3 分钟前`），hover 显示绝对时间。
