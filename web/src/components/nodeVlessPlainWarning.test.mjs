/**
 * 节点表单的「VLESS 明文 + 公网 IP」警告：
 * - 纯判定逻辑见 lib/vlessPlainWarning.test.mjs；
 * - 这里锁定弹窗真的把服务器地址喂给判定函数，并在显眼位置渲染非阻断警告；
 * - 中英两套文案成对存在，且都提到 Xray 26 与 TLS / REALITY / 域名。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const DIALOG = read("./nodes/NodeFormDialog.tsx");

test("node form computes the VLESS plaintext warning from protocol, security and server address", () => {
  assert.match(
    DIALOG,
    /import \{ shouldWarnVlessPlain \} from "@\/lib\/vlessPlainWarning"/,
  );
  assert.match(
    DIALOG,
    /const vlessPlainWarning = shouldWarnVlessPlain\(\{[\s\S]{0,160}protocol,[\s\S]{0,80}security,[\s\S]{0,120}serverAddress: server\?\.address/,
  );
});

test("node form shows the warning as a prominent warning Alert with tokens", () => {
  assert.match(DIALOG, /import \{ Alert, AlertDescription, AlertTitle \} from "@\/components\/ui\/alert"/);
  assert.match(DIALOG, /TriangleAlertIcon/);
  // 警告放在表单顶部（两栏网格之前），打开弹窗即可看到。
  const warningAt = DIALOG.indexOf('data-slot="vless-plain-warning"');
  const gridAt = DIALOG.indexOf('className="grid gap-5 md:grid-cols');
  assert.ok(warningAt > 0 && gridAt > warningAt, "warning must render above the form grid");
  const warningBlock = DIALOG.slice(warningAt - 120, warningAt + 900);
  assert.match(warningBlock, /<Alert/);
  assert.match(warningBlock, /border-warning\/40 bg-warning\/10 text-warning/);
  assert.match(warningBlock, /<AlertTitle/);
  assert.match(warningBlock, /<AlertDescription/);
  assert.match(warningBlock, /nodes\.form\.vlessPlainTitle/);
  assert.match(warningBlock, /nodes\.form\.vlessPlainBody/);
  assert.match(warningBlock, /address: server\?\.address \?\? ""/);
  // 只渲染警告：不新增错误、不参与禁用保存按钮。
  assert.doesNotMatch(warningBlock, /setError|disabled=/);
});

test("VLESS plaintext warning never blocks saving", () => {
  const submitAt = DIALOG.indexOf('form="node-form"');
  assert.ok(submitAt > 0);
  const submitBlock = DIALOG.slice(submitAt, submitAt + 420);
  assert.match(submitBlock, /disabled=\{/);
  assert.doesNotMatch(submitBlock, /vlessPlain|vlessPlainWarning/);
  // 提交逻辑不因该警告提前返回。
  assert.doesNotMatch(DIALOG, /if \(vlessPlainWarning\)[\s\S]{0,80}return/);
});

test("VLESS plaintext warning copy exists in both locales and is actionable", () => {
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    const title = dict.nodes.form.vlessPlainTitle;
    const body = dict.nodes.form.vlessPlainBody;
    assert.equal(typeof title, "string", `${name} missing vlessPlainTitle`);
    assert.equal(typeof body, "string", `${name} missing vlessPlainBody`);
    assert.ok(title.trim().length > 0 && body.trim().length > 0);
    assert.match(title, /Xray 26/, `${name} title should name Xray 26`);
    assert.match(body, /Xray 26/, `${name} body should name Xray 26`);
    assert.match(body, /TLS/, `${name} body should suggest TLS`);
    assert.match(body, /REALITY/, `${name} body should suggest REALITY`);
    assert.match(body, /\{address\}/, `${name} body should name the server address`);
  }
  assert.match(zh.nodes.form.vlessPlainBody, /域名/);
  assert.match(en.nodes.form.vlessPlainBody, /domain/i);
  // 警告是「会被拒绝」，不是模棱两可的提示。
  assert.match(zh.nodes.form.vlessPlainTitle, /拒绝/);
  assert.match(en.nodes.form.vlessPlainTitle, /reject/i);
});
