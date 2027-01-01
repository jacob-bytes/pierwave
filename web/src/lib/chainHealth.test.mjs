import assert from "node:assert/strict";
import test from "node:test";
import {
  ANOMALY_MIN_DELTA_MS,
  CHAIN_HEALTH_POLL_MS,
  SLOW_CHAIN_DELTA_MS,
  chainAnomalyWindows,
  chainDiagnosis,
  chainDiagnosisReason,
  chainEndpointAddress,
  chainEndpointAddressIssue,
  chainEndpointNameIssue,
  chainEndpointServerName,
  chainLatestSampleTs,
  chainLatestSeriesTs,
  chainLegendGroups,
  chainLatencyWindow,
  chainColumnPlan,
  chainLossAt,
  chainLossTone,
  CHAIN_ROUTE_ELLIPSIS,
  chainPointX,
  chainRoutePreview,
  chainSeriesMax,
  chainSeriesWindow,
  buildChainTrendData,
  chainDeltaTone,
  chainHasTrend,
  chainSegmentSlowed,
  chainHealthState,
  chainLastHopUnmeasurable,
  chainNodeIssue,
  chainStatus,
  chainTimeTicks,
  chainTopology,
  chainTopologyEdgeEstimated,
  chainTopologyGraph,
  summaryDeltaTone,
  worstHopDeltaMs,
  worstHopTone,
  formatChainClock,
  formatChainTime,
  formatLossPct,
  formatLossProbes,
  formatMs,
  formatPercentValue,
  formatSignedMs,
  isChainBalancedStrategy,
  isChainHealthUnsupported,
  isChainSingleChoiceStrategy,
  normalizeChainHealth,
  resolveChainLatencyRange,
  segmentSeries,
  segmentTrends,
} from "./chainHealth.ts";
import { ApiError } from "./apiError.ts";

function point(ts, p50, p10 = null, p90 = null, samples = 3, lossPct = null) {
  return { ts, p50, p10, p90, samples, lossPct };
}

/** 原始契约里的桶（snake_case），用于验证 `series[].loss_pct` 归一化。 */
function rawPoint(ts, p50, p10 = null, p90 = null, samples = 3, lossPct = null) {
  return { ts, p50, p10, p90, samples, loss_pct: lossPct };
}

function chain(overrides = {}) {
  return {
    id: "chain-1",
    name: "香港 → 东京",
    hops: 2,
    missing_hops: [],
    estimated: false,
    series: [
      point(1_800_000_000, 20, 18, 22),
      point(1_800_000_900, 21, 19, 23),
    ],
    segments: [
      {
        seq: 1,
        from: "香港-01",
        to: "东京-01",
        p50: 20,
        delta_ms: 1,
        contribution_pct: 100,
      },
      {
        seq: 2,
        from: "东京-01",
        to: "10.0.0.8",
        p50: 1,
        delta_ms: 0,
        contribution_pct: 0,
      },
    ],
    diagnosis: { kind: "single_hop", seq: 1 },
    ...overrides,
  };
}

function payload(chains, summary = undefined) {
  return {
    generated_at: 1_800_001_000,
    hours: 24,
    bucket: 900,
    chains,
    ...(summary === undefined
      ? {}
      : { summary }),
  };
}

test("range switches between 24h/15m and 7d/1h, defaulting to 24h", () => {
  assert.deepEqual(chainLatencyWindow("24h"), { hours: 24, bucket: 900 });
  assert.deepEqual(chainLatencyWindow("7d"), { hours: 168, bucket: 3600 });
  assert.equal(resolveChainLatencyRange("7d"), "7d");
  assert.equal(resolveChainLatencyRange("6h"), "24h");
  assert.equal(resolveChainLatencyRange(null), "24h");
  assert.equal(CHAIN_HEALTH_POLL_MS, 30_000);
});

test("missing chains array is unsupported; empty chains is empty", () => {
  assert.deepEqual(normalizeChainHealth(null), { status: "unsupported" });
  assert.deepEqual(normalizeChainHealth({}), { status: "unsupported" });
  assert.deepEqual(normalizeChainHealth({ chains: "nope" }), {
    status: "unsupported",
  });

  const empty = normalizeChainHealth({ chains: [] });
  assert.equal(empty.status, "empty");
  assert.equal(empty.snapshot.chains.length, 0);
  assert.equal(empty.snapshot.hasSamples, false);
});

test("a non-empty array of invalid chains is unsupported, not empty", () => {
  const result = normalizeChainHealth({ chains: [{ name: "no id" }] });
  assert.equal(result.status, "unsupported");
});

test("summary numbers are read from the backend contract", () => {
  const result = normalizeChainHealth(
    payload(
      [chain()],
      {
        hop_p50_ms: 67,
        delta_ms: 15,
        slow_chains: 1,
        total_chains: 4,
        worst_hop: {
          chain_id: "chain-9",
          chain_name: "三跳单线",
          seq: 2,
          p50_ms: 43,
        },
      },
    ),
  );
  assert.equal(result.status, "ok");
  const { summary, generatedAt, hours, bucket } = result.snapshot;
  assert.equal(generatedAt, 1_800_001_000);
  assert.equal(hours, 24);
  assert.equal(bucket, 900);
  assert.equal(summary.hopP50, 67);
  assert.equal(summary.deltaMs, 15);
  assert.equal(summary.slowChains, 1);
  assert.equal(summary.totalChains, 4);
  assert.deepEqual(summary.worstHop, {
    chainId: "chain-9",
    chainName: "三跳单线",
    seq: 2,
    p50Ms: 43,
  });
});

test("summary falls back to segments without inventing zeros", () => {
  const result = normalizeChainHealth(payload([chain()]));
  assert.equal(result.status, "ok");
  const { summary } = result.snapshot;
  assert.equal(summary.hopP50, 10.5);
  assert.equal(summary.deltaMs, 0.5);
  assert.equal(summary.slowChains, 0);
  assert.equal(summary.totalChains, 1);
  assert.deepEqual(summary.worstHop, {
    chainId: "chain-1",
    chainName: "香港 → 东京",
    seq: 1,
    p50Ms: 20,
  });
});

test("last hop missing is called out and excluded from the hop sum", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [2],
        estimated: true,
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 14.1,
            delta_ms: 0,
            contribution_pct: 0,
          },
        ],
      }),
    ]),
  );
  assert.equal(result.status, "ok");
  const item = result.snapshot.chains[0];
  assert.equal(item.hops, 2);
  assert.deepEqual(item.missingHops, [2]);
  assert.equal(item.lastHopMissing, true);
  assert.equal(item.estimated, true);
  assert.equal(item.segments.length, 2);
  assert.equal(item.segments[1].missing, true);
  assert.equal(item.latestP50, 21); // series is still the chain-level curve
  assert.equal(item.hasSamples, true);
});

test("a chain with a declared missing hop but no segments still has a row per hop", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        hops: 3,
        missing_hops: [2, 3],
        estimated: true,
        segments: [],
        series: [],
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.segments.length, 3);
  assert.deepEqual(item.missingHops, [1, 2, 3]);
  assert.equal(item.lastHopMissing, true);
  assert.equal(item.hasSamples, false);
  assert.equal(item.estimated, true);
});

test("estimated comes from the contract only, never from missing_hops", () => {
  // 旧主控没有 estimated 字段：即使有缺跳也不显示「估算」徽章。
  const legacyRaw = chain({ hops: 2, missing_hops: [2], segments: [] });
  delete legacyRaw.estimated;
  const legacy = normalizeChainHealth(payload([legacyRaw])).snapshot.chains[0];
  assert.equal(legacy.estimated, false, "missing field is not an estimate");
  assert.ok(legacy.missingHops.includes(2), "missing hops stay reported");
  assert.equal(legacy.lastHopMissing, true);

  // 显式 false 同样不显示；缺跳提示由 missingHops / lastHopMissing 承担。
  const explicitFalse = normalizeChainHealth(
    payload([chain({ hops: 2, missing_hops: [2], estimated: false, segments: [] })]),
  ).snapshot.chains[0];
  assert.equal(explicitFalse.estimated, false);

  // 后端显式标 true 才是多路径估算，和缺跳无关。
  const multiPath = normalizeChainHealth(
    payload([chain({ hops: 2, missing_hops: [], estimated: true })]),
  ).snapshot.chains[0];
  assert.equal(multiPath.estimated, true);
  assert.deepEqual(multiPath.missingHops, []);
});

test("legacy sparse series is sorted and de-duplicated", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        series: [
          point(300, 30, 40, 20),
          point(100, 10),
          { ts: 200, p50: 20, samples: 0 },
          point(100, 11),
        ],
      }),
    ]),
  );
  const series = result.snapshot.chains[0].series;
  assert.deepEqual(
    series.map((item) => item.ts),
    [100, 200, 300],
  );
  assert.equal(series[0].p50, 11);
  assert.equal(series[1].p50, null);
  assert.equal(series[1].samples, 0);
  // P10 / P90 swapped for display.
  assert.equal(series[2].p10, 20);
  assert.equal(series[2].p90, 40);
});

