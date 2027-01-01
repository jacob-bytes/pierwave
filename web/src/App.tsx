import { lazy, Suspense, useLayoutEffect, type ReactNode } from "react";
import {
  Navigate,
  Route,
  Routes,
  useLocation,
  useParams,
} from "react-router-dom";
import { Loader2Icon } from "lucide-react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ListError, PageSkeleton } from "@/components/common";
import { StatusRouteSkeleton } from "@/components/status/StatusSkeleton";
import { StatusDetailRouteSkeleton } from "@/components/status/StatusDetailSkeleton";
import { Card, CardContent } from "@/components/ui/card";
import { CHAIN_USAGE_URL } from "@/lib/chainSections";
import { isUnauthorized, useMe } from "@/lib/queries";
import {
  isPublicStatusPath,
  publicStatusServerId,
} from "@/lib/publicStatus";
import { shouldResetPublicDetailScroll } from "@/lib/publicScroll";
import { safeNextPath } from "@/lib/auth";
import { errorText } from "@/lib/errors";
import { useInputModality } from "@/lib/inputModality";
import { useAuthSync } from "@/lib/useAuthSync";
import { useI18n } from "@/i18n";
import NotFoundPage from "@/pages/NotFound";
import { LoginSkeleton } from "@/pages/LoginSkeleton";
// 登录页 / 后台外壳都走路由级 lazy：公开状态页与登录页不再把后台导航、
// 修改密码对话框（react-hook-form + zod + @hookform/resolvers）打进入口。
// 登录骨架单独静态引入，lazy 时用同形骨架接住，不会出现「骨架 → 表单」跳变。
const LoginPage = lazy(() => import("@/pages/Login"));
const AppShell = lazy(() => import("@/components/AppShell"));
const StatusPage = lazy(() => import("@/pages/Status"));
const StatusDetailPage = lazy(() => import("@/pages/StatusDetail"));
const OverviewPage = lazy(() => import("@/pages/Overview"));
const ServersPage = lazy(() => import("@/pages/Servers"));
const UsersPage = lazy(() => import("@/pages/Users"));
const PackagesPage = lazy(() => import("@/pages/Packages"));
const OrdersPage = lazy(() => import("@/pages/Orders"));
const LogsPage = lazy(() => import("@/pages/Logs"));
const SettingsPage = lazy(() => import("@/pages/Settings"));
const NodesPage = lazy(() => import("@/pages/Nodes"));
const OutboundsPage = lazy(() => import("@/pages/Outbounds"));
const ForwardsPage = lazy(() => import("@/pages/Forwards"));
const ChainsPage = lazy(() => import("@/pages/Chains"));
const ChainTemplatesPage = lazy(() => import("@/pages/ChainTemplates"));
const MeShell = lazy(() => import("@/components/me/MeShell"));
const MeOverviewPage = lazy(() => import("@/pages/me/Overview"));
const MeSubscriptionPage = lazy(() => import("@/pages/me/Subscription"));
const MeForwardsPage = lazy(() => import("@/pages/me/Forwards"));
const MePackagesPage = lazy(() => import("@/pages/me/Packages"));
const MeStorePage = lazy(() => import("@/pages/me/Store"));

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-full place-items-center bg-background p-6">
      {children}
    </div>
  );
}


/** 旧「节点」服务器卡片索引页已移除：保留旧书签与 ?server= 深链兼容。 */
function NodesRedirect() {
  const { search } = useLocation();
  const server = new URLSearchParams(search).get("server");
  return (
    <Navigate
      to={server ? `/servers/${encodeURIComponent(server)}/nodes` : "/servers"}
      replace
    />
  );
}

/**
 * 路由 chunk 加载时的页面级骨架：不再用全屏 spinner。
 * 头部条 + 两行内容块与后台页面的大致结构一致；具体路由共用这一个骨架。
 */
function RouteFallback({ label }: { label: string }) {
  return (
    <div className="flex min-h-full justify-center bg-background p-6">
      <div className="w-full max-w-5xl">
        <PageSkeleton label={label} />
      </div>
    </div>
  );
}

function LoginRedirect({ landing }: { landing: string }) {
  const location = useLocation();
  const next = safeNextPath(
    new URLSearchParams(location.search).get("next"),
  );
  return <Navigate to={next === "/" ? landing : next} replace />;
}

/** 公开详情路由：id 从 URL 取，页面本身仍只接收字符串。 */
function StatusDetailRoute() {
  const { id } = useParams<{ id: string }>();
  return <StatusDetailPage id={id ?? ""} />;
}

