/**
 * 设置页标签横向滚动是刻意保留的形态：390 英文标签一行放不下时，
 * 由 ScrollFade 提供可滚动 + 两侧渐隐，TabsList 从左侧开始而不是居中裁切，
 * 当前激活项会自动滚入可视区。不要为了「全部露出」而换行挤压卡片内容。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

test("settings tabs scroll horizontally with fade and reveal the active tab", () => {
  const settings = read("pages/Settings.tsx");
  assert.match(
    settings,
    /<ScrollFade className="max-w-full">\s*<TabsList[\s\S]{0,500}<\/TabsList>\s*<\/ScrollFade>/,
  );
  const tabs = read("components/ui/tabs.tsx");
  assert.match(tabs, /group-data-horizontal\/tabs:h-8 max-sm:h-12/);
  assert.match(tabs, /justify-start/);
  assert.match(tabs, /scrollIntoView\(\{ inline: "nearest", block: "nearest" \}\)/);
  // 滚动容器确实允许横向滚动且不会被父级裁掉。
  const fade = read("components/common/ScrollFade.tsx");
  assert.match(fade, /overflow-x-auto/);
  assert.match(fade, /min-w-0 max-w-full/);
});
