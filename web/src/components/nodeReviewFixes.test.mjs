/**
 * 最新节点走查回归：
 * - 问题标记另起一行，不再挤占名称宽度；
 * - 新建 / 编辑 / 删除文案与实际「即时下发、组合可改」一致；
 * - 登录页管理员密码提示指向首次安装输出 / env，而不是服务端日志；
 * - 协议切换保留旧 REALITY 配置（纯逻辑见 protocols.test.mjs）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(SRC, file), "utf8");
const NODES = read("pages/Nodes.tsx");

test("node problem badges move below the name into their own wrapping row", () => {
  const nameRowStart = NODES.indexOf(
    '<div className="flex min-w-0 items-center gap-1.5">',
  );
  const issueRowStart = NODES.indexOf('data-slot="node-issue-row"');
  assert.ok(nameRowStart > 0 && issueRowStart > nameRowStart);
  const nameRow = NODES.slice(nameRowStart, issueRowStart);
  assert.doesNotMatch(
    nameRow,
    /<NodeProblemBadges/,
    "问题标记不能在名称同一行继续挤占宽度",
  );
  assert.doesNotMatch(
    nameRow,
    /<NodeRealityIssueBadge/,
    "REALITY 警示同样不能挤占名称",
  );
  assert.match(nameRow, /min-w-0 flex-1 truncate font-medium/, "名称占满剩余宽度");
  assert.match(
    NODES,
    /data-slot="node-issue-row"[\s\S]{0,400}<NodeRealityIssueBadge node=\{node\} \/>[\s\S]{0,200}<NodeProblemBadges node=\{node\} \/>/,
  );
  assert.match(
    NODES.slice(issueRowStart),
    /flex-wrap/,
    "问题标记行可换行，1440 / 1024 下不撑破单元格",
  );
});

test("node copy matches the immediate-apply, editable-combination model", () => {
  assert.match(zh.nodes.subtitle, /保存后自动下发/);
  assert.match(zh.nodes.subtitle, /应用配置/);
  assert.match(zh.nodes.deleteDialog.desc, /立即生效/);
  assert.doesNotMatch(zh.nodes.deleteDialog.desc, /重新应用/);
  assert.match(zh.nodes.deleteDialog.success, /立即下发/);
  assert.doesNotMatch(zh.nodes.deleteDialog.success, /重新应用/);
  assert.match(zh.nodes.form.editDesc, /均可调整/);
  assert.doesNotMatch(zh.nodes.form.editDesc, /不可修改/);
  assert.doesNotMatch(zh.nodes.form.createDesc, /不可修改/);
  assert.doesNotMatch(zh.nodes.form.bandwidthHint, /重新.*应用配置/);
  assert.doesNotMatch(zh.nodes.form.certChangeHint, /重新应用/);
  assert.doesNotMatch(zh.nodes.form.securityChanged, /重新应用/);
  assert.doesNotMatch(zh.nodes.form.configEditHint, /重新应用/);

  assert.match(en.nodes.subtitle, /applies changes automatically/i);
  assert.match(en.nodes.subtitle, /Apply config/);
  assert.match(en.nodes.deleteDialog.desc, /immediately/i);
  assert.doesNotMatch(en.nodes.deleteDialog.desc, /Apply the config again/i);
  assert.match(en.nodes.deleteDialog.success, /immediately/i);
  assert.doesNotMatch(en.nodes.form.editDesc, /cannot be changed after creation/i);
  assert.doesNotMatch(en.nodes.form.createDesc, /cannot be changed after creation/i);
  assert.doesNotMatch(en.nodes.form.bandwidthHint, /apply the config again/i);
  assert.doesNotMatch(en.nodes.form.certChangeHint, /apply the config again/i);
  assert.doesNotMatch(en.nodes.form.securityChanged, /apply the config again/i);
  assert.doesNotMatch(en.nodes.form.configEditHint, /apply the config again/i);
  // 新建时开关默认启用：原文案与实际一致，保留。
  assert.equal(zh.nodes.form.enabledOn, "保存后立即启用");
  assert.equal(en.nodes.form.enabledOn, "Enabled immediately after saving");
});

test("login hint points to the first-install output and env instead of server logs", () => {
  assert.match(zh.login.hint, /首次安装输出/);
  assert.match(zh.login.hint, /PIERWAVE_ADMIN_PASSWORD/);
  assert.match(zh.login.hint, /--admin-password/);
  assert.doesNotMatch(zh.login.hint, /见服务端日志/);
  assert.match(en.login.hint, /first install output/i);
  assert.match(en.login.hint, /PIERWAVE_ADMIN_PASSWORD/);
  assert.match(en.login.hint, /--admin-password/);
  assert.doesNotMatch(en.login.hint, /printed in the server log/i);
});
