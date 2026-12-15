#!/usr/bin/env bash
# PierWave master one-click installer (systemd mode).
#
#   curl -fsSL .../install.sh -o /tmp/pierwave-install.sh && sudo bash /tmp/pierwave-install.sh install
#   ./install.sh upgrade --version v0.6.0
#
# Everything this script creates is removed by `uninstall`, except the data directory
# (kept unless you pass --purge) and an Xray binary installed via --with-xray.
set -euo pipefail

# ---------------------------------------------------------------- constants
# 所有系统路径都挂在 PREFIX 下（默认空 = 真实系统路径）。
# 测试用 PIERWAVE_PREFIX=<临时目录> 把一切关进沙箱，配合 stub 的 systemctl，
# 可以完整跑 install/upgrade/uninstall 而不碰真机。
readonly PREFIX="${PIERWAVE_PREFIX:-}"
readonly TEST_MODE="${PIERWAVE_TEST_MODE:-0}"

readonly SERVICE_NAME="pierwave-master"
readonly BIN_DIR="${PREFIX}/usr/local/bin"
readonly BIN_PATH="${BIN_DIR}/pierwave-master"
readonly ETC_DIR="${PREFIX}/etc/pierwave"
readonly ENV_FILE="${ETC_DIR}/pierwave.env"
readonly DATA_DIR="${PREFIX}/var/lib/pierwave"
readonly UNIT_DIR="${PREFIX}/etc/systemd/system"
readonly UNIT_PATH="${UNIT_DIR}/${SERVICE_NAME}.service"
readonly OPT_DIR="${PREFIX}/opt/pierwave"
readonly WEB_ROOT="${OPT_DIR}/web"
readonly WEB_DIR="${WEB_ROOT}/dist"
readonly AGENT_DIST_DIR="${OPT_DIR}/agent-dist"
readonly XRAY_BIN_PATH="${BIN_DIR}/xray"
readonly SYSTEMCTL="${PIERWAVE_SYSTEMCTL:-systemctl}"
readonly REPO="jacob-bytes/pierwave"
# 发布产物下载根；测试时指向本地目录（curl 支持 file://）
readonly RELEASE_BASE="${PIERWAVE_RELEASE_BASE:-https://github.com/${REPO}/releases/download}"
readonly RELEASE_PUBKEY="7jv3o9IbYpCPIrQyVEyxDph66U8A0Q0NspkoK1cY/RE="

# Agent 自 0.19.x 起在独立仓库发布；主控安装器把发布资产放进
# PIERWAVE_AGENT_DIST，面板的安装端点才可用（否则 502）。
readonly AGENT_REPO="jacob-bytes/pierwave-agent"
readonly AGENT_RELEASE_BASE="${PIERWAVE_AGENT_RELEASE_BASE:-https://github.com/${AGENT_REPO}/releases/download}"
readonly AGENT_LATEST_URL="${PIERWAVE_AGENT_LATEST_URL:-https://api.github.com/repos/${AGENT_REPO}/releases/latest}"
readonly AGENT_TARGETS="${PIERWAVE_AGENT_TARGETS:-x86_64-unknown-linux-musl aarch64-unknown-linux-musl}"

# Xray 由 Agent 使用；install.sh 只在显式 --with-xray 时下载官方二进制。
readonly XRAY_REPO="XTLS/Xray-core"
readonly XRAY_VERSION="${PIERWAVE_XRAY_VERSION:-}"
readonly XRAY_RELEASE_BASE="${PIERWAVE_XRAY_RELEASE_BASE:-https://github.com/${XRAY_REPO}/releases/download}"
readonly XRAY_LATEST_BASE="${PIERWAVE_XRAY_LATEST_BASE:-https://github.com/${XRAY_REPO}/releases/latest/download}"

# realm 是可选的转发引擎（TCP/UDP 转发）。版本与哈希都写死：
# 配置格式是我们与 realm 之间的隐式契约，跟 latest 会在某天悄悄失效。
readonly REALM_VERSION="v2.9.6"
readonly REALM_DIR="${PREFIX}/usr/lib/pierwave/bin"
# 哈希直接内联：install.sh 常被 curl | bash 单独执行，此时仓库里的
# realm-checksums.txt 并不存在；内联值才是真正的信任锚点。
readonly REALM_SHA256_X86_64="b1cc335547bea8bb2a88178bef12ec7f2363e36200e7ea1d4e1e67627929bf65"
readonly REALM_SHA256_AARCH64="f4c0318dd86854da483dcb7645b4f39cae2cc3f91c688fef969d53220b949488"

readonly DEFAULT_PORT="8787"
readonly DEFAULT_BIND="0.0.0.0"

VERSION=""
PURGE=0
WORK_DIR=""
PORT="${DEFAULT_PORT}"
PORT_EXPLICIT=0
BIND="${DEFAULT_BIND}"
ADMIN_PASSWORD=""
WEB_ARCHIVE="${PIERWAVE_WEB_ARCHIVE:-}"
AGENT_VERSION="${PIERWAVE_AGENT_VERSION:-}"
WITH_XRAY="${PIERWAVE_WITH_XRAY:-0}"
WEB_STAGE=""
AGENT_STAGE=""

# ---------------------------------------------------------------- logging
function cleanup_work() {
  if [ -n "${WORK_DIR}" ] && [ -d "${WORK_DIR}" ]; then rm -rf "${WORK_DIR}"; fi
}
trap cleanup_work EXIT

function log_info()  { printf '\033[36m==>\033[0m %s\n' "$*"; }
function log_ok()    { printf '  \033[32mok\033[0m %s\n' "$*"; }
function log_warn()  { printf '  \033[33mwarn\033[0m %s\n' "$*"; }
function log_error() { printf '\033[31mERROR\033[0m %s\n' "$*" >&2; }
function die()       { log_error "$*"; exit 1; }

# ---------------------------------------------------------------- helpers
function require_root() {
  # 测试模式全部落在临时前缀里，不需要也不应该用 root 跑
  [ "${TEST_MODE}" = "1" ] && return 0
  if [ "$(id -u)" -ne 0 ]; then
    die "This script must run as root. Try: sudo bash $0 $*"
  fi
}

