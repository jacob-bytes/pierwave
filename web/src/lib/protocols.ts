/**
 * 节点协议 × 传输 × 安全层的能力表。
 *
 * 后端只校验三个枚举各自在不在白名单里，组合是否可用由前端负责；
 * 所有联动规则都必须从这里派生，组件里不许再散落 if/else。
 *
 * 约束：
 * - REALITY 只允许走 TCP（与后端配置生成 / 订阅的假设一致）；
 * - VMess 不支持 REALITY，Shadowsocks 不支持 TLS/REALITY；
 * - Xray 26 已移除 http / h2 / quic 传输，mKCP 的骨架依赖已删除的 header/seed，
 *   因此传输只保留 tcp / ws / grpc / httpupgrade / xhttp；
 * - SOCKS / HTTP 协议不再暴露（订阅不渲染，且默认无认证等于开放代理）；
 * - Shadowsocks 只允许 tcp（分享链接带不了其它传输）；
 * - Trojan + REALITY 禁用（分享链接无法完整表达）。
 * 后端 `crates/domain/src/xray.rs` 使用同一份白名单，表单之外也不能绕过。
 */

import { SS_DEFAULT_METHOD, SS_DEFAULT_NETWORK } from "./shadowsocks.ts";

export const NODE_PROTOCOLS = [
  "vless",
  "vmess",
  "trojan",
  "shadowsocks",
] as const;

export const NODE_TRANSPORTS = [
  "tcp",
  "ws",
  "grpc",
  "httpupgrade",
  "xhttp",
] as const;

export const NODE_SECURITIES = ["none", "tls", "reality"] as const;

export type NodeProtocol = (typeof NODE_PROTOCOLS)[number];
export type NodeTransport = (typeof NODE_TRANSPORTS)[number];
export type NodeSecurity = (typeof NODE_SECURITIES)[number];

export type ProtocolMatrix = Record<
  NodeProtocol,
  Partial<Record<NodeTransport, readonly NodeSecurity[]>>
>;

/** 值 = 该 (协议, 传输) 下允许的安全层。数组顺序就是下拉框顺序。 */
export const PROTOCOL_MATRIX: ProtocolMatrix = {
  vless: {
    tcp: ["none", "tls", "reality"],
    ws: ["none", "tls"],
    grpc: ["none", "tls"],
    httpupgrade: ["none", "tls"],
    xhttp: ["none", "tls"],
  },
  vmess: {
    tcp: ["none", "tls"],
    ws: ["none", "tls"],
    grpc: ["none", "tls"],
    httpupgrade: ["none", "tls"],
    xhttp: ["none", "tls"],
  },
  trojan: {
    tcp: ["none", "tls"],
    ws: ["tls"],
    grpc: ["tls"],
    httpupgrade: ["tls"],
    xhttp: ["tls"],
  },
  shadowsocks: {
    tcp: ["none"],
  },
};

export function isNodeProtocol(value: string): value is NodeProtocol {
  return (NODE_PROTOCOLS as readonly string[]).includes(value);
}

export function isNodeTransport(value: string): value is NodeTransport {
  return (NODE_TRANSPORTS as readonly string[]).includes(value);
}

export function isNodeSecurity(value: string): value is NodeSecurity {
  return (NODE_SECURITIES as readonly string[]).includes(value);
}

/** 协议下所有可用传输；传 security 时只看该安全层支持的传输。 */
export function allowedTransports(
  protocol: NodeProtocol,
  security?: NodeSecurity,
): NodeTransport[] {
  const row = PROTOCOL_MATRIX[protocol];
  return NODE_TRANSPORTS.filter((transport) => {
    const securities = row[transport];
    if (!securities) return false;
    return security ? securities.includes(security) : true;
  });
}

/** 某 (协议, 传输) 下允许的安全层。未知组合返回空数组。 */
export function allowedSecurities(
  protocol: NodeProtocol,
  transport: NodeTransport,
): NodeSecurity[] {
  return [...(PROTOCOL_MATRIX[protocol][transport] ?? [])];
}

export function isCombinationAllowed(
  protocol: NodeProtocol,
  transport: NodeTransport,
  security: NodeSecurity,
): boolean {
  return PROTOCOL_MATRIX[protocol][transport]?.includes(security) ?? false;
}

/** 切换协议时的默认传输：取能力表里第一个可用的。 */
export function defaultTransport(protocol: NodeProtocol): NodeTransport {
  return allowedTransports(protocol)[0] ?? "tcp";
}

