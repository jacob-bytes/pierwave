import { lazy, Suspense } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { ListError } from "@/components/common";
import { meErrorText } from "@/lib/meError";
import { useMeShellSummary } from "@/lib/meShell";
import { LoginDevicesCard } from "@/components/me/LoginDevicesCard";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { MeTraffic } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import {
  dailyAverage,
  daysTone,
  hasTrafficSamples,
  planResetDay,
  trafficWindowTotal,
} from "@/lib/meOverview";
import { useMeTraffic } from "@/lib/queries";
import type { OverviewCardProps } from "@/components/me/overview/types";
import OverviewCardA from "@/components/me/overview/OverviewCardA";
import { useI18n } from "@/i18n";

/** recharts 仍然只通过 lazy() 加载，不会进入主 chunk。 */
const TrafficChart = lazy(() => import("@/components/overview/TrafficChart"));
const TrafficLegend = lazy(() =>
  import("@/components/overview/TrafficChart").then((m) => ({
    default: m.TrafficLegend,
  })),
);

const TRAFFIC_DAYS = 7;

function TrafficCard({ traffic }: { traffic: UseQueryResult<MeTraffic> }) {
  const { t } = useI18n();
  // 查询成功但整窗没有采样时总量是 null（显示 —），不能把「没数据」画成 0 B。
  const total = trafficWindowTotal(traffic.data?.days);
  const hasSamples = hasTrafficSamples(traffic.data?.days);

  return (
    <Card data-slot="me-traffic-card" className="gap-4">
      {/*
        总量只出现一次：标题行就是「近 7 天 12 GB」。口径说明收进 title
        tooltip，不再占一行副标题；图例也不再重复累计 chip。
      */}
      <CardHeader className="gap-2 md:grid-cols-[1fr_auto]">
        <CardTitle
          data-slot="me-traffic-total"
          className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[22px] leading-none font-semibold tracking-tight tabular-nums"
          title={
            hasSamples
              ? t("me.traffic.desc")
              : `${t("me.traffic.desc")} · ${t("me.noSamples")}`
          }
        >
          <span className="text-sm font-normal text-muted-foreground">
            {t("me.traffic.window")}
          </span>
          <span>{total === null ? "—" : formatBytes(total)}</span>
        </CardTitle>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 md:justify-end">
          <Suspense fallback={null}>
            <TrafficLegend days={traffic.data?.days} showCumulative={false} />
          </Suspense>
        </div>
      </CardHeader>
      <CardContent>
        {traffic.isPending ? (
          <Skeleton className="h-[248px] w-full" />
        ) : traffic.isError ? (
          <div className="flex h-[248px] items-center justify-center">
            <ListError
              title={t("me.traffic.loadFailed")}
              message={meErrorText(traffic.error, t("me.traffic.loadError"))}
              retrying={traffic.isFetching}
              onRetry={() => void traffic.refetch()}
            />
          </div>
        ) : (
          <Suspense fallback={<Skeleton className="h-[248px] w-full" />}>
            <TrafficChart days={traffic.data?.days ?? []} showLegend={false} />
          </Suspense>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * 概览：只展示数据卡片（套餐指标 + 流量趋势），不放任何快捷操作。
 * 改密入口在顶栏账号菜单；这里不再重复。
 */
export default function MeOverviewPage() {
  useI18n();
  const summary = useMeShellSummary();
  const traffic = useMeTraffic(TRAFFIC_DAYS);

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
      <OverviewCardA {...cardProps} />

      <TrafficCard traffic={traffic} />

      {/* 登录设备独占整宽：不再和另一张卡并排，避免一高一矮的底边错位。 */}
      <LoginDevicesCard />
    </div>
  );
}
