/**
 * 商店与订单的纯逻辑：价格格式、上架过滤 / 排序、待处理判断、状态动作映射。
 *
 * 放在 `lib/` 是为了能用 `node --test` 直接覆盖边界（价格空值、未上架、
 * 排序相同、未知订单状态）。这里不 import React；文案走 `t()`，与
 * `lib/labels.ts` 同一套做法。
 *
 * 只 import 相对路径：`node --test` 不解析 tsconfig 的 `@/*` 别名。
 */
import { t } from "../i18n/index.ts";
import { ApiError } from "./apiError.ts";
import { formatByteValue } from "./bytes.ts";
import { formatMbps, isSpeedLimited } from "./speed.ts";

/* ------------------------------------------------------------------ */
/* 价格                                                                */
/* ------------------------------------------------------------------ */

/** 价格输入上限：100 万元。后端以分为单位，避免超出安全整数。 */
export const STORE_PRICE_MAX_CENTS = 100_000_000;

/**
 * 分 → 展示价。整数金额不带小数（`¥99`），其余固定两位（`¥99.50`）。
 * 空值 / 负数 / 非有限数 → `—`，不把脏数据画成 `¥NaN`。
 */
export function formatPriceCents(cents: number | null | undefined): string {
  if (
    cents === null ||
    cents === undefined ||
    !Number.isFinite(cents) ||
    cents < 0
  ) {
    return "—";
  }
  const yuan = cents / 100;
  return Number.isInteger(yuan) ? `¥${yuan}` : `¥${yuan.toFixed(2)}`;
}

/**
 * 元输入是否合法：空串合法（= 不填）；否则必须是正数、最多两位小数。
 *
 * 0 不合法：后端对显式 `price_cents <= 0` 一律 400（即使隐藏），
 * 前端在这里统一挡住，避免保存到一半才发现。
 */
export function isValidPriceYuanInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return false;
  const cents = priceYuanToCents(trimmed);
  return cents !== null && cents > 0 && cents <= STORE_PRICE_MAX_CENTS;
}

/** 元文本 → 分；空串 / 非法 → null。调用前应由 `isValidPriceYuanInput` 校验。 */
export function priceYuanToCents(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const cents = Math.round(Number(trimmed) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0) return null;
  return cents;
}

/** 分 → 表单回填文本（元）；null 回填空串，让输入框保持空白而不是 `0`。 */
export function centsToPriceYuanInput(
  cents: number | null | undefined,
): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return "";
  }
  const yuan = cents / 100;
  return Number.isInteger(yuan) ? String(yuan) : yuan.toFixed(2);
}

/* ------------------------------------------------------------------ */
/* 上架过滤与排序                                                      */
/* ------------------------------------------------------------------ */

interface StoreListable {
  id: string;
  name: string;
  price_cents?: number | null;
  store_sort?: number | null;
  store_visible?: boolean | null;
}