/** 切换协议/传输时的默认安全层：取能力表里第一个可用的。 */
export function defaultSecurity(
  protocol: NodeProtocol,
  transport: NodeTransport,
): NodeSecurity {
  return allowedSecurities(protocol, transport)[0] ?? "none";
}

const PROTOCOL_LABELS: Record<NodeProtocol, string> = {
  vless: "VLESS",
  vmess: "VMESS",
  trojan: "TROJAN",
  shadowsocks: "SHADOWSOCKS",
};

const TRANSPORT_LABELS: Record<NodeTransport, string> = {
  tcp: "TCP",
  ws: "WS",
  grpc: "gRPC",
  httpupgrade: "HTTPUpgrade",
  xhttp: "XHTTP",
};

const SECURITY_LABELS: Record<NodeSecurity, string> = {
  none: "NONE",
  tls: "TLS",
  reality: "REALITY",
};

export function protocolLabel(value: string): string {
  return isNodeProtocol(value) ? PROTOCOL_LABELS[value] : value.toUpperCase();
}

export function transportLabel(value: string): string {
  return isNodeTransport(value) ? TRANSPORT_LABELS[value] : value.toUpperCase();
}

export function securityLabel(value: string): string {
  return isNodeSecurity(value) ? SECURITY_LABELS[value] : value.toUpperCase();
}

/** 表格里的 `VLESS · TCP · REALITY`。 */
export function nodeSummary(
  protocol: string,
  transport: string,
  security: string,
): string {
  return `${protocolLabel(protocol)} · ${transportLabel(transport)} · ${securityLabel(security)}`;
}

export interface NodeCombo {
  protocol: string;
  transport: string;
  security: string;
}

/**
 * 节点当前的三件套，保留旧数据里的真实值。
 *
 * 不能用能力表反查默认值：历史 SOCKS / http 节点必须继续显示 SOCKS / HTTP，
 * 否则管理员会把旧节点误认为 VLESS TCP NONE，改组合时也会改错方向。
 */
export function nodeCombo(
  node?: { protocol?: string | null; transport?: string | null; security?: string | null } | null,
): NodeCombo {
  const value = (raw: string | null | undefined, fallback: string) => {
    const trimmed = raw?.trim().toLowerCase();
    return trimmed ? trimmed : fallback;
  };
  const protocol = value(node?.protocol, "vless");
  return {
    // 历史 `ss` 是 shadowsocks 的别名；统一成能力表里的规范值，
    // 才能显示 SS 专有字段并让编辑下拉匹配。
    protocol: protocol === "ss" ? "shadowsocks" : protocol,
    transport: value(node?.transport, "tcp"),
    security: value(node?.security, "none"),
  };
}

/** 一个字符串组合是否落在当前能力表里（旧协议 / 旧传输返回 false）。 */
export function combinationSupported(
  protocol: string,
  transport: string,
  security: string,
): boolean {
  return (
    isNodeProtocol(protocol) &&
    isNodeTransport(transport) &&
    isNodeSecurity(security) &&
    isCombinationAllowed(protocol, transport, security)
  );
}

const REALITY_PRIVATE_KEY_BYTES = 32;
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index];
    const b1 = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const b2 = index + 2 < bytes.length ? bytes[index + 2] : 0;
    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    if (index + 1 < bytes.length) {
      out += BASE64URL_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)];
    }
    if (index + 2 < bytes.length) {
      out += BASE64URL_ALPHABET[b2 & 63];
    }
  }
  return out;
}

/**
 * 生成一把 REALITY 服务端私钥：32 字节加密随机标量，按 RFC 7748 钳位后写成
 * URL-safe 无填充 base64（与 `xray x25519` 输出格式一致）。
 *
 * 片段里只存 privateKey；客户端需要的 publicKey 由服务端用 X25519 反推，
 * 不写进入站配置，避免管理员改了私钥却留下过期的公钥。
 */
export function generateRealityPrivateKey(): string {
  const bytes = new Uint8Array(REALITY_PRIVATE_KEY_BYTES);
  globalThis.crypto.getRandomValues(bytes);
  bytes[0] &= 248;
  bytes[31] &= 127;
  bytes[31] |= 64;
  return encodeBase64Url(bytes);
}

/**
 * 校验 REALITY 私钥：标准 / URL-safe base64、带不带 padding 都接受，
 * 解码后必须正好 32 字节（与后端 `reality::public_key_from_private` 同一口径）。
 */
export function isValidRealityPrivateKey(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const unpadded = normalized.replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]+$/.test(unpadded) || unpadded.length % 4 === 1) {
    return false;
  }
  try {
    const decoded = atob(unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, "="));
    return decoded.length === REALITY_PRIVATE_KEY_BYTES;
  } catch {
    return false;
  }
}

