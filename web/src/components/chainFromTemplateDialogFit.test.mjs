import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * 管理员「从模板创建转发链」弹窗宽度契约。
 *
 * 事故：服务器序列用 `truncate`（nowrap）时，它的 min-content 是一整行宽度；
 * 弹窗是 `grid`，子项自动最小尺寸为 auto，于是轨道被顶宽，模板下拉触发器 /
 * 目标端口 / 页脚按钮全部溢出到弹窗右缘外。
 *
 * 这里锁住与 `MyChainFormDialog` 相同的四件事：
 * 1. 弹窗有确定宽度 + `overflow-hidden`；
 * 2. 每个 grid / flex 行都有 `min-w-0`，不再被内容顶宽；
 * 3. 路径是可换行文本（`line-clamp-2 break-words`），完整路径保留在 title；
 * 4. 下拉触发器 `w-full min-w-0`，选项名称可截断，页脚按钮留在弹窗内。
 */
const DIALOG = "components/chains/ChainFromTemplateDialog.tsx";

test("admin template dialog pins a 640px width and clips overflow", () => {
  const source = read(DIALOG);
  assert.match(
    source,
    /<DialogContent className="[^"]*sm:max-w-\[640px\][^"]*">/,
    "template dialog must cap at 640px from the sm breakpoint up",
  );
  assert.match(
    source,
    /<DialogContent className="[^"]*\boverflow-hidden\b[^"]*">/,
    "template dialog must clip overflow so nothing paints outside its edge",
  );
  assert.doesNotMatch(
    source,
    /<DialogContent[^>]*\bw-fit\b/,
    "template dialog must not size itself to its content",
  );
});

test("admin template dialog rows shrink instead of widening the dialog", () => {
  const source = read(DIALOG);
  assert.match(
    source,
    /<form\s+id="chain-from-template-form"\s+className="min-w-0 /,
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
  const formFields = source.match(/<FormField[\s\S]*?>/g) ?? [];
  assert.ok(
    formFields.length >= 4,
    `expected 4 FormField, got ${formFields.length}`,
  );
  for (const field of formFields) {
    assert.match(
      field,
      /\bclassName="[^"]*\bmin-w-0\b/,
      `FormField is missing min-w-0: ${field.replace(/\s+/g, " ").slice(0, 60)}`,
    );
  }
});

test("the server sequence wraps instead of stretching the dialog", () => {
  const source = read(DIALOG);
  const path = source.match(
    /<p\s+data-slot="chain-path"\s+className="([^"]+)"[\s\S]*?>\s*\{templatePath\(template\)\}/,
  );
  assert.ok(path, 'server sequence must be marked with data-slot="chain-path"');
  const classes = path[1];
  assert.match(classes, /\bbreak-words\b/, "sequence must break long words");
  assert.match(classes, /\bline-clamp-2\b/, "sequence must clamp to two lines");
  assert.doesNotMatch(
    classes,
    /\btruncate\b/,
    "truncate would reintroduce nowrap",
  );
  assert.doesNotMatch(classes, /\bwhitespace-nowrap\b/);
  // 完整路径仍要能在悬停时读到。
  assert.match(
    source,
    /data-slot="chain-path"[\s\S]{0,200}title=\{templatePath\(template\)\}/,
  );
});

test("the template select trigger fills the row and can shrink", () => {
  const source = read(DIALOG);
  assert.match(
    source,
    /id="chain-from-template"\s+className="w-full min-w-0"/,
    "template trigger must be w-full min-w-0",
  );
  // 选项里的名称截断，而不是把下拉撑出视口。
  assert.match(
    source,
    /<SelectItem[\s\S]*?className="\[&>span:last-child\]:min-w-0"/,
  );
  assert.match(source, /<span\s+className="min-w-0 flex-1 truncate"/);
  assert.match(source, /<SelectContent className="max-w-\[calc\(100vw-2rem\)\]">/);
});

test("the footer keeps both actions inside the dialog", () => {
  const source = read(DIALOG);
  assert.match(source, /<DialogFooter className="min-w-0">/);
  assert.match(
    source,
    /type="button"[\s\S]*?onClick=\{\(\) => unsavedGuard\.handleOpenChange\(false\)\}/,
  );
  assert.match(source, /type="submit"[\s\S]*?form="chain-from-template-form"/);
});

test("admin template dialog supports choosing the target from a node", () => {
  const source = read("components/chains/ChainFromTemplateDialog.tsx");
  assert.match(source, /useAllNodes\(/);
  assert.match(source, /matchTargetNode\(/);
  assert.match(source, /nodeTargetValue\(/);
  assert.match(source, /t\("chains\.form\.targetModeNode"\)/);
  assert.match(source, /readOnly=\{targetMode === "node"\}/);
});
