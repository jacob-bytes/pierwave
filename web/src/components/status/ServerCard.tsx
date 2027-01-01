import { Link } from "react-router-dom";
import {
  ArrowDownIcon,
  ArrowDownToLineIcon,
  ArrowUpIcon,
  ArrowUpToLineIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  CoinsIcon,
  EyeOffIcon,
  GlobeIcon,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Meter } from "@/components/status/Meter";
import { OsLogo } from "@/components/status/OsLogo";
import { AvailabilityStrip, AvailabilityValue } from "@/components/status/Availability";
import { useI18n } from "@/i18n";
import { countRender } from "@/lib/renderProbe";
import type { PublicStatusServer } from "@/lib/api";
import {
  countryCodeToFlag,
  countryDisplayName,
  normalizeCountryCode,
} from "@/lib/country";
import { formatBytePair } from "@/lib/format";
import { formatRate, formatTrafficTotal } from "@/lib/netRate";
import { resolveServerRate } from "@/lib/publicRates";
import { useServerRate } from "@/components/status/PublicRates";
import {
  availabilityPercent,
  availabilityPercentText,
  availabilityTone,
  billingCycleText,
  cpuPercent,
  cpuTone,
  expiryLabel,
  publicBilling,
  resourcePercent,
  serverOsLine,
  serverSpecLine,
  serverState,
  statusLabelKey,
  uptimeLabelKey,
  uptimeParts,
  type PublicBilling,
  type PublicBillingCycle,
  type ServerState,
} from "@/lib/publicStatus";
import { billingHidden } from "@/lib/publicStatusSettings";
import { cn } from "@/lib/utils";

/**
 * 三种状态各自的圆点与 chip 表面。状态不只靠颜色：在线是实心带光晕，
 * 离线是空心灰环，异常是实心红色 —— 即使分不清红绿，形状也不同。
 * 亮色下在线用绿色（蓝色留给交互 / 数据）；暗色保持原来的品牌蓝。
 */
const STATE_META: Record<ServerState, { dot: string; chip: string }> = {
  online: {
    dot: "bg-success ring-2 ring-success/25 dark:bg-primary dark:ring-primary/25",
    chip: "border-border bg-card text-foreground",
  },
  offline: {
    dot: "border-2 border-muted-foreground/70 bg-transparent",
    chip: "border-border bg-card text-muted-foreground",
  },
  abnormal: {
    dot: "bg-destructive ring-2 ring-destructive/25",
    chip: "border-border bg-card text-foreground",
  },
};

/** 状态点单独给列表视图用；卡片里再和文字焊成一个 chip。 */
export function StatusDot({
  state,
  className,
}: {
  state: ServerState;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        STATE_META[state].dot,
        // 只有在线（活着）的状态点呼吸；离线空心环与异常红点保持静止。
        state === "online" && "status-breathe",
        className,
      )}
    />
  );
}

/**
 * 标题行右侧的状态 pill：小圆点 + 状态 + 已在线时长，和参考项目一样焊在
 * 一个 chip 里。离线时不给时长 —— `uptime_secs` 是掉线前最后一次心跳的值，
 * 写在「离线」旁边会被读成「已经离线了这么久」。
 */
export function StatusChip({
  state,
  uptime,
  className,
}: {
  state: ServerState;
  /** 已经格式化好的「141 天 1 小时」；没有数据时为 null。 */
  uptime?: string | null;
  className?: string;
}) {
  const { t } = useI18n();
  const meta = STATE_META[state];

  return (
    <Badge
      variant="outline"
      title={
        state === "abnormal"
          ? t("publicStatus.server.abnormalTitle")
          : undefined
      }
      className={cn(
        "tnum h-5 shrink-0 gap-1 overflow-visible rounded-full px-1.5 type-micro font-normal whitespace-nowrap",
        meta.chip,
        className,
      )}
    >
      <StatusDot state={state} />
      {t(statusLabelKey(state))}
      {uptime ? <span className="text-muted-foreground">{uptime}</span> : null}
    </Badge>
  );
}

