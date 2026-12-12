import assert from "node:assert/strict";
import test from "node:test";
import { countRender } from "./renderProbe.ts";

/**
 * 性能探针默认必须是零影响的：没有浏览器 / 没有注入计数对象时不创建全局、
 * 不抛错；验收脚本注入后才按组件名累加。
 */
test("countRender is a no-op without a window or an injected counter", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  try {
    delete globalThis.window;
    assert.doesNotThrow(() => countRender("Hero"));

    globalThis.window = {};
    assert.doesNotThrow(() => countRender("Hero"));
    assert.equal(globalThis.window.__pierwaveRenderCounts, undefined);
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else delete globalThis.window;
  }
});

test("countRender increments the injected component counters", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const counts = {};
  globalThis.window = { __pierwaveRenderCounts: counts };
  try {
    countRender("Hero");
    countRender("Hero");
    countRender("TrafficRates");
    assert.deepEqual(counts, { Hero: 2, TrafficRates: 1 });
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else delete globalThis.window;
  }
});
