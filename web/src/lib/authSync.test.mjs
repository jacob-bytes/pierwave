/**
 * 第 5 轮收尾：跨标签页会话 / 缓存同步。
 *
 * 组件无法在 node:test 里挂载，这里覆盖：
 * 1. 消息解析、BroadcastChannel + storage 双通道广播、按 id 去重与清理；
 * 2. 无 BroadcastChannel / storage 时的安全降级；
 * 3. 收到事件后的动作（clear + /login、登录事件回首页、公开页不误跳）；
 * 4. 源码接线：登录成功先 clear 再 set、登出 onSettled 清缓存并广播、
 *    App 根只注册一次监听且卸载清理。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AUTH_SYNC_CHANNEL_NAME,
  AUTH_SYNC_STORAGE_KEY,
  authSyncEffect,
  createAuthSyncMessage,
  parseAuthSyncMessage,
  publishAuthSync,
  subscribeAuthSync,
} from "./authSync.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function fakeChannel() {
  const posted = [];
  const state = { closed: 0, onmessage: null };
  return {
    posted,
    state,
    postMessage(message) {
      posted.push(message);
    },
    close() {
      state.closed += 1;
    },
    set onmessage(handler) {
      state.onmessage = handler;
    },
    get onmessage() {
      return state.onmessage;
    },
  };
}

function fakeStorage() {
  const values = new Map();
  return {
    values,
    setItem(key, value) {
      values.set(key, value);
    },
  };
}

function fakeTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type, event) {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
}

test("messages parse strictly and bad payloads are ignored", () => {
  const now = 1_700_000_000_000;
  const message = createAuthSyncMessage("logout", {
    now: () => now,
    createId: () => "id-1",
  });
  assert.deepEqual(message, { type: "logout", id: "id-1", at: now });
  assert.deepEqual(parseAuthSyncMessage(message), message);
  assert.deepEqual(parseAuthSyncMessage(JSON.stringify(message)), message);
  // 未知类型 / 空 id / 非对象 / 坏 JSON 都必须丢弃。
  assert.equal(parseAuthSyncMessage({ type: "refresh", id: "x", at: 1 }), null);
  assert.equal(parseAuthSyncMessage({ type: "login", id: "  ", at: 1 }), null);
  assert.equal(parseAuthSyncMessage(null), null);
  assert.equal(parseAuthSyncMessage("not json"), null);
  assert.equal(parseAuthSyncMessage(42), null);
  // 缺 at 的消息仍可识别（旧版本兼容）。
  assert.deepEqual(parseAuthSyncMessage({ type: "login", id: "x" }), {
    type: "login",
    id: "x",
    at: 0,
  });
});

test("publishing uses both BroadcastChannel and storage with one message id", () => {
  const channel = fakeChannel();
  const storage = fakeStorage();
  let seq = 0;
  const message = publishAuthSync("login", {
    channel,
    storage,
    now: () => 123,
    createId: () => `id-${(seq += 1)}`,
  });
  assert.equal(message.type, "login");
  assert.equal(message.id, "id-1");
  assert.equal(message.at, 123);
  assert.deepEqual(channel.posted, [message]);
  assert.equal(
    storage.values.get(AUTH_SYNC_STORAGE_KEY),
    JSON.stringify(message),
  );
  // 注入的 channel 由调用方管理，发布后不关闭（调用方可能还要订阅）。
  assert.equal(channel.state.closed, 0);
  assert.equal(AUTH_SYNC_CHANNEL_NAME, "pierwave-auth-sync");
});

test("publishing degrades safely when channel / storage are unavailable or throw", () => {
  // channel 构造 / postMessage 抛错、storage 写入抛错都不能打断登录流程。
  const storage = {
    setItem() {
      throw new Error("storage disabled");
    },
  };
  const message = publishAuthSync("logout", {
    channel: null,
    storage,
    now: () => 1,
    createId: () => "fallback",
  });
  assert.equal(message.id, "fallback");

  const throwingChannel = {
    postMessage() {
      throw new Error("closed");
    },
  };
  const storage2 = fakeStorage();
  const sent = publishAuthSync("logout", {
    channel: throwingChannel,
    storage: storage2,
    now: () => 2,
    createId: () => "fallback-2",
  });
  // channel 失败后仍写 storage，另一标签页能收到回退事件。
  assert.equal(
    storage2.values.get(AUTH_SYNC_STORAGE_KEY),
    JSON.stringify(sent),
  );
  // 显式 null 全部禁用也不抛错。
  assert.doesNotThrow(() =>
    publishAuthSync("login", {
      channel: null,
      storage: null,
      now: () => 3,
      createId: () => "none",
    }),
  );
});

test("subscribers receive channel events, fall back to storage, and dedupe by id", () => {
  const channel = fakeChannel();
  const target = fakeTarget();
  const received = [];
  const unsubscribe = subscribeAuthSync(
    (message) => received.push(message),
    { channel, target },
  );
  assert.equal(typeof channel.onmessage, "function");
  assert.equal(target.listeners.get("storage")?.size, 1);

  const login = { type: "login", id: "same-id", at: 1 };
  // 同一事件从 channel 与 storage 各到一次：只能交付一次。
  channel.onmessage({ data: login });
  target.emit("storage", {
    key: AUTH_SYNC_STORAGE_KEY,
    newValue: JSON.stringify(login),
  });
  // 其它 key / 空值 / 非法 JSON 忽略。
  target.emit("storage", { key: "pierwave.theme", newValue: "dark" });
  target.emit("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: "" });
  target.emit("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: "{broken" });
  assert.deepEqual(received, [login]);

  // 新事件（新 id）即使类型相同也会交付。
  const logout = { type: "logout", id: "other-id", at: 2 };
  target.emit("storage", {
    key: AUTH_SYNC_STORAGE_KEY,
    newValue: JSON.stringify(logout),
  });
  assert.deepEqual(received, [login, logout]);

  unsubscribe();
  assert.equal(channel.state.closed, 1);
  assert.equal(channel.onmessage, null);
  assert.equal(target.listeners.get("storage")?.size, 0);
  // 清理后迟到的事件不再交付。
  target.emit("storage", {
    key: AUTH_SYNC_STORAGE_KEY,
    newValue: JSON.stringify({ type: "login", id: "late", at: 3 }),
  });
  assert.equal(received.length, 2);
  // 重复调用清理函数是安全的。
  assert.doesNotThrow(() => unsubscribe());
});

test("subscribing without BroadcastChannel / window only relies on storage events", () => {
  const target = fakeTarget();
  const received = [];
  const unsubscribe = subscribeAuthSync(
    (message) => received.push(message),
    { channel: null, target },
  );
  target.emit("storage", {
    key: AUTH_SYNC_STORAGE_KEY,
    newValue: JSON.stringify({ type: "logout", id: "o1", at: 1 }),
  });
  assert.deepEqual(received, [
    { type: "logout", id: "o1", at: 1 },
  ]);
  unsubscribe();
});

test("auth sync effects redirect logged-out tabs and reset logged-in tabs", () => {
  // 登出：受保护页面回登录页；登录页 / 公开页不重复跳转。
  assert.equal(authSyncEffect("logout", "/servers"), "redirect-login");
  assert.equal(authSyncEffect("logout", "/me/subscription"), "redirect-login");
  assert.equal(authSyncEffect("logout", "/login"), "none");
  assert.equal(authSyncEffect("logout", "/status"), "none");
  assert.equal(authSyncEffect("logout", "/status/abc"), "none");
  // 登录：其它页面回首页重载；登录页重载以重新校验新会话（清缓存不会触发
  // 已处于 401 状态的 useMe 重渲染）；公开页不打扰访客。
  assert.equal(authSyncEffect("login", "/servers"), "reset-home");
  assert.equal(authSyncEffect("login", "/"), "reset-home");
  assert.equal(authSyncEffect("login", "/login"), "reload");
  assert.equal(authSyncEffect("login", "/status"), "none");
});

test("login clears old caches before setting the new user and broadcasts", () => {
  const queries = read("./queries.ts");
  const start = queries.indexOf("export function useLogin()");
  const end = queries.indexOf("export function useLogout()", start);
  const hook = queries.slice(start, end);
  const clearAt = hook.indexOf("queryClient.clear()");
  const setAt = hook.indexOf("queryClient.setQueryData(queryKeys.me, user)");
  assert.ok(clearAt >= 0, "login must clear old cache");
  assert.ok(setAt > clearAt, "login must clear before setting current user");
  assert.match(hook, /publishAuthSync\("login"\)/);

  const logoutStart = queries.indexOf("export function useLogout()");
  const logoutEnd = queries.indexOf("\nexport function ", logoutStart + 10);
  const logout = queries.slice(logoutStart, logoutEnd === -1 ? undefined : logoutEnd);
  // onSettled 保留「失败也清本地缓存」语义，并广播登出。
  assert.match(logout, /onSettled: \(\) => \{/);
  assert.match(logout, /queryClient\.clear\(\)/);
  assert.match(logout, /publishAuthSync\("logout"\)/);
});

test("auth sync listener is registered once at the app root and cleaned up", () => {
  const app = read("../App.tsx");
  assert.match(app, /import \{ useAuthSync \} from "@\/lib\/useAuthSync"/);
  assert.equal((app.match(/useAuthSync\(\)/g) ?? []).length, 1);

  const hook = read("./useAuthSync.ts");
  assert.match(hook, /return subscribeAuthSync\(\(message\) => \{/);
  assert.match(hook, /queryClientRef\.current\.clear\(\)/);
  assert.match(hook, /navigateRef\.current\("\/login", \{ replace: true \}\)/);
  assert.match(hook, /window\.location\.reload\(\)/);
  assert.match(hook, /window\.location\.assign\("\/"\)/);
  // 空依赖：路径变化不重挂；清理函数由 effect return 返回。
  assert.match(hook, /\}, \[\]\);/);
  // 回调读取最新 pathname，而不是订阅时闭包里的旧路径。
  assert.match(hook, /pathnameRef\.current/);
  // 不再按页面重复注册。
  const queries = read("./queries.ts");
  assert.doesNotMatch(queries, /subscribeAuthSync/);
});
