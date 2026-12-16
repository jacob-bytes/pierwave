#!/usr/bin/env bash
# 真机验证：用「真实生成器 + 真实订阅 + 真实 Xray」跑端到端握手。
#
# 用法 / Usage:
#   ./scripts/verify-xray.sh [--xray-bin PATH]             # 基础单组合（VLESS+TCP+REALITY + 统计）
#   ./scripts/verify-xray.sh --matrix [--xray-bin PATH]    # 28 种 protocol×transport×security 矩阵
#   ./scripts/verify-xray.sh --test-only cfg.json          # 只校验一份已有配置
#   ./scripts/verify-xray.sh --help
#
# --matrix 可单独运行。脚本自动使用 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY 等环境变量
# 下载 Xray（curl 的默认行为）：
#   HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 \
#     ALL_PROXY=http://127.0.0.1:7890 ./scripts/verify-xray.sh --matrix
#
# 设计原则：
#   1. 不修改系统 —— 所有文件都在 mktemp 目录里，退出时无论成功失败都清干净；
#   2. 不占用常用端口 —— 随机挑空闲高位端口，只监听 127.0.0.1；
#   3. 不留后台进程 —— trap 里统一 kill；
#   4. 服务端配置来自 crates/domain 的 xray::build_config_checked_with_certs，
#      客户端配置由 crates/domain 的 subscribe 渲染出的真实订阅链接解析构造。
#
# 退出码：0 = 全部 PASS（允许明确记录的 SKIP）；1 = 有 FAIL / 基础设施失败；2 = 参数错误。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)"
WORK=""
SERVER_PID=""
CLIENT_PID=""
TARGET_PID=""
DOWNLOADED_XRAY=0
FAILED=0
MATRIX=0
TEST_ONLY=""
XRAY_BIN=""
XRAY=""
XRAY_VERSION=""
HELPER_BIN=""
SCRIPT_VERSION="2026-12-16.1"

CASE_REASON=""
CASE_FMT=""
MATRIX_INDEX=0
MATRIX_SECRET="pierwave-verify-xray-matrix"
MATRIX_TARGET_PORT=""
MATRIX_TARGET_BODY=""
MATRIX_TLS_CERT=""
MATRIX_TLS_KEY=""
MATRIX_TLS_PIN=""
MATRIX_REALITY_OK=0

REALITY_DEST="${VERIFY_XRAY_REALITY_DEST:-www.microsoft.com:443}"
REALITY_SNI="${VERIFY_XRAY_REALITY_SNI:-${REALITY_DEST%:*}}"

log()  { printf '\033[36m==>\033[0m %s\n' "$*"; }
ok()   { printf '  \033[32mok\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$*"; FAILED=1; }
warn() { printf '  \033[33mWARN\033[0m %s\n' "$*"; }

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  [ -n "${CLIENT_PID}" ] && kill "${CLIENT_PID}" 2>/dev/null || true
  [ -n "${SERVER_PID}" ] && kill "${SERVER_PID}" 2>/dev/null || true
  [ -n "${TARGET_PID}" ] && kill "${TARGET_PID}" 2>/dev/null || true
  if [ -n "${WORK}" ] && [ -d "${WORK}" ]; then
    rm -rf "${WORK}"
  fi
  if [ "${DOWNLOADED_XRAY}" = "1" ]; then
    log "已删除临时下载的 Xray 二进制（系统原本没有安装 Xray）"
  fi
  log "清理完成：未修改系统文件、未留下进程、未改动端口配置"
  exit "${code}"
}
trap cleanup EXIT INT TERM

usage() {
  cat <<'EOF'
用法 / Usage:
  ./scripts/verify-xray.sh [--xray-bin PATH]           基础单组合验证（VLESS+TCP+REALITY+统计）
  ./scripts/verify-xray.sh --matrix [--xray-bin PATH]  28 种组合的真实 Xray 端到端矩阵
  ./scripts/verify-xray.sh --test-only cfg.json        只校验一份已有配置
  ./scripts/verify-xray.sh --help

矩阵每组合：真实生成器生成服务端配置 → 真实订阅渲染 uri/v2ray →
从订阅链接构造真实 Xray 客户端 → 经 SOCKS 访问本机 HTTP 目标（200 + 回显）。
Xray 26.2.6+ 的 TLS/REALITY 字段迁移已适配（pinnedPeerCertSha256 / password）。
下载 Xray 使用 curl 的默认代理行为，自动读取 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY。
EOF
}

