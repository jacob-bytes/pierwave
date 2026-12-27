/**
 * 公开详情页的请求降级判定（纯函数）。
 *
 * 新后端的单机详情接口已经包含服务器行、24h 序列与资源趋势；详情页不应再为
 * 了页头字段去拉整份 `/api/v1/public/status` 列表快照。只有旧后端（没有
 * `/public/status/:id` 这条路由）才需要回落到列表。
 *
 * 新后端明确的 404 语义不能触发回落：
 * - `public_status.disabled`：管理员关闭了公开状态页；
 * - `public_status.not_found`：服务器不存在或被白名单隐藏。
 * 这两种情况下列表也帮不上忙，而且会多拉一次完整快照。
 */
export type PublicStatusFailureKind =
  | "disabled"
  | "not_found"
  | "unsupported"
  | null;

/** 业务 404 的两种终态（总开关关闭 / 服务器被隐藏）。 */
export type PublicStatusTerminalKind = "disabled" | "not_found";

/**
 * 已确认的终态及其归属的详情 id。
 *
 * 终态必须独立于 `query.error` 存活：判定为终态后查询缓存会被
 * `removeQueries` 清掉，错误对象随之消失，只依赖 `query.isError` 会让页面
 * 退回 loading 骨架直到下一次复查。带 id 保存后，换 id 时旧终态自动失效，
 * 不会把上一台的「未找到」套到新页面上。
 */
export interface PublicStatusTerminalState {
  id: string;
  kind: PublicStatusTerminalKind;
}

/**
 * 终态后自动复查间隔。
 *
 * 必须 ≤ 25_000：重新公开 / 恢复可见后，详情页最迟在这个间隔内再次请求并
 * 恢复 20 秒轮询；60 秒慢速复查会让恢复上限超过已验收的「再公开后 25 秒内
 * 恢复轮询」。终态期间页面继续显示终态面板，复查请求本身不会闪 loading。
 */
export const TERMINAL_DETAIL_RECHECK_MS = 15_000;

/** 把业务 404 错误码映射成终态；其它 code（旧后端 / 网关）返回 null。 */
export function publicStatusTerminalKind(
  code?: string | null,
): PublicStatusTerminalKind | null {
  if (code === "public_status.disabled") return "disabled";
  if (code === "public_status.not_found") return "not_found";
  return null;
}

/** 终态状态机的事件。`reset` 用于换 id，`success` 只清同一 id 的终态。 */
export type PublicStatusTerminalEvent =
  | { type: "terminal"; id: string; code?: string | null }
  | { type: "success"; id: string }
  | { type: "reset" };

/**
 * 终态状态机（纯函数，便于 node:test 覆盖完整转换）。
 *
 * - terminal：新后端明确业务 404 → 记录终态；
 * - success：复查成功 → 清除同一 id 的终态并恢复轮询；
 * - reset：换 id → 清空。
 *
 * 旧后端没有业务 code 的 404 不产生终态（返回原 state），仍由列表兜底。
 */
export function nextPublicStatusTerminal(
  current: PublicStatusTerminalState | null,
  event: PublicStatusTerminalEvent,
): PublicStatusTerminalState | null {
  switch (event.type) {
    case "reset":
      return null;
    case "terminal": {
      const kind = publicStatusTerminalKind(event.code);
      // 旧后端 / 网关的 404 不是终态：列表兜底仍要打开，不能误判成隐藏。
      if (!kind) return current;
      return { id: event.id, kind };
    }
    case "success":
      return current?.id === event.id ? null : current;
  }
}

/** 只承认属于当前 id 的终态：换 id 后旧终态不会套到新页面上。 */
export function activePublicStatusTerminal(
  state: PublicStatusTerminalState | null,
  id: string,
): PublicStatusTerminalKind | null {
  return state && state.id === id ? state.kind : null;
}

export interface PublicStatusFailureInput {
  isError: boolean;
  hasData: boolean;
  code?: string | null;
  /**
   * 已持久化的业务终态。缓存被 removeQueries 清掉后 `isError` 会回到
   * false，页面必须继续靠它渲染「未找到 / 未公开」面板，而不是 loading。
   */
  terminal?: PublicStatusTerminalKind | null;
}

export function publicStatusFailureKind(
  input: PublicStatusFailureInput,
): PublicStatusFailureKind {
  // 缓存可能已被删掉、query.error 可能已消失；独立保存的终态必须优先，
  // 否则收到 404 后会一直停在 loading。
  if (input.terminal) return input.terminal;
  if (!input.isError) return null;
  // 明确的「隐藏 / 关闭」优先于缓存：旧数据还留在 React Query 里也不能
  // 继续展示一台已从公开状态页移除的服务器（可见性变 false 立即不可用）。
  const terminal = publicStatusTerminalKind(input.code);
  if (terminal) return terminal;
  if (input.hasData) return null;
  // 没有 code（旧后端 / 网关 404 / HTML 响应解析失败）或其它错误：列表兜底。
  return "unsupported";
}

/**
 * 是否打开列表查询作为旧后端兜底：
 * 详情接口失败、手里没有可展示的数据、且失败不是新后端明确的关闭 / 不存在。
 */
export function shouldLoadLegacyStatusList(
  input: PublicStatusFailureInput,
): boolean {
  return publicStatusFailureKind(input) === "unsupported";
}

export interface StatusHealthGateInput {
  /** 详情接口可选的页头字段；新后端会直接带上来。 */
  detailPanelName?: string | null;
  /** 旧后端列表兜底响应里的页头字段。 */
  legacyPanelName?: string | null;
  /** 详情（或旧列表兜底）还在首次加载：先等数据，避免多发一次 health。 */
  detailPending?: boolean;
  legacyPending?: boolean;
}

/**
 * 公开详情页是否需要请求 `/api/health` 取面板名。
 *
 * 详情或旧列表数据已经带 `panel_name` 时不再发多余的 health 请求；只有两处
 * 都缺失、且相关查询已经不是首次加载时才启用（加载完成后若仍缺失，错误态
 * 也需要 health 兜底页头名称）。
 */
export function shouldLoadStatusHealth(
  input: StatusHealthGateInput,
): boolean {
  const detailName =
    typeof input.detailPanelName === "string"
      ? input.detailPanelName.trim()
      : "";
  const legacyName =
    typeof input.legacyPanelName === "string"
      ? input.legacyPanelName.trim()
      : "";
  if (detailName.length > 0 || legacyName.length > 0) return false;
  return !(input.detailPending || input.legacyPending);
}
