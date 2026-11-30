import assert from "node:assert/strict";
import test from "node:test";
import {
  STATUS_TONES,
  STATUS_TONE_META,
  chainTemplateStatus,
  forwardServerStatus,
} from "./serverStatusDot.ts";

/* ------------------------------------------------------------------ */
/* 转发服务器：true / false / 缺失                                       */
/* ------------------------------------------------------------------ */

test("forward server: online true is green and breathes", () => {
  const status = forwardServerStatus({ online: true });
  assert.equal(status.tone, "online");
  assert.equal(status.labelKey, "me.forwards.serverStatus.online");
  assert.equal(status.titleKey, "me.forwards.serverStatus.onlineHint");
  assert.equal(status.summaryKey, undefined);
  const meta = STATUS_TONE_META[status.tone];
  assert.match(meta.dotClass, /bg-success-fill/);
  assert.equal(meta.breathe, true);
});

test("forward server: online false is red and still", () => {
  const status = forwardServerStatus({ online: false });
  assert.equal(status.tone, "offline");
  assert.equal(status.labelKey, "me.forwards.serverStatus.offline");
  assert.equal(STATUS_TONE_META[status.tone].breathe, false);
  assert.match(STATUS_TONE_META[status.tone].dotClass, /bg-destructive-fill/);
});

test("forward server: missing / null / dirty value degrades to unknown gray", () => {
  for (const value of [undefined, null, "true", 1, 0]) {
    const status = forwardServerStatus({ online: value });
    assert.equal(status.tone, "unknown", `online=${String(value)}`);
    assert.equal(status.labelKey, "me.forwards.serverStatus.unknown");
    assert.equal(status.titleKey, "me.forwards.serverStatus.unknownHint");
    assert.match(STATUS_TONE_META[status.tone].dotClass, /bg-muted-foreground/);
    assert.equal(STATUS_TONE_META[status.tone].breathe, false);
  }
});

/* ------------------------------------------------------------------ */
/* 链模板：全部在线 / 部分在线 / 全部离线 / 未知                          */
/* ------------------------------------------------------------------ */

test("chain template: online === total > 0 is green", () => {
  const status = chainTemplateStatus({ online_servers: 3, total_servers: 3 });
  assert.equal(status.tone, "online");
  assert.equal(status.labelKey, "me.chains.statusDot.allOnline");
  assert.equal(STATUS_TONE_META[status.tone].breathe, true);
  assert.deepEqual(status.titleValues, { online: 3, total: 3 });
  assert.deepEqual(status.summaryValues, { online: 3, total: 3 });
});

test("chain template: partial is amber and still", () => {
  const status = chainTemplateStatus({ online_servers: 1, total_servers: 3 });
  assert.equal(status.tone, "partial");
  assert.equal(status.labelKey, "me.chains.statusDot.partial");
  assert.match(STATUS_TONE_META[status.tone].dotClass, /bg-warning-fill/);
  assert.equal(STATUS_TONE_META[status.tone].breathe, false);
  assert.deepEqual(status.summaryValues, { online: 1, total: 3 });
});

test("chain template: zero online is red even when total > 0", () => {
  const status = chainTemplateStatus({ online_servers: 0, total_servers: 3 });
  assert.equal(status.tone, "offline");
  assert.equal(status.labelKey, "me.chains.statusDot.allOffline");
  assert.match(STATUS_TONE_META[status.tone].dotClass, /bg-destructive-fill/);
  assert.equal(STATUS_TONE_META[status.tone].breathe, false);
});

test("chain template: missing counts stay unknown gray", () => {
  const cases = [
    {},
    { online_servers: 3 },
    { total_servers: 3 },
    { online_servers: null, total_servers: 3 },
    { online_servers: 3, total_servers: null },
    { online_servers: 1.5, total_servers: 3 },
    { online_servers: -1, total_servers: 3 },
    // 模板没有任何服务器：不能把 0/0 说成「全部在线」或「全部离线」。
    { online_servers: 0, total_servers: 0 },
  ];
  for (const template of cases) {
    const status = chainTemplateStatus(template);
    assert.equal(status.tone, "unknown", JSON.stringify(template));
    assert.equal(status.labelKey, "me.chains.statusDot.unknown");
    assert.equal(status.summaryKey, "me.chains.statusDot.unknown");
    assert.equal(STATUS_TONE_META[status.tone].breathe, false);
  }
});

test("chain template: online > total is clamped, never renders 4/3", () => {
  const status = chainTemplateStatus({ online_servers: 4, total_servers: 3 });
  assert.equal(status.tone, "online");
  assert.deepEqual(status.summaryValues, { online: 3, total: 3 });
});

/* ------------------------------------------------------------------ */
/* 颜色 / 呼吸的唯一来源                                                */
/* ------------------------------------------------------------------ */

test("only the green online tone breathes", () => {
  assert.deepEqual(
    STATUS_TONES.filter((tone) => STATUS_TONE_META[tone].breathe),
    ["online"],
  );
});

test("tone colors use the existing semantic fill tokens only", () => {
  assert.deepEqual(
    STATUS_TONES.map((tone) => STATUS_TONE_META[tone].dotClass),
    [
      "bg-success-fill",
      "bg-warning-fill",
      "bg-destructive-fill",
      "bg-muted-foreground/40",
    ],
  );
  // 没有新增色相：不允许出现 hex / rgb 或 tailwind 调色板色。
  for (const tone of STATUS_TONES) {
    assert.doesNotMatch(STATUS_TONE_META[tone].dotClass, /#[0-9a-f]{3,8}/i);
    assert.doesNotMatch(STATUS_TONE_META[tone].dotClass, /(green|red|amber|yellow|blue|slate|zinc|gray)-\d/);
  }
});
