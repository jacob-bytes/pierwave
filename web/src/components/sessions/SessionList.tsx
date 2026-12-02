import { useState } from "react";
import { Loader2Icon, LogOutIcon, MonitorSmartphoneIcon } from "lucide-react";
import { EmptyState, ListError } from "@/components/common";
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
import { Skeleton } from "@/components/ui/skeleton";
import type { LoginSession } from "@/lib/api";
import {
  deviceSummary,
  formatLastSeen,
  ipLabel,
  sortSessions,
} from "@/lib/sessions";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";

interface SessionListProps {
  sessions: LoginSession[];
  pending: boolean;
  error?: unknown;
  errorText?: string;
  onRetry: () => void;
  onRevoke: (session: LoginSession) => Promise<void> | void;
  revokingId?: string | null;
  /**
   * 用户端保护当前设备：当前会话行不显示退出按钮。
   * 管理员对话框保持原行为（管理员可能正在看自己的会话）。
   */
  protectCurrent?: boolean;
  emptyTitle?: string;
  emptyDesc?: string;
  /** 空态尺寸：用户端概览默认页面级（default），管理端弹窗可用 sm。 */
  emptySize?: "default" | "sm";
  /**
   * 只在「有数据」时把列表限高并卡内滚动（用户端概览用）。
   * 空态 / 错误态 / 加载态保持自然高度，不会被裁进限高框里。
   */
  scrollable?: boolean;
  /**
   * 数据态的限高 class；默认 320 / 360px。概览把登录设备与记录合并到
   * 一张卡后，给设备区单独收一档，避免整张卡超过 ~560px。
   */
  scrollClassName?: string;
  /** 滚动列表的可访问名称；读屏需要知道滚的是设备还是记录。 */
  listLabel?: string;
  className?: string;
}

type ConfirmTarget = { session: LoginSession } | null;

/**
 * 会话列表 + 踢出确认。用户端卡片与管理员对话框共用：
 * 列表四态、当前设备标记、破坏性操作确认都在这里保持一致。
 */
export function SessionList({
  sessions,
  pending,
  error,
  errorText,
  onRetry,
  onRevoke,
  revokingId,
  protectCurrent = false,
  emptyTitle,
  emptyDesc,
  emptySize = "sm",
  scrollable = false,
  scrollClassName,
  listLabel,
  className,
}: SessionListProps) {
  useI18n();
  const [target, setTarget] = useState<ConfirmTarget>(null);
  const rows = sortSessions(sessions);

  if (pending) {
    return (
      <div className={cn("space-y-2", className)} aria-busy="true">
        {[0, 1].map((index) => (
          <Skeleton key={index} className="h-20 w-full rounded-xl" />
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <ListError
        title={t("sessions.loadFailed")}
        message={errorText ?? t("sessions.loadError")}
        onRetry={onRetry}
        className={className}
      />
    );
  }

  if (rows.length === 0) {
    return (
      <EmptyState
        icon={MonitorSmartphoneIcon}
        title={emptyTitle ?? t("sessions.empty")}
        description={emptyDesc ?? t("sessions.emptyDesc")}
        size={emptySize}
        className={className}
      />
    );
  }

  const confirming = target ? revokingId === target.session.id : false;

  return (
    <div className={cn("space-y-2", className)}>
      {/*
        设备多时只滚列表本身（卡头在滚动区外）。`max-h` 到内容才触发滚动条；
        底部 `pb-2` 是滚到底时最后一行与容器下沿的呼吸位，避免被圆角 / 边框切边。
        `tabIndex=0` 让滚动区可被键盘聚焦（Safari 不会自动给滚动容器 Tab 停靠点），
        聚焦后方向键 / PageDown 可滚动；焦点环由 index.css 的统一规则提供。
      */}
      <ul
        data-slot={scrollable ? "session-list-scroll" : undefined}
        tabIndex={scrollable ? 0 : undefined}
        aria-label={listLabel}
        className={cn(
          "divide-y divide-border rounded-xl border",
          scrollable &&
            "overflow-y-auto overscroll-y-contain pb-2",
          scrollable &&
            (scrollClassName ?? "max-h-[320px] sm:max-h-[360px]"),
        )}
      >
        {rows.map((session) => {
          const revoking = revokingId === session.id;
          const device = deviceSummary(session.user_agent);
          const ip = ipLabel(session.ip);
          // 用户端：当前设备只能看，不能从这里退出；
          // 管理员端仍保留「退出当前设备」，但会跳登录页。
          const showRevoke = !(session.current && protectCurrent);
          return (
            <li
              key={session.id}
              data-slot="login-session-row"
              data-current={session.current ? "true" : undefined}
              className="flex flex-wrap items-start justify-between gap-3 px-3 py-3"
            >
              <div className="flex min-w-0 items-start gap-3">
                <div className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
                  <MonitorSmartphoneIcon className="icon-md" aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate text-sm font-medium">{device}</p>
                    {session.current ? (
                      <Badge
                        data-slot="login-session-current"
                        variant="outline"
                        className="border-primary/20 bg-primary/10 font-normal text-primary"
                      >
                        {t("sessions.current")}
                      </Badge>
                    ) : null}
                  </div>
                  <p
                    className="text-xs text-muted-foreground"
                    title={formatAbsoluteTime(session.created_at)}
                  >
                    {t("sessions.signedInAt", {
                      time: formatRelativeTime(session.created_at),
                    })}
                    {" · "}
                    {t("sessions.lastSeen", {
                      time: formatLastSeen(session),
                    })}
                  </p>
                  <p
                    data-slot="login-session-ip"
                    className="truncate font-mono type-micro text-muted-foreground"
                    title={ip === "—" ? t("sessions.unknownIp") : undefined}
                  >
                    {ip}
                  </p>
                </div>
              </div>
              {showRevoke ? (
                <Button
                  data-slot="session-revoke"
                  variant="outline"
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                  disabled={revoking}
                  aria-label={
                    session.current
                      ? t("sessions.kickCurrent")
                      : t("sessions.kickAria", { device })
                  }
                  onClick={() => setTarget({ session })}
                >
                  {revoking ? (
                    <Loader2Icon
                      className="icon-sm animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <LogOutIcon className="icon-sm" aria-hidden="true" />
                  )}
                  {revoking
                    ? t("sessions.kicking")
                    : session.current
                      ? t("sessions.kickCurrent")
                      : t("sessions.kick")}
                </Button>
              ) : null}
            </li>
          );
        })}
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
            <AlertDialogTitle>
              {target?.session.current
                ? t("sessions.kickCurrentTitle")
                : t("sessions.kickTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {target?.session.current
                ? t("sessions.kickCurrentDesc")
                : t("sessions.kickDesc")}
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
                    await onRevoke(current.session);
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
    </div>
  );
}
