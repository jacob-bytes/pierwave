import { useState } from "react";
import { ListError } from "@/components/common";
import { meErrorText } from "@/lib/meError";
import { useMeShellSummary } from "@/lib/meShell";
import { AccountActivityCard } from "@/components/me/AccountActivityCard";
import { MeRenewalNotice } from "@/components/me/MeRenewalNotice";
import { MeResourcesCard } from "@/components/me/MeResourcesCard";
import { MeNodeUsageCard } from "@/components/me/MeNodeUsageCard";
import { TelegramNotificationsCard } from "@/components/me/TelegramNotificationsCard";
import {
  MeTrafficBars,
  MeTrafficLegend,
  MeTrafficRangeSwitch,
  MeTrafficTotalChip,
} from "@/components/me/MeTrafficBars";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  daysTone,
  hasTrafficSamples,
  planResetDay,
  priorDaysAverage,
  trafficWindowTotal,
} from "@/lib/meOverview";
import {
  meTrafficSlots,
  type MeTrafficRange,
} from "@/lib/meTrafficBars";
import { useMeStore, useMeTraffic } from "@/lib/queries";
import { renewalNotice } from "@/lib/meRenewalNotice";
import { packagePurchaseCta } from "@/lib/store";
import type { OverviewCardProps } from "@/components/me/overview/types";
import OverviewCardA from "@/components/me/overview/OverviewCardA";
import { useI18n } from "@/i18n";

/** 套餐卡上的「今日 / 近 7 天日均」固定吃 7 天窗口，不跟卡内范围切换。 */
const PLAN_TRAFFIC_DAYS = 7;

/**
 * 概览流量卡：卡头 7 / 30 天切换，卡体是同一份堆叠柱 + 累计线。
 *
 * 两个范围各自一条 React Query 缓存（key 含 days），来回切换时命中缓存，
 * 不重复请求；切换瞬间先显示骨架，避免 7 天的柱配 30 天的 chip 文案。
 */
function TrafficCard() {
  const { t } = useI18n();
  const [range, setRange] = useState<MeTrafficRange>(7);
  const traffic = useMeTraffic(range);
  const loading = traffic.isPending || traffic.isPlaceholderData;
  /*
   * 顶部总量与套餐卡、已用 / 配额百分比统一用计费量（weighted）：
   * `trafficWindowTotal` 与套餐卡的「7 天共」是同一个函数。堆叠柱仍按
   * 原始上下行画（保留逐日原始结构），chip 上明确标注「计费」。
   * 整窗没有采样时是 null（显示 —），不能把「没数据」画成 0 B。
   */
  const total = loading
    ? null
    : trafficWindowTotal(meTrafficSlots(traffic.data?.days, range));

  return (
    <Card data-slot="me-traffic-card" className="gap-4">
      {/*
        对照 demo 的卡片头：标题在左，图例 + 范围切换 + 总量 chip 在右。
        口径说明只放在 chip 的 title 里，不再占一行副标题。
      */}
      <CardHeader className="flex min-h-7 flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-sm font-medium">
          {t("me.traffic.title")}
        </CardTitle>
        <div
          data-slot="me-traffic-actions"
          className="ms-auto flex flex-wrap items-center justify-end gap-x-4 gap-y-2"
        >
          <MeTrafficLegend />
          {/*
            切换与总量 chip 是同一组：chip 文案随范围变；切换组 shrink-0，
            chip 允许在极窄屏 / 英文下整体落到下一行，绝不把「近 30 天」压成两行。
          */}
          <div
            data-slot="me-traffic-controls"
            className="flex max-w-full flex-wrap items-center justify-end gap-2"
          >
            <MeTrafficRangeSwitch value={range} onChange={setRange} />
            <MeTrafficTotalChip total={total} range={range} />
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <Skeleton className="h-[236px] w-full" data-slot="me-traffic-skeleton" />
        ) : traffic.isError ? (
          <div className="flex h-[236px] items-center justify-center">
            <ListError
              title={t("me.traffic.loadFailed")}
              message={meErrorText(traffic.error, t("me.traffic.loadError"))}
              retrying={traffic.isFetching}
              onRetry={() => void traffic.refetch()}
            />
          </div>
        ) : (
          <MeTrafficBars days={traffic.data?.days ?? []} range={range} />
        )}
      </CardContent>
    </Card>
  );
}

/**
 * 概览：套餐指标 + 流量趋势 + 资源概览 + 账户动态。
 *
 * 改密入口只在顶栏账号菜单（AppShell 里唯一挂载），概览不再重复放一张卡。
 */
