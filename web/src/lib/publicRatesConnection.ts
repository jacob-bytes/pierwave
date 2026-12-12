/**
 * 公开状态页实时速率的连接生命周期 / WebSocket lifecycle.
 *
 * 这个类不依赖 React、`window` 或 `document`：socket 工厂、可见性来源、
 * 定时器与状态回调全部由调用方注入，因此 `node --test` 能直接跑
 * 「隐藏 → 恢复 → 首帧前」这样的时序，而不需要 DOM 或源码字符串匹配。
 *
 * 五条硬约束（与 `PublicRates.tsx` 的 Provider 注释一致）：
 *
 * 1. **HTTP 是权威数据**：store 只存实时速率，连接失败 / 页面隐藏都必须
 *    立即 `store.clear()`，让卡片回退到 HTTP 快照；
 * 2. **恢复可见后首帧前只能是 HTTP**：隐藏时清空 map，恢复时先建连接、
 *    等首帧到达才 `replace`，绝不把隐藏前的冻结值压在新 HTTP 值上；
 * 3. **重连退避**：1s → 2s → 4s … 最多 30s；隐藏期间不重连；
 * 4. **首帧替换、增量合并、removed 删除**：重连后的首帧是新的全量快照，
 *    没出现的 id 必须从 map 里消失；
 * 5. **半开看门狗**：open 后及每收到一帧都重置 30s 定时器；超时即关闭旧
 *    socket 并走与断线相同的 fallback → 退避重连路径。
 */

import {
  parsePublicRateMessage,
  PUBLIC_RATES_HEARTBEAT_TIMEOUT_MS,
  publicRatesReconnectDelay,
  type PublicRateStatus,
  PublicRateStore,
} from "./publicRates.ts";

/**
 * 连接只需要的最小 WebSocket 表面。
 *
 * 浏览器原生 `WebSocket` 结构上满足它；测试里可以注入一个记录调用的假
 * socket，而不必启动浏览器。
 */
export interface PublicRatesSocket {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  close(): void;
}

/** 构造连接所需的环境；全部可注入，便于在 Node 里跑真实时序。 */
export interface PublicRatesConnectionOptions {
  /** 实时速率的唯一数据源；生命周期归调用方所有。 */
  store: PublicRateStore;
  /** 创建 WebSocket；抛错会被当成一次连接失败。 */
  createSocket: () => PublicRatesSocket;
  /** 当前页面是否隐藏；隐藏时暂停并清空实时值。 */
  isHidden: () => boolean;
  /** 连接状态变化（`connecting` / `live` / `fallback` / `paused`）。 */
  setStatus: (status: PublicRateStatus) => void;
  /** 订阅 `visibilitychange`；返回退订函数。 */
  subscribeVisibility: (listener: () => void) => () => void;
  /** 注入定时器；默认用 `globalThis.setTimeout`（测试可换成假时钟）。 */
  setTimer?: (callback: () => void, delayMs: number) => number;
  /** 注入定时器清理；默认用 `globalThis.clearTimeout`。 */
  clearTimer?: (timer: number) => void;
  /** 半开判定阈值；默认 30s，测试可注入毫秒级值。 */
  heartbeatTimeoutMs?: number;
}

/** 默认定时器：浏览器与 Node 都可用。 */
function defaultSetTimer(callback: () => void, delayMs: number): number {
  return globalThis.setTimeout(callback, delayMs);
}

function defaultClearTimer(timer: number): void {
  globalThis.clearTimeout(timer);
}

/**
 * 维护一条公开速率 WebSocket 的生命周期。
 *
 * 用法：`start()` 挂上可见性监听并建立连接；组件卸载 / 页面关闭时
 * `stop()`。隐藏 → 恢复的完整时序由类内部处理，调用方不需要知道细节。
 */
export class PublicRatesConnection {
  private readonly store: PublicRateStore;
  private readonly createSocket: () => PublicRatesSocket;
  private readonly isHidden: () => boolean;
  private readonly setStatus: (status: PublicRateStatus) => void;
  private readonly subscribeVisibility: (listener: () => void) => () => void;
  private readonly setTimer: (callback: () => void, delayMs: number) => number;
  private readonly clearTimer: (timer: number) => void;
  private readonly heartbeatTimeoutMs: number;

  private socket: PublicRatesSocket | null = null;
  private retryTimer: number | null = null;
  /** 超时未收到任何帧就主动断开，防止半开连接一直显示「实时」。 */
  private heartbeatTimer: number | null = null;
  private attempt = 0;
  private stopped = true;
  /** 重连后的第一帧是新的全量快照：必须替换而不是合并。 */
  private awaitingSnapshot = true;
  private detachVisibility: (() => void) | null = null;

  constructor(options: PublicRatesConnectionOptions) {
    this.store = options.store;
    this.createSocket = options.createSocket;
    this.isHidden = options.isHidden;
    this.setStatus = options.setStatus;
    this.subscribeVisibility = options.subscribeVisibility;
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.clearTimer = options.clearTimer ?? defaultClearTimer;
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? PUBLIC_RATES_HEARTBEAT_TIMEOUT_MS;
  }