# 测试模式的第一道闸：PREFIX 必须在临时目录下，否则直接退出（防止 PREFIX=/ 这种灾难）。
function assert_test_prefix() {
  [ "${TEST_MODE}" = "1" ] || return 0
  # macOS 的 TMPDIR 是 /var/folders/...，而 pwd -P 会给出 /private/var/folders/...，
  # 两边都做一次真实路径归一，否则护栏会把自己的沙箱拦下来。
  local tmp_real prefix_real
  tmp_real="$(cd "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P || printf '/tmp')"
  prefix_real="$(cd "${PREFIX}" 2>/dev/null && pwd -P || printf '%s' "${PREFIX}")"
  case "${prefix_real}" in
    "${tmp_real}"/*|/tmp/*|/private/tmp/*) ;;
    *) die "test mode requires PIERWAVE_PREFIX under a temp dir (got: '${prefix_real}')" ;;
  esac
}
assert_test_prefix

# 任何删除动作前都必须确认目标在 PREFIX 之内；测试模式额外要求 PREFIX 非空。
function assert_confined() {
  local target="$1"
  if [ -z "${PREFIX}" ]; then
    [ "${TEST_MODE}" = "1" ] && die "refusing to touch ${target}: test mode requires PIERWAVE_PREFIX"
    return 0
  fi
  case "${target}" in
    "${PREFIX}"/*) ;;
    *) die "refusing to touch ${target}: outside prefix ${PREFIX}" ;;
  esac
}

function require_systemd() {
  if ! command -v "${SYSTEMCTL}" >/dev/null 2>&1; then
    die "systemd is required for this installer. Use the Docker deployment instead."
  fi
}

function detect_target() {
  case "$(uname -m)" in
    x86_64|amd64)   printf 'x86_64-unknown-linux-musl' ;;
    aarch64|arm64)  printf 'aarch64-unknown-linux-musl' ;;
    *) die "Unsupported architecture: $(uname -m). Supported: x86_64, aarch64" ;;
  esac
}

function download() {
  local url="$1" out="$2"
  log_info "Downloading ${url}"
  if curl -fsSL --retry 3 --connect-timeout 15 -o "${out}" "${url}"; then
    return 0
  fi
  die "Download failed: ${url}
Check network access, or set HTTPS_PROXY, or download the file manually and rerun with --file."
}

# Optional download: returns non-zero instead of aborting.
function download_optional() {
  # 「可选」包括「文件不存在」：必须永远返回 0，否则 set -e 会让整个安装静默退出
  # （曾经在没配签名密钥的发布上表现为 curl 的 37，没有任何提示）。
  local url="$1" out="$2"
  curl -fsSL --retry 2 --connect-timeout 10 --max-time 120 -o "${out}" "${url}" 2>/dev/null || true
  return 0
}

# 安装 realm（可选）。失败只 warn，绝不让它拖垮主程序安装。
function install_realm() {
  local target asset expected url dest actual
  # 自测不访问网络：realm 是可选项，测试模式默认跳过（PIERWAVE_TEST_REALM=1 可显式测试）。
  # 只有 PIERWAVE_TEST_MODE=1（PREFIX 必须在临时目录）才会走到这里。
  if [ "${TEST_MODE}" = "1" ] && [ "${PIERWAVE_TEST_REALM:-0}" != "1" ]; then
    log_ok "realm skipped (test mode)"
    return 0
  fi
  target="$(detect_target)"
  asset="realm-${target}.tar.gz"
  dest="${REALM_DIR}/realm"

  if [ -x "${dest}" ]; then
    log_ok "realm already present: ${dest}"
    return 0
  fi

  case "${target}" in
    x86_64-unknown-linux-musl) expected="${REALM_SHA256_X86_64}" ;;
    aarch64-unknown-linux-musl) expected="${REALM_SHA256_AARCH64}" ;;
    *) expected="" ;;
  esac
  if [ -z "${expected}" ]; then
    log_warn "No pinned checksum for ${asset}; skipping realm (panel works without it)"
    return 0
  fi

  url="https://github.com/zhboner/realm/releases/download/${REALM_VERSION}/${asset}"
  WORK_DIR="${WORK_DIR:-$(mktemp -d)}"
  if ! curl -fsSL --retry 2 --connect-timeout 10 --max-time 180 -o "${WORK_DIR}/${asset}" "${url}" 2>/dev/null; then
    log_warn "Could not download realm; skipping (panel works without it)"
    return 0
  fi

  actual="$(sha256_of "${WORK_DIR}/${asset}")"
  if [ "${actual}" != "${expected}" ]; then
    log_warn "realm checksum mismatch (expected ${expected}, got ${actual}); skipping"
    return 0
  fi

  mkdir -p "${REALM_DIR}"
  if tar xzf "${WORK_DIR}/${asset}" -C "${REALM_DIR}" realm 2>/dev/null; then
    chmod 0755 "${dest}"
    log_ok "Installed realm ${REALM_VERSION} (${dest})"
  else
    log_warn "Could not extract realm archive; skipping"
  fi
  return 0
}

# 跨平台 sha256：Linux 用 sha256sum，macOS 用 shasum
function sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# ---------------------------------------------------------------- configured address / port
#
# `upgrade` / `status` / `restart` 不带 `--port` 时必须沿用现有安装的端口，
# 不能固定探 8787。优先读 env 文件里的 PIERWAVE_ADDR，其次读 systemd unit
# 的 Environment= / EnvironmentFile=；都没有才回落到 8787。
function env_addr_from_file() {
  local file="$1" raw
  [ -r "${file}" ] || return 1
  raw="$(sed -n 's/^[[:space:]]*PIERWAVE_ADDR[[:space:]]*=[[:space:]]*//p' "${file}" | tail -1)"
  [ -n "${raw}" ] || return 1
  raw="$(printf '%s' "${raw}" | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
  printf '%s' "${raw}"
}

function port_from_addr() {
  local addr="$1" port
  case "${addr}" in
    *:*) port="${addr##*:}" ;;
    *) return 1 ;;
  esac
  case "${port}" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ "${port}" -ge 1 ] && [ "${port}" -le 65535 ]; then
    printf '%s' "${port}"
    return 0
  fi
  return 1
}

function unit_addr() {
  local unit="$1" line value
  [ -r "${unit}" ] || return 1
  while IFS= read -r line; do
    case "${line}" in
      PIERWAVE_ADDR=*)
        value="${line#PIERWAVE_ADDR=}"
        value="$(printf '%s' "${value}" | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
        printf '%s' "${value}"
        return 0
        ;;
    esac
  done < <(sed -n 's/^[[:space:]]*Environment=//p' "${unit}")
  while IFS= read -r line; do
    line="${line#-}"
    line="$(printf '%s' "${line}" | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
    [ -n "${line}" ] || continue
    value="$(env_addr_from_file "${line}" || true)"
    if [ -n "${value}" ]; then
      printf '%s' "${value}"
      return 0
    fi
  done < <(sed -n 's/^[[:space:]]*EnvironmentFile=//p' "${unit}")
  return 1
}

