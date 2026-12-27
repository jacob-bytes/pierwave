#!/usr/bin/env bash
# PierWave master one-click installer (systemd mode).
#
#   (umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/install.sh -o "$TMP" && sudo bash "$TMP" install)
#   ./install.sh upgrade --version v0.6.0
#
# Everything this script creates is removed by `uninstall`, except the data directory
# (kept unless you pass --purge) and an Xray binary installed via --with-xray.
set -euo pipefail

# 保存调用参数，供 require_root 提示“用 sudo 重跑”时带上原命令/选项。
ORIGINAL_ARGS=("$@")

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
readonly AGENT_CACHE_DIR="${DATA_DIR}/agent-cache"
readonly UNIT_DIR="${PREFIX}/etc/systemd/system"
readonly UNIT_PATH="${UNIT_DIR}/${SERVICE_NAME}.service"
readonly OPT_DIR="${PREFIX}/opt/pierwave"
readonly RELEASES_DIR="${OPT_DIR}/releases"
readonly CURRENT_LINK="${OPT_DIR}/current"
readonly WEB_ROOT="${OPT_DIR}/web"
readonly WEB_DIR="${WEB_ROOT}/dist"
readonly AGENT_DIST_DIR="${OPT_DIR}/agent-dist"
readonly BACKUP_ROOT="${OPT_DIR}/backups"
readonly XRAY_BIN_PATH="${BIN_DIR}/xray"
readonly INSTALL_LOCK_FILE="${OPT_DIR}/.install.lock"
readonly INSTALL_LOCK_DIR="${OPT_DIR}/.install-lock.d"
readonly SYSTEMCTL="${PIERWAVE_SYSTEMCTL:-systemctl}"
readonly REPO="jacob-bytes/pierwave"
readonly INSTALL_URL="https://raw.githubusercontent.com/${REPO}/main/scripts/install.sh"
# 发布产物下载根；测试时指向本地目录（curl 支持 file://）
readonly RELEASE_BASE="${PIERWAVE_RELEASE_BASE:-https://github.com/${REPO}/releases/download}"
readonly RELEASE_PUBKEY="7jv3o9IbYpCPIrQyVEyxDph66U8A0Q0NspkoK1cY/RE="
# --schema-compat was added in 0.20.0. Older target binaries do not know the
# flag and would start the service, so their probe is skipped deterministically
# instead of waiting for the timeout. Tests can override this only to exercise
# the timeout fallback with synthetic old version numbers.
readonly SCHEMA_COMPAT_MIN_VERSION="${PIERWAVE_SCHEMA_COMPAT_MIN_VERSION:-0.20.0}"
# Releases from this version on default to the SPA embedded in pierwave-master
# (the `embed-web` feature). New releases no longer publish a web tarball at
# all: the workflow only builds it as an internal artifact for embedding. Older
# releases (<0.20.5) may still ship pierwave-web-<tag>.tar.gz, and the legacy
# install path / explicit --web-archive stays supported for them.
readonly EMBEDDED_WEB_FROM_VERSION="0.20.5"
# Number of version directories kept after a successful install/upgrade. The
# active current target and the previous target needed for rollback always win.
readonly RELEASE_KEEP_DEFAULT="5"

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
# 哈希直接内联：install.sh 常被下载为单文件脚本后执行，此时仓库里的
# realm-checksums.txt 并不存在；内联值才是真正的信任锚点。
readonly REALM_SHA256_X86_64="b1cc335547bea8bb2a88178bef12ec7f2363e36200e7ea1d4e1e67627929bf65"
readonly REALM_SHA256_AARCH64="f4c0318dd86854da483dcb7645b4f39cae2cc3f91c688fef969d53220b949488"

readonly DEFAULT_PORT="8787"
# Secure default: listen on loopback only. The panel must sit behind an HTTPS
# reverse proxy; a non-loopback --bind is explicit and prints a security warning.
readonly DEFAULT_BIND="127.0.0.1"

VERSION=""
PURGE=0
MAINTENANCE=0
RESTORE_DB=0
WORK_DIR=""
PORT="${DEFAULT_PORT}"
PORT_EXPLICIT=0
BIND="${DEFAULT_BIND}"
BIND_EXPLICIT=0
API_PROBE_MODE=""
API_PROBE_ENDPOINT=""
API_PROBE_HTTP_CODE="000"
ADMIN_PASSWORD=""
WEB_ARCHIVE="${PIERWAVE_WEB_ARCHIVE:-}"
AGENT_VERSION="${PIERWAVE_AGENT_VERSION:-}"
WITH_XRAY="${PIERWAVE_WITH_XRAY:-0}"
WEB_STAGE=""
AGENT_STAGE=""
UPGRADE_STATE="idle"
UPGRADE_BACKUP_DIR=""
UPGRADE_BACKUP_DB_PRESENT=0
UPGRADE_BACKUP_WAL_PRESENT=0
UPGRADE_BACKUP_SHM_PRESENT=0
UPGRADE_PREV_VERSION=""
UPGRADE_TARGET_VERSION=""
UPGRADE_SCHEMA_COMPAT=""
UPGRADE_SCHEMA_BREAKING=0
INSTALL_STATE="idle"
INSTALL_WAS_EXISTING=0
INSTALL_HAD_BINARY=0
INSTALL_PREV_VERSION=""
INSTALL_BACKUP_DIR=""
INSTALL_BACKUP_DB_PRESENT=0
INSTALL_BACKUP_WAL_PRESENT=0
INSTALL_BACKUP_SHM_PRESENT=0
INSTALL_BACKUP_CONFIG_PRESENT=0
INSTALL_SCHEMA_COMPAT=""
INSTALL_SCHEMA_BREAKING=0
BACKUP_DIR=""
BACKUP_DB_PRESENT=0
BACKUP_WAL_PRESENT=0
BACKUP_SHM_PRESENT=0
BACKUP_CONFIG_PRESENT=0
ROLLBACK_MIGRATED_SAVED=0
ROLLBACK_MIGRATED_PATH=""
SCHEMA_COMPAT_RESULT="breaking"
SCHEMA_COMPAT_DETAIL="probe did not run"
BINARY_STATE_RECORDED=0
BIN_PREV_EXISTS=0
BIN_PREV_IS_SYMLINK=0
BIN_PREV_LINK_TARGET=""
CURRENT_PREV_EXISTS=0
CURRENT_PREV_IS_SYMLINK=0
CURRENT_PREV_TARGET=""
RELEASE_DIR=""
INSTALL_LOCK_HELD=0
INSTALL_LOCK_KIND=""
INSTALL_LOCK_PATH=""

# ---------------------------------------------------------------- logging
function cleanup_work() {
  if [ -n "${WORK_DIR}" ] && [ -d "${WORK_DIR}" ]; then rm -rf "${WORK_DIR}"; fi
}

# `upgrade` 一旦开始改动安装（替换二进制 / 前端 / unit、启动新版本），
# 任何未预期的退出（set -e、die、健康检查失败）都要走回滚；回滚结束前
# 不能删除 WORK_DIR 里保存的旧版本快照。
function on_exit() {
  if [ "${UPGRADE_STATE:-idle}" = "applying" ]; then
    rollback_upgrade || true
  fi
  if [ "${INSTALL_STATE:-idle}" = "applying" ]; then
    rollback_install || true
  fi
  cleanup_work
  # Only call the release helper after it has been defined (early prefix
  # validation can die before the function-definition section is reached).
  if [ "${INSTALL_LOCK_HELD:-0}" = "1" ]; then
    release_install_lock || true
  fi
}
trap on_exit EXIT

function log_info()  { printf '\033[36m==>\033[0m %s\n' "$*"; }
function log_ok()    { printf '  \033[32mok\033[0m %s\n' "$*"; }
function log_warn()  { printf '  \033[33mwarn\033[0m %s\n' "$*"; }
function log_error() { printf '\033[31mERROR\033[0m %s\n' "$*" >&2; }
function die()       { log_error "$*"; exit 1; }

# ---------------------------------------------------------------- helpers
function safe_install_command() {
  cat <<EOF
(umask 077; TMP=\$(mktemp) || exit 1; trap 'rm -f "\$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL "${INSTALL_URL}" -o "\$TMP" && sudo bash "\$TMP" install)
EOF
}

function require_root() {
  # 测试模式全部落在临时前缀里，不需要也不应该用 root 跑
  [ "${TEST_MODE}" = "1" ] && return 0
  if [ "$(id -u)" -ne 0 ]; then
    log_error "This script must run as root. / 此脚本需要 root 权限。"
    local redo="sudo bash $(printf '%q ' "$0" ${ORIGINAL_ARGS[@]+"${ORIGINAL_ARGS[@]}"})"
    log_error "Re-run the downloaded script with sudo: ${redo%/} / 请用 sudo 重新运行已下载的脚本：${redo%/}"
    log_error "Or download it safely and run it / 或安全下载后运行："
    safe_install_command >&2
    exit 1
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

# ---------------------------------------------------------------- install lock
#
# install / upgrade 互斥：有 util-linux flock 时用 flock（进程退出自动释放）；
# macOS 等没有 flock 时退回 mkdir 原子锁。锁都放在 root 管理的
# ${OPT_DIR} 下（不占用 /tmp 这种共享路径），mkdir 锁目录 0700、pid 文件 0600。
# 持锁失败立即退出（不等待）；mkdir 锁记录持有者 PID，死进程留下的锁会被
# 自动清理，PID 被复用的极端情况在错误提示里给出手动清理命令。

function install_lock_pid_from_dir() {
  local lockdir="$1" holder=""
  [ -r "${lockdir}/pid" ] || return 1
  IFS= read -r holder < "${lockdir}/pid" || true
  holder="$(printf '%s' "${holder}" | tr -d '[:space:]')"
  case "${holder}" in
    ''|*[!0-9]*) return 1 ;;
  esac
  printf '%s' "${holder}"
  return 0
}

function install_lock_held_detail() {
  local holder="$1"
  if [ -n "${holder}" ]; then
    printf 'lock %s, holder PID %s' "${INSTALL_LOCK_PATH}" "${holder}"
  else
    printf 'lock %s' "${INSTALL_LOCK_PATH}"
  fi
}

function die_install_lock_held() {
  local holder="${1:-}" manual="${2:-}" detail
  detail="$(install_lock_held_detail "${holder}")"
  die "Another PierWave install/upgrade is already running (${detail}). Wait for it to finish and rerun; this run changed nothing. / 另一个 PierWave 安装/升级任务正在运行（${detail}）。请等待该任务结束后重跑；本次运行未改动任何文件。${manual:+ ${manual}}"
}

function acquire_install_lock() {
  [ "${INSTALL_LOCK_HELD:-0}" = "1" ] && return 0
  assert_confined "${OPT_DIR}"
  if ! install -d -m 0755 "${OPT_DIR}" 2>/dev/null; then
    die "Could not create ${OPT_DIR} for the install lock. / 无法创建安装锁目录 ${OPT_DIR}。"
  fi

  local mode="${PIERWAVE_INSTALL_LOCK_MODE:-auto}" use_flock=0 holder=""
  case "${mode}" in
    auto)
      # util-linux flock's fd mode relies on Linux open-file-description lock
      # semantics; on macOS (even with a third-party flock binary) use the
      # portable mkdir lock instead.
      if [ "$(uname -s)" = "Linux" ] && command -v flock >/dev/null 2>&1; then use_flock=1; fi
      ;;
    flock)
      command -v flock >/dev/null 2>&1 \
        || die "PIERWAVE_INSTALL_LOCK_MODE=flock requires the flock command, which was not found. / PIERWAVE_INSTALL_LOCK_MODE=flock 需要 flock 命令，但未找到。"
      use_flock=1
      ;;
    mkdir) use_flock=0 ;;
    *)
      die "Invalid PIERWAVE_INSTALL_LOCK_MODE='${mode}'; use auto, flock or mkdir. / 非法 PIERWAVE_INSTALL_LOCK_MODE='${mode}'；请使用 auto、flock 或 mkdir。"
      ;;
  esac

  if [ "${use_flock}" = "1" ]; then
    if [ -L "${INSTALL_LOCK_FILE}" ] || { [ -e "${INSTALL_LOCK_FILE}" ] && [ ! -f "${INSTALL_LOCK_FILE}" ]; }; then
      die "Install lock path ${INSTALL_LOCK_FILE} exists but is not a regular file; refusing to use it. / 安装锁路径 ${INSTALL_LOCK_FILE} 存在但不是普通文件；拒绝使用。"
    fi
    # 用 >> 打开，避免在拿到锁之前截断别的持锁进程写下的 PID。
    if ! exec 9>>"${INSTALL_LOCK_FILE}"; then
      die "Could not open the install lock file ${INSTALL_LOCK_FILE}. / 无法打开安装锁文件 ${INSTALL_LOCK_FILE}。"
    fi
    if ! chmod 0600 "${INSTALL_LOCK_FILE}" 2>/dev/null; then
      die "Could not set ${INSTALL_LOCK_FILE} to mode 0600. / 无法把安装锁文件 ${INSTALL_LOCK_FILE} 设为 0600。"
    fi
    if ! flock -n 9; then
      holder="$(head -n 1 "${INSTALL_LOCK_FILE}" 2>/dev/null | tr -d '[:space:]' || true)"
      case "${holder}" in ''|*[!0-9]*) holder="" ;; esac
      INSTALL_LOCK_HELD=0
      INSTALL_LOCK_PATH="${INSTALL_LOCK_FILE}"
      die_install_lock_held "${holder}"
    fi
    INSTALL_LOCK_HELD=1
    INSTALL_LOCK_KIND="flock"
    INSTALL_LOCK_PATH="${INSTALL_LOCK_FILE}"
    printf '%s\n' "$$" > "${INSTALL_LOCK_FILE}" 2>/dev/null || true
    return 0
  fi

  local waited=0 stale="${INSTALL_LOCK_DIR}.stale.$$" moved_holder=""
  while :; do
    if mkdir -m 0700 "${INSTALL_LOCK_DIR}" 2>/dev/null; then
      chmod 0700 "${INSTALL_LOCK_DIR}" 2>/dev/null || true
      if (umask 077; printf '%s\n' "$$" > "${INSTALL_LOCK_DIR}/pid") 2>/dev/null; then
        INSTALL_LOCK_HELD=1
        INSTALL_LOCK_KIND="mkdir"
        INSTALL_LOCK_PATH="${INSTALL_LOCK_DIR}"
        return 0
      fi
      rm -rf "${INSTALL_LOCK_DIR}" 2>/dev/null || true
      die "Could not write the install lock owner file in ${INSTALL_LOCK_DIR}. / 无法写入安装锁持有者文件 ${INSTALL_LOCK_DIR}/pid。"
    fi
    if [ -L "${INSTALL_LOCK_DIR}" ] || { [ -e "${INSTALL_LOCK_DIR}" ] && [ ! -d "${INSTALL_LOCK_DIR}" ]; }; then
      die "Install lock path ${INSTALL_LOCK_DIR} exists but is not a directory (symlinks are refused); remove it manually if no installer is running. / 安装锁路径 ${INSTALL_LOCK_DIR} 存在但不是目录（拒绝符号链接）；若确认没有安装器在运行，请手动清理。"
    fi
    if [ ! -d "${INSTALL_LOCK_DIR}" ]; then
      # 目录刚被其他进程释放/清理，立刻重试。
      continue
    fi
    holder="$(install_lock_pid_from_dir "${INSTALL_LOCK_DIR}" || true)"
    if [ -n "${holder}" ]; then
      if kill -0 "${holder}" 2>/dev/null; then
        INSTALL_LOCK_PATH="${INSTALL_LOCK_DIR}"
        die_install_lock_held "${holder}" "If that PID was reused and no installer is running, remove the stale lock: rm -rf '${INSTALL_LOCK_DIR}'. / 若该 PID 已被复用且确认没有安装器在运行，可手动清除残留锁：rm -rf '${INSTALL_LOCK_DIR}'。"
      fi
      log_warn "Removing stale install lock ${INSTALL_LOCK_DIR} left by PID ${holder} (process is no longer running) / 正在清除残留安装锁 ${INSTALL_LOCK_DIR}（PID ${holder} 已不存在）"
    elif [ "${waited}" -lt 20 ]; then
      # mkdir 成功后写 pid 之前有极短窗口；给新持有者约 1 秒时间写好 owner。
      waited=$((waited + 1))
      sleep 0.05
      continue
    else
      log_warn "Removing stale install lock ${INSTALL_LOCK_DIR} with no valid owner PID after 1s / 安装锁 ${INSTALL_LOCK_DIR} 1 秒内没有有效持有者 PID，按残留锁清除"
    fi

    rm -rf "${stale}" 2>/dev/null || true
    assert_confined "${stale}"
    # 原子改名抢占残留锁，避免两个等待者同时 rm -rf 时删掉别人的新锁。
    if ! mv "${INSTALL_LOCK_DIR}" "${stale}" 2>/dev/null; then
      waited=0
      sleep 0.05
      continue
    fi
    # 改名后重新看一眼：若原持有者恰在此刻写好了仍然存活的 PID，把锁还回去。
    moved_holder="$(install_lock_pid_from_dir "${stale}" || true)"
    if [ -n "${moved_holder}" ] && kill -0 "${moved_holder}" 2>/dev/null; then
      if mv "${stale}" "${INSTALL_LOCK_DIR}" 2>/dev/null; then
        INSTALL_LOCK_PATH="${INSTALL_LOCK_DIR}"
        die_install_lock_held "${moved_holder}"
      fi
      die "Install lock ${stale} belongs to live PID ${moved_holder} but could not be restored to ${INSTALL_LOCK_DIR}. Verify no installer is running before removing it manually. / 安装锁 ${stale} 属于仍在运行的 PID ${moved_holder}，但无法恢复到 ${INSTALL_LOCK_DIR}；请确认没有安装器在运行后再手动清理。"
    fi
    rm -rf "${stale}" 2>/dev/null || true
    waited=0
  done
}

function release_install_lock() {
  [ "${INSTALL_LOCK_HELD:-0}" = "1" ] || return 0
  local kind="${INSTALL_LOCK_KIND:-}" path="${INSTALL_LOCK_PATH:-}" holder=""
  INSTALL_LOCK_HELD=0
  INSTALL_LOCK_KIND=""
  INSTALL_LOCK_PATH=""
  if [ "${kind}" = "flock" ]; then
    # 关闭 fd 9 即释放；锁文件本身保留，避免 unlink 后出现两个 inode 的“双锁”。
    exec 9>&- 2>/dev/null || true
    return 0
  fi
  if [ "${kind}" = "mkdir" ] && [ -n "${path}" ]; then
    holder="$(install_lock_pid_from_dir "${path}" || true)"
    if [ -n "${holder}" ] && [ "${holder}" != "$$" ]; then
      log_warn "Install lock ${path} is owned by PID ${holder}, not this process; not removing it. / 安装锁 ${path} 已属于 PID ${holder}，本进程不删除它。"
      return 0
    fi
    if [ -d "${path}" ] && [ ! -L "${path}" ]; then
      rm -f "${path}/pid" 2>/dev/null || true
      if ! rmdir "${path}" 2>/dev/null; then
        rm -rf "${path}" 2>/dev/null || true
      fi
    fi
  fi
  return 0
}

function detect_target() {
  case "$(uname -m)" in
    x86_64|amd64)   printf 'x86_64-unknown-linux-musl' ;;
    aarch64|arm64)  printf 'aarch64-unknown-linux-musl' ;;
    *) die "Unsupported architecture: $(uname -m). Supported: x86_64, aarch64" ;;
  esac
}

function download() {
  local url="$1" out="$2" err code rc=0
  log_info "Downloading ${url}"
  err="$(mktemp)"
  # 不加 -f：HTTP 错误的响应体会留在 ${out}，这里显示状态与响应体；
  # file:// 本地镜像成功时 http_code 是 000，按 URL scheme 判断。
  code="$(curl -sSL --retry 3 --connect-timeout 15 -o "${out}" -w '%{http_code}' "${url}" 2>"${err}")" || rc=$?
  if [ "${rc}" -eq 0 ]; then
    case "${url}:${code}" in
      file://*|*:2??)
        rm -f "${err}"
        return 0
        ;;
    esac
  fi
  log_error "Download failed: ${url} (HTTP ${code:-000}, curl exit ${rc}) / 下载失败（HTTP ${code:-000}，curl 退出码 ${rc}）"
  if [ -s "${out}" ]; then
    log_error "Response body / 响应体: $(head -c 2048 "${out}")"
  fi
  if [ -s "${err}" ]; then
    log_error "curl: $(head -c 1024 "${err}")"
  fi
  rm -f "${err}"
  die "Download failed: ${url}
Check network access, or set HTTPS_PROXY, or download the file manually and rerun with --file.
请检查网络 / HTTPS_PROXY，或手动下载后用 --file 指定。"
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
# `upgrade` / `status` / `restart` 不带 `--port` / `--bind` 时必须沿用现有安装的
# 地址，不能固定探 8787/127.0.0.1。来源优先级：显式 --bind/--port > systemd unit
# 的 Environment=PIERWAVE_ADDR（含 drop-in；systemd 里 Environment= 覆盖
# EnvironmentFile）> env 文件里的 PIERWAVE_ADDR > 安装器进程的 PIERWAVE_ADDR >
# 默认值（127.0.0.1:8787）。IPv6 在 PIERWAVE_ADDR 里必须写成 `[::1]:8787`；
# 旧安装可能留下的裸 `::1:8787` 也能解析并用于探测，但新安装一律写方括号形式。
function env_addr_from_file() {
  local file="$1" raw
  [ -r "${file}" ] || return 1
  raw="$(sed -n 's/^[[:space:]]*PIERWAVE_ADDR[[:space:]]*=[[:space:]]*//p' "${file}" | tail -1)"
  [ -n "${raw}" ] || return 1
  raw="$(printf '%s' "${raw}" | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
  printf '%s' "${raw}"
}

# 拆分 `host:port`：支持 `[::1]:8787`、`127.0.0.1:8787` 与旧安装的裸 `::1:8787`
#（最后一个冒号是端口分隔符）。输出 `host port`；host 不带方括号。
function addr_host_port() {
  local addr="$1" host port
  case "${addr}" in
    \[*\]:*)
      host="${addr#\[}"
      host="${host%%\]*}"
      port="${addr##*\]:}"
      ;;
    *:*)
      host="${addr%:*}"
      port="${addr##*:}"
      ;;
    *) return 1 ;;
  esac
  host="$(printf '%s' "${host}" | sed -e 's/^\[//' -e 's/\]$//')"
  [ -n "${host}" ] || return 1
  case "${port}" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ "${port}" -ge 1 ] && [ "${port}" -le 65535 ]; then
    printf '%s %s' "${host}" "${port}"
    return 0
  fi
  return 1
}

