import assert from "node:assert/strict";
import test from "node:test";
import {
  LOGIN_ACTIVITY_LIMIT,
  LOGIN_DEVICE_MATCH_TOLERANCE_SECONDS,
  dedupeLoginHistory,
  mergeLoginActivity,
} from "./loginActivity.ts";

const NOW = 1_800_000_000;
const secondsAgo = (seconds) => NOW - seconds;

function session(id, { current = false, seen = 0, created = 0, ua = "UA", ip = "1.1.1.1" } = {}) {
  return {
    id,
    user_id: "u-1",
    user_agent: ua,
    ip,
    created_at: secondsAgo(created || seen),
    last_seen_at: secondsAgo(seen),
    expires_at: NOW + 86_400,
    current,
  };
}

function entry(id, { at, ua = "UA", ip = "1.1.1.1", browser = "Chrome", os = "macOS" } = {}) {
  return {
    id,
    at: secondsAgo(at),
    ip,
    user_agent: ua,
    browser,
    os,
    is_new_ip: false,
  };
}

test("history entries matching an active session by exact UA and IP are dropped", () => {
  const sessions = [
    session("s1", { ua: "Mozilla/5.0 Chrome/131", ip: "203.0.113.7" }),
    session("s2", { ua: "Mozilla/5.0 Safari/17", ip: "198.51.100.9" }),
  ];
  const history = [
    // 完全同 UA + 同 IP：同一个设备的一次登录，由会话行代表。
    entry("h-dup", { at: 10, ua: "Mozilla/5.0 Chrome/131", ip: "203.0.113.7" }),
    // UA 相同、IP 不同：不是同一台设备 / 同一次登录，保留。
    entry("h-ip", { at: 20, ua: "Mozilla/5.0 Chrome/131", ip: "203.0.113.8" }),
    // IP 相同、UA 不同：另一台设备，保留。
    entry("h-ua", { at: 30, ua: "Mozilla/5.0 Firefox/128", ip: "203.0.113.7" }),
  ];

  assert.deepEqual(
    dedupeLoginHistory(history, sessions).map((row) => row.id),
    ["h-ip", "h-ua"],
  );
  // 两条会话的 last_seen_at 都是现在，排在历史前面；历史按时间倒序。
  assert.deepEqual(
    mergeLoginActivity(sessions, history).map((item) =>
      item.kind === "session" ? `s:${item.session.id}` : `h:${item.entry.id}`,
    ),
    ["s:s1", "s:s2", "h:h-ip", "h:h-ua"],
  );
});

test("exact equality includes the null case", () => {
  const sessions = [session("s1", { ua: null, ip: null })];
  const history = [
    entry("h-null", { at: 5, ua: null, ip: null }),
    entry("h-empty-ua", { at: 6, ua: "", ip: null }),
  ];
  assert.deepEqual(
    dedupeLoginHistory(history, sessions).map((row) => row.id),
    ["h-empty-ua"],
  );
});

test("current device stays first, the rest sort by latest activity / sign-in time", () => {
  const sessions = [
    session("old", { seen: 3_600, created: 7_200 }),
    session("current", { current: true, seen: 9_000 }),
    session("active", { seen: 60 }),
  ];
  const history = [
    entry("h-new", { at: 30, ua: "other", ip: "9.9.9.9" }),
    entry("h-old", { at: 86_400, ua: "other2", ip: "8.8.8.8" }),
  ];

  assert.deepEqual(
    mergeLoginActivity(sessions, history).map((item) =>
      item.kind === "session" ? item.session.id : item.entry.id,
    ),
    ["current", "h-new", "active", "old", "h-old"],
  );
});

test("a session without last_seen_at falls back to created_at", () => {
  const sessions = [
    { ...session("no-seen", { created: 120 }), last_seen_at: null },
    session("seen", { seen: 600 }),
  ];
  assert.deepEqual(
    mergeLoginActivity(sessions, []).map((item) =>
      item.kind === "session" ? item.session.id : item.entry.id,
    ),
    ["no-seen", "seen"],
  );
});

test("ties put a session before a history row of the same timestamp", () => {
  const sessions = [session("s", { seen: 100, ua: "ua-s", ip: "1.1.1.1" })];
  const history = [entry("h", { at: 100, ua: "ua-h", ip: "2.2.2.2" })];
  assert.deepEqual(
    mergeLoginActivity(sessions, history).map((item) =>
      item.kind === "session" ? item.session.id : item.entry.id,
    ),
    ["s", "h"],
  );
});