function resolve_port() {
  if [ "${PORT_EXPLICIT}" = "1" ]; then
    return 0
  fi
  local file addr port
  for file in "${ENV_FILE}" "${OPT_DIR}/pierwave.env"; do
    addr="$(env_addr_from_file "${file}" || true)"
    if [ -n "${addr}" ] && port="$(port_from_addr "${addr}")"; then
      PORT="${port}"
      return 0
    fi
  done
  addr="$(unit_addr "${UNIT_PATH}" || true)"
  if [ -n "${addr}" ] && port="$(port_from_addr "${addr}")"; then
    PORT="${port}"
  fi
  return 0
}

function latest_version() {
  # 测试可以固定「最新版本」，避免依赖网络
  if [ -n "${PIERWAVE_LATEST_VERSION:-}" ]; then
    printf '%s' "${PIERWAVE_LATEST_VERSION}"
    return 0
  fi
  local json
  json="$(curl -fsSL --max-time 20 "${PIERWAVE_LATEST_URL:-https://api.github.com/repos/${REPO}/releases/latest}" 2>/dev/null || true)"
  if [ -z "${json}" ]; then
    return 1
  fi
  printf '%s' "${json}" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1
}

function agent_latest_version() {
  # 与主控最新版本同理：测试/离线镜像可以固定，不访问 GitHub API
  if [ -n "${PIERWAVE_AGENT_LATEST_VERSION:-}" ]; then
    printf '%s' "${PIERWAVE_AGENT_LATEST_VERSION}"
    return 0
  fi
  local json
  json="$(curl -fsSL --max-time 20 "${AGENT_LATEST_URL}" 2>/dev/null || true)"
  if [ -z "${json}" ]; then
    return 1
  fi
  printf '%s' "${json}" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1
}

# Returns 0 when $1 > $2, comparing dot-separated numeric segments.
function version_gt() {
  local a="${1#v}" b="${2#v}"
  IFS='.' read -r -a ap <<< "${a}"
  IFS='.' read -r -a bp <<< "${b}"
  local i max=${#ap[@]}
  if [ "${#bp[@]}" -gt "${max}" ]; then max=${#bp[@]}; fi
  for ((i = 0; i < max; i++)); do
    local x="${ap[i]:-0}" y="${bp[i]:-0}"
    x="${x%%[!0-9]*}"; y="${y%%[!0-9]*}"
    x="${x:-0}"; y="${y:-0}"
    if [ "${x}" -gt "${y}" ]; then return 0; fi
    if [ "${x}" -lt "${y}" ]; then return 1; fi
  done
  return 1
}

function installed_version() {
  if [ -x "${BIN_PATH}" ]; then
    "${BIN_PATH}" --version 2>/dev/null | head -1 || true
  fi
}

function service_state() {
  "${SYSTEMCTL}" is-active "${SERVICE_NAME}" 2>/dev/null || true
}

# ---------------------------------------------------------------- release verification
#
# 生产路径 **fail closed**：清单、签名、OpenSSL 3、签名校验与 sha256 任一不满足
# 都直接退出，绝不退回到「只校验和」。测试用 PIERWAVE_TEST_RELEASE_PUBKEY /
# PIERWAVE_TEST_OPENSSL（仅 PIERWAVE_TEST_MODE=1）注入临时 fixture；没有其他
# 开关能在生产路径关闭验签。

function release_pubkey() {
  if [ "${TEST_MODE}" = "1" ] && [ -n "${PIERWAVE_TEST_RELEASE_PUBKEY:-}" ]; then
    printf '%s' "${PIERWAVE_TEST_RELEASE_PUBKEY}"
  else
    printf '%s' "${RELEASE_PUBKEY}"
  fi
}

function openssl_bin() {
  if [ "${TEST_MODE}" = "1" ] && [ -n "${PIERWAVE_TEST_OPENSSL:-}" ]; then
    printf '%s' "${PIERWAVE_TEST_OPENSSL}"
  else
    printf '%s' "openssl"
  fi
}

# 返回可用的 OpenSSL 3+；找不到或版本不对就退出，不降级。
function require_openssl3() {
  local bin version
  bin="$(openssl_bin)"
  if ! command -v "${bin}" >/dev/null 2>&1; then
    die "OpenSSL 3 is required to verify the release signature, but '${bin}' was not found. Refusing to install. / 验签需要 OpenSSL 3，但未找到 '${bin}'；拒绝安装。"
  fi
  version="$("${bin}" version 2>/dev/null || printf 'unknown')"
  if ! printf '%s\n' "${version}" | grep -Eq '^OpenSSL ([3-9]|[1-9][0-9])\.'; then
    die "OpenSSL 3+ is required to verify the release signature (found: ${version}). Refusing to install. / 验签需要 OpenSSL 3 及以上（当前：${version}）；拒绝安装。"
  fi
  printf '%s' "${bin}"
}

# Verify SHA256SUMS and its Ed25519 signature with the embedded public key.
# Returns non-zero (via die) instead of ever falling back to checksum-only.
function verify_release() {
  local sums="$1" sig="$2" asset="$3" file="$4"
  local openssl public_key pem sigbin key_der expected actual

  if [ ! -s "${sums}" ]; then
    die "Signed checksum manifest '$(basename "${sums}")' is missing or empty. Refusing to install without verification. / 缺少签名清单或清单为空；拒绝在没有校验的情况下安装。"
  fi
  if [ ! -s "${sig}" ]; then
    die "Signature file '$(basename "${sig}")' is missing or empty. Refusing to install (checksum-only verification is not accepted). / 缺少签名文件或文件为空；拒绝安装（不接受只校验和）。"
  fi

  openssl="$(require_openssl3)"
  public_key="$(release_pubkey)"

  # 内置的是 32 字节裸公钥；OpenSSL 需要 SPKI DER，这里手工拼上固定前缀。
  pem="${WORK_DIR}/release-pubkey.pem"
  sigbin="${WORK_DIR}/release-signature.bin"
  key_der="${WORK_DIR}/release-pubkey.der"
  if ! printf '%s' "${public_key}" | base64 -d > "${key_der}" 2>/dev/null; then
    die "Release public key is not valid base64. Refusing to install. / 发布公钥不是合法 base64；拒绝安装。"
  fi
  if [ "$(wc -c < "${key_der}" | tr -d ' ')" != "32" ]; then
    die "Release public key must decode to 32 bytes. Refusing to install. / 发布公钥必须解码为 32 字节；拒绝安装。"
  fi
  {
    printf '%s\n' '-----BEGIN PUBLIC KEY-----'
    { printf '\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00'; cat "${key_der}"; } | base64
    printf '%s\n' '-----END PUBLIC KEY-----'
  } > "${pem}"

  # 签名文件是 base64 文本（发布流程会带一个换行），OpenSSL 需要二进制。
  if ! tr -d ' \t\r\n' < "${sig}" | base64 -d > "${sigbin}" 2>/dev/null; then
    die "Signature file is not valid base64. Refusing to install. / 签名文件不是合法 base64；拒绝安装。"
  fi
  if [ "$(wc -c < "${sigbin}" | tr -d ' ')" != "64" ]; then
    die "Signature must decode to 64 bytes (Ed25519). Refusing to install. / 签名必须解码为 64 字节的 Ed25519 签名；拒绝安装。"
  fi

  if ! "${openssl}" pkeyutl -verify -pubin -inkey "${pem}" -rawin \
       -in "${sums}" -sigfile "${sigbin}" >/dev/null 2>&1; then
    die "Signature verification failed. The download may have been tampered with; refusing to install. / 签名校验失败，下载可能被篡改；拒绝安装。"
  fi
  log_ok "Checksum manifest signature verified"

  # 发布清单由 `(cd dist && sha256sum ./*)` 生成，文件名带 `./` 前缀；
  # 同时兼容无前缀与 `*` 二进制标记。只匹配完整的文件名，不做后缀匹配。
  expected="$(awk -v name="${asset}" '
    function norm(n) {
      sub(/^\*/, "", n)
      while (n ~ /^\.\//) sub(/^\.\//, "", n)
      return n
    }
    norm($2) == name { print $1; exit }
  ' "${sums}")"
  [ -n "${expected}" ] || die "Checksum manifest does not list ${asset}. Refusing to install. / 签名清单里没有 ${asset}；拒绝安装。"
  actual="$(sha256_of "${file}")"
  if [ "${expected}" != "${actual}" ]; then
    die "Checksum mismatch for ${asset}: expected ${expected}, got ${actual}. Refusing to install. / ${asset} 的 sha256 不匹配；拒绝安装。"
  fi
  log_ok "Checksum verified (${asset})"
}

# ---------------------------------------------------------------- web / agent payloads
#
# 主控发布现在包含前端包 `pierwave-web-<tag>.tar.gz` 与 Agent 分发包。
# 两者都沿用主二进制同一份签名清单（SHA256SUMS-<target>）验签；安装器只接受
# 清单里列出的文件，缺包/哈希不符/验签失败都不会被静默忽略。

function web_asset_name() {
  printf 'pierwave-web-%s.tar.gz' "$1"
}

function install_web_tree() {
  local src="$1"
  local next="${WEB_ROOT}/dist.next"
  assert_confined "${WEB_ROOT}"
  assert_confined "${WEB_DIR}"
  assert_confined "${next}"
  install -d -m 0755 "${WEB_ROOT}"
  rm -rf "${next}"
  cp -R "${src}" "${next}"
  chmod -R u+rwX,go+rX "${next}"
  rm -rf "${WEB_DIR}"
  mv "${next}" "${WEB_DIR}"
  log_ok "Installed panel frontend at ${WEB_DIR}"
}

function fetch_web() {
  local version="$1" work="$2" sumfile="$3"
  local asset archive stage
  asset="$(web_asset_name "${version}")"
  archive="${work}/${asset}"
  WEB_STAGE=""

  if [ -n "${WEB_ARCHIVE}" ]; then
    [ -s "${WEB_ARCHIVE}" ] || die "Specified web archive is missing or empty: ${WEB_ARCHIVE}. / 指定的前端包不存在或为空：${WEB_ARCHIVE}。"
    archive="${WEB_ARCHIVE}"
  else
    log_info "Downloading ${asset} (panel frontend)"
    download_optional "${RELEASE_BASE}/${version}/${asset}" "${archive}"
  fi

  if [ ! -s "${archive}" ]; then
    # 兼容旧安装 / 旧发布：已经有前端目录时保留它，绝不把面板退化成空白页；
    # 全新安装没有可保留的前端时必须失败并说明怎么补包。
    if [ -f "${WEB_DIR}/index.html" ]; then
      log_warn "Release ${version} does not ship ${asset}; keeping the existing frontend at ${WEB_DIR}. / 发布 ${version} 没有前端包，已保留现有前端 ${WEB_DIR}。"
      return 0
    fi
    die "Missing web package '${asset}' for release ${version}. The panel would install without a frontend. Use a release that ships it, pass --web-archive /path/to/${asset} (or set PIERWAVE_WEB_ARCHIVE), or mirror all release assets and set PIERWAVE_RELEASE_BASE=file:///path.
/ 缺少前端发布包 '${asset}'，安装后将没有可用的面板页面。请改用包含 web 包的发布，或用 --web-archive / PIERWAVE_WEB_ARCHIVE 指定官方包，或镜像全部产物并设置 PIERWAVE_RELEASE_BASE=file:///path。"
  fi

  verify_release "${work}/${sumfile}" "${work}/${sumfile}.sig" "${asset}" "${archive}"

  stage="${work}/web-extract"
  rm -rf "${stage}"
  mkdir -p "${stage}"
  if ! tar xzf "${archive}" -C "${stage}" 2>/dev/null; then
    die "Could not extract web package '${asset}'. / 无法解压前端包 '${asset}'。"
  fi
  if [ ! -f "${stage}/dist/index.html" ] || ! grep -q 'id="root"' "${stage}/dist/index.html"; then
    die "Web package '${asset}' does not contain dist/index.html with <div id=\"root\">. / 前端包 '${asset}' 缺少包含 <div id=\"root\"> 的 dist/index.html。"
  fi
  WEB_STAGE="${stage}/dist"
  log_ok "Web package verified (${asset})"
}

function install_agent_dist() {
  [ -n "${AGENT_STAGE}" ] || return 0
  assert_confined "${OPT_DIR}"
  assert_confined "${AGENT_DIST_DIR}"
  install -d -m 0755 "${OPT_DIR}"
  rm -rf "${AGENT_DIST_DIR}"
  mv "${AGENT_STAGE}" "${AGENT_DIST_DIR}"
  chmod -R u+rwX,go+rX "${AGENT_DIST_DIR}"
  log_ok "Installed Agent distribution at ${AGENT_DIST_DIR}"
}

function fetch_agent_dist() {
  local work="$1" version target asset sums sig target_dir
  local stage="${work}/agent-dist" staged_any=0
  AGENT_STAGE=""
  version="${AGENT_VERSION}"
  if [ -z "${version}" ]; then
    version="$(agent_latest_version || true)"
  fi
  if [ -z "${version}" ]; then
    log_warn "Could not determine the latest Agent release; the Agent distribution was not refreshed. Adding a server in the panel will answer 502 install.dist_unavailable until you rerun with --agent-version vX.Y.Z or set PIERWAVE_AGENT_VERSION. / 无法确定 Agent 最新版本，未更新 Agent 分发目录；面板添加服务器会返回 502 install.dist_unavailable，请用 --agent-version vX.Y.Z 或 PIERWAVE_AGENT_VERSION 重跑。"
    return 0
  fi

  rm -rf "${stage}"
  mkdir -p "${stage}"
  # 部分架构下载失败时保留上一次的该架构产物，避免把已有可用分发清空。
  if [ -d "${AGENT_DIST_DIR}" ]; then
    cp -R "${AGENT_DIST_DIR}/." "${stage}/" 2>/dev/null || true
  fi

  for target in ${AGENT_TARGETS}; do
    asset="pierwave-agent-${target}"
    sums="SHA256SUMS-${target}"
    sig="${sums}.sig"
    target_dir="${work}/agent-${target}"
    mkdir -p "${target_dir}"
    download_optional "${AGENT_RELEASE_BASE}/${version}/${asset}" "${target_dir}/${asset}"
    download_optional "${AGENT_RELEASE_BASE}/${version}/${sums}" "${target_dir}/${sums}"
    download_optional "${AGENT_RELEASE_BASE}/${version}/${sig}" "${target_dir}/${sig}"
    if [ ! -s "${target_dir}/${asset}" ] || [ ! -s "${target_dir}/${sums}" ] || [ ! -s "${target_dir}/${sig}" ]; then
      log_warn "Agent assets for ${target} are incomplete at ${AGENT_RELEASE_BASE}/${version} (need ${asset}, ${sums}, ${sig}); keeping existing files for this target. / ${target} 的 Agent 资产不完整，保留该架构已有文件。"
      continue
    fi
    # 清单/签名齐全时按主发布同样的方式 fail closed；不会安装未验签的二进制。
    verify_release "${target_dir}/${sums}" "${target_dir}/${sig}" "${asset}" "${target_dir}/${asset}"
    install -m 0755 "${target_dir}/${asset}" "${stage}/${asset}"
    install -m 0644 "${target_dir}/${sums}" "${stage}/${sums}"
    install -m 0644 "${target_dir}/${sig}" "${stage}/${sig}"
    staged_any=1
    log_ok "Agent distribution verified (${version}, ${target})"
  done

  if [ "${staged_any}" = "0" ]; then
    log_warn "No Agent distribution was downloaded for ${version}. Without it the panel returns 502 install.dist_unavailable (or 502 install.signature_missing) when a server is enrolled; the master panel itself still works. Fix: rerun install with network access, mirror the Agent release and set PIERWAVE_AGENT_RELEASE_BASE, or set PIERWAVE_AGENT_VERSION/--agent-version.
/ 没有下载到 ${version} 的 Agent 分发目录。缺失时面板纳管服务器会返回 502 install.dist_unavailable（或 502 install.signature_missing），主控面板本身仍可用。请在可联网时重跑 install、镜像 Agent 发布并设置 PIERWAVE_AGENT_RELEASE_BASE，或指定 PIERWAVE_AGENT_VERSION/--agent-version。"
    return 0
  fi
  AGENT_STAGE="${stage}"
}

function ensure_layout() {
  install -d -m 0755 "${BIN_DIR}"
  install -d -m 0755 "${ETC_DIR}"
  install -d -m 0700 "${DATA_DIR}"
  install -d -m 0755 "${UNIT_DIR}"
  install -d -m 0755 "${OPT_DIR}"
}

function write_env_file() {
  local password="$1"
  umask 077
  {
    printf 'PIERWAVE_ADDR=%s:%s\n' "${BIND}" "${PORT}"
    printf 'PIERWAVE_DB=sqlite://%s/pierwave.db?mode=rwc\n' "${DATA_DIR}"
    printf 'PIERWAVE_ADMIN_PASSWORD=%s\n' "${password}"
  } > "${ENV_FILE}"
  chmod 0600 "${ENV_FILE}"
  log_ok "Wrote ${ENV_FILE} (mode 0600)"
}

function write_unit() {
  cat > "${UNIT_PATH}" <<UNIT
[Unit]
Description=PierWave master
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
Environment=PIERWAVE_WEB_DIR=${WEB_DIR}
Environment=PIERWAVE_AGENT_DIST=${AGENT_DIST_DIR}
WorkingDirectory=${OPT_DIR}
ExecStart=${BIN_PATH}
Restart=always
RestartSec=3
User=root
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=${DATA_DIR}

[Install]
WantedBy=multi-user.target
UNIT
  "${SYSTEMCTL}" daemon-reload
  log_ok "Installed systemd unit ${UNIT_PATH}"
}

function api_healthy() {
  local url="${PIERWAVE_HEALTH_URL:-http://127.0.0.1:${PORT}/api/v1/health}"
  curl -fsS --max-time 2 "${url}" >/dev/null 2>&1
}

# 首页必须真的是 SPA（HTML 且含 <div id="root">），而不是 404/空白页/反代错误页。
function web_healthy() {
  local url headers body
  if [ -n "${PIERWAVE_ROOT_URL:-}" ]; then
    url="${PIERWAVE_ROOT_URL}"
  else
    url="${PIERWAVE_HEALTH_URL:-http://127.0.0.1:${PORT}/api/v1/health}"
    case "${url}" in
      */api/v1/health) url="${url%/api/v1/health}/" ;;
      *) url="http://127.0.0.1:${PORT}/" ;;
    esac
  fi
  headers="$(mktemp)"
  body="$(mktemp)"
  if curl -fsS --max-time 3 -D "${headers}" -o "${body}" "${url}" 2>/dev/null \
     && grep -qi '^content-type: *text/html' "${headers}" \
     && grep -q 'id="root"' "${body}"; then
    rm -f "${headers}" "${body}"
    return 0
  fi
  rm -f "${headers}" "${body}"
  return 1
}

function wait_healthy() {
  local tries="${1:-30}" i
  if [ "${PIERWAVE_SKIP_HEALTH:-0}" = "1" ]; then
    return 0
  fi
  for ((i = 1; i <= tries; i++)); do
    if api_healthy && web_healthy; then
      return 0
    fi
    sleep 1
  done
  return 1
}

function report_runtime() {
  local state api_ok=0 web_ok=0
  resolve_port
  state="$(service_state)"
  if [ "${PIERWAVE_SKIP_HEALTH:-0}" = "1" ]; then
    log_warn "Health check skipped (PIERWAVE_SKIP_HEALTH=1)"
  elif [ "${state}" = "active" ] && wait_healthy "${PIERWAVE_HEALTH_TRIES:-30}"; then
    log_ok "Service is running and /api/v1/health + the panel HTML at / respond"
  else
    # 服务 active 但健康检查没通过，同样算失败——否则升级会在「起不来」时被当成成功
    log_error "Service state: ${state:-unknown}; health check failed"
    if [ "${state}" = "active" ]; then
      if api_healthy; then
        api_ok=1
      fi
      if web_healthy; then
        web_ok=1
      fi
      if [ "${api_ok}" = "0" ]; then
        log_error "  /api/v1/health did not respond. / 健康检查接口没有响应。"
        if [ "${web_ok}" = "0" ]; then
          # API 都不通时首页必然也打不开，不能再把它当成「前端包没装」，
          # 否则升级回滚后会误导管理员重装前端。
          log_error "  The panel HTML could not be verified because the API is not responding; this is not a missing-web-package error. / API 无响应，无法验证首页 HTML；这不是前端包缺失问题。"
        fi
      elif [ "${web_ok}" = "0" ]; then
        log_error "  / did not return panel HTML containing <div id=\"root\"> (expected ${WEB_DIR}/index.html). / 首页没有返回包含 <div id=\"root\"> 的面板 HTML（应为 ${WEB_DIR}/index.html）。"
        log_error "  Reinstall the web package: run 'install' again or pass --web-archive / 请重新运行 install，或用 --web-archive 指定前端包。"
      fi
    fi
    log_error "Inspect logs: journalctl -u ${SERVICE_NAME} -n 100 --no-pager"
    return 1
  fi
  cat <<INFO

  Panel URL : http://<server-ip>:${PORT}
  Web       : ${WEB_DIR}
  Agent dist: ${AGENT_DIST_DIR}
  Config    : ${ENV_FILE}
  Data      : ${DATA_DIR}
  Logs      : journalctl -u ${SERVICE_NAME} -f
  Status    : systemctl status ${SERVICE_NAME}
INFO
}

# ---------------------------------------------------------------- xray
#
# 主控本身不直接调用 xray，但同机的 Agent 与所有纳管节点都需要 Xray-core
# （默认命令 `xray run -test -config` 与 `systemctl restart xray`）。
# 这里只做显式检查与可选安装，不会静默吞掉缺失；也不写 xray 的配置或 service。
function find_xray() {
  if [ -n "${PIERWAVE_XRAY_BIN:-}" ]; then
    if [ -x "${PIERWAVE_XRAY_BIN}" ]; then
      printf '%s' "${PIERWAVE_XRAY_BIN}"
      return 0
    fi
    return 1
  fi
  if command -v xray >/dev/null 2>&1; then
    command -v xray
    return 0
  fi
  if [ -x "${XRAY_BIN_PATH}" ]; then
    printf '%s' "${XRAY_BIN_PATH}"
    return 0
  fi
  return 1
}

function install_xray() {
  local asset base zip dgst expected actual xdir version_label
  case "$(uname -m)" in
    x86_64|amd64)  asset="Xray-linux-64.zip" ;;
    aarch64|arm64) asset="Xray-linux-arm64-v8a.zip" ;;
    *) die "Unsupported architecture for Xray download: $(uname -m). Install Xray-core manually from https://github.com/XTLS/Xray-core/releases / 不支持的架构，请手动安装 Xray-core。" ;;
  esac
  if [ -n "${XRAY_VERSION}" ]; then
    base="${XRAY_RELEASE_BASE}/${XRAY_VERSION}"
    version_label="${XRAY_VERSION}"
  else
    base="${XRAY_LATEST_BASE}"
    version_label="latest"
  fi
  zip="${WORK_DIR}/xray-${asset}"
  dgst="${zip}.dgst"
  xdir="${WORK_DIR}/xray-extract"
  log_info "Downloading Xray-core (${version_label}, ${asset})"
  download_optional "${base}/${asset}" "${zip}"
  download_optional "${base}/${asset}.dgst" "${dgst}"
  if [ ! -s "${zip}" ] || [ ! -s "${dgst}" ]; then
    die "Could not download Xray-core or its checksum file from ${base}. Install it manually from https://github.com/XTLS/Xray-core/releases and rerun without --with-xray. / 无法下载 Xray-core 或其校验文件；请手动安装后重跑。"
  fi
  expected="$(sed -n 's/^SHA2-256= *//p' "${dgst}" | head -1 | tr -d ' \r')"
  actual="$(sha256_of "${zip}")"
  if [ -z "${expected}" ] || [ "${expected}" != "${actual}" ]; then
    die "Xray-core checksum verification failed (expected: ${expected:-missing}, got: ${actual}). Refusing to install unverified Xray. / Xray-core 校验失败，拒绝安装未校验的二进制。"
  fi
  rm -rf "${xdir}"
  mkdir -p "${xdir}"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "${zip}" xray -d "${xdir}" || die "Could not extract xray from ${asset}. / 无法从 ${asset} 解压 xray。"
  else
    python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extract("xray", sys.argv[2])' "${zip}" "${xdir}" \
      || die "Could not extract xray (neither unzip nor python3 works). / 无法解压 xray。"
  fi
  [ -f "${xdir}/xray" ] || die "Downloaded Xray archive does not contain the xray binary. / 下载的 Xray 包不含 xray 二进制。"
  install -m 0755 "${xdir}/xray" "${XRAY_BIN_PATH}"
  log_ok "Installed Xray-core ${version_label} at ${XRAY_BIN_PATH} (checksum verified)"
  log_warn "No xray.service or xray config was created. A co-located Agent still expects a running xray service (default restart command: systemctl restart xray). / 未创建 xray.service 或配置；同机 Agent 仍需要运行中的 xray 服务。"
}