test("fixed-length contract series keeps empty buckets and positions x by ts", () => {
  const start = 1_800_000_000;
  const bucket = 900;
  const slots = Array.from({ length: 96 }, (_, index) =>
    index >= 20 && index < 30
      ? null
      : rawPoint(start + index * bucket, 20 + (index % 5)),
  );
  const result = normalizeChainHealth(
    payload([chain({ series: slots })]),
  );
  const series = result.snapshot.chains[0].series;

  assert.equal(series.length, 96, "空槽不能被丢掉，时间轴仍是 96 个桶");
  for (let index = 20; index < 30; index += 1) {
    assert.equal(series[index].ts, start + index * bucket);
    assert.equal(series[index].p50, null, `第 ${index} 槽必须保留为空桶`);
    assert.equal(series[index].samples, 0);
  }
  // 第 19 槽与第 30 槽之间跨过 10 个空槽：11 个桶的间隔不能被压缩。
  assert.equal(series[30].ts - series[19].ts, 11 * bucket);

  const window = chainSeriesWindow(series);
  assert.deepEqual(window, {
    startTs: start,
    endTs: start + 95 * bucket,
  });
  const xOfSlot = (index) =>
    chainPointX(series[index].ts, window, 1000);
  // 96 个等距槽：第 20 槽在 20/95 处，误差 <1px；按有效点压缩会偏出 20px。
  assert.ok(Math.abs(xOfSlot(20) - (20 / 95) * 1000) < 1);
  assert.ok(Math.abs(xOfSlot(30) - (30 / 95) * 1000) < 1);
  assert.ok(Math.abs(xOfSlot(20) - (20 / 85) * 1000) > 10);
});

test("slow chain is derived from segment deltas when summary is absent", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        segments: [
          {
            seq: 1,
            from: "A",
            to: "B",
            p50: 20,
            delta_ms: SLOW_CHAIN_DELTA_MS,
            contribution_pct: 100,
          },
        ],
      }),
    ]),
  );
  assert.equal(result.snapshot.chains[0].slow, true);
  assert.equal(result.snapshot.summary.slowChains, 1);
});

test("a measurable segment without samples is a row, not a missing hop", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        hops: 3,
        missing_hops: [3],
        estimated: false,
        series: [],
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "日本-02",
            p50: null,
            delta_ms: null,
            contribution_pct: 0,
          },
          {
            seq: 2,
            from: "日本-02",
            to: "美国-04",
            p50: null,
            delta_ms: null,
            contribution_pct: 0,
          },
        ],
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.segments[0].missing, false);
  assert.equal(item.segments[0].p50, null);
  assert.equal(item.segments[2].missing, true);
  assert.deepEqual(item.missingHops, [3]);
  assert.equal(item.hasSamples, false);
  assert.equal(chainDiagnosis(item).kind, "unknown");
});

test("diagnosis single_hop carries delta and contribution", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        diagnosis: { kind: "single_hop", seq: 1 },
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 29,
            delta_ms: 15,
            contribution_pct: 95,
          },
        ],
      }),
    ]),
  );
  const view = chainDiagnosis(result.snapshot.chains[0]);
  assert.equal(view.kind, "single_hop");
  assert.equal(view.seq, 1);
  assert.equal(view.overallDeltaMs, 15);
  assert.equal(view.segmentDeltaMs, 15);
  assert.equal(view.contributionPct, 95);
});

test("diagnosis falls back to unknown when the named hop has no sample", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        diagnosis: { kind: "single_hop", seq: 2 },
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 29,
            delta_ms: 15,
            contribution_pct: 95,
          },
        ],
      }),
    ]),
  );
  assert.equal(chainDiagnosis(result.snapshot.chains[0]).kind, "unknown");
});

test("diagnosis overall is kept; no samples is always unknown", () => {
  const overall = normalizeChainHealth(
    payload([
      chain({
        diagnosis: { kind: "overall" },
        segments: [
          {
            seq: 1,
            from: "A",
            to: "B",
            p50: 20,
            delta_ms: 5,
            contribution_pct: 50,
          },
          {
            seq: 2,
            from: "B",
            to: "C",
            p50: 20,
            delta_ms: 5,
            contribution_pct: 50,
          },
        ],
      }),
    ]),
  );
  assert.equal(chainDiagnosis(overall.snapshot.chains[0]).kind, "overall");

  const empty = normalizeChainHealth(
    payload([chain({ series: [], segments: [] })]),
  );
  assert.equal(chainDiagnosis(empty.snapshot.chains[0]).kind, "unknown");
});

test("multi-series trend keeps only chains with samples and unions timestamps", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        id: "a",
        name: "A",
        series: [
          point(300, 30),
          point(100, 10),
          point(200, 20),
        ],
      }),
      chain({
        id: "b",
        name: "B",
        series: [point(100, 5), point(300, null, null, null, 0)],
      }),
      chain({ id: "c", name: "C", series: [] }),
    ]),
  );
  const { rows, series } = buildChainTrendData(result.snapshot.chains);
  assert.deepEqual(
    series.map((item) => item.id),
    ["a", "b"],
  );
  assert.equal(chainHasTrend(result.snapshot.chains[2]), false);
  assert.deepEqual(rows, [
    { ts: 100, a: 10, b: 5 },
    { ts: 200, a: 20, b: null },
    { ts: 300, a: 30, b: null },
  ]);
});

test("multi-series trend is empty when no chain has a curve", () => {
  const result = normalizeChainHealth(
    payload([chain({ series: [] }), chain({ id: "b", series: [] })]),
  );
  assert.deepEqual(buildChainTrendData(result.snapshot.chains), {
    rows: [],
    series: [],
  });
});

test("list status is normal / slow / insufficient", () => {
  const base = normalizeChainHealth(payload([chain()])).snapshot.chains[0];
  assert.equal(chainStatus(base), "normal");
  assert.equal(
    chainStatus({ ...base, hasSamples: false, deltaMs: 10 }),
    "insufficient",
  );
  assert.equal(chainStatus({ ...base, deltaMs: null }), "insufficient");
  assert.equal(chainStatus({ ...base, slow: true, deltaMs: 8 }), "slow");
});

test("contract status wins: an offline node blocks a chain with healthy samples", () => {
  const parsed = normalizeChainHealth(
    payload([
      chain({
        status: {
          kind: "blocked",
          cause: "node_offline",
          node: { seq: 2, name: "大阪-01" },
        },
      }),
    ]),
  ).snapshot.chains[0];

  assert.equal(parsed.hasSamples, true, "samples are healthy in this case");
  assert.equal(parsed.slow, false);
  assert.deepEqual(parsed.status, {
    kind: "blocked",
    cause: "node_offline",
    node: { seq: 2, name: "大阪-01" },
  });
  assert.equal(chainStatus(parsed), "blocked");
  assert.equal(
    chainHealthState(parsed, {
      enabled: true,
      degraded: false,
      blocked_reason: null,
    }),
    "blocked",
  );
  assert.deepEqual(chainNodeIssue(parsed), {
    kind: "offline",
    node: { seq: 2, name: "大阪-01" },
  });
});

test("contract status degrades on an unhealthy node and keeps the node name", () => {
  const parsed = normalizeChainHealth(
    payload([
      chain({
        status: {
          kind: "degraded",
          cause: "node_unhealthy",
          node: { seq: 3, name: "东京-02" },
        },
      }),
    ]),
  ).snapshot.chains[0];
  assert.equal(chainStatus(parsed), "degraded");
  assert.equal(
    chainHealthState(parsed, {
      enabled: true,
      degraded: false,
      blocked_reason: null,
    }),
    "degraded",
  );
  assert.deepEqual(chainNodeIssue(parsed), {
    kind: "unhealthy",
    node: { seq: 3, name: "东京-02" },
  });
});

test("missing or malformed status falls back to the slow / sample logic", () => {
  const base = normalizeChainHealth(payload([chain()])).snapshot.chains[0];
  assert.equal(base.status, null);

  // 旧主控：没有 status → 现有判定不变。
  assert.equal(chainStatus(base), "normal");
  assert.equal(chainStatus({ ...base, slow: true, deltaMs: 8 }), "slow");
  assert.equal(
    chainStatus({ ...base, hasSamples: false, deltaMs: null }),
    "insufficient",
  );

  // 字段在但 kind 不认识 / 不是对象 → 整体按缺失处理，不猜状态。
  for (const status of [
    { kind: "nope", cause: "node_offline", node: { seq: 1, name: "x" } },
    { kind: "", cause: null, node: null },
    "blocked",
    null,
    42,
  ]) {
    const parsed = normalizeChainHealth(payload([chain({ status })]))
      .snapshot.chains[0];
    assert.equal(parsed.status, null, JSON.stringify(status));
    assert.equal(chainStatus(parsed), "normal");
  }

  // cause / node 不合法只丢原因，不丢 kind。
  const parsed = normalizeChainHealth(
    payload([
      chain({
        status: { kind: "ok", cause: "nope", node: { seq: 1, name: " " } },
      }),
    ]),
  ).snapshot.chains[0];
  assert.deepEqual(parsed.status, { kind: "ok", cause: null, node: null });
  assert.equal(chainNodeIssue(parsed), null);
});

