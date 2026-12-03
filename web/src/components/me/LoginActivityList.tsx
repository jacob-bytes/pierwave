import { useState } from "react";
import { Loader2Icon, LogOutIcon } from "lucide-react";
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
import type { LoginHistoryEntry, LoginSession } from "@/lib/api";
import {
  LOGIN_ACTIVITY_LIMIT,
  type LoginActivityItem,
} from "@/lib/loginActivity";
import {
  activityTime,
  isNewIp,
  loginDeviceLabel,
  textOrDash,
} from "@/lib/meActivity";
import {
  deviceSummary,
  formatLastSeen,
  ipLabel,
  lastSeenAt,
} from "@/lib/sessions";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { t, useI18n } from "@/i18n";

interface LoginActivityListProps {
  items: LoginActivityItem[];
  onRevoke: (session: LoginSession) => Promise<void> | void;
  revokingId?: string | null;
  /** 滚动列表的可访问名称；通常就是卡标题。 */
  label: string;
}

/**
 * 用户端「登录活动」的单一时间线：活跃会话行 + 历史登录行按时间倒序混排。
 *
 * 与会话列表（管理端弹窗）不同，这里只有一份列表、一个滚动区：
 * - 会话行：设备、IP、登录 / 最后活跃时间、当前设备徽章，非当前设备可退出；
 * - 历史行：浏览器 · OS、IP、时间、新 IP 徽章，没有动作；
 * - 列表最多 `LOGIN_ACTIVITY_LIMIT` 行，超出在卡内滚动。
 *
 * 当前设备永不出现退出按钮（用户端保护），退出其他设备在卡头。
 */
