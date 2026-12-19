import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * 新建链模板弹窗的高度契约。
 *
 * 事故：DialogContent 只有 `max-h-[90vh] overflow-y-auto` 且自身是 grid；
 * 表格内容较短时弹窗仍被拉到 90vh，页脚下面留下大段空白，滚动时标题也滚走。
 * 这里锁住与 ChainFormDialog 相同的结构：
 * 1. 弹窗是 flex 列 + 固定最大高度 + overflow-hidden；
 * 2. 标题/页脚不参与滚动；
 * 3. form 是唯一滚动区（min-h-0 flex-1 overflow-y-auto）。
 */
const DIALOG = "components/chains/ChainTemplateFormDialog.tsx";

test("chain template dialog uses a fixed-height flex shell with a separate scroll area", () => {
  const source = read(DIALOG);
  assert.match(
    source,
    /<DialogContent className="[^"]*\bflex\b[^"]*\bmax-h-\[88vh\][^"]*\bflex-col\b[^"]*\boverflow-hidden\b[^"]*">/,
    "template dialog must be a flex column with a capped height and clipped overflow",
  );
  assert.match(
    source,
    /<DialogHeader className="[^"]*\bborder-b\b[^"]*">/,
    "header stays outside the scroll area",
  );
  assert.match(
    source,
    /id="chain-template-form"[^>]*className="[^"]*\bmin-h-0\b[^"]*\bflex-1\b[^"]*\boverflow-y-auto\b[^"]*"/s,
    "the form is the only scrolling region",
  );
  assert.match(
    source,
    /<DialogFooter className="[^"]*\bborder-border\b[^"]*">/,
    "footer stays outside the scroll area",
  );
});
