import { t } from "@/i18n";
import type { AgentUpgradeStatus } from "@/lib/agentUpgrade";
import type { ApiTokenScope } from "@/lib/apiTokens";
import type { AlertTestResult } from "@/lib/alerts";
import type {
  AgentUpgradeBatchItemStatus,
  AgentUpgradeBatchStatus,
} from "@/lib/agentUpgradeBatch";
import {
  ApiError,
  isAbortTimeoutError,
  parseErrorEnvelope,
  parseJsonBody,
} from "@/lib/apiError";
import { restorePath } from "@/lib/backup";
import type { ChainStrategy } from "@/lib/chains";
import type { ChainStatus } from "@/lib/chainHealth";
import type { ApplyWriteResponseFields } from "@/lib/applyProgress";
import {
  publicStatusMetricsPath,
  type PublicMetricRange,
} from "@/lib/publicStatusMetrics";
import { serverMetricsPath, type MetricRange } from "@/lib/serverTrend";
import { shouldPostServerIds } from "@/lib/serverIds";
import { requestTimeoutMs } from "@/lib/requestTimeout";
import type { UpdatesResponse } from "@/lib/updates";
import {
  type UsersListResponse,
  USERS_LEGACY_FETCH_LIMIT,
  usersQueryParams,
} from "@/lib/usersList";

export { ApiError } from "@/lib/apiError";

/** 后端错误响应形状：`error` 是中文兜底，`code` / `params` 可选。 */
interface ErrorBody {
  error?: string;
  code?: string;
  params?: Record<string, unknown>;
}

/**
 * 从响应体构造 ApiError：保留旧的 `error` 文案，同时带上 `code` 与
 * `params`，供 `errors.ts` 按当前语言翻译。字段类型不对时忽略。
 */
function toApiError(body: unknown, status: number): ApiError {
  const envelope = parseErrorEnvelope(body);
  return new ApiError(
    envelope.message ?? t("common.requestFailed", { status }),
    status,
    envelope.code,
    envelope.params,
  );
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
    // 普通请求 15s；写请求主控可能等「2.5s 合并窗口 + 30s ApplyResult」，
    // 用更长的 45s，避免把已保存的写当成「保存失败」。调用方自定义 signal
    // 时以调用方为准。
    signal: init?.signal ?? AbortSignal.timeout(requestTimeoutMs(init?.method)),
  });
  const text = await res.text();
  const body = parseJsonBody(
    text,
    res.status,
    t("common.requestFailed", { status: res.status }),
  );
  if (!res.ok) {
    throw toApiError(body, res.status);
  }
  return body as T;
}

/**
 * 带服务器筛选的概览请求。
 *
 * 少量 id 用 legacy `?server_ids=a,b`（旧主控兼容）；超过阈值改走 `POST`
 * + `{"server_ids":[...]}`，避开反代默认 8 KB 请求行（500 个 UUID 约 18.5 KB）。
 * 旧主控没有 POST 路由（404 / 405）时退回 legacy GET，行为与旧版一致。
 */
async function serverScopedRequest<T>(
  path: string,
  params: URLSearchParams,
  serverIds: readonly string[],
): Promise<T> {
  const ids = serverIds.map((id) => id.trim()).filter(Boolean);
  if (ids.length === 0) {
    return request<T>(`${path}?${params.toString()}`);
  }
  if (!shouldPostServerIds(ids)) {
    params.set("server_ids", ids.join(","));
    return request<T>(`${path}?${params.toString()}`);
  }
  try {
    return await request<T>(`${path}?${params.toString()}`, {
      method: "POST",
      body: JSON.stringify({ server_ids: ids }),
    });
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 404 || error.status === 405)
    ) {
      params.set("server_ids", ids.join(","));
      return request<T>(`${path}?${params.toString()}`);
    }
    throw error;
  }
}

/** 上传备份最多 5 分钟：大文件慢速网络可能超过 15 秒的普通请求超时。 */
export const UPLOAD_TIMEOUT_MS = 5 * 60_000;

/**
 * 「立即备份」（同步生成并上传到 WebDAV）的超时。
 *
 * 后端 `remote_backup::run_now` 单次 WebDAV 上传上限 300s、最多 3 次并带
 * 2s/4s 指数退避（约 906s），再加核对远端目录 / 清理旧文件；同步接口最长
 * 约 15 分钟。普通写请求 45s 会把「已上传成功」误报成失败，这里按后端
 * 上限给 16 分钟，并保留少量收尾余量。
 */
export const BACKUP_REMOTE_RUN_TIMEOUT_MS = 16 * 60_000;

/**
 * P7：上传备份文件。
 *
 * body 直接是文件字节（不套 FormData），所以不能复用 `request`：
 * 它固定发 JSON，并把响应体无条件当 JSON 读。这里单独解析，
 * 后端返回非 JSON（例如网关的 413 HTML）时回落到通用错误文案。
 */
async function uploadBinary<T>(path: string, file: Blob): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    // 超时和网络错误分开说：用户需要知道「文件没传完，不是后端拒绝」。
    if (isAbortTimeoutError(error)) {
      throw new ApiError(
        t("settings.backup.uploadTimeout", {
          seconds: Math.round(UPLOAD_TIMEOUT_MS / 1_000),
        }),
        408,
      );
    }
    throw error;
  }
  const text = await res.text();
  let body: ErrorBody | null = null;
  if (text) {
    try {
      body = JSON.parse(text) as ErrorBody;
    } catch {
      body = null;
    }
  }
  if (!res.ok) {
    throw toApiError(body, res.status);
  }
  return body as T;
}

/**
 * P7：下载备份文件。
 *
 * 不能只放一个 `<a download>`：数据库超过上限时后端返回 400 JSON，
 * 浏览器会把它当成文件下下来（或跳到一个 JSON 页面），用户看不到
 * `backup.export_too_large` 的可读原因。这里读成 Blob，成功后再触发下载，
 * 失败则把 JSON 解析成 [`ApiError`] 交给卡片展示。
 */
async function downloadBinary(path: string): Promise<BackupDownload> {
  const res = await fetch(path, { credentials: "include" });
  if (!res.ok) {
    const text = await res.text();
    let body: ErrorBody | null = null;
    if (text) {
      try {
        body = JSON.parse(text) as ErrorBody;
      } catch {
        body = null;
      }
    }
    throw toApiError(body, res.status);
  }

  const disposition = res.headers.get("Content-Disposition") ?? "";
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  return {
    blob: await res.blob(),
    filename: match?.[1]?.trim() || null,
  };
}

/**
 * P7：备份与恢复，见 docs/PLAN.md「P7：备份与恢复」。
 *
 * 备份 = 单个 SQLite 文件；恢复只落盘为待恢复文件，主控重启后才替换。
 * 后端可能暂时 404：页面按中文错误态兜底，不写 mock 数据。
 */
export interface BackupPending {
  /** 待恢复文件上传完成的 Unix 秒。 */
  uploaded_at: number;
  /** 待恢复文件大小（字节）。 */
  bytes: number;
  /** 待恢复数据库的 SHA-256（后端 4A 起返回；旧后端缺失）。 */
  sha256?: string | null;
  /** 上传归档（解密 / 解压前）的 SHA-256；旧后端缺失。 */
  archive_sha256?: string | null;
}

export interface BackupInfo {
  /** 当前数据库文件大小（字节）。 */
  db_bytes: number;
  /** 是否超过导出/异地备份上限；旧后端不返回，按 false 处理。 */
  too_large?: boolean;
  /** 导出/异地备份上限（字节）；旧后端不返回。 */
  max_bytes?: number;
  /** 非空表示已经上传、等待重启生效。 */
  pending: BackupPending | null;
}

/** `GET /api/v1/backup` 的下载结果：文件字节 + 后端给的文件名。 */
export interface BackupDownload {
  blob: Blob;
  /** `Content-Disposition` 里的文件名；缺失时由调用方兜底。 */
  filename: string | null;
}

/** 恢复后会被旧库覆盖的一项设置（before = 当前值，after = 恢复后的值）。 */
export interface RestoreSettingsDiff {
  key: string;
  before: string | number | boolean | null;
  after: string | number | boolean | null;
  /** 秘密设置：后端只给键名，before/after 为 null，前端也不展示值。 */
  secret?: boolean;
}

/** token 与现场 Agent 不一致、恢复后需要重装 Agent 或重置 token 的服务器。 */
export interface RestoreServerTokenRefresh {
  count: number;
  names: string[];
}

/** 恢复后会从当前库消失的服务器（备份里不存在）。 */
export interface RestoreRemovedServer {
  id: string;
  name: string;
  /** 稳定原因码，目前只有 `not_in_backup`。 */
  reason: string;
}

export interface RestoreServersRemoved {
  count: number;
  items: RestoreRemovedServer[];
}

export interface RestoreBackupResponse {
  restart_required: boolean;
  /** 后端可能直接带回待恢复详情；没有时前端用文件大小兜底展示。 */
  pending?: BackupPending | null;
  /** 本次恢复是否覆盖了此前已排定的待恢复备份（后端 4A 起返回）。 */
  overwritten?: boolean;
  /** 待恢复数据库的 SHA-256（与 pending.sha256 一致；旧后端缺失）。 */
  sha256?: string | null;
  /** 上传归档的 SHA-256（与 pending.archive_sha256 一致；旧后端缺失）。 */
  archive_sha256?: string | null;
  /**
   * force=true 时后端返回的中英双语提醒（中 / 英）。前端按当前语言取一半，
   * 常驻显示在待恢复提示里。
   */
  warning?: string | null;
  /** 恢复后会变化的设置；旧后端不返回（按空数组处理）。 */
  settings_diff?: RestoreSettingsDiff[];
  /** 恢复后 token 会失效的服务器；旧后端不返回（按 0 台处理）。 */
  servers_needing_token_refresh?: RestoreServerTokenRefresh;
  /** 恢复后会从当前库消失的服务器（备份里没有）；旧后端不返回（按 0 台处理）。 */
  servers_removed_by_restore?: RestoreServersRemoved;
}

/** 异地备份（WebDAV）远端目录里的一个文件。 */
export interface RemoteBackupFile {
  name: string;
  size: number;
  /** 修改时间（Unix 秒）；PROPFIND 没给该字段时为 null。 */
  modified: number | null;
}

/** `GET /api/v1/backup/remote`。 */
export interface RemoteBackupStatus {
  /** 上次成功上传的 Unix 秒；从未成功时为 null。 */
  last_success_at: number | null;
  /** 上次失败的 Unix 秒；从未失败时为 null。 */
  last_failure_at?: number | null;
  /** 最近一次失败原因（后端已对密码打码）；没有错误时为 null。 */
  last_error: string | null;
  /** 最近 30 个本产品写入的备份，最新在前。 */
  files: RemoteBackupFile[];
}

/** `POST /api/v1/backup/remote/test`：连接失败也是 200 + ok:false。 */
export interface RemoteBackupTestResult {
  ok: boolean;
  error?: string | null;
}

/** `POST /api/v1/backup/remote/run`：上传成功的结果。 */
export interface RemoteBackupRunResult {
  ok: boolean;
  file: { name: string; size: number; uploaded_at: number };
  deleted?: string[];
  files?: RemoteBackupFile[];
}

export interface SessionUser {
  id: string;
  username: string;
  role: "admin" | "user";
  short_code: string;
}

/**
 * 登录设备（会话）列表项。
 *
 * 后端只返回原始 `user_agent` / `ip` 与时间戳，设备名由前端
 * `lib/sessions.ts` 解析；`current` 由服务端按 Cookie token 哈希标记。
 */
export interface LoginSession {
  id: string;
  user_id: string;
  user_agent: string | null;
  ip: string | null;
  created_at: number;
  last_seen_at: number | null;
  expires_at: number;
  current: boolean;
}

export interface RevokeSessionResponse {
  ok: true;
  /** 被踢的是当前会话：Cookie 已由后端清除，前端应跳登录页。 */
  current: boolean;
}

export interface RevokeOtherSessionsResponse {
  ok: true;
  revoked: number;
}

/**
 * 一次成功的订阅拉取（`GET /api/v1/me/subscription/fetches`）。
 *
 * `client` 是后端白名单值（clash / singbox / v2rayn / shadowrocket /
 * browser / other）；`is_new_client` 由后端按该用户完整历史计算，前端只
 * 在严格 `true` 时显示「新客户端」，不做本地推断。
 */
export interface SubscriptionFetch {
  id: string;
  /** 拉取时间（Unix 秒）。 */
  fetched_at: number;
  ip: string | null;
  /** 客户端类型；未知值由展示层回落到 other 文案。 */
  client: string;
  /** 本次实际渲染的导出器 id。 */
  target: string;
  is_new_client: boolean;
}

/** `GET /api/v1/me/subscription/fetches?limit=50`。 */
export interface SubscriptionFetchesResponse {
  /** 全量历史里最近一次拉取（不只是本页第一条）；从未拉取为 null。 */
  last_fetched_at: number | null;
  /** 最新在前。 */
  items: SubscriptionFetch[];
}

/**
 * 一次成功登录的明细（`GET /api/v1/me/login-history`）。
 *
 * `browser` / `os` 是后端解析结果，解析不出时可能是 null；`is_new_ip`
 * 表示该用户第一次从这个 IP 登录，同样严格只在 `true` 时显示标记。
 */
export interface LoginHistoryEntry {
  id: string;
  /** 登录时间（Unix 秒）。 */
  at: number;
  ip: string | null;
  user_agent: string | null;
  browser: string | null;
  os: string | null;
  is_new_ip: boolean;
  /**
   * 首次在这台设备（User-Agent）上登录时为 `true`。
   * 后端已提供该字段；旧后端缺失时按 `undefined` 处理，前端只认严格 `true`。
   */
  is_new_device?: boolean;
}

/** `GET /api/v1/me/login-history?limit=50`，最新在前。 */
export interface LoginHistoryResponse {
  items: LoginHistoryEntry[];
}

/**
 * `GET /api/v1/me/security/subscription-alert`：订阅泄露预警。
 *
 * 后端只给判定与计数，文案全部由前端 i18n 负责。`suspected` 为严格
 * `true` 才展示预警条；`reasons` 是原因码（如 `multiple_ips` /
 * `crawler_ua`），未知码原样展示。
 */
export interface SubscriptionAlert {
  suspected: boolean;
  /** `warning` / `info`；当前两种原因都是 warning，旧后端可能缺失。 */
  level?: "info" | "warning";
  reasons: string[];
  /** 多 IP 判定的滑动窗口（秒），后端当前为 600（10 分钟）。 */
  window_seconds: number;
  /** 该窗口内的最大不同 IP 数（同一 IP 只算一次，NULL 不计）。 */
  distinct_ips: number;
  /** 近 24 小时的拉取行数（与上面的 10 分钟窗口不是同一口径）。 */
  fetch_count: number;
  /** 近 24 小时最近一次拉取（Unix 秒）；从未拉取为 null。 */
  last_fetched_at: number | null;
}

/**
 * P14.5：用户通知 Bot 的四类偏好，与后端 `NotificationKind` 一一对应。
 * 后端没有偏好行时使用默认值：renewal / login_new_ip / enforcement 开，leak 关。
 */
export type TelegramPrefKind =
  | "renewal"
  | "login_new_ip"
  | "enforcement"
  | "leak";

export type TelegramPrefs = Record<TelegramPrefKind, boolean>;

/** `GET /api/v1/me/telegram`：只返回会话用户自己的绑定，chat id 永远打码。 */
export interface MeTelegram {
  bound: boolean;
  /** Bot 里设置的 Telegram 用户名；没有时为 null。 */
  username: string | null;
  /** 打码后的 chat id（形如 `-10***90`）；未绑定时为 null。 */
  chat_masked: string | null;
  prefs: TelegramPrefs;
}

/** `POST /api/v1/me/telegram/bind-code`：10 分钟、单次使用的绑定码。 */
export interface TelegramBindCode {
  code: string;
  deep_link: string;
  /** Unix 秒。 */
  expires_at: number;
}

/** `PATCH /api/v1/me/telegram/prefs`：返回该用户最新的四类偏好。 */
export interface TelegramPrefsResponse {
  ok?: boolean;
  prefs: TelegramPrefs;
}

/** `DELETE /api/v1/me/telegram`：解绑当前用户的 chat。 */
export interface TelegramUnbindResponse {
  ok?: boolean;
  bound?: boolean;
  /** 本次是否真的删掉了一条绑定（幂等解绑时为 0）。 */
  removed?: number;
}

export interface Health {
  status: string;
  /** 旧主控会带版本；新主控只在已认证的 `/api/v1/version` 返回。 */
  version?: string;
  /** 面板名称（公开接口，登录页在未鉴权时也要显示）。 */
  panel_name?: string;
}

/**
 * 公开状态页的趋势序列（后端新字段；旧后端不返回）。
 *
 * 四个数组按 **index 对齐**：`t[i]` 对应 `rate_rx_bps[i]` / `rate_tx_bps[i]` /
 * `latency_ms[i]`。`null` = 该采样点没有数据 —— 前端断线，绝不用 0 填补；
 * 整组缺失或全是 null 时，迷你图显示「数据收集中」而不是一条 0 的平线。
 *
 * 字段全部可选：旧后端、或后端某条序列暂时算不出来时，前端按空态处理。
 */
export interface PublicStatusSeries {
  /** 窗口长度（秒），契约里是 3600。 */
  window_secs?: number;
  /** 采样步长（秒），契约里是 300。 */
  step_secs?: number;
  /** 采样时间（Unix 秒，升序）。 */
  t?: number[];
  /** 全站在线机器下行的合计速率（字节/秒）；单点可缺。 */
  rate_rx_bps?: (number | null)[];
  /** 全站在线机器上行的合计速率（字节/秒）；单点可缺。 */
  rate_tx_bps?: (number | null)[];
  /** 全站在线机器的平均延迟（毫秒）；单点可缺。 */
  latency_ms?: (number | null)[];
}

/** P10：公开状态页的汇总数字，字段本身即白名单。 */
export interface PublicStatusSummary {
  servers_total: number;
  servers_online: number;
  nodes_total: number;
  traffic_today: number;
  traffic_month: number;
  /**
   * 主控所在国家/地区（ISO 3166-1 alpha-2）。
   *
   * 只有管理员打开「公开主控位置」且有效国家非空时后端才返回；否则为
   * `null` / 缺失。旧后端不返回该字段，前端按「未公开」处理，不画连线。
   */
  master_country_code?: string | null;
}

/** P10：公开状态页的单个小时桶；没有采样的小时为 null。 */
export interface PublicStatusBucket {
  /** 小时起点（Unix 秒，整点）。 */
  ts: number;
  /** 该小时内的平均在线比例，0..1。 */
  online_ratio: number;
}

/**
 * 公开状态页的单日桶（`buckets_7d`）；整日没有采样时为 null。
 * 后端另一条 lane 新增；旧后端不返回整个字段，前端必须容忍。
 */
export interface PublicStatusDayBucket {
  /** 业务日 `YYYY-MM-DD`。 */
  day: string;
  /** 当天的在线比例，0..1；当天没有采样时为 null（不是 0）。 */
  online_ratio: number | null;
  /** 当天的采样数；没有采样是 0，旧后端可能缺失。 */
  samples?: number | null;
}

/**
 * 公开状态页的 6 小时段桶（`buckets_7d_6h`）：7 天 × 4 段 = 固定 28 项。
 *
 * 与 `buckets_7d` 同窗口、纯增量字段；旧后端不返回整个字段，前端必须容忍
 * 并回退到日桶。段内没有采样时 `online_ratio` 为 null、`samples` 为 0。
 */
export interface PublicStatusSegmentBucket {
  /** 段所属的 UTC+8 业务日 `YYYY-MM-DD`。 */
  day: string;
  /** 段起点（UTC Unix 秒）；UTC+8 下固定是 00:00 / 06:00 / 12:00 / 18:00。 */
  start_ts: number;
  /** 段内在线比例，0..1；段内没有采样时为 null（不是 0）。 */
  online_ratio: number | null;
  /** 段内采样数；没有采样是 0，旧后端可能缺失。 */
  samples?: number | null;
}

/**
 * P10：公开状态页里的一台服务器。只包含白名单字段，不含地址与 token；
 * `load1` / `mem_*` / `disk_*` / `uptime_secs` / `last_seen` 可能在离线或
 * 从未上报时为 null。
 */
