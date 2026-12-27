import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  CircleCheckIcon,
  Loader2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  APPLY_FOLLOW_TIMEOUT_MS,
  APPLY_POLL_INTERVAL_MS,
  applyFailuresFromResponse,
  applyInlineFailureFromResponse,
  applyWatchTargetsError,
  applyWatchTargetsFromResponse,
  applyWatchTargetsPhase,
  isApplyConfirmedResponse,
  isApplyOfflineResponse,
  isApplyPendingResponse,
  type ApplyProgressPhase,
  type ApplyWatch,
} from "@/lib/applyProgress";
import { queryKeys, useServers } from "@/lib/queries";
import {
  ApplyPendingContext,
  applyFailureFromError,
  useApplyPendingWatcher,
  type ApplyFailureSnapshot,
  type ApplyPendingController,
} from "@/lib/useApplyPendingWatcher";
import { useI18n } from "@/i18n";

/**
 * 全局唯一的 apply 等待状态。放在 AppShell 里挂一次，所有写路径 mutation
 * 通过 `useApplyPendingWatcher()` 上报；页面只需要渲染 `<ApplyPendingNotice />`。
 */
export function ApplyPendingProvider({
  canPollServers,
  children,
}: {
  canPollServers: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [watch, setWatch] = useState<ApplyWatch | null>(null);
  const [failure, setFailure] = useState<ApplyFailureSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const withinDeadline =
    watch !== null && now - watch.startedAt < APPLY_FOLLOW_TIMEOUT_MS;
  // 只有等待中且当前角色能读服务器列表时才轮询；普通用户没有 /servers
  // 权限，不能因为轮询拿到 403 把后台页面变成错误态。
  const serversQuery = useServers(
    canPollServers && withinDeadline ? APPLY_POLL_INTERVAL_MS : undefined,
    canPollServers,
    // 全局 Provider 不启用默认状态轮询：只按 apply 等待 / 升级状态轮询，
    // 避免管理员停在设置、用户等无关页面时也每 15 秒拉服务器列表。
    { poll: false },
  );
  const servers = serversQuery.data;
  // 链列表里的 hooks/拓扑弹层用的是打开时的列表快照：Agent 确认应用后
  // 必须让链查询（含 ["chains", ...] 前缀下的时延 / 可用率 / 拓扑）与
  // 服务器列表重新拉取，否则弹层一直显示保存前的旧拓扑。
  const invalidateChainViews = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.chains });
    void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
  }, [queryClient]);
  const phase: ApplyProgressPhase | "saved" | null = watch
    ? watch.passive
      ? "saved"
      : applyWatchTargetsPhase(watch, servers, now)
    : null;

  useEffect(() => {
    if (!watch || phase !== "pending") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [watch, phase]);

  useEffect(() => {
    if (!watch || phase === null) return;
    if (phase === "ok") {
      toast.success(t("applyWatch.successToast", { version: watch.version }));
      setWatch(null);
      invalidateChainViews();
    } else if (phase === "failed") {
      const error = applyWatchTargetsError(watch, servers);
      toast.error(
        t("applyWatch.failedToast", {
          version: watch.version,
          error: error ?? t("applyWatch.noError"),
        }),
      );
      setFailure({ version: watch.version, error });
      setWatch(null);
    }
  }, [watch, phase, servers, t, invalidateChainViews]);

  const track = useCallback(
    (response: unknown, fallbackServerId?: string) => {
      if (isApplyConfirmedResponse(response)) {
        setWatch(null);
        setFailure(null);
        invalidateChainViews();
        return true;
      }
      const failures = applyFailuresFromResponse(response);
      const inlineFailure = applyInlineFailureFromResponse(response);
      const pendingApply = isApplyPendingResponse(response);
      /*
       * 会员没有 `GET /servers` 权限（canPollServers=false）：不管写响应是
       * pending、200 + apply_failures，还是带失败结论，写库都已经成功。
       * 会员端只显示中性的「已保存 / 等待生效」，不暴露管理员侧的失败
       * 服务器列表，也不轮询 / 跑 30 秒超时。
       */
      if (!canPollServers) {
        if (!pendingApply && failures.length === 0 && !inlineFailure) return false;
        const targets = applyWatchTargetsFromResponse(response, fallbackServerId);
        const startedAt = Date.now();
        const version = Math.max(
          0,
          ...targets.map((target) => target.version),
          ...failures.map((failure) => failure.version ?? 0),
          inlineFailure?.version ?? 0,
        );
        setFailure(null);
        setWatch({
          version,
          startedAt,
          targets: [],
          offline: isApplyOfflineResponse(response),
          passive: !canPollServers,
        });
        setNow(startedAt);
        return true;
      }
      // 会员资格写路径写库成功后即使全部服务器 apply 失败也是 200：
      // `applied=false` + `apply_failures`。管理员看到失败列表红框；
      // 失败服务器不再进入轮询目标，仍有 pending 的服务器才继续等。
      if (failures.length > 0) {
        const allTargets = applyWatchTargetsFromResponse(
          response,
          fallbackServerId,
        );
        const failedIds = new Set(failures.map((failure) => failure.serverId));
        const targets = allTargets.filter(
          (target) => !failedIds.has(target.serverId),
        );
        const startedAt = Date.now();
        const version = Math.max(
          0,
          ...failures.map((failure) => failure.version ?? 0),
          ...allTargets.map((target) => target.version),
        );
        setFailure({
          version,
          error: failures[0]?.error ?? null,
          failures,
        });
        if (pendingApply && targets.length > 0) {
          setWatch({
            version,
            startedAt,
            targets,
            offline: isApplyOfflineResponse(response),
          });
          setNow(startedAt);
        } else {
          setWatch(null);
        }
        return true;
      }
      if (inlineFailure) {
        setWatch(null);
        setFailure({
          version: inlineFailure.version,
          error: inlineFailure.error,
          status: inlineFailure.status,
        });
        return true;
      }
      if (!pendingApply) return false;
      const targets = applyWatchTargetsFromResponse(response, fallbackServerId);
      if (targets.length === 0) return false;
      const startedAt = Date.now();
      const version = Math.max(...targets.map((target) => target.version));
      setFailure(null);
      setWatch({
        version,
        startedAt,
        targets,
        offline: isApplyOfflineResponse(response),
        passive: false,
      });
      setNow(startedAt);
      return true;
    },
    [canPollServers, invalidateChainViews],
  );

  const trackError = useCallback(
    (error: unknown) => {
      const snapshot = applyFailureFromError(error);
      if (!snapshot) return;
      if (!canPollServers) {
        // 会员：502 也代表写库已成功，只显示中性「已保存，等待生效」，
        // 不把 apply_error 原文暴露给会员。
        const startedAt = Date.now();
        setFailure(null);
        setWatch({
          version: snapshot.version,
          startedAt,
          targets: [],
          passive: !canPollServers,
        });
        setNow(startedAt);
        void queryClient.invalidateQueries();
        return;
      }
      setWatch(null);
      setFailure(snapshot);
      // 502 apply.failed 代表「写库已成功、应用失败」：列表 / 服务器状态必须
      // 立即刷新，否则用户看到旧列表会重复创建同一对象。
      void queryClient.invalidateQueries();
    },
    [canPollServers, queryClient],
  );

  const dismiss = useCallback(() => {
    setWatch(null);
    setFailure(null);
  }, []);

  const value = useMemo<ApplyPendingController>(
    () => ({
      watch,
      phase,
      error:
        watch && phase === "failed"
          ? applyWatchTargetsError(watch, servers)
          : (failure?.error ?? null),
      failure,
      track,
      trackError,
      dismiss,
    }),
    [watch, phase, failure, servers, track, trackError, dismiss],
  );

  return (
    <ApplyPendingContext.Provider value={value}>
      {children}
    </ApplyPendingContext.Provider>
  );
}

