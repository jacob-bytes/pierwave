/**
 * VLESS / Trojan 明文（`security=none`）建在公网 IP 上时的兼容性警告判定。
 *
 * Xray 26.11.9 起，客户端会拒绝「VLESS 且未启用 TLS / REALITY」与明文 Trojan
 * 的出站（VLESS 任意传输都受限），除非服务器地址是私网 IP 或域名：
 *   vless without TLS or other encryption is prohibited unless the server
 *   address is a private IP or domain
 *   trojan without TLS is prohibited unless the server address is a private IP
 *   or domain
 *
 * 面板的默认组合是 `vless + tcp + none`；建在公网 IP 服务器上的节点，订阅在
 * Xray 26 客户端直接无法启动。本模块只负责判定是否显示警告，**不阻止保存**：
 * 旧客户端以及已有的这类节点仍然需要这个组合。
 */

export interface VlessPlainWarningInput {
  protocol?: string | null;
  security?: string | null;
  /** 当前服务器的地址（`Server.address`）；域名、回环、私网地址不警告。 */
  serverAddress?: string | null;
}

/** 解析 IPv4 点分十进制；非法返回 null。 */
function parseIpv4(raw: string): number[] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

/**
 * IPv4 是否属于公网地址。
 *
 * 不警告：回环（127/8）、私网（10/8、172.16/12、192.168/16）、链路本地
 * （169.254/16）、运营商级 NAT（100.64/10）、未指定（0/8）、组播与保留段
 * （224/4、240/4，含 255.255.255.255）。
 *
 * 文档 / 基准测试地址段（192.0.2/24、198.51.100/24、203.0.113/24、198.18/15）
 * 不单独排除：Xray 只看是不是私网，这些地址同样会被拒绝，警告仍然成立。
 */
function isPublicIpv4(bytes: readonly number[]): boolean {
  const [a, b] = bytes;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a >= 224) return false;
  return true;
}

/** 解析一个 16 位十六进制分组；非法返回 null。 */
function parseHextet(part: string): number | null {
  if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
  return Number.parseInt(part, 16);
}

/** 解析一组 16 位分组；任一分组非法返回 null。 */
function parseGroups(parts: readonly string[]): number[] | null {
  const groups: number[] = [];
  for (const part of parts) {
    const value = parseHextet(part);
    if (value === null) return null;
    groups.push(value);
  }
  return groups;
}

/** 解析 IPv6 成 8 组 16 位整数；非法返回 null。支持 `::` 压缩与内嵌 IPv4。 */
function parseIpv6(raw: string): number[] | null {
  let text = raw;
  // 末尾内嵌 IPv4（`::ffff:192.168.1.1`、`2001:db8::192.0.2.1`）先换成两组十六进制。
  const lastColon = text.lastIndexOf(":");
  if (lastColon >= 0 && text.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4(text.slice(lastColon + 1));
    if (ipv4 === null) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }
  if (!/^[0-9a-fA-F:]+$/.test(text)) return null;

  const halves = text.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 2) {
    const left = halves[0] === "" ? [] : halves[0].split(":");
    const right = halves[1] === "" ? [] : halves[1].split(":");
    if (left.length + right.length >= 8) return null;
    const groups = [
      ...left,
      ...Array<string>(8 - left.length - right.length).fill("0"),
      ...right,
    ];
    return parseGroups(groups);
  }
  const parts = text.split(":");
  if (parts.length !== 8) return null;
  return parseGroups(parts);
}

/**
 * IPv6 是否属于公网地址。
 *
 * 不警告：未指定（`::`）、回环（`::1`）、唯一本地（fc00::/7）、链路本地
 * （fe80::/10）与组播（ff00::/8）。IPv4 映射 / 兼容地址按内嵌的 IPv4 判定
 * （`::ffff:192.168.1.1` 不警告，`::ffff:8.8.8.8` 警告）。
 */
function isPublicIpv6(groups: readonly number[]): boolean {
  // IPv4 映射：::ffff:0:0/96
  const mapped =
    groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (mapped) {
    return isPublicIpv4([
      groups[6] >> 8,
      groups[6] & 0xff,
      groups[7] >> 8,
      groups[7] & 0xff,
    ]);
  }
  // ::/96：未指定、回环，以及已废弃的 IPv4 兼容地址（按内嵌 IPv4 判定）。
  if (groups.slice(0, 6).every((group) => group === 0)) {
    if (groups[6] === 0 && groups[7] === 0) return false;
    if (groups[6] === 0 && groups[7] === 1) return false;
    return isPublicIpv4([
      groups[6] >> 8,
      groups[6] & 0xff,
      groups[7] >> 8,
      groups[7] & 0xff,
    ]);
  }
  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 唯一本地
  if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 链路本地
  if ((first & 0xff00) === 0xff00) return false; // ff00::/8 组播
  return true;
}

/**
 * 地址是否是公网 IP 字面量。
 *
 * - 域名、`localhost`、空值、非法 IP → false（不警告）；
 * - 回环、私网、链路本地、未指定、组播、保留段 → false；
 * - 其余合法 IPv4 / IPv6 字面量（IPv6 可带方括号）→ true。
 */
export function isPublicIpLiteral(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  let text = raw.trim();
  if (text === "") return false;
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1);
    // 方括号只用于 IPv6 字面量；`[1.2.3.4]` 不是合法写法。
    if (!inner.includes(":")) return false;
    text = inner;
  }
  const ipv4 = parseIpv4(text);
  if (ipv4 !== null) return isPublicIpv4(ipv4);
  if (!text.includes(":")) return false;
  const groups = parseIpv6(text);
  if (groups === null) return false;
  return isPublicIpv6(groups);
}

/**
 * 是否显示「VLESS / Trojan 明文 + 公网 IP 会被 Xray 26 拒绝」的警告。
 * 条件：协议 `vless` 或 `trojan`、安全层 `none`，且服务器地址是公网 IP 字面量。
 */
export function shouldWarnVlessPlain(input: VlessPlainWarningInput): boolean {
  return (
    (input.protocol === "vless" || input.protocol === "trojan") &&
    input.security === "none" &&
    isPublicIpLiteral(input.serverAddress)
  );
}