export interface PublicStatusServer {
  id: string;
  name: string;
  online: boolean;
  xray_running: boolean | null;
  load1: number | null;
  /**
   * CPU 使用率 0–100；`null` / 缺失 = 未知（旧主控不带，或这轮没采到）。
   * 0 是有效读数（确实空闲），不能和未知混成一档。
   */
  cpu_percent?: number | null;
  mem_used: number | null;
  mem_total: number | null;
  disk_used: number | null;
  disk_total: number | null;
  uptime_secs: number | null;
  last_seen: number | null;
  /**
   * 最近一次心跳算出的当前速率（字节/秒）。
   * null = 旧 Agent 未上报、首次心跳、或计数回绕被丢弃；显示 `—`，不是 `0 B/s`。
   */
  net_rx_bps?: number | null;
  /** 同 `net_rx_bps`，发送方向。 */
  net_tx_bps?: number | null;
  /**
   * Agent 上报的累计接收字节（自开机以来，非 lo 网卡）。
   * null = 没有心跳数据；服务器重启后计数会归零，页面标注「自开机以来」。
   */
  net_rx_bytes?: number | null;
  /** 同 `net_rx_bytes`，发送方向。 */
  net_tx_bytes?: number | null;
  /**
   * Agent 到公网探测目标的 TCP 握手 RTT（毫秒）。
   * null = 这轮探测失败或旧 Agent 不上报；前端不显示该项。
   */
  latency_ms: number | null;
  /** 管理员填写的国家/地区代码（ISO 3166-1 alpha-2）；未填写为 null。 */
  country_code: string | null;
  /** Agent 上报的发行版名称；旧 Agent 或读不到为 null。 */
  os_name: string | null;
  /** Agent 上报的发行版版本；旧 Agent 或读不到为 null。 */
  os_version: string | null;
  /** Agent 上报的虚拟化类型；裸机或读不到为 null。 */
  virt: string | null;
  /** Agent 上报的 CPU 架构；旧 Agent 为空串。 */
  arch: string;
  /** 0..1，窗口内没有采样时为 null。 */
  uptime_24h: number | null;
  /** 0..1，窗口内没有采样时为 null。 */
  uptime_7d: number | null;
  /** 固定 24 个元素，从最早的小时到当前小时。 */
  buckets_24h: (PublicStatusBucket | null)[];
  /**
   * 近 24 小时**精确**累计中断分钟数。`null` = 后端明确说没有数据；
   * 字段缺失 = 旧后端，前端回落到按小时近似的 `buckets_24h`。
   * 这条 lane 的契约：null 显示 `—`，绝不能显示「0 分钟」。
   */
  outage_minutes_24h?: number | null;
  /** 首次接入时间（Unix 秒）；用于「已运行 N 天」。旧后端缺失。 */
  first_seen_at?: number | null;
  /** 承载的入站数量（只有数量，不含端口 / 协议 / tag）；旧后端缺失。 */
  inbound_count?: number | null;
  /** 近 7 个业务日的可用率（旧 → 新）；整日为 null 表示当天无采样。 */
  buckets_7d?: (PublicStatusDayBucket | null)[];
  /**
   * 近 7 个业务日的 6 小时段可用率（旧 → 新，固定 28 项 = 7 天 × 4 段）。
   * 旧后端不返回该字段，卡片回退到 `buckets_7d`（7 格）。
   */
  buckets_7d_6h?: (PublicStatusSegmentBucket | null)[];
  /**
   * 近 24 小时的逐小时趋势（1h 粒度），形状与 `series` 相同。
   * ① 的当前速率下方画一条 20px 迷你趋势，③ 取 `latency_ms` 做延迟趋势小字。
   */
  series_24h?: PublicStatusSeries | null;
  /**
   * 所属分组；未分组为 null。旧后端不返回该字段（也能据此隐藏分组筛选）。
   */
  group_name?: string | null;
  /**
   * 套餐到期日 `YYYY-MM-DD`（UTC+8 业务日）；旧后端 / 未绑定套餐时为
   * undefined 或 null。与 `price_cents` / `currency` / `billing_cycle`
   * 一起决定卡片第三组是否渲染：任一缺失则整组不显示。
   */
  paid_until?: string | null;
  /** 套餐价格（单位「分」）；旧后端可能缺失。 */
  price_cents?: number | null;
  /** 币种代码（`CNY` / `USD` / `EUR` …）；旧后端可能缺失。 */
  currency?: string | null;
  /** 计费周期：`monthly` / `yearly` / `once`；旧后端可能缺失。 */
  billing_cycle?: string | null;
  /**
   * 计费周期数量（1–1200）；与 `billing_cycle_unit` 成对。
   * 旧后端 / 旧数据没有这两个字段，前端回落到 `billing_cycle`。
   */
  billing_cycle_count?: number | null;
  /** 计费周期单位：`month` / `year` / `once`；与数量成对。 */
  billing_cycle_unit?: string | null;
  /**
   * 管理员关闭了「公开到期与价格」。`true` 时卡片显示「未公开」，
   * 与「未配置」不同；旧后端不返回该字段，按未隐藏处理。
   */
  billing_hidden?: boolean | null;
}

/** 公开状态页的分组聚合；`name = null` 是未分组。 */
export interface PublicStatusGroup {
  name: string | null;
  servers: number;
  online: number;
  /** 0..1，窗口内没有采样时为 null。 */
  uptime_24h: number | null;
}

/**
 * 管理端「公开节点」白名单里的一台服务器。
 *
 * 与公开页的 `PublicStatusServer` 不同：这里包含**未公开**的节点，
 * 只用于设置页勾选，不含 token / 地址等敏感字段。
 */
export interface PublicStatusServerChoice {
  id: string;
  name: string;
  online: boolean;
  /** 当前是否出现在公开页；旧后端可能不返回，按未公开处理。 */
  public_visible: boolean;
}

export interface PublicStatusServersResponse {
  items: PublicStatusServerChoice[];
}

/** `PUT /api/v1/public-status/servers` 的结果：公开 / 隐藏的台数。 */
export interface UpdatePublicStatusServersResponse {
  visible: number;
  hidden: number;
}

/** P10：`GET /api/v1/public/status`，无需登录。 */
export interface PublicStatus {
  panel_name: string;
  /** 生成时间（Unix 秒）。 */
  generated_at: number;
  /**
   * 管理员是否整体隐藏了到期与价格。后端实际把该字段放在顶层（一个全局设置），
   * 任务契约也允许每台服务器各带一份；查询层会把顶层值合并到每台服务器，
   * 页面只认 `PublicStatusServer.billing_hidden`。旧后端不返回。
   */
  billing_hidden?: boolean;
  summary: PublicStatusSummary;
  servers: PublicStatusServer[];
  /** 旧后端可能不返回；页面据此决定是否画分组聚合。 */
  groups?: PublicStatusGroup[];
  /**
   * 最近一小时的趋势序列（hero 迷你图用）；旧后端不返回。
   * 缺失时速率 / 延迟两张图进空态，可用率图仍可由 `buckets_24h` 现算。
   */
  series?: PublicStatusSeries | null;
}

/**
 * 公开详情里受设置开关控制的 24 小时资源趋势（`metrics_24h`）。
 *
 * 后端固定 288 个 5 分钟桶（24h × 60 / 5），所有数组与 `t` 按下标对齐。
 * 数值为 `null` 表示该桶没有采样，前端断线，绝不用 0 填补；`0` 是有效读数。
 * `conn_count` / `process_count` 只有管理员打开「公开连接 / 进程趋势」时才出现，
 * 否则整个键缺失（不是空数组）；`metrics_24h` 本身为 `null` 表示总开关关闭。
 *
 * 字段全部可选：旧后端不返回，或后端暂时算不出某条序列时按空态处理。
 */
export interface PublicMetrics24h {
  /** 桶宽（秒），契约里是 300。 */
  step_secs?: number;
  /** 窗口起点（Unix 秒）；等于 `t[0]`。 */
  start?: number;
  /** 288 个 5 分钟桶起点（Unix 秒，升序）。 */
  t?: number[];
  /** 桶内 CPU 使用率均值（0–100）；单点可缺。 */
  cpu_percent?: (number | null)[];
  /** 桶内 1 分钟负载均值；没有在线采样时为 null。旧后端不返回该字段。 */
  load1?: (number | null)[];
  /** 桶内在线采样平均下行速率（字节/秒）；没有采样时为 null。 */
  rx_bps?: (number | null)[];
  /** 桶内在线采样平均上行速率（字节/秒）；没有采样时为 null。 */
  tx_bps?: (number | null)[];
  /** 桶内已用内存均值（字节）。 */
  mem_used?: (number | null)[];
  /** 桶内内存总量均值（字节）。 */
  mem_total?: (number | null)[];
  /** 桶内已用磁盘均值（字节）。 */
  disk_used?: (number | null)[];
  /** 桶内磁盘总量均值（字节）。 */
  disk_total?: (number | null)[];
  /** 桶内连接数均值；仅第二个开关打开时存在。 */
  conn_count?: (number | null)[];
  /** 桶内进程数均值；仅第二个开关打开时存在。 */
  process_count?: (number | null)[];
}

/**
 * `GET /api/v1/public/status/:id`：单机详情。
 *
 * 列表接口不再返回每台的 `series_24h`，详情页改为调用这里；`server` 与列表
 * 里的 `PublicStatusServer` 同形，顶层 `series_24h` 是该机 24 小时序列，
 * `metrics_24h` 是受设置开关控制的 24 小时资源趋势（关闭时为 `null`）。
 * 旧后端还没有这个接口时会 404，详情页回落到列表数据，不视为错误。
 */
export interface PublicStatusDetail {
  server: PublicStatusServer;
  series_24h?: PublicStatusSeries | null;
  metrics_24h?: PublicMetrics24h | null;
  /**
   * 页头字段的可选扩展：新后端若在详情里一并返回面板名 / 生成时间，
   * 详情页优先使用，避免额外请求。旧后端缺失时页面用 `/api/v1/health`
   * 与本机最近成功响应时间兜底。
   */
  panel_name?: string;
  generated_at?: number;
  /** 顶层费用可见性；旧后端只在列表里返回，详情页按需合并到 server。 */
  billing_hidden?: boolean;
}

/**
 * `GET /api/v1/public/status/{id}/metrics?range=…`：任意时间范围资源趋势。
 *
 * 数组形状与 [`PublicMetrics24h`] 相同，点数随 range 变化（60/72/288/168/120）。
 * `range` 是后端回显，旧代理 / 中间层可能丢掉，调用方不依赖它。
 * 旧后端没有该端点：404 表示「能力未上线」，前端退回 `metrics_24h` 并禁用
 * 其它范围；500 / 网络错误仍是可重试的失败。
 */
export interface PublicStatusMetrics extends PublicMetrics24h {
  range?: string;
}

/**
 * `GET /api/v1/public/site`：面板对外展示的联系方式与公告，无需登录。
 *
 * 后端可能还没上线该端点（404）；调用方一律退化成纯文本「联系管理员」，
 * 不产生死链。字段为空串 / null 都表示未配置。
 */
export interface PublicSiteContact {
  telegram?: string | null;
  email?: string | null;
  url?: string | null;
  note?: string | null;
}

/** `announcement_updated_at` 后端用 Unix 秒；兼容 ISO 字符串与毫秒。 */
export interface PublicSiteAnnouncement {
  text?: string | null;
  level?: string | null;
  updated_at?: number | string | null;
}

export interface PublicSite {
  contact?: PublicSiteContact | null;
  announcement?: PublicSiteAnnouncement | null;
}

/** 主控生成的 Agent 运维命令；`install` 只在创建/重置后返回一次。 */
export interface ServerCommands {
  install: string | null;
  /** 回环安装地址提示（仅本机可达）；非回环为 null。 */
  install_warning?: string | null;
  upgrade: string;
  uninstall: string;
  stop: string;
  restart: string;
}

/** Agent 上报的一块网卡；`addresses` 是该网卡上的 IP。 */
export interface ServerInterface {
  name: string;
  addresses: string[];
}

/** 最近一次受管文件应用结果；`ok` / `partial` / `failed`，NULL = 从未上报。 */
export type ServerApplyStatus = "ok" | "partial" | "failed";

/** `partial` 的结构化详情；`effective_count` 是后端派生值（= effective.length）。 */
export interface ServerApplyPartial {
  stage: string;
  effective: string[];
  effective_count: number;
  total: number;
}

/**
 * `GET /api/v1/servers/{id}/metrics?range=…` 的管理端历史指标。
 *
 * `t` 与十条数值数组等长，`t[i]` 是该桶的起点（Unix 秒）；空桶为 `null`，
 * 不是 0。窗口与步长由后端按 range 固定（1h→60s、24h→300s、7d→1h、
 * 30d→6h、90d→24h），前端不再二次下采样。
 */
export interface ServerMetrics {
  start: number;
  end: number;
  step_secs: number;
  t: number[];
  cpu_percent: (number | null)[];
  load1: (number | null)[];
  mem_used: (number | null)[];
  mem_total: (number | null)[];
  disk_used: (number | null)[];
  disk_total: (number | null)[];
  rx_bps: (number | null)[];
  tx_bps: (number | null)[];
  conn_count: (number | null)[];
  process_count: (number | null)[];
}

export interface Server {
  id: string;
  name: string;
  address: string;
  xray_mode: string;
  status: "online" | "offline";
  last_seen_at: number | null;
  config_version: number;
  created_at: number;

  /**
   * 受管文件两阶段提交的最近一次结果。旧后端 / 从未上报时字段可能缺失或为
   * null；`ok` 与 null 都不显示应用结果徽标。
   */
  apply_status?: ServerApplyStatus | null;
  /** `ApplyResult.error` 原文；失败时原样展示，不加工。 */
  apply_error?: string | null;
  /** Agent 上报的配置版本。 */
  apply_version?: number | null;
  /** 主控收到结果的时间（Unix 秒）。 */
  apply_at?: number | null;
  /** 仅 `partial` 时非 null。 */
  apply_partial?: ServerApplyPartial | null;

  /** 分组名；null = 未分组。旧后端可能不返回该字段。 */
  group_name?: string | null;
  /** 是否出现在公开状态页。旧后端可能不返回该字段。 */
  public_visible?: boolean;
  /** 是否在公开状态页展示费用与到期。旧后端可能不返回该字段。 */
  public_billing_visible?: boolean;
  /** 该服务器的节点总数（含停用节点）；只读聚合，旧后端可能缺失。 */
  node_count?: number;
  /** 其中已启用的节点数；只读聚合，旧后端可能缺失。 */
  node_enabled_count?: number;
  /** 去重后的协议，按节点数降序、最多 4 个；只读聚合，旧后端可能缺失。 */
  node_protocols?: string[];
  /** Agent 运维命令；旧后端可能不返回该字段。 */
  commands?: ServerCommands;

  /* 以下字段来自 Agent 心跳；从未连过的服务器整组为 null。 */
  agent_version: string | null;
  /**
   * 最近一次成功握手接纳的 Agent 身份（协议 38）。旧后端可能不返回这三个
   * 字段；旧 Agent / 从未握手时为 null。`agent_boot_id` 只留作诊断，不在
   * 详情里单独展示。
   */
  agent_hostname?: string | null;
  agent_instance_id?: string | null;
  agent_boot_id?: string | null;
  /** P4：是否允许主控向该服务器下发 Agent 升级；默认关闭。 */
  allow_agent_upgrade: boolean;
  /** P4：期望的 Agent 版本；null 表示当前没有待执行的升级。 */
  agent_target_version: string | null;
  /**
   * 最近一次待处理升级的错误原文（例如 Agent 校验升级包失败）；无待升级、
   * 尚无失败或旧后端未提供时为 null。与 `agent_upgrade_phase` 一起用于
   * 待升级行的失败提示；缺失时按「无错误」处理。
   */
  agent_upgrade_error?: string | null;
  /** 最近一次待处理升级的阶段（如 waiting_ack / stabilizing）；无则为 null。 */
  agent_upgrade_phase?: string | null;
  xray_running: boolean | null;
  nginx_running: boolean | null;
  /** 1 分钟平均负载。 */
  load1: number | null;
  mem_used: number | null;
  mem_total: number | null;
  disk_used: number | null;
  disk_total: number | null;
  uptime_secs: number | null;
  /** Agent 到公网探测目标的 TCP 握手 RTT（毫秒）；null = 未上报或探测失败。 */
  latency_ms: number | null;
  /**
   * 当前接收速率（字节/秒），由两次心跳的累计字节差 / 时间差算出。
   * null = 旧 Agent / 首次心跳 / 计数回绕被丢弃；页面必须显示 `—`，
   * 不能显示 0。**只用于展示，不参与计费。**
   */
  net_rx_bps?: number | null;
  /** 当前发送速率（字节/秒）；null 的含义同 `net_rx_bps`。 */
  net_tx_bps?: number | null;
  /** 最后一次心跳的 Unix 秒。 */
  health_at: number | null;
  /** Agent 上报的 CPU 架构；空串 = 未知。 */
  arch: string;
  /**
   * 服务器上是否安装了 realm（realm 转发引擎必需）。
   * true = 已安装；false = 明确未安装；null / 缺失 = 旧 Agent 未上报。
   * 这是静态环境事实，与规则运行时的 `runtime.error` 是两回事。
   */
  realm_available?: boolean | null;
  /**
   * 服务器上是否有可用的 nftables（`nft` 存在且 Agent 有 CAP_NET_ADMIN）。
   * true = 可用；false = 明确不可用；null / 缺失 = 旧 Agent 未上报。
   */
  nftables_available?: boolean | null;
  /**
   * 服务器上的 Agent 是否支持 P16 tunnel 引擎。
   * 只有明确 `true` 才能参与 tunnel 链；`false` / `null` / 缺失都按不支持处理。
   */
  tunnel_available?: boolean | null;
  /** Agent 从 /etc/os-release 读到的发行版名称；null = 旧 Agent 或读不到。 */
  os_name: string | null;
  /** Agent 从 /etc/os-release 读到的版本号；null = 旧 Agent 或读不到。 */
  os_version: string | null;
  /** Agent 探测到的虚拟化类型；null = 裸机或读不到。 */
  virt: string | null;
  /** 管理员填写的国家/地区代码（ISO 3166-1 alpha-2）；null = 未填写。 */
  country_code: string | null;
  /**
   * 允许的端口范围（含边界）：两个都 null = 不限制，节点端口与链的自动分配
   * 可以落在 1–65535 的任意端口。旧后端可能不返回该组字段。
   */
  port_start?: number | null;
  port_end?: number | null;
  /**
   * 在范围之外额外允许的端口（1–65535）。新后端总是返回升序去重后的数字
   * 数组，未配置为 `[]`；旧后端可能不返回该字段，因此按可选处理。
   */
  port_allow?: number[];
  /** 内网地址（如 10.0.0.2）；null / 缺失 = 未填写，链不能启用内网转发。 */
  internal_address?: string | null;
  /**
   * 选中的网卡名；null = 不限制。旧后端可能不返回该字段，
   * 页面用 `lib/nic.ts` 统一归一化。
   */
  nic_name?: string | null;
  /**
   * 费用与到期（可选公开展示数据，见 `crates/domain/src/billing.rs`）：
   * 填了会出现在公开状态页，四个字段互相独立。旧后端可能整组缺失。
   *
   * 计费周期拆成「数量 + 单位」；旧后端只有派生的 `billing_cycle`，前端回落。
   */
  paid_until?: string | null;
  /** 价格（分）；0 是合法的「免费」，null = 未填写。 */
  price_cents?: number | null;
  /** 3 位大写币种代码（如 CNY / USD / EUR）。 */
  currency?: string | null;
  /** 计费周期：monthly / yearly / once（旧派生字段，保留兼容）。 */
  billing_cycle?: string | null;
  /** 计费周期数量（1–1200）；与 `billing_cycle_unit` 成对，旧后端缺失。 */
  billing_cycle_count?: number | null;
  /** 计费周期单位：month / year / once；旧后端缺失。 */
  billing_cycle_unit?: string | null;
  /** Agent 最近一次上报的网卡；缺失 = 旧后端从未上报。 */
  interfaces?: ServerInterface[];
  /** 该服务器还未上报过网卡时为 true。 */
  nic_unverified?: boolean;
}

export interface CreateServerInput {
  name: string;
  address: string;
  xray_mode: string;
  /** ISO 3166-1 alpha-2；省略或空串 = 不填。 */
  country_code?: string;
  /** 分组名；省略或 null = 未分组。 */
  group_name?: string | null;
  /** 端口范围起点；省略 / null = 不限制。 */
  port_start?: number | null;
  /** 端口范围终点；省略 / null = 不限制。 */
  port_end?: number | null;
  /** 额外允许的端口；省略 = 没有额外端口。 */
  port_allow?: number[];
  /** 网卡名；省略 / null = 不限制。 */
  nic_name?: string | null;
  /** 费用与到期：省略 / null = 不填写；填了会公开在状态页。 */
  paid_until?: string | null;
  price_cents?: number | null;
  currency?: string | null;
  /** 旧派生字段；新契约同时发数量与单位，两者留空时一并发 null。 */
  billing_cycle?: string | null;
  /** 计费周期数量（1–1200）；与 `billing_cycle_unit` 成对。 */
  billing_cycle_count?: number | null;
  /** 计费周期单位：month / year / once。 */
  billing_cycle_unit?: string | null;
  /** 省略 = 不公开；只有显式 true 才出现在公开状态页。 */
  public_visible?: boolean;
  /** 省略 = 不展示费用与到期；只有显式 true 才公开。 */
  public_billing_visible?: boolean;
}

export interface UpdateServerInput {
  /** 服务器名称；空串 / 纯空白被后端拒绝，最多 64 个字符。 */
  name?: string;
  /** 服务器地址；空串 / 纯空白被后端拒绝。 */
  address?: string;
  /** 是否允许向这台服务器下发 Agent 升级。 */
  allow_agent_upgrade?: boolean;
  /** 是否在公开状态页显示；缺省 = 不改。 */
  public_visible?: boolean;
  /** 是否在公开状态页显示费用与到期；缺省 = 不改。 */
  public_billing_visible?: boolean;
  /** ISO 3166-1 alpha-2；空串 = 清空。 */
  country_code?: string;
  /** 分组名；null = 清空分组。 */
  group_name?: string | null;
  /** 端口范围起点；显式 null = 不限制。 */
  port_start?: number | null;
  /** 端口范围终点；显式 null = 不限制。 */
  port_end?: number | null;
  /** 额外允许的端口；空数组 = 没有额外端口。 */
  port_allow?: number[];
  /** 内网地址；空串 / null = 清空。 */
  internal_address?: string | null;
  /** 网卡名；null = 不限制。 */
  nic_name?: string | null;
  /** 到期日；缺省 = 不改，null = 清空，值 = 覆盖。 */
  paid_until?: string | null;
  /** 价格（分）；缺省 = 不改，null = 清空，值 = 覆盖。 */
  price_cents?: number | null;
  /** 币种；缺省 = 不改，null = 清空，值 = 覆盖。 */
  currency?: string | null;
  /** 计费周期；缺省 = 不改，null = 清空，值 = 覆盖。 */
  billing_cycle?: string | null;
  /** 计费周期数量；缺省 = 不改，null = 清空，值 = 覆盖。 */
  billing_cycle_count?: number | null;
  /** 计费周期单位；缺省 = 不改，null = 清空，值 = 覆盖。 */
  billing_cycle_unit?: string | null;
}

export interface CreateServerResponse {
  server: Server;
  token: string;
  install_command: string;
  /** 回环安装地址提示（仅本机可达）；非回环为 null。 */
  install_warning?: string | null;
}

/** `POST /api/v1/servers/{id}/token`：旧 token 立即失效，返回新的安装命令。 */
export interface ResetServerTokenResponse {
  token: string;
  install_command: string;
  /** 回环安装地址提示（仅本机可达）；非回环为 null。 */
  install_warning?: string | null;
}

/**
 * P4：Agent 自升级，见 docs/PLAN.md「P4：Agent 自升级」。
 *
 * `agent_target_version` 是服务器上的期望版本，`AgentUpgrade` 是一次升级的
 * 流水；`status = pending` 时列表会每 15 秒刷新，直到 Agent 回报结果。
 */
export interface AgentUpgrade {
  id: string;
  server_id: string;
  from_version: string;
  to_version: string;
  /** 后端未来新增状态时前端按 unknown 兜底。 */
  status: AgentUpgradeStatus;
  /** 第一次看到目标版本心跳的时间；稳定窗口从这里起算。 */
  confirmed_at?: number | null;
  /**
   * 派生阶段：waiting_ack（等新版本上线）/ stabilizing（已 Ack，稳定观察中）/
   * succeeded / failed / cancelled。旧后端可能没有该字段。
   */
  phase?: string | null;
  /** 失败原因；非失败状态通常为空串。 */
  error: string;
  created_at: number;
  updated_at: number;
}

