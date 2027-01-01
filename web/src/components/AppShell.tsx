import { Suspense, useRef, useState } from "react";
import {
  Link,
  NavLink,
  Outlet,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import type { LucideIcon } from "lucide-react";
import {
  CheckIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LanguagesIcon,
  LayoutDashboardIcon,
  LogOutIcon,
  MenuIcon,
  MonitorIcon,
  MoonIcon,
  PackageIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  ReceiptTextIcon,
  RefreshCwIcon,
  RouteIcon,
  ScrollTextIcon,
  ServerIcon,
  SettingsIcon,
  ShoppingBagIcon,
  SunIcon,
  SunMoonIcon,
  TerminalIcon,
  UserRoundIcon,
  UsersIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { PageSkeleton } from "@/components/common";
import { ApplyPendingProvider } from "@/components/servers/ApplyPendingWatcher";
import { ChangePasswordDialog } from "@/components/settings/ChangePasswordDialog";
import { VersionUpdate } from "@/components/updates/VersionUpdate";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { SlidingIndicator } from "@/components/ui/sliding-indicator";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDocumentTitle, useI18n } from "@/i18n";
import type { SessionUser } from "@/lib/api";
import { resolveLogsTab } from "@/lib/logsTabs";
import { ManualRefreshGate } from "@/lib/manualRefresh";
import { ME_BOTTOM_NAV_SCROLL_PADDING_CLASS } from "@/lib/meBottomNav";
import { activeSection, sectionTitleKey } from "@/lib/meSections";
import {
  DEFAULT_SETTINGS_TAB,
  resolveSettingsTab,
} from "@/lib/settingsTabs";
import { cn } from "@/lib/utils";
import {
  isKnownConsolePath,
  isMePath,
  parseSidebarPreference,
  resolveSidebarCollapsed,
  SIDEBAR_STORAGE_KEY,
} from "@/lib/shellLayout";
import { useTheme } from "@/lib/useTheme";
import type { ThemeMode } from "@/lib/theme";
import { adminTodoOrderCount, pendingOrderBadge } from "@/lib/navBadge";
import {
  useLogout,
  useOrders,
  usePanelName,
  useServerVersion,
} from "@/lib/queries";

type NavItem = {
  to: string;
  /** 词典键；具体文案在渲染时由 `t()` 取，切换语言即生效。 */
  labelKey: string;
  icon: LucideIcon;
  end?: boolean;
  sub?: boolean;
  /** 多入口页面（例如 /servers/:id/nodes）需要自定义点亮规则。 */
  activeWhen?: (pathname: string) => boolean;
};

type NavGroup = {
  titleKey: string;
  items: NavItem[];
};

const consoleNav: NavItem[] = [
  { to: "/", labelKey: "nav.overview", icon: LayoutDashboardIcon, end: true },
  {
    to: "/servers",
    labelKey: "nav.servers",
    icon: ServerIcon,
    // 出站与路由 / 端口转发挂在服务器下，面包屑仍归到「服务器」。
    activeWhen: (pathname) =>
      pathname === "/servers" ||
      /^\/servers\/[^/]+\/(?:nodes|outbounds|forwards)(?:\/|$)/.test(pathname),
  },
];

/** 账号与套餐：都围绕「谁在用、买了什么」，单独一组。 */
const accountNav: NavItem[] = [
  { to: "/users", labelKey: "nav.users", icon: UsersIcon },
  { to: "/packages", labelKey: "nav.packages", icon: PackageIcon },
  // 商店订单与套餐同属「谁买了什么」：放在账号组里、紧挨着套餐。
  { to: "/orders", labelKey: "nav.orders", icon: ReceiptTextIcon },
];

/**
 * 转发链与链模板：都是「流量怎么走」，单独一组。
 * 「转发用量」已并入概览 → 链路时延的第三个子页，这里不再单列入口。
 */
const forwardingNav: NavItem[] = [
  { to: "/chains", labelKey: "nav.chains", icon: WorkflowIcon },
  {
    to: "/chain-templates",
    labelKey: "nav.chainTemplates",
    icon: RouteIcon,
    // `/chains` 是 `/chain-templates` 的前缀，这里按完整路径点亮。
    activeWhen: (pathname) =>
      pathname === "/chain-templates" ||
      pathname.startsWith("/chain-templates/"),
  },
];

const systemNav: NavItem[] = [
  { to: "/logs", labelKey: "nav.logs", icon: ScrollTextIcon },
  { to: "/settings", labelKey: "nav.settings", icon: SettingsIcon },
];

/**
 * 普通用户侧栏「自助」组：账号数据在「我的」，加购在「商店」。
 * 商店是顶层路由，不挂在 `/me` 标签下；管理端侧栏不加入口，但路由保留。
 */
const userNav: NavItem[] = [
  {
    to: "/me",
    labelKey: "nav.me",
    icon: UserRoundIcon,
    end: true,
    activeWhen: (pathname) => pathname === "/me" || pathname.startsWith("/me/"),
  },
  {
    to: "/store",
    labelKey: "nav.store",
    icon: ShoppingBagIcon,
    activeWhen: (pathname) =>
      pathname === "/store" || pathname.startsWith("/store/"),
  },
];

const adminNavGroups: NavGroup[] = [
  { titleKey: "nav.groups.console", items: consoleNav },
  { titleKey: "nav.groups.account", items: accountNav },
  { titleKey: "nav.groups.forwarding", items: forwardingNav },
  { titleKey: "nav.groups.system", items: systemNav },
];

const userNavGroups: NavGroup[] = [
  { titleKey: "nav.groups.selfService", items: userNav },
];

function isItemActive(item: NavItem, pathname: string): boolean {
  if (item.activeWhen) return item.activeWhen(pathname);
  return item.to === "/" ? pathname === "/" : pathname.startsWith(item.to);
}

/** 内容区 chunk 加载态：与 `RouteFallback` 共用同一个页面级骨架。 */
function PageLoading() {
  const { t } = useI18n();
  return <PageSkeleton label={t("app.loadingPage")} />;
}

function NavEntry({
  item,
  pathname,
  collapsed,
  badgeCount = 0,
  onNavigate,
}: {
  item: NavItem;
  pathname: string;
  collapsed: boolean;
  /** 侧栏计数；0 不渲染角标，也不占用文字宽度。 */
  badgeCount?: number;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const Icon = item.icon;
  const active = isItemActive(item, pathname);
  const label = t(item.labelKey);
  const badge = pendingOrderBadge(badgeCount);
  // 角标是装饰性的，数量必须进链接的可读名称；折叠态本来就要靠 aria-label。
  const badgeLabel =
    badge === null ? null : t("nav.pendingOrdersAria", { n: badgeCount });
  const accessibleLabel = badgeLabel ?? (collapsed ? label : undefined);

  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      // 折叠后只剩图标：显式 aria-label + title，读屏与鼠标悬停都能拿到名称。
      aria-label={accessibleLabel}
      title={accessibleLabel}
      className={cn(
        "relative flex h-8 items-center gap-2 rounded-md px-2.5 text-[13px] transition-colors duration-150",
        item.sub && "ml-3 h-7 pl-2 text-xs",
        collapsed && "justify-center px-0",
        collapsed && item.sub && "ml-0",
        // 选中底色由 nav 里的 SlidingIndicator 画；这里只负责字重与文字色。
        active
          ? "font-medium text-foreground"
          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
      )}
    >
      <Icon className={item.sub ? "icon-sm" : "icon-md"} />
      {collapsed ? <span className="sr-only">{label}</span> : label}
      {badge === null ? null : (
        <span
          data-slot="nav-pending-badge"
          data-count={badgeCount}
          aria-hidden="true"
          className={cn(
            // 11px 是侧栏最小字阶；primary 计数不引入新色相。
            "grid h-4 min-w-4 shrink-0 place-items-center rounded-full bg-primary/10 px-1 text-[11px] leading-none font-medium text-primary tabular-nums",
            collapsed ? "absolute top-0.5 right-0.5" : "ml-auto",
          )}
        >
          {badge}
        </span>
      )}
    </NavLink>
  );
}

function ThemeItem({
  mode,
  current,
  icon: Icon,
  label,
  onSelect,
}: {
  mode: ThemeMode;
  current: ThemeMode;
  icon: LucideIcon;
  label: string;
  onSelect: (mode: ThemeMode) => void;
}) {
  const selected = current === mode;
  return (
    <DropdownMenuItem onSelect={() => onSelect(mode)}>
      <Icon className="icon-sm" />
      <span className="flex-1">{label}</span>
      {selected ? <CheckIcon className="icon-sm text-primary" /> : null}
    </DropdownMenuItem>
  );
}

/**
 * 侧栏内容。桌面端固定展示；移动端放进 Sheet 抽屉，两者共用同一份
 * 导航结构，避免「手机上少一个入口」这种两套菜单漂移。
 */
function SidebarBody({
  collapsed,
  homePath,
  panelName,
  navGroups,
  pathname,
  versionLabel,
  isAdmin,
  pendingOrderCount,
  onNavigate,
}: {
  collapsed: boolean;
  homePath: string;
  panelName: string;
  navGroups: NavGroup[];
  pathname: string;
  versionLabel: string;
  /** 版本更新入口只给管理员；普通用户只看到版本号文本。 */
  isAdmin: boolean;
  /** 「订单」入口的待确认数量；0 = 不渲染角标。 */
  pendingOrderCount: number;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  // 每个 SidebarBody 一个指示器容器：桌面侧栏与移动抽屉各自测量，互不干扰。
  const navListRef = useRef<HTMLDivElement>(null);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Link
        to={homePath}
        onClick={onNavigate}
        aria-label={collapsed ? panelName : undefined}
        className={cn(
          "flex h-14 shrink-0 items-center gap-2.5 border-b border-sidebar-border",
          collapsed ? "justify-center px-0" : "px-4",
        )}
        title={panelName}
      >
        <div className="grid size-6 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground">
          <TerminalIcon className="icon-sm" />
        </div>
        {collapsed ? null : (
          <span className="truncate text-sm font-semibold tracking-wide">
            {panelName}
          </span>
        )}
      </Link>

      <nav
        aria-label={t("app.mainNav")}
        className="flex-1 overflow-y-auto overscroll-y-contain p-3"
      >
        <div ref={navListRef} className="relative">
          {/*
            整棵导航共用一个指示器：跨分组选中（例如「日志」→「概览」）时
            它也沿同一条竖线滑动，而不是每组各闪一下。
          */}
          <SlidingIndicator
            containerRef={navListRef}
            activeSelector='a[aria-current="page"]'
            placement="pill"
            className="rounded-md bg-sidebar-accent"
          />
          {navGroups.map((group, index) => (
            <div key={group.titleKey}>
              {collapsed ? (
                index > 0 ? (
                  <div className="mx-2 my-2 h-px bg-sidebar-border" />
                ) : null
              ) : (
                <p
                  className={cn(
                    "px-2.5 pb-1.5 type-micro font-medium tracking-wider text-muted-foreground",
                    index > 0 && "pt-5",
                  )}
                >
                  {t(group.titleKey)}
                </p>
              )}
              <div className="space-y-0.5">
                {group.items.map((item) => (
                  <NavEntry
                    key={item.to}
                    item={item}
                    pathname={pathname}
                    collapsed={collapsed}
                    badgeCount={item.to === "/orders" ? pendingOrderCount : 0}
                    onNavigate={onNavigate}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </nav>

      <div
        className={cn(
          "border-t border-sidebar-border py-3",
          collapsed ? "text-center" : "px-4",
        )}
      >
        {isAdmin ? (
          <VersionUpdate versionLabel={versionLabel} collapsed={collapsed} />
        ) : (
          <p
            className="font-mono type-micro text-muted-foreground"
            title={`PierWave ${versionLabel}`}
          >
            {collapsed ? versionLabel : `PierWave ${versionLabel}`}
          </p>
        )}
      </div>
    </div>
  );
}

const SIDEBAR_KEY = SIDEBAR_STORAGE_KEY;

/** localStorage 不可用（隐私模式 / 被禁用）时按「没有偏好」处理。 */
function readSidebarPreference() {
  try {
    return parseSidebarPreference(localStorage.getItem(SIDEBAR_KEY));
  } catch {
    return null;
  }
}

function persistSidebarPreference(collapsed: boolean) {
  try {
    localStorage.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "expanded");
  } catch {
    // 无法持久化时仍然本次生效，不阻断导航。
  }
}

export default function AppShell({ user }: { user: SessionUser }) {
  const { t, locale, setLocale } = useI18n();
  const { pathname, search } = useLocation();
  /*
   * 侧栏折叠状态跟着浏览器走，但「默认值」分角色：
   * - 普通用户在 `/me/*` 默认收成图标栏，把宽度留给数据；
   * - 管理员保持原本的展开状态；
   * - 一旦用户手动展开 / 折叠，localStorage 里的选择优先，下次照旧。
   */
  const [collapsed, setCollapsed] = useState(() =>
    resolveSidebarCollapsed({
      role: user.role,
      pathname,
      stored: readSidebarPreference(),
    }),
  );
  function toggleSidebar() {
    setCollapsed((prev) => {
      const next = !prev;
      persistSidebarPreference(next);
      return next;
    });
  }
  const { theme, setTheme } = useTheme();
  const navigate = useNavigate();
  const logout = useLogout();
  const serverVersion = useServerVersion();
  const panelName = usePanelName();
  const queryClient = useQueryClient();
  // 只跟踪「用户手动刷新」：后台轮询 / 切页触发的 refetch 不应把按钮置灰或
  // 转圈，否则用户想手动刷新时点不动。闸门同时防止重复点击并发刷新。
  const refreshGate = useRef(new ManualRefreshGate());
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const isAdmin = user.role === "admin";
  // 「订单」待处理角标：pending（待确认收款）+ paid（已支付未开通）都要提醒。
  // 与订单页默认「全部状态」共用 `["orders", ""]` 缓存，每 60 秒刷新一次；
  // 只查 pending 会让「标记已支付」后该行从角标消失、未开通也没人记得。
  // 普通用户没有订单入口，不请求，避免登录后就打一个 403。
  const todoOrders = useOrders("", {
    enabled: isAdmin,
    refetchInterval: 60_000,
  });
  const pendingOrderCount = adminTodoOrderCount(todoOrders.data);

  const navGroups = isAdmin ? adminNavGroups : userNavGroups;
  const homePath = isAdmin ? "/" : "/me";
  const allNav = navGroups.flatMap((group) => group.items);
  // `/me` 下的四个分页共用「我的」入口；面包屑的第二级显示具体分页。
  // 管理员侧栏不加入口，但 `/me/*` 仍然可访问，不能因此回落到「概览」。
  const meSection = activeSection(pathname);
  // `/store` 是普通用户侧栏入口，但管理员也能直接访问：管理员没有这个
  // 导航项，面包屑与标题仍要显示「商店」而不是回落到「概览」。
  const storePage = pathname === "/store" || pathname.startsWith("/store/");
  const current = meSection
    ? { to: "/me", labelKey: "nav.me", icon: UserRoundIcon }
    : storePage
      ? { to: "/store", labelKey: "nav.store", icon: ShoppingBagIcon }
      : (allNav.find((item) => isItemActive(item, pathname)) ?? allNav[0]);
  // 未知路径由 `*` 路由渲染 404；标题与面包屑不能回落到「概览」。
  const pageLabel = isKnownConsolePath(pathname, user.role)
    ? current
      ? t(current.labelKey)
      : t("app.defaultPage")
    : t("notFound.pageTitle");
  // `/logs` 的 tab 决定面包屑第二级：日志 › 系统事件 / 操作审计。
  const logsTab =
    pathname === "/logs"
      ? resolveLogsTab(new URLSearchParams(search).get("tab"))
      : null;
  // `/settings` 同理：规则模板 / 证书等非默认 tab 也进面包屑。
  const settingsTab =
    pathname === "/settings"
      ? resolveSettingsTab(new URLSearchParams(search).get("tab"))
      : null;
  const pageSubLabel = logsTab
    ? t(`logs.tabs.${logsTab}`)
    : settingsTab && settingsTab !== DEFAULT_SETTINGS_TAB
      ? t(`settings.tabs.${settingsTab}`)
      : meSection && meSection.id !== "overview"
        ? t(sectionTitleKey(meSection.id))
        : null;
  const roleText = user.role === "admin" ? t("roles.admin") : t("roles.user");
  const rawVersion = serverVersion.data?.version?.trim();
  const versionLabel = rawVersion
    ? rawVersion.toLowerCase().startsWith("v")
      ? rawVersion
      : `v${rawVersion}`
    : "v—";

  const titleLabel = pageSubLabel
    ? `${pageLabel} · ${pageSubLabel}`
    : pageLabel;
  useDocumentTitle(`${titleLabel} · ${panelName}`);

  const initial = user.username.slice(0, 1).toUpperCase();

  async function handleLogout() {
    try {
      await logout.mutateAsync();
    } catch {
      // 网络失败时 useLogout 仍会清空本地缓存，照常回登录页。
    }
    navigate("/login", { replace: true });
  }

  async function refreshActiveQueries() {
    if (!refreshGate.current.begin()) return;
    setManualRefreshing(true);
    try {
      await queryClient.refetchQueries({ type: "active" });
    } finally {
      refreshGate.current.end();
      setManualRefreshing(false);
    }
  }

  return (
    /*
     * 整个后台只有「内容区」一个滚动容器，文档本身必须永远不可滚动。
     *
     * `relative` + `overflow-hidden` 不是装饰：shadcn Checkbox 会渲染一个
     * `position: absolute` 的隐藏 input（Radix 的 BubbleInput），而 `main`
     * 是 static 定位。绝对定位元素会以更外层（这里是初始包含块）为包含块，
     * 从而逃出 `main` 的 overflow 裁剪，把文档撑高几十到几百像素。文档一旦
     * 可滚动，触控板 / 滚轮在 `main` 边界继续滚就会滚到文档上：顶栏、侧栏、
     * 内容区一起被推出视口，底部露出 body 底色，松手也不复原。
     * 根容器定位 + 裁剪后，这类逃逸元素被约束在 shell 内，文档高度恒等于视口。
     */
    <ApplyPendingProvider canPollServers={isAdmin}>
    <div className="relative flex h-full overflow-hidden bg-background text-foreground">
      {/* 键盘用户跳过侧栏与分页，直达内容区（`main` 可聚焦但不进 Tab 序列）。 */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-md focus:border focus:border-border focus:bg-popover focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground"
      >
        {t("app.skipToContent")}
      </a>
      <aside
        className={cn(
          // 暗色沿用「侧栏同底、内容抬一档」；亮色反过来用白色 chrome + 冷灰画布。
          "hidden shrink-0 flex-col border-r border-sidebar-border bg-card transition-[width] duration-200 dark:bg-background md:flex",
          collapsed ? "w-14" : "w-60",
        )}
      >
        <SidebarBody
          collapsed={collapsed}
          homePath={homePath}
          panelName={panelName}
          navGroups={navGroups}
          pathname={pathname}
          versionLabel={versionLabel}
          isAdmin={isAdmin}
          pendingOrderCount={pendingOrderCount}
        />
      </aside>

      {/* 移动端导航：与桌面侧栏共用 SidebarBody，点条目后自动收起抽屉。 */}
      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent
          side="left"
          className="w-64 gap-0 bg-card p-0 dark:bg-background"
          showCloseButton={false}
        >
          <SheetTitle className="sr-only">{panelName}</SheetTitle>
          <SidebarBody
            collapsed={false}
            homePath={homePath}
            panelName={panelName}
            navGroups={navGroups}
            pathname={pathname}
            versionLabel={versionLabel}
            isAdmin={isAdmin}
            pendingOrderCount={pendingOrderCount}
            onNavigate={() => setMobileNavOpen(false)}
          />
          {/* 触屏没有 Escape，也不一定知道点遮罩能关：给一个显式关闭按钮。 */}
          <div className="shrink-0 border-t border-sidebar-border p-3">
            <Button
              variant="ghost"
              className="w-full justify-start"
              onClick={() => setMobileNavOpen(false)}
            >
              <XIcon className="icon-md" />
              {t("common.close")}
            </Button>
          </div>
        </SheetContent>
      </Sheet>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background dark:bg-card/40">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-card px-4 sm:px-6 dark:bg-transparent">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setMobileNavOpen(true)}
            aria-label={t("app.openNavigation")}
            title={t("app.openNavigation")}
            className="md:hidden"
          >
            <MenuIcon className="icon-md" />
          </Button>
          {/* 折叠按钮 + 竖线分隔：按钮贴着侧栏，面包屑与导航结构分属两块 */}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={toggleSidebar}
            aria-label={
              collapsed ? t("app.expandSidebar") : t("app.collapseSidebar")
            }
            aria-expanded={!collapsed}
            title={collapsed ? t("app.expandSidebar") : t("app.collapseSidebar")}
            className="hidden md:inline-flex"
          >
            {collapsed ? (
              <PanelLeftOpenIcon className="icon-md" />
            ) : (
              <PanelLeftCloseIcon className="icon-md" />
            )}
          </Button>
          <span
            aria-hidden
            className="hidden h-4 w-px shrink-0 bg-border md:block"
          />

          <nav
            aria-label={t("app.breadcrumb")}
            /*
              640–767 没有侧栏，面包屑放得下；768–1023 侧栏占掉 240px，
              面包屑会被压成「Logs 12px / Operation audit 36px」。这一段改用
              与手机相同的单行当前页标题，1024 起恢复完整面包屑。
            */
            className="hidden min-w-0 items-center gap-1.5 text-sm sm:flex md:hidden lg:flex"
          >
            <Link
              to={homePath}
              className="shrink-0 text-muted-foreground transition-colors duration-150 hover:text-foreground"
            >
              {panelName}
            </Link>
            <ChevronRightIcon className="icon-sm shrink-0 text-muted-foreground" />
            <span
              className="truncate font-medium"
              aria-current={pageSubLabel ? undefined : "page"}
            >
              {pageLabel}
            </span>
            {pageSubLabel ? (
              <>
                <ChevronRightIcon className="icon-sm shrink-0 text-muted-foreground" />
                <span
                  className="truncate text-muted-foreground"
                  aria-current="page"
                >
                  {pageSubLabel}
                </span>
              </>
            ) : null}
          </nav>

          {/* 手机与 768–1023 平板上面包屑折叠成当前页标题，避免挤成截断。 */}
          <span className="min-w-0 truncate text-sm font-medium sm:hidden md:inline lg:hidden">
            {pageSubLabel ?? pageLabel}
          </span>

          {/* 中间留空，把页面动作与账号菜单推到最右侧。 */}
          <div className="flex-1" />

          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => void refreshActiveQueries()}
            disabled={manualRefreshing}
            title={t("common.refresh")}
            aria-label={t("common.refresh")}
          >
            <RefreshCwIcon
              className={cn("icon-md", manualRefreshing && "animate-spin")}
            />
          </Button>

          {/* 公开探针页和后台是两个入口：新标签页打开，后台这边不丢当前页。
              登录态不参与判定 —— /status 自己就是不登录也能看的页面。 */}
          <Button
            asChild
            variant="ghost"
            size="sm"
            title={t("app.statusLinkTitle")}
          >
            <a href="/status" target="_blank" rel="noreferrer">
              <ExternalLinkIcon className="icon-sm" />
              <span className="max-sm:sr-only">{t("app.statusLink")}</span>
            </a>
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                className="gap-2 px-1.5 font-normal"
                aria-label={t("app.accountMenu", { username: user.username })}
              >
                <span className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/15 type-micro font-medium text-primary">
                  {initial}
                </span>
                <span className="hidden max-w-32 truncate text-[13px] font-medium sm:inline">
                  {user.username}
                </span>
                <ChevronsUpDownIcon className="hidden icon-sm shrink-0 text-muted-foreground sm:inline" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="bottom" align="end" className="w-56">
              <DropdownMenuLabel className="flex flex-col gap-0.5">
                <span className="text-sm font-medium text-foreground">
                  {user.username}
                </span>
                <span className="type-micro font-normal text-muted-foreground">
                  {roleText}
                </span>
              </DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => setPasswordOpen(true)}>
                <KeyRoundIcon className="icon-sm" />
                {t("userMenu.changePassword")}
              </DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <LanguagesIcon className="icon-sm" />
                  {t("userMenu.language")}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuItem onSelect={() => setLocale("zh-CN")}>
                    <span className="flex-1">{t("userMenu.chinese")}</span>
                    {locale === "zh-CN" ? (
                      <CheckIcon className="icon-sm text-primary" />
                    ) : null}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setLocale("en")}>
                    <span className="flex-1">{t("userMenu.english")}</span>
                    {locale === "en" ? (
                      <CheckIcon className="icon-sm text-primary" />
                    ) : null}
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <SunMoonIcon className="icon-sm" />
                  {t("userMenu.theme")}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <ThemeItem
                    mode="light"
                    current={theme}
                    icon={SunIcon}
                    label={t("userMenu.themeLight")}
                    onSelect={setTheme}
                  />
                  <ThemeItem
                    mode="dark"
                    current={theme}
                    icon={MoonIcon}
                    label={t("userMenu.themeDark")}
                    onSelect={setTheme}
                  />
                  <ThemeItem
                    mode="system"
                    current={theme}
                    icon={MonitorIcon}
                    label={t("userMenu.themeSystem")}
                    onSelect={setTheme}
                  />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={logout.isPending}
                onSelect={() => void handleLogout()}
              >
                <LogOutIcon className="icon-sm" />
                {t("userMenu.logout")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </header>

        <main
          id="main-content"
          tabIndex={-1}
          className={cn(
            "relative min-h-0 flex-1 overflow-y-auto overscroll-y-contain",
            /*
              商店页自带门户容器（`max-w-[1200px] px-4 py-6`）：这里不再加
              一层 p-6，否则宽屏下可用宽度被吃掉 48px，窄屏也会出现双倍留白。
            */
            storePage ? "p-0" : "p-6",
            /*
              `/me` 在 390 有一条固定底部导航：滚动锚点（键盘 Tab 进最后一张卡、
              `scrollIntoView`）也要让出同样高度，否则元素会被停在导航条底下。
              内容本身还有一层底部留白（MeShell），两者用同一份高度。
              商店没有底部导航，不套这一层。
            */
            isMePath(pathname) && ME_BOTTOM_NAV_SCROLL_PADDING_CLASS,
          )}
        >
          {/*
            用户端内容区限宽 1200px 并居中，宽屏下不再把卡片拉成整行；
            390 等窄屏本来就小于上限，布局与之前一致。
          */}
          <div
            data-slot="content-frame"
            data-me={isMePath(pathname) ? "true" : undefined}
            className={cn(
              "w-full",
              isMePath(pathname) && "mx-auto max-w-[1200px]",
            )}
          >
            {/*
              每个路由一个独立边界：渲染异常只影响当前页，切换路径时
              通过 key 重新挂载，上一页的错误状态不会残留。
            */}
            <ErrorBoundary key={pathname} homePath={homePath}>
              <Suspense fallback={<PageLoading />}>
                <Outlet />
              </Suspense>
            </ErrorBoundary>
          </div>
        </main>
      </div>

      <ChangePasswordDialog
        open={passwordOpen}
        onOpenChange={setPasswordOpen}
      />
    </div>
    </ApplyPendingProvider>
  );
}
