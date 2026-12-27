import assert from "node:assert/strict";
import test from "node:test";
import {
  APPLY_FOLLOW_TIMEOUT_MS,
  applyConclusion,
  applyFailuresFromResponse,
  applyInlineFailureFromResponse,
  applyProgressError,
  applyWatchPhase,
  applyWatchTargetsError,
  applyWatchTargetsFromResponse,
  applyWatchTargetsPhase,
  applyWarningsFromResponse,
  isApplyConfirmedResponse,
  isApplyOfflineResponse,
  isApplyPendingResponse,
} from "./applyProgress.ts";

const watch = { version: 4, startedAt: 1_000 };

test("an old apply_version is still pending for the requested version", () => {
  assert.equal(applyConclusion({ apply_version: 3, apply_status: "ok" }, 4), "pending");
  assert.equal(applyConclusion({ apply_version: null, apply_status: null }, 4), "pending");
  assert.equal(applyConclusion(undefined, 4), "pending");
  assert.equal(applyWatchPhase(watch, { apply_version: 3, apply_status: "ok" }, 2_000), "pending");
});

test("warnings are read from write responses, trimmed, deduped and tolerant", () => {
  assert.deepEqual(
    applyWarningsFromResponse({
      warnings: ["  转发「a」未下发  ", "", "转发「a」未下发", 42, null, "链「b」未下发"],
    }),
    ["转发「a」未下发", "链「b」未下发"],
  );
  // 旧后端 / 空值 / 非数组：视为没有警告，不抛错。
  assert.deepEqual(applyWarningsFromResponse({ applied: true }), []);
  assert.deepEqual(applyWarningsFromResponse({ warnings: null }), []);
  assert.deepEqual(applyWarningsFromResponse({ warnings: "oops" }), []);
  assert.deepEqual(applyWarningsFromResponse(null), []);
  assert.deepEqual(applyWarningsFromResponse("warnings"), []);
});

test("a matching ok / failed / partial result is a conclusion", () => {
  assert.equal(applyConclusion({ apply_version: 4, apply_status: "ok" }, 4), "ok");
  assert.equal(applyConclusion({ apply_version: 5, apply_status: "ok" }, 4), "ok");
  assert.equal(applyConclusion({ apply_version: 4, apply_status: "failed" }, 4), "failed");
  assert.equal(applyConclusion({ apply_version: 4, apply_status: "partial" }, 4), "failed");
  assert.equal(applyConclusion({ apply_version: 4, apply_status: null }, 4), "pending");
});

test("waiting has an explicit timeout and never reports success early", () => {
  const pendingServer = { apply_version: 3, apply_status: "ok" };
  assert.equal(
    applyWatchPhase(watch, pendingServer, watch.startedAt + APPLY_FOLLOW_TIMEOUT_MS - 1),
    "pending",
  );
  assert.equal(
    applyWatchPhase(watch, pendingServer, watch.startedAt + APPLY_FOLLOW_TIMEOUT_MS),
    "timeout",
  );
  // Even after the deadline, a late real conclusion wins over timeout.
  assert.equal(
    applyWatchPhase(
      watch,
      { apply_version: 4, apply_status: "ok" },
      watch.startedAt + APPLY_FOLLOW_TIMEOUT_MS + 1,
    ),
    "ok",
  );
});

test("apply error is preserved verbatim and empty values are ignored", () => {
  assert.equal(applyProgressError({ apply_error: "boom: raw" }), "boom: raw");
  assert.equal(applyProgressError({ apply_error: "  " }), null);
  assert.equal(applyProgressError({ apply_error: null }), null);
  assert.equal(applyProgressError(undefined), null);
});


test("write response targets: multi-server apply_targets, single fallback, old backend none", () => {
  const multi = applyWatchTargetsFromResponse({
    applied: false,
    apply_pending: true,
    config_version: 9,
    apply_targets: [
      { server_id: "s1", config_version: 7 },
      { server_id: "s2", config_version: 9 },
      { server_id: "s1", config_version: 8 },
    ],
  });
  assert.deepEqual(multi, [
    { serverId: "s1", version: 7 },
    { serverId: "s2", version: 9 },
  ]);
  assert.deepEqual(
    applyWatchTargetsFromResponse({ applied: false, config_version: 5 }, "s1"),
    [{ serverId: "s1", version: 5 }],
  );
  assert.deepEqual(applyWatchTargetsFromResponse({ ok: true }), []);
  assert.equal(isApplyPendingResponse({ applied: false, apply_pending: true }), true);
  assert.equal(isApplyPendingResponse({ applied: true, apply_pending: false }), false);
  assert.equal(isApplyPendingResponse(null), false);
  assert.equal(isApplyConfirmedResponse({ applied: true }), true);
  assert.equal(isApplyConfirmedResponse({ applied: false }), false);
});

test("multi-server wait resolves only when every target is ok, fails fast on any failure", () => {
  const watch = {
    version: 9,
    startedAt: 1_000,
    targets: [
      { serverId: "s1", version: 7 },
      { serverId: "s2", version: 9 },
    ],
  };
  const s1ok = { id: "s1", apply_version: 7, apply_status: "ok" };
  const s2pending = { id: "s2", apply_version: 8, apply_status: "ok" };
  const s2ok = { id: "s2", apply_version: 9, apply_status: "ok" };
  assert.equal(applyWatchTargetsPhase(watch, [s1ok, s2pending], 2_000), "pending");
  assert.equal(applyWatchTargetsPhase(watch, [s1ok, s2ok], 2_000), "ok");
  assert.equal(
    applyWatchTargetsPhase(
      watch,
      [s1ok, { id: "s2", apply_version: 9, apply_status: "failed", apply_error: "raw boom" }],
      2_000,
    ),
    "failed",
  );
  assert.equal(
    applyWatchTargetsError(
      watch,
      [s1ok, { id: "s2", apply_version: 9, apply_status: "partial", apply_error: "raw partial" }],
    ),
    "raw partial",
  );
  assert.equal(
    applyWatchTargetsPhase(watch, [s1ok, s2pending], watch.startedAt + APPLY_FOLLOW_TIMEOUT_MS),
    "timeout",
  );
  // 旧 backend / 单 target 形状仍可复用旧结论逻辑。
  const single = { version: 4, startedAt: 1_000 };
  assert.equal(applyWatchTargetsPhase(single, [{ apply_version: 4, apply_status: "ok" }], 2_000), "ok");
});

