import {
  isApplySavedFailureError,
  useApplyPendingWatcher,
} from "@/lib/useApplyPendingWatcher";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { ReceiptTextIcon, RefreshCwIcon } from "lucide-react";
import {
  CopyButton,
  EmptyState,
  ListError,
  ListErrorRow,
  MobileDataCard,
  PageHeader,
  SkeletonCard,
  SkeletonTable,
} from "@/components/common";
import { OrderStatusBadge } from "@/components/orders/OrderStatusBadge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { Order } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { orderNeedsAdminAction } from "@/lib/navBadge";
import {
  ORDER_STATUSES,
  orderAction,
  orderAmountText,
  orderPackageName,
  orderStatusLabel,
  orderUsername,
  type OrderStatus,
} from "@/lib/store";
import {
  useCancelOrder,
  useFulfillOrder,
  useMarkOrderPaid,
  useOrders,
  useUsers,
} from "@/lib/queries";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";
import { useIsDesktop } from "@/lib/useIsDesktop";

const COLUMN_COUNT = 8;

type StatusFilter = OrderStatus | "all" | "todo";

/**
 * 管理端商店订单：确认收款（标记已支付）→ 开通套餐。
 *
 * 两步分开是刻意的：标记已支付不动套餐，开通套餐才真正加实例；
 * 已开通 / 已取消是终态，行内只留一个只读占位。
 */