# ---------- 参数 ----------
while [ $# -gt 0 ]; do
  case "$1" in
    --test-only)
      [ $# -ge 2 ] || { echo "--test-only 需要配置路径" >&2; exit 2; }
      TEST_ONLY="$2"; shift 2 ;;
    --xray-bin)
      [ $# -ge 2 ] || { echo "--xray-bin 需要路径" >&2; exit 2; }
      XRAY_BIN="$2"; shift 2 ;;
    --matrix)
      MATRIX=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
if [ -n "${TEST_ONLY}" ] && [ "${MATRIX}" = "1" ]; then
  echo "--test-only 与 --matrix 不能同时使用" >&2
  exit 2
fi

log "verify-xray ${SCRIPT_VERSION}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-verify.XXXXXX")"
log "工作目录：${WORK}（退出时删除）"

# ---------- 找一个可用的本地 Xray ----------
find_xray() {
  if [ -n "${XRAY_BIN}" ]; then
    if [ ! -x "${XRAY_BIN}" ]; then bad "指定的 xray 不可执行：${XRAY_BIN}"; return 1; fi
    XRAY="${XRAY_BIN}"
    ok "使用指定的 Xray：${XRAY}（$("${XRAY}" version 2>/dev/null | head -1)）"
    return 0
  fi
  if command -v xray >/dev/null 2>&1; then
    XRAY="$(command -v xray)"
    ok "使用系统已安装的 Xray：${XRAY}（$("${XRAY}" version 2>/dev/null | head -1)）"
    return 0
  fi

  local os arch asset
  os="$(uname -s)"; arch="$(uname -m)"
  case "${os}/${arch}" in
    Linux/x86_64)   asset="Xray-linux-64.zip" ;;
    Linux/aarch64|Linux/arm64) asset="Xray-linux-arm64-v8a.zip" ;;
    Darwin/arm64)   asset="Xray-macos-arm64-v8a.zip" ;;
    Darwin/x86_64)  asset="Xray-macos-64.zip" ;;
    *) bad "不支持的平台：${os}/${arch}"; return 1 ;;
  esac

  log "系统没有 Xray，临时下载 ${asset}（退出时删除）"
  local url="https://github.com/XTLS/Xray-core/releases/latest/download/${asset}"
  log "下载：${url}"
  if ! curl -fsSL --retry 2 --connect-timeout 15 --max-time 300 "${url}" -o "${WORK}/xray.zip"; then
    bad "下载失败。若这台机器无法访问 GitHub，请先手动安装 Xray 或用 --xray-bin 指定路径"
    return 1
  fi
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "${WORK}/xray.zip" -d "${WORK}/xray-dist"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c "import zipfile,sys;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
      "${WORK}/xray.zip" "${WORK}/xray-dist"
  else
    bad "缺少 unzip（且没有 python3 兜底），无法解压下载的 Xray"; return 1
  fi
  XRAY="${WORK}/xray-dist/xray"
  chmod +x "${XRAY}"
  DOWNLOADED_XRAY=1
  ok "已下载：$("${XRAY}" version 2>/dev/null | head -1)"
}

# coreutils 的 timeout 在 macOS 上不一定有，这里做一个可移植版本。
run_with_timeout() {
  local secs="$1"; shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "${secs}" "$@" 2>/dev/null
    return $?
  fi
  local out="${WORK}/timeout.$$.out"
  "$@" >"${out}" 2>/dev/null &
  local pid=$!
  ( sleep "${secs}"; kill "${pid}" 2>/dev/null ) >/dev/null 2>&1 &
  local watcher=$!
  local rc=0
  if wait "${pid}"; then rc=0; else rc=$?; fi
  kill "${watcher}" 2>/dev/null || true
  wait "${watcher}" 2>/dev/null || true
  cat "${out}" 2>/dev/null || true
  rm -f "${out}"
  return "${rc}"
}

