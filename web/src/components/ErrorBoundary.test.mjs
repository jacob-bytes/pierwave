import test from "node:test";
import assert from "node:assert/strict";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  claimChunkReload,
  deriveErrorState,
  isChunkLoadError,
} from "./errorBoundaryState.ts";

test("deriveErrorState keeps the message of a real Error instance", () => {
  const state = deriveErrorState(new Error("summary.usage is undefined"));
  assert.equal(state.message, "summary.usage is undefined");
  assert.ok(state.error instanceof Error);
  assert.equal(state.error.message, "summary.usage is undefined");
});

test("deriveErrorState stringifies a thrown string", () => {
  const state = deriveErrorState("boom");
  assert.equal(state.message, "boom");
  assert.ok(state.error instanceof Error);
  assert.equal(state.error.message, "boom");
});

test("deriveErrorState serializes a thrown plain object", () => {
  const state = deriveErrorState({ code: 500, detail: "bad shape" });
  assert.equal(state.message, '{"code":500,"detail":"bad shape"}');
  assert.ok(state.error instanceof Error);
});

test("deriveErrorState survives null, undefined and empty strings", () => {
  for (const value of [null, undefined, ""]) {
    const state = deriveErrorState(value);
    assert.equal(state.message, "Unknown error");
    assert.ok(state.error instanceof Error);
  }
});

test("deriveErrorState does not throw on circular objects", () => {
  const circular = {};
  circular.self = circular;
  const state = deriveErrorState(circular);
  assert.ok(state.error instanceof Error);
  assert.ok(state.message.length > 0);
});

/* ------------------------------------------------------------------ */
/* chunk / 动态 import 失败                                             */
/* ------------------------------------------------------------------ */


function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    raw(key) {
      return map.get(key);
    },
  };
}

test("isChunkLoadError recognises the three browser / bundler shapes", () => {
  // Chrome 发版后旧标签页
  assert.equal(
    isChunkLoadError(
      new TypeError(
        "Failed to fetch dynamically imported module: https://example.com/assets/Status-abc.js",
      ),
    ),
    true,
  );
  // Webpack 风格
  assert.equal(
    isChunkLoadError(new Error("ChunkLoadError: Loading chunk 42 failed.")),
    true,
  );
  const named = new Error("loading failed");
  named.name = "ChunkLoadError";
  assert.equal(isChunkLoadError(named), true);
  // Safari
  assert.equal(
    isChunkLoadError(new TypeError("Importing a module script failed.")),
    true,
  );
  // 普通渲染异常 / 业务错误不能被当成资源问题
  assert.equal(isChunkLoadError(new Error("summary.usage is undefined")), false);
  assert.equal(isChunkLoadError("boom"), false);
  assert.equal(isChunkLoadError(null), false);
});

test("claimChunkReload allows exactly one automatic reload per cooldown", () => {
  const storage = memoryStorage();
  const now = 1_800_000_000_000;
  assert.equal(claimChunkReload(storage, now), true);
  assert.equal(storage.raw(CHUNK_RELOAD_STORAGE_KEY), String(now));
  // 同一轮 reload 之后的第二次失败不能再刷：否则服务器还坏着就无限循环。
  assert.equal(claimChunkReload(storage, now + 1_000), false);
  assert.equal(
    claimChunkReload(storage, now + CHUNK_RELOAD_COOLDOWN_MS - 1),
    false,
  );
  // 冷却结束（旧标签页仍失效）允许再试一次。
  assert.equal(
    claimChunkReload(storage, now + CHUNK_RELOAD_COOLDOWN_MS),
    true,
  );
});

test("claimChunkReload degrades to manual reload when storage is unavailable", () => {
  assert.equal(claimChunkReload(null, Date.now()), false);
  const broken = {
    getItem() {
      throw new Error("storage disabled");
    },
    setItem() {
      throw new Error("storage disabled");
    },
  };
  assert.equal(claimChunkReload(broken, Date.now()), false);
});

test("claimChunkReload recovers from a corrupt marker", () => {
  const storage = memoryStorage({ [CHUNK_RELOAD_STORAGE_KEY]: "not-a-number" });
  assert.equal(claimChunkReload(storage, 1_000), true);
});
