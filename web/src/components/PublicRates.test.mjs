import assert from "node:assert/strict";
import test from "node:test";

import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import {
  MAX_PLAUSIBLE_RATE_BPS,
  PublicRateStore,
  parsePublicRateMessage,
  resolveServerRate,
  sumVisibleRates,
} from "../lib/publicRates.ts";
import { PublicRatesConnection } from "../lib/publicRatesConnection.ts";

/**
 * 实时速率的**行为**接线测试 / behavioural wiring tests.
 *
 * 这里不再用源码字符串匹配，而是用真实的 `PublicRatesConnection` +
 * `PublicRateStore` 跑一遍时序，覆盖最容易回归的三组需求：
 *
 * - **hidden / resume**：隐藏时清空实时值并暂停，恢复可见后首帧前只能看到
 *   新的 HTTP 快照，首帧到达才替换；
 * - **bounds**：1e308 这类天文数字在 WS 与 HTTP 两条入口都被丢弃；
 * - **merge / remove**：首帧全量替换、增量按 id 合并、removed 回退 HTTP。
 *
 * 连接类不依赖 React / DOM，socket、可见性和定时器都可以注入。
 */

/* ------------------------------------------------------------------ */
/* 测试替身                                                            */
/* ------------------------------------------------------------------ */

class FakeSocket {
  constructor(id) {
    this.id = id;
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
  }

  open() {
    this.readyState = 1;
    this.onopen?.({});
  }

  message(payload) {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.onmessage?.({ data });
  }

  fail() {
    this.readyState = 3;
    this.onerror?.({});
    this.onclose?.({ code: 1006 });
  }

  close() {
    this.readyState = 3;
  }
}

function harness({ hidden = false } = {}) {
  const store = new PublicRateStore();
  const sockets = [];
  const statuses = [];
  const timers = [];
  let isHidden = hidden;
  let visibilityListener = null;

  const connection = new PublicRatesConnection({
    store,
    createSocket: () => {
      const socket = new FakeSocket(sockets.length);
      sockets.push(socket);
      return socket;
    },
    isHidden: () => isHidden,
    setStatus: (status) => statuses.push(status),
    subscribeVisibility: (listener) => {
      visibilityListener = listener;
      return () => {
        visibilityListener = null;
      };
    },
    // 使用假定时器：测试不依赖真实等待，同时能断言「隐藏期间没有安排重连」。
    setTimer: (callback, delayMs) => {
      timers.push({ callback, delayMs, cancelled: false });
      return timers.length;
    },
    clearTimer: (id) => {
      const timer = timers[id - 1];
      if (timer) timer.cancelled = true;
    },
  });

  return {
    store,
    sockets,
    statuses,
    timers,
    connection,
    status: () => statuses.at(-1),
    hide() {
      isHidden = true;
      visibilityListener?.();
    },
    show() {
      isHidden = false;
      visibilityListener?.();
    },
    open(index = sockets.length - 1) {
      sockets[index].open();
    },
    frame(payload, index = sockets.length - 1) {
      sockets[index].message(payload);
    },
    lastSocket() {
      return sockets.at(-1);
    },
    activeTimers() {
      return timers.filter((timer) => !timer.cancelled);
    },
  };
}

const HTTP_SERVER = {
  id: "a",
  online: true,
  net_rx_bps: 5_000,
  net_tx_bps: 6_000,
};

function ratesFrame(servers, seq = 1) {
  return { type: "rates", seq, at: 1_763_000_000, servers };
}

/* ------------------------------------------------------------------ */
/* hidden / resume                                                     */
/* ------------------------------------------------------------------ */

test("hidden clears realtime values and pauses without scheduling reconnect", () => {
  const h = harness();
  h.connection.start();
  assert.equal(h.sockets.length, 1, "start() 应建立一条连接");
  assert.equal(h.status(), "connecting");

  h.open();
  h.frame(ratesFrame([{ id: "a", rx_bps: 111, tx_bps: 222 }]));
  assert.deepEqual(h.store.getEntry("a"), { rx_bps: 111, tx_bps: 222 });
  assert.equal(h.status(), "live");

  h.hide();
  assert.equal(h.status(), "paused", "隐藏后状态必须是 paused");
  assert.equal(h.store.getEntries().size, 0, "隐藏必须清空实时 map");
  assert.equal(h.store.getEntry("a"), undefined);
  assert.equal(h.sockets[0].readyState, 3, "隐藏时关闭 socket");
  assert.equal(h.sockets.length, 1, "隐藏期间不新建连接");
  assert.deepEqual(
    h.activeTimers(),
    [],
    "隐藏时不能留下重连定时器（与断线路径一致地暂停）",
  );
});

