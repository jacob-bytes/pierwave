import { t } from "@/i18n";
import { formatByteValue } from "./bytes.ts";

export {
  BYTES_PER_GB,
  bytesToGb,
  bytesToGbInput,
  gbToBytes,
  isValidQuotaGbInput,
  isValidQuotaOverrideGbInput,
  parseGbInput,
} from "./quota.ts";

interface FormatBytesOptions {
  /** 空值时的文案，默认「不限」。 */
  unlimitedLabel?: string;
  /** 用户套餐的 quota_override=0 表示显式不限。 */
  zeroAsUnlimited?: boolean;
}

/** 流量统一入口：GB 按 1024³，null 表示不限。 */
export function formatBytes(
  value: number | null | undefined,
  options: FormatBytesOptions = {},
): string {
  const { unlimitedLabel = t("format.unlimited"), zeroAsUnlimited = false } = options;

  if (value === null || value === undefined) return unlimitedLabel;
  if (!Number.isFinite(value)) return "—";
  if (zeroAsUnlimited && value === 0) return unlimitedLabel;

  return formatByteValue(value);
}

/**
 * 已用 / 总量的一行文字；总量非正数或任一侧缺失时返回 `null`，
 * 页面据此显示「未上报」，而不是把 0 容量算成 0%。
 */
export function formatBytePair(
  used: number | null,
  total: number | null,
): string | null {
  if (
    used === null ||
    total === null ||
    !Number.isFinite(used) ||
    !Number.isFinite(total) ||
    total <= 0
  ) {
    return null;
  }
  return `${formatBytes(used)} / ${formatBytes(total)}`;
}

export function usagePercent(
  usedBytes: number,
  quotaBytes: number | null | undefined,
): number | null {
  if (quotaBytes === null || quotaBytes === undefined || quotaBytes <= 0) {
    return null;
  }
  const percent = (usedBytes / quotaBytes) * 100;
  return Math.min(100, Math.max(0, percent));
}
