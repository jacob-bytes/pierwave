import type {
  MeForwardsResponse,
  MeForwardServer,
  MeNode,
} from "@/lib/api";

/**
 * 「资源概览」卡片的纯数据层。
 *
 * 三块内容全部来自真实接口，这里只做聚合与截断，不引入任何运行时状态：
 * - 节点：`/me/summary` 的 `nodes`，协议分布按 `nodes[].protocol` 计数；
 * - 可转发服务器：`summary.forward_servers`，旧后端缺失时回落到
 *   `/me/forwards` 的 `servers` / `available_servers`；
 * - 转发链模板：`/me/chain-templates` 的 `items`（接口只返回启用中的模板）。
 *
 * 用户端接口没有服务器在线状态，所以这里不提供、也不推断任何在线 / 离线字段。
 */

/** 名字最多列几个；多出来的用 `+N` 表示。 */
export const RESOURCE_NAME_PREVIEW = 3;

export interface ProtocolCount {
  /** 后端原始协议值（小写），例如 `vless` / `trojan`。 */
  protocol: string;
  count: number;
}

/**
 * 按协议聚合节点数量，只返回计数 > 0 的协议。
 *
 * 排序规则固定为「数量降序 → 协议名升序」，避免后端返回顺序变化导致
 * chips 抖动；空协议名（脏数据）直接忽略，不伪造一个 `unknown` 分组。
 */
export function protocolCounts(
  nodes: readonly MeNode[] | null | undefined,
): ProtocolCount[] {
  const counts = new Map<string, number>();
  for (const node of nodes ?? []) {
    const protocol = node.protocol.trim().toLowerCase();
    if (!protocol) continue;
    counts.set(protocol, (counts.get(protocol) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([protocol, count]) => ({ protocol, count }))
    .sort(
      (left, right) =>
        right.count - left.count || left.protocol.localeCompare(right.protocol),
    );
}

export interface NamePreview {
  names: string[];
  /** 超出展示上限的条目数；0 表示没有 `+N`。 */
  more: number;
}

/** 取前 `max` 个名字，并把剩余数量算出来给 `+N`。 */
export function previewNames(
  items: readonly { name: string }[] | null | undefined,
  max: number = RESOURCE_NAME_PREVIEW,
): NamePreview {
  const limit = Math.max(0, Math.trunc(max));
  const list = items ?? [];
  const names = list.slice(0, limit).map((item) => item.name);
  return { names, more: Math.max(0, list.length - names.length) };
}

/**
 * 允许自助转发的服务器。
 *
 * 契约主路径是 `/me/summary` 的 `forward_servers`；该字段**存在但为空数组**
 * 时表示「一个都不允许」，不再回落到另一个来源。只有字段缺失（旧后端）时
 * 才读列表响应的 `servers` / `available_servers`，顺序与转发页保持一致。
 */
export function resolveForwardServers(
  summaryServers: readonly MeForwardServer[] | null | undefined,
  list: MeForwardsResponse | null | undefined,
): MeForwardServer[] {
  if (Array.isArray(summaryServers)) return [...summaryServers];
  if (Array.isArray(list?.servers)) return list.servers;
  if (Array.isArray(list?.available_servers)) return list.available_servers;
  return [];
}
