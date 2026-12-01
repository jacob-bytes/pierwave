# 新建转发链 / 新建转发 弹窗宽度与溢出验收

**中文**：1440 / 390、亮暗下，两个自助创建弹窗的截图与读数。

- `chain-dialog-{1440,390}-{light,dark}.png`：默认选中八跳长路径模板时的弹窗整体；
- `chain-dialog-short-path-{1440,390}-{light,dark}.png`：切到三跳短路径模板；
- `chain-dropdown-{1440,390}-{light,dark}.png`：模板下拉展开（含超长模板名 / 状态点）；
- `forward-dialog-{1440,390}-{light,dark}.png`：新建转发弹窗；
- `forward-dropdown-{1440,390}-{light,dark}.png`：转发服务器下拉展开；
- 弹窗 `w-full sm:max-w-[640px] overflow-hidden`（sm 起 640，窄屏保留 2rem 边距），
  1440 下实测宽 640，390 下 = 视口 - 32；
- 弹窗 `scrollWidth == clientWidth`，无任何子元素右缘超出弹窗；
- 模板路径 `line-clamp-2 break-words`，长路径换行（≥2 行）、无横向滚动；
- 模板下拉触发器 `w-full min-w-0`，选项名称截断、状态点与小字留在选项内；
- 页脚按钮完全落在弹窗内，1440 下右对齐；
- 页面无横向溢出。

**English**: Evidence for the two self-service create dialogs at 1440 / 390 in
light and dark.

- `chain-dialog-{1440,390}-{light,dark}.png`: the chain dialog with the default
  eight-hop long-path template;
- `chain-dialog-short-path-{1440,390}-{light,dark}.png`: switched to the
  three-hop short-path template;
- `chain-dropdown-{1440,390}-{light,dark}.png`: the template select open, with
  the over-long template name and status dot;
- `forward-dialog-{1440,390}-{light,dark}.png`: the forward dialog;
- `forward-dropdown-{1440,390}-{light,dark}.png`: the forward server select open;
- The dialog uses `w-full sm:max-w-[640px] overflow-hidden` (640 from the sm
  breakpoint, 2rem gutter below it); measured 640 at 1440,
  viewport-32 at 390;
- `scrollWidth == clientWidth` on the dialog, and no descendant crosses its right
  edge;
- The template path uses `line-clamp-2 break-words`, wraps to at least two lines
  and never scrolls horizontally;
- The template trigger is `w-full min-w-0`; option names truncate and the status
  dot / summary stay inside the option;
- Footer buttons stay inside the dialog and are right aligned at 1440;
- No horizontal page overflow.

Generated: 2026-12-01T11:55:04.439Z
Checks: 294/294 passed