export interface AgentUpgradeInput {
  /**
   * 目标版本；空串表示「使用最新版本」。
   * 前端目前拿不到版本列表，UI 不猜版本号，只把用户输入原样上报。
   */
  version: string;
}

/**
 * P5：批量 Agent 升级，见 docs/PLAN.md「P5：批量 Agent 升级」。
 *
 * 批量层只排队，真正的下载/校验/回滚仍复用单台升级流水；
 * `item.upgrade_id` 在触发后回填，可用于跳回单台升级记录。
 * 后端可能暂时没有这组接口，页面按 404 兜底成「尚未就绪」。
 */
export interface AgentUpgradeBatch {
  id: string;
  /** 各台起始版本可能不同，后端默认留空。 */
  from_version: string;
  to_version: string;
  status: AgentUpgradeBatchStatus;
  /** 后端目前序列化为 0/1，展示层用 Boolean() 归一。 */
  stop_on_failure: boolean | number;
  /** 同时执行的台数，被后端夹在 1–5。 */
  concurrency: number;
  created_at: number;
  updated_at: number;
}

export interface AgentUpgradeBatchItem {
  server_id: string;
  server_name: string;
  /** 触发时 Agent 上报的版本；从未上报过为 null。 */
  agent_version: string | null;
  status: AgentUpgradeBatchItemStatus;
  /** 失败原因；非失败状态通常为空串。 */
  error: string;
  /** 触发后回填的单台升级 id；尚未触发时为 null。 */
  upgrade_id: string | null;
}

export interface CreateAgentUpgradeBatchInput {
  /** 必须全部是已开启「允许下发升级」的服务器；后端限制 ≤ 50 台。 */
  server_ids: string[];
  /** 省略或空串表示「最新版本」。 */
  version?: string;
  /** 默认 true：任意一台失败后剩余排队项标记 skipped。 */
  stop_on_failure?: boolean;
}

/** 批次详情：批次本身 + 每台服务器的排队/执行结果。 */
export interface AgentUpgradeBatchDetail {
  batch: AgentUpgradeBatch;
  items: AgentUpgradeBatchItem[];
}

/** 断流 / 恢复事件；管理员接口，按时间倒序返回。 */
export type EnforcementEventKind = "removed" | "restored";
/** 事件确认状态：pending 等 Agent 确认，不混进默认的 applied 列表。 */
export type EnforcementEventStatus = "applied" | "pending" | "superseded" | "expired";

export interface EnforcementEvent {
  id: string;
  kind: EnforcementEventKind;
  user_id: string;
  username: string;
  server_id: string;
  server_name: string;
  /** exhausted / expired / disabled / recovered，未知值原样展示。 */
  reason: string;
  /** 后端生成的中文句子，直接展示。 */
  message: string;
  /** Unix 秒。 */
  created_at: number;
  /** 旧主控不返回这些字段；按可选处理。 */
  status?: EnforcementEventStatus;
  /** 发布该事件时的期望态版本（pending 必填口径）。 */
  config_version?: number | null;
  applied_at?: number | null;
}

export interface EnforcementEventCounts {
  applied: number;
  pending: number;
  superseded: number;
  expired: number;
}

export interface EnforcementEventsResponse {
  status?: EnforcementEventStatus;
  items: EnforcementEvent[];
  counts?: EnforcementEventCounts;
}

/**
 * 审计日志条目；管理员专用，按时间倒序返回。
 *
 * `detail` 后端已解析成 JSON 对象（解析失败时退化为原始字符串），
 * 前端不需要再 parse；变更摘要由页面从它里面提取。
 */
export interface AuditEntry {
  id: string;
  actor_id: string | null;
  actor_name: string | null;
  /** 形如 `user.create` / `package.update`；未知值原样展示。 */
  action: string;
  /** 被操作对象的 id；`settings` 这类没有单行 id 的是固定字符串。 */
  target: string | null;
  detail: unknown;
  /** Unix 秒。 */
  created_at: number;
}

/**
 * 审计列表查询参数（全部走服务端）。
 *
 * 只传 `limit` 时与旧接口等价：取最新的 N 条。
 */
export interface AuditListQuery {
  limit: number;
  /** 上一页返回的 `next_before`（记录 id 或 Unix 秒时间戳）；不传表示第一页。 */
  before?: string | null;
  /** 动作前缀；逗号分隔表示多个前缀（服务端按 OR 处理）。 */
  action?: string | null;
  /** 操作者用户名子串。 */
  actor?: string | null;
  /** 目标 id / 固定名字串的子串。 */
  target?: string | null;
}

/** 审计分页响应；`next_before` 为 null 表示没有更早的记录了。 */
export interface AuditPage {
  items: AuditEntry[];
  next_before: string | null;
}

/**
 * P2：订阅自定义规则模板，见 docs/PLAN.md「P2：订阅自定义规则（规则模板）」。
 *
 * `rules` 直接就是 Clash 规则文本；最后一条必须以 `MATCH` 开头（兜底规则）。
 * 订阅链接未带 `?rule=` 时使用 `is_default` 的那条模板。
 */
export interface RuleTemplate {
  id: string;
  name: string;
  description: string;
  rules: string[];
  is_default: boolean;
  created_at: number;
  updated_at: number;
}

export interface CreateRuleTemplateInput {
  name: string;
  description?: string;
  rules: string[];
  is_default?: boolean;
}

export type UpdateRuleTemplateInput = Partial<CreateRuleTemplateInput>;

/**
 * 订阅模板（迁移 0052）：声明式代理组，决定 mihomo / clash / stash /
 * sing-box / surge 的代理组。
 *
 * 不允许脚本：未知字段会被后端拒绝。`filters` 内条件 AND，多个 filter 之间 OR；
 * 空条件 `{}` 表示全部节点。排除条件优先于包含条件。组命中 0 个节点、或目标
 * 格式无法表达该组类型时，后端跳过该组并给 warning。
 */
export type SubscriptionGroupKind =
  | "select"
  | "url-test"
  | "fallback"
  | "load-balance";

export type SubscriptionLoadBalanceStrategy =
  | "round-robin"
  | "consistent-hashing";

export interface SubscriptionGroupFilter {
  tags?: string[];
  regions?: string[];
  protocols?: string[];
  /** 排除条件优先于包含条件；空数组 = 不排除。 */
  exclude_tags?: string[];
  exclude_regions?: string[];
  exclude_protocols?: string[];
  /** 节点名的大小写不敏感子串匹配（不是正则）。 */
  name_contains?: string | null;
}

export interface SubscriptionGroup {
  name: string;
  type: SubscriptionGroupKind;
  filters: SubscriptionGroupFilter[];
  /**
   * 仅 select：把模板里第一个存活的自动组放进成员首位。
   * 自动组按 url-test > fallback > load-balance 的优先级挑选。
   */
  include_auto?: boolean;
  /** 自动测速类组：测速间隔（秒），缺省 300。 */
  interval?: number | null;
  /** 仅 load-balance：负载均衡策略，缺省 round-robin。 */
  strategy?: SubscriptionLoadBalanceStrategy | null;
}

/** 模板被谁引用：列表展示与删除确认都需要它。 */
export interface SubscriptionTemplateUsage {
  /** 直接绑定该模板的用户数。 */
  users: number;
  /** 绑定该模板的套餐数（不是套餐实例数）。 */
  packages: number;
}

export interface SubscriptionTemplate {
  id: string;
  name: string;
  groups: SubscriptionGroup[];
  created_at: number;
  updated_at: number;
  /** 旧版后端可能不返回；展示层按 0 兜底。 */
  usage?: SubscriptionTemplateUsage;
}

export interface CreateSubscriptionTemplateInput {
  name: string;
  groups: SubscriptionGroup[];
}

export type UpdateSubscriptionTemplateInput =
  Partial<CreateSubscriptionTemplateInput>;

export interface SubscriptionTemplatePreview {
  /** 渲染结果；JSON / INI / YAML 都在这一个字段里。 */
  yaml: string;
  /** 实际渲染的导出格式 id（后端归一后的值）。 */
  format?: string;
  warnings: string[];
}

/** 节点 TCPing 的实时结果；不落库，页面自己保留到下次刷新。 */
export interface TcpingResult {
  reachable: boolean;
  /** 成功时的 TCP 握手耗时（毫秒）；失败时缺省。 */
  latency_ms?: number | null;
  /** 失败时的可读原因（后端返回中英双语）；成功时缺省。 */
  error?: string | null;
  /** 实际探测的 `host:port`。 */
  address: string;
  /** 探测完成的 Unix 秒。 */
  checked_at: number;
}

/** 节点：config 是后端直接返回的 JSON 对象，不需要前端再 parse。 */
/** 节点写接口的响应：`applied=false` / `apply_pending=true` 时尚未被 Agent 确认。 */
export interface NodeWriteResponse {
  node: Node;
  applied?: boolean;
  apply_pending?: boolean;
  apply_error?: string | null;
  config_version?: number;
  warnings?: string[];
  apply_status?: string | null;
}

/** 删除节点的响应；和节点写接口一样可能尚未获得 Agent 确认。 */
export interface NodeDeleteResponse {
  ok: true;
  applied?: boolean;
  apply_pending?: boolean;
  apply_error?: string | null;
  config_version?: number;
  warnings?: string[];
  apply_status?: string | null;
}

export interface Node {
  id: string;
  server_id: string;
  tag: string;
  name: string;
  protocol: string;
  transport: string;
  security: string;
  port: number;
  /**
   * 订阅里给用户看的对外端口；`null` / 缺失 = 与 `port` 相同。
   * 只影响订阅与展示，Agent 仍然按 `port` 监听。
   */
  public_port?: number | null;
  config: Record<string, unknown>;
  /** 后端目前序列化为 0/1，统一在展示层用 Boolean() 归一。 */
  enabled: boolean | number;
  /** 只有 `security = "tls"` 的节点才有值，其余为 null。 */
  cert_id?: string | null;
  /**
   * 节点带宽上限（kbps）；0 / null = 不限。
   * 由 Agent 用 tc 做**精确**下行限速，只限制下行。
   */
  bandwidth_kbps?: number | null;
  created_at: number;
  /** 后端暂时只回 created_at；保留字段以便主控补充更新时间后零改动接入。 */
  updated_at?: number;
  /** 节点标签；订阅模板的筛选条件用它命中节点。迁移 0052。 */
  tags?: string[];
  /** 节点地区单值（如 `HK`）；null = 未设置。 */
  region?: string | null;
  /**
   * 下发 / 订阅会被跳过的原因（与后端 apply 同一口径）；
   * 正常节点缺省或空数组。列表用它常驻标记，不再只靠一次 apply toast。
   */
  problems?: NodeProblem[];
}

/** 节点在 apply / 订阅里被跳过的稳定错误码与文案。 */
export interface NodeProblem {
  code: string;
  params?: Record<string, unknown>;
  message: string;
}

/**
 * 全局节点（跨服务器）：在 `Node` 之上补 `server_name` 与 `server_address`，
 * 供套餐范围选择器分组、建链时「从节点选择」回填目标。
 * 接口 `GET /api/v1/nodes` 是管理员接口，后端可能尚未上线。
 */
export interface NodeSummary extends Node {
  server_name: string;
  /**
   * 所属服务器地址（只读，主控查询时 JOIN servers 带出）。
   *
   * 建链时选中节点后用它填 `target_host`，不改链的保存格式。
   */
  server_address: string;
}

/**
 * 节点列表的服务端筛选与分页参数（服务器内列表与全局列表共用）。
 *
 * `serverId` 只对全局 `GET /api/v1/nodes` 有意义；服务器内列表以路径为准。
 * 所有字段可选，空串 / 省略表示不过滤；`page` 从 1 开始，`perPage` 上限 200。
 */
export interface NodeListQuery {
  tag?: string;
  region?: string;
  protocol?: string;
  serverId?: string;
  enabled?: boolean;
  page?: number;
  perPage?: number;
}

/** 分页响应：`total` 是筛选后的总条数，不是本页条数。 */
export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  per_page: number;
}

/** 把筛选参数拼成 query string；空值省略，`page=1` 也省略。 */
function nodeListParams(query: NodeListQuery = {}): string {
  const params = new URLSearchParams();
  const text = (value: string | undefined) => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
  };
  const tag = text(query.tag);
  const region = text(query.region);
  const protocol = text(query.protocol);
  const serverId = text(query.serverId);
  if (tag) params.set("tag", tag);
  if (region) params.set("region", region);
  if (protocol) params.set("protocol", protocol);
  if (serverId) params.set("server_id", serverId);
  if (typeof query.enabled === "boolean") {
    params.set("enabled", String(query.enabled));
  }
  if (typeof query.page === "number" && Number.isFinite(query.page) && query.page > 1) {
    params.set("page", String(Math.floor(query.page)));
  }
  if (
    typeof query.perPage === "number" &&
    Number.isFinite(query.perPage) &&
    query.perPage > 0
  ) {
    params.set("per_page", String(Math.floor(query.perPage)));
  }
  const qs = params.toString();
  return qs === "" ? "" : `?${qs}`;
}

export interface CreateNodeInput {
  name: string;
  protocol: string;
  transport: string;
  security: string;
  port: number;
  /**
   * 订阅里给用户看的对外端口；`null` / 缺失 = 与 `port` 相同。
   * 只影响订阅与展示，Agent 仍然按 `port` 监听。
   */
  public_port?: number | null;
  config: Record<string, unknown>;
  enabled?: boolean;
  /** TLS 节点必填；其它安全层必须省略。 */
  cert_id?: string | null;
  /** 节点带宽上限（kbps）；0 / 省略 = 不限。 */
  bandwidth_kbps?: number | null;
  /** 标签（trim、去重；单个 ≤24 字符、最多 8 个）。 */
  tags?: string[];
  /** 地区单值（≤8 字符）；空串 / 省略 = 未设置。 */
  region?: string | null;
}

export interface UpdateNodeInput {
  /** 协议 / 传输 / 安全层：只有真的改组合时才传。 */
  protocol?: string;
  transport?: string;
  security?: string;
  name?: string;
  port?: number;
  /** 三态：省略 = 不改，`null` = 清空（与 port 相同），数字 = 指定对外端口。 */
  public_port?: number | null;
  enabled?: boolean;
  config?: Record<string, unknown>;
  /** 节点带宽上限（kbps）；省略 = 不改，0 = 取消限速。 */
  bandwidth_kbps?: number;
  /**
   * 三态：省略 = 不改，null = 解绑，字符串 = 绑定。
   * 但后端只接受「TLS 节点绑定 / 非 TLS 节点不携带」，解绑得先改安全层。
   */
  cert_id?: string | null;
  /** 标签：省略 = 不改，`[]` = 清空。 */
  tags?: string[];
  /** 三态：省略 = 不改，`null` = 清空，字符串 = 设置地区。 */
  region?: string | null;
}

/** P3：出站与路由，见 docs/PLAN.md「P3：出站与路由（可视化）」。 */
export type OutboundProtocol =
  | "socks"
  | "http"
  | "vmess"
  | "vless"
  | "trojan"
  | "shadowsocks"
  | "freedom"
  | "blackhole";

/** 自定义出站；`direct` / `blocked` 是内置出站，不会出现在该列表里。 */
export interface Outbound {
  id: string;
  server_id: string;
  tag: string;
  /** 白名单见 `OutboundProtocol`；未知值原样展示。 */
  protocol: string;
  /** 后端直接返回 JSON 对象；合并进出站对象时以 tag/protocol 为准。 */
  config: Record<string, unknown>;
  /** 后端目前序列化为 0/1，统一在展示层用 Boolean() 归一。 */
  enabled: boolean | number;
  created_at: number;
}

export interface CreateOutboundInput {
  tag: string;
  protocol: OutboundProtocol;
  config: Record<string, unknown>;
  enabled?: boolean;
}

export interface UpdateOutboundInput {
  tag?: string;
  protocol?: OutboundProtocol;
  config?: Record<string, unknown>;
  enabled?: boolean;
}

/** 路由规则：三个匹配条件（入站 / 域名 / IP）至少填一个。 */
export interface RoutingRule {
  id: string;
  server_id: string;
  sort_order: number;
  /** 空 = 不限定入站；值来自该服务器的节点 tag。 */
  inbound_tag: string | null;
  /** 逗号分隔的 Xray 域名匹配串；空 = 不按域名匹配。 */
  domain: string | null;
  /** 逗号分隔的 IP/CIDR；空 = 不按 IP 匹配。 */
  ip: string | null;
  /** `direct` / `blocked` 或该服务器上已存在的自定义出站 tag。 */
  outbound_tag: string;
  enabled: boolean | number;
  created_at: number;
}

export interface CreateRoutingRuleInput {
  inbound_tag?: string | null;
  domain?: string | null;
  ip?: string | null;
  outbound_tag: string;
  sort_order?: number;
  enabled?: boolean;
}

export type UpdateRoutingRuleInput = Partial<CreateRoutingRuleInput>;

/**
 * 转发引擎。
 *
 * - `native`：PierWave 自带实现（TCP/UDP，组内选路与降级）；
 * - `realm`：调用 realm 子进程（按协议模式监听：`tcp` 仅 TCP，`both` 同时 TCP 与 UDP；带权重负载均衡）；
 * - `nftables`：内核 DNAT；
 * - `tunnel`：P16 自研加密隧道，**仅用于链**（实验性）。
 *
 * 与后端 `crates/domain/src/engine.rs` 的白名单一致；独立转发的可选项见
 * `lib/engines.ts` 的 `FORWARD_ENGINES`，链的可选项见 `CHAIN_ENGINES`。
 */
export type ForwardEngine = "native" | "realm" | "nftables" | "tunnel";

/**
 * 转发协议模式（转发与链共用）。
 *
 * - `tcp`：只监听 TCP（缺省）；
 * - `udp`：只监听 UDP，同端口的 TCP 不监听；
 * - `both`：同一端口号上 TCP 与 UDP 都监听。
 *
 * 与后端 `crates/domain/src/protocol.rs` 的白名单一致。
 */
export type ForwardProtocol = "tcp" | "udp" | "both";

/**
 * 单跳端口转发：Agent 在服务器上监听 `listen_port`，
 * 把入站连接原样转发到 `target_host:target_port`。
 *
 * 这套链路不经过 Xray，也不计入用户流量，与节点 / 出站是两套并行系统。
 */
export interface ForwardRuntime {
  listening: boolean;
  /** Agent 返回的失败原因；监听成功时为空串。 */
  error: string;
  /** 最近一次心跳回报该状态的时间（Unix 秒）。 */
  updated_at: number;
}

export interface Forward {
  id: string;
  server_id: string;
  name: string;
  listen_port: number;
  target_host: string;
  target_port: number;
  enabled: boolean;
  /** 实现这条规则所用的引擎；后端缺省 / 历史数据为 `native`。 */
  engine: ForwardEngine;
  /**
   * 监听协议：`tcp`（缺省）/ `udp` / `both`。
   * 旧后端可能不返回该字段，展示层用 `normalizeProtocol` 按 `udp` 位兜底。
   */
  protocol: ForwardProtocol;
  /**
   * @deprecated 旧布尔位，只为读取旧响应保留：`true` = 同时监听 UDP。
   * 读写行为以 `protocol` 为准；新写入由后端按协议同步这一列。
   */
  udp: boolean;
  /**
   * 连上目标后、转发首字节前先写 PROXY protocol v2 头。
   * 旧后端不返回该字段，按 false 处理；只有 TCP + native 才可能为 true。
   */
  proxy_protocol?: boolean;
  /** 是否把流量计入创建者套餐；旧后端可能不返回。 */
  count_traffic?: boolean;
  created_at: number;
  updated_at: number;
  /**
   * 运行时状态；`null` = Agent 从未上报过这条规则，
   * 不代表监听失败，列表里展示为「未上报」。
   */
  runtime: ForwardRuntime | null;
}

export interface CreateForwardInput {
  name: string;
  listen_port: number;
  target_host: string;
  target_port: number;
  enabled?: boolean;
  /** 是否把流量计入创建者套餐；缺省 = false。 */
  count_traffic?: boolean;
  /** 缺省 = `native`；表单总是显式发送，以便 edit 能把引擎改回 native。 */
  engine?: ForwardEngine;
  /** 监听协议：`tcp`（缺省）/ `udp` / `both`；与 `udp` 同传时以它为准。 */
  protocol?: ForwardProtocol;
  /**
   * @deprecated 旧布尔位，仅在没传 `protocol` 时由后端推导：
   * `true` → `both`、`false` → `tcp`。
   */
  udp?: boolean;
  /** 是否写 PROXY protocol v2 头；只允许 TCP + native。 */
  proxy_protocol?: boolean;
}

export type UpdateForwardInput = Partial<CreateForwardInput>;

/**
 * 组内一台成员服务器：在 `listen_port` 上监听，把流量交给下一组的成员
 * （最后一组交给链的 `target_host:target_port`）。
 *
 * 链不存在于 Agent 侧：主控把每个成员推导成一条独立转发规则
 * （id 形如 `chain-<chain_id>-<seq>-<server_id>`），运行时状态复用心跳。
 */
export interface ChainGroupMember {
  server_id: string;
  /** 服务器展示名；服务器被删除时后端仍会返回快照里的名字。 */
  server_name: string;
  listen_port: number;
  /** 组内顺序：小的优先（主备），同优先级保持配置顺序（轮询）。 */
  priority: number;
  /** 加权策略的相对权重（1–100，缺省 1）；其它策略忽略。 */
  weight: number;
  /** 推导出的转发规则 id，用于和心跳状态对齐。 */
  forward_id: string;
  /** true = 已监听，false = 监听失败，null = Agent 未上报。 */
  listening: boolean | null;
  /** true = 目标可达，false = 不可达，null = 尚未探测。 */
  target_ok: boolean | null;
  /**
   * TLS 探针的稳定失败短串，例如 `cert_expired` / `timeout`；
   * `null` = 握手正常或尚未探测。翻译键见 `lib/chainTls.ts`。
   */
  target_error: string | null;
  /**
   * 该服务器最后一次心跳（ISO8601）；`null` = 未上报。
   * 旧后端可能不返回该字段，前端一律按 `null` 处理。
   */
  last_seen_at?: string | null;
  /** 本跳已转发的入站字节；`null` = 尚未上报。 */
  traffic_in?: number | null;
  /** 本跳已转发的出站字节；`null` = 尚未上报。 */
  traffic_out?: number | null;
  /**
   * 上一跳 → 这台成员这一段的实测 RTT（多台上一跳取最小值）。
   * 首组没有上一跳、Agent 未探测或探测失败时为 null。
   */
  latency_ms: number | null;
  /** 仅最后一跳：这台成员 → 链目标的实测 RTT；其它组为 null。 */
  target_latency_ms: number | null;
  /** 连续 2 次 target_ok=false 后为 true；不是实时探测结果。 */
  degraded: boolean;
  /**
   * 24h 可用率（0..1）；null = 样本不足或旧 Agent 未上报（显示 `—`）。
   * 丢包口径是**探测失败率近似**，见 `chains.probe.note`。
   */
  availability_24h?: number | null;
  /** 24h 探测失败率（0..1，丢包近似）；null 的含义同上。 */
  loss_24h?: number | null;
  /** 24h 内进入统计的探测次数；旧后端可能缺失。 */
  probe_attempts_24h?: number;
  /** Agent 返回的监听失败原因；无错误时为空串。 */
  error: string;
  /** 最近一次上报的 Unix 秒；null = 未上报。 */
  updated_at: number | null;
}

