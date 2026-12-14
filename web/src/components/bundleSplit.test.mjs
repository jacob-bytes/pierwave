import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 公开首屏的 chunk 边界。
 *
 * 入口不再静态引入 AppShell / 登录页；后台外壳（导航、修改密码对话框）与
 * 登录页都走路由级 lazy。React Hook Form + zod 又被 vite 单独切块，因此
 * `/status` 与 `/login` 的首屏网络请求里不应出现它们。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const APP = read("../App.tsx");
const LOGIN = read("../pages/Login.tsx");
const VITE = read("../../vite.config.ts");

test("admin shell and login are route-level lazy imports", () => {
  assert.match(
    APP,
    /const AppShell = lazy\(\(\) => import\("@\/components\/AppShell"\)\)/,
  );
  assert.match(APP, /const LoginPage = lazy\(\(\) => import\("@\/pages\/Login"\)\)/);
  // 不能退回静态 import，否则 AppShell 及其表单依赖会重新进入口。
  assert.doesNotMatch(APP, /import AppShell from/);
  assert.doesNotMatch(APP, /import LoginPage from/);
  // 骨架单独静态引入，lazy 期间用同形骨架接住。
  assert.match(APP, /import \{ LoginSkeleton \} from "@\/pages\/LoginSkeleton"/);
  assert.match(APP, /<LoginSkeleton label=\{t\("app\.loadingLogin"\)\}/);
});

test("the lazy admin shell keeps Suspense + ErrorBoundary chunk recovery", () => {
  // 公开区已有自己的边界；登录区也要有 Suspense 包住 lazy LoginPage。
  assert.match(
    APP,
    /<Suspense[\s\S]{0,160}<LoginSkeleton label=\{t\("app\.loadingLogin"\)\}/,
  );
  // 后台外壳 chunk 失败时，外层 ErrorBoundary 负责重试 / 一次性 reload。
  assert.match(
    APP,
    /<ErrorBoundary[\s\S]{0,160}homePath=\{landing\}[\s\S]{0,200}<Suspense fallback=\{<RouteFallback/,
  );
  assert.match(APP, /fullPage/);
});

test("login form does not drag the skeleton or admin shell back in", () => {
  assert.doesNotMatch(LOGIN, /LoginSkeleton/);
  assert.doesNotMatch(LOGIN, /SkeletonLine|@\/components\/ui\/skeleton/);
});

test("vite keeps zod in its own on-demand chunk; RHF stays in the lazy admin chunk", () => {
  assert.match(VITE, /if \(id\.includes\("node_modules\/zod"\)\) return "zod"/);
  // 不给 RHF / @hookform 单独切块：手动切块会把入口共享的 React 一起
  // 塞进该块，公开页反而被迫下载表单栈。它们留在 lazy AppShell / 表单页块里。
  assert.doesNotMatch(VITE, /return "forms"/);
  assert.doesNotMatch(VITE, /manualChunks[\s\S]{0,400}react-hook-form/);
  // 英文词典仍是懒加载块。
  assert.match(VITE, /return "i18n-en"/);
  // 中文词典也不随入口加载，与英文一样按需下载。
  assert.match(VITE, /return "i18n-zh"/);
});