export function LoginActivityList({
  items,
  onRevoke,
  revokingId,
  label,
}: LoginActivityListProps) {
  useI18n();
  const [target, setTarget] = useState<LoginSession | null>(null);
  const confirming = target !== null && revokingId === target.id;

  return (
    <>
      {/*
        唯一的列表容器：`tabIndex=0` 让键盘可聚焦并滚动（Safari 不会自动
        给滚动容器 Tab 停靠点）；焦点环由 index.css 的统一规则提供。
      */}
      <ul
        data-slot="me-login-activity-list"
        data-visible-rows={String(LOGIN_ACTIVITY_LIMIT)}
        tabIndex={0}
        aria-label={label}
        className="max-h-[360px] divide-y divide-border overflow-y-auto overscroll-y-contain rounded-xl border pb-1 sm:max-h-[400px]"
      >
        {items.map((item) =>
          item.kind === "session" ? (
            <SessionRow
              key={item.key}
              session={item.session}
              revoking={revokingId === item.session.id}
              onRevoke={() => setTarget(item.session)}
            />
          ) : (
            <HistoryRow key={item.key} entry={item.entry} />
          ),
        )}
      </ul>

      <AlertDialog
        open={target !== null}
        onOpenChange={(next) => {
          if (!next && !confirming) setTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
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
              variant="destructive"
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
                    setTarget(null);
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

function SessionRow({
  session,
  revoking,
  onRevoke,
}: {
  session: LoginSession;
  revoking: boolean;
  onRevoke: () => void;
}) {
  const device = deviceSummary(session.user_agent);
  const ip = ipLabel(session.ip);
  const signedIn = t("sessions.signedInAt", {
    time: formatRelativeTime(session.created_at),
  });
  const lastSeen = t("sessions.lastSeen", {
    time: formatLastSeen(session),
  });
  // 390 第二行空间有限：英文用短标签，避免把最后活跃时间截成省略号。
  const lastSeenShort = t("sessions.lastSeenShort", {
    time: formatLastSeen(session),
  });

  return (
    <li
      data-slot="me-login-activity-row"
      data-kind="session"
      data-session-id={session.id}
      data-current={session.current ? "true" : undefined}
      /*
       * 390：两行——设备 + 徽章 + 动作 / `IP · 登录于 X · 最后活跃 Y`。
       * sm+：单行五列（设备、IP、登录于、最后活跃、动作），列宽固定，
       * 名字过长只截断设备列，不会把时间列挤成多行。
       */
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-1 sm:grid-cols-[minmax(0,1fr)_7.5rem_9rem_8.5rem_auto] sm:gap-x-4 sm:py-2"
    >
      <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2 max-sm:min-h-10">
        <p className="min-w-0 truncate text-sm font-medium">{device}</p>
        {session.current ? (
          <Badge
            data-slot="login-session-current"
            variant="outline"
            className="h-5 shrink-0 border-primary/20 bg-primary/10 font-normal text-primary"
          >
            {t("sessions.current")}
          </Badge>
        ) : null}
      </div>

      <p
        data-slot="login-session-ip"
        className="hidden min-w-0 truncate font-mono type-micro text-muted-foreground sm:col-start-2 sm:row-start-1 sm:block"
        title={ip === "—" ? t("sessions.unknownIp") : undefined}
      >
        {ip}
      </p>
      <p
        data-slot="login-session-signed-in"
        className="hidden min-w-0 truncate text-xs text-muted-foreground sm:col-start-3 sm:row-start-1 sm:block"
        title={formatAbsoluteTime(session.created_at)}
      >
        {signedIn}
      </p>
      <p
        data-slot="login-session-last-seen"
        className="hidden min-w-0 truncate text-xs text-muted-foreground sm:col-start-4 sm:row-start-1 sm:block"
        title={formatAbsoluteTime(lastSeenAt(session))}
      >
        {lastSeen}
      </p>

      {/* 当前设备只展示、不可从本卡退出。 */}
      {session.current ? null : (
        <Button
          data-slot="session-revoke"
          variant="outline"
          size="sm"
          className="col-start-2 row-start-1 justify-self-end whitespace-nowrap sm:col-start-5"
          disabled={revoking}
          aria-label={t("sessions.kickAria", { device })}
          onClick={onRevoke}
        >
          {revoking ? (
            <Loader2Icon className="icon-sm animate-spin" aria-hidden="true" />
          ) : (
            <LogOutIcon className="icon-sm" aria-hidden="true" />
          )}
          {revoking ? t("sessions.kicking") : t("sessions.kick")}
        </Button>
      )}

      <p
        data-slot="login-session-mobile-meta"
        className="col-span-2 row-start-2 min-w-0 truncate text-xs text-muted-foreground sm:hidden"
        title={`${ip} · ${signedIn} · ${lastSeen}`}
      >
        <span className="font-mono">{ip}</span>
        {" · "}
        {signedIn}
        {" · "}
        {lastSeenShort}
      </p>
    </li>
  );
}

function HistoryRow({ entry }: { entry: LoginHistoryEntry }) {
  const time = activityTime(entry.at);
  const ip = textOrDash(entry.ip);
  return (
    <li
      data-slot="me-login-activity-row"
      data-kind="history"
      data-entry-id={entry.id}
      data-new-ip={isNewIp(entry.is_new_ip) ? "true" : undefined}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-1 sm:grid-cols-[minmax(0,1fr)_7.5rem_9rem_8.5rem_auto] sm:gap-x-4 sm:py-2"
    >
      <span
        className="col-start-1 row-start-1 min-w-0 truncate text-sm font-medium"
        title={entry.user_agent ?? undefined}
      >
        {loginDeviceLabel(entry.browser, entry.os)}
      </span>

      <p
        data-slot="me-login-history-ip"
        className="hidden min-w-0 truncate font-mono type-micro text-muted-foreground sm:col-start-2 sm:row-start-1 sm:block"
        title={entry.ip ?? t("sessions.unknownIp")}
      >
        {ip}
      </p>
      <time
        data-slot="me-login-history-time"
        dateTime={new Date(entry.at * 1000).toISOString()}
        title={time.absolute}
        className="hidden text-right text-xs text-muted-foreground tabular-nums sm:col-start-4 sm:row-start-1 sm:block"
      >
        {time.relative}
      </time>

      {isNewIp(entry.is_new_ip) ? (
        <Badge
          data-slot="me-login-history-new-ip"
          variant="outline"
          title={t("me.loginHistory.newIpTitle")}
          className="col-start-2 row-start-1 h-5 justify-self-end border-warning/30 bg-warning/10 font-normal text-warning sm:col-start-5"
        >
          {t("me.loginHistory.newIp")}
        </Badge>
      ) : null}

      <p
        data-slot="me-login-history-mobile-meta"
        className="col-span-2 row-start-2 min-w-0 truncate text-xs text-muted-foreground sm:hidden"
        title={`${ip} · ${time.relative}`}
      >
        <span className="font-mono">{ip}</span>
        {" · "}
        {time.relative}
      </p>
    </li>
  );
}
