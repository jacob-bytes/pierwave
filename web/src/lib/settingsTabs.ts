/**
 * 设置页的分组 tab：纯逻辑放在这里，方便单测（设置页是懒加载入口，
 * 不便在 node:test 里挂载 React）。
 *
 * URL 约定：`/settings?tab=security`；默认的「常规」不写参数，
 * 非法值（手改、旧链接、拼错）统一回落到第一个 tab。
 * 规则模板与证书原先各占一个侧栏入口，现合并为这里的最后两个 tab；
 * 旧路由 `/rules`、`/certificates` 仍重定向到对应 tab。
 */

export const SETTINGS_TAB_IDS = [
  "general",
  "security",
  "alerts",
  "backup",
  "templates",
  "subscription-templates",
  "certificates",
] as const;

export type SettingsTabId = (typeof SETTINGS_TAB_IDS)[number];

/** 非法值回落的目标：第一个 tab。 */
export const DEFAULT_SETTINGS_TAB: SettingsTabId = "general";

/** 是否为合法的 tab id（大小写敏感，不做 trim）。 */
export function isSettingsTabId(
  value: string | null | undefined,
): value is SettingsTabId {
  return (
    typeof value === "string" &&
    (SETTINGS_TAB_IDS as readonly string[]).includes(value)
  );
}

/** 解析 URL 里的 `?tab=`；空值或非法值都回落到第一个 tab。 */
export function resolveSettingsTab(
  value: string | null | undefined,
): SettingsTabId {
  return isSettingsTabId(value) ? value : DEFAULT_SETTINGS_TAB;
}

/** 写回 URL 的参数值；默认 tab 返回 null，表示应当删除该参数。 */
export function settingsTabParam(tab: SettingsTabId): string | null {
  return tab === DEFAULT_SETTINGS_TAB ? null : tab;
}

/**
 * 哪些 tab 真的需要页面级 `GET /settings`。
 *
 * 常规 / 安全 / 告警 / 备份四页的卡片依赖设置值；规则模板、订阅模板、
 * 证书三个列表页只读各自的接口。首次进入设置页时按当前 tab 决定是否
 * 请求设置，避免所有 tab 一打开就发整页所需的全部请求。
 */
export function settingsTabNeedsSettings(tab: SettingsTabId): boolean {
  return (
    tab === "general" ||
    tab === "security" ||
    tab === "alerts" ||
    tab === "backup"
  );
}
