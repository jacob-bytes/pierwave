import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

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

const ME_FILES = [
  "pages/me/Overview.tsx",
  "pages/me/Subscription.tsx",
  "pages/me/Forwards.tsx",
  "pages/me/Packages.tsx",
  "components/me/overview/OverviewCardA.tsx",
  "components/me/MeNumber.tsx",
  "components/me/AccountActivityCard.tsx",
  "components/me/MeTrafficBars.tsx",
  "components/me/MyForwardsCard.tsx",
  "components/me/MyForwardUsageCard.tsx",
  "components/me/MyChainsCard.tsx",
];

// ---------------------------------------------------------------------------
// 6：数字 22px / tabular / semibold，单位 12px muted
// ---------------------------------------------------------------------------
test("MeNumber is the single 22px metric style: value 22/600/tabular, unit 12 muted", () => {
  const source = read("components/me/MeNumber.tsx");
  assert.match(source, /ME_METRIC_VALUE_CLASS/);
  assert.match(source, /ME_METRIC_UNIT_CLASS/);
  assert.match(source, /data-slot="me-number-value"/);
  assert.match(source, /data-slot="me-number-unit"/);

  const style = read("lib/meNumbers.ts");
  assert.match(style, /text-\[22px\]/);
  assert.match(style, /font-semibold/);
  assert.match(style, /tabular-nums/);
  assert.match(style, /text-xs font-normal[^"]*text-muted-foreground/);
  // 14px / 13px 的等宽特殊写法不再出现。
  assert.equal(style.includes("text-[14px]"), false);
  assert.equal(style.includes("font-mono"), false);
});

test("overview ring and three stats all render MeNumber", () => {
  const card = read("components/me/overview/OverviewCardA.tsx");
  assert.equal((card.match(/<MeNumber/g) ?? []).length, 4);
  assert.doesNotMatch(card, /text-\[14px\]/);
  assert.doesNotMatch(card, /font-mono/);
  // 已用额度后面的「/ 50 GB」是 12px muted，而不是 13px。
  assert.match(card, /text-xs font-normal tracking-normal text-muted-foreground/);
});

test("package usage and history numbers use MeNumber, not 13px mono", () => {
  const packages = read("pages/me/Packages.tsx");
  assert.match(packages, /<UsageBar[\s\S]*?emphasis/);
  assert.equal((packages.match(/<MeNumber/g) ?? []).length, 1);
  assert.doesNotMatch(packages, /font-mono text-\[13px\]/);
  assert.doesNotMatch(packages, /text-\[14px\]/);

  const usage = read("components/UsageBar.tsx");
  assert.match(usage, /emphasis/);
  assert.match(usage, /<MeNumber/);
});

test("member pages no longer use text-[14px]; numeric badges drop mono", () => {
  for (const file of ME_FILES) {
    const source = read(file);
    assert.equal(
      source.includes("text-[14px]"),
      false,
      `${file} must not use text-[14px]`,
    );
  }
  // URL / 地址 / 表单输入仍可用等宽，但配额与协议徽章不再用。
  for (const file of [
    "pages/me/Packages.tsx",
    "components/me/MyForwardsCard.tsx",
    "components/me/MyChainsCard.tsx",
  ]) {
    const source = read(file);
    assert.equal(
      source.includes("font-mono type-micro"),
      false,
      `${file} numeric badges must not be mono`,
    );
  }
});

// ---------------------------------------------------------------------------
// 8：套餐卡三格同构（label / value / foot 一条基线），390 与 1440 一致
// ---------------------------------------------------------------------------
test("plan stats share one 3-column label/value/foot grid at every width", () => {
  const card = read("components/me/overview/OverviewCardA.tsx");
  assert.match(card, /grid grid-cols-3 grid-rows-\[auto_auto_auto\] border-t border-border sm:mt-4/);
  // 三格各自 span 三条行轨道：脚注不再被数值 / 迷你柱推上推下。
  assert.equal((card.match(/row-span-3 grid[^"]*grid-rows-subgrid/g) ?? []).length, 3);
  // 环 / 标题 / 到期行仍是整宽行，不进入三列栅格。
  assert.match(card, /grid grid-cols-1 items-center gap-2\.5 sm:grid-cols-\[auto_minmax\(0,1fr\)\]/);
  // 390 收紧内边距与环尺寸；桌面恢复 demo 的 24px / 136px。
  assert.match(card, /className="p-3.5 sm:p-6"/);
  assert.match(card, /size-\[120px\][^"]*sm:size-\[136px\]/);
  // 脚注在 390 也显示：第一格要承载限速，隐藏会丢掉三态语义。
  assert.equal(
    (card.match(/data-slot="me-plan-stat-foot"/g) ?? []).length,
    3,
  );
  assert.equal(card.includes("hidden min-h-7 items-end"), false);
});

// ---------------------------------------------------------------------------
// 13：订阅卡一行
// ---------------------------------------------------------------------------
test("subscription format / address / copy / qr share one row at sm+", () => {
  const source = read("pages/me/Subscription.tsx");
  // display: contents 让格式与复制/二维码在桌面成为同一 flex 行的首尾。
  assert.match(source, /sm:contents/);
  assert.match(source, /sm:order-1/);
  assert.match(source, /sm:order-2/);
  assert.match(source, /sm:order-3/);
  // 地址在 390 允许折行（长链接不截断、不横向撑破卡片）；桌面仍单行省略。
  assert.match(source, /data-slot="me-subscription-address"/);
  const addressClass =
    /data-slot="me-subscription-address"[\s\S]{0,160}?className="([^"]+)"/.exec(
      source,
    )?.[1] ?? "";
  assert.match(addressClass, /break-all/);
  assert.doesNotMatch(addressClass, /(^|\s)whitespace-nowrap(\s|$)/);
  assert.doesNotMatch(addressClass, /(^|\s)truncate(\s|$)/);
  assert.match(addressClass, /sm:truncate sm:whitespace-nowrap/);
  assert.match(addressClass, /min-w-0 flex-1/);
  const copyAt = source.indexOf('data-slot="me-subscription-copy"');
  const copyBlock = source.slice(copyAt - 40, copyAt + 220);
  assert.match(copyBlock, /<Button/);
  assert.match(copyBlock, /size="sm"/);
  assert.doesNotMatch(copyBlock, /variant="outline"/);
});

// ---------------------------------------------------------------------------
// 14：节点磁贴
// ---------------------------------------------------------------------------
test("nodes are a responsive tile grid: 390 one column, sm 2, lg 3", () => {
  const source = read("pages/me/Subscription.tsx");
  assert.match(source, /data-slot="me-nodes-grid"/);
  assert.match(source, /grid gap-2 sm:grid-cols-2 lg:grid-cols-3/);
  assert.match(source, /data-slot="me-node-tile"/);
  // 每枚磁贴有节点名、协议徽章、服务器名；空态仍在。
  assert.match(source, /title=\{node\.name\}/);
  assert.match(source, /node\.protocol/);
  assert.match(source, /node\.server_name \|\| "—"/);
  assert.match(source, /me\.nodes\.empty/);
});

// ---------------------------------------------------------------------------
// 登录卡：卡标题左、退出其他设备右，同一行；列表里没有第二个标题
// ---------------------------------------------------------------------------
test("protect action sits beside the card title, outside the activity list", () => {
  const source = read("components/me/AccountActivityCard.tsx");
  // 合并成一份时间线后只剩卡标题：标题左、动作右，同一行。
  assert.match(source, /data-slot="me-account-activity-card"/);
  assert.match(source, /t\("me\.accountActivity\.title"\)/);
  assert.match(source, /data-slot="me-one-click-protect"/);
  assert.match(source, /shrink-0 whitespace-nowrap/);
  const title = source.indexOf('t("me.accountActivity.title")');
  const button = source.indexOf('data-slot="me-one-click-protect"');
  const list = source.indexOf("<AccountActivityList");
  assert.ok(title >= 0 && button > title && button < list);
  // 列表不再自己渲染「退出其他设备」。
  const listSource = read("components/me/AccountActivityList.tsx");
  assert.equal(listSource.includes("kickOthers"), false);
  assert.equal(listSource.includes("onRevokeOthers"), false);
});

// ---------------------------------------------------------------------------
// 15：解释性文案清单（删除 / 保留）
// ---------------------------------------------------------------------------
test("pure feature introductions are removed from both dictionaries", () => {
  const removed = [
    "me.overview.desc",
    "me.packagesHint",
    "me.todayHint",
    "me.monthHint",
    "me.subscription.formatHint",
    "me.packagesPage.currentEmptyDesc",
    "me.packagesPage.historyEmpty",
    "me.packagesPage.historyEmptyDesc",
    "me.events.emptyDesc",
    "me.forwards.emptyDesc",
    "me.forwards.createDesc",
    "me.forwards.createdDesc",
    "me.chains.emptyDesc",
  ];
  for (const key of removed) {
    assert.equal(hasKey(zh, key), undefined, `zh still has ${key}`);
    assert.equal(hasKey(en, key), undefined, `en still has ${key}`);
  }
  // 源码里也不再有引用。
  const sources = [
    "pages/me/Subscription.tsx",
    "pages/me/Packages.tsx",
    "components/me/MyForwardsCard.tsx",
    "components/me/MyChainsCard.tsx",
    "components/me/MyForwardFormDialog.tsx",
  ];
  for (const file of sources) {
    const source = read(file);
    for (const key of removed) {
      assert.equal(
        source.includes(`"${key}"`),
        false,
        `${file} still references ${key}`,
      );
    }
  }
});

test("fact boundaries stay, in both languages", () => {
  const kept = [
    [
      "me.nodes.desc",
      "只显示你自己的节点地址与端口。",
      "Only your own node addresses and ports are shown.",
    ],
    [
      "me.subscription.hint",
      "修改套餐请联系{contact}。",
      "Contact {contact} to change packages.",
    ],
    [
      "me.forwards.desc",
      "入口端口由系统自动分配；关闭开关会暂停转发。",
      "Entry ports are assigned automatically; turning the switch off pauses forwarding.",
    ],
  ];
  for (const [key, zhText, enText] of kept) {
    assert.equal(hasKey(zh, key), zhText, `zh ${key}`);
    assert.equal(hasKey(en, key), enText, `en ${key}`);
  }
  // 空态只留可执行的那一句。
  assert.equal(hasKey(zh, "me.nodes.emptyDesc"), "请联系{contact}开通套餐。");
  assert.equal(hasKey(zh, "me.emptyPackagesDesc"), "请联系{contact}开通套餐。");
  assert.equal(hasKey(zh, "me.packagesPage.historyEmptyLine"), "暂无历史套餐。");
  assert.equal(
    hasKey(zh, "me.chains.form.desc"),
    "入口端口留空由系统分配。",
  );
});

test("pages no longer render the deleted empty-state descriptions", () => {
  const packages = read("pages/me/Packages.tsx");
  assert.equal(packages.includes("me.packagesPage.currentEmptyDesc"), false);
  assert.equal(packages.includes("me.events.emptyDesc"), false);
  const forwards = read("components/me/MyForwardsCard.tsx");
  assert.equal(forwards.includes("me.forwards.emptyDesc"), false);
  const chains = read("components/me/MyChainsCard.tsx");
  assert.equal(chains.includes("me.chains.emptyDesc"), false);
});
