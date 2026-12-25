/**
 * 表单未保存确认依赖 `form.formState.isDirty`。用 `setValue` 手写受控输入
 * 时如果没带 `shouldDirty: true`，Esc / 关闭确认会误以为表单没改过。
 *
 * 这里锁定转发编辑弹窗的四个可编辑字段，以及其它弹窗里同样的手写
 * `setValue` 写法；同时确保自动默认值 / 重置骨架等程序化写入仍不把表单
 * 标脏（不能为了过确认而破坏默认值语义）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

/** 取一次事件处理里的 setValue 片段，断言它显式标脏。 */
function assertEditMarksDirty(source, field, file) {
  const needle = `form.setValue("${field}", event.target.value`;
  const start = source.indexOf(needle);
  assert.notEqual(start, -1, `${file}: missing onChange setValue for ${field}`);
  const slice = source.slice(start, start + 160);
  assert.match(
    slice,
    /shouldDirty:\s*true/,
    `${file}: editing ${field} must pass shouldDirty: true`,
  );
}

test("forward edit dialog marks every editable field dirty", () => {
  const source = read("components/forwards/ForwardFormDialog.tsx");
  for (const field of ["name", "listen_port", "target_host", "target_port"]) {
    assertEditMarksDirty(source, field, "ForwardFormDialog.tsx");
  }
  // 关闭 / Esc 走共享未保存确认，dirty 来源在 dialog 里。
  assert.match(source, /dirty: form\.formState\.isDirty/);
  assert.match(source, /useUnsavedChangesGuard\(\{/);
  // 程序化的协议回落仍然主动标脏（引擎切换导致协议失效时已有行为）。
  assert.match(source, /form\.setValue\("protocol", DEFAULT_PROTOCOL, \{[\s\S]{0,80}shouldDirty: true/);
});

test("other dialogs with hand-written setValue onChange also mark dirty", () => {
  const targets = [
    ["components/me/MyForwardFormDialog.tsx", ["target_host", "target_port"]],
    ["components/outbounds/RoutingRuleFormDialog.tsx", ["domain", "ip"]],
    ["components/outbounds/OutboundFormDialog.tsx", ["tag"]],
  ];
  for (const [file, fields] of targets) {
    const source = read(file);
    for (const field of fields) assertEditMarksDirty(source, field, file);
    assert.match(source, /dirty:.*form\.formState\.isDirty/);
  }

  // 节点弹窗的 SS 三件套 / SNI 走 helper 写回；helper 是用户输入，必须标脏。
  const node = read("components/nodes/NodeFormDialog.tsx");
  assert.match(
    node,
    /function updateSsField\([\s\S]{0,400}shouldDirty:\s*true/,
  );
  assert.match(
    node,
    /function updateSniField\([\s\S]{0,250}shouldDirty:\s*true/,
  );
  // 协议 / 传输 / 安全层切换与证书清空也都是用户编辑，必须标脏。
  for (const field of ["protocol", "transport", "security", "cert_id"]) {
    assert.match(
      node,
      new RegExp(`form\\.setValue\\("${field}", [\\s\\S]{0,80}?shouldDirty:\\s*true`),
      `NodeFormDialog: ${field}`,
    );
  }
});

test("programmatic defaults and resets stay non-dirty", () => {
  // 单服务器自动选中是默认值，不是用户编辑：不能标脏。
  const mine = read("components/me/MyForwardFormDialog.tsx");
  assert.match(
    mine,
    /form\.setValue\("server_id", servers\[0\]\.id, \{ shouldValidate: false \}\)/,
  );
  // 节点弹窗的重置骨架是程序化重置，不能把表单标脏（否则确认框误弹）。
  const node = read("components/nodes/NodeFormDialog.tsx");
  const resetStart = node.indexOf("function resetSkeleton()");
  const resetEnd = node.indexOf("\n  /** 手改 JSON", resetStart);
  assert.ok(resetStart >= 0 && resetEnd > resetStart);
  assert.doesNotMatch(node.slice(resetStart, resetEnd), /shouldDirty:\s*true/);
});
