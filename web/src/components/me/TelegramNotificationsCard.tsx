import { useRef, useState } from "react";
import {
  BellRingIcon,
  Loader2Icon,
  SendIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { toast } from "sonner";
import { CopyButton, ListError } from "@/components/common";
import { StatusDot } from "@/components/me/StatusDot";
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
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ApiError } from "@/lib/api";
import type { TelegramBindCode, TelegramPrefKind } from "@/lib/api";
import { useFocusReturn } from "@/lib/focusReturn";
import { meErrorText } from "@/lib/meError";
import {
  TELEGRAM_PREF_KINDS,
  TELEGRAM_PREF_LABEL_KEYS,
  telegramCodeGroups,
  isTelegramBindUnavailable,
  telegramIdentity,
} from "@/lib/telegramBot";
import {
  useMeTelegram,
  useTelegramBindCode,
  useUnbindTelegram,
  useUpdateTelegramPrefs,
} from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

const CARD_SLOT = "me-telegram-card";

/**
 * 概览的「通知」卡：把用户自己的 chat 绑到独立的用户通知 Bot。
 *
 * - 未绑定：一句说明 + 连接按钮；点按钮才生成绑定码（10 分钟、单次），
 *   503 表示管理员没配置 Bot，显示「通知暂未开放」而不是给一个打不开的链接；
 * - 已绑定：身份（@username / 打码 chat）+ 状态点 + 解绑（二次确认），
 *   四个开关各自 PATCH 一类偏好，失败回滚并提示。
 *
 * 全部动作都直接作用于会话用户，没有 user_id 参数。
 */