test("last_hop is parsed only from the new contract; missing falls back to the old path", () => {
  const base = normalizeChainHealth(payload([chain()])).snapshot.chains[0];
  assert.equal(base.lastHop, null, "old controller: no last_hop");
  assert.equal(chainLastHopUnmeasurable(base), false);

  const unmeasurable = (reason) =>
    normalizeChainHealth(
      payload([
        chain({ last_hop: { measurable: false, reason } }),
      ]),
    ).snapshot.chains[0];

  const engine = unmeasurable("engine_unsupported");
  assert.deepEqual(engine.lastHop, {
    measurable: false,
    reason: "engine_unsupported",
  });
  assert.equal(chainLastHopUnmeasurable(engine), true);

  const protocol = unmeasurable("protocol_unsupported");
  assert.deepEqual(protocol.lastHop, {
    measurable: false,
    reason: "protocol_unsupported",
  });

  // 未知原因 / 缺原因：仍然是「测不了」，但不编造具体原因。
  assert.deepEqual(unmeasurable("vendor_specific").lastHop, {
    measurable: false,
    reason: null,
  });
  assert.deepEqual(unmeasurable(null).lastHop, {
    measurable: false,
    reason: null,
  });

  // measurable 不是布尔值的半成品字段按缺失处理，不能猜「可测」。
  for (const last_hop of [
    { measurable: "false", reason: "engine_unsupported" },
    { measurable: 0, reason: "engine_unsupported" },
    { reason: "engine_unsupported" },
    "nope",
    null,
  ]) {
    const parsed = normalizeChainHealth(payload([chain({ last_hop })]))
      .snapshot.chains[0];
    assert.equal(parsed.lastHop, null, JSON.stringify(last_hop));
    assert.equal(chainLastHopUnmeasurable(parsed), false);
  }

  // 可测链忽略残留 reason。
  const measurable = normalizeChainHealth(
    payload([
      chain({ last_hop: { measurable: true, reason: "engine_unsupported" } }),
    ]),
  ).snapshot.chains[0];
  assert.deepEqual(measurable.lastHop, { measurable: true, reason: null });
});

test("kind=unknown is its own muted state, not blocked / degraded", () => {
  const parsed = normalizeChainHealth(
    payload([
      chain({
        status: { kind: "unknown", cause: "unmeasurable", node: null },
        last_hop: { measurable: false, reason: "engine_unsupported" },
      }),
    ]),
  ).snapshot.chains[0];

  assert.deepEqual(parsed.status, {
    kind: "unknown",
    cause: "unmeasurable",
    node: null,
  });
  // 中间段有健康样本也一样：这条链的最后一跳根本测不了。
  assert.equal(parsed.hasSamples, true);
  assert.equal(chainStatus(parsed), "unknown");
  assert.equal(
    chainHealthState(parsed, {
      enabled: true,
      degraded: true,
      blocked_reason: "证书过期",
    }),
    "unknown",
    "unknown is not overridden by the old config flags",
  );
  assert.notEqual(chainStatus(parsed), "degraded");
  assert.notEqual(chainStatus(parsed), "blocked");

  // 旧契约没有 status：配置级 degraded 仍然照旧。
  const base = normalizeChainHealth(payload([chain()])).snapshot.chains[0];
  assert.equal(
    chainHealthState(base, {
      enabled: true,
      degraded: true,
      blocked_reason: null,
    }),
    "degraded",
  );
});

test("kind=ok keeps slow and sample fallback; config only fills a missing status", () => {  const base = normalizeChainHealth(payload([chain()])).snapshot.chains[0];
  const ok = { ...base, status: { kind: "ok", cause: "slow", node: null } };
  assert.equal(chainStatus(ok), "normal");
  assert.equal(
    chainStatus({ ...ok, slow: true, deltaMs: 8 }),
    "slow",
    "kind=ok + slow still shows the slow badge",
  );
  assert.equal(
    chainStatus({ ...ok, hasSamples: false, deltaMs: null }),
    "insufficient",
    "kind=ok with no samples is still insufficient",
  );

  const blockedConfig = {
    enabled: true,
    degraded: false,
    blocked_reason: "证书过期",
  };
  assert.equal(
    chainHealthState(ok, blockedConfig),
    "ok",
    "an explicit status overrides the old config flags",
  );
  assert.equal(
    chainHealthState(base, blockedConfig),
    "blocked",
    "missing status falls back to the old blocked_reason",
  );
  assert.equal(
    chainHealthState(base, {
      enabled: true,
      degraded: true,
      blocked_reason: null,
    }),
    "degraded",
  );
  assert.equal(
    chainHealthState(ok, {
      enabled: false,
      degraded: false,
      blocked_reason: "证书过期",
    }),
    "disabled",
    "a disabled chain stays disabled",
  );
});

test("segment slow highlight shares the whole-chain verdict", () => {
  // 整链慢：只有贡献正增量的段才高亮，下降段不跟着亮。
  assert.equal(chainSegmentSlowed({ slow: true }, { deltaMs: 8 }), true);
  assert.equal(chainSegmentSlowed({ slow: true }, { deltaMs: 0.5 }), true);
  assert.equal(chainSegmentSlowed({ slow: true }, { deltaMs: -2 }), false);
  assert.equal(chainSegmentSlowed({ slow: true }, { deltaMs: null }), false);
  // 单段 +10ms 但整链未慢（其他段回落）：段不单独高亮，和 KPI 0 条慢链一致。
  assert.equal(chainSegmentSlowed({ slow: false }, { deltaMs: 10 }), false);
});

test("delta tone warns only for chains marked slow, not for any positive delta", () => {
  assert.equal(chainDeltaTone(3, false), "muted", "小幅变慢不是 warning");
  assert.equal(chainDeltaTone(3, true), "warning");
  assert.equal(chainDeltaTone(-3, false), "primary", "变快用 primary");
  assert.equal(chainDeltaTone(0, false), "muted");
  assert.equal(chainDeltaTone(null, false), "muted");
  assert.equal(chainDeltaTone(null, true), "muted");

  // KPI 的「较上一周期」没有 chain.slow，只能按同一个 8ms 阈值判断。
  assert.equal(summaryDeltaTone(3), "muted");
  assert.equal(summaryDeltaTone(SLOW_CHAIN_DELTA_MS), "warning");
  assert.equal(summaryDeltaTone(-1), "primary");
  assert.equal(summaryDeltaTone(null), "muted");
});

test("worst hop KPI warns only when that segment is actually slow", () => {
  const chains = normalizeChainHealth(
    payload([
      chain({
        segments: [
          {
            seq: 1,
            from: "A",
            to: "B",
            p50: 40,
            delta_ms: 3,
            contribution_pct: 100,
          },
          {
            seq: 2,
            from: "B",
            to: "C",
            p50: 80,
            delta_ms: 12,
            contribution_pct: 100,
          },
        ],
      }),
    ]),
  ).snapshot.chains;
  const fast = {
    chainId: "chain-1",
    chainName: "香港 → 东京",
    seq: 1,
    p50Ms: 40,
  };
  const slow = { ...fast, seq: 2, p50Ms: 80 };

  assert.equal(worstHopDeltaMs(chains, fast), 3);
  assert.equal(worstHopDeltaMs(chains, slow), 12);
  assert.equal(worstHopTone(chains, fast), "muted", "3ms 不足以告警");
  assert.equal(worstHopTone(chains, slow), "warning");
  assert.equal(worstHopTone(chains, null), "muted");
  assert.equal(worstHopDeltaMs(chains, null), null);
});

test("topology stitches segment from/to and flags the missing target hop", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 4,
        missing_hops: [4],
        series: [],
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 14,
            delta_ms: 0,
            contribution_pct: 0,
          },
          {
            seq: 2,
            from: "东京-01",
            to: "新加坡-01",
            p50: 28.5,
            delta_ms: 1,
            contribution_pct: 0,
          },
          {
            seq: 3,
            from: "新加坡-01",
            to: "大阪-01",
            p50: 43.2,
            delta_ms: 2,
            contribution_pct: 100,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];
  const topology = chainTopology(item);
  assert.deepEqual(topology.nodes, [
    "香港-01",
    "东京-01",
    "新加坡-01",
    "大阪-01",
  ]);
  assert.deepEqual(topology.edges, [
    { seq: 1, p50: 14, missing: false },
    { seq: 2, p50: 28.5, missing: false },
    { seq: 3, p50: 43.2, missing: false },
  ]);
  assert.equal(topology.targetMissing, true);
});

test("topology keeps nodes for a segment with no samples", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [2],
        series: [],
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: null,
            delta_ms: null,
            contribution_pct: 0,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];
  const topology = chainTopology(item);
  assert.deepEqual(topology.nodes, ["香港-01", "东京-01"]);
  assert.deepEqual(topology.edges, [{ seq: 1, p50: null, missing: true }]);
  assert.equal(topology.targetMissing, true);
});

