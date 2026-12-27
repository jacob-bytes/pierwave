import { useApplyPendingWatcher } from "@/lib/useApplyPendingWatcher";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  PackageIcon,
  ReceiptTextIcon,
  RefreshCwIcon,
  ShoppingBagIcon,
  TicketIcon,
  TriangleAlertIcon,
} from "lucide-react";
import {
  EmptyState,
  ListError,
  SkeletonCard,
} from "@/components/common";
import { ContactAdminText } from "@/components/me/ContactAdminLink";
import { StorePackageCard } from "@/components/me/store/StorePackageCard";
import { StorePurchaseDialog } from "@/components/me/store/StorePurchaseDialog";
import { StoreRedeemDialog } from "@/components/me/store/StoreRedeemDialog";
import { OrderStatusBadge } from "@/components/orders/OrderStatusBadge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  MeUsage,
  StoreOrder,
  StorePackage,
  UserPackageView,
} from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import { meErrorText } from "@/lib/meError";
import {
  canCancelOrder,
  daysRemaining,
  hasInProgressOrder,
  isCurrentPackage,
  orderInProgress,
  orderAmountText,
  orderPackageName,
  orderRefundNote,
  orderRefunded,
  visibleStorePackages,
} from "@/lib/store";
import {
  queryKeys,
  useCancelStoreOrder,
  useMeStore,
  useMeStoreOrders,
  useMeSummary,
} from "@/lib/queries";
import { hasOpenStoreOrders, memberStorePolling } from "@/lib/storeRefresh";
import { formatAbsoluteTime, formatDate } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/** 商品网格：≥lg 3 列、sm 2 列、390 单列；每张卡 `min-w-0` 防长文本撑破。 */
const GRID_CLASS = "grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3";

/** 当前生效套餐：`exhausted` 仍算有套餐（只是流量用完），`expired/disabled` 不算。 */
function activeInstances(packages: readonly UserPackageView[]): UserPackageView[] {
  return packages.filter(
    (item) => item.status === "active" || item.status === "exhausted",
  );
}

/**
 * 顶部当前套餐条：名称、剩余天数、已用 / 额度。
 *
 * 多张生效套餐时按最早到期日取第一张，并用「另有 N 个生效套餐」补充；
 * 已用 / 额度使用 `/me/summary` 的账号级聚合口径（`usage.used_bytes` /
 * `usage.quota_bytes`），不再只拿第一张卡的额度对比所有卡的用量。
 */
function CurrentPackageBar({
  instances,
  usage,
}: {
  instances: readonly UserPackageView[];
  usage?: MeUsage;
}) {
  const { t } = useI18n();
  if (instances.length === 0) return null;

  const sorted = [...instances].sort(
    (a, b) => (a.expires_at ?? Infinity) - (b.expires_at ?? Infinity),
  );
  const primary = sorted[0];
  const days = daysRemaining(primary.expires_at);
  const usedBytes = usage?.used_bytes ?? primary.used_bytes;
  const quotaBytes =
    usage?.quota_bytes !== undefined
      ? usage.quota_bytes
      : primary.quota_bytes;
  const quota =
    quotaBytes === null || quotaBytes <= 0
      ? t("me.store.facts.unlimited")
      : formatBytes(quotaBytes);

  return (
    <Card size="sm" data-slot="me-store-current" className="py-0">
      {/* 390 名称独占一行，天数 / 已用放第二行：不把套餐名截成「轻量 …」。 */}
      <CardContent className="flex flex-col gap-1.5 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-6 sm:gap-y-2">
        <span className="flex min-w-0 items-center gap-2 sm:flex-1">
          <PackageIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="min-w-0 truncate text-sm font-medium">
            {primary.package_name}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-x-4 gap-y-1 sm:gap-x-6">
          <span className="text-sm tabular-nums">
            {days === null
              ? t("me.store.currentBar.longTerm")
              : days === 1
                ? t("me.store.currentBar.daysLeftOne")
                : t("me.store.currentBar.daysLeft", { n: days })}
          </span>
          <span className="text-sm text-muted-foreground tabular-nums">
            {t("me.store.currentBar.usedOf", {
              used: formatBytes(usedBytes),
              quota,
            })}
          </span>
          {sorted.length > 1 ? (
            <span className="text-xs text-muted-foreground">
              {t("me.store.currentBar.more", { n: sorted.length - 1 })}
            </span>
          ) : null}
        </span>
      </CardContent>
    </Card>
  );
}

