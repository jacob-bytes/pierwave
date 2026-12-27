/**
 * 第 5 轮：单台服务器「取消升级」（配合 Round4 后端 4B）。
 *
 * 后端 `POST /api/v1/servers/{id}/upgrade/cancel` 返回 `{cancelled:boolean}`，
 * 无 pending 时幂等返回 false；客户端只在确认后调用，取消/关闭不误触；
 * 成功后清掉卡片上的待升级目标并刷新升级历史。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { hasPendingAgentUpgrade } from "./agentUpgrade.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const api = read("./api.ts");
const queries = read("./queries.ts");
const servers = read("../pages/Servers.tsx");
const dialog = read("../components/servers/AgentUpgradeCancelDialog.tsx");

test("only servers with a pending upgrade offer the cancel action", () => {
  assert.equal(
    hasPendingAgentUpgrade({
      agent_version: "0.5.1",
      agent_target_version: "0.5.2",
    }),
    true,
  );
  assert.equal(
    hasPendingAgentUpgrade({
      agent_version: "v0.5.2",
      agent_target_version: "0.5.2",
    }),
    false,
  );
  assert.equal(
    hasPendingAgentUpgrade({ agent_version: "0.5.1", agent_target_version: null }),
    false,
  );
  // 菜单项只在有待升级目标时出现。
  assert.match(
    servers,
    /\{hasPendingAgentUpgrade\(server\) \? \(\s*<DropdownMenuItem\s+data-slot="server-upgrade-cancel"/,
  );
});

test("API wraps POST /servers/{id}/upgrade/cancel and returns {cancelled}", () => {
  const start = api.indexOf("cancel: (serverId: string)");
  assert.notEqual(start, -1);
  const block = api.slice(start, start + 420);
  assert.match(block, /request<\{ cancelled: boolean \}>/);
  assert.match(
    block,
    /\/api\/v1\/servers\/\$\{encodeURIComponent\(serverId\)\}\/upgrade\/cancel/,
  );
  assert.match(block, /\{ method: "POST" \}/);
});

test("the cancel mutation clears the pending target and refreshes derived caches", () => {
  const start = queries.indexOf("export function useCancelAgentUpgrade(serverId: string)");
  assert.notEqual(start, -1);
  const end = queries.indexOf("export function ", start + 10);
  const hook = queries.slice(start, end);
  assert.match(hook, /useMutation<\{ cancelled: boolean \}, Error, void>/);
  assert.match(hook, /mutationFn: async \(\) => api\.agentUpgrades\.cancel\(serverId\)/);
  // 成功后先本地清掉目标版本，避免列表继续显示「待升级」。
  assert.match(hook, /server\.id === serverId\s*\?\s*\{ \.\.\.server, agent_target_version: null \}/);
  assert.match(hook, /invalidateQueries\(\{ queryKey: queryKeys\.servers \}\)/);
  assert.match(hook, /invalidateQueries\(\{\s*queryKey: queryKeys\.agentUpgrades\(serverId\),\s*\}\)/);
  // 批次列表 / 详情可能引用这条升级。
  assert.match(hook, /queryKey: \["agent-upgrade-batches"\]/);
  assert.match(hook, /queryKey: \["agent-upgrade-batch"\]/);
});

test("Servers page opens the cancel dialog from the row menu", () => {
  assert.match(
    servers,
    /const \[cancelUpgradeServerId, setCancelUpgradeServerId\] = useState<\s*string \| null\s*>\(null\)/,
  );
  assert.match(
    servers,
    /const cancelUpgradeServer =\s*items\.find\(\(server\) => server\.id === cancelUpgradeServerId\) \?\? null/,
  );
  assert.match(
    servers,
    /onSelect=\{\(\) => setCancelUpgradeServerId\(server\.id\)\}/,
  );
  assert.match(servers, /import \{ AgentUpgradeCancelDialog \} from "@\/components\/servers\/AgentUpgradeCancelDialog"/);
  assert.match(
    servers,
    /\{cancelUpgradeServer \? \(\s*<AgentUpgradeCancelDialog\s+open\s+server=\{cancelUpgradeServer\}/,
  );
});

test("the cancel dialog explains the consequence and only calls the API on confirm", () => {
  // 没有挂载即提交的副作用；只有确认按钮触发 mutate。
  assert.doesNotMatch(dialog, /useEffect/);
  assert.equal((dialog.match(/handleConfirm\(\)/g) ?? []).length, 2); // 定义 + 绑定
  assert.match(dialog, /cancelUpgrade\.mutate\(undefined, \{/);
  assert.match(dialog, /onClick=\{\(event\) => \{\s*event\.preventDefault\(\);\s*handleConfirm\(\);\s*\}\}/);
  // 取消 / 关闭只清错误，不调用 mutate。
  const openChangeStart = dialog.indexOf("function handleOpenChange(next: boolean)");
  const openChangeBlock = dialog.slice(openChangeStart, openChangeStart + 250);
  assert.doesNotMatch(openChangeBlock, /mutate/);
  assert.match(openChangeBlock, /if \(!next && cancelUpgrade\.isPending\) return;/);
  // 说明后果：取消待处理升级，不卸载 / 不回滚当前版本。
  assert.match(dialog, /t\("servers\.agentUpgrade\.cancelDesc", \{ name: server\.name \}\)/);
  assert.match(zh.servers.agentUpgrade.cancelDesc, /当前版本不会被卸载/);
  assert.match(zh.servers.agentUpgrade.cancelDesc, /不会回滚/);
  assert.match(en.servers.agentUpgrade.cancelDesc, /not uninstalled or rolled back/);
  // 展示当前版本与待升级目标，管理员能确认取消的是哪一次。
  assert.match(dialog, /displayAgentVersion\(server\.agent_version\)/);
  assert.match(dialog, /displayAgentVersion\(server\.agent_target_version\)/);
  // 幂等返回 cancelled=false 也按成功关闭并给出提示。
  assert.match(dialog, /result\.cancelled\s*\?\s*t\("servers\.agentUpgrade\.cancelSuccess"\)\s*:\s*t\("servers\.agentUpgrade\.cancelNothing"\)/);
  // 404 旧后端给出可操作文案；其它错误保留在对话框内。
  assert.match(dialog, /isNotFound\(cause\)/);
  assert.match(dialog, /t\("servers\.agentUpgrade\.cancelNotReady404"\)/);
  assert.match(dialog, /t\("servers\.agentUpgrade\.cancelError"\)/);
  assert.match(dialog, /setError\(message\)/);
  // 请求中禁止关闭 / 重复提交。
  assert.match(dialog, /<AlertDialogCancel disabled=\{cancelUpgrade\.isPending\}>/);
  assert.match(dialog, /<AlertDialogAction\s+disabled=\{cancelUpgrade\.isPending\}/);
  assert.match(dialog, /t\("servers\.agentUpgrade\.cancelActionPending"\)/);
  assert.match(dialog, /t\("servers\.agentUpgrade\.cancelKeep"\)/);
});

test("cancel-upgrade copy exists in both locales", () => {
  for (const [dict, name] of [
    [zh, "zh"],
    [en, "en"],
  ]) {
    for (const key of [
      "cancel",
      "cancelTitle",
      "cancelDesc",
      "cancelAction",
      "cancelActionPending",
      "cancelKeep",
      "cancelSuccess",
      "cancelNothing",
      "cancelError",
      "cancelNotReady404",
    ]) {
      assert.equal(
        typeof dict.servers.agentUpgrade[key],
        "string",
        `${name} missing servers.agentUpgrade.${key}`,
      );
      assert.ok(dict.servers.agentUpgrade[key].trim());
    }
  }
  assert.equal(zh.servers.agentUpgrade.cancel, "取消升级");
  assert.match(en.servers.agentUpgrade.cancel, /Cancel upgrade/i);
  assert.match(zh.servers.agentUpgrade.cancelSuccess, /当前版本不受影响/);
});
