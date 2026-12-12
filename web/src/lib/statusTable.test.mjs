import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * 公开页列表视图（`/status` 的 list 版式）的源码形状守卫。
 *
 * 列表数据全部来自 `GET /api/v1/public/status`（`PublicStatusServer` 已含
 * os_name / os_version / virt / arch / uptime_secs / 账期字段）；不允许为了
 * 补列逐台调详情接口 —— 那是 N+1。这里用源码断言把这条约束钉住。
 *
 * 数值 / 日期 / 金额 / 周期全部复用 `lib/publicStatus.ts` 的纯函数：
 * `uptimeParts` + `uptimeLabelKey`、`publicBilling`、`billingCycleText`、
 * `expiryColumn`、`renewalColumn`、`renewalPeriodText`；表格组件只负责排版。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) => readFileSync(path.join(HERE, relative), "utf8");
const table = read("../components/status/ServerTable.tsx");

/** 截取一个源码块，避免断言命中无关区域。 */
function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, `找不到源码块：${startMarker}`);
  return source.slice(start, end);
}

test("the list view renders an environment column from the list payload only", () => {
  // 第一行发行版、第二行 `虚拟化 · 架构`，两者都复用 publicStatus 里的纯函数。
  assert.match(table, /serverOsLine\(server\)/);
  assert.match(table, /serverPlatformLine\(server\)/);
  assert.match(table, /publicStatus\.table\.environment/);
  // 缺字段显示 —（不是空串，也不拼 `kvm · `）。
  assert.match(table, /os \?\? "—"/);
  assert.match(table, /platform \?\? "—"/);
  // N+1 守卫：列表不得调用详情查询，也不自己发请求。
  assert.doesNotMatch(table, /usePublicStatusDetail|useQuery|fetch\(|api\./);
  // 环境列插在节点列右侧，顺序在负载之前。
  assert.ok(
    table.indexOf("publicStatus.table.environment") <
      table.indexOf('t("publicStatus.server.load")'),
    "环境列必须位于节点与负载之间",
  );
});

test("ten fixed columns put uptime, expiry and renewal between availability and heartbeat", () => {
  // 10 列：节点 / 环境 / 负载 / 内存 / 硬盘 / 24h 可用率 / 在线时间 /
  // 到期时间 / 续费 / 最后心跳。
  const cols = table.match(/<col style=\{\{ width: "(\d+)px" \}\} \/>/g) ?? [];
  assert.equal(cols.length, 10, "表格必须正好 10 列");

  for (const header of [
    "publicStatus.table.uptime",
    "publicStatus.table.expires",
    "publicStatus.table.renewal",
  ]) {
    assert.ok(table.includes(`t("${header}")`), `缺少表头 ${header}`);
  }
  const uptimeAt = table.indexOf('t("publicStatus.table.uptime")');
  const expiresAt = table.indexOf('t("publicStatus.table.expires")');
  const renewalAt = table.indexOf('t("publicStatus.table.renewal")');
  const heartbeatAt = table.indexOf('t("publicStatus.table.lastHeartbeat")');
  assert.ok(uptimeAt < expiresAt, "在线时间必须在到期时间之前");
  assert.ok(expiresAt < renewalAt, "到期时间必须在续费之前");
  assert.ok(renewalAt < heartbeatAt, "续费必须在最后心跳之前");

  // 内存 / 硬盘缩到 140，负载压到 84，给三个新列让位。
  for (const width of [
    "205px",
    "165px",
    "82px",
    "140px",
    "140px",
    "110px",
    "110px",
    "110px",
    "160px",
    "105px",
  ]) {
    assert.ok(table.includes(`width: "${width}"`), `缺少列宽 ${width}`);
  }
  // 1440 内容区（扣掉卡片 1px 边框后 1350px）：1327 的表格不触发横向滚动。
  assert.match(table, /table-fixed/);
  assert.match(table, /min-w-\[1327px\]/);
  assert.match(table, /overflow-x-auto/);
  assert.match(table, /data-slot="status-table-scroll"/);
});

test("the uptime column reuses uptimeParts and never prefixes 在线", () => {
  const cell = block(table, 'data-column="uptime"', 'data-column="expires"');
  assert.match(table, /uptimeParts\(server\.uptime_secs\)/);
  assert.match(table, /uptimeLabelKey\(uptime\)/);
  // 有值 → 「13 天 4 小时」；null → —（不是 0，也不是空串）。
  assert.match(table, /uptime === null \? "—"/);
  assert.match(cell, /\{uptimeText\}/);
  // 需求：不要写成「在线 13 天」——单元格里没有额外的状态前缀。
  assert.doesNotMatch(cell, /在线\s*\{/);
  assert.doesNotMatch(cell, /t\("publicStatus\.server\.online"\)/);
  assert.match(cell, /tnum/);
  assert.match(cell, /whitespace-nowrap/);
});

test("the expiry column shows the date, 已过期 in warning and — when unset", () => {
  const cell = block(table, 'data-column="expires"', 'data-column="renewal"');
  // 日期与天数复用 publicBilling / expiryColumn，不在表格里再写一套日期算法。
  assert.match(table, /expiryColumn\(server\)/);
  assert.match(table, /expiry\.date === null\s*\?\s*"—"/);
  assert.match(
    table,
    /expiry\.expired\s*\?\s*t\("publicStatus\.server\.expired"\)/,
  );
  assert.match(cell, /expiry\.date/);
  // 临近 / 已过期用 warning；其余 muted。
  assert.match(table, /expiryWarning/);
  assert.match(table, /text-warning/);
  assert.match(cell, /data-expiry-tone=\{expiryWarning \? "warning" : "muted"\}/);
  // 日期不换行，数字等宽。
  assert.match(cell, /whitespace-nowrap/);
  assert.match(cell, /tnum/);
});

test("the renewal column reuses publicBilling + billingCycleText and hides billing", () => {
  const cell = block(
    table,
    'data-column="renewal"',
    '<td className="overflow-hidden px-3 py-2.5">',
  );
  assert.match(table, /renewalColumn\(server\)/);
  assert.match(table, /renewalPeriodText\(renewal\.cycle\)/);
  assert.match(table, /renewal\.price === null/);
  assert.match(table, /renewal\.cycle === null/);
  // 周期数量 > 1 → 「¥268.00 每 3 个月」；数量 1 → 「¥268.00 / 月」。
  assert.match(table, /renewal\.cycle\.count > 1/);
  assert.match(table, /t\(renewalPeriod\.key, renewalPeriod\.values\)/);
  assert.match(cell, /whitespace-nowrap/);
  assert.match(cell, /tnum/);
});

test("billing_hidden wins over missing fields for both billing columns", () => {
  // 隐藏是显示决定：到期与续费先判 billingHidden，再判字段缺失。
  assert.match(table, /billingHidden\(server\)/);
  assert.match(
    table,
    /const expiryText = hiddenBilling\s*\?\s*t\("publicStatus\.server\.notPublic"\)\s*:\s*expiry\.date === null/,
  );
  assert.match(
    table,
    /const renewalText = hiddenBilling\s*\?\s*t\("publicStatus\.server\.notPublic"\)\s*:\s*renewal\.price === null/,
  );
});

test("the whole row is still a link and Enter jumps to the detail page", () => {
  assert.match(table, /role="link"/);
  assert.match(table, /tabIndex=\{0\}/);
  assert.match(table, /event\.key !== "Enter"/);
  assert.match(table, /useNavigate\(\)/);
  // 与卡片一致的详情路径；id 必须 encode。
  assert.match(
    table,
    /navigate\(`\/status\/\$\{encodeURIComponent\(id\)\}`\)/,
  );
  // hover 背景反馈与指针光标（键盘聚焦也有反馈）。
  assert.match(table, /cursor-pointer/);
  assert.match(table, /hover:bg-muted\/40/);
  assert.match(table, /focus-visible:bg-muted\/60/);
});

test("row clicks ignore interactive descendants", () => {
  // 行内以后若出现按钮 / 输入 / 嵌套链接，点它们不能顺带跳详情。
  assert.match(table, /ROW_INTERACTIVE/);
  assert.match(table, /closest\(ROW_INTERACTIVE\)/);
  // 行自己的 role="link" 会被 closest 命中，必须排除，否则整行永远不跳。
  assert.match(table, /hit !== row/);
  assert.match(table, /defaultPrevented/);
});

test("the 390 card view keeps its existing three billing fields", () => {
  const page = read("../pages/Status.tsx");
  // list 版式才用表格；grid（390 的卡片）仍走 ServerCard。
  assert.match(
    page,
    /view === "list" \? \([\s\S]{0,200}<ErrorBoundary variant="card">\s*<ServerTable/,
  );
  assert.match(page, /<ServerCard key=\{server\.id\} server=\{server\} \/>/);

  // 卡片不改版：在线时间仍在状态 chip，到期 / 续费在既有的账期组；
  // 隐藏时走「未公开」。新增的表格列不要求重做卡片。
  const card = read("../components/status/ServerCard.tsx");
  assert.match(card, /uptimeParts\(server\.uptime_secs\)/);
  assert.match(card, /publicBilling\(server\)/);
  assert.match(card, /billingCycleText\(server\)/);
  assert.match(card, /billingHidden\(server\)/);
  assert.match(card, /publicStatus\.server\.notPublic/);
});
