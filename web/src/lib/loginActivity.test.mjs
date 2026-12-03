import assert from "node:assert/strict";
import test from "node:test";
import {
  LOGIN_ACTIVITY_LIMIT,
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

test("dedupe counts and limits can be exercised independently", () => {
  const sessions = [session("s", { ua: "ua", ip: "1.1.1.1" })];
  const history = [
    entry("h1", { at: 1, ua: "ua", ip: "1.1.1.1" }),
    entry("h2", { at: 2, ua: "ua", ip: "1.1.1.1" }),
  ];
  assert.equal(dedupeLoginHistory(history, sessions).length, 0);
  assert.equal(mergeLoginActivity(sessions, history, 0).length, 0);
  assert.equal(mergeLoginActivity([], [], 12).length, 0);
});
