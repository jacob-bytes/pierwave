import type { EnforcementEvent, EnforcementEventKind } from "./api.ts";

/**
 * 断流 / 恢复事件的 reason 码。
 *
 * 后端 `reason` 是逗号分隔的机器码（`exhausted` / `expired` / `disabled` /
 * `inactive` / `recovered`）；未知码原样展示，不吞掉新枚举。
 */
export const EVENT_REASON_KEYS: Record<string, string> = {
  exhausted: "me.events.reason.exhausted",
  expired: "me.events.reason.expired",
  disabled: "me.events.reason.disabled",
  inactive: "me.events.reason.inactive",
  recovered: "me.events.reason.recovered",
};

/**
 * 事件行实际要展示的 reason 码。
 *
 * 「恢复」事件的标题已经说明状态，`recovered` 再出现一次就是重复
 * （旧界面会出现「恢复 [已恢复]」）。这里在数据层过滤掉重复码：
 * - 恢复事件里的 `recovered` 不再展示；
 * - 断流事件的原因码全部保留（`exhausted` 等才是用户需要的信息）；
 * - 未知码保留，交给调用方原样展示。
 */
export function eventReasonCodes(
  reason: string,
  kind?: EnforcementEventKind,
): string[] {
  const codes = reason
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
  if (kind === "restored") return codes.filter((code) => code !== "recovered");
  return codes;
}

/** 把要展示的 reason 码翻译成文案；未知码原样返回。 */
export function eventReasonLabels(
  reason: string,
  kind: EnforcementEventKind | undefined,
  translate: (key: string) => string,
): string[] {
  return eventReasonCodes(reason, kind).map((code) =>
    EVENT_REASON_KEYS[code] ? translate(EVENT_REASON_KEYS[code]) : code,
  );
}

/** 事件「说明」列的中英键；未知 kind 回落后端存的旧 message。 */
const EVENT_MESSAGE_KEYS: Record<string, string> = {
  removed: "events.message.removed",
  restored: "events.message.restored",
};

/**
 * 按当前界面语言渲染断流 / 恢复事件的说明。
 *
 * 后端 `message` 是落库时的中文句子（旧事件也没有双语列），所以不能用它
 * 直接显示在英文界面。这里优先用事件自带的结构化字段（kind / reason /
 * username / server_name）与现有 reason 词典拼出当前语言的句子；
 * 未知 kind（未来新增）才回落后端 `message`，保持向前兼容。
 */
export function enforcementEventMessage(
  event: Pick<
    EnforcementEvent,
    "kind" | "username" | "server_name" | "reason" | "message"
  >,
  translate: (key: string, values?: Record<string, string | number>) => string,
): string {
  const key = EVENT_MESSAGE_KEYS[event.kind];
  if (!key) return event.message;
  const reasons = event.reason
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean)
    .map((code) =>
      EVENT_REASON_KEYS[code] ? translate(EVENT_REASON_KEYS[code]) : code,
    );
  const reason =
    reasons.length > 0 ? reasons.join(translate("common.listSeparator")) : "—";
  return translate(key, {
    username: event.username || "—",
    server: event.server_name || "—",
    reason,
  });
}
