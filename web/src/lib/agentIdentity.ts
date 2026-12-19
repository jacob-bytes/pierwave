/**
 * 服务器详情里 Agent 身份（协议 38）的展示纯逻辑。
 *
 * 后端字段可缺失 / 为 null（旧后端、旧 Agent、从未握手）；这里统一成
 * `null` 或截短后的字符串，组件据此决定显示行与 muted 状态。
 */

/** hostname / instance 至少一个非空，才算上报了可展示的身份。 */
export function hasAgentIdentity(
  hostname: string | null | undefined,
  instanceId: string | null | undefined,
): boolean {
  return Boolean(hostname?.trim() || instanceId?.trim());
}

/**
 * instance id 截短：前 8 位 + `…` + 后 4 位；短值（≤ 13 字符）原样展示，
 * 避免截短后反而比原文更长或丢字。空值返回 `null`。
 */
export function shortAgentInstanceId(
  value: string | null | undefined,
): string | null {
  const id = value?.trim();
  if (!id) return null;
  if (id.length <= 13) return id;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}
