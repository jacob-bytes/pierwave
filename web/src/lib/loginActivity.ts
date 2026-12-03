/**
 * 登录活动合并列表的纯逻辑（不依赖 React）。
 *
 * 「登录设备」与「登录记录」在内容层合成一份时间线：
 * - 活跃会话（`/api/v1/sessions`）代表现在还在线的设备；
 * - 历史登录（`/api/v1/me/login-history`）代表已经结束的登录；
 * - 历史行与某条活跃会话 `user_agent`、`ip` 完全相同时，它就是那台设备
 *   的一次登录，删掉，由会话行代表（避免同一台设备出现两遍）。
 *
 * 排序：当前设备固定第一；其余按「最近活跃 / 登录时间」倒序。会话用
 * `last_seen_at`（缺失回退 `created_at`），历史用 `at`；同一秒时会话行
 * 在前，保证列表稳定且可解释。
 *
 * 这些函数放在独立模块里，方便 `node --test` 覆盖去重、排序与上限边界。
 */

import type { LoginHistoryEntry, LoginSession } from "./api.ts";
import { lastSeenAt } from "./sessions.ts";

/**
 * 合并列表最多展示 12 行；更多记录仍由后端保留，页面只显示最近的一段。
 * 列表本身再限高滚动，12 行不是「一屏塞满」的意思。
 */
export const LOGIN_ACTIVITY_LIMIT = 12;

export type LoginActivityItem =
  | {
      kind: "session";
      key: string;
      /** 排序时间：最近活跃时间（Unix 秒）。 */
      at: number;
      session: LoginSession;
    }
  | {
      kind: "history";
      key: string;
      /** 排序时间：登录时间（Unix 秒）。 */
      at: number;
      entry: LoginHistoryEntry;
    };

/**
 * 历史行的 `user_agent` / `ip` 是否与某条活跃会话完全相同。
 *
 * 「完全相同」按字面比较：`null` 只等于 `null`，空串不等于 `null`；
 * 不做 trim / 大小写折叠，避免把两台真实不同的设备误判成同一台。
 */
export function isSameDeviceLogin(
  entry: LoginHistoryEntry,
  sessions: readonly LoginSession[],
): boolean {
  return sessions.some(
    (session) =>
      (session.user_agent ?? null) === (entry.user_agent ?? null) &&
      (session.ip ?? null) === (entry.ip ?? null),
  );
}

/** 去掉能由活跃会话行代表的历史登录，顺序不变。 */
export function dedupeLoginHistory(
  history: readonly LoginHistoryEntry[],
  sessions: readonly LoginSession[],
): LoginHistoryEntry[] {
  if (sessions.length === 0) return [...history];
  return history.filter((entry) => !isSameDeviceLogin(entry, sessions));
}

/**
 * 合并会话与历史登录，按时间倒序，当前设备永远第一，最多 `limit` 行。
 *
 * 不改动入参；排序是稳定的（同一时间先会话后历史，再按 id）。
 */
export function mergeLoginActivity(
  sessions: readonly LoginSession[],
  history: readonly LoginHistoryEntry[],
  limit = LOGIN_ACTIVITY_LIMIT,
): LoginActivityItem[] {
  const items: Array<LoginActivityItem & { current: boolean }> = [
    ...sessions.map((session) => ({
      kind: "session" as const,
      key: `session:${session.id}`,
      at: lastSeenAt(session),
      session,
      current: session.current,
    })),
    ...dedupeLoginHistory(history, sessions).map((entry) => ({
      kind: "history" as const,
      key: `history:${entry.id}`,
      at: entry.at,
      entry,
      current: false,
    })),
  ];

  items.sort((left, right) => {
    if (left.current !== right.current) return left.current ? -1 : 1;
    if (left.at !== right.at) return right.at - left.at;
    if (left.kind !== right.kind) return left.kind === "session" ? -1 : 1;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });

  return items.slice(0, Math.max(0, limit));
}