function port_from_addr() {
  local parsed
  parsed="$(addr_host_port "$1")" || return 1
  printf '%s' "${parsed##* }"
}

function unit_addr_from_file() {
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

function unit_addr() {
  # 主 unit 之后再读 `<unit>.d/*.conf` drop-in；后出现的覆盖先出现的。
  local unit="$1" file found="" value
  for file in "${unit}" "${unit}.d"/*.conf; do
    [ -r "${file}" ] || continue
    value="$(unit_addr_from_file "${file}" || true)"
    if [ -n "${value}" ]; then
      found="${value}"
    fi
  done
  [ -n "${found}" ] || return 1
  printf '%s' "${found}"
}

# 当前安装实际生效的 `host port`（systemd unit > env 文件）。
function configured_addr() {
  local candidate parsed file
  candidate="$(unit_addr "${UNIT_PATH}" || true)"
  if [ -n "${candidate}" ] && parsed="$(addr_host_port "${candidate}")"; then
    printf '%s' "${parsed}"
    return 0
  fi
  for file in "${ENV_FILE}" "${OPT_DIR}/pierwave.env"; do
    candidate="$(env_addr_from_file "${file}" || true)"
    if [ -n "${candidate}" ] && parsed="$(addr_host_port "${candidate}")"; then
      printf '%s' "${parsed}"
      return 0
    fi
  done
  return 1
}

# 把显式参数 / 已配置地址 / 默认值合并进 BIND 与 PORT（只覆盖非显式字段）。
function resolve_addr() {
  local cfg host port
  cfg="$(configured_addr || true)"
  [ -n "${cfg}" ] || return 0
  host="${cfg%% *}"
  port="${cfg##* }"
  if [ "${BIND_EXPLICIT}" = "0" ] && [ -n "${host}" ]; then
    BIND="${host}"
  fi
  if [ "${PORT_EXPLICIT}" = "0" ] && [ -n "${port}" ]; then
    PORT="${port}"
  fi
  return 0
}

# 兼容旧调用点：解析端口的同时也解析绑定地址。
function resolve_port() {
  resolve_addr
}

# ---------------------------------------------------------------- bind address helpers

function is_ipv4() {
  local ip="$1" a b c d extra part
  case "${ip}" in
    ''|*[!0-9.]*) return 1 ;;
  esac
  IFS=. read -r a b c d extra <<< "${ip}"
  [ -n "${a}" ] && [ -n "${b}" ] && [ -n "${c}" ] && [ -n "${d}" ] && [ -z "${extra}" ] || return 1
  for part in "${a}" "${b}" "${c}" "${d}"; do
    case "${part}" in
      ''|*[!0-9]*) return 1 ;;
      0) ;;
      0*) return 1 ;;
    esac
    [ "${#part}" -le 3 ] || return 1
    [ "$((10#${part}))" -le 255 ] || return 1
  done
  return 0
}

# 输出一个不含 `::` 的 IPv6 片段里的组数；非法时返回 1。
function ipv6_group_count() {
  local segment="$1" rest part count=0
  case "${segment}" in
    :*|*:) return 1 ;;
  esac
  if [ -z "${segment}" ]; then
    printf '0'
    return 0
  fi
  rest="${segment}"
  while :; do
    case "${rest}" in
      *:*) part="${rest%%:*}"; rest="${rest#*:}" ;;
      *) part="${rest}"; rest="" ;;
    esac
    case "${part}" in
      ''|*[!0-9a-fA-F]*) return 1 ;;
    esac
    [ "${#part}" -le 4 ] || return 1
    count=$((count + 1))
    [ -n "${rest}" ] || break
  done
  printf '%s' "${count}"
}

function is_ipv6() {
  local ip="$1" v4tail prefix left right lc rc total
  case "${ip}" in
    *:*) ;;
    *) return 1 ;;
  esac
  case "${ip}" in
    *[!0-9a-fA-F:.]*) return 1 ;;
    *:::*) return 1 ;;
    *::*::*) return 1 ;;
  esac
  # 末尾允许内嵌 IPv4（如 ::ffff:127.0.0.1），按两个 16 位组计入。
  if [[ "${ip}" == *.* ]]; then
    v4tail="${ip##*:}"
    prefix="${ip%:*}"
    is_ipv4 "${v4tail}" || return 1
    ip="${prefix}:0:0"
  fi
  case "${ip}" in
    *::*)
      left="${ip%%::*}"
      right="${ip#*::}"
      lc="$(ipv6_group_count "${left}")" || return 1
      rc="$(ipv6_group_count "${right}")" || return 1
      total=$((lc + rc))
      [ "${total}" -le 7 ] || return 1
      ;;
    *)
      total="$(ipv6_group_count "${ip}")" || return 1
      [ "${total}" -eq 8 ] || return 1
      ;;
  esac
  return 0
}

# `--bind` 只接受不带端口的 IPv4/IPv6（主机名会被主控的 SocketAddr 解析拒绝）。
# 输出规范化的裸地址（IPv6 去掉方括号）；非法值直接以双语错误退出。
function normalize_bind_value() {
  local value="$1" host
  case "${value}" in
    '')
      die "Invalid --bind: address is empty. Use an IPv4/IPv6 address without a port, e.g. 127.0.0.1, 10.0.0.5, ::1 / --bind 不能为空：请填写不带端口的 IPv4/IPv6 地址，例如 127.0.0.1、10.0.0.5、::1"
      ;;
    \[*\])
      host="${value#\[}"
      host="${host%\]}"
      ;;
    *\[*|*\]*)
      die "Invalid --bind '${value}': square brackets may only wrap a full IPv6 address ([::1]); ports belong to --port. / --bind '${value}' 不合法：方括号只能包住完整的 IPv6 地址（如 [::1]）；端口请用 --port。"
      ;;
    *)
      host="${value}"
      ;;
  esac
  case "${host}" in
    *:*)
      is_ipv6 "${host}" || die "Invalid --bind '${value}': not a valid IPv6 address without a port (write ::1 or [::1]; use --port for the port). / --bind '${value}' 不合法：不是不带端口的有效 IPv6 地址（地址写 ::1 或 [::1]；端口请用 --port）。"
      ;;
    *)
      is_ipv4 "${host}" || die "Invalid --bind '${value}': expected an IPv4/IPv6 address without a port, e.g. 127.0.0.1, 10.0.0.5, ::1. Hostnames are not supported by PIERWAVE_ADDR. / --bind '${value}' 不合法：需要不带端口的 IPv4/IPv6 地址（例如 127.0.0.1、10.0.0.5、::1）；PIERWAVE_ADDR 不支持主机名。"
      ;;
  esac
  printf '%s' "${host}"
}

function normalize_port_value() {
  local value="$1" port
  case "${value}" in
    ''|*[!0-9]*)
      die "Invalid --port '${value}': expected an integer between 1 and 65535. / --port '${value}' 不合法：需要 1–65535 的整数。"
      ;;
  esac
  port=$((10#${value}))
  if [ "${port}" -lt 1 ] || [ "${port}" -gt 65535 ]; then
    die "Invalid --port '${value}': expected an integer between 1 and 65535. / --port '${value}' 不合法：需要 1–65535 的整数。"
  fi
  printf '%s' "${port}"
}

# 写入 env / 展示用的绑定地址：保留原样，IPv6 加方括号（通配地址不映射）。
function bind_addr_text() {
  local host="$1"
  case "${host}" in
    \[*\]) printf '%s' "${host}" ;;
    *:*) printf '[%s]' "${host}" ;;
    *) printf '%s' "${host}" ;;
  esac
}

# 供 URL 使用的 host：通配地址探测回环，IPv6 加方括号。
function url_host_for_bind() {
  local host="$1"
  case "${host}" in
    0.0.0.0) printf '127.0.0.1' ;;
    ::) printf '[::1]' ;;
    \[*\]) printf '%s' "${host}" ;;
    *:*) printf '[%s]' "${host}" ;;
    *) printf '%s' "${host}" ;;
  esac
}

function format_addr() {
  printf '%s:%s' "$(bind_addr_text "${BIND}")" "${PORT}"
}

function bind_is_loopback() {
  local host="$1"
  case "${host}" in
    127.*) return 0 ;;
    ::1) return 0 ;;
    ::ffff:127.*) return 0 ;;
    *) return 1 ;;
  esac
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

# Returns 0 when $1 >= $2, comparing dot-separated numeric segments.
function version_ge() {
  ! version_gt "$2" "$1"
}

function installed_version() {
  if [ -x "${BIN_PATH}" ]; then
    "${BIN_PATH}" --version 2>/dev/null | head -1 || true
  fi
}

# ---------------------------------------------------------------- versioned release layout
#
# 布局：/opt/pierwave/releases/<version>/pierwave-master 是不可变的版本目录，
# /opt/pierwave/current 是指向当前版本目录的符号链接，/usr/local/bin/pierwave-master
# 是指向 current/pierwave-master 的符号链接。升级只新增版本目录并原子切换 current，
# 回滚只切回旧 current / 旧 BIN_PATH 链接（绝不在版本目录里覆盖文件）。

function release_id_is_valid() {
  local id="$1"
  [ -n "${id}" ] || return 1
  [ "${#id}" -le 64 ] || return 1
  case "${id}" in
    .*|-*|*..*|*[!A-Za-z0-9._-]*) return 1 ;;
  esac
  return 0
}

# 版本字符串会直接成为 releases/ 下的目录名：只允许安全字符，拒绝 /、..、绝对路径等。
function assert_release_version() {
  local version="$1"
  if ! release_id_is_valid "${version}"; then
    die "Invalid release version '${version}': only letters, digits, '.', '_' and '-' are allowed; no '/', '..', leading '.' or '-', max 64 characters. Nothing was changed. / 非法版本字符串 '${version}'：只允许字母、数字、'.'、'_'、'-'，禁止 '/'、'..' 与以 '.'/'-' 开头，最长 64 字符；本次未改动任何文件。"
  fi
  assert_confined "${RELEASES_DIR}"
  assert_confined "${RELEASES_DIR}/${version}"
}

# 用 rename(2) 原子替换一个符号链接/文件，且不会把目标当作目录把源文件移进去
# （GNU mv 用 -T；macOS/BSD mv 用 -h）。目标若是真实目录则拒绝。
function atomic_rename_over_path() {
  local src="$1" dest="$2"
  if [ -e "${dest}" ] && [ ! -L "${dest}" ] && [ -d "${dest}" ]; then
    return 1
  fi
  if mv -fT "${src}" "${dest}" 2>/dev/null; then
    return 0
  fi
  if [ -e "${src}" ] || [ -L "${src}" ]; then
    if mv -fh "${src}" "${dest}" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

# 原子更新 current -> <版本目录>。临时链接与 current 在同一目录，rename 不会跨文件系统。
function update_current_link() {
  local target="$1" tmp="${CURRENT_LINK}.tmp.$$"
  assert_confined "${CURRENT_LINK}"
  assert_confined "${tmp}"
  rm -f "${tmp}" 2>/dev/null || true
  if ! ln -s "${target}" "${tmp}" 2>/dev/null; then
    rm -f "${tmp}" 2>/dev/null || true
    return 1
  fi
  if ! atomic_rename_over_path "${tmp}" "${CURRENT_LINK}"; then
    rm -f "${tmp}" 2>/dev/null || true
    return 1
  fi
  return 0
}

# 把 BIN_PATH 原子替换为指向 <link_target> 的符号链接（BIN_PATH 原本可以是普通文件或链接）。
function update_bin_symlink() {
  local target="$1" tmp="${BIN_PATH}.new.$$"
  assert_confined "${BIN_PATH}"
  assert_confined "${tmp}"
  if [ -e "${BIN_PATH}" ] && [ ! -L "${BIN_PATH}" ] && [ -d "${BIN_PATH}" ]; then
    return 1
  fi
  install -d -m 0755 "${BIN_DIR}" || return 1
  rm -f "${tmp}" 2>/dev/null || true
  if ! ln -s "${target}" "${tmp}" 2>/dev/null; then
    rm -f "${tmp}" 2>/dev/null || true
    return 1
  fi
  if ! atomic_rename_over_path "${tmp}" "${BIN_PATH}"; then
    rm -f "${tmp}" 2>/dev/null || true
    return 1
  fi
  return 0
}

# 保证 BIN_PATH 是指向 current/pierwave-master 的符号链接；已经正确时不重建。
function ensure_bin_path_symlink() {
  local target="${CURRENT_LINK}/pierwave-master"
  if [ -L "${BIN_PATH}" ] && [ "$(readlink "${BIN_PATH}" 2>/dev/null || true)" = "${target}" ]; then
    return 0
  fi
  update_bin_symlink "${target}"
}

function install_regular_bin_from() {
  local src="$1" tmp="${BIN_PATH}.restore.$$"
  assert_confined "${BIN_PATH}"
  assert_confined "${tmp}"
  rm -f "${tmp}" 2>/dev/null || true
  if ! install -m 0755 "${src}" "${tmp}" 2>/dev/null; then
    rm -f "${tmp}" 2>/dev/null || true
    return 1
  fi
  if ! atomic_rename_over_path "${tmp}" "${BIN_PATH}"; then
    rm -f "${tmp}" 2>/dev/null || true
    return 1
  fi
  return 0
}

# 在任何改动前记录 BIN_PATH 与 current 的旧形态，回滚时据此还原（不碰版本目录）。
function record_binary_state() {
  BIN_PREV_EXISTS=0
  BIN_PREV_IS_SYMLINK=0
  BIN_PREV_LINK_TARGET=""
  CURRENT_PREV_EXISTS=0
  CURRENT_PREV_IS_SYMLINK=0
  CURRENT_PREV_TARGET=""
  if [ -e "${BIN_PATH}" ] || [ -L "${BIN_PATH}" ]; then
    BIN_PREV_EXISTS=1
  fi
  if [ -L "${BIN_PATH}" ]; then
    BIN_PREV_IS_SYMLINK=1
    BIN_PREV_LINK_TARGET="$(readlink "${BIN_PATH}" 2>/dev/null || true)"
  fi
  if [ -e "${CURRENT_LINK}" ] || [ -L "${CURRENT_LINK}" ]; then
    CURRENT_PREV_EXISTS=1
  fi
  if [ -L "${CURRENT_LINK}" ]; then
    CURRENT_PREV_IS_SYMLINK=1
    CURRENT_PREV_TARGET="$(readlink "${CURRENT_LINK}" 2>/dev/null || true)"
  fi
  if [ "${CURRENT_PREV_EXISTS}" = "1" ] && [ "${CURRENT_PREV_IS_SYMLINK}" != "1" ]; then
    die "Refusing to change the installation: ${CURRENT_LINK} exists but is not a symlink. Move it aside or restore the legacy layout, then rerun. Nothing was changed. / 拒绝改动安装：${CURRENT_LINK} 存在但不是符号链接；请先处理该路径或恢复旧布局后重跑，本次未改动任何文件。"
  fi
  BINARY_STATE_RECORDED=1
}

# 把版本化二进制装进 releases/<id>/pierwave-master（0755）。目录已存在且内容完全
# 相同时直接复用（重复 install 同版本幂等）；内容不同则改用 <id>-<sha> 目录，绝不
# 覆盖旧版本目录（旧 current / 回滚仍需要它）。成功后 RELEASE_DIR 为实际版本目录。
function prepare_release_binary() {
  local version="$1" src="$2" base dir tmp digest
  assert_release_version "${version}"
  if [ ! -f "${src}" ]; then
    die "Release binary to install is missing: ${src}. Nothing was changed. / 待安装的发布二进制不存在：${src}；未改动任何文件。"
  fi
  assert_confined "${RELEASES_DIR}"
  if ! install -d -m 0755 "${RELEASES_DIR}" 2>/dev/null; then
    die "Could not create ${RELEASES_DIR}. / 无法创建 ${RELEASES_DIR}。"
  fi
  base="${RELEASES_DIR}/${version}"
  assert_confined "${base}"
  dir="${base}"
  if [ -e "${dir}" ] || [ -L "${dir}" ]; then
    if [ -f "${dir}/pierwave-master" ] && cmp -s "${src}" "${dir}/pierwave-master"; then
      chmod 0755 "${dir}/pierwave-master" 2>/dev/null || true
      RELEASE_DIR="${dir}"
      log_ok "Release ${version} is already installed at ${dir}; reusing it / 版本 ${version} 已存在于 ${dir}，直接复用"
      return 0
    fi
    digest="$(sha256_of "${src}")"
    dir="${RELEASES_DIR}/${version}-${digest:0:16}"
    assert_confined "${dir}"
    if [ -f "${dir}/pierwave-master" ] && cmp -s "${src}" "${dir}/pierwave-master"; then
      chmod 0755 "${dir}/pierwave-master" 2>/dev/null || true
      RELEASE_DIR="${dir}"
      log_ok "Release ${version} is already installed at ${dir}; reusing it / 版本 ${version} 已存在于 ${dir}，直接复用"
      return 0
    fi
    if [ -e "${dir}" ] || [ -L "${dir}" ]; then
      dir="${RELEASES_DIR}/${version}-${digest}-$$"
      assert_confined "${dir}"
    fi
    log_warn "Release directory ${RELEASES_DIR}/${version} already holds different bytes; keeping it intact and using ${dir} so rollback can still switch back to the old release. / 版本目录 ${RELEASES_DIR}/${version} 已存在但内容不同；保留原目录不动，本次改用 ${dir}，以便回滚仍能切回旧版本。"
  fi
  if ! install -d -m 0755 "${dir}" 2>/dev/null; then
    die "Could not create release directory ${dir}. / 无法创建版本目录 ${dir}。"
  fi
  tmp="${dir}/.pierwave-master.new.$$"
  assert_confined "${tmp}"
  rm -f "${tmp}" 2>/dev/null || true
  if ! install -m 0755 "${src}" "${tmp}" 2>/dev/null; then
    rm -f "${tmp}" 2>/dev/null || true
    die "Could not write release binary ${dir}/pierwave-master. / 无法写入版本目录二进制 ${dir}/pierwave-master。"
  fi
  if ! atomic_rename_over_path "${tmp}" "${dir}/pierwave-master"; then
    rm -f "${tmp}" 2>/dev/null || true
    die "Could not finalize release binary ${dir}/pierwave-master. / 无法完成版本目录二进制 ${dir}/pierwave-master。"
  fi
  RELEASE_DIR="${dir}"
  log_ok "Installed release binary ${dir}/pierwave-master (${version}) / 已安装版本目录二进制 ${dir}/pierwave-master"
  return 0
}

# 旧安装是普通文件 /usr/local/bin/pierwave-master（没有 current 链接）时：
# 先把它复制进 releases/legacy-<version>/，生成 current -> 该目录并让 BIN_PATH
# 变为指向 current/pierwave-master 的符号链接。随后调用方再把 current 切到新版本。
function migrate_legacy_binary_to_release() {
  local src="${1:-}" prev label legacy_dir
  [ -f "${BIN_PATH}" ] && [ ! -L "${BIN_PATH}" ] || return 0
  if [ -z "${src}" ] || [ ! -f "${src}" ]; then
    src="${BIN_PATH}"
  fi
  prev="$(installed_version || true)"
  prev="${prev:-unknown}"
  label="legacy-${prev}"
  if ! release_id_is_valid "${label}"; then
    label="legacy-unknown"
  fi
  prepare_release_binary "${label}" "${src}"
  legacy_dir="${RELEASE_DIR}"
  if ! update_current_link "${legacy_dir}"; then
    die "Could not point ${CURRENT_LINK} at the migrated legacy release ${legacy_dir}. / 无法把 ${CURRENT_LINK} 指向迁移后的旧版本 ${legacy_dir}。"
  fi
  if ! ensure_bin_path_symlink; then
    die "Could not replace the legacy binary ${BIN_PATH} with a symlink via ${CURRENT_LINK}. / 无法把旧二进制 ${BIN_PATH} 替换为经由 ${CURRENT_LINK} 的符号链接。"
  fi
  log_ok "Migrated legacy plain binary to ${legacy_dir}/pierwave-master; ${BIN_PATH} -> ${CURRENT_LINK}/pierwave-master / 已将旧安装的普通二进制迁移到 ${legacy_dir}/pierwave-master；${BIN_PATH} 现为符号链接"
  return 0
}

# 回滚程序文件：恢复旧 current 目标与旧 BIN_PATH 形态（普通文件 / 旧符号链接 / 不存在）。
# 只切链接，不复制覆盖任何 releases/<version> 目录。
function rollback_binary_layout() {
  local work="${1:-}"
  if [ "${BINARY_STATE_RECORDED:-0}" != "1" ]; then
    if [ -n "${work}" ] && [ -f "${work}/binary.bak" ]; then
      install -m 0755 "${work}/binary.bak" "${BIN_PATH}" \
        || log_error "Could not restore ${BIN_PATH} from snapshot. / 无法从快照恢复二进制。"
    elif [ -f "${BIN_PATH}.bak" ]; then
      install -m 0755 "${BIN_PATH}.bak" "${BIN_PATH}" \
        || log_error "Could not restore ${BIN_PATH} from ${BIN_PATH}.bak. / 无法恢复二进制。"
    else
      log_error "No previous binary snapshot found; ${BIN_PATH} may still be the new version. / 没有旧二进制快照。"
    fi
    return 0
  fi

  if [ "${CURRENT_PREV_IS_SYMLINK:-0}" = "1" ]; then
    if update_current_link "${CURRENT_PREV_TARGET}"; then
      log_ok "Restored ${CURRENT_LINK} -> ${CURRENT_PREV_TARGET} / 已恢复 current 链接"
    else
      log_error "Could not restore ${CURRENT_LINK} -> ${CURRENT_PREV_TARGET}. / 无法恢复 current 链接。"
    fi
  elif [ -L "${CURRENT_LINK}" ] || [ -e "${CURRENT_LINK}" ]; then
    assert_confined "${CURRENT_LINK}"
    rm -f "${CURRENT_LINK}" \
      || log_error "Could not remove ${CURRENT_LINK}. / 无法移除 ${CURRENT_LINK}。"
  fi

  if [ "${BIN_PREV_IS_SYMLINK:-0}" = "1" ]; then
    if update_bin_symlink "${BIN_PREV_LINK_TARGET}"; then
      log_ok "Restored symlink ${BIN_PATH} -> ${BIN_PREV_LINK_TARGET} / 已恢复 ${BIN_PATH} 符号链接"
    else
      log_error "Could not restore ${BIN_PATH} -> ${BIN_PREV_LINK_TARGET}. / 无法恢复 ${BIN_PATH} 符号链接。"
    fi
  elif [ "${BIN_PREV_EXISTS:-0}" = "1" ]; then
    if [ -n "${work}" ] && [ -f "${work}/binary.bak" ]; then
      if install_regular_bin_from "${work}/binary.bak"; then
        log_ok "Restored the previous plain binary at ${BIN_PATH} / 已恢复旧普通文件二进制 ${BIN_PATH}"
      else
        log_error "Could not restore ${BIN_PATH} from snapshot. / 无法从快照恢复二进制。"
      fi
    elif [ -f "${BIN_PATH}.bak" ]; then
      if install_regular_bin_from "${BIN_PATH}.bak"; then
        log_ok "Restored the previous plain binary at ${BIN_PATH} / 已恢复旧普通文件二进制 ${BIN_PATH}"
      else
        log_error "Could not restore ${BIN_PATH} from ${BIN_PATH}.bak. / 无法恢复二进制。"
      fi
    else
      log_error "No previous binary snapshot found; ${BIN_PATH} may still be the new version. / 没有旧二进制快照。"
    fi
  elif [ -e "${BIN_PATH}" ] || [ -L "${BIN_PATH}" ]; then
    assert_confined "${BIN_PATH}"
    rm -f "${BIN_PATH}" "${BIN_PATH}.bak" \
      || log_error "Could not remove ${BIN_PATH}. / 无法移除 ${BIN_PATH}。"
  fi
  return 0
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

# Return the manifest's sha256 for one exact asset name (also accepts ./ and *
# prefixes written by different sha256sum implementations). Prints nothing when
# the asset is not listed.
function manifest_expected_sha() {
  local sums="$1" asset="$2"
  awk -v name="${asset}" '
    function norm(n) {
      sub(/^\*/, "", n)
      while (n ~ /^\.\//) sub(/^\.\//, "", n)
      return n
    }
    norm($2) == name { print $1; exit }
  ' "${sums}"
}