port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
pick_port() {
  local p
  for _ in $(seq 1 50); do
    p=$(( (RANDOM % 20000) + 30000 ))
    if port_free "${p}"; then echo "${p}"; return 0; fi
  done
  return 1
}
pick_ports() {
  local a b c
  for _ in $(seq 1 20); do
    a="$(pick_port)" || return 1
    b="$(pick_port)" || return 1
    c="$(pick_port)" || return 1
    if [ "${a}" != "${b}" ] && [ "${a}" != "${c}" ] && [ "${b}" != "${c}" ]; then
      echo "${a} ${b} ${c}"
      return 0
    fi
  done
  return 1
}

wait_listen() {
  local port=$1 tries=${2:-60}
  for _ in $(seq 1 "${tries}"); do
    if (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}

stop_pid() {
  local pid="${1:-}"
  if [ -n "${pid}" ]; then
    kill "${pid}" 2>/dev/null || true
    wait "${pid}" 2>/dev/null || true
  fi
}

stop_combo_processes() {
  stop_pid "${CLIENT_PID}"; CLIENT_PID=""
  stop_pid "${SERVER_PID}"; SERVER_PID=""
}

# 通过 SOCKS 的 curl：显式清掉宿主机代理环境，避免 NO_PROXY=127.0.0.1 让请求绕过 SOCKS。
socks_curl() (
  unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy
  exec curl "$@"
)

random_hex16() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os;print(os.urandom(8).hex())'
  elif command -v od >/dev/null 2>&1; then
    od -An -tx1 -N8 /dev/urandom | tr -d ' \n'
  else
    printf '%016x%016x' "$$" "${RANDOM:-0}" | cut -c1-16
  fi
}

