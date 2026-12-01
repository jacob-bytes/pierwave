import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * 「新建转发链」弹窗宽度契约。
 *
 * 事故：模板路径用 `truncate`（nowrap）时，它的 min-content 是一整行宽度；
 * 弹窗是 `grid`，子项自动最小尺寸为 auto，于是轨道被顶到 541px（> 512px 的
 * 弹窗），下拉触发器 / 页脚按钮全部溢出到弹窗右外侧，背后卡片透出来。
 *
 * 所以这里锁四件事：
 * 1. 弹窗有确定宽度 + `overflow-hidden`；
 * 2. 每个 grid / flex 行都有 `min-w-0`，不再被内容顶宽；
 * 3. 路径是可换行文本（`break-words`），不再 nowrap；
 * 4. 下拉触发器 `w-full min-w-0`，页脚按钮留在弹窗内。
 */
const CHAIN_DIALOG = "components/me/MyChainFormDialog.tsx";

test("chain dialog pins a 640px width and clips overflow", () => {
  const source = read(CHAIN_DIALOG);
  // shadcn 的 DialogContent 自带 `w-full max-w-[calc(100%-2rem)] sm:max-w-sm`；
  // 这里必须用 sm: 前缀覆盖，390 下仍留 2rem 边距。
  assert.match(
    source,
    /<DialogContent className="[^"]*sm:max-w-\[640px\][^"]*">/,
    "chain dialog must cap at 640px from the sm breakpoint up",
  );
  assert.match(
    source,
    /<DialogContent className="[^"]*\boverflow-hidden\b[^"]*">/,
    "chain dialog must clip overflow so nothing paints outside its edge",
  );
  assert.doesNotMatch(
    source,
    /<DialogContent[^>]*\bw-fit\b/,
    "chain dialog must not size itself to its content",
  );
});

test("chain dialog rows shrink instead of widening the dialog", () => {
  const source = read(CHAIN_DIALOG);
  // grid 子项的自动最小尺寸是 auto：没有 min-w-0 就会被 nowrap 内容顶宽。
  assert.match(
    source,
    /<form\s+id="my-chain-form"\s+className="min-w-0 /,
    "the form (a grid item) needs min-w-0",
  );
  assert.match(
    source,
    /<DialogHeader className="[^"]*\bmin-w-0\b/,
    "the header (a grid item) needs min-w-0",
  );
  assert.match(
    source,
    /<DialogFooter className="[^"]*\bmin-w-0\b/,
    "the footer (a grid item) needs min-w-0",
  );
  assert.match(
    source,
    /className="grid min-w-0 gap-4 sm:grid-cols-\[1fr_7rem\]"/,
    "the target host/port grid needs min-w-0",
  );
  // 模板 / 入口端口 / 目标地址 / 目标端口四个 FormField 都要能收窄。
  const formFields = source.match(/<FormField[\s\S]*?>/g) ?? [];
  assert.ok(formFields.length >= 4, `expected 4 FormField, got ${formFields.length}`);
  for (const field of formFields) {
    assert.match(
      field,
      /\bclassName="[^"]*\bmin-w-0\b/,
      `FormField is missing min-w-0: ${field.replace(/\s+/g, " ").slice(0, 60)}`,
    );
  }
});

test("the template path wraps instead of stretching the dialog", () => {
  const source = read(CHAIN_DIALOG);
  const path = source.match(
    /<p\s+data-slot="chain-path"\s+className="([^"]+)"[\s\S]*?>\s*\{templatePath\(template\)\}/,
  );
  assert.ok(path, "template path must be marked with data-slot=\"chain-path\"");
  const classes = path[1];
  assert.match(classes, /\bbreak-words\b/, "path must break long words");
  assert.match(classes, /\bline-clamp-2\b/, "path must clamp to two lines");
  assert.doesNotMatch(classes, /\btruncate\b/, "truncate would reintroduce nowrap");
  assert.doesNotMatch(classes, /\bwhitespace-nowrap\b/);
  // 完整路径仍要能在悬停时读到。
  assert.match(source, /data-slot="chain-path"[\s\S]{0,200}title=\{templatePath\(template\)\}/);
});

test("the template select trigger fills the row and can shrink", () => {
  const source = read(CHAIN_DIALOG);
  assert.match(
    source,
    /id="my-chain-template"\s+className="w-full min-w-0"/,
    "template trigger must be w-full min-w-0",
  );
  // 选项里的名称截断，而不是把下拉撑宽。
  assert.match(
    source,
    /<SelectItem[\s\S]*?className="\[&>span:last-child\]:min-w-0"/,
  );
  assert.match(source, /<span className="min-w-0 flex-1 truncate">/);
  assert.match(source, /<span className="flex w-full min-w-0 items-center gap-2">/);
});

test("the forward dialog does not overflow either", () => {
  const source = read("./components/me/MyForwardFormDialog.tsx");
  // 新建转发比建链窄（sm:max-w-md），但同样不能 grow 成内容宽度。
  assert.match(source, /<DialogContent className="sm:max-w-md"/);
  assert.doesNotMatch(source, /<DialogContent[^>]*\bw-fit\b/);
  // 服务器名可能很长：触发器 w-full、选项名称可截断。
  assert.match(
    source,
    /id="my-forward-server"[\s\S]{0,400}?className="w-full"/,
    "server trigger must stay w-full after adding ARIA attributes",
  );
  assert.match(source, /<span className="min-w-0 flex-1 truncate">/);
});
