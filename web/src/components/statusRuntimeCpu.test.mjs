import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 详情页「运行环境」卡的 CPU 环源码形状守卫。
 *
 * 数据契约与阈值已经由 `publicStatus.test.mjs` 的 `cpuPercent` / `cpuTone`
 * 覆盖；这一层只钉住渲染契约：
 * - 运行环境卡里有 CPU / 内存 / 硬盘三个环，共用同一个 `Ring` 与同一尺寸；
 * - CPU 有值时写 `xx%` 并画环，未知写 — 且不画弧；
 * - 副行是 1 分钟负载（有值），没有 load1 时是 —；
 * - 填充色只通过可选 `tone` 改 CPU，内存 / 硬盘仍是 primary；
 * - 三环一行，390 三列、1440 固定 244px，系统信息仍在右侧。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const detail = read("../pages/StatusDetail.tsx");
const runtime = detail.slice(
  detail.indexOf("function RuntimeCard"),
  detail.indexOf("function BillingTrafficCard"),
);
const ring = detail.slice(
  detail.indexOf("/** CPU 环的填充色"),
  detail.indexOf("function RuntimeCard"),
);
const zh = read("../i18n/zh-CN.ts");
const en = read("../i18n/en.ts");

test("runtime card renders CPU from cpu_percent and keeps unknown as a dash", () => {
  assert.match(runtime, /cpuPercent\(server\.cpu_percent\)/);
  assert.match(runtime, /cpuTone\(server\.cpu_percent\)/);
  // 0 是有效读数：判断只在 Ring 里用 === null，不能把 0 当未知。
  assert.match(runtime, /const cpu = cpuPercent\(server\.cpu_percent\)/);
  assert.match(runtime, /const cpuFillTone = cpuTone\(server\.cpu_percent\) \?\? undefined/);
  assert.match(runtime, /<Ring\s+name="cpu"[\s\S]*?percent=\{cpu\}[\s\S]*?pair=\{cpuFoot\}[\s\S]*?tone=\{cpuFillTone\}/);
  // 未知不画弧；有值才画，0 也保留空态但数字是 0%。
  assert.match(ring, /percent !== null && fill > 0 \?/);
  assert.match(ring, /percent === null \? "—" : `\$\{Math\.round\(percent\)\}%`/);
});

test("CPU foot carries the 1-minute load; missing load is a dash", () => {
  assert.match(
    runtime,
    /const cpuFoot =\s*load === null\s*\?\s*"—"\s*:\s*t\("publicStatus\.server\.loadFoot", \{ value: load\.toFixed\(2\) \}\)/,
  );
  assert.match(ring, /\{pair \?\? t\("publicStatus\.server\.notReported"\)\}/);
  // 负载不再在卡片头重复一份；它只在 CPU 环副行出现。
  assert.doesNotMatch(runtime, /t\("publicStatus\.server\.load"\)/);
  assert.doesNotMatch(runtime, /loadHint/);
});

test("three rings share one component and one size", () => {
  assert.equal((runtime.match(/<Ring\b/g) ?? []).length, 3, "运行环境卡应正好三个环");
  assert.match(runtime, /<Ring\s+name="cpu"/);
  assert.match(runtime, /<Ring\s+name="memory"/);
  assert.match(runtime, /<Ring\s+name="disk"/);
  assert.match(ring, /size-\[70px\] shrink-0 sm:size-\[76px\]/);
  // 三环一行：390 三列；1440 固定 244px（76 × 3 + 8 × 2），系统信息保留右侧。
  assert.match(runtime, /data-slot="detail-rings"/);
  assert.match(runtime, /grid min-w-0 grid-cols-3 gap-2 sm:w-\[244px\] sm:flex-none/);
  assert.match(runtime, /sm:border-l sm:pt-0 sm:pl-3/);
  assert.doesNotMatch(runtime, /basis-\[56%\]/);
  assert.doesNotMatch(runtime, /grid-cols-3[\s\S]{0,80}overflow-x/);
});

test("only CPU passes tone; memory and disk keep the primary ring", () => {
  assert.match(ring, /const RING_STROKE: Record<CpuTone, string>/);
  assert.match(ring, /ok: "var\(--primary\)"/);
  assert.match(ring, /warn: "var\(--warning\)"/);
  assert.match(ring, /severe: "var\(--destructive\)"/);
  assert.match(
    ring,
    /tone === null \|\| tone === undefined \? "var\(--primary\)" : RING_STROKE\[tone\]/,
  );
  assert.match(ring, /stroke=\{fillStroke\}/);
  assert.match(ring, /data-ring-tone=\{tone \?\? undefined\}/);

  const memory = runtime.slice(runtime.indexOf('<Ring\n            name="memory"'));
  const memoryTag = memory.slice(0, memory.indexOf("/>"));
  assert.doesNotMatch(memoryTag, /tone=/);
  const disk = runtime.slice(runtime.indexOf('<Ring\n            name="disk"'));
  const diskTag = disk.slice(0, disk.indexOf("/>"));
  assert.doesNotMatch(diskTag, /tone=/);
});

test("both locales keep the CPU label and the 1-minute load foot", () => {
  for (const [locale, source] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    assert.match(source, /\bcpu: "CPU"/, `${locale} 缺少 CPU 标签`);
    assert.match(
      source,
      /\bloadFoot: "1[- ](分钟|min)[^"]*\{value\}"/,
      `${locale} 的负载副行必须带 {value}`,
    );
  }
  assert.match(en, /\bloadFoot: "1-min load \{value\}"/);
});