# Verify the Ed25519 signature over SHA256SUMS with the embedded public key.
# Returns non-zero (via die) instead of ever falling back to checksum-only.
function verify_manifest_signature() {
  local sums="$1" sig="$2"
  local openssl public_key pem sigbin key_der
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
}

# Verify SHA256SUMS, its Ed25519 signature and the sha256 of one asset.
# Returns non-zero (via die) instead of ever falling back to checksum-only.
function verify_release() {
  local sums="$1" sig="$2" asset="$3" file="$4"
  local expected actual
  verify_manifest_signature "${sums}" "${sig}"

  # 发布清单由 `(cd dist && sha256sum ./*)` 生成，文件名带 `./` 前缀；
  # 同时兼容无前缀与 `*` 二进制标记。只匹配完整的文件名，不做后缀匹配。
  expected="$(manifest_expected_sha "${sums}" "${asset}")"
  [ -n "${expected}" ] || die "Checksum manifest does not list ${asset}. Refusing to install. / 签名清单里没有 ${asset}；拒绝安装。"
  actual="$(sha256_of "${file}")"
  if [ "${expected}" != "${actual}" ]; then
    die "Checksum mismatch for ${asset}: expected ${expected}, got ${actual}. Refusing to install. / ${asset} 的 sha256 不匹配；拒绝安装。"
  fi
  log_ok "Checksum verified (${asset})"
}

# Read the optional schema-compat asset only when it is covered by the manifest
# whose Ed25519 signature verify_release() already verified, and only when its
# sha256 matches. Untrusted / missing / malformed assets are ignored so the
# caller falls back to probing the signed binary. Sets SCHEMA_COMPAT_RESULT on
# success (return 0).
function read_schema_compat_asset() {
  local sums="$1" file="$2" expected actual content
  SCHEMA_COMPAT_RESULT="breaking"
  SCHEMA_COMPAT_DETAIL="schema-compat asset was not usable"
  [ -s "${file}" ] || return 1
  expected="$(manifest_expected_sha "${sums}" "schema-compat")"
  if [ -z "${expected}" ]; then
    log_warn "Signed checksum manifest does not list schema-compat; ignoring the downloaded asset and probing the verified binary instead. / 签名校验清单没有列出 schema-compat；忽略该下载文件，改为探测已验签二进制。"
    return 1
  fi
  actual="$(sha256_of "${file}")"
  if [ "${expected}" != "${actual}" ]; then
    log_warn "schema-compat asset sha256 mismatch (expected ${expected}, got ${actual}); ignoring it and probing the verified binary instead. / schema-compat 资产 sha256 不匹配（期望 ${expected}，实际 ${actual}）；忽略该文件，改为探测已验签二进制。"
    return 1
  fi
  content="$(tr -d '\r' < "${file}" 2>/dev/null || true)"
  case "${content}" in
    compatible|breaking)
      SCHEMA_COMPAT_RESULT="${content}"
      SCHEMA_COMPAT_DETAIL="signed schema-compat asset"
      return 0
      ;;
    *)
      log_warn "schema-compat asset has unrecognized content after sha256 verification; falling back to the verified binary probe. / schema-compat 资产内容无法识别（sha256 已匹配）；回退探测已验签二进制。"
      return 1
      ;;
  esac
}

# ---------------------------------------------------------------- web / agent payloads
#
# 自 EMBEDDED_WEB_FROM_VERSION（0.20.5）起，发布的主控二进制内嵌 SPA：新安装 /
# 升级默认不再下载或要求 `pierwave-web-<tag>.tar.gz`，已有 /opt/pierwave/web/dist
# 会保留给旧二进制回滚。新 release 不再发布这个 web tar（它只是 workflow 内部
# artifact 供 embed 构建使用），也不在 SHA256SUMS / release assets 里。旧 release
# (<0.20.5) 仍可能带该包，旧安装与 `--web-archive` 仍按签名清单验签/解压/安装；
# 对 >=0.20.5 显式指定 `--web-archive` / PIERWAVE_WEB_ARCHIVE 会得到明确的双语
# 错误：新版本内嵌前端，外部前端请用 PIERWAVE_WEB_DIR 覆盖。Agent 分发包仍沿用
# 主二进制同一份签名清单（SHA256SUMS-<target>）验签；安装器只接受清单里列出的
# 文件，哈希不符 / 验签失败都不会被静默忽略。

function web_asset_name() {
  printf 'pierwave-web-%s.tar.gz' "$1"
}

# >=0.20.5 且没有显式指定前端包时，主控二进制默认提供内嵌 SPA。
function web_uses_embedded() {
  local version="$1"
  [ -z "${WEB_ARCHIVE}" ] || return 1
  version_ge "${version}" "${EMBEDDED_WEB_FROM_VERSION}"
}

# >=0.20.5 的 release 不再发布 web tar，签名清单里也没有它，无法验签安装。
# 明确拒绝（不静默跳过、也不安装未验证内容）；运行期外部前端覆盖用 PIERWAVE_WEB_DIR。
function reject_web_archive_for_embedded() {
  local version="$1" asset="$2"
  die "Release ${version} embeds the panel frontend and no longer publishes a web-archive (${asset}); --web-archive / PIERWAVE_WEB_ARCHIVE only applies to older releases (<${EMBEDDED_WEB_FROM_VERSION}). For an external frontend override use PIERWAVE_WEB_DIR. Nothing was changed.
/ 发布 ${version} 已内嵌前端，不再发布 web-archive（${asset}）；--web-archive / PIERWAVE_WEB_ARCHIVE 仅适用于 ${EMBEDDED_WEB_FROM_VERSION} 之前的旧版本。外部前端请用 PIERWAVE_WEB_DIR 覆盖。本次未改动任何文件。"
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

  if [ -n "${WEB_ARCHIVE}" ] && version_ge "${version}" "${EMBEDDED_WEB_FROM_VERSION}"; then
    reject_web_archive_for_embedded "${version}" "${asset}"
  fi

  if web_uses_embedded "${version}"; then
    # The SPA is compiled into the release binary and new releases no longer
    # publish the tarball at all. Do not contact the release mirror, and do not
    # create web/dist on a fresh install. An existing tree is deliberately left
    # untouched so a rollback to an older, feature-off binary can still serve it.
    log_info "Release ${version} embeds the panel frontend in pierwave-master (default from ${EMBEDDED_WEB_FROM_VERSION}); skipping ${asset}. / 发布 ${version} 的前端内嵌在 pierwave-master 中（自 ${EMBEDDED_WEB_FROM_VERSION} 起默认），跳过 ${asset}。"
    if [ -d "${WEB_DIR}" ]; then
      log_info "Keeping the existing frontend tree at ${WEB_DIR} for rollback and explicit PIERWAVE_WEB_DIR overrides. / 保留现有前端目录 ${WEB_DIR}，供回滚与显式 PIERWAVE_WEB_DIR 覆盖使用。"
    fi
    return 0
  fi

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
  # Agent release cache. Under ProtectSystem=strict only ReadWritePaths=${DATA_DIR}
  # is writable, so this must live inside the data directory (and survives
  # uninstall unless --purge, like every other file in DATA_DIR).
  install -d -m 0700 "${AGENT_CACHE_DIR}"
  install -d -m 0755 "${UNIT_DIR}"
  install -d -m 0755 "${OPT_DIR}"
}

function write_env_file() {
  local password="$1" addr
  addr="$(format_addr)"
  umask 077
  {
    printf 'PIERWAVE_ADDR=%s\n' "${addr}"
    printf 'PIERWAVE_DB=sqlite://%s/pierwave.db?mode=rwc\n' "${DATA_DIR}"
    printf 'PIERWAVE_AGENT_CACHE=%s\n' "${AGENT_CACHE_DIR}"
    printf 'PIERWAVE_ADMIN_PASSWORD=%s\n' "${password}"
  } > "${ENV_FILE}"
  chmod 0600 "${ENV_FILE}"
  log_ok "Wrote ${ENV_FILE} (mode 0600; listen ${addr}; Agent release cache ${AGENT_CACHE_DIR})"
}

# Existing installs keep their env file (and admin password) across install /
# upgrade. Two keys must still be kept in sync:
#   * PIERWAVE_ADDR when --bind / --port was passed explicitly, so the flag is
#     not silently ignored on an existing install;
#   * PIERWAVE_AGENT_CACHE, which old installers never wrote. Without it the
#     master defaults to the relative `data/agent-cache`, which is read-only
#     under ProtectSystem=strict + ReadWritePaths=/var/lib/pierwave, so release
#     caching silently failed.
# Every other line (password, custom vars, comments) is preserved byte for byte.
function update_existing_env_file() {
  local allow_addr="${1:-1}" set_addr=0 set_cache=1 want_addr="" cache_value tmp
  [ -f "${ENV_FILE}" ] || return 0
  if [ "${allow_addr}" = "1" ] && { [ "${BIND_EXPLICIT}" = "1" ] || [ "${PORT_EXPLICIT}" = "1" ]; }; then
    want_addr="PIERWAVE_ADDR=$(format_addr)"
    if ! grep -qxF "${want_addr}" "${ENV_FILE}"; then
      set_addr=1
    fi
  fi
  if grep -q '^PIERWAVE_AGENT_CACHE=.' "${ENV_FILE}"; then
    set_cache=0
    cache_value="$(sed -n 's/^PIERWAVE_AGENT_CACHE=//p' "${ENV_FILE}" | tail -1)"
    case "${cache_value}" in
      "${DATA_DIR}"/*) ;;
      *)
        log_warn "PIERWAVE_AGENT_CACHE=${cache_value} is outside ${DATA_DIR}; the systemd unit only allows writes under ${DATA_DIR} (ProtectSystem=strict + ReadWritePaths). Add it to ReadWritePaths or keep the cache under ${DATA_DIR}. / PIERWAVE_AGENT_CACHE=${cache_value} 不在 ${DATA_DIR} 下；systemd unit 只允许写 ${DATA_DIR}（ProtectSystem=strict + ReadWritePaths），请将其加入 ReadWritePaths 或把缓存留在 ${DATA_DIR} 下。"
        ;;
    esac
  fi
  if [ "${set_addr}" = "0" ] && [ "${set_cache}" = "0" ]; then
    return 0
  fi
  tmp="${ENV_FILE}.tmp.$$"
  (
    umask 077
    awk -v set_addr="${set_addr}" -v addr="${want_addr}" \
        -v set_cache="${set_cache}" -v cache="${AGENT_CACHE_DIR}" '
      BEGIN { wrote_addr = 0; wrote_cache = 0 }
      /^PIERWAVE_ADDR=/ {
        if (set_addr == 1) {
          if (!wrote_addr) { print addr; wrote_addr = 1 }
          next
        }
        print; next
      }
      /^PIERWAVE_AGENT_CACHE=/ {
        if (set_cache == 1) {
          if (!wrote_cache) { print "PIERWAVE_AGENT_CACHE=" cache; wrote_cache = 1 }
          next
        }
        print; next
      }
      { print }
      END {
        if (set_addr == 1 && !wrote_addr) print addr
        if (set_cache == 1 && !wrote_cache) print "PIERWAVE_AGENT_CACHE=" cache
      }
    ' "${ENV_FILE}" > "${tmp}"
  )
  if ! cmp -s "${tmp}" "${ENV_FILE}"; then
    chmod 0600 "${tmp}"
    mv -f "${tmp}" "${ENV_FILE}"
    log_ok "Updated ${ENV_FILE} (kept the existing admin password; set PIERWAVE_AGENT_CACHE=${AGENT_CACHE_DIR}${set_addr:+, PIERWAVE_ADDR=$(format_addr)})"
  else
    rm -f "${tmp}"
  fi
  return 0
}

# Render the managed systemd unit. It deliberately does NOT set PIERWAVE_WEB_DIR:
# the new release binary embeds the SPA, and `WorkingDirectory` + the legacy
# default relative `web/dist` still let an old (feature-off) binary find the
# on-disk bundle at /opt/pierwave/web/dist after a rollback.
function render_unit() {
  cat <<UNIT
[Unit]
Description=PierWave master
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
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
}

# The previous installer template (with PIERWAVE_WEB_DIR). Used only to
# recognize an old managed unit so it can be refreshed; never written again.
function render_legacy_unit() {
  render_unit | awk -v web="Environment=PIERWAVE_WEB_DIR=${WEB_DIR}" '
    { print }
    /^EnvironmentFile=/ { print web }
  '
}

function write_unit() {
  local existing current legacy refreshed=0
  if [ -f "${UNIT_PATH}" ]; then
    existing="$(cat "${UNIT_PATH}" 2>/dev/null || true)"
    current="$(render_unit)"
    legacy="$(render_legacy_unit)"
    if [ "${existing}" = "${current}" ]; then
      log_ok "systemd unit ${UNIT_PATH} already uses the current template / systemd unit 已是当前模板"
      return 0
    fi
    if [ "${existing}" != "${legacy}" ]; then
      # Locally modified unit: never overwrite it. The new template does not set
      # PIERWAVE_WEB_DIR; tell the operator how to opt into the embedded SPA.
      log_warn "systemd unit ${UNIT_PATH} has local changes; keeping it and not overwriting (compare it with the current installer template). The new template omits PIERWAVE_WEB_DIR so an embed-web binary serves the embedded SPA by default; ${WEB_DIR} is still installed for rollback and explicit overrides. / systemd unit 含自定义改动，保留不覆盖（请对比当前安装脚本模板）。新模板不写 PIERWAVE_WEB_DIR，embed-web 二进制默认使用内嵌 SPA；${WEB_DIR} 仍保留用于回滚与显式覆盖。"
      return 0
    fi
    refreshed=1
  fi
  render_unit > "${UNIT_PATH}"
  "${SYSTEMCTL}" daemon-reload
  if [ "${refreshed}" = "1" ]; then
    log_ok "Refreshed the legacy systemd unit ${UNIT_PATH} to the current template (removed PIERWAVE_WEB_DIR; ${WEB_DIR} stays for rollback) / 已将旧 systemd unit 刷新为当前模板（移除 PIERWAVE_WEB_DIR；仍保留 ${WEB_DIR} 供回滚）"
  else
    log_ok "Installed systemd unit ${UNIT_PATH}"
  fi
}

function http_status_code() {
  local url="$1" code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "${url}" 2>/dev/null || true)"
  case "${code}" in
    [0-9][0-9][0-9]) printf '%s' "${code}" ;;
    *) printf '000' ;;
  esac
}

function api_probe_base_url() {
  local host
  host="$(url_host_for_bind "${BIND}")"
  printf 'http://%s:%s' "${host}" "${PORT}"
}

# 健康探测：优先就绪探针 `/api/v1/ready`（200 = ready，503 = 存活但未就绪）。
# 旧主控没有该路由时返回 404，此时才回退到存活探针 `/api/v1/health` 以兼容
# 升级旧版本 / 旧主控。503 不回落：否则数据库故障会被 /health 的 200 掩盖。
# 探测地址由实际绑定地址推导：0.0.0.0 -> 127.0.0.1、:: -> [::1]、具体 IP 用自身、
# IPv6 加方括号。PIERWAVE_HEALTH_URL 显式覆盖时只探该 URL（测试/自定义场景）。
function api_healthy() {
  local base code
  resolve_addr
  API_PROBE_HTTP_CODE="000"
  if [ -n "${PIERWAVE_HEALTH_URL:-}" ]; then
    API_PROBE_MODE="custom"
    API_PROBE_ENDPOINT="${PIERWAVE_HEALTH_URL}"
    code="$(http_status_code "${PIERWAVE_HEALTH_URL}")"
    API_PROBE_HTTP_CODE="${code}"
    case "${code}" in
      2??) return 0 ;;
      *) return 1 ;;
    esac
  fi
  base="$(api_probe_base_url)"
  API_PROBE_ENDPOINT="${base}/api/v1/ready"
  code="$(http_status_code "${API_PROBE_ENDPOINT}")"
  API_PROBE_HTTP_CODE="${code}"
  case "${code}" in
    2??)
      API_PROBE_MODE="ready"
      return 0
      ;;
    404)
      API_PROBE_MODE="health"
      API_PROBE_ENDPOINT="${base}/api/v1/health"
      code="$(http_status_code "${API_PROBE_ENDPOINT}")"
      API_PROBE_HTTP_CODE="${code}"
      case "${code}" in
        2??) return 0 ;;
        *) return 1 ;;
      esac
      ;;
    *)
      API_PROBE_MODE="ready"
      return 1
      ;;
  esac
}

# 首页必须真的是 SPA（HTML 且含 <div id="root">），而不是 404/空白页/反代错误页。
function web_healthy() {
  local url headers body base
  if [ -n "${PIERWAVE_ROOT_URL:-}" ]; then
    url="${PIERWAVE_ROOT_URL}"
  elif [ -n "${PIERWAVE_HEALTH_URL:-}" ]; then
    case "${PIERWAVE_HEALTH_URL}" in
      */api/v1/health) base="${PIERWAVE_HEALTH_URL%/api/v1/health}"; url="${base}/" ;;
      */api/v1/ready) base="${PIERWAVE_HEALTH_URL%/api/v1/ready}"; url="${base}/" ;;
      *)
        resolve_addr
        url="$(api_probe_base_url)/"
        ;;
    esac
  else
    resolve_addr
    url="$(api_probe_base_url)/"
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