function sortWeight(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 价格排序权重：缺失 / 非法价排在同权重商品的最后。 */
function priceWeight(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : Number.MAX_SAFE_INTEGER;
}

function compareText(a: string, b: string): number {
  // 不用 localeCompare：排序结果不能随运行环境的 locale 漂移（截图 / CI 一致）。
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 用户商店的可见列表：显式 `store_visible === false` 的剔除，再按后端契约
 * `store_sort DESC, price_cents ASC` 排序；再同价时按名称、id 稳定排序
 * （不依赖后端返回顺序）。
 *
 * 后端按契约已经过滤过一遍，这里再挡一次是为了「旧接口把未上架也返回」时
 * 商店不会漏出未上架套餐；字段缺失（旧后端）不当作未上架。
 */
export function visibleStorePackages<T extends StoreListable>(
  packages: readonly T[],
): T[] {
  const visible = packages.filter((item) => item.store_visible !== false);
  /*
   * 用户端 `GET /me/store` 契约里不返回 `store_sort`（后端已按
   * `store_sort DESC, price_cents ASC` 排好）。没有任何排序元数据时
   * 保留后端顺序；只有拿得到权重时才在前端复算，避免把后端顺序按价格重排。
   */
  const hasSortWeight = visible.some(
    (item) => typeof item.store_sort === "number" && Number.isFinite(item.store_sort),
  );
  if (!hasSortWeight) return visible.slice();

  return visible.slice().sort(
    (a, b) =>
      sortWeight(b.store_sort) - sortWeight(a.store_sort) ||
      priceWeight(a.price_cents) - priceWeight(b.price_cents) ||
      compareText(a.name, b.name) ||
      compareText(a.id, b.id),
  );
}

/** 套餐卡是否标记为「当前套餐」：只看 id 是否在 `current_package_ids` 里。 */
export function isCurrentPackage(
  currentPackageIds: readonly string[] | null | undefined,
  packageId: string,
): boolean {
  return Boolean(currentPackageIds?.includes(packageId));
}

/**
 * 套餐页空态的下一步指引：
 * - 商店里有可购买（已上架且价格有效）的套餐 → 引导去 `/store`；
 * - 否则（商店未开放 / 全部下架 / 无价格 / 404）→ 联系管理员。
 *
 * 纯函数便于覆盖「有 / 无上架商品」两个分支；页面再据此选择文案与按钮。
 */
export type PackagePurchaseCta = "store" | "contact";

export function packagePurchaseCta(
  packages: readonly StoreListable[] | null | undefined,
): PackagePurchaseCta {
  return visibleStorePackages(packages ?? []).length > 0 ? "store" : "contact";
}

/* ------------------------------------------------------------------ */
/* 待处理订单                                                          */
/* ------------------------------------------------------------------ */

type PendingOrderLike =
  | string
  | { package_id?: string | null; package?: { id?: string | null } | null };

function pendingPackageId(pending: PendingOrderLike): string | null {
  if (typeof pending === "string") return pending;
  return pending.package_id ?? pending.package?.id ?? null;
}

/**
 * `pending_orders` 里已经下单、等待管理员处理的套餐 id 集合。
 *
 * 契约只写了 `pending_orders`，没有规定是订单对象还是 id 数组：两种都接，
 * 让「待处理」禁用不依赖后端序列化形状。未知形状忽略，不会禁用 CTA。
 */
export function pendingPackageIds(
  pendingOrders: readonly PendingOrderLike[] | null | undefined,
): Set<string> {
  const ids = new Set<string>();
  for (const pending of pendingOrders ?? []) {
    const id = pendingPackageId(pending);
    if (id) ids.add(id);
  }
  return ids;
}

/** 同套餐已有未完成订单 → CTA 显示「进行中」并禁用。 */
export function hasPendingOrder(
  pendingOrders: readonly PendingOrderLike[] | null | undefined,
  packageId: string,
): boolean {
  return pendingPackageIds(pendingOrders).has(packageId);
}

interface PackageOrderLike {
  package_id?: string | null;
  package?: { id?: string | null } | null;
  status?: string | null;
}

/**
 * 会员端「进行中」订单：待确认收款（pending）或已支付待开通（paid）。
 *
 * 与管理员待处理口径（`orderNeedsAdminAction`）一致；已开通 / 已取消是
 * 终态，不再占用购买 CTA。
 */
export function orderInProgress(status: string | null | undefined): boolean {
  return status === "pending" || status === "paid";
}

/**
 * 占用套餐购买 CTA 的套餐 id 集合。
 *
 * 新后端的 `pending_orders` 已同时包含 pending 与 paid；这里再合并订单列表
 * 里处于进行中的订单，旧后端（`pending_orders` 只返回 pending）也不会把
 * 「已支付未开通」的套餐显示成可再次购买。
 */
export function inProgressPackageIds(
  pendingOrders:
    | readonly PendingOrderLike[]
    | null
    | undefined,
  orders: readonly PackageOrderLike[] | null | undefined,
): Set<string> {
  const ids = pendingPackageIds(pendingOrders);
  for (const order of orders ?? []) {
    if (!orderInProgress(order?.status)) continue;
    const id = order.package_id ?? order.package?.id ?? null;
    if (id) ids.add(id);
  }
  return ids;
}

/** 同套餐是否存在进行中订单（待支付或已支付未开通）→ CTA 禁用。 */
export function hasInProgressOrder(
  pendingOrders:
    | readonly PendingOrderLike[]
    | null
    | undefined,
  orders: readonly PackageOrderLike[] | null | undefined,
  packageId: string,
): boolean {
  return inProgressPackageIds(pendingOrders, orders).has(packageId);
}

/** 后端错误码：下单时套餐价格已变（409）。 */
export const STORE_PRICE_CHANGED_CODE = "store.price_changed";

export function isStorePriceChangedError(error: unknown): boolean {
  return error instanceof ApiError && error.code === STORE_PRICE_CHANGED_CODE;
}

/** 后端错误码：取消已支付订单未确认退款（409）。 */
export const ORDER_REFUND_CONFIRMATION_REQUIRED_CODE =
  "order.refund_confirmation_required";

export function isRefundConfirmationRequiredError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.code === ORDER_REFUND_CONFIRMATION_REQUIRED_CODE
  );
}