function check_xray() {
  local xray_bin version
  if xray_bin="$(find_xray)"; then
    version="$("${xray_bin}" version 2>/dev/null | head -1 || true)"
    log_ok "xray found: ${xray_bin}${version:+ (${version})}"
    return 0
  fi
  if [ "${WITH_XRAY}" = "1" ]; then
    install_xray
    return 0
  fi
  log_warn "xray was not found in PATH or ${XRAY_BIN_PATH}."
  log_warn "  The master itself does not require xray, but every host running an Agent does (Xray-core + a running service named xray by default). / 主控本身不依赖 xray，但每台运行 Agent 的主机都需要 Xray-core 与默认名为 xray 的服务。"
  log_warn "  Install it here with 'install --with-xray', or on each Agent host from https://github.com/XTLS/Xray-core/releases. / 可在此运行 'install --with-xray'，或在 Agent 主机安装官方 Xray-core。"
  log_warn "  geoip.dat / geosite.dat are not required: PierWave generates explicit CIDR rules. / 不需要 geoip/geosite 数据文件。"
  return 0
}

# ---------------------------------------------------------------- commands
# 数据目录里是否已有数据库（保留数据重装时，库里可能已有管理员）。
# 有 sqlite3 时按 users 表判断；查不到/没有工具时保守地当作已有数据，
# 宁可不打印新密码，也不打印一个不会被使用的「一次性密码」。
function database_has_users() {
  local db="${DATA_DIR}/pierwave.db" count
  [ -s "${db}" ] || return 1
  if command -v sqlite3 >/dev/null 2>&1; then
    count="$(sqlite3 "${db}" 'SELECT COUNT(*) FROM users;' 2>/dev/null || true)"
    case "${count}" in
      0) return 1 ;;
    esac
  fi
  return 0
}

