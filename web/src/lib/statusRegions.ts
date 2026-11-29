/**
 * 探针页 Hero 的「地区分布」chips 数据（大洲粒度）。
 *
 * 只做纯聚合：把节点按 ISO2 → 大洲归组，算每个大洲的在线 / 总数与三档状态，
 * 再按节点数降序取前 N 个；每个大洲内部保留国家明细，供悬停浮层展示。
 * 组件只负责把状态映射成颜色与文案。
 *
 * 不碰后端 —— `servers[].country_code` 与 `servers[].online` 已经是公开 API
 * 的既有字段，不需要新增接口。
 */
import { normalizeCountryCode } from "./country.ts";
import {
  continentOrder,
  countryContinent,
  type ContinentCode,
} from "./countryContinents.ts";
import { globeWeightedCenter } from "./globeProjection.ts";

/**
 * chips 行最多显示几个大洲。
 *
 * 大洲只有 7 个 + 「其他」，但一行里全铺开会把卡片下部变成另一张图表；
 * 需求把上限压到 6 枚，超出的折成「+N」。默认最多 6 枚。
 */
export const CONTINENT_CHIP_LIMIT = 6;

/** 悬停浮层里最多列几行国家明细；其余折成「+N」。 */
export const REGION_DETAIL_LIMIT = 8;

/** 大洲 chip 的三档状态：全在线 / 部分离线 / 全离线。 */
export type RegionChipStatus = "online" | "partial" | "offline";

/** 聚合所需的最小字段；与 `globeCountryNodes` 同一套输入。 */
export interface RegionServer {
  country_code?: string | null;
  online: boolean;
}

/** 一个大洲内部的一个国家（或「未分组」）的聚合结果。 */
export interface ContinentCountry {
  /** 两位大写 ISO2；没有合法国家代码的节点归到 `null`。 */
  country: string | null;
  total: number;
  online: number;
  offline: number;
}

/** 一个大洲的聚合结果。 */
export interface ContinentGroup {
  continent: ContinentCode;
  total: number;
  online: number;
  offline: number;
  status: RegionChipStatus;
  /** 国家明细：节点数降序 → 国家代码升序；`null`（未分组）排最后。 */
  countries: ContinentCountry[];
}

export interface ContinentChips {
  /** 最多 `limit` 个，按节点数降序。 */
  chips: ContinentGroup[];
  /** 被折叠的大洲（原始聚合顺序，供 tooltip 使用）。 */
  hidden: ContinentGroup[];
  /** `hidden.length`，即「+N」的 N。 */
  overflow: number;
  /** 被折叠大洲的节点总数。 */
  hiddenNodes: number;
}

/** 悬停浮层的数据：前 N 个国家 + 剩余数量。 */
export interface RegionCountryDetails {
  rows: ContinentCountry[];
  /** 剩余国家数（「+N」的 N）。 */
  overflow: number;
  /** 剩余国家的节点总数。 */
  hiddenNodes: number;
}

function statusFromCounts(
  online: number,
  offline: number,
): RegionChipStatus {
  if (online > 0 && offline === 0) return "online";
  if (online === 0) return "offline";
  return "partial";
}

/**
 * 按大洲聚合。
 *
 * - 合法 ISO2（大小写 / 空白归一）先查国家 → 大洲；
 * - 空串 / 非法代码归到 `OTHER`（「其他」），在这个大洲内部记为 `country: null`；
 * - 已收录之外但合法的 ISO2 也会落到 `OTHER`，明细里仍显示国家名；
 * - 排序：节点数降序 → 固定大洲顺序（`OTHER` 最后）→ 重复执行稳定。
 * - 大洲状态由在线 / 离线台数推出，`other` 与其他大洲用同一套绿 / 黄 / 红。
 */