test("the merged list is capped at twelve rows and never mutates its inputs", () => {
  const sessions = Array.from({ length: 8 }, (_, index) =>
    session(`s${index}`, {
      current: index === 7,
      seen: index * 10,
      ua: `ua-${index}`,
      ip: `10.0.0.${index}`,
    }),
  );
  const history = Array.from({ length: 10 }, (_, index) =>
    entry(`h${index}`, {
      at: 5 + index * 10,
      ua: `hua-${index}`,
      ip: `10.0.1.${index}`,
    }),
  );
  const sessionsBefore = JSON.stringify(sessions);
  const historyBefore = JSON.stringify(history);
  const merged = mergeLoginActivity(sessions, history);

  assert.equal(LOGIN_ACTIVITY_LIMIT, 12);
  assert.equal(merged.length, LOGIN_ACTIVITY_LIMIT);
  assert.equal(merged[0].kind, "session");
  assert.equal(merged[0].session.current, true);
  assert.equal(JSON.stringify(sessions), sessionsBefore);
  assert.equal(JSON.stringify(history), historyBefore);
  // 12 条之外的更早记录不进入列表。
  assert.equal(merged.some((item) => item.kind === "history" && item.entry.id === "h9"), false);
});

test("one session claims at most one history row: older logins stay visible", () => {
  const sessions = [session("s", { ua: "ua", ip: "1.1.1.1" })];
  const history = [
    entry("h1", { at: 1, ua: "ua", ip: "1.1.1.1" }),
    entry("h2", { at: 2, ua: "ua", ip: "1.1.1.1" }),
  ];
  // 只有「创建这条会话的那次登录」被合并；更早的一次仍是一条独立登录事件。
  assert.deepEqual(
    dedupeLoginHistory(history, sessions).map((row) => row.id),
    ["h2"],
  );
  assert.equal(mergeLoginActivity(sessions, history, 0).length, 0);
  assert.equal(mergeLoginActivity([], [], 12).length, 0);
});

test("the same device is only merged when the login time matches the session", () => {
  const device = { ua: "Mozilla/5.0 Chrome/131", ip: "203.0.113.7" };
  const sessions = [
    session("s", { ua: device.ua, ip: device.ip, created: 0, seen: 0 }),
  ];
  const history = [
    // 与 session.created_at 同一秒：就是这条会话的登录。
    entry("h-login", { at: 3, ...device }),
    // 同一台设备两天前的另一次登录：不能被删。
    entry("h-older", { at: 2 * 86_400, ...device }),
  ];
  assert.deepEqual(
    dedupeLoginHistory(history, sessions).map((row) => row.id),
    ["h-older"],
  );
});

test("a matching UA + IP far from session.created_at is left alone", () => {
  const device = { ua: "Mozilla/5.0 Chrome/131", ip: "203.0.113.7" };
  const sessions = [
    session("s", { ua: device.ua, ip: device.ip, created: 0, seen: 0 }),
  ];
  // 时间差超过容差：宁可在列表里多一行设备，也不删掉一次真实登录。
  const history = [
    entry("h-close", {
      at: LOGIN_DEVICE_MATCH_TOLERANCE_SECONDS + 1,
      ...device,
    }),
  ];
  assert.deepEqual(
    dedupeLoginHistory(history, sessions).map((row) => row.id),
    ["h-close"],
  );
  // 容差边界内仍然合并。
  assert.deepEqual(
    dedupeLoginHistory(
      [entry("h-edge", { at: LOGIN_DEVICE_MATCH_TOLERANCE_SECONDS, ...device })],
      sessions,
    ),
    [],
  );
});

test("two sessions of the same device claim one login each, newest first", () => {
  const device = { ua: "Mozilla/5.0 Chrome/131", ip: "203.0.113.7" };
  const sessions = [
    session("s-old", { ua: device.ua, ip: device.ip, created: 2 * 3_600, seen: 2 * 3_600 }),
    session("s-new", { ua: device.ua, ip: device.ip, created: 60, seen: 10 }),
  ];
  const history = [
    entry("h-old", { at: 2 * 3_600 - 5, ...device }),
    entry("h-new", { at: 60 - 5, ...device }),
    entry("h-ancient", { at: 5 * 86_400, ...device }),
  ];
  assert.deepEqual(
    dedupeLoginHistory(history, sessions).map((row) => row.id),
    ["h-ancient"],
  );
  // 会话顺序不影响结果。
  assert.deepEqual(
    dedupeLoginHistory(history, [...sessions].reverse()).map((row) => row.id),
    ["h-ancient"],
  );
});
