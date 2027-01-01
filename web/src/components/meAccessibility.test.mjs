import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

/**
 * 用户门户（概览 / 订阅 / 转发 / 套餐）空态与错误态的源码级契约。
 *
 * 组件级渲染断言需要 DOM 运行时（项目只装了 node:test），这里对源文件做
 * 契约检查：统一组件、统一尺寸、错误可重试、无障碍关联、对比度与触控尺寸。
 * 运行时版本见 `web/scripts/shots-me-states.mjs`（Playwright）。
 */

const PORTAL_PAGES = [
  "pages/me/Overview.tsx",
  "pages/me/Subscription.tsx",
  "pages/me/Forwards.tsx",
  "pages/me/Packages.tsx",
];

const PORTAL_SURFACES = [
  ...PORTAL_PAGES,
  "components/me/MyForwardsCard.tsx",
  "components/me/MyChainsCard.tsx",
  "components/me/MyForwardUsageCard.tsx",
  "components/me/MeResourcesCard.tsx",
  "components/me/MeShell.tsx",
  "components/me/MeBottomNav.tsx",
  "components/me/MeStatus.tsx",
  "components/me/MeRenewalNotice.tsx",
  "components/me/AccountActivityCard.tsx",
  "components/me/AccountActivityList.tsx",
  "components/me/SubscriptionAlertBar.tsx",
  "components/me/ResetSubscriptionDialog.tsx",
  "components/me/MyForwardFormDialog.tsx",
  "components/me/MyChainFormDialog.tsx",
  "components/me/MyChainEditDialog.tsx",
  "components/me/overview/OverviewCardA.tsx",
  "components/sessions/SessionList.tsx",
  "components/subscriptions/SubscriptionQrDialog.tsx",
];

/* ------------------------------------------------------------------------- */
/* 目标一：统一 EmptyState / ListError                                        */
/* ------------------------------------------------------------------------- */

test("EmptyState owns one size contract: 28px icon, 13–14px title, 12px body, 24–32px padding", () => {
  const source = read("components/common/EmptyState.tsx");
  // 图标 28px（size-7），不再用 40px 圆形底 + 20px 图标。
  assert.match(source, /"size-7 shrink-0"/);
  assert.match(source, /size === "sm" \? "text-\[13px\]" : "text-sm"/);
  assert.match(source, /text-\[13px\] leading-relaxed text-muted-foreground/);
  assert.match(source, /size === "sm" \? "py-6" : "py-8"/);
  assert.match(source, /gap-2\.5/);
  // 最多一个动作入口：action 只渲染在一个容器里。
  assert.equal((source.match(/data-slot="empty-state-action"/g) ?? []).length, 1);
  assert.match(source, /data-slot="empty-state-icon"/);
  assert.match(source, /aria-hidden="true"/);
});

test("ListError mirrors EmptyState geometry and keeps a single retry action", () => {
  const source = read("components/common/ListError.tsx");
  assert.match(source, /role="alert"/);
  assert.match(source, /"size-7 shrink-0 text-destructive"/);
  assert.match(source, /text-sm font-medium/);
  assert.match(source, /text-\[13px\] leading-relaxed text-muted-foreground/);
  assert.match(source, /py-8/);
  assert.match(source, /t\("common\.retry"\)/);
  assert.match(source, /onClick=\{onRetry\}/);
  assert.match(source, /aria-busy=\{retrying\}/);
  // 图标与 spinner 都是装饰。
  assert.match(source, /aria-hidden="true"/);
});

