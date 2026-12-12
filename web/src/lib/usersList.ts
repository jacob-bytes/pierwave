/**
 * 用户列表一次最多取多少条。
 *
 * 后端 `GET /api/v1/users` 只有 `limit`，没有分页 / 游标；前端固定取 200。
 * 这个常量同时给请求和「是否被截断」的判断用，避免两处各写一个 200 漂移。
 */
export const USERS_PAGE_LIMIT = 200;

/**
 * 用户列表是否可能被截断。
 *
 * 后端不返回 `total`，也没有 `has_more`，只能按「返回条数达到请求上限」
 * 判断：恰好 200 条时可能是正好 200 个用户，但同样可能是第 201 个被截掉；
 * 宁可提示一次，也不静默隐藏。少于上限时一定没有截断。
 */
export function isUserListTruncated(
  items: readonly unknown[],
  limit: number = USERS_PAGE_LIMIT,
): boolean {
  if (!Number.isFinite(limit) || limit <= 0) return false;
  return items.length >= limit;
}
