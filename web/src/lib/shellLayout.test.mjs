import assert from "node:assert/strict";
import test from "node:test";
import {
  ME_CONTENT_MAX_WIDTH,
  SIDEBAR_STORAGE_KEY,
  isMePath,
  parseSidebarPreference,
  resolveSidebarCollapsed,
} from "./shellLayout.ts";

test("isMePath matches /me and its children only", () => {
  assert.equal(isMePath("/me"), true);
  assert.equal(isMePath("/me/"), true);
  assert.equal(isMePath("/me/subscription"), true);
  assert.equal(isMePath("/me/packages"), true);
  assert.equal(isMePath("/"), false);
  assert.equal(isMePath("/me2"), false);
  assert.equal(isMePath("/servers"), false);
  assert.equal(isMePath(""), false);
  assert.equal(isMePath(null), false);
});

test("content max width stays 1200px", () => {
  assert.equal(ME_CONTENT_MAX_WIDTH, 1200);
});

test("sidebar preference only accepts the two persisted values", () => {
  assert.equal(parseSidebarPreference("collapsed"), "collapsed");
  assert.equal(parseSidebarPreference("expanded"), "expanded");
  assert.equal(parseSidebarPreference(null), null);
  assert.equal(parseSidebarPreference(undefined), null);
  assert.equal(parseSidebarPreference(""), null);
  assert.equal(parseSidebarPreference("Collapsed"), null);
  assert.equal(parseSidebarPreference("1"), null);
});

test("non-admin users default to the collapsed sidebar on /me/*", () => {
  assert.equal(
    resolveSidebarCollapsed({ role: "user", pathname: "/me", stored: null }),
    true,
  );
  assert.equal(
    resolveSidebarCollapsed({
      role: "user",
      pathname: "/me/subscription",
      stored: null,
    }),
    true,
  );
  // 非用户端（理论上普通用户不会停留，但规则要明确）不强行折叠。
  assert.equal(
    resolveSidebarCollapsed({ role: "user", pathname: "/login", stored: null }),
    false,
  );
});

test("admin behaviour is unchanged: expanded unless persisted otherwise", () => {
  assert.equal(
    resolveSidebarCollapsed({ role: "admin", pathname: "/me", stored: null }),
    false,
  );
  assert.equal(
    resolveSidebarCollapsed({ role: "admin", pathname: "/", stored: null }),
    false,
  );
  assert.equal(
    resolveSidebarCollapsed({
      role: "admin",
      pathname: "/",
      stored: "collapsed",
    }),
    true,
  );
});

test("a manual choice always wins over the role / path default", () => {
  // 普通用户手动展开：下次进入 /me 仍展开。
  assert.equal(
    resolveSidebarCollapsed({
      role: "user",
      pathname: "/me",
      stored: "expanded",
    }),
    false,
  );
  // 管理员手动折叠：下次仍折叠。
  assert.equal(
    resolveSidebarCollapsed({
      role: "admin",
      pathname: "/",
      stored: "collapsed",
    }),
    true,
  );
  // 脏值不当作偏好，回到默认。
  assert.equal(
    resolveSidebarCollapsed({
      role: "user",
      pathname: "/me",
      stored: "yes",
    }),
    true,
  );
});

test("sidebar storage key stays stable", () => {
  assert.equal(SIDEBAR_STORAGE_KEY, "pierwave.sidebar");
});