# Human-readable Web source for status / the post-install summary. The installed
# version (not a target version) decides whether a missing web/dist is normal:
# >=0.20.5 ships the SPA in the binary, so print embedded instead of a missing
# path; an existing tree is still shown because rollback / overrides rely on it.
function web_status_text() {
  local version="${1:-}"
  if [ -d "${WEB_DIR}" ]; then
    if [ -n "${version}" ] && version_ge "${version}" "${EMBEDDED_WEB_FROM_VERSION}"; then
      printf '%s (embedded SPA is the default; tree kept for rollback / explicit PIERWAVE_WEB_DIR overrides) / 默认使用内嵌 SPA；此目录供回滚与显式 PIERWAVE_WEB_DIR 覆盖保留' "${WEB_DIR}"
    else
      printf '%s' "${WEB_DIR}"
    fi
  elif [ -n "${version}" ] && version_ge "${version}" "${EMBEDDED_WEB_FROM_VERSION}"; then
    printf 'embedded (compiled into pierwave-master %s; no web/dist directory required) / 内嵌（已编译进 pierwave-master %s，无需 web/dist 目录）' "${version}" "${version}"
  else
    printf '%s' "${WEB_DIR}"
  fi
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
  local state api_ok=0 web_ok=0 installed_ver web_text panel_url bind_note
  resolve_addr
  state="$(service_state)"
  installed_ver="$(installed_version || true)"
  web_text="$(web_status_text "${installed_ver}")"
  if [ "${PIERWAVE_SKIP_HEALTH:-0}" = "1" ]; then
    log_warn "Health check skipped (PIERWAVE_SKIP_HEALTH=1)"
  elif [ "${state}" = "active" ] && wait_healthy "${PIERWAVE_HEALTH_TRIES:-30}"; then
    log_ok "Service is running: API check (${API_PROBE_MODE:-ready}) and the panel HTML at / respond"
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
        if [ -n "${PIERWAVE_HEALTH_URL:-}" ]; then
          log_error "  ${PIERWAVE_HEALTH_URL} did not respond (HTTP ${API_PROBE_HTTP_CODE:-000}). / 健康检查接口 ${PIERWAVE_HEALTH_URL} 没有响应（HTTP ${API_PROBE_HTTP_CODE:-000}）。"
        elif [ "${API_PROBE_MODE:-}" = "ready" ]; then
          log_error "  Readiness probe ${API_PROBE_ENDPOINT:-/api/v1/ready} did not return HTTP 200 (got ${API_PROBE_HTTP_CODE:-000}). / 就绪探针 ${API_PROBE_ENDPOINT:-/api/v1/ready} 未返回 200（实际 HTTP ${API_PROBE_HTTP_CODE:-000}）。"
          log_error "  /api/v1/ready returning 503 means the master is alive but not ready (for example its database probe failed). The installer only falls back to /api/v1/health when /api/v1/ready answers 404 (older masters), never for 503. / /api/v1/ready 返回 503 表示主控存活但未就绪（例如数据库探测失败）。只有 /api/v1/ready 返回 404（旧主控）时安装器才回退到 /api/v1/health，503 不会回退。"
        else
          log_error "  Liveness probe ${API_PROBE_ENDPOINT:-/api/v1/health} did not return HTTP 200 (got ${API_PROBE_HTTP_CODE:-000}). / 存活探针 ${API_PROBE_ENDPOINT:-/api/v1/health} 未返回 200（实际 HTTP ${API_PROBE_HTTP_CODE:-000}）。"
        fi
        if [ "${web_ok}" = "0" ]; then
          # API 都不通时首页必然也打不开，不能再把它当成「前端包没装」，
          # 否则升级回滚后会误导管理员重装前端。
          log_error "  The panel HTML could not be verified because the API is not responding; this is not a missing-web-package error. / API 无响应，无法验证首页 HTML；这不是前端包缺失问题。"
        fi
      elif [ "${web_ok}" = "0" ]; then
        if [ -n "${installed_ver}" ] && version_ge "${installed_ver}" "${EMBEDDED_WEB_FROM_VERSION}"; then
          log_error "  / did not return panel HTML containing <div id=\"root\"> (pierwave-master ${installed_ver} serves the SPA embedded in the binary; no web/dist directory is required). / 首页没有返回包含 <div id=\"root\"> 的面板 HTML（pierwave-master ${installed_ver} 默认由二进制内嵌 SPA 提供，不需要 web/dist 目录）。"
          log_error "  The embedded frontend is not being served. If PIERWAVE_WEB_DIR is explicitly set, also verify that filesystem frontend; otherwise check the master logs and the release binary. Re-running install/upgrade snapshots the existing installation and rolls back on failure. / 内嵌前端未正确提供；如果显式设置了 PIERWAVE_WEB_DIR，也请检查该文件系统前端；否则请检查主控日志与发布二进制。对已有安装重新执行 install/upgrade 会先做快照，失败时自动回滚。"
        else
          log_error "  / did not return panel HTML containing <div id=\"root\"> (expected ${WEB_DIR}/index.html). / 首页没有返回包含 <div id=\"root\"> 的面板 HTML（应为 ${WEB_DIR}/index.html）。"
          log_error "  The web package is missing or not being served. Use a release that ships pierwave-web-<tag>.tar.gz, or pass a verified --web-archive. Re-running install/upgrade on an existing installation snapshots it first and rolls back on failure. / 前端包缺失或未正确提供：请使用包含 pierwave-web-<tag>.tar.gz 的发布，或用 --web-archive 指定官方前端包（仍需验签）；对已有安装重新执行 install/upgrade 会先做快照，失败时自动回滚。"
        fi
      fi
    fi
    log_error "Inspect logs: journalctl -u ${SERVICE_NAME} -n 100 --no-pager"
    return 1
  fi
  panel_url="$(api_probe_base_url)"
  if bind_is_loopback "${BIND}"; then
    bind_note="loopback only / 仅回环"
  else
    bind_note="NON-LOOPBACK / 非回环 — put an HTTPS reverse proxy in front and firewall this port"
  fi
  cat <<INFO

  Panel URL : ${panel_url}
  Bind      : $(format_addr) (${bind_note})
  Login     : admin / password from ${ENV_FILE} (PIERWAVE_ADMIN_PASSWORD; new databases; an existing database keeps its admin password)
  Web       : ${web_text}
  Agent dist: ${AGENT_DIST_DIR}
  Agent cache: ${AGENT_CACHE_DIR} (writable via ReadWritePaths=${DATA_DIR})
  Config    : ${ENV_FILE}
  Data      : ${DATA_DIR}
  Health    : /api/v1/ready (readiness; 200) -> /api/v1/health (liveness; only on 404)
  Logs      : journalctl -u ${SERVICE_NAME} -f
  Status    : systemctl status ${SERVICE_NAME}
INFO
  if bind_is_loopback "${BIND}"; then
    log_info "The panel listens on ${BIND} only. Put an HTTPS reverse proxy in front, then set agent_base_url (Settings) or forward X-Forwarded-Proto: https before enrolling Agents so the install command uses https://. / 面板只监听 ${BIND}（回环）。请在前面配置 HTTPS 反向代理，并在纳管 Agent 前配置 agent_base_url（设置页）或透传 X-Forwarded-Proto: https，让安装命令使用 https://。"
  else
    log_warn "SECURITY: the panel listens on ${BIND} (NON-LOOPBACK). Anyone who can reach this port reaches the login page and setup API over plaintext HTTP. Put an HTTPS reverse proxy in front, restrict the port with a firewall, and set agent_base_url / X-Forwarded-Proto before enrolling Agents. Loopback (the default) is recommended. / 安全警告：面板监听在 ${BIND}（非回环地址）。能访问该端口的人都能通过明文 HTTP 访问登录页与设置 API。请在前面加 HTTPS 反向代理、用防火墙限制端口，并在纳管 Agent 前配置 agent_base_url / X-Forwarded-Proto。推荐使用默认回环绑定。"
  fi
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
    check_xray_service
    return 0
  fi
  if [ "${WITH_XRAY}" = "1" ]; then
    install_xray
    check_xray_service
    return 0
  fi
  log_warn "xray was not found in PATH or ${XRAY_BIN_PATH}."
  log_warn "  The master itself does not require xray, but every host running an Agent does (Xray-core + a running service named xray by default). / 主控本身不依赖 xray，但每台运行 Agent 的主机都需要 Xray-core 与默认名为 xray 的服务。"
  log_warn "  Install it here with 'install --with-xray', or on each Agent host from https://github.com/XTLS/Xray-core/releases. / 可在此运行 'install --with-xray'，或在 Agent 主机安装官方 Xray-core。"
  log_warn "  geoip.dat / geosite.dat are not required: PierWave generates explicit CIDR rules. / 不需要 geoip/geosite 数据文件。"
  check_xray_service
  return 0
}

# `systemctl is-active xray` 只读检查；不改 xray 的 unit/配置。
function xray_service_state() {
  local state
  if ! command -v "${SYSTEMCTL}" >/dev/null 2>&1; then
    printf 'unknown'
    return 0
  fi
  state="$("${SYSTEMCTL}" is-active xray 2>/dev/null || true)"
  state="$(printf '%s\n' "${state}" | head -1 | tr -d '\r' | tr -d ' ')"
  printf '%s' "${state:-unknown}"
}

function check_xray_service() {
  local state
  state="$(xray_service_state)"
  if [ "${state}" = "active" ]; then
    log_ok "xray service is active (systemctl is-active xray)"
    return 0
  fi
  log_warn "xray service is not active (systemctl is-active xray: ${state}). The Agent runs 'systemctl restart xray' when pushing config; install and enable a service named xray yourself. install.sh does not create or modify xray systemd units. / xray 服务未运行（systemctl is-active xray：${state}）。Agent 下发配置时会执行 systemctl restart xray；请自行安装并启用名为 xray 的服务，本脚本不会创建或修改 xray 的 systemd 单元。"
  log_warn "A binary installed with --with-xray does not create an xray.service; you still need a running service named xray. / --with-xray 只安装二进制，不创建 xray.service；仍需你自行提供名为 xray 的运行中服务。"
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

function admin_password_length() {
  local value="$1"
  if command -v wc >/dev/null 2>&1; then
    printf '%s' "${value}" | wc -m | tr -d '[:space:]'
  else
    printf '%s' "${#value}"
  fi
}

function admin_password_is_valid() {
  local length
  length="$(admin_password_length "${1:-}")"
  case "${length}" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "${length}" -ge 8 ]
}

function random_admin_password() {
  head -c 18 /dev/urandom | base64 | tr -d '/+=' | cut -c1-20
}

# 与验签 / OpenSSL 一样提供测试覆盖点：只有 PIERWAVE_TEST_MODE=1 时才接受
# PIERWAVE_TEST_SQLITE3，用来模拟「主机上没有 sqlite3」的降级路径。
function find_sqlite3() {
  local bin
  if [ "${TEST_MODE}" = "1" ] && [ -n "${PIERWAVE_TEST_SQLITE3:-}" ]; then
    bin="${PIERWAVE_TEST_SQLITE3}"
    case "${bin}" in
      */*)
        if [ -x "${bin}" ]; then
          printf '%s' "${bin}"
          return 0
        fi
        return 1
        ;;
      *)
        command -v "${bin}" 2>/dev/null || return 1
        return 0
        ;;
    esac
  fi
  command -v sqlite3 2>/dev/null || return 1
}

function create_backup_dir() {
  local kind="$1" stamp dir
  stamp="$(date +%Y%m%d-%H%M%S)"
  dir="${BACKUP_ROOT}/${kind}-${stamp}"
  if [ -e "${dir}" ]; then
    dir="${dir}-$$"
  fi
  assert_confined "${BACKUP_ROOT}"
  assert_confined "${dir}"
  if ! install -d -m 0700 "${BACKUP_ROOT}" 2>/dev/null; then
    log_error "Database backup failed: cannot create ${BACKUP_ROOT}. / 数据库备份失败：无法创建 ${BACKUP_ROOT}。"
    return 1
  fi
  chmod 0700 "${BACKUP_ROOT}" 2>/dev/null || true
  if ! mkdir -m 0700 "${dir}" 2>/dev/null; then
    log_error "Database backup failed: cannot create ${dir}. / 数据库备份失败：无法创建 ${dir}。"
    return 1
  fi
  chmod 0700 "${dir}" 2>/dev/null || true
  BACKUP_DIR="${dir}"
  return 0
}

function write_backup_meta() {
  local dir="$1" method="$2" db_present="$3" wal_present="${4:-0}" shm_present="${5:-0}"
  local kind="${6:-upgrade}" prev="${7:-unknown}" target="${8:-unknown}" config_present="${9:-0}"
  local meta="${dir}/meta.txt"
  if ! (
    umask 077
    {
      printf 'operation=%s\n' "${kind}"
      printf 'created_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      printf 'from_version=%s\n' "${prev}"
      printf 'to_version=%s\n' "${target}"
      printf 'db_present=%s\n' "${db_present}"
      printf 'backup_method=%s\n' "${method}"
      printf 'wal_present=%s\n' "${wal_present}"
      printf 'shm_present=%s\n' "${shm_present}"
      printf 'config_present=%s\n' "${config_present}"
    } > "${meta}"
  ); then
    log_error "Database backup failed: cannot write ${meta}. / 数据库备份失败：无法写入 ${meta}。"
    return 1
  fi
  chmod 0600 "${meta}" 2>/dev/null || true
  return 0
}

# 一致性数据库快照（升级前 / 已有安装重装前都用它）：
#   - 有 sqlite3：在线 `.backup`，结果是一个自包含快照，WAL 内容已合并进去；
#   - 没有 sqlite3：先停服再复制 pierwave.db，并连同 pierwave.db-wal /
#     pierwave.db-shm 一起保存，恢复时三者一起还原。
# `kind` 决定目录前缀（upgrade-<时间戳> / install-<时间戳>）；目录 0700，数据库、
# 配置与元数据 0600。返回非 0 时调用方必须拒绝操作（安装保持原样）。
# `allow_copy_fallback=1` 用于 install：已有库无法被 sqlite3 读取时仍做停服原始
# 文件快照（保留原样字节），不把「旧库本来就有问题」误判为无法重装。
function backup_database_snapshot() {
  local kind="$1" prev="${2:-unknown}" target="${3:-unknown}"
  local allow_copy_fallback="${4:-0}" config_file="${5:-}"
  local db="${DATA_DIR}/pierwave.db"
  local sqlite3_bin="" dir method="none" db_present=0 wal_present=0 shm_present=0 config_present=0
  local stopped=0 suffix check use_copy=0

  BACKUP_DIR=""
  BACKUP_DB_PRESENT=0
  BACKUP_WAL_PRESENT=0
  BACKUP_SHM_PRESENT=0
  BACKUP_CONFIG_PRESENT=0

  if ! create_backup_dir "${kind}"; then
    return 1
  fi
  dir="${BACKUP_DIR}"

  if [ -n "${config_file}" ] && [ -f "${config_file}" ]; then
    if ! install -m 0600 "${config_file}" "${dir}/pierwave.env"; then
      log_error "Database backup failed: cannot snapshot ${config_file}. / 数据库备份失败：无法保存配置 ${config_file}。"
      rm -rf "${dir}"
      BACKUP_DIR=""
      return 1
    fi
    config_present=1
  fi

  if [ -e "${db}" ]; then
    db_present=1
    use_copy=1
    if sqlite3_bin="$(find_sqlite3)"; then
      if "${sqlite3_bin}" "${db}" ".timeout 5000" ".backup '${dir}/pierwave.db'"; then
        chmod 0600 "${dir}/pierwave.db" 2>/dev/null || true
        check="$("${sqlite3_bin}" "${dir}/pierwave.db" 'PRAGMA quick_check;' 2>/dev/null || true)"
        if [ "${check}" = "ok" ]; then
          method="sqlite3-backup"
          use_copy=0
        elif [ "${allow_copy_fallback}" = "1" ]; then
          log_warn "Database backup: sqlite3 snapshot failed PRAGMA quick_check (${check:-no result}); falling back to a stopped-service file copy. / 数据库备份：sqlite3 快照未通过 PRAGMA quick_check（${check:-无结果}），改用停服文件复制。"
          rm -f "${dir}/pierwave.db"
        else
          log_error "Database backup failed: snapshot failed PRAGMA quick_check (${check:-no result}). / 数据库备份失败：快照未通过 PRAGMA quick_check（${check:-无结果}）。"
          rm -rf "${dir}"
          BACKUP_DIR=""
          return 1
        fi
      elif [ "${allow_copy_fallback}" = "1" ]; then
        log_warn "Database backup: sqlite3 .backup did not complete; falling back to a stopped-service file copy. / 数据库备份：sqlite3 .backup 未完成，改用停服文件复制。"
        rm -f "${dir}/pierwave.db"
      else
        log_error "Database backup failed: sqlite3 .backup of ${db} did not complete. / 数据库备份失败：sqlite3 .backup 未完成。"
        rm -rf "${dir}"
        BACKUP_DIR=""
        return 1
      fi
    fi
    if [ "${use_copy}" = "1" ]; then
      # 停服后复制主库与 WAL/SHM，三者属于同一个一致时点。
      if ! "${SYSTEMCTL}" stop "${SERVICE_NAME}" >/dev/null 2>&1; then
        log_error "Database backup failed: cannot stop ${SERVICE_NAME} before copying ${db}. / 数据库备份失败：无法停止 ${SERVICE_NAME} 以复制数据库。"
        rm -rf "${dir}"
        BACKUP_DIR=""
        return 1
      fi
      stopped=1
      if ! cp -f "${db}" "${dir}/pierwave.db"; then
        log_error "Database backup failed: cannot copy ${db}. / 数据库备份失败：无法复制 ${db}。"
        "${SYSTEMCTL}" start "${SERVICE_NAME}" >/dev/null 2>&1 || true
        rm -rf "${dir}"
        BACKUP_DIR=""
        return 1
      fi
      chmod 0600 "${dir}/pierwave.db" 2>/dev/null || true
      for suffix in -wal -shm; do
        if [ ! -f "${db}${suffix}" ]; then
          continue
        fi
        if [ "${suffix}" = "-wal" ]; then
          wal_present=1
        else
          shm_present=1
        fi
        if ! cp -f "${db}${suffix}" "${dir}/pierwave.db${suffix}"; then
          log_error "Database backup failed: cannot copy ${db}${suffix}. / 数据库备份失败：无法复制 ${db}${suffix}。"
          "${SYSTEMCTL}" start "${SERVICE_NAME}" >/dev/null 2>&1 || true
          rm -rf "${dir}"
          BACKUP_DIR=""
          return 1
        fi
        chmod 0600 "${dir}/pierwave.db${suffix}" 2>/dev/null || true
      done
      method="file-copy"
    fi
  fi

  if ! write_backup_meta "${dir}" "${method}" "${db_present}" "${wal_present}" "${shm_present}" \
       "${kind}" "${prev}" "${target}" "${config_present}"; then
    if [ "${stopped}" = "1" ]; then
      "${SYSTEMCTL}" start "${SERVICE_NAME}" >/dev/null 2>&1 || true
    fi
    rm -rf "${dir}"
    BACKUP_DIR=""
    return 1
  fi

  BACKUP_DB_PRESENT="${db_present}"
  BACKUP_WAL_PRESENT="${wal_present}"
  BACKUP_SHM_PRESENT="${shm_present}"
  BACKUP_CONFIG_PRESENT="${config_present}"
  if [ "${kind}" = "upgrade" ]; then
    if [ "${db_present}" = "1" ]; then
      log_ok "Database backup: ${dir} (upgrade ${prev} -> ${target}, method: ${method}) / 数据库备份：${dir}（升级 ${prev} -> ${target}，方式：${method}）"
    else
      log_warn "No database at ${db}; recorded the pre-upgrade state at ${dir} (${prev} -> ${target}). / 未发现数据库，已在 ${dir} 记录升级前状态（${prev} -> ${target}）。"
    fi
  else
    if [ "${db_present}" = "1" ]; then
      log_ok "Install snapshot: ${dir} (install ${prev} -> ${target}, method: ${method}, config: ${config_present}) / 安装快照：${dir}（安装 ${prev} -> ${target}，方式：${method}，配置：${config_present}）"
    else
      log_warn "No database at ${db}; recorded the pre-install state at ${dir} (install ${prev} -> ${target}, config: ${config_present}). / 未发现数据库，已在 ${dir} 记录安装前状态（安装 ${prev} -> ${target}，配置：${config_present}）。"
    fi
  fi
  return 0
}

function backup_database_for_upgrade() {
  if ! backup_database_snapshot "upgrade" "${UPGRADE_PREV_VERSION:-unknown}" "${UPGRADE_TARGET_VERSION:-unknown}" 0; then
    return 1
  fi
  UPGRADE_BACKUP_DIR="${BACKUP_DIR}"
  UPGRADE_BACKUP_DB_PRESENT="${BACKUP_DB_PRESENT}"
  UPGRADE_BACKUP_WAL_PRESENT="${BACKUP_WAL_PRESENT}"
  UPGRADE_BACKUP_SHM_PRESENT="${BACKUP_SHM_PRESENT}"
  return 0
}

# 回滚会丢掉「升级/安装前快照之后」的所有写入。恢复旧快照前，先把当前（通常是
# 已经跑过迁移的）数据库另存为 <备份目录>/migrated.db，供人工取证或补写数据：
#   - 有 sqlite3：`.backup` 得到一个自包含文件；
#   - 没有 sqlite3（或快照失败）：停服状态下按原始字节复制 db + WAL/SHM，
#     文件名同样改成 migrated.db / migrated.db-wal / migrated.db-shm。
function save_post_failure_database() {
  local dir="$1"
  local db="${DATA_DIR}/pierwave.db"
  local target="${dir}/migrated.db"
  local sqlite3_bin="" check suffix

  ROLLBACK_MIGRATED_SAVED=0
  ROLLBACK_MIGRATED_PATH=""

  [ -n "${dir}" ] && [ -d "${dir}" ] || return 0
  [ -e "${db}" ] || return 0
  assert_confined "${target}"
  rm -f "${target}" "${target}-wal" "${target}-shm"

  if sqlite3_bin="$(find_sqlite3)"; then
    if "${sqlite3_bin}" "${db}" ".timeout 5000" ".backup '${target}'" 2>/dev/null; then
      chmod 0600 "${target}" 2>/dev/null || true
      check="$("${sqlite3_bin}" "${target}" 'PRAGMA quick_check;' 2>/dev/null || true)"
      if [ "${check}" = "ok" ]; then
        ROLLBACK_MIGRATED_SAVED=1
        ROLLBACK_MIGRATED_PATH="${target}"
        return 0
      fi
    fi
    rm -f "${target}" "${target}-wal" "${target}-shm"
  fi

  if ! cp -f "${db}" "${target}"; then
    log_error "Could not preserve the database left by the failed upgrade/install at ${target}. / 无法把失败升级/安装后的数据库保留到 ${target}。"
    rm -f "${target}" "${target}-wal" "${target}-shm"
    return 0
  fi
  chmod 0600 "${target}" 2>/dev/null || true
  for suffix in -wal -shm; do
    if [ -f "${db}${suffix}" ]; then
      if ! cp -f "${db}${suffix}" "${target}${suffix}"; then
        log_error "Could not preserve ${db}${suffix} at ${target}${suffix}. / 无法把 ${db}${suffix} 保留到 ${target}${suffix}。"
        rm -f "${target}" "${target}-wal" "${target}-shm"
        return 0
      fi
      chmod 0600 "${target}${suffix}" 2>/dev/null || true
    fi
  done
  ROLLBACK_MIGRATED_SAVED=1
  ROLLBACK_MIGRATED_PATH="${target}"
  return 0
}

function restore_database_from_backup() {
  local dir="${1:-${UPGRADE_BACKUP_DIR:-}}"
  local db_present="${2:-${UPGRADE_BACKUP_DB_PRESENT:-0}}"
  local kind="${3:-upgrade}"
  local db="${DATA_DIR}/pierwave.db"
  local tmp="${db}.restore.$$" suffix
  local phase_en="upgrade" phase_zh="升级"
  if [ "${kind}" = "install" ]; then
    phase_en="install"
    phase_zh="安装"
  fi

  if [ -z "${dir}" ] || [ ! -d "${dir}" ]; then
    log_error "Cannot restore the pre-${phase_en} database: no backup directory was recorded. / 无法恢复${phase_zh}前数据库：没有备份目录记录。"
    return 1
  fi

  save_post_failure_database "${dir}"

  if [ "${db_present}" != "1" ]; then
    # 之前根本没有数据库：把新版本可能创建出来的库一起清掉，回到操作前状态。
    rm -f "${db}" "${db}-wal" "${db}-shm" || return 1
    log_ok "No database existed before the ${phase_en}; removed database files created by the failed ${phase_en}. / ${phase_zh}前不存在数据库；已移除失败${phase_zh}期间创建的数据库文件。"
    return 0
  fi
  if [ ! -f "${dir}/pierwave.db" ]; then
    log_error "Cannot restore the pre-${phase_en} database: ${dir}/pierwave.db is missing. / 无法恢复${phase_zh}前数据库：备份文件缺失。"
    return 1
  fi

  assert_confined "${DATA_DIR}"
  assert_confined "${db}"
  install -d -m 0700 "${DATA_DIR}" || return 1
  chmod 0700 "${DATA_DIR}" 2>/dev/null || true
  rm -f "${tmp}" "${tmp}-wal" "${tmp}-shm"
  if ! install -m 0600 "${dir}/pierwave.db" "${tmp}"; then
    return 1
  fi
  for suffix in -wal -shm; do
    if [ -f "${dir}/pierwave.db${suffix}" ]; then
      if ! install -m 0600 "${dir}/pierwave.db${suffix}" "${tmp}${suffix}"; then
        rm -f "${tmp}" "${tmp}-wal" "${tmp}-shm"
        return 1
      fi
    fi
  done
  if ! rm -f "${db}" "${db}-wal" "${db}-shm"; then
    rm -f "${tmp}" "${tmp}-wal" "${tmp}-shm"
    return 1
  fi
  if ! mv -f "${tmp}" "${db}"; then
    rm -f "${tmp}" "${tmp}-wal" "${tmp}-shm"
    return 1
  fi
  for suffix in -wal -shm; do
    if [ -f "${tmp}${suffix}" ]; then
      if ! mv -f "${tmp}${suffix}" "${db}${suffix}"; then
        log_error "Cannot restore ${db}${suffix} from ${dir}. / 无法恢复 ${db}${suffix}。"
        return 1
      fi
    fi
  done
  log_ok "Restored pre-${phase_en} database from ${dir} (db + WAL/SHM when captured) / 已从 ${dir} 恢复${phase_zh}前数据库（含捕获的 WAL/SHM）。"
  return 0
}

# 破坏性升级失败且操作者没有当场用 --restore-db 确认时，回滚会停服并写这个
# 标记。标记只表示“有快照等待显式恢复”；后续在 upgrade/install 上加
# --restore-db 会恢复该快照并重启旧二进制，不需要重新下载目标版本。
function write_restore_pending_marker() {
  local dir="$1" kind="$2" marker
  [ -n "${dir}" ] && [ -d "${dir}" ] || return 1
  marker="${dir}/restore-required"
  if ! (
    umask 077
    printf 'operation=%s\ncreated_at=%s\n' "${kind}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${marker}"
  ); then
    log_error "Could not write the restore marker ${marker}; restore manually from ${dir}. / 无法写入恢复标记 ${marker}；请从 ${dir} 手动恢复。"
    return 1
  fi
  chmod 0600 "${marker}" 2>/dev/null || true
  return 0
}

function pending_restore_marker() {
  local marker="" candidate
  for candidate in "${BACKUP_ROOT}"/*/restore-required; do
    [ -f "${candidate}" ] || continue
    if [ -z "${marker}" ] || [ "${candidate}" -nt "${marker}" ]; then
      marker="${candidate}"
    fi
  done
  [ -n "${marker}" ] || return 1
  printf '%s' "${marker}"
  return 0
}

