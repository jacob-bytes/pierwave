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

export function publicStatusFailureKind(input: {
  isError: boolean;
  hasData: boolean;
  code?: string | null;
}): PublicStatusFailureKind {
  if (!input.isError) return null;
  // 明确的「隐藏 / 关闭」优先于缓存：旧数据还留在 React Query 里也不能
  // 继续展示一台已从公开状态页移除的服务器（可见性变 false 立即不可用）。
  if (input.code === "public_status.disabled") return "disabled";
  if (input.code === "public_status.not_found") return "not_found";
  if (input.hasData) return null;
  // 没有 code（旧后端 / 网关 404 / HTML 响应解析失败）或其它错误：列表兜底。
  return "unsupported";
}

/**
 * 是否打开列表查询作为旧后端兜底：
 * 详情接口失败、手里没有可展示的数据、且失败不是新后端明确的关闭 / 不存在。
 */
export function shouldLoadLegacyStatusList(input: {
  isError: boolean;
  hasData: boolean;
  code?: string | null;
}): boolean {
  return publicStatusFailureKind(input) === "unsupported";
}