export default function OrdersPage() {
  useI18n();
  const applyWatch = useApplyPendingWatcher();
  const isDesktop = useIsDesktop();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  // 「待处理」= 待支付（确认收款）+ 已支付（开通套餐）；后端只支持单状态筛选，
  // 这里取全量后在前端过滤，避免管理员在 pending 筛选下 mark-paid 后该行消失。
  const status =
    statusFilter === "all" || statusFilter === "todo" ? "" : statusFilter;
  const orders = useOrders(status);
  // 订单只带 user_id：用同一页的用户列表补全用户名，查不到时退回 id 前 8 位。
  const users = useUsers("");
  const usernames = useMemo(
    () => new Map((users.data ?? []).map((user) => [user.id, user.username])),
    [users.data],
  );
  const markPaid = useMarkOrderPaid();
  const fulfill = useFulfillOrder();
  const cancelOrder = useCancelOrder();
  const [confirm, setConfirm] = useState<{
    order: Order;
    action: "mark-paid" | "fulfill" | "cancel";
  } | null>(null);

  const rawItems = orders.data ?? [];
  const items =
    statusFilter === "todo"
      ? rawItems.filter((order) => orderNeedsAdminAction(order.status))
      : rawItems;
  const showError = orders.isError;
  const isEmpty =
    orders.data !== undefined && !orders.isError && items.length === 0;
  const filtered = statusFilter !== "all";
  const pending =
    markPaid.isPending || fulfill.isPending || cancelOrder.isPending;
  const errorMessage = errorText(orders.error, t("orders.loadError"));

  const actionFor = (order: Order) => orderAction(order.status);

  function runAction() {
    if (!confirm) return;
    const { order, action } = confirm;

    if (action === "mark-paid") {
      markPaid.mutate(order.id, {
        onSuccess: () => {
          toast.success(t("orders.markPaidSuccess"));
          setConfirm(null);
        },
        onError: (error) => {
          toast.error(errorText(error, t("orders.markPaidError")));
        },
      });
      return;
    }

    if (action === "cancel") {
      cancelOrder.mutate(order.id, {
        onSuccess: () => {
          toast.success(t("orders.cancelSuccess"));
          setConfirm(null);
        },
        onError: (error) => {
          toast.error(errorText(error, t("orders.cancelError")));
        },
      });
      return;
    }

    fulfill.mutate(order.id, {
      onSuccess: () => {
        toast.success(t("orders.fulfillSuccess"));
        setConfirm(null);
      },
      onError: (error) => {
        if (isApplySavedFailureError(error)) {
          // 履约写库已成功（订单已 fulfilled），只是应用失败：关闭确认框，
          // 列表会由全局刷新取到新状态；红框显示原始 apply_error。
          setConfirm(null);
          return;
        }
        toast.error(errorText(error, t("orders.fulfillError")));
      },
    });
  }

  function renderActions(order: Order) {
    const action = actionFor(order);
    if (action === "mark-paid") {
      return (
        <div className="flex items-center justify-end gap-1">
          <Button
            variant="outline"
            size="xs"
            disabled={pending}
            onClick={() => setConfirm({ order, action })}
          >
            {t("orders.markPaid")}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={pending}
            onClick={() => setConfirm({ order, action: "cancel" })}
          >
            {t("orders.cancel")}
          </Button>
        </div>
      );
    }
    if (action === "fulfill") {
      return (
        <div className="flex items-center justify-end gap-1">
          <Button
            size="xs"
            disabled={pending}
            onClick={() => setConfirm({ order, action })}
          >
            {t("orders.fulfill")}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={pending}
            onClick={() => setConfirm({ order, action: "cancel" })}
          >
            {t("orders.cancel")}
          </Button>
        </div>
      );
    }
    return (
      <span
        className="text-xs text-muted-foreground"
        title={t("orders.readonly")}
      >
        —
      </span>
    );
  }

  function renderTime(order: Order) {
    const createdAt = order.created_at ?? null;
    return (
      <time
        className="whitespace-nowrap text-[13px] tabular-nums text-muted-foreground"
        dateTime={
          createdAt === null
            ? undefined
            : new Date(createdAt * 1_000).toISOString()
        }
        title={formatAbsoluteTime(createdAt)}
      >
        {createdAt === null ? "—" : formatRelativeTime(createdAt)}
      </time>
    );
  }

  function renderUser(order: Order) {
    return (
      <span
        className="block max-w-[180px] truncate text-[13px] font-medium"
        title={order.user_id ?? undefined}
      >
        {orderUsername(order, usernames)}
      </span>
    );
  }

  function renderOrderId(order: Order) {
    return (
      <span className="flex min-w-0 items-center gap-1">
        <span className="max-w-[180px] break-all font-mono text-[11px] leading-relaxed text-muted-foreground">
          {order.id}
        </span>
        <CopyButton
          value={order.id}
          label={t("orders.columns.id")}
          iconOnly
        />
      </span>
    );
  }

  function renderNote(order: Order) {
    const note = order.note?.trim();
    return note ? (
      <span className="block max-w-[220px] break-words whitespace-pre-wrap text-[13px]">
        {note}
      </span>
    ) : (
      <span className="text-xs text-muted-foreground">—</span>
    );
  }

  function renderRow(order: Order) {
    return (
      <TableRow
        key={order.id}
        data-slot="admin-order-row"
        data-order-status={order.status}
      >
        <TableCell sticky="left" className="px-4">
          {renderUser(order)}
        </TableCell>
        <TableCell className="px-4">{renderOrderId(order)}</TableCell>
        <TableCell className="max-w-[220px] px-4">
          <span className="block truncate text-[13px]">
            {orderPackageName(order)}
          </span>
        </TableCell>
        <TableCell className="px-4 text-right font-mono text-[13px] tabular-nums">
          {orderAmountText(order)}
        </TableCell>
        <TableCell className="px-4">
          <OrderStatusBadge status={order.status} />
        </TableCell>
        <TableCell className="hidden px-4 xl:table-cell">
          {renderNote(order)}
        </TableCell>
        <TableCell className="hidden px-4 xl:table-cell">{renderTime(order)}</TableCell>
        <TableCell sticky="right" className="px-4">
          {renderActions(order)}
        </TableCell>
      </TableRow>
    );
  }

  function renderCard(order: Order) {
    return (
      <MobileDataCard
        key={order.id}
        className="admin-order-card"
        title={orderUsername(order, usernames)}
        badge={<OrderStatusBadge status={order.status} />}
        // 终态没有操作：卡片里不渲染一个没有含义的「—」。
        actions={actionFor(order) ? renderActions(order) : undefined}
        fields={[
          {
            label: t("orders.columns.id"),
            value: (
              <span className="flex min-w-0 items-center gap-1">
                <span className="break-all font-mono text-[11px]">
                  {order.id}
                </span>
                <CopyButton
                  value={order.id}
                  label={t("orders.columns.id")}
                  iconOnly
                />
              </span>
            ),
          },
          {
            label: t("orders.columns.package"),
            value: orderPackageName(order),
          },
          {
            label: t("orders.columns.note"),
            value: renderNote(order),
          },
          {
            label: t("orders.columns.amount"),
            value: (
              <span className="font-mono tabular-nums">
                {orderAmountText(order)}
              </span>
            ),
          },
          {
            label: t("orders.columns.createdAt"),
            value: renderTime(order),
          },
        ]}
      />
    );
  }

  return (
    <div className="animate-enter space-y-6">
      <ApplyPendingNotice watcher={applyWatch} />
      <PageHeader
        title={t("orders.title")}
        description={t("orders.desc")}
      />

      <Card className="gap-0 overflow-hidden">
        <CardHeader className="border-b border-border">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              {t("orders.list")}
              {orders.data && !orders.isError ? (
                <Badge
                  variant="secondary"
                  className="font-mono type-micro font-normal text-muted-foreground"
                >
                  {items.length}
                </Badge>
              ) : null}
            </CardTitle>
            {/* 筛选与刷新同一组：标题左、动作右，不在中间插第三个控件。 */}
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={statusFilter}
                onValueChange={(value) =>
                  setStatusFilter(value as StatusFilter)
                }
              >
                <SelectTrigger
                  size="sm"
                  className="w-36"
                  aria-label={t("orders.filterLabel")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("orders.filterAll")}</SelectItem>
                  <SelectItem value="todo">{t("orders.filterTodo")}</SelectItem>
                  {ORDER_STATUSES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {orderStatusLabel(value)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void orders.refetch()}
                disabled={orders.isFetching}
              >
                <RefreshCwIcon
                  className={cn(
                    "size-3.5",
                    orders.isFetching && "animate-spin",
                  )}
                />
                {t("common.refresh")}
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="p-0" aria-busy={orders.isPending}>
          {orders.isPending && isDesktop ? (
            <SkeletonTable rows={5} columns={COLUMN_COUNT} />
          ) : null}
          {orders.isPending && !isDesktop ? (
            <div className="space-y-3 p-3">
              {Array.from({ length: 3 }).map((_, index) => (
                <SkeletonCard key={index} lines={3} />
              ))}
            </div>
          ) : null}
          {isDesktop ? (
            <div className={cn(orders.isPending && "hidden")}>
              <Table className="min-w-0 xl:min-w-[760px]">
                <TableCaption className="sr-only">
                  {t("orders.tableCaption")}
                </TableCaption>
                <TableHeader className="bg-muted/30">
                  <TableRow>
                    {[
                      t("orders.columns.user"),
                      t("orders.columns.id"),
                      t("orders.columns.package"),
                      t("orders.columns.amount"),
                      t("orders.columns.status"),
                      t("orders.columns.note"),
                      t("orders.columns.createdAt"),
                      t("orders.columns.actions"),
                    ].map((label, index, columns) => (
                      <TableHead
                        key={label}
                        sticky={
                          index === 0
                            ? "left"
                            : index === columns.length - 1
                              ? "right"
                              : undefined
                        }
                        className={cn(
                          "h-9 px-4 text-xs font-[550] tracking-wide text-muted-foreground",
                          index === 3 && "text-right",
                          // 1024 侧栏展开后约 736px：备注与时间列次要，xl（1440）
                          // 恢复；用户、订单号、套餐、金额、状态与操作始终可见。
                          (index === 5 || index === 6) && "hidden xl:table-cell",
                        )}
                      >
                        {label}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {showError ? (
                    <ListErrorRow
                      colSpan={COLUMN_COUNT}
                      title={t("orders.loadFailed")}
                      message={errorMessage}
                      retrying={orders.isFetching}
                      onRetry={() => void orders.refetch()}
                    />
                  ) : items.length === 0 ? (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={COLUMN_COUNT} className="px-4 py-8">
                        <EmptyState
                          size="sm"
                          icon={ReceiptTextIcon}
                          title={
                            filtered
                              ? t("orders.emptyFiltered")
                              : t("orders.emptyTitle")
                          }
                          description={
                            filtered
                              ? t("orders.emptyFilteredDesc")
                              : t("orders.emptyDesc")
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ) : (
                    items.map(renderRow)
                  )}
                </TableBody>
              </Table>
            </div>
          ) : null}

          {!orders.isPending && !isDesktop ? (
            <div className="space-y-3 p-3">
              {showError ? (
                <Card size="sm" className="py-0">
                  <ListError
                    title={t("orders.loadFailed")}
                    message={errorMessage}
                    retrying={orders.isFetching}
                    onRetry={() => void orders.refetch()}
                  />
                </Card>
              ) : isEmpty ? (
                <EmptyState
                  size="sm"
                  icon={ReceiptTextIcon}
                  title={
                    filtered
                      ? t("orders.emptyFiltered")
                      : t("orders.emptyTitle")
                  }
                  description={
                    filtered
                      ? t("orders.emptyFilteredDesc")
                      : t("orders.emptyDesc")
                  }
                />
              ) : (
                items.map(renderCard)
              )}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <AlertDialog
        open={Boolean(confirm)}
        onOpenChange={(open) => {
          if (!open && pending) return;
          if (!open) setConfirm(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.action === "fulfill"
                ? t("orders.fulfillTitle", {
                    user: confirm
                      ? orderUsername(confirm.order, usernames)
                      : "—",
                    package: confirm
                      ? orderPackageName(confirm.order)
                      : "—",
                  })
                : confirm?.action === "cancel"
                  ? t("orders.cancelTitle")
                  : t("orders.markPaidTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.action === "fulfill"
                ? t("orders.fulfillDesc")
                : confirm?.action === "cancel"
                  ? t("orders.cancelDesc")
                  : t("orders.markPaidDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              aria-busy={pending}
              onClick={(event) => {
                event.preventDefault();
                runAction();
              }}
            >
              {pending
                ? t("common.saving")
                : confirm?.action === "fulfill"
                  ? t("orders.fulfill")
                  : confirm?.action === "cancel"
                    ? t("orders.cancel")
                    : t("orders.markPaid")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
