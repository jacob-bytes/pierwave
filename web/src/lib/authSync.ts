/**
 * 跨标签页会话同步（纯逻辑 + 可注入传输层）。
 *
 * 登录 / 登出只清当前标签页的 QueryClient 是不够的：另一个标签页仍会保留
 * 上一个账号的用户、服务器、订单、设置缓存，直到下一次请求 401。这里用
 * `BroadcastChannel` 广播事件，并同时写一条 localStorage 作为回退
 * （不支持 BroadcastChannel、或某端收不到 channel 时由 `storage` 事件接住）。
 * 两条通道共用同一个消息 id，接收端按 id 去重，避免同一次事件处理两遍。
 *
 * 本文件不依赖 React / DOM 也可安全导入：浏览器 API 缺失或抛错时全部降级
 * 为无操作，绝不因为跨标签页同步把登录 / 登出流程弄崩。
 */

export type AuthSyncType = "login" | "logout";

export interface AuthSyncMessage {
  type: AuthSyncType;
  /** 同一次广播的通道去重键。 */
  id: string;
  /** 发送时间（Unix 毫秒），仅用于调试 / 未来过期判断。 */
  at: number;
}

export const AUTH_SYNC_CHANNEL_NAME = "pierwave-auth-sync";
export const AUTH_SYNC_STORAGE_KEY = "pierwave.auth-sync";

interface AuthSyncChannel {
  postMessage(message: unknown): void;
  close?(): void;
  onmessage?: ((event: { data: unknown }) => void) | null;
}

interface AuthSyncStorage {
  setItem(key: string, value: string): void;
}

interface AuthSyncWindow {
  addEventListener(
    type: "storage",
    listener: (event: { key: string | null; newValue: string | null }) => void,
  ): void;
  removeEventListener(
    type: "storage",
    listener: (event: { key: string | null; newValue: string | null }) => void,
  ): void;
}

export interface AuthSyncDeps {
  /** 注入传输层；`null` 表示显式禁用（测试 / 无 BroadcastChannel 环境）。 */
  channel?: AuthSyncChannel | null;
  storage?: AuthSyncStorage | null;
  target?: AuthSyncWindow | null;
  now?: () => number;
  createId?: () => string;
}

function defaultChannel(): AuthSyncChannel | null {
  try {
    if (typeof BroadcastChannel === "undefined") return null;
    return new BroadcastChannel(AUTH_SYNC_CHANNEL_NAME) as unknown as AuthSyncChannel;
  } catch {
    return null;
  }
}

/**
 * 发送端复用同一个 channel：发完即关在个别浏览器上可能丢掉尚未派发的消息；
 * 页面卸载时浏览器会自行释放。创建失败时保持 null，后续发布走 storage 回退。
 */
let senderChannel: AuthSyncChannel | null | undefined;

function publishingChannel(): AuthSyncChannel | null {
  if (senderChannel === undefined) senderChannel = defaultChannel();
  return senderChannel;
}

function defaultStorage(): AuthSyncStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    // 隐私模式 / 被策略禁止访问 localStorage。
    return null;
  }
}

function defaultTarget(): AuthSyncWindow | null {
  try {
    return typeof window === "undefined" ? null : (window as unknown as AuthSyncWindow);
  } catch {
    return null;
  }
}

function defaultId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // 旧环境没有 randomUUID：回落到时间 + 随机数。
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function createAuthSyncMessage(
  type: AuthSyncType,
  deps: Pick<AuthSyncDeps, "now" | "createId"> = {},
): AuthSyncMessage {
  return {
    type,
    id: (deps.createId ?? defaultId)(),
    at: (deps.now ?? Date.now)(),
  };
}

/** 解析来自 BroadcastChannel / storage 的原始消息；非法形状返回 null。 */
export function parseAuthSyncMessage(raw: unknown): AuthSyncMessage | null {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.type !== "login" && record.type !== "logout") return null;
  if (typeof record.id !== "string" || record.id.trim().length === 0) {
    return null;
  }
  const at =
    typeof record.at === "number" && Number.isFinite(record.at)
      ? record.at
      : 0;
  return { type: record.type, id: record.id, at };
}

