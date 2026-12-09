import { useId, useMemo, useState } from "react";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/i18n";
import type { PublicMetrics24h } from "@/lib/api";
import { formatBytePair } from "@/lib/format";
import { latencyY } from "@/lib/latencyChart";
import {
  isolatedIndices,
  metricDisplay,
  resourceTabs,
  resourceTrendData,
  type ResourceTabKey,
  type ResourceTrendData,
} from "@/lib/resourceMetrics";
import { formatClockTime } from "@/lib/time";
import { cn } from "@/lib/utils";

/**
 * 公开详情底部整宽「资源趋势」：24 小时 CPU / 内存 / 硬盘（可选连接 / 进程）。
 *
 * 只在详情接口返回非 null 的 `metrics_24h` 时渲染；关闭时整张卡不出现。
 * - 卡片独占栅格最后一行（`lg:col-span-2`），右侧不再与运行环境 / 费用卡同排，
 *   因此图表、Tab 条与摘要可以按整页宽度铺开；
 * - Tab 固定包含 CPU / 内存 / 硬盘；`conn_count` 与 `process_count` 两条数组
 *   都存在时才追加「连接」；
 * - 折线在 `null` 桶处抬笔断开，不插值；0 是有效读数，画在基线上；
 * - 空数组 / 全 null 只显示空态，不画假线；
 * - 自绘 SVG，纵轴百分比固定 0 / 50 / 100，时间轴 4 个时刻 + 右端「现在」。
 */

const CARD_CLASS =
  "min-w-0 gap-0 rounded-xl p-4 [--card-spacing:--spacing(4)] sm:p-5";
const PLOT_HEIGHT_CLASS = "min-h-[112px] max-sm:min-h-[88px]";

const TAB_LABEL_KEYS: Record<ResourceTabKey, string> = {
  cpu: "publicStatus.detail.resourceTabs.cpu",
  memory: "publicStatus.detail.resourceTabs.memory",
  disk: "publicStatus.detail.resourceTabs.disk",
  conn: "publicStatus.detail.resourceTabs.conn",
};

const LINE_COLOR_CLASS: Record<string, string> = {
  cpu: "text-primary",
  memory: "text-primary",
  disk: "text-primary",
  conn: "text-primary",
  process: "text-muted-foreground",
};

const DOT_COLOR_CLASS: Record<string, string> = {
  cpu: "bg-primary",
  memory: "bg-primary",
  disk: "bg-primary",
  conn: "bg-primary",
  process: "bg-muted-foreground",
};

function axisText(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(1).replace(/\.0$/, "");
}

function Stat({
  name,
  label,
  value,
  pair,
}: {
  name: "current" | "average" | "peak";
  label: string;
  value: number | null;
  pair?: string | null;
}) {
  return (
    <div
      data-slot="resource-stat"
      data-stat={name}
      className="min-w-0 px-2.5 first:pl-0 last:pr-0"
    >
      <div className="tnum truncate text-[11px] leading-tight text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 flex min-w-0 items-baseline gap-1 whitespace-nowrap">
        {value === null ? (
          <span
            data-slot="resource-stat-value"
            data-empty="true"
            className="tnum text-[20px] leading-none font-semibold text-muted-foreground sm:text-[22px]"
          >
            —
          </span>
        ) : (
          <>
            <span
              data-slot="resource-stat-value"
              data-value={String(Math.round(value))}
              className="tnum text-[20px] leading-none font-semibold sm:text-[22px]"
            >
              {metricDisplay(value)}
            </span>
            <span className="text-xs font-normal text-muted-foreground">%</span>
          </>
        )}
      </div>
      {/* 预留一行：CPU 没有 used/total，切到内存 / 硬盘时卡片高度不跳。 */}
      <div className="tnum mt-0.5 min-h-[14px] truncate text-[11px] leading-tight text-muted-foreground">
        {pair ?? ""}
      </div>
    </div>
  );
}

function PercentSummary({ data }: { data: ResourceTrendData }) {
  const { t } = useI18n();
  const summary = data.lines[0]?.summary;
  if (!summary) return null;
  const pair = data.pair
    ? formatBytePair(data.pair.used, data.pair.total)
    : null;

  return (
    <div data-slot="resource-summary" className="grid grid-cols-3">
      <Stat
        name="current"
        label={t("publicStatus.detail.resourceCurrent")}
        value={summary.current}
        pair={pair}
      />
      <Stat
        name="average"
        label={t("publicStatus.detail.resourceAverage")}
        value={summary.average}
        pair={null}
      />
      <Stat
        name="peak"
        label={t("publicStatus.detail.resourcePeak")}
        value={summary.peak}
        pair={null}
      />
    </div>
  );
}