export default function MeOverviewPage() {
  useI18n();
  const summary = useMeShellSummary();
  // 套餐卡的今日 / 日均 / 迷你柱只吃 7 天窗口；流量卡内部自己管 7 / 30 天。
  const traffic = useMeTraffic(PLAN_TRAFFIC_DAYS);

  const { package: plan, usage } = summary;
  const limit =
    usage.quota_bytes !== undefined
      ? usage.quota_bytes
      : (plan?.traffic_limit ?? null);
  // 以后端算好的状态为准：只有 exhausted 才提示「节点已暂停」，仍有可用
  // 节点（active）时即便旧客户端按自己的限额算会超标也不能误报。
  const overQuota = usage.status === "exhausted";
  const expiryTone = daysTone(usage.days_left);

  /*
   * 续费提醒的 CTA 去向看商店是否有上架商品：有商品去 /store；商店未开放
   * 或无商品时改为「联系管理员」。只有真的会显示提醒时才查询商店，避免
   * 健康套餐用户平白多一次请求。
   */
  const renewalPreview = renewalNotice({
    daysLeft: usage.days_left,
    expired: usage.status === "expired",
    nextExpiresAt: usage.next_expires_at,
    packages: summary.packages,
    remainingBytes: usage.remaining_bytes,
    usedBytes: usage.used_bytes,
    limitBytes: limit,
  });
  const store = useMeStore({ enabled: renewalPreview !== null });
  const renewalStoreCta =
    store.data !== undefined
      ? packagePurchaseCta(store.data?.packages)
      : // 还在加载时先指向商店；接口失败（不可用）时改走联系管理员。
        store.isError
        ? "contact"
        : "store";

  const cardProps: OverviewCardProps = {
    plan,
    usage,
    overQuota,
    expiryTone,
    /*
     * 未知与 0 的区分（U3）：只有 7 天窗口真的有采样时，今日 / 日均 / 总量
     * 才是可信的 0；整窗没有采样（后端把缺失日补 0）时一律给 —，与失败态一致。
     * 窗口里任一天有流量后，今日的 0 就是真实 0，照常显示 `0 B`。
     */
    todayBytes:
      hasTrafficSamples(traffic.data?.days) &&
      Number.isFinite(summary.traffic.today_bytes)
        ? summary.traffic.today_bytes
        : null,
    // 基线排除今天：今日用量集中爆发时，包含今天的均值会把倍数压到接近
    // 窗口天数（7 天窗口的「7 倍」假象）；只取今天之前的历史天，缺失日补 0。
    dailyAverageBytes: hasTrafficSamples(traffic.data?.days)
      ? priorDaysAverage(traffic.data?.days)
      : null,
    // 顶层 `package` 不带实例 id / reset_day；从同一份 `packages` 明细里找
    // 名称 + 到期时间匹配的那张，避免在多套餐用户上显示错的重置日。
    resetDay: planResetDay(plan, summary.packages),
    // 迷你柱直接用 `/me/traffic?days=7` 的逐日序列；无采样时卡片画空态柱。
    trafficDays: traffic.data?.days ?? null,
  };

  return (
    <div className="space-y-4">
      {/*
        续费 / 到期提醒放在套餐卡上方：它是概览里最需要先看到的状态，
        关闭 24 小时后重新出现；没有命中条件时组件不渲染、不占空间。
      */}
      <MeRenewalNotice
        key={summary.user.id}
        userId={summary.user.id}
        daysLeft={usage.days_left}
        expired={usage.status === "expired"}
        nextExpiresAt={usage.next_expires_at}
        packages={summary.packages}
        remainingBytes={usage.remaining_bytes}
        usedBytes={usage.used_bytes}
        limitBytes={limit}
        storeCta={renewalStoreCta}
      />

      <OverviewCardA {...cardProps} />

      {/*
        宽屏第一行两列：左流量卡（7 / 30 天切换）占一半，右「资源概览」同高、
        底边对齐；390 自动堆叠成单列。「账户动态」保持整宽放在这一行下方。
      */}
      <div
        data-slot="me-overview-pair"
        className="grid items-stretch gap-4 lg:grid-cols-2"
      >
        <TrafficCard />
        <MeResourcesCard />
      </div>

      {/*
        按节点用量是一张短横卡：5 列（390 单列）Top 5，放在两栏行紧下方。
        不塞进「资源概览」卡内，避免把与流量卡同高的两栏行撑长。
      */}
      <MeNodeUsageCard />

      {/*
        登录、订阅拉取、断流 / 恢复合并成一张「账户动态」卡，独占整宽；
        最近 20 条在卡内滚动，页面不再被多张重叠的活动卡拉长。
      */}
      <AccountActivityCard username={summary.user.username} />

      {/* 通知 Bot 排在账户动态之后：先看发生了什么，再决定怎么接收提醒。 */}
      <TelegramNotificationsCard />
    </div>
  );
}
