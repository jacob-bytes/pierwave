import { useState } from "react";
import { toast } from "sonner";
import {
  CopyIcon,
  ExternalLinkIcon,
  Link2Icon,
  QrCodeIcon,
} from "lucide-react";
import {
  EmptyState,
  ListError,
} from "@/components/common";
import { RuleTemplateSelect } from "@/components/subscriptions/RuleTemplateSelect";
import { SubscriptionQrDialog } from "@/components/subscriptions/SubscriptionQrDialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, type RuleTemplate, type UserView } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { errorText } from "@/lib/errors";
import {
  ruleTemplateErrorText,
  subscriptionRuleTemplateName,
} from "@/lib/ruleTemplates";
import {
  SUBSCRIPTION_FORMAT_DESCRIPTIONS,
  SUBSCRIPTION_FORMATS,
  type SubscriptionFormat,
} from "@/lib/subscriptionFormats";
import { buildSubscriptionUrl } from "@/lib/subscriptionUrl";
import { isSecretDecryptError } from "@/lib/settingsSecrets";
import { useRuleTemplates, useSubscriptions } from "@/lib/queries";
import { t, useI18n } from "@/i18n";

interface UserSubscriptionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  user: UserView;
}

/** 后端可能暂时没有订阅接口：404 / secret 解不开都给专门的说明。 */
function subscriptionErrorText(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) {
    return t("subscriptions.unavailable");
  }
  if (isSecretDecryptError(error)) {
    return t("subscriptions.secretDecryptFailed");
  }
  return errorText(error, t("users.subscriptionSheet.loadError"));
}

/**
 * 单个用户的订阅抽屉：链接、格式、复制、二维码、规则模板。
 *
 * 订阅数据按用户名查询后只取当前用户这一行，不把全站列表塞进抽屉。
 * 没有套餐时后端仍会派生子订阅地址，但这里刻意不渲染链接/复制/二维码：
 * 空订阅对用户没有意义，显示出来只会被误当成可用配置。
 */
