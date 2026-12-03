import assert from "node:assert/strict";
import test from "node:test";
import {
  OneClickProtectError,
  runOneClickProtect,
} from "./oneClickProtect.ts";

test("one-click protect calls revoke others first, then resets the subscription", async () => {
  const calls = [];
  const result = await runOneClickProtect({
    revokeOthers: async () => {
      calls.push("revoke");
      return { revoked: 3 };
    },
    resetSubscription: async () => {
      calls.push("reset");
      return { url: "https://example.test/api/v1/sub/new" };
    },
  });

  assert.deepEqual(calls, ["revoke", "reset"]);
  assert.deepEqual(result, {
    revoked: 3,
    url: "https://example.test/api/v1/sub/new",
  });
});

test("a revoke failure stops before the reset call and reports the revoke step", async () => {
  const calls = [];
  const underlying = new Error("revoke failed");
  await assert.rejects(
    runOneClickProtect({
      revokeOthers: async () => {
        calls.push("revoke");
        throw underlying;
      },
      resetSubscription: async () => {
        calls.push("reset");
        return { url: "unused" };
      },
    }),
    (error) => {
      assert.ok(error instanceof OneClickProtectError);
      assert.equal(error.step, "revoke");
      assert.equal(error.reason, underlying);
      return true;
    },
  );
  assert.deepEqual(calls, ["revoke"], "reset must not run after a failed revoke");
});

test("a reset failure keeps the revoke result but reports the reset step", async () => {
  const calls = [];
  const underlying = new Error("reset failed");
  await assert.rejects(
    runOneClickProtect({
      revokeOthers: async () => {
        calls.push("revoke");
        return { revoked: 2 };
      },
      resetSubscription: async () => {
        calls.push("reset");
        throw underlying;
      },
    }),
    (error) => {
      assert.ok(error instanceof OneClickProtectError);
      assert.equal(error.step, "reset");
      assert.equal(error.reason, underlying);
      return true;
    },
  );
  assert.deepEqual(calls, ["revoke", "reset"]);
});

test("zero other sessions is a valid success and still resets the link", async () => {
  const calls = [];
  const result = await runOneClickProtect({
    revokeOthers: async () => {
      calls.push("revoke");
      return { revoked: 0 };
    },
    resetSubscription: async () => {
      calls.push("reset");
      return { url: "https://example.test/new" };
    },
  });
  assert.equal(result.revoked, 0);
  assert.deepEqual(calls, ["revoke", "reset"]);
});
