//! Agent 一键安装：脚本 + 二进制分发。
//!
//! 面板给出的安装命令是
//! `(umask 077; TMP=$(mktemp) || exit 1; curl --proto '=https' --tlsv1.2 -fsSL
//! .../api/agent/install.sh?token=... -o "$TMP" && sudo bash "$TMP")`，
//! 这个模块负责让它真的能跑：校验 token、按架构给下载地址、生成配置与 systemd 单元。
//!
//! 生成的脚本只从 [`install_binary`]（`/api/agent/install/{target}`）下载：
//! 主控先验证 `PIERWAVE_AGENT_DIST` 里的签名清单，再校验二进制 sha256，
//! 两者都通过才返回字节。既有的 `/api/agent/download/{file}` 只为旧脚本
//! 保留，同样必须验签 + 校验哈希，绝不返回未验证的字节。

use std::net::SocketAddr;
use std::path::PathBuf;

use axum::body::Body;
use axum::extract::{ConnectInfo, Extension, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderName, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;

use pierwave_domain::release;
use pierwave_domain::repo;

use crate::error::{AppError, AppResult};
use crate::state::{AgentInstallConfig, AgentReleaseConfig, AppState};

#[derive(Deserialize)]
pub struct InstallQuery {
    pub token: Option<String>,
}

/// 认证失败按 IP 计数用的键。
///
/// 信任边界与 API Token / Agent Hello 完全一致（[`crate::routes::auth::client_ip_with_peer`]）：
/// 非可信反代直连无视 XFF，只有可信反代（默认回环）转发的头才采信；拿不到地址时返回
/// `None`，不拿占位符当键。
///
/// 与 API Token 共用 `AppState::ip_throttle` 同一张表：安装脚本、发布中转、
/// REST、`/mcp`、Agent Hello 都是同一类「猜凭据」入口。各建一张表会让攻击者
/// 每个入口都重新获得满额度；成功一次清零也与现有语义保持一致。
fn throttle_key(
    headers: &HeaderMap,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
) -> Option<crate::throttle::ThrottleKey> {
    crate::routes::auth::client_ip_with_peer(
        headers,
        peer.map(|Extension(ConnectInfo(addr))| addr.ip()),
    )
    .map(|addr| addr.throttle_key())
}

/// 失败时统一的「是否已被锁」判断 + 计数。
///
/// 返回 `Some(retry_after)` 表示该 IP 在本次尝试之前就已经被锁：调用方回
/// 429，不再累加（否则锁期会被无限延长）；`None` 表示本次失败已计入。
fn record_auth_failure(
    state: &AppState,
    ip_key: Option<crate::throttle::ThrottleKey>,
    existing_lock: Option<u64>,
) -> Option<u64> {
    if let Some(retry_after) = existing_lock {
        return Some(retry_after);
    }
    if let Some(key) = ip_key {
        state.ip_throttle.record_failure(key);
    }
    None
}

/// 成功认证：清零该 IP 的失败计数。
fn clear_auth_failures(state: &AppState, ip_key: Option<crate::throttle::ThrottleKey>) {
    if let Some(key) = ip_key {
        state.ip_throttle.clear(key);
    }
}

/// 未配置 `agent_base_url` / `subscription_base_url` 时的回退：从反向代理头或
/// Host 推出对外 base url。对外链接请统一走 [`super::public_url`]，不要直接调用这里。
pub fn external_base(headers: &HeaderMap) -> String {
    let scheme = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|v| *v == "http" || *v == "https")
        .unwrap_or("http");
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("127.0.0.1:8787");
    format!("{scheme}://{host}")
}

pub async fn script(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    Query(query): Query<InstallQuery>,
) -> AppResult<Response> {
    let ip_key = throttle_key(&headers, peer);
    let existing_lock = ip_key
        .as_ref()
        .and_then(|key| state.ip_throttle.check(*key).err());

    let token = query
        .token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| AppError::coded("install.token_required", None, "缺少 token 参数"))?;

    if repo::servers::find_by_token(&state.db.pool, token)
        .await?
        .is_none()
    {
        if let Some(retry_after) = record_auth_failure(&state, ip_key, existing_lock) {
            tracing::warn!(retry_after, "安装脚本 token 认证失败次数过多，按 IP 拒绝");
            return Err(AppError::TooManyAttempts(retry_after));
        }
        return Err(AppError::not_found(
            "install.token_not_found",
            None,
            "资源不存在",
        ));
    }
    // 合法 token 不被同一 NAT 里别人的失败连坐；成功一次即清零该 IP 的计数。
    clear_auth_failures(&state, ip_key);

    // Host 是客户端可控输入：先按对外地址规则校验，非法值直接 400，不生成脚本。
    let base = super::public_url::resolve_checked(
        &state,
        &headers,
        super::public_url::PublicBaseKind::Agent,
    )
    .await?;
    // 安装命令最终会被 root 执行：非回环的 http:// base 意味着
    // root 会通过明文下载并执行远端内容。这里直接拒绝生成脚本，宁可让管理员
    // 去配置 HTTPS，也不产出可被 MITM 替换的安装命令。
    if super::public_url::is_plaintext_non_loopback(&base) {
        tracing::warn!(base = %base, "拒绝对非回环明文地址生成 Agent 安装脚本");
        return Err(AppError::coded(
            "install.https_required",
            Some(json!({ "base": base })),
            format!(
                "安装脚本必须通过 HTTPS 提供（回环地址除外），当前地址是 {base}。\
                 请把「Agent 纳管地址」配置为 https://，或让反向代理透传 X-Forwarded-Proto: https。\
                 / The install script must be served over HTTPS (loopback excepted); \
                 current base is {base}. Configure an https:// agent base URL, or have the \
                 reverse proxy forward X-Forwarded-Proto: https."
            ),
        ));
    }
    let body = render_script(&base, token);
    Ok((
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/x-shellscript; charset=utf-8")],
        body,
    )
        .into_response())
}

/// POSIX shell 单引号转义：`it's` -> `'it'\''s'`。
///
/// 安装脚本里的每个插值都必须经过这里：`Host` 头是客户端可控的，即使上层
/// 已经校验，也不允许在模板里直接拼裸字符串（防御纵深）。
fn shell_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for character in value.chars() {
        if character == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(character);
        }
    }
    quoted.push('\'');
    quoted
}

fn render_script(base: &str, token: &str) -> String {
    let base = base.trim_end_matches('/');
    let token = shell_quote(token);
    let master_url = shell_quote(base);
    // 安装专用端点：主控先验签 + 校验 sha256，验不过不会返回任何字节。
    let install_base = shell_quote(&format!("{base}/api/agent/install"));
    // 传输参数由 base 决定：https 强制 TLS 1.2 且禁止协议降级；只有回环 http
    // 才允许明文（本地开发）。这是可信常量，不是插值输入。
    let curl_flags = super::public_url::curl_proto_flags(base);
    format!(
        r#"#!/bin/sh
# pierwave-agent 一键安装 / 升级 / 卸载（由主控生成，token 只对一台服务器有效）
set -eu

TOKEN={token}
MASTER_URL={master_url}
INSTALL_BASE={install_base}

ACTION=install
if [ "$#" -gt 0 ]; then
  ACTION="$1"
fi

case "$ACTION" in
  install|upgrade|uninstall) ;;
  -h|--help)
    echo "用法 / Usage: 先安全下载脚本到 0600 临时文件，再运行 sudo bash <已下载脚本> [install|upgrade|uninstall]"
    echo "Download this script to a 0600 temp file first, then run: sudo bash <downloaded-script> [install|upgrade|uninstall]"
    exit 0
    ;;
  *)
    echo "未知子命令：${{ACTION}}（支持 install / upgrade / uninstall）" >&2
    echo "Unknown subcommand: $ACTION (supported: install, upgrade, uninstall)" >&2
    exit 1
    ;;
esac

if [ "$(id -u)" != "0" ]; then
  echo "请用 root 运行已下载的脚本：sudo bash <已下载脚本>" >&2
  echo "Run the downloaded script as root: sudo bash <downloaded-script>" >&2
  exit 1
fi

# 若主控响应带 X-Checksum-Sha256 头，安装前在本地再校验一次（无该头时保持
# 兼容，依赖传输层与主控验签）。sha256 不匹配直接拒绝，绝不覆盖现有二进制。
verify_download_checksum() {{
  CHECKSUM="$(sed -n 's/^[Xx]-[Cc]hecksum-[Ss]ha256:[[:space:]]*//p' "$1" | tr -d '\r' | sed 's/[[:space:]]*$//' | tail -n 1)"
  if [ -z "$CHECKSUM" ]; then
    return 0
  fi
  CHECKSUM="$(printf '%s' "$CHECKSUM" | tr 'A-F' 'a-f')"
  ACTUAL=""
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "$2" | awk '{{print $1}}')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "$2" | awk '{{print $1}}')"
  elif command -v openssl >/dev/null 2>&1; then
    ACTUAL="$(openssl dgst -sha256 "$2" | awk '{{print $NF}}')"
  fi
  if [ -z "$ACTUAL" ]; then
    echo "响应带 X-Checksum-Sha256，但本机找不到 sha256sum / shasum / openssl，无法校验，拒绝安装。" >&2
    echo "The response includes X-Checksum-Sha256, but no sha256sum / shasum / openssl is available to verify it; refusing to install." >&2
    return 1
  fi
  ACTUAL="$(printf '%s' "$ACTUAL" | tr 'A-F' 'a-f')"
  if [ "$ACTUAL" != "$CHECKSUM" ]; then
    echo "sha256 校验失败：期望 ${{CHECKSUM}}，实际 ${{ACTUAL}}，拒绝安装。" >&2
    echo "sha256 mismatch: expected $CHECKSUM, got $ACTUAL; refusing to install." >&2
    return 1
  fi
  echo "==> sha256 校验通过（X-Checksum-Sha256）"
  return 0
}}

# 覆盖二进制前已把旧版本备份到 /usr/local/bin/pierwave-agent.bak；新版本
# 重启 / is-active 失败时恢复旧版本并重启。fresh install 没有旧版本时只报错。
rollback_agent_binary() {{
  if [ "${{AGENT_BACKUP_READY:-0}}" != "1" ] || [ ! -f /usr/local/bin/pierwave-agent.bak ]; then
    echo "没有可回滚的旧版 pierwave-agent 二进制；未执行回滚。" >&2
    echo "No previous pierwave-agent binary is available for rollback." >&2
    return 1
  fi
  echo "==> 尝试回滚到升级前的 pierwave-agent（旧版本）" >&2
  echo "==> Rolling back to the previous pierwave-agent binary" >&2
  if ! install -m 0755 /usr/local/bin/pierwave-agent.bak /usr/local/bin/pierwave-agent; then
    echo "回滚失败：无法恢复旧二进制。" >&2
    echo "Rollback failed: could not restore the previous binary." >&2
    return 1
  fi
  if ! systemctl restart pierwave-agent; then
    echo "回滚后的旧版本重启失败，请人工检查 systemctl status pierwave-agent。" >&2
    echo "The rolled-back service failed to restart; check systemctl status pierwave-agent manually." >&2
    return 1
  fi
  if ! systemctl is-active --quiet pierwave-agent; then
    echo "回滚后的旧版本不是 active，请人工检查 systemctl status pierwave-agent。" >&2
    echo "The rolled-back service is not active; check systemctl status pierwave-agent manually." >&2
    return 1
  fi
  echo "==> 已回滚并重启旧版 pierwave-agent" >&2
  echo "==> Rolled back and restarted the previous pierwave-agent" >&2
  return 0
}}