/* ------------------------------------------------------------------ */
/* 订单状态                                                            */
/* ------------------------------------------------------------------ */

/** 管理端筛选使用的状态全集（顺序即筛选下拉顺序）。 */
export const ORDER_STATUSES = [
  "pending",
  "paid",
  "fulfilled",
  "cancelled",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export function isOrderStatus(value: string): value is OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(value);
}

/** 状态文案；未知状态回退成后端原值（不吞掉信息，也不编造中文）。 */
export function orderStatusLabel(status: string): string {
  return isOrderStatus(status) ? t(`orderStatus.${status}`) : status;
}

export type OrderStatusTone = "warning" | "primary" | "muted";

/**
 * 状态色：待支付 = warning（需要人跟进）；已支付 / 已开通 = primary；
 * 已取消 = muted。不引入新色相，与套餐状态徽章共用四态色板。
 */
export function orderStatusTone(status: string): OrderStatusTone {
  switch (status) {
    case "pending":
      return "warning";
    case "paid":
    case "fulfilled":
      return "primary";
    default:
      return "muted";
  }
}

/**
 * 管理端行操作：pending → 标记已支付；paid → 开通套餐；
 * 已开通 / 已取消是只读终态（返回 null）。
 */
export function orderAction(
  status: string,
): "mark-paid" | "fulfill" | null {
  if (status === "pending") return "mark-paid";
  if (status === "paid") return "fulfill";
  return null;
}

/**
 * 用户端订单操作：只有 `pending` 可以自助取消。
 * `paid` / `fulfilled` / `cancelled` 都不显示取消按钮（前两者由后端 409 兜底）。
 */
export function canCancelOrder(status: string): boolean {
  return status === "pending";
}

/* ------------------------------------------------------------------ */
/* 订单展示字段（兼容嵌套 / 扁平两种后端形状）                          */
/* ------------------------------------------------------------------ */

interface OrderLike {
  amount_cents?: number | null;
  price_cents?: number | null;
  /** `manual` = 用户下单；`redeem` = 兑换码开通记录。 */
  provider?: string | null;
  user_id?: string | null;
  username?: string | null;
  user?: { id?: string | null; username?: string | null } | null;
  package_name?: string | null;
  package_name_snapshot?: string | null;
  package?: { name?: string | null } | null;
  created_at?: number | null;
  refunded_at?: number | null;
  refund_note?: string | null;
}