function clear_pending_restore_markers() {
  local marker
  for marker in "${BACKUP_ROOT}"/*/restore-required; do
    [ -f "${marker}" ] || continue
    rm -f "${marker}" 2>/dev/null || true
  done
  return 0
}

# 破坏性升级/覆盖安装失败且没有当场 --restore-db 时，服务保持停止并保留迁移后的
# 新库；旧二进制虽已还原，但可能读不了新 schema。只停服不够：unit 仍 enabled 时，
# 机器重启会让 systemd 自动用旧二进制启动在新库上。这里禁用 unit，后续
# --restore-db 的恢复路径（recover_pending_database_restore）会重新 enable 并启动旧版本。
function disable_unit_for_breaking_failure() {
  if "${SYSTEMCTL}" disable "${SERVICE_NAME}" >/dev/null 2>&1; then
    log_error "Disabled ${SERVICE_NAME} (systemctl disable ${SERVICE_NAME}) so a reboot cannot autostart the restored old binary against the migrated database. / 已禁用 ${SERVICE_NAME}（systemctl disable ${SERVICE_NAME}），机器重启不会自动启动旧二进制访问迁移后的新库。"
  else
    log_error "Could not disable ${SERVICE_NAME} (systemctl disable ${SERVICE_NAME} failed); a reboot may autostart the restored old binary against the migrated database. Run systemctl disable ${SERVICE_NAME} manually before rebooting. / 无法禁用 ${SERVICE_NAME}（systemctl disable ${SERVICE_NAME} 失败）；重启可能自动启动旧二进制访问迁移后的新库。请在重启前手动执行 systemctl disable ${SERVICE_NAME}。"
  fi
  return 0
}

# 显式 --restore-db 的恢复路径（破坏性升级失败后留下 restore-required 标记）：
# 恢复快照、重启已还原的旧二进制并做健康检查。返回 0=已恢复，1=没有待恢复标记，
# 2=恢复失败（需要人工处理）。
function recover_pending_database_restore() {
  local marker dir kind db_present
  marker="$(pending_restore_marker 2>/dev/null || true)"
  [ -n "${marker}" ] || return 1
  dir="${marker%/restore-required}"
  case "$(basename "${dir}")" in
    install-*) kind="install" ;;
    *) kind="upgrade" ;;
  esac
  db_present="$(sed -n 's/^db_present=//p' "${dir}/meta.txt" 2>/dev/null | tail -1)"
  [ -n "${db_present}" ] || db_present=0

  log_warn "Found a failed breaking migration awaiting explicit recovery: ${dir}. Applying --restore-db. / 发现等待显式恢复的破坏性迁移失败：${dir}；正在按 --restore-db 恢复。"
  log_warn "DATA LOSS CONFIRMED by --restore-db: restoring the pre-${kind} snapshot discards every write made after it. / 已按 --restore-db 显式确认数据丢失：恢复${kind}前快照会丢弃快照之后的全部写入。"
  "${SYSTEMCTL}" stop "${SERVICE_NAME}" >/dev/null 2>&1 || true
  if ! restore_database_from_backup "${dir}" "${db_present}" "${kind}"; then
    log_error "Could not restore the snapshot at ${dir}. / 无法恢复 ${dir} 的快照。"
    return 2
  fi
  if [ -x "${BIN_PATH}" ]; then
    if ! "${SYSTEMCTL}" enable "${SERVICE_NAME}" >/dev/null 2>&1; then
      log_error "The database snapshot was restored from ${dir}, but ${SERVICE_NAME} could not be re-enabled (systemctl enable ${SERVICE_NAME} failed); it would not start on boot. Fix systemd and rerun --restore-db. / 已从 ${dir} 恢复数据库快照，但无法重新启用 ${SERVICE_NAME}（systemctl enable ${SERVICE_NAME} 失败），重启时不会自启。请修复 systemd 后重跑 --restore-db。"
      return 2
    fi
    log_ok "Re-enabled ${SERVICE_NAME} (systemctl enable ${SERVICE_NAME}); restarting the previous version / 已重新启用 ${SERVICE_NAME}（systemctl enable ${SERVICE_NAME}），正在重启旧版本"
    if ! "${SYSTEMCTL}" restart "${SERVICE_NAME}"; then
      log_error "Could not restart ${SERVICE_NAME} with the previous version. / 无法用旧版本重启服务。"
      return 2
    fi
    if report_runtime; then
      rm -f "${marker}" 2>/dev/null || true
      log_warn "Restored the pre-${kind} database from ${dir}; the previous version is running again. / 已从 ${dir} 恢复${kind}前数据库，旧版本已重新运行。"
      return 0
    fi
    log_error "The database snapshot was restored but the previous version did not become healthy; the restore marker was kept at ${marker}. / 已恢复数据库快照，但旧版本未通过健康检查；恢复标记保留在 ${marker}。"
    return 2
  fi
  "${SYSTEMCTL}" disable --now "${SERVICE_NAME}" >/dev/null 2>&1 || true
  rm -f "${marker}" 2>/dev/null || true
  log_warn "Restored the pre-${kind} database; there is no previous binary to restart. / 已恢复${kind}前数据库；此前没有可重启的旧二进制。"
  return 0
}

# 先读发布资产 schema-compat：只有它出现在已经通过 Ed25519 验签的
# SHA256SUMS 里，且 sha256 与清单一致、内容为 compatible|breaking 时才信任。
# 资产缺失、未列入签名清单、sha256 不匹配或内容非法时都回退到二进制探测。
function resolve_schema_compat() {
  local binary="$1" label="${2:-target}" version="${3:-}" work="${4:-}" sumfile="${5:-}" asset
  if [ -n "${work}" ] && [ -n "${sumfile}" ]; then
    asset="${work}/schema-compat"
    if [ -s "${asset}" ]; then
      if read_schema_compat_asset "${work}/${sumfile}" "${asset}"; then
        if [ "${SCHEMA_COMPAT_RESULT}" = "compatible" ]; then
          log_ok "Schema compatibility (${label}): compatible from the signed schema-compat asset (sha256 matched the verified manifest) / schema 兼容性（${label}）：来自已签名 schema-compat 资产（sha256 与已验签清单一致）：compatible。"
        else
          log_warn "Schema compatibility (${label}): breaking from the signed schema-compat asset (sha256 matched the verified manifest); a maintenance window (--maintenance) is required. / schema 兼容性（${label}）：来自已签名 schema-compat 资产（sha256 与已验签清单一致）：breaking；需要维护窗口（--maintenance）。"
        fi
        return 0
      fi
    else
      log_info "No signed schema-compat asset for this release; probing the verified binary. / 此发布没有已签名的 schema-compat 资产；改为探测已验签二进制。"
    fi
  fi
  probe_schema_compat "${binary}" "${label}" "${version}"
  return 0
}

# 探测新下载（已验签）二进制的 schema 兼容性。只有输出 compatible 才视为兼容；
# breaking、未知输出、非 0 退出和超时都按 breaking 处理（fail safe）。
# 旧版本（目标 < 0.20.0，--schema-compat 出现之前）不认识该参数，会直接启动
# 服务：按版本直接判 breaking 并跳过探测，不再白等 6 秒。对于知道该参数却
# 没有资产兜底的版本，仍在临时目录、临时数据库与 127.0.0.1:0 上短超时探测，
# 绝不能碰真实数据或端口。
# 结果写入 SCHEMA_COMPAT_RESULT（compatible|breaking）与 SCHEMA_COMPAT_DETAIL。
function probe_schema_compat() {
  local binary="$1" label="${2:-target}" target_version="${3:-}"
  local dir out err pid i rc=0 output="" reason="" result="breaking" started
  SCHEMA_COMPAT_RESULT="breaking"
  SCHEMA_COMPAT_DETAIL="probe did not run"
  if [ ! -x "${binary}" ]; then
    SCHEMA_COMPAT_DETAIL="binary is missing or not executable"
    log_warn "Schema compatibility probe (${label}): ${SCHEMA_COMPAT_DETAIL}; treating as breaking (fail safe) / schema 兼容性探测（${label}）：${SCHEMA_COMPAT_DETAIL}；按 breaking 处理（fail safe）。"
    return 0
  fi
  if [ -n "${target_version}" ] && version_gt "${SCHEMA_COMPAT_MIN_VERSION}" "${target_version}"; then
    SCHEMA_COMPAT_DETAIL="release ${target_version} predates --schema-compat (introduced in ${SCHEMA_COMPAT_MIN_VERSION}); probe skipped"
    log_warn "Schema compatibility probe (${label}): ${SCHEMA_COMPAT_DETAIL}; treating as breaking (fail safe). A maintenance window (--maintenance) is required. / schema 兼容性探测（${label}）：${SCHEMA_COMPAT_DETAIL}；按 breaking 处理（fail safe），需要维护窗口（--maintenance）。"
    return 0
  fi
  dir="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-schema-probe.XXXXXX" 2>/dev/null || true)"
  if [ -z "${dir}" ] || [ ! -d "${dir}" ]; then
    SCHEMA_COMPAT_DETAIL="could not create a temporary probe directory"
    log_warn "Schema compatibility probe (${label}): ${SCHEMA_COMPAT_DETAIL}; treating as breaking (fail safe) / schema 兼容性探测（${label}）：无法创建临时探测目录；按 breaking 处理（fail safe）。"
    return 0
  fi
  out="${dir}/stdout"
  err="${dir}/stderr"
  (
    cd "${dir}" || exit 1
    PIERWAVE_DB="sqlite://${dir}/probe.db?mode=rwc" \
    PIERWAVE_ADDR="127.0.0.1:0" \
    PIERWAVE_WEB_DIR="${dir}/web" \
    PIERWAVE_AGENT_DIST="${dir}/agent-dist" \
    PIERWAVE_ADMIN_PASSWORD="schema-probe-not-a-real-password" \
      exec "${binary}" --schema-compat
  ) >"${out}" 2>"${err}" </dev/null &
  pid=$!
  for ((i=0; i<60; i++)); do
    if ! kill -0 "${pid}" 2>/dev/null; then
      wait "${pid}" || rc=$?
      break
    fi
    sleep 0.1
  done
  if kill -0 "${pid}" 2>/dev/null; then
    kill -TERM "${pid}" 2>/dev/null || true
    for ((i=0; i<10; i++)); do
      kill -0 "${pid}" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "${pid}" 2>/dev/null || true
    wait "${pid}" 2>/dev/null || true
    reason="timed out"
  elif [ "${rc}" -ne 0 ]; then
    reason="exited with status ${rc}"
  fi
  output="$(head -n 1 "${out}" 2>/dev/null || true)"
  output="$(printf '%s' "${output}" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if [ -z "${reason}" ]; then
    case "${output}" in
      compatible) result="compatible" ;;
      breaking) result="breaking" ;;
      *) reason="unrecognized output (${output:0:120})" ;;
    esac
  fi
  SCHEMA_COMPAT_RESULT="${result}"
  SCHEMA_COMPAT_DETAIL="${reason}"
  rm -rf "${dir}" 2>/dev/null || true
  if [ "${result}" = "compatible" ]; then
    log_ok "Schema compatibility probe (${label}): compatible (the previous binary can run on the new schema; rollback keeps the database) / schema 兼容性探测（${label}）：compatible（旧二进制可读新 schema；回滚保留数据库）。"
  else
    if [ -n "${reason}" ]; then
      log_warn "Schema compatibility probe (${label}): ${reason}; treating as breaking (fail safe). A maintenance window (--maintenance) is required. / schema 兼容性探测（${label}）：${reason}；按 breaking 处理（fail safe），需要维护窗口（--maintenance）。"
    else
      log_warn "Schema compatibility probe (${label}): breaking; a maintenance window (--maintenance) is required. / schema 兼容性探测（${label}）：breaking；需要维护窗口（--maintenance）。"
    fi
  fi
  return 0
}

function backup_keep_count() {
  local keep="${PIERWAVE_UPGRADE_BACKUP_KEEP:-5}"
  case "${keep}" in
    ''|*[!0-9]*)
      # 必须写到 stderr：调用方用 $(backup_keep_count) 捕获 stdout，告警混进去
      # 会让 keep 变成多行文本，后续整数比较报错并跳过清理。
      log_warn "Invalid PIERWAVE_UPGRADE_BACKUP_KEEP='${keep}'; using 5. / 非法值，改用默认 5。" >&2
      printf '5'
      return 0
      ;;
  esac
  # 去掉前导 0 后再判断：0 / 00 / 000 都算非正数；同时避免把 08 当成非法数字。
  keep="$(printf '%s' "${keep}" | sed 's/^0*//')"
  if [ -z "${keep}" ]; then
    log_warn "PIERWAVE_UPGRADE_BACKUP_KEEP must be a positive integer >= 1; using 5. / 必须为不小于 1 的正整数，改用 5。" >&2
    printf '5'
    return 0
  fi
  printf '%s' "${keep}"
}

function decimal_le() {
  local a="$1" b="$2"
  if [ "${#a}" -lt "${#b}" ]; then return 0; fi
  if [ "${#a}" -gt "${#b}" ]; then return 1; fi
  if [ "${a}" = "${b}" ]; then return 0; fi
  if [[ "${a}" < "${b}" ]]; then return 0; fi
  return 1
}

function prune_upgrade_backups() {
  local keep dir old count=0 index=0 to_remove sorted
  local -a backups=()
  keep="$(backup_keep_count)"
  for dir in "${BACKUP_ROOT}"/upgrade-*; do
    [ -d "${dir}" ] || continue
    backups+=("${dir}")
  done
  count="${#backups[@]}"
  # 不用 `[ count -le keep ]`：超大（但仍全是数字）的 KEEP 会让 test 报
  # "integer expression expected" 并转而走减法，导致按负数误删全部备份。
  if decimal_le "${count}" "${keep}"; then
    log_ok "Upgrade backups kept: ${count} in ${BACKUP_ROOT} (limit ${keep}) / 已保留升级备份 ${count} 个（目录 ${BACKUP_ROOT}，上限 ${keep}）。"
    return 0
  fi
  to_remove=$((count - keep))
  sorted="$(printf '%s\n' "${backups[@]}" | LC_ALL=C sort)"
  while IFS= read -r old; do
    [ -n "${old}" ] || continue
    index=$((index + 1))
    if [ "${index}" -gt "${to_remove}" ]; then
      break
    fi
    assert_confined "${old}"
    if rm -rf "${old}"; then
      log_info "Removed old upgrade backup: ${old} / 已删除旧升级备份：${old}"
    else
      log_warn "Could not remove old upgrade backup: ${old} / 无法删除旧升级备份：${old}"
    fi
  done <<< "${sorted}"
  log_ok "Upgrade backups kept: ${keep} newest in ${BACKUP_ROOT} (limit ${keep}) / 已保留最近 ${keep} 个升级备份（目录 ${BACKUP_ROOT}，上限 ${keep}）。"
  return 0
}

# ---------------------------------------------------------------- release directory pruning
#
# 安装/升级成功后才清理 releases/<id> 目录。默认保留最近 5 个，可用
# PIERWAVE_RELEASE_KEEP 调整；current 指向的版本、切换前的 current 目标（回滚
# 需要）以及当前 BIN_PATH 指向的版本目录永远受保护。只处理直接位于
# releases/ 下的真实目录（不是符号链接、名称安全、能解析成数字版本），
# 其他条目保持不动。清理失败只 warn，绝不改变“安装成功”的结果。

function release_keep_count() {
  local keep="${PIERWAVE_RELEASE_KEEP:-${RELEASE_KEEP_DEFAULT}}"
  case "${keep}" in
    ''|*[!0-9]*)
      log_warn "Invalid PIERWAVE_RELEASE_KEEP='${keep}'; using ${RELEASE_KEEP_DEFAULT}. / 非法值，改用默认 ${RELEASE_KEEP_DEFAULT}。" >&2
      printf '%s' "${RELEASE_KEEP_DEFAULT}"
      return 0
      ;;
  esac
  keep="$(printf '%s' "${keep}" | sed 's/^0*//')"
  if [ -z "${keep}" ]; then
    log_warn "PIERWAVE_RELEASE_KEEP must be a positive integer >= 1; using ${RELEASE_KEEP_DEFAULT}. / 必须为不小于 1 的正整数，改用默认 ${RELEASE_KEEP_DEFAULT}。" >&2
    printf '%s' "${RELEASE_KEEP_DEFAULT}"
    return 0
  fi
  printf '%s' "${keep}"
}

