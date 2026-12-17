import assert from "node:assert/strict";
import test from "node:test";
import {
  APPLY_FOLLOW_TIMEOUT_MS,
  applyConclusion,
  applyProgressError,
  applyWatchPhase,
} from "./applyProgress.ts";

const watch = { version: 4, startedAt: 1_000 };

test("an old apply_version is still pending for the requested version", () => {
  assert.equal(applyConclusion({ apply_version: 3, apply_status: "ok" }, 4), "pending");
  assert.equal(applyConclusion({ apply_version: null, apply_status: null }, 4), "pending");
  assert.equal(applyConclusion(undefined, 4), "pending");
  assert.equal(applyWatchPhase(watch, { apply_version: 3, apply_status: "ok" }, 2_000), "pending");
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
