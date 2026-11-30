/**
 * 「我的转发」桌面表格的列定义。
 *
 * 表头与单元格共用同一份列顺序 / 对齐方式，避免两处各写一遍后走样：
 * 入口与目标左对齐并使用等宽数字；两个开关列居中；删除操作贴右。
 * 窄屏不渲染这张表（见 `useIsDesktop`），改用带字段标签的卡片。
 */
export type ForwardColumnKey =
  | "entry"
  | "target"
  | "protocol"
  | "billing"
  | "enabled"
  | "actions";

export type ForwardColumnAlign = "left" | "center" | "right";

export interface ForwardColumn {
  key: ForwardColumnKey;
  /** i18n key；中英文必须同时存在。 */
  labelKey: string;
  align: ForwardColumnAlign;
  /** 数字 / 地址列使用等宽数字，列与列之间纵向对齐。 */
  numeric?: boolean;
}

export const FORWARD_COLUMNS: readonly ForwardColumn[] = [
  { key: "entry", labelKey: "me.forwards.columns.entry", align: "left", numeric: true },
  { key: "target", labelKey: "me.forwards.columns.target", align: "left", numeric: true },
  { key: "protocol", labelKey: "me.forwards.columns.protocol", align: "left" },
  { key: "billing", labelKey: "me.forwards.columns.billing", align: "center" },
  { key: "enabled", labelKey: "me.forwards.columns.enabled", align: "center" },
  { key: "actions", labelKey: "me.forwards.columns.actions", align: "right" },
];

/** 表格列数：空态 / 错误行如果要跨列，用这个值，不另写魔法数字。 */
export const FORWARD_COLUMN_COUNT = FORWARD_COLUMNS.length;

const ALIGN_CLASS: Record<ForwardColumnAlign, string> = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

function columnOf(key: ForwardColumnKey): ForwardColumn {
  const column = FORWARD_COLUMNS.find((item) => item.key === key);
  if (!column) throw new Error(`unknown forward column: ${key}`);
  return column;
}

/** 表头与数据单元格的横向对齐必须来自同一个函数。 */
export function forwardHeadClass(key: ForwardColumnKey): string {
  return ALIGN_CLASS[columnOf(key).align];
}

export function forwardCellClass(key: ForwardColumnKey): string {
  const column = columnOf(key);
  return [
    ALIGN_CLASS[column.align],
    column.numeric ? "font-mono text-[13px] tabular-nums" : "",
  ]
    .filter(Boolean)
    .join(" ");
}
