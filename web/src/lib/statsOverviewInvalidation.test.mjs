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

const queries = read("lib/queries.ts");
const main = read("main.tsx");

function hookBlock(name) {
  const start = queries.indexOf(`export function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const next = queries.indexOf("\nexport function ", start + 1);
  return queries.slice(start, next === -1 ? undefined : next);
}

test("statsOverview invalidation helper uses the canonical query key", () => {
  const block = hookBlock("invalidateStatsOverview");
  assert.match(block, /invalidateQueries\(\{ queryKey: queryKeys\.statsOverview \}\)/);
});

test("every successful mutation invalidates statsOverview through the global cache", () => {
  const cacheStart = main.indexOf("mutationCache: new MutationCache({");
  assert.notEqual(cacheStart, -1);
  const cacheEnd = main.indexOf("}),", cacheStart);
  const cache = main.slice(cacheStart, cacheEnd);
  assert.match(cache, /onSuccess:\s*\(\)\s*=>\s*\{/);
  assert.match(cache, /invalidateStatsOverview\(queryClient\)/);
  assert.match(main, /invalidateStatsOverview,\s*isUnauthorized/);
});

test("apply and routing-rule reorder explicitly invalidate statsOverview", () => {
  assert.match(
    hookBlock("useApplyServer"),
    /invalidateStatsOverview\(queryClient\)/,
  );
  assert.match(
    hookBlock("useReorderRoutingRules"),
    /invalidat\w*StatsOverview\(queryClient\)|invalidateQueries\(\{\s*queryKey: queryKeys\.statsOverview\s*\}\)/,
  );
});
