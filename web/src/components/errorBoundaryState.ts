/**
 * ErrorBoundary 的状态推导（纯函数）。
 *
 * 单独放在 `.ts` 里是为了让 `node --test` 能直接 import：
 * React 的 class 组件无法在 node:test 里挂载，但「把任意抛出的值
 * 归一化成可展示的消息」「判断是不是 chunk 加载失败」「发版后只自动
 * reload 一次」这几段逻辑都可以独立测试。
 */
export type DerivedErrorState = {
  /** 归一化后的 Error；render 与 details 都从这里取信息。 */
  error: Error;
  /** 面向用户的错误消息（只进控制台 / 日志，不渲染堆栈）。 */
  message: string;
};

function describeUnknown(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || "Unknown error";
  }
  if (typeof error === "string") {
    return error || "Unknown error";
  }
  if (error === null || error === undefined) {
    return "Unknown error";
  }
  try {
    const json = JSON.stringify(error);
    if (json && json !== "{}") return json;
  } catch {
    // 循环引用等无法序列化的值，退回 String()。
  }
  return String(error);
}

/**
 * `getDerivedStateFromError(error)` 的唯一状态计算入口。
 * 无论子组件抛出 Error、字符串还是普通对象，都保证得到 `Error` 实例，
 * 这样兜底 UI 与测试都不用再做类型判断。
 */
export function deriveErrorState(error: unknown): DerivedErrorState {
  const message = describeUnknown(error);
  const normalized =
    error instanceof Error ? error : new Error(message);
  return { error: normalized, message };
}

/** 命中即视为「动态资源没加载到」；大小写不敏感。 */
const CHUNK_ERROR_PATTERN =
  /chunkloaderror|loading (?:css )?chunk|failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|dynamically imported module/i;

/**
 * `ChunkLoadError` / 动态 import 失败的识别。
 *
 * 发版后旧标签页仍引用上一版的哈希文件名，lazy 路由的 import() 会失败：
 * Chrome 抛 `TypeError: Failed to fetch dynamically imported module`，
 * Webpack 风格抛 `ChunkLoadError: Loading chunk … failed`，Safari 抛
 * `Importing a module script failed`。这些都不是页面逻辑错误，而是
 * 「本地资源清单过期」，正确动作是刷新一次拿新 index。
 *
 * 只匹配 message / name，不看 stack：stack 里出现 import 字样太宽，
 * 而且生产构建的 stack 本身也不可信。
 */
export function isChunkLoadError(error: unknown): boolean {
  if (typeof error === "string") {
    return CHUNK_ERROR_PATTERN.test(error);
  }
  if (error === null || error === undefined) return false;
  if (typeof error !== "object") return false;

  const record = error as { name?: unknown; message?: unknown };
  if (record.name === "ChunkLoadError") return true;
  if (typeof record.message === "string") {
    return CHUNK_ERROR_PATTERN.test(record.message);
  }
  return false;
}

/** 自动 reload 的节流键：只存最后一次自动刷新的时间戳。 */
export const CHUNK_RELOAD_STORAGE_KEY = "pierwave.chunk-reload-at";

/**
 * 自动 reload 的冷却时间。
 *
 * 30 秒足够让「旧标签页 → 新 index」完成一次恢复；如果刷新后同一个
 * chunk 仍然失败（服务器还在滚动发版 / 文件真的丢了），冷却期内只展示
 * 手动刷新按钮，绝不进入 reload 循环。
 */
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

/** 只依赖最小存储接口，`node --test` 用内存实现即可覆盖。 */
export interface ChunkReloadStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * 判断这一次 chunk 失败是否允许自动刷新，并在允许时写入时间戳。
 *
 * 有副作用（写 storage）但只有这一处：调用方拿到 true 后才执行 reload。
 * storage 不可用（隐私模式 / 被禁用）时返回 false —— 宁可让用户点一下
 * 手动刷新，也不冒无限刷新的风险。
 */
export function claimChunkReload(
  storage: ChunkReloadStorage | null | undefined,
  now: number,
  cooldownMs: number = CHUNK_RELOAD_COOLDOWN_MS,
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    const previous = raw === null ? Number.NaN : Number(raw);
    if (
      Number.isFinite(previous) &&
      now >= previous &&
      now - previous < cooldownMs
    ) {
      return false;
    }
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}