export type RealityPrivateKeyIssue = "missing" | "invalid";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 节点 REALITY 私钥的问题：`missing`（空 / 缺失）或 `invalid`（解码失败）。
 *
 * 只检查 `security = reality` 的节点；`streamSettings` 与历史写法 `stream`
 * 都兼容。私钥无效的节点会在后端 apply 时被跳过、订阅里也没有可用公钥，
 * 节点行用它常驻提示，而不是只靠一次 toast。
 */
export function realityPrivateKeyIssue(node: {
  security?: string | null;
  config?: unknown;
}): RealityPrivateKeyIssue | null {
  if (node.security !== "reality") return null;
  const config = asRecord(node.config);
  const stream =
    asRecord(config?.streamSettings) ?? asRecord(config?.stream);
  const reality = asRecord(stream?.realitySettings);
  const key = reality?.privateKey;
  if (typeof key !== "string" || key.trim() === "") return "missing";
  return isValidRealityPrivateKey(key) ? null : "invalid";
}

const TRANSPORT_SETTINGS: Partial<
  Record<NodeTransport, readonly [string, Record<string, unknown>]>
> = {
  ws: ["wsSettings", { path: "/" }],
  grpc: ["grpcSettings", { serviceName: "" }],
  httpupgrade: ["httpupgradeSettings", { path: "/", host: "" }],
  xhttp: ["xhttpSettings", { path: "/" }],
};

function protocolSettings(protocol: NodeProtocol): Record<string, unknown> {
  switch (protocol) {
    case "vless":
      return { clients: [], decryption: "none" };
    case "vmess":
    case "trojan":
      return { clients: [] };
    case "shadowsocks":
      return {
        method: SS_DEFAULT_METHOD,
        password: "",
        network: SS_DEFAULT_NETWORK,
      };
  }
}

/**
 * 生成后端 `config` 字段的最小可用骨架（只含 settings 与 stream）。
 *
 * 后端会把 tag/port/protocol 覆盖成数据库字段，所以这里不生成这三项；
 * 用户之后可以在对话框里手动补齐证书、REALITY 私钥、WS 路径等。
 */
export function buildConfigSkeleton(
  protocol: NodeProtocol,
  transport: NodeTransport,
  security: NodeSecurity,
): Record<string, unknown> {
  const stream: Record<string, unknown> = {
    network: transport,
    security,
  };

  const transportSettings = TRANSPORT_SETTINGS[transport];
  if (transportSettings) {
    const [key, value] = transportSettings;
    stream[key] = structuredClone(value);
  }

  if (security === "tls") {
    // 证书由后端按节点绑定的 cert_id 写入；这里不放空路径占位，
    // 否则 Xray 26 会因为 certificates 里的空路径拒绝加载。
    stream.tlsSettings = {
      serverName: "",
    };
  }

  if (security === "reality") {
    stream.realitySettings = {
      show: false,
      dest: "www.example.com:443",
      xver: 0,
      serverNames: ["www.example.com"],
      // 空私钥会让节点在 apply 时被跳过（订阅也没有可用公钥），这里直接生成。
      privateKey: generateRealityPrivateKey(),
      shortIds: [""],
    };
  }

  return {
    settings: protocolSettings(protocol),
    // Xray 的字段名是 streamSettings；后端也兼容历史的 stream 写法
    streamSettings: stream,
  };
}

/**
 * 编辑旧节点时只改传输 / 安全层：保留原有 settings（证书、路径、私钥等），
 * 只把片段里的 `streamSettings.network / security` 改成新组合。
 *
 * 后端以片段为准；如果只改表单字段不同步片段，保存后实际生效的仍是旧组合。
 */