test("the four portal pages only use the shared empty/error components", () => {
  const expected = {
    "pages/me/Overview.tsx": ["ListError"],
    "components/me/overview/OverviewCardA.tsx": ["EmptyState"],
    "pages/me/Subscription.tsx": ["EmptyState"],
    "components/me/MyForwardsCard.tsx": ["EmptyState", "ListError"],
    "components/me/MyChainsCard.tsx": ["EmptyState", "ListError"],
    "components/me/MyForwardUsageCard.tsx": ["EmptyState", "ListError"],
    "components/me/MeShell.tsx": ["ListError"],
    "components/sessions/SessionList.tsx": ["EmptyState", "ListError"],
    "pages/me/Packages.tsx": ["EmptyState", "ListError"],
  };
  for (const [file, components] of Object.entries(expected)) {
    const source = read(file);
    for (const component of components) {
      assert.ok(
        source.includes(`<${component}`),
        `${file} must render <${component}>`,
      );
    }
    // 不允许在页面里另写一套空态/错误态排版。
    assert.doesNotMatch(
      source,
      /function (?:EmptyRow|ErrorRow|LocalEmptyState|LocalError)\b/,
      `${file} defines a local empty/error component`,
    );
  }
  // 用户端空态统一 default 尺寸；size="sm" 只留给管理端/表格紧凑场景。
  for (const file of [
    "pages/me/Subscription.tsx",
    "components/me/MyForwardsCard.tsx",
    "components/me/MyChainsCard.tsx",
    "components/me/MyForwardUsageCard.tsx",
    "components/me/overview/OverviewCardA.tsx",
    "pages/me/Packages.tsx",
  ]) {
    const source = read(file);
    assert.doesNotMatch(
      source,
      /<EmptyState(?:\s+size="sm"|\s*\n\s*size="sm")/,
      `${file} must use the unified default empty size`,
    );
  }
});

test("every portal ListError passes a retry handler and copy", () => {
  for (const file of [
    "pages/me/Overview.tsx",
    "components/me/MyForwardsCard.tsx",
    "components/me/MyChainsCard.tsx",
    "components/me/MyForwardUsageCard.tsx",
    "components/me/MeShell.tsx",
    "components/sessions/SessionList.tsx",
    "pages/me/Packages.tsx",
  ]) {
    const source = read(file);
    if (!source.includes("<ListError")) continue;
    const usage = source.slice(source.indexOf("<ListError"));
    const block = usage.slice(0, 500);
    assert.match(block, /title=/, `${file}: missing title`);
    assert.match(block, /message=/, `${file}: missing message`);
    assert.match(block, /onRetry=/, `${file}: missing retry`);
  }
  // 资源卡三块太窄，用等价的 inline 错误；同样必须有 role=alert 与重试。
  const resources = read("components/me/MeResourcesCard.tsx");
  assert.match(resources, /role="alert"/);
  assert.match(resources, /data-slot="me-resource-error"/);
  assert.match(resources, /onClick=\{onRetry\}/);
});

/* ------------------------------------------------------------------------- */
/* 目标二：无障碍走查                                                        */
/* ------------------------------------------------------------------------- */

test("every icon-only button in the portal has an aria-label", () => {
  for (const file of PORTAL_SURFACES) {
    const source = read(file);
    for (const match of source.matchAll(
      /<Button\b[^>]*\bsize="icon[^"]*"[^>]*>/g,
    )) {
      assert.match(
        match[0],
        /aria-label=/,
        `${file}: icon-only button without aria-label → ${match[0]}`,
      );
    }
  }
});

test("decorative icons are aria-hidden across the portal", () => {
  const ICON_TAG = /<([A-Z][A-Za-z0-9]*Icon)\b[\s\S]*?\/>/g;
  for (const file of PORTAL_SURFACES) {
    const source = read(file);
    for (const match of source.matchAll(ICON_TAG)) {
      assert.match(
        match[0],
        /aria-hidden="true"/,
        `${file}: decorative ${match[1]} is not aria-hidden`,
      );
    }
  }
});

