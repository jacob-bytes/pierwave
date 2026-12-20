/**
 * 「节点分布」地图的轮廓归属。
 *
 * 地图数据把香港 / 澳门 / 台湾作为独立的小面积路径，悬停时只会描边那块
 * 很小的路径。它们属于中国，悬停这些地区时同时描边 CN 的中国轮廓，保持
 * 视觉上与悬停美国 / 日本等国家一致。
 */
const CHINA_OUTLINE_REGIONS = new Set(["CN", "HK", "MO", "TW"]);

export function countryOutlineTarget(country: string): string {
  return CHINA_OUTLINE_REGIONS.has(country.toUpperCase())
    ? "CN"
    : country;
}