/**
 * 发布一次会话变更事件。两个通道都尝试；任一不可用不影响另一个。
 * 返回消息本身，便于测试与排查。
 */
export function publishAuthSync(
  type: AuthSyncType,
  deps: AuthSyncDeps = {},
): AuthSyncMessage {
  const message = createAuthSyncMessage(type, deps);
  const channel = deps.channel !== undefined ? deps.channel : publishingChannel();
  if (channel) {
    try {
      channel.postMessage(message);
    } catch {
      // channel 已关闭 / 序列化失败：继续走 storage 回退。
      if (deps.channel === undefined) senderChannel = undefined;
    }
  }
  const storage = deps.storage !== undefined ? deps.storage : defaultStorage();
  if (storage) {
    try {
      storage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(message));
    } catch {
      // storage 不可用（配额 / 隐私模式）：BroadcastChannel 已经尝试过。
    }
  }
  return message;
}

/**
 * 订阅会话变更事件。返回清理函数：关闭 channel 并移除 storage 监听。
 *
 * 同一消息可能同时从 BroadcastChannel 与 storage 到达，按消息 id 去重；
 * 只处理本模块 key 的 storage 事件。
 */
export function subscribeAuthSync(
  onMessage: (message: AuthSyncMessage) => void,
  deps: AuthSyncDeps = {},
): () => void {
  const channel = deps.channel !== undefined ? deps.channel : defaultChannel();
  const target = deps.target !== undefined ? deps.target : defaultTarget();
  const seen = new Set<string>();
  let active = true;

  const deliver = (raw: unknown) => {
    if (!active) return;
    const message = parseAuthSyncMessage(raw);
    if (!message || seen.has(message.id)) return;
    // 有界去重窗口：长时间运行不无限增长。
    if (seen.size >= 64) {
      const oldest = seen.values().next().value;
      if (typeof oldest === "string") seen.delete(oldest);
    }
    seen.add(message.id);
    onMessage(message);
  };

  if (channel) {
    try {
      channel.onmessage = (event) => deliver(event.data);
    } catch {
      // 某些环境不允许写 onmessage：仍监听 storage。
    }
  }

  const onStorage = (event: {
    key: string | null;
    newValue: string | null;
  }) => {
    if (event.key !== AUTH_SYNC_STORAGE_KEY || !event.newValue) return;
    deliver(event.newValue);
  };
  if (target) {
    try {
      target.addEventListener("storage", onStorage);
    } catch {
      // 无法注册监听时保持无操作。
    }
  }

  return () => {
    if (!active) return;
    active = false;
    if (channel) {
      try {
        channel.onmessage = null;
      } catch {
        // ignore
      }
      try {
        channel.close?.();
      } catch {
        // ignore
      }
    }
    if (target) {
      try {
        target.removeEventListener("storage", onStorage);
      } catch {
        // ignore
      }
    }
  };
}

export type AuthSyncEffect =
  | "none"
  | "redirect-login"
  | "reload"
  | "reset-home";

function isPublicStatusPage(pathname: string): boolean {
  return (
    pathname === "/status" ||
    pathname === "/status/" ||
    /^\/status\/[^/]+\/?$/.test(pathname)
  );
}

/**
 * 收到另一标签页的会话事件后，当前标签页该做什么：
 * - 公开状态页：只清缓存（本来就不展示账号数据，不能把访客踢去登录）；
 * - 登出：受保护页面回 `/login`；已经在登录页则只清缓存，不重复跳转；
 * - 登录（可能换了账号）：
 *   - 在登录页：重载页面，让 `useMe` 重新校验新会话并按角色跳转；
 *   - 在受保护页面：回首页重新加载，按新角色落到 `/` 或 `/me`，不保留旧账号
 *     的页面状态。
 */
export function authSyncEffect(
  type: AuthSyncType,
  pathname: string,
): AuthSyncEffect {
  if (isPublicStatusPage(pathname)) return "none";
  if (type === "logout") {
    return pathname === "/login" ? "none" : "redirect-login";
  }
  return pathname === "/login" ? "reload" : "reset-home";
}