test("nodes contract drives source/hop/target roles and keeps the final hop data", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [],
        series: [],
        nodes: [
          {
            seq: 0,
            server_id: "server-a",
            name: "香港-01",
            role: "source",
            status: "online",
          },
          {
            seq: 1,
            name: " 东京-01 ",
            role: "hop",
            status: "OFFLINE",
          },
          { seq: 2, name: "链目标", role: "target", status: null },
        ],
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 14,
            delta_ms: 1,
            contribution_pct: 100,
          },
          {
            seq: 2,
            from: "东京-01",
            to: "10.0.0.8",
            p50: 6,
            delta_ms: 0,
            contribution_pct: 0,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];

  assert.deepEqual(
    item.nodes.map((node) => [node.seq, node.name, node.role, node.status]),
    [
      [0, "香港-01", "source", "online"],
      [1, "东京-01", "hop", "offline"],
      [2, "链目标", "target", null],
    ],
  );

  const graph = chainTopologyGraph(item);
  assert.deepEqual(
    graph.nodes.map((node) => [node.role, node.name, node.status]),
    [
      ["source", "香港-01", "online"],
      ["hop", "东京-01", "offline"],
      ["target", "链目标", null],
    ],
  );
  // 最后一跳已有真实数据：不能因为位置靠后就标成「无历史数据」。
  assert.deepEqual(graph.edges, [
    { seq: 1, p50: 14, missing: false },
    { seq: 2, p50: 6, missing: false },
  ]);
  assert.equal(graph.targetMissing, false);
});

test("a segment with series samples is not 'no history' when window p50 is missing", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [],
        series: [],
        nodes: [
          { seq: 0, name: "香港-01", role: "source", status: "online" },
          { seq: 1, name: "东京-01", role: "hop", status: "online" },
          { seq: 2, name: "链目标", role: "target", status: null },
        ],
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 14,
            delta_ms: 1,
            contribution_pct: 100,
          },
          {
            seq: 2,
            from: "东京-01",
            to: "10.0.0.8",
            p50: null,
            delta_ms: null,
            contribution_pct: 0,
            series: [
              { ts: 1_800_000_000, p50: 6, samples: 3 },
              { ts: 1_800_000_900, p50: 7, samples: 3 },
            ],
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];

  const graph = chainTopologyGraph(item);
  assert.deepEqual(graph.edges.at(-1), {
    seq: 2,
    p50: 7,
    missing: false,
  });
  assert.equal(graph.targetMissing, false);
});

test("edge seq follows the target node seq instead of assuming a zero-based path", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [],
        series: [],
        nodes: [
          { seq: 10, name: "香港-01", role: "source", status: "online" },
          { seq: 11, name: "东京-01", role: "hop", status: "online" },
          { seq: 12, name: "链目标", role: "target", status: null },
        ],
        segments: [
          {
            seq: 11,
            from: "香港-01",
            to: "东京-01",
            p50: 14,
            delta_ms: 1,
            contribution_pct: 100,
          },
          {
            seq: 12,
            from: "东京-01",
            to: "链目标",
            p50: 6,
            delta_ms: 0,
            contribution_pct: 0,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];

  assert.deepEqual(chainTopologyGraph(item).edges.map((edge) => edge.seq), [
    11, 12,
  ]);
});

test("nodes contract with a missing last hop keeps the target dashed and empty edge", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [2],
        series: [],
        nodes: [
          { seq: 0, name: "香港-01", role: "source", status: "online" },
          { seq: 1, name: "东京-01", role: "hop", status: "online" },
          { seq: 2, name: "链目标", role: "target", status: null },
        ],
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 14,
            delta_ms: 1,
            contribution_pct: 100,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];

  const graph = chainTopologyGraph(item);
  assert.equal(graph.nodes.at(-1).role, "target");
  assert.deepEqual(graph.edges, [
    { seq: 1, p50: 14, missing: false },
    { seq: 2, p50: null, missing: true },
  ]);
  assert.equal(graph.targetMissing, true);
});

test("topology graph falls back to segments when the nodes contract is absent", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [],
        series: [],
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 14,
            delta_ms: 1,
            contribution_pct: 100,
          },
          {
            seq: 2,
            from: "东京-01",
            to: "10.0.0.8",
            p50: 6,
            delta_ms: 0,
            contribution_pct: 0,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];

  assert.equal(item.nodes.length, 0, "old controller has no nodes[]");
  const graph = chainTopologyGraph(item);
  assert.deepEqual(
    graph.nodes.map((node) => [node.role, node.name, node.status]),
    [
      ["source", "香港-01", null],
      ["hop", "东京-01", null],
      ["target", "10.0.0.8", null],
    ],
  );
  assert.deepEqual(graph.edges, [
    { seq: 1, p50: 14, missing: false },
    { seq: 2, p50: 6, missing: false },
  ]);
  assert.equal(graph.targetMissing, false);
});

test("fallback appends a synthetic target node only when the last hop is missing", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [2],
        series: [],
        segments: [
          {
            seq: 1,
            from: "香港-01",
            to: "东京-01",
            p50: 14,
            delta_ms: 1,
            contribution_pct: 100,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];

  const graph = chainTopologyGraph(item);
  assert.deepEqual(
    graph.nodes.map((node) => [node.role, node.name]),
    [
      ["source", "香港-01"],
      ["hop", "东京-01"],
      ["target", ""],
    ],
  );
  assert.deepEqual(graph.edges, [
    { seq: 1, p50: 14, missing: false },
    { seq: 2, p50: null, missing: true },
  ]);
  assert.equal(graph.targetMissing, true);
});

/* ------------------------------------------------------------------ *
 * 多成员组：members[] / member_count → 拓扑节点
 * ------------------------------------------------------------------ */

test("nodes[].members and member_count normalize into one group node", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [],
        series: [],
        nodes: [
          {
            seq: 0,
            name: "香港-01",
            role: "source",
            status: "online",
            member_count: 1,
            members: [{ server_id: "s-a", name: "香港-01", status: "ONLINE" }],
          },
          {
            seq: 1,
            name: "东京中转",
            role: "hop",
            status: "offline",
            server_id: "s-b",
            member_count: 2,
            members: [
              { server_id: "s-b", name: " 东京-01 ", status: "online" },
              { server_id: "s-c", name: "东京-02", status: "OFFLINE" },
            ],
          },
          { seq: 2, name: "链目标", role: "target", status: null },
        ],
        segments: [],
      }),
    ]),
  ).snapshot.chains[0];

  assert.deepEqual(item.nodes[1].members, [
    { serverId: "s-b", name: "东京-01", status: "online" },
    { serverId: "s-c", name: "东京-02", status: "offline" },
  ]);
  assert.equal(item.nodes[1].memberCount, 2);
  assert.equal(item.nodes[1].serverId, "s-b");
  assert.equal(item.nodes[0].memberCount, 1);
  assert.equal(item.nodes[0].serverId, null);

  const graph = chainTopologyGraph(item);
  assert.equal(graph.nodes[1].name, "东京中转");
  assert.equal(graph.nodes[1].memberCount, 2);
  assert.equal(graph.nodes[1].serverId, "s-b");
  assert.equal(graph.nodes[1].members.length, 2);
});

test("nodes[].strategy / active_server_id：只认契约值，旧主控缺字段为 null", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 3,
        missing_hops: [],
        series: [],
        nodes: [
          {
            seq: 0,
            name: "香港入口",
            role: "source",
            status: "online",
            member_count: 1,
            strategy: "round_robin",
            active_server_id: "s-hk",
            members: [{ server_id: "s-hk", name: "香港-01", status: "online" }],
          },
          {
            seq: 1,
            name: "东京中转",
            role: "hop",
            status: "online",
            server_id: "s-tk2",
            member_count: 3,
            strategy: " Failover ",
            active_server_id: " s-tk3 ",
            members: [
              { server_id: "s-tk1", name: "东京-01", status: "online" },
              { server_id: "s-tk2", name: "东京-02", status: "online" },
              { server_id: "s-tk3", name: "东京-03", status: "online" },
            ],
          },
          {
            seq: 2,
            name: "大阪中转",
            role: "hop",
            status: "online",
            member_count: 2,
            strategy: "bogus_strategy",
            members: [
              { server_id: "s-os1", name: "大阪-01", status: "online" },
              { server_id: "s-os2", name: "大阪-02", status: "online" },
            ],
          },
          { seq: 3, name: "链目标", role: "target", status: null },
        ],
        segments: [],
      }),
    ]),
  ).snapshot.chains[0];

  assert.equal(item.nodes[0].strategy, "round_robin");
  assert.equal(item.nodes[0].activeServerId, "s-hk");
  // 大小写 / 空白容忍，成员 id 去掉两端空白。
  assert.equal(item.nodes[1].strategy, "failover");
  assert.equal(item.nodes[1].activeServerId, "s-tk3");
  // 未知策略按 null，交给旧的 preferred / candidate 口径。
  assert.equal(item.nodes[2].strategy, null);
  assert.equal(item.nodes[2].activeServerId, null);

  // 入口 / 目标没有「上一跳」：即使脏数据写了策略 / 当前成员也不透出。
  const graph = chainTopologyGraph(item);
  assert.equal(graph.nodes[0].strategy, null);
  assert.equal(graph.nodes[0].activeServerId, null);
  assert.equal(graph.nodes[1].strategy, "failover");
  assert.equal(graph.nodes[1].activeServerId, "s-tk3");
  assert.equal(graph.nodes.at(-1).strategy, null);
  assert.equal(graph.nodes.at(-1).activeServerId, null);
});