/** 单条订单行：套餐、状态、金额、时间；pending 可展开付款说明。 */
function StoreOrderRow({
  order,
  expanded,
  onToggle,
}: {
  order: StoreOrder;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  // 进行中 = 待支付（pending）或已支付待开通（paid）；两者都占用购买 CTA。
  const inProgress = orderInProgress(order.status);
  const pending = canCancelOrder(order.status);
  const refunded = orderRefunded(order);
  const refundNote = orderRefundNote(order);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const cancelOrder = useCancelStoreOrder();
  const cancelling = cancelOrder.isPending;
  const createdAt = order.created_at ?? null;
  const noteId = `me-store-order-note-${order.id}`;

  return (
    <li
      data-slot="me-store-order"
      data-order-id={order.id}
      data-order-status={order.status}
      className="py-3 first:pt-0 last:pb-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {orderPackageName(order)}
        </span>
        <span className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {refunded ? (
            <Badge
              data-slot="me-store-order-refunded"
              variant="secondary"
              className="font-normal"
              title={
                order.refunded_at
                  ? formatAbsoluteTime(order.refunded_at)
                  : undefined
              }
            >
              {t("me.store.orders.refunded")}
            </Badge>
          ) : null}
          <OrderStatusBadge status={order.status} />
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="font-mono tabular-nums text-foreground/80">
          {orderAmountText(order)}
        </span>
        <time
          className="whitespace-nowrap tabular-nums"
          dateTime={
            createdAt === null
              ? undefined
              : new Date(createdAt * 1_000).toISOString()
          }
          title={formatAbsoluteTime(createdAt)}
        >
          {formatDate(createdAt)}
        </time>
        {inProgress ? (
          <span className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="link"
              size="xs"
              className="h-auto px-0 text-xs"
              aria-expanded={expanded}
              aria-controls={expanded ? noteId : undefined}
              onClick={onToggle}
            >
              {expanded
                ? t("me.store.orders.hidePayment")
                : t("me.store.orders.viewPayment")}
            </Button>
            {/* 只有待支付订单可自助取消；已支付待开通需联系管理员处理退款。 */}
            {pending ? (
              <Button
                variant="outline"
                size="xs"
                className="text-destructive hover:text-destructive"
                disabled={cancelling}
                onClick={() => setConfirmOpen(true)}
              >
                {t("me.store.orders.cancel")}
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
      {refundNote ? (
        <p
          data-slot="me-store-order-refund-note"
          className="mt-1 break-words text-xs text-muted-foreground"
        >
          {t("me.store.orders.refundNote")}:{" "}
          <span className="text-foreground/80">{refundNote}</span>
        </p>
      ) : null}
      {inProgress && expanded ? (
        <div
          id={noteId}
          data-slot="me-store-payment-note"
          className="mt-2 space-y-1 rounded-md bg-muted/50 p-3 text-xs text-muted-foreground"
        >
          <p>
            {t("me.store.orders.orderNo")}:{" "}
            <span className="font-mono select-all text-foreground/80">
              {order.id}
            </span>
          </p>
          <p>
            {order.status === "paid" ? (
              <ContactAdminText text={t("me.store.orders.paidPendingDesc")} />
            ) : (
              <ContactAdminText text={t("me.store.orders.pendingDesc")} />
            )}
          </p>
          {order.note ? (
            <p>
              {t("me.store.orders.note")}:{" "}
              <span className="text-foreground/80">{order.note}</span>
            </p>
          ) : null}
        </div>
      ) : null}
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open && cancelling) return;
          setConfirmOpen(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <TriangleAlertIcon className="size-5" aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>
              {t("me.store.orders.cancelTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("me.store.orders.cancelDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancelling}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive-solid"
              disabled={cancelling}
              aria-busy={cancelling}
              onClick={(event) => {
                event.preventDefault();
                cancelOrder.mutate(order.id, {
                  onSuccess: () => {
                    toast.success(t("me.store.orders.cancelSuccess"));
                    setConfirmOpen(false);
                  },
                  onError: (error) => {
                    toast.error(
                      errorText(error, t("me.store.orders.cancelError")),
                    );
                  },
                });
              }}
            >
              {t("me.store.orders.cancelConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

function StoreOrdersCard({
  orders,
  loading,
  error,
  retrying,
  onRetry,
  onRefresh,
}: {
  orders: readonly StoreOrder[];
  loading: boolean;
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <Card data-slot="me-store-orders" className="gap-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <ReceiptTextIcon
            className="size-4 text-muted-foreground"
            aria-hidden="true"
          />
          {t("me.store.orders.title")}
        </CardTitle>
        <CardAction className="flex items-center gap-1.5">
          {!loading && !error && orders.length > 0 ? (
            <Badge
              variant="secondary"
              className="type-micro font-normal text-muted-foreground tabular-nums"
            >
              {orders.length}
            </Badge>
          ) : null}
          <Button
            variant="ghost"
            size="icon-xs"
            data-slot="me-store-orders-refresh"
            aria-label={t("me.store.orders.refresh")}
            title={t("me.store.orders.refresh")}
            disabled={retrying}
            onClick={onRefresh}
          >
            <RefreshCwIcon
              className={cn("size-3.5", retrying && "animate-spin")}
              aria-hidden="true"
            />
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="space-y-3">
            {[0, 1].map((index) => (
              <Skeleton key={index} className="h-10 w-full" />
            ))}
          </div>
        ) : error ? (
          <ListError
            title={t("me.store.orders.loadFailed")}
            message={meErrorText(error, t("me.store.orders.loadError"))}
            retrying={retrying}
            onRetry={onRetry}
          />
        ) : orders.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("me.store.orders.empty")}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {orders.map((order) => (
              <StoreOrderRow
                key={order.id}
                order={order}
                expanded={expandedId === order.id}
                onToggle={() =>
                  setExpandedId((current) =>
                    current === order.id ? null : order.id,
                  )
                }
              />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * 用户端商店 `/store`。
 *
 * 数据来源分两块：`GET /api/v1/me/store` 提供可购买套餐与待处理订单，
 * `useMeSummary` 提供当前套餐的用量（与 `/me` 共用同一份查询缓存）。
 * 商店接口未上线（404）时显示「商店暂未开放」，而不是错误态。
 *
 * 商店是顶层路由，不套 `MeShell`：容器宽度 / 内边距 / 唯一的 sr-only h1
 * 都由这一页自己提供，AppShell 不再叠加 p-6（见 AppShell 的 storePage 分支）。
 */
export default function MeStorePage() {
  const { t } = useI18n();
  const applyWatch = useApplyPendingWatcher();
  const queryClient = useQueryClient();
  const orders = useMeStoreOrders();
  // 名下有 pending / paid 订单时：商店快照、订单与套餐摘要一起轮询，管理员
  // 标记已支付并开通后页面自动更新；没有未完成订单时不轮询，避免所有会员页
  // 都高频请求（`/me/summary` 在其它页面保持不轮询）。
  const openOrders = hasOpenStoreOrders(orders.data);
  const store = useMeStore({ poll: openOrders });
  const polling = memberStorePolling({
    orders: orders.data,
    pendingOrders: store.data?.pending_orders,
  });
  const summary = useMeSummary({ poll: polling });
  // 订单从「未完成」进入终态（例如管理员刚开通套餐）时轮询会关闭：关闭前
  // 失效商店快照与套餐摘要，保证本页立刻拿到新套餐，而不是停留在旧数据。
  const previousPolling = useRef(polling);
  useEffect(() => {
    if (previousPolling.current && !polling) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.meStore });
      void queryClient.invalidateQueries({ queryKey: queryKeys.meSummary });
    }
    previousPolling.current = polling;
  }, [polling, queryClient]);
  // 页签从后台切回且仍有未完成订单时，立刻补拉商店与摘要（订单查询自身
  // 已由 useMeStoreOrders 的 visibility 监听补拉）。
  const refetchStore = store.refetch;
  const refetchSummary = summary.refetch;
  useEffect(() => {
    if (!polling || typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      void refetchStore();
      void refetchSummary();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [polling, refetchStore, refetchSummary]);
  const [purchaseTarget, setPurchaseTarget] = useState<StorePackage | null>(
    null,
  );
  const [redeemOpen, setRedeemOpen] = useState(false);

  const data = store.data ?? null;
  // 后端已过滤；这里再挡一次显式未上架，并按 store_sort 排序。
  const packages = visibleStorePackages(data?.packages ?? []);
  const currentIds = data?.current_package_ids ?? [];
  const current = activeInstances(summary.data?.packages ?? []);

  const storeOpen = packages.length > 0;
  const orderList = orders.data ?? [];
  // 价格变更后保持弹窗打开并刷新商店：弹窗始终拿最新列表里的价格，
  // 列表里暂时找不到时才回退到打开时的快照（例如网络错误）。
  const livePurchaseTarget = purchaseTarget
    ? (packages.find((item) => item.id === purchaseTarget.id) ?? purchaseTarget)
    : null;
  // 商店没开放、也没有任何订单时，「我的订单」不占用一屏的空卡片。
  const showOrders = storeOpen || orderList.length > 0;

  return (
    <div
      data-slot="store-page"
      className="mx-auto w-full max-w-[1200px] px-4 py-6"
    >
      <h1 className="sr-only">{t("nav.store")}</h1>
      <ApplyPendingNotice watcher={applyWatch} />
      <div
        data-slot="me-store"
        className="animate-in fade-in-0 space-y-4 duration-150"
      >
        <CurrentPackageBar instances={current} usage={summary.data?.usage} />

        {store.isPending ? (
          <div className={GRID_CLASS}>
            {[0, 1, 2].map((index) => (
              <SkeletonCard key={index} lines={5} />
            ))}
          </div>
        ) : store.isError ? (
          <Card>
            <CardContent>
              <ListError
                title={t("me.store.loadFailed")}
                message={meErrorText(store.error, t("me.store.loadError"))}
                retrying={store.isFetching}
                onRetry={() => void store.refetch()}
              />
            </CardContent>
          </Card>
        ) : storeOpen ? (
          <div data-slot="me-store-grid" className={GRID_CLASS}>
            {packages.map((item) => (
              <StorePackageCard
                key={item.id}
                item={item}
                current={isCurrentPackage(currentIds, item.id)}
                pendingOrder={hasInProgressOrder(
                  data?.pending_orders,
                  orderList,
                  item.id,
                )}
                onBuy={() => setPurchaseTarget(item)}
              />
            ))}
          </div>
        ) : (
          <Card data-slot="me-store-empty">
            <CardContent>
              <EmptyState
                icon={ShoppingBagIcon}
                title={t("me.store.empty.title")}
                description={
                  <ContactAdminText text={t("me.store.empty.desc")} />
                }
              />
            </CardContent>
          </Card>
        )}

        {/* 兑换与上架无关：商店没开放时也允许用管理员发的码兑换。 */}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setRedeemOpen(true)}
          >
            <TicketIcon className="size-3.5" aria-hidden="true" />
            {t("me.store.redeem.action")}
          </Button>
        </div>

        {showOrders ? (
          <StoreOrdersCard
            orders={orderList}
            loading={orders.isPending}
            error={orders.isError ? orders.error : null}
            retrying={orders.isFetching}
            onRetry={() => void orders.refetch()}
            onRefresh={() => {
              void Promise.allSettled([
                orders.refetch(),
                store.refetch(),
                summary.refetch(),
              ]);
            }}
          />
        ) : null}

        {livePurchaseTarget ? (
          <StorePurchaseDialog
            key={livePurchaseTarget.id}
            packageItem={livePurchaseTarget}
            onOpenChange={(open) => {
              if (!open) setPurchaseTarget(null);
            }}
          />
        ) : null}

        {redeemOpen ? (
          <StoreRedeemDialog
            onOpenChange={(open) => {
              if (!open) setRedeemOpen(false);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
