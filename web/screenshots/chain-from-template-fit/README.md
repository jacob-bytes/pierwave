# 「从模板创建转发链」弹窗宽度与溢出验收

**中文**：1440 / 390、亮暗下，管理员「从模板创建转发链」弹窗的截图与读数。

- `template-dialog-{1440,390}-{light,dark}.png`：默认选中八跳长路径模板时的弹窗整体；
- `template-dialog-short-path-{1440,390}-{light,dark}.png`：切到三跳短路径模板；
- `template-dropdown-{1440,390}-{light,dark}.png`：模板下拉展开（含超长模板名）；
- 弹窗 `sm:max-w-[640px] overflow-hidden`（sm 起 640，窄屏保留 2rem 边距），
  1440 下实测宽 640，390 下 = 视口 - 32；
- 弹窗 `scrollWidth == clientWidth`，无任何子元素右缘超出弹窗；
- 服务器序列 `line-clamp-2 break-words`：长路径换行（≥2 行）、无横向滚动，
  完整路径保留在 `title`；
- 模板下拉触发器 `w-full min-w-0`，选项名称截断并保留 title；
- 目标地址 / 目标端口行在弹窗内；
- 页脚按钮完全落在弹窗内，1440 下右对齐；
- 页面无横向溢出。

**English**: Evidence for the admin "Create from template" chain dialog at
1440 / 390 in light and dark.

- `template-dialog-{1440,390}-{light,dark}.png`: the dialog with the default
  eight-hop long-path template;
- `template-dialog-short-path-{1440,390}-{light,dark}.png`: switched to the
  three-hop short-path template;
- `template-dropdown-{1440,390}-{light,dark}.png`: the template select open,
  including the over-long template name;
- The dialog uses `sm:max-w-[640px] overflow-hidden` (640 from the sm
  breakpoint, 2rem gutter below it); measured 640 at 1440,
  viewport-32 at 390;
- `scrollWidth == clientWidth` on the dialog, and no descendant crosses its right
  edge;
- The server sequence uses `line-clamp-2 break-words`: the long path wraps to at
  least two lines, never scrolls horizontally, and the full path stays in
  `title`;
- The template trigger is `w-full min-w-0`; option names truncate and keep a
  title;
- The target host / port row stays inside the dialog;
- Footer buttons stay inside the dialog and are right aligned at 1440;
- No horizontal page overflow.

Generated: 2026-12-08T00:36:27.114Z
Checks: 220/220 passed
