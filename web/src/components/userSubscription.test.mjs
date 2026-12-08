/**
 * 订阅并入用户页的源码级回归守卫。
 *
 * 运行时能力（复制 / 二维码 / 格式 / 模板 / 无套餐不生成链接 / 创建+绑定顺序 /
 * 绑定失败提示）由 `web/scripts/shots-users-subscription.mjs` 在 headless
 * 浏览器里断言；这里守住文件结构与「不要退回全站列表」的契约。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

test("用户页每行都有订阅入口，并挂载按用户查询的抽屉", () => {
  const users = read("pages/Users.tsx");
  assert.ok(users.includes('t("users.actions.subscription")'));
  assert.ok(users.includes("setSubscriptionUser(user)"));
  assert.ok(users.includes("<UserSubscriptionSheet"));
  assert.ok(users.includes('t("users.columns.subscription")'));
  assert.ok(users.includes("SubscriptionStatusBadge"));
  assert.ok(
    users.includes('t("users.subscriptionStatus.on")') &&
      users.includes('t("users.subscriptionStatus.off")'),
    "列表状态需要同时覆盖「已开通 / 未绑定」",
  );
});

test("订阅抽屉按用户筛选，不渲染全站列表", () => {
  const sheet = read("components/users/UserSubscriptionSheet.tsx");
  assert.ok(
    sheet.includes("useSubscriptions(user.username.trim()"),
    "抽屉必须按用户名查询",
  );
  assert.ok(
    sheet.includes(".find((item) => item.id === user.id)"),
    "只取当前用户这一行",
  );
  assert.ok(sheet.includes("enabled: open && hasPackage"));
  // 抽屉能力与旧订阅页一致。
  assert.ok(sheet.includes("buildSubscriptionUrl"));
  assert.ok(sheet.includes("SUBSCRIPTION_FORMATS"));
  assert.ok(sheet.includes("copyText"));
  assert.ok(sheet.includes("<SubscriptionQrDialog"));
  assert.ok(sheet.includes("<RuleTemplateSelect"));
});

test("无套餐在渲染订阅内容之前短路，不产生链接/复制/二维码", () => {
  const sheet = read("components/users/UserSubscriptionSheet.tsx");
  const guard = sheet.indexOf("if (!hasPackage)");
  const content = sheet.indexOf('data-slot="user-subscription-content"');
  assert.ok(guard >= 0 && content >= 0 && guard < content);
  assert.ok(sheet.includes('t("users.subscriptionSheet.noPackage")'));
  // 可点击地址由 url 派生；无套餐分支在它之前返回。
  assert.ok(sheet.includes("href={url}"));
});

test("侧栏不再有订阅入口，/subscriptions 重定向到 /users", () => {
  const shell = read("components/AppShell.tsx");
  assert.ok(!shell.includes('"/subscriptions"'));
  assert.ok(!shell.includes("nav.subscriptions"));

  const app = read("App.tsx");
  assert.ok(!app.includes("pages/Subscriptions"));
  assert.match(
    app,
    /path="subscriptions"[\s\S]{0,120}<Navigate to="\/users" replace \/>/,
  );
});

test("创建用户表单可选套餐，并按「创建 → 绑定」编排失败提示", () => {
  const form = read("components/users/UserFormDialog.tsx");
  assert.ok(form.includes('name="package_id"'));
  assert.ok(form.includes('t("users.form.noPackages")'));
  assert.ok(form.includes("createUserWithOptionalPackage"));
  assert.ok(form.includes("useBindUserPackageForCreate"));
  assert.ok(form.includes("UserCreatedBindFailedError"));
  assert.ok(form.includes('t("users.form.createdButBindFailedTitle")'));
  assert.ok(form.includes('t("users.form.bindingPackage")'));

  const schema = read("lib/schemas.ts");
  assert.ok(
    /role: z\.enum\(\["admin", "user"\]\),[\s\S]{0,120}package_id: z\.string\(\)/.test(
      schema,
    ),
    "表单 schema 要接受可选套餐 id",
  );
});