test("resume shows the fresh HTTP snapshot until the new first frame arrives", () => {
  const h = harness();
  h.connection.start();
  h.open();
  // 隐藏前的旧实时值：故意与前后两次 HTTP 值都不同。
  h.frame(
    ratesFrame([
      { id: "a", rx_bps: 111, tx_bps: 222 },
      { id: "stale", rx_bps: 333, tx_bps: 444 },
    ]),
  );
  assert.equal(h.status(), "live");

  h.hide();
  assert.equal(h.status(), "paused");
  assert.equal(h.store.getEntries().size, 0);

  // 隐藏 15s：HTTP 轮询在后台停掉，恢复瞬间才补拉出新值。
  // 这里不需要真的等 15s —— 时序的关键是「期间没有新连接、store 为空」。
  assert.equal(h.sockets.length, 1);
  assert.deepEqual(h.activeTimers(), []);

  h.show();
  assert.equal(h.sockets.length, 2, "恢复可见应立即重连");
  assert.equal(h.status(), "connecting");
  assert.equal(h.store.getEntries().size, 0, "首帧前 map 必须为空");
  assert.equal(h.store.getEntry("a"), undefined, "旧实时值不能压住新 HTTP");
  assert.equal(h.store.getEntry("stale"), undefined);

  // 首帧前：卡片 / Hero 只能看到 HTTP。
  assert.deepEqual(resolveServerRate(HTTP_SERVER, h.store.getEntry("a")), {
    rx_bps: 5_000,
    tx_bps: 6_000,
  });
  assert.deepEqual(sumVisibleRates([HTTP_SERVER], h.store.getEntries()), {
    rx: 5_000,
    tx: 6_000,
  });

  // open 本身不代表有数据：仍然必须是 HTTP。
  h.open();
  assert.equal(h.status(), "live");
  assert.equal(h.store.getEntries().size, 0);
  assert.deepEqual(resolveServerRate(HTTP_SERVER, h.store.getEntry("a")), {
    rx_bps: 5_000,
    tx_bps: 6_000,
  });

  // 重连后的首帧是全量快照：旧 id 消失，新值替换。
  h.frame(ratesFrame([{ id: "a", rx_bps: 9_000, tx_bps: 1 }]));
  assert.deepEqual(resolveServerRate(HTTP_SERVER, h.store.getEntry("a")), {
    rx_bps: 9_000,
    tx_bps: 1,
  });
  assert.equal(h.store.getEntry("stale"), undefined);
});

test("starting hidden never creates a socket and keeps the store empty", () => {
  const h = harness({ hidden: true });
  h.store.replace([{ id: "a", rx_bps: 1, tx_bps: 1 }]);
  h.connection.start();
  assert.equal(h.sockets.length, 0);
  assert.equal(h.status(), "paused");
  assert.equal(h.store.getEntries().size, 0);
  // 恢复后才建立第一条连接。
  h.show();
  assert.equal(h.sockets.length, 1);
  assert.equal(h.status(), "connecting");
});

/* ------------------------------------------------------------------ */
/* merge / remove                                                      */
/* ------------------------------------------------------------------ */

test("first frame replaces, incremental frames merge by id, removed falls back", () => {
  const h = harness();
  h.connection.start();
  h.open();

  h.frame(
    ratesFrame(
      [
        { id: "a", rx_bps: 100, tx_bps: 10 },
        { id: "b", rx_bps: 200, tx_bps: 20 },
      ],
      1,
    ),
  );
  const untouched = h.store.getEntry("b");

  // 增量帧只出现 a：b 保持原对象引用（不触发无关卡片重渲染）。
  h.frame(ratesFrame([{ id: "a", rx_bps: 300, tx_bps: 30 }], 2));
  assert.deepEqual(h.store.getEntry("a"), { rx_bps: 300, tx_bps: 30 });
  assert.equal(h.store.getEntry("b"), untouched);

  // removed：b 回退 HTTP，a 仍是实时值。
  const bServer = {
    id: "b",
    online: true,
    net_rx_bps: 2_000,
    net_tx_bps: 300,
  };
  h.frame({ type: "removed", seq: 3, ids: ["b"] });
  assert.equal(h.store.getEntry("b"), undefined);
  assert.deepEqual(resolveServerRate(bServer, h.store.getEntry("b")), {
    rx_bps: 2_000,
    tx_bps: 300,
  });
  assert.deepEqual(
    sumVisibleRates(
      [HTTP_SERVER, bServer],
      h.store.getEntries(),
    ),
    { rx: 300 + 2_000, tx: 30 + 300 },
  );

  // 断线也要立即回退 HTTP。
  h.lastSocket().fail();
  assert.equal(h.store.getEntries().size, 0, "断线也要立即回退 HTTP");
});

