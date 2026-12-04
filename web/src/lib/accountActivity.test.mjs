import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_ACTIVITY_LIMIT,
  accountActivityViewState,
  mergeAccountActivity,
  uniqueById,
} from "./accountActivity.ts";

const baseSession = {
  id: "ses-1",
  user_id: "u-1",
  created_at: 1_000,
  expires_at: 9_999,
  current: false,
};

function session(id, seen, extra = {}) {
  return {
    ...baseSession,
    id,
    last_seen_at: seen,
    user_agent: `UA ${id}`,
    ip: `10.0.0.${id}`,
    ...extra,
  };
}

function history(id, at, extra = {}) {
  return {
    id,
    at,
    ip: null,
    user_agent: null,
    browser: null,
    os: null,
    is_new_ip: false,
    ...extra,
  };
}

function fetch(id, at, extra = {}) {
  return {
    id,
    fetched_at: at,
    ip: null,
    client: "clash",
    target: "clash",
    is_new_client: false,
    ...extra,
  };
}

function event(id, at, extra = {}) {
  return {
    id,
    kind: "removed",
    user_id: "u-1",
    username: "kenji",
    server_id: "srv-1",
    server_name: "Tokyo",
    reason: "exhausted",
    message: "",
    created_at: at,
    ...extra,
  };
}

test("the timeline limit is 20 and defaults to it", () => {
  assert.equal(ACCOUNT_ACTIVITY_LIMIT, 20);
  const fetches = Array.from({ length: 25 }, (_, index) =>
    fetch(`f-${index}`, 1_000 + index),
  );
  const items = mergeAccountActivity({ fetches });
  assert.equal(items.length, 20);
  // 时间倒序 => 最新的 f-24 在最前。
  assert.equal(items[0].fetch.id, "f-24");
  assert.equal(items.at(-1).fetch.id, "f-5");
});

test("login, subscription and enforcement records merge in one descending timeline", () => {
  const items = mergeAccountActivity({
    sessions: [
      session("ses-now", 1_060, {
        current: true,
        user_agent: "Mozilla/5.0 Chrome/131",
        ip: "203.0.113.24",
      }),
    ],
    history: [
      history("hist-old", 1_000, {
        browser: "Safari",
        os: "iOS",
        is_new_ip: true,
      }),
    ],
    fetches: [fetch("fetch-mid", 1_030, { client: "singbox" })],
    events: [
      event("evt-cut", 1_020, { kind: "removed", server_name: "Tokyo" }),
      event("evt-back", 1_050, {
        kind: "restored",
        reason: "recovered",
        server_name: "Osaka",
      }),
    ],
  });

  assert.deepEqual(
    items.map((item) => item.kind),
    ["session", "event", "fetch", "event", "login"],
  );
  assert.deepEqual(
    items.map((item) => item.at),
    [1_060, 1_050, 1_030, 1_020, 1_000],
  );
  assert.equal(items[0].session.current, true);
  assert.equal(items[1].event.kind, "restored");
  assert.equal(items[2].fetch.client, "singbox");
  assert.equal(items[3].event.kind, "removed");
  assert.equal(items[4].entry.is_new_ip, true);
});

test("history matching an active session UA + IP is deduped; the session row wins", () => {
  const same = {
    user_agent: "Mozilla/5.0 Safari",
    ip: "198.51.100.7",
  };
  const items = mergeAccountActivity({
    // 会话创建时间 = 这次登录的时间（后端同一请求里写入）。
    sessions: [session("ses-live", 2_000, { ...same, created_at: 2_000 })],
    history: [
      history("hist-same", 2_000, same),
      history("hist-other-ip", 1_900, {
        user_agent: same.user_agent,
        ip: "198.51.100.8",
      }),
    ],
  });

  assert.deepEqual(
    items.map((item) => item.key),
    ["session:ses-live", "history:hist-other-ip"],
  );
});

test("same device, different login times: older logins survive the merge", () => {
  const device = {
    user_agent: "Mozilla/5.0 Safari",
    ip: "198.51.100.7",
  };
  const items = mergeAccountActivity({
    sessions: [session("ses-live", 2_000, { ...device, created_at: 2_000 })],
    history: [
      history("hist-this-login", 2_000, device),
      history("hist-yesterday", 20_000, device),
    ],
  });
  // 只合并创建这条会话的那一次登录；昨天的登录仍然是一条独立事件。
  assert.deepEqual(
    items.map((item) => item.key),
    ["history:hist-yesterday", "session:ses-live"],
  );
});

test("duplicate ids inside one source are removed, including fetches and events", () => {
  const duplicateSessions = mergeAccountActivity({
    sessions: [
      session("ses-a", 2_000),
      session("ses-a", 2_000),
      session("ses-b", 1_000),
    ],
  });
  assert.deepEqual(
    duplicateSessions.map((item) => item.session.id),
    ["ses-a", "ses-b"],
  );

  const duplicateFetches = mergeAccountActivity({
    fetches: [fetch("f-a", 3_000), fetch("f-a", 3_000)],
  });
  assert.equal(duplicateFetches.length, 1);

  const duplicateEvents = mergeAccountActivity({
    events: [event("e-a", 2_000), event("e-a", 2_000)],
  });
  assert.equal(duplicateEvents.length, 1);

  assert.equal(uniqueById([{ id: "x" }, { id: "x" }, { id: "y" }]).length, 2);
});

