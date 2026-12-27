import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowRightLeftIcon,
  CopyIcon,
  InfoIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import {
  EmptyState,
  ListError,
  MobileDataCard,
  ProtocolBadge,
} from "@/components/common";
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
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  MeForward,
  MeForwardQuota,
  MeSummary,
} from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { errorText, isNotFound } from "@/lib/errors";
import { blockedReasonText } from "@/lib/blockedReason";
import { isApplySavedFailureError } from "@/lib/useApplyPendingWatcher";
import { formatForwardTarget } from "@/lib/forwards";
import {
  FORWARD_COLUMNS,
  forwardCellClass,
  forwardHeadClass,
} from "@/lib/meForwardsTable";
import { forwardBillingNotice } from "@/lib/meForwardBilling";
import { resolveForwardServers } from "@/lib/meResources";
import {
  createGate,
  entryLabel,
  forwardServersReason,
  type CreateBlocker,
} from "@/lib/myForwards";
import { useFocusReturn } from "@/lib/focusReturn";
import {
  useDeleteMyForward,
  useMyForwards,
  useUpdateMyForward,
} from "@/lib/queries";
import { useIsDesktop } from "@/lib/useIsDesktop";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";
import { MyForwardFormDialog } from "@/components/me/MyForwardFormDialog";
import { ContactAdminText } from "@/components/me/ContactAdminLink";

async function copyEntryAddress(address: string) {
  if (await copyText(address)) {
    toast.success(t("me.forwards.copied"));
  } else {
    toast.error(t("me.forwards.copyError"));
  }
}

/**
 * 新建被拦下时的标题 / 说明键；与 `CreateBlocker` 一一对应，
 * 让「禁用按钮」和「卡片内联说明」永远用同一句话。
 */
const BLOCKER_KEYS: Record<CreateBlocker, { title: string; desc: string }> = {
  unsupported: {
    title: "me.forwards.unsupportedTitle",
    desc: "me.forwards.unsupportedDesc",
  },
  stock: {
    title: "me.forwards.stockTitle",
    desc: "me.forwards.stockDesc",
  },
  exhausted: {
    title: "me.forwards.exhaustedTitle",
    desc: "me.forwards.exhaustedDesc",
  },
  "no-availability": {
    title: "me.forwards.noServersTitle",
    desc: "me.forwards.noServersDesc",
  },
};

const CREATE_REASON_ID = "my-forwards-create-reason";

/**
 * 配额徽章：`3 / 5 条`；`limit <= 0` 的存量态改写为「存量 2 条」，
 * 绝不出现 `2 / 0`。单位由词典给出（英文 `3 of 5`）。
 */
function QuotaBadge({
  quota,
  kind,
  itemCount,
}: {
  quota: MeForwardQuota;
  kind: "ratio" | "stock";
  itemCount: number;
}) {
  const { t } = useI18n();

  if (kind === "stock") {
    return (
      <Badge
        variant="secondary"
        className="type-micro font-normal tabular-nums"
        aria-label={t("me.forwards.quotaStockAria", { used: itemCount })}
      >
        {t("me.forwards.quotaStock", { used: itemCount })}
      </Badge>
    );
  }

  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      {t("me.forwards.quotaLabel")}
      <Badge
        variant="secondary"
        className="type-micro font-normal tabular-nums"
        aria-label={t("me.forwards.quotaAria", {
          used: quota.used,
          limit: quota.limit,
        })}
      >
        {t("me.forwards.quotaValue", {
          used: quota.used,
          limit: quota.limit,
        })}
      </Badge>
    </span>
  );
}

/**
 * 「计费」开关 + 可见状态 / 原因。
 *
 * 成员自助转发固定计费，只有管理员能关闭；原因不能只藏在
 * `title` / `aria-label`（触屏和键盘用户看不到 hover）。开关旁始终显示
 * 当前状态（计费中 / 不计费）和原因；关闭计费时显示「管理员已关闭」，
 * 不能误写成「仅管理员可关闭」。`aria-label` 保留完整操作 / 原因。
 */