# Follow symlinks (including relative targets) without readlink -f, which is not
# portable to macOS, then canonicalize the parent directory. Returns the
# physical path string even if the final component does not exist.
function resolve_physical_path() {
  local path="$1" target dir hops=0
  [ -n "${path}" ] || return 1
  while [ -L "${path}" ]; do
    [ "${hops}" -lt 40 ] || return 1
    target="$(readlink "${path}" 2>/dev/null)" || return 1
    case "${target}" in
      /*) path="${target}" ;;
      *) path="$(dirname "${path}")/${target}" ;;
    esac
    hops=$((hops + 1))
  done
  dir="$(cd -P "$(dirname "${path}")" 2>/dev/null && pwd -P)" || return 1
  [ -n "${dir}" ] || return 1
  if [ "${dir}" = "/" ]; then
    printf '/%s\n' "$(basename "${path}")"
  else
    printf '%s/%s\n' "${dir%/}" "$(basename "${path}")"
  fi
}

# Numeric semver-style sort key: each dotted numeric component is zero-padded
# to 12 chars, independent of locale. Non-version directory names (e.g. a
# random admin file) are rejected instead of guessed at.
function release_sort_key() {
  local name="$1" rest actual part padded key="" i
  local -a parts=()
  case "${name}" in
    legacy-*) rest="${name#legacy-}" ;;
    *) rest="${name}" ;;
  esac
  rest="${rest#v}"
  [[ "${rest}" =~ ^([0-9]+(\.[0-9]+)*) ]] || return 1
  actual="${BASH_REMATCH[1]}"
  IFS='.' read -r -a parts <<< "${actual}"
  for ((i = 0; i < 6; i++)); do
    part="${parts[i]:-0}"
    padded="$(printf '%012s' "${part}" | tr ' ' '0')"
    key="${key}${padded}."
  done
  printf '%s' "${key}"
  return 0
}

function release_add_protected_path() {
  local path="$1" resolved dir
  [ -n "${path}" ] || return 0
  resolved="$(resolve_physical_path "${path}" 2>/dev/null || true)"
  [ -n "${resolved}" ] || return 0
  if [ -d "${resolved}" ]; then
    dir="${resolved}"
  else
    # BIN_PATH resolves to a file (…/<release>/pierwave-master): protect its dir.
    dir="$(dirname "${resolved}")"
    [ -d "${dir}" ] || return 0
  fi
  case "${RELEASE_PROTECTED_LOOKUP}" in
    *$'\n'"${dir}"$'\n'*) ;;
    *) RELEASE_PROTECTED_LOOKUP="${RELEASE_PROTECTED_LOOKUP}${dir}"$'\n' ;;
  esac
  return 0
}

function release_add_protected_link_value() {
  local link="$1" value="$2" path
  [ -n "${value}" ] || return 0
  case "${value}" in
    /*) path="${value}" ;;
    *) path="$(dirname "${link}")/${value}" ;;
  esac
  release_add_protected_path "${path}"
  return 0
}

function prune_releases() {
  local keep releases_real entry name key candidate candidate_real sorted nl=$'\n'
  local is_protected protected=0 used removed=0
  local -a candidates=()

  keep="$(release_keep_count)"
  if [ ! -d "${RELEASES_DIR}" ]; then
    return 0
  fi
  if [ -L "${RELEASES_DIR}" ]; then
    log_warn "Refusing to prune: ${RELEASES_DIR} is a symlink. / 拒绝清理：${RELEASES_DIR} 是符号链接。"
    return 0
  fi
  if ! releases_real="$(cd -P "${RELEASES_DIR}" 2>/dev/null && pwd -P)"; then
    log_warn "Could not resolve ${RELEASES_DIR}; skipping release pruning. / 无法解析 ${RELEASES_DIR}；跳过版本目录清理。"
    return 0
  fi

  RELEASE_PROTECTED_LOOKUP=$'\n'
  release_add_protected_path "${CURRENT_LINK}"
  release_add_protected_path "${BIN_PATH}"
  if [ -n "${RELEASE_DIR:-}" ]; then
    release_add_protected_path "${RELEASE_DIR}"
  fi
  if [ "${CURRENT_PREV_IS_SYMLINK:-0}" = "1" ]; then
    release_add_protected_link_value "${CURRENT_LINK}" "${CURRENT_PREV_TARGET:-}"
  fi
  if [ "${BIN_PREV_IS_SYMLINK:-0}" = "1" ]; then
    release_add_protected_link_value "${BIN_PATH}" "${BIN_PREV_LINK_TARGET:-}"
  fi

  for entry in "${RELEASES_DIR}"/*; do
    [ -e "${entry}" ] || [ -L "${entry}" ] || continue
    name="${entry##*/}"
    if [ -L "${entry}" ]; then
      log_warn "Skipping symlink in release directory (not following/deleting it): ${entry} / 跳过版本目录中的符号链接（不跟随、不删除）：${entry}"
      continue
    fi
    [ -d "${entry}" ] || continue
    if ! release_id_is_valid "${name}"; then
      log_warn "Skipping release directory with an invalid name: ${entry} / 跳过名称非法的版本目录：${entry}"
      continue
    fi
    if ! key="$(release_sort_key "${name}")"; then
      log_warn "Skipping unrecognized release directory ${entry}; leaving it untouched. / 跳过无法识别版本的版本目录 ${entry}；保持不动。"
      continue
    fi
    candidates+=("${key}"$'\t'"${name}")
  done

  if [ "${#candidates[@]}" -eq 0 ]; then
    log_ok "Release directories kept: 0 in ${RELEASES_DIR} (limit ${keep}) / 已保留 0 个版本目录（目录 ${RELEASES_DIR}，上限 ${keep}）。"
    return 0
  fi
  if ! sorted="$(printf '%s\n' "${candidates[@]}" | LC_ALL=C sort -t $'\t' -k1,1 -k2,2 -r)"; then
    log_warn "Could not sort release directories; leaving them untouched. / 无法排序版本目录；保持不动。"
    return 0
  fi

  # First pass: count the always-protected entries (they consume part of the
  # keep budget, so a low KEEP can never starve current/rollback).
  while IFS=$'\t' read -r key name; do
    [ -n "${name}" ] || continue
    candidate_real="${releases_real}/${name}"
    is_protected=0
    case "${RELEASE_PROTECTED_LOOKUP}" in
      *"${nl}${candidate_real}${nl}"*) is_protected=1 ;;
    esac
    if [ "${is_protected}" = "1" ]; then
      protected=$((protected + 1))
    fi
  done <<< "${sorted}"
  used="${protected}"

  while IFS=$'\t' read -r key name; do
    [ -n "${name}" ] || continue
    candidate="${RELEASES_DIR}/${name}"
    candidate_real="${releases_real}/${name}"
    is_protected=0
    case "${RELEASE_PROTECTED_LOOKUP}" in
      *"${nl}${candidate_real}${nl}"*) is_protected=1 ;;
    esac
    if [ "${is_protected}" = "1" ]; then
      continue
    fi
    if decimal_le "${keep}" "${used}"; then
      # Revalidate immediately before deleting; never follow/delete symlinks.
      if [ -L "${candidate}" ] || [ ! -d "${candidate}" ]; then
        continue
      fi
      if ! release_id_is_valid "${name}"; then
        continue
      fi
      case "${candidate}" in
        "${RELEASES_DIR}"/*) ;;
        *)
          log_warn "Refusing to remove ${candidate}: outside ${RELEASES_DIR} / 拒绝删除 ${candidate}：不在 ${RELEASES_DIR} 内"
          continue
          ;;
      esac
      if rm -rf "${candidate}" 2>/dev/null; then
        removed=$((removed + 1))
        log_info "Removed old release directory: ${candidate} / 已删除旧版本目录：${candidate}"
      else
        log_warn "Could not remove old release directory: ${candidate}; the install/upgrade still succeeded. / 无法删除旧版本目录 ${candidate}；安装/升级仍然成功。"
      fi
    else
      used=$((used + 1))
    fi
  done <<< "${sorted}"
  log_ok "Release directories kept: ${used} in ${RELEASES_DIR} (limit ${keep}; removed ${removed}; current and rollback targets are always protected) / 已保留 ${used} 个版本目录（目录 ${RELEASES_DIR}，上限 ${keep}；删除 ${removed} 个；current 与回滚目标始终受保护）。"
  return 0
}

function do_install() {
  require_root
  require_systemd
  acquire_install_lock

  # 上一次破坏性升级/安装失败留下了等待显式确认的快照：--restore-db 只做恢复，
  # 不重新下载或安装。没有待恢复标记时，--restore-db 留给本次失败回滚使用。
  if [ "${RESTORE_DB:-0}" = "1" ]; then
    local pending_restore_rc=0
    recover_pending_database_restore || pending_restore_rc=$?
    if [ "${pending_restore_rc}" = "0" ]; then
      exit 0
    fi
    if [ "${pending_restore_rc}" != "1" ]; then
      die "Explicit database restore failed; inspect the output above and the snapshot directory. / 显式恢复数据库失败；请检查上方输出与快照目录。"
    fi
  fi

  # 初始管理员密码必须与 master 启动参数 / HTTP 建用户保持同一规则（>= 8 字符）。
  # 已有数据或已有 env 时这个 --admin-password 本来就会被忽略：只告警、不保留
  # 这个无效值；全新安装则必须在下载与改动任何文件之前就拒绝。
  if [ -n "${ADMIN_PASSWORD}" ] && ! admin_password_is_valid "${ADMIN_PASSWORD}"; then
    if [ -f "${ENV_FILE}" ] || database_has_users; then
      log_warn "Ignoring --admin-password: it is shorter than 8 characters and is not kept. The existing administrator password is unchanged. / 已忽略 --admin-password：少于 8 个字符，不会保留该无效密码；已有管理员密码保持不变。"
      ADMIN_PASSWORD=""
    else
      die "Initial admin password must be at least 8 characters (--admin-password). / 初始管理员密码至少需要 8 个字符（--admin-password）。"
    fi
  fi

  # 重新 install 会覆盖已有二进制 / 前端 / 配置 / 数据库，必须先确认是不是
  # 已有安装：是的话先做完整快照（至少数据库 + 配置，另有二进制 / 前端 /
  # Agent 分发 / unit 的工作快照），之后任何失败都回滚。全新安装保持原行为。
  local was_existing=0
  if [ -x "${BIN_PATH}" ] || [ -f "${ENV_FILE}" ] || [ -e "${DATA_DIR}/pierwave.db" ] \
     || [ -d "${WEB_DIR}" ] || [ -d "${AGENT_DIST_DIR}" ] || [ -f "${UNIT_PATH}" ]; then
    was_existing=1
  fi
  INSTALL_WAS_EXISTING="${was_existing}"
  INSTALL_HAD_BINARY=0
  if [ -x "${BIN_PATH}" ]; then
    INSTALL_HAD_BINARY=1
  fi
  if [ "${was_existing}" = "1" ]; then
    record_binary_state
  fi
  INSTALL_STATE="idle"
  INSTALL_BACKUP_DIR=""
  INSTALL_BACKUP_DB_PRESENT=0
  INSTALL_BACKUP_WAL_PRESENT=0
  INSTALL_BACKUP_SHM_PRESENT=0
  INSTALL_BACKUP_CONFIG_PRESENT=0
  INSTALL_PREV_VERSION=""

  local version="${VERSION}"
  if [ -z "${version}" ]; then
    version="$(latest_version || true)"
    [ -n "${version}" ] || die "Could not determine the latest release. Pass --version vX.Y.Z explicitly."
  fi
  assert_release_version "${version}"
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

  # 覆盖已有安装前先探测新二进制的 schema 兼容性（全新安装没有旧库可破坏，不探测）。
  # 任何不是 compatible 的结果都按 breaking 处理；breaking 必须显式维护窗口。
  INSTALL_SCHEMA_COMPAT=""
  INSTALL_SCHEMA_BREAKING=0
  if [ "${was_existing}" = "1" ]; then
    download_optional "${RELEASE_BASE}/${version}/schema-compat" "${work}/schema-compat"
    # 下载的文件还不是可执行位；只在临时工作目录里加，不动已安装的二进制。
    chmod 0755 "${work}/${asset}" 2>/dev/null || true
    resolve_schema_compat "${work}/${asset}" "install over existing installation" "${version}" "${work}" "${sumfile}"
    INSTALL_SCHEMA_COMPAT="${SCHEMA_COMPAT_RESULT}"
    if [ "${SCHEMA_COMPAT_RESULT}" != "compatible" ]; then
      INSTALL_SCHEMA_BREAKING=1
      if [ "${MAINTENANCE}" != "1" ]; then
        die "Refusing to install over the existing installation: the new binary reports breaking schema compatibility or the probe could not confirm compatibility. Breaking installs must run in a maintenance window so writes can be stopped before the snapshot. Rerun with --maintenance after stopping writes; nothing was changed. / 拒绝覆盖已有安装：新二进制报告 breaking schema 兼容性，或探测无法确认兼容。破坏性安装必须进入维护窗口，先停写入再做快照。请在停写后用 --maintenance 重跑；本次未改动任何文件。"
      fi
    fi
  fi

  # 先把前端与 Agent 分发目录也下载验签到工作目录，全部成功再改动安装。
  fetch_web "${version}" "${work}" "${sumfile}"
  fetch_agent_dist "${work}"
  ensure_layout

  if [ "${was_existing}" = "1" ]; then
    INSTALL_PREV_VERSION="$(installed_version || true)"
    INSTALL_PREV_VERSION="${INSTALL_PREV_VERSION:-unknown}"

    if [ -x "${BIN_PATH}" ]; then
      cp -f "${BIN_PATH}" "${work}/binary.bak" \
        || die "Could not snapshot ${BIN_PATH}; refusing to install over the existing installation. / 无法保存现有二进制快照，拒绝覆盖已有安装。"
    fi
    if [ -d "${WEB_DIR}" ]; then
      cp -R "${WEB_DIR}" "${work}/web.bak" \
        || die "Could not snapshot ${WEB_DIR}; refusing to install over the existing installation. / 无法保存现有前端快照，拒绝覆盖已有安装。"
    fi
    if [ -d "${AGENT_DIST_DIR}" ]; then
      cp -R "${AGENT_DIST_DIR}" "${work}/agent-dist.bak" \
        || die "Could not snapshot ${AGENT_DIST_DIR}; refusing to install over the existing installation. / 无法保存现有 Agent 分发快照，拒绝覆盖已有安装。"
    fi
    if [ -f "${UNIT_PATH}" ]; then
      cp -f "${UNIT_PATH}" "${work}/unit.bak" \
        || die "Could not snapshot ${UNIT_PATH}; refusing to install over the existing installation. / 无法保存现有 systemd unit 快照，拒绝覆盖已有安装。"
    fi
    if [ -f "${ENV_FILE}" ]; then
      cp -f "${ENV_FILE}" "${work}/env.bak" \
        || die "Could not snapshot ${ENV_FILE}; refusing to install over the existing installation. / 无法保存现有配置快照，拒绝覆盖已有安装。"
    fi

    # 维护模式：先停服务，再做停写数据库快照（否则在线 .backup 仍可能与写入并发）。
    if [ "${MAINTENANCE}" = "1" ]; then
      log_info "Maintenance mode: stopping ${SERVICE_NAME} before the database snapshot so no writes race the snapshot / 维护模式：先停止 ${SERVICE_NAME}，再对数据库做停写快照"
      if ! "${SYSTEMCTL}" stop "${SERVICE_NAME}" >/dev/null 2>&1; then
        die "Maintenance mode: could not stop ${SERVICE_NAME}; install aborted before changing the installation. / 维护模式：无法停止 ${SERVICE_NAME}；已在改动安装前中止安装。"
      fi
    fi

    # 持久快照：数据库（一致性）+ 现有配置。失败则拒绝安装，现有安装未改动。
    if ! backup_database_snapshot "install" "${INSTALL_PREV_VERSION}" "${version}" 1 "${ENV_FILE}"; then
      if [ "${MAINTENANCE}" = "1" ]; then
        log_warn "Database snapshot failed after the maintenance stop; restarting the previous service. / 停服后数据库快照失败，正在重新启动旧服务。"
        "${SYSTEMCTL}" start "${SERVICE_NAME}" >/dev/null 2>&1 || true
      fi
      die "Install aborted: the pre-install snapshot failed; the existing installation was not changed. / 安装中止：安装前快照失败，现有安装未改动。"
    fi
    INSTALL_BACKUP_DIR="${BACKUP_DIR}"
    INSTALL_BACKUP_DB_PRESENT="${BACKUP_DB_PRESENT}"
    INSTALL_BACKUP_WAL_PRESENT="${BACKUP_WAL_PRESENT}"
    INSTALL_BACKUP_SHM_PRESENT="${BACKUP_SHM_PRESENT}"
    INSTALL_BACKUP_CONFIG_PRESENT="${BACKUP_CONFIG_PRESENT}"
    log_info "Existing installation detected; rollback snapshot ready at ${INSTALL_BACKUP_DIR}. / 检测到已有安装，回滚快照已就绪：${INSTALL_BACKUP_DIR}。"
    INSTALL_STATE="applying"
  fi

  if [ -f "${work}/binary.bak" ]; then
    migrate_legacy_binary_to_release "${work}/binary.bak"
  fi
  prepare_release_binary "${version}" "${work}/${asset}"
  if ! update_current_link "${RELEASE_DIR}"; then
    die "Could not update ${CURRENT_LINK} to ${RELEASE_DIR}. / 无法更新 ${CURRENT_LINK} 指向 ${RELEASE_DIR}。"
  fi
  if ! ensure_bin_path_symlink; then
    die "Could not point ${BIN_PATH} at ${CURRENT_LINK}/pierwave-master. / 无法让 ${BIN_PATH} 指向 ${CURRENT_LINK}/pierwave-master。"
  fi
  log_ok "Installed ${BIN_PATH} -> ${CURRENT_LINK} -> ${RELEASE_DIR} (${version}) / 已安装 ${BIN_PATH}（经 ${CURRENT_LINK} 指向 ${RELEASE_DIR}，${version}）"

  local password="${ADMIN_PASSWORD}"
  resolve_addr
  if [ -f "${ENV_FILE}" ]; then
    log_warn "Existing ${ENV_FILE} kept; admin password unchanged"
    update_existing_env_file
  else
    local existing_data=0
    if database_has_users; then
      existing_data=1
    fi
    if [ -z "${password}" ]; then
      password="$(random_admin_password)"
    fi
    if [ "${existing_data}" = "1" ]; then
      log_warn "Existing data found at ${DATA_DIR}; the database already contains users, so no new admin account was created."
      log_warn "  Use the existing administrator account. PIERWAVE_ADMIN_PASSWORD only applies when the database is first created; install/upgrade never resets an existing admin password."
      log_warn "  已有数据：不会创建或重置管理员账号，请使用已有管理员；如已遗失，可用其他管理员在面板「用户」中重置，或恢复含已知密码的数据库备份。"
      if [ -n "${ADMIN_PASSWORD}" ]; then
        # 这个值不会生效，也不应留在 env 里（可能不足 8 位，日后全新初始化会被
        # master 拒绝）。写一个静默的合法随机值，保证 env 里没有无效密码。
        password="$(random_admin_password)"
        log_warn "  Ignoring --admin-password for the existing database; it does not reset the admin password and is not kept. / 已有数据库不会使用 --admin-password，也不会保留这个值。"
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
  # systemd 提交点 / commit point：`systemctl restart` 一旦提交给 PID1 就无法撤回。
  # 此前失败可由 on_exit/rollback_install 完整回滚旧版本；此后不再并发送出第二个
  # restart —— 先等当前 restart 返回，再由 report_runtime 的健康检查决定是否回滚
  # （只有 rollback_install 才会用旧版本再次 restart）。
  # Do not add a concurrent start/restart while this systemd job may still be running.
  "${SYSTEMCTL}" restart "${SERVICE_NAME}"
  if ! report_runtime; then
    die "Installation failed: the service did not become healthy (see errors above). / 安装失败：服务未能通过健康检查（见上方错误）。"
  fi
  INSTALL_STATE="done"
  clear_pending_restore_markers
  if [ "${was_existing}" = "1" ]; then
    log_ok "Install snapshot kept at ${INSTALL_BACKUP_DIR} (previous database/config). On a failed repair install, rollback keeps the database and does not restore this snapshot; only --restore-db restores it and discards writes made after the snapshot. Snapshots are not auto-pruned; remove manually or with uninstall --purge. / 安装快照保留在 ${INSTALL_BACKUP_DIR}（旧数据库与配置）。覆盖安装失败回滚时保留数据库，不恢复该快照；只有 --restore-db 才会恢复（并丢弃快照之后的写入）。快照不会自动清理，可手动删除或用 uninstall --purge。"
  fi
  if ! prune_releases; then
    log_warn "Release directory pruning failed; the install still succeeded. / 版本目录清理失败；安装仍然成功。"
  fi
}

function do_upgrade() {
  require_root
  [ -x "${BIN_PATH}" ] || die "PierWave is not installed. Run 'install' first."
  acquire_install_lock

  record_binary_state

  # 上一次破坏性升级失败留下了等待显式确认的快照：--restore-db 只做恢复，
  # 不重新下载或升级。没有待恢复标记时，--restore-db 留给本次失败回滚使用。
  if [ "${RESTORE_DB:-0}" = "1" ]; then
    local pending_restore_rc=0
    recover_pending_database_restore || pending_restore_rc=$?
    if [ "${pending_restore_rc}" = "0" ]; then
      exit 0
    fi
    if [ "${pending_restore_rc}" != "1" ]; then
      die "Explicit database restore failed; inspect the output above and the snapshot directory. / 显式恢复数据库失败；请检查上方输出与快照目录。"
    fi
  fi

  ensure_layout

  local current version
  current="$(installed_version)"
  version="${VERSION}"
  if [ -z "${version}" ]; then
    version="$(latest_version || true)"
    [ -n "${version}" ] || die "Could not determine the latest release. Pass --version vX.Y.Z explicitly."
  fi
  assert_release_version "${version}"

  if [ -n "${current}" ] && ! version_gt "${version}" "${current}"; then
    die "Refusing to upgrade: ${version} is not newer than installed ${current} (downgrades are not supported)"
  fi

  log_info "Upgrading ${current:-unknown} -> ${version}"

  local target asset sumfile work
  target="$(detect_target)"
  asset="pierwave-master-${target}"
  sumfile="SHA256SUMS-${target}"
  WORK_DIR="$(mktemp -d)"
  local work="${WORK_DIR}"
  download "${RELEASE_BASE}/${version}/${asset}" "${work}/${asset}"
  download_optional "${RELEASE_BASE}/${version}/${sumfile}" "${work}/${sumfile}"
  download_optional "${RELEASE_BASE}/${version}/${sumfile}.sig" "${work}/${sumfile}.sig"
  download_optional "${RELEASE_BASE}/${version}/schema-compat" "${work}/schema-compat"
  verify_release "${work}/${sumfile}" "${work}/${sumfile}.sig" "${asset}" "${work}/${asset}"

  # 用新下载（已验签）的二进制判断 schema 兼容性：只有 compatible 才走默认路径，
  # breaking / 未知 / 超时一律按 breaking 处理，必须显式进入维护模式。
  UPGRADE_SCHEMA_COMPAT=""
  UPGRADE_SCHEMA_BREAKING=0
  # 下载的文件还不是可执行位；只在临时工作目录里加，不动已安装的二进制。
  chmod 0755 "${work}/${asset}" 2>/dev/null || true
  resolve_schema_compat "${work}/${asset}" "upgrade ${current:-unknown} -> ${version}" "${version}" "${work}" "${sumfile}"
  UPGRADE_SCHEMA_COMPAT="${SCHEMA_COMPAT_RESULT}"
  if [ "${SCHEMA_COMPAT_RESULT}" != "compatible" ]; then
    UPGRADE_SCHEMA_BREAKING=1
    if [ "${MAINTENANCE}" != "1" ]; then
      die "Refusing to upgrade ${current:-unknown} -> ${version}: the new binary reports breaking schema compatibility or the probe could not confirm compatibility. Breaking upgrades must run in a maintenance window so writes can be stopped before the snapshot. Rerun with --maintenance after stopping writes; nothing was changed. / 拒绝升级 ${current:-unknown} -> ${version}：新二进制报告 breaking schema 兼容性，或探测无法确认兼容。破坏性升级必须进入维护窗口，先停写入再做快照。请在停写后用 --maintenance 重跑；本次未改动任何文件。"
    fi
  fi

  fetch_web "${version}" "${work}" "${sumfile}"
  fetch_agent_dist "${work}"

  UPGRADE_PREV_VERSION="${current}"
  UPGRADE_TARGET_VERSION="${version}"

  # 在改动任何已安装文件（以及停服复制数据库）之前，把旧版本快照放进工作目录。
  # 健康检查失败时要把前端、Agent 分发目录与 unit 一起还原，而不只是二进制。
  cp -f "${BIN_PATH}" "${work}/binary.bak" \
    || die "Could not snapshot ${BIN_PATH}; refusing to upgrade. / 无法保存现有二进制快照，拒绝升级。"
  if [ -d "${WEB_DIR}" ]; then
    cp -R "${WEB_DIR}" "${work}/web.bak" \
      || die "Could not snapshot ${WEB_DIR}; refusing to upgrade. / 无法保存现有前端快照，拒绝升级。"
  fi
  if [ -d "${AGENT_DIST_DIR}" ]; then
    cp -R "${AGENT_DIST_DIR}" "${work}/agent-dist.bak" \
      || die "Could not snapshot ${AGENT_DIST_DIR}; refusing to upgrade. / 无法保存现有 Agent 分发快照，拒绝升级。"
  fi
  if [ -f "${UNIT_PATH}" ]; then
    cp -f "${UNIT_PATH}" "${work}/unit.bak" \
      || die "Could not snapshot ${UNIT_PATH}; refusing to upgrade. / 无法保存现有 systemd unit 快照，拒绝升级。"
  fi
  if [ -f "${ENV_FILE}" ]; then
    cp -f "${ENV_FILE}" "${work}/env.bak" \
      || die "Could not snapshot ${ENV_FILE}; refusing to upgrade. / 无法保存现有配置快照，拒绝升级。"
  fi

  # 维护模式：在停写快照之前先停服务，确保没有写入与快照并发。
  if [ "${MAINTENANCE}" = "1" ]; then
    log_info "Maintenance mode: stopping ${SERVICE_NAME} before the database snapshot so no writes race the snapshot / 维护模式：先停止 ${SERVICE_NAME}，再对数据库做停写快照"
    if ! "${SYSTEMCTL}" stop "${SERVICE_NAME}" >/dev/null 2>&1; then
      die "Maintenance mode: could not stop ${SERVICE_NAME}; upgrade aborted before changing the installation. / 维护模式：无法停止 ${SERVICE_NAME}；已在改动安装前中止升级。"
    fi
  fi

  # 一致性数据库备份必须在启动新版本（以及任何迁移）之前完成。
  # 备份失败时拒绝升级：此时已安装文件还没动（若走了无 sqlite3 的停服复制路径，
  # 备份函数会自行重新启动旧服务）。
  if ! backup_database_for_upgrade; then
    if [ "${MAINTENANCE}" = "1" ]; then
      log_warn "Database snapshot failed after the maintenance stop; restarting the previous service. / 停服后数据库快照失败，正在重新启动旧服务。"
      "${SYSTEMCTL}" start "${SERVICE_NAME}" >/dev/null 2>&1 || true
    fi
    die "Upgrade aborted: the pre-upgrade database backup failed; the installation was not changed. / 升级中止：升级前数据库备份失败，现有安装未改动。"
  fi

  # 从这里开始会替换 / 删除已安装内容；之后的任何异常退出都由 on_exit 触发回滚。
  UPGRADE_STATE="applying"
  cp -f "${BIN_PATH}" "${BIN_PATH}.bak"
  log_ok "Kept previous binary at ${BIN_PATH}.bak / 已保留旧二进制：${BIN_PATH}.bak"
  migrate_legacy_binary_to_release "${work}/binary.bak"
  prepare_release_binary "${version}" "${work}/${asset}"
  if ! update_current_link "${RELEASE_DIR}"; then
    die "Could not update ${CURRENT_LINK} to ${RELEASE_DIR}. / 无法更新 ${CURRENT_LINK} 指向 ${RELEASE_DIR}。"
  fi
  if ! ensure_bin_path_symlink; then
    die "Could not point ${BIN_PATH} at ${CURRENT_LINK}/pierwave-master. / 无法让 ${BIN_PATH} 指向 ${CURRENT_LINK}/pierwave-master。"
  fi
  log_ok "Active release: ${RELEASE_DIR} (${BIN_PATH} -> ${CURRENT_LINK}/pierwave-master) / 当前版本目录：${RELEASE_DIR}"
  if [ -n "${WEB_STAGE}" ]; then
    install_web_tree "${WEB_STAGE}"
  fi
  install_agent_dist
  write_unit
  # Existing installs from older installers lack PIERWAVE_AGENT_CACHE; add it to
  # the env file (password and other keys untouched) so the release cache becomes
  # writable under ProtectSystem=strict. Upgrade never changes the bind address.
  update_existing_env_file 0
  check_xray
  # systemd 提交点 / commit point：`systemctl restart` 一旦提交给 PID1 就无法撤回。
  # 此前失败可由 on_exit/rollback_upgrade 完整回滚旧版本；此后不再并发送出第二个
  # restart —— 先等当前 restart 返回，再由 report_runtime 的健康检查决定是否回滚
  # （只有 rollback_upgrade 才会用旧版本再次 restart）。
  # Do not add a concurrent start/restart while this systemd job may still be running.
  "${SYSTEMCTL}" restart "${SERVICE_NAME}"
  if report_runtime; then
    UPGRADE_STATE="done"
    log_ok "Upgrade finished: ${version} / 升级完成：${version}"
    if [ -n "${UPGRADE_BACKUP_DIR}" ]; then
      log_ok "Pre-upgrade database snapshot kept at ${UPGRADE_BACKUP_DIR} (upgrade ${current:-unknown} -> ${version}). Rollback keeps the database and does not restore this snapshot; only --restore-db restores it (and discards writes made after the snapshot). Older upgrade-* snapshots are pruned by PIERWAVE_UPGRADE_BACKUP_KEEP (default 5). / 升级前数据库快照保留在 ${UPGRADE_BACKUP_DIR}（升级 ${current:-unknown} -> ${version}）。回滚保留数据库，不会恢复该快照；只有 --restore-db 才会恢复（并丢弃快照之后的写入）。更旧的 upgrade-* 快照按 PIERWAVE_UPGRADE_BACKUP_KEEP（默认 5）清理。"
    fi
    clear_pending_restore_markers
    prune_upgrade_backups
    if ! prune_releases; then
      log_warn "Release directory pruning failed; the upgrade still succeeded. / 版本目录清理失败；升级仍然成功。"
    fi
  else
    rollback_upgrade
    exit 1
  fi
}

function rollback_upgrade() {
  local work="${WORK_DIR:-}"
  case "${UPGRADE_STATE:-idle}" in
    applying|rolling-back) ;;
    *) return 0 ;;
  esac
  UPGRADE_STATE="rolling-back"
  log_error "New version did not become healthy or the upgrade failed; rolling back / 新版本未通过健康检查或升级失败，正在回滚"

  # 回滚前先停服：替换二进制 / 前端 / unit 与数据库时不能有写者。
  "${SYSTEMCTL}" stop "${SERVICE_NAME}" >/dev/null 2>&1 || true

  rollback_binary_layout "${work}"

  assert_confined "${WEB_DIR}"
  if [ -n "${work}" ] && [ -d "${work}/web.bak" ]; then
    rm -rf "${WEB_DIR}"
    cp -R "${work}/web.bak" "${WEB_DIR}" \
      && chmod -R u+rwX,go+rX "${WEB_DIR}" \
      || log_error "Could not restore ${WEB_DIR}. / 无法恢复前端。"
  else
    rm -rf "${WEB_DIR}"
  fi
  assert_confined "${AGENT_DIST_DIR}"
  if [ -n "${work}" ] && [ -d "${work}/agent-dist.bak" ]; then
    rm -rf "${AGENT_DIST_DIR}"
    cp -R "${work}/agent-dist.bak" "${AGENT_DIST_DIR}" \
      && chmod -R u+rwX,go+rX "${AGENT_DIST_DIR}" \
      || log_error "Could not restore ${AGENT_DIST_DIR}. / 无法恢复 Agent 分发目录。"
  else
    rm -rf "${AGENT_DIST_DIR}"
  fi
  if [ -n "${work}" ] && [ -f "${work}/unit.bak" ]; then
    cp -f "${work}/unit.bak" "${UNIT_PATH}" \
      || log_error "Could not restore ${UNIT_PATH}. / 无法恢复 systemd unit。"
  else
    rm -f "${UNIT_PATH}"
  fi
  if [ -n "${work}" ] && [ -f "${work}/env.bak" ]; then
    install -m 0600 "${work}/env.bak" "${ENV_FILE}" \
      || log_error "Could not restore ${ENV_FILE}. / 无法恢复配置文件。"
  fi
  "${SYSTEMCTL}" daemon-reload >/dev/null 2>&1 || true

  if [ "${RESTORE_DB:-0}" = "1" ]; then
    # 显式确认的数据丢失路径：只有 --restore-db 才恢复快照。
    log_warn "Explicit --restore-db: restoring the pre-upgrade database snapshot. DATA LOSS CONFIRMED: writes made after that snapshot will be discarded. / 已按 --restore-db 显式确认恢复升级前数据库快照：快照之后的写入将全部丢弃（数据丢失确认）。"
    local db_restored=0
    if restore_database_from_backup "${UPGRADE_BACKUP_DIR:-}" "${UPGRADE_BACKUP_DB_PRESENT:-0}" "upgrade"; then
      db_restored=1
    else
      log_error "Could not restore the pre-upgrade database from ${UPGRADE_BACKUP_DIR:-unknown}. / 无法恢复升级前数据库。"
    fi
    if [ "${db_restored}" = "1" ]; then
      if [ "${UPGRADE_BACKUP_DB_PRESENT:-0}" = "1" ]; then
        if [ "${ROLLBACK_MIGRATED_SAVED:-0}" = "1" ]; then
          log_warn "Rollback restored the pre-upgrade database snapshot. Writes made after that snapshot are lost; the post-migration database was kept at ${ROLLBACK_MIGRATED_PATH} for recovery. / 回滚已恢复升级前数据库快照：快照之后的写入会丢失；迁移后的数据库已保留在 ${ROLLBACK_MIGRATED_PATH} 供恢复。"
        else
          log_warn "Rollback restored the pre-upgrade database snapshot. Writes made after that snapshot are lost. / 回滚已恢复升级前数据库快照：快照之后的写入会丢失。"
        fi
      else
        if [ "${ROLLBACK_MIGRATED_SAVED:-0}" = "1" ]; then
          log_warn "No database existed before the upgrade; the database created by the failed upgrade was kept at ${ROLLBACK_MIGRATED_PATH}. Writes made after the pre-upgrade snapshot are lost. / 升级前不存在数据库；失败升级创建的数据库已保留在 ${ROLLBACK_MIGRATED_PATH}；升级前快照之后的写入会丢失。"
        else
          log_warn "No database existed before the upgrade; the database created by the failed upgrade was removed. / 升级前不存在数据库；失败升级创建的数据库已移除。"
        fi
      fi
    fi
  elif [ "${UPGRADE_SCHEMA_BREAKING:-0}" = "1" ]; then
    # 破坏性升级失败：默认不恢复数据库，停服，保留迁移后库 / 快照 / 日志。
    # 旧二进制虽已还原，但可能读不了新 schema，所以不重启，等 --restore-db 显式确认。
    disable_unit_for_breaking_failure
    save_post_failure_database "${UPGRADE_BACKUP_DIR:-}"
    write_restore_pending_marker "${UPGRADE_BACKUP_DIR:-}" "upgrade" || true
    log_error "Breaking upgrade failed: the pre-upgrade database was NOT restored and ${SERVICE_NAME} is stopped and disabled for boot. The previous binary was restored to ${BIN_PATH} but is not started because it may not read the new schema. / 破坏性升级失败：未自动恢复升级前数据库，${SERVICE_NAME} 已停止并禁用开机自启。旧二进制已还原到 ${BIN_PATH}，但可能无法读取新 schema，因此未重启。"
    log_error "Kept for explicit recovery: pre-upgrade snapshot ${UPGRADE_BACKUP_DIR:-none}; migrated database ${ROLLBACK_MIGRATED_PATH:-${DATA_DIR}/pierwave.db}; logs: journalctl -u ${SERVICE_NAME} -n 100 --no-pager. / 已保留供显式恢复：升级前快照 ${UPGRADE_BACKUP_DIR:-none}；迁移后的数据库 ${ROLLBACK_MIGRATED_PATH:-${DATA_DIR}/pierwave.db}；日志：journalctl -u ${SERVICE_NAME} -n 100 --no-pager。"
    log_error "To restore the snapshot and accept losing writes made after it, rerun with --restore-db (explicit data-loss confirmation): install.sh upgrade --restore-db. That path re-enables the unit (systemctl enable ${SERVICE_NAME}) and starts the previous version. / 如需恢复快照并接受丢失快照之后的写入，请显式确认后重跑：install.sh upgrade --restore-db；该路径会重新启用 unit（systemctl enable ${SERVICE_NAME}）并启动旧版本。"
    UPGRADE_STATE="restore-required"
    return 0
  else
    # 兼容升级默认路径：保留数据库（包含快照之后的写入），只回滚程序文件。
    log_warn "Database kept at ${DATA_DIR}/pierwave.db including writes made after the snapshot; the pre-upgrade snapshot at ${UPGRADE_BACKUP_DIR:-none} was NOT auto-restored. If you need to restore it (this discards later writes), use --restore-db (explicit data-loss confirmation). / 数据库保留在 ${DATA_DIR}/pierwave.db（包含快照之后的写入）；升级前快照 ${UPGRADE_BACKUP_DIR:-none} 未自动恢复。如需恢复该快照（会丢弃之后的写入），请使用 --restore-db 显式确认。"
  fi

  if ! "${SYSTEMCTL}" restart "${SERVICE_NAME}"; then
    log_error "Could not restart ${SERVICE_NAME} with the previous version. / 无法用旧版本重启服务。"
  fi
  if report_runtime; then
    log_warn "Rolled back to ${UPGRADE_PREV_VERSION:-the previous version} / 已回滚到 ${UPGRADE_PREV_VERSION:-上一版本}"
    UPGRADE_STATE="rolled-back"
  else
    log_error "Rollback also failed; manual attention required. / 回滚也失败，需要人工处理。"
    log_error "Pre-upgrade database backup: ${UPGRADE_BACKUP_DIR:-none}. / 升级前数据库备份：${UPGRADE_BACKUP_DIR:-none}。"
    if [ "${ROLLBACK_MIGRATED_SAVED:-0}" = "1" ]; then
      log_error "Post-migration database kept at: ${ROLLBACK_MIGRATED_PATH}. / 迁移后的数据库已保留在：${ROLLBACK_MIGRATED_PATH}。"
    fi
    UPGRADE_STATE="rollback-failed"
  fi
}

function rollback_install() {
  local work="${WORK_DIR:-}"
  case "${INSTALL_STATE:-idle}" in
    applying|rolling-back) ;;
    *) return 0 ;;
  esac
  INSTALL_STATE="rolling-back"
  log_error "Installation did not become healthy or the install failed; rolling back the previous installation / 新安装未通过健康检查或安装失败，正在回滚到原有安装"

  "${SYSTEMCTL}" stop "${SERVICE_NAME}" >/dev/null 2>&1 || true

  rollback_binary_layout "${work}"

  assert_confined "${WEB_DIR}"
  if [ -n "${work}" ] && [ -d "${work}/web.bak" ]; then
    rm -rf "${WEB_DIR}"
    cp -R "${work}/web.bak" "${WEB_DIR}" \
      && chmod -R u+rwX,go+rX "${WEB_DIR}" \
      || log_error "Could not restore ${WEB_DIR}. / 无法恢复前端。"
  else
    rm -rf "${WEB_DIR}"
    rmdir "${WEB_ROOT}" 2>/dev/null || true
  fi
  assert_confined "${AGENT_DIST_DIR}"
  if [ -n "${work}" ] && [ -d "${work}/agent-dist.bak" ]; then
    rm -rf "${AGENT_DIST_DIR}"
    cp -R "${work}/agent-dist.bak" "${AGENT_DIST_DIR}" \
      && chmod -R u+rwX,go+rX "${AGENT_DIST_DIR}" \
      || log_error "Could not restore ${AGENT_DIST_DIR}. / 无法恢复 Agent 分发目录。"
  else
    rm -rf "${AGENT_DIST_DIR}"
  fi
  if [ -n "${work}" ] && [ -f "${work}/unit.bak" ]; then
    cp -f "${work}/unit.bak" "${UNIT_PATH}" \
      || log_error "Could not restore ${UNIT_PATH}. / 无法恢复 systemd unit。"
  else
    rm -f "${UNIT_PATH}"
  fi

  if [ "${INSTALL_BACKUP_CONFIG_PRESENT:-0}" = "1" ]; then
    if [ -n "${work}" ] && [ -f "${work}/env.bak" ]; then
      install -m 0600 "${work}/env.bak" "${ENV_FILE}" \
        || log_error "Could not restore ${ENV_FILE} from snapshot. / 无法从快照恢复配置 ${ENV_FILE}。"
    elif [ -n "${INSTALL_BACKUP_DIR:-}" ] && [ -f "${INSTALL_BACKUP_DIR}/pierwave.env" ]; then
      install -m 0600 "${INSTALL_BACKUP_DIR}/pierwave.env" "${ENV_FILE}" \
        || log_error "Could not restore ${ENV_FILE} from snapshot. / 无法从快照恢复配置 ${ENV_FILE}。"
    else
      log_error "Cannot restore ${ENV_FILE}: the configuration snapshot is missing. / 无法恢复配置 ${ENV_FILE}：配置快照缺失。"
    fi
  else
    rm -f "${ENV_FILE}"
  fi
  "${SYSTEMCTL}" daemon-reload >/dev/null 2>&1 || true

  if [ "${RESTORE_DB:-0}" = "1" ]; then
    # 显式确认的数据丢失路径：只有 --restore-db 才恢复快照。
    log_warn "Explicit --restore-db: restoring the pre-install database snapshot. DATA LOSS CONFIRMED: writes made after that snapshot will be discarded. / 已按 --restore-db 显式确认恢复安装前数据库快照：快照之后的写入将全部丢弃（数据丢失确认）。"
    local db_restored=0
    if restore_database_from_backup "${INSTALL_BACKUP_DIR:-}" "${INSTALL_BACKUP_DB_PRESENT:-0}" "install"; then
      db_restored=1
    else
      log_error "Could not restore the pre-install database from ${INSTALL_BACKUP_DIR:-unknown}. / 无法恢复安装前数据库。"
    fi
    if [ "${db_restored}" = "1" ]; then
      if [ "${INSTALL_BACKUP_DB_PRESENT:-0}" = "1" ]; then
        if [ "${ROLLBACK_MIGRATED_SAVED:-0}" = "1" ]; then
          log_warn "Rollback restored the pre-install database snapshot. Writes made after that snapshot are lost; the post-migration database was kept at ${ROLLBACK_MIGRATED_PATH} for recovery. / 回滚已恢复安装前数据库快照：快照之后的写入会丢失；迁移后的数据库已保留在 ${ROLLBACK_MIGRATED_PATH} 供恢复。"
        else
          log_warn "Rollback restored the pre-install database snapshot. Writes made after that snapshot are lost. / 回滚已恢复安装前数据库快照：快照之后的写入会丢失。"
        fi
      else
        if [ "${ROLLBACK_MIGRATED_SAVED:-0}" = "1" ]; then
          log_warn "No database existed before the install; the database created by the failed install was kept at ${ROLLBACK_MIGRATED_PATH}. Writes made after the pre-install snapshot are lost. / 安装前不存在数据库；失败安装创建的数据库已保留在 ${ROLLBACK_MIGRATED_PATH}；安装前快照之后的写入会丢失。"
        else
          log_warn "No database existed before the install; the database created by the failed install was removed. / 安装前不存在数据库；失败安装创建的数据库已移除。"
        fi
      fi
    fi
  elif [ "${INSTALL_SCHEMA_BREAKING:-0}" = "1" ]; then
    # 破坏性覆盖安装失败：默认不恢复数据库，停服并保留迁移后库 / 快照 / 日志。
    disable_unit_for_breaking_failure
    save_post_failure_database "${INSTALL_BACKUP_DIR:-}"
    write_restore_pending_marker "${INSTALL_BACKUP_DIR:-}" "install" || true
    log_error "Breaking install failed: the pre-install database was NOT restored and ${SERVICE_NAME} is stopped and disabled for boot. The previous binary was restored to ${BIN_PATH} (when one existed) but is not started because it may not read the new schema. / 破坏性覆盖安装失败：未自动恢复安装前数据库，${SERVICE_NAME} 已停止并禁用开机自启。旧二进制（若存在）已还原到 ${BIN_PATH}，但可能无法读取新 schema，因此未重启。"
    log_error "Kept for explicit recovery: pre-install snapshot ${INSTALL_BACKUP_DIR:-none}; migrated database ${ROLLBACK_MIGRATED_PATH:-${DATA_DIR}/pierwave.db}; logs: journalctl -u ${SERVICE_NAME} -n 100 --no-pager. / 已保留供显式恢复：安装前快照 ${INSTALL_BACKUP_DIR:-none}；迁移后的数据库 ${ROLLBACK_MIGRATED_PATH:-${DATA_DIR}/pierwave.db}；日志：journalctl -u ${SERVICE_NAME} -n 100 --no-pager。"
    log_error "To restore the snapshot and accept losing writes made after it, rerun with --restore-db (explicit data-loss confirmation): install.sh install --restore-db. That path re-enables the unit (systemctl enable ${SERVICE_NAME}) and starts the previous version. / 如需恢复快照并接受丢失快照之后的写入，请显式确认后重跑：install.sh install --restore-db；该路径会重新启用 unit（systemctl enable ${SERVICE_NAME}）并启动旧版本。"
    INSTALL_STATE="restore-required"
    return 0
  else
    # 兼容覆盖安装默认路径：保留数据库（包含快照之后的写入），只回滚程序文件/配置。
    log_warn "Database kept at ${DATA_DIR}/pierwave.db including writes made after the snapshot; the pre-install snapshot at ${INSTALL_BACKUP_DIR:-none} was NOT auto-restored. If you need to restore it (this discards later writes), use --restore-db (explicit data-loss confirmation). / 数据库保留在 ${DATA_DIR}/pierwave.db（包含快照之后的写入）；安装前快照 ${INSTALL_BACKUP_DIR:-none} 未自动恢复。如需恢复该快照（会丢弃之后的写入），请使用 --restore-db 显式确认。"
  fi

  if [ "${INSTALL_HAD_BINARY:-0}" = "1" ]; then
    if ! "${SYSTEMCTL}" restart "${SERVICE_NAME}"; then
      log_error "Could not restart ${SERVICE_NAME} with the previous installation. / 无法用原有安装重启服务。"
    fi
    if report_runtime; then
      log_warn "Rolled back to the previous installation${INSTALL_PREV_VERSION:+ (${INSTALL_PREV_VERSION})} / 已回滚到原有安装${INSTALL_PREV_VERSION:+（${INSTALL_PREV_VERSION}）}"
      INSTALL_STATE="rolled-back"
    else
      log_error "Rollback also failed; manual attention required. / 回滚也失败，需要人工处理。"
      log_error "Pre-install snapshot: ${INSTALL_BACKUP_DIR:-none}. / 安装前快照：${INSTALL_BACKUP_DIR:-none}。"
      if [ "${ROLLBACK_MIGRATED_SAVED:-0}" = "1" ]; then
        log_error "Post-migration database kept at: ${ROLLBACK_MIGRATED_PATH}. / 迁移后的数据库已保留在：${ROLLBACK_MIGRATED_PATH}。"
      fi
      INSTALL_STATE="rollback-failed"
    fi
  else
    "${SYSTEMCTL}" disable --now "${SERVICE_NAME}" >/dev/null 2>&1 || true
    log_warn "Restored the pre-install state (there was no previous binary to restart; the database was kept as logged above). / 已恢复安装前状态（此前没有可重启的旧二进制；数据库已按上方日志保留）。"
    INSTALL_STATE="rolled-back"
  fi
}

function do_start()    { require_root; "${SYSTEMCTL}" start "${SERVICE_NAME}"; report_runtime; }
function do_stop()     { require_root; "${SYSTEMCTL}" stop "${SERVICE_NAME}"; log_ok "Stopped ${SERVICE_NAME}"; }
function do_restart()  { require_root; "${SYSTEMCTL}" restart "${SERVICE_NAME}"; report_runtime; }
function do_status() {
  local installed_ver
  resolve_addr
  installed_ver="$(installed_version || true)"
  printf 'Service : %s\n' "$(service_state)"
  printf 'Version : %s\n' "${installed_ver}"
  printf 'Binary  : %s\n' "${BIN_PATH}"
  printf 'Releases: %s\n' "${RELEASES_DIR}"
  if [ -L "${CURRENT_LINK}" ]; then
    printf 'Current : %s -> %s\n' "${CURRENT_LINK}" "$(readlink "${CURRENT_LINK}" 2>/dev/null || true)"
  else
    printf 'Current : %s (missing)\n' "${CURRENT_LINK}"
  fi
  printf 'Web     : %s\n' "$(web_status_text "${installed_ver}")"
  printf 'Agent   : %s\n' "${AGENT_DIST_DIR}"
  printf 'Agent cache: %s\n' "${AGENT_CACHE_DIR}"
  printf 'Bind    : %s\n' "$(format_addr)"
  printf 'Config  : %s\n' "${ENV_FILE}"
  printf 'Data    : %s\n' "${DATA_DIR}"
  printf 'Login   : admin / password from %s (PIERWAVE_ADMIN_PASSWORD; new databases; an existing database keeps its admin password)\n' "${ENV_FILE}"
  printf 'Health  : /api/v1/ready (200) -> /api/v1/health (only when /ready is 404)\n'
  printf 'Logs    : journalctl -u %s -n 50 --no-pager\n' "${SERVICE_NAME}"
  if [ -n "$(find_xray || true)" ]; then log_ok "xray present"; else log_warn "xray not found (Agent hosts need Xray-core)"; fi
  if ! bind_is_loopback "${BIND}"; then
    log_warn "Panel binds ${BIND} (non-loopback); prefer loopback behind an HTTPS reverse proxy. / 面板绑定 ${BIND}（非回环）；推荐改用回环 + HTTPS 反代。"
  fi
  if wait_healthy "${PIERWAVE_HEALTH_TRIES:-5}"; then
    log_ok "Health endpoint and panel HTML OK (${API_PROBE_MODE:-ready})"
  else
    log_warn "Health check failed (${API_PROBE_ENDPOINT:-/api/v1/ready}, HTTP ${API_PROBE_HTTP_CODE:-000}; and /)"
  fi
}

function do_uninstall() {
  require_root
  assert_confined "${UNIT_PATH}"
  assert_confined "${BIN_PATH}"
  assert_confined "${CURRENT_LINK}"
  assert_confined "${RELEASES_DIR}"
  assert_confined "${ENV_FILE}"
  assert_confined "${WEB_ROOT}"
  assert_confined "${AGENT_DIST_DIR}"
  assert_confined "${OPT_DIR}"
  "${SYSTEMCTL}" disable --now "${SERVICE_NAME}" >/dev/null 2>&1 || true
  rm -f "${UNIT_PATH}"
  "${SYSTEMCTL}" daemon-reload
  rm -f "${BIN_PATH}" "${BIN_PATH}.bak"
  rm -f "${CURRENT_LINK}"
  rm -rf "${RELEASES_DIR}"
  # The flock file is intentionally kept across installs (unlinking a lock
  # file can split the lock); uninstall removes it only after the release tree.
  rm -f "${INSTALL_LOCK_FILE}"
  rm -rf "${INSTALL_LOCK_DIR}"
  rm -f "${ENV_FILE}"
  rm -rf "${WEB_ROOT}"
  rm -rf "${AGENT_DIST_DIR}"
  rmdir "${OPT_DIR}" 2>/dev/null || true
  rmdir "${ETC_DIR}" 2>/dev/null || true
  log_ok "Removed binary, current symlink, release directories, config, systemd unit, web frontend and Agent distribution / 已移除二进制、current 符号链接、版本目录、配置、systemd unit、前端与 Agent 分发目录"
  if [ "${PURGE}" = "1" ]; then
    assert_confined "${DATA_DIR}"
    assert_confined "${BACKUP_ROOT}"
    rm -rf "${DATA_DIR}"
    rm -rf "${BACKUP_ROOT}"
    rmdir "${OPT_DIR}" 2>/dev/null || true
    log_warn "Data directory and upgrade/install snapshots removed (--purge) / 数据目录与升级/安装快照已删除（--purge）"
  else
    log_info "Data kept at ${DATA_DIR} (use --purge to delete it) / 数据保留在 ${DATA_DIR}（加 --purge 才会删除）"
    if [ -d "${BACKUP_ROOT}" ]; then
      log_info "Upgrade/install snapshots kept at ${BACKUP_ROOT} (use --purge to delete them) / 升级/安装快照保留在 ${BACKUP_ROOT}（加 --purge 才会删除）"
    fi
  fi
}

function do_logs() { journalctl -u "${SERVICE_NAME}" -n 200 --no-pager; }

function usage() {
  cat <<USAGE
PierWave master installer (systemd) / PierWave 主控安装器（systemd）

Usage / 用法:
  ${0##*/} <command> [options] / ${0##*/} <命令> [选项]

Safe download and install / 安全下载并安装:
  (umask 077; TMP=\$(mktemp) || exit 1; trap 'rm -f "\$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL "${INSTALL_URL}" -o "\$TMP" && sudo bash "\$TMP" install)

Commands / 命令:
  install      Install or repair the installation (keeps existing config and data; an
               existing installation is snapshotted first; failure keeps the database unless
               --restore-db; a breaking schema needs --maintenance)
               安装或修复现有安装（保留已有配置与数据；已有安装会先做快照，失败时默认保留数据库，
               只有 --restore-db 才恢复快照；breaking schema 需要 --maintenance）
  upgrade      Upgrade to a newer release (downgrades are refused; failed upgrades keep the
               database unless --restore-db; a breaking schema needs --maintenance)
               升级到更新版本（拒绝降级；失败时默认保留数据库，只有 --restore-db 才恢复快照；
               breaking schema 需要 --maintenance）
  start        Start the service / 启动服务
  stop         Stop the service / 停止服务
  restart      Restart the service / 重启服务
  status       Show service state, version, paths and health / 显示服务状态、版本、路径与健康检查
  uninstall    Remove binary, config and unit (data kept unless --purge)
               移除二进制、配置与 unit（数据默认保留，--purge 才删除）
  logs         Show recent service logs / 显示最近的服务日志

Options / 选项:
  --version <vX.Y.Z>     Target release (default: latest) / 目标版本（默认 latest）
  --agent-version <tag>  Agent release to bundle for panel enrollment (default: latest; env PIERWAVE_AGENT_VERSION)
                         Agent 发布标签（用于面板纳管；默认 latest；环境变量 PIERWAVE_AGENT_VERSION）
  --web-archive <path>   Use a local official pierwave-web-<tag>.tar.gz (still verified; env PIERWAVE_WEB_ARCHIVE).
                         Only for older releases (< 0.20.5) that still publish it; releases >= 0.20.5 embed
                         the SPA and reject --web-archive. For an external frontend override use PIERWAVE_WEB_DIR
                         使用本地官方前端包（仍需验签；环境变量 PIERWAVE_WEB_ARCHIVE）；仅适用于仍发布前端包的
                         旧版本（< 0.20.5）；>=0.20.5 已内嵌前端并会拒绝此选项；外部前端请用 PIERWAVE_WEB_DIR 覆盖
  --with-xray            Download official Xray-core when xray is missing (checksum verified; env PIERWAVE_WITH_XRAY=1)
                         缺少 xray 时下载官方 Xray-core（校验 sha256；环境变量 PIERWAVE_WITH_XRAY=1）
  --port <port>          Listen port (default: ${DEFAULT_PORT}; upgrade/status read the configured port when omitted)
                         Must be 1-65535. / 监听端口（默认 ${DEFAULT_PORT}；upgrade/status 省略时读取已配置端口；范围 1-65535）
  --bind <addr>          Listen address (default: ${DEFAULT_BIND}, loopback only). Pass an IPv4 or IPv6 address
                         without a port (IPv6 bare or in brackets: ::1 / [::1]). A non-loopback address is
                         allowed but prints a prominent security warning; prefer an HTTPS reverse proxy in
                         front of loopback. The health-probe host is derived from this address
                         (0.0.0.0 -> 127.0.0.1, :: -> [::1], a specific IP -> itself, IPv6 bracketed).
                         监听地址（默认 ${DEFAULT_BIND}，仅回环）。可显式传不带端口的 IPv4/IPv6 地址
                         （IPv6 可写 ::1 或 [::1]）；非回环地址会打印醒目安全警告，推荐放在 HTTPS 反代后。
                         健康探测地址由绑定地址推导（0.0.0.0 → 127.0.0.1、:: → [::1]、具体 IP 用自身、
                         IPv6 加方括号）
  --admin-password <pw>  Initial admin password, at least 8 characters (default: random, printed once for a new database)
                         首次建库时的管理员密码，至少 8 个字符（默认随机，仅新库打印一次）
  --maintenance          Upgrade / reinstall over an existing installation in a maintenance window.
                         Required when the new binary reports a breaking schema: stops the service
                         before the stopped-writes database snapshot. A failed breaking upgrade stays
                         stopped, disables the unit so a reboot cannot autostart the old binary on
                         the migrated database, and does not restore the database automatically.
                         以维护窗口升级/覆盖已有安装。新二进制报告 breaking schema 时必须使用：
                         先停服务再做停写数据库快照；破坏性升级失败时保持停止、禁用 unit（防止重启
                         自动用旧二进制启动在迁移后的新库上）且不自动恢复数据库。
  --restore-db           On a failed upgrade/install rollback (or after a failed breaking upgrade
                         left a restore marker), explicitly restore the pre-upgrade database snapshot.
                         DATA LOSS: writes made after that snapshot are discarded. After a breaking
                         failure this also re-enables the unit (systemctl enable) and starts the old
                         version again.
                         升级/安装失败回滚时（或破坏性升级失败留下恢复标记后）显式恢复升级前数据库
                         快照；会丢弃该快照之后的写入（数据丢失确认）。破坏性失败后的恢复还会
                         重新启用 unit（systemctl enable）并重新启动旧版本。
  --purge                With uninstall: also delete ${DATA_DIR} and ${BACKUP_ROOT}
                         与 uninstall 同用：同时删除 ${DATA_DIR} 与 ${BACKUP_ROOT}
  -h, --help             Show this help / 显示本帮助

Environment / 环境变量:
  PIERWAVE_ADDR                host:port override used for install (when --bind/--port are omitted) and
                               for probe derivation; an existing install's unit/env config wins over it.
                               IPv6 hosts must be bracketed, e.g. [::1]:8787.
                               安装（未传 --bind/--port 时）与探测推导的 host:port 覆盖；已有安装的
                               unit/env 配置优先于它。IPv6 必须加方括号，如 [::1]:8787。
  PIERWAVE_HEALTH_URL          Explicit API probe URL. When unset the installer probes
                               http://<derived-host>:<port>/api/v1/ready and falls back to /api/v1/health
                               only when /ready answers 404 (older masters). A 503 is a failure.
                               显式 API 探测 URL；未设置时探测由绑定地址推导的 .../api/v1/ready，
                               仅当 /ready 返回 404（旧主控）才回退 /api/v1/health；503 视为失败。
  PIERWAVE_RELEASE_BASE        Release download base (file:// mirror works offline)
                               发布下载根（file:// 镜像可离线）
  PIERWAVE_AGENT_VERSION       Agent release tag to bundle (default: GitHub latest)
                               要打包的 Agent 发布标签（默认 GitHub latest）
  PIERWAVE_AGENT_RELEASE_BASE  Agent release download base / Agent 发布下载根
  PIERWAVE_WEB_ARCHIVE         Local web package for older releases (< 0.20.5) that still publish it
                               (verified against the signed manifest; rejected for >= 0.20.5)
                               旧版本（< 0.20.5）仍发布的前端包（按签名清单校验；>= 0.20.5 会明确拒绝；
                               外部前端请用 PIERWAVE_WEB_DIR 覆盖）
  PIERWAVE_XRAY_VERSION        Xray-core tag for --with-xray (default: latest)
                               --with-xray 的 Xray-core 标签（默认 latest）
  PIERWAVE_UPGRADE_BACKUP_KEEP Upgrade snapshots to keep in ${BACKUP_ROOT} (default: 5)
                               Non-numeric, zero and negative values warn and fall back to 5.
                               升级成功后保留的 upgrade-* 快照数量（默认 5）；非数字、0、负数告警并回落 5。
  PIERWAVE_RELEASE_KEEP        Release directories to keep in ${RELEASES_DIR} after a successful
                               install/upgrade (default: ${RELEASE_KEEP_DEFAULT}). current and the
                               previous rollback target are always kept. Non-numeric, zero and
                               negative values warn and fall back to ${RELEASE_KEEP_DEFAULT}.
                               安装/升级成功后保留的版本目录数量（默认 ${RELEASE_KEEP_DEFAULT}）；current
                               与回滚需要的上一版本始终保留；非数字、0、负数告警并回落默认值。

  Install lock / 安装锁: install/upgrade 持锁失败会立即退出（不等待）。锁位于
  ${OPT_DIR}/.install.lock（flock）或 ${OPT_DIR}/.install-lock.d（无 flock 时的 mkdir 原子锁）。
  A live holder makes a second install/upgrade fail fast with a bilingual message;
  a mkdir lock whose PID is gone is removed automatically.
  Agent cache / Agent 发布缓存: the installer writes PIERWAVE_AGENT_CACHE=${AGENT_CACHE_DIR} to
  ${ENV_FILE} (inside ReadWritePaths=${DATA_DIR}); existing installs get the key added on install/upgrade.
  安装器会把 PIERWAVE_AGENT_CACHE=${AGENT_CACHE_DIR} 写入 ${ENV_FILE}（位于
  ReadWritePaths=${DATA_DIR} 内）；已有安装在 install/upgrade 时会自动补上该键。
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
    --port)           PORT="$(normalize_port_value "${2:-}")"; PORT_EXPLICIT=1; shift 2 ;;
    --bind)           BIND="$(normalize_bind_value "${2:-}")"; BIND_EXPLICIT=1; shift 2 ;;
    --admin-password) ADMIN_PASSWORD="${2:-}"; shift 2 ;;
    --maintenance)    MAINTENANCE=1; shift ;;
    --restore-db)     RESTORE_DB=1; shift ;;
    --purge)          PURGE=1; shift ;;
    -h|--help)        usage; exit 0 ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done

