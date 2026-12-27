/**
 * 面板对外地址的纯逻辑：校验、回退与预览。
 *
 * 与后端 `crates/master/src/routes/public_url.rs` 保持同一套规则：
 * 只接受 `http(s)://host[:port]`，trim 首尾空白，不允许路径/查询/片段。
 * 设置页与测试共用这里，避免表单校验和实际生成链接是两套口径。
 */

export const MAX_PUBLIC_BASE_URL_CHARS = 512;

export type PublicBaseKind = "agent" | "subscription";

const SCHEME_HTTP = "http://";
const SCHEME_HTTPS = "https://";

function validPort(port: string): boolean {
  if (!/^\d+$/.test(port)) return false;
  const value = Number(port);
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function validHost(host: string): boolean {
  if (!host) return false;
  if (!/^[\p{L}\p{N}._-]+$/u.test(host)) return false;
  return /[\p{L}\p{N}]/u.test(host);
}

/**
 * 规范化对外地址；空串合法（= 不配置）。非法值返回 `null`。
 * scheme 大小写不敏感，统一输出小写。
 */
export function normalizePublicBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if ([...trimmed].length > MAX_PUBLIC_BASE_URL_CHARS) return null;

  const lower = trimmed.toLowerCase();
  let scheme: string;
  let rest: string;
  if (lower.startsWith(SCHEME_HTTP)) {
    scheme = "http";
    rest = trimmed.slice(SCHEME_HTTP.length);
  } else if (lower.startsWith(SCHEME_HTTPS)) {
    scheme = "https";
    rest = trimmed.slice(SCHEME_HTTPS.length);
  } else {
    return null;
  }

  if (!rest) return null;
  if (/\s/.test(rest) || /[\u0000-\u001f\u007f]/.test(rest)) return null;
  if (/[/?#]/.test(rest)) return null;
  if (rest.includes("@")) return null;

  if (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    if (end < 0) return null;
    const host = rest.slice(1, end);
    if (!host.includes(":") || !/^[0-9a-fA-F:.]+$/.test(host)) return null;
    // 后端用 `Ipv6Addr::parse` 严格校验；这里用 URL 解析保持同一口径。
    try {
      new URL(`http://[${host}]`);
    } catch {
      return null;
    }
    const after = rest.slice(end + 1);
    if (after !== "") {
      if (!after.startsWith(":") || !validPort(after.slice(1))) return null;
    }
  } else {
    if (rest.includes("[") || rest.includes("]")) return null;
    const parts = rest.split(":");
    if (parts.length > 2) return null;
    if (!validHost(parts[0])) return null;
    if (parts.length === 2 && !validPort(parts[1])) return null;
  }

  return `${scheme}://${rest}`;
}

export function isValidPublicBaseUrl(raw: string): boolean {
  return normalizePublicBaseUrl(raw) !== null;
}

/** 从已规范化的对外地址里取出主机名（IPv6 去掉方括号，去掉端口）。 */
function baseHost(base: string): string | null {
  const authority = base.startsWith("http://")
    ? base.slice("http://".length)
    : base.startsWith("https://")
      ? base.slice("https://".length)
      : null;
  if (authority === null) return null;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    return end < 0 ? null : authority.slice(1, end);
  }
  return authority.split(":")[0] || null;
}

/**
 * `http://` 且主机是回环（`localhost` / `127.0.0.1` / `::1`）：与后端
 * `public_url::is_plaintext_loopback` 同一口径。只有本地开发允许明文下载。
 */
export function isPlaintextLoopback(base: string): boolean {
  const normalized = normalizePublicBaseUrl(base);
  if (!normalized || !normalized.startsWith("http://")) return false;
  const host = baseHost(normalized);
  if (host === null) return false;
  const lower = host.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1";
}

/**
 * `http://` 且主机不是回环：与后端 `public_url::is_plaintext_non_loopback`
 * 同一口径（`localhost` / `127.0.0.1` / `::1`）。这类地址拒绝生成安装脚本，
 * 也不能输出会必然失败的 curl 命令。
 */
export function isPlaintextNonLoopback(base: string): boolean {
  const normalized = normalizePublicBaseUrl(base);
  if (!normalized || !normalized.startsWith("http://")) return false;
  return !isPlaintextLoopback(normalized);
}

/**
 * 安装命令里的 curl 传输参数，与后端 `public_url::curl_proto_flags` 同构：
 * 回环 `http://` 允许 `--proto '=http'`（本地开发）；其余一律
 * `--proto '=https' --tlsv1.2`，禁止协议降级。
 */
export function curlProtoFlags(base: string): string {
  return isPlaintextLoopback(base)
    ? "--proto '=http'"
    : "--proto '=https' --tlsv1.2";
}

/** 当前地址能否生成可执行的 Agent 安装命令（HTTPS 或回环 http）。 */
export function agentInstallCommandAvailable(base: string): boolean {
  const normalized = normalizePublicBaseUrl(base);
  if (!normalized) return false;
  return !isPlaintextNonLoopback(normalized);
}

/**
 * 后端返回的 `install_command` 是否真是可执行的 curl 命令。
 *
 * 非回环明文地址时后端会把「无法生成安装命令…」的中英提示塞进同一字段；
 * 前端必须按提示展示，不能把它放进 `<pre>` 当作命令复制。
 *
 * 当前后端生成的命令以 `(umask 077; TMP=$(mktemp) || exit 1; …` 开头（下载到
 * 0600 临时文件后执行并清理）；旧版本仍以 `curl --proto` 开头，两者都算可执行
 * 命令，只有中英提示不是。
 */
export function isRunnableInstallCommand(command: string): boolean {
  const trimmed = command.trim();
  return (
    /^curl\s+--proto\s+/.test(trimmed) ||
    /^\(\s*umask\s+077;\s*TMP=\$\(mktemp\)\s*\|\|\s*exit\s+1;/.test(trimmed)
  );
}

/**
 * 与后端 `public_base` 相同的回退顺序：
 * 订阅设置 → Agent 设置（仅订阅）→ 当前访问地址。
 */
export function resolvePublicBase(
  agentBaseUrl: string | null | undefined,
  subscriptionBaseUrl: string | null | undefined,
  kind: PublicBaseKind,
  fallbackBase: string,
): string {
  const agent = normalizePublicBaseUrl(agentBaseUrl ?? "") ?? "";
  const subscription = normalizePublicBaseUrl(subscriptionBaseUrl ?? "") ?? "";
  const configured =
    kind === "subscription" ? subscription || agent : agent;
  const fallback = normalizePublicBaseUrl(fallbackBase) || fallbackBase.trim();
  const base = configured || fallback;
  return base.replace(/\/+$/, "");
}

/**
 * 预览用的完整安装命令模板。
 *
 * 与后端 `crates/master/src/routes/servers.rs::install_command` 同构：先把
 * 安装脚本下载到 `mktemp` 创建的 0600 临时文件，`&&` 保证 curl 失败时不会继续
 * 执行，`trap` 覆盖正常退出与 Ctrl-C / 断线，最后 `sudo bash` 执行。保留
 * `<token>` 占位符，创建服务器后替换为真实 token。
 *
 * 注意：这里绝不能退回成裸 URL——用户会直接复制去执行，裸 URL 在 shell 里
 * 会把 `?token=...` 当成通配符，安装脚本根本没下载、更不会执行。
 */
export function agentInstallPreview(base: string): string {
  const normalized = normalizePublicBaseUrl(base) ?? base.trim();
  const trimmed = normalized.replace(/\/+$/, "");
  const protoFlags = curlProtoFlags(trimmed);
  return `(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl ${protoFlags} -fsSL "${trimmed}/api/agent/install.sh?token=<token>" -o "$TMP" && sudo bash "$TMP")`;
}

/** 预览用的示例订阅链接。 */
export function subscriptionPreview(
  base: string,
  shortCode = "abc123",
): string {
  return `${base.replace(/\/+$/, "")}/api/v1/sub/${shortCode}`;
}

/**
 * 地址为空或非法时，示例链接使用的占位域名。
 *
 * 设置页不再用「当前访问地址」（通常是 127.0.0.1）兜底：面板可能部署在
 * 内网或反代后面，拿本地地址当示例只会误导用户。
 */
export const EXAMPLE_PLACEHOLDER_BASE = "https://your-domain.com";

export type ExampleUrls = {
  /** 安装命令示例：只取决于 Agent 纳管地址。 */
  installCommand: string;
  /** 订阅链接示例：订阅地址优先，留空时回退 Agent 纳管地址。 */
  subscriptionLink: string;
};

/** 示例用的基础地址：空值返回 `empty`，非法值返回 `invalid`，尾斜杠先去掉。 */
function exampleBase(
  raw: string | null | undefined,
):
  | { state: "empty" }
  | { state: "invalid" }
  | { state: "valid"; base: string } {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (trimmed === "") return { state: "empty" };
  const normalized = normalizePublicBaseUrl(trimmed);
  if (!normalized) return { state: "invalid" };
  return { state: "valid", base: normalized };
}

/**
 * 设置页「对外地址」的两个示例链接。
 *
 * 跟随输入框的实时值（不要求已保存），规则与后端回退顺序一致：
 * - 安装命令：Agent 纳管地址；空或非法时用占位域名。
 * - 订阅链接：订阅地址；订阅留空时回退有效 Agent 地址；否则用占位域名。
 * 非法地址直接跳过，绝不在半截输入上拼 `/api/...`。
 */
export function exampleUrls(
  agentBaseUrl: string | null | undefined,
  subscriptionBaseUrl: string | null | undefined,
): ExampleUrls {
  const agent = exampleBase(agentBaseUrl);
  const subscription = exampleBase(subscriptionBaseUrl);
  const agentBase = agent.state === "valid" ? agent.base : null;
  const subscriptionBase =
    subscription.state === "valid"
      ? subscription.base
      : subscription.state === "empty"
        ? agentBase
        : null;

  return {
    installCommand: agentInstallPreview(agentBase ?? EXAMPLE_PLACEHOLDER_BASE),
    subscriptionLink: subscriptionPreview(
      subscriptionBase ?? EXAMPLE_PLACEHOLDER_BASE,
    ),
  };
}