export function TelegramNotificationsCard() {
  const { t, locale } = useI18n();
  const telegram = useMeTelegram();
  const bindCode = useTelegramBindCode();
  const unbind = useUnbindTelegram();
  const updatePrefs = useUpdateTelegramPrefs();

  const [bindOpen, setBindOpen] = useState(false);
  const [bindResult, setBindResult] = useState<TelegramBindCode | null>(null);
  /** 非 503 的绑定失败原因；503 单独用 `unavailable` 展示。 */
  const [bindError, setBindError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [checkHint, setCheckHint] = useState<string | null>(null);
  /** 检查连接状态失败时用 alert 样式展示，与「还没检测到」的中性提示区分。 */
  const [checkFailed, setCheckFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [unbindOpen, setUnbindOpen] = useState(false);
  const [unbindError, setUnbindError] = useState<string | null>(null);
  const unbindFocus = useFocusReturn<HTMLButtonElement>();
  // 绑定码弹窗没有 DialogTrigger：关闭时把焦点还给「连接 Telegram」。
  const connectRef = useRef<HTMLButtonElement>(null);
  const bindFocus = useFocusReturn<HTMLButtonElement>();
  // 解绑确认关闭时同样要有焦点可回。
  const unbindRef = useRef<HTMLButtonElement>(null);
  // 同步的在途闸门：开关在下次渲染置 disabled 之前，挡住同一 tick 的重复切换，
  // 保证同一类型的并发 PATCH 不会乱序回滚。
  const prefInFlight = useRef(false);

  async function startBind() {
    setBindError(null);
    setUnavailable(false);
    setCheckFailed(false);
    try {
      const result = await bindCode.mutateAsync({ locale });
      setBindResult(result);
      setCheckHint(null);
      setBindOpen(true);
    } catch (error) {
      // 503 只说明管理员还没启用 Bot，不是用户的错，给出明确出口。
      if (isTelegramBindUnavailable(error)) {
        setUnavailable(true);
        return;
      }
      const message = meErrorText(error, t("me.telegram.bind.error"));
      setBindError(message);
      toast.error(message);
    }
  }

  function closeBind() {
    setBindOpen(false);
    setBindResult(null);
    setCheckHint(null);
    setCheckFailed(false);
    bindFocus.restore(connectRef.current);
  }

  async function confirmConnected() {
    setChecking(true);
    setCheckHint(null);
    setCheckFailed(false);
    try {
      const result = await telegram.refetch();
      // React Query 的 refetch 默认不抛错：网络 / 服务端失败会 resolve 成
      // `{ error }`。必须显式识别，否则会被误报成「还没检测到连接」。
      if (result.error) {
        setCheckFailed(true);
        setCheckHint(
          meErrorText(result.error, t("me.telegram.bind.checkError")),
        );
        return;
      }
      if (result.data?.bound) {
        closeBind();
        toast.success(t("me.telegram.bind.success"));
      } else {
        setCheckHint(t("me.telegram.bind.notYet"));
      }
    } catch (error) {
      setCheckFailed(true);
      const message = meErrorText(error, t("me.telegram.bind.checkError"));
      setCheckHint(message);
    } finally {
      setChecking(false);
    }
  }

  function togglePref(kind: TelegramPrefKind, next: boolean) {
    if (prefInFlight.current) return;
    prefInFlight.current = true;
    updatePrefs.mutate(
      { kind, enabled: next },
      {
        onError: () => {
          // 缓存已由 hook 回滚；文案只说结果，不暴露后端中文原文。
          toast.error(t("me.telegram.prefs.error"));
        },
        onSettled: () => {
          prefInFlight.current = false;
        },
      },
    );
  }

  async function handleUnbind() {
    setUnbindError(null);
    try {
      await unbind.mutateAsync();
      setUnbindOpen(false);
      toast.success(t("me.telegram.unbind.success"));
    } catch (error) {
      const message = meErrorText(error, t("me.telegram.unbind.error"));
      setUnbindError(message);
      toast.error(message);
    }
  }

  // 旧后端没有这组接口：不渲染卡片，也不打扰用户。
  if (
    telegram.isError &&
    telegram.error instanceof ApiError &&
    telegram.error.status === 404
  ) {
    return null;
  }

  const header = (
    <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 pt-4 pb-3">
      <CardTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
        <BellRingIcon
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <span className="truncate">{t("me.telegram.title")}</span>
      </CardTitle>
    </CardHeader>
  );

  if (telegram.isPending) {
    return (
      <Card data-slot={CARD_SLOT} className="gap-0 py-0">
        {header}
        <CardContent className="px-4 pb-4">
          <Skeleton className="h-16 w-full rounded-xl" aria-busy="true" />
        </CardContent>
      </Card>
    );
  }

  if (telegram.isError) {
    return (
      <Card data-slot={CARD_SLOT} className="gap-0 py-0">
        {header}
        <CardContent className="px-4 pb-4">
          <ListError
            title={t("me.telegram.loadFailed")}
            message={meErrorText(
              telegram.error,
              t("me.telegram.loadError"),
            )}
            retrying={telegram.isFetching}
            onRetry={() => void telegram.refetch()}
          />
        </CardContent>
      </Card>
    );
  }

  const data = telegram.data;
  if (!data) return null;

  if (!data.bound) {
    return (
      <Card data-slot={CARD_SLOT} className="gap-0 py-0">
        {header}
        <CardContent className="space-y-3 px-4 pb-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="min-w-0 text-sm text-muted-foreground">
              {t("me.telegram.unboundDesc")}
            </p>
            <Button
              ref={connectRef}
              type="button"
              data-slot="me-telegram-connect"
              className="w-full shrink-0 sm:w-auto"
              disabled={bindCode.isPending}
              aria-busy={bindCode.isPending}
              onClick={(event) => {
                bindFocus.rememberFromEvent(event);
                void startBind();
              }}
            >
              {bindCode.isPending ? (
                <Loader2Icon
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <SendIcon className="size-4" aria-hidden="true" />
              )}
              {bindCode.isPending
                ? t("me.telegram.connecting")
                : t("me.telegram.connect")}
            </Button>
          </div>

          {unavailable ? (
            <p
              data-slot="me-telegram-unavailable"
              role="status"
              className="flex items-start gap-2 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-xs text-warning"
            >
              <TriangleAlertIcon
                className="mt-0.5 size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span>
                <span className="font-medium">{t("me.telegram.unavailable")}</span>
                <span className="mx-1">·</span>
                {t("me.telegram.unavailableHint")}
              </span>
            </p>
          ) : null}

          {bindError ? (
            <p
              data-slot="me-telegram-bind-error"
              role="alert"
              className="rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {bindError}
            </p>
          ) : null}
        </CardContent>

        <BindDialog
          open={bindOpen}
          result={bindResult}
          checking={checking}
          hint={checkHint}
          failed={checkFailed}
          onOpenChange={(next) => {
            if (!next) closeBind();
          }}
          onConfirm={() => void confirmConnected()}
        />
      </Card>
    );
  }

  const identity =
    telegramIdentity(data) ?? t("me.telegram.connected");

  return (
    <Card data-slot={CARD_SLOT} className="gap-0 py-0">
      {header}
      <CardContent className="px-4 pb-4">
        <div
          data-slot="me-telegram-bound"
          className="flex flex-wrap items-center gap-x-2 gap-y-2"
        >
          <StatusDot
            tone="online"
            label={t("me.telegram.connected")}
            className="ms-0.5"
          />
          <span
            data-slot="me-telegram-identity"
            className="min-w-0 truncate text-sm font-medium"
            title={identity}
          >
            {identity}
          </span>
          <span className="text-xs text-muted-foreground">
            {t("me.telegram.connected")}
          </span>
          <Button
            ref={unbindRef}
            type="button"
            data-slot="me-telegram-unbind"
            variant="outline"
            size="sm"
            className="ms-auto shrink-0"
            disabled={unbind.isPending}
            onClick={(event) => {
              unbindFocus.rememberFromEvent(event);
              setUnbindError(null);
              setUnbindOpen(true);
            }}
          >
            {unbind.isPending ? (
              <Loader2Icon
                className="size-3.5 animate-spin"
                aria-hidden="true"
              />
            ) : null}
            {t("me.telegram.unbind.action")}
          </Button>
        </div>

        <div
          role="group"
          aria-label={t("me.telegram.prefs.aria")}
          className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2"
        >
          {TELEGRAM_PREF_KINDS.map((kind) => {
            const id = `me-telegram-pref-${kind}`;
            const checked = data.prefs[kind] === true;
            // 偏好切换按 scope 串行：只要还有请求在途（含排队的切换），就禁用
            // 整组开关，避免并发乐观更新互相覆盖 / 回滚到旧快照。
            const prefBusy = updatePrefs.isPending;
            const pending = prefBusy && updatePrefs.variables?.kind === kind;
            return (
              <div
                key={kind}
                data-slot="me-telegram-pref"
                data-kind={kind}
                data-checked={checked ? "true" : "false"}
                className={cn(
                  "flex items-center justify-between gap-3 rounded-lg border bg-muted/20 px-3 py-2.5",
                  pending && "opacity-80",
                )}
              >
                <Label
                  htmlFor={id}
                  className="min-w-0 cursor-pointer truncate text-sm font-normal"
                >
                  {t(TELEGRAM_PREF_LABEL_KEYS[kind])}
                </Label>
                <Switch
                  id={id}
                  checked={checked}
                  disabled={prefBusy}
                  aria-busy={pending}
                  onCheckedChange={(next) => togglePref(kind, next === true)}
                />
              </div>
            );
          })}
        </div>
      </CardContent>

      <AlertDialog
        open={unbindOpen}
        onOpenChange={(next) => {
          if (!next && unbind.isPending) return;
          setUnbindOpen(next);
          if (!next) {
            setUnbindError(null);
            unbindFocus.restore(unbindRef.current);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <BellRingIcon className="size-5" aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>{t("me.telegram.unbind.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("me.telegram.unbind.desc")}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {unbindError ? (
            <p
              role="alert"
              className="rounded-lg bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-destructive"
            >
              {unbindError}
            </p>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={unbind.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              data-slot="me-telegram-unbind-confirm"
              variant="destructive-solid"
              disabled={unbind.isPending}
              aria-busy={unbind.isPending}
              onClick={(event) => {
                event.preventDefault();
                void handleUnbind();
              }}
            >
              {unbind.isPending ? (
                <Loader2Icon
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {unbind.isPending
                ? t("me.telegram.unbind.pending")
                : t("me.telegram.unbind.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

interface BindDialogProps {
  open: boolean;
  result: TelegramBindCode | null;
  checking: boolean;
  hint: string | null;
  /** `hint` 是检查失败（而不是「尚未检测到绑定」）。 */
  failed: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

/** 绑定码弹窗：6 位一组展示、复制原始 code、深链新窗口打开。 */
function BindDialog({
  open,
  result,
  checking,
  hint,
  failed,
  onOpenChange,
  onConfirm,
}: BindDialogProps) {
  const { t, locale } = useI18n();
  const expires = result
    ? new Date(result.expires_at * 1000).toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

  return (
    <Dialog
      open={open && result !== null}
      onOpenChange={onOpenChange}
    >
      {result ? (
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("me.telegram.bind.title")}</DialogTitle>
            <DialogDescription>{t("me.telegram.bind.desc")}</DialogDescription>
          </DialogHeader>

          <div className="rounded-lg border bg-muted/30 px-3 py-4 text-center">
            <p className="text-xs text-muted-foreground">
              {t("me.telegram.bind.codeLabel")}
            </p>
            <p
              data-slot="me-telegram-code"
              aria-label={result.code}
              title={result.code}
              className="mt-1 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 font-mono text-base leading-relaxed"
            >
              {telegramCodeGroups(result.code).map((group, index) => (
                <span key={`${group}-${index}`} className="inline-block">
                  {group}
                </span>
              ))}
            </p>
            <p
              data-slot="me-telegram-code-expires"
              className="mt-1 text-xs text-muted-foreground"
            >
              {t("me.telegram.bind.expires", { time: expires })}
            </p>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row">
            <Button asChild className="flex-1">
              <a
                data-slot="me-telegram-deep-link"
                href={result.deep_link}
                target="_blank"
                rel="noopener noreferrer"
              >
                <SendIcon className="size-4" aria-hidden="true" />
                {t("me.telegram.bind.open")}
              </a>
            </Button>
            <CopyButton
              value={result.code}
              label={t("me.telegram.bind.copy")}
              variant="outline"
              className="justify-center sm:w-auto"
            />
          </div>

          {hint ? (
            <p
              data-slot="me-telegram-check-hint"
              role={failed ? "alert" : "status"}
              className={
                failed
                  ? "rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  : "rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-xs text-warning"
              }
            >
              {hint}
            </p>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {t("me.telegram.bind.close")}
            </Button>
            <Button
              type="button"
              data-slot="me-telegram-check"
              disabled={checking}
              aria-busy={checking}
              onClick={onConfirm}
            >
              {checking ? (
                <Loader2Icon
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {checking
                ? t("me.telegram.bind.checking")
                : t("me.telegram.bind.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
