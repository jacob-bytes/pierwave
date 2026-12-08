import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 链模板图标的源码守卫。
 *
 * 模板跟「链路 / 路径」走 `RouteIcon`，不再用 `{}`（BracesIcon）；
 * 尺寸、对齐与 aria 保持原样 —— 这层只换图标组件，不动样式类。
 * 用户端 `MyChainsCard` 的空态代表「我的链」，跟随卡片已用的
 * `WaypointsIcon`（路径节点），避免把 `{}` 读成代码编辑。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const appShell = read("./AppShell.tsx");
const chains = read("../pages/Chains.tsx");
const templates = read("../pages/ChainTemplates.tsx");
const multiSelect = read("./chains/ChainTemplateMultiSelectField.tsx");
const myChains = read("./me/MyChainsCard.tsx");

test("admin nav uses RouteIcon for chain templates", () => {
  assert.match(appShell, /RouteIcon/);
  assert.doesNotMatch(appShell, /BracesIcon/);
  assert.match(
    appShell,
    /labelKey: "nav\.chainTemplates",\s*icon: RouteIcon/,
  );
  // 导航图标仍由 NavEntry 统一给 icon-sm / icon-md，没有单独写尺寸。
  assert.match(appShell, /<Icon className=\{item\.sub \? "icon-sm" : "icon-md"\} \/>/);
});

test("chains page and template list replace the braces glyph", () => {
  assert.doesNotMatch(chains, /BracesIcon|Braces\b/);
  assert.doesNotMatch(templates, /BracesIcon|Braces\b/);
  // 「从模板创建」按钮尺寸仍是 3.5，只是图标换成路径。
  assert.equal(
    (chains.match(/<RouteIcon className="size-3\.5" \/>/g) ?? []).length,
    2,
    "启用 / 禁用两种按钮都用同尺寸 RouteIcon",
  );
  // 模板列表行与空态：行图标保持 4px，空态沿用 EmptyState 的 icon 接口。
  assert.match(
    templates,
    /<RouteIcon className="size-4 shrink-0 text-muted-foreground" \/>/,
  );
  assert.equal((templates.match(/icon=\{RouteIcon\}/g) ?? []).length, 2);
});

test("package template multi-select uses RouteIcon without changing its slot", () => {
  assert.doesNotMatch(multiSelect, /BracesIcon/);
  assert.match(
    multiSelect,
    /import \{ ListChecksIcon, RefreshCwIcon, RouteIcon \} from "lucide-react"/,
  );
  // Alert 的图标位置没有 size / aria 覆写，保持原来的默认样式。
  assert.match(multiSelect, /<RouteIcon \/>/);
});

test("user-side MyChainsCard uses the chain symbol, not braces", () => {
  assert.doesNotMatch(myChains, /BracesIcon|Braces\b/);
  assert.match(myChains, /WaypointsIcon/);
  assert.equal(
    (myChains.match(/icon=\{WaypointsIcon\}/g) ?? []).length,
    3,
    "unsupported / blocked / empty 三个空态都换成链节点图标",
  );
});
