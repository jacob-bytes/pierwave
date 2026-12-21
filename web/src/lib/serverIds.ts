/**
 * 概览接口的服务器筛选 id：URL 传输与紧凑编码。
 *
 * 背景：500 个 UUID 的 legacy GET 查询串约 18.5 KB，超过 nginx 默认 8 KB
 * 请求行上限（414）；新主控也把 GET 的 `server_ids` 上限收紧为 128（与下面的
 * `SERVER_IDS_GET_LIMIT` 一致，超过返回 400 `query.server_ids_too_many_get`）。
 * 因此：
 * - 少量 id（<= `SERVER_IDS_GET_LIMIT`）继续用 legacy `?server_ids=a,b`，
 *   旧主控完全兼容；
 * - 大筛选走 `POST` + JSON body `{ server_ids: [...] }`（后端同路径接受，
 *   最多 500 个），URL 长度不随 id 数增长；旧主控没有 POST 路由时 api.ts
 *   回退 legacy GET；
 * - 脚本 / curl 可以改用紧凑 `server_ids_b64u`（连续 16 字节 UUID 的
 *   base64url 拼接）；GET 同样最多 128 个，500 个需放进 POST body。
 *
 * 本模块不依赖 DOM / React，node:test 可直接导入。
 */

/** 超过这个数量就改走 POST；128 个 UUID 的 legacy 查询约 4.8 KB。 */
export const SERVER_IDS_GET_LIMIT = 128;

/** 去掉空白、空项；不改变顺序（去重由后端负责）。 */
export function cleanServerIds(ids: readonly string[]): string[] {
  return ids.map((id) => id.trim()).filter(Boolean);
}

/** 是否需要 POST（大筛选）。空数组 / 小数组继续 GET。 */
export function shouldPostServerIds(ids: readonly string[]): boolean {
  return cleanServerIds(ids).length > SERVER_IDS_GET_LIMIT;
}

const UUID_HEX = /^[0-9a-fA-F]{32}$/;

/**
 * 紧凑编码：把 UUID 的 16 字节直接拼接后做 base64url（去 padding）。
 * 任一项不是合法 UUID 时抛出 Error（与后端一样不静默忽略拼错的 id）。
 */
export function encodeServerIdsB64u(ids: readonly string[]): string {
  const bytes = new Uint8Array(ids.length * 16);
  ids.forEach((id, index) => {
    const hex = id.trim().replaceAll("-", "");
    if (!UUID_HEX.test(hex)) {
      throw new Error(`invalid server id: ${id}`);
    }
    for (let offset = 0; offset < 16; offset += 1) {
      bytes[index * 16 + offset] = Number.parseInt(
        hex.slice(offset * 2, offset * 2 + 2),
        16,
      );
    }
  });
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** 与 [`encodeServerIdsB64u`] 对应的解码（测试与脚本验证用）。 */
export function decodeServerIdsB64u(encoded: string): string[] {
  const normalized = encoded.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  if (binary.length % 16 !== 0) {
    throw new Error("compact server id list must be a multiple of 16 bytes");
  }
  const ids: string[] = [];
  for (let index = 0; index < binary.length; index += 16) {
    let hex = "";
    for (let offset = 0; offset < 16; offset += 1) {
      hex += binary.charCodeAt(index + offset).toString(16).padStart(2, "0");
    }
    ids.push(
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    );
  }
  return ids;
}