test("ties are stable: session before login before fetch before event, then key", () => {
  const items = mergeAccountActivity({
    sessions: [session("ses-z", 5_000)],
    history: [history("hist-z", 5_000)],
    fetches: [fetch("fetch-z", 5_000)],
    events: [event("evt-z", 5_000)],
  });
  assert.deepEqual(
    items.map((item) => item.kind),
    ["session", "login", "fetch", "event"],
  );

  const sameKind = mergeAccountActivity({
    fetches: [fetch("fetch-b", 5_000), fetch("fetch-a", 5_000)],
  });
  assert.deepEqual(
    sameKind.map((item) => item.fetch.id),
    ["fetch-a", "fetch-b"],
  );
});

test("the 20-row cap is applied after the merged sort, not per source", () => {
  const fetches = Array.from({ length: 20 }, (_, index) =>
    fetch(`f-${index}`, index * 2),
  );
  const events = Array.from({ length: 20 }, (_, index) =>
    event(`e-${index}`, index * 2 + 1),
  );
  const items = mergeAccountActivity({ fetches, events });
  assert.equal(items.length, 20);
  // 最新 20 条是 at 21..40（事件与拉取交替）；更早的 20 条被截掉。
  assert.equal(items[0].at, 39);
  assert.equal(items.at(-1).at, 20);
  assert.ok(items.every((item) => item.at >= 20));
  // 截断后仍然是严格倒序，且两类记录都还在。
  for (let index = 1; index < items.length; index += 1) {
    assert.ok(items[index - 1].at >= items[index].at);
  }
  assert.ok(items.some((item) => item.kind === "fetch"));
  assert.ok(items.some((item) => item.kind === "event"));
});

test("empty sources and a zero limit never throw", () => {
  assert.deepEqual(mergeAccountActivity({}), []);
  assert.deepEqual(mergeAccountActivity({ fetches: [fetch("f", 1)] }, 0), []);
  assert.deepEqual(
    mergeAccountActivity({ fetches: [fetch("f", 1)] }, -3),
    [],
  );
});

test("non-finite timestamps do not produce NaN ordering or crash sorting", () => {
  const items = mergeAccountActivity({
    sessions: [session("ses-nan", Number.NaN)],
    fetches: [fetch("fetch-good", 10)],
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].at, 10);
  assert.equal(items[1].at, 0);
});

/* ------------------------------------------------------------------ */
/* 四路查询 → 卡内展示态：加载 / 整卡错误 / 部分失败                     */
/* ------------------------------------------------------------------ */

const pending = { isPending: true, isError: false };
const ok = { isPending: false, isError: false };
const failed = { isPending: false, isError: true };

test("accountActivityViewState waits for every source before showing an error", () => {
  // 一路先失败（retry:false）、其它路还在请求：先显示骨架，不能闪一下整卡错误。
  assert.deepEqual(accountActivityViewState([failed, pending, pending, pending], 0), {
    loading: true,
    showError: false,
    partial: false,
  });
  // 同理，一路还在请求时不能提前说「没有动态」。
  assert.deepEqual(accountActivityViewState([ok, pending, ok, ok], 0), {
    loading: true,
    showError: false,
    partial: false,
  });
});

test("accountActivityViewState only errors when everything settled, empty and failing", () => {
  assert.deepEqual(accountActivityViewState([failed, failed, failed, failed], 0), {
    loading: false,
    showError: true,
    partial: false,
  });
  assert.deepEqual(accountActivityViewState([ok, failed, ok, ok], 0), {
    loading: false,
    showError: true,
    partial: false,
  });
  // 都结束了、没有失败、没有记录 → 空态（不是错误）。
  assert.deepEqual(accountActivityViewState([ok, ok, ok, ok], 0), {
    loading: false,
    showError: false,
    partial: false,
  });
});

test("accountActivityViewState shows available rows with a partial notice", () => {
  assert.deepEqual(accountActivityViewState([ok, failed, ok, ok], 3), {
    loading: false,
    showError: false,
    partial: true,
  });
  // 有数据时即使还有一路在请求，也已经可以展示列表 + 部分提示。
  assert.deepEqual(accountActivityViewState([failed, pending, ok, ok], 0), {
    loading: true,
    showError: false,
    partial: false,
  });
  assert.deepEqual(accountActivityViewState([pending, ok, ok, ok], 5), {
    loading: false,
    showError: false,
    partial: false,
  });
});

test("accountActivityViewState tolerates an empty source list", () => {
  assert.deepEqual(accountActivityViewState([], 0), {
    loading: false,
    showError: false,
    partial: false,
  });
});
