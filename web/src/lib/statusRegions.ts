/**
 * 探针页 Hero 的「地区分布」数据（大洲粒度）。
 *
 * 只做纯聚合：把节点按 ISO2 → 大洲归组，算每个大洲的在线 / 总数、降级台数
 * 与三档状态，再给出堆叠条的占比与 tooltip 的两种行数据。图例每项只画中性
 * 色块 + 「10/13」，只有该洲有离线 / 降级时才追加小字（`3 离线` / `2 降级`），
 * 不再有独立状态点；图例宽度由内容决定，不再按段宽对齐。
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
 * 条下常驻标签最多显示几个大洲；其余只出现在 tooltip 里。
 *
 * 旧版把标签折成一行 chip（最多 3 个）。新版标签与段一一对齐、每个大洲都
 * 有一个等宽容器，这个上限只保留给仍需要「前 N 个大洲」的调用方 / 测试，
 * Hero 不再使用。
 */
export const CONTINENT_LABEL_LIMIT = 3;

/** 堆叠条高度（px）：需求是 4px（比旧版 8 / 6px 更轻）。 */
export const REGION_SEGMENT_HEIGHT = 4;

/** 相邻两段之间的背景色缝隙（px）：需求是 2px。 */
export const REGION_SEGMENT_GAP = 2;

/** 悬停某段时其余段的不透明度：需求是 0.35。 */
export const REGION_DIMMED_OPACITY = 0.35;

/**
 * 堆叠条的品牌色阶（`--primary` 的不透明度）。
 *
 * 条只表达「每个大洲占多少台」，不表达健康：图例色块复用同一档 opacity，
 * 健康由「10/13」、离线 / 降级小字与 tooltip 的状态文字 / 迷你条
 * （`--success-fill` / `--warning-fill` / `--destructive-fill`）承担，所以
 * 整条不出现红 / 橙。段按节点数降序取色阶，最多 6 档；更小的段沿用最后
 * 一档，保证单调变浅、不会循环回深色。
 */
export const REGION_SEGMENT_RAMP = [0.85, 0.65, 0.5, 0.38, 0.26, 0.18] as const;

/**
 * 第 `index` 段（0 起、按节点数降序）使用的品牌色阶不透明度。
 *
 * 非法 / 负数索引按第一档处理；超过色阶长度时停在最后一档。
 */
export function regionSegmentOpacity(index: number): number {
  if (!Number.isFinite(index) || index <= 0) {
    return REGION_SEGMENT_RAMP[0];
  }
  const step = Math.min(Math.floor(index), REGION_SEGMENT_RAMP.length - 1);
  return REGION_SEGMENT_RAMP[step];
}

/** tooltip 里最多列几行；其余折成「+N」。 */
export const REGION_DETAIL_LIMIT = 8;

/** 大洲的三档状态：全在线 / 部分离线 / 全离线。 */
export type RegionStatus = "online" | "partial" | "offline";

/** 聚合所需的最小字段；与 `globeCountryNodes` 同一套输入。 */
export interface RegionServer {
  country_code?: string | null;
  online: boolean;
  /**
   * 心跳在线但 Xray 没在跑 = 降级。缺省 / null 视为正常（旧数据没有这个字段）。
   * 它不影响「在线 / 离线」计数，只作为图例里的小字补充（`2 降级`）。
   */
  xray_running?: boolean | null;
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
  /**
   * 在线但 Xray 没在跑（降级）的台数。图例在 `10/13` 之后用 warning 色小字
   * 追加 `2 降级`；没有降级时是 0。
   */
  degraded: number;
  status: RegionStatus;
  /** 国家明细：节点数降序 → 国家代码升序；`null`（未分组）排最后。 */
  countries: ContinentCountry[];
}

/** 堆叠条的一段：大洲 + 节点数占比。 */
export interface RegionSegment {
  group: ContinentGroup;
  /** 该大洲节点数 / 全部节点数，0..1；没有节点时是 0。 */
  share: number;
}

/** 条下常驻标签：前 `limit` 个大洲，其余收进 tooltip。 */
export interface RegionLabels {
  labels: ContinentGroup[];
  hidden: ContinentGroup[];
}

