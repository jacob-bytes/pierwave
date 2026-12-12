import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 实时速率订阅边界。
 *
 * 需求：WebSocket 每秒推进时，只允许 Hero 的速率数字 / 状态点、以及卡片里
 * 的两行速率重渲染。Hero 与整张 ServerCard 都不能直接订阅 rate store，
 * 否则每秒会带着标题、迷你图、点阵等整块重渲染。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const HERO = read("./status/Hero.tsx");
const CARD = read("./status/ServerCard.tsx");

test("Hero itself does not subscribe to the live-rate store", () => {
  const heroBody = HERO.slice(HERO.indexOf("export function Hero("));
  assert.doesNotMatch(heroBody, /usePublicRateTotals\(/);
  assert.doesNotMatch(heroBody, /usePublicRatesStatus\(/);
  assert.doesNotMatch(heroBody, /const rate = usePublicRateTotals/);
  // 数字与状态点各自是小组件，由它们订阅。
  assert.match(heroBody, /value=\{<HeroRateValue servers=\{servers\} \/>\}/);
  assert.match(heroBody, /label=\{<HeroRateLabel \/>\}/);
  // 性能探针只计数，不参与渲染；Hero 自身的计数应为 0 才说明没有整块重渲染。
  assert.match(heroBody, /countRender\("Hero"\)/);
});

test("the rate number and the status dot are subscribed in their own components", () => {
  const value = HERO.slice(
    HERO.indexOf("function HeroRateValue("),
    HERO.indexOf("function HeroRateLabel("),
  );
  assert.match(value, /usePublicRateTotals\(servers\)/);
  assert.match(value, /<RateFlow rate=\{rate\} \/>/);
  assert.match(value, /countRender\("HeroRateValue"\)/);

  const label = HERO.slice(
    HERO.indexOf("function HeroRateLabel("),
    HERO.indexOf("/**\n * 大洲段"),
  );
  assert.match(label, /usePublicRatesStatus\(\)/);
  assert.match(label, /publicRatesStatusKey\(realtimeStatus\)/);
  assert.match(label, /countRender\("HeroRateLabel"\)/);
  // 数值每秒变化时状态点不参与：它只依赖连接状态。
  assert.doesNotMatch(label, /usePublicRateTotals/);
});

test("ServerCard does not subscribe; only the two rate rows do", () => {
  const rates = CARD.slice(
    CARD.indexOf("function TrafficRates("),
    CARD.indexOf("function TrafficFooter("),
  );
  assert.match(rates, /useServerRate\(server\.id\)/);
  assert.match(rates, /resolveServerRate\(server, realtime\)/);
  assert.match(rates, /countRender\("TrafficRates"\)/);
  // 两个方向共用一次订阅，不在一张卡上挂两个 listener。
  assert.equal((rates.match(/useServerRate\(/g) ?? []).length, 1);

  const cardBody = CARD.slice(CARD.indexOf("export function ServerCard("));
  assert.doesNotMatch(cardBody, /useServerRate\(/);
  assert.match(cardBody, /countRender\("ServerCard"\)/);
  assert.match(cardBody, /<TrafficFooter server=\{server\} \/>/);
});