export function orderAmountCents(order: OrderLike): number | null {
  const value = order.amount_cents ?? order.price_cents ?? null;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function orderAmountText(order: OrderLike): string {
  // 兑换码开通记录金额是 0：展示「兑换码 / Redeem code」，不写 ¥0。
  if (order.provider === "redeem") return t("orders.providerRedeem");
  return formatPriceCents(orderAmountCents(order));
}

/** 是否已标记退款（`refunded_at` 有值）。 */
export function orderRefunded(
  order: Pick<OrderLike, "refunded_at"> | null | undefined,
): boolean {
  const at = order?.refunded_at;
  return typeof at === "number" && Number.isFinite(at) && at > 0;
}

/** 退款备注（去首尾空白；空串 / 缺失返回 null）。 */
export function orderRefundNote(
  order: Pick<OrderLike, "refund_note"> | null | undefined,
): string | null {
  const note =
    typeof order?.refund_note === "string" ? order.refund_note.trim() : "";
  return note || null;
}

/**
 * 订单用户名。
 *
 * 优先使用订单接口直接返回的 `username`（后端会带，用户超过 200 人也不受
 * 分页限制）；缺失时再用同一页加载的用户列表（id → username）补全；都
 * 查不到时显示完整 `user_id`（不截 8 位，避免用户超过一页后不同订单看
 * 起来像同一个人），由调用方截断 / 悬停显示。
 */
export function orderUsername(
  order: OrderLike,
  userNames?: ReadonlyMap<string, string>,
): string {
  const direct = order.username ?? order.user?.username;
  if (direct) return direct;
  const id = order.user_id ?? order.user?.id ?? null;
  if (!id) return "—";
  return userNames?.get(id) ?? id;
}

/**
 * 订单页是否需要额外拉用户列表补全用户名。
 *
 * 新后端订单直接带 `username`；只有旧后端（订单里缺 `username` 与
 * `user.username`）才需要启用 `useUsers("")` 的 200 条兜底请求。
 */
export function ordersNeedUsernameFallback(
  orders: readonly {
    username?: string | null;
    user?: { username?: string | null } | null;
  }[],
): boolean {
  return orders.some(
    (order) => !order.username?.trim() && !order.user?.username?.trim(),
  );
}

/** 套餐名优先取订单快照：套餐改名后，历史订单仍显示下单时的名字。 */
export function orderPackageName(order: OrderLike): string {
  return (
    order.package_name_snapshot ??
    order.package_name ??
    order.package?.name ??
    "—"
  );
}

/* ------------------------------------------------------------------ */
/* 套餐事实行                                                          */
/* ------------------------------------------------------------------ */

/** 流量额度：null / 0 = 不限（与套餐表单「留空 = 不限」一致）。 */
export function storeQuotaText(quotaBytes: number | null | undefined): string {
  if (quotaBytes === null || quotaBytes === undefined || quotaBytes <= 0) {
    return t("me.store.facts.unlimited");
  }
  return formatByteValue(quotaBytes);
}

/** 限速：0 / null = 不限速；否则 Mbps（三位以内小数，与套餐列表同一个格式化）。 */
export function storeSpeedText(kbps: number | null | undefined): string {
  if (!isSpeedLimited(kbps)) return t("me.store.facts.speedUnlimited");
  return `${formatMbps(kbps)} Mbps`;
}

/**
 * 「N 条转发 · M 条转发链」；0 照常显示，表示当前套餐不支持自助创建。
 *
 * 英文要区分单复数（1 forward / 1 chain），中文四条文案完全相同——
 * 词典里保留四个键，避免把复数规则塞进翻译函数。
 */
export function storeForwardChainText(
  forwardLimit: number | null | undefined,
  chainLimit: number | null | undefined,
): string {
  const forward = Math.max(0, Math.trunc(forwardLimit ?? 0));
  const chain = Math.max(0, Math.trunc(chainLimit ?? 0));
  const key =
    forward === 1 && chain === 1
      ? "me.store.facts.forwardChainOneEach"
      : forward === 1
        ? "me.store.facts.forwardChainOneForward"
        : chain === 1
          ? "me.store.facts.forwardChainOneChain"
          : "me.store.facts.forwardChain";
  return t(key, { forward, chain });
}

/** 周期：null / 0 = 长期。 */
export function storePeriodText(periodDays: number | null | undefined): string {
  return periodDays && periodDays > 0
    ? t("me.store.perDays", { n: periodDays })
    : t("me.store.longTerm");
}

/** 到期剩余天数（向上取整，已过期 / 无效 → 0）；无到期日 → null。 */
export function daysRemaining(
  expiresAt: number | null | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1_000),
): number | null {
  if (
    expiresAt === null ||
    expiresAt === undefined ||
    !Number.isFinite(expiresAt)
  ) {
    return null;
  }
  return Math.max(0, Math.ceil((expiresAt - nowSeconds) / 86_400));
}

/* ------------------------------------------------------------------ */
/* 兑换码                                                              */
/* ------------------------------------------------------------------ */

export const REDEEM_CODE_COUNT_MIN = 1;
export const REDEEM_CODE_COUNT_MAX = 100;

/** 生成数量：1–100 的整数（文本输入）。空串 / 小数 / 越界都不合法。 */
export function isValidRedeemCount(value: string | number): boolean {
  if (typeof value === "number") {
    return (
      Number.isInteger(value) &&
      value >= REDEEM_CODE_COUNT_MIN &&
      value <= REDEEM_CODE_COUNT_MAX
    );
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return false;
  const parsed = Number(trimmed);
  return (
    Number.isSafeInteger(parsed) &&
    parsed >= REDEEM_CODE_COUNT_MIN &&
    parsed <= REDEEM_CODE_COUNT_MAX
  );
}

/** 兑换码输入：去掉首尾空白（不改变大小写，码本身可能区分大小写）。 */
export function normalizeRedeemCode(value: string): string {
  return value.trim();
}
