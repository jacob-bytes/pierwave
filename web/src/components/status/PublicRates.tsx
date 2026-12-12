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
  publicRatesWebSocketUrl,
  PublicRateStore,
  resolveServerRate,
  sumVisibleRates,
  type PublicRateEntry,
  type PublicRateStatus,
  type PublicRateTotals,
} from "@/lib/publicRates";
import { PublicRatesConnection } from "@/lib/publicRatesConnection";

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
 * - **半开连接有看门狗**：30s 没收到任何帧就关闭旧 socket、清空实时值并按
 *   同一条 fallback 路径重连，避免死连接一直显示「实时」；
 * - **页面隐藏暂停**：`visibilitychange` 到 hidden 时关闭 socket、停掉重连
 *   并清空实时 map（与断线同一条路径，卡片立即回退 HTTP）；恢复可见时立即
 *   重连，首帧到达前显示 HTTP 快照，首帧整体替换 map。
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

    // 连接生命周期（退避 / 隐藏暂停 / 首帧替换 / 断线回退）都在纯类里，
    // 这里只提供浏览器环境：WebSocket、document 可见性、window 定时器。
    const connection = new PublicRatesConnection({
      store,
      createSocket: () => new WebSocket(publicRatesWebSocketUrl(window.location)),
      isHidden: () => document.hidden,
      setStatus,
      subscribeVisibility: (listener) => {
        document.addEventListener("visibilitychange", listener);
        return () => document.removeEventListener("visibilitychange", listener);
      },
      setTimer: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clearTimer: (timer) => window.clearTimeout(timer),
    });
    connection.start();
    return () => connection.stop();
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