export function UserSubscriptionSheet({
  open,
  onOpenChange,
  user,
}: UserSubscriptionSheetProps) {
  useI18n();
  const [format, setFormat] = useState<SubscriptionFormat>("clash");
  const [ruleId, setRuleId] = useState("");
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const hasPackage = user.package_count > 0;
  const subscriptions = useSubscriptions(user.username.trim(), {
    // 没套餐就没有订阅可查：直接给事实边界，不请求全站列表。
    enabled: open && hasPackage,
  });
  const ruleTemplates = useRuleTemplates();
  const templates = ruleTemplates.data ?? [];
  const ruleTemplateError =
    ruleTemplates.isError && templates.length === 0
      ? ruleTemplateErrorText(ruleTemplates.error)
      : null;

  const row =
    subscriptions.data?.find((item) => item.id === user.id) ?? null;
  const packageCount = row?.package_count ?? user.package_count;
  const selectedTemplate: RuleTemplate | null = ruleId
    ? templates.find((item) => item.id === ruleId) ?? null
    : null;
  const url = row && packageCount > 0
    ? buildSubscriptionUrl(row, selectedTemplate, format)
    : null;

  async function copySubscription() {
    if (!url) return;
    if (await copyText(url)) {
      toast.success(t("subscriptions.copied", { username: user.username }));
    } else {
      toast.error(t("subscriptions.copyError"));
    }
  }

  function renderBody() {
    if (!hasPackage) {
      return (
        <div data-slot="user-subscription-empty">
          <EmptyState
            icon={Link2Icon}
            title={t("users.subscriptionSheet.noPackage")}
          />
        </div>
      );
    }

    if (subscriptions.isPending) {
      return (
        <div className="space-y-4" data-slot="user-subscription-loading">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-8 w-40" />
          <Skeleton className="h-8 w-52" />
        </div>
      );
    }

    if (subscriptions.isError) {
      return (
        <Card size="sm" className="py-0">
          <ListError
            title={t("users.subscriptionSheet.loadFailed")}
            message={subscriptionErrorText(subscriptions.error)}
            retrying={subscriptions.isFetching}
            onRetry={() => void subscriptions.refetch()}
          />
        </Card>
      );
    }

    if (!row) {
      // 有套餐却查不到这一行：不能假装成「无套餐」，按加载失败处理。
      return (
        <Card size="sm" className="py-0">
          <ListError
            title={t("users.subscriptionSheet.loadFailed")}
            message={t("users.subscriptionSheet.loadError")}
            retrying={subscriptions.isFetching}
            onRetry={() => void subscriptions.refetch()}
          />
        </Card>
      );
    }

    if (packageCount === 0 || !url) {
      return (
        <div data-slot="user-subscription-empty">
          <EmptyState
            icon={Link2Icon}
            title={t("users.subscriptionSheet.noPackage")}
          />
        </div>
      );
    }

    return (
      <div className="space-y-6" data-slot="user-subscription-content">
        <section className="space-y-2">
          <h3 className="text-sm font-medium">
            {t("users.subscriptionSheet.url")}
          </h3>
          <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              title={url}
              data-slot="user-subscription-url"
              className="block min-w-0 truncate font-mono text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
            >
              {url}
            </a>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                data-slot="user-subscription-copy"
                onClick={() => void copySubscription()}
              >
                <CopyIcon className="icon-sm" />
                {t("common.copy")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                data-slot="user-subscription-qr"
                onClick={() => setQrUrl(url)}
              >
                <QrCodeIcon className="icon-sm" />
                {t("subscriptions.qrTitle")}
              </Button>
              <Button
                asChild
                variant="outline"
                size="icon-sm"
                title={t("subscriptions.openTitle")}
              >
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={t("subscriptions.openAria", {
                    username: user.username,
                  })}
                >
                  <ExternalLinkIcon className="icon-sm" />
                </a>
              </Button>
            </div>
          </div>
        </section>

        <section className="space-y-2">
          <Label htmlFor="subscription-format">
            {t("subscriptions.formatLabel")}
          </Label>
          <Select
            value={format}
            onValueChange={(value) =>
              setFormat(value as SubscriptionFormat)
            }
          >
            <SelectTrigger
              id="subscription-format"
              size="sm"
              className="h-8 w-full sm:w-56 text-xs"
              aria-label={t("subscriptions.formatAria")}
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
          {format === "singbox" ? (
            <p
              data-slot="user-subscription-singbox-legacy"
              role="note"
              className="rounded-md border border-warning/25 bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning"
            >
              {t("subscriptions.formatDescriptions.singboxLegacyNotice")}
            </p>
          ) : null}
        </section>

        <section className="space-y-2">
          <h3 className="text-sm font-medium">
            {t("subscriptions.ruleTemplate")}
          </h3>
          <RuleTemplateSelect
            templates={templates}
            selected={selectedTemplate}
            effectiveName={subscriptionRuleTemplateName(row, t)}
            pending={ruleTemplates.isPending}
            error={ruleTemplateError}
            username={user.username}
            onSelect={setRuleId}
          />
        </section>
      </div>
    );
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-lg">
        <SheetHeader className="border-b border-border pr-12">
          <SheetTitle>{t("users.subscriptionSheet.title")}</SheetTitle>
          <SheetDescription>
            {user.username} · {user.short_code}
          </SheetDescription>
        </SheetHeader>
        <div
          className="flex-1 overflow-y-auto p-4"
          data-slot="user-subscription-sheet"
        >
          {renderBody()}
        </div>
      </SheetContent>

      {qrUrl ? (
        <SubscriptionQrDialog
          key={qrUrl}
          open
          username={user.username}
          url={qrUrl}
          onOpenChange={(next) => {
            if (!next) setQrUrl(null);
          }}
        />
      ) : null}
    </Sheet>
  );
}
