import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ActivityIcon,
  LayoutDashboardIcon,
  MoonIcon,
  SunIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { PAGE_CONTAINER } from "@/components/status/StatusSkeleton";
import { useI18n } from "@/i18n";
import type { PublicStatus } from "@/lib/api";
import { isStatusStale } from "@/lib/publicStatus";
import { formatClockTime } from "@/lib/time";
import { useTheme } from "@/lib/useTheme";
import { cn } from "@/lib/utils";

/**
 * 探针公开页共用的页头：品牌、实时状态点、进入后台、主题切换。
 *
 * `/status` 与 `/status/:id` 必须完全同高、同宽、同结构：从列表进入详情时
 * 页头不能跳一下；详情页的「返回列表」放在内容区的服务器头部，不挤占这里。
 */

/** 页头右侧的实时状态点：数据新鲜是主色，过期转 muted，断线仍用警告色。 */
function LiveStatus({
  data,
  isError,
  disabled,
  notFound,
}: {
  data: Pick<PublicStatus, "panel_name" | "generated_at"> | undefined;
  isError: boolean;
  /** 404：公开页被关闭。这是管理员的设置，不是故障，不能画成告警。 */
  disabled: boolean;
  /** 404：详情页的服务器不存在 / 被隐藏，不是网络中断。 */
  notFound?: boolean;
}) {
  const { t } = useI18n();
  // 每 15 秒刷新一次“现在”，让「数据是否已经过期」自己会变；
  // 不在 render 里直接读 Date.now()，组件保持纯函数。
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const id = window.setInterval(tick, 15_000);
    return () => window.clearInterval(id);
  }, []);

  const time = data ? formatClockTime(data.generated_at) : null;
  // 2 分钟没有新数据就不再算“实时”，点与文字一起转 muted；轮询失败则是另一回事，
  // 仍然用警告色把「连接断了」和「数据旧了」分开。关闭态保持中性。
  const stale = data !== undefined && isStatusStale(now, data.generated_at);
  const warn = isError && !disabled && !notFound;
  const calm = data !== undefined && !warn && !disabled && !stale;
  const label = notFound
    ? t("publicStatus.header.notFound")
    : disabled
      ? t("publicStatus.header.disabled")
      : isError
        ? t("publicStatus.header.disconnected")
        : time
          ? t("publicStatus.updatedAt", { time })
          : t("publicStatus.header.connecting");

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap",
        warn ? "text-warning" : "text-muted-foreground",
      )}
      title={
        disabled || warn || stale
          ? label
          : // 手机上文字收进 sr-only，圆点的 title 必须同时给出「更新于」，
            // 否则 390 宽度下访客只能看到状态色、看不到数据时间。
            `${label} · ${t("publicStatus.autoRefreshHint")}`
      }
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          warn
            ? "bg-warning"
            : stale || disabled
              ? "bg-muted-foreground"
              : "bg-success dark:bg-primary",
          calm && "status-breathe",
        )}
      />
      {/* 手机上页头放不下整句，圆点才是承载状态的部分；文字留在无障碍树里。 */}
      <span className="max-sm:sr-only">{label}</span>
    </span>
  );
}

export function StatusHeader({
  data,
  isError,
  disabled,
  notFound = false,
}: {
  data: Pick<PublicStatus, "panel_name" | "generated_at"> | undefined;
  isError: boolean;
  disabled: boolean;
  notFound?: boolean;
}) {
  const { t } = useI18n();
  const { resolvedTheme, setTheme } = useTheme();
  const panelName =
    data?.panel_name?.trim() || t("publicStatus.headingFallback");
  const dark = resolvedTheme === "dark";
  const themeLabel = t("publicStatus.header.themeToggle");
  const headerRef = useRef<HTMLElement>(null);
  /**
   * 滚动后才给的落影。页头在页面顶部时下面就是 hero 起点，多一条阴影只会
   * 让「页头和卡片」之间多一层脏边；只有内容真的从下面经过时才需要它把
   * 页头从内容里「提」出来。滚回顶部立即撤掉。
   */
  const [scrolled, setScrolled] = useState(false);

  /**
   * 把页头的实测高度写进 `--status-header-height`，供 `index.css` 的
   * `html { scroll-padding-top }` 使用：锚点 / `scrollIntoView` 跳转时
   * 内容顶端停在页头下方，不会被 sticky 页头盖住。
   *
   * 实测而不是写死 64px：字体缩放、双语（英文更长的按钮）或以后页头内容
   * 变化时，补偿高度跟着页头走。卸载时移除变量，后台页面（滚动容器是
   * `#main-content`）不受影响。
   */
  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const root = document.documentElement;
    const sync = () => {
      root.style.setProperty(
        "--status-header-height",
        `${header.getBoundingClientRect().height}px`,
      );
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(header);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--status-header-height");
    };
  }, []);

  useEffect(() => {
    const sync = () => setScrolled(window.scrollY > 2);
    sync();
    window.addEventListener("scroll", sync, { passive: true });
    return () => window.removeEventListener("scroll", sync);
  }, []);

  return (
    <header
      ref={headerRef}
      // 背景用不透明 `--card` 实色：card/background 的混色会让滚动的 hero
      // 和页头融成一片，看起来像页头被蒙了一层。底部 1px 分隔线保留，
      // 阴影只由滚动状态决定（见 index.css）。
      //
      // z-30 而不是 z-10 才是「内容透出来」的直接修复：hero 卡片自己就是
      // `relative z-10`，与页头同层时后渲染的内容会画在页头上面（滚到 hero
      // 中部时 KPI / 图表直接盖住页头）。30 高于内容卡片与表格 sticky 列
      // （z-20），低于弹层 / tooltip（z-50）。
      data-status-header
      data-scrolled={scrolled ? "true" : "false"}
      className="sticky top-0 z-30 border-b border-border bg-card"
    >
      <div className={cn(PAGE_CONTAINER, "flex items-center gap-2 py-3 sm:gap-3")}>
        {/* 品牌区：logo 与两行文字等高，文字块靠行高撑满，两行之间只留 2px。 */}
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary text-primary-foreground">
            <ActivityIcon className="icon-lg" aria-hidden="true" />
          </span>
          <div className="flex min-w-0 flex-col">
            <h1 className="truncate text-base leading-tight font-semibold tracking-tight">
              {panelName}
            </h1>
            <p className="mt-0.5 truncate text-xs leading-tight text-muted-foreground">
              {t("publicStatus.tagline")}
            </p>
          </div>
        </div>

        <div className="flex-1" />

        {/* 顺序按参考实现：更新时间在最左，然后「进入后台」，主题切换最右。
            页面每 20 秒自己刷新（页签隐藏时暂停，切回立即补拉），页头不放刷新按钮。 */}
        <LiveStatus
          data={data}
          isError={isError}
          disabled={disabled}
          notFound={notFound}
        />

        <Button variant="ghost" asChild>
          <Link to="/login">
            <LayoutDashboardIcon className="icon-md" aria-hidden="true" />
            {t("publicStatus.header.admin")}
          </Link>
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={() => setTheme(dark ? "light" : "dark")}
          title={themeLabel}
          aria-label={themeLabel}
        >
          {dark ? (
            <SunIcon className="icon-md" aria-hidden="true" />
          ) : (
            <MoonIcon className="icon-md" aria-hidden="true" />
          )}
        </Button>
      </div>
    </header>
  );
}