function ResourceLegend({ data }: { data: ResourceTrendData }) {
  const { t } = useI18n();
  return (
    <div
      data-slot="resource-legend"
      className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
    >
      {data.lines.map((line) => (
        <span
          key={line.key}
          data-slot="resource-legend-item"
          data-series={line.key}
          className="inline-flex min-w-0 items-center gap-1.5"
        >
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", DOT_COLOR_CLASS[line.key])}
          />
          <span className="text-muted-foreground">
            {t(
              line.key === "process"
                ? "publicStatus.detail.resourceProcess"
                : "publicStatus.detail.resourceConn",
            )}
          </span>
          <b
            data-slot="resource-legend-value"
            data-empty={line.summary.current === null ? "true" : undefined}
            className="tnum font-medium text-foreground"
          >
            {metricDisplay(line.summary.current)}
          </b>
        </span>
      ))}
    </div>
  );
}

function ResourcePlot({
  data,
  tab,
  serverName,
  uid,
}: {
  data: ResourceTrendData;
  tab: ResourceTabKey;
  serverName: string;
  uid: string;
}) {
  const { t } = useI18n();
  const gradientId = `pw-resource-area-${uid}-${tab}`;
  const total = data.total;
  const xOf = (index: number): number =>
    total <= 1 ? 50 : (index / (total - 1)) * 100;
  const lastValid = (values: readonly (number | null)[]): number =>
    values.reduce<number>(
      (last, value, index) => (value === null ? last : index),
      -1,
    );
  const segments = data.lines.reduce(
    (count, line) => count + line.geometry.segments,
    0,
  );
  const tabLabel = t(TAB_LABEL_KEYS[tab]);

  if (data.empty) {
    return (
      <div
        data-slot="resource-empty"
        className="mt-2.5 flex min-h-[112px] flex-1 items-center justify-center rounded-md border border-dashed border-border text-xs text-muted-foreground max-sm:min-h-[88px]"
      >
        {t("publicStatus.detail.resourceEmpty")}
      </div>
    );
  }

  return (
    <>
      <div className="mt-2.5 flex min-h-0 flex-1 gap-2">
        <div
          data-slot="resource-yaxis"
          aria-hidden="true"
          className="relative w-9 shrink-0 self-stretch text-[11px] text-muted-foreground"
        >
          {[...data.yTicks].reverse().map((value) => (
            <span
              key={value}
              data-tick={value}
              className="tnum absolute right-0 -translate-y-1/2"
              style={{ top: `${latencyY(value, data.axisTop)}%` }}
            >
              {axisText(value)}
            </span>
          ))}
        </div>

        <div
          data-slot="resource-plot"
          role="img"
          aria-label={`${t("publicStatus.detail.resourceAria", {
            name: serverName,
          })} · ${tabLabel}`}
          data-tab={tab}
          data-points={data.samples}
          data-segments={segments}
          data-series-count={data.lines.length}
          className={cn(
            "relative min-w-0 flex-1 overflow-visible border-b border-border select-none",
            PLOT_HEIGHT_CLASS,
          )}
        >
          {data.yTicks.slice(1).map((value) => (
            <span
              key={value}
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 border-t border-border/60"
              style={{ top: `${latencyY(value, data.axisTop)}%` }}
            />
          ))}

          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.14} />
                <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
              </linearGradient>
            </defs>

            {data.lines.map((line) =>
              line.geometry.area === null ? null : (
                <path
                  key={`area-${line.key}`}
                  data-slot="resource-area"
                  data-series={line.key}
                  d={line.geometry.area}
                  fill={`url(#${gradientId})`}
                  stroke="none"
                />
              ),
            )}

            {data.lines.map((line) =>
              line.geometry.line === null ? null : (
                <path
                  key={`line-${line.key}`}
                  data-slot="resource-line"
                  data-series={line.key}
                  data-points={line.samples}
                  data-segments={line.geometry.segments}
                  d={line.geometry.line}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                  className={LINE_COLOR_CLASS[line.key]}
                />
              ),
            )}
          </svg>

          {data.lines.flatMap((line) =>
            isolatedIndices(line.values).map((index) => (
              <span
                key={`isolated-${line.key}-${index}`}
                data-slot="resource-isolated"
                data-series={line.key}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full",
                  DOT_COLOR_CLASS[line.key],
                )}
                style={{
                  left: `${xOf(index)}%`,
                  top: `${latencyY(line.values[index] as number, data.axisTop)}%`,
                }}
              />
            )),
          )}

          {data.lines.map((line) => {
            const index = lastValid(line.values);
            if (index < 0 || line.geometry.line === null) return null;
            return (
              <span
                key={`end-dot-${line.key}`}
                data-slot="resource-end-dot"
                data-series={line.key}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full",
                  DOT_COLOR_CLASS[line.key],
                )}
                style={{
                  left: `${xOf(index)}%`,
                  top: `${latencyY(line.values[index] as number, data.axisTop)}%`,
                }}
              />
            );
          })}

          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-px bg-primary/50"
          />
        </div>
      </div>

      <div
        data-slot="resource-xaxis"
        aria-hidden="true"
        className="mt-1.5 flex justify-between pl-11 text-[11px] leading-none text-muted-foreground"
      >
        {data.tickIndices.map((index) => {
          const ts = data.times[index];
          const clock = ts === null || ts === undefined ? "—" : formatClockTime(ts);
          return (
            <span key={`resource-tick-${index}`} className="tnum">
              {clock === "—" ? clock : clock.slice(0, 5)}
            </span>
          );
        })}
        <span>{t("publicStatus.detail.now")}</span>
      </div>
    </>
  );
}

