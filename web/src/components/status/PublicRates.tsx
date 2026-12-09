import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { PublicStatusServer } from "@/lib/api";
import {
  parsePublicRateMessage,
  publicRatesReconnectDelay,
  publicRatesWebSocketUrl,
  PublicRateStore,
  resolveServerRate,
  sumVisibleRates,
  type PublicRateEntry,
  type PublicRateStatus,
  type PublicRateTotals,
} from "@/lib/publicRates";

/**
 * 公开状态页的实时速率 Provider / 订阅钩子。
 *
 * 设计约束（需求原文）：
 * - **HTTP 先到，WS 只合并速率**：Provider 在 `GET /api/v1/public/status`
 *   成功后才挂载，服务器清单永远来自 HTTP 查询；
 * - **不整页 re-render**：速率放在一个稳定的外部 store 里。卡片用
 *   `useServerRate(id)` 订阅自己那一条；Hero 用 `usePublicRateTotals()` 订阅
 *   总和。没有速率变化的卡片不会重渲染；
 * - **断线 / 超限不打断页面**：连接失败只把状态切成 `fallback`，清空实时
 *   条目让卡片回退 HTTP，并按 1s→2s→4s…（上限 30s）重连；HTTP 的 20 秒
 *   轮询完全不受影响；
 * - **页面隐藏暂停**：`visibilitychange` 到 hidden 时关闭 socket 并停掉重连
 *   定时器，恢复可见时立即重连（首帧会整体替换 map）。
 *
 * 极轻的连接状态只通过 `data-realtime-status` 与一枚可选圆点表达，不新增
 * 可见说明文案。
 */

const StoreContext = createContext<PublicRateStore | null>(null);
const StatusContext = createContext<PublicRateStatus>("paused");

/**
 * 建立并维护公开速率 WebSocket。
 *
 * 返回的 store 在组件生命周期内稳定；`status` 只描述连接本身。
 * `enabled = false`（页面未开放 / 请求失败 / 没有节点）时不建立连接。
 */
export function usePublicRates(enabled: boolean): {
  store: PublicRateStore;
  status: PublicRateStatus;
} {
  // 懒初始化一次；store 在组件生命周期内稳定，不参与渲染。
  const [store] = useState(() => new PublicRateStore());
  const [status, setStatus] = useState<PublicRateStatus>(
    enabled ? "connecting" : "paused",
  );

  useEffect(() => {
    if (!enabled) {
      store.clear();
      setStatus("paused");
      return;
    }

    let socket: WebSocket | null = null;
    let retryTimer: number | null = null;
    let attempt = 0;
    let disposed = false;
    // 重连后的第一帧是新的全量快照：必须替换而不是合并，否则已经下线的
    // id 会一直留在 map 里。
    let awaitingSnapshot = true;

    const clearRetry = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const closeSocket = () => {
      const current = socket;
      socket = null;
      if (current === null) return;
      current.onopen = null;
      current.onmessage = null;
      current.onerror = null;
      current.onclose = null;
      try {
        current.close();
      } catch {
        // 关闭失败不影响重连；socket 已经被丢弃。
      }
    };

    const scheduleReconnect = () => {
      if (disposed || document.hidden) return;
      attempt += 1;
      clearRetry();
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, publicRatesReconnectDelay(attempt));
    };

    const fail = (failed: WebSocket) => {
      if (socket !== failed) return;
      socket = null;
      try {
        failed.close();
      } catch {
        // ignore
      }
      // 断线后不再展示冻结的最后一帧：立即回退到 HTTP 快照。
      store.clear();
      if (disposed) return;
      setStatus("fallback");
      scheduleReconnect();
    };

    const connect = () => {
      if (disposed || document.hidden) return;
      clearRetry();
      let next: WebSocket;
      try {
        next = new WebSocket(publicRatesWebSocketUrl(window.location));
      } catch {
        // 构造失败（CSP / 不支持）与 503 同一条回退路径：保留 HTTP 轮询。
        // 失败计数交给 scheduleReconnect 统一 +1，第一次重试仍是 1s。
        store.clear();
        setStatus("fallback");
        scheduleReconnect();
        return;
      }

      socket = next;
      awaitingSnapshot = true;
      setStatus(attempt === 0 ? "connecting" : "fallback");

      next.onopen = () => {
        if (socket !== next) return;
        awaitingSnapshot = true;
        setStatus("live");
      };

      next.onmessage = (event: MessageEvent) => {
        if (socket !== next) return;
        if (typeof event.data !== "string") return;
        const message = parsePublicRateMessage(event.data);
        if (message === null) return;
        // 收到第一帧才说明连接真的可用：在此之前的 open 不重置退避，
        // 避免「接受连接后立刻断开」的服务器把重连压在 1 秒上。
        attempt = 0;

        if (message.type === "rates") {
          if (awaitingSnapshot) {
            store.replace(message.servers);
            awaitingSnapshot = false;
          } else {
            store.merge(message.servers);
          }
          return;
        }

        // 理论上首帧一定是 rates；即使不是，也先把 stale map 清掉再应用
        // removed，避免重连后残留旧 id。
        if (awaitingSnapshot) {
          store.clear();
          awaitingSnapshot = false;
        }
        store.remove(message.ids);
      };

      // 浏览器通常在 error 之后还会发 close；两个入口共用 fail 的幂等判断。
      next.onerror = () => fail(next);
      next.onclose = () => fail(next);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        clearRetry();
        closeSocket();
        setStatus("paused");
        return;
      }
      attempt = 0;
      connect();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    if (document.hidden) {
      setStatus("paused");
    } else {
      connect();
    }

    return () => {
      disposed = true;
      clearRetry();
      closeSocket();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled, store]);

  return useMemo(() => ({ store, status }), [store, status]);
}

