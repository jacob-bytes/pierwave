/**
 * 「设置 → 常规 → 主控位置」的纯逻辑。
 *
 * 不依赖 React / DOM：字段支持探测、国家展示、后端错误 code 映射与 PATCH
 * 取值都可以直接用 `node --test` 覆盖。接口契约里两个开关可能是 boolean /
 * 0/1 / 字符串，这里统一交给 `settingsFlag` 归一。
 */

import type { Settings } from "./api.ts";
import { countryDisplayName } from "./country.ts";
import { isValidContactUrlInput } from "./publicSite.ts";
import { flagSettingValue } from "./publicStatusSettings.ts";

/** 设置页里主控位置的两个可校验文本字段。 */
export type MasterLocationErrorField =
  | "master_country_override"
  | "master_geo_url";

/** 主控位置区块的可写字段；与 `SettingsGeneralValues` 的同名键一一对应。 */
export interface MasterLocationValues {
  master_country_override: string;
  master_geo_auto: boolean;
  master_geo_url: string;
  public_master_location: boolean;
}

/**
 * 后端是否已经支持主控位置设置。
 *
 * 旧后端完全不返回这些键：设置页要把整块降级成「不支持」，保存时也不能把
 * 未知键塞进 PATCH，否则 `/settings` 会以 `settings.unknown_key` 整单拒绝。
 * 只要返回了任意一个键就认为支持（当前后端总是返回全部）。
 */
export function masterLocationSupported(
  items: Pick<
    Settings,
    | "master_country_override"
    | "master_country_detected"
    | "master_geo_auto"
    | "master_geo_url"
    | "public_master_location"
  > | null
  | undefined,
): boolean {
  if (!items) return false;
  return (
    items.master_country_override !== undefined ||
    items.master_country_detected !== undefined ||
    items.master_geo_auto !== undefined ||
    items.master_geo_url !== undefined ||
    items.public_master_location !== undefined
  );
}

/** 人工覆盖：空串 = 跟随自动探测；非空必须是 2 位 ASCII 字母，大小写都接受。 */
export function isValidMasterCountryInput(raw: string): boolean {
  const value = raw.trim();
  return value === "" || /^[A-Za-z]{2}$/.test(value);
}

/**
 * 自定义探测端点：空串合法（= 内置默认端点）；非空必须是合法的 https 地址。
 *
 * 复用对外链接的校验（https、有效主机名、不带凭据、≤500 字符），与后端
 * `normalize_master_geo_url` 同一口径，避免前端放行一个后端必拒的值。
 */
export function isValidMasterGeoUrlInput(raw: string): boolean {
  return isValidContactUrlInput(raw);
}

/** 归一化人工覆盖值：trim + 大写；非法值返回空串（= 跟随自动探测）。 */
export function normalizeMasterCountryOverride(raw: string): string {
  const value = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(value) ? value : "";
}

/**
 * 自动探测结果的展示形态。
 *
 * 只接受 2 位字母：后端探测端点理论上可能返回任意 `loc=XX`，但地图与
 * `Intl.DisplayNames` 只认识 ISO 代码，非法值按「尚未探测」处理，不猜。
 * 代码不在前端白名单内时 `name` 回落为代码本身（例如个别地区代码）。
 */
export function masterCountryDisplay(
  raw: string | null | undefined,
  locale: string,
): { code: string; name: string } | null {
  const code = (raw ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return null;
  return { code, name: countryDisplayName(code, locale) ?? code };
}

/**
 * 后端字段错误 code → 设置页字段。
 *
 * 只认 `settings.` 前缀，并按字段名做子串匹配：后端以后把 code 后缀改成
 * `_invalid` / `_length_invalid` 等也不用同步改前端。未知 code 返回 null，
 * 交给通用错误处理。
 */
export function masterLocationErrorField(
  code: string | null | undefined,
): MasterLocationErrorField | null {
  const value = (code ?? "").trim().toLowerCase();
  if (!value.startsWith("settings.")) return null;
  if (value.includes("master_country_override")) {
    return "master_country_override";
  }
  if (value.includes("master_geo_url")) return "master_geo_url";
  return null;
}

/**
 * 常规表单 → PATCH 片段。
 *
 * `supported = false`（旧后端）时返回空对象，调用方展开后不会带上任何新键。
 * 人工覆盖统一提交大写；`master_country_detected` 永远不提交——它是只读的
 * 探测结果，由后端后台任务维护。
 */
export function masterLocationPatch(
  values: MasterLocationValues,
  supported: boolean,
): Partial<Settings> {
  if (!supported) return {};
  return {
    master_country_override: normalizeMasterCountryOverride(
      values.master_country_override,
    ),
    master_geo_auto: values.master_geo_auto,
    master_geo_url: values.master_geo_url.trim(),
    public_master_location: flagSettingValue(values.public_master_location),
  };
}
