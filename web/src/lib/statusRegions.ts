/**
 * 探针页 Hero 的「地区分布」chips 数据。
 *
 * 只做纯聚合：按 `country_code` 把节点归组、算在线 / 总数与三档状态，
 * 再按节点数降序取前 N 个；组件只负责把状态映射成颜色与文案。
 * 不碰后端 —— `servers[].country_code` 与 `servers[].online` 已经是公开 API
 * 的既有字段，不需要新增接口。
 */
import { normalizeCountryCode } from "./country.ts";
import {
  globeCountryStatus,
  type GlobeCountryStatus,
} from "./globeProjection.ts";

/** chips 行最多显示几个地区；超过的部分折成「+N」。 */
export const REGION_CHIP_LIMIT = 8;

/**
 * chip 的状态：三档国家状态 + 未分组。
 *
 * `ungrouped` 不参与绿 / 黄 / 红：没有国家代码的节点无法判断地区，
 * 用中性色，不把它伪装成「全部离线」。
 */
export type RegionChipStatus = GlobeCountryStatus | "ungrouped";

/** 聚合所需的最小字段；与 `globeCountryNodes` 同一套输入。 */
export interface RegionServer {
  country_code?: string | null;
  online: boolean;
}

/** 一个国家（或「未分组」）的聚合结果。 */
export interface RegionGroup {
  /** 两位大写 ISO2；未分组为 null。 */
  country: string | null;
  total: number;
  online: number;
  offline: number;
  status: RegionChipStatus;
}

export interface RegionChips {
  /** 最多 `limit` 个，按节点数降序。 */
  chips: RegionGroup[];
  /** 被折叠的地区（原始聚合顺序，供 tooltip 使用）。 */
  hidden: RegionGroup[];
  /** `hidden.length`，即「+N」的 N。 */
  overflow: number;
  /** 被折叠地区的节点总数。 */
  hiddenNodes: number;
}

/**
 * 按国家聚合。
 *
 * - 合法 ISO2（大小写 / 空白归一）各自一组；
 * - `null` / 空串 / 白名单外代码统一归到 `country: null` 的「未分组」；
 * - 排序：节点数降序 → 国家代码升序（未分组在并列时排最后）→ 重复执行稳定。
 *   未分组也是一个地区条目，节点数最多时同样排在第一位。
 * - 未分组的状态恒为 `ungrouped`，即使它内部有在线节点。
 */
export function regionGroups(
  servers: readonly RegionServer[],
): RegionGroup[] {
  const named = new Map<
    string,
    { total: number; online: number; offline: number }
  >();
  let ungroupedTotal = 0;
  let ungroupedOnline = 0;

  for (const server of servers) {
    const country = normalizeCountryCode(server.country_code);
    if (country === null) {
      ungroupedTotal += 1;
      if (server.online) ungroupedOnline += 1;
      continue;
    }
    let entry = named.get(country);
    if (!entry) {
      entry = { total: 0, online: 0, offline: 0 };
      named.set(country, entry);
    }
    entry.total += 1;
    if (server.online) entry.online += 1;
    else entry.offline += 1;
  }

  const groups: RegionGroup[] = [];
  for (const [country, entry] of named) {
    groups.push({
      country,
      total: entry.total,
      online: entry.online,
      offline: entry.offline,
      status: globeCountryStatus(entry.online, entry.offline),
    });
  }
  if (ungroupedTotal > 0) {
    groups.push({
      country: null,
      total: ungroupedTotal,
      online: ungroupedOnline,
      offline: ungroupedTotal - ungroupedOnline,
      status: "ungrouped",
    });
  }

  return groups.sort((a, b) => {
    if (a.total !== b.total) return b.total - a.total;
    // 并列时具名国家在前：未分组只是兜底，不是一个真实地区。
    if (a.country === null && b.country !== null) return 1;
    if (a.country !== null && b.country === null) return -1;
    if (a.country === null || b.country === null) return 0;
    return a.country < b.country ? -1 : a.country > b.country ? 1 : 0;
  });
}

/**
 * 取前 `limit` 个地区，其余折成 `overflow`。
 *
 * `limit` 非法 / 负数按 0 处理（一行都不画），超过总数时全部显示。
 * `overflow` 是「剩下的地区数」，与需求里的「+N」一致，不是剩余节点数；
 * 剩余节点数另给 `hiddenNodes`，供 tooltip 解释被折叠的规模。
 */
export function regionChips(
  servers: readonly RegionServer[],
  limit: number = REGION_CHIP_LIMIT,
): RegionChips {
  const groups = regionGroups(servers);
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
