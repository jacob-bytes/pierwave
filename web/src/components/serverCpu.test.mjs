import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 服务器卡「CPU」指标的源码形状守卫。
 *
 * 阈值 / 0 与未知的语义已经由 `publicStatus.test.mjs` 的 `cpuPercent` /
 * `cpuTone` 覆盖；这一层只钉住渲染契约：
 * - 标签是 CPU，副行是 1 分钟负载的原始值；
 * - 有 `cpu_percent` 就画条（0 也画），未知不画条、只写 —；
 * - 填充色只跟 80 / 95 阈值走，数值文字不变色；
 * - CPU 与内存 / 硬盘共用同一个 `Meter`，因此条高与左缘对齐。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("server card renders CPU from cpu_percent, keeping 0 as a real reading", () => {
  const card = read("./status/ServerCard.tsx");
  assert.match(card, /cpuPercent\(server\.cpu_percent\)/);
  assert.match(card, /cpuTone\(server\.cpu_percent\)/);
  // 0 必须走「有条」分支：判断用 === null，不能用 !cpu。
  assert.match(card, /cpu === null \?/);
  assert.doesNotMatch(card, /!cpu\b/);
  assert.match(card, /t\("publicStatus\.server\.cpu"\)/);
  // 有数值就画条；展示取整，条仍按原始比例。
  assert.match(card, /percent=\{cpu\}/);
  assert.match(card, /percentLabel=\{`\$\{Math\.round\(cpu\)\}`\}/);
  assert.match(card, /fillTone=\{cpuFillTone\}/);
  // 未知：不画条（value 模式没有 progressbar），数值为 —。
  assert.match(card, /value="—"/);
  // 副行始终给 1 分钟负载；为 null 时才用「未上报」。
  assert.match(card, /loadFoot/);
  assert.match(card, /load === null \? null : load\.toFixed\(2\)/);
});

test("CPU fill uses 80 / 95 thresholds and leaves the value text foreground", () => {
  const meter = read("./status/Meter.tsx");
  assert.match(meter, /CPU_FILL_CLASS: Record<CpuTone, string>/);
  assert.match(meter, /ok: "bg-primary"/);
  assert.match(meter, /warn: "bg-warning"/);
  assert.match(meter, /severe: "bg-destructive"/);
  // fillTone 分支只改 fillClass；valueClass 走前景色，不继承红 / 黄。
  assert.match(meter, /fillTone\s*\?\s*"text-foreground"/);
  assert.match(meter, /const fillClass = fillTone/);
  assert.match(meter, /fillTone === undefined && filled >= 90/);
  // CPU 与内存 / 硬盘共用同一个 4px 进度条与副行间距，天然对齐。
  const card = read("./status/ServerCard.tsx");
  assert.match(card, /data-slot="server-cpu-meter"/);
  assert.match(card, /className="min-w-0"/);
  assert.match(card, /label=\{t\("publicStatus\.server\.memory"\)\}/);
});

test("both locales carry the CPU label and the load foot", () => {
  for (const [locale, relative] of [
    ["zh-CN", "../i18n/zh-CN.ts"],
    ["en", "../i18n/en.ts"],
  ]) {
    const source = read(relative);
    assert.match(source, /\bcpu: "CPU"/, `${locale} 缺少 CPU 标签`);
    assert.match(
      source,
      /\bloadFoot: "1[- ](分钟|min)[^"]*\{value\}"/,
      `${locale} 的负载副行必须带 {value}`,
    );
  }
});