# PIERWAVE_ADDR in the environment (same name the master reads) is an explicit
# override for install values and for probe derivation. Existing install config
# still wins for probing (resolve_addr), so status/upgrade follow what systemd
# actually runs. Invalid values are ignored with a warning.
if [ -n "${PIERWAVE_ADDR:-}" ]; then
  if ambient_parsed="$(addr_host_port "${PIERWAVE_ADDR}")"; then
    ambient_host="${ambient_parsed%% *}"
    ambient_port="${ambient_parsed##* }"
    ambient_ok=1
    case "${ambient_host}" in
      *:*) is_ipv6 "${ambient_host}" || ambient_ok=0 ;;
      *) is_ipv4 "${ambient_host}" || ambient_ok=0 ;;
    esac
    if [ "${ambient_ok}" = "1" ]; then
      if [ "${BIND_EXPLICIT}" = "0" ]; then BIND="${ambient_host}"; fi
      if [ "${PORT_EXPLICIT}" = "0" ]; then PORT="${ambient_port}"; fi
    else
      log_warn "Ignoring invalid PIERWAVE_ADDR environment value '${PIERWAVE_ADDR}': expected host:port with an IPv4/IPv6 host (bracket IPv6, e.g. [::1]:8787). / 已忽略非法的 PIERWAVE_ADDR 环境变量 '${PIERWAVE_ADDR}'：格式应为 host:port，host 为 IPv4/IPv6（IPv6 加方括号，例如 [::1]:8787）。"
    fi
  else
    log_warn "Ignoring invalid PIERWAVE_ADDR environment value '${PIERWAVE_ADDR}': expected host:port (e.g. 127.0.0.1:8787 or [::1]:8787). / 已忽略非法的 PIERWAVE_ADDR 环境变量 '${PIERWAVE_ADDR}'：格式应为 host:port（例如 127.0.0.1:8787 或 [::1]:8787）。"
  fi
fi

# Explicit non-loopback binding is allowed but always called out before any
# change is made (report_runtime repeats the warning in the post-install summary).
if { [ "${BIND_EXPLICIT}" = "1" ] || [ -n "${PIERWAVE_ADDR:-}" ]; } && ! bind_is_loopback "${BIND}"; then
  log_warn "SECURITY: --bind ${BIND} is not a loopback address; the panel will listen on a non-loopback interface over plaintext HTTP. Put an HTTPS reverse proxy in front, restrict this port with a firewall, and configure agent_base_url / X-Forwarded-Proto before enrolling Agents. The default ${DEFAULT_BIND} is recommended. / 安全警告：--bind ${BIND} 不是回环地址，面板将通过明文 HTTP 监听在非回环网卡上。请在前面配置 HTTPS 反向代理、用防火墙限制该端口，并在纳管 Agent 前配置 agent_base_url / X-Forwarded-Proto。推荐使用默认的 ${DEFAULT_BIND}。"
fi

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
