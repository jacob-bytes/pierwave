// 节点问题标记布局验收：1440 / 1024 / 390，亮暗两套主题。
//
// 前置：已构建 web/dist，且 fresh DB 的 master 已启动：
//   PIERWAVE_ADDR=127.0.0.1:8798 \
//   PIERWAVE_DB='sqlite:///tmp/pierwave-node-review-shots/db.sqlite?mode=rwc' \
//   PIERWAVE_ADMIN_PASSWORD=devpass123 ./target/debug/pierwave-master
// 用法：
//   BASE=http://127.0.0.1:8798 \
//   PIERWAVE_ADMIN_PASSWORD=devpass123 \
//   PIERWAVE_SHOT_DB=/tmp/pierwave-node-review-shots/db.sqlite \
//   node web/screenshots/node-problem-layout/shots.mjs
//
// 旧组合 / 旧 TLS 缺证书的节点无法通过校验接口写入，所以先用 API 建正常节点，
// 再用 sqlite3 把它们改成历史数据（模拟升级前存量），让节点列表/problems 走真实后端。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "/Users/jlthzy/Documents/mmrust/.npm-cache/_npx/e78b33305587cb7c/node_modules/playwright/index.mjs";

const BASE = process.env.BASE ?? "http://127.0.0.1:8798";
const OUT = process.env.OUT ?? "web/screenshots/node-problem-layout";
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DB = process.env.PIERWAVE_SHOT_DB;
const PASSWORD = process.env.PIERWAVE_ADMIN_PASSWORD ?? "devpass123";

if (!DB) {
  throw new Error(
    "PIERWAVE_SHOT_DB must point at the master DB (e.g. /tmp/pierwave-node-review-shots/db.sqlite)",
  );
}
mkdirSync(OUT, { recursive: true });

function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
  console.log(`ok - ${message}`);
}

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  const cookie = res.headers
    .getSetCookie()
    .map((item) => item.split(";")[0])
    .find((item) => item.startsWith("pierwave_session="));
  if (!cookie) throw new Error("no session cookie");
  return cookie;
}

