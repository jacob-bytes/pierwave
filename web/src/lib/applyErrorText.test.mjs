import assert from "node:assert/strict";
import test from "node:test";
import { applyErrorText } from "./applyErrorText.ts";

const EARLY =
  "[agent.apply.early] xray 应用失败，回滚前提前上报 / xray apply failed (reported early before rollback)；阶段 / stage: 端口预检 / port preflight；原因 / reason: [agent.apply.port_preflight] xray 入站端口预检失败 / xray inbound port preflight failed: 端口 20050 已被占用 / address in use（tcp 0.0.0.0:20050）：bind";

test("early + port preflight error strips internal markers and keeps the readable reason", () => {
  const shown = applyErrorText(EARLY);
  assert.ok(!shown.includes("[agent."), shown);
  assert.ok(!shown.includes("回滚前提前上报"), shown);
  assert.ok(!shown.includes("reported early before rollback"), shown);
  assert.ok(!shown.includes("阶段 / stage"), shown);
  assert.ok(!shown.includes("原因 / reason"), shown);
  assert.ok(!shown.includes("阶段"), shown);
  assert.ok(!shown.includes("reason"), shown);
  assert.ok(shown.startsWith("xray 入站端口预检失败"), shown);
  assert.ok(shown.includes("端口 20050 已被占用"), shown);
  assert.ok(shown.includes("端口 20050 已被占用 / address in use"), shown);
  assert.ok(!/^[；;\s]/.test(shown), "no dangling leading semicolon");
  assert.equal(shown.trim(), shown, "result is trimmed for display");
  assert.equal(applyErrorText(shown), shown, "cleaning is idempotent");
});

test("reason-only wrapper and dangling semicolons are cleaned without touching real semicolons", () => {
  assert.equal(
    applyErrorText("；原因 / reason: [agent.apply.port_preflight] 端口 20050 已被占用"),
    "端口 20050 已被占用",
  );
  assert.equal(
    applyErrorText("[agent.apply.early] 早期失败；；；\n；[agent.x] 原因: A；B；\n尾部；"),
    "早期失败\n原因: A；B\n尾部",
  );
  assert.equal(
    applyErrorText("[agent.x] 阶段 / stage: 校验 / validate；原因 / reason: A；B；C"),
    "A；B；C",
    "semicolons inside the real reason are kept",
  );
});

test("partial-style plain stage field and its semicolons are preserved", () => {
  const partial =
    "[agent.apply_files.partial] 受管文件部分生效（partial success），阶段: 提交 rename / commit；已生效 2/3: /a.pem, /b.pem；其余文件未生效";
  assert.equal(
    applyErrorText(partial),
    "受管文件部分生效（partial success），阶段: 提交 rename / commit；已生效 2/3: /a.pem, /b.pem；其余文件未生效",
  );
});

test("final-only port preflight error only loses its internal marker", () => {
  assert.equal(
    applyErrorText(
      "[agent.apply.port_preflight] xray 入站端口预检失败: 端口 20050 已被占用 / address in use",
    ),
    "xray 入站端口预检失败: 端口 20050 已被占用 / address in use",
  );
});

test("managed-file internal markers are removed too", () => {
  assert.equal(
    applyErrorText("[agent.apply_files.partial] 受管文件部分生效，已生效 1/2: /a.pem"),
    "受管文件部分生效，已生效 1/2: /a.pem",
  );
  assert.equal(
    applyErrorText("[agent.apply_files.write_failed] 受管文件应用失败：EIO"),
    "受管文件应用失败：EIO",
  );
});

test("plain errors keep their exact text and whitespace", () => {
  for (const plain of [
    "xray 启动失败：listen tcp 0.0.0.0:443: bind: address already in use",
    "  keep the original  ",
    "line one\n  indented line\nline three",
    "invalid request user id",
    "",
  ]) {
    assert.equal(applyErrorText(plain), plain);
  }
  assert.equal(applyErrorText(null), "");
  assert.equal(applyErrorText(undefined), "");
});

test("early report boilerplate is removed even without the bracket markers", () => {
  assert.equal(
    applyErrorText("回滚前提前上报；原因：connection refused"),
    "原因：connection refused",
  );
});