test("旧主控 nodes 缺 strategy / active_server_id：一律 null，不报错", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [],
        series: [],
        nodes: [
          {
            seq: 0,
            name: "香港入口",
            role: "source",
            status: "online",
            member_count: 1,
            members: [{ server_id: "s-hk", name: "香港-01", status: "online" }],
          },
          {
            seq: 1,
            name: "东京中转",
            role: "hop",
            status: "online",
            member_count: 2,
            members: [
              { server_id: "s-tk1", name: "东京-01", status: "online" },
              { server_id: "s-tk2", name: "东京-02", status: "online" },
            ],
          },
          { seq: 2, name: "链目标", role: "target", status: null },
        ],
        segments: [],
      }),
    ]),
  ).snapshot.chains[0];

  assert.ok(item.nodes.every((node) => node.strategy === null));
  assert.ok(item.nodes.every((node) => node.activeServerId === null));
});

test("列头策略口径：多成员 hop 才显示策略 / 分担，入口、目标、单成员不显示", () => {
  assert.deepEqual(chainColumnPlan("failover", 3, "hop"), {
    kind: "choose",
    strategy: "failover",
    count: 3,
  });
  assert.deepEqual(chainColumnPlan("lowest_latency", 3, "hop"), {
    kind: "choose",
    strategy: "lowest_latency",
    count: 3,
  });
  assert.deepEqual(chainColumnPlan("round_robin", 4, "hop"), {
    kind: "balanced",
    strategy: "round_robin",
    count: 4,
  });
  assert.deepEqual(chainColumnPlan("least_conn", 2, "hop"), {
    kind: "balanced",
    strategy: "least_conn",
    count: 2,
  });
  assert.equal(chainColumnPlan("failover", 1, "hop"), null);
  assert.equal(chainColumnPlan("round_robin", 1, "hop"), null);
  assert.equal(chainColumnPlan("failover", 3, "source"), null);
  assert.equal(chainColumnPlan("round_robin", 3, "target"), null);
  assert.equal(chainColumnPlan(null, 3, "hop"), null);
  assert.equal(isChainSingleChoiceStrategy("failover"), true);
  assert.equal(isChainSingleChoiceStrategy("round_robin"), false);
  assert.equal(isChainBalancedStrategy("weighted"), true);
  assert.equal(isChainBalancedStrategy("lowest_latency"), false);
});

test("member_count without members keeps the count but exposes no members", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        nodes: [
          { seq: 0, name: "香港-01", role: "source", status: "online" },
          {
            seq: 1,
            name: "东京中转",
            role: "hop",
            status: "online",
            member_count: 3,
          },
          { seq: 2, name: "链目标", role: "target", status: null },
        ],
        segments: [],
      }),
    ]),
  ).snapshot.chains[0];

  assert.equal(item.nodes[1].memberCount, 3);
  assert.deepEqual(item.nodes[1].members, []);
  const graph = chainTopologyGraph(item);
  assert.equal(graph.nodes[1].memberCount, 3);
  assert.deepEqual(graph.nodes[1].members, []);
});

test("member_count larger than the returned members keeps the declared count", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        nodes: [
          {
            seq: 0,
            name: "香港中转",
            role: "source",
            status: "online",
            member_count: 5,
            members: [
              { server_id: "s-a", name: "香港-01", status: "online" },
              { server_id: "s-b", name: "香港-02", status: "offline" },
            ],
          },
          { seq: 1, name: "链目标", role: "target", status: null },
        ],
        segments: [],
      }),
    ]),
  ).snapshot.chains[0];

  assert.equal(item.nodes[0].memberCount, 5, "declared count wins over a truncated array");
  assert.deepEqual(item.nodes[0].members, [
    { serverId: "s-a", name: "香港-01", status: "online" },
    { serverId: "s-b", name: "香港-02", status: "offline" },
  ]);
});

test("target node never carries members even if the contract sends them", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        nodes: [
          { seq: 0, name: "香港-01", role: "source", status: "online" },
          {
            seq: 1,
            name: "链目标",
            role: "target",
            status: null,
            member_count: 2,
            members: [
              { server_id: "s-a", name: "目标-01", status: "online" },
              { server_id: "s-b", name: "目标-02", status: "offline" },
            ],
          },
        ],
        segments: [],
      }),
    ]),
  ).snapshot.chains[0];

  const target = chainTopologyGraph(item).nodes.at(-1);
  assert.equal(target.role, "target");
  assert.deepEqual(target.members, []);
  assert.equal(target.memberCount, null);
});

test("malformed members are dropped instead of rendering nameless rows", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        nodes: [
          {
            seq: 0,
            name: "香港中转",
            role: "source",
            status: "online",
            member_count: 3,
            members: [
              { server_id: "s-a", name: "香港-01", status: "online" },
              { server_id: "s-b" },
              { name: "   " },
              "nope",
              { server_id: "s-c", name: "香港-03", status: "offline" },
            ],
          },
          { seq: 1, name: "链目标", role: "target", status: null },
        ],
        segments: [],
      }),
    ]),
  ).snapshot.chains[0];

  assert.deepEqual(
    item.nodes[0].members.map((member) => member.name),
    ["香港-01", "香港-03"],
  );
  // 契约声明 3 台、只有 2 台可展示：保留 3，画布按真实成员渲染。
  assert.equal(item.nodes[0].memberCount, 3);
  assert.equal(chainTopologyGraph(item).nodes[0].memberCount, 3);
});

test("only multi-member segments of an estimated chain get the ≈ mark", () => {
  const multi = { memberCount: 2 };
  const single = { memberCount: null };
  assert.equal(chainTopologyEdgeEstimated({ estimated: true }, multi, single), true);
  assert.equal(chainTopologyEdgeEstimated({ estimated: true }, single, multi), true);
  assert.equal(chainTopologyEdgeEstimated({ estimated: true }, single, single), false);
  assert.equal(chainTopologyEdgeEstimated({ estimated: false }, multi, multi), false);
  assert.equal(chainTopologyEdgeEstimated({ estimated: false }, multi, single), false);
  assert.equal(chainTopologyEdgeEstimated({ estimated: true }, undefined, multi), true);
  assert.equal(chainTopologyEdgeEstimated({ estimated: true }, undefined, undefined), false);
});

test("chainLatestSeriesTs ignores trailing empty buckets and finds the real sample", () => {
  assert.equal(chainLatestSeriesTs([]), null);
  assert.equal(
    chainLatestSeriesTs([
      point(100, 10),
      point(200, 11),
      { ts: 300, p50: null, p10: null, p90: null, samples: 0, lossPct: null },
    ]),
    200,
  );
  assert.equal(
    chainLatestSeriesTs([
      { ts: 100, p50: 10, p10: null, p90: null, samples: 0, lossPct: null },
    ]),
    null,
    "a p50 without samples is not a real sample",
  );
});

/** UTC+8 墙上时间 → Unix 秒。 */
function utc8(year, month, day, hour, minute) {
  return Math.floor(Date.UTC(year, month - 1, day, hour - 8, minute) / 1_000);
}

test("24h axis uses 4h ticks and ends at the last real sample time", () => {
  const start = utc8(2026, 11, 17, 23, 25);
  const end = start + 24 * 3_600;
  const ticks = chainTimeTicks(start, end, 24, 900);
  assert.ok(ticks.length >= 5 && ticks.length <= 7, `got ${ticks.length}`);
  assert.equal(ticks.at(-1).kind, "last");
  assert.equal(ticks.at(-1).label, "23:25");
  assert.equal(ticks.at(-1).ts, end);
  const interval = ticks.filter((tick) => tick.kind === "interval");
  assert.ok(interval.length >= 4);
  for (let index = 1; index < interval.length; index += 1) {
    assert.equal(interval[index].ts - interval[index - 1].ts, 4 * 3_600);
  }
  for (const tick of interval) assert.match(tick.label, /^\d{2}:00$/);
  assert.equal(interval[0].label, "00:00");
  assert.equal(interval.at(-1).label, "20:00");
});

