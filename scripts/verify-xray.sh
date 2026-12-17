#!/usr/bin/env bash
# 真机验证：用「真实生成器 + 真实订阅 + 真实 Xray」跑端到端握手。
#
# 用法 / Usage:
#   ./scripts/verify-xray.sh [--xray-bin PATH]             # 基础单组合（VLESS+TCP+REALITY + 统计）
#   ./scripts/verify-xray.sh --matrix [--xray-bin PATH]    # 28 种 protocol×transport×security 矩阵
#   ./scripts/verify-xray.sh --clients [--xray-bin PATH]   # 28 组合 × 真实 mihomo / sing-box 客户端
#       [--mihomo-bin PATH] [--singbox-bin PATH]
#   ./scripts/verify-xray.sh --test-only cfg.json          # 只校验一份已有配置
#   ./scripts/verify-xray.sh --help
#
# 无源码树（bootstrap 下载脚本 + pierwave-master 二进制后执行同一个脚本）：
#   ./scripts/verify-xray-bootstrap.sh [--matrix|--clients|--test-only ...]
# 此时配置生成由 `pierwave-master verify-xray` 自包含子命令完成，不需要源码 / cargo。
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
CLIENTS=0
TEST_ONLY=""
XRAY_BIN=""
XRAY=""
XRAY_VERSION=""
HELPER_BIN=""
HELPER_MODE=""
MIHOMO_BIN_FLAG=""
SINGBOX_BIN_FLAG=""
MIHOMO=""
SINGBOX=""
MIHOMO_VERSION=""
SINGBOX_VERSION=""
MIHOMO_HOME=""
SINGBOX_HOME=""
DOWNLOADED_MIHOMO=0
DOWNLOADED_SINGBOX=0
SCRIPT_VERSION="2026-12-17.2"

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

# REALITY 目标可以是空格/逗号分隔的候选列表：逐项做 TLS1.3+HTTP/2 预检，取第一个通过的。
# 默认不再用 www.microsoft.com（预检能过但 REALITY 握手会失败）。
REALITY_DESTS="$(printf '%s' "${VERIFY_XRAY_REALITY_DEST:-www.apple.com:443 www.example.com:443}" | tr ',' ' ')"
REALITY_DEST=""
REALITY_SNI=""
REALITY_PROBE_OK=0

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
  if [ "${DOWNLOADED_MIHOMO}" = "1" ] || [ "${DOWNLOADED_SINGBOX}" = "1" ]; then
    log "已删除临时下载的 mihomo / sing-box 二进制与配置"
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
  ./scripts/verify-xray.sh --clients [--xray-bin PATH] [--mihomo-bin PATH] [--singbox-bin PATH]
                                                       28 组合 × 真实 mihomo / sing-box 客户端
  ./scripts/verify-xray.sh --test-only cfg.json        只校验一份已有配置
  ./scripts/verify-xray.sh --help
  ./scripts/verify-xray-bootstrap.sh [同上参数]         无源码树：下载本脚本 + pierwave-master 后执行

辅助程序来源：优先用 pierwave-master 的自包含 `verify-xray` 子命令（bootstrap /
发布二进制无需源码与 cargo）；本地源码树可用 cargo 构建 verify_xray_matrix example。
可用 VERIFY_XRAY_HELPER_BIN 指定独立的 verify_xray_matrix 二进制。

矩阵每组合：真实生成器生成服务端配置 → 真实订阅渲染 uri/v2ray →
从订阅链接构造真实 Xray 客户端 → 经 SOCKS 访问本机 HTTP 目标（200 + 回显）。
Xray 26.2.6+ 的 TLS/REALITY 字段迁移已适配（pinnedPeerCertSha256 / password）。
下载依赖使用 curl 的默认代理行为，自动读取 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY。

REALITY 目标默认按 www.apple.com:443 → www.example.com:443 依次预检（TLS1.3 + HTTP/2
直连），选第一个通过的；可用 VERIFY_XRAY_REALITY_DEST（空格/逗号分隔多个候选）切换，
或 VERIFY_XRAY_REALITY_SNI 覆盖 SNI。预检全部失败会打印原因，REALITY 组合记为 SKIP。
预检通过不代表真实握手一定成功；需要直连海外 TLS 出口，并不走 HTTP 代理。

