import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_PLAUSIBLE_RATE_BPS,
  PUBLIC_RATES_RECONNECT_BASE_MS,
  PUBLIC_RATES_RECONNECT_MAX_MS,
  PUBLIC_RATES_WS_PATH,
  PublicRateStore,
  parsePublicRateMessage,
  publicRatesReconnectDelay,
  publicRatesStatusKey,
  publicRatesWebSocketUrl,
  resolveServerRate,
  sumVisibleRates,
} from "./publicRates.ts";

/* ------------------------------------------------------------------ */
/* 帧解析 / frame parsing                                              */
/* ------------------------------------------------------------------ */

test("parse: first frame keeps ids and both directions", () => {
  const message = parsePublicRateMessage(
    JSON.stringify({
      type: "rates",
      seq: 1,
      at: 1763000000,
      servers: [
        { id: "a", rx_bps: 123.5, tx_bps: 0 },
        { id: "b", rx_bps: 0, tx_bps: 9 },
      ],
    }),
  );
  assert.deepEqual(message, {
    type: "rates",
    at: 1763000000,
    servers: [
      { id: "a", rx_bps: 123.5, tx_bps: 0 },
      { id: "b", rx_bps: 0, tx_bps: 9 },
    ],
  });
});

test("parse: removed frame de-duplicates ids", () => {
  assert.deepEqual(
    parsePublicRateMessage(
      JSON.stringify({ type: "removed", seq: 2, ids: ["a", "a", "b"] }),
    ),
    { type: "removed", ids: ["a", "b"] },
  );
});

test("parse: unknown / malformed frames are ignored, never thrown", () => {
  for (const raw of [
    "",
    "not json",
    "null",
    "[]",
    JSON.stringify({ type: "hello" }),
    JSON.stringify({ type: "rates", servers: "nope" }),
    JSON.stringify({ type: "removed", ids: "nope" }),
    JSON.stringify({ type: "removed" }),
    JSON.stringify({ type: "rates" }),
    null,
    42,
  ]) {
    assert.equal(parsePublicRateMessage(raw), null, String(raw));
  }
});

test("parse: invalid rows / directions are dropped, not guessed", () => {
  const message = parsePublicRateMessage(
    JSON.stringify({
      type: "rates",
      at: 1,
      servers: [
        { id: "ok", rx_bps: -1, tx_bps: 5 },
        { id: "nan", rx_bps: Number.NaN, tx_bps: null },
        { id: "zero", rx_bps: 0, tx_bps: 0 },
        { id: "  ", rx_bps: 1, tx_bps: 1 },
        { id: "ok", rx_bps: 9, tx_bps: 9 },
        { id: "both-null", rx_bps: null, tx_bps: null },
      ],
    }),
  );
  assert.deepEqual(message, {
    type: "rates",
    at: 1,
    servers: [
      // 负数是脏数据 → 该方向 null；另一方向仍然有效。
      { id: "ok", rx_bps: null, tx_bps: 5 },
      // 0 是有效读数。
      { id: "zero", rx_bps: 0, tx_bps: 0 },
    ],
  });
});

test("parse: rates above the backend plausibility ceiling are dropped", () => {
  const message = parsePublicRateMessage(
    JSON.stringify({
      type: "rates",
      at: 1,
      servers: [
        // 1e308 是有限数，但不是可信速率：两个方向都非法，整行丢弃。
        { id: "astronomical", rx_bps: 1e308, tx_bps: 1e308 },
        // 只有一侧非法时保留另一侧，和 NaN / 负数的处理一致。
        { id: "half", rx_bps: 1e308, tx_bps: 7 },
        // 恰好等于上限仍然有效（闭区间）。
        {
          id: "ceiling",
          rx_bps: MAX_PLAUSIBLE_RATE_BPS,
          tx_bps: MAX_PLAUSIBLE_RATE_BPS,
        },
        // 超过上限 1 B/s 就按非法值丢弃，绝不 clamp 成上限。
        { id: "over", rx_bps: MAX_PLAUSIBLE_RATE_BPS + 1, tx_bps: 1 },
      ],
    }),
  );
  assert.equal(MAX_PLAUSIBLE_RATE_BPS, 1.25e11, "与后端 1 Tbps 上限一致");
  assert.deepEqual(message.servers, [
    { id: "half", rx_bps: null, tx_bps: 7 },
    {
      id: "ceiling",
      rx_bps: MAX_PLAUSIBLE_RATE_BPS,
      tx_bps: MAX_PLAUSIBLE_RATE_BPS,
    },
    { id: "over", rx_bps: null, tx_bps: 1 },
  ]);
});

