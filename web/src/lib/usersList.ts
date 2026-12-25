/**
 * 用户列表的分页纯逻辑。
 *
 * 新主控：`GET /api/v1/users?limit=50&offset=0` →
 * `{ items, total, limit, offset }`；页大小固定 50，总页数由 `total` 算。
 *
 * 旧主控：忽略 `offset`、响应只有 `{ items }`。前端拿不到 `total` 时退回
 * 「一次取 200、客户端切 50」，保持旧行为且不白屏；截断提示已经按产品要求
 * 移除，旧后端下仍可翻完已取到的 200 条。
 */

/** 用户列表每页展示多少行；也是服务端分页请求的 `limit`。 */
export const USERS_PAGE_SIZE = 50;

/** 旧后端没有 `total` 时一次取多少条（沿用旧上限，只用于降级）。 */
export const USERS_LEGACY_FETCH_LIMIT = 200;

/** 服务端分页响应；`total/limit/offset` 在旧后端可能整体缺失。 */
export interface UsersListResponse<T> {
  items: T[];
  total?: number;
  limit?: number;
  offset?: number;
}

/** 一组可用于请求的分页参数；`offset` 从 0 开始。 */
export interface UsersPageQuery {
  limit: number;
  offset: number;
}

/** 当前页的渲染信息：页面只认这里的 `items / page / pages / total`。 */
export interface UsersPageState<T> {
  items: T[];
  /** 夹取后的有效页码（1-based）。 */
  page: number;
  pages: number;
  total: number;
  /** 当前页第一条的 1-based 序号；空列表为 0。 */
  from: number;
  /** 当前页最后一条的 1-based 序号；空列表为 0。 */
  to: number;
  /** true = 旧后端无 `total`，`items` 是全量并已按客户端切页。 */
  legacy: boolean;
}

function normalizedPageSize(pageSize: number): number {
  return Number.isFinite(pageSize) && pageSize > 0
    ? Math.floor(pageSize)
    : USERS_PAGE_SIZE;
}

function normalizedPage(page: number): number {
  return Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
}

/** 请求第 `page` 页（1-based）时要带的 `limit / offset`。 */
export function usersPageQuery(
  page: number,
  pageSize: number = USERS_PAGE_SIZE,
): UsersPageQuery {
  const size = normalizedPageSize(pageSize);
  return { limit: size, offset: (normalizedPage(page) - 1) * size };
}

/**
 * 用户列表的 query string。
 *
 * `offset` 每页都显式发送（第 1 页是 0），避免后端默认值与前端页大小不一致；
 * `q` 去掉首尾空格后非空才发送，空搜索不会把 `q=` 写进 URL。
 */
export function usersQueryParams(
  q: string,
  query: UsersPageQuery,
): URLSearchParams {
  const size = normalizedPageSize(query.limit);
  const offset =
    Number.isFinite(query.offset) && query.offset > 0
      ? Math.floor(query.offset)
      : 0;
  const params = new URLSearchParams({
    limit: String(size),
    offset: String(offset),
  });
  const trimmed = q.trim();
  if (trimmed) params.set("q", trimmed);
  return params;
}

/** 响应是否来自支持 `total` 的新主控。 */
export function hasServerUserTotal<T>(
  data: UsersListResponse<T> | undefined | null,
): data is UsersListResponse<T> & { total: number } {
  return (
    typeof data?.total === "number" &&
    Number.isFinite(data.total) &&
    data.total >= 0
  );
}

/**
 * 用 mutation 返回的权威用户行替换列表缓存里的同一行。
 *
 * 重置账户用量 / 绑定套餐后，后端已经返回新的 `used_bytes` /
 * `quota_exceeded`。如果只 invalidate 用户列表，已打开的用户套餐抽屉拿到
 * 的 `user` 仍是点击时捕获的旧对象，红条和「重置用量」按钮要等下一次列表
 * 回包才会消失；先把缓存补丁上，页面派生出的最新用户行就能立刻更新。
 * 列表里找不到该 id（例如已翻页 / 搜索改变）时原样返回，交给 invalidate。
 */
export function replaceUserInList<T extends { id: string }>(
  data: UsersListResponse<T> | undefined,
  updated: T,
): UsersListResponse<T> | undefined {
  if (!data || !Array.isArray(data.items)) return data;
  const index = data.items.findIndex((item) => item.id === updated.id);
  if (index < 0) return data;
  const items = data.items.slice();
  items[index] = updated;
  return { ...data, items };
}

/**
 * 把一次用户列表响应解析成当前页状态。
 *
 * - 有 `total`：`items` 就是请求页的内容，`pages = ceil(total / pageSize)`；
 *   请求页越界（删除 / 停用后 total 变小）时夹到最后一页，调用方据此回退。
 * - 无 `total`（旧后端）：`items` 是上限 200 的全量，在本地按 50 切页；
 *   `requestedPage` 同样夹到最后一页。
 * - `data` 为空（首屏加载 / 请求失败）：返回空页，不抛错、不白屏。
 */
export function resolveUsersPage<T>(
  data: UsersListResponse<T> | undefined | null,
  requestedPage: number,
  pageSize: number = USERS_PAGE_SIZE,
): UsersPageState<T> {
  const size = normalizedPageSize(pageSize);
  const requested = normalizedPage(requestedPage);

  if (!data) {
    return {
      items: [],
      page: requested,
      pages: 1,
      total: 0,
      from: 0,
      to: 0,
      legacy: false,
    };
  }

  if (!hasServerUserTotal(data)) {
    const total = data.items.length;
    const pages = Math.max(1, Math.ceil(total / size));
    const page = Math.min(requested, pages);
    const start = (page - 1) * size;
    return {
      items: data.items.slice(start, start + size),
      page,
      pages,
      total,
      from: total === 0 ? 0 : start + 1,
      to: Math.min(total, start + size),
      legacy: true,
    };
  }

  const total = Math.floor(data.total);
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(requested, pages);
  const offset = (page - 1) * size;
  // 请求页越界时服务端这一页可能为空；返回空 items 让页面先回退页码，
  // 下一轮请求再取真正的一页，避免把上一页的行挂到新页码下。
  const items = requested === page ? data.items : [];
  return {
    items,
    page,
    pages,
    total,
    from: total === 0 ? 0 : offset + 1,
    to:
      total === 0
        ? 0
        : requested === page
          ? Math.min(total, offset + data.items.length)
          : Math.min(total, offset + size),
    legacy: false,
  };
}
