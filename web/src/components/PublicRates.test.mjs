import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

/**
 * 实时速率接线契约 / wiring contract.
 *
 * 纯逻辑（帧解析、替换 / 合并、退避、回退）已由 `src/lib/publicRates.test.mjs`
 * 覆盖；这里钉住那些「改一行就悄悄丢需求」的接线：
 * - 页面先有 HTTP 快照，Provider 只包内容区；
 * - WS 首帧替换、增量合并、removed 删除；
 * - 断线 / 超限 → 清空实时值 → 卡片回退 HTTP，HTTP 轮询保持 20 秒；
 * - 页面隐藏暂停、恢复可见重连；重连走 1s→2s→…→30s 退避；
 * - 卡片与 Hero 通过 store 订阅自己需要的切片，不整页 setState；
 * - i18n 只新增连接状态点的读屏文案，两种语言都有。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) =>
  readFileSync(path.resolve(HERE, relative), "utf8");

test("the provider creates the socket and handles the three frame kinds", () => {
  const source = read("./status/PublicRates.tsx");

  assert.match(source, /new WebSocket\(/);
  assert.match(source, /publicRatesWebSocketUrl\(window\.location\)/);
  // 首帧替换 / 增量合并 / removed 删除，三者缺一不可。
  assert.match(source, /store\.replace\(message\.servers\)/);
  assert.match(source, /store\.merge\(message\.servers\)/);
  assert.match(source, /store\.remove\(message\.ids\)/);
  assert.match(source, /awaitingSnapshot/);
  // 断线 → 清空实时值（卡片立即回退 HTTP）。
  assert.match(source, /store\.clear\(\)/);
});

test("reconnect uses the shared exponential backoff and stops on hidden", () => {
  const source = read("./status/PublicRates.tsx");

  assert.match(source, /publicRatesReconnectDelay\(attempt\)/);
  assert.match(source, /visibilitychange/);
  assert.match(source, /document\.hidden/);
  assert.match(source, /clearRetry\(\)/);
  assert.match(source, /setStatus\("paused"\)/);
  // 连接失败只切状态 + 重连，不弹 toast / 不抛出页面错误。
  assert.doesNotMatch(source, /toast\(|throw new Error|setError\(/);
});

test("cards subscribe per id; the page is never re-rendered by the map", () => {
  const source = read("./status/PublicRates.tsx");
  const card = read("./status/ServerCard.tsx");

  assert.match(source, /useSyncExternalStore/);
  assert.match(source, /getEntry\(serverId\)/);
  assert.match(source, /getRevision\(\)/);
  assert.match(card, /useServerRate\(server\.id\)/);
  // 卡片按方向回退 HTTP；离线 / removed 不显示实时值。
  assert.match(card, /resolveServerRate\(server, realtime\)/);
  assert.match(card, /formatRate\(resolved\.rx_bps\)/);
  assert.match(card, /formatRate\(resolved\.tx_bps\)/);
  // 速率值有稳定的数据插槽，截图 / 断言脚本按方向读取。
  assert.match(card, /data-traffic-kind=\{kind\}/);
  assert.match(card, /data-rate-direction=\{direction\}/);
  assert.match(card, /min-w-\[4\.25rem\]/);
});

test("the hero sums realtime rates and falls back to HTTP", () => {
  const hero = read("./status/Hero.tsx");
  const status = read("../pages/Status.tsx");

  assert.match(hero, /usePublicRateTotals\(servers\)/);
  assert.match(hero, /usePublicRatesStatus\(\)/);
  assert.match(hero, /data-realtime-status=\{realtimeStatus\}/);
  // 流量摘要仍来自 HTTP summary；只有速率走实时 map。
  assert.match(hero, /summary\.traffic_today/);
  assert.match(hero, /summary\.traffic_month/);
  // HTTP 快照先到，Provider 只包内容区且随节点数开关。
  assert.match(status, /<PublicRatesProvider enabled=\{data\.servers\.length > 0\}>/);
  assert.match(status, /<StatusContent data=\{status\.data\} \/>/);
});

test("the HTTP 20-second fallback polling is untouched", () => {
  const queries = read("../lib/queries.ts");
  assert.match(queries, /refetchInterval: \(query\) =>/);
  assert.match(queries, /return PUBLIC_STATUS_POLL_MS/);
  assert.match(queries, /refetchIntervalInBackground:\s*false/);
});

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
