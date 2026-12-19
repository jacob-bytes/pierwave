/**
 * 管理员界面展示的 `ApplyResult.error`：只去掉内部标记与协议措辞。
 *
 * 数据库与日志里的 `apply_error` 是排障原文，保持不动；API 也仍返回原文。
 * 这里只用于 UI 展示：`[agent.apply.early]` / `[agent.apply.port_preflight]`
 * 这类稳定标记，Agent 早期失败时写给主控看的「回滚前提前上报」样板句，
 * 以及 `阶段 / stage: …；原因 / reason: …` 协议包装（只留原因）。真正的失败
 * 原因（端口被占用、xray 校验 / 健康检查输出）原样保留。
 */

/** `[agent.xxx]` 形式的内部稳定标记；标记后的横向空白一并吞掉。 */
const INTERNAL_MARKER = /\[agent\.[a-z0-9_.-]+\][ \t]*/gi;

/**
 * 早期失败的完整协议包装：`阶段 / stage: <阶段>；原因 / reason: <原因>`。
 * 只匹配双语的 `阶段 / stage:`，不会碰 partial 的普通 `阶段: ...` 字段；
 * 只吃到「原因 / reason:」标签为止，后面的真实原因（含分号）原样保留。
 */
const PROTOCOL_WRAPPER =
  /阶段\s*\/\s*stage\s*[:：][^；;\n]*[；;]\s*原因\s*\/\s*reason\s*[:：][ \t]*/gi;

/** 剩下的双语 `原因 / reason:` 标签（早期失败可能只剩原因段）。 */
const REASON_LABEL = /原因\s*\/\s*reason\s*[:：][ \t]*/gi;

/**
 * 把原始 `apply_error` 变成可读的管理员提示。
 *
 * - 没有内部标记 / 样板句 / 协议包装时**原样返回**，不改变空白与换行；
 * - 去掉标记、样板句与协议包装后，清理行首 / 行尾的悬空分号、相邻重复的
 *   `；;`，以及行首遗留的其它分隔符和行尾空白；行内真实原因的分号保留；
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
  text = text.replace(PROTOCOL_WRAPPER, "");
  text = text.replace(REASON_LABEL, "");

  if (text === raw) return raw;

  return text
    .split("\n")
    .map((line) =>
      line
        .replace(/^[\s；;，,：:]+/, "")
        .replace(/([；;])(?:[ \t]*[；;])+/g, "$1")
        .replace(/[ \t]*[；;]+$/, "")
        .replace(/[ \t]+$/, ""),
    )
    .join("\n")
    .trim();
}
