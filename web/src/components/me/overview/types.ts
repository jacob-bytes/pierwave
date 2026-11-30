import type {
  MePackageSummary,
  MeUsage,
  TrafficDay,
} from "@/lib/api";
import type { OverviewTone } from "@/lib/meOverview";

/**
 * 概览卡的只读视图模型。
 *
 * 数据来源与阈值仍由 `Overview.tsx` 统一计算（`trafficTone` / `daysTone` /
 * `usagePercent` / `dailyAverage`），卡片只负责呈现。
 */
export interface OverviewCardProps {
  plan: MePackageSummary | null;
  usage: MeUsage;
  overQuota: boolean;
  expiryTone: OverviewTone;
  /** 今日计费流量；拿不到时为 null，右侧整项不渲染。 */
  todayBytes: number | null;
  /** 近 7 天日均；趋势未就绪 / 无数据时为 null，不显示占位 0。 */
  dailyAverageBytes: number | null;
  /**
   * 主套餐的重置日：1..31 = 每月这一天；null = 明确不自动重置；
   * undefined = 旧后端 / 匹配不到实例，整项隐藏。
   */
  resetDay: number | null | undefined;
  /** `/me/traffic?days=7` 的逐日序列；null / 空 = 没采样，画空态柱。 */
  trafficDays: readonly TrafficDay[] | null;
}