/** 链里的一组：1–8 台成员，由上一跳按 `strategy` 选一台。 */
export interface ChainGroup {
  id: string;
  /** 从 0 开始，0 = 入口组。 */
  seq: number;
  /** 可选展示名。 */
  name: string | null;
  /** `round_robin` | `failover` | `lowest_latency` | `ip_hashed` | `weighted` | `least_conn`。 */
  strategy: string;
  /** 该组 realm 监听证书；入口组（seq 0）始终为 null。 */
  cert_id: string | null;
  /**
   * 入口组的公网展示端口；`null` = 与成员 `listen_port` 相同。
   * 只用于列表 / 拓扑展示，不参与下发。
   */
  public_port?: number | null;
  /**
   * 这一跳是否使用成员服务器的内网地址被上一跳寻址。
   * 新后端在链视图的 `groups[]` 里总是返回 bool；旧后端可能缺失，
   * 展示层统一按 `false` 处理。
   */
  use_internal_address?: boolean;
  /** 组内任一成员 degraded 即为 true。 */
  degraded: boolean;
  /** 按 `priority` 升序排列。 */
  members: ChainGroupMember[];
}

/**
 * tunnel 引擎的隧道加密模式：
 * - `tls`（缺省，推荐）：自有 CA 证书，主控自动签发；
 * - `noise`：不需要证书，双方用预共享密钥认证，每 10 分钟重新协商会话密钥。
 *
 * 仅 `engine = tunnel` 时有意义；旧后端可能不返回，展示层用
 * `normalizeTunnelSecurity` 回落到 `tls`。
 */
export type TunnelSecurity = "tls" | "noise";

export interface Chain {
  id: string;
  name: string;
  target_host: string;
  target_port: number;
  enabled: boolean;
  /** 整条链共用的引擎，逐跳透传到每个成员的期望态。 */
  engine: ForwardEngine;
  /**
   * 整条链的监听协议：`tcp`（缺省）/ `udp` / `both`，逐跳透传到每个成员。
   * 旧后端可能不返回该字段，展示层用 `normalizeProtocol` 按 `udp` 位兜底。
   */
  protocol: ForwardProtocol;
  /**
   * @deprecated 旧布尔位，只为读取旧响应保留：`true` = 每个成员同时监听 UDP。
   * 读写行为以 `protocol` 为准。
   */
  udp: boolean;
  /**
   * 最后一跳是否写 PROXY protocol v2 头；中间跳永远不写。
   * 旧后端不返回该字段，按 false 处理。
   */
  proxy_protocol?: boolean;
  /** 跳间加密模式：`none`（明文）或 `tls`；旧后端缺失按 `none` 处理。 */
  transport: string;
  /**
   * 隧道引擎的加密模式：`tls`（缺省）/ `noise`，仅 `engine = tunnel` 时有意义。
   * 旧后端不返回该字段时按 `tls` 处理。
   */
  tunnel_security?: TunnelSecurity;
  /**
   * 与 `GET /api/v1/overview/chain-health` 同口径的链级状态
   * （blocked / degraded / unknown / ok）；旧主控可能不返回，前端回退到
   * `enabled + degraded` 的旧判定。
   */
  status?: ChainStatus | null;
  /** 链因能力 / 证书不满足被下发跳过时的稳定错误码。 */
  blocked_code?: string | null;
  /** 链被跳过时的原因原文；非空时列表在链名旁显示 warning。 */
  blocked_reason?: string | null;
  /**
   * 链的来源：`admin`（管理员手建）/ `user`（用户通过链模板自助创建）。
   * 旧后端不返回该字段，展示层按 `admin` 处理。
   */
  source?: "admin" | "user";
  /** 用户自助建链时使用的模板 id；管理员手建为 null。 */
  template_id?: string | null;
  /** 用户自助建链的创建者；管理员手建为 null。 */
  owner_user_id?: string | null;
  /**
   * 入口地址 `host:port`。旧主控的管理端链视图不返回该字段；展示层会从
   * 入口组第一台成员的 `listen_port` 推导，用于校验 `entry_port` 是否被采用。
   */
  entry_address?: string | null;
  /** 任一组 / 成员 degraded 即为 true。 */
  degraded: boolean;
  /**
   * 路径形态：`single`（每组一台，整链唯一路径）/ `multi`（存在按策略
   * 选路的多成员组）/ `hash`（多成员组全部 ip_hashed）。旧后端可能不返回。
   */
  path_mode?: string;
  /**
   * 各段实测延迟之和；仅 `path_mode = single` 且有完整数据时有值，
   * 多路径 / 缺任何一段 / 空链均为 null。
   */
  total_latency_ms?: number | null;
  /**
   * 24h 可用率（0..1）；null = 样本不足 / 旧 Agent（显示 `—`，不是 0%）。
   * 「丢包」= 探测失败率，口径见 `chains.probe.note`。
   */
  availability_24h?: number | null;
  /** 24h 探测失败率（0..1，丢包近似）；null 的含义同上。 */
  loss_24h?: number | null;
  /** 24h 内进入统计的探测次数。 */
  probe_attempts_24h?: number;
  /** 告警阈值（百分比）；后端可配，前端据此决定可用率的颜色。 */
  availability_threshold_percent?: number;
  /** 按 `seq` 升序排列；前端只读这个字段，不再读兼容用的 `hops`。 */
  groups: ChainGroup[];
  created_at: number;
  updated_at: number;
}

/**
 * `GET /api/v1/chains/{id}/latency` 的一个点。
 *
 * `ts` 是 5 分钟桶起点（Unix 秒）；`seq` 是被探测的那一跳，入口组没有点；
 * 同一桶已按该跳所有成员取中位数。
 */
export interface ChainLatencyPoint {
  ts: number;
  seq: number;
  server_id: string;
  latency_ms: number;
}

/**
 * `GET /api/v1/chains/{id}/availability` 的一个 5 分钟桶。
 *
 * `loss` / `availability` 是探测失败率（近似丢包）与 1 - loss；桶里没有探测时
 * 不会出现这个点（不补 0）。**不是**业务报文的真实丢包率。
 */
export interface ChainProbePoint {
  ts: number;
  attempts: number;
  failures: number;
  loss: number | null;
  availability: number | null;
}

/** 可用率趋势：`summary` 是同一窗口的加权汇总，样本不足时为 null。 */
export interface ChainProbeResponse {
  points: ChainProbePoint[];
  summary: {
    hours: number;
    attempts: number;
    failures: number;
    availability: number | null;
    loss: number | null;
    min_attempts: number;
  };
  policy: {
    threshold_percent: number;
    streak: number;
    window_secs: number;
  };
}

export interface ChainGroupMemberInput {
  server_id: string;
  /**
   * 监听端口：入口组（seq 0）必填；中间跳（seq ≥ 1）省略，
   * 由后端从 20000–29999 的端口池里分配。
   */
  listen_port?: number;
  /** 组内顺序，0 = 最高优先级。 */
  priority: number;
  /**
   * 成员权重（1–100，缺省 1），只在 `strategy = weighted` 且多成员组时有意义。
   * 单成员组 / 其它策略不提交，后端保持缺省 1。
   */
  weight?: number;
}

export interface ChainGroupInput {
  /** 可选展示名；空串表示不命名。 */
  name?: string;
  strategy: ChainStrategy;
  /** 该组 realm 监听证书；入口组必须省略，tls 链的 seq >= 1 组必填。 */
  cert_id?: string | null;
  /** 入口组的公网展示端口；只用于展示，不参与下发。 */
  public_port?: number | null;
  /** 这一跳是否使用内网地址转发；缺省 false。 */
  use_internal_address?: boolean;
  /** 1–8 台，按 priority 顺序排列。 */
  members: ChainGroupMemberInput[];
}

export interface CreateChainInput {
  name: string;
  target_host: string;
  target_port: number;
  enabled?: boolean;
  /** 缺省 = `native`；整条链共用一个引擎。 */
  engine?: ForwardEngine;
  /** 整条链的监听协议：`tcp`（缺省）/ `udp` / `both`；与 `udp` 同传时以它为准。 */
  protocol?: ForwardProtocol;
  /**
   * @deprecated 旧布尔位，仅在没传 `protocol` 时由后端推导：
   * `true` → `both`、`false` → `tcp`。
   */
  udp?: boolean;
  /** 只作用于最后一跳：连上链目标后先写 PROXY protocol v2 头。 */
  proxy_protocol?: boolean;
  /** `none`（缺省，明文）或 `tls`；tls 只允许 realm 且至少 2 组。 */
  transport?: "none" | "tls";
  /**
   * 隧道引擎的加密模式；缺省 `tls`，仅 `engine = tunnel` 时有意义。
   * 非 tunnel 引擎不传，避免把无意义的值写到别的引擎上。
   */
  tunnel_security?: TunnelSecurity;
  /** 1–4 组，按入口到目标的顺序排列。 */
  groups: ChainGroupInput[];
}

export type UpdateChainInput = Partial<CreateChainInput>;

/**
 * 管理员「从模板创建」：拓扑由模板展开，管理员只提供名称、入口端口与目标。
 *
 * 与 [`CreateChainInput`] 二选一：这个形状不携带 `groups`，入口端口留空时
 * 由后端按端口策略分配（与用户自助建链一致）。
 */
export interface CreateChainFromTemplateInput {
  name: string;
  template_id: string;
  /** 入口组监听端口；省略 = 由后端自动分配。 */
  entry_port?: number;
  target_host: string;
  target_port: number;
}

export type CreateChainPayload =
  | CreateChainInput
  | CreateChainFromTemplateInput;

/**
 * 链模板：管理员预先定义一条链的形态，用户只选模板 + 填目标。
 *
 * `servers` 是后端按 `server_ids` 带出的名字快照（免去前端再查一次
 * 服务器列表）；`server_ids` 仍然保留，编辑时用它回填。
 */
export interface ChainTemplateGroup {
  seq: number;
  strategy: ChainStrategy;
  server_ids: string[];
  /**
   * 服务器名快照。`port_start` / `port_end` 是后端可能带出的端口策略，
   * 旧主控不返回；它与模板的入口端口范围是两套语义，不拿来拼端口提示。
   */
  servers: {
    id: string;
    name: string;
    port_start?: number | null;
    port_end?: number | null;
  }[];
}

export interface ChainTemplate {
  id: string;
  name: string;
  engine: ForwardEngine;
  /** 隧道安全模式；非 tunnel 引擎此值无意义（后端默认 tls）。 */
  security: TunnelSecurity;
  /** realm 跳间加密；模板当前只允许 `none`。 */
  transport: "none" | "tls";
  protocol: ForwardProtocol;
  enabled: boolean;
  /**
   * 模板显式声明的入口端口范围（新后端可选字段；旧后端缺失）。
   * 缺任意一边就不显示提示，前端不编造默认范围；真正的校验仍以后端为准。
   */
  entry_port_start?: number | null;
  entry_port_end?: number | null;
  /**
   * 模板服务器的在线统计（新后端可选字段；旧后端缺失）。
   *
   * 两个字段都缺失时显示「状态未知」；只有 `total_servers > 0` 且
   * `online_servers === total_servers` 才算全部在线。
   */
  online_servers?: number;
  total_servers?: number;
  created_at: number;
  groups: ChainTemplateGroup[];
}

export interface ChainTemplateGroupInput {
  /** 缺省按数组顺序；后端会重排并重新编号为 0..n-1。 */
  seq?: number;
  strategy?: ChainStrategy;
  server_ids: string[];
}

export interface CreateChainTemplateInput {
  name: string;
  engine?: ForwardEngine;
  security?: TunnelSecurity;
  transport?: "none" | "tls";
  protocol?: ForwardProtocol;
  enabled?: boolean;
  groups: ChainTemplateGroupInput[];
}

export type UpdateChainTemplateInput = Partial<CreateChainTemplateInput>;

/**
 * 用户自助建链（`/api/v1/me/chains`）。
 *
 * 链的形态完全来自模板，用户只提供目标；入口地址已经由后端拼好
 * 「服务器地址:自动分配端口」。
 */
export interface MeChainGroup {
  seq: number;
  strategy: ChainStrategy;
  servers: { server_id: string; server_name: string; listen_port: number }[];
}

export interface MeChain {
  id: string;
  name: string;
  template_id: string | null;
  template_name: string | null;
  target_host: string;
  target_port: number;
  engine: ForwardEngine;
  security: TunnelSecurity;
  transport: string;
  protocol: ForwardProtocol;
  enabled: boolean;
  entry_address: string | null;
  entry_server_id: string | null;
  entry_server_name: string | null;
  groups: MeChainGroup[];
  blocked_code?: string | null;
  blocked_reason?: string | null;
  created_at: number;
  updated_at: number;
}

export interface MeChainQuota {
  limit: number;
  used: number;
}

export interface MeChainsResponse {
  items: MeChain[];
  quota: MeChainQuota;
}

export interface MeChainTemplatesResponse {
  items: ChainTemplate[];
  quota: MeChainQuota;
}

export interface CreateMeChainInput {
  template_id: string;
  /** 入口端口；省略 = 由系统按端口策略自动分配（保持旧行为）。 */
  entry_port?: number;
  target_host: string;
  target_port: number;
}

/**
 * 编辑自己的链路。只允许名称 / 目标 / 启用状态：
 * 模板、groups 与入口端口由系统固定，换模板必须删除重建。
 */
export interface UpdateMeChainInput {
  name?: string;
  target_host?: string;
  target_port?: number;
  enabled?: boolean;
}

export interface CreateMeChainResponse {
  chain: MeChain;
  quota: MeChainQuota;
}

export interface ApplyResult {
  config_version: number;
  /** 后端正在加；暂时没有时按空数组处理。 */
  warnings?: string[] | null;
  /** 手动 apply 消费排队批次时只等 ACK：尚未确认时 applied=false。 */
  applied?: boolean;
  apply_pending?: boolean;
  apply_status?: string | null;
  apply_error?: string | null;
  /** 本次实际投递到的 Agent 订阅者数；0 = Agent 不在线（等待上线自动下发）。 */
  delivered?: number | null;
  apply_targets?: {
    server_id?: string | null;
    config_version?: number | null;
    apply_status?: string | null;
    apply_error?: string | null;
  }[] | null;
}

/**
 * 证书元数据，契约见 docs/CERTS.md。
 *
 * 私钥与证书正文永不出现在任何 GET 响应里，列表只回 `has_key`；
 * `days_left` 由后端按 UTC 秒向下取整，可能为负（已过期）。
 */
export interface Certificate {
  id: string;
  name: string;
  domains: string[];
  not_before: number;
  not_after: number;
  days_left: number;
  has_key: boolean;
  created_at: number;
}

export interface CreateCertificateInput {
  name: string;
  cert_pem: string;
  key_pem: string;
}

/** P1：用户与套餐契约，见 docs/PLAN.md「P1：用户与套餐（本轮契约）」。 */
export type UserRole = "admin" | "user";
export type UserStatus = "active" | "disabled";
export type PackageDirection = "both" | "upload" | "download";
export type UserPackageStatus =
  | "active"
  | "expired"
  | "exhausted"
  | "disabled";

export interface UserPackageView {
  id: string;
  package_id: string;
  package_name: string;
  /** 原始覆写值：null = 继承套餐额度，0 = 显式不限，N = 覆写额度。 */
  quota_override: number | null;
  /** 生效额度：继承/覆写计算后的结果，0 表示显式不限。 */
  quota_bytes: number | null;
  used_bytes: number;
  expires_at: number | null;
  reset_day: number | null;
  status: UserPackageStatus;
  direction: PackageDirection;
  node_ratio: number;
}

export interface UserView {
  id: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  short_code: string;
  /** 账户级总额度；null = 不限，非空时是跨套餐的总闸。 */
  quota_bytes: number | null;
  used_bytes: number;
  /**
   * 是否已超出账户总额度（后端算好，前端不要自己拿 used/quota 比）。
   * 为真时该用户在所有节点上都失去资格，和单张套餐实例的「已用尽」是两回事。
   */
  quota_exceeded: boolean;
  created_at: number;
  /** 套餐实例数；分页时 packages 可能不是全量，计数以这个字段为准。 */
  package_count: number;
  /** 套餐明细；分页时可能只含前若干张。 */
  packages: UserPackageView[];
  /**
   * 当前生效套餐实例的额度合计；`null` = 其中至少一张不限量（合计也就无上限）。
   * 有 active 卡时只看 active（与 `/me/summary` 同口径），无 active 卡时回退全部历史。
   * 列表里的「套餐流量」只看这个，不看账户级 `quota_bytes`。
   */
  package_quota_bytes: number | null;
  /** 与 package_quota_bytes 同一批实例的已用合计（active 优先，否则历史）。 */
  package_used_bytes: number;
  /**
   * 名下实例里最严重的状态：`exhausted > expired > disabled > active`，无实例为 `none`。
   * 账号仍是 `active` 时也可能断流，列表状态列必须单独展示它。
   */
  package_worst_status: UserPackageStatus | "none";
  /**
   * P6：用户绑定的规则模板；`null` = 跟随套餐 / 全局默认。
   * 旧版后端可能暂时不返回该字段，展示层统一按 `null` 处理。
   */
  rule_template_id: string | null;
  /** 用户绑定的订阅模板；`null` = 跟随套餐 / 无模板（硬编码分组）。 */
  subscription_template_id?: string | null;
}

/** 后端返回的节点范围意图；UI 的三态见 `lib/schemas.ts` 的 `PackageNodeScope`。 */
export type PackageNodeScopeKind = "all" | "custom";

export interface Package {
  id: string;
  name: string;
  quota_bytes: number | null;
  period_days: number | null;
  direction: PackageDirection;
  node_ratio: number;
  /**
   * 套餐限速档位（kbps）；0 / null = 不限。
   * 只能映射到 Xray `policy.levels.N.bufferSize`，是**近似**限速。
   */
  speed_limit_kbps?: number | null;
  created_at?: number;
  /**
   * 范围意图：`all` = 未设范围（含以后新增的节点）；`custom` = 显式设过范围。
   * 系统里一个节点都没有时，只能靠这个字段区分「全部」和「一个都不给」。
   */
  node_scope: PackageNodeScopeKind;
  /**
   * 显式绑定的节点 id；只在 `node_scope = "custom"` 时有意义：
   * 非空 = 指定这些节点；空数组 = 一个都不给。
   */
  node_ids: string[];
  /** 实际可见节点数；未设范围时等于全部节点数。 */
  node_count: number;
  /** 当前仍引用该模板的套餐实例数，删除前用于禁用按钮。 */
  user_count: number;
  /**
   * P6：套餐的默认规则模板；`null` = 套餐内用户未单独指定时回落到全局默认。
   * 旧版后端可能暂时不返回该字段，展示层统一按 `null` 处理。
   */
  rule_template_id: string | null;
  /** 套餐的订阅模板；`null` = 不绑定（用户未绑定时回落硬编码分组）。 */
  subscription_template_id?: string | null;
  /**
   * 每个用户可自助创建的转发条数上限；0 / 缺失 = 当前套餐不支持自助转发。
   * 旧版后端不会返回该字段，表单与展示统一按 0 兜底。
   */
  forward_limit?: number;
  /**
   * 允许用户自助创建转发的服务器 id；空数组 = 一个都不允许。
   * 旧版后端不会返回该字段，统一按空数组兜底。
   */
  forward_server_ids?: string[];
  /**
   * 每个用户可自助创建的链路上限；0 / 缺失 = 当前套餐不支持自助建链。
   * 旧版后端不会返回该字段，表单与展示统一按 0 兜底。
   */
  chain_limit?: number;
  /**
   * 允许用户自助使用的链模板 id；空数组 = 一个都不允许。
   * 旧版后端不会返回该字段，统一按空数组兜底。
   */
  chain_template_ids?: string[];
  /**
   * 是否在用户商店上架。旧版后端 / 未接入商店的套餐不返回该字段，
   * 展示层按「未上架」处理（不误判成上架）。
   */
  store_visible?: boolean | null;
  /** 商店售价（分）；`null` / 缺失 = 未定价，不能上架。 */
  price_cents?: number | null;
  /** 商店排序，数字越小越靠前；缺失按 0 处理。 */
  store_sort?: number | null;
  /** 商店卖点（一句话）；`null` = 不显示。 */
  store_note?: string | null;
}

/**
 * 管理端商店上架字段。
 *
 * 5B 起随 `POST /api/v1/packages` / `PATCH /api/v1/packages/{id}` 与套餐本体
 * 同一个事务提交（见 `CreatePackageInput` 上的四个字段）；独立端点
 * `PATCH /api/v1/packages/{id}/store` 仍保留兼容，`useUpdatePackageStore`
 * 只留给旧调用方 / 回滚兜底，套餐表单不再调用它。
 */
export interface UpdatePackageStoreInput {
  store_visible: boolean;
  price_cents: number | null;
  store_sort: number;
  store_note: string | null;
}

/** 订单状态四态：与后端 `orders.status` 一致。 */
export type OrderStatusKind = "pending" | "paid" | "fulfilled" | "cancelled";

/**
 * 管理端订单行。
 *
 * 后端可能把用户 / 套餐扁平返回，也可能嵌入对象；两种形状都接住，
 * 展示统一走 `lib/store.ts` 的取值函数，旧字段缺失不白屏。
 */