function do_install() {
  require_root
  require_systemd
  ensure_layout

  local version="${VERSION}"
  if [ -z "${version}" ]; then
    version="$(latest_version || true)"
    [ -n "${version}" ] || die "Could not determine the latest release. Pass --version vX.Y.Z explicitly."
  fi
  local target sumfile archive asset
  target="$(detect_target)"
  asset="pierwave-master-${target}"
  sumfile="SHA256SUMS-${target}"

  WORK_DIR="$(mktemp -d)"
  local work="${WORK_DIR}"
  download "${RELEASE_BASE}/${version}/${asset}" "${work}/${asset}"
  download_optional "${RELEASE_BASE}/${version}/${sumfile}" "${work}/${sumfile}"
  download_optional "${RELEASE_BASE}/${version}/${sumfile}.sig" "${work}/${sumfile}.sig"

  verify_release "${work}/${sumfile}" "${work}/${sumfile}.sig" "${asset}" "${work}/${asset}"

  # 先把前端与 Agent 分发目录也下载验签到工作目录，全部成功再改动安装。
  fetch_web "${version}" "${work}" "${sumfile}"
  fetch_agent_dist "${work}"

  install -m 0755 "${work}/${asset}" "${BIN_PATH}"
  log_ok "Installed ${BIN_PATH} (${version})"

  local password="${ADMIN_PASSWORD}"
  if [ -f "${ENV_FILE}" ]; then
    log_warn "Existing ${ENV_FILE} kept; admin password unchanged"
  else
    local existing_data=0
    if database_has_users; then
      existing_data=1
    fi
    if [ -z "${password}" ]; then
      password="$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | cut -c1-20)"
    fi
    if [ "${existing_data}" = "1" ]; then
      log_warn "Existing data found at ${DATA_DIR}; the database already contains users, so no new admin account was created."
      log_warn "  Use the existing administrator account. PIERWAVE_ADMIN_PASSWORD only applies when the database is first created; install/upgrade never resets an existing admin password."
      log_warn "  已有数据：不会创建或重置管理员账号，请使用已有管理员；如已遗失，可用其他管理员在面板「用户」中重置，或恢复含已知密码的数据库备份。"
      if [ -n "${ADMIN_PASSWORD}" ]; then
        log_warn "  Ignoring --admin-password for the existing database; it does not reset the admin password. / 已有数据库不会使用 --admin-password 重置密码。"
      fi
    elif [ -z "${ADMIN_PASSWORD}" ]; then
      log_warn "Generated admin password (shown once): ${password}"
    fi
    write_env_file "${password}"
  fi

  if [ -n "${WEB_STAGE}" ]; then
    install_web_tree "${WEB_STAGE}"
  fi
  install_agent_dist
  install_realm
  write_unit
  check_xray
  "${SYSTEMCTL}" enable --now "${SERVICE_NAME}" >/dev/null 2>&1 || true
  "${SYSTEMCTL}" restart "${SERVICE_NAME}"
  if ! report_runtime; then
    die "Installation failed: the service did not become healthy (see errors above). / 安装失败：服务未能通过健康检查（见上方错误）。"
  fi
}

