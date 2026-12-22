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

const QUERIES = read("lib/queries.ts");
const API = read("lib/api.ts");
const OUTBOUNDS = read("pages/Outbounds.tsx");

function hookBlock(name) {
  const start = QUERIES.indexOf(`export function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const next = QUERIES.indexOf("\nexport function ", start + 1);
  return QUERIES.slice(start, next === -1 ? undefined : next);
}

test("routing rule reorder calls the bulk endpoint once with all patches", () => {
  const apiStart = API.indexOf("routingRules: {");
  assert.notEqual(apiStart, -1);
  const apiEnd = API.indexOf("\n  certificates: {", apiStart);
  const routingRulesApi = API.slice(apiStart, apiEnd);

  assert.match(
    routingRulesApi,
    /reorder:\s*\([\s\S]*?\/api\/v1\/servers\/\$\{encodeURIComponent\(serverId\)\}\/routing-rules\/reorder/,
  );
  assert.match(routingRulesApi, /reorder:[\s\S]*?method: "PATCH"/);
  assert.match(routingRulesApi, /reorder:[\s\S]*?JSON\.stringify\(\{ items \}\)/);
});

test("useReorderRoutingRules sends one request and never PATCHes rule by rule", () => {
  const block = hookBlock("useReorderRoutingRules");
  assert.match(block, /api\.routingRules\.reorder\(serverId, patches\)/);
  assert.equal(
    (block.match(/api\.routingRules\.reorder\(/g) ?? []).length,
    1,
    "one bulk request per reorder",
  );
  assert.doesNotMatch(
    block,
    /api\.routingRules\.update\(/,
    "must not fall back to per-rule PATCH updates",
  );
  assert.doesNotMatch(block, /\bfor\s*\(/, "no serial request loop");
  assert.match(block, /trackApplyRequest\(\s*applyWatch/);
  // Empty patches is a no-op (no useless request / version bump).
  assert.match(block, /patches\.length === 0\)\s*return/);
});

test("optimistic order and rollback on error stay in place", () => {
  const block = hookBlock("useReorderRoutingRules");
  assert.match(block, /onMutate: async/);
  assert.match(block, /queryClient\.getQueryData<RoutingRule\[\]>\(queryKey\)/);
  assert.match(block, /setQueryData\(queryKey, \[\.\.\.ordered\]\.sort\(compareRoutingRules\)\)/);
  assert.match(block, /onError:[\s\S]*?queryClient\.setQueryData\(queryKey, context\.previous\)/);
  assert.match(block, /onSettled:[\s\S]*?invalidateQueries/);
});

test("the outbounds page still goes through the single reorder mutation", () => {
  assert.match(OUTBOUNDS, /const reorder = useReorderRoutingRules\(serverId\)/);
  const calls = OUTBOUNDS.match(/reorder\.mutate\(/g) ?? [];
  assert.equal(calls.length, 1, "one mutation call with the full patch list");
  assert.match(OUTBOUNDS, /\{ ordered, patches \}/);
  assert.doesNotMatch(OUTBOUNDS, /api\.routingRules\.update/);
});