/** 悬停 / 聚焦整条时的「每个大洲一行」数据。 */
export interface ContinentOverview {
  rows: ContinentGroup[];
  /** 被折叠的大洲数（「+N」的 N）。 */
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

/** 在线 / 离线台数 → 三档状态；大洲与国家明细共用这一套口径。 */
export function regionStatus(online: number, offline: number): RegionStatus {
  if (online > 0 && offline === 0) return "online";
  if (online === 0) return "offline";
  return "partial";
}

/**
 * 三档状态的 i18n 键（正常 / 异常 / 离线）。
 *
 * 图例的色块只表达「占多少」，健康状态由文本 `10/13`、离线 / 降级小字和
 * `title` / tooltip 里的这组词承担；不要在组件里另写一份映射。
 */
export function regionStatusKey(status: RegionStatus): string {
  switch (status) {
    case "online":
      return "publicStatus.hero.regionStatusHealthy";
    case "partial":
      return "publicStatus.hero.regionStatusPartial";
    case "offline":
      return "publicStatus.hero.regionStatusOffline";
  }
}

/**
 * 按大洲聚合。
 *
 * - 合法 ISO2（大小写 / 空白归一）先查国家 → 大洲；
 * - 空串 / 非法代码归到 `OTHER`（「其他」），在这个大洲内部记为 `country: null`；
 * - 已收录之外但合法的 ISO2 也会落到 `OTHER`，明细里仍显示国家名；
 * - 排序：节点数降序 → 固定大洲顺序（`OTHER` 最后）→ 重复执行稳定。
 * - 大洲状态由在线 / 离线台数推出，`other` 与其他大洲用同一套绿 / 黄 / 红。
 *
 * 没有节点的大洲不会出现在结果里，因此堆叠条天然「无节点不占宽度」。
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
      degraded: number;
      countries: Map<
        string | null,
        { total: number; online: number; offline: number }
      >;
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
        degraded: 0,
        countries: new Map(),
      };
      groups.set(continent, group);
    }
    group.total += 1;
    if (server.online) {
      group.online += 1;
      // 降级只在「心跳在线」的前提下计数；离线机器的 xray_running 本就不可信。
      if (server.xray_running === false) group.degraded += 1;
    } else {
      group.offline += 1;
    }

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
      degraded: group.degraded,
      status: regionStatus(group.online, group.offline),
      countries,
    });
  }

  return result.sort((a, b) => {
    if (a.total !== b.total) return b.total - a.total;
    return continentOrder(a.continent) - continentOrder(b.continent);
  });
}

/**
 * 堆叠条：每段一个大洲，`share` 是节点数占比。
 *
 * 顺序沿用 `continentGroups` 的「节点数降序 → 固定大洲顺序」，
 * 段宽由 `share` 线性映射；总数为 0 时所有 `share` 都是 0，
 * 调用方据此不画条。
 */
export function regionSegments(
  groups: readonly ContinentGroup[],
): RegionSegment[] {
  const total = groups.reduce((sum, group) => sum + group.total, 0);
  return groups.map((group) => ({
    group,
    share: total > 0 ? group.total / total : 0,
  }));
}

/**
 * 条下常驻标签：前 `limit` 个大洲，其余留给 tooltip。
 *
 * `limit` 非法 / 负数按 0 处理；超过总数时全部显示。
 */
export function regionLabels(
  groups: readonly ContinentGroup[],
  limit: number = CONTINENT_LABEL_LIMIT,
): RegionLabels {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  return {
    labels: groups.slice(0, max),
    hidden: groups.slice(max),
  };
}

/**
 * tooltip 的「每个大洲一行」数据：最多 `limit` 行，其余折成「+N」。
 *
 * 与 `regionCountryDetails` 同一套上限口径（需求是 8 行）。
 */
export function continentOverview(
  groups: readonly ContinentGroup[],
  limit: number = REGION_DETAIL_LIMIT,
): ContinentOverview {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const rows = groups.slice(0, max);
  const hidden = groups.slice(rows.length);
  return {
    rows,
    overflow: hidden.length,
    hiddenNodes: hidden.reduce((sum, group) => sum + group.total, 0),
  };
}

/**
 * 大洲的代表国家：该大洲按节点数排序后的第一个真实国家。
 *
 * tooltip 里每个大洲行只需要一面国旗；`OTHER` 里可能只有无代码节点，
 * 这时返回 `null`，由组件改画中性地球图标。
 */
export function continentFlagCountry(
  group: ContinentGroup,
): string | null {
  for (const country of group.countries) {
    if (country.country !== null) return country.country;
  }
  return null;
}

/** 大洲 tooltip 行的在线比例，0..1；没有节点时是 0。 */
export function continentOnlineRatio(group: ContinentGroup): number {
  return group.total > 0 ? group.online / group.total : 0;
}

/** 国家 tooltip 行的在线比例，0..1；没有节点时是 0。 */
export function countryOnlineRatio(country: ContinentCountry): number {
  return country.total > 0 ? country.online / country.total : 0;
}

/** 大洲段 → 地球正面朝向的经纬度。 */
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
 * 某个大洲的「有节点国家」加权中心，供段悬停 / 聚焦时把地球转过去。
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
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const rows = group.countries.slice(0, max);
  const hidden = group.countries.slice(rows.length);
  return {
    rows,
    overflow: hidden.length,
    hiddenNodes: hidden.reduce((sum, country) => sum + country.total, 0),
  };
}
