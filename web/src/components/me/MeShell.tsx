import { Suspense, useEffect, useRef, type ReactNode } from "react";
import { Link, Outlet, useLocation } from "react-router-dom";
import { ListError, ScrollFade } from "@/components/common";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { SlidingIndicator } from "@/components/ui/sliding-indicator";
import { MeBottomNav } from "@/components/me/MeBottomNav";
import { AnnouncementBanner } from "@/components/me/AnnouncementBanner";
import { ContactAdminText } from "@/components/me/ContactAdminLink";
import { StatusAlerts } from "@/components/me/MeStatus";
import { meErrorText } from "@/lib/meError";
import { ME_BOTTOM_NAV_PADDING_CLASS } from "@/lib/meBottomNav";
import { ME_NODES_PAGE_SIZE } from "@/lib/meNodes";
import { activeSection, meSections } from "@/lib/meSections";
import { isSecretDecryptError } from "@/lib/settingsSecrets";
import type { MeShellContext } from "@/lib/meShell";
import { useMeSummary } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

function MeTabs() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const active = activeSection(pathname);
  const navRef = useRef<HTMLElement>(null);
  const activeRef = useRef<HTMLAnchorElement>(null);

  /*
   * 窄屏 + 英文标签会横向溢出：只把当前项滚进可视区，不带动整页滚动。
   * 与 TabsList 的处理一致，避免「收藏 /me/packages 后看不到当前标签」。
   * 滚动容器是 `ScrollFade`（两侧渐隐，提示还有内容），nav 的父元素就是它。
   */
  useEffect(() => {
    const current = activeRef.current;
    const scroller = navRef.current?.parentElement;
    if (!current || !scroller) return;
    if (scroller.scrollWidth <= scroller.clientWidth + 1) return;
    const navRect = scroller.getBoundingClientRect();
    const currentRect = current.getBoundingClientRect();
    if (currentRect.left < navRect.left || currentRect.right > navRect.right) {
      current.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
  }, [pathname]);

  return (
    /*
     * 390 交给固定底部导航：顶部标签在 <md 整条隐藏，避免同一页出现两条
     * 高亮同一条目的导航（双高亮）。`md:` 起（≥768px）底部导航消失、
     * 这条标签接管，断点是同一个 768。滚动定位逻辑仍挂在 nav 上，
     * 只是隐藏时它量不到宽度，会直接跳过。
     */
    <ScrollFade className="max-md:hidden">
      <nav
        ref={navRef}
        data-slot="me-tabs"
        aria-label={t("me.tabs.ariaLabel")}
        className="relative flex w-max min-w-full items-center gap-1 border-b border-border"
      >
        {/*
          下划线由 SlidingIndicator 统一画：切换标签时只有一条 2px 线滑动，
          链接本身不再各自画 border。管理端 Tabs 也用同一个组件。
        */}
        <SlidingIndicator
          containerRef={navRef}
          activeSelector='a[aria-current="page"]'
          placement="underline"
          className="rounded-none bg-primary"
        />
        {meSections().map((section) => {
          const isActive = active?.id === section.id;
          return (
            <Link
              key={section.id}
              ref={isActive ? activeRef : undefined}
              to={section.path}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                // 390 触控：40px 高（py-2.5 + 14px 行高），键盘焦点环可见。
                "relative flex min-h-10 shrink-0 items-center whitespace-nowrap px-3 py-2.5 text-sm transition-colors duration-150",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                isActive
                  ? "font-medium text-primary"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {t(section.labelKey)}
            </Link>
          );
        })}
      </nav>
    </ScrollFade>
  );
}

/** 分页 chunk 加载态：只替换内容区，顶部标签保持可点。 */
function MeSectionSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-40 w-full rounded-xl" />
      <Skeleton className="h-64 w-full rounded-xl" />
    </div>
  );
}

/** 首次进入 `/me` 且 summary 未返回时的骨架：与最终结构等高，避免 CLS。 */
function MeSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-9 w-full rounded-none" />
      <Skeleton className="h-52 w-full rounded-xl" />
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-64 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    </div>
  );
}

function MeError({
  title,
  message,
  retrying,
  onRetry,
}: {
  title: string;
  message: ReactNode;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <Card>
      <CardContent>
        <ListError
          title={title}
          message={message}
          retrying={retrying}
          onRetry={onRetry}
        />
      </CardContent>
    </Card>
  );
}

