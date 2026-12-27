import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { authSyncEffect, subscribeAuthSync } from "@/lib/authSync";

/**
 * 跨标签页会话同步：在应用根组件挂一次。
 *
 * 接收另一标签页的登录 / 登出事件后：
 * 1. 先 `queryClient.clear()`，丢掉上一个会话的用户 / 服务器 / 订单 / 设置等
 *    全部缓存，避免继续展示旧账号数据；
 * 2. 登出事件把当前受保护页面送回 `/login`；
 * 3. 登录事件（可能换了账号）在登录页重载以重新校验会话，在受保护页面回
 *    首页重新加载，由路由按新会话角色落到 `/` 或 `/me`。
 *
 * 公开状态页只清缓存不跳转：它不涉及账号数据，不能把访客踢去登录。
 *
 * 监听器全应用只注册一次（空依赖 effect + 清理函数），路由变化不重挂；
 * 回调读取 ref 中的最新 pathname，避免因为路径变化反复订阅 / 漏订阅。
 */
export function useAuthSync(): void {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const pathnameRef = useRef(location.pathname);
  const queryClientRef = useRef(queryClient);
  const navigateRef = useRef(navigate);

  useEffect(() => {
    pathnameRef.current = location.pathname;
    queryClientRef.current = queryClient;
    navigateRef.current = navigate;
  });

  useEffect(() => {
    return subscribeAuthSync((message) => {
      const effect = authSyncEffect(message.type, pathnameRef.current);
      // 无论当前在哪个页面，先清掉旧会话缓存。
      queryClientRef.current.clear();
      if (effect === "redirect-login") {
        navigateRef.current("/login", { replace: true });
      } else if (effect === "reload") {
        // 登录页可能停在旧的 401 错误态；清缓存不会触发重渲染，直接重载让
        // useMe 用新 Cookie 重新校验并按角色跳转。
        window.location.reload();
      } else if (effect === "reset-home") {
        // 完整重载：新账号的角色可能不同，回首页让路由重新决定落地页。
        window.location.assign("/");
      }
    });
  }, []);
}
