/**
 * P7：备份与恢复的前端预检，见 docs/PLAN.md「P7：备份与恢复」。
 *
 * 后端会再校验文件头、必要表与迁移版本；这里只挡掉明显不合法的输入，
 * 避免把 0 字节、错误扩展名或超过后端上限的文件发出去。
 */
import { ApiError } from "./apiError.ts";

/** 旧后端未返回 `max_bytes` 时的保守兜底；新前端优先使用 info 的实际上限。 */
export const BACKUP_MAX_BYTES = 512 * 1024 * 1024;

/**
 * 导出 / 异地备份超限的稳定错误码。
 *
 * 后端在生成快照前先量库大小，超过 `PIERWAVE_MAX_BACKUP_MB` 就返回
 * 400 + 该 code；前端据此给出可读上限，而不是把整段中文原文抛给英文界面。
 */
export const BACKUP_EXPORT_TOO_LARGE = "backup.export_too_large";

/** `/api/v1/backup/info` 里与导出上限相关的字段（旧后端可能不返回）。 */
export interface BackupSizeState {
  too_large?: boolean;
  max_bytes?: number;
}

/**
 * 是否禁用导出与「立即上传」。
 *
 * 只认后端的 `too_large`：旧后端没有这个字段时保持可用（它本身也没有上限），
 * 不用本地 512 MB 常量去猜——上限可以由 `PIERWAVE_MAX_BACKUP_MB` 调整。
 */
export function isBackupExportBlocked(
  info: BackupSizeState | null | undefined,
): boolean {
  return info?.too_large === true;
}

/** 展示用的上限：优先用后端返回的 `max_bytes`，缺失时回落到 512 MB。 */
export function backupExportLimitBytes(
  info: BackupSizeState | null | undefined,
): number {
  const value = info?.max_bytes;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : BACKUP_MAX_BYTES;
}

/** 这个错误是否是导出/异地备份超限；只认稳定 code。 */
export function isExportTooLarge(error: unknown): boolean {
  return error instanceof ApiError && error.code === BACKUP_EXPORT_TOO_LARGE;
}

/**
 * 从错误参数里取后端给的上限（字节）；不是超限错误或参数非法时返回 null。
 *
 * 后端在 `params.max_bytes` 里带了权威上限，即使 GET info 已过期也能显示
 * 正确数字。取不到时由调用方回落到 [`BACKUP_MAX_BYTES`]。
 */
export function exportTooLargeLimitBytes(error: unknown): number | null {
  if (!isExportTooLarge(error)) return null;
  const value = (error as ApiError).params?.max_bytes;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}


/** 恢复上传接口；`force` / `overwrite` 只能放在查询串（请求体是原始文件字节）。 */
const RESTORE_PATH = "/api/v1/backup/restore";

/**
 * 恢复上传地址。
 *
 * - `force=true`：只有管理员确认丢弃旧秘密后才带；
 * - `overwrite=true`：已有待恢复备份时，管理员确认覆盖后才带（后端 4A 起
 *   默认对已有 pending 返回 409 `backup.restore_pending_exists`）。
 */
export function restorePath(force = false, overwrite = false): string {
  const params = new URLSearchParams();
  if (force) params.set("force", "true");
  if (overwrite) params.set("overwrite", "true");
  const query = params.toString();
  return query ? `${RESTORE_PATH}?${query}` : RESTORE_PATH;
}

/**
 * 只有 `backup.key_mismatch` 才提供强制恢复入口：普通恢复失败仍然只报错，
 * 不给用户绕过校验的机会。
 */
export function needsForceRestore(error: unknown): boolean {
  return error instanceof ApiError && error.code === "backup.key_mismatch";
}

/**
 * 已有待恢复备份：后端的 409 `backup.restore_pending_exists`。
 *
 * 只有这个稳定错误码才弹出「覆盖已有待恢复备份」的确认；其它 409 / 500
 * 仍按普通上传失败处理，不能误触发覆盖流程。
 */
export function needsOverwriteRestore(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    error.code === "backup.restore_pending_exists"
  );
}

/** 恢复失败后的下一步动作：强制恢复确认 / 覆盖确认 / 直接报错。 */
export type RestoreErrorAction = "force" | "overwrite" | "error";

export function restoreErrorAction(
  error: unknown,
  options: { overwrite?: boolean } = {},
): RestoreErrorAction {
  if (needsForceRestore(error)) return "force";
  // 已经带 overwrite=true 仍返回 pending 冲突时不再循环弹窗，交给错误提示。
  if (needsOverwriteRestore(error) && options.overwrite !== true) {
    return "overwrite";
  }
  return "error";
}

/** `<input type="file" accept>` 的取值；`.db.gz` 以 `.gz` 结尾，`.enc` 单独列出。 */
export const BACKUP_ACCEPT = ".db,.gz,.enc";

export type BackupFileProblem = "unsupported" | "empty" | "tooLarge";

/**
 * 只按扩展名放行：`.db`、gzip 压缩后的 `.gz`（含 `.db.gz`）以及加密备份
 * `.db.gz.enc`。真正的格式由后端按内容判断。
 */
export function isBackupFileName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower.endsWith(".db") || lower.endsWith(".gz") || lower.endsWith(".enc")
  );
}

/**
 * 上传前检查，返回第一个问题；合法时返回 `null`。
 * 先看扩展名，再挡空文件，最后才是体积上限。
 *
 * `maxBytes` 必须传 `/api/v1/backup/info` 的 `max_bytes`（默认 2 GiB，可由
 * `PIERWAVE_BACKUP_MAX_BYTES` / `PIERWAVE_MAX_BACKUP_MB` 调整）；省略时只用于
 * 旧后端 / 单元测试的 512 MB 兼容兜底。
 */
export function validateBackupFile(
  file: {
    name: string;
    size: number;
  },
  maxBytes: number = BACKUP_MAX_BYTES,
): BackupFileProblem | null {
  if (!isBackupFileName(file.name)) return "unsupported";
  if (file.size <= 0) return "empty";
  if (file.size > maxBytes) return "tooLarge";
  return null;
}