/**
 * `/status` 公开区在调用 `useMe` 之前分流：未登录访问时不会发
 * `/api/v1/auth/me`，也就不会触发下面的 401 → /login 重定向；页面本身
 * 仍保留「进入管理面板」链接。其余路径交给 `AuthenticatedApp` 做会话守卫。
 *
 * 公开区也有自己的 `*`：`/status/xxx` 之外的子路径（例如多段地址）显示
 * 404，而不是把人送进登录页。登录后的控制台另有 `*`，两处不再静默重定向。
 */
export default function App() {
  // 全站只注册一次：登录页 / 公开状态页不挂 AppShell，统一挂在路由根上。
  useInputModality();
  // 跨标签页会话同步同样只注册一次：登录 / 登出事件到达时清空本标签页缓存。
  useAuthSync();
  const { t } = useI18n();
  const { pathname } = useLocation();
  // 公开详情页是整页滚动（window）：从 `/status` 列表点卡片进来会沿用列表的
  // scrollY，顶部的服务器名与可用率被卷走。进入 `/status/:id` 时在首帧绘制
  // 前复位到顶部；只操作 window，管理端的 `#main-content` 滚动容器不受影响。
  useLayoutEffect(() => {
    if (shouldResetPublicDetailScroll(pathname)) window.scrollTo(0, 0);
  }, [pathname]);
  // 已知公开路由 + 它们的未知子路径；`/statuses` 这类别的路径仍走登录守卫。
  const publicArea =
    isPublicStatusPath(pathname) || pathname.startsWith("/status/");

  if (publicArea) {
    const serverId = publicStatusServerId(pathname);
    return (
      /*
       * 公开区同样要有自己的边界：登录页和 /status 都不挂 AppShell，
       * 不能被后台 Outlet 的那层 ErrorBoundary 兜住。homePath 指回
       * /status，访客点「返回状态页」不会掉进需要登录的控制台。
       */
      <ErrorBoundary
        // 路由切换时重置错误状态：详情页 chunk 失败后点「返回状态页」，
        // 不能还停在上一页的兜底 UI 上。
        key={pathname}
        homePath="/status"
        homeLabelKey="errorBoundary.backStatus"
        fullPage
      >
        <Suspense
          fallback={
            serverId ? (
              <StatusDetailRouteSkeleton label={t("publicStatus.loading")} />
            ) : (
              <StatusRouteSkeleton label={t("publicStatus.loading")} />
            )
          }
        >
          <Routes>
            <Route path="/status" element={<StatusPage />} />
            <Route path="/status/:id" element={<StatusDetailRoute />} />
            <Route
              path="*"
              element={<NotFoundPage homePath="/" standalone />}
            />
          </Routes>
        </Suspense>
      </ErrorBoundary>
    );
  }

  return <AuthenticatedApp />;
}

