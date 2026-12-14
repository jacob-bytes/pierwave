import { Component, type ErrorInfo, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  HomeIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  claimChunkReload,
  deriveErrorState,
  isChunkLoadError,
} from "./errorBoundaryState";

type ErrorBoundaryProps = {
  children: ReactNode;
  /**
   * 「回到首页」的落点：管理员是 `/`，普通用户是 `/me`，公开页是
   * `/status`，登录页是 `/login`。仅 `variant="page"` 使用。
   */
  homePath?: string;
  /** 返回按钮文案的 i18n key；默认「回到概览」。 */
  homeLabelKey?: string;
  /**
   * 边界覆盖的范围：
   * - `page`：整页渲染失败，给重试 / 刷新 / 回首页；
   * - `card`：单张卡片失败，只替换这一张卡，页面其它部分照常工作。
   */
  variant?: "page" | "card";
  /**
   * 公开页 / 登录页没有 AppShell 包裹，兜底要自己铺满视口并居中；
   * 后台路由的边界在内容区里，保持原来的块级高度即可。
   */
  fullPage?: boolean;
  /** 卡片边界的兜底占位需要继承原卡片的栅格 / 高度 class。 */
  className?: string;
};

type ErrorBoundaryState = {
  error: Error | null;
  /** chunk / 动态 import 失败：动作是刷新页面，而不是重试同一个旧 chunk。 */
  chunkError: boolean;
};

/**
 * 路由级 / 卡片级错误边界。
 *
 * AppShell 里的 Outlet 按 `location.pathname` 作为 key：切换路由时
 * 整个边界重新挂载，上一页的错误状态不会带到下一页；页面内部仍可
 * 用四态处理接口错误，这里只兜住「渲染时抛异常」导致的整页白屏。
 *
 * 两类兜底：
 * - 普通渲染异常：可重试（重置边界后重新渲染），也可回首页；
 * - chunk / 动态 import 失败：发版后旧标签页的哈希文件名已不存在。
 *   自动 reload 一次（sessionStorage 冷却 30s 防循环）；仍失败时给
 *   「刷新页面」，由用户手动再试。**页面不渲染错误堆栈**，只把细节
 *   打进控制台，避免把内部路径暴露给访客。
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    error: null,
    chunkError: false,
  };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      error: deriveErrorState(error).error,
      chunkError: isChunkLoadError(error),
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 不引入监控依赖：错误与组件栈留在控制台，便于用户反馈。
    console.error("[ErrorBoundary]", error, info.componentStack);
    if (!isChunkLoadError(error)) return;
    // 旧标签页发版后：只自动 reload 一次，冷却期内保持兜底 UI。
    if (!claimChunkReload(chunkReloadStorage(), Date.now())) return;
    reloadPage();
  }

  private handleRetry = (): void => {
    // chunk 失败时重挂载同一个子组件毫无意义：浏览器已经缓存了失败结果，
    // 必须重新请求 index / 资源清单。
    if (this.state.chunkError) {
      reloadPage();
      return;
    }
    this.setState({ error: null, chunkError: false });
  };

  /**
   * 「返回首页」：
   * - 普通渲染异常：先清掉错误状态，切路由后边界的 `key` 会把错误态一起
   *   卸掉；同一路径重试时如果异常仍在，边界会再次接住，而不是停在旧状态；
   * - chunk / 动态 import 失败：React.lazy 会缓存失败的 promise，重置边界
   *   也拿不到新 chunk。此时用 `reloadDocument` 做一次整页导航，让浏览器
   *   重新拿 index 与资源清单（这是用户主动触发的一次，不是自动刷新循环）。
   */
  private handleHome = (): void => {
    if (this.state.chunkError) return;
    this.setState({ error: null, chunkError: false });
  };

  render(): ReactNode {
    const { error, chunkError } = this.state;
    if (!error) return this.props.children;

    const variant = this.props.variant ?? "page";
    if (variant === "card") {
      return (
        <div
          role="alert"
          data-slot="card-error-boundary"
          data-error-kind={chunkError ? "chunk" : "render"}
          className={cn(
            "flex min-h-[180px] min-w-0 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-card px-4 py-6 text-center",
            this.props.className,
          )}
        >
          <div className="grid size-10 place-items-center rounded-full bg-destructive/10 text-destructive">
            <TriangleAlertIcon className="size-5" aria-hidden="true" />
          </div>
          <div className="max-w-xs space-y-1">
            <h3 className="text-sm leading-tight font-semibold">
              {t(chunkError ? "errorBoundary.chunkTitle" : "errorBoundary.cardTitle")}
            </h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(
                chunkError
                  ? "errorBoundary.chunkDescription"
                  : "errorBoundary.cardDescription",
              )}
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={this.handleRetry}
          >
            {chunkError ? (
              <RefreshCwIcon className="size-4" />
            ) : (
              <RotateCcwIcon className="size-4" />
            )}
            {t(chunkError ? "errorBoundary.reload" : "errorBoundary.retry")}
          </Button>
        </div>
      );
    }

    const homePath = this.props.homePath ?? "/";
    const homeLabelKey =
      this.props.homeLabelKey ?? "errorBoundary.backHome";

    return (
      <div
        role="alert"
        data-slot="route-error-boundary"
        data-error-kind={chunkError ? "chunk" : "render"}
        className={cn(
          "flex flex-col items-center justify-center gap-4 rounded-xl border border-dashed border-border bg-card px-6 py-16 text-center",
          this.props.fullPage && "min-h-dvh bg-background",
        )}
      >
        <div className="grid size-12 place-items-center rounded-full bg-destructive/10 text-destructive">
          <TriangleAlertIcon className="size-6" aria-hidden="true" />
        </div>
        <div className="max-w-md space-y-1">
          <h2 className="text-base leading-tight font-semibold">
            {t(chunkError ? "errorBoundary.chunkTitle" : "errorBoundary.title")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t(
              chunkError
                ? "errorBoundary.chunkDescription"
                : "errorBoundary.description",
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button onClick={this.handleRetry}>
            {chunkError ? (
              <RefreshCwIcon className="size-4" />
            ) : (
              <RotateCcwIcon className="size-4" />
            )}
            {t(chunkError ? "errorBoundary.reload" : "errorBoundary.retry")}
          </Button>
          <Button variant="outline" asChild>
            <Link
              to={homePath}
              reloadDocument={chunkError}
              onClick={this.handleHome}
            >
              <HomeIcon className="size-4" />
              {t(homeLabelKey)}
            </Link>
          </Button>
        </div>
      </div>
    );
  }
}

/** 只读一次 sessionStorage：隐私模式下访问本身就会抛错。 */
function chunkReloadStorage() {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** 刷新当前页；测试不挂载组件，因此这里不做额外抽象。 */
function reloadPage(): void {
  if (typeof window === "undefined") return;
  window.location.reload();
}
