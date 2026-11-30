import { useState } from "react";
import { toast } from "sonner";
import {
  CopyIcon,
  InfoIcon,
  Link2Icon,
  QrCodeIcon,
  RotateCcwIcon,
  ServerIcon,
} from "lucide-react";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useMeShellSummary } from "@/lib/meShell";
import { EmptyState } from "@/components/common";
import { SubscriptionQrDialog } from "@/components/subscriptions/SubscriptionQrDialog";
import type { MeSummary } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { errorText } from "@/lib/errors";
import { absoluteSubscriptionUrl } from "@/lib/meSubscription";
import { useResetSubscription } from "@/lib/queries";
import {
  DEFAULT_SUBSCRIPTION_FORMAT,
  SUBSCRIPTION_FORMAT_DESCRIPTIONS,
  SUBSCRIPTION_FORMATS,
  withSubscriptionFormat,
  type SubscriptionFormat,
} from "@/lib/subscriptionFormats";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { useI18n, t } from "@/i18n";

function SubscriptionCard({
  summary,
  onReset,
}: {
  summary: MeSummary;
  onReset: () => void;
}) {
  useI18n();
  const [format, setFormat] = useState<SubscriptionFormat>(
    DEFAULT_SUBSCRIPTION_FORMAT,
  );
  const [qrOpen, setQrOpen] = useState(false);
  const baseUrl = absoluteSubscriptionUrl(summary);
  const url = withSubscriptionFormat(baseUrl, format);

  async function handleCopy() {
    if (await copyText(url)) {
      toast.success(t("me.subscription.copied"));
    } else {
      toast.error(t("me.subscription.copyError"));
    }
  }

  return (
    <Card data-slot="me-subscription-card" className="gap-4">
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <Link2Icon className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{t("me.subscription.title")}</span>
        </CardTitle>
        <p
          data-slot="me-subscription-updated"
          className="shrink-0 text-xs text-muted-foreground"
          title={formatAbsoluteTime(summary.subscription?.updated_at)}
        >
          {t("me.subscription.updatedAt", {
            time: formatRelativeTime(summary.subscription?.updated_at),
          })}
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
          <code
            data-slot="me-subscription-address"
            className="order-1 min-w-0 flex-1 truncate whitespace-nowrap rounded-md bg-muted px-2.5 py-2 font-mono text-xs text-muted-foreground sm:order-2"
            title={url}
          >
            {url}
          </code>
          <div className="order-2 flex items-center gap-2 sm:contents">
            <div className="flex min-w-0 items-center gap-2 sm:order-1">
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {t("me.subscription.format")}
              </span>
              <Select
                value={format}
                onValueChange={(value) => setFormat(value as SubscriptionFormat)}
              >
                <SelectTrigger
                  size="sm"
                  data-slot="me-subscription-format"
                  className="h-10! w-[132px] text-xs sm:w-[150px]"
                  aria-label={t("me.subscription.formatAria")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="start">
                  {SUBSCRIPTION_FORMATS.map((item) => {
                    const description = SUBSCRIPTION_FORMAT_DESCRIPTIONS[item];
                    return (
                      <SelectItem
                        key={item}
                        value={item}
                        className="text-xs"
                        title={description ? t(description) : undefined}
                      >
                        {t(`subscriptions.formats.${item}`)}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>
            <div className="ms-auto flex shrink-0 items-center gap-2 sm:order-3 sm:ms-0">
              <Button
                data-slot="me-subscription-copy"
                size="sm"
                onClick={() => void handleCopy()}
              >
                <CopyIcon className="size-3.5" />
                {t("me.subscription.copy")}
              </Button>
              <Button
                data-slot="me-subscription-qr"
                variant="outline"
                size="sm"
                onClick={() => setQrOpen(true)}
              >
                <QrCodeIcon className="size-3.5" />
                {t("me.subscription.qr")}
              </Button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
            {t("me.subscription.hint")}
          </p>
          <Button variant="outline" size="sm" onClick={onReset}>
            <RotateCcwIcon className="size-3.5" />
            {t("me.subscription.reset")}
          </Button>
        </div>
      </CardContent>

      {qrOpen ? (
        <SubscriptionQrDialog
          open={qrOpen}
          onOpenChange={setQrOpen}
          username={summary.user.username}
          url={url}
        />
      ) : null}
    </Card>
  );
}

function NodesCard({ summary }: { summary: MeSummary }) {
  useI18n();
  // 三种「0 节点」的前提不同，文案必须跟着变：
  // - 断流/过期/停用：恢复后才有；
  // - 没有套餐：开通后才有；
  // - 套餐 active 但节点为 0：套餐范围本身没有可用节点，要找管理员检查。
  const unavailable = ["exhausted", "expired", "disabled"].includes(
    summary.usage.status,
  );
  const noPackage = summary.usage.status === "none";
  // 新后端把「范围内但无法生成配置」的节点单独计数；旧后端缺字段按 0 处理。
  const unavailableCount =
    typeof summary.nodes_unavailable === "number" &&
    Number.isFinite(summary.nodes_unavailable) &&
    summary.nodes_unavailable > 0
      ? Math.floor(summary.nodes_unavailable)
      : 0;

  return (
    <Card data-slot="me-nodes-card" className="gap-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <ServerIcon className="size-4 text-muted-foreground" />
          {t("me.nodes.title")}
        </CardTitle>
        <CardDescription className="text-xs">
          {t("me.nodes.desc")}
        </CardDescription>
        <CardAction>
          <Badge
            variant="secondary"
            className="type-micro font-normal text-muted-foreground tabular-nums"
          >
            {summary.nodes.length}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent>
        {summary.nodes.length === 0 ? (
          <EmptyState
            icon={ServerIcon}
            title={
              unavailable
                ? t("me.nodes.unavailable")
                : noPackage
                  ? t("me.nodes.empty")
                  : t("me.nodes.emptyActive")
            }
            description={
              unavailable
                ? t("me.nodes.unavailableDesc")
                : noPackage
                  ? t("me.nodes.emptyDesc")
                  : t("me.nodes.emptyActiveDesc")
            }
          />
        ) : (
          <ul
            data-slot="me-nodes-grid"
            className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3"
          >
            {summary.nodes.map((node) => (
              <li
                key={node.id}
                data-slot="me-node-tile"
                className="min-w-0 rounded-lg border border-border bg-muted/20 p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <span
                    className="min-w-0 truncate text-sm font-medium"
                    title={node.name}
                  >
                    {node.name}
                  </span>
                  <Badge
                    variant="outline"
                    className="shrink-0 border-transparent bg-primary/10 type-micro font-normal text-primary"
                  >
                    {node.protocol}
                  </Badge>
                </div>
                <span className="mt-1.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                  <ServerIcon className="size-3.5 shrink-0" />
                  <span className="truncate">{node.server_name || "—"}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {unavailableCount > 0 ? (
          <p className="mt-3 text-xs text-muted-foreground">
            {t(
              unavailableCount === 1
                ? "me.nodes.unavailableCountOne"
                : "me.nodes.unavailableCount",
              { n: unavailableCount },
            )}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function ResetSubscriptionDialog({
  open,
  onOpenChange,
  username,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  username: string;
}) {
  useI18n();
  const reset = useResetSubscription();

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && reset.isPending) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-warning/10 text-warning">
            <RotateCcwIcon className="size-5" />
          </AlertDialogMedia>
          <AlertDialogTitle>
            {t("me.subscription.resetTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("me.subscription.resetDesc")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={reset.isPending}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={reset.isPending}
            onClick={(event) => {
              event.preventDefault();
              reset.mutate(undefined, {
                onSuccess: () => {
                  toast.success(t("me.subscription.resetSuccess", { username }));
                  onOpenChange(false);
                },
                onError: (error) => {
                  toast.error(
                    errorText(error, t("me.subscription.resetError")),
                  );
                },
              });
            }}
          >
            {t("me.subscription.resetAction")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** 我的订阅：订阅链接（格式 / 复制 / 二维码 / 重置）+ 节点数 + 最近更新。 */
export default function MeSubscriptionPage() {
  useI18n();
  const summary = useMeShellSummary();
  const [resetOpen, setResetOpen] = useState(false);

  return (
    <div className="space-y-4">
      <SubscriptionCard summary={summary} onReset={() => setResetOpen(true)} />
      <NodesCard summary={summary} />
      <ResetSubscriptionDialog
        open={resetOpen}
        onOpenChange={setResetOpen}
        username={summary.user.username}
      />
    </div>
  );
}