CONFIG=/etc/pierwave-agent/config.toml
UPGRADE_CURL_FLAGS=""
if [ "$ACTION" = "upgrade" ] || [ "$ACTION" = "uninstall" ]; then
  if [ ! -r "$CONFIG" ]; then
    echo "找不到 ${{CONFIG}}：请在已安装 Agent 的主机运行，或用面板的安装命令重新安装。" >&2
    echo "Config not found: run this on a host with the Agent installed, or reinstall from the panel." >&2
    exit 1
  fi
  # 升级 / 卸载以本机配置为准，不依赖面板命令里写死的地址；
  # 面板静态命令只负责用同一份配置里的 token 取到脚本。
  CONFIG_TOKEN=$(sed -n 's/^token[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' "$CONFIG" | head -1)
  CONFIG_MASTER=$(sed -n 's/^master_url[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' "$CONFIG" | head -1)
  if [ -z "$CONFIG_TOKEN" ] || [ -z "$CONFIG_MASTER" ]; then
    echo "无法从 $CONFIG 读取 token 或 master_url，拒绝继续。" >&2
    echo "Could not read token or master_url from $CONFIG; refusing to continue." >&2
    exit 1
  fi
  TOKEN="$CONFIG_TOKEN"
  MASTER_URL="$CONFIG_MASTER"
  MASTER_URL=$(printf '%s' "$MASTER_URL" | sed 's#/*$##')
  INSTALL_BASE="$MASTER_URL/api/agent/install"
  # 升级下载只允许 https://；仅回环地址（127.0.0.1 / localhost / [::1]）
  # 允许明文 http。非回环 http 直接失败且不发起下载（卸载不下载，不受限）。
  if [ "$ACTION" = "upgrade" ]; then
    case "$MASTER_URL" in
      https://*) UPGRADE_CURL_FLAGS="--proto =https --tlsv1.2" ;;
      http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost|http://localhost:*|http://localhost/*|http://\[::1\]|http://\[::1\]:*|http://\[::1\]/*)
        UPGRADE_CURL_FLAGS="--proto =http" ;;
      http://*)
        echo "升级只允许 https:// 地址（回环 http://127.0.0.1 / localhost / [::1] 除外）；当前 master_url 是 ${{MASTER_URL}}，已中止且未下载任何内容。" >&2
        echo "Upgrade only allows https:// URLs (plaintext http is accepted for loopback 127.0.0.1 / localhost / [::1] only); current master_url is $MASTER_URL; aborted without downloading anything." >&2
        exit 1
        ;;
      *)
        echo "不支持的 master_url：${{MASTER_URL}}；升级必须使用 https://（回环 http 除外）。" >&2
        echo "Unsupported master_url: $MASTER_URL; upgrades must use https:// (loopback http excepted)." >&2
        exit 1
        ;;
    esac
  fi
fi

TARGET=""
if [ "$ACTION" != "uninstall" ]; then
  case "$(uname -m)" in
    x86_64|amd64)  TARGET='x86_64-unknown-linux-musl' ;;
    aarch64|arm64) TARGET='aarch64-unknown-linux-musl' ;;
    *) echo "不支持的架构：$(uname -m)" >&2; exit 1 ;;
  esac
  # Xray 由外部安装；Agent 默认执行 xray run -test -config 与 systemctl restart xray。
  if ! command -v xray >/dev/null 2>&1 && [ ! -x /usr/local/bin/xray ]; then
    echo "警告：PATH 中没有 xray。Agent 需要 Xray-core 与默认名为 xray 的服务（systemctl restart xray）。" >&2
    echo "Warning: xray not found in PATH. The Agent expects Xray-core and a running xray service (default: systemctl restart xray)." >&2
    echo "geoip.dat / geosite.dat 已不需要：PierWave 生成的配置使用显式 CIDR。" >&2
    echo "geoip.dat / geosite.dat are not required: PierWave generates explicit CIDR rules." >&2
  fi
  XRAY_SERVICE_STATE="unknown"
  if command -v systemctl >/dev/null 2>&1; then
    XRAY_SERVICE_STATE="$(systemctl is-active xray 2>/dev/null || true)"
    [ -n "$XRAY_SERVICE_STATE" ] || XRAY_SERVICE_STATE="unknown"
  fi
  if [ "$XRAY_SERVICE_STATE" != "active" ]; then
    echo "警告：xray 服务未运行（systemctl is-active xray：${{XRAY_SERVICE_STATE}}）。Agent 首次下发配置时会执行 systemctl restart xray，请先自行安装并启用名为 xray 的服务；本脚本不会创建或修改 xray 的 systemd 单元。" >&2
    echo "Warning: the xray service is not active (systemctl is-active xray: $XRAY_SERVICE_STATE). The Agent runs 'systemctl restart xray' on the first push; install and enable a service named xray yourself. This script never creates or edits xray systemd units." >&2
  fi
fi

case "$ACTION" in
  install)
    echo "==> 下载并校验 pierwave-agent ($TARGET)"
    # 主控返回前已完成 Ed25519 验签与 SHA256 校验；验签/哈希失败会直接报错，
    # 不会降级成明文下载。二进制先落临时文件，校验成功后才安装到 PATH。
    TMP_BIN="$(mktemp)"
    TMP_ERR="$(mktemp)"
    TMP_HEADERS="$(mktemp)"
    trap 'rm -f "$TMP_BIN" "$TMP_ERR" "$TMP_HEADERS"' EXIT
    CURL_RC=0
    # 不加 -f：失败时响应体（主控 JSON 错误）仍会写入 TMP_BIN，便于显示
    # HTTP 状态与 install.dist_unavailable 等错误码，而不是只剩 curl 的退出码。
    HTTP_CODE="$(curl {curl_flags} -sS --retry 3 --connect-timeout 15 \
      -H "Authorization: Bearer $TOKEN" \
      "$INSTALL_BASE/$TARGET" \
      -D "$TMP_HEADERS" -o "$TMP_BIN" -w '%{{http_code}}' 2>"$TMP_ERR")" || CURL_RC=$?
    case "$CURL_RC:$HTTP_CODE" in
      0:2??) ;;
      *)
        echo "Agent 安装包下载或验签失败（HTTP ${{HTTP_CODE}}，curl 退出码 ${{CURL_RC}}）；主控必须提供签名资产（二进制 + SHA256SUMS-<target> + .sig），不会回退到明文下载。" >&2
        echo "Agent download/signature verification failed (HTTP $HTTP_CODE, curl exit $CURL_RC); the master must serve signed assets, and there is no plaintext fallback." >&2
        if [ -s "$TMP_ERR" ]; then
          echo "curl error:" >&2
          head -c 2048 "$TMP_ERR" >&2
          echo >&2
        fi
        if [ -s "$TMP_BIN" ]; then
          echo "主控响应 / Master response body:" >&2
          head -c 4096 "$TMP_BIN" >&2
          echo >&2
        fi
        exit 1
        ;;
    esac

    if [ ! -s "$TMP_BIN" ]; then
      echo "下载的 Agent 二进制为空，安装中止" >&2
      echo "Downloaded Agent binary is empty; install aborted." >&2
      exit 1
    fi
    if ! verify_download_checksum "$TMP_HEADERS" "$TMP_BIN"; then
      exit 1
    fi

    install -d -m 0755 /usr/local/bin
    AGENT_BACKUP_READY=0
    if [ -f /usr/local/bin/pierwave-agent ]; then
      if ! install -m 0755 /usr/local/bin/pierwave-agent /usr/local/bin/pierwave-agent.bak; then
        echo "无法备份现有 pierwave-agent 二进制，安装中止（未覆盖旧版本）。" >&2
        echo "Could not back up the existing pierwave-agent binary; install aborted before replacing it." >&2
        exit 1
      fi
      AGENT_BACKUP_READY=1
    fi
    install -m 0755 "$TMP_BIN" /usr/local/bin/pierwave-agent
    rm -f "$TMP_BIN" "$TMP_ERR" "$TMP_HEADERS"
    trap - EXIT

    echo "==> 写入配置"
    install -d -m 0755 /etc/pierwave-agent
    cat > /etc/pierwave-agent/config.toml <<CONF
mode = "remote"
master_url = "$MASTER_URL"
token = "$TOKEN"
connection_mode = "websocket"
xray_mode = "external"
CONF
    chmod 0600 /etc/pierwave-agent/config.toml

    echo "==> 安装 systemd 单元"
    cat > /etc/systemd/system/pierwave-agent.service <<'UNIT'
# Xray is external: install Xray-core and keep a service named xray running
# (Agent defaults: xray run -test -config / systemctl restart xray).
# geoip.dat / geosite.dat are not required (explicit CIDR rules are generated).
[Unit]
Description=pierwave Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/pierwave-agent -c /etc/pierwave-agent/config.toml
Restart=always
RestartSec=5
# native TCP 转发 / 隧道 / UDP 需要较多 fd（默认全局连接上限 8192）；
# 65535 给监听、UDP 会话与进程自身留出余量。
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
UNIT

    systemctl daemon-reload
    systemctl enable --now pierwave-agent
    # enable --now 对已在运行的实例是 no-op：重跑 install 必须显式重启，
    # 否则旧进程仍在跑旧二进制，新配置也不会生效。
    echo "==> 重启 pierwave-agent（已在运行的实例也会被重启以加载新二进制与配置）"
    echo "==> Restarting pierwave-agent (a running instance is restarted to load the new binary and config)"
    if ! systemctl restart pierwave-agent; then
      echo "无法重启 pierwave-agent，安装未完成；请检查 journalctl -u pierwave-agent。" >&2
      echo "Could not restart pierwave-agent; install is incomplete. Check journalctl -u pierwave-agent." >&2
      if rollback_agent_binary; then
        echo "已自动回滚到安装前的旧版本。" >&2
        echo "Automatically rolled back to the previous version." >&2
      else
        echo "自动回滚未成功，请人工检查。" >&2
        echo "Automatic rollback did not succeed; please check manually." >&2
      fi
      exit 1
    fi
    if ! systemctl is-active --quiet pierwave-agent; then
      echo "pierwave-agent 重启后不是 active，安装未完成；请检查 journalctl -u pierwave-agent。" >&2
      echo "pierwave-agent is not active after the restart; install is incomplete. Check journalctl -u pierwave-agent." >&2
      if rollback_agent_binary; then
        echo "已自动回滚到安装前的旧版本。" >&2
        echo "Automatically rolled back to the previous version." >&2
      else
        echo "自动回滚未成功，请人工检查。" >&2
        echo "Automatic rollback did not succeed; please check manually." >&2
      fi
      exit 1
    fi
    echo "==> 完成，查看状态：systemctl status pierwave-agent"
    ;;
  upgrade)
    echo "==> 升级 pierwave-agent ($TARGET)"
    TMP_BIN="$(mktemp)"
    TMP_ERR="$(mktemp)"
    TMP_HEADERS="$(mktemp)"
    trap 'rm -f "$TMP_BIN" "$TMP_ERR" "$TMP_HEADERS"' EXIT
    CURL_RC=0
    HTTP_CODE="$(curl $UPGRADE_CURL_FLAGS -sS --retry 3 --connect-timeout 15 \
      -H "Authorization: Bearer $TOKEN" \
      "$INSTALL_BASE/$TARGET" \
      -D "$TMP_HEADERS" -o "$TMP_BIN" -w '%{{http_code}}' 2>"$TMP_ERR")" || CURL_RC=$?
    case "$CURL_RC:$HTTP_CODE" in
      0:2??) ;;
      *)
        echo "Agent 升级包下载或验签失败（HTTP ${{HTTP_CODE}}，curl 退出码 ${{CURL_RC}}）；未替换现有二进制。" >&2
        echo "Agent upgrade download/signature verification failed (HTTP $HTTP_CODE, curl exit $CURL_RC); the existing binary was not replaced." >&2
        if [ -s "$TMP_ERR" ]; then
          echo "curl error:" >&2
          head -c 2048 "$TMP_ERR" >&2
          echo >&2
        fi
        if [ -s "$TMP_BIN" ]; then
          echo "主控响应 / Master response body:" >&2
          head -c 4096 "$TMP_BIN" >&2
          echo >&2
        fi
        exit 1
        ;;
    esac
    if [ ! -s "$TMP_BIN" ]; then
      echo "下载的 Agent 二进制为空，升级中止。" >&2
      echo "Downloaded Agent binary is empty; upgrade aborted." >&2
      exit 1
    fi
    if ! verify_download_checksum "$TMP_HEADERS" "$TMP_BIN"; then
      exit 1
    fi
    install -d -m 0755 /usr/local/bin
    AGENT_BACKUP_READY=0
    if [ -f /usr/local/bin/pierwave-agent ]; then
      if ! install -m 0755 /usr/local/bin/pierwave-agent /usr/local/bin/pierwave-agent.bak; then
        echo "无法备份现有 pierwave-agent 二进制，升级中止（未覆盖旧版本）。" >&2
        echo "Could not back up the existing pierwave-agent binary; upgrade aborted before replacing it." >&2
        exit 1
      fi
      AGENT_BACKUP_READY=1
    fi
    install -m 0755 "$TMP_BIN" /usr/local/bin/pierwave-agent
    rm -f "$TMP_BIN" "$TMP_ERR" "$TMP_HEADERS"
    trap - EXIT
    if ! systemctl restart pierwave-agent; then
      echo "无法重启 pierwave-agent，升级未完成；请检查 journalctl -u pierwave-agent。" >&2
      echo "Could not restart pierwave-agent; upgrade is incomplete. Check journalctl -u pierwave-agent." >&2
      if rollback_agent_binary; then
        echo "已自动回滚到升级前的旧版本。" >&2
        echo "Automatically rolled back to the previous version." >&2
      else
        echo "自动回滚未成功，请人工检查。" >&2
        echo "Automatic rollback did not succeed; please check manually." >&2
      fi
      exit 1
    fi
    if ! systemctl is-active --quiet pierwave-agent; then
      echo "pierwave-agent 升级后不是 active，升级未完成；请检查 journalctl -u pierwave-agent。" >&2
      echo "pierwave-agent is not active after the upgrade; upgrade is incomplete. Check journalctl -u pierwave-agent." >&2
      if rollback_agent_binary; then
        echo "已自动回滚到升级前的旧版本。" >&2
        echo "Automatically rolled back to the previous version." >&2
      else
        echo "自动回滚未成功，请人工检查。" >&2
        echo "Automatic rollback did not succeed; please check manually." >&2
      fi
      exit 1
    fi
    echo "==> 升级完成，查看状态：systemctl status pierwave-agent"
    ;;
  uninstall)
    echo "==> 卸载 pierwave-agent"
    systemctl disable --now pierwave-agent >/dev/null 2>&1 || true
    rm -f /etc/systemd/system/pierwave-agent.service
    systemctl daemon-reload
    rm -f /usr/local/bin/pierwave-agent /usr/local/bin/pierwave-agent.bak
    rm -f "$CONFIG"
    rmdir /etc/pierwave-agent 2>/dev/null || true
    echo "==> 已卸载 pierwave-agent（Xray 与 /var/lib/pierwave-agent 保留）"
    echo "==> Removed pierwave-agent (Xray and /var/lib/pierwave-agent are kept)"
    ;;