test("7d axis uses 1d ticks, UTC+8 day boundaries, and the last sample time", () => {
  const start = utc8(2026, 11, 17, 23, 0);
  const end = start + 168 * 3_600;
  const ticks = chainTimeTicks(start, end, 168, 3_600);
  assert.ok(ticks.length >= 5 && ticks.length <= 7, `got ${ticks.length}`);
  assert.equal(ticks.at(-1).kind, "last");
  assert.equal(ticks.at(-1).label, "11/24 23:00");
  const interval = ticks.filter((tick) => tick.kind === "interval");
  assert.equal(interval.length, 6);
  for (let index = 1; index < interval.length; index += 1) {
    assert.equal(interval[index].ts - interval[index - 1].ts, 24 * 3_600);
  }
  assert.deepEqual(
    interval.map((tick) => tick.label),
    ["11/18", "11/19", "11/20", "11/21", "11/22", "11/23"],
  );
});

test("the Now reference keeps real minutes even on the hourly 7d bucket", () => {
  const ts = utc8(2026, 11, 23, 23, 37);
  assert.equal(formatChainClock(ts, 24), "23:37");
  assert.equal(formatChainClock(ts, 168), "11/23 23:37");
});

test("time ticks reject an empty or inverted window", () => {
  assert.deepEqual(chainTimeTicks(100, 100, 24), []);
  assert.deepEqual(chainTimeTicks(200, 100, 24), []);
  assert.deepEqual(chainTimeTicks(Number.NaN, 100, 24), []);
});

test("diagnosis reason separates stable chains from missing samples", () => {
  const view = {
    kind: "unknown",
    overallDeltaMs: 0,
    seq: null,
    segmentDeltaMs: null,
    contributionPct: null,
  };
  assert.equal(chainDiagnosisReason(view, true), "stable");
  assert.equal(chainDiagnosisReason(view, false), "unknown");
  assert.equal(
    chainDiagnosisReason({ ...view, overallDeltaMs: null }, true),
    "unknown",
  );
  assert.equal(
    chainDiagnosisReason({ ...view, kind: "single_hop" }, true),
    "single_hop",
  );
  assert.equal(
    chainDiagnosisReason({ ...view, kind: "overall" }, true),
    "overall",
  );
});

test("anomaly windows merge adjacent spikes and break on gaps", () => {
  const series = [
    point(0, 20),
    point(900, 21),
    point(1800, 20),
    point(2700, 21),
    point(3600, 20),
    point(4500, 21),
    point(5400, 45),
    point(6300, 46),
    point(7200, 20),
    point(8100, 21),
    point(9000, 20),
    point(9900, 44),
  ];
  const windows = chainAnomalyWindows(series, 900);
  assert.deepEqual(windows, [
    { startTs: 5400, endTs: 6300, peakMs: 46 },
    { startTs: 9900, endTs: 9900, peakMs: 44 },
  ]);
});

test("short or flat series never produce anomaly windows", () => {
  assert.deepEqual(chainAnomalyWindows([point(0, 20), point(900, 45)], 900), []);
  const flat = [point(0, 20), point(900, 20), point(1800, 20)];
  assert.deepEqual(chainAnomalyWindows(flat, 900), []);
  // A mild bump below the +8ms floor is not an anomaly.
  const mild = [
    point(0, 20),
    point(900, 20),
    point(1800, 20 + ANOMALY_MIN_DELTA_MS - 1),
  ];
  assert.deepEqual(chainAnomalyWindows(mild, 900), []);
});

test("segment trends aggregate raw 5-minute points into the requested bucket", () => {
  const points = [
    { ts: 0, seq: 1, latency_ms: 10 },
    { ts: 60, seq: 1, latency_ms: 20 },
    { ts: 120, seq: 1, latency_ms: 30 },
    { ts: 900, seq: 1, latency_ms: 40 },
    { ts: 0, seq: 2, latency_ms: 5 },
  ];
  const trends = segmentTrends(points, 900);
  assert.deepEqual(trends.get(1), [
    { ts: 0, p50: 20, p10: null, p90: null, samples: 3, lossPct: null },
    { ts: 900, p50: 40, p10: null, p90: null, samples: 1, lossPct: null },
  ]);
  assert.deepEqual(trends.get(2), [
    { ts: 0, p50: 5, p10: null, p90: null, samples: 1, lossPct: null },
  ]);

  const result = normalizeChainHealth(payload([chain()]));
  const segment = result.snapshot.chains[0].segments[0];
  assert.deepEqual(segmentSeries(segment, trends), trends.get(1));
});

test("segmentSeries prefers contract-provided per-segment history", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        segments: [
          {
            seq: 1,
            from: "A",
            to: "B",
            p50: 20,
            delta_ms: 0,
            contribution_pct: 0,
            series: [point(1_800_000_000, 12)],
          },
        ],
      }),
    ]),
  );
  const segment = result.snapshot.chains[0].segments[0];
  assert.deepEqual(segmentSeries(segment, new Map()), [point(1_800_000_000, 12)]);
});

test("formatting keeps units and uses an em dash for missing samples", () => {
  assert.equal(formatMs(43), "43 ms");
  assert.equal(formatMs(43.24), "43.2 ms");
  assert.equal(formatMs(null), "—");
  assert.equal(formatSignedMs(15), "+15 ms");
  assert.equal(formatSignedMs(-3), "-3 ms");
  assert.equal(formatSignedMs(0), "0 ms");
  assert.equal(formatSignedMs(null), "—");
  assert.equal(formatPercentValue(95.4), "95");
  assert.equal(formatPercentValue(null), "—");
  assert.equal(chainSeriesMax([point(0, 10, 5, 30)]), 30);
  assert.equal(formatChainTime(0, 900), "01/01 08:00");
  assert.equal(formatChainTime(0, 3600), "01/01 08:00");
});

test("unsupported detection only covers 404/403", () => {
  assert.equal(
    isChainHealthUnsupported(new ApiError("missing", 404)),
    true,
  );
  assert.equal(
    isChainHealthUnsupported(new ApiError("forbidden", 403)),
    true,
  );
  assert.equal(
    isChainHealthUnsupported(new ApiError("boom", 500)),
    false,
  );
  assert.equal(isChainHealthUnsupported(new Error("network")), false);
});

test("loss fields normalize from the incremental contract", () => {
  const result = normalizeChainHealth(
    payload(
      [
        chain({
          loss_pct: 1.2,
          loss_partial: true,
          loss_samples: { attempts: 720, failures: 9 },
          segments: [
            {
              seq: 1,
              from: "香港-01",
              to: "东京-01",
              p50: 20,
              delta_ms: 1,
              contribution_pct: 100,
              loss_pct: 0.83,
              attempts: 240,
              failures: 2,
            },
            {
              seq: 2,
              from: "东京-01",
              to: "10.0.0.8",
              p50: 1,
              delta_ms: 0,
              contribution_pct: 0,
            },
          ],
        }),
      ],
      {
        loss_pct: 1.2,
        worst_loss: {
          chain_id: "chain-1",
          chain_name: "香港 → 东京",
          loss_pct: 1.2,
        },
      },
    ),
  );
  const snapshot = result.snapshot;
  const item = snapshot.chains[0];
  assert.equal(item.lossPct, 1.2);
  assert.equal(item.lossPartial, true);
  assert.deepEqual(item.lossSamples, { attempts: 720, failures: 9 });
  assert.equal(item.segments[0].lossPct, 0.83);
  assert.equal(item.segments[0].attempts, 240);
  assert.equal(item.segments[0].failures, 2);
  assert.equal(item.segments[1].lossPct, null);
  assert.equal(item.segments[1].attempts, null);
  assert.equal(snapshot.summary.lossPct, 1.2);
  assert.deepEqual(snapshot.summary.worstLoss, {
    chainId: "chain-1",
    chainName: "香港 → 东京",
    lossPct: 1.2,
  });
});

test("an older payload without loss fields stays null, never 0%", () => {
  const result = normalizeChainHealth(payload([chain()]));
  const snapshot = result.snapshot;
  const item = snapshot.chains[0];
  assert.equal(item.lossPct, null);
  assert.equal(item.lossPartial, false);
  assert.equal(item.lossSamples, null);
  assert.equal(item.segments[0].lossPct, null);
  assert.equal(item.segments[0].attempts, null);
  assert.equal(item.segments[0].failures, null);
  assert.equal(snapshot.summary.lossPct, null);
  assert.equal(snapshot.summary.worstLoss, null);
});

test("out-of-range loss percentages are treated as missing", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        loss_pct: 120,
        loss_partial: "yes",
        loss_samples: { attempts: "nope", failures: "nope" },
        segments: [
          {
            seq: 1,
            from: "A",
            to: "B",
            p50: 20,
            delta_ms: 1,
            contribution_pct: 100,
            loss_pct: -0.5,
            attempts: 0,
            failures: 0,
          },
        ],
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.lossPct, null);
  assert.equal(item.lossPartial, false);
  assert.equal(item.lossSamples, null);
  assert.equal(item.segments[0].lossPct, null);
  assert.equal(item.segments[0].attempts, null);
  assert.equal(formatLossPct(item.segments[0].lossPct), "—");
});

