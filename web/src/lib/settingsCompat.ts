/**
 * 设置项的新旧后端兼容（纯逻辑）。
 *
 * `login_ip_lock_enabled` 是后加的设置键：旧主控的 GET /settings 不返回它，
 * PATCH 里带上未知键会被整单拒绝（settings.unknown_key），导致同一次保存里的
 * 登录失败上限 / 锁定时长 / 会话有效期也保存不了。因此只有已加载的设置里
 * 确实包含该键时才编辑并提交；旧后端直接隐藏该开关并省略字段。
 */
import type { UpdateSettingsInput } from "./api.ts";
import type { SettingsSecurityValues } from "./schemas.ts";

export const LOGIN_IP_LOCK_ENABLED_KEY = "login_ip_lock_enabled";

/** 响应对象是否真的包含某个键（区分「键缺失」与「值为 false」）。 */
export function hasSettingKey(settings: unknown, key: string): boolean {
  if (typeof settings !== "object" || settings === null) return false;
  if (!Object.prototype.hasOwnProperty.call(settings, key)) return false;
  const value = (settings as Record<string, unknown>)[key];
  return value !== undefined && value !== null;
}

/** 当前后端是否认识 IP 级登录失败锁定开关。 */
export function supportsLoginIpLock(settings: unknown): boolean {
  return hasSettingKey(settings, LOGIN_IP_LOCK_ENABLED_KEY);
}

/**
 * 安全 tab 的 PATCH body。
 *
 * `login_ip_lock_enabled` 仅在 `loginIpLockSupported` 为真时提交；其余三个
 * 基础安全字段始终提交，旧后端也能正常保存。
 */
export function buildSecuritySettingsPatch(
  values: SettingsSecurityValues,
  options: { loginIpLockSupported: boolean },
): UpdateSettingsInput {
  return {
    login_max_attempts: Number(values.login_max_attempts),
    login_lock_secs: Number(values.login_lock_secs),
    session_ttl_hours: Number(values.session_ttl_hours),
    ...(options.loginIpLockSupported
      ? { login_ip_lock_enabled: values.login_ip_lock_enabled === true }
      : {}),
  };
}
