import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { TriangleAlertIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContactAdminText } from "@/components/me/ContactAdminLink";
import {
  RENEWAL_NOTICE_TTL_MS,
  dismissalActive,
  readRenewalDismissal,
  renewalNotice,
  writeRenewalDismissal,
  type RenewalDismissal,
  type RenewalExpiryPackage,
  type RenewalNotice,
} from "@/lib/meRenewalNotice";
import { cn } from "@/lib/utils";
import { useI18n, type TFunction } from "@/i18n";

/** 读取关闭记录；隐私模式 / 存储被禁用时当作没关闭过。 */
function readDismissal(userId: string): RenewalDismissal | null {
  if (typeof window === "undefined") return null;
  try {
    return readRenewalDismissal(window.localStorage, userId);
  } catch {
    return null;
  }
}

/** 写入关闭记录；写不进去也不能让按钮看起来没反应，内存状态仍会隐藏。 */
function persistDismissal(
  userId: string,
  record: RenewalDismissal,
): void {
  try {
    writeRenewalDismissal(window.localStorage, userId, record);
  } catch {
    // ignore storage access errors
  }
}

/** 关闭时间；放在组件外，避免在渲染函数里直接调用 `Date.now()`。 */
function closeNow(): number {
  return Date.now();
}

function messageFor(t: TFunction, notice: RenewalNotice): string {
  switch (notice.kind) {
    case "expired":
      return t("me.renewal.expired");
    case "exhausted":
      return t("me.renewal.exhausted");
    case "expiring":
      return notice.daysLeft === 1
        ? t("me.renewal.expiringSoonOne")
        : t("me.renewal.expiringSoon", { days: notice.daysLeft });
    case "usage":
      return t("me.renewal.usageHigh", { percent: notice.percent });
  }
}

/**
 * 概览顶部（套餐卡上方）的续费提醒。
 *
 * 只负责展示与关闭；优先级判断在 `lib/meRenewalNotice.ts`。
 * - 渲染时才有高度，没有提醒 / 已关闭时不占空间；
 * - `role="status"` + `aria-live="polite"`，读屏会在提醒出现时播报；
 * - 关闭记录带 `kind`，24 小时内隐藏同一种提醒，条件升级会重新出现。
 * - 到期判断优先用 `usage.next_expires_at`，旧后端回退 `summary.packages`。
 */
export function MeRenewalNotice(props: {
  /** 当前登录用户：关闭状态按账号隔离，避免同浏览器换号后串用。 */
  userId: string;
  daysLeft: number | null | undefined;
  /** 套餐整体已过期（`usage.status === "expired"`）。 */
  expired?: boolean;
  nextExpiresAt?: number | null;
  packages?: readonly RenewalExpiryPackage[] | null;
  remainingBytes: number | null | undefined;
  usedBytes: number | null | undefined;
  limitBytes: number | null | undefined;
  /**
   * 续费 CTA 的去向：有上架套餐去商店；商店未开放 / 无商品时改为联系管理员，
   * 避免把用户送进一个空商店没有下一步。默认 `store`（兼容旧调用方）。
   */
  storeCta?: "store" | "contact";
}) {
  const { t } = useI18n();
  const { userId, storeCta = "store" } = props;
  const notice = renewalNotice(props);
  const [dismissal, setDismissal] = useState<RenewalDismissal | null>(
    () => readDismissal(userId),
  );
  const [now, setNow] = useState(() => Date.now());

  // 账号切换时重新读取该账号的关闭记录（调用方同时用 key 强制重挂载，
  // 这里作为兜底，避免旧账号的关闭状态被新账号继承）。
  useEffect(() => {
    setDismissal(readDismissal(userId));
    setNow(Date.now());
  }, [userId]);

  const dismissed = notice
    ? dismissalActive(dismissal, notice.kind, now)
    : false;
  const kind = notice?.kind;

  // 页面一直开着时，24 小时到点自动恢复；不要求用户刷新。
  useEffect(() => {
    if (!dismissal || dismissed || !kind || dismissal.kind !== kind) return;

    const remaining = dismissal.at + RENEWAL_NOTICE_TTL_MS - Date.now();
    if (remaining <= 0) return;

    const timer = window.setTimeout(
      () => setNow(Date.now()),
      remaining + 60,
    );
    return () => window.clearTimeout(timer);
  }, [dismissal, dismissed, kind]);

  if (!notice || dismissed) return null;

  const close = () => {
    const record = { kind: notice.kind, at: closeNow() };
    persistDismissal(userId, record);
    setDismissal(record);
    // `now` 可能停在挂载时刻；不推进的话 age 会是负数，判断仍算「未关闭」。
    setNow(record.at);
  };

  return (
    <div
      data-slot="me-renewal-notice"
      data-kind={notice.kind}
      data-tone={notice.tone}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={cn(
        // 固定最小高度：四种提醒在 390 下都至少两行高，避免切换条件时
        // 卡片位置上下跳；没有提醒时整个节点不渲染，不占空间。
        "flex min-h-12 max-sm:min-h-14 items-center gap-2 rounded-lg border px-3 py-2 text-sm",
        notice.tone === "destructive"
          ? "border-destructive/25 bg-destructive/5 text-destructive"
          : "border-warning/25 bg-warning/10 text-warning",
      )}
    >
      <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0" />
      <p
        data-slot="me-renewal-message"
        className="min-w-0 flex-1 text-pretty leading-5"
      >
        {messageFor(t, notice)}
      </p>
      {storeCta === "contact" ? (
        <span
          data-slot="me-renewal-contact"
          className="min-w-0 shrink text-start text-sm font-medium leading-5"
        >
          <ContactAdminText text={t("me.renewal.contactCta")} />
        </span>
      ) : (
        <Button asChild size="sm" variant="secondary" className="shrink-0">
          <Link to="/store" data-renewal-cta="true">
            {t("me.renewal.renewCta")}
          </Link>
        </Button>
      )}
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        data-slot="me-renewal-dismiss"
        aria-label={t("me.renewal.dismiss")}
        title={t("me.renewal.dismiss")}
        onClick={close}
        className="shrink-0 opacity-70 hover:opacity-100"
      >
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
}