function do_upgrade() {
  require_root
  [ -x "${BIN_PATH}" ] || die "PierWave is not installed. Run 'install' first."
  ensure_layout

  local current version
  current="$(installed_version)"
  version="${VERSION}"
  if [ -z "${version}" ]; then
    version="$(latest_version || true)"
    [ -n "${version}" ] || die "Could not determine the latest release. Pass --version vX.Y.Z explicitly."
  fi

  if [ -n "${current}" ] && ! version_gt "${version}" "${current}"; then
    die "Refusing to upgrade: ${version} is not newer than installed ${current} (downgrades are not supported)"
  fi

  log_info "Upgrading ${current:-unknown} -> ${version}"
  backup_database
  cp -f "${BIN_PATH}" "${BIN_PATH}.bak"
  log_ok "Kept previous binary at ${BIN_PATH}.bak"

  local target asset sumfile work
  target="$(detect_target)"
  asset="pierwave-master-${target}"
  sumfile="SHA256SUMS-${target}"
  WORK_DIR="$(mktemp -d)"
  local work="${WORK_DIR}"
  download "${RELEASE_BASE}/${version}/${asset}" "${work}/${asset}"
  download_optional "${RELEASE_BASE}/${version}/${sumfile}" "${work}/${sumfile}"
  download_optional "${RELEASE_BASE}/${version}/${sumfile}.sig" "${work}/${sumfile}.sig"
  verify_release "${work}/${sumfile}" "${work}/${sumfile}.sig" "${asset}" "${work}/${asset}"

  fetch_web "${version}" "${work}" "${sumfile}"
  fetch_agent_dist "${work}"

  # 健康检查失败时要把前端、Agent 分发目录与 unit 一起还原，而不只是二进制。
  if [ -d "${WEB_DIR}" ]; then
    cp -R "${WEB_DIR}" "${work}/web.bak"
  fi
  if [ -d "${AGENT_DIST_DIR}" ]; then
    cp -R "${AGENT_DIST_DIR}" "${work}/agent-dist.bak"
  fi
  if [ -f "${UNIT_PATH}" ]; then
    cp -f "${UNIT_PATH}" "${work}/unit.bak"
  fi

  install -m 0755 "${work}/${asset}" "${BIN_PATH}"
  if [ -n "${WEB_STAGE}" ]; then
    install_web_tree "${WEB_STAGE}"
  fi
  install_agent_dist
  write_unit
  check_xray
  "${SYSTEMCTL}" restart "${SERVICE_NAME}"
  if report_runtime; then
    log_ok "Upgrade finished: ${version}"
  else
    log_error "New version did not become healthy; rolling back"
    cp -f "${BIN_PATH}.bak" "${BIN_PATH}"
    assert_confined "${WEB_DIR}"
    if [ -d "${work}/web.bak" ]; then
      rm -rf "${WEB_DIR}"
      cp -R "${work}/web.bak" "${WEB_DIR}"
    else
      rm -rf "${WEB_DIR}"
    fi
    assert_confined "${AGENT_DIST_DIR}"
    if [ -d "${work}/agent-dist.bak" ]; then
      rm -rf "${AGENT_DIST_DIR}"
      cp -R "${work}/agent-dist.bak" "${AGENT_DIST_DIR}"
    else
      rm -rf "${AGENT_DIST_DIR}"
    fi
    if [ -f "${work}/unit.bak" ]; then
      cp -f "${work}/unit.bak" "${UNIT_PATH}"
    else
      rm -f "${UNIT_PATH}"
    fi
    "${SYSTEMCTL}" daemon-reload
    "${SYSTEMCTL}" restart "${SERVICE_NAME}"
    if report_runtime; then
      log_warn "Rolled back to ${current}"
    else
      log_error "Rollback also failed; manual attention required"
    fi
    exit 1
  fi
}