function AuthenticatedApp() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const me = useMe();

  if (me.isPending) {
    // `/login` 的会话校验态用登录页自己的骨架（同形、同背景光晕），
    // 其它路由才用居中的会话校验提示。
    if (pathname === "/login") {
      return <LoginSkeleton label={t("app.verifyingSession")} />;
    }

    return (
      <Centered>
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2Icon className="size-4 animate-spin" />
          {t("app.verifyingSession")}
        </div>
      </Centered>
    );
  }

  if (me.isError) {
    if (isUnauthorized(me.error)) {
      return (
        /*
         * 登录页是路由级 lazy，不经过 AppShell 的 Outlet；如果表单在渲染时
         * 抛错或登录 chunk 加载失败，没有这层边界就会整页白屏。回首页落在
         * /login，避免未登录用户被「回到概览」带到需要鉴权的路径。
         */
        /* 路由切换（含从兜底 UI 返回首页）时重置错误状态。 */
        <ErrorBoundary
          key={pathname}
          homePath="/login"
          homeLabelKey="errorBoundary.backLogin"
          fullPage
        >
          <Suspense
            fallback={<LoginSkeleton label={t("app.loadingLogin")} />}
          >
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="*" element={<Navigate to="/login" replace />} />
            </Routes>
          </Suspense>
        </ErrorBoundary>
      );
    }

    const message = errorText(me.error, t("app.cannotConnectFallback"));

    return (
      <Centered>
        <Card className="w-full max-w-md py-0">
          <CardContent>
            <ListError
              title={t("app.cannotConnectTitle")}
              message={message}
              retrying={me.isFetching}
              onRetry={() => void me.refetch()}
            />
          </CardContent>
        </Card>
      </Centered>
    );
  }

  const user = me.data;
  if (!user) return null;

  const isAdmin = user.role === "admin";
  const landing = isAdmin ? "/" : "/me";

  return (
    /*
     * 后台外壳本身是 lazy：它的 chunk（导航、修改密码 / 版本弹窗）加载失败
     * 时也要有兜底与一次性的 chunk 恢复，不能让页面停在 Suspense 骨架或白屏。
     */
    /* 外层边界同样按路径重挂载：AppShell / 路由 chunk 失败后点「返回首页」
       切换到其它路径时，上一页的错误状态不能继续保留。 */
    <ErrorBoundary
      key={pathname}
      homePath={landing}
      homeLabelKey={isAdmin ? "errorBoundary.backHome" : "nav.me"}
      fullPage
    >
    <Suspense fallback={<RouteFallback label={t("app.loadingPage")} />}>
      <Routes>
        <Route path="/login" element={<LoginRedirect landing={landing} />} />
        {isAdmin ? (
          <Route element={<AppShell user={user} />}>
            <Route index element={<OverviewPage />} />
            <Route path="servers" element={<ServersPage />} />
            <Route path="servers/:id/nodes" element={<NodesPage />} />
            <Route path="servers/:id/outbounds" element={<OutboundsPage />} />
            <Route path="servers/:id/forwards" element={<ForwardsPage />} />
            <Route path="chains" element={<ChainsPage />} />
            <Route path="chain-templates" element={<ChainTemplatesPage />} />
            {/* 转发用量已并入概览 → 链路时延的第三个子页：旧书签跳到对应 URL。 */}
            <Route
              path="forward-usage"
              element={<Navigate to={CHAIN_USAGE_URL} replace />}
            />
            <Route path="nodes" element={<NodesRedirect />} />
            <Route path="users" element={<UsersPage />} />
            {/* 订阅已并入用户页：侧栏不再单列，旧书签跳到用户列表。 */}
            <Route
              path="subscriptions"
              element={<Navigate to="/users" replace />}
            />
            <Route path="packages" element={<PackagesPage />} />
            <Route path="orders" element={<OrdersPage />} />
            <Route path="logs" element={<LogsPage />} />
            {/* 旧书签保留：/events 与 /audit 重定向到合并后的日志页。 */}
            <Route
              path="events"
              element={<Navigate to="/logs?tab=events" replace />}
            />
            <Route
              path="audit"
              element={<Navigate to="/logs?tab=audit" replace />}
            />
            {/* 规则模板与证书已并入设置页：旧书签跳到对应 tab。 */}
            <Route
              path="rules"
              element={<Navigate to="/settings?tab=templates" replace />}
            />
            <Route
              path="certificates"
              element={<Navigate to="/settings?tab=certificates" replace />}
            />
            <Route path="settings" element={<SettingsPage />} />
            {/* `/me` 对管理员同样保留：返回的是管理员自己的数据，侧栏不加入口。 */}
            <Route path="me" element={<MeShell />}>
              <Route index element={<MeOverviewPage />} />
              <Route path="subscription" element={<MeSubscriptionPage />} />
              <Route path="forwards" element={<MeForwardsPage />} />
              <Route path="packages" element={<MePackagesPage />} />
            </Route>
            {/* 商店是顶层页：旧书签 `/me/store` 直接跳到 `/store`。 */}
            <Route
              path="me/store"
              element={<Navigate to="/store" replace />}
            />
            {/* 管理员侧栏不加入口，但路由保留，直接访问仍可用。 */}
            <Route path="store" element={<MeStorePage />} />
            {/* 未知路径不再静默回首页：告诉用户走错了，并给出三个出口。 */}
            <Route path="*" element={<NotFoundPage homePath="/" />} />
          </Route>
        ) : (
          // 普通用户只有自助视图：管理路由一律回 /me，避免看到 403 报错。
          <Route element={<AppShell user={user} />}>
            <Route path="me" element={<MeShell />}>
              <Route index element={<MeOverviewPage />} />
              <Route path="subscription" element={<MeSubscriptionPage />} />
              <Route path="forwards" element={<MeForwardsPage />} />
              <Route path="packages" element={<MePackagesPage />} />
            </Route>
            {/* 旧书签 `/me/store` 已移到顶层 `/store`。 */}
            <Route
              path="me/store"
              element={<Navigate to="/store" replace />}
            />
            {/* 普通用户没有用户管理页：旧订阅书签落到自己的订阅。 */}
            <Route
              path="subscriptions"
              element={<Navigate to="/me/subscription" replace />}
            />
            <Route path="store" element={<MeStorePage />} />
            <Route index element={<Navigate to="/me" replace />} />
            <Route
              path="*"
              element={
                <NotFoundPage
                  homePath="/me"
                  homeLabelKey="notFound.backAccount"
                />
              }
            />
          </Route>
        )}
      </Routes>
    </Suspense>
    </ErrorBoundary>
  );
}