export interface Order {
  id: string;
  user_id?: string | null;
  username?: string | null;
  user?: { id?: string | null; username?: string | null } | null;
  package_id?: string | null;
  package_name?: string | null;
  /** 下单时的套餐名快照（后端 `Order` 的真实字段）。 */
  package_name_snapshot?: string | null;
  package?: { id?: string | null; name?: string | null } | null;
  amount_cents?: number | null;
  currency?: string | null;
  /** `manual` = 用户下单；`redeem` = 兑换码开通记录。 */
  provider?: string | null;
  /** 兼容只返回 `price_cents` 的旧形状；新端点用 `amount_cents`。 */
  price_cents?: number | null;
  status: OrderStatusKind | string;
  note?: string | null;
  created_at?: number | null;
  paid_at?: number | null;
  fulfilled_at?: number | null;
  /** 用户取消时间（Unix 秒）；仅 cancelled 订单有值。 */
  cancelled_at?: number | null;
  /** 管理员取消已支付订单时确认退款的时间（Unix 秒）；未退款为 null / 缺失。 */
  refunded_at?: number | null;
  /** 管理员取消已支付订单时填写的退款备注。 */
  refund_note?: string | null;
  /** 执行退款确认的管理员用户 id。 */
  refunded_by?: string | null;
  /** 兑换码开通订单的兑换码末四位（脱敏关联）。 */
  redeem_code_last4?: string | null;
}

/** `GET /api/v1/orders?status=`；`status` 省略 = 全部。 */
export interface OrderListQuery {
  status?: OrderStatusKind | "";
}

/**
 * 管理员取消订单请求体。
 *
 * `pending` 订单直接取消；`paid` 订单必须带 `refund_confirmed: true`
 * （已线下退款或无需退款），可选退款备注；否则后端返回 409
 * `order.refund_confirmation_required`。
 */
export interface CancelOrderInput {
  id: string;
  refund_confirmed?: boolean;
  refund_note?: string;
}

/** 兑换码（明文只在管理端列表与生成响应里出现）。 */
export interface RedeemCode {
  id?: string;
  code: string;
  package_id?: string | null;
  expires_at?: number | null;
  used_at?: number | null;
  /** 管理端显式作废时间；与 used_at 分开记录（迁移 0100）。 */
  revoked_at?: number | null;
  created_at?: number | null;
}

export interface CreateRedeemCodesInput {
  package_id: string;
  /** 1–100，后端再次校验。 */
  count: number;
  /** Unix 秒；省略 = 长期有效。 */
  expires_at?: number | null;
}

/**
 * `POST /api/v1/redeem-codes` 的响应。
 *
 * 后端只返回一次明文码：`{ codes: string[], count, package_id, expires_at }`。
 * 旧形状 `{ items: RedeemCode[] }` 也兼容，统一在 `api.createRedeemCodes`
 * 里归一成 `RedeemCode[]`，调用方不必区分。
 */
export interface CreateRedeemCodesResponse {
  codes?: string[];
  items?: RedeemCode[];
  count?: number;
  package_id?: string;
  expires_at?: number | null;
}

/** 用户商店里的套餐（`GET /api/v1/me/store` 的 `packages[]`）。 */
export interface StorePackage {
  id: string;
  name: string;
  /** 售价（分）；后端保证已上架套餐有价格。 */
  price_cents: number;
  currency?: string | null;
  period_days: number | null;
  quota_bytes: number | null;
  speed_limit_kbps?: number | null;
  forward_limit?: number | null;
  chain_limit?: number | null;
  store_note?: string | null;
  /** 下面两个字段只用于前端二次过滤 / 排序，旧后端可能不返回。 */
  store_visible?: boolean | null;
  store_sort?: number | null;
}

/** 用户自己的商店订单。 */
export interface StoreOrder {
  id: string;
  package_id: string;
  package_name?: string | null;
  /** 后端订单的套餐名快照；展示时优先于 `package_name`。 */
  package_name_snapshot?: string | null;
  amount_cents?: number | null;
  price_cents?: number | null;
  /** `manual` = 用户下单；`redeem` = 兑换码开通记录（金额 0，不展示 ¥0）。 */
  provider?: string | null;
  status: OrderStatusKind | string;
  note?: string | null;
  created_at?: number | null;
  paid_at?: number | null;
  fulfilled_at?: number | null;
  /** 用户取消时间（Unix 秒）；仅 cancelled 订单有值。 */
  cancelled_at?: number | null;
  /** 管理员取消已支付订单时确认退款的时间（Unix 秒）；未退款为 null / 缺失。 */
  refunded_at?: number | null;
  /** 管理员取消已支付订单时填写的退款备注。 */
  refund_note?: string | null;
}

/** `GET /api/v1/me/store`。旧后端没有该端点时按「商店暂未开放」兜底。 */
export interface MeStoreResponse {
  packages: StorePackage[];
  /** 当前生效套餐的模板 id（用于「当前套餐」徽章）。 */
  current_package_ids: string[];
  /**
   * 待处理订单；契约未规定是订单对象还是 id 数组，展示层两种都接
   * （见 `lib/store.ts::pendingPackageIds`）。
   */
  pending_orders?: (StoreOrder | string)[] | null;
}

export interface CreateStoreOrderInput {
  package_id: string;
  note?: string;
  /**
   * 用户确认的下单价格（分），即弹窗当前展示的价格；价格已变时后端返回
   * 409 `store.price_changed`，前端刷新价格后要求二次确认，不静默按新价下单。
   */
  expected_price_cents?: number;
}

/** `POST /api/v1/me/store/redeem` 的响应。 */
export interface RedeemResult extends ApplyWriteResponseFields {
  package_instance_id: string;
  package_name: string;
  expires_at: number | null;
  period_days: number | null;
  /** `true` = 与现有套餐并存（不是替换）。 */
  stacked: boolean;
  /** 兑换码生成的开通记录订单 id。 */
  order_id?: string;
  /** 兑换码末四位（脱敏关联，不含明文）。 */
  code_last4?: string;
}

/**
 * P6：订阅列表行，见 docs/PLAN.md「P6：规则模板绑定到用户 / 套餐」。
 *
 * 与 `UserView` 同源，额外带后端按
 * `?rule=` > 用户绑定 > 当前套餐绑定 > 全局默认 > 内置规则 解析出的**生效**模板。
 * `rule_template_id` / `rule_template_name` 为 `null` 表示最终没有命中任何模板
 * （即使用全局默认或内置规则），前端展示为「默认规则」。
 */
export interface Subscription {
  id: string;
  username: string;
  short_code: string;
  /** 完整订阅地址；旧版后端可能不返回，前端回退到当前 origin。 */
  subscription_url?: string | null;
  used_bytes: number;
  quota_bytes: number | null;
  package_count: number;
  packages: UserPackageView[];
  /**
   * 名下套餐实例的额度合计；`null` = 其中至少一张不限量。
   * 旧版后端可能不返回，展示层用订阅用量 helper 回落到账户级字段。
   */
  package_quota_bytes?: number | null;
  /** 名下套餐实例的已用合计；旧版后端可能不返回。 */
  package_used_bytes?: number;
  rule_template_id: string | null;
  rule_template_name: string | null;
}

export interface CreateUserInput {
  username: string;
  password: string;
  role?: UserRole;
  quota_bytes?: number | null;
  /**
   * P6：规则模板绑定。
   * `null` = 显式不绑定（跟随套餐 / 全局默认）；省略 = 使用后端默认值。
   */
  rule_template_id?: string | null;
  /** 订阅模板绑定；省略 / `null` = 不绑定。 */
  subscription_template_id?: string | null;
}

export interface UpdateUserInput {
  status?: UserStatus;
  role?: UserRole;
  password?: string;
  quota_bytes?: number | null;
  /**
   * P6：规则模板绑定，三态：
   * - 省略 = 不改；
   * - `null` = 显式清空，回落到套餐 / 全局默认；
   * - 字符串 = 绑定到该模板。
   */
  rule_template_id?: string | null;
  /** 订阅模板绑定，三态同上：省略 = 不改，`null` = 清空，字符串 = 绑定。 */
  subscription_template_id?: string | null;
}

export interface CreatePackageInput {
  name: string;
  quota_bytes?: number | null;
  period_days?: number | null;
  direction?: PackageDirection;
  node_ratio?: number;
  /** 套餐限速档位（kbps）；0 / 省略 = 不限，近似限速。 */
  speed_limit_kbps?: number | null;
  /**
   * 三态节点范围：
   * - 省略（新建）/ `null`（编辑）= 全部节点；
   * - `[]` = 一个都不给（订阅为空）；
   * - 非空数组 = 只给这些节点。
   */
  node_ids?: string[] | null;
  /**
   * P6：套餐默认规则模板，三态同 `UpdatePackageInput`：
   * 省略 = 不改；`null` = 清空并回落到全局默认；字符串 = 绑定。
   */
  rule_template_id?: string | null;
  /** 套餐默认订阅模板；省略 = 不改，`null` = 清空，字符串 = 绑定。 */
  subscription_template_id?: string | null;
  /**
   * 自助转发条数上限。0 = 不支持自助转发（省略也按 0 处理）。
   * 编辑时显式传 0 才能把旧值清掉，因此表单总是发送该字段。
   */
  forward_limit?: number;
  /**
   * 允许自助转发的服务器 id；`[]` = 一个都不允许。
   * 编辑时总是发送数组，避免「不选」与「不改」混淆。
   */
  forward_server_ids?: string[];
  /**
   * 自助建链条数上限。0 = 不支持自助建链（省略也按 0 处理）。
   * 编辑时显式传 0 才能把旧值清掉，因此表单总是发送该字段。
   */
  chain_limit?: number;
  /**
   * 允许自助使用的链模板 id；`[]` = 一个都不允许。
   * 编辑时总是发送数组，避免「不选」与「不改」混淆。
   */
  chain_template_ids?: string[];
  /**
   * 商店上架字段（5B 起随套餐本体同一个事务保存）：
   * - 是否在用户商店上架；
   * - 售价（分），`null` = 未定价；
   * - 排序（数字越小越靠前）；
   * - 卖点（`null` = 不显示）。
   *
   * 创建 / 更新套餐时与其它字段一次提交，不再单独调用
   * `PATCH /packages/{id}/store`；旧后端不认识的字段会被忽略。
   */
  store_visible?: boolean;
  price_cents?: number | null;
  store_sort?: number;
  store_note?: string | null;
}

export type UpdatePackageInput = Partial<CreatePackageInput>;

export interface BindUserPackageInput {
  package_id: string;
  expires_at?: number | null;
  quota_override?: number | null;
  reset_day?: number | null;
}

export interface UpdateUserPackageInput {
  expires_at?: number | null;
  quota_override?: number | null;
  reset_day?: number | null;
  status?: string;
}

/** P3：概览契约，见 docs/PLAN.md「P3：概览与订阅（本轮契约）」。 */
export interface OverviewStats {
  servers: { total: number; online: number };
  users: { total: number; active: number };
  packages: { total: number; instances: number };
  traffic: { today_bytes: number; month_bytes: number };
  alerts: {
    expired_instances: number;
    exhausted_instances: number;
    offline_servers: number;
    /** 30 天内到期（含已过期）的证书数量。 */
    expiring_certs: number;
  };
}

/** 流量趋势的 `date` 是 UTC+8 自然日，后端会把缺数据的日期补 0。 */
export interface TrafficDay {
  date: string;
  uplink: number;
  downlink: number;
  weighted: number;
}

export interface TrafficStats {
  days: TrafficDay[];
}

/** `GET /api/v1/overview?days=7` 的 KPI 汇总。 */
export interface OverviewKpi {
  servers_online: number;
  servers_total: number;
  nodes: number;
  traffic_today: number;
  traffic_month: number;
  /** 24 小时在线率（0–100）。 */
  uptime_24h: number;
}

/** 聚合接口的逐日流量；`day` 与 `/stats/traffic` 的 `date` 同为 UTC+8 自然日。 */
export interface OverviewSeriesPoint {
  day: string;
  uplink: number;
  downlink: number;
  /**
   * 当日真实计费流量（节点倍率 / 规则换算后，与 `/stats/traffic` 的
   * `weighted` 同口径）。新主控才返回；旧主控缺失时前端按原始合计
   * `uplink + downlink` 回落并显示明确的 fallback 标签。
   */
  weighted?: number;
}

/** 协议维度：`nodes` 是该协议下的节点数，`traffic_7d` 是 7 天合计。 */
export interface OverviewProtocol {
  protocol: string;
  nodes: number;
  traffic_7d: number;
}

/** 协议趋势的单日点：该协议当天的下行原始字节。 */
export interface OverviewProtocolDay {
  day: string;
  bytes: number;
}

/** 协议趋势：最多 4 个协议 + `other`；`days` 已按升序补齐窗口内每一天。 */
export interface OverviewProtocolSeries {
  protocol: string;
  days: OverviewProtocolDay[];
}

/** Top 用户：`user_id` 直接对应 `users.id`（后端不拆 `user@tag`）。 */
export interface OverviewTopUser {
  user_id: string;
  username: string;
  traffic_7d: number;
}

/** 转发链健康度；概览告警卡只消费 `degraded` 与 `handshake_failures`。 */
export interface OverviewChains {
  total: number;
  degraded: number;
  blocked: number;
  forwards_total: number;
  forwards_failing: number;
  handshake_failures: number;
}

/** Top 服务器 mini 折线的一个点：5 分钟采样，字节/秒；某一侧可能为 null。 */
export interface OverviewRatePoint {
  /** 5 分钟桶起点（Unix 秒），后端按升序返回。 */
  ts: number;
  rx_bps: number | null;
  tx_bps: number | null;
}

/** Top 5 条目；当前契约只返回 `kind: "server"`。 */
export interface OverviewTopItem {
  kind: "server";
  /** 服务器 id；旧后端可能不返回。 */
  server_id?: string;
  name: string;
  traffic_7d: number;
  load1: number | null;
  online: boolean;
  /**
   * 最近 1 小时的网速采样（最多 12 点，升序）。
   * 旧后端可能不返回；不足 3 个有效点时前端不画线。
   */
  rates?: OverviewRatePoint[];
}

/**
 * 概览聚合契约（P14）：一次请求拿到图表、协议、链路与 Top 5。
 *
 * 既有的 `/api/v1/stats/overview` 继续供第一行 KPI 与告警计数使用，
 * 新接口失败时不会拖垮整页。
 */
/** 节点流量 Top：字段来自 `traffic_node_daily` JOIN `nodes` / `servers`。 */
export interface OverviewTopNode {
  node_id: string;
  name: string;
  protocol: string;
  server_name: string;
  traffic_7d: number;
}

/** 套餐用量分布：按用户当前套餐实例归集窗口内流量。 */
export interface OverviewPackageSplit {
  package_id: string;
  name: string;
  users: number;
  traffic_7d: number;
}

/**
 * 概览聚合的筛选作用域（新主控）。
 *
 * `server_ids` 是后端实际应用的集合；`filtered = false` 表示没有按服务器
 * 过滤（请求未带参数或旧主控）。旧主控完全不返回该字段，前端必须按
 * 「筛选能力未就绪」降级，不能把它当成空筛选。
 */
export interface OverviewScope {
  server_ids?: string[];
  servers_matched?: number;
  filtered?: boolean;
  /** true = 响应里的 `global` 与 `chains` 是全局口径，不随筛选变化。 */
  global?: boolean;
}

/** 筛选参数的告警；`unknown_ids` 是请求里主控不认识的服务器。 */
export interface OverviewWarnings {
  unknown_ids?: string[];
}

export interface OverviewData {
  kpi: OverviewKpi;
  series: OverviewSeriesPoint[];
  /**
   * 按天的协议下行趋势，最多 4 个协议 + `other`（只有存在第 5 个协议时才出现）。
   * 已按下行总量降序；`days` 升序且补齐窗口内所有自然日。
   */
  protocol_series: OverviewProtocolSeries[];
  /** 后端已按 `traffic_7d` 降序；前端仍会做一次防御性排序。 */
  protocols: OverviewProtocol[];
  chains: OverviewChains;
  /** 最多 5 条。 */
  top: OverviewTopItem[];
  /** Top 用户，最多 5 条；窗口内没有流量时为空。 */
  top_users: OverviewTopUser[];
  /** 节点流量 Top，最多 5 条；没有节点流量时是空数组（不补 0）。 */
  top_nodes: OverviewTopNode[];
  /** 套餐用量分布，最多 5 条，按流量降序；没有套餐流量时是空数组。 */
  package_split: OverviewPackageSplit[];
  /** 新主控：本次请求实际作用到的服务器范围；旧主控不返回。 */
  scope?: OverviewScope | null;
  /** 新主控：未知 server_ids 等非致命告警；旧主控不返回。 */
  warnings?: OverviewWarnings | null;
}

/*
 * 服务器状态视图契约：
 * `GET /api/v1/overview/server-health?hours=168&bucket=3600[&summary_only=1]`。
 *
 * `summary_only=1` 时 `servers` 恒为 `[]`（不跑 buckets），`summary` /
 * `scope` 仍按全部筛选 id 计算；前端用它的 `summary` 当全量 KPI，桶按页用
 * 普通请求取。旧主控忽略该参数时返回非空 `servers`，视为降级信号。
 *
 * 字段全部按可选处理：旧主控 / 半成品接口可能缺 summary、current 或
 * 某台服务器的 buckets；页面在 `lib/serverHealth.ts` 里统一归一化，
 * 缺数据按「无采样」显示，绝不伪造成 0。
 */
export interface OverviewServerHealthWindow {
  hours?: number;
  bucket_secs?: number;
  /** 新契约的顶层字段名是 `bucket`。 */
  bucket?: number;
  generated_at?: number;
}

export interface OverviewServerHealthCurrent {
  load1?: number | null;
  mem_used?: number | null;
  mem_total?: number | null;
  disk_used?: number | null;
  disk_total?: number | null;
  latency_ms?: number | null;
}

export interface OverviewServerHealthBucket {
  /** 桶起点（Unix 秒）。 */
  ts: number;
  /** 后端实际字段：该桶多数采样在线；true=100%，false=0%。 */
  online?: boolean;
  /** 后端实际字段：桶内平均 1 分钟负载。 */
  load1?: number | null;
  /** 后端实际字段：桶内平均内存占用比（0..1）。 */
  mem_ratio?: number | null;
  /** 后端实际字段：桶内平均磁盘占用比（0..1）。 */
  disk_ratio?: number | null;
  /** 旧/兼容字段：0..1；旧接口可能给 0..100 的百分比。 */
  online_ratio?: number | null;
  load1_avg?: number | null;
  load1_max?: number | null;
  mem_ratio_max?: number | null;
  disk_ratio_max?: number | null;
  samples?: number | null;
  outage_samples?: number | null;
}

export interface OverviewServerHealthServer {
  id: string;
  name: string;
  /** 后端新契约：真实在线状态；缺失时前端从最新桶推断。 */
  status?: string;
  /** 后端新契约：请求窗口内的可用率（0..1）。 */
  online_ratio?: number | null;
  current?: OverviewServerHealthCurrent | null;
  buckets?: OverviewServerHealthBucket[] | null;
}

export interface OverviewServerHealthSummary {
  /** 后端实际字段：24h 全局可用率（0..1，按采样数加权）。 */
  online_ratio_24h?: number | null;
  /** 后端实际字段：24h 可用率 < 90% 或最坏磁盘 >= 90% 的服务器数。 */
  abnormal_servers?: number | null;
  /** 后端实际字段：24h 内最坏磁盘占用比（0..1）。 */
  worst_disk_ratio?: number | null;
  /** 旧/兼容字段。 */
  uptime_24h?: number | null;
  uptime_7d?: number | null;
  anomaly_servers?: number | null;
  disk_max?: number | null;
  servers_without_samples?: number | null;
}

export interface OverviewServerHealthResponse {
  /** 后端实际字段：生成时间（Unix 秒）。 */
  generated_at?: number;
  /** 后端实际字段：窗口小时数。 */
  hours?: number;
  /** 后端实际字段：桶宽（秒）。 */
  bucket?: number;
  summary?: OverviewServerHealthSummary;
  servers: OverviewServerHealthServer[];
  /** 旧/兼容的嵌套窗口字段。 */
  window?: OverviewServerHealthWindow;
}

/*
 * 链路时延视图契约：
 * `GET /api/v1/overview/chain-health?hours=24&bucket=900&server_ids=...`。
 *
 * 字段全部按可选处理：旧主控 / 半成品接口可能缺 summary、某条链的 series
 * 或逐段数据；页面在 `lib/chainHealth.ts` 里统一归一化，缺数据按「无样本」
 * 显示，绝不伪造成 0ms。
 */
export interface OverviewChainHealthPoint {
  /** 桶起点（Unix 秒）。 */
  ts?: number;
  p50?: number | null;
  p10?: number | null;
  p90?: number | null;
  samples?: number | null;
  /** 该时间桶的整链丢包（%）；桶内没有探测时为 null。 */
  loss_pct?: number | null;
}

/** 链的起点 / 终点：契约的 `chains[].entry` / `chains[].exit`。 */
export interface OverviewChainHealthEndpoint {
  server_id?: string | null;
  server_name?: string | null;
  address?: string | null;
  ip?: string | null;
  port?: number | null;
  /** `internal` 表示地址回退到了内网地址；正常时字段缺失。 */
  address_source?: string | null;
}

export interface OverviewChainHealthSegment {
  /** 段号，从 1 开始。 */
  seq?: number;
  from?: string | null;
  to?: string | null;
  p50?: number | null;
  delta_ms?: number | null;
  contribution_pct?: number | null;
  /** 当前窗口探测次数；没有探测时 0，`loss_pct` 为 null。 */
  attempts?: number | null;
  /** 当前窗口探测失败次数。 */
  failures?: number | null;
  /** 当前窗口丢包（%）；attempts = 0 时为 null。 */
  loss_pct?: number | null;
  /** 新契约可能直接给逐段序列；旧主控没有。 */
  series?: (OverviewChainHealthPoint | null)[] | null;
}

/** 新契约的 `chains[].nodes[]`；旧主控不返回。 */
export interface OverviewChainHealthNode {
  /** 路径序号：source = 0，target 在末位。 */
  seq?: number | null;
  server_id?: string | null;
  name?: string | null;
  /** `source` | `hop` | `target`；未知值按位置推断。 */
  role?: string | null;
  /** `online` / `offline` …；目标节点为 null。 */
  status?: string | null;
  /** 该组全部成员；目标节点为空数组。 */
  members?: {
    server_id?: string | null;
    name?: string | null;
    status?: string | null;
  }[] | null;
  /** 组成员数；契约与 `members.length` 一致。 */
  member_count?: number | null;
}

export interface OverviewChainHealthDiagnosis {
  /** `single_hop` | `overall` | `unknown`；未知值按 unknown 处理。 */
  kind?: string;
  seq?: number | null;
}

/** 整链探测计数（各段之和）。 */
export interface OverviewChainHealthLossSamples {
  attempts?: number | null;
  failures?: number | null;
}