/** 实时速率 / 累计流量的一个值；图标区分「方向」与「当前还是累计」。 */
function TrafficCell({
  icon: Icon,
  label,
  value,
  hint,
  muted,
  kind,
  direction,
}: {
  icon: LucideIcon;
  /** 无障碍名称（下行 / 下行累计流量）；图标本身对读屏隐藏。 */
  label: string;
  value: string | null;
  hint: string;
  /** 累计值用次要色；速率只有缺数据时才转次要色。 */
  muted?: boolean;
  /** 断言 / 截图脚本按它区分「实时速率」与「累计流量」。 */
  kind: "rate" | "total";
  direction: "rx" | "tx";
}) {
  return (
    <span className="inline-flex min-w-0 items-baseline gap-x-2 text-xs">
      <Icon
        className="size-3 shrink-0 self-center text-muted-foreground"
        aria-hidden="true"
      />
      <span className="sr-only">{label}</span>
      <span
        data-slot="traffic-value"
        data-traffic-kind={kind}
        data-rate-direction={direction}
        className={cn(
          // 速率每帧都在变：等宽数字 + 固定最小宽度，`—` ↔ `2.38 MB/s`
          // 切换时下行 / 上行两行仍然对齐，不会左右抖。
          "tnum min-w-[4.25rem] truncate",
          muted || value === null ? "text-muted-foreground" : "text-foreground",
        )}
        title={hint}
      >
        {value ?? "—"}
      </span>
    </span>
  );
}

/**
 * 到期日：`27 天后到期`，已过期转 warning；没有日期显示「未配置」。
 *
 * hover 给出后端原始的 `YYYY-MM-DD`（UTC+8 业务日），不用相对天数猜日期。
 * 图标保持 muted，颜色只落在文字上 —— 一个染色的图标会把整格变成警报。
 */
function BillingExpiry({ billing }: { billing: PublicBilling }) {
  const { t } = useI18n();
  const label = billing.days === null ? null : expiryLabel(billing.days);
  const expired = billing.days !== null && billing.days < 0;

  return (
    <span
      className="inline-flex min-w-0 items-baseline gap-x-2 text-xs"
      title={billing.paidUntil ?? undefined}
    >
      <CalendarClockIcon
        className="size-3 shrink-0 self-center text-muted-foreground"
        aria-hidden="true"
      />
      <span className="sr-only">{t("publicStatus.server.expiry")}</span>
      <span
        className={cn(
          "truncate",
          expired ? "text-warning" : "text-muted-foreground",
        )}
      >
        {label
          ? t(label.key, label.values)
          : t("publicStatus.server.notSet")}
      </span>
    </span>
  );
}

/**
 * 价格与周期：`¥268.00 / 月`、`¥268.00 / 3 个月`；币种符号由 `formatPrice`
 * 决定，这里只拼周期。
 *
 * 周期后缀在数量为 1 时省略数字（`/ 月`），与独立文案 `1 个月` 并存；
 * 价格 / 周期各自缺失时只把那半边写成「未配置」，整行仍然占位；
 * 两项都缺失时只写一个「未配置」，不重复两次。
 */
function BillingPrice({
  billing,
  cycle,
}: {
  billing: PublicBilling;
  cycle: PublicBillingCycle | null;
}) {
  const { t } = useI18n();
  const notSet = t("publicStatus.server.notSet");
  // 有价格时用价格后缀（count=1 省略数字）；没有价格时用完整周期文案
  // （`1 个月` / `3 个月`），否则「未配置 / 月」读不出周期长短。
  const suffix =
    cycle === null ? null : t(cycle.suffixKey, cycle.suffixValues);
  const label = cycle === null ? null : t(cycle.labelKey, cycle.labelValues);
  const text =
    billing.price !== null && suffix !== null
      ? `${billing.price} / ${suffix}`
      : billing.price !== null
        ? `${billing.price} / ${notSet}`
        : label !== null
          ? `${notSet} / ${label}`
          : notSet;

  return (
    <span className="inline-flex min-w-0 items-baseline gap-x-2 text-xs" title={text}>
      <CoinsIcon
        className="size-3 shrink-0 self-center text-muted-foreground"
        aria-hidden="true"
      />
      <span className="sr-only">{t("publicStatus.server.price")}</span>
      <span className="tnum min-w-0 truncate text-muted-foreground">{text}</span>
    </span>
  );
}

/**
 * 管理员关闭「公开到期与价格」时的第三列。
 *
 * 不重复写两行「未公开」：只占一行，用眼睛被划掉的图标说明这是主动隐藏，
 * 与「未配置」（确实没填）区分开。颜色仍走 muted，不把隐私设置画成告警。
 */