test("resolve: HTTP fallback is bounded too", () => {
  const server = {
    id: "a",
    online: true,
    net_rx_bps: 1e308,
    net_tx_bps: 34,
  };
  // HTTP 的脏值同样不能借「回退」通道进入 Hero。
  assert.deepEqual(resolveServerRate(server, undefined), {
    rx_bps: null,
    tx_bps: 34,
  });
  assert.deepEqual(
    resolveServerRate(server, { rx_bps: 1e308, tx_bps: null }),
    { rx_bps: null, tx_bps: 34 },
  );
  assert.deepEqual(
    sumVisibleRates([server, { ...server, id: "b", net_rx_bps: 100 }], new Map()),
    { rx: 100, tx: 68 },
  );
});

test("parse: at defaults to 0 but a valid at is kept", () => {
  assert.equal(
    parsePublicRateMessage('{"type":"rates","servers":[]}').at,
    0,
  );
  assert.equal(
    parsePublicRateMessage(
      '{"type":"rates","at":1763000001,"servers":[]}',
    ).at,
    1763000001,
  );
});

/* ------------------------------------------------------------------ */
/* map 合并语义 / store semantics                                      */
/* ------------------------------------------------------------------ */

function row(id, rx, tx) {
  return { id, rx_bps: rx, tx_bps: tx };
}

test("store: first frame replaces the whole map", () => {
  const store = new PublicRateStore();
  store.replace([row("a", 1, 1), row("b", 2, 2)]);
  assert.deepEqual(store.getEntry("a"), { rx_bps: 1, tx_bps: 1 });

  // 重连后的首帧是新的全量快照：没出现的 id 必须删除。
  store.replace([row("b", 3, 3), row("c", 4, 4)]);
  assert.equal(store.getEntry("a"), undefined);
  assert.deepEqual(store.getEntry("b"), { rx_bps: 3, tx_bps: 3 });
  assert.deepEqual(store.getEntry("c"), { rx_bps: 4, tx_bps: 4 });
});

test("store: incremental frame merges by id and keeps unaffected refs", () => {
  const store = new PublicRateStore();
  store.replace([row("a", 1, 1), row("b", 2, 2)]);
  const untouched = store.getEntry("b");
  const before = store.getRevision();

  store.merge([row("a", 10, 20)]);
  assert.deepEqual(store.getEntry("a"), { rx_bps: 10, tx_bps: 20 });
  assert.equal(store.getEntry("b"), untouched, "未出现的条目必须保持引用");
  assert.equal(store.getRevision(), before + 1);
});

test("store: removed deletes only the listed ids", () => {
  const store = new PublicRateStore();
  store.replace([row("a", 1, 1), row("b", 2, 2)]);
  store.remove(["a", "missing"]);
  assert.equal(store.getEntry("a"), undefined);
  assert.deepEqual(store.getEntry("b"), { rx_bps: 2, tx_bps: 2 });
});

test("store: no-op updates never notify subscribers", () => {
  const store = new PublicRateStore();
  let calls = 0;
  const unsubscribe = store.subscribe(() => {
    calls += 1;
  });

  store.replace([row("a", 1, 2)]);
  store.replace([row("a", 1, 2)]);
  store.merge([row("a", 1, 2)]);
  store.remove(["missing"]);
  assert.equal(calls, 1, "只有第一次替换真的改变了内容");

  store.merge([row("a", 1, 3)]);
  store.remove(["a"]);
  assert.equal(calls, 3);

  unsubscribe();
  store.replace([row("a", 1, 1)]);
  assert.equal(calls, 3, "退订后不再通知");
});

test("store: clear drops every realtime entry", () => {
  const store = new PublicRateStore();
  store.replace([row("a", 1, 1)]);
  store.clear();
  assert.equal(store.getEntries().size, 0);
  assert.equal(store.getEntry("a"), undefined);
});

/* ------------------------------------------------------------------ */
/* 重连退避 / reconnect backoff                                        */
/* ------------------------------------------------------------------ */

test("reconnect delay doubles from 1s and caps at 30s", () => {
  assert.equal(PUBLIC_RATES_RECONNECT_BASE_MS, 1_000);
  assert.equal(PUBLIC_RATES_RECONNECT_MAX_MS, 30_000);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map(publicRatesReconnectDelay),
    [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000],
  );
});

test("reconnect delay sanitizes zero / negative / non-finite attempts", () => {
  for (const attempt of [0, -3, Number.NaN, Infinity, -Infinity]) {
    assert.equal(publicRatesReconnectDelay(attempt), 1_000);
  }
  assert.equal(publicRatesReconnectDelay(2.9), 2_000);
});