/** 最后一跳可测性；旧主控不返回。 */
export interface OverviewChainHealthLastHop {
  measurable?: boolean | null;
  /** `engine_unsupported` / `protocol_unsupported`；可测时为 null。 */
  reason?: string | null;
}

/** 链级可用性状态；旧主控不返回。 */
export interface OverviewChainHealthStatus {
  /** `ok` / `degraded` / `blocked` / `unknown`；未知值按缺失处理。 */
  kind?: string | null;
  /** `node_offline` / `node_unhealthy` / `unmeasurable` / `no_samples` / `slow`。 */
  cause?: string | null;
  node?: { seq?: number | null; name?: string | null } | null;
}

export interface OverviewChainHealthChain {
  id?: string;
  name?: string;
  /** 跳数（逐段行数）。 */
  hops?: number | null;
  /** 没有历史数据的跳；最后一跳通常在这里。 */
  missing_hops?: number[] | null;
  /** 合计是否由缺失跳估算。 */
  estimated?: boolean | null;
  /** 链级可用性状态；旧主控缺失。 */
  status?: OverviewChainHealthStatus | null;
  /**
   * 最后一跳可测性；旧主控缺失。
   * `measurable = false` 时最后一跳是「测不了」，不是「没数据」。
   */
  last_hop?: OverviewChainHealthLastHop | null;
  /** 链入口；旧主控缺失。 */
  entry?: OverviewChainHealthEndpoint | null;
  /** 链出口；旧主控缺失。 */
  exit?: OverviewChainHealthEndpoint | null;
  /** 路径节点（含 source / target）；旧主控缺失时前端按 segments 回退。 */
  nodes?: OverviewChainHealthNode[] | null;
  series?: (OverviewChainHealthPoint | null)[] | null;
  segments?: OverviewChainHealthSegment[] | null;
  diagnosis?: OverviewChainHealthDiagnosis | null;
  /** 整链丢包（%）；无探测时为 null。 */
  loss_pct?: number | null;
  /** 部分跳没有探测数据：`loss_pct` 只是可见跳的汇总。 */
  loss_partial?: boolean | null;
  /** 整链探测计数；旧主控缺失。 */
  loss_samples?: OverviewChainHealthLossSamples | null;
}

export interface OverviewChainHealthHop {
  chain_id?: string | null;
  chain_name?: string | null;
  seq?: number | null;
  p50_ms?: number | null;
}

/** 丢包最严重的链。 */
export interface OverviewChainHealthWorstLoss {
  chain_id?: string | null;
  chain_name?: string | null;
  loss_pct?: number | null;
}

export interface OverviewChainHealthSummary {
  /** 各链逐段时延的中位数（跳间 P50）。 */
  hop_p50_ms?: number | null;
  /** 较上一周期变化（毫秒）；负数是变快。 */
  delta_ms?: number | null;
  slow_chains?: number | null;
  total_chains?: number | null;
  worst_hop?: OverviewChainHealthHop | null;
  /** 全局面板丢包（%）；旧主控缺失时为 null。 */
  loss_pct?: number | null;
  worst_loss?: OverviewChainHealthWorstLoss | null;
}

export interface OverviewChainHealthResponse {
  generated_at?: number;
  hours?: number;
  bucket?: number;
  summary?: OverviewChainHealthSummary;
  chains: OverviewChainHealthChain[];
  /** 新主控：本次请求实际作用到的服务器范围；旧主控不返回。 */
  scope?: OverviewScope | null;
  warnings?: OverviewWarnings | null;
}

/* ------------------------------------------------------------------ */
/* 转发链模板洞察                                                      */
/* ------------------------------------------------------------------ */

export interface OverviewChainTemplateStatus {
  /** `ok` / `degraded` / `blocked`；未知值由前端降级为 unknown。 */
  kind?: string | null;
  cause?: string | null;
}

export interface OverviewChainTemplateUser {
  id?: string | null;
  name?: string | null;
  chains?: number | null;
}

export interface OverviewChainTemplateTarget {
  host?: string | null;
  port?: number | null;
  chains?: number | null;
  /** 列表接口不带 users；详情接口的 targets 才带。 */
  users?: (OverviewChainTemplateUser | null)[] | null;
}

export interface OverviewChainTemplateStrategy {
  strategy?: string | null;
  chains?: number | null;
  users?: number | null;
}

export interface OverviewChainTemplateListItem {
  id?: string | null;
  name?: string | null;
  hops?: number | null;
  enabled?: boolean | null;
  chains?: number | null;
  users?: number | null;
  status?: OverviewChainTemplateStatus | null;
  strategies?: (OverviewChainTemplateStrategy | null)[] | null;
  targets?: (OverviewChainTemplateTarget | null)[] | null;
}

export interface OverviewChainTemplateListResponse {
  generated_at?: number | null;
  items?: (OverviewChainTemplateListItem | null)[] | null;
}

export interface OverviewChainTemplateNodeMember {
  server_id?: string | null;
  name?: string | null;
  /** `online` / `offline`；缺失按 unknown 处理。 */
  status?: string | null;
  chains?: number | null;
  users?: number | null;
}

export interface OverviewChainTemplateNode {
  seq?: number | null;
  /** `source` / `hop` / `target`；缺失按位置推断。 */
  role?: string | null;
  name?: string | null;
  members?: (OverviewChainTemplateNodeMember | null)[] | null;
}

export interface OverviewChainTemplateEndpointRef {
  seq?: number | null;
  member?: string | null;
}

export interface OverviewChainTemplateEdge {
  seq?: number | null;
  from?: OverviewChainTemplateEndpointRef | null;
  to?: OverviewChainTemplateEndpointRef | null;
  chains?: number | null;
  users?: number | null;
  p50_ms?: number | null;
  loss_pct?: number | null;
}

export interface OverviewChainTemplateSeriesPoint {
  ts?: number | null;
  chains?: number | null;
  users?: number | null;
}

/** 没有被任何链用到的模板候选成员；旧主控不返回。 */
export interface OverviewChainTemplateUnusedCandidate {
  /** 成员在模板里的组号。 */
  seq?: number | null;
  server_id?: string | null;
  name?: string | null;
  status?: string | null;
}

export interface OverviewChainTemplateDetailResponse {
  template?: {
    id?: string | null;
    name?: string | null;
    hops?: number | null;
    created_at?: number | null;
    /** 链的跳数 / 成员是否与模板当前定义不一致；旧主控缺失。 */
    stale?: boolean | null;
    /** 双语不一致说明；stale = false 时为 null。 */
    stale_reason?: string | null;
  } | null;
  nodes?: (OverviewChainTemplateNode | null)[] | null;
  edges?: (OverviewChainTemplateEdge | null)[] | null;
  targets?: (OverviewChainTemplateTarget | null)[] | null;
  users?: (OverviewChainTemplateUser | null)[] | null;
  series?: (OverviewChainTemplateSeriesPoint | null)[] | null;
  /** `series` 的口径；新契约固定 `existing_chains`，旧主控缺失。 */
  series_basis?: string | null;
  /** 未被任何链使用的候选成员；旧主控缺失。 */
  unused_candidates?: (OverviewChainTemplateUnusedCandidate | null)[] | null;
  strategies?: (OverviewChainTemplateStrategy | null)[] | null;
}

/**
 * P2：节点维度流量，见 docs/PLAN.md「P2：节点维度流量明细」。
 *
 * `uplink` / `downlink` / `weighted` 是 `days` 窗口内的合计，
 * `today_bytes` / `month_bytes` 是后端按 UTC+8 算好的加权值。
 */
export interface NodeTraffic {
  node_id: string;
  node_tag: string;
  name: string;
  server_id: string;
  server_name: string;
  protocol: string;
  transport: string;
  security: string;
  uplink: number;
  downlink: number;
  weighted: number;
  today_bytes: number;
  month_bytes: number;
}

/** 节点上按用户归因的流量切片，按 weighted 降序返回。 */
export interface NodeTrafficUser {
  user_id: string;
  username: string;
  uplink: number;
  downlink: number;
  weighted: number;
}

export interface NodeTrafficDetail {
  node: NodeTraffic;
  /** 缺失日期已由后端补 0，升序排列。 */
  days: TrafficDay[];
  /** Top N 用户，最多 `top` 条。 */
  users: NodeTrafficUser[];
}

/** 转发日表对账：窗口合计（`bytes` 原始 / `weighted` 计费）。 */
export interface ForwardUsageTotals {
  bytes: number;
  weighted: number;
}

/** 转发日表对账：一天一行，缺失日由后端补 0。 */
export interface ForwardUsageDay {
  day: string;
  bytes: number;
  weighted: number;
}

/**
 * 按转发聚合的一行。
 *
 * 转发或用户删除后历史行仍会返回：`name` / `user_name` 回落为「已删除」，
 * `forward_deleted` / `user_deleted` 供界面按当前语言显示。
 */
export interface ForwardUsageRow {
  forward_id: string;
  name: string;
  forward_deleted?: boolean;
  user_id: string;
  user_name: string;
  user_deleted?: boolean;
  bytes: number;
  weighted: number;
}

export interface ForwardUsage {
  totals: ForwardUsageTotals;
  /** 升序、连续；长度等于请求的 days。 */
  days: ForwardUsageDay[];
  by_forward: ForwardUsageRow[];
}

/** 用户端没有 `user_name`（自己看自己），其余字段与管理员一致。 */
export interface MeForwardUsageRow {
  forward_id: string;
  name: string;
  forward_deleted?: boolean;
  user_id: string;
  bytes: number;
  weighted: number;
}

/**
 * 用户端日行：比管理员接口多链入口两列（迁移 0073）。
 *
 * `days[].bytes` / `weighted` 仍只含普通转发；`chain_*` 是同日链入口的原始 /
 * 计费字节。旧后端不返回时按 0 处理，普通转发线不受影响。
 */
export interface MeForwardUsageDay extends ForwardUsageDay {
  chain_bytes?: number;
  chain_weighted?: number;
}

export interface MeForwardUsage {
  /** 仅普通转发；链入口口径单独在 `chain_totals`。 */
  totals: ForwardUsageTotals;
  /**
   * 转发链入口合计（迁移 0073 起返回）。旧后端没有该字段，按 0 处理；
   * 卡片汇总直接由 `days` 求和，确保数字与两条线永远一致。
   */
  chain_totals?: ForwardUsageTotals;
  days: MeForwardUsageDay[];
  by_forward: MeForwardUsageRow[];
}

/** P4：用户自助契约，见 docs/PLAN.md「P4：用户端自助（本轮契约）」。 */
export interface MeSummaryUser {
  id: string;
  username: string;
  /** 当前数据模型没有 email 列，后端固定返回 null；界面按「未填写」处理。 */
  email: string | null;
  role: UserRole;
  short_code: string;
  used_bytes: number;
  quota_bytes: number | null;
  /** 是否已超出账户总额度；后端算好，用于自助页的账户级横幅。 */
  quota_exceeded: boolean;
}

/** 概览卡用的主套餐（多张卡时后端取「最新可用」，否则取最新一张）。 */
export interface MePackageSummary {
  name: string;
  /**
   * 生效总额度：多张生效卡累加，再受账户 `users.quota_bytes` 总闸约束；
   * 总闸已耗尽时等于账户总额度；全部耗尽时是历史卡的聚合额度。
   * null / 0 都表示不限。
   */
  traffic_limit: number | null;
  /** Unix 秒；null = 永不过期。 */
  expires_at: number | null;
  /**
   * 主套餐限速档位（kbps）。`null` / `0` 都表示不限，正数是近似档位；
   * 旧后端不返回该字段，展示层按「不限速」处理。它是 Xray `bufferSize`
   * 换算出的近似限速，不是精确带宽。
   */
  speed_limit_kbps?: number | null;
}

/** 已用 / 剩余 / 剩余天数 / 状态，全部由后端算好。 */
export interface MeUsage {
  used_bytes: number;
  /**
   * 与 `used_bytes` 同一个展示口径的生效总额度（多卡聚合 / 账户总闸 /
   * 历史回退）；null = 不限或没有套餐。旧后端不返回时退回
   * `package.traffic_limit`。
   */
  quota_bytes?: number | null;
  /** 不限量时为 null；用尽时为 0。 */
  remaining_bytes: number | null;
  /** 已过期 = 0，永不过期 = null。 */
  days_left: number | null;
  /**
   * 最早有效到期时间（Unix 秒）：只看 active 实例；有永久卡或没有有效卡
   * 时为 null。旧后端不返回该字段（undefined），前端回退 `packages` 计算。
   */
  next_expires_at?: number | null;
  status: UserPackageStatus | "none";
}

/**
 * 「我的节点」列表项：当前会话用户授权范围内的节点。
 *
 * `address` / `port` 是订阅导出器实际写进配置的连接端点（含 NAT 的对外端口），
 * 因此与用户导入订阅后看到的地址一致；不含 token / 配置。
 * 历史脏数据保持 `""` / `0`，前端按「—」展示，绝不编造。
 */
export interface MeNode {
  id: string;
  name: string;
  tag: string;
  protocol: string;
  server_name: string;
  /** 连接地址；空串 = 后端没有可公开的地址（不是服务器名、内网地址或 SNI）。 */
  address: string;
  /** 连接端口；0 / 非法 = 无法给出可连接端点。 */
  port: number;
  /**
   * 节点最后配置更新时间；旧后端不返回。用于推导订阅内容更新时间，
   * 不是连接时间 / 最后在线时间。
   */
  updated_at?: number | null;
}

/**
 * 按节点用量的一项（`GET /api/v1/me/node-usage?days=7`）。
 *
 * `bytes` 是 `SUM(weighted)`，与 `/me/summary` 的已用流量、配额判定同口径；
 * `share` 的分母是本次返回的全部节点用量之和（0..1）。节点被删除后历史行
 * 仍保留：`node_deleted = true`、`node_id = null`、`node_name` 为「已删除」。
 * `in_scope = false` 表示节点已不在当前套餐的覆盖范围内，但历史用量仍返回；
 * 字段缺失（旧后端）按覆盖中处理。
 */
export interface MeNodeUsageItem {
  node_id: string | null;
  node_name: string;
  server_name: string;
  bytes: number;
  /** 0..1；总量为 0 时后端一律返回 0。 */
  share: number;
  node_deleted: boolean;
  /** false = 当前套餐不再覆盖该节点（历史行仍展示）；缺失 / true = 覆盖中。 */
  in_scope?: boolean;
}

/** `GET /api/v1/me/node-usage?days=7`；items 按 bytes 降序。 */
export interface MeNodeUsage {
  days: number;
  items: MeNodeUsageItem[];
}

/**
 * 单个节点的服务器状态（`GET /api/v1/me/node-status`）。
 *
 * `online` 只认 `servers.status`；`latency_ms` / `uptime_24h` 来自 24h 采样
 * 聚合。`has_data = false` 表示窗口内没有任何采样，此时两个指标都是 `null`，
 * 展示层显示 `—`，绝不补 0。`uptime_24h` 已是百分比（0..100，一位小数）。
 */
export interface MeNodeStatusItem {
  node_id: string;
  node_name: string;
  server_name: string;
  online: boolean;
  latency_ms: number | null;
  uptime_24h: number | null;
  /** Unix 秒；从未连接过为 null。 */
  last_seen_at: number | null;
  has_data: boolean;
}

/** `GET /api/v1/me/node-status`；与 `/me/summary.nodes` 同源。 */
export interface MeNodeStatusResponse {
  items: MeNodeStatusItem[];
}

export interface MeSubscription {
  /** 后端优先返回配置好的绝对地址；旧版后端可能返回站内相对路径。 */
  url: string;
  /** 订阅短码最后一次重置的 Unix 秒。 */
  updated_at: number;
  /**
   * 订阅内容（节点集合 / 输出配置）最后一次变化的 Unix 秒。
   * 后端尚未返回时前端退回 `updated_at`，并在文案上标明是「链接」时间。
   */
  content_updated_at?: number | null;
}

/**
 * 用户自助转发（`/api/v1/me/forwards`）。
 *
 * 与管理员侧 `Forward` 不同：这里只暴露用户需要看到的入口地址与目标，
 * 不含引擎、运行时错误等管理字段；`entry_address` 例如 `203.0.113.10:24123`。
 */
export interface MeForwardServer {
  id: string;
  name: string;
  /**
   * 服务器当前是否在线（新后端可选字段）。
   *
   * 旧后端不返回；缺失时前端显示灰色「状态未知」，不猜在线。
   */
  online?: boolean;
}

export interface MeForward {
  id: string;
  server_id: string;
  server_name: string;
  /** 系统自动分配的监听端口。 */
  listen_port: number;
  /** 完整入口地址（含端口）；后端可能暂未返回时展示层用 `entryLabel` 兜底。 */
  entry_address: string;
  target_host: string;
  target_port: number;
  /** 自助转发只允许 TCP 或 TCP+UDP，不会出现 `udp`。 */
  protocol: ForwardProtocol;
  enabled: boolean;
  /** 是否把这条转发的流量计入自己的套餐；旧后端可能不返回。 */
  count_traffic?: boolean;
  /** 配置层面无法下发时的稳定错误码（与管理员转发列表同口径）。 */
  blocked_code?: string | null;
  /** 中文兜底说明；前端优先按 `blocked_code` 走 errors 词典翻译。 */
  blocked_reason?: string | null;
  created_at: number;
}

export interface MeForwardQuota {
  used: number;
  /** 0 = 当前套餐不支持自助转发。 */
  limit: number;
}

/**
 * 列表响应。`servers` / `available_servers` 是允许创建转发的服务器，
 * 供后端未在 `/me/summary` 里返回 `forward_servers` 时兜底。
 */
export interface MeForwardsResponse {
  items: MeForward[];
  quota: MeForwardQuota;
  servers?: MeForwardServer[] | null;
  available_servers?: MeForwardServer[] | null;
}

export interface CreateMeForwardInput {
  server_id: string;
  target_host: string;
  target_port: number;
  /** 缺省 = `tcp`；用户侧只提供 TCP / TCP+UDP。 */
  protocol?: "tcp" | "both";
}

export interface UpdateMeForwardInput {
  enabled?: boolean;
  /** 是否把这条转发的流量计入自己的套餐。 */
  count_traffic?: boolean;
}

/** 新建响应兼容 `{ forward }` / `{ item }` / 直接返回 item 三种形状。 */
export interface CreateMeForwardResponse {
  forward?: MeForward;
  item?: MeForward;
}

export interface MeSummary {
  user: MeSummaryUser;
  /** 没有任何套餐实例时为 null。 */
  package: MePackageSummary | null;
  usage: MeUsage;
  /** 实际可输出订阅配置的节点；`nodes_unavailable` 只计数、不在这里。 */
  nodes: MeNode[];
  /**
   * 节点分页元数据（纯增量，旧后端不返回）。
   *
   * `nodes_limit = 0` / 缺失 = 未分页，此时 `nodes` 是完整数组；
   * 显式传 `nodes_limit` 后只返回当前页，`nodes_total` 始终是总数。
   */
  nodes_total?: number | null;
  nodes_offset?: number | null;
  nodes_limit?: number | null;
  nodes_has_more?: boolean | null;
  nodes_next_offset?: number | null;
  /**
   * 在套餐 / 用户范围内、但无法生成订阅配置的节点数（缺 REALITY 公钥 /
   * SS 密码 / 服务器地址等）。旧后端不返回时按 0 处理。
   */
  nodes_unavailable?: number | null;
  subscription: MeSubscription;
  /** 当前套餐允许自助转发的条数；旧后端不返回时以列表响应的 `quota` 为准。 */
  forward_limit?: number | null;
  /**
   * 当前套餐允许自助转发的服务器。后端未返回时回落到
   * `GET /api/v1/me/forwards` 的 `servers` / `available_servers`。
   */
  forward_servers?: MeForwardServer[] | null;
  /**
   * `forward_servers` 为空时的原因码：
   * `package.forward_servers_empty`（有额度但没授权服务器）/
   * `package.forward_limit_zero`（套餐本身不允许）。旧后端不返回。
   */
  forward_servers_reason?: string | null;
  /** 兼容字段：套餐明细（quota_override=0 表示显式不限）。 */
  packages: UserPackageView[];
  /** 兼容字段：今日/本月流量。 */
  traffic: { today_bytes: number; month_bytes: number };
  /** 兼容字段：与 `subscription.url` 相同的地址。 */
  subscription_url: string;
}

export type MeTraffic = TrafficStats;

/** `POST /api/v1/me/subscription/reset`：旧链接立即失效。 */
export interface ResetSubscriptionResponse {
  url: string;
  updated_at: number;
}

/**
 * P13：`POST /api/v1/alerts/test` 的响应。
 *
 * 后端还会返回 `configured` 与 `message`（未配置渠道时的提示）；
 * 卡片只消费 `results`，其余字段忽略，避免旧后端缺字段时崩掉。
 */
export interface AlertTestResponse {
  results: AlertTestResult[];
}

/** 秘密解不开时后端在顶层返回的键名；PATCH / GET 都可能带。 */
export interface SecretErrors {
  /** 无法用当前主密钥解密的秘密键名。 */
  keys: string[];
}

/**
 * GET /api/v1/settings 的顶层字段：秘密解不开时后端仍返回 200，
 * 额外带 `secret_errors.keys`。`items` 里对应秘密字段会为空。
 */
export interface SettingsResponse {
  items: Settings;
  secret_errors?: SecretErrors | null;
}

/**
 * `POST /api/v1/settings/reset-subscription-secret`：删除并让后端重新生成
 * 订阅派生 secret。旧后端没有该端点（404），调用方按「不支持」降级。
 *
 * 成功响应带 `code` 与中英双语 `message`；文案由前端 i18n 负责，这里只把
 * 它当可选调试信息，不直接渲染（避免中英混排 / 语言不跟随界面）。
 */
export interface ResetSubscriptionSecretResponse {
  ok?: boolean;
  code?: string;
  message?: string;
}