function BillingHidden() {
  const { t } = useI18n();
  return (
    <span className="inline-flex min-w-0 items-baseline gap-x-2 text-xs">
      <EyeOffIcon
        className="size-3 shrink-0 self-center text-muted-foreground"
        aria-hidden="true"
      />
      <span className="sr-only">{t("publicStatus.server.billingGroup")}</span>
      <span className="truncate text-muted-foreground">
        {t("publicStatus.server.notPublic")}
      </span>
    </span>
  );
}

/**
 * 卡片里的两行实时速率。
 *
 * 只有这个小块订阅 `useServerRate`：WebSocket 每秒推进时，卡片标题、状态、
 * CPU / 内存 / 硬盘 / 可用率与点阵都不重渲染，DOM 变更只落在两行速率数字上。
 * 两个方向共用一次订阅，避免一张卡挂两个 store listener。
 */
function TrafficRates({ server }: { server: PublicStatusServer }) {
  countRender("TrafficRates");
  const { t } = useI18n();
  const rateHint = t("publicStatus.server.rateHint");
  const realtime = useServerRate(server.id);
  // 离线 / removed / 断线都走同一条回退：实时有该方向就用实时，否则 HTTP。
  const resolved = resolveServerRate(server, realtime);
  const rxRate = formatRate(resolved.rx_bps);
  const txRate = formatRate(resolved.tx_bps);

  return (
    <div
      data-slot="traffic-rates"
      className="flex min-w-0 flex-col gap-y-1.5"
    >
      <TrafficCell
        icon={ArrowDownIcon}
        label={t("publicStatus.server.trafficRx")}
        value={rxRate}
        hint={rateHint}
        kind="rate"
        direction="rx"
      />
      <TrafficCell
        icon={ArrowUpIcon}
        label={t("publicStatus.server.trafficTx")}
        value={txRate}
        hint={rateHint}
        kind="rate"
        direction="tx"
      />
    </div>
  );
}

/**
 * 实时速率、累计流量与到期/价格（`↓ 速率 ↓ 累计 / ↑ 速率 ↑ 累计 / 到期 · 价格`）。
 *
 * 数据来源见 `docs/TELEMETRY.md`：速率是两次心跳的累计字节差 / 时间差；
 * 累计值是 Agent 自开机以来的非 lo 网卡计数（主机重启会归零）。
 * 没有数据一律显示 `—`，绝不用 0 冒充。
 *
 * 离线时速率不显示：`servers.net_rx_bps` 是掉线前最后一次算出的值，
 * 写在「离线」卡片上会被读成实时读数。累计值仍保留（它是历史计数）。
 *
 * 版式照参考卡片读下去是三列：速率、累计流量、到期与价格。md 以上三列并排，
 * 第三列略宽（`¥1,111.00 / 年` 是最长的内容）；`<md` 收敛成两列，到期与价格
 * 整组换到第三行并横跨两列，390 下不会把前两列挤扁。
 * 第三列**永远存在**：账期四项缺哪项就显示「未配置」，管理员关闭「公开
 * 到期与价格」时显示「未公开」，都不整组消失 —— 否则网格会从三列塌成
 * 两列，和上方标题、右侧内容都错位。
 */