function backup_database() {
  local db="${DATA_DIR}/pierwave.db"
  [ -f "${db}" ] || return 0
  local stamp backup
  stamp="$(date +%Y%m%d-%H%M%S)"
  backup="${db}.${stamp}.bak"
  # A running process may hold the file; use the online backup if sqlite3 exists.
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "${db}" ".backup '${backup}'" && log_ok "Database backup: ${backup}"
  else
    cp -f "${db}" "${backup}" && log_ok "Database backup (file copy): ${backup}"
  fi
}

function do_start()    { require_root; "${SYSTEMCTL}" start "${SERVICE_NAME}"; report_runtime; }
function do_stop()     { require_root; "${SYSTEMCTL}" stop "${SERVICE_NAME}"; log_ok "Stopped ${SERVICE_NAME}"; }
function do_restart()  { require_root; "${SYSTEMCTL}" restart "${SERVICE_NAME}"; report_runtime; }
function do_status() {
  resolve_port
  printf 'Service : %s\n' "$(service_state)"
  printf 'Version : %s\n' "$(installed_version || true)"
  printf 'Binary  : %s\n' "${BIN_PATH}"
  printf 'Web     : %s\n' "${WEB_DIR}"
  printf 'Agent   : %s\n' "${AGENT_DIST_DIR}"
  printf 'Config  : %s\n' "${ENV_FILE}"
  printf 'Data    : %s\n' "${DATA_DIR}"
  printf 'Logs    : journalctl -u %s -n 50 --no-pager\n' "${SERVICE_NAME}"
  if [ -n "$(find_xray || true)" ]; then log_ok "xray present"; else log_warn "xray not found (Agent hosts need Xray-core)"; fi
  if wait_healthy 5; then
    log_ok "Health endpoint and panel HTML OK"
  else
    log_warn "Health check failed (/api/v1/health and /)"
  fi
}