test("worst_loss falls back to the chain with the highest loss", () => {
  const result = normalizeChainHealth(
    payload([
      chain({ loss_pct: 0.3 }),
      chain({ id: "chain-2", name: "大阪 → 洛杉矶", loss_pct: 3.4 }),
      chain({ id: "chain-3", name: "无探测" }),
    ]),
  );
  assert.equal(result.snapshot.summary.lossPct, null);
  assert.deepEqual(result.snapshot.summary.worstLoss, {
    chainId: "chain-2",
    chainName: "大阪 → 洛杉矶",
    lossPct: 3.4,
  });
});

test("loss tone uses only three existing semantic tones", () => {
  assert.equal(chainLossTone(null), null);
  assert.equal(chainLossTone(0), "normal");
  assert.equal(chainLossTone(0.49), "normal");
  assert.equal(chainLossTone(0.5), "warning");
  assert.equal(chainLossTone(1.2), "warning");
  assert.equal(chainLossTone(2), "warning");
  assert.equal(chainLossTone(2.01), "destructive");
  assert.equal(chainLossTone(100), "destructive");
});

test("loss formatting keeps one decimal and an em dash for missing probes", () => {
  assert.equal(formatLossPct(null), "—");
  assert.equal(formatLossPct(0), "0%");
  assert.equal(formatLossPct(0.25), "0.3%");
  assert.equal(formatLossPct(1.2), "1.2%");
  assert.equal(formatLossPct(2), "2%");
  assert.equal(formatLossPct(100), "100%");
  assert.equal(formatLossPct(0.04), "<0.1%");
  assert.equal(formatLossProbes(240, 2), "2 / 240");
  assert.equal(formatLossProbes(null, 2), "—");
  assert.equal(formatLossProbes(240, null), "—");
  assert.equal(formatLossProbes(0, 0), "—");
});

test("chainLatestSampleTs uses the newest valid hop or overall sample", () => {
  const value = chainLatestSampleTs({
    series: [point(1_800_000_000, 20), point(1_800_003_600, null, null, null, 0)],
    segments: [
      {
        seq: 1,
        from: "A",
        to: "B",
        p50: 20,
        deltaMs: 1,
        contributionPct: 100,
        missing: false,
        lossPct: null,
        attempts: null,
        failures: null,
        series: [point(1_800_007_200, 21)],
      },
    ],
  });
  assert.equal(value, 1_800_007_200);
  assert.equal(chainLatestSampleTs({ series: [], segments: [] }), null);
});

test("zero-attempt probe samples stay missing instead of becoming 0%", () => {
  const result = normalizeChainHealth(
    payload(
      [
        chain({
          loss_pct: null,
          loss_partial: true,
          loss_samples: { attempts: 0, failures: 0 },
          segments: [
            {
              seq: 1,
              from: "A",
              to: "B",
              p50: 20,
              delta_ms: 1,
              contribution_pct: 100,
              loss_pct: null,
              attempts: 0,
              failures: 0,
            },
          ],
        }),
      ],
      { loss_pct: null, worst_loss: null },
    ),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.lossPct, null);
  assert.equal(item.lossSamples, null);
  assert.equal(item.lossPartial, true);
  assert.equal(item.segments[0].attempts, null);
  assert.equal(formatLossPct(item.lossPct), "—");
  assert.equal(formatLossProbes(0, 0), "—");
  assert.equal(result.snapshot.summary.worstLoss, null);
});

test("series buckets keep their own loss instead of the window aggregate", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        loss_pct: 1.2,
        series: [
          rawPoint(1_800_000_000, 20, 18, 22, 240, 0.2),
          rawPoint(1_800_000_900, 21, 19, 23, 240, 4.7),
          { ts: 1_800_001_800, p50: null, samples: 0 },
        ],
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.series[0].lossPct, 0.2);
  assert.equal(item.series[1].lossPct, 4.7);
  assert.equal(item.series[2].lossPct, null);
  assert.equal(chainLossAt(item, 1_800_000_000), 0.2);
  assert.equal(chainLossAt(item, 1_800_000_900), 4.7);
  assert.equal(formatLossPct(chainLossAt(item, 1_800_000_900)), "4.7%");
});

test("chainLossAt never falls back to the window loss", () => {
  const result = normalizeChainHealth(
    payload([chain({ loss_pct: 3.3, series: [rawPoint(1_800_000_000, 20)] })]),
  );
  const item = result.snapshot.chains[0];
  // 旧主控没有逐桶 loss_pct：该时刻必须显示 —，不能借用窗口的 3.3%。
  assert.equal(item.lossPct, 3.3);
  assert.equal(item.series[0].lossPct, null);
  assert.equal(chainLossAt(item, 1_800_000_000), null);
  assert.equal(formatLossPct(chainLossAt(item, 1_800_000_000)), "—");
  // 没有这个桶同样是 —。
  assert.equal(chainLossAt(item, 1_800_000_900), null);
  assert.equal(chainLossAt(item, null), null);
  assert.equal(chainLossAt(item, Number.NaN), null);
});

test("entry/exit normalize the new contract fields", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        hops: 4,
        entry: {
          ip: "203.0.113.11",
          port: 443,
          address: "203.0.113.11:443",
          server_name: "香港-01",
        },
        exit: {
          ip: "198.51.100.21",
          port: 8443,
          address: "198.51.100.21:8443",
          server_name: "大阪-01",
        },
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.hops, 4);
  assert.deepEqual(item.entry, {
    ip: "203.0.113.11",
    port: 443,
    address: "203.0.113.11:443",
    serverName: "香港-01",
  });
  assert.deepEqual(item.exit, {
    ip: "198.51.100.21",
    port: 8443,
    address: "198.51.100.21:8443",
    serverName: "大阪-01",
  });
  assert.equal(chainEndpointAddress(item.entry), "203.0.113.11:443");
  assert.equal(chainEndpointServerName(item.entry), "香港-01");
  assert.equal(chainEndpointAddressIssue(item.entry), null);
  assert.equal(chainEndpointNameIssue(item.entry), null);
});

test("an address is rebuilt from ip+port and a missing side is an em dash", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        entry: { ip: "203.0.113.11", port: 443, server_name: "香港-01" },
        exit: { server_name: "大阪-01" },
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.entry.address, "203.0.113.11:443");
  assert.equal(item.exit.address, null);
  assert.equal(chainEndpointAddress(item.exit), "—");
  assert.equal(chainEndpointAddressIssue(item.entry), null);
  assert.equal(chainEndpointAddressIssue(item.exit), "no_address");
  assert.equal(chainEndpointServerName(item.exit), "大阪-01");
});

test("an old payload without entry/exit degrades the whole column to em dashes", () => {
  const result = normalizeChainHealth(payload([chain()]));
  const item = result.snapshot.chains[0];
  assert.equal(item.entry, null);
  assert.equal(item.exit, null);
  assert.equal(chainEndpointAddress(item.entry), "—");
  assert.equal(chainEndpointAddress(item.exit), "—");
  assert.equal(chainEndpointServerName(item.entry), "—");
  assert.equal(chainEndpointAddressIssue(item.entry), "missing");
  assert.equal(chainEndpointNameIssue(item.exit), "missing");
});

test("invalid ports and half-filled endpoints never fake an address", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        entry: { ip: "203.0.113.11", port: 70_000 },
        exit: { ip: "198.51.100.21", port: 8443, server_name: " " },
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.entry.port, null);
  assert.equal(item.entry.address, null);
  assert.equal(chainEndpointAddressIssue(item.entry), "no_address");
  assert.equal(item.exit.address, "198.51.100.21:8443");
  assert.equal(item.exit.serverName, null);
  assert.equal(chainEndpointServerName(item.exit), "—");
  assert.equal(chainEndpointNameIssue(item.exit), "no_name");
});

test("an explicit address: null is respected even when ip/port exist", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        entry: {
          ip: "203.0.113.11",
          port: 443,
          address: null,
          server_name: "香港-01",
        },
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.entry.ip, "203.0.113.11");
  assert.equal(item.entry.port, 443);
  assert.equal(item.entry.address, null);
  assert.equal(chainEndpointAddress(item.entry), "—");
  assert.equal(chainEndpointAddressIssue(item.entry), "no_address");
  assert.equal(chainEndpointServerName(item.entry), "香港-01");
});

test("negative latency is invalid, not a faster reading", () => {
  const result = normalizeChainHealth(
    payload([
      chain({
        series: [rawPoint(1_800_000_000, -5, -2, -1)],
        segments: [
          {
            seq: 1,
            from: "A",
            to: "B",
            p50: -3,
            delta_ms: -3,
            contribution_pct: 0,
          },
        ],
      }),
    ]),
  );
  const item = result.snapshot.chains[0];
  assert.equal(item.series[0].p50, null);
  assert.equal(item.series[0].p10, null);
  assert.equal(item.series[0].p90, null);
  assert.equal(item.segments[0].p50, null);
  // delta 允许为负（变快），不能被一并夹掉。
  assert.equal(item.segments[0].deltaMs, -3);
});

