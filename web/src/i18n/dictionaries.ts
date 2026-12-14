/**
 * 词典注册表：把「哪份语言已经在内存里」从 `index.ts` 里拆出来，供 i18n 与
 * 错误翻译（`lib/errors.ts`）共用同一份缓存。
 *
 * - 两份语言都按需 `import()`：首屏只下载当前 locale 的 chunk，另一份
 *   不进入入口、也不生成 modulepreload；切换语言时再拉第二份；
 * - 下载期间 `getMessages` 返回已加载的那份（英文首访未就绪时回落到中文），
 *   调用方在 `t()` 里再做中文兜底，因此不会把键名交给 UI；
 * - 同一份 chunk 只下载一次，并发调用共享同一个 promise，失败后清空重试。
 */
import type { Locale } from "./locale.ts";
import type { Messages } from "./zh-CN.ts";

export type { Messages } from "./zh-CN.ts";

type DictionaryLoader = () => Promise<{ default: Messages }>;

const LOADERS: Record<Locale, DictionaryLoader> = {
  "zh-CN": () => import("./zh-CN.ts"),
  en: () => import("./en.ts"),
};

const loaded: Partial<Record<Locale, Messages>> = {};
const loading: Partial<Record<Locale, Promise<void>>> = {};

/** 空词典：首帧前两份都还没到时的占位，`t()` 会继续回落到键名。 */
const EMPTY = {} as Messages;

/**
 * 当前语言对应的词典；目标语言还没就绪时，英文回落到已经加载的中文，
 * 与旧的「英文 chunk 未下载时返回中文」行为一致。两份都未加载时返回空词典。
 */
export function getMessages(locale: Locale): Messages {
  const direct = loaded[locale];
  if (direct !== undefined) return direct;
  if (locale === "en") {
    const zh = loaded["zh-CN"];
    if (zh !== undefined) return zh;
  }
  return EMPTY;
}

/** 该语言的词典是否已经在内存里。 */
export function isDictionaryLoaded(locale: Locale): boolean {
  return loaded[locale] !== undefined;
}

/**
 * 按需加载词典；同一语言只下载一次，并发调用共享同一个 promise，
 * 失败后清空以便重试。中文与英文走同一条路径，首屏只触发当前语言。
 */
export function loadDictionary(locale: Locale): Promise<void> {
  if (loaded[locale] !== undefined) return Promise.resolve();
  const existing = loading[locale];
  if (existing) return existing;
  const task = LOADERS[locale]()
    .then((module) => {
      loaded[locale] = module.default;
      loading[locale] = undefined;
    })
    .catch((error: unknown) => {
      loading[locale] = undefined;
      throw error;
    });
  loading[locale] = task;
  return task;
}

// Node / SSR（`node --test`、纯逻辑测试）没有首屏：导入时就把两份词典读进
// 内存，让 `setCurrentLocale("en")` 之后的同步 `t()` 立刻拿到英文。
//
// `import.meta.env?.SSR !== false` 是给打包器看的：客户端构建会把它求值成
// `false` 并整块摇掉，顶层 await 因而不会进入浏览器产物（否则 Rolldown 会把
// 入口的共享模块拆成几十个小 chunk，首屏请求数暴涨）。Node 里没有
// `import.meta.env`，条件成立，两份词典在导入时同步待命。
if (import.meta.env?.SSR !== false && typeof window === "undefined") {
  await Promise.all([loadDictionary("zh-CN"), loadDictionary("en")]);
}
