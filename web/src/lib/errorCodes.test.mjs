import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { setCurrentLocale } from "../i18n/locale.ts";
import { ApiError } from "./apiError.ts";
import { errorText } from "./errors.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CRATES = path.resolve(HERE, "../../../crates");

/** 后端稳定错误码的形状：小写字母 / 数字 / 下划线，点分命名空间。 */
const CODE_SHAPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;

/**
 * 会进入 HTTP 错误信封的 code 来源：
 * - `AppError::coded/forbidden/not_found/conflict/unauthorized/...` 的第一个参数；
 * - 领域层 `DomainError::new/with_params`（主控错误链会把它转成带 code 的 400）；
 * - `TemplateProblem::new`（主控原样转成 `AppError::coded`）；
 * - `TunnelDeriveError::new` / `BlockedReason { code: ... }`（链阻断原因，同一命名空间）；
 * - `master/src/error.rs` 里枚举臂固定的 code（401/403/404/429）；
 * - `BaseUrlError::code()` 的 match 臂；
 * - 全局 JSON 解析失败信封的 `request.invalid_json`。
 *
 * 不扫描 `audit::record` 的 action、配置文件名字符串：它们不是错误码。
 */
const DIRECT_PATTERNS = [
  /AppError::(?:coded|forbidden|not_found|conflict|unauthorized|service_unavailable|internal_coded|too_many_requests|bad_gateway)\s*\(\s*"([^"]+)"/g,
  /DomainError::(?:new|with_params)\s*\(\s*"([^"]+)"/g,
  /TemplateProblem::new\s*\(\s*"([^"]+)"/g,
  /TunnelDeriveError::new\s*\(\s*"([^"]+)"/g,
  /code:\s*"([^"]+)"\.to_string\(\)/g,
];

/**
 * 明确豁免的 code：只允许「不进入 HTTP 错误信封」或「纯测试夹具」。
 * 目前为空——下面扫描到的每个 code 都会作为响应体的 `code` 到达前端。
 */
const CODE_WHITELIST = new Set();

function rustFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return rustFiles(full);
    return entry.name.endsWith(".rs") ? [full] : [];
  });
}

function collectMatches(source, pattern) {
  return [...source.matchAll(pattern)]
    .map((match) => match[1])
    .filter((code) => CODE_SHAPE.test(code));
}

function collectCodes() {
  const codes = new Set();
  for (const file of rustFiles(CRATES)) {
    const source = readFileSync(file, "utf8");
    for (const pattern of DIRECT_PATTERNS) {
      for (const code of collectMatches(source, pattern)) codes.add(code);
    }
  }

  // 固定错误信封：`AppError::Unauthorized` 等枚举臂在 IntoResponse 里带 code。
  const errorSource = readFileSync(
    path.join(CRATES, "master/src/error.rs"),
    "utf8",
  );
  for (const code of collectMatches(errorSource, /Some\("([^"]+)"\)/g)) {
    codes.add(code);
  }
  for (const code of collectMatches(errorSource, /"code":\s*"([^"]+)"/g)) {
    codes.add(code);
  }

  // 对外地址校验：`BaseUrlError::code()` 的字符串会原样进入 AppError::coded。
  const publicUrlSource = readFileSync(
    path.join(CRATES, "master/src/routes/public_url.rs"),
    "utf8",
  );
  for (const code of collectMatches(publicUrlSource, /=>\s*"([^"]+)"/g)) {
    codes.add(code);
  }
  return codes;
}

function placeholders(text) {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

const BACKEND_CODES = collectCodes();

test("the scanner sees the real backend error-code surface", () => {
  // 防止正则或目录解析意外失效后这条用例变成空跑。
  assert.ok(
    BACKEND_CODES.size >= 300,
    `scanned only ${BACKEND_CODES.size} backend error codes`,
  );
  assert.ok(BACKEND_CODES.has("chain.entry_port_taken"));
  assert.ok(BACKEND_CODES.has("auth.unauthorized"));
  assert.ok(BACKEND_CODES.has("request.invalid_json"));
});

test("every backend error code has a zh-CN and en translation", () => {
  for (const code of [...BACKEND_CODES].sort()) {
    if (CODE_WHITELIST.has(code)) continue;
    assert.equal(
      typeof zh.errors[code],
      "string",
      `zh-CN is missing errors["${code}"]`,
    );
    assert.equal(
      typeof en.errors[code],
      "string",
      `en is missing errors["${code}"]`,
    );
    assert.ok(zh.errors[code].trim(), `zh-CN errors["${code}"] is empty`);
    assert.ok(en.errors[code].trim(), `en errors["${code}"] is empty`);
  }
});

test("zh-CN and en use the same placeholders for every backend code", () => {
  for (const code of [...BACKEND_CODES].sort()) {
    if (CODE_WHITELIST.has(code)) continue;
    assert.deepEqual(
      placeholders(zh.errors[code]),
      placeholders(en.errors[code]),
      `placeholder mismatch for errors["${code}"]`,
    );
  }
});

test("whitelist entries are real scanned codes", () => {
  for (const code of CODE_WHITELIST) {
    assert.ok(BACKEND_CODES.has(code), `stale whitelist entry: ${code}`);
  }
});

function withLocale(locale, fn) {
  setCurrentLocale(locale);
  try {
    fn();
  } finally {
    setCurrentLocale("zh-CN");
  }
}

test("a newly added code translates with backend params", () => {
  withLocale("en", () => {
    assert.equal(
      errorText(
        new ApiError(
          "公开实时速率连接数已达上限",
          503,
          "public_ws.too_many_connections",
          { max: 128 },
        ),
        "fallback",
      ),
      "Too many public realtime rate connections (limit 128); please try again later",
    );
  });
});

test("the unprefixed metrics_hidden code is translated too", () => {
  withLocale("en", () => {
    assert.equal(
      errorText(
        new ApiError("公开资源趋势已关闭", 403, "metrics_hidden"),
        "fallback",
      ),
      "Public server metrics are hidden",
    );
  });
});
