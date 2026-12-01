import React from "react";
import ReactDOM from "react-dom/client";
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { Toaster } from "@/components/ui/sonner";
import { ApiError } from "@/lib/api";
import { isUnauthorized } from "@/lib/queries";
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
  mutationCache: new MutationCache({ onError: handleAuthError }),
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

function renderApp(): void {
  // 英文首访时会先铺一层空占位，挂载前清掉，交给 React 接管容器。
  container.replaceChildren();
  ReactDOM.createRoot(container).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
          <Toaster />
        </BrowserRouter>
      </QueryClientProvider>
    </React.StrictMode>,
  );
}

/**
 * 英文词典是懒加载的：英文浏览器首访时要先把它拉下来再挂载，否则会先闪
 * 一帧中文再整体重排。加载期间只铺一层背景占位，不渲染任何文案，
 * 既不引入新的 loading 样式，也不会出现两种语言互相闪烁。
 * 中文是静态引入的，不走这个分支，首帧与改动前一致。
 */
const locale = getLocale();
if (isDictionaryLoaded(locale)) {
  renderApp();
} else {
  container.innerHTML = '<div class="min-h-screen bg-background"></div>';
  void loadDictionary(locale)
    .catch(() => {
      // chunk 加载失败就按中文兜底渲染：`t()` 会回落到中文，不会露出键名。
    })
    .then(renderApp);
}
