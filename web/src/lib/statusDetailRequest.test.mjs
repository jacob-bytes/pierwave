import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  activePublicStatusTerminal,
  nextPublicStatusTerminal,
  publicStatusFailureKind,
  publicStatusTerminalKind,
  shouldLoadLegacyStatusList,
  shouldLoadStatusHealth,
  TERMINAL_DETAIL_RECHECK_MS,
} from "./statusDetailRequest.ts";
import { PUBLIC_STATUS_POLL_MS } from "./publicStatus.ts";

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

test("status health is only requested when both detail and legacy lack panel_name", () => {
  // 详情已带面板名：不请求 /health（旧实现会无条件再发一次）。
  assert.equal(
    shouldLoadStatusHealth({
      detailPanelName: "Pierwave",
      legacyPanelName: null,
    }),
    false,
  );
  // 旧列表兜底带了面板名：同样不请求。
  assert.equal(
    shouldLoadStatusHealth({
      detailPanelName: undefined,
      legacyPanelName: "旧面板",
    }),
    false,
  );
  // 只有空白不算有名字。
  assert.equal(
    shouldLoadStatusHealth({
      detailPanelName: "   ",
      legacyPanelName: " ",
      detailPending: false,
      legacyPending: false,
    }),
    true,
  );
  // 两处都缺、且不再首次加载：请求 health 兜底页头名称。
  assert.equal(shouldLoadStatusHealth({}), true);
  assert.equal(
    shouldLoadStatusHealth({ detailPending: false, legacyPending: false }),
    true,
  );
  // 首次加载期间先等详情 / 旧列表数据，避免数据马上到达时白打一次 health。
  assert.equal(
    shouldLoadStatusHealth({ detailPending: true, legacyPending: false }),
    false,
  );
  assert.equal(
    shouldLoadStatusHealth({ detailPending: false, legacyPending: true }),
    false,
  );
  // 即使仍在加载，只要手里的数据已经带 panel_name 也不请求。
  assert.equal(
    shouldLoadStatusHealth({
      detailPanelName: "Pierwave",
      detailPending: true,
    }),
    false,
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

test("terminal 404 survives cache removal and clears only after a successful recheck", () => {
  // 1. 收到新后端明确的业务 404：进入终态。
  let state = nextPublicStatusTerminal(null, {
    type: "terminal",
    id: "s1",
    code: "public_status.not_found",
  });
  assert.deepEqual(state, { id: "s1", kind: "not_found" });
  assert.equal(activePublicStatusTerminal(state, "s1"), "not_found");

  // 2. 判定终态后缓存被 removeQueries 清掉：query.error 消失，isError 回到
  //    false。终态必须还在，页面按 terminal 渲染面板而不是 loading。
  state = nextPublicStatusTerminal(state, { type: "success", id: "not-s1" });
  assert.equal(activePublicStatusTerminal(state, "s1"), "not_found");
  assert.equal(
    publicStatusFailureKind({
      isError: false,
      hasData: false,
      terminal: activePublicStatusTerminal(state, "s1"),
    }),
    "not_found",
  );
  assert.equal(
    shouldLoadLegacyStatusList({
      isError: false,
      hasData: false,
      terminal: activePublicStatusTerminal(state, "s1"),
    }),
    false,
  );

  // 3. 定时 / 可见性复查仍返回 404：终态保持不变。
  state = nextPublicStatusTerminal(state, {
    type: "terminal",
    id: "s1",
    code: "public_status.not_found",
  });
  assert.equal(activePublicStatusTerminal(state, "s1"), "not_found");

  // 4. 复查成功：清终态，恢复轮询；下一次 404 才能重新进入终态。
  state = nextPublicStatusTerminal(state, { type: "success", id: "s1" });
  assert.equal(state, null);
  assert.equal(
    publicStatusFailureKind({
      isError: false,
      hasData: false,
      terminal: activePublicStatusTerminal(state, "s1"),
    }),
    null,
  );
  assert.equal(
    publicStatusFailureKind({
      isError: false,
      hasData: true,
      terminal: activePublicStatusTerminal(state, "s1"),
    }),
    null,
  );
});

test("terminal disabled maps to the disabled panel and is scoped by id", () => {
  let state = nextPublicStatusTerminal(null, {
    type: "terminal",
    id: "s1",
    code: "public_status.disabled",
  });
  assert.equal(activePublicStatusTerminal(state, "s1"), "disabled");
  assert.equal(publicStatusFailureKind({ isError: false, hasData: true, terminal: "disabled" }), "disabled");

  // 换 id：旧终态立即失效，新 id 的首屏是 loading，不能套用「未找到」。
  assert.equal(activePublicStatusTerminal(state, "s2"), null);
  state = nextPublicStatusTerminal(state, { type: "reset" });
  assert.equal(state, null);

  // 不同 id 的成功事件不能清掉当前 id 的终态。
  state = { id: "s2", kind: "not_found" };
  assert.deepEqual(
    nextPublicStatusTerminal(state, { type: "success", id: "s1" }),
    state,
  );
});

test("legacy 404 without a business code never becomes a terminal and keeps list fallback", () => {
  for (const code of [undefined, null, "not_found", "http_404", "http_500"]) {
    const state = nextPublicStatusTerminal(null, {
      type: "terminal",
      id: "s1",
      code,
    });
    assert.equal(state, null, `code=${String(code)} 不能判成业务终态`);
    assert.equal(publicStatusTerminalKind(code), null);
    assert.equal(
      publicStatusFailureKind({ isError: true, hasData: false, code }),
      "unsupported",
    );
    assert.equal(
      shouldLoadLegacyStatusList({
        isError: true,
        hasData: false,
        code,
        terminal: activePublicStatusTerminal(state, "s1"),
      }),
      true,
      `旧后端 404（code=${String(code)}）必须继续打开列表兜底`,
    );
  }
});

test("terminal recheck is <=25s so a re-published server resumes polling in time", () => {
  // 正常轮询仍是 20 秒；terminal 期间按 ≤25 秒的上限自动复查。
  assert.equal(PUBLIC_STATUS_POLL_MS, 20_000);
  assert.ok(TERMINAL_DETAIL_RECHECK_MS > 0);
  assert.ok(
    TERMINAL_DETAIL_RECHECK_MS <= 25_000,
    `terminal 复查间隔 ${TERMINAL_DETAIL_RECHECK_MS}ms 超过已验收的 25 秒上限`,
  );
  // 复查成功后 normal polling 在 20 秒内再次请求（≤25s）。
  assert.ok(PUBLIC_STATUS_POLL_MS <= 25_000);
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
  // health 仍无条件调用 hook，但只有两处数据都缺 panel_name 时才真正请求。
  assert.match(page, /useHealth\(\{\s*enabled: shouldLoadStatusHealth\(/);
  assert.match(page, /detailPanelName: detailData\?\.panel_name/);
  assert.match(page, /legacyPanelName: legacyData\?\.panel_name/);
  assert.match(queries, /export function useHealth\(options: \{ enabled\?: boolean \} = \{\}\)/);
  assert.match(queries, /enabled: options\.enabled \?\? true/);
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
  // 终态独立于 query.error：状态机 / 独立 state / 返回值都要接上。
  assert.match(queries, /useState<PublicStatusTerminalState \| null>\(null\)/);
  assert.match(queries, /nextPublicStatusTerminal\(/);
  assert.match(queries, /activePublicStatusTerminal\(/);
  assert.match(queries, /publicStatusTerminalKind\(/);
  assert.match(
    queries,
    /const terminal = activePublicStatusTerminal\(terminalState, id\)/,
  );
  assert.match(
    queries,
    /return \{\s*query,\s*terminal,\s*\}/,
  );
  // 终态复查遇到无业务 code 的 404 仍会继续自动复查；旧后端无终态才停。
  assert.match(
    queries,
    /if \(terminal\) return TERMINAL_DETAIL_RECHECK_MS;\s*return false;/,
  );
  assert.doesNotMatch(queries, /function isTerminalPublicDetailError/);
  // 页面必须读终态并传给判定；否则缓存清掉后仍按 isError=false 显示骨架。
  assert.match(page, /terminal: detailTerminal/);
  assert.match(page, /\{ query: detail, terminal: detailTerminal \}/);
  // terminal 期间仍允许切回页签立即 refetch（不能因 stopped 关掉监听）。
  assert.match(queries, /useRefetchWhenVisible\(query\.refetch, Boolean\(id\)\)/);
  assert.match(
    page,
    /detailFailure === null && detail\.data\?\.server\?\.id === id/,
  );
});