--clients 每组合：真实生成器生成服务端配置 → 真实订阅渲染 mihomo / singbox-full →
mihomo -t / sing-box check 校验 → 起真实客户端 mixed 入站 → 经 SOCKS 访问本机目标
（HTTP 200 + 回显）。原样订阅未通过的组合会再跑一次「候选修复夹具」诊断列，
只用于定位节点/传输层问题，绝不把夹具结果算作订阅 PASS。
mihomo / sing-box 不在 PATH 时按 latest release 下载到临时目录，退出时删除。
--matrix / --clients 还需要 python3（本机 HTTP 回显目标）；下载 Xray / 客户端二进制
需要 curl（可用 --xray-bin / --mihomo-bin / --singbox-bin 指定已有二进制）。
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
    --clients)
      CLIENTS=1; shift ;;
    --mihomo-bin)
      [ $# -ge 2 ] || { echo "--mihomo-bin 需要路径" >&2; exit 2; }
      MIHOMO_BIN_FLAG="$2"; shift 2 ;;
    --singbox-bin)
      [ $# -ge 2 ] || { echo "--singbox-bin 需要路径" >&2; exit 2; }
      SINGBOX_BIN_FLAG="$2"; shift 2 ;;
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
if [ "${CLIENTS}" = "1" ] && { [ -n "${TEST_ONLY}" ] || [ "${MATRIX}" = "1" ]; }; then
  echo "--clients 不能与 --matrix / --test-only 同时使用" >&2
  exit 2
fi
if [ "${CLIENTS}" != "1" ] && { [ -n "${MIHOMO_BIN_FLAG}" ] || [ -n "${SINGBOX_BIN_FLAG}" ]; }; then
  echo "--mihomo-bin / --singbox-bin 只能与 --clients 一起使用" >&2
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

github_latest_release_asset() {
  local repo="$1" pattern="$2" meta="$3"
  if ! curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 \
      "https://api.github.com/repos/${repo}/releases/latest" -o "${meta}"; then
    return 1
  fi
  python3 - "${meta}" "${pattern}" <<'PY'
import json
import re
import sys

with open(sys.argv[1], "r", encoding="utf-8") as handle:
    release = json.load(handle)
pattern = re.compile(sys.argv[2])
for asset in release.get("assets", []):
    if pattern.fullmatch(asset.get("name", "")):
        print(asset.get("browser_download_url", ""))
        break
PY
}

find_mihomo() {
  if [ -n "${MIHOMO_BIN_FLAG}" ]; then
    if [ ! -x "${MIHOMO_BIN_FLAG}" ]; then bad "指定的 mihomo 不可执行：${MIHOMO_BIN_FLAG}"; return 1; fi
    MIHOMO="${MIHOMO_BIN_FLAG}"
    ok "使用指定的 mihomo：${MIHOMO}"
  elif command -v mihomo >/dev/null 2>&1; then
    MIHOMO="$(command -v mihomo)"
    ok "使用系统已安装的 mihomo：${MIHOMO}"
  else
    local pattern
    case "$(uname -s)/$(uname -m)" in
      Darwin/arm64) pattern='mihomo-darwin-arm64-v[0-9][0-9.]*\.gz' ;;
      Darwin/x86_64) pattern='mihomo-darwin-amd64-v[0-9][0-9.]*\.gz' ;;
      Linux/x86_64) pattern='mihomo-linux-amd64-v[0-9][0-9.]*\.gz' ;;
      Linux/aarch64|Linux/arm64) pattern='mihomo-linux-arm64-v[0-9][0-9.]*\.gz' ;;
      *) bad "不支持的平台：$(uname -s)/$(uname -m)"; return 1 ;;
    esac
    log "系统没有 mihomo，临时下载 latest release（${pattern}）"
    local url=""
    if ! url="$(github_latest_release_asset MetaCubeX/mihomo "${pattern}" "${WORK}/mihomo-release.json")" || [ -z "${url}" ]; then
      bad "无法从 GitHub 解析 mihomo latest release 资源（给代理环境变量或 --mihomo-bin）"; return 1
    fi
    log "下载：${url}"
    if ! curl -fsSL --retry 2 --connect-timeout 15 --max-time 300 "${url}" -o "${WORK}/mihomo.gz"; then
      bad "mihomo 下载失败"; return 1
    fi
    if command -v gunzip >/dev/null 2>&1; then
      gunzip -c "${WORK}/mihomo.gz" > "${WORK}/mihomo"
    else
      python3 -c 'import gzip,shutil,sys; shutil.copyfileobj(gzip.open(sys.argv[1]), open(sys.argv[2],"wb"))' \
        "${WORK}/mihomo.gz" "${WORK}/mihomo"
    fi
    chmod +x "${WORK}/mihomo"
    MIHOMO="${WORK}/mihomo"
    DOWNLOADED_MIHOMO=1
  fi
  MIHOMO_VERSION="$("${MIHOMO}" -v 2>&1 | head -1 || true)"
  if [ -z "${MIHOMO_VERSION}" ]; then MIHOMO_VERSION="未知版本 / unknown"; fi
  ok "真实 mihomo：${MIHOMO_VERSION}"
}

