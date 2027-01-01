import type { TFunction } from "../i18n/index.ts";

/**
 * 服务器表的列定义：真实表头与加载骨架共用同一份顺序、可见性和近似宽度。
 *
 * 之前骨架固定画 12 列等宽，真实表在 1440 宽度只有 11 列（模式列要 2xl），
 * 加载完成时列数 / 列宽都会跳一下。把列元数据收在这里，骨架直接复用。
 *
 * Column metadata shared by the real table header and its skeleton. Keeping one
 * source of truth prevents the column count / widths from jumping when loading
 * finishes (the mode column is hidden below 2xl, etc.).
 */
export const SERVER_TABLE_COLUMN_KEYS = [
  "select",
  "name",
  "address",
  "mode",
  "status",
  "xray",
  "heartbeat",
  "version",
  "loadMemory",
  "rate",
  "actions",
] as const;

export type ServerTableColumnKey = (typeof SERVER_TABLE_COLUMN_KEYS)[number];

export interface ServerTableColumn {
  key: ServerTableColumnKey;
  label: string;
  /** 真实表头的附加类（响应式可见性 / 对齐）。 */
  headClassName: string;
  /** 骨架单元格的响应式可见性与近似宽度。 */
  skeletonClassName: string;
  /** 骨架条自身的宽度。 */
  skeletonWidth: string;
  /** 表头 title；用于解释「Agent 版本」里还带配置版本。 */
  title?: string;
  sticky?: "left" | "right";
  /** 固定列在横向滚动时是否投射内侧柔和阴影。 */
  stickyShadow?: boolean;
}

export function serverTableColumns(t: TFunction): ServerTableColumn[] {
  return [
    {
      key: "select",
      label: "",
      // 真实列宽必须就是 40px：名称列用 left-10 贴住它，列宽被压窄会让
      // sticky 名称列右移、盖住地址列。
      headClassName: "w-10 min-w-10 pr-0",
      skeletonClassName: "w-10 min-w-10",
      skeletonWidth: "w-4",
      sticky: "left",
    },
    {
      key: "name",
      label: t("common.name"),
      // 紧贴复选框列固定：复选框列 40px（w-10），所以 left-10。
      // w-52 给出目标宽度、max-w-52 防止 auto layout 按内容把列撑宽；
      // 右侧 1px 分隔线由 index.css 的 .pw-sticky-name 画。
      headClassName: "left-10 w-52 max-w-52 pw-sticky-name",
      skeletonClassName: "w-52 max-w-52",
      skeletonWidth: "w-28",
      sticky: "left",
      stickyShadow: true,
    },
    {
      key: "address",
      label: t("common.address"),
      // 地址列至少 160px，IPv6 可以继续撑宽；名称列收窄后地址是唯一
      // 需要「完整可读」的标识列。
      headClassName: "hidden lg:table-cell min-w-40",
      skeletonClassName: "hidden lg:table-cell w-40 min-w-40",
      skeletonWidth: "w-28",
    },
    {
      key: "mode",
      label: t("servers.mode.column"),
      // 1536–1679 出现「模式 + 配置版本」会让英文表超过内容区（整表约
      // 1305px）；1680 起内容区 1392px 才真正有余量，所以 2xl 的 1536
      // 不够，改用 1680 这个显式断点。
      headClassName: "hidden min-[1680px]:table-cell",
      skeletonClassName: "hidden min-[1680px]:table-cell w-24",
      skeletonWidth: "w-14",
    },
    {
      key: "status",
      label: t("common.status"),
      headClassName: "",
      skeletonClassName: "w-24",
      skeletonWidth: "w-14",
    },
    {
      key: "xray",
      label: "Xray",
      headClassName: "",
      skeletonClassName: "w-20",
      skeletonWidth: "w-12",
    },
    {
      key: "heartbeat",
      // 英文表头 "Last heartbeat" 比 "Heartbeat" 宽约 20px；1440 的列宽
      // 预算里这 20px 是余量。完整文案仍在 title / 移动卡片里。
      label: t("servers.detail.heartbeatShort"),
      title: t("servers.detail.lastHeartbeat"),
      // 1024（lg）侧栏展开后只有约 736px：最后心跳是次要列；1280–1439 也
      // 暂不显示，保证 1280 宽下整表不横向滚动，1440 起再与 Agent 版本一起
      // 回到完整的 10 列（1440 的实测余量见 Servers 表格高度回归）。
      headClassName: "hidden min-[1440px]:table-cell",
      skeletonClassName: "hidden min-[1440px]:table-cell w-28",
      skeletonWidth: "w-16",
    },
    {
      key: "version",
      label: t("servers.agentVersion"),
      title: t("servers.detail.configVersion"),
      headClassName: "hidden min-[1440px]:table-cell",
      skeletonClassName: "hidden min-[1440px]:table-cell w-40",
      skeletonWidth: "w-20",
    },
    {
      // 负载与内存合成一列：`0.39 / 31%`。数值紧跟列头文字左对齐，
      // 不再用 text-right 把数字推到单元格另一侧。
      key: "loadMemory",
      label: t("servers.detail.loadMemory"),
      headClassName: "hidden w-28 min-w-28 text-left xl:table-cell",
      skeletonClassName: "hidden w-28 text-left xl:table-cell",
      skeletonWidth: "w-16",
    },
    {
      // 两行速率（上行在上、下行在下），不再为了单行而压窄其它列。
      key: "rate",
      label: t("servers.detail.rate"),
      headClassName: "hidden w-24 min-w-24 whitespace-nowrap text-left xl:table-cell",
      skeletonClassName: "hidden whitespace-nowrap text-left xl:table-cell w-24",
      skeletonWidth: "w-16",
    },
    {
      key: "actions",
      label: t("common.actions"),
      headClassName: "pl-0.5 pr-1.5",
      skeletonClassName: "w-24",
      skeletonWidth: "w-10",
      sticky: "right",
      stickyShadow: true,
    },
  ];
}