esac
"#
    )
}

/// 从 `PIERWAVE_AGENT_DIST` 目录下发预编译的 agent 二进制（旧脚本兼容路径）。
///
/// 旧安装脚本仍可能依赖这个路径，所以不能直接删除；但它也绝不能成为绕过
/// 验签的旁路：文件名必须是受支持的 `pierwave-agent-<target>`，并复用
/// [`verified_install_asset`] 的「清单验签 → 校验二进制 sha256」流程。
pub async fn download(
    State(state): State<AppState>,
    Path(file): Path<String>,
) -> AppResult<Response> {
    if file.contains('/') || file.contains("..") {
        return Err(AppError::coded(
            "install.filename_invalid",
            None,
            "非法的文件名",
        ));
    }
    let Some(target) = file.strip_prefix("pierwave-agent-") else {
        return Err(AppError::not_found(
            "install.file_not_found",
            None,
            "资源不存在",
        ));
    };
    // install_asset_names 同时做 target 白名单（只认两个受支持的架构）。
    if install_asset_names(target).is_none() {
        return Err(AppError::not_found(
            "install.file_not_found",
            None,
            "资源不存在",
        ));
    }
    let verified = verified_install_asset(&state.agent_install, target).await?;
    let mut response = Response::new(Body::from(verified.bytes));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(value) = axum::http::HeaderValue::from_str(&verified.sha256) {
        response
            .headers_mut()
            .insert(HeaderName::from_static("x-checksum-sha256"), value);
    }
    Ok(response)
}

/// 安装分发的文件名三元组：`(二进制, SHA256SUMS, 签名)`。
///
/// `target` 会被直接拼进文件名，**必须**走白名单；调用方拿到 `None` 一律 404。
fn install_asset_names(target: &str) -> Option<(String, String, String)> {
    RELEASE_TARGETS.contains(&target).then(|| {
        (
            format!("pierwave-agent-{target}"),
            format!("SHA256SUMS-{target}"),
            format!("SHA256SUMS-{target}.sig"),
        )
    })
}

/// 未通过状态注入时再读一次进程环境；与既有 `/api/agent/download` 的语义一致。
fn dist_dir_from_env() -> Option<PathBuf> {
    std::env::var("PIERWAVE_AGENT_DIST")
        .ok()
        .map(|value| PathBuf::from(value.trim()))
        .filter(|dir| !dir.as_os_str().is_empty())
}

/// 已验签 + 校验和通过的安装包。
struct VerifiedInstallAsset {
    bytes: Vec<u8>,
    sha256: String,
}

fn missing_signed_asset(file: &str) -> AppError {
    AppError::bad_gateway(
        "install.signature_missing",
        Some(json!({ "file": file })),
        format!(
            "主控缺少签名资产 {file}，拒绝下发 Agent 安装包。\
             请把二进制、SHA256SUMS-<target> 与 SHA256SUMS-<target>.sig 放进 PIERWAVE_AGENT_DIST；\
             验签不可用时不会降级为只校验和。\
             / The master is missing signed asset {file} and refuses to serve the agent installer. \
             Put the binary, SHA256SUMS-<target> and SHA256SUMS-<target>.sig into \
             PIERWAVE_AGENT_DIST. Verification never downgrades to checksum-only."
        ),
    )
}

/// 读取安装包并完成「清单验签 → 取期望哈希 → 校验二进制哈希」。
///
/// 只有全部通过才返回字节；任何一步失败都返回错误，**绝不**返回未校验内容。
async fn verified_install_asset(
    config: &AgentInstallConfig,
    target: &str,
) -> AppResult<VerifiedInstallAsset> {
    let Some((asset, sums_file, sig_file)) = install_asset_names(target) else {
        return Err(AppError::not_found(
            "install.target_not_found",
            Some(json!({ "target": target })),
            format!("不支持的安装目标 {target} / Unsupported install target {target}"),
        ));
    };
    let dist_dir = config.dist_dir.clone().or_else(dist_dir_from_env);
    let Some(dir) = dist_dir.as_deref() else {
        return Err(AppError::bad_gateway(
            "install.dist_unavailable",
            None,
            "主控未配置 PIERWAVE_AGENT_DIST，无法提供经过验签的 Agent 安装包；\
             不会回退到明文下载。\
             / PIERWAVE_AGENT_DIST is not configured, so no signed agent installer can be served; \
             there is no plaintext fallback."
                .to_string(),
        ));
    };

    let sums = tokio::fs::read_to_string(dir.join(&sums_file))
        .await
        .map_err(|_| missing_signed_asset(&sums_file))?;
    let signature = tokio::fs::read_to_string(dir.join(&sig_file))
        .await
        .map_err(|_| missing_signed_asset(&sig_file))?;

    // 清单本身不可信时，连二进制都不读。公钥默认是编译期内置值。
    if let Err(error) = release::verify_manifest(&sums, &signature, &config.public_key) {
        tracing::warn!(%error, %target, "Agent 安装包清单验签失败");
        return Err(AppError::forbidden(
            "install.signature_invalid",
            Some(json!({ "target": target })),
            format!(
                "Agent 安装包清单验签失败（目标 {target}），拒绝下发；\
                 不会回退到只校验和或明文下载。\
                 / Signature verification failed for the agent manifest ({target}); \
                 refusing to serve it. There is no checksum-only or plaintext fallback."
            ),
        ));
    }

    let manifest = release::parse_manifest(&sums);
    // 兼容 `sha256sum ./*` 生成的 `./name` 行；发布清单两种写法都可能出现。
    let dotted = format!("./{asset}");
    let manifest_name = if manifest.contains_key(&asset) {
        asset.clone()
    } else if manifest.contains_key(&dotted) {
        dotted
    } else {
        return Err(AppError::forbidden(
            "install.checksum_missing",
            Some(json!({ "asset": asset })),
            format!(
                "签名清单里没有 {asset}，拒绝下发 Agent 安装包。\
                 / The signed manifest does not list {asset}; refusing to serve the installer."
            ),
        ));
    };
    let Some(expected) = manifest.get(&manifest_name).cloned() else {
        return Err(AppError::forbidden(
            "install.checksum_missing",
            Some(json!({ "asset": asset })),
            format!(
                "签名清单里没有 {asset}，拒绝下发 Agent 安装包。\
                 / The signed manifest does not list {asset}; refusing to serve the installer."
            ),
        ));
    };

    let binary_path = dir.join(&asset);
    let metadata = tokio::fs::metadata(&binary_path).await.map_err(|_| {
        AppError::bad_gateway(
            "install.binary_missing",
            Some(json!({ "file": asset })),
            format!(
                "主控缺少 Agent 二进制 {asset}，拒绝下发。\
                 / The agent binary {asset} is missing from the master's distribution directory."
            ),
        )
    })?;
    if crate::outbound::exceeded(metadata.len()) {
        return Err(AppError::bad_gateway(
            "install.binary_too_large",
            Some(json!({ "max_mib": crate::outbound::MAX_OUTBOUND_BODY_MIB })),
            crate::outbound::too_large("Agent 安装包"),
        ));
    }
    let bytes = tokio::fs::read(&binary_path).await.map_err(|_| {
        AppError::bad_gateway(
            "install.binary_missing",
            Some(json!({ "file": asset })),
            format!(
                "主控缺少 Agent 二进制 {asset}，拒绝下发。\
                 / The agent binary {asset} is missing from the master's distribution directory."
            ),
        )
    })?;

    if let Err(error) = release::verify_asset(&sums, &manifest_name, &bytes) {
        tracing::warn!(%error, %target, "Agent 安装包 sha256 校验失败");
        return Err(AppError::forbidden(
            "install.checksum_mismatch",
            Some(json!({ "asset": asset })),
            format!(
                "Agent 安装包 sha256 与签名清单不匹配（{asset}），拒绝下发；\
                 不会回退到明文下载。\
                 / The agent binary sha256 does not match the signed manifest ({asset}); \
                 refusing to serve it. There is no plaintext fallback."
            ),
        ));
    }

    Ok(VerifiedInstallAsset {
        bytes,
        sha256: expected,
    })
}

/// `GET /api/agent/install`（缺 target）：固定 404，避免落到 SPA 的 index.html。
pub async fn install_target_missing() -> AppResult<Response> {
    Err(AppError::not_found(
        "install.target_not_found",
        Some(json!({ "target": "" })),
        "安装目标不存在 / Install target not found",
    ))
}

/// `GET /api/agent/install/{target}`：安装专用、验签后下发的 Agent 二进制。
///
/// 与安装脚本 / 发布中转共用 server token 鉴权，避免被当成公开 CDN。
pub async fn install_binary(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    Path(rest): Path<String>,
    Query(query): Query<InstallQuery>,
) -> AppResult<Response> {
    // 必须恰好是一段 target；多段（目录穿越 / 多余路径）统一 404，不能落到 SPA。
    let mut segments = rest.split('/');
    let (Some(target), None) = (segments.next(), segments.next()) else {
        return Err(AppError::not_found(
            "install.target_not_found",
            Some(json!({ "target": rest })),
            format!("安装目标不存在 {rest} / Install target not found: {rest}"),
        ));
    };
    if target.is_empty() {
        return Err(AppError::not_found(
            "install.target_not_found",
            Some(json!({ "target": rest })),
            format!("安装目标不存在 {rest} / Install target not found: {rest}"),
        ));
    }

    let ip_key = throttle_key(&headers, peer);
    let existing_lock = ip_key
        .as_ref()
        .and_then(|key| state.ip_throttle.check(*key).err());

    let token = request_token(&headers, &query)
        .ok_or_else(|| AppError::unauthorized("auth.unauthorized", None, "未登录"))?;
    if repo::servers::find_by_token(&state.db.pool, token)
        .await?
        .is_none()
    {
        if let Some(retry_after) = record_auth_failure(&state, ip_key, existing_lock) {
            tracing::warn!(
                retry_after,
                "Agent 安装包 token 认证失败次数过多，按 IP 拒绝"
            );
            return Err(AppError::TooManyAttempts(retry_after));
        }
        return Err(AppError::unauthorized("auth.unauthorized", None, "未登录"));
    }
    clear_auth_failures(&state, ip_key);

    let verified = verified_install_asset(&state.agent_install, target).await?;

    let mut response = Response::new(Body::from(verified.bytes));
    *response.status_mut() = StatusCode::OK;
    let response_headers = response.headers_mut();
    response_headers.insert(
        header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/octet-stream"),
    );
    response_headers.insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    if let Ok(value) = axum::http::HeaderValue::from_str(&verified.sha256) {
        response_headers.insert(HeaderName::from_static("x-checksum-sha256"), value);
    }
    Ok(response)
}

/// 发布资产白名单：每个架构只允许二进制、校验清单、清单签名三种文件。
const RELEASE_TARGETS: [&str; 2] = ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"];

fn allowed_release_file(file: &str) -> bool {
    RELEASE_TARGETS.iter().any(|target| {
        file == format!("pierwave-agent-{target}")
            || file == format!("SHA256SUMS-{target}")
            || file == format!("SHA256SUMS-{target}.sig")
    })
}

