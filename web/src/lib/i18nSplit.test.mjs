import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import {
  getMessages,
  isDictionaryLoaded,
} from "../i18n/dictionaries.ts";
import {
  isDictionaryLoaded as isLoadedFromEntry,
  loadDictionary,
  setLocale,
  t,
} from "../i18n/index.ts";
import { setCurrentLocale } from "../i18n/locale.ts";
import zh from "../i18n/zh-CN.ts";

/** 收集词典里的所有叶子键（中文词典是键名基准）。 */
function keysOf(node, prefix = "") {
  if (typeof node === "string") return [prefix];
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) =>
    keysOf(value, prefix ? `${prefix}.${key}` : key),
  );
}

const KEYS = keysOf(zh);

test("两种语言的叶子键完全一致（键名不改）", () => {
  assert.deepEqual(keysOf(en).sort(), KEYS.sort());
});

test("所有键在中文与英文下都有非空文案，不会把键名交给 UI", () => {
  // `errors` 是扁平错误码表（key 里带点），由 `lib/errors.ts` 按完整 code 查，
  // 不走 `t()` 的逐段查找；其余键才是 UI 文案。
  const uiKeys = KEYS.filter((key) => !/(^|\.)errors\./.test(key));
  for (const locale of ["zh-CN", "en"]) {
    setCurrentLocale(locale);
    for (const key of uiKeys) {
      const text = t(key);
      assert.notEqual(text, key, `${locale} 缺词：${key}`);
      assert.ok(text.trim().length > 0, `${locale} 空文案：${key}`);
    }
  }
  setCurrentLocale("en");
});

test("Node / SSR 导入时两份词典都已就绪，同步 t() 直接拿到对应语言", () => {
  // `node --test` 里没有首屏概念：dictionaries 在 Node 下会一并读入英文，
  // 这样既有测试里 `setCurrentLocale("en")` 之后的同步断言无需改成 await。
  assert.equal(isDictionaryLoaded("zh-CN"), true);
  assert.equal(isDictionaryLoaded("en"), true);
  assert.equal(getMessages("en"), en);
  setCurrentLocale("en");
  assert.equal(t("app.retry"), "Retry");
  assert.equal(t("userMenu.english"), "English");
});

test("浏览器入口不静态引入任一语言词典：两份都从动态 chunk 加载", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../i18n/dictionaries.ts", import.meta.url)),
    "utf8",
  );
  // 旧实现把中文静态打进入口，等于每次首访都预加载 72KB gzip 文案。
  assert.doesNotMatch(source, /import\s+zh\s+from/);
  assert.doesNotMatch(source, /import\s+en\s+from/);
  assert.match(source, /import\("\.\/zh-CN\.ts"\)/);
  assert.match(source, /import\("\.\/en\.ts"\)/);
  // 当前语言的 chunk 未到时只加载它自己；Node 测试环境才同时预载两份。
  assert.match(
    source,
    /await Promise\.all\(\[loadDictionary\("zh-CN"\), loadDictionary\("en"\)\]\)/,
  );
});

test("首屏加载完当前语言后，另一份词典仍按需加载", () => {
  // Node 环境两份都已加载；缓存命中后 `loadDictionary` 仍然 resolve，
  // 不会重复 import 或抛错（浏览器里的请求读数由 Playwright 验收）。
  assert.equal(getMessages("zh-CN"), zh);
  return loadDictionary("en").then(() => {
    assert.equal(isLoadedFromEntry("en"), true);
    assert.equal(getMessages("en"), en);
  });
});

test("浏览器环境：英文词典延迟到 setLocale 才加载，加载前 t() 回落到中文", () => {
  // 子进程里伪造 `window`，走与浏览器相同的分支（不触发 Node 的预加载）。
  const indexUrl = new URL("../i18n/index.ts", import.meta.url).href;
  const zhUrl = new URL("../i18n/zh-CN.ts", import.meta.url).href;
  const enUrl = new URL("../i18n/en.ts", import.meta.url).href;

  const script = `
    globalThis.window = {
      localStorage: {
        getItem: (key) => (key === "pierwave.locale" ? "zh-CN" : null),
        setItem: () => {},
      },
    };
    const i18n = await import(${JSON.stringify(indexUrl)});
    const zh = (await import(${JSON.stringify(zhUrl)})).default;
    const en = (await import(${JSON.stringify(enUrl)})).default;

    const key = "app.retry";
    if (i18n.getLocale() !== "zh-CN") throw new Error("initial locale must be zh-CN");
    if (i18n.isDictionaryLoaded("zh-CN")) throw new Error("zh must stay lazy in the browser");
    if (i18n.isDictionaryLoaded("en")) throw new Error("en must stay lazy in the browser");
    await i18n.loadDictionary("zh-CN");
    if (i18n.isDictionaryLoaded("en")) throw new Error("loading zh must not load en");
    if (i18n.t(key) !== zh.app.retry) throw new Error("zh lookup is broken");

    i18n.setLocale("en");
    // 下载尚未完成：t() 必须继续返回中文，不能是键名或空串。
    const during = i18n.t(key);
    if (during !== zh.app.retry) throw new Error("t() flashed a raw key: " + during);

    for (let i = 0; i < 200 && i18n.getLocale() !== "en"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (i18n.getLocale() !== "en") throw new Error("locale never switched");
    if (!i18n.isDictionaryLoaded("en")) throw new Error("en dictionary was not loaded");
    if (i18n.t(key) !== en.app.retry) throw new Error("t() did not switch to en: " + i18n.t(key));

    i18n.setLocale("zh-CN");
    if (i18n.t(key) !== zh.app.retry) throw new Error("switch back to zh failed");

    console.log("lazy-ok");
  `;

  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.match(output, /lazy-ok/);
});

test("英文首访（浏览器语言为 en）：导入时英文未加载，加载完成后可同步取英文", () => {
  const indexUrl = new URL("../i18n/index.ts", import.meta.url).href;
  const zhUrl = new URL("../i18n/zh-CN.ts", import.meta.url).href;
  const enUrl = new URL("../i18n/en.ts", import.meta.url).href;

  const script = `
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key) => (key === "pierwave.locale" ? "en" : null),
          setItem: () => {},
        },
      },
    });
    const i18n = await import(${JSON.stringify(indexUrl)});
    const zh = (await import(${JSON.stringify(zhUrl)})).default;
    const en = (await import(${JSON.stringify(enUrl)})).default;

    if (i18n.getLocale() !== "en") throw new Error("initial locale must be en");
    if (i18n.isDictionaryLoaded("zh-CN")) throw new Error("zh loaded eagerly");
    if (i18n.isDictionaryLoaded("en")) throw new Error("en loaded eagerly");
    const key = "app.retry";
    const before = i18n.t(key);
    // 首访渲染前 main 会等当前语言 chunk；此时两份都未加载，只允许回落到键名，
    // 绝不能悄悄下载另一份语言或显示半截词典。
    if (before !== key) throw new Error("pre-load fallback must be the key, got " + before);

    await i18n.loadDictionary(i18n.getLocale());
    if (i18n.isDictionaryLoaded("zh-CN")) throw new Error("loading en must not load zh");
    if (i18n.t(key) !== en.app.retry) throw new Error("en lookup broken after load");

    console.log("first-visit-ok");
  `;

  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.match(output, /first-visit-ok/);
});

test("setLocale 对未知语言不做任何事", () => {
  setCurrentLocale("zh-CN");
  setLocale("fr");
  assert.equal(t("app.retry"), "重试");
  setCurrentLocale("en");
});
