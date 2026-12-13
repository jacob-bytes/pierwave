/**
 * 客户端列表分页的纯逻辑。
 *
 * 公开状态页用「增量加载」，后台服务器 / 用户列表用「页码分页」；两者都需要
 * 同一套页码夹取、区间与页码按钮窗口的计算。这里不依赖 React / DOM，方便
 * `node --test` 覆盖空列表、越界页、非法页大小这些边界。
 */

/** 后台列表默认页大小；页大小非法时回落到它。 */
export const DEFAULT_PAGE_SIZE = 50;

/** 页码按钮窗口的最大槽位（含首尾与省略号）。 */
export const PAGINATION_MAX_BUTTONS = 7;

/** 页码按钮：数字，或两段页码之间的省略号。 */
export type PaginationItem = number | "ellipsis";

function normalizedPageSize(pageSize: number): number {
  return Number.isFinite(pageSize) && pageSize > 0
    ? Math.floor(pageSize)
    : DEFAULT_PAGE_SIZE;
}

function normalizedTotal(total: number): number {
  return Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
}

/** 总页数：空列表也算 1 页，始终渲染「第 1 / 1 页」。 */
export function pageCount(
  total: number,
  pageSize: number = DEFAULT_PAGE_SIZE,
): number {
  const size = normalizedPageSize(pageSize);
  const safeTotal = normalizedTotal(total);
  if (safeTotal === 0) return 1;
  return Math.max(1, Math.ceil(safeTotal / size));
}

/** 把页码夹进 `1..=pageCount`；非法页码回落到 1。 */
export function clampPage(
  page: number,
  total: number,
  pageSize: number = DEFAULT_PAGE_SIZE,
): number {
  const pages = pageCount(total, pageSize);
  if (!Number.isFinite(page) || !Number.isInteger(page) || page < 1) return 1;
  return Math.min(page, pages);
}

export interface PageSlice<T> {
  /** 当前页的条目。 */
  items: T[];
  /** 夹取后的有效页码。 */
  page: number;
  pages: number;
  total: number;
  /** 当前页第一条的 1-based 序号；空列表为 0。 */
  from: number;
  /** 当前页最后一条的 1-based 序号；空列表为 0。 */
  to: number;
}

/**
 * 切出当前页。
 *
 * 越界页先夹到合法范围再切，调用方不需要自己纠偏；空列表返回空数组与
 * 全 0 区间，页脚据此隐藏区间文案。
 */
export function pageSlice<T>(
  items: readonly T[],
  page: number,
  pageSize: number = DEFAULT_PAGE_SIZE,
): PageSlice<T> {
  const size = normalizedPageSize(pageSize);
  const total = normalizedTotal(items.length);
  const pages = pageCount(total, size);
  if (total === 0) {
    return { items: [], page: 1, pages: 1, total: 0, from: 0, to: 0 };
  }

  const current = clampPage(page, total, size);
  const start = (current - 1) * size;
  return {
    items: items.slice(start, start + size),
    page: current,
    pages,
    total,
    from: start + 1,
    to: Math.min(total, start + size),
  };
}

function pageRange(start: number, end: number): number[] {
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

/**
 * 页码按钮窗口。
 *
 * 页数不超过槽位时全部显示；否则永远保留首页 / 末页与当前页附近，
 * 中间的跳跃用 `"ellipsis"` 表示。默认 7 个槽位，当前页靠边时窗口自动
 * 贴边，不会出现「1 … 2 3 … 20」这种只露出半个窗口的形态。
 */
export function paginationItems(
  page: number,
  pages: number,
  maxButtons: number = PAGINATION_MAX_BUTTONS,
): PaginationItem[] {
  const totalPages =
    Number.isFinite(pages) && pages > 0 ? Math.floor(pages) : 1;
  const current = clampPage(page, totalPages, 1);
  const limit =
    Number.isFinite(maxButtons) && maxButtons >= 5
      ? Math.floor(maxButtons)
      : PAGINATION_MAX_BUTTONS;

  if (totalPages <= limit) return pageRange(1, totalPages);

  // 首页 + 末页 + 两个省略号占 4 个槽位，剩下的是当前页附近的数字。
  const middleCount = Math.max(1, limit - 4);
  const half = Math.floor(middleCount / 2);

  if (current <= half + 2) {
    return [...pageRange(1, limit - 2), "ellipsis", totalPages];
  }
  if (current >= totalPages - (half + 1)) {
    return [1, "ellipsis", ...pageRange(totalPages - (limit - 3), totalPages)];
  }

  let start = current - half;
  let end = start + middleCount - 1;
  while (end > totalPages - 1) {
    end -= 1;
    start -= 1;
  }
  return [1, "ellipsis", ...pageRange(start, end), "ellipsis", totalPages];
}
