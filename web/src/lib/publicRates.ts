/**
 * 公开状态页实时速率的纯逻辑 / Pure logic for the public real-time rates.
 *
 * 数据源是 `GET /api/v1/public/ws`（无登录）。**HTTP 列表仍是权威的服务器
 * 清单**：这里只解析速率帧、维护 `id → 速率` 的内存表，绝不根据 WS 增删
 * 服务器。`removed` 只表示「这台机器不再有实时速率」，卡片回退 HTTP 值。
 *
 * 为什么单独抽成纯模块：帧解析、合并 / 替换语义、重连退避和离线过滤都是
 * 容易回归的边界，用 `node --test` 可以直接覆盖，不需要 React / DOM。
 *
 * ```jsonc
 * {"type":"rates","seq":1,"at":1763000000,
 *  "servers":[{"id":"…","rx_bps":123456,"tx_bps":6789}]}
 * {"type":"removed","seq":2,"ids":["…"]}
 * ```
 *
 * 首帧是全量快照，之后每秒只发送**变化子集**；无变化时后端不发帧。
 * WebSocket 不可用（含连接上限 503）时页面继续用 HTTP 的 20 秒轮询兜底，
 * 本模块不抛错、不改变页面状态。
 */

/** 重连退避起点：1s。 */
export const PUBLIC_RATES_RECONNECT_BASE_MS = 1_000;

/** 重连退避上限：30s（1 → 2 → 4 → 8 → 16 → 30 → 30 …）。 */
export const PUBLIC_RATES_RECONNECT_MAX_MS = 30_000;

/**
 * 半开连接判定：30 秒没收到任何帧就认为链路已死。
 *
 * 浏览器 WebSocket 拿不到 ping / pong 事件，服务端每 30 秒一次的 ping
 * 不会作为 message 暴露给 JS；因此这里用「应用帧」作为存活证据。超过
 * 30 秒无帧时关闭旧 socket 并走正常重连（状态降为 fallback，卡片立即
 * 回退 HTTP），避免一条半开连接永远停在「实时」。
 */
export const PUBLIC_RATES_HEARTBEAT_TIMEOUT_MS = 30_000;

/** 公开实时速率的固定路径；同源部署下与 HTTP 接口共用 host。 */
export const PUBLIC_RATES_WS_PATH = "/api/v1/public/ws";

/**
 * 合理的单方向速率上限（字节/秒）：1 Tbps。
 *
 * 与后端 `crates/domain/src/telemetry.rs` 的 `MAX_PLAUSIBLE_NET_BPS` 保持
 * 一致。Web 端不能 import Rust 常量，这里复制同一口径：超过它的数值只可能
 * 是脏数据（计数器重置 / 统计错乱 / 上游被篡改），按**非法值丢弃**，
 * 回退到 HTTP 或 `—`，绝不在 Hero 里渲染 `8.88e+292 PB/s` 这种天文数字。
 */
export const MAX_PLAUSIBLE_RATE_BPS = 1.25e11;

/** 连接状态；只用于可选的一枚极轻状态点，不影响数据本身。 */
export type PublicRateStatus =
  | "connecting"
  | "live"
  | "fallback"
  | "paused";

/** 一条实时速率；某一方向缺失时是 `null`（回退 HTTP 的同方向）。 */
export interface PublicRateEntry {
  rx_bps: number | null;
  tx_bps: number | null;
}

/** 线消息里的一行；字段非法时会被归一成 `null` 或整行丢弃。 */
export interface PublicRateRow {
  id: string;
  rx_bps: number | null;
  tx_bps: number | null;
}

/** 解析后的两种线消息。 */
export type PublicRateMessage =
  | { type: "rates"; at: number; servers: PublicRateRow[] }
  | { type: "removed"; ids: string[] };

/** 非负有限数且不超上限才算有效速率；0 是「确实没流量」，保留。 */
function normalizedRate(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_PLAUSIBLE_RATE_BPS
    ? value
    : null;
}

/** 非空字符串 id；空白 id 会污染 map，直接丢弃。 */
function normalizedId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id.length > 0 ? id : null;
}

/**
 * 解析一帧 WS 文本。
 *
 * 返回 `null` 表示「这帧不认识 / 坏了」：未知 `type`、JSON 语法错误、
 * `servers` 不是数组等一律忽略。单行里两个方向都非法的行也丢弃；
 * 只有一个方向非法时保留另一方向（卡片按方向回退 HTTP）。
 *
 * 解析层不信任服务端：数量级、NaN、负数、空 id 都在这里挡住，
 * 避免脏数据被写进展示层。
 */
