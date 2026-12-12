import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 用户列表达到 200 条时必须显式提示，不能静默截断。
 *
 * 后端 `GET /api/v1/users` 只有 limit，没有分页 / total；前端按常量请求
 * 200 条，并在返回条数达到上限时展示「仅显示前 200 个用户」+ 原因。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const USERS = read("../pages/Users.tsx");
const API = read("../lib/api.ts");
const ZH = read("../i18n/zh-CN.ts");
const EN = read("../i18n/en.ts");

test("the users page shows a truncation notice tied to the request limit", () => {
  assert.match(USERS, /isUserListTruncated\(items, USERS_PAGE_LIMIT\)/);
  assert.match(USERS, /data-slot="users-list-truncated"/);
  assert.match(USERS, /data-limit=\{USERS_PAGE_LIMIT\}/);
  assert.match(USERS, /role="status"/);
  assert.match(USERS, /t\("users\.truncated\.title", \{ limit: USERS_PAGE_LIMIT \}\)/);
  assert.match(USERS, /t\("users\.truncated\.desc"\)/);
  // 错误态不叠加截断提示。
  assert.match(USERS, /!showError &&\s*isUserListTruncated/);
});

test("the API requests the shared limit instead of a second literal 200", () => {
  assert.match(API, /import \{ USERS_PAGE_LIMIT \} from "@\/lib\/usersList"/);
  assert.match(API, /limit: String\(USERS_PAGE_LIMIT\)/);
});

test("both dictionaries explain the truncation, in Chinese and English", () => {
  assert.match(ZH, /title: "仅显示前 \{limit\} 个用户"/);
  assert.match(
    ZH,
    /desc: "服务端暂不支持用户列表分页；更多用户请用搜索缩小范围。"/,
  );
  assert.match(EN, /title: "Showing the first \{limit\} users only"/);
  assert.match(EN, /desc: "The server does not support user pagination yet/);
});