  /** 建立连接并开始监听可见性；重复调用无副作用。 */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.detachVisibility = this.subscribeVisibility(this.onVisibilityChange);
    if (this.isHidden()) {
      // 首次挂载就处于后台：不建连接，也不保留任何实时值。
      this.store.clear();
      this.setStatus("paused");
      return;
    }
    this.connect();
  }

  /** 关闭连接、停掉重连并退订可见性；之后不再有回调。 */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearRetry();
    this.closeSocket();
    // 下一次 `start()` 是一条全新连接：先回到 HTTP，避免开发模式
    // StrictMode 的双重 effect 把上一轮的实时值带进新连接的首帧前。
    this.store.clear();
    this.detachVisibility?.();
    this.detachVisibility = null;
  }

  private onVisibilityChange = (): void => {
    if (this.stopped) return;

    if (this.isHidden()) {
      this.clearRetry();
      this.closeSocket();
      // 与断线路径完全一致：隐藏期间不再有实时数据，立即回退 HTTP。
      // 否则恢复可见后，隐藏前冻结的 map 会压住刚拿到的新 HTTP 快照，
      // 直到 WS 重连首帧到达才更新——这段时间显示的是过期速率。
      this.store.clear();
      this.setStatus("paused");
      return;
    }

    this.attempt = 0;
    // 已经有一条连接（重复的 visible 事件）时不要新建，避免 socket 泄漏。
    if (this.socket !== null) return;
    this.connect();
  };

  private scheduleReconnect(): void {
    if (this.stopped || this.isHidden()) return;
    this.attempt += 1;
    this.clearRetry();
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = null;
      this.connect();
    }, publicRatesReconnectDelay(this.attempt));
  }

  private clearRetry(): void {
    if (this.retryTimer === null) return;
    this.clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  /**
   * 重新布置 30 秒存活看门狗。
   *
   * 每条新连接 open 时和每收到一帧后调用；正常关闭 / 断线 / 隐藏时由
   * `closeSocket()` / `fail()` 清掉，避免过期回调误伤新连接。
   */
  private armHeartbeat(): void {
    this.clearHeartbeat();
    const current = this.socket;
    if (current === null) return;
    this.heartbeatTimer = this.setTimer(() => {
      this.heartbeatTimer = null;
      if (this.socket !== current) return;
      // 半开：和真正的断线走同一条出口 → fallback + 清空实时值 + 重连。
      this.fail(current);
    }, this.heartbeatTimeoutMs);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer === null) return;
    this.clearTimer(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private closeSocket(): void {
    this.clearHeartbeat();
    const current = this.socket;
    this.socket = null;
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
  }

  /** 连接失败（error / close / 构造失败）的唯一出口。 */
  private fail(failed: PublicRatesSocket): void {
    if (this.socket !== failed) return;
    this.clearHeartbeat();
    this.socket = null;
    try {
      failed.close();
    } catch {
      // ignore
    }
    // 断线后不再展示冻结的最后一帧：立即回退到 HTTP 快照。
    this.store.clear();
    if (this.stopped) return;
    this.setStatus("fallback");
    this.scheduleReconnect();
  }

  private connect(): void {
    if (this.stopped || this.isHidden()) return;
    this.clearRetry();

    let next: PublicRatesSocket;
    try {
      next = this.createSocket();
    } catch {
      // 构造失败（CSP / 不支持）与 503 同一条回退路径：保留 HTTP 轮询。
      // 失败计数交给 scheduleReconnect 统一 +1，第一次重试仍是 1s。
      this.store.clear();
      this.setStatus("fallback");
      this.scheduleReconnect();
      return;
    }

    this.socket = next;
    this.awaitingSnapshot = true;
    this.setStatus(this.attempt === 0 ? "connecting" : "fallback");

    next.onopen = () => {
      if (this.socket !== next) return;
      this.awaitingSnapshot = true;
      this.setStatus("live");
      // open 只说明握手成功；如果之后 30 秒没有任何帧，仍然是半开。
      this.armHeartbeat();
    };

    next.onmessage = (event: MessageEvent) => {
      if (this.socket !== next) return;
      // 任何一帧（哪怕内容不认识）都证明链路活着，刷新看门狗。
      this.armHeartbeat();
      if (typeof event.data !== "string") return;
      const message = parsePublicRateMessage(event.data);
      if (message === null) return;
      // 收到第一帧才说明连接真的可用：在此之前的 open 不重置退避，
      // 避免「接受连接后立刻断开」的服务器把重连压在 1 秒上。
      this.attempt = 0;

      if (message.type === "rates") {
        if (this.awaitingSnapshot) {
          this.store.replace(message.servers);
          this.awaitingSnapshot = false;
        } else {
          this.store.merge(message.servers);
        }
        return;
      }

      // 理论上首帧一定是 rates；即使不是，也先把 stale map 清掉再应用
      // removed，避免重连后残留旧 id。
      if (this.awaitingSnapshot) {
        this.store.clear();
        this.awaitingSnapshot = false;
      }
      this.store.remove(message.ids);
    };

    // 浏览器通常在 error 之后还会发 close；两个入口共用 fail 的幂等判断。
    next.onerror = () => this.fail(next);
    next.onclose = () => this.fail(next);
  }
}