export function parsePublicRateMessage(raw: unknown): PublicRateMessage | null {
  if (typeof raw !== "string" || raw.length === 0) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null) return null;

  const record = payload as Record<string, unknown>;
  if (record.type === "removed") {
    if (!Array.isArray(record.ids)) return null;
    const ids: string[] = [];
    for (const value of record.ids) {
      const id = normalizedId(value);
      if (id !== null && !ids.includes(id)) ids.push(id);
    }
    return { type: "removed", ids };
  }

  if (record.type !== "rates") return null;
  if (!Array.isArray(record.servers)) return null;

  const at =
    typeof record.at === "number" && Number.isFinite(record.at)
      ? record.at
      : 0;
  const servers: PublicRateRow[] = [];
  const seen = new Set<string>();

  for (const value of record.servers) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as Record<string, unknown>;
    const id = normalizedId(row.id);
    if (id === null || seen.has(id)) continue;
    const rx = normalizedRate(row.rx_bps);
    const tx = normalizedRate(row.tx_bps);
    // 两个方向都没有有效值：这不是一条可用读数，不能让 map 里出现空条目。
    if (rx === null && tx === null) continue;
    seen.add(id);
    servers.push({ id, rx_bps: rx, tx_bps: tx });
  }

  return { type: "rates", at, servers };
}

/** 第 `attempt` 次连接失败后的等待时间：1s、2s、4s … 最多 30s。 */
export function publicRatesReconnectDelay(attempt: number): number {
  const count =
    Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  return Math.min(
    PUBLIC_RATES_RECONNECT_MAX_MS,
    PUBLIC_RATES_RECONNECT_BASE_MS * 2 ** (count - 1),
  );
}

