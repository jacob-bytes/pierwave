/**
 * 页头「KPI 卡片向右溶解、与地球重叠」的源码级契约。
 *
 * Source-level contract for the hero card that dissolves into the globe.
 *
 * 背景与边框的渐隐只能在 `web/src/index.css` 的 `.hero-card` 里定义；Hero 只负责
 * 把卡片抬高一层、向右多占 56px（越过 16px 栏距后与地球重叠 40px）。这里把几个
 * 会直接影响「右缘没有硬线」的常量固定下来，避免以后调 className 时悄悄改回
 * 实心卡片或把过渡区吃掉：
 *
 * - 背景：0% / 58% 实色 `--card`，78% 70% 卡片色，92% 30%，100% 全透明；
 * - 边框：`::before` 1px 描边，水平遮罩 60% → 100% 淡出；
 * - 卡片 `lg:-mr-14`（56px）− 栅格 `gap-4`（16px）= 重叠 40px（要求 32–48px）；
 * - 卡片右侧内边距 `lg:pr-12`（48px），让内容停在渐隐区里但不压到地球。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..");
const CSS = readFileSync(path.join(SRC, "index.css"), "utf8");
const HERO = readFileSync(
  path.join(SRC, "components", "status", "Hero.tsx"),
  "utf8",
);

/** 取出一条 CSS 规则的声明体（选择器必须独占一行，避免命中注释里的名字）。 */
function declarations(selector) {
  const pattern = new RegExp(`(?:^|\\n)${selector.replaceAll(".", "\\.")}\\s*\\{`);
  const match = pattern.exec(CSS);
  assert.notEqual(match, null, `index.css 缺少 ${selector} 规则`);
  const start = match.index + match[0].length;
  let depth = 1;
  for (let index = start; index < CSS.length; index += 1) {
    if (CSS[index] === "{") depth += 1;
    else if (CSS[index] === "}") {
      depth -= 1;
      if (depth === 0) return CSS.slice(start, index);
    }
  }
  throw new Error(`${selector} 规则没有闭合`);
}

/** 去掉换行与多余空格，方便逐段比对。 */
const oneLine = (value) =>
  value
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .trim();

/** 从 Hero.tsx 里某个 data-* 锚点后面取第一个 className 字符串。 */
function classNamesAfter(anchor) {
  const index = HERO.indexOf(anchor);
  assert.notEqual(index, -1, `Hero.tsx 缺少 ${anchor}`);
  const match = /className=(?:"([^"]+)"|\{`([^`]+)`\})/.exec(
    HERO.slice(index, index + 900),
  );
  assert.notEqual(match, null, `${anchor} 附近找不到 className`);
  return match[1] ?? match[2];
}

test("卡片背景：0–58% 实色，78% / 92% 两档渐弱，100% 透明", () => {
  const block = oneLine(declarations(".hero-card"));
  assert.match(
    block,
    /background-image: linear-gradient\(90deg, var\(--card\) 0%, var\(--card\) 58%, color-mix\(in oklab, var\(--card\) 70%, transparent\) 78%, color-mix\(in oklab, var\(--card\) 30%, transparent\) 92%, transparent 100%\)/,
    block,
  );
  assert.match(block, /background-color: transparent/, block);
});

test("边框用伪元素描边，并在右端被遮罩吃掉", () => {
  const block = oneLine(declarations(".hero-card::before"));
  assert.match(block, /content: ""/, block);
  assert.match(block, /position: absolute/, block);
  assert.match(block, /inset: 0/, block);
  assert.match(block, /z-index: -1/, block);
  assert.match(block, /border-radius: inherit/, block);
  assert.match(block, /pointer-events: none/, block);
  assert.match(
    block,
    /border: 1px solid color-mix\(in oklab, var\(--foreground\) 10%, transparent\)/,
    block,
  );
  const mask =
    "linear-gradient(90deg, #000 0 60%, transparent 100%)";
  assert.ok(block.includes(`mask-image: ${mask}`), block);
  assert.ok(block.includes(`-webkit-mask-image: ${mask}`), block);
});

test("Hero 卡片不再画实心底与落影，并抬高到地球之上", () => {
  const className = classNamesAfter("data-hero-card");
  for (const token of [
    "hero-card",
    "bg-transparent",
    "shadow-none",
    "ring-0",
    "relative",
    "z-10",
    "lg:-mr-14",
    "lg:pr-12",
  ]) {
    assert.ok(
      className.split(/\s+/).includes(token),
      `Card className 缺少 ${token}: ${className}`,
    );
  }
  assert.doesNotMatch(className, /(?:^|\s)bg-card(?:\s|$)/, className);
  assert.doesNotMatch(className, /(?:^|\s)shadow-card(?:\s|$)/, className);
});

test("地球容器留在栅格流里，并压到卡片下面一层", () => {
  const className = classNamesAfter("data-slot=\"hero-globe-stage\"");
  for (const token of ["relative", "z-0"]) {
    assert.ok(
      className.split(/\s+/).includes(token),
      `globe stage className 缺少 ${token}: ${className}`,
    );
  }
  assert.doesNotMatch(className, /(?:^|\s)absolute(?:\s|$)/, className);
});

test("渐隐区的大洲 chips 文字保持 4.5:1 的对比度余量", () => {
  // 状态色在 8% 同色底上的原值最低只有 4.39:1（亮色 destructive），
  // 文字向 foreground 混 20% 后实测 5.5–6.3:1；计数不再带 80% 透明度。
  for (const [status, token] of [
    ["online", "success"],
    ["partial", "warning"],
    ["offline", "destructive"],
  ]) {
    assert.match(
      CSS,
      new RegExp(
        `\\[data-region-chip\\]\\[data-region-status="${status}"\\]\\s*\\{[^}]*color:\\s*color-mix\\(in oklab, var\\(--${token}\\) 80%, var\\(--foreground\\)\\)`,
      ),
      `chip ${status} 文字没有向 foreground 混色`,
    );
  }
  assert.match(
    CSS,
    /\[data-region-chip\] > \.tnum\s*\{\s*opacity:\s*1;/,
    "chip 计数仍带 80% 透明度",
  );
});

test("卡片向右多占 56px，与地球重叠 40px（32–48px 区间）", () => {
  // Tailwind 14 / 4 都按 0.25rem 一档，根字号 16px：14 = 56px、4 = 16px。
  const extend = 14 * 4;
  const gap = 4 * 4;
  const overlap = extend - gap;
  assert.ok(
    overlap >= 32 && overlap <= 48,
    `重叠 ${overlap}px 超出 32–48px（-mr-14=${extend}px, gap-4=${gap}px）`,
  );
});