test("a failed handshake keeps the page on HTTP and backs off", () => {
  const h = harness();
  h.connection.start();
  const first = h.lastSocket();
  first.fail();
  assert.equal(h.status(), "fallback");
  assert.equal(h.store.getEntries().size, 0);
  const timers = h.activeTimers();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delayMs, 1_000, "第一次失败后等 1s");

  // 执行定时器 → 新连接；再次失败后等 2s。
  timers[0].callback();
  assert.equal(h.sockets.length, 2);
  assert.equal(h.status(), "fallback", "重连中仍显示 fallback");
  h.lastSocket().fail();
  const second = h.activeTimers();
  assert.equal(second.at(-1).delayMs, 2_000, "第二次失败后等 2s");
});

/* ------------------------------------------------------------------ */
/* bounds                                                              */
/* ------------------------------------------------------------------ */

test("bounds: implausible WS / HTTP rates fall back instead of rendering", () => {
  assert.equal(MAX_PLAUSIBLE_RATE_BPS, 1.25e11);

  const message = parsePublicRateMessage(
    JSON.stringify(
      ratesFrame([
        { id: "astronomical", rx_bps: 1e308, tx_bps: 1e308 },
        { id: "half", rx_bps: 1e308, tx_bps: 7 },
        {
          id: "ceiling",
          rx_bps: MAX_PLAUSIBLE_RATE_BPS,
          tx_bps: MAX_PLAUSIBLE_RATE_BPS,
        },
        { id: "over", rx_bps: MAX_PLAUSIBLE_RATE_BPS + 1, tx_bps: 1 },
      ]),
    ),
  );
  assert.deepEqual(message.servers, [
    { id: "half", rx_bps: null, tx_bps: 7 },
    {
      id: "ceiling",
      rx_bps: MAX_PLAUSIBLE_RATE_BPS,
      tx_bps: MAX_PLAUSIBLE_RATE_BPS,
    },
    { id: "over", rx_bps: null, tx_bps: 1 },
  ]);

  // HTTP 的脏值也不能借回退通道进入 Hero。
  const dirty = {
    id: "a",
    online: true,
    net_rx_bps: 1e308,
    net_tx_bps: 34,
  };
  assert.deepEqual(resolveServerRate(dirty, undefined), {
    rx_bps: null,
    tx_bps: 34,
  });
  assert.deepEqual(
    sumVisibleRates([dirty, { ...dirty, id: "b", net_rx_bps: 100 }], new Map()),
    { rx: 100, tx: 68 },
  );
});

/* ------------------------------------------------------------------ */
/* i18n                                                                */
/* ------------------------------------------------------------------ */

test("both locales carry the realtime connection labels", () => {
  for (const [locale, messages] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    for (const key of ["live", "connecting", "fallback", "paused"]) {
      const value = messages.publicStatus.realtime[key];
      assert.equal(
        typeof value,
        "string",
        `${locale} publicStatus.realtime.${key}`,
      );
      assert.ok(value.length > 0, `${locale} publicStatus.realtime.${key}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* heartbeat / 半开连接                                                */
/* ------------------------------------------------------------------ */

test("a silent socket is closed and reconnects after the heartbeat timeout", () => {
  const h = harness();
  h.connection.start();
  h.open();
  h.frame(ratesFrame([{ id: "a", rx_bps: 111, tx_bps: 222 }]));
  assert.equal(h.status(), "live");

  const heartbeat = h
    .activeTimers()
    .find((timer) => timer.delayMs === 30_000);
  assert.ok(heartbeat, "open 后必须布置 30s 心跳超时");

  // 30 秒没有任何帧 = 半开：状态降级、实时值清空、旧 socket 关闭。
  heartbeat.callback();
  assert.equal(h.status(), "fallback");
  assert.equal(h.store.getEntries().size, 0, "半开后速率必须回退 HTTP");
  assert.equal(h.sockets[0].readyState, 3, "旧的半开 socket 必须关闭");

  // 与普通断线同一条路径：按退避重连。
  const retry = h.activeTimers().find((timer) => timer.delayMs === 1_000);
  assert.ok(retry, "半开断线后应安排 1s 重连");
  retry.callback();
  assert.equal(h.sockets.length, 2);
});

test("every frame resets the heartbeat timer", () => {
  const h = harness();
  h.connection.start();
  h.open();
  const first = h
    .activeTimers()
    .find((timer) => timer.delayMs === 30_000);
  assert.ok(first);

  h.frame(ratesFrame([{ id: "a", rx_bps: 1, tx_bps: 2 }], 2));
  const active = h.activeTimers().filter((timer) => timer.delayMs === 30_000);
  assert.equal(active.length, 1, "旧心跳必须被取消，只保留最新一条");
  assert.notEqual(active[0], first, "收到帧后必须重新计时");
  assert.equal(first.cancelled, true);
});

test("hiding the page cancels the heartbeat timer", () => {
  const h = harness();
  h.connection.start();
  h.open();
  assert.ok(
    h.activeTimers().some((timer) => timer.delayMs === 30_000),
    "可见时应有心跳看门狗",
  );
  h.hide();
  assert.deepEqual(h.activeTimers(), []);
});
