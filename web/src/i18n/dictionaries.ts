/**
 * 词典注册表：把「哪份语言已经在内存里」从 `index.ts` 里拆出来，供 i18n 与
 * 错误翻译（`lib/errors.ts`）共用同一份缓存。
 *
 * - 简体中文是主语言，静态打进首屏，同时是所有语言的兜底；
 * - 英文按需 `import()`：首次切换语言、或英文浏览器首访时才下载，
 *   下载完成后常驻内存，之后切回英文不再发请求；
 * - 语言 chunk 还没到时 `getMessages("en")` 返回中文，`t()` 因此永远
 *   不会把键名或空字符串交给 UI。
 */
import type { Locale } from "./locale.ts";
import zh from "./zh-CN.ts";
import type { Messages } from "./zh-CN.ts";

export type { Messages } from "./zh-CN.ts";

let english: Messages | null = null;
let englishLoading: Promise<void> | null = null;

/** 当前语言对应的词典；英文 chunk 未就绪时回落到中文。 */
export function getMessages(locale: Locale): Messages {
  return locale === "en" && english !== null ? english : zh;
}

/** 该语言的词典是否已经在内存里。中文始终为真。 */
export function isDictionaryLoaded(locale: Locale): boolean {
  return locale === "zh-CN" || english !== null;
}

/**
 * 按需加载词典。中文已随首屏静态引入，直接 resolve；英文只下载一次，
 * 并发调用共享同一个 promise，失败后清空以便重试。
 */
export function loadDictionary(locale: Locale): Promise<void> {
  if (locale !== "en" || english !== null) return Promise.resolve();
  if (englishLoading) return englishLoading;
  englishLoading = import("./en.ts")
    .then((module) => {
      english = module.default;
      englishLoading = null;
    })
    .catch((error: unknown) => {
      englishLoading = null;
      throw error;
    });
  return englishLoading;
}

// Node / SSR（`node --test`、纯逻辑测试）没有首屏：导入时就把英文词典读进
// 内存，让 `setCurrentLocale("en")` 之后的同步 `t()` 立刻拿到英文。
//
// `import.meta.env?.SSR !== false` 是给打包器看的：客户端构建会把它求值成
// `false` 并整块摇掉，顶层 await 因而不会进入浏览器产物（否则 Rolldown 会把
// 入口的共享模块拆成几十个小 chunk，首屏请求数暴涨）。Node 里没有
// `import.meta.env`，条件成立，英文词典在导入时同步待命。
if (import.meta.env?.SSR !== false && typeof window === "undefined") {
  await loadDictionary("en");
}
