import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSubscriptionUrl,
  effectiveRuleTemplateName,
} from "./subscriptionUrl.ts";

function subscription(overrides = {}) {
  return {
    id: "u-1",
    username: "kenji",
    short_code: "d3adbeef01",
    subscription_url: "https://panel.example.com/api/v1/sub/d3adbeef01",
    used_bytes: 0,
    quota_bytes: null,
    package_count: 1,
    packages: [],
    rule_template_id: null,
    rule_template_name: null,
    ...overrides,
  };
}

function template(overrides = {}) {
  return {
    id: "rule-1",
    name: "Streaming",
    description: "",
    rules: [],
    is_default: false,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  };
}

test("default format keeps the URL clean", () => {
  assert.equal(
    buildSubscriptionUrl(subscription(), null, "clash"),
    "https://panel.example.com/api/v1/sub/d3adbeef01",
  );
});

test("non-default format adds target but keeps rule first", () => {
  assert.equal(
    buildSubscriptionUrl(subscription(), template(), "mihomo"),
    "https://panel.example.com/api/v1/sub/d3adbeef01?rule=rule-1&target=mihomo",
  );
});

test("default rule template never emits a rule parameter", () => {
  assert.equal(
    buildSubscriptionUrl(
      subscription(),
      template({ is_default: true }),
      "clash",
    ),
    "https://panel.example.com/api/v1/sub/d3adbeef01",
  );
});

test("old backend without subscription_url falls back to the current origin", () => {
  const original = globalThis.window;
  globalThis.window = { location: { origin: "https://fallback.test" } };
  try {
    assert.equal(
      buildSubscriptionUrl(
        subscription({ subscription_url: null, short_code: "a b" }),
        null,
        "clash",
      ),
      "https://fallback.test/api/v1/sub/a%20b",
    );
  } finally {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  }
});

test("effective rule template trims whitespace and treats null as empty", () => {
  assert.equal(
    effectiveRuleTemplateName(subscription({ rule_template_name: "  Stream  " })),
    "Stream",
  );
  assert.equal(effectiveRuleTemplateName(subscription()), "");
});
