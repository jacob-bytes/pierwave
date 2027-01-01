/**
 * 公开详情 `/status/:id` 的滚动复位：
 * - 只有详情路径才复位；列表 `/status` 与管理端路径都不碰；
 * - 复位的是整页窗口（公开区滚动 window），不是管理端的 `#main-content`。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { shouldResetPublicDetailScroll } from "./publicScroll.ts";

function read(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const APP = read("../App.tsx");

test("shouldResetPublicDetailScroll: 只对 /status/:id 详情路径返回 true", () => {
  for (const pathname of [
    "/status/srv-hk",
    "/status/srv-hk/",
    "/status/srv%2Fhk",
    "/status/01JABCDEF",
  ]) {
    assert.equal(shouldResetPublicDetailScroll(pathname), true, pathname);
  }
  for (const pathname of [
    "/status",
    "/status/",
    "/status/srv-hk/nodes",
    "/statuses",
    "/servers",
    "/servers/srv-hk/nodes",
    "/",
    "/me",
    "/me/subscription",
    "/login",
  ]) {
    assert.equal(shouldResetPublicDetailScroll(pathname), false, pathname);
  }
});

test("App resets the window scroll on entering /status/:id, before paint", () => {
  assert.match(
    APP,
    /import \{ shouldResetPublicDetailScroll \} from "@\/lib\/publicScroll"/,
  );
  assert.match(APP, /import \{[^}]*useLayoutEffect[^}]*\} from "react"/);
  // 首帧绘制前复位，避免先闪一帧被卷走的详情页。
  assert.match(
    APP,
    /useLayoutEffect\(\(\) => \{\s*if \(shouldResetPublicDetailScroll\(pathname\)\) window\.scrollTo\(0, 0\);\s*\}, \[pathname\]\);/,
  );
  // 公开区滚动的是窗口；管理端 `#main-content` 滚动容器不在 App 里被改动。
  assert.doesNotMatch(
    APP,
    /documentElement|scrollTop|getElementById\(["']main-content["']\)/,
  );
});

test("StatusDetail does not add a second/conflicting scroll reset", () => {
  const detail = read("../pages/StatusDetail.tsx");
  assert.doesNotMatch(detail, /scrollTo\(|scrollTop\s*=|#main-content/);
});