/**
 * 在页面内容外层挂载一次；卡片与 Hero 通过 context 读取同一个 store。
 *
 * `enabled` 由调用方根据「HTTP 快照是否就绪 / 页面是否开放」决定。
 */
export function PublicRatesProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const { store, status } = usePublicRates(enabled);

  return (
    <StoreContext.Provider value={store}>
      <StatusContext.Provider value={status}>
        {children}
      </StatusContext.Provider>
    </StoreContext.Provider>
  );
}

/** 单个订阅的稳定 no-op；Provider 之外（如独立渲染测试）也能安全调用。 */
const NOOP_SUBSCRIBE = () => () => {};

function useRateStore(): PublicRateStore | null {
  return useContext(StoreContext);
}

/**
 * 订阅一台服务器的实时速率。
 *
 * `getSnapshot` 返回 store 里稳定的 entry 对象：只有这台机器的速率真的变了，
 * React 才会重渲染这张卡片。离线 / removed / 断线时返回 `undefined`，
 * 由 `resolveServerRate` 回退 HTTP。
 */
export function useServerRate(serverId: string): PublicRateEntry | undefined {
  const store = useRateStore();

  const subscribe = useCallback(
    (listener: () => void) =>
      store === null ? NOOP_SUBSCRIBE() : store.subscribe(listener),
    [store],
  );
  const getSnapshot = useCallback(
    () => (store === null ? undefined : store.getEntry(serverId)),
    [store, serverId],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Hero 的总速率：在线节点按方向求和，实时值优先、缺方向回退 HTTP。
 *
 * 订阅的是 store 的修订号：任意速率的真实变化都会重算总和；没有变化时
 * store 不通知，Hero 也不重渲染。
 */
export function usePublicRateTotals(
  servers: readonly PublicStatusServer[],
): PublicRateTotals | null {
  const store = useRateStore();

  const subscribe = useCallback(
    (listener: () => void) =>
      store === null ? NOOP_SUBSCRIBE() : store.subscribe(listener),
    [store],
  );
  const getSnapshot = useCallback(
    () => (store === null ? 0 : store.getRevision()),
    [store],
  );
  const revision = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // store 的 map 是就地更新的；把 revision 一起装进快照对象，memo 才有
  // 稳定的失效键，同时不需要在回调里「假读」一个变量。
  const snapshot = useMemo(
    () => ({
      revision,
      entries: store?.getEntries() ?? EMPTY_ENTRIES,
    }),
    [store, revision],
  );
  return useMemo(
    () => sumVisibleRates(servers, snapshot.entries),
    [servers, snapshot],
  );
}

/** 没有 Provider 时的稳定空表，避免每次渲染新建 Map。 */
const EMPTY_ENTRIES = new Map<string, PublicRateEntry>();

/** 当前连接状态；只给可选的状态点用。 */
export function usePublicRatesStatus(): PublicRateStatus {
  return useContext(StatusContext);
}

/** 单台服务器的最终速率（实时优先、offline/removed 回退 HTTP）。 */
export function useResolvedServerRate(
  server: PublicStatusServer,
): ReturnType<typeof resolveServerRate> {
  return resolveServerRate(server, useServerRate(server.id));
}