/** 同源 WebSocket URL；`https:` → `wss:`，其余按 `ws:`。 */
export function publicRatesWebSocketUrl(location: {
  protocol: string;
  host: string;
}): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}${PUBLIC_RATES_WS_PATH}`;
}

/** 状态点 / 读屏文案的 i18n key；状态点本身不渲染可见文字。 */
export function publicRatesStatusKey(status: PublicRateStatus): string {
  switch (status) {
    case "live":
      return "publicStatus.realtime.live";
    case "connecting":
      return "publicStatus.realtime.connecting";
    case "fallback":
      return "publicStatus.realtime.fallback";
    case "paused":
      return "publicStatus.realtime.paused";
  }
}

/**
 * 实时速率的内存表。
 *
 * 关键契约：
 * - **首帧替换**（`replace`）：快照里没有的 id 立即删除；
 * - **增量按 id 合并**（`merge`）：只改出现的 id，其它条目保持原对象引用，
 *   `useSyncExternalStore` 的按 id 快照因此不会让无关卡片重渲染；
 * - **`removed` 删除**（`remove`）：卡片回退 HTTP；
 * - 值没有变化时**不通知订阅者**，避免空转重渲染。
 *
 * 表本身不是 React state：Provider 持有同一个实例，卡片 / Hero 各自订阅
 * 需要的切片，速率变化不会触发整页重渲染。
 */
export class PublicRateStore {
  private entries = new Map<string, PublicRateEntry>();
  private listeners = new Set<() => void>();
  private revision = 0;

  /** 订阅任意变化；返回退订函数。 */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** 当前修订号；供只想在「总和」层面订阅的 Hero 使用。 */
  getRevision = (): number => this.revision;

  /** 单台服务器的实时速率；没有实时值返回 `undefined`（稳定引用）。 */
  getEntry = (id: string): PublicRateEntry | undefined => this.entries.get(id);

  /** 全量快照的只读视图；调用方不得修改。 */
  getEntries = (): ReadonlyMap<string, PublicRateEntry> => this.entries;

  /** 首帧 / 重连首帧：用快照整体替换。内容相同则保持引用、不通知。 */
  replace(rows: readonly PublicRateRow[]): void {
    const next = new Map<string, PublicRateEntry>();
    for (const row of rows) {
      next.set(row.id, { rx_bps: row.rx_bps, tx_bps: row.tx_bps });
    }

    let changed = next.size !== this.entries.size;
    if (!changed) {
      for (const [id, entry] of next) {
        const current = this.entries.get(id);
        if (
          current === undefined ||
          current.rx_bps !== entry.rx_bps ||
          current.tx_bps !== entry.tx_bps
        ) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;

    this.entries = next;
    this.emit();
  }

  /** 增量：只更新帧里出现的 id；未出现的条目原样保留。 */
  merge(rows: readonly PublicRateRow[]): void {
    let changed = false;
    for (const row of rows) {
      const current = this.entries.get(row.id);
      if (
        current !== undefined &&
        current.rx_bps === row.rx_bps &&
        current.tx_bps === row.tx_bps
      ) {
        continue;
      }
      this.entries.set(row.id, { rx_bps: row.rx_bps, tx_bps: row.tx_bps });
      changed = true;
    }
    if (changed) this.emit();
  }

  /** `removed`：删除这些 id；不存在的 id 不是错误。 */
  remove(ids: readonly string[]): void {
    let changed = false;
    for (const id of ids) {
      if (this.entries.delete(id)) changed = true;
    }
    if (changed) this.emit();
  }

  /** 断线 / 页面关闭：清空实时值，卡片立即回退 HTTP。 */
  clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.emit();
  }

  private emit(): void {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }
}

/** 卡片最终展示的一对速率，以及来源。 */
export interface ResolvedServerRate {
  rx_bps: number | null;
  tx_bps: number | null;
}

/** 卡片读取实时速率的字段；与 `PublicStatusServer` 结构兼容。 */
export interface ServerRateFields {
  id: string;
  online: boolean;
  net_rx_bps?: number | null;
  net_tx_bps?: number | null;
}

/**
 * 卡片 / Hero 计算一台机器的最终速率：
 *
 * 1. 离线机器永远不显示实时值（`removed` / 掉线后 HTTP 的旧速率也不显示）；
 * 2. 有实时条目时按**方向**优先用它；该方向缺失时回退 HTTP；
 * 3. 没有实时条目时整体用 HTTP。
 *
 * 0 是有效读数；`null` 才是「不知道」，由格式化层显示 `—`。
 */
export function resolveServerRate(
  server: ServerRateFields,
  realtime: PublicRateEntry | undefined,
): ResolvedServerRate {
  if (!server.online) return { rx_bps: null, tx_bps: null };

  const httpRx = normalizedRate(server.net_rx_bps);
  const httpTx = normalizedRate(server.net_tx_bps);
  if (realtime === undefined) return { rx_bps: httpRx, tx_bps: httpTx };

  // 实时条目在解析层已经过上限校验；这里再归一化一次，保证任何入口
  // （测试注入、未来新增数据源）的脏值都不会绕过上限进入展示层。
  return {
    rx_bps: normalizedRate(realtime.rx_bps) ?? httpRx,
    tx_bps: normalizedRate(realtime.tx_bps) ?? httpTx,
  };
}

/** 上下行合计；某方向没有任何有效读数时为 `null`（页面显示 `—`）。 */
export interface PublicRateTotals {
  rx: number | null;
  tx: number | null;
}

/**
 * Hero 顶部「当前总速率」：在线节点的上下行分别求和。
 *
 * 每台机器优先用实时 map 的值，缺该方向时回退 HTTP 的 `net_rx_bps` /
 * `net_tx_bps`。**离线节点不参与**（保留的是掉线前最后一次读数，不是当前
 * 速率）。没有任何在线机器给出有效读数时返回 `null`，与真实的 `0 B/s` 区分。
 *
 * 没有 WS（旧后端 / 连接失败 / 超限）时 map 为空，这里等价于旧的 HTTP
 * 求和逻辑，页面行为不变。
 */
export function sumVisibleRates(
  servers: readonly ServerRateFields[],
  rates: ReadonlyMap<string, PublicRateEntry>,
): PublicRateTotals | null {
  let rx = 0;
  let tx = 0;
  let rxSampled = false;
  let txSampled = false;

  for (const server of servers) {
    if (!server.online) continue;
    const resolved = resolveServerRate(server, rates.get(server.id));
    if (resolved.rx_bps !== null) {
      rx += resolved.rx_bps;
      rxSampled = true;
    }
    if (resolved.tx_bps !== null) {
      tx += resolved.tx_bps;
      txSampled = true;
    }
  }

  if (!rxSampled && !txSampled) return null;
  return {
    rx: rxSampled ? rx : null,
    tx: txSampled ? tx : null,
  };
}
