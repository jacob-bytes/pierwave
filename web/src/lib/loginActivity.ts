/**
 * 登录活动合并列表的纯逻辑（不依赖 React）。
 *
 * 「登录设备」与「登录记录」在内容层合成一份时间线：
 * - 活跃会话（`/api/v1/sessions`）代表现在还在线的设备；
 * - 历史登录（`/api/v1/me/login-history`）代表已经结束的登录；
 * - 历史行与某条活跃会话 `user_agent`、`ip` 相同、且登录时间与
 *   `session.created_at` 吻合时，它就是创建这条会话的那次登录，删掉，由会话
 *   行代表（避免同一台设备出现两遍）。
 *
 * 注意「同设备」不等于「同一次登录」：同一个浏览器 / IP 完全可能在几天里登录
 * 很多次。去重必须一次会话只认领**一条**历史行，并且要求时间吻合；否则会把
 * 这台设备过去的所有登录都吞掉，时间线里只剩一条会话，历史被凭空删除。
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
 * 登录明细与 `session.created_at` 的最大时间差（秒）。
 *
 * 登录成功时后端先建会话、紧跟着写一条 `login_events`，两者相差不到一秒；
 * 这里留 1 分钟容差，覆盖秒级取整与慢请求，同时避免把几分钟前另一次登录
 * 误认成这条会话。
 */
export const LOGIN_DEVICE_MATCH_TOLERANCE_SECONDS = 60;

/** 两条记录是否是同一台设备（UA、IP 都按字面比较）。 */
function sameDevice(
  session: LoginSession,
  entry: LoginHistoryEntry,
): boolean {
  return (
    (session.user_agent ?? null) === (entry.user_agent ?? null) &&
    (session.ip ?? null) === (entry.ip ?? null)
  );
}

/**
 * 去掉能由活跃会话行代表的历史登录，顺序不变。
 *
 * 每条会话最多认领一条历史行（时间最接近 `session.created_at` 的那条）。
 * 这样同一设备之前登录过多次时，只有与当前会话对应的那条被合并，更早的
 * 登录事件仍然留在时间线里。时间差超过
 * [`LOGIN_DEVICE_MATCH_TOLERANCE_SECONDS`] 时宁可不合并——留下一条重复的
 * 设备行，也好过把一次真实登录删掉。
 */
export function dedupeLoginHistory(
  history: readonly LoginHistoryEntry[],
  sessions: readonly LoginSession[],
): LoginHistoryEntry[] {
  if (sessions.length === 0 || history.length === 0) return [...history];

  const claimed = new Set<number>();
  // 固定从最早创建的会话开始认领，输入顺序不同也不影响结果。
  const orderedSessions = [...sessions].sort(
    (left, right) => left.created_at - right.created_at,
  );

  for (const session of orderedSessions) {
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < history.length; index += 1) {
      if (claimed.has(index)) continue;
      const entry = history[index];
      if (!sameDevice(session, entry)) continue;
      if (
        !Number.isFinite(session.created_at) ||
        !Number.isFinite(entry.at)
      ) {
        continue;
      }
      const distance = Math.abs(entry.at - session.created_at);
      if (distance > LOGIN_DEVICE_MATCH_TOLERANCE_SECONDS) continue;
      // 距离相同（同一秒的多条记录）时认领较晚的一条，保留更早的登录事件。
      if (
        distance < bestDistance ||
        (distance === bestDistance && entry.at > (history[best]?.at ?? -Infinity))
      ) {
        best = index;
        bestDistance = distance;
      }
    }
    if (best >= 0) claimed.add(best);
  }

  if (claimed.size === 0) return [...history];
  return history.filter((_, index) => !claimed.has(index));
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