/* ------------------------------------------------------------------ */
/* 同源 URL / same-origin URL                                          */
/* ------------------------------------------------------------------ */

test("websocket url uses wss on https and the fixed public path", () => {
  assert.equal(PUBLIC_RATES_WS_PATH, "/api/v1/public/ws");
  assert.equal(
    publicRatesWebSocketUrl({ protocol: "https:", host: "example.com" }),
    "wss://example.com/api/v1/public/ws",
  );
  assert.equal(
    publicRatesWebSocketUrl({ protocol: "http:", host: "127.0.0.1:8787" }),
    "ws://127.0.0.1:8787/api/v1/public/ws",
  );
});

/* ------------------------------------------------------------------ */
/* 卡片 / Hero 取值 / resolution                                       */
/* ------------------------------------------------------------------ */

const SERVER = {
  id: "a",
  online: true,
  net_rx_bps: 120,
  net_tx_bps: 34,
};

test("resolve: offline never shows realtime or HTTP rates", () => {
  assert.deepEqual(
    resolveServerRate(
      { ...SERVER, online: false },
      { rx_bps: 9_999, tx_bps: 9_999 },
    ),
    { rx_bps: null, tx_bps: null },
  );
});

test("resolve: falls back to HTTP when no realtime entry exists", () => {
  assert.deepEqual(resolveServerRate(SERVER, undefined), {
    rx_bps: 120,
    tx_bps: 34,
  });
});

test("resolve: realtime wins per direction, missing direction falls back", () => {
  assert.deepEqual(
    resolveServerRate(SERVER, { rx_bps: 2_500_000, tx_bps: 512_000 }),
    { rx_bps: 2_500_000, tx_bps: 512_000 },
  );
  assert.deepEqual(
    resolveServerRate(SERVER, { rx_bps: 2_500_000, tx_bps: null }),
    { rx_bps: 2_500_000, tx_bps: 34 },
  );
  assert.deepEqual(
    resolveServerRate(SERVER, { rx_bps: null, tx_bps: null }),
    { rx_bps: 120, tx_bps: 34 },
  );
});

test("totals: online-only sum prefers realtime and falls back per server", () => {
  const servers = [
    { id: "a", online: true, net_rx_bps: 100, net_tx_bps: 10 },
    { id: "b", online: true, net_rx_bps: 200, net_tx_bps: 20 },
    { id: "c", online: false, net_rx_bps: 9_999, net_tx_bps: 9_999 },
  ];
  const rates = new Map([
    ["a", { rx_bps: 1_000, tx_bps: 100 }],
    ["c", { rx_bps: 8_888, tx_bps: 8_888 }],
  ]);
  assert.deepEqual(sumVisibleRates(servers, rates), {
    rx: 1_000 + 200,
    tx: 100 + 20,
  });
});

test("totals: 0 is a real reading, no readings is null", () => {
  assert.deepEqual(
    sumVisibleRates(
      [{ id: "a", online: true, net_rx_bps: 0, net_tx_bps: 0 }],
      new Map(),
    ),
    { rx: 0, tx: 0 },
  );
  assert.equal(sumVisibleRates([], new Map()), null);
  assert.deepEqual(
    sumVisibleRates(
      [
        {
          id: "a",
          online: true,
          net_rx_bps: null,
          net_tx_bps: null,
        },
      ],
      new Map([["a", { rx_bps: null, tx_bps: 7 }]]),
    ),
    { rx: null, tx: 7 },
  );
});

test("totals: without WS it matches the old HTTP aggregation", () => {
  const servers = [
    { id: "a", online: true, net_rx_bps: 120_000, net_tx_bps: 34_000 },
    { id: "b", online: true, net_rx_bps: 780_000, net_tx_bps: 91_000 },
    { id: "c", online: false, net_rx_bps: 1, net_tx_bps: 2 },
  ];
  assert.deepEqual(sumVisibleRates(servers, new Map()), {
    rx: 900_000,
    tx: 125_000,
  });
});

test("status keys are stable i18n keys", () => {
  assert.equal(
    publicRatesStatusKey("live"),
    "publicStatus.realtime.live",
  );
  assert.equal(
    publicRatesStatusKey("fallback"),
    "publicStatus.realtime.fallback",
  );
  assert.equal(
    publicRatesStatusKey("connecting"),
    "publicStatus.realtime.connecting",
  );
  assert.equal(
    publicRatesStatusKey("paused"),
    "publicStatus.realtime.paused",
  );
});