/** P1：运维基础设置，见 docs/PLAN.md「P1：运维基础」。 */
export interface Settings {
  /** 面板名称；后端缺失该键时会回落到默认值。 */
  panel_name: string;
  /** 限流窗口内允许的连续失败次数，1–20。 */
  login_max_attempts: number;
  /** 触发限流后的锁定时长（秒），60–86400。 */
  login_lock_secs: number;
  /**
   * 同一 IP 跨账号失败是否锁定整个 IP；关闭后仍保留单账号/(用户,IP) 限制。
   * 旧版后端完全不返回该键；设置页只有 GET 返回过它时才显示并提交。
   */
  login_ip_lock_enabled?: boolean | null;
  /** 登录会话有效期（小时），1–720。 */
  session_ttl_hours: number;
  /**
   * P5：批量 Agent 升级的并发数，1–5，默认 1。
   * 旧版后端可能不返回该键，设置页按 1 兜底。
   */
  agent_upgrade_concurrency: number;
  /**
   * 公开状态页总开关，0/1；后端缺省为 1（开启）。
   * 契约是数字，旧后端 / 旧数据可能给 boolean 或字符串，读取时统一归一化。
   */
  public_status_enabled?: number | boolean | string | null;
  /**
   * 是否在公开页显示到期与价格，0/1，默认 1。
   * 新设置项，旧后端完全不返回该键；前端按默认开启处理，
   * 保存时也只在后端已支持（GET 返回了该键）时才提交，避免整份 PATCH 被拒。
   */
  public_billing_visible?: number | boolean | string | null;
  /**
   * 公开详情是否展示 24h CPU / 内存 / 硬盘趋势，JSON 布尔，默认 false。
   * 关闭时详情接口的 `metrics_24h` 整体为 null；旧后端不返回该键。
   */
  public_server_metrics?: number | boolean | string | null;
  /**
   * 是否在 `metrics_24h` 里追加连接数 / 进程数，JSON 布尔，默认 false。
   * 依赖 `public_server_metrics`：总开关关闭时这两个数组不返回。
   */
  public_server_conn_process?: number | boolean | string | null;
  /**
   * 主控位置（设置 → 常规）。
   *
   * - `master_country_override`：人工指定的 ISO2；空串 = 跟随自动探测。
   * - `master_country_detected`：自动探测结果，**只读**，由后端后台任务写入。
   * - `master_geo_auto`：是否允许后台任务发起探测请求。
   * - `master_geo_url`：探测端点；空 = 使用内置默认地址，非空必须是 https。
   * - `public_master_location`：是否在公开探针页输出主控国家。默认关闭。
   *
   * 旧后端不返回这些键；设置页据此整块降级，保存时也不提交。
   */
  master_country_override?: string | null;
  master_country_detected?: string | null;
  master_geo_auto?: number | boolean | string | null;
  master_geo_url?: string | null;
  public_master_location?: number | boolean | string | null;
  /**
   * 对外信息（用户端「联系管理员」与公告横幅）。旧版后端不返回这些键；
   * 设置页据此把整块降级为「当前后端不支持」，保存时也不提交。
   */
  contact_telegram?: string | null;
  contact_email?: string | null;
  contact_url?: string | null;
  contact_note?: string | null;
  announcement?: string | null;
  /** `info` / `warning`；空或未知值按 `info` 展示。 */
  announcement_level?: string | null;
  /** 公告正文的更新时间（Unix 秒）；只在内容变化时由服务端写入。 */
  announcement_updated_at?: number | string | null;
  /**
   * 对外地址：Agent 纳管（安装/升级）与订阅链接。空 = 按当前请求地址推导；
   * 订阅为空时回退到 `agent_base_url`。旧版后端可能不返回这两个键。
   */
  agent_base_url?: string | null;
  subscription_base_url?: string | null;
  /**
   * P13：告警通知。旧版后端可能不返回这些键，设置页按空值 / 默认值处理。
   * Telegram 需要 Token 与 Chat ID 同时存在才会发送。
   */
  /**
   * 后端永远返回空串（不回显明文）；是否已保存看 `telegram_bot_has_token`，
   * PATCH 时留空 = 保持不变。
   */
  telegram_bot_token?: string | null;
  telegram_bot_has_token?: boolean | null;
  telegram_chat_id?: string | null;
  /**
   * 管理员 Telegram 命令 Bot 的授权 chat id 列表（后端返回规范化后的逗号串）
   * 与总开关；需同时配置 `telegram_bot_token` 与至少一个管理员 chat id 才启动。
   */
  telegram_admin_chat_ids?: string | null;
  telegram_bot_enabled?: boolean | null;
  /**
   * P14.5：面向用户的独立通知 Bot，与上面的管理员告警 Bot 互不影响。
   * `user_bot_token` 后端永远返回空串（不回显明文）；是否已保存看
   * `user_bot_has_token`，PATCH 时留空 = 保持不变。
   */
  user_bot_token?: string | null;
  user_bot_has_token?: boolean | null;
  /** 不带 `@`；空 = 由后端调用 getMe 并缓存。 */
  user_bot_username?: string | null;
  /** 长轮询与 outbox 投递的总开关，默认 false。 */
  user_bot_enabled?: boolean | null;
  /** 只接受 https:// 绝对地址；空 = 不启用 Webhook。 */
  webhook_url?: string | null;
  /**
   * GET 永远返回空串（地址可能带 token，不回显）；是否已保存看这个布尔值。
   * PATCH 留空 / 不传 = 保持不变，显式 `null` = 清空。
   */
  webhook_has_url?: boolean | null;
  /**
   * 旧库保存的 Webhook 不符合当前 https:// 校验（典型：升级前遗留的 http://）。
   * 原值仍保留在库中，`webhook_url_masked` 给出打码后的可用展示值；真实告警暂停。
   */
  webhook_invalid?: boolean | null;
  /** 无效地址是否只是缺 https（http://）；供 UI 给出“改为 https”的提示。 */
  webhook_needs_https?: boolean | null;
  /** 无效 Webhook 的打码原值（scheme://host/***）；合法地址仍不回显。 */
  webhook_url_masked?: string | null;
  /** 逗号分隔的事件白名单；空串 = 不发送任何告警。 */
  alert_events?: string | null;
  /** 同类告警去抖秒数，0–86400，默认 600。 */
  alert_cooldown_secs?: number | null;
  /**
   * P17：版本更新检测。旧版后端可能不返回这些键，设置页按默认值处理。
   * `update_check_interval_hours` 范围 1–168。
   */
  update_check_enabled?: boolean | null;
  update_check_interval_hours?: number | null;
  update_check_notify?: boolean | null;
  /**
   * 异地备份（WebDAV）。`backup_webdav_password` 后端永远返回空串，
   * 是否已保存看 `backup_webdav_has_password`；保存时留空 = 保持不变。
   */
  backup_webdav_enabled?: boolean | null;
  backup_webdav_url?: string | null;
  /** 旧库保存的 WebDAV 地址不符合 https:// 校验（典型：升级前遗留的 http://）。 */
  backup_webdav_url_invalid?: boolean | null;
  /** 无效地址是否只是缺 https（http://）；供 UI 给出「改为 https」的提示。 */
  backup_webdav_url_needs_https?: boolean | null;
  backup_webdav_username?: string | null;
  backup_webdav_password?: string | null;
  backup_webdav_has_password?: boolean | null;
  backup_webdav_interval_hours?: number | null;
  backup_webdav_keep?: number | null;
  /**
   * 备份是否加密，默认 true。关闭后导出与异地备份都是明文 `.db.gz`；
   * 旧版后端可能不返回该键，UI 按 true 处理。
   */
  backup_encrypt?: boolean | null;
  /**
   * 计费汇率：`{ "USD": 7.20, "EUR": 7.80 }`（CNY per 1 unit）。
   * 后端可能以对象或 JSON 字符串返回；旧主控完全没有该键。
   * 前端统一走 `lib/costOverview.ts::parseFxRates` 归一化，未知币种不计入总额。
   */
  fx_rates?: unknown;
  /** 汇率更新时间：Unix 秒 / 毫秒 / ISO 字符串；旧主控没有该键。 */
  fx_rates_updated_at?: unknown;
  /**
   * 前端把顶层 `secret_errors` 合并到 items 上，方便页面统一消费；
   * 后端 PATCH / GET 的响应里它是与 `items` 同级的字段。
   */
  secret_errors?: SecretErrors | null;
}

export type UpdateSettingsInput = Partial<Omit<Settings, "secret_errors">>;

/** 作用域化 API Token（管理端列表；永远不含明文/哈希）。 */
export interface ApiTokenRow {
  id: string;
  name: string;
  scope: ApiTokenScope;
  /** 创建者；null = 迁移 0090 之前的无属主旧 token。 */
  owner_user_id?: string | null;
  created_at: number;
  /** 从未使用时为 null；由后端批量异步写回。 */
  last_used_at: number | null;
  /** null = 永久有效。 */
  expires_at: number | null;
  /** null = 未吊销。 */
  revoked_at: number | null;
}

export interface CreateApiTokenInput {
  name: string;
  scope: ApiTokenScope;
  /** Unix 秒；不传 = 永久有效。 */
  expires_at?: number | null;
}

/** 创建响应里的 `token` 明文只出现这一次。 */
export interface CreateApiTokenResponse {
  token: string;
  item: ApiTokenRow;
}

/** 概览页「过期套餐实例」批量续期：只返回实际改动行数。 */
export interface BatchRenewExpiredResponse {
  updated: number;
}

/** 概览页「最近断流」清理：只返回实际删除行数。 */
export interface CleanupEnforcementEventsResponse {
  deleted: number;
}

/** 概览页「超额用户」批量停用：对话框第一步的预检人数。 */
export interface OverQuotaUserCountResponse {
  count: number;
}

/** 概览页「超额用户」批量停用：只返回实际停用人数（0 = 没有可停用的）。 */
export interface BatchDisableOverQuotaResponse {
  disabled: number;
}

export interface ChangePasswordInput {
  old_password: string;
  new_password: string;
}