function ResourcePanel({
  metrics,
  tab,
  serverName,
  uid,
}: {
  metrics: PublicMetrics24h;
  tab: ResourceTabKey;
  serverName: string;
  uid: string;
}) {
  const data = useMemo(
    () => resourceTrendData(metrics, tab),
    [metrics, tab],
  );

  return (
    <div
      data-slot="resource-panel"
      data-tab={tab}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/*
       * 摘要 / 图例共用一条固定高度的槽位：CPU→内存→硬盘切换时摘要内容
       * 不变，连接 tab 的图例也用同一高度占位。这样资源卡的高度不随 tab
       * 变化，右栏行高、下方运行环境与费用卡的位置都不会跳。
       * 全 null 空态只保留空态本身，不渲染三枚「—」摘要占位。
       */}
      <div
        data-slot="resource-meta"
        data-meta={tab === "conn" ? "legend" : "summary"}
        className={cn(
          "relative mt-2.5 border-t border-border pt-2.5",
          !data.empty && "min-h-[76px]",
        )}
      >
        {data.empty ? null : (
          <>
            {/*
             * 连接 tab 让「三枚百分比摘要」留在原位但不可见：它只提供与
             * CPU / 内存 / 硬盘完全一致的高度，连接图例叠放在同一块区域。
             * 这样切 tab 时卡片高度精确不变，不是靠猜一个 min-height。
             */}
            <div
              aria-hidden={tab === "conn" ? true : undefined}
              className={tab === "conn" ? "invisible" : undefined}
            >
              <PercentSummary data={data} />
            </div>
            {tab === "conn" ? (
              <div className="absolute inset-x-0 top-2.5">
                <ResourceLegend data={data} />
              </div>
            ) : null}
          </>
        )}
      </div>
      <ResourcePlot
        data={data}
        tab={tab}
        serverName={serverName}
        uid={uid}
      />
    </div>
  );
}

export function ResourceTrendCard({
  metrics,
  serverName,
  className,
}: {
  metrics: PublicMetrics24h;
  serverName: string;
  className?: string;
}) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const tabs = useMemo(() => resourceTabs(metrics), [metrics]);
  const [active, setActive] = useState<ResourceTabKey>("cpu");
  const selected = tabs.includes(active) ? active : tabs[0];

  return (
    <Card
      data-slot="detail-resource-trend"
      className={cn(CARD_CLASS, "flex flex-col self-start", className)}
    >
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
          {t("publicStatus.detail.resourceTrend")}
        </h2>
        <span
          data-slot="resource-range"
          className="tnum shrink-0 text-[11px] text-muted-foreground"
        >
          {t("publicStatus.detail.resourceRange")}
        </span>
      </div>

      <Tabs
        value={selected}
        onValueChange={(value) => setActive(value as ResourceTabKey)}
        className="mt-2.5 flex min-h-0 flex-1 flex-col gap-0"
      >
        <TabsList
          aria-label={t("publicStatus.detail.resourceTabsAria")}
          className="w-full"
        >
          {tabs.map((tab) => (
            <TabsTrigger
              key={tab}
              value={tab}
              data-tab={tab}
              className="text-xs max-sm:flex-1! sm:text-sm"
            >
              {t(TAB_LABEL_KEYS[tab])}
            </TabsTrigger>
          ))}
        </TabsList>

        {tabs.map((tab) => (
          <TabsContent
            key={tab}
            value={tab}
            className="mt-0 flex min-h-0 flex-1 flex-col"
          >
            <ResourcePanel
              metrics={metrics}
              tab={tab}
              serverName={serverName}
              uid={uid}
            />
          </TabsContent>
        ))}
      </Tabs>
    </Card>
  );
}