# ---------- 构建真实生成器 / 订阅解析 auxiliary example ----------
ensure_helper() {
  if [ -n "${VERIFY_XRAY_HELPER_BIN:-}" ] && [ -x "${VERIFY_XRAY_HELPER_BIN}" ]; then
    HELPER_BIN="${VERIFY_XRAY_HELPER_BIN}"
    ok "使用指定的验证辅助二进制：${HELPER_BIN}"
    return 0
  fi
  local source="${ROOT}/crates/domain/examples/verify_xray_matrix.rs"
  if [ ! -f "${source}" ]; then
    warn "找不到验证辅助 example：${source}（需要仓库源码树；矩阵与生成器模式需要它）"
    return 1
  fi
  local cargo="${CARGO:-}"
  if [ -z "${cargo}" ]; then
    if command -v cargo >/dev/null 2>&1; then
      cargo="$(command -v cargo)"
    elif [ -x "${HOME:-}/.cargo/bin/cargo" ]; then
      cargo="${HOME}/.cargo/bin/cargo"
    fi
  fi
  if [ -z "${cargo}" ] || [ ! -x "${cargo}" ]; then
    warn "找不到 cargo，无法构建验证辅助 example（设置 CARGO 或安装 Rust 工具链）"
    return 1
  fi
  if [ -z "${CARGO_HOME:-}" ] && [ -d "${ROOT}/.cargo-home" ]; then
    export CARGO_HOME="${ROOT}/.cargo-home"
  fi
  local target_dir="${CARGO_TARGET_DIR:-${ROOT}/target}"
  case "${target_dir}" in
    /*) ;;
    *) target_dir="${ROOT}/${target_dir}" ;;
  esac
  log "构建验证辅助 example：cargo build --example verify_xray_matrix -p pierwave-domain（CARGO_HOME=${CARGO_HOME:-默认}）"
  if ! ( cd "${ROOT}" && "${cargo}" build --quiet --example verify_xray_matrix -p pierwave-domain ); then
    warn "验证辅助 example 构建失败"
    return 1
  fi
  HELPER_BIN="${target_dir}/debug/examples/verify_xray_matrix"
  if [ ! -x "${HELPER_BIN}" ]; then
    warn "构建完成但找不到辅助二进制：${HELPER_BIN}"
    return 1
  fi
  ok "验证辅助二进制：${HELPER_BIN}"
  return 0
}

# ---------- 基本依赖 ----------
for tool in bash curl; do
  command -v "${tool}" >/dev/null 2>&1 || { echo "缺少依赖：${tool}" >&2; exit 2; }
done
if ! command -v unzip >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1; then
  echo "缺少 unzip（且没有 python3 兜底），无法解压下载的 Xray" >&2
  exit 2
fi

find_xray || exit 1
XRAY_VERSION="$("${XRAY}" version 2>/dev/null | head -1 || true)"
log "真实 Xray：${XRAY_VERSION:-未知版本}"

# ---------- 只校验一份已有配置 ----------
if [ -n "${TEST_ONLY}" ]; then
  log "校验配置：${TEST_ONLY}"
  if "${XRAY}" run -test -c "${TEST_ONLY}" >"${WORK}/test.log" 2>&1; then
    ok "xray -test 通过"
  else
    bad "xray -test 失败"; sed -n '1,20p' "${WORK}/test.log"
  fi
  exit "${FAILED}"
fi

if [ "${MATRIX}" = "1" ]; then
  if ! ensure_helper; then
    bad "无法构建真实生成器辅助 example（需要源码树 + cargo）；矩阵无法运行"
    exit 1
  fi
elif ! ensure_helper; then
  bad "无法构建真实生成器辅助 example（需要源码树 + cargo）"
  exit 1
fi

# ---------- 生成 REALITY 密钥对（xray x25519） ----------
log "生成 REALITY 密钥对"
if ! KEYS="$("${XRAY}" x25519 2>"${WORK}/x25519.err")"; then
  bad "xray x25519 失败"; sed -n '1,10p' "${WORK}/x25519.err"; exit 1
fi
PRIV="$(printf '%s\n' "${KEYS}" | awk -F': *' '/[Pp]rivate/{print $2}' | tr -d '[:space:]')"
PUB="$(printf '%s\n' "${KEYS}" | awk -F': *' '/[Pp]ublic|Password/{print $2}' | tr -d '[:space:]' | head -1)"
if [ -z "${PRIV}" ] || [ -z "${PUB}" ]; then bad "无法解析 x25519 输出"; exit 1; fi
ok "私钥/公钥已生成（xray x25519）"

# 依次尝试：显式指定 → 脚本所在仓库 → 当前目录 → PATH
BIN=""
for candidate in \
  "${PIERWAVE_BIN:-}" \
  "${ROOT}/target/release/pierwave-master" \
  "${ROOT}/target/debug/pierwave-master" \
  "$(pwd)/target/release/pierwave-master" \
  "$(pwd)/target/debug/pierwave-master" \
  "$(command -v pierwave-master 2>/dev/null || true)"; do
  if [ -n "${candidate}" ] && [ -x "${candidate}" ]; then BIN="${candidate}"; break; fi
done
if [ -n "${BIN}" ] && [ -x "${BIN}" ]; then
  # 旧版本的 pierwave-master 不认识这个参数，会当成「启动主控」一直阻塞在这里。
  # 所以必须限时执行，并且校验输出真的是一个 base64 公钥。
  DERIVED="$(run_with_timeout 10 "${BIN}" --derive-reality-key "${PRIV}" | head -1 || true)"
  case "${DERIVED}" in
    "" | *[!A-Za-z0-9+/=_-]*)
      warn "这个 pierwave-master 不支持 --derive-reality-key（多半是旧版本），跳过反推校验" ;;
    *)
      norm() { printf '%s' "$1" | tr -d '=' | tr '+/' '-_'; }
      if [ "$(norm "${DERIVED}")" = "$(norm "${PUB}")" ]; then
        ok "PierWave 的 publicKey 反推与 Xray 一致"
        [ "${DERIVED}" = "${PUB}" ] || warn "编码风格不同（pierwave=${DERIVED} xray=${PUB}），字节一致即可"
      else
        bad "publicKey 反推不一致：pierwave=${DERIVED} xray=${PUB}"
      fi ;;
  esac
else
  warn "找不到 pierwave-master（先跑 make build，或用 PIERWAVE_BIN 指定），跳过反推校验"
fi

SID="$(random_hex16)"
if [ -z "${SID}" ]; then bad "无法生成 REALITY shortId"; exit 1; fi

reality_probe() {
  local host="${REALITY_DEST%:*}" port="${REALITY_DEST##*:}"
  if command -v openssl >/dev/null 2>&1; then
    local output
    if ! output="$(printf '' | openssl s_client -connect "${host}:${port}" -servername "${REALITY_SNI}" -tls1_3 -alpn h2 2>&1)"; then
      return 1
    fi
    printf '%s' "${output}" | grep -q 'TLSv1.3' || return 1
    printf '%s' "${output}" | grep -q 'ALPN protocol: h2' || return 1
    return 0
  elif command -v curl >/dev/null 2>&1; then
    ( unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy
      curl -fsS --noproxy '*' --http2 -o /dev/null --connect-timeout 5 --max-time 12 "https://${REALITY_SNI}/" ) >/dev/null 2>&1 || return 1
    return 0
  fi
  # 没有探针工具时不预先 SKIP，让真实握手结果说话。
  return 0
}

run_matrix_case() {
  local dir="$1" protocol="$2" transport="$3" security="$4"
  local port_server="$5" port_socks="$6" port_api="$7"
  local fmt="uri"
  if [ $(( MATRIX_INDEX % 2 )) -eq 1 ]; then fmt="v2ray"; fi
  CASE_FMT="${fmt}"

  if ! "${HELPER_BIN}" case \
      --out-dir "${dir}" --protocol "${protocol}" --transport "${transport}" --security "${security}" \
      --server-address 127.0.0.1 --server-port "${port_server}" --socks-port "${port_socks}" --api-port "${port_api}" \
      --user-id verify --secret "${MATRIX_SECRET}" --listen 127.0.0.1 --allow-local-target \
      --tls-cert "${MATRIX_TLS_CERT}" --tls-key "${MATRIX_TLS_KEY}" --tls-pin "${MATRIX_TLS_PIN}" \
      --reality-private-key "${PRIV}" --reality-dest "${REALITY_DEST}" --reality-sni "${REALITY_SNI}" \
      --reality-short-id "${SID}" \
      >"${dir}/helper.log" 2>&1; then
    CASE_REASON="辅助生成失败：$(tail -n 1 "${dir}/helper.log" | tr '\t' ' ' | cut -c1-220)"
    return 1
  fi

  local f
  for f in server.json client-uri.json client-v2ray.json; do
    if ! "${XRAY}" run -test -c "${dir}/${f}" >"${dir}/test-${f}.log" 2>&1; then
      CASE_REASON="xray -test ${f} 失败：$(tail -n 1 "${dir}/test-${f}.log" | tr '\t' ' ' | cut -c1-220)"
      return 1
    fi
  done

  "${XRAY}" run -c "${dir}/server.json" >"${dir}/server.log" 2>&1 &
  SERVER_PID=$!
  if ! wait_listen "${port_server}" 80; then
    CASE_REASON="服务端未监听 127.0.0.1:${port_server}：$(tail -n 1 "${dir}/server.log" 2>/dev/null | cut -c1-200)"
    return 1
  fi
  if ! wait_listen "${port_api}" 50; then
    CASE_REASON="Xray API 未监听 127.0.0.1:${port_api}"
    return 1
  fi

  "${XRAY}" run -c "${dir}/client-${fmt}.json" >"${dir}/client.log" 2>&1 &
  CLIENT_PID=$!
  if ! wait_listen "${port_socks}" 80; then
    CASE_REASON="客户端 socks 未监听 127.0.0.1:${port_socks}：$(tail -n 1 "${dir}/client.log" 2>/dev/null | cut -c1-200)"
    return 1
  fi

  local response code body
  if ! response="$(socks_curl -sS --max-time 15 --socks5-hostname "127.0.0.1:${port_socks}" \
      -w $'\n%{http_code}' "http://127.0.0.1:${MATRIX_TARGET_PORT}/echo.txt" 2>"${dir}/curl.err")"; then
    CASE_REASON="SOCKS 请求失败：$(head -n 1 "${dir}/curl.err" | cut -c1-220)"
    return 1
  fi
  code="${response##*$'\n'}"
  body="${response%$'\n'*}"
  if [ "${code}" != "200" ]; then
    CASE_REASON="通过 SOCKS 访问本机目标得到 HTTP ${code}"
    return 1
  fi
  if [ "${body}" != "${MATRIX_TARGET_BODY}" ]; then
    CASE_REASON="回显内容不一致（得到 ${#body} 字节）"
    return 1
  fi
  return 0
}

run_matrix() {
  if ! command -v python3 >/dev/null 2>&1; then
    bad "矩阵需要 python3 启动本机 HTTP 目标"
    return 1
  fi
  local out="${WORK}/matrix"
  mkdir -p "${out}/www"
  MATRIX_TARGET_BODY="pierwave-xray-matrix-ok-${RANDOM}"
  printf '%s' "${MATRIX_TARGET_BODY}" >"${out}/www/echo.txt"
  if ! MATRIX_TARGET_PORT="$(pick_port)"; then bad "找不到空闲端口"; return 1; fi
  python3 -m http.server "${MATRIX_TARGET_PORT}" --bind 127.0.0.1 --directory "${out}/www" \
    >"${out}/target.log" 2>&1 &
  TARGET_PID=$!
  if ! wait_listen "${MATRIX_TARGET_PORT}" 50; then
    bad "本机 HTTP 目标没起来"; sed -n '1,10p' "${out}/target.log"; stop_pid "${TARGET_PID}"; TARGET_PID=""; return 1
  fi
  ok "本机 HTTP 目标：http://127.0.0.1:${MATRIX_TARGET_PORT}/echo.txt"

  mkdir -p "${out}/tls"
  if ! "${XRAY}" tls cert --domain=localhost --file="${out}/tls/verify" >"${out}/tls/cert.log" 2>&1; then
    bad "xray tls cert 生成证书失败"; sed -n '1,20p' "${out}/tls/cert.log"
    stop_pid "${TARGET_PID}"; TARGET_PID=""; return 1
  fi
  MATRIX_TLS_CERT="${out}/tls/verify.crt"
  MATRIX_TLS_KEY="${out}/tls/verify.key"
  if [ ! -s "${MATRIX_TLS_CERT}" ] || [ ! -s "${MATRIX_TLS_KEY}" ]; then
    bad "xray tls cert 没有写出证书/私钥文件"
    stop_pid "${TARGET_PID}"; TARGET_PID=""; return 1
  fi
  MATRIX_TLS_PIN="$("${XRAY}" tls hash --cert "${MATRIX_TLS_CERT}" 2>/dev/null \
    | awk -F': *' '/SHA256/{print $2}' | tr -d '[:space:]' || true)"
  if ! printf '%s' "${MATRIX_TLS_PIN}" | grep -Eq '^[0-9a-fA-F]{64}$'; then
    bad "无法从 xray tls hash 解析证书的 SHA-256（需要 Xray 26.2.6+）"
    stop_pid "${TARGET_PID}"; TARGET_PID=""; return 1
  fi
  ok "TLS 证书由 xray tls cert 生成（domain=localhost），客户端用 SHA-256 pin 校验"

  MATRIX_REALITY_OK=0
  if reality_probe; then
    MATRIX_REALITY_OK=1
    ok "REALITY 目标可直连（TLS1.3 + HTTP/2）：${REALITY_DEST}"
  else
    warn "REALITY 目标不可直连：${REALITY_DEST}；REALITY 组合将记录 SKIP 而不是假装通过"
  fi

  local combos_file="${out}/combos.txt"
  if ! "${HELPER_BIN}" combos >"${combos_file}"; then
    bad "读取组合矩阵失败"; stop_pid "${TARGET_PID}"; TARGET_PID=""; return 1
  fi
  local count
  count="$(grep -c . "${combos_file}" || true)"
  if [ "${count}" = "0" ]; then
    bad "组合矩阵为空"; stop_pid "${TARGET_PID}"; TARGET_PID=""; return 1
  fi
  log "矩阵：${count} 种 protocol × transport × security 组合（来自 crates/domain 的支持矩阵）"

  local summary="${WORK}/matrix-summary.tsv"
  : >"${summary}"
  local proto transport security
  while read -r proto transport security; do
    [ -n "${proto:-}" ] || continue
    MATRIX_INDEX=$((MATRIX_INDEX + 1))
    local slug="${proto}-${transport}-${security}"
    local dir="${out}/cases/${slug}"
    mkdir -p "${dir}"
    local ports port_server port_socks port_api
    local result detail=""
    if ! ports="$(pick_ports)"; then
      result="FAIL"; detail="找不到 3 个互不相同的空闲端口"
      CASE_REASON="${detail}"; bad "${slug}: ${detail}"
    else
      read -r port_server port_socks port_api <<<"${ports}"
      if [ "${security}" = "reality" ] && [ "${MATRIX_REALITY_OK}" != "1" ]; then
        result="SKIP"
        detail="REALITY 目标 ${REALITY_DEST} 无法直连（需要 TLS1.3+HTTP/2 出口），未验证该组合"
        warn "${slug}: SKIP ${detail}"
      elif run_matrix_case "${dir}" "${proto}" "${transport}" "${security}" "${port_server}" "${port_socks}" "${port_api}"; then
        result="PASS"
        detail="SOCKS→HTTP 200，回显 ${#MATRIX_TARGET_BODY} 字节；uri+v2ray 订阅可解析；实跑 ${CASE_FMT}"
        ok "${slug}: ${detail}"
      else
        result="FAIL"
        detail="${CASE_REASON:-未知失败}"
        bad "${slug}: ${detail}"
      fi
    fi
    stop_combo_processes
    detail="$(printf '%s' "${detail}" | tr '\t\n' '  ')"
    printf '%s\t%s\t%s\t%s\t%s\n' "${proto}" "${transport}" "${security}" "${result}" "${detail}" >>"${summary}"
  done <"${combos_file}"

  stop_pid "${TARGET_PID}"; TARGET_PID=""

  echo
  log "矩阵结果（Xray ${XRAY_VERSION:-未知版本}）"
  printf '  %-10s %-11s %-8s %-5s %s\n' protocol transport security result detail
  awk -F '\t' '{ printf "  %-10s %-11s %-8s %-5s %s\n", $1, $2, $3, $4, $5 }' "${summary}"

  local passed skipped failed
  passed="$(awk -F '\t' '$4=="PASS"{n++} END{print n+0}' "${summary}")"
  skipped="$(awk -F '\t' '$4=="SKIP"{n++} END{print n+0}' "${summary}")"
  failed="$(awk -F '\t' '$4=="FAIL"{n++} END{print n+0}' "${summary}")"
  echo
  log "汇总：PASS=${passed} SKIP=${skipped} FAIL=${failed} / 共 ${count}"
  if [ "${failed}" -gt 0 ] || [ "${passed}" -eq 0 ]; then
    FAILED=1
  fi
  return 0
}

if [ "${MATRIX}" = "1" ]; then
  run_matrix
  echo
  if [ "${FAILED}" = "0" ]; then
    printf '\033[32mPASS\033[0m 真实 Xray 矩阵验证完成（详见上表）\n'
  else
    printf '\033[31mFAIL\033[0m 矩阵中有组合未通过，详见上表与上面的日志\n'
  fi
  exit "${FAILED}"
fi

# ---------- 基础模式：VLESS + TCP + REALITY，保留统计计数器检查 ----------
log "基础单组合：VLESS + TCP + REALITY（真实生成器 + 真实订阅 + 真实 Xray）"
BASE_DIR="${WORK}/base"
mkdir -p "${BASE_DIR}"
if ! pick_ports >"${WORK}/base-ports" 2>/dev/null; then
  bad "找不到 3 个互不相同的空闲端口"; exit 1
fi
read -r PORT_SERVER PORT_SOCKS PORT_API <"${WORK}/base-ports"
log "端口：inbound=${PORT_SERVER} socks=${PORT_SOCKS} api=${PORT_API}（仅 127.0.0.1）"

if ! "${HELPER_BIN}" case \
    --out-dir "${BASE_DIR}" --protocol vless --transport tcp --security reality \
    --server-address 127.0.0.1 --server-port "${PORT_SERVER}" --socks-port "${PORT_SOCKS}" --api-port "${PORT_API}" \
    --user-id verify --secret "pierwave-verify-xray-base" --listen 127.0.0.1 \
    --reality-private-key "${PRIV}" --reality-dest "${REALITY_DEST}" --reality-sni "${REALITY_SNI}" \
    --reality-short-id "${SID}" \
    >"${BASE_DIR}/helper.log" 2>&1; then
  bad "基础组合的真实生成器 / 订阅生成失败"; sed -n '1,20p' "${BASE_DIR}/helper.log"; exit 1
fi
ok "服务端配置由 xray::build_config_checked_with_certs 生成；客户端配置来自真实订阅链接"

for f in server.json client-uri.json client-v2ray.json; do
  if ! "${XRAY}" run -test -c "${BASE_DIR}/${f}" >"${BASE_DIR}/test-${f}.log" 2>&1; then
    bad "xray -test ${f} 失败"; sed -n '1,20p' "${BASE_DIR}/test-${f}.log"
    exit 1
  fi
done
ok "生成的服务端配置与两种订阅链接构造的客户端配置都通过 xray -test"

log "启动服务端"
"${XRAY}" run -c "${BASE_DIR}/server.json" >"${BASE_DIR}/server.log" 2>&1 &
SERVER_PID=$!
if wait_listen "${PORT_SERVER}"; then ok "服务端已监听 127.0.0.1:${PORT_SERVER}"; else
  bad "服务端没起来"; sed -n '1,20p' "${BASE_DIR}/server.log"; exit 1
fi
if wait_listen "${PORT_API}" 30; then ok "API 已监听 127.0.0.1:${PORT_API}"; else
  bad "API 端口没有监听"; exit 1
fi

log "启动客户端（由 uri 订阅链接构造）"
"${XRAY}" run -c "${BASE_DIR}/client-uri.json" >"${BASE_DIR}/client.log" 2>&1 &
CLIENT_PID=$!
if wait_listen "${PORT_SOCKS}"; then ok "客户端 socks 已监听 127.0.0.1:${PORT_SOCKS}"; else
  bad "客户端没起来"; sed -n '1,20p' "${BASE_DIR}/client.log"; exit 1
fi

# ---------- 真握手：经 SOCKS 访问外网 204 目标 ----------
TARGETS="https://www.gstatic.com/generate_204 https://cp.cloudflare.com/generate_204"
PROXIED=0
for target in ${TARGETS}; do
  code="$(socks_curl -s -o /dev/null -w '%{http_code}' --max-time 12 \
      --socks5-hostname "127.0.0.1:${PORT_SOCKS}" "${target}" 2>/dev/null || true)"
  if [ "${code}" = "204" ] || [ "${code}" = "200" ]; then
    ok "通过节点访问 ${target} → HTTP ${code}"
    PROXIED=1
    break
  fi
done
[ "${PROXIED}" = "1" ] || bad "通过节点访问外网失败（可能这台机器本身没有外网）"

# ---------- 统计计数器 ----------
sleep 1
log "查询 Xray StatsService"
ALL_STATS="$("${XRAY}" api statsquery --server="127.0.0.1:${PORT_API}" -pattern "" 2>"${WORK}/api.log" || true)"
echo "----- 完整 stats 输出 -----"
printf '%s\n' "${ALL_STATS}" | sed -n '1,40p'
[ -s "${WORK}/api.log" ] && { echo "----- api 调用错误 -----"; sed -n '1,15p' "${WORK}/api.log"; } || true
echo "---------------------------"

if printf '%s' "${ALL_STATS}" | grep -q 'user>>>.*traffic>>>uplink'; then
  ok "user 维度计数器已产生（stats / policy / email 配置有效）"
elif printf '%s' "${ALL_STATS}" | grep -q 'inbound>>>'; then
  bad "有 inbound 计数器但没有 user 计数器：用户级统计策略没生效"
else
  bad "完全没有计数器：stats 或 api 配置有问题"
fi

# ---------- 诊断：CLI 的 -pattern 行为 ----------
PATTERNED="$("${XRAY}" api statsquery --server="127.0.0.1:${PORT_API}" -pattern "user>>>" 2>/dev/null || true)"
if printf '%s' "${PATTERNED}" | grep -q 'user>>>'; then
  ok "带 -pattern user>>> 的查询也能返回数据（agent 不传 pattern 也安全）"
else
  warn "带 -pattern user>>> 的查询返回空 —— agent 已改为不传 pattern，这是预期的"
fi

echo
if [ "${FAILED}" = "0" ]; then
  printf '\033[32mPASS\033[0m 真实 Xray 全链路验证通过\n'
else
  printf '\033[31mFAIL\033[0m 有检查项未通过，详见上面的输出\n'
fi
exit "${FAILED}"