test("form errors are associated with their controls", () => {
  const formField = read("components/FormField.tsx");
  // 必填：视觉星号 aria-hidden，控件拿 aria-required；
  // 错误：稳定 id + aria-invalid + aria-describedby。
  assert.match(formField, /"aria-required": true/);
  assert.match(formField, /aria-describedby/);
  assert.match(formField, /aria-invalid/);
  assert.match(formField, /aria-hidden="true"/);
  assert.match(formField, /const errorId = `\$\{baseId\}-error`/);

  const forward = read("components/me/MyForwardFormDialog.tsx");
  assert.match(forward, /aria-required="true"/);
  assert.match(forward, /aria-invalid=\{Boolean\(/);
  assert.match(forward, /"my-forward-server-error"/);

  const chain = read("components/me/MyChainFormDialog.tsx");
  assert.match(chain, /error=\{fieldErrors\.template\}/);
  assert.match(chain, /error=\{fieldErrors\.entryPort\}/);
  assert.match(chain, /error=\{fieldErrors\.targetHost\}/);
  assert.match(chain, /error=\{fieldErrors\.targetPort\}/);
  // 校验失败后把焦点送到第一个错误字段。
  assert.match(chain, /focusFirstInvalid/);
  assert.match(chain, /document\.getElementById\(id\)\?\.focus\(\)/);

  const edit = read("components/me/MyChainEditDialog.tsx");
  assert.match(edit, /error=\{fieldErrors\.name\}/);
  assert.match(edit, /error=\{fieldErrors\.targetHost\}/);
  assert.match(edit, /error=\{fieldErrors\.targetPort\}/);
  assert.match(edit, /document\.getElementById\(id\)\?\.focus\(\)/);
});

test("dialogs stay modal (Radix focus trap / Esc / focus restore)", () => {
  for (const file of [
    "components/me/MyForwardFormDialog.tsx",
    "components/me/MyChainFormDialog.tsx",
    "components/me/MyChainEditDialog.tsx",
    "pages/me/Subscription.tsx",
    "components/me/MyForwardsCard.tsx",
    "components/me/MyChainsCard.tsx",
    "components/me/AccountActivityCard.tsx",
  ]) {
    const source = read(file);
    assert.doesNotMatch(source, /modal=\{false\}/, `${file}: non-modal dialog`);
    assert.doesNotMatch(source, /autoFocus/, `${file}: manual autofocus`);
  }
  // 运行时断言在 shots-me-states.mjs：Esc 关闭 + 焦点回到触发按钮。
});

test("table headers carry scope=col", () => {
  const table = read("components/ui/table.tsx");
  assert.match(table, /scope = "col"/);
  assert.match(table, /scope=\{scope\}/);
  // 转发表格走统一 TableHead，不自己写 th。
  const forwards = read("components/me/MyForwardsCard.tsx");
  assert.match(forwards, /<TableHead/);
  assert.doesNotMatch(forwards, /<th\b/);
});

test("status is never colour-only", () => {
  const dot = read("components/me/StatusDot.tsx");
  assert.match(dot, /role="img"/);
  assert.match(dot, /aria-label=\{label\}/);
  const status = read("components/me/MeStatus.tsx");
  assert.match(status, /t\(meta\.labelKey\)/);
  // 徽章文字本身说明状态；颜色只是补充。
  assert.match(status, /<Badge/);
});

test("390px key controls keep a ≥44px touch target", () => {
  const button = read("components/ui/button.tsx");
  assert.match(button, /max-sm:min-h-11/);
  assert.match(button, /max-sm:min-w-11/);
  // 输入框 / 下拉 / 开关也有 44px 的手机最低高度或热区。
  const input = read("components/ui/input.tsx");
  assert.match(input, /max-sm:min-h-11/);
  const select = read("components/ui/select.tsx");
  assert.match(select, /max-sm:min-h-11/);
  assert.match(select, /max-sm:min-h-11 cursor-default/);
  const switchControl = read("components/ui/switch.tsx");
  assert.match(switchControl, /after:-inset-y-4/);
  const tabs = read("components/me/MeShell.tsx");
  assert.match(tabs, /min-h-11/);
  const subscription = read("pages/me/Subscription.tsx");
  assert.match(subscription, /className="h-10! w-\[132px\] text-xs sm:w-\[150px\]"/);
  assert.match(subscription, /h-8 ps-8 text-xs max-sm:h-10/);
  assert.match(subscription, /h-8 w-full text-xs max-sm:h-10/);
  // 移动端卡片里的复制按钮不再被压到 28px。
  const mobileCard = read("components/common/MobileDataCard.tsx");
  assert.doesNotMatch(mobileCard, /max-sm:min-h-7/);
  // 开关的 ::after 热区 ≥44px。
  const forwards = read("components/me/MyForwardsCard.tsx");
  assert.equal(
    (forwards.match(/after:-inset-x-3\.5 after:-inset-y-4/g) ?? []).length,
    2,
  );
  const edit = read("components/me/MyChainEditDialog.tsx");
  assert.match(edit, /after:-inset-y-4/);
  // 设置页 tab 触发器与公共 tabs 也满足 44px。
  const tabsUi = read("components/ui/tabs.tsx");
  assert.match(tabsUi, /max-sm:min-w-11/);
  assert.match(tabsUi, /max-sm:h-12/);
  // 公共 /status 工具栏的分段控件、分组标签、搜索框与清除图标。
  const toolbar = read("components/status/Toolbar.tsx");
  assert.match(toolbar, /max-sm:h-12 shrink-0 items-center/);
  assert.match(toolbar, /max-sm:h-11 max-sm:min-w-11/);
  assert.match(toolbar, /max-sm:size-11/);
});

/* ------------------------------------------------------------------------- */
/* 对比度：按 index.css 的真实 token 计算（WCAG 2.x）                          */
/* ------------------------------------------------------------------------- */

function oklchToRgb(L, C, H) {
  const h = (H * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return linear.map((value) => {
    const clamped = Math.max(0, Math.min(1, value));
    return clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * clamped ** (1 / 2.4) - 0.055;
  });
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((value) => {
    const clamped = Math.max(0, Math.min(1, value));
    return clamped <= 0.04045
      ? clamped / 12.92
      : ((clamped + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const first = luminance(a);
  const second = luminance(b);
  return (
    (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
  );
}

function mix(fg, bg, alpha) {
  return fg.map((value, index) => value * alpha + bg[index] * (1 - alpha));
}

function readTokens() {
  const css = read("index.css");
  const block = (selector) => {
    const match = css.match(
      new RegExp(`${selector}\\s*\\{([\\s\\S]*?)\\n\\}`, "m"),
    );
    assert.ok(match, `missing ${selector} block in index.css`);
    return match[1];
  };
  const parse = (body) => {
    const tokens = {};
    for (const match of body.matchAll(
      /--([a-z-]+):\s*oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/g,
    )) {
      tokens[match[1]] = oklchToRgb(
        Number(match[2]),
        Number(match[3]),
        Number(match[4]),
      );
    }
    return tokens;
  };
  return {
    dark: parse(block(":root,\\n\\.dark")),
    light: parse(block('\\[data-theme="light"\\]')),
  };
}

test("text tokens meet 4.5:1 in both themes (including 11px supporting text)", () => {
  const themes = readTokens();
  const required = [
    ["foreground", "card"],
    ["muted-foreground", "card"],
    ["muted-foreground", "muted"],
    ["muted-foreground", "background"],
    ["primary", "card"],
    ["success", "card"],
    ["warning", "card"],
    ["destructive", "card"],
  ];
  for (const [theme, tokens] of Object.entries(themes)) {
    for (const [fg, bg] of required) {
      const ratio = contrast(tokens[fg], tokens[bg]);
      assert.ok(
        ratio >= 4.5,
        `${theme}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1 < 4.5:1`,
      );
    }
    // 门户里实际使用的带色底（修复后的 5% / 10% 组合）。
    const tinted = [
      ["destructive", mix(tokens.destructive, tokens.card, 0.05)],
      // 亮色正向状态胶囊（active / paid / fulfilled / bound）改用 5% 绿底。
      ["success", mix(tokens.success, tokens.card, 0.05)],
      ["warning", mix(tokens.warning, tokens.card, 0.1)],
      ["primary", mix(tokens.primary, tokens.card, 0.1)],
    ];
    for (const [fg, bg] of tinted) {
      const ratio = contrast(tokens[fg], bg);
      assert.ok(
        ratio >= 4.5,
        `${theme}: ${fg} on tinted surface = ${ratio.toFixed(2)}:1 < 4.5:1`,
      );
    }
    // 实心破坏性按钮：`text-background` 落在 `bg-destructive` 上。
    const solid = contrast(tokens.background, tokens.destructive);
    assert.ok(
      solid >= 4.5,
      `${theme}: background on destructive = ${solid.toFixed(2)}:1 < 4.5:1`,
    );
    // `text-foreground/80` 这类半透明正文。
    const faded = contrast(mix(tokens.foreground, tokens.card, 0.8), tokens.card);
    assert.ok(
      faded >= 4.5,
      `${theme}: foreground/80 on card = ${faded.toFixed(2)}:1 < 4.5:1`,
    );
  }
});

test("portal tinted surfaces use the contrast-checked alphas", () => {
  // 10% 的破坏性底色只有 4.35 / 4.26:1，门户统一改用 5%。
  const status = read("components/me/MeStatus.tsx");
  assert.doesNotMatch(status, /bg-destructive\/10/);
  assert.match(status, /bg-destructive\/5/);
  assert.match(status, /className="text-warning"/);
  assert.doesNotMatch(status, /text-(?:warning|destructive)\/90/);

  const renewal = read("components/me/MeRenewalNotice.tsx");
  assert.doesNotMatch(renewal, /bg-destructive\/10/);
  assert.match(renewal, /bg-destructive\/5/);

  const tone = read("components/packages/packageTone.ts");
  assert.match(tone, /destructive: "bg-destructive\/5 text-destructive"/);

  const forward = read("components/me/MyForwardsCard.tsx");
  assert.doesNotMatch(forward, /text-warning\/90/);
  const chains = read("components/me/MyChainsCard.tsx");
  assert.doesNotMatch(chains, /text-warning\/90/);

  for (const file of [
    "components/me/MyChainFormDialog.tsx",
    "components/me/MyChainEditDialog.tsx",
  ]) {
    const source = read(file);
    assert.doesNotMatch(source, /bg-destructive\/10/);
    assert.match(source, /bg-destructive\/5/);
  }

  // 协议筛选 chip 的数量不再用 opacity 降对比度。
  const subscription = read("pages/me/Subscription.tsx");
  assert.doesNotMatch(subscription, /opacity-70/);
});

test("solid destructive variant exists for confirm actions", () => {
  const button = read("components/ui/button.tsx");
  assert.match(button, /"destructive-solid":/);
  assert.match(button, /bg-destructive text-background/);
  const portalDialogs = [
    "components/me/ResetSubscriptionDialog.tsx",
    "components/me/MyForwardsCard.tsx",
    "components/me/MyChainsCard.tsx",
    "components/me/MyChainEditDialog.tsx",
    "components/me/AccountActivityCard.tsx",
    "components/me/AccountActivityList.tsx",
  ];
  for (const file of portalDialogs) {
    assert.match(
      read(file),
      /variant="destructive-solid"/,
      `${file}: confirm action must use the accessible destructive variant`,
    );
  }
});

test("portal dialogs explicitly return focus to their trigger", () => {
  // Radix FocusScope 在 StrictMode 下会把焦点还给已卸载的节点；门户弹窗
  // 统一用 useFocusReturn 在关闭后补一次归还。
  const files = [
    "components/me/MyForwardsCard.tsx",
    "components/me/MyChainsCard.tsx",
    "components/me/AccountActivityCard.tsx",
    "components/me/AccountActivityList.tsx",
    "pages/me/Subscription.tsx",
  ];
  for (const file of files) {
    const source = read(file);
    assert.match(source, /useFocusReturn/, `${file}: missing focus return`);
    assert.match(
      source,
      /focusReturn\.restore|qrFocus\.restore|resetFocus\.restore/,
      `${file}: missing restore call`,
    );
  }
});

test("lists use real list semantics and tables keep a caption", () => {
  const forwards = read("components/me/MyForwardsCard.tsx");
  assert.match(forwards, /<TableCaption/);
  assert.match(forwards, /<TableBody>/);
  const chains = read("components/me/MyChainsCard.tsx");
  assert.match(chains, /<ul className="divide-y divide-border">/);
  assert.match(chains, /<li className=/);
  const packages = read("pages/me/Packages.tsx");
  assert.match(packages, /<ul className="divide-y divide-border">/);
  assert.match(packages, /<ol data-slot="event-timeline">/);
  const subscription = read("pages/me/Subscription.tsx");
  assert.match(subscription, /<ul\n\s+data-slot="me-nodes-grid"/);
  // 节点磁贴是纯展示的列表项，不能为了 focus-visible 样式假装可交互地进入
  // Tab 序列（读屏 / 键盘会停在一个没有任何操作的元素上）。
  const tile = subscription.slice(
    subscription.indexOf('data-slot="me-node-tile"'),
  );
  assert.doesNotMatch(tile.slice(0, 1000), /tabIndex=/);
  assert.doesNotMatch(subscription, /tabIndex=\{0\}/);
  // 仅剩「已全部加载」状态文本保留程序化聚焦（-1），用于加载完成后的焦点安置。
  assert.match(
    subscription,
    /data-slot="me-nodes-all-loaded"[\s\S]{0,200}tabIndex=\{-1\}/,
  );
});