/**
 * 四个分页共用的用户端外壳：告警、顶部标签与独立路由容器。
 *
 * 作为 `/me` 的布局路由使用，内容通过 `<Outlet>` 渲染；summary 只在这里
 * 请求一次，分页用 `useMeShellSummary()` 取同一份数据，切标签不重复加载。
 *
 * 页头不再重复「头像 + 用户名 + 状态」：账号菜单已经有头像与用户名，
 * 套餐状态也已由套餐卡呈现。这里只保留 `sr-only` 的当前标签名。
 */
export default function MeShell() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const section = activeSection(pathname);
  /*
   * 订阅页把每个节点渲染成磁贴，节点多时是全站最重的列表：这一节只取
   * 第一页（100 个），由页面底部的「加载更多」按 offset 追加。其它分页
   * 仍走不传参数的旧契约（完整数组），选节点下拉 / 概览计数不受影响。
   */
  const summary = useMeSummary(
    section?.id === "subscription"
      ? { nodesLimit: ME_NODES_PAGE_SIZE }
      : undefined,
  );
  // `sr-only` 的 h1 用当前标签名：页头视觉上不再有标题，
  // 读屏用户仍能从每页唯一的顶级标题知道自己在哪一节。
  const heading = t(section?.labelKey ?? "me.tabs.overview");

  /*
   * 三条分支（加载 / 错误 / 正常）都要挂同一条底部导航：切页失败时导航
   * 仍然可用，不能让 390 用户卡在错误页里。`body` 只负责内容本身。
   */
  let body: ReactNode = null;

  if (summary.isPending) {
    // 加载态也保留页面唯一的 h1：标签名不依赖 summary 是否已返回。
    body = (
      <>
        <h1 className="sr-only">{heading}</h1>
        <MeSkeleton />
      </>
    );
  } else if (summary.isError) {
    // 503 的秘密故障不是网络问题：给出「谁能修、代价是什么」的可读提示，
    // 而不是让用户对着通用错误文案反复重试。
    const secretBroken = isSecretDecryptError(summary.error);
    body = (
      <>
        <h1 className="sr-only">{heading}</h1>
        <MeError
          title={secretBroken ? t("me.secretError.title") : t("me.loadFailed")}
          message={
            secretBroken ? (
              <ContactAdminText text={t("me.secretError.description")} />
            ) : (
              meErrorText(summary.error, t("me.loadError"))
            )
          }
          retrying={summary.isFetching}
          onRetry={() => void summary.refetch()}
        />
      </>
    );
  } else if (summary.data) {
    const data = summary.data;
    body = (
      <div className="animate-in fade-in-0 slide-in-from-bottom-1 duration-150">
        <h1 className="sr-only">{heading}</h1>

        {/*
          h1 放在间距容器外：`sr-only` 的 h1 虽然不占位，仍会触发 space-y
          sibling 规则，给标签多加 24px 上边距。内容区内边距已经是 24px，
          这一层从标签开始，页面顶部到标签的视觉间距保持 24px。
        */}
        <div className="space-y-6">
          {/* 公告在普通文档流里，位于内容最上方；不会覆盖下面的标签栏。 */}
          <AnnouncementBanner />

          <StatusAlerts
            summary={data}
            // 概览有自己的续费提醒（套餐卡上方），不再重复同一条状态。
            suppressPackageStatus={section?.id === "overview"}
          />

          <MeTabs />

          <Suspense fallback={<MeSectionSkeleton />}>
            <Outlet context={{ summary: data } satisfies MeShellContext} />
          </Suspense>
        </div>
      </div>
    );
  }

  return (
    <>
      {/*
        导航放在内容之前：它是 `fixed` 的，视觉上仍在底部，但键盘用户从页头
        按 Tab 先到导航（不必先穿过整页内容），读屏的 landmark 顺序也更自然。
        内容区底部留白给固定导航让位：`main` 只有 24px 内边距，390 下导航条
        贴底 56px（+ 安全区），不留这一层就会盖住最后一张卡。桌面端
        `md:pb-0` 归零，1440 的布局与之前完全一致。
      */}
      <MeBottomNav />
      <div data-slot="me-bottom-inset" className={ME_BOTTOM_NAV_PADDING_CLASS}>
        {body}
      </div>
    </>
  );
}
