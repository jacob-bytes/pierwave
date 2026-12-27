/**
 * 会员端转发 / 转发链的阻断原因文案。
 *
 * 后端同时返回稳定错误码 `blocked_code` 与中文兜底 `blocked_reason`。
 * 优先用错误码走 `errors` 词典（跟随当前语言），避免英文界面直接露出
 * 仅中文的 reason；词典没有译文、或模板含未提供的占位符时回落到原始
 * reason，绝不渲染未替换的 `{name}`。
 */
import { errorCodeText } from "./errors.ts";

export interface BlockedLike {
  blocked_code?: string | null;
  blocked_reason?: string | null;
}

export function blockedReasonText(
  blocked: BlockedLike | null | undefined,
): string | null {
  if (!blocked) return null;
  const translated = errorCodeText(blocked.blocked_code);
  if (translated) return translated;
  const raw =
    typeof blocked.blocked_reason === "string"
      ? blocked.blocked_reason.trim()
      : "";
  return raw || null;
}