export function withNodeStream(
  config: Record<string, unknown>,
  transport: NodeTransport,
  security: NodeSecurity,
): Record<string, unknown> {
  const next = structuredClone(config);
  const existing = asRecord(next.streamSettings) ?? asRecord(next.stream);
  const stream = existing ? structuredClone(existing) : {};
  delete next.stream;
  next.streamSettings = stream;
  stream.network = transport;
  stream.security = security;

  if (security === "none") {
    delete stream.tlsSettings;
    // 保留 realitySettings：编辑旧节点切换协议 / 安全层时，私钥、域名、目标
    // 等已有值不能丢；之后选回 REALITY 必须复用原值，而不是生成占位骨架。
  } else if (security === "tls") {
    // 同理会保留 realitySettings，方便从 REALITY → TLS → REALITY 回来时恢复。
    if (!asRecord(stream.tlsSettings)) stream.tlsSettings = { serverName: "" };
  } else {
    delete stream.tlsSettings;
    const reality = asRecord(stream.realitySettings) ?? {};
    if (typeof reality.privateKey !== "string" || !reality.privateKey.trim()) {
      reality.privateKey = generateRealityPrivateKey();
    }
    if (!Array.isArray(reality.serverNames) || reality.serverNames.length === 0) {
      reality.serverNames = ["www.example.com"];
    }
    if (!Array.isArray(reality.shortIds) || reality.shortIds.length === 0) {
      reality.shortIds = [""];
    }
    reality.show ??= false;
    reality.dest ??= "www.example.com:443";
    reality.xver ??= 0;
    stream.realitySettings = reality;
  }

  const transportSettings = TRANSPORT_SETTINGS[transport];
  if (transportSettings) {
    const [key, value] = transportSettings;
    if (!asRecord(stream[key])) stream[key] = structuredClone(value);
  }
  return next;
}

/** SNI / 主机名是否是 IP 字面量（IPv4 或带方括号的 IPv6）。 */
export function isIpLiteral(raw: string): boolean {
  const trimmed = raw.trim();
  const bare =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  const ipv4 = bare.split(".");
  if (ipv4.length === 4 && ipv4.every((part) => /^\d{1,3}$/.test(part))) {
    return ipv4.every((part) => Number(part) <= 255);
  }
  if (bare.includes(":")) {
    try {
      new URL(`http://[${bare}]/`);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * TLS / REALITY 的 SNI 必须是合法 DNS 主机名：不能是 IP、通配符或带首尾空白。
 * 与后端 `hop_transport::is_valid_dns_name` 使用同一口径。
 */
export function isValidSni(raw: string): boolean {
  if (raw.trim() !== raw || raw === "" || raw.length > 253) return false;
  if (raw.endsWith(".") || raw.includes("*") || isIpLiteral(raw)) return false;
  return raw.split(".").every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[A-Za-z0-9-]+$/.test(label) &&
      !label.startsWith("-") &&
      !label.endsWith("-"),
  );
}

/**
 * 从节点 config 读取当前 SNI：
 * - TLS 写 `tlsSettings.serverName`；
 * - REALITY 写 `realitySettings.serverNames[0]`。
 * 同时兼容历史的 `stream` 写法。
 */
export function nodeSni(config: unknown, security?: string | null): string {
  const record = asRecord(config);
  const stream =
    asRecord(record?.streamSettings) ?? asRecord(record?.stream);
  const kind =
    security ?? (typeof stream?.security === "string" ? stream.security : "");
  if (kind === "tls") {
    const tls = asRecord(stream?.tlsSettings);
    return typeof tls?.serverName === "string" ? tls.serverName.trim() : "";
  }
  if (kind === "reality") {
    const reality = asRecord(stream?.realitySettings);
    const names = reality?.serverNames;
    if (Array.isArray(names) && typeof names[0] === "string") {
      return names[0].trim();
    }
    return typeof reality?.serverName === "string"
      ? reality.serverName.trim()
      : "";
  }
  return "";
}

/**
 * 把表单 SNI 写回节点 config（TLS → serverName，REALITY → serverNames[0]）。
 *
 * REALITY 的 serverNames 可以有多项：只改第一项（订阅使用 `serverNames[0]`），
 * 其余保留，避免编辑一个 SNI 把运维手写的备选域名全部清掉。
 */
export function withNodeSni(
  config: Record<string, unknown>,
  security: string,
  sni: string,
): Record<string, unknown> {
  const next = structuredClone(config);
  if (security !== "tls" && security !== "reality") return next;
  const stream =
    asRecord(next.streamSettings) ?? asRecord(next.stream) ?? {};
  if (!asRecord(next.streamSettings) && !asRecord(next.stream)) {
    next.streamSettings = stream;
  }
  const trimmed = sni.trim();
  if (security === "tls") {
    const tls = asRecord(stream.tlsSettings) ?? {};
    tls.serverName = trimmed;
    stream.tlsSettings = tls;
  } else {
    const reality = asRecord(stream.realitySettings) ?? {};
    const existing = Array.isArray(reality.serverNames)
      ? reality.serverNames.filter(
          (name): name is string => typeof name === "string",
        )
      : [];
    if (trimmed) {
      if (existing.length > 0) existing[0] = trimmed;
      else existing.push(trimmed);
    } else if (existing.length > 0) {
      existing.shift();
    }
    reality.serverNames = existing;
    stream.realitySettings = reality;
  }
  return next;
}
