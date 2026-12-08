import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

/**
 * 运行环境卡的即时提示契约（源码形状守卫）。
 *
 * 行为断言在 `web/scripts/shots-runtime-tooltips.mjs` 里用真实浏览器做；
 * 这一层只钉住组件接线与文案，防止以后被「顺手」改回原生 title：
 * - CPU 副行（1 分钟负载）用 Radix Tooltip 解释 load ≠ CPU 使用率；
 * - CPU 环的 aria-label 用「CPU 使用率」，不再只写「CPU」；
 * - 发行版 / 虚拟化 / 架构有值时用即时 Tooltip 显示完整值，可键盘聚焦；
 *   空值 `—` 不弹浮层，也不留原生 title；
 * - 运行环境卡底部不再重复「延迟趋势」。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const DETAIL = read("../pages/StatusDetail.tsx");
const RUNTIME = DETAIL.slice(
  DETAIL.indexOf("function RuntimeCard"),
  DETAIL.indexOf("function BillingTrafficCard"),
);
const RING = DETAIL.slice(
  DETAIL.indexOf("/** CPU 环的填充色"),
  DETAIL.indexOf("function RuntimeCard"),
);

test("the load tooltip copy is exact in both locales", () => {
  assert.equal(
    zh.publicStatus.server.loadTooltip,
    "1 分钟平均负载；包含可运行与等待 I/O 的进程，不等于 CPU 使用率。",
  );
  assert.equal(
    en.publicStatus.server.loadTooltip,
    "1-minute average load; includes runnable and I/O-waiting processes, and is not the same as CPU usage.",
  );
  assert.equal(zh.publicStatus.server.cpuUsage, "CPU 使用率");
  assert.equal(en.publicStatus.server.cpuUsage, "CPU usage");
});

test("runtime card opens instant tooltips with a local provider", () => {
  // 即时：不需要悬停等 150–200ms；同时仍然只在本卡挂载 Radix 上下文。
  assert.match(RUNTIME, /<TooltipProvider delayDuration=\{0\}>/);
  assert.match(RUNTIME, /<\/TooltipProvider>/);
});

test("CPU ring gets the usage aria label and a tooltip on its load foot", () => {
  assert.match(RUNTIME, /const cpuFootTooltip =\s*load === null\s*\?\s*null\s*:\s*t\("publicStatus\.server\.loadTooltip"\)/);
  assert.match(RUNTIME, /ariaLabel=\{t\("publicStatus\.server\.cpuUsage"\)\}/);
  assert.match(RUNTIME, /footTooltip=\{cpuFootTooltip\}/);
  // 只有 CPU 传这两个可选属性；内存 / 硬盘保持原样。
  assert.equal((RUNTIME.match(/ariaLabel=/g) ?? []).length, 1);
  assert.equal((RUNTIME.match(/footTooltip=/g) ?? []).length, 1);
});

test("ring aria-label names the metric and the reading", () => {
  assert.match(
    RING,
    /const percentText = percent === null \? "—" : `\$\{Math\.round\(percent\)\}%`/,
  );
  assert.match(RING, /const accessibleLabel = `\$\{ariaLabel \?\? label\} \$\{percentText\}`/);
  assert.match(RING, /aria-label=\{accessibleLabel\}/);
});

test("ring foot is focusable and has no native title when a tooltip exists", () => {
  assert.match(RING, /tabIndex=\{0\}/);
  assert.match(RING, /cursor-help/);
  assert.match(RING, /footTooltip && pair \?/);
  // 有 tooltip 的分支不写 title；内存 / 硬盘仍保留完整值的原生 title。
  assert.match(RING, /title=\{pair \?\? undefined\}/);
  assert.match(RING, /\{pair \?\? t\("publicStatus\.server\.notReported"\)\}/);
});

test("system rows use focusable instant tooltips and skip empty values", () => {
  // 值仍单行截断。
  assert.match(RUNTIME, /truncate/);
  // 三个字段都通过 data 属性暴露，截图脚本据此定位。
  assert.match(RUNTIME, /data-system-field=\{row\.field\}/);
  assert.match(
    RUNTIME,
    /data-system-value-empty=\{\s*row\.value === null \? "true" : undefined\s*\}/,
  );
  // 空值只画 —，不包 TooltipTrigger、不写 native title。
  assert.match(RUNTIME, /row\.value === null \?/);
  assert.doesNotMatch(RUNTIME, /title=\{row\.value\}/);
  // 有值时是即时 Tooltip + 键盘焦点 + help 光标。
  assert.match(RUNTIME, /<TooltipTrigger asChild>/);
  assert.match(RUNTIME, /tabIndex=\{0\}/);
  assert.match(RUNTIME, /cursor-help/);
  assert.match(RUNTIME, /focus-visible:outline-2/);
  // 浮层要能在 390 宽度内换行，且不溢出视口。
  assert.match(RUNTIME, /collisionPadding=\{8\}/);
  assert.match(RUNTIME, /max-w-\[calc\(100vw-1rem\)\]/);
});

test("runtime card no longer repeats the latency trend", () => {
  // 顶部延迟 KPI 保留；底部重复的「延迟趋势 28 ms」整块移除。
  assert.doesNotMatch(DETAIL, /latencyTrend\(/);
  assert.doesNotMatch(DETAIL, /publicStatus\.detail\.latencyTrend/);
  assert.doesNotMatch(RUNTIME, /latencyText/);
  assert.doesNotMatch(RUNTIME, /\bms\b/);
  // Xray / 入站仍留在底栏，间距不塌。
  assert.match(RUNTIME, /data-slot="runtime-foot"/);
  assert.match(RUNTIME, /data-slot="xray-status"/);
  assert.match(RUNTIME, /publicStatus\.detail\.inboundCount/);
});
