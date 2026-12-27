import React from "react";
import ReactDOM from "react-dom/client";
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import App from "./App";
import { Toaster } from "@/components/ui/sonner";
import { UnsavedChangesProvider } from "@/components/common/UnsavedChangesProvider";
import { ApiError } from "@/lib/api";
import { invalidateStatsOverview, isUnauthorized } from "@/lib/queries";
import { loginUrlFor } from "@/lib/auth";
import { initTheme } from "@/lib/theme";
import { getLocale, isDictionaryLoaded, loadDictionary } from "@/i18n";
import "./index.css";

// 必须在 createRoot 之前：首帧就带上正确的 data-theme / .dark，
// 否则亮色用户会先看到一帧深色（闪白/闪黑）。
initTheme();

/**
 * 会话过期统一回登录页：所有 query / mutation 的 401 都走这里，
 * 避免每个页面各写一遍。登录页自身的 401（密码错误）不重定向。
 *
 * 例外：改密码时后端用 401 + `auth.wrong_password` 表示「当前密码错误」，
 * 它不说明会话失效。这种 401 必须留在对话框里显示后端错误，否则用户只是
 * 输错一次旧密码就被踢回登录页，错误也被吞掉。
 */
function handleAuthError(error: unknown) {
  if (!isUnauthorized(error)) return;
  if (error instanceof ApiError && error.code === "auth.wrong_password") return;
  const { pathname, search, hash } = window.location;
  if (pathname === "/login") return;
  window.location.replace(loginUrlFor(pathname, search, hash));
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handleAuthError }),
  mutationCache: new MutationCache({
    onError: handleAuthError,
    // 任何写操作成功都可能改变概览 KPI / 告警计数；统一失效 statsOverview，
    // 不依赖每个 mutation 自己记得。查询 key 来自 queries.ts 的同一份定义。
    onSuccess: () => {
      invalidateStatsOverview(queryClient);
    },
  }),
  defaultOptions: {
    queries: {
      retry: (failureCount, error) =>
        !isUnauthorized(error) && failureCount < 1,
      refetchOnWindowFocus: false,
    },
    mutations: {
      retry: 0,
    },
  },
});

const container = document.getElementById("root")!;

/**
 * 数据路由：`useBlocker`（未保存改动的站内导航拦截）只在 data router 下
 * 可用，所以由 `createBrowserRouter` + `RouterProvider` 提供路由上下文。
 * `App` 内部仍保留原有的 `<Routes>` 树，路由行为与原声明式路由一致；
 * 唯一的根路由匹配所有路径，避免迁移改变任何 URL 语义。
 */
const router = createBrowserRouter([
  {
    path: "*",
    element: (
      <UnsavedChangesProvider>
        <App />
      </UnsavedChangesProvider>
    ),
  },
]);

function renderApp(): void {
  // 英文首访时会先铺一层空占位，挂载前清掉，交给 React 接管容器。
  container.replaceChildren();
  ReactDOM.createRoot(container).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
        <Toaster />
      </QueryClientProvider>
    </React.StrictMode>,
  );
}

/**
 * 两份词典都是懒加载的：首访只拉当前 locale 的 chunk，下载完成后再挂载，
 * 避免先闪一帧兜底语言再整体重排。加载期间只铺一层背景占位，不渲染任何
 * 文案，既不引入新的 loading 样式，也不会出现两种语言互相闪烁。
 *
 * 当前语言 chunk 失败时退回中文词典（如果英文浏览器首访加载失败）；两份都
 * 失败也照常挂载，`t()` 会回落到键名而不是把页面留在空白占位上。
 */
const locale = getLocale();
if (isDictionaryLoaded(locale)) {
  renderApp();
} else {
  container.innerHTML = '<div class="min-h-screen bg-background"></div>';
  void loadDictionary(locale)
    .catch(async () => {
      // 英文首访失败时退回中文；中文也失败时保持当前语言并交给 `t()` 兜底。
      if (locale !== "zh-CN") {
        await loadDictionary("zh-CN").catch(() => undefined);
      }
    })
    .then(renderApp);
}
