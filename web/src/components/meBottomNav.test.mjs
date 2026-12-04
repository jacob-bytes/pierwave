import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { ME_SECTION_IDS } from "../lib/meSections.ts";

/**
 * 390 门户底部导航的源码级契约（项目只装了 node:test，没有 DOM 运行时）。
 *
 * 运行时读数（四项实测宽度、激活态、安全区、内容不被遮、768/1440 不显示、
 * 弹窗层级）由 `web/scripts/shots-me-bottom-nav.mjs` 复验。
 */

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

const NAV = read("components/me/MeBottomNav.tsx");
const SHELL = read("components/me/MeShell.tsx");
const APP_SHELL = read("components/AppShell.tsx");

/* ------------------------------------------------------------------------- */
/* 1. 只在 <md 出现、5 项等分                                                 */
/* ------------------------------------------------------------------------- */

test("bottom nav is fixed, md:hidden and one equal column per section", () => {
  assert.match(NAV, /data-slot="me-bottom-nav"/);
  // 固定贴底，左右拉满；`md:hidden` 与顶部标签的 md 断点是同一个。
  assert.match(NAV, /"fixed inset-x-0 bottom-0 z-40[^"]*"/);
  assert.match(NAV, /md:hidden/);
  // 列数跟 meSections() 走：不写 grid-cols-5，删「用量」后自动 4 列。
  assert.match(NAV, /const sections = meSections\(\)/);
  assert.match(NAV, /repeat\(\$\{sections\.length\}, minmax\(0, 1fr\)\)/);
  assert.doesNotMatch(NAV, /grid-cols-\d/);
  // 等分靠 grid；每项 min-w-0 + truncate，长英文标签也不会撑出横向滚动。
  assert.match(NAV, /grid h-14/);
  assert.match(NAV, /min-h-14 min-w-0 flex-col/);
  assert.match(NAV, /truncate/);
  // 入口 / 顺序 / 路径全部来自唯一来源 meSections()。
  assert.match(NAV, /sections\.map\(/);
  assert.match(NAV, /to=\{section\.path\}/);
});

test("each existing section id owns exactly one 20px icon mapping", () => {
  // 删 / 增 section 不需要先改图标表：没登记的入口走中性兜底图标，
  // 但当前存在的每一项都应有专属图标。
  assert.match(NAV, /const FALLBACK_ICON: LucideIcon = CircleIcon/);
  assert.match(NAV, /SECTION_ICONS\[section\.id\] \?\? FALLBACK_ICON/);
  for (const id of ME_SECTION_IDS) {
    assert.match(
      NAV,
      new RegExp(`^\\s{2}${id}: [A-Z][A-Za-z0-9]+Icon,$`, "m"),
      `${id} has no icon in SECTION_ICONS`,
    );
  }
  // 图标 20px 走全站三档图标 token（icon-lg = 20px），不临时写 size-[19px]。
  assert.match(NAV, /<Icon className="icon-lg" aria-hidden="true" \/>/);
  assert.doesNotMatch(NAV, /size-\[1[0-9]px\]/);
  // 标签 11px：全站下限，不再往下缩。
  assert.match(NAV, /text-\[11px\]/);
  assert.doesNotMatch(NAV, /text-\[(?:8|9|10)px\]/);
});

/* ------------------------------------------------------------------------- */
/* 2. 激活态 / 无障碍                                                        */
/* ------------------------------------------------------------------------- */

test("active item uses primary and a light primary tint, aria-current=page", () => {
  assert.match(NAV, /const active = activeSection\(pathname\)/);
  assert.match(NAV, /const isActive = active\?\.id === section\.id/);
  assert.match(NAV, /aria-current=\{isActive \? "page" : undefined\}/);
  // 激活 = primary 文字 + 图标后面一层 10% primary 底；不新增色相。
  assert.match(NAV, /isActive\s*\n?\s*\? "font-medium text-primary"/);
  assert.match(NAV, /isActive && "bg-primary\/10"/);
  assert.match(NAV, /text-muted-foreground hover:text-foreground/);
  // 只用设计 token，不写死颜色 / 不借别的色板。
  assert.doesNotMatch(NAV, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(NAV, /oklch\(|rgb\(|hsl\(/);
  assert.doesNotMatch(
    NAV,
    /(?:text|bg|border|ring|outline)-(?:red|blue|green|emerald|amber|orange|indigo|violet|purple|pink|cyan|teal|sky|lime|rose|yellow|slate|gray|zinc|neutral|stone)-/,
  );
  // 导航条本身也是 token：背景 / 边框。
  assert.match(NAV, /border-t border-border bg-background\/95/);
});

test("labels are text, icons are decorative, focus stays visible inside the bar", () => {
  // 有文字标签，图标 aria-hidden；不靠图标单独表达含义。
  assert.match(NAV, /aria-hidden="true"/);
  assert.match(NAV, /\{t\(section\.labelKey\)\}/);
  // 导航有可读名称，且与顶部标签是两个不同的 landmark。
  assert.match(NAV, /aria-label=\{t\("me\.bottomNav\.ariaLabel"\)\}/);
  assert.equal(hasKey(zh, "me.bottomNav.ariaLabel"), "个人中心底部导航");
  assert.equal(
    hasKey(en, "me.bottomNav.ariaLabel"),
    "Account center bottom navigation",
  );
  assert.notEqual(
    hasKey(en, "me.bottomNav.ariaLabel"),
    hasKey(en, "me.tabs.ariaLabel"),
  );
  // 贴底控件的 outline 不能掉出视口：往内画。全局 `a:focus-visible` 的
  // 2px/offset 2 在无层规则里，utility 压不过它，所以这里用 `!`。
  assert.match(
    NAV,
    /focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-ring/,
  );
  assert.doesNotMatch(NAV, /focus-visible:outline-offset-2[^!]/);
  // 56px 高、78px 宽：触控目标远大于 44px。
  assert.match(NAV, /min-h-14/);
});

/* ------------------------------------------------------------------------- */
/* 3. 安全区 / 内容留白 / scroll-padding                                     */
/* ------------------------------------------------------------------------- */

test("the bar pads the iOS safe area and the content reserves the same height", () => {
  // 要求的安全区写法原样保留在组件里。
  assert.ok(NAV.includes("pb-[env(safe-area-inset-bottom)]"));
  // 内容区底部留白：只用一份 class，加载 / 错误 / 正常三条分支都吃到。
  assert.match(
    SHELL,
    /import \{ ME_BOTTOM_NAV_PADDING_CLASS \} from "@\/lib\/meBottomNav"/,
  );
  assert.match(
    SHELL,
    /<div data-slot="me-bottom-inset" className=\{ME_BOTTOM_NAV_PADDING_CLASS\}>/,
  );
  // 滚动容器（AppShell 的 main）同步 scroll-padding-bottom，键盘聚焦最后一张卡
  // 时不会被导航条盖住。
  assert.match(
    APP_SHELL,
    /import \{ ME_BOTTOM_NAV_SCROLL_PADDING_CLASS \} from "@\/lib\/meBottomNav"/,
  );
  assert.match(
    APP_SHELL,
    /isMePath\(pathname\) && ME_BOTTOM_NAV_SCROLL_PADDING_CLASS/,
  );
  // 回归：内容区滚动行为不动；商店页自带门户内边距，其余页面仍是 24px。
  assert.match(APP_SHELL, /overflow-y-auto overscroll-y-contain/);
  assert.match(APP_SHELL, /storePage \? "p-0" : "p-6"/);
});

/* ------------------------------------------------------------------------- */
/* 4. 与顶部标签的关系 / 弹窗层级                                            */
/* ------------------------------------------------------------------------- */

test("mobile hides the top tabs so only one nav shows the current page", () => {
  // 选「隐藏其一」：<md 整条顶部标签隐藏，底部导航是唯一带高亮的那条，
  // 同一屏不会出现两个 aria-current 条目；md: 起由顶部标签接管。
  assert.match(SHELL, /<ScrollFade className="max-md:hidden">/);
  assert.match(SHELL, /<MeTabs \/>/);
  // 断点只有一个来源：顶部标签 max-md:hidden 与底部导航 md:hidden。
  assert.match(NAV, /md:hidden/);
  // 导航在内容之前：fixed 定位不影响视觉，但键盘 / 读屏先到导航。
  assert.match(SHELL, /<MeBottomNav \/>\s*<div\s+data-slot="me-bottom-inset"/);
  // 三个分支（加载 / 错误 / 正常）共用同一个实例。
  assert.match(SHELL, /data-slot="me-bottom-inset"[^>]*>\s*\{body\}/);
  assert.equal((SHELL.match(/<MeBottomNav \/>/g) ?? []).length, 1);
});

test("bottom nav sits below the Dialog layer so overlays cover it", () => {
  const dialog = read("components/ui/dialog.tsx");
  assert.match(dialog, /z-50/);
  const navZ = Number(NAV.match(/inset-x-0 bottom-0 z-(\d+)/)?.[1]);
  assert.equal(navZ, 40);
  assert.ok(navZ < 50, `bottom nav z-${navZ} must stay below Dialog z-50`);
});
