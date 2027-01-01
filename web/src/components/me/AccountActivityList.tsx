import { useRef, useState, type ReactNode } from "react";
import {
  DownloadIcon,
  Loader2Icon,
  LogInIcon,
  LogOutIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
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
import type {
  EnforcementEvent,
  LoginHistoryEntry,
  LoginSession,
  SubscriptionFetch,
} from "@/lib/api";
import {
  ACCOUNT_ACTIVITY_LIMIT,
  type AccountActivityItem,
} from "@/lib/accountActivity";
import { useFocusReturn } from "@/lib/focusReturn";
import { eventReasonLabels } from "@/lib/meEvents";
import {
  activityDateTime,
  activityTime,
  isNewClient,
  isNewDevice,
  isNewIp,
  loginDeviceLabel,
  subscriptionClientKey,
  textOrDash,
} from "@/lib/meActivity";
import { deviceSummary, ipLabel, lastSeenAt } from "@/lib/sessions";
import { formatRelativeTime } from "@/lib/time";
import { t, useI18n } from "@/i18n";

interface AccountActivityListProps {
  items: AccountActivityItem[];
  onRevoke: (session: LoginSession) => Promise<void> | void;
  revokingId?: string | null;
  /** 滚动列表的可访问名称；通常就是卡标题。 */
  label: string;
}

const ICON_TONE: Record<string, string> = {
  session: "bg-primary/10 text-primary",
  login: "bg-primary/10 text-primary",
  fetch: "bg-muted text-muted-foreground",
  removed: "bg-destructive/5 text-destructive",
  restored: "bg-success/5 text-success dark:bg-primary/10 dark:text-primary",
};

/**
 * 账户动态的统一时间线：登录、订阅拉取、断流 / 恢复混排在同一个列表里。
 *
 * 每条记录由「图标 / 色点 + 标题 + 关键信息 + 相对时间」组成：
 * - 会话行：设备、IP、登录时间、当前设备徽章，非当前设备可退出；
 * - 历史登录：浏览器 · OS、IP、新设备 / 新 IP 徽章，只读；
 * - 订阅拉取：客户端徽章、IP、新客户端徽章，只读；
 * - 断流 / 恢复：服务器与原因，只读。
 *
 * 列表最多 `ACCOUNT_ACTIVITY_LIMIT` 行，超出在卡内滚动；行内全部允许换行 /
 * 截断，390 下不会把时间或动作挤出卡片。
 */
export function AccountActivityList({
  items,
  onRevoke,
  revokingId,
  label,
}: AccountActivityListProps) {
  useI18n();
  const [target, setTarget] = useState<LoginSession | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusReturn = useFocusReturn<HTMLElement>();
  const confirming = target !== null && revokingId === target.id;

  /** 关闭确认框后把焦点还给触发按钮；被退出的行已移除时回退到列表本身。 */
  function closeConfirm() {
    setTarget(null);
    focusReturn.restore(listRef.current);
  }

  return (
    <>
      <ul
        ref={listRef}
        data-slot="me-account-activity-list"
        data-visible-rows={String(ACCOUNT_ACTIVITY_LIMIT)}
        tabIndex={0}
        aria-label={label}
        className="max-h-[420px] divide-y divide-border overflow-y-auto overscroll-y-contain rounded-xl border pb-1"
      >
        {items.map((item) => {
          if (item.kind === "session") {
            return (
              <SessionRow
                key={item.key}
                session={item.session}
                revoking={revokingId === item.session.id}
                onRevoke={(trigger) => {
                  focusReturn.remember(trigger);
                  setTarget(item.session);
                }}
              />
            );
          }
          if (item.kind === "login") {
            return <LoginRow key={item.key} entry={item.entry} />;
          }
          if (item.kind === "fetch") {
            return <FetchRow key={item.key} fetch={item.fetch} />;
          }
          return <EventRow key={item.key} event={item.event} />;
        })}
      </ul>

      <AlertDialog
        open={target !== null}
        onOpenChange={(next) => {
          if (!next && !confirming) closeConfirm();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/5 text-destructive">
              <LogOutIcon className="icon-lg" aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>{t("sessions.kickTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("sessions.kickDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={confirming}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              data-slot="session-revoke-confirm"
              variant="destructive-solid"
              disabled={confirming}
              aria-busy={confirming}
              onClick={(event) => {
                event.preventDefault();
                if (!target) return;
                const current = target;
                void (async () => {
                  try {
                    await onRevoke(current);
                  } finally {
                    closeConfirm();
                  }
                })();
              }}
            >
              {confirming ? (
                <Loader2Icon className="icon-sm animate-spin" aria-hidden="true" />
              ) : null}
              {confirming ? t("sessions.kicking") : t("sessions.kickConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function RowIcon({
  tone,
  children,
}: {
  tone: string;
  children: ReactNode;
}) {
  return (
    <span
      data-slot="me-account-activity-icon"
      data-tone={tone}
      className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-full ${ICON_TONE[tone] ?? ICON_TONE.fetch}`}
    >
      {children}
    </span>
  );
}

function RowTime({ at }: { at: number }) {
  const time = activityTime(at);
  return (
    <time
      data-slot="me-account-activity-time"
      dateTime={activityDateTime(at)}
      title={time.absolute}
      className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums"
    >
      {time.relative}
    </time>
  );
}

function NewBadge({
  slot,
  label,
  title,
}: {
  slot: string;
  label: string;
  title: string;
}) {
  return (
    <Badge
      data-slot={slot}
      variant="outline"
      title={title}
      className="h-5 shrink-0 border-warning/30 bg-warning/10 font-normal text-warning"
    >
      {label}
    </Badge>
  );
}

function SessionRow({
  session,
  revoking,
  onRevoke,
}: {
  session: LoginSession;
  revoking: boolean;
  onRevoke: (trigger: HTMLButtonElement) => void;
}) {
  const device = deviceSummary(session.user_agent);
  const ip = ipLabel(session.ip);
  const seen = lastSeenAt(session);
  const signedIn = formatRelativeTime(session.created_at);

  return (
    <li
      data-slot="me-account-activity-row"
      data-kind="session"
      data-session-id={session.id}
      data-current={session.current ? "true" : undefined}
      data-at={String(seen)}
      className="flex items-start gap-3 px-3 py-2.5"
    >
      <RowIcon tone="session">
        <LogInIcon className="size-3.5" aria-hidden="true" />
      </RowIcon>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span
            className="min-w-0 truncate text-sm font-medium"
            title={session.user_agent ?? undefined}
          >
            {device}
          </span>
          {session.current ? (
            <Badge
              data-slot="login-session-current"
              variant="outline"
              className="h-5 shrink-0 border-primary/20 bg-primary/10 font-normal text-primary"
            >
              {t("sessions.current")}
            </Badge>
          ) : null}
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <RowTime at={seen} />
            {session.current ? null : (
              <Button
                data-slot="session-revoke"
                variant="outline"
                size="sm"
                className="whitespace-nowrap"
                disabled={revoking}
                aria-label={t("sessions.kickAria", { device })}
                onClick={(event) => onRevoke(event.currentTarget)}
              >
                {revoking ? (
                  <Loader2Icon className="icon-sm animate-spin" aria-hidden="true" />
                ) : (
                  <LogOutIcon className="icon-sm" aria-hidden="true" />
                )}
                {revoking ? t("sessions.kicking") : t("sessions.kick")}
              </Button>
            )}
          </div>
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
          <span
            data-slot="me-account-activity-ip"
            className="min-w-0 truncate font-mono type-micro"
            title={ip === "—" ? t("sessions.unknownIp") : undefined}
          >
            {ip}
          </span>
          <span aria-hidden="true">·</span>
          <span>{t("sessions.signedInAt", { time: signedIn })}</span>
        </div>
      </div>
    </li>
  );
}

function LoginRow({ entry }: { entry: LoginHistoryEntry }) {
  const ip = textOrDash(entry.ip);
  return (
    <li
      data-slot="me-account-activity-row"
      data-kind="login"
      data-entry-id={entry.id}
      data-new-ip={isNewIp(entry.is_new_ip) ? "true" : undefined}
      data-new-device={isNewDevice(entry.is_new_device) ? "true" : undefined}
      data-at={String(entry.at)}
      className="flex items-start gap-3 px-3 py-2.5"
    >
      <RowIcon tone="login">
        <LogInIcon className="size-3.5" aria-hidden="true" />
      </RowIcon>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span
            className="min-w-0 truncate text-sm font-medium"
            title={entry.user_agent ?? undefined}
          >
            {loginDeviceLabel(entry.browser, entry.os, entry.user_agent)}
          </span>
          {isNewDevice(entry.is_new_device) ? (
            <NewBadge
              slot="me-login-history-new-device"
              label={t("me.loginHistory.newDevice")}
              title={t("me.loginHistory.newDeviceTitle")}
            />
          ) : null}
          {isNewIp(entry.is_new_ip) ? (
            <NewBadge
              slot="me-login-history-new-ip"
              label={t("me.loginHistory.newIp")}
              title={t("me.loginHistory.newIpTitle")}
            />
          ) : null}
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <RowTime at={entry.at} />
          </div>
        </div>
        <div className="mt-0.5 min-w-0 text-xs text-muted-foreground">
          <span
            data-slot="me-account-activity-ip"
            className="block truncate font-mono type-micro"
            title={entry.ip ?? t("sessions.unknownIp")}
          >
            {ip}
          </span>
        </div>
      </div>
    </li>
  );
}

function FetchRow({ fetch }: { fetch: SubscriptionFetch }) {
  const ip = textOrDash(fetch.ip);
  return (
    <li
      data-slot="me-account-activity-row"
      data-kind="fetch"
      data-fetch-id={fetch.id}
      data-client={fetch.client}
      data-new-client={isNewClient(fetch.is_new_client) ? "true" : undefined}
      data-at={String(fetch.fetched_at)}
      className="flex items-start gap-3 px-3 py-2.5"
    >
      <RowIcon tone="fetch">
        <DownloadIcon className="size-3.5" aria-hidden="true" />
      </RowIcon>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 truncate text-sm font-medium">
            {t("me.accountActivity.fetch")}
          </span>
          <Badge
            data-slot="me-account-activity-client"
            data-client={fetch.client}
            variant="outline"
            className="h-5 shrink-0 border-border bg-muted/40 font-normal text-muted-foreground"
          >
            {t(subscriptionClientKey(fetch.client))}
          </Badge>
          {isNewClient(fetch.is_new_client) ? (
            <NewBadge
              slot="me-subscription-fetch-new-client"
              label={t("me.subscription.activity.newClient")}
              title={t("me.subscription.activity.newClientTitle")}
            />
          ) : null}
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <RowTime at={fetch.fetched_at} />
          </div>
        </div>
        <div className="mt-0.5 min-w-0 text-xs text-muted-foreground">
          <span
            data-slot="me-account-activity-ip"
            className="block truncate font-mono type-micro"
            title={fetch.ip ?? t("sessions.unknownIp")}
          >
            {ip}
          </span>
        </div>
      </div>
    </li>
  );
}

function EventRow({ event }: { event: EnforcementEvent }) {
  const removed = event.kind === "removed";
  const reasons = eventReasonLabels(event.reason, event.kind, t);
  return (
    <li
      data-slot="me-account-activity-row"
      data-kind="event"
      data-event-id={event.id}
      data-event-kind={event.kind}
      data-at={String(event.created_at)}
      className="flex items-start gap-3 px-3 py-2.5"
    >
      <RowIcon tone={removed ? "removed" : "restored"}>
        {removed ? (
          <TriangleAlertIcon className="size-3.5" aria-hidden="true" />
        ) : (
          <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
        )}
      </RowIcon>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 truncate text-sm font-medium">
            {t(removed ? "me.events.kind.removed" : "me.events.kind.restored")}
          </span>
          {reasons.length > 0 ? (
            <Badge
              data-slot="me-account-activity-reason"
              variant="outline"
              className="h-5 max-w-full border-border bg-muted/40 font-normal text-muted-foreground"
            >
              <span className="truncate">{reasons.join(" · ")}</span>
            </Badge>
          ) : null}
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <RowTime at={event.created_at} />
          </div>
        </div>
        <div className="mt-0.5 min-w-0 text-xs text-muted-foreground">
          <span
            data-slot="me-account-activity-server"
            className="block truncate"
            title={event.server_name || "—"}
          >
            {t("me.events.server", { name: event.server_name || "—" })}
          </span>
        </div>
      </div>
    </li>
  );
}