function TrafficFooter({ server }: { server: PublicStatusServer }) {
  const { t } = useI18n();
  const totalHint = t("publicStatus.server.trafficTotalHint");
  const rxTotal = formatTrafficTotal(server.net_rx_bytes);
  const txTotal = formatTrafficTotal(server.net_tx_bytes);
  const billing = publicBilling(server);
  const cycle = billingCycleText(server);
  const hiddenBilling = billingHidden(server);

  const rxLabel = t("publicStatus.server.trafficRx");
  const txLabel = t("publicStatus.server.trafficTx");
  const totalLabel = t("publicStatus.server.trafficTotal");

  return (
    <div className="mt-4 border-t border-border pt-2.5">
      <div
        role="group"
        aria-label={t("publicStatus.server.trafficGroup")}
        className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.35fr)] md:gap-y-2"
      >
        <TrafficRates server={server} />

        <div
          data-slot="traffic-totals"
          className="flex min-w-0 flex-col gap-y-1.5"
        >
          <TrafficCell
            icon={ArrowDownToLineIcon}
            label={`${rxLabel} ${totalLabel}`}
            value={rxTotal}
            hint={totalHint}
            muted
            kind="total"
            direction="rx"
          />
          <TrafficCell
            icon={ArrowUpToLineIcon}
            label={`${txLabel} ${totalLabel}`}
            value={txTotal}
            hint={totalHint}
            muted
            kind="total"
            direction="tx"
          />
        </div>

        <div
          className="col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 md:col-span-1 md:flex-col md:items-start md:gap-y-1.5"
          role="group"
          aria-label={t("publicStatus.server.billingGroup")}
        >
          {hiddenBilling ? (
            <BillingHidden />
          ) : (
            <>
              <BillingExpiry billing={billing} />
              <BillingPrice billing={billing} cycle={cycle} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function ServerCard({ server }: { server: PublicStatusServer }) {
  countRender("ServerCard");
  const { t, locale } = useI18n();
  const state = serverState(server);

  // 在线（含异常）才有可展示的运行时长；离线时 pill 只留状态。
  const uptimeDuration = (() => {
    if (state === "offline") return null;
    const parts = uptimeParts(server.uptime_secs);
    return parts ? t(uptimeLabelKey(parts), parts) : null;
  })();

  const load =
    server.load1 !== null && Number.isFinite(server.load1)
      ? server.load1
      : null;
  // CPU 使用率（0–100）。0 是有效读数；null / 缺失（旧主控）不画条、显示 —，
  // 但副行仍然给 1 分钟负载，免得整格只剩一个破折号。
  const cpu = cpuPercent(server.cpu_percent);
  const cpuFillTone = cpuTone(server.cpu_percent) ?? undefined;
  const loadText = load === null ? null : load.toFixed(2);
  const cpuFoot =
    loadText === null
      ? t("publicStatus.server.notReported")
      : t("publicStatus.server.loadFoot", { value: loadText });
  const memPercent = resourcePercent(server.mem_used, server.mem_total);
  const diskPercent = resourcePercent(server.disk_used, server.disk_total);
  const memPair = formatBytePair(server.mem_used, server.mem_total);
  const diskPair = formatBytePair(server.disk_used, server.disk_total);
  const uptime24h = availabilityPercent(server.uptime_24h);
  const uptime24hLabel = availabilityPercentText(server.uptime_24h);
  // 国旗三态：合法代码 → emoji；未设置 / 非法 → 地球图标（保持标题行对齐，
  // 也不猜测国家）。国家名用 Intl.DisplayNames 本地化，失败回落代码。
  const normalizedCountry = normalizeCountryCode(server.country_code);
  const flag = countryCodeToFlag(server.country_code);
  const countryTitle = normalizedCountry
    ? t("publicStatus.server.countryTitle", {
        name:
          countryDisplayName(normalizedCountry, locale) ?? normalizedCountry,
        code: normalizedCountry,
      })
    : t("publicStatus.server.countryUnset");
  // 发行版 · 虚拟化 · 架构；缺哪项跳哪项，全缺返回 null（整行不渲染）。
  const spec = serverSpecLine(server);
  // 副行有发行版文本时才画角标；只剩虚拟化 / 架构时不硬塞一个无主图标。
  const hasOsLine = serverOsLine(server) !== null;

  return (
    <Link
      to={`/status/${encodeURIComponent(server.id)}`}
      data-slot="status-server-card"
      data-server-id={server.id}
      aria-label={t("publicStatus.detail.open", { name: server.name })}
      className="group block h-full min-w-0 rounded-xl focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:outline-none"
    >
      <Card
        className={cn(
          "h-full min-w-0 gap-0 rounded-xl p-4 transition-[box-shadow,background-color] duration-150 [--card-spacing:--spacing(4)] group-hover:ring-1 group-hover:ring-primary/40 group-hover:shadow-card-hover dark:group-hover:ring-primary/70 dark:group-hover:shadow-sm",
          state !== "online" && "bg-muted/40",
        )}
      >
      {/* 标题行：名称在左，状态 pill 在右。名称让位、pill 不换行，
          长主机名在省略号处截断，而不是把状态挤出卡片。 */}
      <div className="flex min-w-0 items-center gap-2">
        <h3 className="truncate text-sm leading-tight font-medium" title={server.name}>
          {server.name}
        </h3>
        {/* 国旗永远占位：合法代码显示 emoji，否则显示中性地球。
            旗帜是装饰性的，国家名与代码在 title / aria-label 里。 */}
        <span
          role="img"
          aria-label={countryTitle}
          title={countryTitle}
          className="shrink-0"
        >
          {flag ? (
            <span
              aria-hidden="true"
              className="text-sm leading-none select-none"
            >
              {flag}
            </span>
          ) : (
            <GlobeIcon
              aria-hidden="true"
              className="icon-sm text-muted-foreground"
            />
          )}
        </span>
        <StatusChip state={state} uptime={uptimeDuration} className="ml-auto" />
        {/* 可进入的极轻提示：图标常驻、不抢状态 pill；悬停时略提亮。 */}
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-muted-foreground"
        />
      </div>

      {/* 副行：OS 角标 + 发行版 版本 · 虚拟化 · 架构（缺失项跳过）。
          延迟不再出现在卡片上；详情页仍保留实时延迟。文本用 truncate
          优先让位，角标固定 14px，不把整行顶成两行。 */}
      {spec ? (
        <p
          data-slot="server-spec"
          className="mt-1 flex min-w-0 items-baseline gap-x-1 text-xs text-muted-foreground"
          title={spec}
        >
          {hasOsLine ? (
            <OsLogo
              osName={server.os_name}
              osVersion={server.os_version}
            />
          ) : null}
          <span data-slot="server-spec-text" className="min-w-0 truncate">
            {spec}
          </span>
        </p>
      ) : null}

      {/* 2×2 指标，顺序照参考卡：CPU / 内存，硬盘 / 24h 可用率。
          CPU 有 0–100 的真实百分比（`cpu_percent`），画进度条，副行给 1 分钟
          负载；内存与硬盘有真实总量，画百分比条；可用率用图例的色阶。
          CPU 未知（旧主控 / 本轮没采到）时不画条、数值写 —，副行仍给负载。 */}
      <div className="mt-5 grid grid-cols-2 gap-x-4 gap-y-4">
        <div
          data-slot="server-cpu-meter"
          data-cpu-percent={cpu ?? undefined}
          data-cpu-tone={cpuFillTone ?? undefined}
          className="min-w-0"
        >
          {cpu === null ? (
            <Meter
              label={t("publicStatus.server.cpu")}
              value="—"
              muted
              foot={cpuFoot}
              emptyLabel={t("publicStatus.server.notReported")}
            />
          ) : (
            <Meter
              label={t("publicStatus.server.cpu")}
              percent={cpu}
              // 契约是 0–100，展示取整；条仍按原始比例（0.5% 也能有点宽度）。
              percentLabel={`${Math.round(cpu)}`}
              fillTone={cpuFillTone}
              foot={cpuFoot}
              emptyLabel={t("publicStatus.server.notReported")}
            />
          )}
        </div>
        <Meter
          label={t("publicStatus.server.memory")}
          percent={memPercent}
          foot={memPair ?? t("publicStatus.server.notReported")}
          footTitle={memPair ?? undefined}
          emptyLabel={t("publicStatus.server.notReported")}
        />
        <Meter
          label={t("publicStatus.server.disk")}
          percent={diskPercent}
          foot={diskPair ?? t("publicStatus.server.notReported")}
          footTitle={diskPair ?? undefined}
          emptyLabel={t("publicStatus.server.notReported")}
        />
        <Meter
          label={t("publicStatus.server.availability24h")}
          percent={uptime24h}
          percentLabel={uptime24hLabel}
          tone={availabilityTone(server.uptime_24h)}
          foot={t("publicStatus.server.availability24hHint")}
          footTitle={
            uptime24h === null
              ? t("publicStatus.server.noSample")
              : undefined
          }
          emptyLabel={t("publicStatus.server.noSample")}
        />
      </div>

      {/* 实时速率紧跟四个指标。它和点阵之间用卡片里同一条 border-t 分开，
          不引入新的边框样式。 */}
      <TrafficFooter server={server} />

      {/* 点阵是卡片最后一块：先分隔线，再点阵；7 天可用率跟着点阵走，
          单独一行，不和点阵并排。 */}
      <div className="mt-3 border-t border-border" aria-hidden="true" />
      <div className="mt-auto pt-3">
        <AvailabilityStrip server={server} />
        <div
          data-slot="availability-summary"
          className="mt-2 flex items-baseline justify-between gap-2 text-xs text-muted-foreground"
        >
          <span>{t("publicStatus.server.availability7d")}</span>
          <AvailabilityValue ratio={server.uptime_7d} />
        </div>
      </div>
      </Card>
    </Link>
  );
}