/// 版本只允许出现在 URL 的一个路径段里；规则见
/// [`pierwave_domain::release::is_valid_version`]。
fn valid_release_version(version: &str) -> bool {
    release::is_valid_version(version)
}

fn release_content_type(file: &str) -> &'static str {
    if file.starts_with("SHA256SUMS-") && file.ends_with(".sig") {
        "application/octet-stream"
    } else if file.starts_with("SHA256SUMS-") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

fn release_response(file: &str, bytes: Vec<u8>) -> Response {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, release_content_type(file)),
            (header::CACHE_CONTROL, "private, max-age=300"),
        ],
        Body::from(bytes),
    )
        .into_response()
}

/// 回源失败的两类原因：拿不到，或拿到了但超过出站上限。
enum OriginError {
    Unavailable,
    TooLarge(u64),
}

/// 回源：`http(s)://` 走 curl，其它值按本地目录读取（离线镜像 / 测试）。
///
/// 这里刻意不引入 HTTP 客户端依赖：主控只需要一个「把 URL 拉成字节」的能力，
/// 而安装脚本本来就要求目标机有 curl；把它收敛在一个函数里，测试则完全走本地目录。
///
/// 响应体统一受 [`crate::outbound::MAX_OUTBOUND_BODY_BYTES`] 约束：
/// curl 侧加 `--max-filesize` 让带 `Content-Length` 的响应提前失败，
/// 读回后再按实际字节数兜底（chunked 响应没有长度，`--max-filesize` 不生效）。
async fn fetch_origin(version: &str, file: &str, source: &str) -> Result<Vec<u8>, OriginError> {
    let source = source.trim_end_matches('/');
    if source.starts_with("http://") || source.starts_with("https://") {
        let url = format!("{source}/{version}/{file}");
        let max_filesize = crate::outbound::max_filesize_arg();
        let output = tokio::process::Command::new("curl")
            .args([
                "-fsSL",
                "--max-time",
                "120",
                "--max-filesize",
                &max_filesize,
                "-o",
                "-",
                &url,
            ])
            .output()
            .await
            .map_err(|error| {
                tracing::warn!(url, %error, "无法执行 curl 回源 Agent 发布产物");
                OriginError::Unavailable
            })?;
        if output.status.success() {
            let len = output.stdout.len() as u64;
            if crate::outbound::exceeded(len) {
                return Err(OriginError::TooLarge(len));
            }
            Ok(output.stdout)
        } else if output.status.code() == Some(63) {
            // curl 63 = CURLE_FILESIZE_EXCEEDED：`--max-filesize` 提前中止。
            tracing::warn!(url, "回源产物超过出站响应体上限");
            Err(OriginError::TooLarge(0))
        } else {
            tracing::warn!(
                url,
                status = ?output.status.code(),
                "回源下载 Agent 发布产物失败"
            );
            Err(OriginError::Unavailable)
        }
    } else {
        let path = PathBuf::from(source).join(version).join(file);
        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|_| OriginError::Unavailable)?;
        let len = bytes.len() as u64;
        if crate::outbound::exceeded(len) {
            return Err(OriginError::TooLarge(len));
        }
        Ok(bytes)
    }
}

/// 写缓存：先写临时文件再 rename，避免并发请求读到半截文件。
async fn cache_release(cache_path: &std::path::Path, bytes: &[u8]) {
    let Some(parent) = cache_path.parent() else {
        tracing::warn!(path = %cache_path.display(), "Agent 发布产物缓存路径没有父目录，跳过缓存");
        return;
    };
    if let Err(error) = tokio::fs::create_dir_all(parent).await {
        tracing::warn!(
            path = %parent.display(),
            %error,
            "创建 Agent 发布产物缓存目录失败（仍会把产物返回给请求方）"
        );
        return;
    }
    let tmp = parent.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    if let Err(error) = tokio::fs::write(&tmp, bytes).await {
        tracing::warn!(
            path = %tmp.display(),
            %error,
            "写入 Agent 发布产物缓存临时文件失败（仍会把产物返回给请求方）"
        );
        return;
    }
    if let Err(error) = tokio::fs::rename(&tmp, cache_path).await {
        tracing::warn!(
            path = %cache_path.display(),
            %error,
            "替换 Agent 发布产物缓存文件失败（仍会把产物返回给请求方）"
        );
        let _ = tokio::fs::remove_file(&tmp).await;
    }
}

/// 中转端点的 server token：优先 `Authorization: Bearer`，兼容 `?token=`。
///
/// Agent 走请求头（避免 token 出现在访问日志/代理日志里），curl 手工调试走 query。
fn request_token<'a>(headers: &'a HeaderMap, query: &'a InstallQuery) -> Option<&'a str> {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            let (scheme, token) = value.split_once(' ')?;
            scheme
                .eq_ignore_ascii_case("bearer")
                .then_some(token.trim())
        })
        .filter(|token| !token.is_empty());
    bearer.or_else(|| {
        query
            .token
            .as_deref()
            .map(str::trim)
            .filter(|token| !token.is_empty())
    })
}

/// 解析最新 Release 的 tag（`v0.6.0`）。
///
/// 生产打 GitHub API；`PIERWAVE_AGENT_LATEST_URL` 指向本地 JSON 文件时读文件，
/// 测试/离线环境完全不碰网络。结果由调用方缓存 5 分钟。
pub async fn fetch_latest_version(config: &AgentReleaseConfig) -> Option<String> {
    let url = config.latest_url.trim();
    if url.is_empty() {
        return None;
    }
    let raw = if url.starts_with("http://") || url.starts_with("https://") {
        let output = tokio::process::Command::new("curl")
            .args([
                "-fsSL",
                "--max-time",
                "15",
                "-H",
                "Accept: application/vnd.github+json",
                "-H",
                "User-Agent: pierwave-master",
                url,
            ])
            .output()
            .await
            .ok()?;
        if !output.status.success() {
            tracing::warn!(
                url,
                status = ?output.status.code(),
                "查询最新 Agent 版本失败"
            );
            return None;
        }
        String::from_utf8(output.stdout).ok()?
    } else {
        tokio::fs::read_to_string(url).await.ok()?
    };

    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let tag = value.get("tag_name")?.as_str()?.trim();
    release::is_valid_version(tag).then(|| tag.to_string())
}