test("apply_failures parse server name / version / status / raw error", () => {
  const failures = applyFailuresFromResponse({
    applied: false,
    apply_pending: false,
    apply_failures: [
      {
        server_id: "s1",
        server_name: "hk-1",
        config_version: 7,
        apply_status: "failed",
        apply_error: "port_preflight: 443 in use",
      },
      { server_id: "s2", apply_error: "  " },
      { apply_error: "no id but raw error" },
      null,
    ],
  });
  assert.deepEqual(failures, [
    {
      serverId: "s1",
      serverName: "hk-1",
      version: 7,
      status: "failed",
      error: "port_preflight: 443 in use",
    },
    { serverId: "s2", serverName: null, version: null, status: null, error: "" },
    { serverId: "", serverName: null, version: null, status: null, error: "no id but raw error" },
  ]);
  assert.deepEqual(applyFailuresFromResponse({ applied: true }), []);
  assert.deepEqual(applyFailuresFromResponse(null), []);
});

test("displayed apply errors strip internal markers without touching the reason", () => {
  assert.equal(
    applyProgressError({
      apply_error: "[agent.apply.port_preflight] 端口 20050 已被占用 / address in use",
    }),
    "端口 20050 已被占用 / address in use",
  );
  const failures = applyFailuresFromResponse({
    apply_failures: [
      {
        server_id: "s1",
        apply_error:
          "[agent.apply.early] xray 应用失败，回滚前提前上报 / xray apply failed (reported early before rollback)；原因 / reason: [agent.apply.port_preflight] 端口 20050 已被占用",
      },
    ],
  });
  assert.equal(failures.length, 1);
  assert.ok(!failures[0].error.includes("[agent."), failures[0].error);
  assert.ok(!failures[0].error.includes("回滚前提前上报"), failures[0].error);
  assert.ok(!failures[0].error.includes("阶段 / stage"), failures[0].error);
  assert.ok(!failures[0].error.includes("原因 / reason"), failures[0].error);
  assert.ok(!failures[0].error.startsWith("；"), failures[0].error);
  assert.ok(failures[0].error.includes("端口 20050 已被占用"), failures[0].error);
  assert.equal(failures[0].error, "端口 20050 已被占用");
});

test("apply progress display strips the full early-failure protocol wrapper", () => {
  const shown = applyProgressError({
    apply_error:
      "[agent.apply.early] xray 应用失败，回滚前提前上报 / xray apply failed (reported early before rollback)；阶段 / stage: 端口预检 / port preflight；原因 / reason: [agent.apply.port_preflight] 端口 20050 已被占用",
  });
  assert.equal(shown, "端口 20050 已被占用");
  assert.ok(!shown.includes("阶段"));
  assert.ok(!shown.includes("reason"));
});

test("manual apply offline response is pending, not success, and marks offline", () => {
  const offline = {
    applied: false,
    apply_pending: true,
    apply_status: null,
    config_version: 31,
    delivered: 0,
  };
  assert.equal(isApplyPendingResponse(offline), true);
  assert.equal(isApplyConfirmedResponse(offline), false);
  assert.equal(isApplyOfflineResponse(offline), true);
  // 在线 Agent 但还没 ACK：不是离线；旧后端缺 delivered 也不能推断离线。
  assert.equal(isApplyOfflineResponse({ ...offline, delivered: 1 }), false);
  assert.equal(isApplyOfflineResponse({ applied: false, apply_pending: true }), false);
  assert.equal(isApplyOfflineResponse({ applied: true, apply_pending: false, delivered: 0 }), false);
  assert.equal(isApplyOfflineResponse(null), false);
});

test("inline apply failure in a 200 write response is shown without waiting for polling", () => {
  const failed = applyInlineFailureFromResponse({
    applied: false,
    apply_pending: false,
    apply_status: "failed",
    apply_error: "[agent.apply.port_preflight] 端口 443 已被占用 / address in use",
    config_version: 31,
  });
  assert.deepEqual(failed, {
    version: 31,
    error: "端口 443 已被占用 / address in use",
    status: "failed",
  });
  assert.equal(
    applyInlineFailureFromResponse({
      applied: false,
      apply_pending: false,
      apply_status: "partial",
      apply_error: "partial reason",
      config_version: 7,
    })?.status,
    "partial",
  );
  // pending / ok / 只有 error 没状态时不能误报失败。
  assert.equal(
    applyInlineFailureFromResponse({
      applied: false,
      apply_pending: true,
      apply_status: "failed",
      apply_error: "x",
    }),
    null,
  );
  assert.equal(
    applyInlineFailureFromResponse({ applied: true, apply_status: "ok" }),
    null,
  );
  assert.equal(applyInlineFailureFromResponse({ apply_error: "raw" }), null);
  assert.equal(applyInlineFailureFromResponse(null), null);
});
