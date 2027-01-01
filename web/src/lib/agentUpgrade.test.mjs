import assert from "node:assert/strict";
import test from "node:test";
import {
  agentUpgradeStatusView,
  displayAgentVersion,
  hasPendingAgentUpgrade,
  normalizeAgentUpgradeStatus,
  normalizeAgentVersion,
  pendingAgentUpgradeError,
  summarizeAgentUpgradeError,
} from "./agentUpgrade.ts";

test("normalizeAgentVersion trims, drops the v prefix and lowercases", () => {
  assert.equal(normalizeAgentVersion(" V1.2.3 "), "1.2.3");
  assert.equal(normalizeAgentVersion("0.2.0"), "0.2.0");
  assert.equal(normalizeAgentVersion(null), "");
  assert.equal(normalizeAgentVersion(undefined), "");
});

test("displayAgentVersion adds a missing v prefix and keeps empty values empty", () => {
  assert.equal(displayAgentVersion("0.2.0"), "v0.2.0");
  assert.equal(displayAgentVersion("v0.2.0"), "v0.2.0");
  assert.equal(displayAgentVersion("  "), "");
  assert.equal(displayAgentVersion(null), "");
});

test("hasPendingAgentUpgrade only reports a real target mismatch", () => {
  assert.equal(
    hasPendingAgentUpgrade({ agent_version: "0.2.0", agent_target_version: null }),
    false,
  );
  assert.equal(
    hasPendingAgentUpgrade({
      agent_version: "0.2.0",
      agent_target_version: "0.2.0",
    }),
    false,
  );
  // 只差前导 v / 大小写不算待升级，否则列表会永远轮询。
  assert.equal(
    hasPendingAgentUpgrade({
      agent_version: "0.2.0",
      agent_target_version: "V0.2.0",
    }),
    false,
  );
  assert.equal(
    hasPendingAgentUpgrade({
      agent_version: "0.2.0",
      agent_target_version: "0.3.0",
    }),
    true,
  );
  // Agent 还没上报过版本时，有目标版本就算待升级。
  assert.equal(
    hasPendingAgentUpgrade({
      agent_version: null,
      agent_target_version: "0.3.0",
    }),
    true,
  );
  // 旧后端不返回 agent_target_version 时不能崩。
  assert.equal(hasPendingAgentUpgrade({ agent_version: "0.2.0" }), false);
});

test("pendingAgentUpgradeError only surfaces errors while a target is pending", () => {
  const error = "升级包 sha256 校验失败，拒绝升级（线上二进制未被修改）";
  assert.equal(
    pendingAgentUpgradeError({
      agent_version: "0.20.7",
      agent_target_version: "0.21.0",
      agent_upgrade_error: error,
      agent_upgrade_phase: "waiting_ack",
    }),
    error,
  );
  // 没有目标 / 目标已达成（取消、成功）时，旧的错误字段不再展示。
  assert.equal(
    pendingAgentUpgradeError({
      agent_version: "0.21.0",
      agent_target_version: null,
      agent_upgrade_error: error,
    }),
    "",
  );
  assert.equal(
    pendingAgentUpgradeError({
      agent_version: "0.21.0",
      agent_target_version: "0.21.0",
      agent_upgrade_error: error,
    }),
    "",
  );
  // 旧后端缺字段 / 空串 / 纯空白：没有可展示的错误。
  assert.equal(
    pendingAgentUpgradeError({
      agent_version: "0.20.7",
      agent_target_version: "0.21.0",
    }),
    "",
  );
  assert.equal(
    pendingAgentUpgradeError({
      agent_version: "0.20.7",
      agent_target_version: "0.21.0",
      agent_upgrade_error: "  \n ",
    }),
    "",
  );
});

test("summarizeAgentUpgradeError compacts whitespace and truncates long errors", () => {
  assert.equal(
    summarizeAgentUpgradeError("  校验失败：\n 清单里没有文件  "),
    "校验失败： 清单里没有文件",
  );
  const long = "x".repeat(200);
  const summary = summarizeAgentUpgradeError(long, 20);
  assert.equal(summary.length, 20);
  assert.ok(summary.endsWith("…"));
  assert.equal(summarizeAgentUpgradeError("short", 20), "short");
});

test("normalizeAgentUpgradeStatus falls back to unknown", () => {
  assert.equal(normalizeAgentUpgradeStatus("pending"), "pending");
  assert.equal(normalizeAgentUpgradeStatus("succeeded"), "succeeded");
  assert.equal(normalizeAgentUpgradeStatus("failed"), "failed");
  assert.equal(normalizeAgentUpgradeStatus("cancelled"), "cancelled");
  assert.equal(normalizeAgentUpgradeStatus("rolled_back"), "unknown");
  assert.equal(normalizeAgentUpgradeStatus(""), "unknown");
});

test("agentUpgradeStatusView separates waiting, stabilizing and terminal states", () => {
  // 已下发但还没收到新版本心跳。
  assert.equal(
    agentUpgradeStatusView({ status: "pending", phase: "waiting_ack" }),
    "pending",
  );
  // 已 Ack，但稳定窗口未满：不能显示为成功。
  assert.equal(
    agentUpgradeStatusView({ status: "pending", phase: "stabilizing" }),
    "stabilizing",
  );
  // 旧后端没有 phase，但有 confirmed_at 时同样视为稳定观察中。
  assert.equal(
    agentUpgradeStatusView({ status: "pending", confirmed_at: 1_700_000_000 }),
    "stabilizing",
  );
  assert.equal(
    agentUpgradeStatusView({ status: "succeeded", confirmed_at: 1_700_000_000 }),
    "succeeded",
  );
  assert.equal(
    agentUpgradeStatusView({ status: "cancelled" }),
    "cancelled",
  );
  // 旧后端完全缺字段时回退原状态。
  assert.equal(agentUpgradeStatusView({ status: "pending" }), "pending");
});