function do_uninstall() {
  require_root
  assert_confined "${UNIT_PATH}"
  assert_confined "${BIN_PATH}"
  assert_confined "${ENV_FILE}"
  assert_confined "${WEB_ROOT}"
  assert_confined "${AGENT_DIST_DIR}"
  assert_confined "${OPT_DIR}"
  "${SYSTEMCTL}" disable --now "${SERVICE_NAME}" >/dev/null 2>&1 || true
  rm -f "${UNIT_PATH}"
  "${SYSTEMCTL}" daemon-reload
  rm -f "${BIN_PATH}" "${BIN_PATH}.bak"
  rm -f "${ENV_FILE}"
  rm -rf "${WEB_ROOT}"
  rm -rf "${AGENT_DIST_DIR}"
  rmdir "${OPT_DIR}" 2>/dev/null || true
  rmdir "${ETC_DIR}" 2>/dev/null || true
  log_ok "Removed binary, config, systemd unit, web frontend and Agent distribution"
  if [ "${PURGE}" = "1" ]; then
    assert_confined "${DATA_DIR}"
    rm -rf "${DATA_DIR}"
    log_warn "Data directory removed (--purge)"
  else
    log_info "Data kept at ${DATA_DIR} (use --purge to delete it)"
  fi
}

function do_logs() { journalctl -u "${SERVICE_NAME}" -n 200 --no-pager; }

function usage() {
  cat <<USAGE
PierWave master installer (systemd)

Usage: ${0##*/} <command> [options]

Commands:
  install      Install or repair the installation (keeps existing config and data)
  upgrade      Upgrade to a newer release (downgrades are refused)
  start        Start the service
  stop         Stop the service
  restart      Restart the service
  status       Show service state, version, paths and health
  uninstall    Remove binary, config and unit (data kept unless --purge)
  logs         Show recent service logs

Options:
  --version <vX.Y.Z>     Target release (default: latest)
  --agent-version <tag>  Agent release to bundle for panel enrollment (default: latest; env PIERWAVE_AGENT_VERSION)
  --web-archive <path>   Use a local official pierwave-web-<tag>.tar.gz (still verified; env PIERWAVE_WEB_ARCHIVE)
  --with-xray            Download official Xray-core when xray is missing (checksum verified; env PIERWAVE_WITH_XRAY=1)
  --port <port>          Listen port (default: ${DEFAULT_PORT}; upgrade/status read the configured port when omitted)
  --bind <addr>          Listen address (default: ${DEFAULT_BIND})
  --admin-password <pw>  Initial admin password (default: random, printed once for a new database)
  --purge                With uninstall: also delete ${DATA_DIR}
  -h, --help             Show this help

Environment:
  PIERWAVE_RELEASE_BASE        Release download base (file:// mirror works offline)
  PIERWAVE_AGENT_VERSION       Agent release tag to bundle (default: GitHub latest)
  PIERWAVE_AGENT_RELEASE_BASE  Agent release download base
  PIERWAVE_WEB_ARCHIVE         Local web package (verified against the signed manifest)
  PIERWAVE_XRAY_VERSION        Xray-core tag for --with-xray (default: latest)
USAGE
}

# ---------------------------------------------------------------- entry
COMMAND="${1:-}"
if [ $# -gt 0 ]; then shift; fi

while [ $# -gt 0 ]; do
  case "$1" in
    --version)        VERSION="${2:-}"; shift 2 ;;
    --agent-version)  AGENT_VERSION="${2:-}"; shift 2 ;;
    --web-archive)    WEB_ARCHIVE="${2:-}"; shift 2 ;;
    --with-xray)      WITH_XRAY=1; shift ;;
    --port)           PORT="${2:-}"; PORT_EXPLICIT=1; shift 2 ;;
    --bind)           BIND="${2:-}"; shift 2 ;;
    --admin-password) ADMIN_PASSWORD="${2:-}"; shift 2 ;;
    --purge)          PURGE=1; shift ;;
    -h|--help)        usage; exit 0 ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done

case "${COMMAND}" in
  install)   do_install ;;
  upgrade)   do_upgrade ;;
  start)     do_start ;;
  stop)      do_stop ;;
  restart)   do_restart ;;
  status)    do_status ;;
  uninstall) do_uninstall ;;
  logs)      do_logs ;;
  ""|-h|--help) usage; exit 0 ;;
  *) usage >&2; die "Unknown command: ${COMMAND}" ;;
esac
