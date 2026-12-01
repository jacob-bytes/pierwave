import { useState } from "react";
import { ListError } from "@/components/common";
import { meErrorText } from "@/lib/meError";
import { useMeShellSummary } from "@/lib/meShell";
import { AccountSecurityCard } from "@/components/me/AccountSecurityCard";
import { LoginDevicesCard } from "@/components/me/LoginDevicesCard";
import { MeRenewalNotice } from "@/components/me/MeRenewalNotice";
import { MeResourcesCard } from "@/components/me/MeResourcesCard";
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
  dailyAverage,
  daysTone,
  hasTrafficSamples,
  planResetDay,
} from "@/lib/meOverview";
import {
  meTrafficSlots,
  trafficBarTotal,
  type MeTrafficRange,
} from "@/lib/meTrafficBars";
import { useMeTraffic } from "@/lib/queries";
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
  // 堆叠柱与 chip 同口径：逐日「下行 + 上行」，只统计当前范围的槽位。
  // 整窗没有采样时是 null（显示 —），不能把「没数据」画成 0 B。
  const total = loading
    ? null
    : trafficBarTotal(meTrafficSlots(traffic.data?.days, range));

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
 * 概览：套餐指标 + 流量趋势 + 资源概览 + 登录设备 + 账户安全。
 *
 * 改密入口现在有两处：顶栏账号菜单（快捷）与「登录设备」卡下方的
 * 「账户安全」卡（常驻、可发现）。两处打开的是同一个 `ChangePasswordDialog`，
 * 校验、错误与 toast 只有一份实现。
 */
export default function MeOverviewPage() {
  useI18n();
  const summary = useMeShellSummary();
  // 套餐卡的今日 / 日均 / 迷你柱只吃 7 天窗口；流量卡内部自己管 7 / 30 天。
  const traffic = useMeTraffic(PLAN_TRAFFIC_DAYS);

  const { package: plan, usage } = summary;
  const limit = plan?.traffic_limit ?? null;
  const unlimited = limit === null || limit <= 0;
  const overQuota = !unlimited && usage.used_bytes >= limit;
  const expiryTone = daysTone(usage.days_left);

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
    dailyAverageBytes: hasTrafficSamples(traffic.data?.days)
      ? dailyAverage(traffic.data?.days)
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
        daysLeft={usage.days_left}
        remainingBytes={usage.remaining_bytes}
        usedBytes={usage.used_bytes}
        limitBytes={limit}
      />

      <OverviewCardA {...cardProps} />

      {/*
        宽屏第一行两列：左流量卡（7 / 30 天切换）占一半，右「资源概览」同高、
        底边对齐；390 自动堆叠成单列。「登录设备」保持整宽放在这一行下方。
      */}
      <div
        data-slot="me-overview-pair"
        className="grid items-stretch gap-4 lg:grid-cols-2"
      >
        <TrafficCard />
        <MeResourcesCard />
      </div>

      {/* 登录设备独占整宽：不再和另一张卡并排，避免一高一矮的底边错位。 */}
      <LoginDevicesCard />

      {/*
        账户安全只放改密一个动作，独立成卡而不是塞进「登录设备」：
        设备卡的头已经有「退出其他设备」，两个语义不同的动作并排会互相稀释；
        独立卡也让这块在以后加 2FA / 第三方登录时不用再挪位置。
      */}
      <AccountSecurityCard />
    </div>
  );
}