/**
 * 写路径 apply 的全局提示：等待中（warning）、30s 超时（destructive）、
 * 失败（destructive 红框 + 原样 apply_error）。成功 / 未开始时不渲染。
 */
export function ApplyPendingNotice({
  watcher,
}: {
  watcher?: ApplyPendingController;
} = {}) {
  const { t } = useI18n();
  const context = useApplyPendingWatcher();
  const current = watcher ?? context;
  const { watch, phase, failure, dismiss } = current;

  const failed = failure ?? null;
  const failedFromWatch =
    !failed && watch && phase === "failed"
      ? { version: watch.version, error: current.error, failures: null }
      : null;
  const failedState = failed ?? failedFromWatch;

  if (failedState) {
    return (
      <Alert
        data-slot="apply-watch"
        data-phase="failed"
        variant="destructive"
        className="border-destructive/40 bg-destructive/5 text-destructive"
      >
        <TriangleAlertIcon aria-hidden="true" />
        <AlertTitle>
          {failedState.version > 0
            ? failedState.failures && failedState.failures.length > 0
              ? t("applyWatch.savedFailedTitle", {
                  version: failedState.version,
                })
              : t("applyWatch.failedTitle", { version: failedState.version })
            : t("applyWatch.failedTitlePlain")}
        </AlertTitle>
        <AlertDescription className="text-destructive">
          {failedState.failures && failedState.failures.length > 0 ? (
            <ul data-slot="apply-failures" className="space-y-2">
              {failedState.failures.map((failure, index) => (
                <li
                  key={`${failure.serverId}-${index}`}
                  data-slot="apply-failure-row"
                  data-server-id={failure.serverId || undefined}
                  className="rounded-md bg-destructive/5 p-2"
                >
                  <div className="mb-1 font-medium">
                    {failure.serverName || failure.serverId || "—"}
                    {failure.status ? ` · ${failure.status}` : ""}
                  </div>
                  <pre
                    data-slot="apply-error"
                    className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-normal"
                  >
                    {failure.error || t("applyWatch.noError")}
                  </pre>
                </li>
              ))}
            </ul>
          ) : (
            <pre
              data-slot="apply-error"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-destructive/5 p-2 font-mono text-[11px] leading-normal"
            >
              {failedState.error ?? t("applyWatch.noError")}
            </pre>
          )}
        </AlertDescription>
        <AlertAction>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("applyWatch.dismiss")}
            onClick={dismiss}
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  if (watch && phase === "saved") {
    return (
      <Alert data-slot="apply-watch" data-phase="saved" variant="default">
        <CircleCheckIcon aria-hidden="true" />
        <AlertTitle>{t("applyWatch.memberSavedTitle")}</AlertTitle>
        <AlertDescription className="text-muted-foreground">
          {t("applyWatch.memberSavedDesc")}
        </AlertDescription>
        <AlertAction>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("applyWatch.dismiss")}
            onClick={dismiss}
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  if (!watch || (phase !== "pending" && phase !== "timeout")) return null;
  const timedOut = phase === "timeout";
  const offline = watch.offline === true;

  return (
    <Alert
      data-slot="apply-watch"
      data-phase={phase}
      data-offline={offline ? "true" : undefined}
      variant={timedOut ? "destructive" : "default"}
      className={
        timedOut
          ? "border-destructive/40 bg-destructive/5 text-destructive"
          : "border-warning/40 bg-warning/5 text-warning"
      }
    >
      {timedOut ? (
        <TriangleAlertIcon aria-hidden="true" />
      ) : (
        <Loader2Icon className="animate-spin" aria-hidden="true" />
      )}
      <AlertTitle>
        {timedOut
          ? t("applyWatch.timeoutTitle", { version: watch.version })
          : offline
            ? t("applyWatch.offlineTitle", { version: watch.version })
            : t("applyWatch.pendingTitle", { version: watch.version })}
      </AlertTitle>
      <AlertDescription
        className={timedOut ? "text-destructive" : "text-warning/90"}
      >
        {timedOut
          ? t("applyWatch.timeoutDesc", { version: watch.version })
          : offline
            ? t("applyWatch.offlineDesc", { version: watch.version })
            : t("applyWatch.pendingDesc")}
      </AlertDescription>
      <AlertAction>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("applyWatch.dismiss")}
          onClick={dismiss}
        >
          <XIcon />
        </Button>
      </AlertAction>
    </Alert>
  );
}
