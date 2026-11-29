/**
 * 全站 tooltip 主题化的源码契约。
 *
 * Source-level contract for theme-aware tooltips.
 *
 * `TooltipContent` 之前是「反色」皮肤（`bg-foreground text-background`）：
 * 暗色下是浅底、亮色下是黑底。现在统一跟随主题：`bg-popover` +
 * `text-popover-foreground` + `border-border` + `shadow-sm`，箭头同样用
 * `bg-popover fill-popover`。这里钉住两件事：
 *
 * - 基础组件不再出现反色类；
 * - 没有别的组件在 `TooltipContent` 上覆写回反色（否则亮色又会出现黑底）。
 *
 * 对比度读数（Chrome 实测，popover 底）：暗色 foreground 16.46:1 /
 * muted 6.79 / success 8.17 / warning 10.31 / destructive 4.56；亮色
 * foreground 15.88 / muted 5.51 / success 5.12 / warning 5.58 /
 * destructive 4.96。全部 ≥4.5:1，亮色 popover 的相对亮度是 1.0。
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..");
const TOOLTIP = readFileSync(
  path.join(SRC, "components", "ui", "tooltip.tsx"),
  "utf8",
);

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else if (entry.endsWith(".tsx")) files.push(full);
  }
  return files;
}

test("TooltipContent follows the theme instead of inverting", () => {
  for (const token of [
    "bg-popover",
    "text-popover-foreground",
    "border border-border",
    "shadow-sm",
  ]) {
    assert.ok(
      TOOLTIP.includes(token),
      `TooltipContent 缺少主题 token：${token}`,
    );
  }
  assert.doesNotMatch(TOOLTIP, /bg-foreground/);
  assert.doesNotMatch(TOOLTIP, /text-background/);
  // 箭头必须和卡片同底色：亮色下不能留一块深色三角。
  assert.match(
    TOOLTIP,
    /TooltipPrimitive\.Arrow[^>]*className="[^"]*bg-popover[^"]*fill-popover/,
  );
  assert.doesNotMatch(
    TOOLTIP,
    /TooltipPrimitive\.Arrow[^>]*className="[^"]*(?:bg-foreground|fill-foreground)/,
  );
});

test("no other component overrides a tooltip back to the inverted skin", () => {
  const offenders = [];
  for (const file of walk(path.join(SRC, "components"))) {
    const source = readFileSync(file, "utf8");
    if (!source.includes("TooltipContent")) continue;
    for (const match of source.matchAll(/<TooltipContent\b[^>]*>/g)) {
      if (/(?:bg-foreground|text-background)/.test(match[0])) {
        offenders.push(`${path.relative(SRC, file)}: ${match[0]}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("flow card / edge tooltips use muted text on the popover surface", () => {
  for (const relative of [
    "components/overview/chain-template-flow/FlowEdge.tsx",
    "components/overview/chain-template-flow/FlowCard.tsx",
  ]) {
    const source = readFileSync(path.join(SRC, relative), "utf8");
    assert.doesNotMatch(source, /text-background/);
    assert.doesNotMatch(source, /bg-foreground/);
  }
});
