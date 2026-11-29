/**
 * ISO 3166-1 alpha-2 国家 / 地区代码 → 大洲。
 *
 * 探针页的「地区分布」按大洲聚合，不再一个国家一枚 chip：同一个大洲里的
 * 国家在公开页上只回答「这一片区域是否可用」，国家明细放进悬停浮层。
 * 这里只做纯查表，不联网、不查 GeoIP；后端 `servers[].country_code` 已经
 * 是公开 API 的既有字段，不需要新接口。
 *
 * 口径说明：
 * - 跨洲国家按日常运维习惯归一个：俄罗斯 → 欧洲，土耳其 / 哈萨克斯坦 → 亚洲；
 * - 海外属地跟随宗主国所在大洲（例如格陵兰 → 北美洲、法属圭亚那 → 南美洲）；
 * - 未覆盖的合法代码、非法代码、空值统一回退 `OTHER`（界面显示「其他」），
 *   不把「不知道」伪装成某个真实大洲。
 */

/** 公开页按节点数排序时的大洲顺序；`OTHER` 永远在最后。 */
export const CONTINENT_CODES = [
  "AS",
  "EU",
  "NA",
  "SA",
  "AF",
  "OC",
  "AN",
  "OTHER",
] as const;

export type ContinentCode = (typeof CONTINENT_CODES)[number];

/** 7 个大洲（`OTHER` 是兜底，不是真实大洲）。 */
type NamedContinent = Exclude<ContinentCode, "OTHER">;

/**
 * 每个大洲包含的国家 / 地区代码。
 *
 * 覆盖 ISO 3166-1 里常见的 200+ 个代码；代码必须唯一，构建时用 `Set` 兜一下，
 * 重复登记会在开发期直接暴露（见 `countryContinents.test.mjs`）。
 */
const CONTINENT_MEMBERS: Record<NamedContinent, readonly string[]> = {
  AS: [
    "AE", "AF", "AM", "AZ", "BD", "BH", "BN", "BT", "CC", "CN", "CX", "GE",
    "HK", "ID", "IL", "IN", "IO", "IQ", "IR", "JO", "JP", "KG", "KH", "KP",
    "KR", "KW", "KZ", "LA", "LB", "LK", "MM", "MN", "MO", "MV", "MY", "NP",
    "OM", "PH", "PK", "PS", "QA", "SA", "SG", "SY", "TH", "TJ", "TL", "TM",
    "TR", "TW", "UZ", "VN", "YE",
  ],
  EU: [
    "AD", "AL", "AT", "AX", "BA", "BE", "BG", "BY", "CH", "CY", "CZ", "DE", "DK",
    "EE", "ES", "FI", "FO", "FR", "GB", "GG", "GI", "GR", "HR", "HU", "IE",
    "IM", "IS", "IT", "JE", "LI", "LT", "LU", "LV", "MC", "MD", "ME", "MK",
    "MT", "NL", "NO", "PL", "PT", "RO", "RS", "RU", "SE", "SI", "SJ", "SK",
    "SM", "UA", "VA",
  ],
  NA: [
    "AG", "AI", "AW", "BB", "BL", "BM", "BQ", "BS", "BZ", "CA", "CR", "CU",
    "CW", "DM", "DO", "GD", "GL", "GP", "GT", "HN", "HT", "JM", "KN", "KY",
    "LC", "MF", "MQ", "MS", "MX", "NI", "PA", "PM", "PR", "SV", "SX", "TC",
    "TT", "US", "VC", "VG", "VI",
  ],
  SA: [
    "AR", "BO", "BR", "CL", "CO", "EC", "FK", "GF", "GY", "PE", "PY", "SR",
    "UY", "VE",
  ],
  AF: [
    "AO", "BF", "BI", "BJ", "BW", "CD", "CF", "CG", "CI", "CM", "CV", "DJ",
    "DZ", "EG", "EH", "ER", "ET", "GA", "GH", "GM", "GN", "GQ", "GW", "KE",
    "KM", "LR", "LS", "LY", "MA", "MG", "ML", "MR", "MU", "MW", "MZ", "NA",
    "NE", "NG", "RE", "RW", "SC", "SD", "SH", "SL", "SN", "SO", "SS", "ST",
    "SZ", "TD", "TG", "TN", "TZ", "UG", "YT", "ZA", "ZM", "ZW",
  ],
  OC: [
    "AS", "AU", "CK", "FJ", "FM", "GU", "KI", "MH", "MP", "NC", "NF", "NR",
    "NU", "NZ", "PF", "PG", "PN", "PW", "SB", "TK", "TO", "TV", "UM", "VU",
    "WF", "WS",
  ],
  AN: ["AQ", "BV", "GS", "HM", "TF"],
};

/** 扁平化后的全部登记代码；仅供测试检查重复 / 格式，生产查询走下面的 Map。 */
export const CONTINENT_COUNTRY_CODES: readonly string[] = Object.values(
  CONTINENT_MEMBERS,
).flat();

/** 扁平化后的查表结构；重复代码以第一次登记为准（测试会先挡住重复）。 */
const COUNTRY_TO_CONTINENT = new Map<string, ContinentCode>();
for (const continent of CONTINENT_CODES) {
  if (continent === "OTHER") continue;
  for (const country of CONTINENT_MEMBERS[continent]) {
    if (!COUNTRY_TO_CONTINENT.has(country)) {
      COUNTRY_TO_CONTINENT.set(country, continent);
    }
  }
}

/** 归一成两位大写；只做展示层归一，不额外维护第二份 ISO 白名单。 */
function normalizeCode(code: string | null | undefined): string {
  return typeof code === "string" ? code.trim().toUpperCase() : "";
}

/**
 * 国家代码 → 大洲。空值 / 非法值 / 未收录的合法值都回退 `OTHER`。
 *
 * 大小写与首尾空白不敏感；`null` / `undefined` 不抛错 —— 旧数据里
 * `country_code` 缺失是常态。
 */
export function countryContinent(
  code: string | null | undefined,
): ContinentCode {
  return COUNTRY_TO_CONTINENT.get(normalizeCode(code)) ?? "OTHER";
}

/** 大洲名称的 i18n 键：`publicStatus.hero.continents.as` 等。 */
export function continentNameKey(continent: ContinentCode): string {
  return `publicStatus.hero.continents.${continent.toLowerCase()}`;
}

/**
 * 大洲简称的 i18n 键：`publicStatus.hero.continentsShort.as` 等。
 *
 * 只给地区分布条里占比 <10% 的窄标签用：完整的「名称 + 在线/总数」放不下，
 * 退成「状态点 + 简称」（例如「南美」），数字与全称仍由 tooltip 承载。
 */
export function continentShortNameKey(continent: ContinentCode): string {
  return `publicStatus.hero.continentsShort.${continent.toLowerCase()}`;
}

/** 大洲在排序里的位置：真实大洲按固定顺序，`OTHER` 永远最后。 */
export function continentOrder(continent: ContinentCode): number {
  return CONTINENT_CODES.indexOf(continent);
}
