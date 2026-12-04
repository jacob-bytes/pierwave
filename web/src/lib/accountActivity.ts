/**
 * 「账户动态」时间线的纯逻辑（不依赖 React）。
 *
 * 概览把四类记录合成一条时间线：
 * - 活跃登录会话（`/api/v1/sessions`）；
 * - 历史登录（`/api/v1/me/login-history`）；
 * - 订阅拉取（`/api/v1/me/subscription/fetches`）；
 * - 断流 / 恢复事件（`/api/v1/me/events`）。
 *
 * 去重分两层：
 * 1. 历史登录与活跃会话 `user_agent` + `ip` 相同、且登录时间与
 *    `session.created_at` 吻合时，由会话行代表创建它的那**一次**登录
 *    （复用 `mergeLoginActivity` 的规则，不重复实现）；同一设备更早的登录
 *    仍然保留，不会因为设备相同就被吞掉；
 * 2. 同一来源里的重复 id（分页 / 重试导致的重复）只保留第一条。
 *
 * 排序严格按时间倒序；同一秒再按类别（会话 → 历史 → 拉取 → 事件）和 key
 * 稳定排序。当前设备不强制置顶：时间线要能解释「最近发生了什么」。
 */

import type {
  EnforcementEvent,
  LoginHistoryEntry,
  LoginSession,
  SubscriptionFetch,
} from "./api.ts";
import { mergeLoginActivity } from "./loginActivity.ts";
import { lastSeenAt } from "./sessions.ts";

/** 时间线最多展示的条数；更多记录不请求、不渲染，卡内滚动只看这一页。 */
export const ACCOUNT_ACTIVITY_LIMIT = 20;

export type AccountActivityItem =
  | {
      kind: "session";
      key: string;
      /** 排序时间：最近活跃时间（Unix 秒）。 */
      at: number;
      session: LoginSession;
    }
  | {
      kind: "login";
      key: string;
      /** 排序时间：登录时间（Unix 秒）。 */
      at: number;
      entry: LoginHistoryEntry;
    }
  | {
      kind: "fetch";
      key: string;
      /** 排序时间：拉取时间（Unix 秒）。 */
      at: number;
      fetch: SubscriptionFetch;
    }
  | {
      kind: "event";
      key: string;
      /** 排序时间：断流 / 恢复时间（Unix 秒）。 */
      at: number;
      event: EnforcementEvent;
    };

export interface AccountActivitySources {
  sessions?: readonly LoginSession[];
  history?: readonly LoginHistoryEntry[];
  fetches?: readonly SubscriptionFetch[];
  events?: readonly EnforcementEvent[];
}

/** 卡内四类查询的状态（TanStack Query 的 `isPending` / `isError`）。 */
export interface AccountActivityQueryState {
  /** 第一次加载、还没有任何数据。 */
  isPending: boolean;
  /** 请求失败；后台刷新失败时仍可能带着旧数据。 */
  isError: boolean;
}

/** 账户动态卡的展示态：骨架 / 整卡错误 / 部分失败 / 正常（含空态）。 */
export interface AccountActivityViewState {
  /** 还在等首批数据，且目前没有可展示的记录 → 骨架。 */
  loading: boolean;
  /** 全部查询都已结束、没有任何记录、且至少一类失败 → 整卡错误。 */
  showError: boolean;
  /** 有记录可展示，但至少一类来源失败 → 列表底部提示 + 重试。 */
  partial: boolean;
}

/**
 * 从四类查询状态推出卡片的展示态。
 *
 * 关键点：**先等查询结束再决定整卡错误**。某一路先失败（`retry: false`）、
 * 其它路还在请求时，`items` 必然为空；如果这时就渲染整卡错误，页面会在
 * 几秒后自己跳回列表。反过来，四路都空但还有一路在加载时也不能提前显示
 * 「没有动态」。
 *
 * 全部失败 / 部分失败 / 全部成功三种组合都只由这里判断，组件不再自己算。
 */
export function accountActivityViewState(
  queries: readonly AccountActivityQueryState[],
  itemCount: number,
): AccountActivityViewState {
  const pending = queries.some((query) => query.isPending);
  const failed = queries.some((query) => query.isError);
  // `showError` 只在「已经没有任何记录、所有请求都结束、确实有失败」时成立。
  // 四路全失败也满足这个条件（失败的路不再 pending）。
  const showError = itemCount === 0 && !pending && failed;
  const loading = itemCount === 0 && pending;
  return {
    loading,
    showError,
    partial: !loading && !showError && failed,
  };
}

const KIND_RANK: Record<AccountActivityItem["kind"], number> = {
  session: 0,
  login: 1,
  fetch: 2,
  event: 3,
};

/** 数字时间戳归一：非有限值按 0 处理，避免 `NaN` 破坏排序。 */
function safeAt(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** 按 id 去重，保留第一条；输入顺序不变。 */
export function uniqueById<T extends { id: string }>(
  items: readonly T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/**
 * 合并四类记录，按时间倒序，最多 `limit` 条（默认 20）。
 *
 * 不改动入参，也不读时钟：同一份输入永远得到同一份输出。
 */
export function mergeAccountActivity(
  sources: AccountActivitySources,
  limit = ACCOUNT_ACTIVITY_LIMIT,
): AccountActivityItem[] {
  const sessions = uniqueById(sources.sessions ?? []);
  const history = uniqueById(sources.history ?? []);
  const fetches = uniqueById(sources.fetches ?? []);
  const events = uniqueById(sources.events ?? []);

  // 复用登录时间线的去重规则（历史行与活跃会话 UA + IP 相同时不重复出现）。
  const loginItems = mergeLoginActivity(
    sessions,
    history,
    Number.MAX_SAFE_INTEGER,
  );

  const items: AccountActivityItem[] = [
    ...loginItems.map((item): AccountActivityItem => {
      if (item.kind === "session") {
        return {
          kind: "session",
          key: item.key,
          at: safeAt(lastSeenAt(item.session)),
          session: item.session,
        };
      }
      return {
        kind: "login",
        key: item.key,
        at: safeAt(item.entry.at),
        entry: item.entry,
      };
    }),
    ...fetches.map(
      (fetch): AccountActivityItem => ({
        kind: "fetch",
        key: `fetch:${fetch.id}`,
        at: safeAt(fetch.fetched_at),
        fetch,
      }),
    ),
    ...events.map(
      (event): AccountActivityItem => ({
        kind: "event",
        key: `event:${event.id}`,
        at: safeAt(event.created_at),
        event,
      }),
    ),
  ];

  items.sort((left, right) => {
    if (left.at !== right.at) return right.at - left.at;
    if (left.kind !== right.kind) {
      return KIND_RANK[left.kind] - KIND_RANK[right.kind];
    }
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });

  const max = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : items.length;
  return items.slice(0, max);
}