async function api(cookie, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Cookie: cookie,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const value = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${text}`);
  return value;
}

function sqlQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sqlite(sql) {
  execFileSync("sqlite3", [DB, sql], { stdio: "pipe" });
}

const cookie = await login();
const existing = (await api(cookie, "/api/v1/servers")).items;
let server = existing.find((item) => item.name === "香港 · HKG");
if (!server) {
  server = (
    await api(cookie, "/api/v1/servers", {
      name: "香港 · HKG",
      address: "203.0.113.21",
      group_name: "香港",
    })
  ).server;
}

const nodePayloads = [
  {
    name: "hk-origin-01",
    protocol: "vless",
    transport: "tcp",
    security: "none",
    port: 443,
    region: "HK",
    tags: ["香港", "直连"],
    config: {},
  },
  {
    name: "香港-旧 SOCKS 节点",
    protocol: "vless",
    transport: "tcp",
    security: "none",
    port: 1080,
    region: "HK",
    tags: ["legacy-socks"],
    config: {},
  },
  {
    name: "东京-旧 TLS 节点",
    protocol: "vless",
    transport: "tcp",
    security: "none",
    port: 8443,
    region: "JP",
    tags: ["legacy-tls"],
    config: {},
  },
];

const existingNodes = (await api(cookie, `/api/v1/servers/${server.id}/nodes`))
  .items;
const byName = new Map(existingNodes.map((node) => [node.name, node]));
const nodes = [];
for (const payload of nodePayloads) {
  const node =
    byName.get(payload.name) ??
    (
      await api(
        cookie,
        `/api/v1/servers/${server.id}/nodes`,
        payload,
      )
    ).node;
  nodes.push(node);
}

const [origin, legacySocks, legacyTls] = nodes;
// 历史 SOCKS 组合：旧数据允许存在，apply / 订阅 / 列表统一标「不支持该组合，已跳过」。
sqlite(
  `UPDATE nodes SET protocol='socks', transport='tcp', security='none', config_json=${sqlQuote(
    JSON.stringify({
      settings: { auth: "noauth" },
      stream: { network: "tcp", security: "none" },
    }),
  )} WHERE id=${sqlQuote(legacySocks.id)};`,
);
// 历史 TLS 缺证书：security=tls、无 cert_id、片段里也没有证书。
sqlite(
  `UPDATE nodes SET protocol='trojan', transport='ws', security='tls', cert_id=NULL, config_json=${sqlQuote(
    JSON.stringify({
      settings: { clients: [] },
      stream: {
        network: "ws",
        security: "tls",
        wsSettings: { path: "/ws" },
        tlsSettings: { serverName: "old.example.com" },
      },
    }),
  )} WHERE id=${sqlQuote(legacyTls.id)};`,
);

const list = await api(cookie, `/api/v1/servers/${server.id}/nodes`);
const problemCodes = (id) =>
  (list.items.find((node) => node.id === id)?.problems ?? []).map(
    (problem) => problem.code,
  );
assert(
  problemCodes(legacySocks.id).includes("node.combo_unsupported"),
  "后端列表给旧 SOCKS 节点返回 node.combo_unsupported",
);
assert(
  problemCodes(legacyTls.id).includes("node.cert_required"),
  "后端列表给旧 TLS 缺证书节点返回 node.cert_required",
);
assert(
  problemCodes(origin.id).length === 0,
  "正常节点没有 problems",
);

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
});
const report = {
  base: BASE,
  generatedAt: new Date().toISOString(),
  screenshots: [],
  measurements: [],
};

const [cookieName, cookieValue] = cookie.split("=");
for (const theme of ["dark", "light"]) {
  for (const [width, height] of [
    [1440, 1000],
    [1024, 900],
    [390, 844],
  ]) {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      colorScheme: theme,
      locale: "zh-CN",
    });
    await context.addInitScript(
      ({ theme }) => {
        localStorage.setItem("pierwave.theme", theme);
        localStorage.setItem("pierwave.locale", "zh-CN");
      },
      { theme },
    );
    await context.addCookies([
      {
        name: cookieName,
        value: cookieValue,
        url: `${BASE}/`,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.goto(`${BASE}/servers/${server.id}/nodes`, {
      waitUntil: "networkidle",
    });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);

    const metrics = await page.evaluate(() => {
      const names = [...document.querySelectorAll('[data-slot="node-name"]')].map(
        (el) => {
          const rect = el.getBoundingClientRect();
          const row = el.closest("tr");
          const issue = row?.querySelector('[data-slot="node-issue-row"]');
          return {
            text: el.textContent?.trim(),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            issueTop: issue ? Math.round(issue.getBoundingClientRect().top) : null,
            nameBottom: Math.round(rect.bottom),
            tagCount: issue?.querySelectorAll('[data-slot="node-problem"]').length ?? 0,
          };
        },
      );
      const cards = [...document.querySelectorAll('[data-slot="mobile-data-card"]')];
      return {
        viewport: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        names,
        cardCount: cards.length,
        cardProblems: cards.map(
          (card) =>
            card.querySelectorAll('[data-slot="node-problem"]').length,
        ),
        cardTexts: cards.map((card) => card.textContent ?? ""),
        issueRows: document.querySelectorAll('[data-slot="node-issue-row"]').length,
        tableExists: Boolean(document.querySelector("table")),
      };
    });
    assert(errors.length === 0, `${theme}/${width} no page errors: ${errors.join(" | ")}`);
    assert(
      metrics.scrollWidth <= metrics.viewport + 1,
      `${theme}/${width} no page overflow (${metrics.scrollWidth} > ${metrics.viewport})`,
    );
    if (width >= 768) {
      assert(metrics.tableExists, `${theme}/${width} desktop table is rendered`);
      assert(metrics.names.length === 3, `${theme}/${width} three node rows`);
      assert(metrics.issueRows === 2, `${theme}/${width} two issue rows`);
      for (const name of metrics.names) {
        assert(
          name.width >= 96,
          `${theme}/${width} name "${name.text}" keeps readable width: ${name.width}px`,
        );
        if (name.issueTop !== null) {
          assert(
            name.issueTop >= name.nameBottom - 1,
            `${theme}/${width} issue badge row sits below name ${name.text}`,
          );
        }
      }
    } else {
      assert(!metrics.tableExists, `${theme}/${width} narrow layout uses cards`);
      assert(metrics.cardCount === 3, `${theme}/${width} three mobile cards`);
      assert(
        metrics.cardProblems.filter((count) => count > 0).length === 2,
        `${theme}/${width} legacy cards show problem badges`,
      );
      for (const expected of ["hk-origin-01", "香港-旧 SOCKS 节点", "东京-旧 TLS 节点"]) {
        assert(
          metrics.cardTexts.some((text) => text.includes(expected)),
          `${theme}/${width} card keeps node name ${expected}`,
        );
      }
    }

    const file = `${OUT}/node-problem-${width}-${theme}.png`;
    await page.screenshot({ path: file, fullPage: true });
    report.screenshots.push({ width, height, theme, file });
    report.measurements.push({ width, height, theme, ...metrics });
    console.log(`ok - screenshot ${file}`);
    await context.close();
  }
}

writeFileSync(`${OUT}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
await browser.close();
console.log(`screenshots: ${report.screenshots.length}`);