find_singbox() {
  if [ -n "${SINGBOX_BIN_FLAG}" ]; then
    if [ ! -x "${SINGBOX_BIN_FLAG}" ]; then bad "指定的 sing-box 不可执行：${SINGBOX_BIN_FLAG}"; return 1; fi
    SINGBOX="${SINGBOX_BIN_FLAG}"
    ok "使用指定的 sing-box：${SINGBOX}"
  elif command -v sing-box >/dev/null 2>&1; then
    SINGBOX="$(command -v sing-box)"
    ok "使用系统已安装的 sing-box：${SINGBOX}"
  else
    local pattern
    case "$(uname -s)/$(uname -m)" in
      Darwin/arm64) pattern='sing-box-[0-9][0-9.]*-darwin-arm64\.tar\.gz' ;;
      Darwin/x86_64) pattern='sing-box-[0-9][0-9.]*-darwin-amd64\.tar\.gz' ;;
      Linux/x86_64) pattern='sing-box-[0-9][0-9.]*-linux-amd64\.tar\.gz' ;;
      Linux/aarch64|Linux/arm64) pattern='sing-box-[0-9][0-9.]*-linux-arm64\.tar\.gz' ;;
      *) bad "不支持的平台：$(uname -s)/$(uname -m)"; return 1 ;;
    esac
    log "系统没有 sing-box，临时下载 latest release（${pattern}）"
    local url=""
    if ! url="$(github_latest_release_asset SagerNet/sing-box "${pattern}" "${WORK}/singbox-release.json")" || [ -z "${url}" ]; then
      bad "无法从 GitHub 解析 sing-box latest release 资源（给代理环境变量或 --singbox-bin）"; return 1
    fi
    log "下载：${url}"
    if ! curl -fsSL --retry 2 --connect-timeout 15 --max-time 300 "${url}" -o "${WORK}/sing-box.tar.gz"; then
      bad "sing-box 下载失败"; return 1
    fi
    mkdir -p "${WORK}/singbox-dist"
    if ! tar -xzf "${WORK}/sing-box.tar.gz" -C "${WORK}/singbox-dist"; then
      bad "sing-box 压缩包解压失败"; return 1
    fi
    local candidate
    for candidate in "${WORK}"/singbox-dist/*/sing-box; do
      if [ -x "${candidate}" ]; then SINGBOX="${candidate}"; break; fi
    done
    if [ -z "${SINGBOX:-}" ] || [ ! -x "${SINGBOX}" ]; then
      bad "sing-box 压缩包里找不到 sing-box 可执行文件"; return 1
    fi
    chmod +x "${SINGBOX}"
    DOWNLOADED_SINGBOX=1
  fi
  SINGBOX_VERSION="$("${SINGBOX}" version 2>/dev/null | head -1 || true)"
  if [ -z "${SINGBOX_VERSION}" ]; then SINGBOX_VERSION="未知版本 / unknown"; fi
  ok "真实 sing-box：${SINGBOX_VERSION}"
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

# 取 count 个互不相同的空闲端口（空格分隔）。--clients 需要 server/api/2×mixed/socks。
pick_many_ports() {
  local count="$1" attempt i p ports ok
  for attempt in $(seq 1 30); do
    ports=""
    ok=1
    for i in $(seq 1 "${count}"); do
      p="$(pick_port)" || { ok=0; break; }
      case " ${ports} " in
        *" ${p} "*) ok=0; break ;;
      esac
      ports="${ports} ${p}"
    done
    if [ "${ok}" = "1" ]; then
      printf '%s\n' "${ports# }"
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

# ---------- 验证辅助程序：优先用 master 自包含子命令，其次源码树 example ----------

# 依次尝试：显式指定 → 脚本所在仓库 → 当前目录 → PATH
find_master() {
  BIN=""
  local candidate
  for candidate in \
    "${PIERWAVE_BIN:-}" \
    "${ROOT}/target/release/pierwave-master" \
    "${ROOT}/target/debug/pierwave-master" \
    "$(pwd)/target/release/pierwave-master" \
    "$(pwd)/target/debug/pierwave-master" \
    "$(command -v pierwave-master 2>/dev/null || true)"; do
    if [ -n "${candidate}" ] && [ -x "${candidate}" ]; then BIN="${candidate}"; break; fi
  done
}

# 探测 pierwave-master 是否带自包含 `verify-xray` 子命令。旧版不认识这个参数时
# 会直接启动主控并阻塞，所以限时执行，并在临时目录里运行（旧版可能在那里建库）。
MASTER_HELPER_STATE=""
master_has_verify_helper() {
  if [ "${MASTER_HELPER_STATE}" = "yes" ]; then return 0; fi
  if [ "${MASTER_HELPER_STATE}" = "no" ]; then return 1; fi
  MASTER_HELPER_STATE="no"
  if [ -z "${BIN:-}" ] || [ ! -x "${BIN}" ]; then return 1; fi
  local out=""
  out="$( cd "${WORK}" 2>/dev/null && \
    run_with_timeout 10 env \
      PIERWAVE_ADDR="127.0.0.1:0" \
      PIERWAVE_DB="sqlite://${WORK}/helper-probe.db?mode=rwc" \
      "${BIN}" verify-xray combos 2>/dev/null | head -1 || true )"
  case "${out}" in
    "vless "*) MASTER_HELPER_STATE="yes"; return 0 ;;
  esac
  return 1
}

# 源码树里的生成器 / 辅助程序源文件是否比 BIN 新？是则这个 master 可能不是当前
# 源码的构建产物（本地开发常见），优先从源码构建 example 避免测到旧生成器。
master_helper_is_stale() {
  [ -n "${BIN:-}" ] || return 0
  if [ -d "${ROOT}/crates/domain/src" ] || [ -d "${ROOT}/crates/master/src" ]; then
    local newer=""
    newer="$(find "${ROOT}/crates/domain/src" "${ROOT}/crates/master/src" \
      -type f -newer "${BIN}" -print 2>/dev/null | head -1 || true)"
    if [ -n "${newer}" ]; then return 0; fi
  fi
  local file
  for file in "${ROOT}/Cargo.toml" "${ROOT}/Cargo.lock"; do
    if [ -f "${file}" ] && [ "${file}" -nt "${BIN}" ]; then return 0; fi
  done
  return 1
}

# 旧路径：从源码树构建 verify_xray_matrix example（需要源码 + cargo）。
build_helper_example() {
  local source="${ROOT}/crates/domain/examples/verify_xray_matrix.rs"
  if [ ! -f "${source}" ]; then
    warn "找不到验证辅助 example：${source}（无源码树；需要带 verify-xray 子命令的 pierwave-master）"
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
    warn "找不到 cargo，无法构建验证辅助 example（设置 CARGO 或安装 Rust 工具链；或用带 verify-xray 子命令的 pierwave-master）"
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

ensure_helper() {
  HELPER_MODE=""
  if [ -n "${VERIFY_XRAY_HELPER_BIN:-}" ]; then
    if [ -x "${VERIFY_XRAY_HELPER_BIN}" ]; then
      HELPER_BIN="${VERIFY_XRAY_HELPER_BIN}"
      HELPER_MODE="standalone"
      ok "使用指定的验证辅助二进制：${HELPER_BIN}"
      return 0
    fi
    warn "VERIFY_XRAY_HELPER_BIN 不可执行：${VERIFY_XRAY_HELPER_BIN}；忽略它继续查找"
  fi

  # 1) master 自包含子命令（未过期时优先）：bootstrap / 发布二进制只需它。
  if [ -n "${BIN:-}" ] && [ -x "${BIN}" ] && ! master_helper_is_stale \
      && master_has_verify_helper; then
    HELPER_BIN="${BIN}"
    HELPER_MODE="master"
    ok "使用 pierwave-master 自包含验证辅助子命令：${BIN} verify-xray ..."
    return 0
  fi

  # 2) 源码树 + cargo：构建 example（本地开发 / 旧版 master 的兼容路径）。
  if build_helper_example; then
    HELPER_MODE="standalone"
    return 0
  fi

  # 3) 源码构建不可用时，仍可用带子命令的 master（可能不是当前源码的产物）。
  if [ -n "${BIN:-}" ] && [ -x "${BIN}" ] && master_has_verify_helper; then
    HELPER_BIN="${BIN}"
    HELPER_MODE="master"
    warn "源码树 / cargo 无法构建 example，改用 pierwave-master 自包含子命令：${BIN}（可能不是当前源码）"
    return 0
  fi

  warn "找不到可用的验证辅助程序：需要带 verify-xray 子命令的 pierwave-master，或在源码树中用 cargo 构建 example"
  return 1
}

run_helper() {
  if [ "${HELPER_MODE}" = "master" ]; then
    "${HELPER_BIN}" verify-xray "$@"
  else
    "${HELPER_BIN}" "$@"
  fi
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

find_master
if ! ensure_helper; then
  bad "验证辅助程序不可用：请用带 verify-xray 子命令的 pierwave-master，或源码树 + cargo 构建 example（bootstrap 不提供源码树 / cargo）"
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
  local dest="${1:-${REALITY_DEST}}" sni="${2:-${REALITY_SNI}}"
  local host="${dest%:*}" port="${dest##*:}"
  if command -v openssl >/dev/null 2>&1; then
    local output
    if ! output="$(printf '' | openssl s_client -connect "${host}:${port}" -servername "${sni}" -tls1_3 -alpn h2 2>&1)"; then
      return 1
    fi
    printf '%s' "${output}" | grep -q 'TLSv1.3' || return 1
    printf '%s' "${output}" | grep -q 'ALPN protocol: h2' || return 1
    return 0
  elif command -v curl >/dev/null 2>&1; then
    ( unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy
      curl -fsS --noproxy '*' --http2 -o /dev/null --connect-timeout 5 --max-time 12 "https://${sni}/" ) >/dev/null 2>&1 || return 1
    return 0
  fi
  # 没有探针工具时不预先 SKIP，让真实握手结果说话。
  return 0
}

# 预检候选并选定 REALITY_DEST；探测失败（无直连 TLS1.3+HTTP/2）时给出可操作提示。
select_reality_target() {
  local dest sni
  REALITY_PROBE_OK=0
  for dest in ${REALITY_DESTS}; do
    sni="${VERIFY_XRAY_REALITY_SNI:-${dest%:*}}"
    if reality_probe "${dest}" "${sni}"; then
      REALITY_DEST="${dest}"
      REALITY_SNI="${sni}"
      REALITY_PROBE_OK=1
      ok "REALITY 目标可直连（TLS1.3 + HTTP/2）：${REALITY_DEST}"
      return 0
    fi
    warn "REALITY 目标预检失败（需要直连 TLS1.3 + HTTP/2 出口）：${dest}（SNI ${sni}）；尝试下一个候选"
  done
  dest="${REALITY_DESTS%% *}"
  REALITY_DEST="${dest}"
  REALITY_SNI="${VERIFY_XRAY_REALITY_SNI:-${dest%:*}}"
  warn "所有 REALITY 目标预检都失败：${REALITY_DESTS}；REALITY 组合将记录 SKIP。可用 VERIFY_XRAY_REALITY_DEST 指定可直连的 TLS1.3+HTTP/2 目标（例如 www.apple.com:443）。"
  return 0
}

select_reality_target

run_matrix_case() {
  local dir="$1" protocol="$2" transport="$3" security="$4"
  local port_server="$5" port_socks="$6" port_api="$7"
  local fmt="uri"
  if [ $(( MATRIX_INDEX % 2 )) -eq 1 ]; then fmt="v2ray"; fi
  CASE_FMT="${fmt}"

  if ! run_helper case \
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
  if [ "${REALITY_PROBE_OK}" = "1" ]; then
    MATRIX_REALITY_OK=1
    ok "REALITY 目标可直连（TLS1.3 + HTTP/2）：${REALITY_DEST}"
  else
    warn "REALITY 目标不可直连：${REALITY_DEST}；REALITY 组合将记录 SKIP 而不是假装通过"
  fi

  local combos_file="${out}/combos.txt"
  if ! run_helper combos >"${combos_file}"; then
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

# ---------- 真实 mihomo / sing-box 客户端矩阵 ----------

# 从一份客户端日志里取最有信息量的一行（去掉 ANSI 颜色，截断）。
client_log_error() {
  python3 - "$1" <<'PY'
import re
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8", errors="replace") as handle:
        text = handle.read()
except OSError:
    text = ""
lines = [re.sub(r"\x1b\[[0-9;]*m", "", line).strip() for line in text.splitlines()]
lines = [line for line in lines if line]
hits = [line for line in lines if ("level=error" in line or "level=fatal" in line
                                  or "FATAL" in line or "ERROR" in line)]
line = hits[-1] if hits else (lines[-1] if lines else "")
print(line[:300])
PY
}

client_curl_check() {
  local port="$1" dir="$2" label="$3"
  local response code body
  if ! response="$(socks_curl -sS --max-time 15 --socks5-hostname "127.0.0.1:${port}" \
      -w $'\n%{http_code}' "http://127.0.0.1:${MATRIX_TARGET_PORT}/echo.txt" \
      2>"${dir}/curl-${label}.err")"; then
    CASE_REASON="经 ${label} SOCKS 请求本机目标失败：$(head -n 1 "${dir}/curl-${label}.err" | cut -c1-220)"
    return 1
  fi
  code="${response##*$'\n'}"
  body="${response%$'\n'*}"
  if [ "${code}" != "200" ]; then
    CASE_REASON="经 ${label} SOCKS 访问本机目标得到 HTTP ${code}"
    return 1
  fi
  if [ "${body}" != "${MATRIX_TARGET_BODY}" ]; then
    CASE_REASON="经 ${label} 回显内容不一致（得到 ${#body} 字节）"
    return 1
  fi
  return 0
}

run_mihomo_config() {
  local dir="$1" port="$2" config="$3" label="$4"
  if ! "${MIHOMO}" -d "${MIHOMO_HOME}" -t -f "${config}" >"${dir}/${label}-test.log" 2>&1; then
    CASE_REASON="${label}: mihomo -t 失败：$(client_log_error "${dir}/${label}-test.log")"
    return 1
  fi
  "${MIHOMO}" -d "${MIHOMO_HOME}" -f "${config}" >"${dir}/${label}.log" 2>&1 &
  CLIENT_PID=$!
  if ! wait_listen "${port}" 100; then
    CASE_REASON="${label}: mihomo 未监听 127.0.0.1:${port}：$(client_log_error "${dir}/${label}.log")"
    stop_pid "${CLIENT_PID}"; CLIENT_PID=""
    return 1
  fi
  if ! client_curl_check "${port}" "${dir}" "${label}"; then
    CASE_REASON="${CASE_REASON}；$(client_log_error "${dir}/${label}.log")"
    stop_pid "${CLIENT_PID}"; CLIENT_PID=""
    return 1
  fi
  stop_pid "${CLIENT_PID}"; CLIENT_PID=""
  return 0
}

run_singbox_config() {
  local dir="$1" port="$2" config="$3" label="$4"
  if ! "${SINGBOX}" check -c "${config}" -D "${SINGBOX_HOME}" >"${dir}/${label}-check.log" 2>&1; then
    CASE_REASON="${label}: sing-box check 失败：$(client_log_error "${dir}/${label}-check.log")"
    return 1
  fi
  "${SINGBOX}" run -c "${config}" -D "${SINGBOX_HOME}" >"${dir}/${label}.log" 2>&1 &
  CLIENT_PID=$!
  if ! wait_listen "${port}" 100; then
    CASE_REASON="${label}: sing-box 未监听 127.0.0.1:${port}：$(client_log_error "${dir}/${label}.log")"
    stop_pid "${CLIENT_PID}"; CLIENT_PID=""
    return 1
  fi
  if ! client_curl_check "${port}" "${dir}" "${label}"; then
    CASE_REASON="${CASE_REASON}；$(client_log_error "${dir}/${label}.log")"
    stop_pid "${CLIENT_PID}"; CLIENT_PID=""
    return 1
  fi
  stop_pid "${CLIENT_PID}"; CLIENT_PID=""
  return 0
}

# mihomo 客户端能力上的不支持（不是配置写错，也不等于订阅 bug）：
#   * xhttp 只有 VLESS 出站实现（adapter/outbound/vless.go；vmess/trojan 无 xhttp）；
#   * Trojan 出站固定走 TLS，没有 trojan + none 的明文模式。
# 命中时记 SKIP 并写明原因，不算 PASS。
mihomo_skip_reason() {
  local proto="$1" transport="$2" security="$3"
  if [ "${transport}" = "xhttp" ] && [ "${proto}" != "vless" ]; then
    echo "SKIP: mihomo 仅 VLESS 支持 xhttp，${proto} 无 xhttp 出站（订阅仍写出了该节点）"
    return 0
  fi
  if [ "${proto}" = "trojan" ] && [ "${security}" = "none" ]; then
    echo "SKIP: mihomo 的 Trojan 出站固定走 TLS，不支持 trojan + none"
    return 0
  fi
  echo ""
  return 0
}

# 候选修复夹具（只在 strict 失败后运行，仅用于定位根因，不计入订阅 PASS）。
# 加 mihomo 客户端字段：REALITY 的 support-x25519mlkem768、xhttp-opts.path、
# httpupgrade 的 ws + ws-opts.v2ray-http-upgrade 编码。
write_mihomo_diag_config() {
  local dir="$1" transport="$2" security="$3" path=""
  if [ "${transport}" = "xhttp" ] || [ "${transport}" = "httpupgrade" ]; then
    if ! path="$(python3 - "${dir}/subscription.uri" <<'PY'
import base64
import json
import sys
import urllib.parse

line = open(sys.argv[1], encoding="utf-8").read().strip().splitlines()[0]
if line.startswith("vmess://"):
    payload = line[len("vmess://"):]
    payload += "=" * (-len(payload) % 4)
    print(json.loads(base64.b64decode(payload)).get("path") or "/")
else:
    query = urllib.parse.parse_qs(urllib.parse.urlparse(line).query)
    print(query.get("path", ["/"])[0])
PY
    )"; then
      CASE_REASON="无法从 subscription.uri 解析 ${transport} 的 path"
      return 1
    fi
  fi
  if ! python3 - "${dir}/client-mihomo.yaml" "${dir}/client-mihomo-fixture.yaml" \
      "${transport}" "${security}" "${path}" <<'PY'
import json
import sys

source, dest, transport, security, path = sys.argv[1:6]
with open(source, "r", encoding="utf-8") as handle:
    text = handle.read()
if security == "reality":
    marker = "    reality-opts:\n"
    if marker not in text:
        raise SystemExit("reality-opts missing")
    text = text.replace(marker, marker + "      support-x25519mlkem768: true\n", 1)
if transport == "xhttp":
    marker = "    network: xhttp\n"
    if marker not in text:
        raise SystemExit("network xhttp missing")
    text = text.replace(marker, marker + "    xhttp-opts:\n      path: " + json.dumps(path) + "\n", 1)
if transport == "httpupgrade":
    old = ("    network: httpupgrade\n    httpupgrade-opts:\n      path: "
           + json.dumps(path) + "\n")
    new = ("    network: ws\n    ws-opts:\n      path: " + json.dumps(path)
           + "\n      v2ray-http-upgrade: true\n")
    if old not in text:
        raise SystemExit("httpupgrade block missing")
    text = text.replace(old, new, 1)
with open(dest, "w", encoding="utf-8") as handle:
    handle.write(text)
PY
  then
    CASE_REASON="mihomo 候选修复夹具生成失败"
    return 1
  fi
  return 0
}

# 候选修复夹具：移除已删除的 geoip/geosite 规则字段、补 route.default_domain_resolver、
# 去掉指向空 direct 出站的 DNS detour、shadowsocks 类型改成 sing-box 的 "shadowsocks"、
# vmess+TLS 默认 security=auto 改成具体的 aes-128-gcm。同样只用于诊断，不算订阅 PASS。
write_singbox_diag_config() {
  local dir="$1"
  if ! python3 - "${dir}/client-singbox-full.json" "${dir}/client-singbox-fixture.json" <<'PY'
import json
import sys

source, dest = sys.argv[1:3]
with open(source, "r", encoding="utf-8") as handle:
    document = json.load(handle)
route = document.setdefault("route", {})
rules = route.get("rules")
if isinstance(rules, list):
    route["rules"] = [
        rule for rule in rules
        if not (isinstance(rule, dict) and ("geoip" in rule or "geosite" in rule))
    ]
servers = document.get("dns", {}).get("servers", [])
if not route.get("default_domain_resolver"):
    for server in servers:
        if server.get("tag"):
            route["default_domain_resolver"] = server["tag"]
            break
for server in servers:
    if server.get("detour") == "direct":
        server.pop("detour", None)
for outbound in document.get("outbounds", []):
    if not isinstance(outbound, dict):
        continue
    if outbound.get("type") == "ss":
        outbound["type"] = "shadowsocks"
    if outbound.get("type") == "vmess":
        tls = outbound.get("tls")
        if (isinstance(tls, dict) and tls.get("enabled")
                and outbound.get("security", "auto") == "auto"):
            outbound["security"] = "aes-128-gcm"
with open(dest, "w", encoding="utf-8") as handle:
    json.dump(document, handle, indent=2)
    handle.write("\n")
PY
  then
    CASE_REASON="sing-box 候选修复夹具生成失败"
    return 1
  fi
  return 0
}

# mihomo 的 GEOIP 规则要 MMDB；mihomo 自己的下载不走 curl 的代理环境，
# 这里用 curl（可走代理）预置到临时 -d 目录，纯基础设施，不改订阅。
prepare_mihomo_geoip() {
  MIHOMO_HOME="${WORK}/mihomo-home"
  SINGBOX_HOME="${WORK}/singbox-home"
  mkdir -p "${MIHOMO_HOME}" "${SINGBOX_HOME}"
  local db="${WORK}/geoip.metadb"
  if [ -n "${VERIFY_CLIENTS_GEOIP_MMDB:-}" ]; then
    if [ -s "${VERIFY_CLIENTS_GEOIP_MMDB}" ]; then
      cp "${VERIFY_CLIENTS_GEOIP_MMDB}" "${db}"
    else
      warn "VERIFY_CLIENTS_GEOIP_MMDB 不可读，改为下载 geoip.metadb"
    fi
  fi
  if [ ! -s "${db}" ]; then
    log "预置 mihomo 的 GeoIP 数据库 geoip.metadb（临时目录，退出时删除）"
    local part="${WORK}/geoip.metadb.part"
    if curl -fsSL --retry 2 --connect-timeout 15 --max-time 240 \
        "https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.metadb" \
        -o "${part}" && [ -s "${part}" ]; then
      mv "${part}" "${db}"
    else
      rm -f "${part}"
      warn "geoip.metadb 下载失败；mihomo -t 可能会因缺 MMDB 而失败（可设 VERIFY_CLIENTS_GEOIP_MMDB）"
    fi
  fi
  if [ -s "${db}" ]; then
    cp "${db}" "${MIHOMO_HOME}/geoip.metadb"
    ok "mihomo GeoIP 数据库已预置"
  fi
}

setup_clients_fixtures() {
  local out="$1"
  if ! command -v python3 >/dev/null 2>&1; then
    bad "客户端矩阵需要 python3 启动本机 HTTP 目标"; return 1
  fi
  mkdir -p "${out}/www"
  MATRIX_TARGET_BODY="pierwave-xray-clients-ok-${RANDOM}"
  printf '%s' "${MATRIX_TARGET_BODY}" >"${out}/www/echo.txt"
  if ! MATRIX_TARGET_PORT="$(pick_port)"; then bad "找不到空闲端口"; return 1; fi
  python3 -m http.server "${MATRIX_TARGET_PORT}" --bind 127.0.0.1 --directory "${out}/www" \
    >"${out}/target.log" 2>&1 &
  TARGET_PID=$!
  if ! wait_listen "${MATRIX_TARGET_PORT}" 50; then
    bad "本机 HTTP 目标没起来"; sed -n '1,10p' "${out}/target.log"; return 1
  fi
  ok "本机 HTTP 目标：http://127.0.0.1:${MATRIX_TARGET_PORT}/echo.txt"

  mkdir -p "${out}/tls"
  if ! "${XRAY}" tls cert --domain=localhost --file="${out}/tls/verify" >"${out}/tls/cert.log" 2>&1; then
    bad "xray tls cert 生成证书失败"; sed -n '1,20p' "${out}/tls/cert.log"; return 1
  fi
  MATRIX_TLS_CERT="${out}/tls/verify.crt"
  MATRIX_TLS_KEY="${out}/tls/verify.key"
  if [ ! -s "${MATRIX_TLS_CERT}" ] || [ ! -s "${MATRIX_TLS_KEY}" ]; then
    bad "xray tls cert 没有写出证书/私钥文件"; return 1
  fi
  MATRIX_TLS_PIN="$("${XRAY}" tls hash --cert "${MATRIX_TLS_CERT}" 2>/dev/null \
    | awk -F': *' '/SHA256/{print $2}' | tr -d '[:space:]' || true)"
  if ! printf '%s' "${MATRIX_TLS_PIN}" | grep -Eq '^[0-9a-fA-F]{64}$'; then
    bad "无法从 xray tls hash 解析证书的 SHA-256（需要 Xray 26.2.6+）"; return 1
  fi
  ok "TLS 证书由 xray tls cert 生成（domain=localhost）"

  MATRIX_REALITY_OK=0
  if [ "${REALITY_PROBE_OK}" = "1" ]; then
    MATRIX_REALITY_OK=1
    ok "REALITY 目标可直连（TLS1.3 + HTTP/2）：${REALITY_DEST}"
  else
    warn "REALITY 目标不可直连：${REALITY_DEST}；REALITY 组合将记录 SKIP 而不是假装通过"
  fi
  return 0
}

run_clients() {
  if ! command -v python3 >/dev/null 2>&1; then
    bad "客户端矩阵需要 python3"; return 1
  fi
  find_mihomo || return 1
  find_singbox || return 1

  local out="${WORK}/clients"
  if ! setup_clients_fixtures "${out}"; then
    stop_pid "${TARGET_PID}"; TARGET_PID=""
    return 1
  fi
  prepare_mihomo_geoip

  local combos_file="${out}/combos.txt"
  if ! run_helper combos >"${combos_file}"; then
    bad "读取组合矩阵失败"; stop_pid "${TARGET_PID}"; TARGET_PID=""; return 1
  fi
  local count
  count="$(grep -c . "${combos_file}" || true)"
  if [ "${count}" = "0" ]; then
    bad "组合矩阵为空"; stop_pid "${TARGET_PID}"; TARGET_PID=""; return 1
  fi
  log "客户端矩阵：${count} 种组合 × mihomo / sing-box = $(( count * 2 )) 个用例"

  local summary="${WORK}/clients-summary.tsv"
  : >"${summary}"
  local proto transport security
  while read -r proto transport security; do
    [ -n "${proto:-}" ] || continue
    local slug="${proto}-${transport}-${security}"
    local dir="${out}/cases/${slug}"
    mkdir -p "${dir}"
    local ports port_server port_api port_mihomo port_singbox port_socks
    if ! ports="$(pick_many_ports 5)"; then
      local msg="找不到 5 个互不相同的空闲端口"
      bad "${slug}: ${msg}"
      printf '%s\t%s\t%s\tmihomo\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${msg}" >>"${summary}"
      printf '%s\t%s\t%s\tsingbox\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${msg}" >>"${summary}"
      FAILED=1
      continue
    fi
    read -r port_server port_api port_mihomo port_singbox port_socks <<<"${ports}"

    if ! run_helper client-case \
        --out-dir "${dir}" --protocol "${proto}" --transport "${transport}" --security "${security}" \
        --server-address 127.0.0.1 --server-port "${port_server}" --socks-port "${port_socks}" --api-port "${port_api}" \
        --mihomo-port "${port_mihomo}" --singbox-port "${port_singbox}" \
        --user-id verify --secret "${MATRIX_SECRET}" --listen 127.0.0.1 --allow-local-target \
        --tls-cert "${MATRIX_TLS_CERT}" --tls-key "${MATRIX_TLS_KEY}" --tls-pin "${MATRIX_TLS_PIN}" \
        --reality-private-key "${PRIV}" --reality-dest "${REALITY_DEST}" --reality-sni "${REALITY_SNI}" \
        --reality-short-id "${SID}" \
        >"${dir}/helper.log" 2>&1; then
      local helper_err="helper 生成失败：$(tail -n 1 "${dir}/helper.log" | tr '\t' ' ' | cut -c1-220)"
      bad "${slug}: ${helper_err}"
      printf '%s\t%s\t%s\tmihomo\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${helper_err}" >>"${summary}"
      printf '%s\t%s\t%s\tsingbox\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${helper_err}" >>"${summary}"
      FAILED=1
      continue
    fi

    if ! "${XRAY}" run -test -c "${dir}/server.json" >"${dir}/test-server.log" 2>&1; then
      local server_err="xray -test server.json 失败：$(tail -n 1 "${dir}/test-server.log" | tr '\t' ' ' | cut -c1-220)"
      bad "${slug}: ${server_err}"
      printf '%s\t%s\t%s\tmihomo\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${server_err}" >>"${summary}"
      printf '%s\t%s\t%s\tsingbox\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${server_err}" >>"${summary}"
      FAILED=1
      continue
    fi
    "${XRAY}" run -c "${dir}/server.json" >"${dir}/server.log" 2>&1 &
    SERVER_PID=$!
    if ! wait_listen "${port_server}" 80; then
      local server_err="服务端未监听 127.0.0.1:${port_server}：$(tail -n 1 "${dir}/server.log" | cut -c1-220)"
      bad "${slug}: ${server_err}"
      printf '%s\t%s\t%s\tmihomo\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${server_err}" >>"${summary}"
      printf '%s\t%s\t%s\tsingbox\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${server_err}" >>"${summary}"
      FAILED=1
      stop_pid "${SERVER_PID}"; SERVER_PID=""
      continue
    fi
    if ! wait_listen "${port_api}" 50; then
      local server_err="Xray API 未监听 127.0.0.1:${port_api}"
      bad "${slug}: ${server_err}"
      printf '%s\t%s\t%s\tmihomo\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${server_err}" >>"${summary}"
      printf '%s\t%s\t%s\tsingbox\tFAIL\tFAIL\t%s\n' "${proto}" "${transport}" "${security}" "${server_err}" >>"${summary}"
      FAILED=1
      stop_pid "${SERVER_PID}"; SERVER_PID=""
      continue
    fi

    local mihomo_exported=0 singbox_exported=0 meta
    if ! meta="$(python3 - "${dir}/clients.json" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    document = json.load(handle)
print(1 if document["mihomo"]["exported"] else 0,
      1 if document["singbox"]["exported"] else 0)
PY
    )"; then
      meta="0 0"
    fi
    read -r mihomo_exported singbox_exported <<<"${meta}"

    local result diag detail reason mihomo_skip
    mihomo_skip="$(mihomo_skip_reason "${proto}" "${transport}" "${security}")"

    # ---- mihomo（原样订阅） ----
    if [ "${mihomo_exported}" != "1" ]; then
      result="SKIP"; diag="SKIP"
      detail="SKIP: mihomo 订阅导出器没有写出该节点"
      warn "${slug} mihomo: ${detail}"
    elif [ -n "${mihomo_skip}" ]; then
      result="SKIP"; diag="SKIP"
      detail="${mihomo_skip}"
      warn "${slug} mihomo: ${detail}"
    elif [ "${security}" = "reality" ] && [ "${MATRIX_REALITY_OK}" != "1" ]; then
      result="SKIP"; diag="SKIP"
      detail="SKIP: REALITY 目标 ${REALITY_DEST} 无法直连（需要 TLS1.3+HTTP/2 出口），未验证该组合"
      warn "${slug} mihomo: ${detail}"
    elif run_mihomo_config "${dir}" "${port_mihomo}" "${dir}/client-mihomo.yaml" "mihomo"; then
      result="PASS"; diag="PASS"
      detail="mihomo -t 通过；SOCKS→HTTP 200，回显 ${#MATRIX_TARGET_BODY} 字节"
      ok "${slug} mihomo: ${detail}"
    else
      result="FAIL"; detail="${CASE_REASON:-未知失败}"
      if write_mihomo_diag_config "${dir}" "${transport}" "${security}"; then
        if run_mihomo_config "${dir}" "${port_mihomo}" "${dir}/client-mihomo-fixture.yaml" "mihomo-fixture"; then
          diag="PASS"
          detail="${detail}；候选修复夹具（补 reality ML-KEM 开关、xhttp path、httpupgrade ws 编码）实跑通过"
        else
          diag="FAIL"
          detail="${detail}；候选修复夹具仍失败：${CASE_REASON}"
        fi
      else
        diag="FAIL"
        detail="${detail}；候选修复夹具生成失败：${CASE_REASON}"
      fi
      bad "${slug} mihomo: ${detail}"
    fi
    detail="$(printf '%s' "${detail}" | tr '\t\n' '  ')"
    printf '%s\t%s\t%s\tmihomo\t%s\t%s\t%s\n' \
      "${proto}" "${transport}" "${security}" "${result}" "${diag}" "${detail}" >>"${summary}"

    # ---- sing-box（原样订阅） ----
    if [ "${singbox_exported}" != "1" ]; then
      result="SKIP"; diag="SKIP"
      detail="SKIP: sing-box 导出器跳过该节点（不支持 ${transport} 传输层）"
      warn "${slug} singbox: ${detail}"
    elif [ "${security}" = "reality" ] && [ "${MATRIX_REALITY_OK}" != "1" ]; then
      result="SKIP"; diag="SKIP"
      detail="SKIP: REALITY 目标 ${REALITY_DEST} 无法直连（需要 TLS1.3+HTTP/2 出口），未验证该组合"
      warn "${slug} singbox: ${detail}"
    elif run_singbox_config "${dir}" "${port_singbox}" "${dir}/client-singbox-full.json" "singbox"; then
      result="PASS"; diag="PASS"
      detail="sing-box check 通过；SOCKS→HTTP 200，回显 ${#MATRIX_TARGET_BODY} 字节"
      ok "${slug} singbox: ${detail}"
    else
      result="FAIL"; detail="${CASE_REASON:-未知失败}"
      if write_singbox_diag_config "${dir}"; then
        if run_singbox_config "${dir}" "${port_singbox}" "${dir}/client-singbox-fixture.json" "singbox-fixture"; then
          diag="PASS"
          detail="${detail}；候选修复夹具（去 geoip 规则 / 补 default_domain_resolver / 去 DNS direct detour / 修 vmess TLS security / 修 ss 类型）实跑通过"
        else
          diag="FAIL"
          detail="${detail}；候选修复夹具仍失败：${CASE_REASON}"
        fi
      else
        diag="FAIL"
        detail="${detail}；候选修复夹具生成失败：${CASE_REASON}"
      fi
      bad "${slug} singbox: ${detail}"
    fi
    detail="$(printf '%s' "${detail}" | tr '\t\n' '  ')"
    printf '%s\t%s\t%s\tsingbox\t%s\t%s\t%s\n' \
      "${proto}" "${transport}" "${security}" "${result}" "${diag}" "${detail}" >>"${summary}"

    stop_pid "${SERVER_PID}"; SERVER_PID=""
    stop_pid "${CLIENT_PID}"; CLIENT_PID=""
  done <"${combos_file}"

  stop_pid "${TARGET_PID}"; TARGET_PID=""

  echo
  log "客户端矩阵结果（Xray ${XRAY_VERSION:-未知版本}；mihomo ${MIHOMO_VERSION}；sing-box ${SINGBOX_VERSION}）"
  printf '  %-10s %-11s %-8s %-7s %-6s %-6s %s\n' protocol transport security client strict diag detail
  awk -F '\t' '{ printf "  %-10s %-11s %-8s %-7s %-6s %-6s %s\n", $1, $2, $3, $4, $5, $6, $7 }' "${summary}"

  local passed skipped failed client diag_passed diag_failed
  for client in mihomo singbox; do
    passed="$(awk -F '\t' -v c="${client}" '$4==c && $5=="PASS"{n++} END{print n+0}' "${summary}")"
    skipped="$(awk -F '\t' -v c="${client}" '$4==c && $5=="SKIP"{n++} END{print n+0}' "${summary}")"
    failed="$(awk -F '\t' -v c="${client}" '$4==c && $5=="FAIL"{n++} END{print n+0}' "${summary}")"
    diag_passed="$(awk -F '\t' -v c="${client}" '$4==c && $6=="PASS"{n++} END{print n+0}' "${summary}")"
    diag_failed="$(awk -F '\t' -v c="${client}" '$4==c && $6=="FAIL"{n++} END{print n+0}' "${summary}")"
    echo
    log "${client} 原样订阅：PASS=${passed} SKIP=${skipped} FAIL=${failed} / 共 ${count}"
    log "${client} 候选修复夹具诊断（仅供定位）：PASS=${diag_passed} FAIL=${diag_failed}"
    if [ "${failed}" -gt 0 ] || [ "${passed}" -eq 0 ]; then
      FAILED=1
    fi
  done
  return 0
}

if [ "${CLIENTS}" = "1" ]; then
  run_clients
  echo
  if [ "${FAILED}" = "0" ]; then
    printf '\033[32mPASS\033[0m 真实 mihomo / sing-box 客户端验证完成（详见上表）\n'
  else
    printf '\033[31mFAIL\033[0m 客户端矩阵有未通过项，详见上表与上面的日志\n'
  fi
  exit "${FAILED}"
fi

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

if ! run_helper case \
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