export function continentGroups(
  servers: readonly RegionServer[],
): ContinentGroup[] {
  const groups = new Map<
    ContinentCode,
    {
      total: number;
      online: number;
      offline: number;
      countries: Map<string | null, { total: number; online: number; offline: number }>;
    }
  >();

  for (const server of servers) {
    const country = normalizeCountryCode(server.country_code);
    const continent = country === null ? "OTHER" : countryContinent(country);

    let group = groups.get(continent);
    if (!group) {
      group = {
        total: 0,
        online: 0,
        offline: 0,
        countries: new Map(),
      };
      groups.set(continent, group);
    }
    group.total += 1;
    if (server.online) group.online += 1;
    else group.offline += 1;

    let detail = group.countries.get(country);
    if (!detail) {
      detail = { total: 0, online: 0, offline: 0 };
      group.countries.set(country, detail);
    }
    detail.total += 1;
    if (server.online) detail.online += 1;
    else detail.offline += 1;
  }

  const result: ContinentGroup[] = [];
  for (const [continent, group] of groups) {
    const countries: ContinentCountry[] = [...group.countries].map(
      ([country, counts]) => ({
        country,
        total: counts.total,
        online: counts.online,
        offline: counts.offline,
      }),
    );
    countries.sort((a, b) => {
      if (a.total !== b.total) return b.total - a.total;
      // 未分组只是兜底，不是一个真实国家。
      if (a.country === null && b.country !== null) return 1;
      if (a.country !== null && b.country === null) return -1;
      if (a.country === null || b.country === null) return 0;
      return a.country < b.country ? -1 : a.country > b.country ? 1 : 0;
    });

    result.push({
      continent,
      total: group.total,
      online: group.online,
      offline: group.offline,
      status: statusFromCounts(group.online, group.offline),
      countries,
    });
  }

  return result.sort((a, b) => {
    if (a.total !== b.total) return b.total - a.total;
    return continentOrder(a.continent) - continentOrder(b.continent);
  });
}

/**
 * 取前 `limit` 个大洲，其余折成 `overflow`。
 *
 * `limit` 非法 / 负数按 0 处理（一行都不画），超过总数时全部显示。
 * `overflow` 是「剩下的大洲数」，与需求里的「+N」一致，不是剩余节点数；
 * 剩余节点数另给 `hiddenNodes`，供 tooltip 解释被折叠的规模。
 */
export function continentChips(
  servers: readonly RegionServer[],
  limit: number = CONTINENT_CHIP_LIMIT,
): ContinentChips {
  const groups = continentGroups(servers);
  const max =
    Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const chips = groups.slice(0, max);
  const hidden = groups.slice(chips.length);
  return {
    chips,
    hidden,
    overflow: hidden.length,
    hiddenNodes: hidden.reduce((sum, group) => sum + group.total, 0),
  };
}

/** 大洲 chip → 地球正面朝向的经纬度。 */
export interface RegionFocusTarget {
  /** -180..180，圆周加权平均。 */
  lon: number;
  /** -90..90，按节点数加权。 */
  lat: number;
  /** 参与加权的节点数（= 该大洲的 total）。 */
  nodes: number;
  /** 参与加权的国家数。 */
  countries: number;
}

/**
 * 某个大洲的「有节点国家」加权中心，供 chip 悬停 / 聚焦时把地球转过去。
 *
 * 权重是该国节点数（不是国家数），质心来自 `globeProjection` 的世界地图数据；
 * `country === null`（未分组）与地图里没有路径的国家不参与。一个大洲里没有
 * 可落图的国家时返回 null，调用方不发起旋转（例如只有无代码节点时的「其他」）。
 */
export function continentFocusTarget(
  group: ContinentGroup,
): RegionFocusTarget | null {
  const center = globeWeightedCenter(group.countries);
  if (!center) return null;
  return {
    lon: center.lon,
    lat: center.lat,
    nodes: center.total,
    countries: center.countries,
  };
}

/**
 * 悬停浮层的国家明细。
 *
 * 最多 `limit` 行（需求是 8）；`limit` 非法 / 非正数返回空 rows 和全部 overflow。
 * 国家顺序沿用 `continentGroups` 的「节点数降序 → 代码升序」，
 * 这样节点最多的国家总是在第一行。
 */
export function regionCountryDetails(
  group: ContinentGroup,
  limit: number = REGION_DETAIL_LIMIT,
): RegionCountryDetails {
  const max =
    Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const rows = group.countries.slice(0, max);
  const hidden = group.countries.slice(rows.length);
  return {
    rows,
    overflow: hidden.length,
    hiddenNodes: hidden.reduce((sum, country) => sum + country.total, 0),
  };
}
