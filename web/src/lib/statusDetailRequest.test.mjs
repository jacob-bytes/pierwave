import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  publicStatusFailureKind,
  shouldLoadLegacyStatusList,
} from "./statusDetailRequest.ts";

test("legacy list is only requested when the detail endpoint is unavailable", () => {
  // 旧后端没有 /public/status/:id：404 没有新后端的业务 code（或解析失败）。
  assert.equal(
    shouldLoadLegacyStatusList({ isError: true, hasData: false }),
    true,
  );
  assert.equal(
    shouldLoadLegacyStatusList({
      isError: true,
      hasData: false,
      code: "not_found",
    }),
    true,
  );
  assert.equal(
    shouldLoadLegacyStatusList({
      isError: true,
      hasData: false,
      code: "http_404",
    }),
    true,
  );
});

test("disabled, hidden and previously-loaded detail never refetch the list", () => {
  assert.equal(
    publicStatusFailureKind({
      isError: true,
      hasData: false,
      code: "public_status.disabled",
    }),
    "disabled",
  );
  assert.equal(
    publicStatusFailureKind({
      isError: true,
      hasData: false,
      code: "public_status.not_found",
    }),
    "not_found",
  );
  for (const code of ["public_status.disabled", "public_status.not_found", undefined]) {
    assert.equal(
      shouldLoadLegacyStatusList({ isError: true, hasData: true, code }),
      false,
      `已有详情数据时不能因为一次刷新失败去拉列表（code=${code}）`,
    );
  }
});

test("successful detail and pending detail do not open the list query", () => {
  for (const input of [
    { isError: false, hasData: true },
    { isError: false, hasData: false },
  ]) {
    assert.equal(publicStatusFailureKind(input), null);
    assert.equal(shouldLoadLegacyStatusList(input), false);
  }
});

test("hidden / disabled failures win over cached detail data", () => {
  for (const [code, kind] of [
    ["public_status.disabled", "disabled"],
    ["public_status.not_found", "not_found"],
  ]) {
    assert.equal(
      publicStatusFailureKind({ isError: true, hasData: true, code }),
      kind,
      `缓存里还有详情时也必须判为 ${kind}`,
    );
    assert.equal(
      shouldLoadLegacyStatusList({ isError: true, hasData: true, code }),
      false,
    );
  }
  // 临时网络错误不能把手里还能用的旧详情打掉。
  assert.equal(
    publicStatusFailureKind({
      isError: true,
      hasData: true,
      code: "http_500",
    }),
    null,
  );
});

test("the detail page reads the single-server endpoint and gates the list", () => {
  const page = readFileSync(
    new URL("../pages/StatusDetail.tsx", import.meta.url),
    "utf8",
  );
  const queries = readFileSync(
    new URL("./queries.ts", import.meta.url),
    "utf8",
  );
  const api = readFileSync(new URL("./api.ts", import.meta.url), "utf8");
  // 详情接口是主查询；列表查询必须被 legacy fallback 开关关着。
  assert.match(page, /usePublicStatusDetail\(id\)/);
  assert.match(page, /shouldLoadLegacyStatusList\(/);
  assert.match(page, /usePublicStatus\(\{\s*enabled:/);
  // 页头不再从列表快照取 panel_name；改用详情可选字段 / health 兜底。
  assert.match(page, /useHealth\(\)/);
  assert.match(api, /panel_name\?: string/);
  // 查询层必须真正尊重 enabled；否则 hook 仍会发请求。
  assert.match(queries, /export function usePublicStatus\(options: \{ enabled\?: boolean \} = \{\}\)/);
  assert.match(queries, /enabled,/);
  // 可见性变 false：停止查询、清掉详情缓存，页面不再展示旧数据。
  assert.match(queries, /const \[stopped, setStopped\] = useState\(false\)/);
  assert.match(queries, /enabled: Boolean\(id\) && !stopped/);
  assert.match(queries, /queryClient\.removeQueries\(/);
  assert.doesNotMatch(queries, /setQueryData\(queryKeys\.publicStatusDetail\(id\), undefined\)/);
  assert.match(queries, /TERMINAL_DETAIL_RECHECK_MS/);
  assert.match(queries, /function isTerminalPublicDetailError/);
  assert.match(
    page,
    /detailFailure === null && detail\.data\?\.server\?\.id === id/,
  );
});
