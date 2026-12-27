/**
 * 第 5 轮收尾：遗留快速核对（Telegram 通知卡、无安装命令 CTA、KPI 范围等）。
 *
 * 组件无法在 node:test 里挂载，这里对源码契约与纯逻辑做回归检查。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

const TELEGRAM_CARD = read("components/me/TelegramNotificationsCard.tsx");
const QUERIES = read("lib/queries.ts");
const COMMANDS = read("components/servers/ServerCommandsDialog.tsx");
const SERVERS = read("pages/Servers.tsx");
const SUBSCRIPTION = read("pages/me/Subscription.tsx");

test("telegram preference toggles are serialized and rollback-safe", () => {
  // 同一组通知开关的 mutation 串行：后一个 onMutate 基于前一个落定后的缓存。
  assert.match(
    QUERIES,
    /export function useUpdateTelegramPrefs\(\)[\s\S]{0,900}scope: \{ id: "me-telegram-prefs" \}/,
  );
  // 在途期间整组开关禁用，避免并发乐观更新 / 回滚互相覆盖。
  assert.match(TELEGRAM_CARD, /const prefBusy = updatePrefs\.isPending;/);
  assert.match(TELEGRAM_CARD, /disabled=\{prefBusy\}/);
  // 同 tick 的重复切换用同步 ref 挡住。
  assert.match(TELEGRAM_CARD, /const prefInFlight = useRef\(false\);/);
  assert.match(TELEGRAM_CARD, /if \(prefInFlight\.current\) return;/);
  assert.match(TELEGRAM_CARD, /onSettled: \(\) => \{\s*prefInFlight\.current = false;\s*\}/);
  // 乐观更新；失败只回滚本次类型，成功只合并本次类型的权威值。
  assert.match(QUERIES, /onMutate: async \(\{ kind, enabled \}\) =>/);
  assert.match(QUERIES, /nextTelegramPrefs\(previous\.prefs, kind, enabled\)/);
  assert.match(QUERIES, /const previousValue = previous\?\.prefs\[kind\] === true;/);
  assert.match(QUERIES, /return \{ kind, previous: previousValue \};/);
  assert.match(
    QUERIES,
    /onError:[\s\S]{0,700}nextTelegramPrefs\(\s*current\.prefs,\s*context\.kind,\s*context\.previous,?\s*\)/,
  );
  assert.match(
    QUERIES,
    /onSuccess: \(payload, \{ kind \}\) =>[\s\S]{0,700}nextTelegramPrefs\(\s*current\.prefs,\s*kind,\s*payload\.prefs\[kind\] === true,?\s*\)/,
  );
  // 不再用整份 previous 快照回滚 / 整份 payload 覆盖。
  assert.doesNotMatch(QUERIES, /setQueryData\(queryKeys\.meTelegram, context\.previous\)/);
  assert.doesNotMatch(QUERIES, /prefs: payload\.prefs \}/);
});

test("failed bind status check is caught, visible and keeps the dialog open", () => {
  // refetch() 默认 resolve 成 { error }：必须显式识别，不能误报「尚未检测到」。
  assert.match(
    TELEGRAM_CARD,
    /const result = await telegram\.refetch\(\);[\s\S]{0,500}if \(result\.error\) \{[\s\S]{0,300}setCheckFailed\(true\);[\s\S]{0,300}t\("me\.telegram\.bind\.checkError"\)/,
  );
  assert.match(
    TELEGRAM_CARD,
    /setCheckHint\(\s*meErrorText\(result\.error, t\("me\.telegram\.bind\.checkError"\)\),?\s*\)/,
  );
  // 失败分支 return，不调用 closeBind() / 不报成功 toast。
  const confirm = TELEGRAM_CARD.slice(
    TELEGRAM_CARD.indexOf("async function confirmConnected()"),
    TELEGRAM_CARD.indexOf("function togglePref("),
  );
  assert.match(confirm, /if \(result\.error\) \{[\s\S]{0,400}return;[\s\S]{0,400}\}/);
  assert.ok(
    confirm.indexOf("if (result.error)") < confirm.indexOf("closeBind()"),
    "失败分支必须在关闭弹窗之前返回",
  );
  assert.ok(
    confirm.indexOf("catch (error)") >= 0 &&
      confirm.indexOf("catch (error)") < confirm.indexOf("setChecking(false)"),
  );
  // 错误提示用 alert 语义与 destructive 样式；提示仍在绑定码弹窗内。
  assert.match(TELEGRAM_CARD, /role=\{failed \? "alert" : "status"\}/);
  assert.match(TELEGRAM_CARD, /failed\s*\?[\s\S]{0,160}border-destructive\/25 bg-destructive\/10/);
  assert.match(TELEGRAM_CARD, /data-slot="me-telegram-check-hint"/);
  for (const [locale, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    assert.equal(typeof dict.me.telegram.bind.checkError, "string", locale);
    assert.ok(dict.me.telegram.bind.checkError.trim().length > 0, locale);
  }
});

test("servers without an install command get an explicit reset-token CTA", () => {
  // 不凭空拼命令：只有 commands.install 存在时才渲染安装命令，否则给重置入口。
  assert.match(COMMANDS, /const needsInstallCommand = !commands\?\.install;/);
  assert.match(COMMANDS, /onResetToken\?: \(\) => void;/);
  assert.match(COMMANDS, /data-slot="commands-install-reset"/);
  assert.match(COMMANDS, /data-slot="commands-reset-token"/);
  assert.match(COMMANDS, /t\("servers\.commands\.resetToken"\)/);
  assert.match(COMMANDS, /onClick=\{onResetToken\}/);
  // 不生成假安装命令 / 不复制预览占位符。
  assert.doesNotMatch(COMMANDS, /agentInstallPreview|installCommandPreview|<token>/);
  // 服务器页接到重置令牌弹窗（由主控返回真实 token 与安装命令）。
  assert.match(
    SERVERS,
    /<ServerCommandsDialog[\s\S]{0,400}onResetToken=\{\(\) => \{[\s\S]{0,200}setCommandsServerId\(null\);[\s\S]{0,200}setResetTokenServerId\(commandsServer\.id\);/,
  );
  for (const [locale, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    const copy = dict.servers.commands.resetToken;
    assert.equal(typeof copy, "string", locale);
    assert.match(copy, /reset|重置/i, locale);
    assert.match(copy, /install|安装/i, locale);
  }
});

test("subscription node tiles are not fake-focusable and load-all stays wired", () => {
  const tile = SUBSCRIPTION.slice(
    SUBSCRIPTION.indexOf('data-slot="me-node-tile"'),
  );
  assert.doesNotMatch(tile.slice(0, 800), /tabIndex=/);
  // 5A 的加载全部 / 分页筛选保留：失败停止循环、空态按是否局部加载区分。
  assert.match(SUBSCRIPTION, /nodesLoadAllPageBudget\(nodes\.length, nodesTotal\)/);
  assert.match(SUBSCRIPTION, /if \(result\.isError\) break;/);
  assert.match(SUBSCRIPTION, /filterPartial\s*\?\s*t\("me\.nodes\.noMatchScoped"/);
  assert.match(SUBSCRIPTION, /data-slot="me-nodes-load-error"/);
});