/// `GET /api/agent/release/{version}/{file}`：带 server token 的发布产物中转。
///
/// Agent 在内网也能升级：主控回源 GitHub 一次并落缓存，后续请求直接读盘。
/// 鉴权与安装脚本一致（token 只对一台服务器有效），避免被当成公开 CDN。
///
/// 路由用通配段再手工切分，而不是 `{version}/{file}`：这样多出来的路径段
/// （目录穿越）不会落到 SPA 的 index.html 上变成 200，而是统一 404。
pub async fn release(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    Path(rest): Path<String>,
    Query(query): Query<InstallQuery>,
) -> AppResult<Response> {
    let ip_key = throttle_key(&headers, peer);
    let existing_lock = ip_key
        .as_ref()
        .and_then(|key| state.ip_throttle.check(*key).err());

    let token = request_token(&headers, &query)
        .ok_or_else(|| AppError::unauthorized("auth.unauthorized", None, "未登录"))?;
    if repo::servers::find_by_token(&state.db.pool, token)
        .await?
        .is_none()
    {
        if let Some(retry_after) = record_auth_failure(&state, ip_key, existing_lock) {
            tracing::warn!(retry_after, "发布中转 token 认证失败次数过多，按 IP 拒绝");
            return Err(AppError::TooManyAttempts(retry_after));
        }
        return Err(AppError::unauthorized("auth.unauthorized", None, "未登录"));
    }
    clear_auth_failures(&state, ip_key);

    // 必须恰好是 `{version}/{file}` 两段。
    let mut segments = rest.split('/');
    let (Some(version), Some(file), None) = (segments.next(), segments.next(), segments.next())
    else {
        return Err(AppError::not_found(
            "install.release_not_found",
            None,
            "资源不存在",
        ));
    };
    if version.is_empty() || file.is_empty() {
        return Err(AppError::not_found(
            "install.release_not_found",
            None,
            "资源不存在",
        ));
    }

    // 非法版本/文件名一律 404：既不暴露「哪个文件存在」，也防目录穿越。
    if !valid_release_version(version) || !allowed_release_file(file) {
        return Err(AppError::not_found(
            "install.release_not_found",
            None,
            "资源不存在",
        ));
    }

    let cache_path = state.agent_release.cache_path(version, file);
    if let Ok(bytes) = tokio::fs::read(&cache_path).await {
        return Ok(release_response(file, bytes));
    }

    let bytes = match fetch_origin(version, file, &state.agent_release.source).await {
        Ok(bytes) => bytes,
        Err(OriginError::TooLarge(len)) => {
            let detail = if len == 0 {
                crate::outbound::too_large("回源下载 Agent 发布产物")
            } else {
                crate::outbound::too_large(&format!("回源下载 Agent 发布产物（{len} 字节）"))
            };
            return Err(AppError::bad_gateway(
                "install.release_too_large",
                Some(json!({ "max_mib": crate::outbound::MAX_OUTBOUND_BODY_MIB })),
                detail,
            ));
        }
        Err(OriginError::Unavailable) => {
            return Err(AppError::service_unavailable(
                "install.release_unavailable",
                Some(json!({ "file": file, "version": version })),
                format!(
                    "无法获取 Agent 发布产物 {file}（版本 {version}）：主控回源 GitHub 失败，且本地没有缓存。\
                     请确认主控能访问外网，或稍后重试。"
                ),
            ));
        }
    };

    cache_release(&cache_path, &bytes).await;
    Ok(release_response(file, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use pierwave_domain::Db;

    async fn setup_state() -> (Router, String, crate::state::AppState) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (_server, token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        let state = crate::state::AppState::new(db, "web/dist");
        (crate::app::router(state.clone()), token, state)
    }

    async fn setup() -> (Router, String) {
        let (app, token, _state) = setup_state().await;
        (app, token)
    }

    async fn get(app: &Router, uri: &str, host: &str) -> (StatusCode, String) {
        let request = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header(header::HOST, host)
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    /// 测试里没有 ConnectInfo：`client_ip` 会采信 `X-Forwarded-For`。
    ///
    /// 同时带上 `X-Forwarded-Proto: https`：安装脚本只允许 HTTPS / 回环 HTTP，
    /// 这里模拟最常见的反向代理部署，避免用例被 HTTPS 闸门挡住。
    async fn get_from_ip(app: &Router, uri: &str, ip: &str) -> (StatusCode, String) {
        let request = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header(header::HOST, "panel.example.com")
            .header("x-forwarded-for", ip)
            .header("x-forwarded-proto", "https")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    #[tokio::test]
    async fn serves_script_with_token_and_host() {
        let (app, token) = setup().await;
        // 回环 http 是本地开发唯一允许明文的场景。
        let (status, body) = get(
            &app,
            &format!("/api/agent/install.sh?token={token}"),
            "127.0.0.1:8787",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("TOKEN='"), "脚本里应有 token");
        assert!(body.contains(&token));
        assert!(body.contains("MASTER_URL='http://127.0.0.1:8787'"));
        assert!(
            body.contains("curl --proto '=http' -sS"),
            "回环开发允许明文，但必须限定协议：\n{body}"
        );
        assert!(
            !body.contains("-fsSL"),
            "不能加 -f：否则主控返回的错误体会被吞掉：\n{body}"
        );
        assert!(
            body.contains("$INSTALL_BASE/$TARGET"),
            "安装脚本必须走验签下载端点：\n{body}"
        );
        assert!(
            !body.contains("/api/agent/download/"),
            "安装脚本不能再走不验签的下载端点：\n{body}"
        );
        assert!(
            body.contains(r#"-H "Authorization: Bearer $TOKEN""#),
            "安装包下载必须带 token：\n{body}"
        );
        assert!(body.contains("systemctl enable --now pierwave-agent"));
        assert!(
            body.contains("systemctl is-active --quiet pierwave-agent"),
            "安装后必须确认服务运行：\n{body}"
        );
        assert!(
            body.contains("验签") && body.contains("SHA256"),
            "脚本应说明主控已验签 + 校验哈希：\n{body}"
        );
    }

    /// 非回环 http 会让 root 明文下载并以 root 执行脚本，直接拒绝生成。
    #[tokio::test]
    async fn rejects_plaintext_non_loopback_base() {
        let (app, token) = setup().await;
        let (status, body) = get(
            &app,
            &format!("/api/agent/install.sh?token={token}"),
            "panel.example.com",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        let value: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["code"], "install.https_required");
        let message = value["error"].as_str().unwrap_or_default();
        assert!(message.contains("HTTPS"), "{message}");
        assert!(
            message.contains("install script"),
            "错误信息必须中英双语：{message}"
        );
        assert!(
            !body.contains("$INSTALL_BASE/$TARGET"),
            "拒绝时不能返回脚本：{body}"
        );
    }

    /// 管理员把 Agent 纳管地址配成明文公网时同样拒绝。
    #[tokio::test]
    async fn rejects_configured_plaintext_public_base() {
        let (app, token, state) = setup_state().await;
        repo::settings::set(&state.db.pool, "agent_base_url", "http://panel.example.com")
            .await
            .unwrap();
        let (status, body) = get(
            &app,
            &format!("/api/agent/install.sh?token={token}"),
            "127.0.0.1:8787",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(body.contains("install.https_required"), "{body}");
        assert!(!body.contains("systemctl enable"), "不能返回脚本：{body}");
    }

    #[tokio::test]
    async fn respects_forwarded_proto() {
        let (app, token) = setup().await;
        let request = Request::builder()
            .method(Method::GET)
            .uri(format!("/api/agent/install.sh?token={token}"))
            .header(header::HOST, "panel.example.com")
            .header("x-forwarded-proto", "https")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&bytes);
        assert!(body.contains("MASTER_URL='https://panel.example.com'"));
        assert!(
            body.contains("curl --proto '=https' --tlsv1.2 -sS"),
            "HTTPS 安装必须强制 TLS 1.2 且禁止协议降级：\n{body}"
        );
        assert!(
            body.contains("$INSTALL_BASE/$TARGET"),
            "安装脚本必须走验签下载端点：\n{body}"
        );
    }

    /// 反代把内网 Host 透进来时，配置过的 Agent 地址必须完全取代请求头。
    #[tokio::test]
    async fn configured_agent_base_ignores_internal_host() {
        let (app, token, state) = setup_state().await;
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.com",
        )
        .await
        .unwrap();

        let (status, body) = get(
            &app,
            &format!("/api/agent/install.sh?token={token}"),
            "10.0.0.5:8787",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("MASTER_URL='https://panel.example.com'"),
            "{body}"
        );
        assert!(
            !body.contains("10.0.0.5"),
            "生成链接不能包含内网主机名：{body}"
        );
    }

    /// Host 会被直接拼进安装脚本 / 对外链接：带 shell 元字符或空白的 Host 必须 400。
    #[tokio::test]
    async fn rejects_host_headers_that_could_inject_shell() {
        let (app, token) = setup().await;
        for host in [
            "evil';id;#",
            "$(id)",
            "panel.example.com extra",
            "evil;id",
            "panel.example.com/x",
            "user@panel.example.com",
            "panel.example.com:70000",
        ] {
            let request = Request::builder()
                .method(Method::GET)
                .uri(format!("/api/agent/install.sh?token={token}"))
                .header(header::HOST, host)
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(
                response.status(),
                StatusCode::BAD_REQUEST,
                "非法 Host 必须 400：{host:?}"
            );
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert!(
                body["code"]
                    .as_str()
                    .unwrap_or_default()
                    .starts_with("settings.base_url_"),
                "错误码应复用对外地址校验：{body}"
            );
        }
    }

    /// 生成脚本时所有插值都走 POSIX 单引号转义（`'` → `'\''`）。
    #[test]
    fn render_script_shell_escapes_interpolated_values() {
        let script = render_script("http://panel.example.com/';id;#", "tok'en");
        assert!(
            script.contains(r"MASTER_URL='http://panel.example.com/'\'';id;#'"),
            "base 里的单引号必须被转义：\n{script}"
        );
        assert!(
            script.contains(r"TOKEN='tok'\''en'"),
            "token 里的单引号必须被转义：\n{script}"
        );
        assert!(
            script.contains(r"INSTALL_BASE='http://panel.example.com/'\'';id;#/api/agent/install'"),
            "下载端点里的单引号必须被转义：\n{script}"
        );
        assert!(
            !script.contains("MASTER_URL='http://panel.example.com/';id;#"),
            "不能残留可注入的原始单引号：\n{script}"
        );
    }

    #[test]
    fn render_script_supports_upgrade_and_uninstall_from_local_config() {
        let script = render_script("https://panel.example.com", "tok");
        assert!(script.contains("ACTION=install"), "{script}");
        assert!(script.contains("install|upgrade|uninstall"), "{script}");
        assert!(
            script.contains("CONFIG=/etc/pierwave-agent/config.toml"),
            "{script}"
        );
        assert!(
            script.contains("CONFIG_TOKEN=$(sed -n") && script.contains("CONFIG_MASTER=$(sed -n"),
            "升级 / 卸载必须从本机配置读取 token 与 master_url：\n{script}"
        );
        assert!(
            script.contains("TOKEN=\"$CONFIG_TOKEN\"")
                && script.contains("MASTER_URL=\"$CONFIG_MASTER\""),
            "本机配置必须覆盖生成脚本里的静态地址：\n{script}"
        );
        assert!(script.contains("upgrade)"), "{script}");
        assert!(script.contains("uninstall)"), "{script}");
        assert!(
            script.contains("systemctl restart pierwave-agent"),
            "{script}"
        );
        assert!(
            script.contains("systemctl disable --now pierwave-agent"),
            "{script}"
        );
        assert!(
            script.contains("rm -f \"$CONFIG\""),
            "卸载必须移除本机配合：\n{script}"
        );
        assert!(
            script.contains("xray not found in PATH") && script.contains("geoip.dat / geosite.dat"),
            "安装 / 升级必须提示 Xray 依赖且说明不再需要 geoip：\n{script}"
        );

        // 生成结果必须是可执行的 POSIX shell；任何模板缩进 / heredoc 错误都会在这里暴露。
        let path = std::env::temp_dir().join(format!(
            "pierwave-install-script-{}.sh",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, &script).unwrap();
        let output = std::process::Command::new("sh")
            .arg("-n")
            .arg(&path)
            .output()
            .unwrap();
        let _ = std::fs::remove_file(&path);
        assert!(
            output.status.success(),
            "generated install script is not valid sh: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// 未加花括号的 `$VAR` 紧跟全角标点会被 bash 3.2 当成变量名的一部分
    /// （`V（: unbound variable`）。生成脚本里每个这样的位置都必须写 `${VAR}`。
    #[test]
    fn render_script_braces_variables_before_fullwidth_punctuation() {
        let script = render_script("https://panel.example.com", "tok");
        let mut offenders = Vec::new();
        for (number, line) in script.lines().enumerate() {
            let chars: Vec<char> = line.chars().collect();
            let mut index = 0;
            while index < chars.len() {
                if chars[index] == '$' && chars.get(index + 1) != Some(&'{') {
                    let start = index + 1;
                    if chars
                        .get(start)
                        .is_some_and(|c| c.is_ascii_alphabetic() || *c == '_')
                    {
                        let mut end = start + 1;
                        while chars
                            .get(end)
                            .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_')
                        {
                            end += 1;
                        }
                        if chars.get(end).is_some_and(|c| !c.is_ascii()) {
                            offenders.push(format!("{}: {}", number + 1, line));
                        }
                        index = end;
                        continue;
                    }
                }
                index += 1;
            }
        }
        assert!(
            offenders.is_empty(),
            "变量后紧跟全角标点必须写成 ${{VAR}}：\n{}",
            offenders.join("\n")
        );
    }

    #[test]
    fn render_script_checks_xray_service_restarts_and_surfaces_error_bodies() {
        let script = render_script("https://panel.example.com", "tok");
        assert!(
            script.contains("systemctl is-active xray"),
            "生成脚本必须检查 xray 服务是否运行：\n{script}"
        );
        assert!(
            script.contains("xray 服务未运行") && script.contains("the xray service is not active"),
            "xray 服务缺失时必须中英双语明确提示：\n{script}"
        );
        assert!(
            script.contains("never creates or edits xray systemd units")
                && !script.contains("/etc/systemd/system/xray.service"),
            "只能提示，不能自动创建或修改 xray 的 systemd 单元：\n{script}"
        );
        let install_start = script.find("\n  install)\n").unwrap();
        let upgrade_start = script.find("\n  upgrade)\n").unwrap();
        let install = &script[install_start..upgrade_start];
        let uninstall_start = script.find("\n  uninstall)\n").unwrap();
        let upgrade = &script[upgrade_start..uninstall_start];
        assert!(
            install.contains("systemctl restart pierwave-agent"),
            "重跑 install 必须重启已在运行的 Agent：\n{install}"
        );
        assert!(
            install.contains("systemctl is-active --quiet pierwave-agent"),
            "重启后必须检查服务是否 active：\n{install}"
        );
        assert!(
            upgrade.contains("systemctl restart pierwave-agent")
                && upgrade.contains("systemctl is-active --quiet pierwave-agent"),
            "升级也必须重启并检查服务：\n{upgrade}"
        );
        assert!(
            script.contains("-w '%{http_code}'")
                && script.contains("主控响应 / Master response body:")
                && script.contains("head -c 4096 \"$TMP_BIN\""),
            "下载失败必须显示 HTTP 状态与主控返回的错误体，不能再用 -f 吞掉：\n{script}"
        );
        assert!(
            !script.contains("-fsSL") && !script.contains("| sudo"),
            "不能用 -f 吞错误体，也不能继续建议 curl | sudo：\n{script}"
        );
    }

    fn shell_executable(path: &std::path::Path, content: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, content).unwrap();
        let mut permissions = std::fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(path, permissions).unwrap();
    }

    /// 生成出来的 Agent 脚本在沙箱路径下真跑：stub curl / systemctl / id。
    struct AgentScriptSandbox {
        dir: std::path::PathBuf,
        root: std::path::PathBuf,
        stub_bin: std::path::PathBuf,
        script: std::path::PathBuf,
        log: std::path::PathBuf,
        curl_log: std::path::PathBuf,
    }

    impl AgentScriptSandbox {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "pierwave-agent-script-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            let root = dir.join("root");
            let stub_bin = dir.join("bin");
            let tmp = dir.join("tmp");
            for path in [
                root.join("usr/local/bin"),
                root.join("etc/pierwave-agent"),
                root.join("etc/systemd/system"),
                stub_bin.clone(),
                tmp,
            ] {
                std::fs::create_dir_all(path).unwrap();
            }
            let log = dir.join("systemctl.log");
            std::fs::write(&log, "").unwrap();
            let curl_log = dir.join("curl.log");
            std::fs::write(&curl_log, "").unwrap();
            let sandbox = Self {
                dir: dir.clone(),
                root: root.clone(),
                stub_bin: stub_bin.clone(),
                script: dir.join("agent-install.sh"),
                log: log.clone(),
                curl_log: curl_log.clone(),
            };
            shell_executable(&stub_bin.join("id"), "#!/bin/sh\nprintf '0\\n'\n");
            shell_executable(
                &stub_bin.join("xray"),
                "#!/bin/sh\nif [ \"${1:-}\" = \"version\" ]; then echo \"Xray test\"; fi\nexit 0\n",
            );
            let systemctl = r#"#!/bin/sh
printf '%s\n' "$*" >> "$SYSTEMCTL_LOG"
case "$1" in
  restart)
    if [ -n "${STUB_RESTART_FAIL_MARKER:-}" ] && [ -f "${STUB_AGENT_BIN:-}" ] \
      && grep -q "$STUB_RESTART_FAIL_MARKER" "$STUB_AGENT_BIN" 2>/dev/null; then
      echo "stub: restart failed" >&2
      exit 1
    fi
    ;;
  is-active)
    if [ "${2:-}" = "xray" ]; then
      printf '%s\n' "${STUB_XRAY_STATE:-active}"
      [ "${STUB_XRAY_STATE:-active}" = "active" ] || exit 3
    else
      if [ -n "${STUB_FAIL_BINARY_MARKER:-}" ] && [ -f "${STUB_AGENT_BIN:-}" ] \
        && grep -q "$STUB_FAIL_BINARY_MARKER" "$STUB_AGENT_BIN" 2>/dev/null; then
        printf 'failed\n'
        exit 3
      fi
      printf '%s\n' "${STUB_AGENT_STATE:-active}"
      [ "${STUB_AGENT_STATE:-active}" = "active" ] || exit 3
    fi
    ;;
esac
exit 0
"#;
            shell_executable(&stub_bin.join("systemctl"), systemctl);
            let curl = r#"#!/bin/sh
out=""
hdr=""
if [ -n "${CURL_LOG:-}" ]; then
  printf '%s\n' "$*" >> "$CURL_LOG"
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -n "$hdr" ]; then
  if [ -n "${STUB_CURL_HEADERS:-}" ]; then
    printf '%s' "$STUB_CURL_HEADERS" > "$hdr"
  else
    : > "$hdr"
  fi
fi
if [ -n "${STUB_CURL_BODY:-}" ]; then
  printf '%s' "$STUB_CURL_BODY" > "$out"
else
  printf 'fake-agent-binary\n' > "$out"
fi
printf '%s' "${STUB_CURL_STATUS:-200}"
exit "${STUB_CURL_RC:-0}"
"#;
            shell_executable(&stub_bin.join("curl"), curl);

            // 把脚本写死的系统路径改到沙箱；其余逻辑原样执行。
            let script = render_script("https://panel.example.com", "tok")
                .replace(
                    "/usr/local/bin",
                    &root.join("usr/local/bin").to_string_lossy(),
                )
                .replace(
                    "/etc/pierwave-agent",
                    &root.join("etc/pierwave-agent").to_string_lossy(),
                )
                .replace(
                    "/etc/systemd/system",
                    &root.join("etc/systemd/system").to_string_lossy(),
                );
            shell_executable(&sandbox.script, &script);
            sandbox
        }

        fn run(&self, action: &str, envs: &[(&str, &str)]) -> std::process::Output {
            let mut command = std::process::Command::new("sh");
            command.arg(&self.script).arg(action);
            command.env(
                "PATH",
                format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", self.stub_bin.display()),
            );
            command.env("TMPDIR", self.dir.join("tmp"));
            command.env("SYSTEMCTL_LOG", &self.log);
            command.env("CURL_LOG", &self.curl_log);
            command.env(
                "STUB_AGENT_BIN",
                self.root.join("usr/local/bin/pierwave-agent"),
            );
            for (key, value) in envs {
                command.env(key, value);
            }
            command.output().unwrap()
        }

        fn systemctl_log(&self) -> String {
            std::fs::read_to_string(&self.log).unwrap_or_default()
        }

        fn curl_log(&self) -> String {
            std::fs::read_to_string(&self.curl_log).unwrap_or_default()
        }
    }

    impl Drop for AgentScriptSandbox {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// 已在运行的 Agent 上重跑 install 必须显式重启并检查 is-active；
    /// 安装器本身不得创建或修改 xray 单元。
    #[test]
    fn generated_script_install_restarts_running_agent_and_warns_about_xray_service() {
        let sandbox = AgentScriptSandbox::new("restart");
        let output = sandbox.run("install", &[]);
        assert!(
            output.status.success(),
            "安装脚本失败：\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let log = sandbox.systemctl_log();
        assert!(log.contains("enable --now pierwave-agent"), "{log}");
        assert!(log.contains("restart pierwave-agent"), "{log}");
        assert!(log.contains("is-active --quiet pierwave-agent"), "{log}");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("已在运行的实例也会被重启"), "{stdout}");
        let binary =
            std::fs::read_to_string(sandbox.root.join("usr/local/bin/pierwave-agent")).unwrap();
        assert!(binary.contains("fake-agent-binary"), "{binary}");
        assert!(
            !sandbox
                .root
                .join("etc/systemd/system/xray.service")
                .exists(),
            "脚本不能创建 xray.service"
        );

        // xray 二进制存在但服务未运行：必须明确中英双语告警，仍然继续安装 Agent。
        let warning = AgentScriptSandbox::new("xray-inactive");
        let output = warning.run("install", &[("STUB_XRAY_STATE", "inactive")]);
        assert!(
            output.status.success(),
            "xray 服务缺失不应阻断 Agent 安装：{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("xray 服务未运行"), "{stderr}");
        assert!(
            stderr.contains("the xray service is not active"),
            "{stderr}"
        );
        assert!(stderr.contains("systemctl is-active xray"), "{stderr}");
        assert!(warning.systemctl_log().contains("is-active xray"));
        assert!(!warning
            .root
            .join("etc/systemd/system/xray.service")
            .exists());
    }

    /// 重启后 is-active 检查失败必须让安装以非 0 退出，不能假装完成。
    #[test]
    fn generated_script_install_fails_when_agent_is_not_active_after_restart() {
        let sandbox = AgentScriptSandbox::new("not-active");
        let output = sandbox.run("install", &[("STUB_AGENT_STATE", "failed")]);
        assert!(!output.status.success(), "is-active 失败时安装必须失败");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("pierwave-agent is not active after the restart"),
            "{stderr}"
        );
        assert!(stderr.contains("重启后不是 active"), "{stderr}");
    }

    /// 502 / 400 的主控错误体必须原样显示出来（加 -f 时它会被 curl 吞掉）。
    #[test]
    fn generated_script_download_failure_prints_http_status_and_master_body() {
        for (status, body) in [
            (
                "502",
                r#"{"code":"install.dist_unavailable","error":"agent distribution is not configured"}"#,
            ),
            (
                "400",
                r#"{"code":"install.https_required","error":"install script must be served over HTTPS"}"#,
            ),
        ] {
            let sandbox = AgentScriptSandbox::new(&format!("http-{status}"));
            let output = sandbox.run(
                "install",
                &[("STUB_CURL_STATUS", status), ("STUB_CURL_BODY", body)],
            );
            assert!(!output.status.success(), "HTTP {status} 时安装必须失败");
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(stderr.contains(&format!("HTTP {status}")), "{stderr}");
            assert!(stderr.contains(body), "必须显示主控返回的错误体：{stderr}");
            assert!(
                stderr.contains("主控响应 / Master response body:"),
                "{stderr}"
            );
            assert!(
                !sandbox.root.join("usr/local/bin/pierwave-agent").exists(),
                "下载失败不能安装任何二进制"
            );
        }
    }

    /// upgrade 同样要显示错误体，并且不能替换现有二进制。
    #[test]
    fn generated_script_upgrade_failure_prints_master_body_and_keeps_binary() {
        let sandbox = AgentScriptSandbox::new("upgrade-http");
        let binary = sandbox.root.join("usr/local/bin/pierwave-agent");
        std::fs::write(&binary, "old-agent-binary\n").unwrap();
        std::fs::write(
            sandbox.root.join("etc/pierwave-agent/config.toml"),
            "mode = \"remote\"\nmaster_url = \"https://panel.example.com\"\ntoken = \"tok\"\n",
        )
        .unwrap();
        let body = r#"{"code":"install.signature_missing","error":"signed manifest is missing"}"#;
        let output = sandbox.run(
            "upgrade",
            &[("STUB_CURL_STATUS", "502"), ("STUB_CURL_BODY", body)],
        );
        assert!(!output.status.success(), "HTTP 502 时升级必须失败");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("HTTP 502"), "{stderr}");
        assert!(stderr.contains("install.signature_missing"), "{stderr}");
        assert_eq!(
            std::fs::read_to_string(&binary).unwrap(),
            "old-agent-binary\n",
            "升级下载失败不能替换现有二进制"
        );
    }

    #[test]
    fn generated_script_upgrade_restarts_and_checks_the_service() {
        let sandbox = AgentScriptSandbox::new("upgrade-restart");
        let binary = sandbox.root.join("usr/local/bin/pierwave-agent");
        std::fs::write(&binary, "old-agent-binary\n").unwrap();
        std::fs::write(
            sandbox.root.join("etc/pierwave-agent/config.toml"),
            "mode = \"remote\"\nmaster_url = \"https://panel.example.com\"\ntoken = \"tok\"\n",
        )
        .unwrap();
        let output = sandbox.run("upgrade", &[]);
        assert!(
            output.status.success(),
            "升级失败：\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let log = sandbox.systemctl_log();
        assert!(log.contains("restart pierwave-agent"), "{log}");
        assert!(log.contains("is-active --quiet pierwave-agent"), "{log}");
        let replaced = std::fs::read_to_string(&binary).unwrap();
        assert!(replaced.contains("fake-agent-binary"), "{replaced}");
    }

    /// 覆盖前备份旧二进制；新二进制 restart / is-active 失败时自动恢复旧版并
    /// 重启，返回非 0；install（已有旧版）与 upgrade 都覆盖。
    #[test]
    fn generated_script_rolls_back_when_new_binary_fails_to_start() {
        for action in ["install", "upgrade"] {
            for (env_key, failure_mode) in [
                ("STUB_FAIL_BINARY_MARKER", "is-active"),
                ("STUB_RESTART_FAIL_MARKER", "restart"),
            ] {
                let sandbox = AgentScriptSandbox::new(&format!("rollback-{action}-{failure_mode}"));
                let binary = sandbox.root.join("usr/local/bin/pierwave-agent");
                std::fs::write(&binary, "old-agent-binary\n").unwrap();
                std::fs::write(
                    sandbox.root.join("etc/pierwave-agent/config.toml"),
                    "mode = \"remote\"\nmaster_url = \"https://panel.example.com\"\ntoken = \"tok\"\n",
                )
                .unwrap();
                let output = sandbox.run(action, &[(env_key, "fake-agent-binary")]);
                assert!(
                    !output.status.success(),
                    "{action}/{failure_mode}: 启动失败必须返回非 0"
                );
                let stderr = String::from_utf8_lossy(&output.stderr);
                assert!(
                    stderr.contains("已回滚并重启旧版 pierwave-agent")
                        && stderr.contains("Rolled back and restarted the previous pierwave-agent"),
                    "{action}/{failure_mode}: 必须报告回滚成功：{stderr}"
                );
                assert_eq!(
                    std::fs::read_to_string(&binary).unwrap(),
                    "old-agent-binary\n",
                    "{action}/{failure_mode}: 必须恢复旧二进制"
                );
                assert!(
                    sandbox
                        .root
                        .join("usr/local/bin/pierwave-agent.bak")
                        .exists(),
                    "{action}/{failure_mode}: 必须留下旧二进制备份"
                );
                let log = sandbox.systemctl_log();
                assert!(
                    log.matches("restart pierwave-agent").count() >= 2,
                    "{action}/{failure_mode}: 回滚后必须重启旧版本：{log}"
                );
            }
        }
    }

    /// 响应带 X-Checksum-Sha256 时本地校验：匹配才安装；不匹配拒绝且不覆盖
    /// 现有二进制。无该头时保持兼容（其它用例已覆盖）。
    #[test]
    fn generated_script_verifies_checksum_header_and_rejects_mismatch() {
        let body = "fake-agent-binary\n";
        let good = pierwave_domain::password::sha256_hex(body);
        let matching = format!("HTTP/1.1 200 OK\r\nX-Checksum-Sha256: {good}\r\n\r\n");
        let sandbox = AgentScriptSandbox::new("checksum-ok");
        let output = sandbox.run("install", &[("STUB_CURL_HEADERS", &matching)]);
        assert!(
            output.status.success(),
            "匹配的校验和必须允许安装：{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(sandbox.curl_log().contains("/api/agent/install/"));
        assert!(
            std::fs::read_to_string(sandbox.root.join("usr/local/bin/pierwave-agent"))
                .unwrap()
                .contains("fake-agent-binary")
        );

        let sandbox = AgentScriptSandbox::new("checksum-bad");
        let binary = sandbox.root.join("usr/local/bin/pierwave-agent");
        std::fs::write(&binary, "old-agent-binary\n").unwrap();
        std::fs::write(
            sandbox.root.join("etc/pierwave-agent/config.toml"),
            "mode = \"remote\"\nmaster_url = \"https://panel.example.com\"\ntoken = \"tok\"\n",
        )
        .unwrap();
        let bad = format!(
            "HTTP/1.1 200 OK\r\nX-Checksum-Sha256: {}\r\n\r\n",
            "0".repeat(64)
        );
        let output = sandbox.run("upgrade", &[("STUB_CURL_HEADERS", &bad)]);
        assert!(!output.status.success(), "校验和不匹配必须拒绝安装");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("sha256")
                && (stderr.contains("校验失败") || stderr.contains("mismatch")),
            "{stderr}"
        );
        assert_eq!(
            std::fs::read_to_string(&binary).unwrap(),
            "old-agent-binary\n",
            "校验失败不能覆盖现有二进制"
        );
        assert!(sandbox.curl_log().contains("/api/agent/install/"));
    }

    /// 升级只允许 https://（回环 http 除外）：非回环 http 在下载前直接失败，
    /// curl 不得被调用、旧二进制不得被替换。回环 http 仍然允许（本地开发）。
    #[test]
    fn generated_script_upgrade_rejects_non_loopback_http_before_download() {
        for (url, allowed) in [
            ("http://panel.example.com", false),
            ("http://127.0.0.1.evil.test", false),
            ("http://127.0.0.1:8787", true),
            ("http://localhost:8787", true),
        ] {
            let sandbox = AgentScriptSandbox::new(&format!(
                "upgrade-http-{}",
                url.replace([':', '/', '.'], "-")
            ));
            let binary = sandbox.root.join("usr/local/bin/pierwave-agent");
            std::fs::write(&binary, "old-agent-binary\n").unwrap();
            std::fs::write(
                sandbox.root.join("etc/pierwave-agent/config.toml"),
                format!("mode = \"remote\"\nmaster_url = \"{url}\"\ntoken = \"tok\"\n"),
            )
            .unwrap();
            let output = sandbox.run("upgrade", &[]);
            if allowed {
                assert!(
                    output.status.success(),
                    "回环 http 升级必须允许（{url}）：{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                assert!(std::fs::read_to_string(&binary)
                    .unwrap()
                    .contains("fake-agent-binary"));
            } else {
                assert!(!output.status.success(), "非回环 http 升级必须失败：{url}");
                let stderr = String::from_utf8_lossy(&output.stderr);
                assert!(
                    stderr.contains("https://") && stderr.contains("Upgrade only allows"),
                    "{url}: 必须给出中英提示：{stderr}"
                );
                assert!(
                    sandbox.curl_log().is_empty(),
                    "{url}: 非回环 http 必须在下载前失败，不能调用 curl：{}",
                    sandbox.curl_log()
                );
                assert_eq!(
                    std::fs::read_to_string(&binary).unwrap(),
                    "old-agent-binary\n",
                    "{url}: 不得替换旧二进制"
                );
            }
        }
    }

    /// 生成的 systemd unit 必须在 `[Service]` 段设置 LimitNOFILE=65535
    /// （与 Agent 自升级迁移模板一致），并真正写入安装路径。
    #[test]
    fn generated_unit_sets_limit_nofile_inside_service_section() {
        let script = render_script("https://panel.example.com", "tok");
        let service = script.find("[Service]").expect("unit 必须有 [Service]");
        let nofile = script
            .find("LimitNOFILE=65535")
            .expect("unit 必须设置 LimitNOFILE=65535");
        let install = script.find("[Install]").expect("unit 必须有 [Install]");
        assert!(
            service < nofile && nofile < install,
            "LimitNOFILE 必须位于 [Service] 段内：service={service} nofile={nofile} install={install}"
        );

        let sandbox = AgentScriptSandbox::new("unit-nofile");
        let output = sandbox.run("install", &[]);
        assert!(
            output.status.success(),
            "安装失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let unit = std::fs::read_to_string(
            sandbox
                .root
                .join("etc/systemd/system/pierwave-agent.service"),
        )
        .unwrap();
        assert!(unit.contains("[Service]\n"), "{unit}");
        assert!(unit.contains("LimitNOFILE=65535"), "{unit}");
        assert!(
            unit.find("[Service]").unwrap() < unit.find("LimitNOFILE=65535").unwrap(),
            "{unit}"
        );
    }

    #[tokio::test]
    async fn rejects_unknown_or_missing_token() {
        let (app, _) = setup().await;
        let (status, _) = get(&app, "/api/agent/install.sh?token=nope", "p.example.com").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = get(&app, "/api/agent/install.sh", "p.example.com").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    /// 安装脚本是认证入口：猜 token 的失败必须计入按 IP 的失败表，
    /// 成功一次清零；合法 token 不被别的失败连坐。
    #[tokio::test]
    async fn install_script_failures_are_throttled_by_ip() {
        let (app, token) = setup().await;
        let ip = "203.0.113.61";
        let bad = "/api/agent/install.sh?token=nope";

        for _ in 0..crate::throttle::IP_MAX_FAILURES {
            let (status, _) = get_from_ip(&app, bad, ip).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "阈值内是普通 404");
        }
        let (status, body) = get_from_ip(&app, bad, ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "达到阈值后必须 429：{body}"
        );

        // 合法 token 不被 IP 锁连坐，并清零该 IP 的失败计数。
        let (status, _) =
            get_from_ip(&app, &format!("/api/agent/install.sh?token={token}"), ip).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = get_from_ip(&app, bad, ip).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "成功一次后计数必须清零");

        // 其它 IP 不受影响。
        let (status, _) = get_from_ip(&app, bad, "198.51.100.9").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn download_404_without_dist_dir() {
        let (app, _) = setup().await;
        let (status, _) = get(
            &app,
            "/api/agent/download/pierwave-agent-x86_64",
            "p.example.com",
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    // ---- 安装专用验签下载 ----

    use crate::state::AgentInstallConfig;
    use sha2::{Digest, Sha256};

    /// 测试用固定密钥对：私钥 [7u8; 32]，公钥由 common 测试同款推导。
    const TEST_SIGNING_KEY: &str = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=";
    const TEST_PUBLIC_KEY: &str = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=";
    /// 另一个密钥，用来构造「签名不是内置公钥签的」样本。
    const OTHER_SIGNING_KEY: &str = "CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=";
    const TARGET: &str = "x86_64-unknown-linux-musl";

    fn sha256_hex(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    /// 写一套合法签名资产；`manifest_name` 用来模拟 `./name` 写法。
    fn write_signed_install_assets(
        dir: &std::path::Path,
        content: &[u8],
        signing_key: &str,
        manifest_name: Option<&str>,
    ) -> String {
        let asset = format!("pierwave-agent-{TARGET}");
        let sums_name = format!("SHA256SUMS-{TARGET}");
        let hash = sha256_hex(content);
        let name = manifest_name.unwrap_or(&asset);
        let sums = format!("{hash}  {name}\n");
        std::fs::write(dir.join(&sums_name), &sums).unwrap();
        let signature = release::sign_manifest(signing_key, &sums).unwrap();
        std::fs::write(
            dir.join(format!("{sums_name}.sig")),
            format!("{signature}\n"),
        )
        .unwrap();
        std::fs::write(dir.join(&asset), content).unwrap();
        hash
    }

    async fn setup_install(dist: Option<&std::path::Path>) -> (Router, String, AppState) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (_server, token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        let mut state = crate::state::AppState::new(db, "web/dist");
        state.agent_install = AgentInstallConfig {
            dist_dir: dist.map(|dir| dir.to_path_buf()),
            public_key: TEST_PUBLIC_KEY.to_string(),
        };
        (crate::app::router(state.clone()), token, state)
    }

    /// 请求安装包；返回状态、字节和 `X-Checksum-Sha256`。
    async fn get_install(
        app: &Router,
        target: &str,
        token: Option<&str>,
        bearer: bool,
    ) -> (StatusCode, Vec<u8>, Option<String>) {
        let uri = match (token, bearer) {
            (Some(_), true) | (None, _) => format!("/api/agent/install/{target}"),
            (Some(token), false) => format!("/api/agent/install/{target}?token={token}"),
        };
        let mut builder = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header(header::HOST, "panel.example.com");
        if let (Some(token), true) = (token, bearer) {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        let response = app
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let checksum = response
            .headers()
            .get("x-checksum-sha256")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
            .await
            .unwrap()
            .to_vec();
        (status, bytes, checksum)
    }

    #[tokio::test]
    async fn install_binary_serves_only_verified_bytes() {
        let dir = temp_dir("install-ok");
        let content = b"verified-agent-binary";
        let hash = write_signed_install_assets(&dir, content, TEST_SIGNING_KEY, None);
        let (app, token, _state) = setup_install(Some(&dir)).await;

        // query token 与 Bearer 都必须可用（脚本用 Bearer，手工调试可用 query）。
        for bearer in [false, true] {
            let (status, body, checksum) = get_install(&app, TARGET, Some(&token), bearer).await;
            assert_eq!(status, StatusCode::OK, "bearer={bearer}");
            assert_eq!(body, content, "返回字节必须与签名资产完全一致");
            assert_eq!(checksum.as_deref(), Some(hash.as_str()));
        }
    }

    #[tokio::test]
    async fn install_binary_requires_server_token() {
        let dir = temp_dir("install-auth");
        write_signed_install_assets(&dir, b"binary", TEST_SIGNING_KEY, None);
        let (app, token, _state) = setup_install(Some(&dir)).await;

        assert_eq!(
            get_install(&app, TARGET, None, false).await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            get_install(&app, TARGET, Some("nope"), false).await.0,
            StatusCode::UNAUTHORIZED
        );
        // 有效 token 才返回文件。
        let (status, body, _) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"binary");
    }

    #[tokio::test]
    async fn install_binary_rejects_missing_signed_assets() {
        // 只有二进制、没有清单：502，且响应里不能出现二进制内容。
        let dir = temp_dir("install-no-sums");
        std::fs::write(
            dir.join(format!("pierwave-agent-{TARGET}")),
            b"secret-binary",
        )
        .unwrap();
        let (app, token, _state) = setup_install(Some(&dir)).await;
        let (status, body, checksum) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(checksum.is_none());
        assert!(!body
            .windows(b"secret-binary".len())
            .any(|w| w == b"secret-binary"));

        // 有清单、没有签名：同样拒绝。
        let dir = temp_dir("install-no-sig");
        let hash = sha256_hex(b"secret-binary");
        std::fs::write(
            dir.join(format!("SHA256SUMS-{TARGET}")),
            format!("{hash}  pierwave-agent-{TARGET}\n"),
        )
        .unwrap();
        std::fs::write(
            dir.join(format!("pierwave-agent-{TARGET}")),
            b"secret-binary",
        )
        .unwrap();
        let (app, token, _state) = setup_install(Some(&dir)).await;
        let (status, body, _) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(!body
            .windows(b"secret-binary".len())
            .any(|w| w == b"secret-binary"));
    }

    #[tokio::test]
    async fn install_binary_rejects_missing_binary() {
        let dir = temp_dir("install-no-binary");
        write_signed_install_assets(&dir, b"secret-binary", TEST_SIGNING_KEY, None);
        std::fs::remove_file(dir.join(format!("pierwave-agent-{TARGET}"))).unwrap();
        let (app, token, _state) = setup_install(Some(&dir)).await;
        let (status, body, _) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(String::from_utf8_lossy(&body).contains("install.binary_missing"));
        assert!(!body
            .windows(b"secret-binary".len())
            .any(|w| w == b"secret-binary"));
    }

    #[tokio::test]
    async fn install_binary_rejects_bad_signature() {
        let dir = temp_dir("install-bad-sig");
        write_signed_install_assets(&dir, b"secret-binary", OTHER_SIGNING_KEY, None);
        let (app, token, _state) = setup_install(Some(&dir)).await;
        let (status, body, _) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(!body
            .windows(b"secret-binary".len())
            .any(|w| w == b"secret-binary"));
    }

    #[tokio::test]
    async fn install_binary_rejects_tampered_binary() {
        let dir = temp_dir("install-tampered");
        write_signed_install_assets(&dir, b"original-binary", TEST_SIGNING_KEY, None);
        // 清单对 original 签名，落盘前把二进制替换成篡改内容。
        std::fs::write(
            dir.join(format!("pierwave-agent-{TARGET}")),
            b"tampered-binary",
        )
        .unwrap();
        let (app, token, _state) = setup_install(Some(&dir)).await;
        let (status, body, checksum) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(checksum.is_none());
        assert!(!body
            .windows(b"tampered-binary".len())
            .any(|w| w == b"tampered-binary"));
    }

    #[tokio::test]
    async fn install_binary_rejects_manifest_without_asset() {
        let dir = temp_dir("install-missing-asset");
        write_signed_install_assets(
            &dir,
            b"secret-binary",
            TEST_SIGNING_KEY,
            Some("some-other-asset"),
        );
        let (app, token, _state) = setup_install(Some(&dir)).await;
        let (status, body, _) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(!body
            .windows(b"secret-binary".len())
            .any(|w| w == b"secret-binary"));
    }

    /// `sha256sum ./*` 生成的清单行带 `./` 前缀，安装链路必须兼容。
    #[tokio::test]
    async fn install_binary_accepts_dot_prefixed_manifest() {
        let dir = temp_dir("install-dot");
        write_signed_install_assets(
            &dir,
            b"dot-prefixed-binary",
            TEST_SIGNING_KEY,
            Some("./pierwave-agent-x86_64-unknown-linux-musl"),
        );
        let (app, token, _state) = setup_install(Some(&dir)).await;
        let (status, body, checksum) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"dot-prefixed-binary");
        assert_eq!(
            checksum.as_deref(),
            Some(sha256_hex(b"dot-prefixed-binary").as_str())
        );
    }

    #[tokio::test]
    async fn install_binary_rejects_unknown_targets_and_path_tricks() {
        let dir = temp_dir("install-path");
        write_signed_install_assets(&dir, b"secret-binary", TEST_SIGNING_KEY, None);
        let (app, token, _state) = setup_install(Some(&dir)).await;

        for target in [
            "mips-unknown-linux-musl",
            "x86_64",
            "..",
            "..%2F..%2Fetc%2Fpasswd",
            "pierwave-agent-x86_64-unknown-linux-musl",
            "x86_64-unknown-linux-musl/extra",
        ] {
            let (status, body, _) = get_install(&app, target, Some(&token), false).await;
            assert_ne!(status, StatusCode::OK, "非法目标必须拒绝：{target}");
            assert!(
                !body
                    .windows(b"secret-binary".len())
                    .any(|w| w == b"secret-binary"),
                "拒绝时不能返回文件：{target}"
            );
        }

        // 缺 target 的裸路径也必须 404，而不是 SPA 的 index.html。
        let (status, body) = get_bytes(&app, &format!("/api/agent/install?token={token}")).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["code"], "install.target_not_found");
        assert_eq!(
            value["params"]["target"], "",
            "缺 target 时也要给前端词典一个可插值的 target 字符串"
        );
        assert!(!body
            .windows(b"secret-binary".len())
            .any(|w| w == b"secret-binary"));
    }

    #[tokio::test]
    async fn install_binary_without_dist_config_is_502() {
        let (app, token, _state) = setup_install(None).await;
        let (status, body, _) = get_install(&app, TARGET, Some(&token), false).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(String::from_utf8_lossy(&body).contains("PIERWAVE_AGENT_DIST"));
    }

    /// 旧的 `/api/agent/download/{file}` 不能成为绕过验签的旁路：只接受
    /// 受支持的 agent 文件名，并且同样必须通过清单验签 + 二进制哈希校验。
    #[tokio::test]
    async fn legacy_download_verifies_the_signed_manifest() {
        let dir = temp_dir("legacy-download");
        let content = b"legacy-verified-agent";
        write_signed_install_assets(&dir, content, TEST_SIGNING_KEY, None);
        let (app, _token, _state) = setup_install(Some(&dir)).await;

        let uri = format!("/api/agent/download/pierwave-agent-{TARGET}");
        let (status, body) = get_bytes(&app, &uri).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, content, "验签通过后返回的必须是签名资产本身");

        // 只允许二进制名；清单/签名文件和任意文件名一律 404。
        for bad in [
            format!("/api/agent/download/SHA256SUMS-{TARGET}"),
            "/api/agent/download/anything".to_string(),
            "/api/agent/download/pierwave-agent-x86_64".to_string(),
        ] {
            assert_eq!(get_bytes(&app, &bad).await.0, StatusCode::NOT_FOUND);
        }

        // 没有签名资产时拒绝下发，不能退回明文下载。
        let unsigned = temp_dir("legacy-unsigned");
        std::fs::write(
            unsigned.join(format!("pierwave-agent-{TARGET}")),
            b"unsigned-binary",
        )
        .unwrap();
        let (app, _token, _state) = setup_install(Some(&unsigned)).await;
        let (status, body) = get_bytes(&app, &uri).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(
            !body
                .windows(b"unsigned-binary".len())
                .any(|window| window == b"unsigned-binary"),
            "拒绝时不能返回未验签字节"
        );

        // 签名资产里的哈希不匹配时同样拒绝。
        let tampered = temp_dir("legacy-tampered");
        write_signed_install_assets(&tampered, b"original-binary", TEST_SIGNING_KEY, None);
        std::fs::write(
            tampered.join(format!("pierwave-agent-{TARGET}")),
            b"tampered-binary",
        )
        .unwrap();
        let (app, _token, _state) = setup_install(Some(&tampered)).await;
        let (status, body) = get_bytes(&app, &uri).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(!body
            .windows(b"tampered-binary".len())
            .any(|window| window == b"tampered-binary"));
    }

    // ---- 发布产物中转 ----

    use crate::state::AgentReleaseConfig;

    /// 每个用例一个独立目录，避免并行测试互相污染。
    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("pierwave-release-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn setup_release(cache: &std::path::Path, source: &std::path::Path) -> (Router, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (_server, token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        let mut state = crate::state::AppState::new(db, "web/dist");
        state.agent_release = AgentReleaseConfig {
            cache_dir: cache.to_path_buf(),
            source: source.to_string_lossy().into_owned(),
            target: crate::state::DEFAULT_AGENT_TARGET.into(),
            latest_url: source.join("latest.json").to_string_lossy().into_owned(),
        };
        (crate::app::router(state), token)
    }

    async fn get_bytes(app: &Router, uri: &str) -> (StatusCode, Vec<u8>) {
        let request = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header(header::HOST, "panel.example.com")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
            .await
            .unwrap();
        (status, bytes.to_vec())
    }

    #[tokio::test]
    async fn release_requires_server_token() {
        let cache = temp_dir("auth-cache");
        let source = temp_dir("auth-source");
        let (app, token) = setup_release(&cache, &source).await;
        let uri = "/api/agent/release/0.6.0/pierwave-agent-x86_64-unknown-linux-musl";

        // 没 token / token 不对都应该是 401，不能退化成公开 CDN。
        assert_eq!(get_bytes(&app, uri).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            get_bytes(&app, &format!("{uri}?token=nope")).await.0,
            StatusCode::UNAUTHORIZED
        );
        // 合法 token 通过鉴权（文件不存在 → 503，说明已经走到回源逻辑）。
        assert_eq!(
            get_bytes(&app, &format!("{uri}?token={token}")).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn release_accepts_bearer_token() {
        let cache = temp_dir("bearer-cache");
        let source = temp_dir("bearer-source");
        let file = "pierwave-agent-x86_64-unknown-linux-musl";
        std::fs::create_dir_all(cache.join("0.6.0")).unwrap();
        std::fs::write(cache.join("0.6.0").join(file), b"bearer-binary").unwrap();
        let (app, token) = setup_release(&cache, &source).await;

        let request = Request::builder()
            .method(Method::GET)
            .uri(format!("/api/agent/release/0.6.0/{file}"))
            .header(header::HOST, "panel.example.com")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), b"bearer-binary");

        // 非法 Bearer 同样 401。
        let request = Request::builder()
            .method(Method::GET)
            .uri(format!("/api/agent/release/0.6.0/{file}"))
            .header(header::HOST, "panel.example.com")
            .header(header::AUTHORIZATION, "Bearer nope")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn release_serves_cache_without_touching_origin() {
        let cache = temp_dir("hit-cache");
        let source = temp_dir("hit-source");
        let file = "pierwave-agent-x86_64-unknown-linux-musl";
        std::fs::create_dir_all(cache.join("0.6.0")).unwrap();
        std::fs::write(cache.join("0.6.0").join(file), b"cached-binary").unwrap();
        // 回源目录故意留空：命中缓存时不应该去读它。
        let (app, token) = setup_release(&cache, &source).await;

        let (status, body) = get_bytes(
            &app,
            &format!("/api/agent/release/0.6.0/{file}?token={token}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"cached-binary");
    }

    #[tokio::test]
    async fn release_fetches_miss_from_origin_and_caches_it() {
        let cache = temp_dir("miss-cache");
        let source = temp_dir("miss-source");
        let file = "SHA256SUMS-aarch64-unknown-linux-musl";
        std::fs::create_dir_all(source.join("v0.6.0")).unwrap();
        std::fs::write(source.join("v0.6.0").join(file), b"deadbeef  agent\n").unwrap();
        let (app, token) = setup_release(&cache, &source).await;

        let (status, body) = get_bytes(
            &app,
            &format!("/api/agent/release/v0.6.0/{file}?token={token}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"deadbeef  agent\n");
        // 成功回源后必须落缓存，下一次离线也能用。
        assert_eq!(
            std::fs::read(cache.join("v0.6.0").join(file)).unwrap(),
            b"deadbeef  agent\n"
        );

        // 删掉回源目录再请求一次：现在应该只走缓存。
        std::fs::remove_dir_all(&source).unwrap();
        let (status, body) = get_bytes(
            &app,
            &format!("/api/agent/release/v0.6.0/{file}?token={token}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"deadbeef  agent\n");
    }

    #[tokio::test]
    async fn release_rejects_paths_outside_the_whitelist() {
        let cache = temp_dir("whitelist-cache");
        let source = temp_dir("whitelist-source");
        let (app, token) = setup_release(&cache, &source).await;

        for uri in [
            // 不在三类文件里
            "/api/agent/release/0.6.0/install.sh",
            "/api/agent/release/0.6.0/pierwave-agent-x86_64",
            "/api/agent/release/0.6.0/SHA256SUMS",
            "/api/agent/release/0.6.0/../master",
            // 多出来的路径段不能落到 SPA 兜底上
            "/api/agent/release/0.6.0/pierwave-agent-x86_64-unknown-linux-musl/extra",
            // 非法版本段
            "/api/agent/release/../pierwave-agent-x86_64-unknown-linux-musl",
            "/api/agent/release/0.6.0%2F..%2Fevil/pierwave-agent-x86_64-unknown-linux-musl",
            "/api/agent/release/latest/pierwave-agent-x86_64-unknown-linux-musl",
        ] {
            let status = get_bytes(&app, &format!("{uri}?token={token}")).await.0;
            assert_eq!(status, StatusCode::NOT_FOUND, "应拒绝：{uri}");
        }
    }

    /// 回源产物超过出站上限时必须报错，不能把整个响应读进内存再原样返回。
    #[tokio::test]
    async fn release_rejects_origin_assets_over_the_body_limit() {
        let cache = temp_dir("oversize-cache");
        let source = temp_dir("oversize-source");
        let file = "pierwave-agent-x86_64-unknown-linux-musl";
        std::fs::create_dir_all(source.join("0.6.0")).unwrap();
        // 稀疏文件：只占元数据，但读取时会产生超过上限的字节数。
        let origin = source.join("0.6.0").join(file);
        let disk_file = std::fs::File::create(&origin).unwrap();
        disk_file
            .set_len(crate::outbound::MAX_OUTBOUND_BODY_BYTES + 1)
            .unwrap();
        drop(disk_file);
        let (app, token) = setup_release(&cache, &source).await;

        let request = Request::builder()
            .method(Method::GET)
            .uri(format!("/api/agent/release/0.6.0/{file}?token={token}"))
            .header(header::HOST, "panel.example.com")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(
            response.status(),
            StatusCode::BAD_GATEWAY,
            "超限必须拒绝，而不是把 16 MiB 响应原样返回"
        );
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let message = String::from_utf8_lossy(&bytes);
        assert!(message.contains("16 MiB"), "错误要可读：{message}");
        assert!(
            message.contains("exceeds") || message.contains("超过"),
            "错误要说明是响应体超限：{message}"
        );
        assert!(
            !cache.join("0.6.0").join(file).exists(),
            "超限响应不能落缓存"
        );
    }

    #[tokio::test]
    async fn release_returns_503_with_chinese_hint_when_origin_fails() {
        let cache = temp_dir("fail-cache");
        let source = temp_dir("fail-source"); // 空目录：mock 回源失败
        let (app, token) = setup_release(&cache, &source).await;
        let (status, body) = get_bytes(
            &app,
            &format!(
                "/api/agent/release/0.6.0/pierwave-agent-x86_64-unknown-linux-musl?token={token}"
            ),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        let message = String::from_utf8_lossy(&body);
        assert!(message.contains("回源 GitHub 失败"), "{message}");
        assert!(message.contains("缓存"), "{message}");
    }

    /// 发布产物中转同样按 IP 计数认证失败，成功命中缓存后清零。
    #[tokio::test]
    async fn release_failures_are_throttled_by_ip() {
        let cache = temp_dir("throttle-cache");
        let source = temp_dir("throttle-source");
        let file = "pierwave-agent-x86_64-unknown-linux-musl";
        std::fs::create_dir_all(cache.join("0.6.0")).unwrap();
        std::fs::write(cache.join("0.6.0").join(file), b"cached-binary").unwrap();
        let (app, token) = setup_release(&cache, &source).await;
        let ip = "203.0.113.62";
        let uri = format!("/api/agent/release/0.6.0/{file}");
        let bad = format!("{uri}?token=nope");

        for _ in 0..crate::throttle::IP_MAX_FAILURES {
            let (status, _) = get_from_ip(&app, &bad, ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "阈值内是普通 401");
        }
        let (status, body) = get_from_ip(&app, &bad, ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "达到阈值后必须 429：{body}"
        );

        // 合法 token 命中缓存：200 且清零计数。
        let (status, body) = get_from_ip(&app, &format!("{uri}?token={token}"), ip).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body.as_bytes(), b"cached-binary");
        let (status, _) = get_from_ip(&app, &bad, ip).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "成功一次后计数必须清零");
    }
}