test("hops clamp to 1..32 and missing_hops above 32 are ignored", () => {
  const zero = normalizeChainHealth(
    payload([chain({ hops: 0, segments: [] })]),
  ).snapshot.chains[0];
  assert.equal(zero.hops, 1);

  const huge = normalizeChainHealth(
    payload([chain({ hops: 99, segments: [] })]),
  ).snapshot.chains[0];
  assert.equal(huge.hops, 32);

  const dirtyMissing = normalizeChainHealth(
    payload([
      chain({
        hops: 2,
        missing_hops: [33, 40],
        segments: [
          {
            seq: 1,
            from: "A",
            to: "B",
            p50: 10,
            delta_ms: 0,
            contribution_pct: 0,
          },
          {
            seq: 2,
            from: "B",
            to: "C",
            p50: 20,
            delta_ms: 0,
            contribution_pct: 0,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];
  assert.deepEqual(dirtyMissing.missingHops, []);
  assert.equal(dirtyMissing.segments.length, 2);
  assert.ok(dirtyMissing.missingHops.every((seq) => seq <= 32));
});

test("failures above attempts never render as a probe count", () => {
  assert.equal(formatLossProbes(10, 11), "—");
  assert.equal(formatLossProbes(10, 10), "10 / 10");
  assert.equal(formatLossProbes(null, 0), "—");
});

test("segment trends ignore negative latency samples", () => {
  const trends = segmentTrends(
    [
      { ts: 1_800_000_000, seq: 1, latency_ms: -5 },
      { ts: 1_800_000_000, seq: 1, latency_ms: 20 },
      { ts: 1_800_000_300, seq: 1, latency_ms: 30 },
    ],
    900,
  );
  const series = trends.get(1);
  assert.equal(series.length, 1);
  assert.equal(series[0].p50, 25, "负数不参与中位数，[20,30] 的中位数是 25");
});

test("probe counts with failures > attempts normalize to missing", () => {
  const item = normalizeChainHealth(
    payload([
      chain({
        loss_samples: { attempts: 10, failures: 11 },
        segments: [
          {
            seq: 1,
            from: "A",
            to: "B",
            p50: 10,
            delta_ms: 0,
            contribution_pct: 0,
            attempts: 10,
            failures: 11,
            loss_pct: 110,
          },
        ],
      }),
    ]),
  ).snapshot.chains[0];
  assert.equal(item.lossSamples, null);
  assert.equal(item.segments[0].attempts, null);
  assert.equal(item.segments[0].failures, null);
  // 丢包百分比仍按契约范围校验，越界值本来就是 null。
  assert.equal(item.segments[0].lossPct, null);
});

test("negative summary latency and worst-hop latency are invalid", () => {
  const result = normalizeChainHealth(
    payload([chain({ series: [], segments: [] })], {
      hop_p50_ms: -1,
      worst_hop: {
        chain_id: "chain-1",
        chain_name: "香港 → 东京",
        seq: 1,
        p50_ms: -2,
      },
    }),
  );
  assert.equal(result.snapshot.summary.hopP50, null);
  // worst_hop 整条被丢；没有可回落的段时保持 null。
  assert.equal(result.snapshot.summary.worstHop, null);
});

test("route preview keeps real nodes and uses an ellipsis for missing middles", () => {
  const routeSegments = (nodes) =>
    nodes.slice(1).map((to, index) => ({
      seq: index + 1,
      from: nodes[index],
      to,
      p50: 10,
      delta_ms: 0,
      contribution_pct: 0,
    }));

  const three = normalizeChainHealth(
    payload([
      chain({
        hops: 3,
        segments: routeSegments(["香港-01", "东京-01", "大阪-01"]),
        entry: { server_name: "香港-01" },
        exit: { server_name: "大阪-01" },
      }),
    ]),
  ).snapshot.chains[0];
  assert.deepEqual(chainRoutePreview(three), [
    "香港-01",
    "东京-01",
    "大阪-01",
  ]);

  const four = normalizeChainHealth(
    payload([
      chain({
        hops: 4,
        segments: routeSegments([
          "香港-01",
          "东京-01",
          "新加坡-01",
          "大阪-01",
        ]),
        entry: { server_name: "香港-01" },
        exit: { server_name: "大阪-01" },
      }),
    ]),
  ).snapshot.chains[0];
  assert.deepEqual(chainRoutePreview(four), [
    "香港-01",
    "东京-01",
    CHAIN_ROUTE_ELLIPSIS,
    "大阪-01",
  ]);
  assert.ok(!chainRoutePreview(four).includes("新加坡-01"), "中间节点被省略");

  // 只有一段历史 + 契约出口：不补假中转，用省略号表达中间缺失。
  const missing = normalizeChainHealth(
    payload([
      chain({
        hops: 4,
        segments: routeSegments(["香港-01", "东京-01"]),
        entry: { server_name: "香港-01" },
        exit: { server_name: "大阪-01" },
      }),
    ]),
  ).snapshot.chains[0];
  assert.deepEqual(chainRoutePreview(missing), [
    "香港-01",
    "东京-01",
    CHAIN_ROUTE_ELLIPSIS,
    "大阪-01",
  ]);

  // 完全没有逐段数据时只回落到契约两端，不编造中间节点。
  const endpointsOnly = normalizeChainHealth(
    payload([
      chain({
        hops: 4,
        series: [],
        segments: [],
        entry: { server_name: "香港-01" },
        exit: { server_name: "大阪-01" },
      }),
    ]),
  ).snapshot.chains[0];
  assert.deepEqual(chainRoutePreview(endpointsOnly), [
    "香港-01",
    CHAIN_ROUTE_ELLIPSIS,
    "大阪-01",
  ]);

  const empty = normalizeChainHealth(payload([chain({ series: [], segments: [] })]))
    .snapshot.chains[0];
  assert.deepEqual(chainRoutePreview(empty), []);
});

test("route preview ignores the synthetic 链目标 node in the chain-health contract", () => {
  const nodes = (...names) => [
    ...names.map((name, index) => ({
      seq: index,
      name,
      role: index === 0 ? "source" : "hop",
      status: "online",
    })),
    { seq: names.length, name: "链目标", role: "target", status: null },
  ];
  const segments = (...names) =>
    names.slice(1).map((to, index) => ({
      seq: index + 1,
      from: names[index],
      to,
      p50: index === names.length - 2 ? 1 : 20,
      delta_ms: 0,
      contribution_pct: 0,
    }));
  const shape = ({ hops, names }) =>
    normalizeChainHealth(
      payload([
        chain({
          hops,
          nodes: nodes(...names),
          segments: segments(...names, "链目标"),
          entry: { server_name: names[0] },
          exit: { server_name: names[names.length - 1] },
        }),
      ]),
    ).snapshot.chains[0];

  // 2 跳 HK→LA：API 末段是 `{from: 洛杉矶-01, to: 链目标}`，不能再把出口
  // 重复追加成 `香港-01 → 洛杉矶-01 → … → 洛杉矶-01`。
  const twoHop = shape({ hops: 2, names: ["香港-01", "洛杉矶-01"] });
  assert.deepEqual(chainRoutePreview(twoHop), ["香港-01", "洛杉矶-01"]);

  // 3 跳（4 个路径节点含目标）：过滤目标后正好 3 个真实服务器，不省略。
  const threeHop = shape({
    hops: 3,
    names: ["香港-01", "东京-01", "洛杉矶-01"],
  });
  assert.deepEqual(chainRoutePreview(threeHop), [
    "香港-01",
    "东京-01",
    "洛杉矶-01",
  ]);

  // 4 跳：真实节点仍超过 3 个，保留前两个 + 省略号 + 出口（只出现一次）。
  const fourHop = shape({
    hops: 4,
    names: ["香港-01", "东京-01", "新加坡-01", "洛杉矶-01"],
  });
  assert.deepEqual(chainRoutePreview(fourHop), [
    "香港-01",
    "东京-01",
    CHAIN_ROUTE_ELLIPSIS,
    "洛杉矶-01",
  ]);
});

test("chainLegendGroups: 无样本链从图例主行折叠出去，下标仍指向完整列表", () => {
  const chains = [
    chain({ id: "empty", name: "无样本", series: [] }),
    chain({ id: "sampled", name: "有样本" }),
    chain({
      id: "zero",
      name: "零采样",
      series: [point(1_800_000_000, null, null, null, 0)],
    }),
  ];
  const groups = chainLegendGroups(chains);
  assert.deepEqual(
    groups.sampled.map((entry) => entry.chain.id),
    ["sampled"],
  );
  assert.equal(groups.sampled[0].index, 1, "颜色下标按完整列表固定");
  assert.deepEqual(
    groups.unsampled.map((entry) => entry.chain.id),
    ["empty", "zero"],
  );
  assert.deepEqual(
    groups.unsampled.map((entry) => entry.index),
    [0, 2],
  );
});

test("chainLegendGroups: 空列表返回两个空分组", () => {
  const groups = chainLegendGroups([]);
  assert.deepEqual(groups.sampled, []);
  assert.deepEqual(groups.unsampled, []);
});
