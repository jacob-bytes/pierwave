/**
 * 壳层（AppShell）的布局规则：用户端内容限宽与侧栏默认折叠。
 *
 * 这些判断必须能从 node:test 里单独验证，不依赖 React / DOM：
 * - `/me/*` 是普通用户的自助区，内容区限宽 1200px 并居中；
 * - 普通用户第一次进入 `/me/*` 时侧栏默认收成图标栏，管理员保持原状；
 * - 用户手动展开 / 折叠后写 localStorage，下次按用户选择，不再套默认值。
 */

/** 内容区最大宽度（与 AppShell 的 `max-w-[1200px]` 保持一致）。 */
export const ME_CONTENT_MAX_WIDTH = 1200;

/** localStorage 里侧栏偏好的取值；缺省表示用户还没手动选过。 */
export type SidebarPreference = "collapsed" | "expanded";

/** 侧栏偏好的存储键。 */
export const SIDEBAR_STORAGE_KEY = "pierwave.sidebar";

/** `/me` 与 `/me/...` 都是用户端；`/me2` 不算。 */
export function isMePath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === "/me" || pathname.startsWith("/me/");
}

/** 去掉末尾斜杠，用于路由表匹配（`/servers/` 与 `/servers` 视为同一路径）。 */
function normalizeRoutePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/**
 * 后台 / 自助区已注册的路径（与 App.tsx 路由表一一对应）。
 *
 * 未知路径由 `*` 路由渲染 404，但仍包在 AppShell 里；标题与面包屑如果只按
 * 导航项回落，就会显示成「概览」。这里给 AppShell 一个角色相关的已知路径
 * 判断：普通用户访问管理端路径（`/servers` 等）也应当算 404。
 */
const ADMIN_ROUTES = new Set([
  "/",
  "/login",
  "/servers",
  "/chains",
  "/chain-templates",
  "/forward-usage",
  "/nodes",
  "/users",
  "/subscriptions",
  "/packages",
  "/orders",
  "/logs",
  "/events",
  "/audit",
  "/rules",
  "/certificates",
  "/settings",
  "/me",
  "/me/subscription",
  "/me/forwards",
  "/me/packages",
  "/me/store",
  "/store",
]);

const MEMBER_ROUTES = new Set([
  "/",
  "/login",
  "/me",
  "/me/subscription",
  "/me/forwards",
  "/me/packages",
  "/me/store",
  "/subscriptions",
  "/store",
]);

const SERVER_SECTION_ROUTE = /^\/servers\/[^/]+\/(?:nodes|outbounds|forwards)$/;

/** 当前路径是否是当前角色可到达的已注册路由（否则就是 404 页）。 */
export function isKnownConsolePath(
  pathname: string | null | undefined,
  role: "admin" | "user",
): boolean {
  if (!pathname) return false;
  const normalized = normalizeRoutePath(pathname);
  if (SERVER_SECTION_ROUTE.test(normalized)) return role === "admin";
  return role === "admin"
    ? ADMIN_ROUTES.has(normalized)
    : MEMBER_ROUTES.has(normalized);
}

/**
 * 解析 localStorage 里的原始值。
 *
 * 历史版本只有 "collapsed" / "expanded" 两个值；其它脏值一律当作「没有
 * 偏好」，交给默认值决定，避免把意外值当成展开。
 */
export function parseSidebarPreference(
  value: string | null | undefined,
): SidebarPreference | null {
  return value === "collapsed" || value === "expanded" ? value : null;
}

/**
 * 侧栏初始是否折叠。
 *
 * 优先级：
 * 1. 用户手动选过（localStorage）→ 按用户选择；
 * 2. 普通用户在 `/me/*` → 默认折叠成图标栏；
 * 3. 其余（管理员、控制台页面）→ 保持原来的展开状态。
 */
export function resolveSidebarCollapsed({
  role,
  pathname,
  stored,
}: {
  role: "admin" | "user";
  pathname: string;
  stored: string | null | undefined;
}): boolean {
  const preference = parseSidebarPreference(stored);
  if (preference !== null) return preference === "collapsed";
  return role !== "admin" && isMePath(pathname);
}
