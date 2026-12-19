/**
 * 管理员界面展示的 `ApplyResult.error`：只去掉内部标记与协议措辞。
 *
 * 数据库与日志里的 `apply_error` 是排障原文，保持不动；API 也仍返回原文。
 * 这里只用于 UI 展示：`[agent.apply.early]` / `[agent.apply.port_preflight]`
 * 这类稳定标记，以及 Agent 早期失败时写给主控看的「回滚前提前上报」
 * 样板句。真正的失败原因（端口被占用、xray 校验 / 健康检查输出）原样保留。
 */

/** `[agent.xxx]` 形式的内部稳定标记；标记后的横向空白一并吞掉。 */
const INTERNAL_MARKER = /\[agent\.[a-z0-9_.-]+\][ \t]*/gi;

/**
 * 把原始 `apply_error` 变成可读的管理员提示。
 *
 * - 没有内部标记 / 样板句时**原样返回**，不改变空白与换行；
 * - 去掉标记与「回滚前提前上报」后只清理行首遗留的分隔符和行尾空白；
 * - 输入为空 / 非字符串返回空串。
 */
export function applyErrorText(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw.length === 0) return "";

  let text = raw;
  // 早期失败：`xray 应用失败，回滚前提前上报 / xray apply failed (reported early before rollback)；`
  text = text.replace(
    /xray 应用失败[，,]\s*回滚前提前上报\s*(?:\/\s*xray apply failed \(reported early before rollback\))?\s*[；;]?\s*/gi,
    "",
  );
  text = text.replace(
    /回滚前提前上报\s*(?:\/\s*reported early before rollback)?\s*[，,。；;：:]?\s*/gi,
    "",
  );
  text = text.replace(
    /xray apply failed \(reported early before rollback\)\s*[，,。；;：:]?\s*/gi,
    "",
  );
  text = text.replace(/reported early before rollback\s*[，,。；;：:]?\s*/gi, "");
  text = text.replace(INTERNAL_MARKER, "");

  if (text === raw) return raw;

  return text
    .split("\n")
    .map((line) =>
      line
        .replace(/^[\s；;，,：:]+/, "")
        .replace(/[ \t]+$/, ""),
    )
    .join("\n")
    .trim();
}