function BillingSwitch({ forward }: { forward: MeForward }) {
  const { t } = useI18n();
  const update = useUpdateMyForward();
  const address = entryLabel(forward);
  const countTraffic = Boolean(forward.count_traffic);
  const billing = forwardBillingNotice(countTraffic);

  return (
    <div className="flex items-center justify-center gap-2">
      <Switch
        size="sm"
        className="after:-inset-x-3.5 after:-inset-y-4"
        checked={countTraffic}
        disabled={update.isPending || countTraffic}
        title={t(
          countTraffic
            ? "me.forwards.countTrafficLockedHint"
            : "me.forwards.countTrafficHint",
        )}
        aria-label={t(
          countTraffic
            ? "me.forwards.countTrafficLockedAria"
            : "me.forwards.countTrafficOnAria",
          { address },
        )}
        onCheckedChange={(checked) => {
          update.mutate(
            { id: forward.id, count_traffic: checked },
            {
              onSuccess: () => {
                toast.success(
                  checked
                    ? t("me.forwards.countTrafficOnToast", { address })
                    : t("me.forwards.countTrafficOffToast", { address }),
                );
              },
              onError: (error) => {
                if (isApplySavedFailureError(error)) return;
                toast.error(
                  errorText(error, t("me.forwards.countTrafficError")),
                );
              },
            },
          );
        }}
      />
      <span
        data-slot="billing-state"
        data-billing={billing.billing ? "on" : "off"}
        className={cn(
          "whitespace-nowrap text-xs leading-4",
          billing.billing ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {t(billing.stateKey)}
        <span aria-hidden="true" className="mx-1 text-muted-foreground">
          ·
        </span>
        <span className="type-micro text-muted-foreground">
          {t(billing.reasonKey)}
        </span>
      </span>
    </div>
  );
}

/** 「启用」开关：同上，只留开关，状态有 `aria-checked`。 */
function EnabledSwitch({ forward }: { forward: MeForward }) {
  const { t } = useI18n();
  const update = useUpdateMyForward();
  const address = entryLabel(forward);
  const enabled = Boolean(forward.enabled);

  return (
    <Switch
      size="sm"
      className="after:-inset-x-3.5 after:-inset-y-4"
      checked={enabled}
      disabled={update.isPending}
      aria-label={t("me.forwards.toggleAria", {
        action: enabled
          ? t("me.forwards.disableAction")
          : t("me.forwards.enableAction"),
        address,
      })}
      onCheckedChange={(checked) => {
        update.mutate(
          { id: forward.id, enabled: checked },
          {
            onSuccess: () => {
              toast.success(
                checked
                  ? t("me.forwards.enabledToast", { address })
                  : t("me.forwards.disabledToast", { address }),
              );
            },
            onError: (error) => {
              if (isApplySavedFailureError(error)) return;
              toast.error(errorText(error, t("me.forwards.toggleError")));
            },
          },
        );
      }}
    />
  );
}

/** 入口地址 + 复制：桌面表格与窄屏卡片共用同一段地址文案。 */
function EntryAddress({
  forward,
  className,
}: {
  forward: MeForward;
  className?: string;
}) {
  const { t } = useI18n();
  const address = entryLabel(forward);

  return (
    <div className={cn("flex min-w-0 items-center gap-1.5", className)}>
      <code
        className="min-w-0 truncate rounded-md bg-muted px-2 py-1 font-mono text-xs tabular-nums text-foreground/90"
        title={address}
      >
        {address}
      </code>
      <Button
        variant="ghost"
        size="icon-sm"
        className="shrink-0"
        aria-label={t("me.forwards.copyAria", { address })}
        title={t("common.copy")}
        disabled={address === "—"}
        onClick={() => void copyEntryAddress(address)}
      >
        <CopyIcon className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}

function DeleteForwardButton({
  forward,
  onDelete,
}: {
  forward: MeForward;
  onDelete: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  const address = entryLabel(forward);
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={t("me.forwards.removeAria", { address })}
      title={t("common.delete")}
      onClick={(event) => onDelete(event.currentTarget)}
    >
      <Trash2Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
    </Button>
  );
}

/**
 * 阻断警示：优先把 `blocked_code` 走 errors 词典翻译，词典缺译文 / 模板
 * 含占位符时回落到后端 `blocked_reason`，不直接只信可能仅中文的 reason。
 */
function ForwardBlockedNotice({ forward }: { forward: MeForward }) {
  const { t } = useI18n();
  const blocked = blockedReasonText(forward);
  if (!blocked) return null;
  return (
    <p
      data-slot="me-forward-blocked"
      role="status"
      className="mt-1 flex items-start gap-1 text-xs text-warning"
    >
      <TriangleAlertIcon
        className="mt-0.5 size-3.5 shrink-0"
        aria-hidden="true"
      />
      <span className="min-w-0 break-words">
        <span className="font-medium">{t("me.forwards.blocked")}</span>
        <span aria-hidden="true"> · </span>
        {blocked}
      </span>
    </p>
  );
}

/**
 * 桌面行：入口 / 目标 / 协议 / 计费 / 启用 / 操作。
 *
 * 五列都是单行内容，行高保持 40px 基线；入口的服务器名收进同一行的
 * 次要文本，不再换行撑高表格。
 */
function ForwardRow({
  forward,
  onDelete,
}: {
  forward: MeForward;
  onDelete: (trigger: HTMLButtonElement) => void;
}) {
  const target = formatForwardTarget(forward.target_host, forward.target_port);

  return (
    <TableRow>
      <TableCell className={cn("px-4", forwardCellClass("entry"))}>
        <div className="flex min-w-0 items-center gap-1.5">
          <EntryAddress forward={forward} />
          <span
            className="min-w-0 truncate text-xs font-normal text-muted-foreground"
            title={forward.server_name || "—"}
          >
            {forward.server_name || "—"}
          </span>
        </div>
      </TableCell>
      <TableCell
        className={cn("px-4 text-muted-foreground", forwardCellClass("target"))}
      >
        <span className="block truncate" title={target}>
          {target}
        </span>
        <ForwardBlockedNotice forward={forward} />
      </TableCell>
      <TableCell className={cn("px-4", forwardCellClass("protocol"))}>
        <ProtocolBadge protocol={forward.protocol} />
      </TableCell>
      <TableCell className={cn("px-4", forwardCellClass("billing"))}>
        <div className="flex justify-center">
          <BillingSwitch forward={forward} />
        </div>
      </TableCell>
      <TableCell className={cn("px-4", forwardCellClass("enabled"))}>
        <div className="flex justify-center">
          <EnabledSwitch forward={forward} />
        </div>
      </TableCell>
      <TableCell className={cn("px-4", forwardCellClass("actions"))}>
        <div className="flex justify-end">
          <DeleteForwardButton forward={forward} onDelete={onDelete} />
        </div>
      </TableCell>
    </TableRow>
  );
}

/**
 * 窄屏卡片：入口为标题（含复制），服务器为副标题，字段带明确标签。
 * 开关仍是同一个控件，只靠标签区分「计费 / 启用」。
 */
function ForwardCard({
  forward,
  onDelete,
}: {
  forward: MeForward;
  onDelete: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  const target = formatForwardTarget(forward.target_host, forward.target_port);

  return (
    <MobileDataCard
      title={<EntryAddress forward={forward} />}
      subtitle={forward.server_name || "—"}
      subtitleMono={false}
      actions={
        <DeleteForwardButton forward={forward} onDelete={onDelete} />
      }
      fields={[
        {
          label: t("me.forwards.columns.target"),
          value: <span className="font-mono tabular-nums">{target}</span>,
        },
        {
          label: t("me.forwards.columns.protocol"),
          value: <ProtocolBadge protocol={forward.protocol} />,
        },
        {
          label: t("me.forwards.columns.billing"),
          value: <BillingSwitch forward={forward} />,
        },
        {
          label: t("me.forwards.columns.enabled"),
          value: <EnabledSwitch forward={forward} />,
        },
      ]}
    >
      <ForwardBlockedNotice forward={forward} />
    </MobileDataCard>
  );
}

/**
 * 「我的转发」区块：列表 + 配额 + 新建 / 启停 / 删除。
 *
 * 四态：skeleton / 空态 / 错误 / 正常，但「空」不是一刀切：
 * - 套餐不支持（limit <= 0）且没有存量：只给不支持空态并隐藏新建；
 * - 套餐不支持但还有存量：保留列表，只禁用新建，徽章改成「存量 N 条」；
 * - 有配额但没有授权服务器：禁用新建并在卡片内联说明原因；
 * - 配额用尽：保留列表，新建禁用并说明删除后可再建。
 */
export function MyForwardsCard({ summary }: { summary: MeSummary }) {
  useI18n();
  const isDesktop = useIsDesktop();
  const forwards = useMyForwards();
  const remove = useDeleteMyForward();
  const [formOpen, setFormOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<MeForward | null>(null);
  const focusReturn = useFocusReturn<HTMLButtonElement>();
  const createButtonRef = useRef<HTMLButtonElement>(null);

  const data = forwards.data;
  const items = data?.items ?? [];
  const quota = data?.quota ?? null;
  const servers = resolveForwardServers(summary.forward_servers, data);
  /*
   * 空 `forward_servers` 的解释：新后端返回 `forward_servers_reason`
   * （`forward_servers_empty` / `forward_limit_zero`），旧后端没有该字段。
   * 读到 `forward_limit_zero` 时即使旧列表里还残留服务器也按「不可新建」处理；
   * 读不到就回落 U1 的 `servers.length`。
   */
  const serversReason = forwardServersReason(summary.forward_servers_reason);
  const availableCount =
    serversReason === "no-limit" ? 0 : servers.length;
  const gate = createGate({
    quota,
    itemCount: items.length,
    availableCount,
  });
  const reason = gate.blocker ? BLOCKER_KEYS[gate.blocker] : null;
  const reasonText = reason ? t(reason.desc) : null;

  const loadError = isNotFound(forwards.error)
    ? t("me.apiNotReady")
    : errorText(forwards.error, t("me.forwards.loadError"));

  return (
    <Card data-slot="me-forwards-card" className="gap-4">
      <CardHeader className="card-header-stack">
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <ArrowRightLeftIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          {t("me.forwards.title")}
        </CardTitle>
        <CardDescription className="text-xs">
          {t("me.forwards.desc")}
        </CardDescription>
        {/* <sm 时动作换到标题下方，标题 / 说明保持整宽（U2）。 */}
        <CardAction className="flex flex-wrap items-center gap-2">
          {data && quota && gate.badge ? (
            <QuotaBadge
              quota={quota}
              kind={gate.badge}
              itemCount={items.length}
            />
          ) : null}
          {forwards.isPending ? (
            <Skeleton className="h-8 w-24" />
          ) : gate.blocker === "unsupported" ? null : (
            <Button
              ref={createButtonRef}
              size="sm"
              variant="outline"
              onClick={(event) => {
                focusReturn.rememberFromEvent(event);
                setFormOpen(true);
              }}
              disabled={!gate.creatable}
              aria-describedby={
                gate.creatable ? undefined : CREATE_REASON_ID
              }
              title={gate.creatable ? undefined : (reasonText ?? undefined)}
            >
              <PlusIcon className="size-3.5" aria-hidden="true" />
              {t("me.forwards.add")}
            </Button>
          )}
        </CardAction>
      </CardHeader>

      <CardContent aria-busy={forwards.isPending}>
        {forwards.isPending ? (
          <div className="space-y-3">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-12 w-full" />
            ))}
          </div>
        ) : forwards.isError ? (
          <ListError
            title={t("me.forwards.loadFailed")}
            message={loadError}
            retrying={forwards.isFetching}
            onRetry={() => void forwards.refetch()}
          />
        ) : gate.blocker === "unsupported" ? (
          <EmptyState
            icon={ArrowRightLeftIcon}
            title={t("me.forwards.unsupportedTitle")}
            description={<ContactAdminText text={t("me.forwards.unsupportedDesc")} />}
          />
        ) : items.length === 0 ? (
          gate.blocker && reason ? (
            // 用 id 关联禁用按钮；空态本身就是那句「为什么不能建」。
            <div id={CREATE_REASON_ID}>
              <EmptyState
                icon={ArrowRightLeftIcon}
                title={t(reason.title)}
                description={<ContactAdminText text={t(reason.desc)} />}
              />
            </div>
          ) : (
            <EmptyState
              icon={ArrowRightLeftIcon}
              title={t("me.forwards.emptyTitle")}
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={(event) => {
                    focusReturn.rememberFromEvent(event);
                    setFormOpen(true);
                  }}
                >
                  <PlusIcon className="size-3.5" aria-hidden="true" />
                  {t("me.forwards.add")}
                </Button>
              }
            />
          )
        ) : (
          <div className="space-y-3">
            {gate.blocker && reason ? (
              gate.blocker === "exhausted" ? (
                <Alert
                  id={CREATE_REASON_ID}
                  className="border-warning/25 bg-warning/10 text-warning"
                >
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertTitle>{t(reason.title)}</AlertTitle>
                  <AlertDescription className="text-warning">
                    <ContactAdminText text={t(reason.desc)} />
                  </AlertDescription>
                </Alert>
              ) : (
                <Alert id={CREATE_REASON_ID}>
                  <InfoIcon aria-hidden="true" />
                  <AlertTitle>{t(reason.title)}</AlertTitle>
                  <AlertDescription>
                    <ContactAdminText text={t(reason.desc)} />
                  </AlertDescription>
                </Alert>
              )
            ) : null}
            {isDesktop ? (
              <Table className="min-w-[760px]">
                <TableCaption className="sr-only">
                  {t("me.forwards.tableCaption")}
                </TableCaption>
                <TableHeader className="bg-muted/30">
                  <TableRow>
                    {FORWARD_COLUMNS.map((column) => (
                      <TableHead
                        key={column.key}
                        className={cn(
                          "h-9 px-4 text-xs font-[550] tracking-wide text-muted-foreground",
                          forwardHeadClass(column.key),
                        )}
                      >
                        {t(column.labelKey)}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((forward) => (
                    <ForwardRow
                      key={forward.id}
                      forward={forward}
                      onDelete={(trigger) => {
                        focusReturn.remember(trigger);
                        setDeleteTarget(forward);
                      }}
                    />
                  ))}
                </TableBody>
              </Table>
            ) : (
              <div className="space-y-3">
                {items.map((forward) => (
                  <ForwardCard
                    key={forward.id}
                    forward={forward}
                    onDelete={(trigger) => {
                      focusReturn.remember(trigger);
                      setDeleteTarget(forward);
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </CardContent>

      {formOpen ? (
        <MyForwardFormDialog
          open
          onOpenChange={(next) => {
            setFormOpen(next);
            if (!next) focusReturn.restore(createButtonRef.current);
          }}
          servers={servers}
          nodes={summary.nodes}
        />
      ) : null}

      {deleteTarget ? (
        <AlertDialog
          open
          onOpenChange={(next) => {
            if (!next && remove.isPending) return;
            if (!next) {
              setDeleteTarget(null);
              focusReturn.restore(createButtonRef.current);
            }
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogMedia className="bg-destructive/10 text-destructive">
                <Trash2Icon className="size-5" aria-hidden="true" />
              </AlertDialogMedia>
              <AlertDialogTitle>
                {t("me.forwards.deleteTitle")}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t("me.forwards.deleteDesc")}
                <span className="mt-2 block font-mono text-xs text-foreground/80">
                  {entryLabel(deleteTarget)}
                </span>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={remove.isPending}>
                {t("common.cancel")}
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive-solid"
                disabled={remove.isPending}
                onClick={(event) => {
                  event.preventDefault();
                  remove.mutate(deleteTarget.id, {
                    onSuccess: () => {
                      toast.success(t("me.forwards.deleted"));
                      setDeleteTarget(null);
                      focusReturn.restore(createButtonRef.current);
                    },
                    onError: (error) => {
                      if (isApplySavedFailureError(error)) {
                        setDeleteTarget(null);
                        return;
                      }
                      toast.error(
                        errorText(error, t("me.forwards.deleteError")),
                      );
                    },
                  });
                }}
              >
                {t("me.forwards.deleteAction")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </Card>
  );
}