export const api = {
  health: () => request<Health>("/api/v1/health"),
  version: () => request<{ version: string }>("/api/v1/version"),
  /**
   * P10：公开状态页。无需登录；设置里关闭开关时后端返回 404
   * （code `public_status.disabled`），页面按「状态页已关闭」处理。
   */
  publicStatus: () => request<PublicStatus>("/api/v1/public/status"),
  /**
   * 对外信息（联系方式 + 公告），无需登录。
   * 旧后端没有该端点（404），用户端退化成纯文本「联系管理员」。
   */
  publicSite: () => request<PublicSite>("/api/v1/public/site"),
  /** 单机详情；旧后端会 404，调用方回落到列表数据。 */
  publicStatusDetail: (id: string) =>
    request<PublicStatusDetail>(
      `/api/v1/public/status/${encodeURIComponent(id)}`,
    ),
  /**
   * 单机资源趋势任意范围；旧后端没有该端点（404），调用方退回 24h 并禁用
   * 其它范围。`signal` 供切换 / 卸载时取消慢请求，避免旧响应覆盖新范围。
   */
  publicStatusMetrics: (
    id: string,
    range: PublicMetricRange,
    signal?: AbortSignal,
  ) =>
    request<PublicStatusMetrics>(
      publicStatusMetricsPath(id, range),
      signal ? { signal } : undefined,
    ),
  /** 概览聚合（P14）：图表、协议分布、链路健康度与 Top 5。 */
  overview: {
    /**
     * 概览聚合。`serverIds` 非空时附加 `server_ids=id1,id2`；
     * 旧主控会忽略该参数（响应不带 `scope`），调用方按「筛选未就绪」降级。
     */
    get: (days: number, serverIds: readonly string[] = []) => {
      const params = new URLSearchParams({ days: String(days) });
      return serverScopedRequest<OverviewData>(
        "/api/v1/overview",
        params,
        serverIds,
      );
    },
    /**
     * 服务器状态视图：每台服务器的小时桶 + 汇总。
     *
     * `serverIds` 非空时附加 `server_ids=id1,id2`，后端据此筛选并在
     * `summary` 里给出筛选后的 KPI；旧主控会忽略该参数（前端容忍）。
     * 全选时调用方必须传空数组，避免 200+ 台的超长 URL 与 400。
     *
     * `summaryOnly = true` 时附加 `summary_only=1`：后端只跑 24h 汇总并返回
     * `servers: []`（没有 buckets），`summary` / `scope` 仍按全部筛选 id 计算。
     * 旧主控忽略该参数、照常返回全量桶；调用方必须能识别并回退。
     *
     * 旧主控没有该接口（404），查询层会把它转成「需要新版本主控」。
     */
    serverHealth: (
      hours: number,
      bucket: number,
      serverIds: readonly string[] = [],
      summaryOnly = false,
    ) => {
      const params = new URLSearchParams({
        hours: String(hours),
        bucket: String(bucket),
      });
      // `summary_only=1`：只要 24h 汇总（servers 恒为 []），KPI 用；
      // 旧主控忽略该参数并返回全量桶，调用方据此降级（见 ServerHealthView）。
      if (summaryOnly) params.set("summary_only", "1");
      return serverScopedRequest<OverviewServerHealthResponse>(
        "/api/v1/overview/server-health",
        params,
        serverIds,
      );
    },
    /**
     * 链路时延视图：每条链的 P10–P90 / P50 曲线、逐段时延与诊断。
     *
     * `serverIds` 非空时附加 `server_ids=id1,id2`，后端只返回至少一跳落在
     * 选中服务器的链；全选时调用方传空数组，避免超长 URL。
     * 旧主控没有该接口（404），查询层会把它转成「需要新版本主控」。
     */
    chainHealth: (
      hours: number,
      bucket: number,
      serverIds: readonly string[] = [],
    ) => {
      const params = new URLSearchParams({
        hours: String(hours),
        bucket: String(bucket),
      });
      return serverScopedRequest<OverviewChainHealthResponse>(
        "/api/v1/overview/chain-health",
        params,
        serverIds,
      );
    },
    /**
     * 转发链模板洞察（列表）：每个模板的跳数、使用它的链数 / 用户数与状态。
     *
     * 接口由新主控提供；旧主控 404 / 403 时查询层返回 null，页面显示
     * 「需要新版本主控」。路径与 `hours` 参数都集中在 `api.overview` 这一处。
     */
    chainTemplateInsights: () =>
      request<OverviewChainTemplateListResponse>(
        "/api/v1/overview/chain-templates",
      ),
    /**
     * 单个模板的拓扑 / 使用量 / 策略 / 用户明细。
     *
     * `hours` 只接受 24 / 168；后端按该窗口返回 15 分钟桶的使用量序列。
     */
    chainTemplateInsight: (id: string, hours = 24) =>
      request<OverviewChainTemplateDetailResponse>(
        `/api/v1/overview/chain-templates/${encodeURIComponent(id)}?hours=${encodeURIComponent(String(hours))}`,
      ),
  },
  stats: {
    overview: () => request<OverviewStats>("/api/v1/stats/overview"),
    traffic: (days: number) =>
      request<TrafficStats>(
        `/api/v1/stats/traffic?days=${encodeURIComponent(String(days))}`,
      ),
    /** 节点流量列表；`serverId` 缺省时统计全部服务器。后端可能尚未上线。 */
    nodes: ({ days, serverId }: { days: number; serverId?: string }) => {
      const params = new URLSearchParams({ days: String(days) });
      if (serverId) params.set("server_id", serverId);
      return request<{ items: NodeTraffic[] }>(
        `/api/v1/stats/nodes?${params.toString()}`,
      );
    },
    /** 单个节点的近 N 天趋势与 Top 用户。 */
    nodeDetail: (nodeId: string, { days, top }: { days: number; top: number }) =>
      request<NodeTrafficDetail>(
        `/api/v1/stats/nodes/${encodeURIComponent(nodeId)}?days=${encodeURIComponent(String(days))}&top=${encodeURIComponent(String(top))}`,
      ),
  },
  /**
   * 转发日表对账（管理员）：`days` 1..90，`user_id` / `forward_id` 可选。
   * 只读；已删除的转发/用户保留行。
   */
  forwardTraffic: ({
    days,
    userId,
    forwardId,
  }: {
    days: number;
    userId?: string;
    forwardId?: string;
  }) => {
    const params = new URLSearchParams({ days: String(days) });
    if (userId) params.set("user_id", userId);
    if (forwardId) params.set("forward_id", forwardId);
    return request<ForwardUsage>(
      `/api/v1/forward-traffic?${params.toString()}`,
    );
  },
  // 会话用户与自助接口共用 `me` 命名空间：api.me() / api.me.summary() / api.me.traffic(days)。
  me: Object.assign(
    () => request<{ user: SessionUser }>("/api/v1/auth/me"),
    {
      /**
       * 不传参数 = 旧契约（完整节点数组）；传 `nodesLimit` 时后端只返回
       * `nodes_offset` 起的一页，并回显 `nodes_total` / `nodes_has_more`。
       */
      summary: (options?: {
        nodesLimit?: number;
        nodesOffset?: number;
      }) => {
        const params = new URLSearchParams();
        if (options?.nodesLimit !== undefined) {
          params.set("nodes_limit", String(options.nodesLimit));
        }
        if (options?.nodesOffset !== undefined) {
          params.set("nodes_offset", String(options.nodesOffset));
        }
        const query = params.toString();
        return request<MeSummary>(
          `/api/v1/me/summary${query ? `?${query}` : ""}`,
        );
      },
      traffic: (days: number) =>
        request<MeTraffic>(
          `/api/v1/me/traffic?days=${encodeURIComponent(String(days))}`,
        ),
      /** 当前用户近 N 天按节点的加权用量；days 由后端夹在 1..=30。 */
      nodeUsage: (days: number) =>
        request<MeNodeUsage>(
          `/api/v1/me/node-usage?days=${encodeURIComponent(String(days))}`,
        ),
      /** 当前用户可渲染节点的服务器在线状态与 24h 指标。 */
      nodeStatus: () =>
        request<MeNodeStatusResponse>("/api/v1/me/node-status"),
      /** 自己的转发日表；不含 user_name，也不接受任何身份参数。 */
      forwardTraffic: (days: number) =>
        request<MeForwardUsage>(
          `/api/v1/me/forward-traffic?days=${encodeURIComponent(String(days))}`,
        ),
      /** 自己的断流/恢复事件；limit 由后端夹在 1..=200。 */
      events: (limit: number) =>
        request<{ items: EnforcementEvent[] }>(
          `/api/v1/me/events?limit=${encodeURIComponent(String(limit))}`,
        ),
      /** 自己的订阅拉取记录；limit 由后端夹在 1..=100。 */
      subscriptionFetches: (limit = 50) =>
        request<SubscriptionFetchesResponse>(
          `/api/v1/me/subscription/fetches?limit=${encodeURIComponent(String(limit))}`,
        ),
      /** 自己的登录明细；limit 由后端夹在 1..=100。 */
      loginHistory: (limit = 50) =>
        request<LoginHistoryResponse>(
          `/api/v1/me/login-history?limit=${encodeURIComponent(String(limit))}`,
        ),
      /** 订阅泄露预警：只读判定与计数，不拦截任何操作。 */
      subscriptionAlert: () =>
        request<SubscriptionAlert>("/api/v1/me/security/subscription-alert"),
      /** 用户通知 Bot：绑定状态 + 四类开关；只认会话用户，没有 user_id 参数。 */
      telegram: {
        get: () => request<MeTelegram>("/api/v1/me/telegram"),
        /** 503 = 管理员没有配置 / 暂时不可用 Bot；调用方显示「通知暂未开放」。 */
        bindCode: (locale: string) =>
          request<TelegramBindCode>("/api/v1/me/telegram/bind-code", {
            method: "POST",
            body: JSON.stringify({ locale }),
          }),
        unbind: () =>
          request<TelegramUnbindResponse>("/api/v1/me/telegram", {
            method: "DELETE",
          }),
        updatePrefs: (kind: TelegramPrefKind, enabled: boolean) =>
          request<TelegramPrefsResponse>("/api/v1/me/telegram/prefs", {
            method: "PATCH",
            body: JSON.stringify({ kind, enabled }),
          }),
      },
      resetSubscription: () =>
        request<ResetSubscriptionResponse>("/api/v1/me/subscription/reset", {
          method: "POST",
        }),
      changePassword: (input: ChangePasswordInput) =>
        request<{ ok: true }>("/api/v1/me/password", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      /** 用户自助转发：列表带配额，写操作立即生效。 */
      forwards: {
        list: () => request<MeForwardsResponse>("/api/v1/me/forwards"),
        create: (input: CreateMeForwardInput) =>
          request<CreateMeForwardResponse>("/api/v1/me/forwards", {
            method: "POST",
            body: JSON.stringify(input),
          }),
        update: (id: string, input: UpdateMeForwardInput) =>
          request<CreateMeForwardResponse>(
            `/api/v1/me/forwards/${encodeURIComponent(id)}`,
            {
              method: "PATCH",
              body: JSON.stringify(input),
            },
          ),
        remove: (id: string) =>
          request<{ ok: true }>(
            `/api/v1/me/forwards/${encodeURIComponent(id)}`,
            { method: "DELETE" },
          ),
      },
      /** 用户自助建链：模板来自套餐白名单，端口由后端分配。 */
      chains: {
        list: () => request<MeChainsResponse>("/api/v1/me/chains"),
        create: (input: CreateMeChainInput) =>
          request<CreateMeChainResponse>("/api/v1/me/chains", {
            method: "POST",
            body: JSON.stringify(input),
          }),
        update: (id: string, input: UpdateMeChainInput) =>
          request<CreateMeChainResponse>(
            `/api/v1/me/chains/${encodeURIComponent(id)}`,
            {
              method: "PATCH",
              body: JSON.stringify(input),
            },
          ),
        remove: (id: string) =>
          request<{ ok: true }>(
            `/api/v1/me/chains/${encodeURIComponent(id)}`,
            { method: "DELETE" },
          ),
      },
      /** 当前套餐允许使用的链模板（含服务器名与配额快照）。 */
      chainTemplates: () =>
        request<MeChainTemplatesResponse>("/api/v1/me/chain-templates"),
      /**
       * 用户商店：已上架套餐、当前套餐 id、待处理订单。
       * 后端未就绪时 404，页面按「商店暂未开放」兜底（见 `useMeStore`）。
       */
      store: {
        list: () => request<MeStoreResponse>("/api/v1/me/store"),
        createOrder: (input: CreateStoreOrderInput) =>
          request<{ order: StoreOrder }>("/api/v1/me/store/orders", {
            method: "POST",
            body: JSON.stringify(input),
          }),
        orders: () =>
          request<{ items: StoreOrder[] }>("/api/v1/me/store/orders"),
        // 仅 pending 可取消；重复取消幂等返回当前订单（already_cancelled）。
        cancelOrder: (id: string) =>
          request<{ order: StoreOrder; already_cancelled?: boolean }>(
            `/api/v1/me/store/orders/${encodeURIComponent(id)}/cancel`,
            { method: "POST" },
          ),
        redeem: (code: string) =>
          request<RedeemResult>("/api/v1/me/store/redeem", {
            method: "POST",
            body: JSON.stringify({ code }),
          }),
      },
    },
  ),
  login: (username: string, password: string) =>
    request<{ user: SessionUser }>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<{ ok: true }>("/api/v1/auth/logout", { method: "POST" }),
  /** 登录设备（会话）管理：用户端只看/踢自己，管理员入口在 `users` 下。 */
  sessions: {
    list: () => request<{ items: LoginSession[] }>("/api/v1/sessions"),
    revoke: (id: string) =>
      request<RevokeSessionResponse>(
        `/api/v1/sessions/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
    revokeOthers: () =>
      request<RevokeOtherSessionsResponse>("/api/v1/sessions?others=1", {
        method: "DELETE",
      }),
    adminList: (userId: string) =>
      request<{ user: { id: string; username: string }; items: LoginSession[] }>(
        `/api/v1/users/${encodeURIComponent(userId)}/sessions`,
      ),
    adminRevoke: (userId: string, sessionId: string) =>
      request<RevokeSessionResponse>(
        `/api/v1/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(sessionId)}`,
        { method: "DELETE" },
      ),
  },
  servers: () => request<{ items: Server[] }>("/api/v1/servers"),
  /** 管理端历史指标：一次返回当前 range 的全部序列，切 tab 不重复拉取。 */
  serverMetrics: (id: string, range: MetricRange) =>
    request<ServerMetrics>(serverMetricsPath(id, range)),
  createServer: (input: CreateServerInput) =>
    request<CreateServerResponse>("/api/v1/servers", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  /** P4：服务器设置（目前开放「允许下发升级」、国家/地区与分组）。后端可能暂时 404。 */
  updateServer: (id: string, input: UpdateServerInput) =>
    request<{ server: Server }>(`/api/v1/servers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  /** 删除服务器；被链 / 模板 / 快照引用时后端 409 且不会删除。 */
  deleteServer: (id: string) =>
    request<{ ok: boolean }>(`/api/v1/servers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /** 重置配对 token：旧 token 立即失效，已安装的 Agent 会断开。 */
  resetServerToken: (id: string) =>
    request<ResetServerTokenResponse>(
      `/api/v1/servers/${encodeURIComponent(id)}/token`,
      { method: "POST" },
    ),

  /** P4：单台服务器的 Agent 升级任务与历史。后端可能暂时 404。 */
  agentUpgrades: {
    list: (serverId: string) =>
      request<{ items: AgentUpgrade[] }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/agent-upgrades`,
      ),
    create: (serverId: string, input: AgentUpgradeInput) =>
      request<{ upgrade: AgentUpgrade }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/agent-upgrade`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      ),
    /**
     * 取消进行中的单台 Agent 升级（后端 4B 起）。
     *
     * 无 pending 时幂等返回 `{ cancelled: false }`；有 pending 时清空
     * `agent_target_version` 并把升级记录标为 cancelled。
     */
    cancel: (serverId: string) =>
      request<{ cancelled: boolean }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/upgrade/cancel`,
        { method: "POST" },
      ),
  },

  /** P5：批量升级批次；列表按创建时间倒序，`limit` 由后端夹在 1..20。 */
  agentUpgradeBatches: {
    list: (limit = 20) =>
      request<{ items: AgentUpgradeBatch[] }>(
        `/api/v1/agent-upgrades/batches?limit=${encodeURIComponent(String(limit))}`,
      ),
    get: (id: string) =>
      request<AgentUpgradeBatchDetail>(
        `/api/v1/agent-upgrades/batches/${encodeURIComponent(id)}`,
      ),
    create: (input: CreateAgentUpgradeBatchInput) =>
      request<{ batch: AgentUpgradeBatch }>(
        "/api/v1/agent-upgrades/batches",
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      ),
    cancel: (id: string) =>
      request<{ batch: AgentUpgradeBatch }>(
        `/api/v1/agent-upgrades/batches/${encodeURIComponent(id)}/cancel`,
        { method: "POST" },
      ),
  },

  /** 管理员可见的断流 / 恢复事件流；status 缺省 applied（旧行为）。 */
  enforcement: {
    events: (limit: number, status: EnforcementEventStatus = "applied") =>
      request<EnforcementEventsResponse>(
        `/api/v1/enforcement/events?limit=${encodeURIComponent(String(limit))}&status=${encodeURIComponent(status)}`,
      ),
    /** `days = null` 表示清理全部；后端返回实际删除条数。 */
    cleanup: (days: number | null) =>
      request<CleanupEnforcementEventsResponse>(
        "/api/v1/enforcement/events/cleanup",
        {
          method: "POST",
          body: JSON.stringify({ days }),
        },
      ),
  },

  /** 管理员可见的审计日志，按 `(created_at, id)` 倒序做游标分页。 */
  audit: {
    list: (query: AuditListQuery) => {
      const params = new URLSearchParams({
        limit: String(query.limit),
      });
      if (query.before) params.set("before", query.before);
      if (query.action) params.set("action", query.action);
      if (query.actor) params.set("actor", query.actor);
      if (query.target) params.set("target", query.target);
      return request<AuditPage>(`/api/v1/audit?${params.toString()}`);
    },
  },

  /** 管理员维护的 Clash 规则模板；订阅链接用 `?rule=<id>` 引用。 */
  ruleTemplates: {
    list: () => request<{ items: RuleTemplate[] }>("/api/v1/rule-templates"),
    create: (input: CreateRuleTemplateInput) =>
      request<{ template: RuleTemplate }>("/api/v1/rule-templates", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    update: (id: string, input: UpdateRuleTemplateInput) =>
      request<{ template: RuleTemplate }>(
        `/api/v1/rule-templates/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        },
      ),
    remove: (id: string) =>
      request<{ ok: true }>(
        `/api/v1/rule-templates/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
  },

  /** 管理员维护的订阅模板（mihomo / clash 的 proxy-groups）；预览按真实用户渲染。 */
  subscriptionTemplates: {
    list: () =>
      request<{ items: SubscriptionTemplate[] }>(
        "/api/v1/subscription-templates",
      ),
    create: (input: CreateSubscriptionTemplateInput) =>
      request<{ template: SubscriptionTemplate }>(
        "/api/v1/subscription-templates",
        { method: "POST", body: JSON.stringify(input) },
      ),
    update: (id: string, input: UpdateSubscriptionTemplateInput) =>
      request<{ template: SubscriptionTemplate }>(
        `/api/v1/subscription-templates/${encodeURIComponent(id)}`,
        { method: "PATCH", body: JSON.stringify(input) },
      ),
    remove: (id: string) =>
      request<{ ok: true }>(
        `/api/v1/subscription-templates/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
    preview: (
      id: string,
      subject: { userId?: string; packageId?: string },
      target?: string,
    ) =>
      request<SubscriptionTemplatePreview>(
        `/api/v1/subscription-templates/${encodeURIComponent(id)}/preview`,
        {
          method: "POST",
          body: JSON.stringify({
            user_id: subject.userId ?? null,
            package_id: subject.packageId ?? null,
            target: target ?? null,
          }),
        },
      ),
  },

  /** 面板设置：仅管理员可读写；后端可能尚未上线，页面按 404 兜底。 */
  apiTokens: {
    list: () => request<{ items: ApiTokenRow[] }>("/api/v1/api-tokens"),
    create: (input: CreateApiTokenInput) =>
      request<CreateApiTokenResponse>("/api/v1/api-tokens", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    revoke: (id: string) =>
      request<{ ok: true; changed: boolean }>(
        `/api/v1/api-tokens/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
    /** 批量吊销全部无属主旧 token（含 read/admin）；返回实际吊销数量。 */
    revokeUnowned: () =>
      request<{ ok: true; changed: number }>(
        "/api/v1/api-tokens/revoke-unowned",
        { method: "POST" },
      ),
  },

  settings: {
    get: () => request<SettingsResponse>("/api/v1/settings"),
    patch: (input: UpdateSettingsInput) =>
      request<SettingsResponse>("/api/v1/settings", {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    /**
     * 内部订阅派生 secret 损坏时的唯一自助入口。旧后端 404，调用方按
     * 「能力未上线」降级，不当作错误展示。
     */
    resetSubscriptionSecret: () =>
      request<ResetSubscriptionSecretResponse>(
        "/api/v1/settings/reset-subscription-secret",
        { method: "POST" },
      ),
  },

  /**
   * 管理端「公开节点」白名单。后端可能尚未上线：GET 404 时设置页只把
   * 白名单组降级成「当前后端不支持该功能」，不影响同卡其它开关。
   */
  publicStatusServers: {
    list: () =>
      request<PublicStatusServersResponse>("/api/v1/public-status/servers"),
    update: (ids: string[]) =>
      request<UpdatePublicStatusServersResponse>(
        "/api/v1/public-status/servers",
        {
          method: "PUT",
          body: JSON.stringify({ ids }),
        },
      ),
  },

  /**
   * P17：版本更新。`get` 只读库（不联网），`check` 会立即请求一次
   * GitHub Releases；两者都仅管理员可用。
   */
  updates: {
    get: () => request<UpdatesResponse>("/api/v1/updates"),
    check: () =>
      request<UpdatesResponse>("/api/v1/updates/check", { method: "POST" }),
  },

  /**
   * P13：告警通知测试，见 docs/PLAN.md「P13：告警通知」。
   *
   * 只向已保存且配置完整的渠道发一条测试消息；未保存的修改不会生效。
   * 后端可能暂时 404，卡片按中文错误态兜底，不写 mock。
   */
  alerts: {
    test: () =>
      request<AlertTestResponse>("/api/v1/alerts/test", {
        method: "POST",
        body: JSON.stringify({}),
      }),
  },

  /**
   * P7：备份与恢复，仅管理员可用；后端可能暂时 404。
   *
   * 下载读成 Blob 后再落盘，这样 400 `backup.export_too_large` 能显示成
   * 可读提示；恢复上传必须发原始字节，见 `uploadBinary`。
   */
  backup: {
    /** 下载快照；超限时抛带 `backup.export_too_large` code 的 ApiError。 */
    download: () => downloadBinary("/api/v1/backup"),
    info: () => request<BackupInfo>("/api/v1/backup/info"),
    restore: (
      file: File,
      options?: { force?: boolean; overwrite?: boolean },
    ) =>
      uploadBinary<RestoreBackupResponse>(
        restorePath(options?.force, options?.overwrite),
        file,
      ),
    cancelRestore: () =>
      request<{ ok: true }>("/api/v1/backup/restore", { method: "DELETE" }),
    /** 异地备份（WebDAV）：状态、测试连接、立即上传。 */
    remote: {
      status: () => request<RemoteBackupStatus>("/api/v1/backup/remote"),
      test: () =>
        request<RemoteBackupTestResult>("/api/v1/backup/remote/test", {
          method: "POST",
        }),
      run: () =>
        request<RemoteBackupRunResult>("/api/v1/backup/remote/run", {
          method: "POST",
          // 不能用通用写请求的 45s：同步上传可能持续到约 15 分钟。
          signal: AbortSignal.timeout(BACKUP_REMOTE_RUN_TIMEOUT_MS),
        }),
    },
  },

  // 节点按服务器归属管理；`listAll` 是跨服务器的全局列表（套餐范围选择器用）。
  // 两个入口都支持服务端筛选与分页，响应形如 `{ items, total, page, per_page }`。
  nodes: Object.assign(
    (serverId: string, query: NodeListQuery = {}) =>
      request<Paged<Node>>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/nodes${nodeListParams(query)}`,
      ),
    {
      listAll: (query: NodeListQuery = {}) =>
        request<Paged<NodeSummary>>(`/api/v1/nodes${nodeListParams(query)}`),
    },
  ),
  createNode: (serverId: string, input: CreateNodeInput) =>
    request<NodeWriteResponse>(
      `/api/v1/servers/${encodeURIComponent(serverId)}/nodes`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    ),
  updateNode: (id: string, input: UpdateNodeInput) =>
    request<NodeWriteResponse>(`/api/v1/nodes/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteNode: (id: string) =>
    request<NodeDeleteResponse>(`/api/v1/nodes/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /** 实时 TCPing；不可达也是 200 + `reachable: false`。 */
  tcpingNode: (id: string) =>
    request<TcpingResult>(`/api/v1/nodes/${encodeURIComponent(id)}/tcping`, {
      method: "POST",
    }),
  applyServer: (serverId: string) =>
    request<ApplyResult>(
      `/api/v1/servers/${encodeURIComponent(serverId)}/apply`,
      { method: "POST" },
    ),

  /** 单台服务器的自定义出站；`direct` / `blocked` 由后端内置，不在列表里。 */
  outbounds: {
    list: (serverId: string) =>
      request<{ items: Outbound[] }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/outbounds`,
      ),
    create: (serverId: string, input: CreateOutboundInput) =>
      request<{ outbound: Outbound }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/outbounds`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      ),
    update: (id: string, input: UpdateOutboundInput) =>
      request<{ outbound: Outbound }>(
        `/api/v1/outbounds/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        },
      ),
    remove: (id: string) =>
      request<{ ok: true }>(`/api/v1/outbounds/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
  },

  /**
   * 单跳 TCP 端口转发。写操作会立即标脏并下发一次期望态；
   * 列表里的 `runtime` 来自 Agent 心跳，用于展示真实的监听状态。
   */
  forwards: {
    list: (serverId: string) =>
      request<{ items: Forward[] }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/forwards`,
      ),
    create: (serverId: string, input: CreateForwardInput) =>
      request<{ forward: Forward }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/forwards`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      ),
    update: (id: string, input: UpdateForwardInput) =>
      request<{ forward: Forward }>(
        `/api/v1/forwards/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        },
      ),
    remove: (id: string) =>
      request<{ ok: true }>(`/api/v1/forwards/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
  },

  /**
   * 线性多跳转发链。与单跳转发不同，链不属于某台服务器：
   * 写操作会自动标脏并下发所有涉及服务器的期望态，无需再手动应用。
   */
  chains: {
    list: () => request<{ items: Chain[] }>("/api/v1/chains"),
    create: (input: CreateChainPayload) =>
      request<{ chain: Chain }>("/api/v1/chains", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    update: (id: string, input: UpdateChainInput) =>
      request<{ chain: Chain }>(`/api/v1/chains/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    remove: (id: string) =>
      request<{ ok: true }>(`/api/v1/chains/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
    /** 可用率趋势：`hours` 为 1..168；`loss` 是探测失败率近似。 */
    availability: (id: string, hours: number) =>
      request<ChainProbeResponse>(
        `/api/v1/chains/${encodeURIComponent(id)}/availability?hours=${hours}`,
      ),
    /** 延迟历史：`hours` 为 1..168，空数据返回 `{ points: [] }`。 */
    latency: (id: string, hours: number) =>
      request<{ points: ChainLatencyPoint[] }>(
        `/api/v1/chains/${encodeURIComponent(id)}/latency?hours=${hours}`,
      ),
  },

  /**
   * 链模板（管理员）：只定义链形态，不参与下发；写操作不会触发 apply。
   */
  chainTemplates: {
    list: () => request<{ items: ChainTemplate[] }>("/api/v1/chain-templates"),
    create: (input: CreateChainTemplateInput) =>
      request<{ template: ChainTemplate }>("/api/v1/chain-templates", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    update: (id: string, input: UpdateChainTemplateInput) =>
      request<{ template: ChainTemplate }>(
        `/api/v1/chain-templates/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        },
      ),
    remove: (id: string) =>
      request<{ ok: true }>(
        `/api/v1/chain-templates/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
  },

  /** 单台服务器的路由规则；内置的 api 规则不在列表里。 */
  routingRules: {
    list: (serverId: string) =>
      request<{ items: RoutingRule[] }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/routing-rules`,
      ),
    create: (serverId: string, input: CreateRoutingRuleInput) =>
      request<{ rule: RoutingRule }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/routing-rules`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      ),
    update: (id: string, input: UpdateRoutingRuleInput) =>
      request<{ rule: RoutingRule }>(
        `/api/v1/routing-rules/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        },
      ),
    /** 原子批量重排：一次请求 / 一个事务 / 一次下发。 */
    reorder: (
      serverId: string,
      items: Array<{ id: string; sort_order: number }>,
    ) =>
      request<{ items: RoutingRule[] }>(
        `/api/v1/servers/${encodeURIComponent(serverId)}/routing-rules/reorder`,
        {
          method: "PATCH",
          body: JSON.stringify({ items }),
        },
      ),
    remove: (id: string) =>
      request<{ ok: true }>(
        `/api/v1/routing-rules/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
  },

  certificates: {
    list: () => request<{ items: Certificate[] }>("/api/v1/certificates"),
    create: (input: CreateCertificateInput) =>
      request<{ certificate: Certificate }>("/api/v1/certificates", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    remove: (id: string) =>
      request<{ ok: true }>(`/api/v1/certificates/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
  },

  /**
   * 用户列表。
   *
   * 新主控：`limit` 1..200、`offset` 从 0 开始，响应回显 `total/limit/offset`；
   * 用户页按 50 条一页传参。旧主控忽略 `offset` 且不返回 `total`，调用方
   * 用 `USERS_LEGACY_FETCH_LIMIT` 降级（不传 `options` 时就是旧契约的 200 条）。
   */
  users: (q: string, options: { limit?: number; offset?: number } = {}) => {
    const params = usersQueryParams(q, {
      limit: options.limit ?? USERS_LEGACY_FETCH_LIMIT,
      offset: options.offset ?? 0,
    });
    return request<UsersListResponse<UserView>>(
      `/api/v1/users?${params.toString()}`,
    );
  },
  /**
   * P6：订阅列表（管理员），每行带后端解析好的生效规则模板。
   * 后端可能暂时 404：页面按中文错误态兜底并提供重试。
   */
  subscriptions: (q: string) => {
    const params = new URLSearchParams({ limit: "200" });
    if (q) params.set("q", q);
    return request<{ items: Subscription[] }>(
      `/api/v1/subscriptions?${params.toString()}`,
    );
  },
  createUser: (input: CreateUserInput) =>
    request<{ user: UserView }>("/api/v1/users", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateUser: (id: string, input: UpdateUserInput) =>
    request<{ user: UserView }>(`/api/v1/users/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteUser: (id: string) =>
    request<{ ok: true }>(`/api/v1/users/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /** 管理端重置账户累计用量：对齐当前仍可用套餐实例的已用量。 */
  resetAccountUsage: (id: string) =>
    request<{ user: UserView }>(
      `/api/v1/users/${encodeURIComponent(id)}/reset-account-usage`,
      { method: "POST" },
    ),

  packages: () => request<{ items: Package[] }>("/api/v1/packages"),
  createPackage: (input: CreatePackageInput) =>
    request<{ package: Package }>("/api/v1/packages", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updatePackage: (id: string, input: UpdatePackageInput) =>
    request<{ package: Package }>(
      `/api/v1/packages/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    ),
  deletePackage: (id: string) =>
    request<{ ok: true }>(`/api/v1/packages/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /**
   * 商店上架字段。后端未就绪时会是 404，调用方自行兜底提示。
   */
  updatePackageStore: (id: string, input: UpdatePackageStoreInput) =>
    request<{ package: Package }>(
      `/api/v1/packages/${encodeURIComponent(id)}/store`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    ),
  /** 管理端订单列表；`status` 为空 = 全部。 */
  orders: (query: OrderListQuery = {}) => {
    const params = new URLSearchParams();
    if (query.status) params.set("status", query.status);
    const suffix = params.toString();
    return request<{ items: Order[] }>(
      `/api/v1/orders${suffix ? `?${suffix}` : ""}`,
    );
  },
  markOrderPaid: (id: string) =>
    request<{ order: Order }>(
      `/api/v1/orders/${encodeURIComponent(id)}/mark-paid`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  cancelOrder: (
    id: string,
    input: { refund_confirmed?: boolean; refund_note?: string } = {},
  ) =>
    request<{ order: Order; already_cancelled?: boolean }>(
      `/api/v1/orders/${encodeURIComponent(id)}/cancel`,
      { method: "POST", body: JSON.stringify(input) },
    ),
  fulfillOrder: (id: string) =>
    request<{ order: Order }>(
      `/api/v1/orders/${encodeURIComponent(id)}/fulfill`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  createRedeemCodes: async (input: CreateRedeemCodesInput) => {
    const response = await request<CreateRedeemCodesResponse>(
      "/api/v1/redeem-codes",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    // 后端返回 `codes: string[]`；兼容可能带 items 的旧形状。
    const items: RedeemCode[] =
      response.items ??
      (response.codes ?? []).map((code) => ({
        code,
        package_id: response.package_id ?? input.package_id,
        expires_at: response.expires_at ?? input.expires_at ?? null,
      }));
    return { items };
  },
  /**
   * 兑换码列表。`unused` 省略 = 全部；`true` = 只看未用；`false` = 只看已用
   * （与后端契约一致，不要把 `false` 当成「省略」）。
   */
  /** 作废尚未使用的兑换码；重复作废幂等。 */
  revokeRedeemCode: (code: string) =>
    request<{ ok: true; revoked?: boolean; already_revoked?: boolean }>(
      `/api/v1/redeem-codes/${encodeURIComponent(code)}/revoke`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  redeemCodes: (packageId: string, unused?: boolean) => {
    const params = new URLSearchParams({ package_id: packageId });
    if (unused !== undefined) params.set("unused", String(unused));
    return request<{ items: RedeemCode[] }>(
      `/api/v1/redeem-codes?${params.toString()}`,
    );
  },

  userPackages: (userId: string) =>
    request<{ items: UserPackageView[] }>(
      `/api/v1/users/${encodeURIComponent(userId)}/packages`,
    ),
  bindUserPackage: (userId: string, input: BindUserPackageInput) =>
    request<{ item: UserPackageView }>(
      `/api/v1/users/${encodeURIComponent(userId)}/packages`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    ),
  updateUserPackage: (id: string, input: UpdateUserPackageInput) =>
    request<{ item: UserPackageView }>(
      `/api/v1/user-packages/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    ),
  unbindUserPackage: (id: string) =>
    request<{ ok: true }>(`/api/v1/user-packages/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /** 对所有已过期实例续期；天数由后端再次校验为 1-365。 */
  batchRenewUserPackages: (days: number) =>
    request<BatchRenewExpiredResponse>("/api/v1/user-packages/batch-renew", {
      method: "POST",
      body: JSON.stringify({ days }),
    }),
  /** 概览「超额用户」批量停用的预检数量（只读，不发任何写操作）。 */
  overQuotaUserCount: () =>
    request<OverQuotaUserCountResponse>("/api/v1/users/over-quota/count"),
  /** 停用所有当前超额用户；已停用的不会重复计数。 */
  batchDisableOverQuotaUsers: () =>
    request<BatchDisableOverQuotaResponse>(
      "/api/v1/users/batch-disable-over-quota",
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),
};
