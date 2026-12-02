/**
 * 「我的节点」连接端点的纯展示 / 回填逻辑。
 *
 * 磁贴与「从我的节点选择」共用同一套规则，避免两处对「地址缺失」「端口非法」
 * 给出不同判断：后端契约是地址空串、端口 0，前端只展示「—」并禁用回填，
 * 绝不拿服务器名、内网地址或 SNI 凑一个看起来能用的端点。
 *
 * 不依赖 `@/lib/api`，`node --test` 可以直接 import。
 */

/** 选择器里「手动填写」的哨兵值：Radix Select 不接受空字符串作为 item value。 */
export const MANUAL_TARGET_VALUE = "__manual__";

export interface TargetNodeLike {
  id: string;
  name: string;
  address?: string | null;
  port?: number | null;
}

export type NodeTargetProblem =
  | "me.nodeTarget.addressMissing"
  | "me.nodeTarget.portInvalid";

/** 端口是否落在可连接范围（后端是 u16，0 / 65536+ 都不合法）。 */
export function isUsableNodePort(port: unknown): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
  );
}

/**
 * 端点展示文本 `address:port`；地址为空或端口非法时返回 `—`。
 *
 * IPv6 原样裸写会和端口分隔符混淆（`2001:db8::1:443`），这里补方括号；
 * IPv4 / 域名保持原样。
 */
export function nodeTargetEndpoint(
  node: Pick<TargetNodeLike, "address" | "port">,
): string {
  const address = (node.address ?? "").trim();
  if (!address || !isUsableNodePort(node.port)) return "—";
  const host =
    address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
  return `${host}:${node.port}`;
}

/** 节点能否用于回填目标；返回 null 表示可用，否则是禁用原因的 i18n 键。 */
export function nodeTargetProblem(
  node: Pick<TargetNodeLike, "address" | "port">,
): NodeTargetProblem | null {
  if (!(node.address ?? "").trim()) return "me.nodeTarget.addressMissing";
  if (!isUsableNodePort(node.port)) return "me.nodeTarget.portInvalid";
  return null;
}

export function nodeTargetIsUsable(
  node: Pick<TargetNodeLike, "address" | "port">,
): boolean {
  return nodeTargetProblem(node) === null;
}

/**
 * 选中节点后填进表单的原始值。
 *
 * `host` 用后端给的地址原文（trim），IPv6 也不加方括号：`target_host` 是主机名
 * 字段，加括号反而会让后端解析失败。端口转成输入框里的字符串。
 */
export function nodeTargetValues(
  node: Pick<TargetNodeLike, "address" | "port">,
): { host: string; port: string } | null {
  if (nodeTargetProblem(node) !== null) return null;
  return {
    host: (node.address ?? "").trim(),
    port: String(node.port),
  };
}

/**
 * 选择器当前应显示的值。
 *
 * **由当前手填值反推**，不额外保存「上次选中的节点」：用户改过地址或端口后
 * 自然不再匹配任何节点，选择器就回到「手动填写」；不需要在 onChange 里回写
 * 选择器状态，也就不会出现选择器 ↔ 输入框的循环更新。
 */
export function nodeTargetValue(
  nodes: readonly TargetNodeLike[],
  host: string,
  port: string,
): string {
  const wantedHost = (host ?? "").trim();
  const wantedPort = Number((port ?? "").trim());
  if (!wantedHost || !isUsableNodePort(wantedPort)) {
    return MANUAL_TARGET_VALUE;
  }
  const match = nodes.find(
    (node) =>
      nodeTargetIsUsable(node) &&
      (node.address ?? "").trim() === wantedHost &&
      node.port === wantedPort,
  );
  return match?.id ?? MANUAL_TARGET_VALUE;
}
