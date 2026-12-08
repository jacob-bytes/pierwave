import test from "node:test";
import assert from "node:assert/strict";
import {
  UserCreatedBindFailedError,
  createUserWithOptionalPackage,
} from "./userCreateFlow.ts";

const user = { id: "u-1", username: "kenji" };

test("creates the user first and binds the package second", async () => {
  const order = [];
  const result = await createUserWithOptionalPackage({
    packageId: "pkg-1",
    create: async () => {
      order.push("create");
      return user;
    },
    bind: async (userId, packageId) => {
      order.push(`bind:${userId}:${packageId}`);
      return { id: "up-1" };
    },
  });

  assert.deepEqual(order, ["create", "bind:u-1:pkg-1"]);
  assert.deepEqual(result, { user, bound: true });
});

test("no package selection skips the bind call entirely", async () => {
  const order = [];
  const result = await createUserWithOptionalPackage({
    packageId: "",
    create: async () => {
      order.push("create");
      return user;
    },
    bind: async () => {
      order.push("bind");
    },
  });

  assert.deepEqual(order, ["create"]);
  assert.deepEqual(result, { user, bound: false });
});

test("bind failure keeps the created user and the original cause", async () => {
  const cause = new Error("package unavailable");
  const calls = { create: 0, bind: 0 };

  await assert.rejects(
    createUserWithOptionalPackage({
      packageId: "pkg-1",
      create: async () => {
        calls.create += 1;
        return user;
      },
      bind: async () => {
        calls.bind += 1;
        throw cause;
      },
    }),
    (error) => {
      assert.ok(error instanceof UserCreatedBindFailedError);
      assert.deepEqual(error.user, user);
      assert.equal(error.cause, cause);
      return true;
    },
  );

  assert.deepEqual(calls, { create: 1, bind: 1 });
});

test("create failure is rethrown as-is and never binds", async () => {
  const cause = new Error("username exists");
  let bound = false;

  await assert.rejects(
    createUserWithOptionalPackage({
      packageId: "pkg-1",
      create: async () => {
        throw cause;
      },
      bind: async () => {
        bound = true;
      },
    }),
    (error) => error === cause,
  );

  assert.equal(bound, false);
});
