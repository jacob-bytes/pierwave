#!/usr/bin/env bash
# install.sh 的自测：把脚本关进临时前缀，用 stub 的 systemctl 与本地假 release，
# 完整跑 install → status → upgrade → uninstall，断言文件布局与删除语义。
#
# 安全前提（缺一不可，任何一条不满足就立刻退出，绝不碰真机）：
#   1. PIERWAVE_PREFIX 必须是我们自己建的临时目录，且位于 $TMPDIR 下
#   2. systemctl 用 stub，绝不调用真 systemd
#   3. release 用本地目录，不走网络（web / Agent / Xray 都是本地 fixture）
#
# 必须用 bash 运行（make test-install 或 bash scripts/test-install.sh）。
# 不要用 sh / POSIX 模式：`VAR=x func` 的环境赋值在 POSIX 模式下会泄漏到后续
# 用例（曾使非默认端口用例失败）。下面的 guard 会在 sh 调用时立即清晰报错。
if [ -z "${BASH_VERSION:-}" ] || shopt -qo posix 2>/dev/null; then
  echo "scripts/test-install.sh must be run with bash (not sh / POSIX mode): bash scripts/test-install.sh" >&2
  echo "scripts/test-install.sh 必须用 bash 运行（不支持 sh / POSIX 模式）：bash scripts/test-install.sh" >&2
  exit 2
fi
if [ "${PIERWAVE_TEST_SHELL_GUARD_ONLY:-0}" = "1" ]; then
  echo "bash shell guard ok"
  exit 0
fi
set -euo pipefail

# Synthetic fixture versions (v0.1.0 … v0.3.0) predate the real 0.20.0
# --schema-compat flag. Keep the generic upgrade tests on the probe path and
# override this to 0.20.0 in the dedicated "old target version" gate test.
export PIERWAVE_SCHEMA_COMPAT_MIN_VERSION="${PIERWAVE_SCHEMA_COMPAT_MIN_VERSION:-0.0.0}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INSTALL_SH="${ROOT}/scripts/install.sh"
[ -x "${INSTALL_SH}" ] || { echo "找不到 ${INSTALL_SH}"; exit 1; }

SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-install-test.XXXXXX")"
SANDBOX="$(cd "${SANDBOX}" && pwd -P)"

cleanup() {
  if [ -n "${HEALTH_SERVER_PID:-}" ]; then
    kill "${HEALTH_SERVER_PID}" 2>/dev/null || true
    wait "${HEALTH_SERVER_PID}" 2>/dev/null || true
  fi
  local pidfile pid
  for pidfile in "${SANDBOX}"/fake-master-*.pid; do
    [ -f "${pidfile}" ] || continue
    pid="$(cat "${pidfile}" 2>/dev/null || true)"
    if [ -n "${pid}" ]; then kill "${pid}" 2>/dev/null || true; fi
  done
  rm -rf "${SANDBOX}"
}
trap cleanup EXIT

# ---- 安全护栏：前缀必须在我们自己建的沙箱里 ----
case "${SANDBOX}" in
  "${TMPDIR:-/tmp}"/*|/tmp/*|/private/var/folders/*) ;;
  *) echo "沙箱目录不在临时区（${SANDBOX}），拒绝继续"; exit 1 ;;
esac

# ---- OpenSSL 3：验签与测试 fixture 都需要 ----
find_openssl3() {
  local candidate
  for candidate in "${PIERWAVE_TEST_OPENSSL:-}" \
    "$(command -v openssl 2>/dev/null || true)" \
    /opt/homebrew/bin/openssl \
    /usr/local/bin/openssl \
    /opt/homebrew/opt/openssl@3/bin/openssl \
    /usr/local/opt/openssl@3/bin/openssl; do
    [ -n "${candidate}" ] && [ -x "${candidate}" ] || continue
    if "${candidate}" version 2>/dev/null | grep -q '^OpenSSL 3'; then
      printf '%s' "${candidate}"
      return 0
    fi
  done
  return 1
}
OPENSSL_BIN="$(find_openssl3 || true)"
if [ -z "${OPENSSL_BIN}" ]; then
  echo "test-install 需要 OpenSSL 3 来生成/校验临时签名（安装脚本生产路径也要求它）" >&2
  exit 1
fi

HAVE_PYTHON=0
if command -v python3 >/dev/null 2>&1; then HAVE_PYTHON=1; fi
HAVE_SQLITE3=0
if command -v sqlite3 >/dev/null 2>&1; then HAVE_SQLITE3=1; fi

# 跨平台 sha256（Linux sha256sum / macOS shasum）
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# ---- 测试专用签名密钥：只存在于沙箱，不会进入仓库或真机 ----
SIGNING_KEY="${SANDBOX}/release-signing-key.pem"
"${OPENSSL_BIN}" genpkey -algorithm ed25519 -out "${SIGNING_KEY}" >/dev/null 2>&1 \
  || { echo "生成临时 Ed25519 私钥失败" >&2; exit 1; }
TEST_RELEASE_PUBKEY="$("${OPENSSL_BIN}" pkey -in "${SIGNING_KEY}" -pubout -outform DER 2>/dev/null \
  | tail -c 32 | base64 | tr -d '\n')"
[ -n "${TEST_RELEASE_PUBKEY}" ] || { echo "提取临时公钥失败" >&2; exit 1; }
[ "$(printf '%s' "${TEST_RELEASE_PUBKEY}" | base64 -d | wc -c | tr -d ' ')" = "32" ] \
  || { echo "临时公钥不是 32 字节" >&2; exit 1; }

PREFIX="${SANDBOX}/root"
RELEASE="${SANDBOX}/release"
AGENT_RELEASE="${SANDBOX}/agent-release"
AGENT_VERSION="v0.19.0"
XRAY_RELEASE="${SANDBOX}/xray-release"
XRAY_VERSION_FIXTURE="vtest"
STUB_BIN="${SANDBOX}/bin"
SYSTEMCTL_LOG="${SANDBOX}/systemctl.log"
export SYSTEMCTL_LOG
mkdir -p "${PREFIX}" "${RELEASE}/v0.1.0" "${RELEASE}/v0.2.0" "${RELEASE}/v0.3.0" "${STUB_BIN}" \
  "${AGENT_RELEASE}/${AGENT_VERSION}" "${XRAY_RELEASE}/${XRAY_VERSION_FIXTURE}"
: > "${SYSTEMCTL_LOG}"

fresh_prefix() {
  local dir="${SANDBOX}/$1"
  mkdir -p "${dir}"
  printf '%s' "${dir}"
}

# 用临时私钥签清单；生成的 .sig 是 base64 文本（与 release workflow 一致）。
sign_manifest() {
  local sums="$1" raw="${SANDBOX}/release-signature.bin"
  "${OPENSSL_BIN}" pkeyutl -sign -rawin -inkey "${SIGNING_KEY}" \
    -in "${sums}" -out "${raw}" >/dev/null 2>&1 \
    || { echo "临时签名失败：${sums}" >&2; exit 1; }
  base64 < "${raw}" | tr -d '\n' > "${sums}.sig"
  rm -f "${raw}"
}

# ---- stub：绝不碰真 systemd ----
cat > "${STUB_BIN}/systemctl" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "${SYSTEMCTL_LOG}"
case "$1" in
  is-active)
    if [ "${2:-}" = "xray" ] && [ -n "${PIERWAVE_TEST_XRAY_SERVICE_STATE:-}" ]; then
      echo "${PIERWAVE_TEST_XRAY_SERVICE_STATE}"
      [ "${PIERWAVE_TEST_XRAY_SERVICE_STATE}" = "active" ] || exit 3
    else
      echo active
    fi
    ;;
  status) echo "stub: active" ;;
  enable)
    if [ -n "${SYSTEMCTL_ENABLED_STATE:-}" ]; then
      printf 'enabled\n' > "${SYSTEMCTL_ENABLED_STATE}"
    fi
    ;;
  disable)
    if [ -n "${SYSTEMCTL_ENABLED_STATE:-}" ]; then
      printf 'disabled\n' > "${SYSTEMCTL_ENABLED_STATE}"
    fi
    ;;
  is-enabled)
    if [ -n "${SYSTEMCTL_ENABLED_STATE:-}" ] && [ -f "${SYSTEMCTL_ENABLED_STATE}" ]; then
      cat "${SYSTEMCTL_ENABLED_STATE}"
      [ "$(cat "${SYSTEMCTL_ENABLED_STATE}")" = "enabled" ] || exit 1
    else
      echo enabled
    fi
    ;;
  *) : ;;
esac
if [ -n "${PIERWAVE_TEST_SYSTEMCTL_HOOK:-}" ] && [ -x "${PIERWAVE_TEST_SYSTEMCTL_HOOK}" ]; then
  "${PIERWAVE_TEST_SYSTEMCTL_HOOK}" "$@" || exit $?
fi
exit 0
STUB
chmod +x "${STUB_BIN}/systemctl"

# 测试机自带的 xray 不参与：路径由 PIERWAVE_XRAY_BIN 控制。
cat > "${STUB_BIN}/xray" <<'STUB'
#!/bin/sh
if [ "${1:-}" = "version" ]; then echo "Xray 1.0.0-test"; exit 0; fi
exit 0
STUB
chmod +x "${STUB_BIN}/xray"

# ---- 假 release：每个版本由测试生成二进制、web 包、清单与临时签名 ----
make_release() {
  local version="$1" payload="$2" with_web="${3:-1}" manifest_style="${4:-dot-slash}"
  local schema_compat="${5:-compatible}" schema_script schema_asset="${6:-}"
  local dir="${RELEASE}/${version}"
  local target="x86_64-unknown-linux-musl"
  local web_asset="pierwave-web-${version}.tar.gz"
  mkdir -p "${dir}"
  case "$(uname -m)" in
    arm64|aarch64) target="aarch64-unknown-linux-musl" ;;
  esac
  # 假二进制要能被 `--version` 调用，否则 status/upgrade 拿不到版本。
  # --schema-compat 默认输出 compatible；用例可显式造 breaking / 未知输出 /
  # 像旧版本一样不认识参数而“启动服务”的超时场景。
  case "${schema_compat}" in
    compatible) schema_script='echo compatible; exit 0' ;;
    breaking) schema_script='echo breaking; exit 0' ;;
    unknown) schema_script='echo unexpected-schema-output; exit 0' ;;
    legacy)
      schema_script="printf '%s|%s|%s\\n' \"\$PIERWAVE_DB\" \"\$PIERWAVE_ADDR\" \"\$PWD\" > '${SANDBOX}/schema-probe-isolation.txt'; exec sleep 30"
      ;;
    *) echo "make_release: unknown schema_compat='${schema_compat}'" >&2; exit 1 ;;
  esac
  cat > "${dir}/pierwave-master-${target}" <<FAKE
#!/bin/sh
[ "\$1" = "--version" ] && echo "${version#v}" && exit 0
if [ "\$1" = "--test-serve" ]; then
  exec python3 "${SANDBOX}/fake-master-server.py" "\$2" "${version}" "\${3:-}"
fi
if [ "\$1" = "--schema-compat" ]; then
  ${schema_script}
fi
echo "${payload}"
FAKE
  chmod +x "${dir}/pierwave-master-${target}"

  if [ "${with_web}" = "1" ]; then
    local webstage="${dir}/webstage"
    mkdir -p "${webstage}/dist"
    cat > "${webstage}/dist/index.html" <<HTMLEOF
<!doctype html>
<html><body><div id="root"></div><!-- ${version} --></body></html>
HTMLEOF
    (cd "${webstage}" && tar -czf "${dir}/${web_asset}" dist)
    rm -rf "${webstage}"
  fi

  if [ -n "${schema_asset}" ]; then
    printf '%s\n' "${schema_asset}" > "${dir}/schema-compat"
  fi

  # 与 .github/workflows/release.yml 完全同款：`cd dist && sha256sum ./*`
  # 生成的清单文件名带 `./` 前缀。以前夹具手工写不带前缀的清单，导致
  # install.sh / release.rs 只匹配无前缀时测试仍然全绿、线上 systemd 安装全挂。
  # manifest_style 可显式改成 no-prefix / star，覆盖历史与二进制模式写法。
  local manifest="${dir}/SHA256SUMS-${target}"
  local tmp="${SANDBOX}/manifest.tmp"
  local f name
  rm -f "${tmp}"
  (
    cd "${dir}" || exit 1
    for f in ./*; do
      [ -f "${f}" ] || continue
      name="${f}"
      case "${manifest_style}" in
        no-prefix) name="${name#./}" ;;
        star) name="*${name#./}" ;;
        *) : ;;
      esac
      printf '%s  %s\n' "$(sha256_file "${f}")" "${name}"
    done
  ) > "${tmp}"
  mv -f "${tmp}" "${manifest}"
  sign_manifest "${manifest}"
  echo "${target}" > "${SANDBOX}/target"
}
make_release "v0.1.0" "old-binary"
TARGET="$(cat "${SANDBOX}/target")"
make_release "v0.2.0" "new-binary"
make_release "v0.3.0" "newest-binary"
# schema 兼容性夹具：breaking / 旧版本（不认识参数、会一直“运行”）/ 未知输出
make_release "v0.10.0" "breaking-binary" 1 dot-slash breaking
make_release "v0.11.0" "legacy-binary" 1 dot-slash legacy
make_release "v0.12.0" "unknown-binary" 1 dot-slash unknown
# 签名清单覆盖的 schema-compat 资产用例
make_release "v0.13.0" "asset-legacy-binary" 1 dot-slash legacy compatible
make_release "v0.14.0" "asset-breaking-binary" 1 dot-slash compatible breaking
make_release "v0.15.0" "asset-unlisted-binary" 1 dot-slash compatible
printf 'compatible\n' > "${RELEASE}/v0.15.0/schema-compat"
make_release "v0.16.0" "asset-tampered-binary" 1 dot-slash compatible compatible
printf 'breaking\n' > "${RELEASE}/v0.16.0/schema-compat"
make_release "v0.17.0" "asset-invalid-binary" 1 dot-slash compatible invalid
# release 目录清理用例（升级序列需要更多可用版本）
make_release "v0.18.0" "newer-18-binary"
make_release "v0.19.0" "newer-19-binary"
# embed-web 版本门槛夹具：0.20.4 仍要求 web 包，0.20.5 起内嵌且不再发布 web 资产。
# 0.20.6 同样没有 web 资产，用于验证 >=0.20.5 显式 --web-archive 会被明确拒绝。
make_release "v0.20.3" "no-web-203-binary" 0
make_release "v0.20.4" "old-204-binary"
make_release "v0.20.5" "embedded-205-binary" 0
make_release "v0.20.6" "embedded-206-binary" 0
# v0.7.0：模拟旧发布（没有 web 包）；用于兼容性测试
make_release "v0.7.0" "no-web-binary" 0
# 清单文件名兼容性：无前缀与 `*` 二进制标记（默认已由前面版本覆盖 `./` 风格）
make_release "v0.8.0" "no-prefix-binary" 1 no-prefix
make_release "v0.9.0" "star-marker-binary" 1 star

# ---- 假 Agent release：两个架构都提供 binary + 清单 + 签名 ----
make_agent_release() {
  local version="$1" target
  local dir="${AGENT_RELEASE}/${version}"
  mkdir -p "${dir}"
  for target in x86_64-unknown-linux-musl aarch64-unknown-linux-musl; do
    cat > "${dir}/pierwave-agent-${target}" <<FAKE
#!/bin/sh
echo "pierwave-agent ${version} ${target}"
FAKE
    chmod +x "${dir}/pierwave-agent-${target}"
    printf '%s  %s\n' "$(sha256_file "${dir}/pierwave-agent-${target}")" "./pierwave-agent-${target}" \
      > "${dir}/SHA256SUMS-${target}"
    sign_manifest "${dir}/SHA256SUMS-${target}"
  done
}
make_agent_release "${AGENT_VERSION}"

# ---- 假 Xray release：zip + 官方格式的 .dgst（SHA2-256） ----
XRAY_ASSET="Xray-linux-64.zip"
case "$(uname -m)" in
  arm64|aarch64) XRAY_ASSET="Xray-linux-arm64-v8a.zip" ;;
esac
if [ "${HAVE_PYTHON}" = "1" ]; then
  XRAY_BUILD="${SANDBOX}/xray-build"
  mkdir -p "${XRAY_BUILD}"
  cat > "${XRAY_BUILD}/xray" <<'XRAY'
#!/bin/sh
if [ "${1:-}" = "version" ]; then echo "Xray 1.0.0-fixture"; exit 0; fi
exit 0
XRAY
  chmod +x "${XRAY_BUILD}/xray"
  python3 -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); z.write(sys.argv[2], "xray"); z.close()' \
    "${XRAY_RELEASE}/${XRAY_VERSION_FIXTURE}/${XRAY_ASSET}" "${XRAY_BUILD}/xray"
  printf 'SHA2-256= %s\n' "$(sha256_file "${XRAY_RELEASE}/${XRAY_VERSION_FIXTURE}/${XRAY_ASSET}")" \
    > "${XRAY_RELEASE}/${XRAY_VERSION_FIXTURE}/${XRAY_ASSET}.dgst"
fi

# ---- fail-closed 反例 fixture ----
# v0.4.0：清单正常但缺 .sig
make_release "v0.4.0" "unsigned-binary"
rm -f "${RELEASE}/v0.4.0/SHA256SUMS-${TARGET}.sig"
# v0.5.0：只有二进制，清单与签名都缺
make_release "v0.5.0" "missing-manifest-binary"
rm -f "${RELEASE}/v0.5.0/SHA256SUMS-${TARGET}" "${RELEASE}/v0.5.0/SHA256SUMS-${TARGET}.sig"
# v0.6.0：签名之后篡改清单 → 验签必须失败
make_release "v0.6.0" "tampered-binary"
printf '# tampered after signing\n' >> "${RELEASE}/v0.6.0/SHA256SUMS-${TARGET}"

run_installer_at() {
  local prefix="$1" openssl_bin="$2"
  shift 2
  PATH="${STUB_BIN}:${PATH}" \
  PIERWAVE_PREFIX="${prefix}" \
  PIERWAVE_TEST_MODE=1 \
  PIERWAVE_SYSTEMCTL="${STUB_BIN}/systemctl" \
  PIERWAVE_RELEASE_BASE="${RUN_RELEASE_BASE:-file://${RELEASE}}" \
  PIERWAVE_LATEST_VERSION="v0.2.0" \
  PIERWAVE_SKIP_HEALTH="${RUN_SKIP_HEALTH:-1}" \
  PIERWAVE_HEALTH_TRIES="${RUN_HEALTH_TRIES:-3}" \
  PIERWAVE_HEALTH_URL="${RUN_HEALTH_URL:-}" \
  PIERWAVE_ROOT_URL="${RUN_ROOT_URL:-}" \
  PIERWAVE_TEST_RELEASE_PUBKEY="${TEST_RELEASE_PUBKEY}" \
  PIERWAVE_TEST_OPENSSL="${openssl_bin}" \
  PIERWAVE_XRAY_BIN="${RUN_XRAY_BIN:-${STUB_BIN}/xray}" \
  PIERWAVE_XRAY_VERSION="${RUN_XRAY_VERSION:-}" \
  PIERWAVE_XRAY_RELEASE_BASE="${RUN_XRAY_RELEASE_BASE:-file://${XRAY_RELEASE}}" \
  PIERWAVE_TEST_XRAY_SERVICE_STATE="${RUN_XRAY_SERVICE_STATE:-}" \
  PIERWAVE_AGENT_RELEASE_BASE="${RUN_AGENT_RELEASE_BASE:-file://${AGENT_RELEASE}}" \
  PIERWAVE_AGENT_LATEST_VERSION="${RUN_AGENT_LATEST_VERSION:-${AGENT_VERSION}}" \
  PIERWAVE_AGENT_TARGETS="x86_64-unknown-linux-musl aarch64-unknown-linux-musl" \
  PIERWAVE_TEST_SQLITE3="${RUN_SQLITE3:-}" \
  PIERWAVE_UPGRADE_BACKUP_KEEP="${RUN_UPGRADE_BACKUP_KEEP:-5}" \
  PIERWAVE_RELEASE_KEEP="${RUN_RELEASE_KEEP:-5}" \
  PIERWAVE_INSTALL_LOCK_MODE="${RUN_INSTALL_LOCK_MODE:-}" \
  PIERWAVE_SCHEMA_COMPAT_MIN_VERSION="${RUN_SCHEMA_COMPAT_MIN_VERSION:-0.0.0}" \
  PIERWAVE_WEB_ARCHIVE="${RUN_WEB_ARCHIVE:-}" \
  PIERWAVE_TEST_SYSTEMCTL_HOOK="${RUN_SYSTEMCTL_HOOK:-}" \
  SYSTEMCTL_ENABLED_STATE="${prefix}/.systemctl-enabled" \
  bash "${INSTALL_SH}" "$@"
}

run_installer() {
  # 每个用例都从干净前缀开始，避免相互影响
  run_installer_at "${PREFIX}" "${OPENSSL_BIN}" "$@"
}

HEALTH_SERVER_PID=""
HEALTH_PORT=""
cat > "${SANDBOX}/health_server.py" <<'PY'
import http.server
import socket
import socketserver
import sys

mode, portfile = sys.argv[1], sys.argv[2]
statefile = sys.argv[3] if len(sys.argv) > 3 else ""
bind_host = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else "127.0.0.1"


def current_mode():
    if statefile:
        try:
            with open(statefile) as fh:
                value = fh.read().strip()
            if value:
                return value
        except OSError:
            pass
    return mode


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        active_mode = current_mode()
        if self.path == "/api/v1/health":
            if active_mode == "unhealthy":
                self._send(503, "application/json", b'{"status":"error"}')
            else:
                self._send(200, "application/json", b'{"status":"ok","version":"0.2.0"}')
        elif self.path == "/api/v1/ready":
            # "ok" / "unhealthy" / "no-root" model an older master that predates
            # /api/v1/ready (404 -> installer falls back to /api/v1/health).
            if active_mode == "ready":
                self._send(200, "application/json", b'{"status":"ready"}')
            elif active_mode == "not-ready":
                self._send(503, "application/json", b'{"status":"not_ready"}')
            else:
                self.send_response(404)
                self.end_headers()
        elif self.path.startswith("/release-error-400/"):
            self._send(400, "application/json",
                       b'{"code":"install.https_required","error":"install script must be served over HTTPS"}')
        elif self.path.startswith("/release-error/"):
            self._send(502, "application/json",
                       b'{"code":"install.dist_unavailable","error":"no signed release assets available"}')
        elif self.path == "/":
            if active_mode in ("ok", "unhealthy", "ready", "not-ready"):
                self._send(200, "text/html; charset=utf-8",
                           b'<!doctype html><html><body><div id="root"></div></body></html>')
            elif active_mode == "no-root":
                self._send(200, "text/html; charset=utf-8",
                           b'<!doctype html><html><body><div id="app"></div></body></html>')
            else:
                self.send_response(404)
                self.end_headers()
        else:
            self.send_response(404)
            self.end_headers()

    def _send(self, status, content_type, body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class Server(socketserver.TCPServer):
    allow_reuse_address = True


if ":" in bind_host:
    Server.address_family = socket.AF_INET6

with Server((bind_host, 0), Handler) as server:
    with open(portfile, "w") as fh:
        fh.write(str(server.server_address[1]))
    server.serve_forever()
PY

start_health_server_on() {
  local mode="$1" bind_host="$2" statefile="${3:-}"
  local portfile="${SANDBOX}/health-${mode}-$(printf '%s' "${bind_host}" | tr ':.' '__').port"
  local i
  rm -f "${portfile}"
  HEALTH_SERVER_PID=""
  if [ -n "${statefile}" ]; then
    python3 "${SANDBOX}/health_server.py" "${mode}" "${portfile}" "${statefile}" "${bind_host}" &
  else
    python3 "${SANDBOX}/health_server.py" "${mode}" "${portfile}" "" "${bind_host}" &
  fi
  HEALTH_SERVER_PID=$!
  i=0
  while [ "${i}" -lt 100 ]; do
    if [ -s "${portfile}" ]; then
      HEALTH_PORT="$(cat "${portfile}")"
      return 0
    fi
    if ! kill -0 "${HEALTH_SERVER_PID}" 2>/dev/null; then
      HEALTH_SERVER_PID=""
      return 1
    fi
    sleep 0.05
    i=$((i + 1))
  done
  return 1
}

start_health_server() {
  local mode="$1" statefile="${2:-}"
  start_health_server_on "${mode}" "127.0.0.1" "${statefile}"
}

stop_health_server() {
  if [ -n "${HEALTH_SERVER_PID}" ]; then
    kill "${HEALTH_SERVER_PID}" 2>/dev/null || true
    wait "${HEALTH_SERVER_PID}" 2>/dev/null || true
    HEALTH_SERVER_PID=""
  fi
}

# ---- embed-web 夹具：假 master 真正监听 HTTP，按二进制版本模拟前端来源 ----
# >=0.20.5 的假二进制由“内嵌”表返回首页（绝不读 web/dist）；更旧的版本像真实
# feature-off 构建一样按 WorkingDirectory 的相对 web/dist 读取。测试关掉
# PIERWAVE_SKIP_HEALTH，让它真正经过 wait_healthy 的 /api/v1/health + / 检查。
cat > "${SANDBOX}/fake-master-server.py" <<'PY'
import http.server
import os
import socketserver
import sys

port = int(sys.argv[1])
version = sys.argv[2].lstrip("v")
failfile = sys.argv[3] if len(sys.argv) > 3 else ""


def version_key(value):
    parts = []
    for part in value.split("."):
        digits = ""
        for ch in part:
            if not ch.isdigit():
                break
            digits += ch
        parts.append(int(digits or "0"))
    return tuple(parts)


def root_body():
    fail_version = ""
    if failfile:
        try:
            with open(failfile) as fh:
                fail_version = fh.read().strip()
        except OSError:
            pass
    if fail_version == version:
        return ('<!doctype html><html><body><div id="app"></div>'
                '<!-- simulated missing root for ' + version + ' -->'
                '</body></html>').encode()
    if version_key(version) >= (0, 20, 5):
        return ('<!doctype html><html><body><div id="root"></div>'
                '<!-- embedded-frontend ' + version + ' -->'
                '</body></html>').encode()
    try:
        with open(os.path.join(os.getcwd(), "web", "dist", "index.html"), "rb") as fh:
            return fh.read()
    except OSError:
        return None


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/v1/health":
            self._send(200, "application/json", b'{"status":"ok"}')
        elif path in ("/", "/login"):
            body = root_body()
            if body is None:
                self.send_response(404)
                self.end_headers()
            else:
                self._send(200, "text/html; charset=utf-8", body)
        else:
            self.send_response(404)
            self.end_headers()

    def _send(self, status, content_type, body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class Server(socketserver.TCPServer):
    allow_reuse_address = True


with Server(("127.0.0.1", port), Handler) as server:
    server.serve_forever()
PY

pick_free_port() {
  python3 - <<'PY'
import socket

sock = socket.socket()
sock.bind(("127.0.0.1", 0))
print(sock.getsockname()[1])
sock.close()
PY
}

# systemctl stub 的 hook：restart/start 用当前安装的假二进制版本启动上面的
# HTTP 服务（restart/stop 时先停旧进程），让安装器自己的健康检查真正验收它。
make_fake_master_hook() {
  local hook="$1" prefix="$2" port="$3" pidfile="$4" failfile="${5:-}"
  cat > "${hook}" <<HOOK
#!/bin/sh
stop_server() {
  if [ -f "${pidfile}" ]; then
    pid="\$(cat "${pidfile}" 2>/dev/null || true)"
    if [ -n "\${pid}" ]; then
      kill "\${pid}" 2>/dev/null || true
      i=0
      while kill -0 "\${pid}" 2>/dev/null && [ "\${i}" -lt 100 ]; do
        sleep 0.05
        i=\$((i + 1))
      done
      kill -9 "\${pid}" 2>/dev/null || true
    fi
    rm -f "${pidfile}"
  fi
}
case "\${1:-}" in
  start|restart)
    stop_server
    version="\$("${prefix}/usr/local/bin/pierwave-master" --version 2>/dev/null | head -1)"
    (
      cd "${prefix}/opt/pierwave" || exit 1
      # Linux 安装锁用 flock 持有 fd 9；后台假 master 若继承该 fd，会在安装器
      # 退出后继续占着锁，让同一 sandbox 的后续命令误报“另一个安装正在运行”。
      exec 9>&-
      exec python3 "${SANDBOX}/fake-master-server.py" "${port}" "\${version}" "${failfile}"
    ) >/dev/null 2>&1 &
    echo \$! > "${pidfile}"
    i=0
    while [ "\${i}" -lt 100 ]; do
      if curl -fsS "http://127.0.0.1:${port}/api/v1/health" >/dev/null 2>&1; then break; fi
      sleep 0.05
      i=\$((i + 1))
    done
    ;;
  stop|disable)
    stop_server
    ;;
esac
exit 0
HOOK
  chmod +x "${hook}"
}

stop_fake_master() {
  local pidfile="$1" pid i
  [ -f "${pidfile}" ] || return 0
  pid="$(cat "${pidfile}" 2>/dev/null || true)"
  if [ -n "${pid}" ]; then
    kill "${pid}" 2>/dev/null || true
    i=0
    while kill -0 "${pid}" 2>/dev/null && [ "${i}" -lt 100 ]; do
      sleep 0.05
      i=$((i + 1))
    done
    kill -9 "${pid}" 2>/dev/null || true
  fi
  rm -f "${pidfile}"
}

fail() { echo "  FAIL $*" >&2; exit 1; }
pass() { echo "  ok $*"; }
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
unit_enabled_state() {
  if [ -f "$1/.systemctl-enabled" ]; then
    cat "$1/.systemctl-enabled"
  else
    printf 'enabled'
  fi
}

# ---- 升级数据库备份 / 回滚用例的夹具 ----
# 造一个真实 SQLite 数据库；leave_wal=1 时用 os._exit 模拟异常退出，
# 让已提交的数据留在 pierwave.db-wal / -shm（用于验证停服复制的 WAL/SHM 处理）。
make_upgrade_db() {
  local db="$1" marker="$2" leave_wal="${3:-0}"
  mkdir -p "$(dirname "${db}")"
  python3 - "${db}" "${marker}" "${leave_wal}" <<'PY'
import os
import sqlite3
import sys

db, marker, leave_wal = sys.argv[1], sys.argv[2], sys.argv[3]
conn = sqlite3.connect(db)
conn.execute("PRAGMA journal_mode=WAL")
conn.execute("PRAGMA wal_autocheckpoint=0")
conn.execute("DROP TABLE IF EXISTS users")
conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
conn.execute("INSERT INTO users(name) VALUES (?)", (marker,))
conn.commit()
if leave_wal == "1":
    os._exit(0)
conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
conn.close()
PY
  # 真实主控创建的库是 0600；保留数据库的回滚路径沿用这个权限。
  chmod 600 "${db}" 2>/dev/null || true
  chmod 600 "${db}-wal" "${db}-shm" 2>/dev/null || true
}

sqlite_rows() {
  python3 - "$1" "$2" <<'PY'
import sqlite3
import sys

conn = sqlite3.connect(sys.argv[1])
try:
    rows = conn.execute(sys.argv[2]).fetchall()
finally:
    conn.close()
for row in rows:
    sys.stdout.write("|".join("" if value is None else str(value) for value in row) + "\n")
PY
}

# 模拟新版本启动时的迁移：只在装了 newest-binary 时改写数据库，并把
# health fixture 切成 unhealthy；回滚到旧二进制后自动恢复成 ok。
make_migration_hook() {
  local hook="$1" prefix="$2" statefile="$3" fail_new_restart="${4:-0}" mutate_env="${5:-}"
  local new_payload="${6:-newest-binary}"
  local fail_line=""
  if [ "${fail_new_restart}" = "1" ]; then
    fail_line="  exit 1"
  fi
  cat > "${hook}" <<HOOK
#!/bin/sh
[ "\${1:-}" = "restart" ] || exit 0
if grep -q '${new_payload}' "${prefix}/usr/local/bin/pierwave-master" 2>/dev/null; then
  printf 'unhealthy\n' > "${statefile}"
  if [ -f "${prefix}/var/lib/pierwave/pierwave.db" ]; then
    python3 - "${prefix}/var/lib/pierwave/pierwave.db" <<'PY'
import sqlite3
import sys

conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT)")
conn.execute("INSERT INTO schema_migrations(name) VALUES ('upgrade-test-migration')")
conn.execute("DELETE FROM users")
conn.execute("INSERT INTO users(name) VALUES ('new-version-data')")
conn.commit()
conn.close()
PY
  fi
  if [ -n "${mutate_env}" ]; then
    printf 'PIERWAVE_ADMIN_PASSWORD=changed-by-new-version\n' > "${mutate_env}"
  fi
${fail_line}
else
  printf 'ok\n' > "${statefile}"
fi
exit 0
HOOK
  chmod +x "${hook}"
}

echo "--- install：文件布局与权限 ---"
run_installer install --admin-password "test-password-123" > "${SANDBOX}/install.log" 2>&1 \
  || { cat "${SANDBOX}/install.log"; fail "install 退出码非 0"; }
[ -x "${PREFIX}/usr/local/bin/pierwave-master" ] || fail "二进制没装上"
[ "$("${PREFIX}/usr/local/bin/pierwave-master")" = "new-binary" ] || fail "装错了版本"
[ -L "${PREFIX}/usr/local/bin/pierwave-master" ] || fail "BIN_PATH 不是符号链接"
[ -L "${PREFIX}/opt/pierwave/current" ] || fail "current 不是符号链接"
[ "$(readlink "${PREFIX}/usr/local/bin/pierwave-master")" = "${PREFIX}/opt/pierwave/current/pierwave-master" ] \
  || fail "BIN_PATH 没有指向 current/pierwave-master"
[ "$(readlink "${PREFIX}/opt/pierwave/current")" = "${PREFIX}/opt/pierwave/releases/v0.2.0" ] \
  || fail "current 没有指向 releases/v0.2.0"
[ -x "${PREFIX}/opt/pierwave/releases/v0.2.0/pierwave-master" ] \
  || fail "版本目录里缺可执行二进制"
[ "$(mode_of "${PREFIX}/opt/pierwave/releases/v0.2.0/pierwave-master")" = "755" ] \
  || fail "版本目录二进制权限不是 0755"
[ -f "${PREFIX}/etc/pierwave/pierwave.env" ] || fail "配置文件没写"
[ "$(stat -c '%a' "${PREFIX}/etc/pierwave/pierwave.env" 2>/dev/null || stat -f '%Lp' "${PREFIX}/etc/pierwave/pierwave.env")" = "600" ] \
  || fail "配置文件权限不是 600"
grep -q 'PIERWAVE_ADMIN_PASSWORD=test-password-123' "${PREFIX}/etc/pierwave/pierwave.env" \
  || fail "密码没写进 env 文件"
[ -f "${PREFIX}/etc/systemd/system/pierwave-master.service" ] || fail "systemd unit 没装"
grep -q 'EnvironmentFile=' "${PREFIX}/etc/systemd/system/pierwave-master.service" || fail "unit 没引用 env 文件"
grep -q "WorkingDirectory=${PREFIX}/opt/pierwave" "${PREFIX}/etc/systemd/system/pierwave-master.service" \
  || fail "unit 没设置 WorkingDirectory"
if grep -q 'PIERWAVE_WEB_DIR' "${PREFIX}/etc/systemd/system/pierwave-master.service"; then
  fail "unit 不应再写 PIERWAVE_WEB_DIR（会覆盖内嵌前端）"
fi
grep -q "Environment=PIERWAVE_AGENT_DIST=${PREFIX}/opt/pierwave/agent-dist" "${PREFIX}/etc/systemd/system/pierwave-master.service" \
  || fail "unit 没设置 PIERWAVE_AGENT_DIST"
WEB_UNIT_WORKDIR="$(sed -n 's/^WorkingDirectory=//p' "${PREFIX}/etc/systemd/system/pierwave-master.service" | head -1)"
[ -f "${WEB_UNIT_WORKDIR}/web/dist/index.html" ] \
  || fail "旧二进制回滚时按 WorkingDirectory 的相对 web/dist 找不到前端"
grep -q 'restart' "${SYSTEMCTL_LOG}" || fail "没有调用 systemctl restart"
EXEC_START="$(sed -n 's/^ExecStart=//p' "${PREFIX}/etc/systemd/system/pierwave-master.service" | head -1)"
[ "${EXEC_START}" = "${PREFIX}/usr/local/bin/pierwave-master" ] \
  || fail "unit 的 ExecStart 不是 BIN_PATH：${EXEC_START}"
[ "$("${EXEC_START}")" = "new-binary" ] \
  || fail "unit ExecStart 经 current 符号链接无法执行新二进制"
[ -f "${PREFIX}/opt/pierwave/web/dist/index.html" ] || fail "web 包没解压到 /opt/pierwave/web/dist"
grep -q 'id="root"' "${PREFIX}/opt/pierwave/web/dist/index.html" || fail "web index 不含 root 节点"
grep -q 'v0.2.0' "${PREFIX}/opt/pierwave/web/dist/index.html" || fail "安装的 web 包版本不对"
[ -x "${PREFIX}/opt/pierwave/agent-dist/pierwave-agent-x86_64-unknown-linux-musl" ] \
  || fail "Agent x86_64 分发没装上"
[ -x "${PREFIX}/opt/pierwave/agent-dist/pierwave-agent-aarch64-unknown-linux-musl" ] \
  || fail "Agent aarch64 分发没装上"
[ -f "${PREFIX}/opt/pierwave/agent-dist/SHA256SUMS-x86_64-unknown-linux-musl" ] \
  || fail "Agent 清单没装上"
[ -f "${PREFIX}/opt/pierwave/agent-dist/SHA256SUMS-aarch64-unknown-linux-musl.sig" ] \
  || fail "Agent 签名没装上"
grep -q 'xray found' "${SANDBOX}/install.log" || fail "没有检测到已安装的 xray"
grep -q 'is-active xray' "${SYSTEMCTL_LOG}" || fail "没有检查 xray 服务是否运行"
pass "install 布局正确（版本目录 / current 链接 / BIN 符号链接 / unit ExecStart / env 0600 / web / agent dist / xray）"

echo "--- 主安装包下载失败：显示 HTTP 状态与响应体（502/400） ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  start_health_server "ok" || fail "下载错误体 fixture 启动失败"
  for spec in "502|/release-error|install.dist_unavailable" \
              "400|/release-error-400|install.https_required"; do
    DL_STATUS="${spec%%|*}"
    DL_REST="${spec#*|}"
    DL_PATH="${DL_REST%%|*}"
    DL_MARKER="${DL_REST##*|}"
    DL_FAIL="$(fresh_prefix "download-http-${DL_STATUS}")"
    if RUN_RELEASE_BASE="http://127.0.0.1:${HEALTH_PORT}${DL_PATH}" \
       run_installer_at "${DL_FAIL}" "${OPENSSL_BIN}" install --version v0.2.0 \
         --admin-password "pw-download-${DL_STATUS}" \
         > "${SANDBOX}/download-http-${DL_STATUS}.log" 2>&1; then
      stop_health_server
      fail "主安装包下载 HTTP ${DL_STATUS} 居然成功"
    fi
    grep -q "HTTP ${DL_STATUS}" "${SANDBOX}/download-http-${DL_STATUS}.log" \
      || { stop_health_server; cat "${SANDBOX}/download-http-${DL_STATUS}.log"; fail "下载失败没有显示 HTTP ${DL_STATUS}"; }
    grep -q "${DL_MARKER}" "${SANDBOX}/download-http-${DL_STATUS}.log" \
      || { stop_health_server; cat "${SANDBOX}/download-http-${DL_STATUS}.log"; fail "下载失败没有显示响应体 ${DL_MARKER}"; }
    grep -q 'Response body' "${SANDBOX}/download-http-${DL_STATUS}.log" \
      || { stop_health_server; fail "下载失败没有标记响应体"; }
    [ ! -e "${DL_FAIL}/usr/local/bin/pierwave-master" ] \
      || { stop_health_server; fail "下载失败仍写入了二进制"; }
  done
  stop_health_server
  pass "主安装包下载失败显示 HTTP 502/400 与响应体，且不安装二进制"
else
  echo "  SKIP 下载错误体用例（缺少 python3）"
fi

echo "--- --admin-password：全新安装少于 8 个字符必须拒绝且不落盘 ---"
SHORT_PW_PREFIX="$(fresh_prefix admin-password-short)"
if run_installer_at "${SHORT_PW_PREFIX}" "${OPENSSL_BIN}" install --version v0.2.0 \
  --admin-password "1234567" > "${SANDBOX}/admin-password-short.log" 2>&1; then
  cat "${SANDBOX}/admin-password-short.log"
  fail "全新安装接受了 7 个字符的 --admin-password"
fi
grep -q 'Initial admin password must be at least 8 characters' "${SANDBOX}/admin-password-short.log" \
  || fail "全新安装拒绝短密码时没有说明至少 8 个字符：$(tail -20 "${SANDBOX}/admin-password-short.log")"
grep -q '至少需要 8 个字符' "${SANDBOX}/admin-password-short.log" \
  || fail "全新安装拒绝短密码时没有中文提示"
[ ! -e "${SHORT_PW_PREFIX}/usr/local/bin/pierwave-master" ] \
  || fail "短密码拒绝之前已经安装了二进制"
[ ! -e "${SHORT_PW_PREFIX}/etc/pierwave/pierwave.env" ] \
  || fail "短密码被写进了 env 文件"
[ ! -e "${SHORT_PW_PREFIX}/var/lib/pierwave/pierwave.db" ] \
  || fail "短密码拒绝时不应创建数据库"
# 7 个中文字符是 21 字节，但按字符数仍不足 8，必须与 master 的字符计数一致。
if run_installer_at "${SHORT_PW_PREFIX}" "${OPENSSL_BIN}" install --version v0.2.0 \
  --admin-password "密码只有七个字" > "${SANDBOX}/admin-password-short-cjk.log" 2>&1; then
  fail "按字节数通过、按字符数不足 8 的密码被接受"
fi
grep -q 'Initial admin password must be at least 8 characters' "${SANDBOX}/admin-password-short-cjk.log" \
  || fail "7 个中文字符的密码没有被按字符数拒绝"
pass "全新安装拒绝 7 字符（含多字节）--admin-password，且不改动安装"

echo "--- 已有 env 时 --admin-password 被忽略：无效值不保留也不覆盖旧密码 ---"
EXIST_ENV_PREFIX="$(fresh_prefix admin-password-existing-env)"
run_installer_at "${EXIST_ENV_PREFIX}" "${OPENSSL_BIN}" install --version v0.2.0 \
  --admin-password "valid-original-pw" >/dev/null 2>&1 \
  || fail "已有 env 短密码用例的初始安装失败"
run_installer_at "${EXIST_ENV_PREFIX}" "${OPENSSL_BIN}" install --version v0.2.0 \
  --admin-password "short" > "${SANDBOX}/admin-password-existing-env.log" 2>&1 \
  || { cat "${SANDBOX}/admin-password-existing-env.log"; fail "已有 env 时短 --admin-password 不该阻断重装"; }
grep -q 'shorter than 8 characters and is not kept' "${SANDBOX}/admin-password-existing-env.log" \
  || fail "已有 env 时没有提示无效 --admin-password 未被保留"
grep -q 'PIERWAVE_ADMIN_PASSWORD=valid-original-pw' "${EXIST_ENV_PREFIX}/etc/pierwave/pierwave.env" \
  || fail "已有 env 的有效密码被短密码覆盖"
if grep -q 'PIERWAVE_ADMIN_PASSWORD=short$' "${EXIST_ENV_PREFIX}/etc/pierwave/pierwave.env"; then
  fail "无效的 --admin-password 被写进了 env"
fi
pass "已有 env 时无效 --admin-password 被忽略且不落盘"

echo "--- 清单文件名：./ 前缀 / 无前缀 / * 标记都能安装 ---"
# 夹具本身必须保持 release.yml 的 `sha256sum ./*` 形态（带 `./`），
# 否则整个测试又会在「只支持无前缀」的回归上装绿。
grep -q "  \./pierwave-master-" "${RELEASE}/v0.2.0/SHA256SUMS-${TARGET}" \
  || fail "发布夹具清单没有 ./ 前缀（应与 release.yml 的 sha256sum ./* 一致）"
grep -q "  \./pierwave-web-v0.2.0.tar.gz" "${RELEASE}/v0.2.0/SHA256SUMS-${TARGET}" \
  || fail "发布夹具清单里的 web 包没有 ./ 前缀"
grep -q "  \./pierwave-agent-" "${AGENT_RELEASE}/${AGENT_VERSION}/SHA256SUMS-x86_64-unknown-linux-musl" \
  || fail "Agent 夹具清单没有 ./ 前缀"
for spec in "v0.8.0|no-prefix-binary" "v0.9.0|star-marker-binary"; do
  MANIFEST_VERSION="${spec%%|*}"
  MANIFEST_PAYLOAD="${spec##*|}"
  MANIFEST_PREFIX="$(fresh_prefix "manifest-${MANIFEST_VERSION}")"
  run_installer_at "${MANIFEST_PREFIX}" "${OPENSSL_BIN}" install \
    --version "${MANIFEST_VERSION}" --admin-password "pw-${MANIFEST_VERSION}" \
    > "${SANDBOX}/manifest-${MANIFEST_VERSION}.log" 2>&1 \
    || { cat "${SANDBOX}/manifest-${MANIFEST_VERSION}.log"; fail "清单写法 ${MANIFEST_VERSION} 安装失败"; }
  [ "$("${MANIFEST_PREFIX}/usr/local/bin/pierwave-master")" = "${MANIFEST_PAYLOAD}" ] \
    || fail "清单写法 ${MANIFEST_VERSION} 装错二进制"
  [ -f "${MANIFEST_PREFIX}/opt/pierwave/web/dist/index.html" ] \
    || fail "清单写法 ${MANIFEST_VERSION} 的 web 包没装上"
  [ -x "${MANIFEST_PREFIX}/opt/pierwave/agent-dist/pierwave-agent-x86_64-unknown-linux-musl" ] \
    || fail "清单写法 ${MANIFEST_VERSION} 的 Agent 分发没装上"
done
pass "清单带 ./ / 不带前缀 / * 标记均可安装（默认夹具与 release.yml 同样带 ./）"

echo "--- 缺少前端包：全新安装必须失败且提示补齐方式 ---"
NEG="$(fresh_prefix missing-web)"
if run_installer_at "${NEG}" "${OPENSSL_BIN}" install --version v0.7.0 --admin-password "pw-missing-web" \
   > "${SANDBOX}/missing-web.log" 2>&1; then
  cat "${SANDBOX}/missing-web.log"
  fail "缺 web 包居然安装成功"
fi
[ ! -e "${NEG}/usr/local/bin/pierwave-master" ] || fail "缺 web 包仍然写入了二进制"
grep -qi 'Missing web package' "${SANDBOX}/missing-web.log" || fail "缺 web 包报错不明确"
grep -qi 'web-archive' "${SANDBOX}/missing-web.log" || fail "缺 web 包提示没有给出补齐方式"
pass "全新安装缺前端时失败且说明 --web-archive / PIERWAVE_WEB_ARCHIVE"

echo "--- 旧发布没有前端包：已有前端必须保留 ---"
KEEP="$(fresh_prefix keep-web)"
run_installer_at "${KEEP}" "${OPENSSL_BIN}" install --version v0.2.0 --admin-password "pw-keep-web" \
  >/dev/null 2>&1 || fail "准备旧安装失败"
run_installer_at "${KEEP}" "${OPENSSL_BIN}" install --version v0.7.0 --admin-password "pw-keep-web" \
  > "${SANDBOX}/keep-web.log" 2>&1 || { cat "${SANDBOX}/keep-web.log"; fail "旧发布修复安装失败"; }
grep -q 'keeping the existing frontend' "${SANDBOX}/keep-web.log" \
  || fail "旧发布没有提示保留已有前端"
[ -f "${KEEP}/opt/pierwave/web/dist/index.html" ] || fail "旧发布把已有前端删了"
grep -q 'id="root"' "${KEEP}/opt/pierwave/web/dist/index.html" || fail "保留的前端被破坏"
pass "旧发布无 web 包时保留已有前端"

echo "--- 本地前端包仍按签名清单校验 ---"
BAD_WEB="${SANDBOX}/tampered-web.tar.gz"
cp "${RELEASE}/v0.2.0/pierwave-web-v0.2.0.tar.gz" "${BAD_WEB}"
printf 'tampered\n' >> "${BAD_WEB}"
NEG="$(fresh_prefix tampered-web)"
if run_installer_at "${NEG}" "${OPENSSL_BIN}" install --version v0.2.0 --web-archive "${BAD_WEB}" \
   --admin-password "pw-tampered-web" > "${SANDBOX}/tampered-web.log" 2>&1; then
  fail "被篡改的本地 web 包居然安装成功"
fi
[ ! -e "${NEG}/usr/local/bin/pierwave-master" ] || fail "本地 web 包校验失败仍写入了二进制"
grep -qi 'Checksum mismatch' "${SANDBOX}/tampered-web.log" || fail "本地 web 包校验失败报错不明确"
pass "本地 web 包篡改被拒绝"

echo "--- embed-web：>=0.20.5 无 web 资产时全新 install 使用内嵌 SPA ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  EMB_FRESH="$(fresh_prefix embedded-fresh)"
  EMB_FRESH_PORT="$(pick_free_port)"
  EMB_FRESH_HOOK="${SANDBOX}/embedded-fresh-hook.sh"
  EMB_FRESH_PID="${SANDBOX}/fake-master-embedded-fresh.pid"
  make_fake_master_hook "${EMB_FRESH_HOOK}" "${EMB_FRESH}" "${EMB_FRESH_PORT}" "${EMB_FRESH_PID}"
  [ ! -e "${RELEASE}/v0.20.5/pierwave-web-v0.20.5.tar.gz" ] \
    || fail "夹具错误：v0.20.5 不应提供 web 资产"
  if grep -q 'pierwave-web' "${RELEASE}/v0.20.5/SHA256SUMS-${TARGET}"; then
    fail "夹具错误：v0.20.5 的签名清单不应列出 web 资产"
  fi
  if ! RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=8 RUN_SYSTEMCTL_HOOK="${EMB_FRESH_HOOK}" \
       run_installer_at "${EMB_FRESH}" "${OPENSSL_BIN}" install --version v0.20.5 \
         --port "${EMB_FRESH_PORT}" --admin-password "pw-embedded-fresh" \
         > "${SANDBOX}/embedded-fresh.log" 2>&1; then
    cat "${SANDBOX}/embedded-fresh.log"
    fail ">=0.20.5 缺 web 资产的全新 install 失败"
  fi
  [ "$("${EMB_FRESH}/usr/local/bin/pierwave-master" --version)" = "0.20.5" ] \
    || fail "内嵌版本安装错了二进制"
  [ ! -e "${EMB_FRESH}/opt/pierwave/web" ] \
    || fail ">=0.20.5 全新安装不应用创建 web 目录"
  grep -q 'embeds the panel frontend' "${SANDBOX}/embedded-fresh.log" \
    || fail "没有记录该版本前端内嵌（英文）"
  grep -q '前端内嵌' "${SANDBOX}/embedded-fresh.log" \
    || fail "没有记录该版本前端内嵌（中文）"
  if grep -q 'Downloading .*pierwave-web' "${SANDBOX}/embedded-fresh.log"; then
    fail ">=0.20.5 仍尝试下载 web 资产"
  fi
  grep -q 'panel HTML at / respond' "${SANDBOX}/embedded-fresh.log" \
    || fail "内嵌安装没有真正经过 / 首页健康检查"
  grep -q 'Web       : embedded' "${SANDBOX}/embedded-fresh.log" \
    || fail "安装成功摘要没有说明 Web 为内嵌"
  if grep -q 'PIERWAVE_WEB_DIR' "${EMB_FRESH}/etc/systemd/system/pierwave-master.service"; then
    fail "内嵌安装的 unit 不应写 PIERWAVE_WEB_DIR"
  fi
  EMB_FRESH_ROOT="$(curl -fsS "http://127.0.0.1:${EMB_FRESH_PORT}/" 2>/dev/null || true)"
  printf '%s' "${EMB_FRESH_ROOT}" | grep -q 'embedded-frontend 0.20.5' \
    || fail "假 master 没有按内嵌 SPA 返回 / 首页"
  EMB_FRESH_STATUS="$(run_installer_at "${EMB_FRESH}" "${OPENSSL_BIN}" status 2>&1 || true)"
  printf '%s' "${EMB_FRESH_STATUS}" | grep -q 'Web     : embedded' \
    || fail "status 没有在无 WEB_DIR 时显示 embedded：${EMB_FRESH_STATUS}"
  if printf '%s' "${EMB_FRESH_STATUS}" | grep -q "${EMB_FRESH}/opt/pierwave/web/dist"; then
    fail "status 在无 WEB_DIR 时仍显示不存在的 web/dist 路径"
  fi
  stop_fake_master "${EMB_FRESH_PID}"
  if ! run_installer_at "${EMB_FRESH}" "${OPENSSL_BIN}" uninstall \
       > "${SANDBOX}/embedded-fresh-uninstall.log" 2>&1; then
    cat "${SANDBOX}/embedded-fresh-uninstall.log"
    fail "无 WEB_DIR 的 embedded 安装 uninstall 失败"
  fi
  [ ! -e "${EMB_FRESH}/opt/pierwave" ] || fail "uninstall 后仍残留 opt 目录"
  pass ">=0.20.5 无 web 资产新装成功、不建 WEB_DIR、内嵌首页通过健康检查，status/卸载正常"
else
  echo "  SKIP embed-web 新装用例（缺少 python3）"
fi

echo "--- embed-web：0.3.0 旧安装升级到 0.20.5 保留旧 web 目录，unit 不写 WEB_DIR ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  EMB_UPG="$(fresh_prefix embedded-upgrade)"
  EMB_UPG_PORT="$(pick_free_port)"
  EMB_UPG_HOOK="${SANDBOX}/embedded-upgrade-hook.sh"
  EMB_UPG_PID="${SANDBOX}/fake-master-embedded-upgrade.pid"
  make_fake_master_hook "${EMB_UPG_HOOK}" "${EMB_UPG}" "${EMB_UPG_PORT}" "${EMB_UPG_PID}"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=8 RUN_SYSTEMCTL_HOOK="${EMB_UPG_HOOK}" \
    run_installer_at "${EMB_UPG}" "${OPENSSL_BIN}" install --version v0.3.0 \
      --port "${EMB_UPG_PORT}" --admin-password "pw-embedded-upgrade" \
      > "${SANDBOX}/embedded-upgrade-install.log" 2>&1 \
    || { cat "${SANDBOX}/embedded-upgrade-install.log"; fail "旧版 0.3.0 初始安装失败"; }
  EMB_UPG_WEB="${EMB_UPG}/opt/pierwave/web/dist"
  [ -f "${EMB_UPG_WEB}/index.html" ] || fail "旧版安装没有 web 目录"
  grep -q 'v0.3.0' "${EMB_UPG_WEB}/index.html" || fail "旧版 web 内容不是 v0.3.0"
  EMB_UPG_WEB_HASH="$(sha256_file "${EMB_UPG_WEB}/index.html")"
  printf 'legacy rollback marker\n' > "${EMB_UPG_WEB}/legacy-marker"
  EMB_UPG_MARKER_HASH="$(sha256_file "${EMB_UPG_WEB}/legacy-marker")"
  if ! RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=8 RUN_SYSTEMCTL_HOOK="${EMB_UPG_HOOK}" \
       run_installer_at "${EMB_UPG}" "${OPENSSL_BIN}" upgrade --version v0.20.5 \
         > "${SANDBOX}/embedded-upgrade.log" 2>&1; then
    cat "${SANDBOX}/embedded-upgrade.log"
    fail "0.3.0 -> 0.20.5 无 web 资产升级失败"
  fi
  [ "$("${EMB_UPG}/usr/local/bin/pierwave-master" --version)" = "0.20.5" ] \
    || fail "升级后不是 0.20.5"
  [ -f "${EMB_UPG_WEB}/index.html" ] || fail "升级到 0.20.5 删掉了旧 web 目录"
  [ "$(sha256_file "${EMB_UPG_WEB}/index.html")" = "${EMB_UPG_WEB_HASH}" ] \
    || fail "升级到 0.20.5 改写了旧 web 内容"
  [ "$(sha256_file "${EMB_UPG_WEB}/legacy-marker")" = "${EMB_UPG_MARKER_HASH}" ] \
    || fail "升级到 0.20.5 丢失了旧 web 目录里的文件"
  grep -q 'v0.3.0' "${EMB_UPG_WEB}/index.html" || fail "旧 web 目录内容不再是 v0.3.0"
  grep -q 'Keeping the existing frontend tree' "${SANDBOX}/embedded-upgrade.log" \
    || fail "升级日志没有说明保留现有前端目录"
  if grep -q 'Downloading .*pierwave-web-v0.20.5' "${SANDBOX}/embedded-upgrade.log"; then
    fail "升级到 >=0.20.5 仍尝试下载 web 资产"
  fi
  if grep -q 'PIERWAVE_WEB_DIR' "${EMB_UPG}/etc/systemd/system/pierwave-master.service"; then
    fail "升级到 0.20.5 后 unit 仍写 PIERWAVE_WEB_DIR"
  fi
  EMB_UPG_ROOT="$(curl -fsS "http://127.0.0.1:${EMB_UPG_PORT}/" 2>/dev/null || true)"
  printf '%s' "${EMB_UPG_ROOT}" | grep -q 'embedded-frontend 0.20.5' \
    || fail "升级后的 0.20.5 没有按内嵌 SPA 返回首页"
  EMB_UPG_STATUS="$(run_installer_at "${EMB_UPG}" "${OPENSSL_BIN}" status 2>&1 || true)"
  printf '%s' "${EMB_UPG_STATUS}" | grep -q "${EMB_UPG_WEB}" \
    || fail "有 WEB_DIR 的 0.20.5 status 没有显示保留的目录"
  stop_fake_master "${EMB_UPG_PID}"
  pass "0.3.0 -> 0.20.5 升级成功，旧 web 目录原样保留供回滚，unit 不含 PIERWAVE_WEB_DIR"
else
  echo "  SKIP embed-web 升级用例（缺少 python3）"
fi

echo "--- embed-web：0.20.4 -> 0.20.5 健康失败回滚后旧二进制仍用旧 web ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  EMB_RBK="$(fresh_prefix embedded-rollback)"
  EMB_RBK_PORT="$(pick_free_port)"
  EMB_RBK_HOOK="${SANDBOX}/embedded-rollback-hook.sh"
  EMB_RBK_PID="${SANDBOX}/fake-master-embedded-rollback.pid"
  EMB_RBK_FAIL="${SANDBOX}/embedded-rollback-fail-version"
  printf '0.20.5\n' > "${EMB_RBK_FAIL}"
  make_fake_master_hook "${EMB_RBK_HOOK}" "${EMB_RBK}" "${EMB_RBK_PORT}" "${EMB_RBK_PID}" "${EMB_RBK_FAIL}"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=8 RUN_SYSTEMCTL_HOOK="${EMB_RBK_HOOK}" \
    run_installer_at "${EMB_RBK}" "${OPENSSL_BIN}" install --version v0.20.4 \
      --port "${EMB_RBK_PORT}" --admin-password "pw-embedded-rollback" \
      > "${SANDBOX}/embedded-rollback-install.log" 2>&1 \
    || { cat "${SANDBOX}/embedded-rollback-install.log"; fail "0.20.4 初始安装失败"; }
  EMB_RBK_WEB="${EMB_RBK}/opt/pierwave/web/dist"
  [ -f "${EMB_RBK_WEB}/index.html" ] || fail "0.20.4 初始安装缺 web 目录"
  grep -q 'v0.20.4' "${EMB_RBK_WEB}/index.html" || fail "0.20.4 初始安装 web 版本不对"
  EMB_RBK_WEB_HASH="$(sha256_file "${EMB_RBK_WEB}/index.html")"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 RUN_SYSTEMCTL_HOOK="${EMB_RBK_HOOK}" \
       run_installer_at "${EMB_RBK}" "${OPENSSL_BIN}" upgrade --version v0.20.5 \
         > "${SANDBOX}/embedded-rollback.log" 2>&1; then
    cat "${SANDBOX}/embedded-rollback.log"
    fail "0.20.5 首页缺 root 时 upgrade 居然成功"
  fi
  grep -q 'rolling back' "${SANDBOX}/embedded-rollback.log" \
    || { cat "${SANDBOX}/embedded-rollback.log"; fail "0.20.5 健康检查失败没有触发回滚"; }
  grep -q 'serves the SPA embedded' "${SANDBOX}/embedded-rollback.log" \
    || { cat "${SANDBOX}/embedded-rollback.log"; fail "0.20.5 内嵌模式的首页失败文案没有说明内嵌"; }
  if grep -q 'Use a release that ships pierwave-web' "${SANDBOX}/embedded-rollback.log"; then
    fail "0.20.5 内嵌模式仍误导用户安装 web 包"
  fi
  grep -q 'Rolled back to 0.20.4' "${SANDBOX}/embedded-rollback.log" \
    || { cat "${SANDBOX}/embedded-rollback.log"; fail "回滚后旧版本 0.20.4 没有重新通过健康检查"; }
  [ "$("${EMB_RBK}/usr/local/bin/pierwave-master" --version)" = "0.20.4" ] \
    || fail "回滚后不是 0.20.4"
  [ "$(readlink "${EMB_RBK}/opt/pierwave/current")" = "${EMB_RBK}/opt/pierwave/releases/v0.20.4" ] \
    || fail "回滚后 current 没有切回 0.20.4"
  [ -f "${EMB_RBK_WEB}/index.html" ] || fail "回滚后旧 web 目录丢失"
  [ "$(sha256_file "${EMB_RBK_WEB}/index.html")" = "${EMB_RBK_WEB_HASH}" ] \
    || fail "回滚后旧 web 内容被改写"
  grep -q 'v0.20.4' "${EMB_RBK_WEB}/index.html" || fail "回滚后 web 内容不是 0.20.4"
  EMB_RBK_ROOT="$(curl -fsS "http://127.0.0.1:${EMB_RBK_PORT}/" 2>/dev/null || true)"
  printf '%s' "${EMB_RBK_ROOT}" | grep -q 'v0.20.4' \
    || fail "回滚后的旧二进制没有按相对 web/dist 提供旧首页"
  if grep -q 'PIERWAVE_WEB_DIR' "${EMB_RBK}/etc/systemd/system/pierwave-master.service"; then
    fail "回滚后 unit 不应写 PIERWAVE_WEB_DIR"
  fi
  stop_fake_master "${EMB_RBK_PID}"
  pass "0.20.4 -> 0.20.5 失败回滚后旧二进制仍可用保留的旧 web；内嵌错误文案不误导"
else
  echo "  SKIP embed-web 回滚用例（缺少 python3）"
fi

echo "--- embed-web：>=0.20.5 显式 --web-archive 被明确拒绝，不安装未验证内容 ---"
EMB_EXPLICIT_ARCHIVE="${RELEASE}/v0.20.4/pierwave-web-v0.20.4.tar.gz"
[ -s "${EMB_EXPLICIT_ARCHIVE}" ] || fail "夹具错误：v0.20.4 应提供 web 资产"
EMB_EXPLICIT="$(fresh_prefix embedded-explicit-archive)"
if run_installer_at "${EMB_EXPLICIT}" "${OPENSSL_BIN}" install --version v0.20.6 \
     --web-archive "${EMB_EXPLICIT_ARCHIVE}" --admin-password "pw-embedded-explicit" \
     > "${SANDBOX}/embedded-explicit.log" 2>&1; then
  cat "${SANDBOX}/embedded-explicit.log"
  fail ">=0.20.5 显式 --web-archive 居然安装成功"
fi
[ ! -e "${EMB_EXPLICIT}/usr/local/bin/pierwave-master" ] \
  || fail ">=0.20.5 显式 --web-archive 被拒后仍写入了二进制"
[ ! -e "${EMB_EXPLICIT}/opt/pierwave/web" ] \
  || fail ">=0.20.5 显式 --web-archive 被拒后仍安装了 web 目录"
grep -q 'no longer publishes a web-archive' "${SANDBOX}/embedded-explicit.log" \
  || fail ">=0.20.5 显式 --web-archive 没有明确英文拒绝说明"
grep -q '不再发布 web-archive' "${SANDBOX}/embedded-explicit.log" \
  || fail ">=0.20.5 显式 --web-archive 没有明确中文拒绝说明"
grep -q 'PIERWAVE_WEB_DIR' "${SANDBOX}/embedded-explicit.log" \
  || fail ">=0.20.5 显式 --web-archive 拒绝说明没有给出 PIERWAVE_WEB_DIR"
if grep -qE 'Checksum mismatch|Web package verified' "${SANDBOX}/embedded-explicit.log"; then
  fail ">=0.20.5 显式 --web-archive 仍进入验签安装路径"
fi

# 已安装的 0.20.5 升级到 0.20.6 时，环境变量 PIERWAVE_WEB_ARCHIVE 同样明确拒绝，
# 不能改成静默跳过，也不能把未验证内容装进去。
EMB_EXPLICIT_UPG="$(fresh_prefix embedded-explicit-archive-upgrade)"
run_installer_at "${EMB_EXPLICIT_UPG}" "${OPENSSL_BIN}" install --version v0.20.5 \
  --admin-password "pw-embedded-explicit-upgrade" \
  > "${SANDBOX}/embedded-explicit-upgrade-install.log" 2>&1 \
  || { cat "${SANDBOX}/embedded-explicit-upgrade-install.log"; fail "0.20.5 初始安装失败"; }
if ( RUN_WEB_ARCHIVE="${EMB_EXPLICIT_ARCHIVE}" \
     run_installer_at "${EMB_EXPLICIT_UPG}" "${OPENSSL_BIN}" upgrade --version v0.20.6 ) \
     > "${SANDBOX}/embedded-explicit-upgrade.log" 2>&1; then
  cat "${SANDBOX}/embedded-explicit-upgrade.log"
  fail ">=0.20.5 升级时 PIERWAVE_WEB_ARCHIVE 居然成功"
fi
[ "$("${EMB_EXPLICIT_UPG}/usr/local/bin/pierwave-master" --version)" = "0.20.5" ] \
  || fail ">=0.20.5 显式 web-archive 被拒后升级改动了已安装版本"
[ ! -e "${EMB_EXPLICIT_UPG}/opt/pierwave/web" ] \
  || fail ">=0.20.5 显式 web-archive 被拒后升级仍安装了 web 目录"
grep -q 'PIERWAVE_WEB_DIR' "${SANDBOX}/embedded-explicit-upgrade.log" \
  || fail ">=0.20.5 升级拒绝说明没有给出 PIERWAVE_WEB_DIR"
pass ">=0.20.5 显式 --web-archive / PIERWAVE_WEB_ARCHIVE 被明确拒绝且未安装任何内容"

echo "--- 旧版本 (<0.20.5) 显式 --web-archive 仍按签名清单验签安装 ---"
EMB_OLD_EXPLICIT="$(fresh_prefix legacy-explicit-archive)"
if ! run_installer_at "${EMB_OLD_EXPLICIT}" "${OPENSSL_BIN}" install --version v0.20.4 \
     --web-archive "${RELEASE}/v0.20.4/pierwave-web-v0.20.4.tar.gz" \
     --admin-password "pw-legacy-explicit" \
     > "${SANDBOX}/legacy-explicit.log" 2>&1; then
  cat "${SANDBOX}/legacy-explicit.log"
  fail "<0.20.5 显式 --web-archive 安装失败"
fi
[ "$("${EMB_OLD_EXPLICIT}/usr/local/bin/pierwave-master" --version)" = "0.20.4" ] \
  || fail "<0.20.5 显式 --web-archive 安装的版本不对"
grep -q 'v0.20.4' "${EMB_OLD_EXPLICIT}/opt/pierwave/web/dist/index.html" \
  || fail "<0.20.5 显式 --web-archive 没有安装指定前端"
grep -q 'Web package verified' "${SANDBOX}/legacy-explicit.log" \
  || fail "<0.20.5 显式 --web-archive 没有报告验签"
pass "<0.20.5 显式 --web-archive 仍验签安装（旧版本兼容保留）"

echo "--- embed-web：低于 0.20.5 的 0.20.3 缺 web 资产仍失败 ---"
EMB_BELOW="$(fresh_prefix embedded-below-threshold)"
if run_installer_at "${EMB_BELOW}" "${OPENSSL_BIN}" install --version v0.20.3 \
     --admin-password "pw-embedded-below" > "${SANDBOX}/embedded-below.log" 2>&1; then
  fail "0.20.3 缺 web 资产居然安装成功"
fi
[ ! -e "${EMB_BELOW}/usr/local/bin/pierwave-master" ] \
  || fail "0.20.3 缺 web 资产仍写入了二进制"
grep -q 'Missing web package' "${SANDBOX}/embedded-below.log" \
  || fail "0.20.3 缺 web 资产报错不明确"
pass "<0.20.5（0.20.3）缺 web 资产仍失败（边界未提前）"

echo "--- Agent 分发下载失败：明确警告 502，不静默成功 ---"
NEG="$(fresh_prefix missing-agent)"
RUN_AGENT_RELEASE_BASE="file://${SANDBOX}/no-such-agent-release" \
  run_installer_at "${NEG}" "${OPENSSL_BIN}" install --version v0.2.0 --admin-password "pw-missing-agent" \
  > "${SANDBOX}/missing-agent.log" 2>&1 \
  || { cat "${SANDBOX}/missing-agent.log"; fail "Agent 分发下载失败不应阻断主控安装"; }
grep -q '502 install.dist_unavailable' "${SANDBOX}/missing-agent.log" \
  || fail "Agent 分发失败没有说明面板会 502"
[ ! -e "${NEG}/opt/pierwave/agent-dist" ] || fail "Agent 分发失败时不应创建分发目录"
grep -q "Environment=PIERWAVE_AGENT_DIST=" "${NEG}/etc/systemd/system/pierwave-master.service" \
  || fail "Agent 分发失败时 unit 仍应设置 PIERWAVE_AGENT_DIST"
pass "Agent 分发缺失时明确警告并说明 502"

echo "--- xray 缺失：明确提示且不静默 ---"
NEG="$(fresh_prefix missing-xray)"
RUN_XRAY_BIN="${SANDBOX}/no-such-xray" \
  run_installer_at "${NEG}" "${OPENSSL_BIN}" install --version v0.2.0 --admin-password "pw-missing-xray" \
  > "${SANDBOX}/missing-xray.log" 2>&1 \
  || { cat "${SANDBOX}/missing-xray.log"; fail "xray 缺失不应阻断主控安装"; }
grep -q 'xray was not found' "${SANDBOX}/missing-xray.log" || fail "xray 缺失没有明确提示"
grep -q 'with-xray' "${SANDBOX}/missing-xray.log" || fail "xray 缺失没有提示 --with-xray"
grep -q 'geoip.dat' "${SANDBOX}/missing-xray.log" || fail "xray 提示没有说明 geoip 不再需要"
pass "xray 缺失时强提示（不阻断主控，说明 --with-xray 与 geoip）"

echo "--- xray 二进制存在但服务未运行：明确告警，不自动创建/修改 unit ---"
NEG="$(fresh_prefix xray-service-inactive)"
RUN_XRAY_SERVICE_STATE=inactive \
  run_installer_at "${NEG}" "${OPENSSL_BIN}" install --version v0.2.0 --admin-password "pw-xray-inactive" \
  > "${SANDBOX}/xray-inactive.log" 2>&1 \
  || { cat "${SANDBOX}/xray-inactive.log"; fail "xray 服务未运行不应阻断主控安装"; }
grep -q 'xray service is not active' "${SANDBOX}/xray-inactive.log" \
  || fail "xray 服务未运行时没有英文告警"
grep -q 'xray 服务未运行' "${SANDBOX}/xray-inactive.log" \
  || fail "xray 服务未运行时没有中文告警"
grep -q 'systemctl is-active xray' "${SANDBOX}/xray-inactive.log" \
  || fail "xray 服务告警没有给出检测方式"
grep -q 'does not create or modify xray systemd units' "${SANDBOX}/xray-inactive.log" \
  || fail "xray 服务告警没有说明不会修改 systemd unit"
[ ! -e "${NEG}/etc/systemd/system/xray.service" ] || fail "install.sh 不应创建 xray.service"
grep -q 'is-active xray' "${SYSTEMCTL_LOG}" || fail "没有调用 systemctl is-active xray"
pass "xray 服务未运行：中英双语告警、明确不自动改 systemd unit"

echo "--- --with-xray：下载官方格式资产、校验 SHA2-256 并安装 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  WITH_XRAY_PREFIX="$(fresh_prefix with-xray)"
  RUN_XRAY_BIN="${WITH_XRAY_PREFIX}/usr/local/bin/xray" \
  RUN_XRAY_SERVICE_STATE=inactive \
  RUN_XRAY_VERSION="${XRAY_VERSION_FIXTURE}" \
  RUN_XRAY_RELEASE_BASE="file://${XRAY_RELEASE}" \
    run_installer_at "${WITH_XRAY_PREFIX}" "${OPENSSL_BIN}" install --version v0.2.0 \
    --with-xray --admin-password "pw-with-xray" \
    > "${SANDBOX}/with-xray.log" 2>&1 \
    || { cat "${SANDBOX}/with-xray.log"; fail "--with-xray 安装失败"; }
  [ -x "${WITH_XRAY_PREFIX}/usr/local/bin/xray" ] || fail "xray 没安装到 prefix"
  grep -q 'Xray-core' "${SANDBOX}/with-xray.log" || fail "没有报告 Xray 安装"
  grep -q 'xray service is not active' "${SANDBOX}/with-xray.log" \
    || fail "--with-xray 只装二进制后没有提示 xray 服务仍未运行"
  [ ! -e "${WITH_XRAY_PREFIX}/etc/systemd/system/xray.service" ] \
    || fail "--with-xray 不应创建 xray.service"
  pass "--with-xray 下载并校验安装"
else
  echo "  SKIP --with-xray（缺少 python3，无法生成 zip fixture）"
fi

echo "--- health：API 与首页 HTML 都通过才算健康 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  start_health_server "ok" || fail "health fixture 启动失败"
  HEALTH_PREFIX="$(fresh_prefix health-ok)"
  RUN_SKIP_HEALTH=0 \
  RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
  RUN_HEALTH_TRIES=3 \
    run_installer_at "${HEALTH_PREFIX}" "${OPENSSL_BIN}" install --version v0.2.0 \
    --admin-password "pw-health-ok" > "${SANDBOX}/health-ok.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/health-ok.log"; fail "健康检查通过时 install 仍失败"; }
  grep -q 'panel HTML at / respond' "${SANDBOX}/health-ok.log" || fail "没有报告首页健康检查"
  stop_health_server
  pass "健康检查同时验证 /api/v1/health 与 /"

  start_health_server "no-root" || fail "health no-root fixture 启动失败"
  HEALTH_PREFIX="$(fresh_prefix health-no-root)"
  if RUN_SKIP_HEALTH=0 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_HEALTH_TRIES=2 \
       run_installer_at "${HEALTH_PREFIX}" "${OPENSSL_BIN}" install --version v0.2.0 \
       --admin-password "pw-health-no-root" > "${SANDBOX}/health-no-root.log" 2>&1; then
    stop_health_server
    fail "首页缺 root 节点居然健康检查通过"
  fi
  stop_health_server
  grep -q 'id="root"' "${SANDBOX}/health-no-root.log" || fail "首页缺 root 的报错不明确"
  grep -q 'Installation failed' "${SANDBOX}/health-no-root.log" || fail "首页异常时 install 没有失败"
  pass "首页缺 <div id=\"root\"> 时 install 失败并提示"
else
  echo "  SKIP health 用例（缺少 python3）"
fi

echo "--- upgrade：不带 --port 时沿用配置端口（非默认 8787） ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  start_health_server "ok" || fail "端口用例的 health fixture 启动失败"
  PORT_UPG="$(fresh_prefix upgrade-custom-port)"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
    run_installer_at "${PORT_UPG}" "${OPENSSL_BIN}" install --version v0.1.0 \
      --port "${HEALTH_PORT}" --admin-password "pw-port-upgrade" \
      > "${SANDBOX}/port-upgrade-install.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/port-upgrade-install.log"; fail "非默认端口安装失败"; }
  grep -q "PIERWAVE_ADDR=127.0.0.1:${HEALTH_PORT}" "${PORT_UPG}/etc/pierwave/pierwave.env" \
    || { stop_health_server; fail "env 文件没有写入非默认端口/默认回环绑定"; }
  grep -q "PIERWAVE_AGENT_CACHE=${PORT_UPG}/var/lib/pierwave/agent-cache" "${PORT_UPG}/etc/pierwave/pierwave.env" \
    || { stop_health_server; fail "env 文件没有写入 PIERWAVE_AGENT_CACHE"; }
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
    run_installer_at "${PORT_UPG}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
      > "${SANDBOX}/port-upgrade.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/port-upgrade.log"; fail "非默认端口 upgrade 失败（是否仍固定探 8787？）"; }
  [ "$("${PORT_UPG}/usr/local/bin/pierwave-master")" = "newest-binary" ] \
    || { stop_health_server; fail "非默认端口 upgrade 没替换二进制"; }
  grep -q 'Upgrade finished' "${SANDBOX}/port-upgrade.log" \
    || { stop_health_server; cat "${SANDBOX}/port-upgrade.log"; fail "非默认端口 upgrade 没有报告成功"; }
  stop_health_server
  pass "upgrade 不带 --port 时从 env 读取端口并通过健康检查"

  # 健康检查失败的回滚也必须按配置端口判断；API 不通时不能误导重装前端。
  start_health_server "ok" || fail "回滚用例的 health fixture 启动失败"
  PORT_FAIL="$(fresh_prefix upgrade-port-rollback)"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
    run_installer_at "${PORT_FAIL}" "${OPENSSL_BIN}" install --version v0.1.0 \
      --port "${HEALTH_PORT}" --admin-password "pw-port-rollback" \
      > "${SANDBOX}/port-rollback-install.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/port-rollback-install.log"; fail "回滚用例的初始安装失败"; }
  stop_health_server
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     run_installer_at "${PORT_FAIL}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
       > "${SANDBOX}/port-rollback.log" 2>&1; then
    fail "健康检查失败时非默认端口 upgrade 居然成功"
  fi
  [ "$("${PORT_FAIL}/usr/local/bin/pierwave-master")" = "old-binary" ] \
    || fail "回滚后二进制不是旧版本"
  grep -q 'v0.1.0' "${PORT_FAIL}/opt/pierwave/web/dist/index.html" \
    || fail "回滚后前端不是旧版本"
  if grep -q 'Reinstall the web package' "${SANDBOX}/port-rollback.log"; then
    fail "API 不通时回滚提示仍然误导去重装前端"
  fi
  grep -q 'API is not responding' "${SANDBOX}/port-rollback.log" \
    || fail "回滚后没有说明 API 无响应"
  pass "非默认端口 upgrade 健康检查失败会回滚，且提示不再误导重装前端"

  # systemd unit 的 Environment=PIERWAVE_ADDR 也能作为端口来源。
  start_health_server "ok" || fail "unit 端口用例的 health fixture 启动失败"
  PORT_UNIT="$(fresh_prefix port-from-unit)"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
    run_installer_at "${PORT_UNIT}" "${OPENSSL_BIN}" install --version v0.2.0 \
      --port "${HEALTH_PORT}" --admin-password "pw-port-unit" \
      > "${SANDBOX}/port-unit-install.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/port-unit-install.log"; fail "unit 端口用例安装失败"; }
  rm -f "${PORT_UNIT}/etc/pierwave/pierwave.env"
  printf 'Environment=PIERWAVE_ADDR=0.0.0.0:%s\n' "${HEALTH_PORT}" \
    >> "${PORT_UNIT}/etc/systemd/system/pierwave-master.service"
  RUN_SKIP_HEALTH=0 \
    run_installer_at "${PORT_UNIT}" "${OPENSSL_BIN}" status \
      > "${SANDBOX}/port-unit-status.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/port-unit-status.log"; fail "读取 unit Environment 端口失败"; }
  grep -q 'Health endpoint and panel HTML OK' "${SANDBOX}/port-unit-status.log" \
    || { stop_health_server; cat "${SANDBOX}/port-unit-status.log"; fail "unit 端口健康检查未通过"; }
  stop_health_server
  pass "端口也可从 systemd unit 的 Environment= 读取"
else
  echo "  SKIP 非默认端口用例（缺少 python3）"
fi

echo "--- 默认回环绑定：env/unit/缓存就绪，旧主控 /ready 404 回退 /health ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  start_health_server "ok" || fail "默认回环用例的 health fixture 启动失败"
  LOOP="$(fresh_prefix bind-default-loopback)"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
    run_installer_at "${LOOP}" "${OPENSSL_BIN}" install --version v0.2.0 \
      --port "${HEALTH_PORT}" --admin-password "pw-bind-default" \
      > "${SANDBOX}/bind-default.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/bind-default.log"; fail "默认回环绑定安装失败"; }
  grep -q "PIERWAVE_ADDR=127.0.0.1:${HEALTH_PORT}" "${LOOP}/etc/pierwave/pierwave.env" \
    || { stop_health_server; cat "${LOOP}/etc/pierwave/pierwave.env"; fail "默认绑定不是 127.0.0.1"; }
  grep -q "PIERWAVE_AGENT_CACHE=${LOOP}/var/lib/pierwave/agent-cache" "${LOOP}/etc/pierwave/pierwave.env" \
    || { stop_health_server; cat "${LOOP}/etc/pierwave/pierwave.env"; fail "env 没有写入 PIERWAVE_AGENT_CACHE"; }
  [ -d "${LOOP}/var/lib/pierwave/agent-cache" ] \
    || { stop_health_server; fail "agent-cache 目录没有创建"; }
  [ "$(mode_of "${LOOP}/var/lib/pierwave/agent-cache")" = "700" ] \
    || { stop_health_server; fail "agent-cache 目录权限不是 700"; }
  grep -q "ReadWritePaths=${LOOP}/var/lib/pierwave" \
    "${LOOP}/etc/systemd/system/pierwave-master.service" \
    || { stop_health_server; fail "unit 的 ReadWritePaths 不包含数据目录"; }
  grep -q 'API check (health)' "${SANDBOX}/bind-default.log" \
    || { stop_health_server; cat "${SANDBOX}/bind-default.log"; fail "旧主控 /ready 404 时没有回退 /health"; }
  grep -q "Panel URL : http://127.0.0.1:${HEALTH_PORT}" "${SANDBOX}/bind-default.log" \
    || { stop_health_server; cat "${SANDBOX}/bind-default.log"; fail "安装总结没有给出回环地址"; }
  grep -q 'agent_base_url' "${SANDBOX}/bind-default.log" \
    || { stop_health_server; fail "安装总结没有提示配置 HTTPS 反代 / agent_base_url"; }
  grep -q 'HTTPS reverse proxy' "${SANDBOX}/bind-default.log" \
    || { stop_health_server; fail "安装总结没有 HTTPS 反代提示"; }
  grep -q "Login     : admin / password from ${LOOP}/etc/pierwave/pierwave.env" \
    "${SANDBOX}/bind-default.log" \
    || { stop_health_server; fail "安装总结没有说明登录用户名与密码来源"; }
  if grep -q 'SECURITY:' "${SANDBOX}/bind-default.log"; then
    stop_health_server
    fail "默认回环绑定不应打印非回环安全警告"
  fi
  stop_health_server
  pass "默认绑定 127.0.0.1：env/unit/agent-cache 就绪，/ready 404 回退 /health，总结提示 HTTPS 反代"

  echo "--- PIERWAVE_ADDR 环境变量覆盖：安装写入与探测都按该地址 ---"
  start_health_server "ready" || fail "环境变量用例的 health fixture 启动失败"
  AMBIENT="$(fresh_prefix bind-ambient)"
  PIERWAVE_ADDR="127.0.0.1:${HEALTH_PORT}" RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
    run_installer_at "${AMBIENT}" "${OPENSSL_BIN}" install --version v0.2.0 \
      --admin-password "pw-bind-ambient" > "${SANDBOX}/bind-ambient.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/bind-ambient.log"; fail "PIERWAVE_ADDR 环境变量安装失败"; }
  grep -q "PIERWAVE_ADDR=127.0.0.1:${HEALTH_PORT}" "${AMBIENT}/etc/pierwave/pierwave.env" \
    || { stop_health_server; cat "${AMBIENT}/etc/pierwave/pierwave.env"; fail "未采用 PIERWAVE_ADDR 环境变量"; }
  grep -q "Panel URL : http://127.0.0.1:${HEALTH_PORT}" "${SANDBOX}/bind-ambient.log" \
    || { stop_health_server; fail "PIERWAVE_ADDR 环境变量没有用于探测/总结"; }
  stop_health_server
  pass "PIERWAVE_ADDR 环境变量覆盖安装地址与探测地址"
else
  echo "  SKIP 默认回环 / 环境变量用例（缺少 python3）"
fi

echo "--- 就绪探针：/api/v1/ready 200 通过；503 失败且不回退 /health ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  start_health_server "ready" || fail "ready 用例的 health fixture 启动失败"
  READY_PREFIX="$(fresh_prefix bind-ready-ok)"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
    run_installer_at "${READY_PREFIX}" "${OPENSSL_BIN}" install --version v0.2.0 \
      --port "${HEALTH_PORT}" --admin-password "pw-ready-ok" \
      > "${SANDBOX}/ready-ok.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/ready-ok.log"; fail "/api/v1/ready 200 时安装失败"; }
  grep -q 'API check (ready)' "${SANDBOX}/ready-ok.log" \
    || { stop_health_server; cat "${SANDBOX}/ready-ok.log"; fail "没有报告使用 /api/v1/ready"; }
  stop_health_server
  pass "/api/v1/ready 200 时安装通过并按就绪探针报告"

  start_health_server "not-ready" || fail "not-ready 用例的 health fixture 启动失败"
  NOTREADY="$(fresh_prefix bind-ready-not-ready)"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     run_installer_at "${NOTREADY}" "${OPENSSL_BIN}" install --version v0.2.0 \
       --port "${HEALTH_PORT}" --admin-password "pw-not-ready" \
       > "${SANDBOX}/ready-not-ready.log" 2>&1; then
    stop_health_server
    fail "/api/v1/ready 返回 503 时安装居然成功（是否回退 /health 掩盖了未就绪？）"
  fi
  stop_health_server
  grep -q 'HTTP 200 (got 503)' "${SANDBOX}/ready-not-ready.log" \
    || { cat "${SANDBOX}/ready-not-ready.log"; fail "503 失败时没有报告就绪探针状态码"; }
  grep -q 'never for 503' "${SANDBOX}/ready-not-ready.log" \
    || { cat "${SANDBOX}/ready-not-ready.log"; fail "503 失败时没有说明不会回退 /health"; }
  pass "/api/v1/ready 503 时安装失败、不回退 /health，并解释存活但未就绪"
else
  echo "  SKIP /api/v1/ready 用例（缺少 python3）"
fi

echo "--- --bind：通配回环探测、具体 IP 探测自身、IPv6 方括号、非法值拒绝 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  # 0.0.0.0 是显式非回环绑定：打印安全警告，探测地址应回落到 127.0.0.1。
  start_health_server "ready" || fail "通配绑定用例的 health fixture 启动失败"
  ANY="$(fresh_prefix bind-wildcard)"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
    run_installer_at "${ANY}" "${OPENSSL_BIN}" install --version v0.2.0 \
      --bind 0.0.0.0 --port "${HEALTH_PORT}" --admin-password "pw-bind-any" \
      > "${SANDBOX}/bind-any.log" 2>&1 \
    || { stop_health_server; cat "${SANDBOX}/bind-any.log"; fail "--bind 0.0.0.0 安装失败（探测是否没有回落到 127.0.0.1？）"; }
  grep -q "PIERWAVE_ADDR=0.0.0.0:${HEALTH_PORT}" "${ANY}/etc/pierwave/pierwave.env" \
    || { stop_health_server; fail "显式 --bind 0.0.0.0 没有写入 env"; }
  grep -q 'SECURITY: --bind 0.0.0.0' "${SANDBOX}/bind-any.log" \
    || { stop_health_server; fail "显式非回环 --bind 没有醒目安全警告"; }
  grep -q 'API check (ready)' "${SANDBOX}/bind-any.log" \
    || { stop_health_server; fail "0.0.0.0 没有推导探测 127.0.0.1"; }
  grep -q 'NON-LOOPBACK' "${SANDBOX}/bind-any.log" \
    || { stop_health_server; fail "总结没有标注非回环绑定"; }
  stop_health_server
  pass "显式 --bind 0.0.0.0：安全警告，探测回环 127.0.0.1 成功"

  # 具体内网 IP：探测应使用该 IP 自身，而不是固定 127.0.0.1。
  INNER="$(fresh_prefix bind-internal)"
  RUN_SKIP_HEALTH=1 \
    run_installer_at "${INNER}" "${OPENSSL_BIN}" install --version v0.2.0 \
      --bind 10.0.0.5 --port 8787 --admin-password "pw-bind-inner" \
      > "${SANDBOX}/bind-inner-install.log" 2>&1 \
    || { cat "${SANDBOX}/bind-inner-install.log"; fail "--bind 10.0.0.5 安装失败"; }
  grep -q 'PIERWAVE_ADDR=10.0.0.5:8787' "${INNER}/etc/pierwave/pierwave.env" \
    || fail "内网 IP 绑定没有写入 env"
  grep -q 'SECURITY: --bind 10.0.0.5' "${SANDBOX}/bind-inner-install.log" \
    || fail "内网 IP 绑定没有醒目安全警告"
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=1 \
    run_installer_at "${INNER}" "${OPENSSL_BIN}" status \
      > "${SANDBOX}/bind-inner-status.log" 2>&1 || true
  grep -q 'http://10.0.0.5:8787/api/v1/ready' "${SANDBOX}/bind-inner-status.log" \
    || { cat "${SANDBOX}/bind-inner-status.log"; fail "具体 IP 绑定没有探测自身地址"; }
  if grep -q 'http://127.0.0.1:8787/api/v1/ready' "${SANDBOX}/bind-inner-status.log"; then
    fail "具体 IP 绑定的健康探测仍固定 127.0.0.1"
  fi
  pass "显式 --bind 10.0.0.5：安全警告，status 探测 10.0.0.5 自身"

  if start_health_server_on "ready" "::1"; then
    IPV6="$(fresh_prefix bind-ipv6)"
    RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
      run_installer_at "${IPV6}" "${OPENSSL_BIN}" install --version v0.2.0 \
        --bind ::1 --port "${HEALTH_PORT}" --admin-password "pw-bind-v6" \
        > "${SANDBOX}/bind-ipv6.log" 2>&1 \
      || { stop_health_server; cat "${SANDBOX}/bind-ipv6.log"; fail "--bind ::1 安装失败"; }
    grep -q "PIERWAVE_ADDR=\[::1\]:${HEALTH_PORT}" "${IPV6}/etc/pierwave/pierwave.env" \
      || { stop_health_server; cat "${IPV6}/etc/pierwave/pierwave.env"; fail "IPv6 绑定 env 没有加方括号"; }
    if grep -q '\[\[::1\]\]' "${IPV6}/etc/pierwave/pierwave.env" "${SANDBOX}/bind-ipv6.log"; then
      stop_health_server
      fail "IPv6 地址出现重复方括号"
    fi
    grep -q 'API check (ready)' "${SANDBOX}/bind-ipv6.log" \
      || { stop_health_server; cat "${SANDBOX}/bind-ipv6.log"; fail "IPv6 绑定探测 [::1] 未通过"; }
    grep -q "Panel URL : http://\[::1\]:${HEALTH_PORT}" "${SANDBOX}/bind-ipv6.log" \
      || { stop_health_server; fail "IPv6 安装总结 URL 缺少方括号"; }
    RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=3 \
      run_installer_at "${IPV6}" "${OPENSSL_BIN}" status --bind '[::1]' \
        > "${SANDBOX}/bind-ipv6-status.log" 2>&1 \
      || { stop_health_server; cat "${SANDBOX}/bind-ipv6-status.log"; fail "[::1] 形式 status 失败"; }
    grep -q "Bind    : \[::1\]:${HEALTH_PORT}" "${SANDBOX}/bind-ipv6-status.log" \
      || { stop_health_server; cat "${SANDBOX}/bind-ipv6-status.log"; fail "status 没有规范化显示 IPv6 地址"; }
    grep -q 'Health endpoint and panel HTML OK' "${SANDBOX}/bind-ipv6-status.log" \
      || { stop_health_server; fail "[::1] status 健康检查未通过"; }
    stop_health_server
    pass "IPv6 回环 --bind ::1 / [::1]：env 方括号、探测 [::1] 成功、无重复方括号"
  else
    echo "  SKIP IPv6 --bind 用例（本机无法绑定 ::1）"
  fi

  BADBIND="$(fresh_prefix bind-invalid)"
  if RUN_SKIP_HEALTH=1 \
     run_installer_at "${BADBIND}" "${OPENSSL_BIN}" install --version v0.2.0 \
       --bind example.com --admin-password "pw-bind-bad" \
       > "${SANDBOX}/bind-invalid.log" 2>&1; then
    fail "非法 --bind example.com 居然安装成功"
  fi
  grep -q "Invalid --bind 'example.com'" "${SANDBOX}/bind-invalid.log" \
    || { cat "${SANDBOX}/bind-invalid.log"; fail "非法 --bind 没有明确报错"; }
  [ ! -e "${BADBIND}/etc/pierwave/pierwave.env" ] || fail "非法 --bind 仍写入了 env"
  [ ! -e "${BADBIND}/usr/local/bin/pierwave-master" ] || fail "非法 --bind 仍安装了二进制"
  if RUN_SKIP_HEALTH=1 \
     run_installer_at "${BADBIND}" "${OPENSSL_BIN}" install --version v0.2.0 \
       --bind 999.1.1.1 --admin-password "pw-bind-bad" \
       > "${SANDBOX}/bind-invalid-v4.log" 2>&1; then
    fail "非法 IPv4 --bind 999.1.1.1 居然安装成功"
  fi
  grep -q "Invalid --bind '999.1.1.1'" "${SANDBOX}/bind-invalid-v4.log" \
    || fail "非法 IPv4 --bind 没有明确报错"
  pass "非法 --bind（主机名 / 越界 IPv4）在改动前被拒绝"
else
  echo "  SKIP --bind 地址用例（缺少 python3 / 网络失败）"
fi

echo "--- 已有安装 env 升级：补齐 PIERWAVE_AGENT_CACHE，显式 --bind 生效且保留密码 ---"
EXIST_BIND="$(fresh_prefix bind-existing-env)"
RUN_SKIP_HEALTH=1 \
  run_installer_at "${EXIST_BIND}" "${OPENSSL_BIN}" install --version v0.2.0 \
    --bind 0.0.0.0 --port 18787 --admin-password "keep-this-password" \
    >/dev/null 2>&1 \
  || fail "env 升级用例的初始安装失败"
# 模拟旧安装器：env 里没有 PIERWAVE_AGENT_CACHE，地址是旧的 0.0.0.0。
grep -v '^PIERWAVE_AGENT_CACHE=' "${EXIST_BIND}/etc/pierwave/pierwave.env" \
  > "${SANDBOX}/bind-existing.env.tmp"
mv -f "${SANDBOX}/bind-existing.env.tmp" "${EXIST_BIND}/etc/pierwave/pierwave.env"
chmod 0600 "${EXIST_BIND}/etc/pierwave/pierwave.env"
RUN_SKIP_HEALTH=1 \
  run_installer_at "${EXIST_BIND}" "${OPENSSL_BIN}" install --version v0.2.0 \
    --bind 127.0.0.1 --port 18787 \
    > "${SANDBOX}/bind-existing.log" 2>&1 \
  || { cat "${SANDBOX}/bind-existing.log"; fail "已有安装 env 升级失败"; }
grep -q 'PIERWAVE_ADDR=127.0.0.1:18787' "${EXIST_BIND}/etc/pierwave/pierwave.env" \
  || { cat "${EXIST_BIND}/etc/pierwave/pierwave.env"; fail "已有安装显式 --bind 没有写入 env"; }
grep -q "PIERWAVE_AGENT_CACHE=${EXIST_BIND}/var/lib/pierwave/agent-cache" \
  "${EXIST_BIND}/etc/pierwave/pierwave.env" \
  || { cat "${EXIST_BIND}/etc/pierwave/pierwave.env"; fail "已有安装没有补齐 PIERWAVE_AGENT_CACHE"; }
grep -q 'PIERWAVE_ADMIN_PASSWORD=keep-this-password' "${EXIST_BIND}/etc/pierwave/pierwave.env" \
  || fail "更新 env 时覆盖了已有管理员密码"
[ "$(mode_of "${EXIST_BIND}/etc/pierwave/pierwave.env")" = "600" ] \
  || fail "更新后的 env 权限不是 600"
grep -q 'Updated ' "${SANDBOX}/bind-existing.log" \
  || { cat "${SANDBOX}/bind-existing.log"; fail "没有报告 env 已更新"; }
pass "已有安装 env 自动补 PIERWAVE_AGENT_CACHE，显式 --bind 生效并保留密码/0600"

echo "--- 已有安装 upgrade：同样补齐 PIERWAVE_AGENT_CACHE，但不改绑定地址 ---"
grep -v '^PIERWAVE_AGENT_CACHE=' "${EXIST_BIND}/etc/pierwave/pierwave.env" \
  > "${SANDBOX}/bind-existing-upgrade.env.tmp"
mv -f "${SANDBOX}/bind-existing-upgrade.env.tmp" "${EXIST_BIND}/etc/pierwave/pierwave.env"
chmod 0600 "${EXIST_BIND}/etc/pierwave/pierwave.env"
RUN_SKIP_HEALTH=1 \
  run_installer_at "${EXIST_BIND}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
    --bind 10.0.0.5 \
    > "${SANDBOX}/bind-existing-upgrade.log" 2>&1 \
  || { cat "${SANDBOX}/bind-existing-upgrade.log"; fail "已有安装 upgrade 失败"; }
grep -q "PIERWAVE_AGENT_CACHE=${EXIST_BIND}/var/lib/pierwave/agent-cache" \
  "${EXIST_BIND}/etc/pierwave/pierwave.env" \
  || { cat "${EXIST_BIND}/etc/pierwave/pierwave.env"; fail "upgrade 没有补齐 PIERWAVE_AGENT_CACHE"; }
grep -q 'PIERWAVE_ADDR=127.0.0.1:18787' "${EXIST_BIND}/etc/pierwave/pierwave.env" \
  || { cat "${EXIST_BIND}/etc/pierwave/pierwave.env"; fail "upgrade 意外改写了绑定地址"; }
grep -q 'PIERWAVE_ADMIN_PASSWORD=keep-this-password' "${EXIST_BIND}/etc/pierwave/pierwave.env" \
  || fail "upgrade 更新 env 时覆盖了已有管理员密码"
[ "$(mode_of "${EXIST_BIND}/etc/pierwave/pierwave.env")" = "600" ] \
  || fail "upgrade 更新后的 env 权限不是 600"
pass "已有安装 upgrade 补齐 PIERWAVE_AGENT_CACHE，不改绑定地址并保留密码/0600"

echo "--- fail closed：缺少 .sig 时必须拒绝安装 ---"
NEG="$(fresh_prefix missing-signature)"
if run_installer_at "${NEG}" "${OPENSSL_BIN}" install --version v0.4.0 > "${SANDBOX}/missing-signature.log" 2>&1; then
  fail "缺签名居然安装成功"
fi
[ ! -e "${NEG}/usr/local/bin/pierwave-master" ] || fail "缺签名仍然写入了二进制"
[ ! -e "${NEG}/etc/pierwave/pierwave.env" ] || fail "缺签名仍然写了配置文件"
grep -qi 'Signature file' "${SANDBOX}/missing-signature.log" || fail "缺签名报错不明确"
grep -qi '拒绝安装' "${SANDBOX}/missing-signature.log" || fail "缺签名错误文案没有中文"
pass "缺 .sig 时退出且不安装"

echo "--- fail closed：缺少签名清单时必须拒绝安装 ---"
NEG="$(fresh_prefix missing-manifest)"
if run_installer_at "${NEG}" "${OPENSSL_BIN}" install --version v0.5.0 > "${SANDBOX}/missing-manifest.log" 2>&1; then
  fail "缺清单居然安装成功"
fi
[ ! -e "${NEG}/usr/local/bin/pierwave-master" ] || fail "缺清单仍然写入了二进制"
grep -qi 'Signed checksum manifest' "${SANDBOX}/missing-manifest.log" || fail "缺清单报错不明确"
pass "缺清单时退出且不安装"

echo "--- fail closed：签名被篡改时必须拒绝安装 ---"
NEG="$(fresh_prefix tampered-signature)"
if run_installer_at "${NEG}" "${OPENSSL_BIN}" install --version v0.6.0 > "${SANDBOX}/tampered-signature.log" 2>&1; then
  fail "篡改清单后居然验签通过"
fi
[ ! -e "${NEG}/usr/local/bin/pierwave-master" ] || fail "验签失败仍然写入了二进制"
grep -qi 'Signature verification failed' "${SANDBOX}/tampered-signature.log" || fail "验签失败报错不明确"
pass "签名不匹配时退出且不安装"

echo "--- fail closed：没有 OpenSSL 3 时必须拒绝安装 ---"
FAKE_OPENSSL="${SANDBOX}/openssl-without-3"
cat > "${FAKE_OPENSSL}" <<'FAKE'
#!/bin/sh
echo "LibreSSL 3.3.6"
FAKE
chmod +x "${FAKE_OPENSSL}"
NEG="$(fresh_prefix no-openssl3)"
if run_installer_at "${NEG}" "${FAKE_OPENSSL}" install --version v0.1.0 > "${SANDBOX}/no-openssl3.log" 2>&1; then
  fail "没有 OpenSSL 3 居然安装成功"
fi
[ ! -e "${NEG}/usr/local/bin/pierwave-master" ] || fail "没有验签工具仍然写入了二进制"
grep -q 'OpenSSL 3' "${SANDBOX}/no-openssl3.log" || fail "OpenSSL 版本错误不明确"
pass "OpenSSL 3 不可用时退出且不安装"

echo "--- fail closed：找不到验签工具时必须拒绝安装 ---"
NEG="$(fresh_prefix missing-openssl)"
if run_installer_at "${NEG}" "${SANDBOX}/does-not-exist-openssl" install --version v0.1.0 > "${SANDBOX}/missing-openssl.log" 2>&1; then
  fail "找不到 openssl 居然安装成功"
fi
[ ! -e "${NEG}/usr/local/bin/pierwave-master" ] || fail "找不到 openssl 仍然写入了二进制"
grep -qi 'not found' "${SANDBOX}/missing-openssl.log" || fail "找不到 openssl 的报错不明确"
pass "验签工具缺失时退出且不安装"

echo "--- install 幂等：重跑不覆盖已有密码 ---"
RESTARTS_BEFORE="$(grep -c '^restart pierwave-master$' "${SYSTEMCTL_LOG}" || true)"
IDEM_CURRENT_BEFORE="$(readlink "${PREFIX}/opt/pierwave/current")"
IDEM_RELEASES_BEFORE="$(ls "${PREFIX}/opt/pierwave/releases" | LC_ALL=C sort)"
run_installer install --admin-password "another-password" >/dev/null 2>&1 || fail "重复 install 失败"
RESTARTS_AFTER="$(grep -c '^restart pierwave-master$' "${SYSTEMCTL_LOG}" || true)"
[ "${RESTARTS_AFTER}" -gt "${RESTARTS_BEFORE}" ] \
  || fail "已有安装上重跑 install 没有重启已在运行的主控服务"
grep -q 'test-password-123' "${PREFIX}/etc/pierwave/pierwave.env" \
  || fail "重复 install 覆盖了已有密码"
[ "$(readlink "${PREFIX}/opt/pierwave/current")" = "${IDEM_CURRENT_BEFORE}" ] \
  || fail "重复 install 同版本改变了 current 目标"
[ "$(ls "${PREFIX}/opt/pierwave/releases" | LC_ALL=C sort)" = "${IDEM_RELEASES_BEFORE}" ] \
  || fail "重复 install 同版本产生了额外的版本目录"
pass "重复 install 保留原密码，current 与版本目录不变（幂等）"

echo "--- status：报告版本与路径 ---"
OUT="$(run_installer status 2>&1)" || fail "status 退出码非 0"
printf '%s' "${OUT}" | grep -q "0.2.0" || fail "status 没报出版本：${OUT}"
printf '%s' "${OUT}" | grep -q "${PREFIX}/usr/local/bin/pierwave-master" || fail "status 没报出路径"
printf '%s' "${OUT}" | grep -q "${PREFIX}/opt/pierwave/web/dist" || fail "status 没报出 web 路径"
printf '%s' "${OUT}" | grep -q "${PREFIX}/opt/pierwave/releases" || fail "status 没报出 releases 路径"
printf '%s' "${OUT}" | grep -q 'Current .* -> .*releases/v0.2.0' || fail "status 没报出 current 链接目标"
pass "status 输出包含版本、版本目录与 current 链接目标"

echo "--- upgrade 成功：同时更新二进制、前端与 unit ---"
UPG="$(fresh_prefix upgrade-ok)"
run_installer_at "${UPG}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-upgrade-ok" \
  >/dev/null 2>&1 || fail "升级用例的初始安装失败"
run_installer_at "${UPG}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
  > "${SANDBOX}/upgrade-ok.log" 2>&1 || { cat "${SANDBOX}/upgrade-ok.log"; fail "upgrade 成功路径失败"; }
[ "$("${UPG}/usr/local/bin/pierwave-master")" = "newest-binary" ] || fail "upgrade 没替换二进制"
[ -L "${UPG}/usr/local/bin/pierwave-master" ] || fail "upgrade 后 BIN_PATH 不是符号链接"
[ "$(readlink "${UPG}/opt/pierwave/current")" = "${UPG}/opt/pierwave/releases/v0.3.0" ] \
  || fail "upgrade 后 current 没有指向新版本目录"
[ "$(readlink "${UPG}/usr/local/bin/pierwave-master")" = "${UPG}/opt/pierwave/current/pierwave-master" ] \
  || fail "upgrade 后 BIN_PATH 没有指向 current/pierwave-master"
[ -x "${UPG}/opt/pierwave/releases/v0.1.0/pierwave-master" ] \
  || fail "upgrade 删除了旧版本目录（回滚仍需要它）"
[ "$("${UPG}/opt/pierwave/releases/v0.1.0/pierwave-master")" = "old-binary" ] \
  || fail "旧版本目录里的二进制被改写"
UPG_EXEC="$(sed -n 's/^ExecStart=//p' "${UPG}/etc/systemd/system/pierwave-master.service" | head -1)"
[ "$("${UPG_EXEC}")" = "newest-binary" ] || fail "upgrade 后 unit ExecStart 执行的不是新版本"
grep -q 'v0.3.0' "${UPG}/opt/pierwave/web/dist/index.html" || fail "upgrade 没替换前端"
if grep -q 'PIERWAVE_WEB_DIR' "${UPG}/etc/systemd/system/pierwave-master.service"; then
  fail "upgrade 后 unit 仍写 PIERWAVE_WEB_DIR（新模板应移除，默认使用内嵌前端）"
fi
grep -q 'PIERWAVE_AGENT_DIST=' "${UPG}/etc/systemd/system/pierwave-master.service" || fail "upgrade 后 unit 缺 AGENT_DIST"
pass "upgrade 成功：新增版本目录并把 current 原子切到新版本（旧版本目录保留）"

echo "--- upgrade：旧模板带 PIERWAVE_WEB_DIR 时重写 unit 并保留磁盘前端（回滚用） ---"
LEGACY_UNIT="$(fresh_prefix upgrade-legacy-unit-env)"
run_installer_at "${LEGACY_UNIT}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-legacy-unit" \
  >/dev/null 2>&1 || fail "旧模板 unit 用例的初始安装失败"
LEGACY_UNIT_FILE="${LEGACY_UNIT}/etc/systemd/system/pierwave-master.service"
# 还原旧安装脚本写出的模板：在 EnvironmentFile 后插入 PIERWAVE_WEB_DIR。
awk -v web="Environment=PIERWAVE_WEB_DIR=${LEGACY_UNIT}/opt/pierwave/web/dist" '
  { print }
  /^EnvironmentFile=/ { print web }
' "${LEGACY_UNIT_FILE}" > "${LEGACY_UNIT_FILE}.legacy"
mv "${LEGACY_UNIT_FILE}.legacy" "${LEGACY_UNIT_FILE}"
grep -q 'PIERWAVE_WEB_DIR=' "${LEGACY_UNIT_FILE}" || fail "旧模板 fixture 缺 PIERWAVE_WEB_DIR"
run_installer_at "${LEGACY_UNIT}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
  > "${SANDBOX}/upgrade-legacy-unit.log" 2>&1 \
  || { cat "${SANDBOX}/upgrade-legacy-unit.log"; fail "旧模板 unit 升级失败"; }
if grep -q 'PIERWAVE_WEB_DIR' "${LEGACY_UNIT_FILE}"; then
  cat "${LEGACY_UNIT_FILE}"
  fail "升级旧模板 unit 后仍写 PIERWAVE_WEB_DIR"
fi
grep -q "WorkingDirectory=${LEGACY_UNIT}/opt/pierwave" "${LEGACY_UNIT_FILE}" \
  || fail "刷新后的 unit 丢了 WorkingDirectory"
grep -q 'Environment=PIERWAVE_AGENT_DIST=' "${LEGACY_UNIT_FILE}" \
  || fail "刷新后的 unit 丢了 PIERWAVE_AGENT_DIST"
grep -q 'Refreshed the legacy systemd unit' "${SANDBOX}/upgrade-legacy-unit.log" \
  || fail "刷新旧模板 unit 没有可识别的日志"
[ -f "${LEGACY_UNIT}/opt/pierwave/web/dist/index.html" ] \
  || fail "刷新 unit 后删掉了磁盘前端（旧二进制回滚会空白）"
grep -q 'v0.3.0' "${LEGACY_UNIT}/opt/pierwave/web/dist/index.html" \
  || fail "刷新 unit 后前端没有升级"
[ "$("${LEGACY_UNIT}/opt/pierwave/releases/v0.1.0/pierwave-master")" = "old-binary" ] \
  || fail "旧版本目录里的二进制被改写"
WEB_LEGACY_WORKDIR="$(sed -n 's/^WorkingDirectory=//p' "${LEGACY_UNIT_FILE}" | head -1)"
[ -f "${WEB_LEGACY_WORKDIR}/web/dist/index.html" ] \
  || fail "回滚旧二进制后按 WorkingDirectory 找不到 web/dist"
pass "旧模板 unit 升级时移除 PIERWAVE_WEB_DIR；磁盘前端与旧二进制仍在，回滚可用"

echo "--- upgrade：自定义 systemd unit 不覆盖，但二进制与前端照常升级 ---"
CUSTOM_UNIT="$(fresh_prefix upgrade-custom-unit)"
run_installer_at "${CUSTOM_UNIT}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-custom-unit" \
  >/dev/null 2>&1 || fail "自定义 unit 用例的初始安装失败"
CUSTOM_UNIT_FILE="${CUSTOM_UNIT}/etc/systemd/system/pierwave-master.service"
awk '
  { print }
  /^Environment=PIERWAVE_AGENT_DIST=/ { print "Environment=MY_CUSTOM_SETTING=keep-me" }
' "${CUSTOM_UNIT_FILE}" > "${CUSTOM_UNIT_FILE}.custom"
mv "${CUSTOM_UNIT_FILE}.custom" "${CUSTOM_UNIT_FILE}"
CUSTOM_UNIT_HASH="$(sha256_file "${CUSTOM_UNIT_FILE}")"
run_installer_at "${CUSTOM_UNIT}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
  > "${SANDBOX}/upgrade-custom-unit.log" 2>&1 \
  || { cat "${SANDBOX}/upgrade-custom-unit.log"; fail "自定义 unit 升级失败"; }
[ "$(sha256_file "${CUSTOM_UNIT_FILE}")" = "${CUSTOM_UNIT_HASH}" ] \
  || fail "升级覆盖了自定义 systemd unit"
grep -q 'MY_CUSTOM_SETTING=keep-me' "${CUSTOM_UNIT_FILE}" \
  || fail "自定义 unit 内容丢失"
grep -q 'has local changes; keeping it' "${SANDBOX}/upgrade-custom-unit.log" \
  || fail "保留自定义 unit 时没有告警"
[ "$("${CUSTOM_UNIT}/usr/local/bin/pierwave-master")" = "newest-binary" ] \
  || fail "保留自定义 unit 时没有升级二进制"
grep -q 'v0.3.0' "${CUSTOM_UNIT}/opt/pierwave/web/dist/index.html" \
  || fail "保留自定义 unit 时没有升级前端"
pass "自定义 systemd unit 保留原样并告警；新二进制与新前端仍已安装"

echo "--- upgrade：缺签名时拒绝替换现有二进制 ---"
if run_installer upgrade --version v0.4.0 > "${SANDBOX}/upgrade-unsigned.log" 2>&1; then
  fail "缺签名的升级居然成功"
fi
[ "$("${PREFIX}/usr/local/bin/pierwave-master")" = "new-binary" ] || fail "验签失败后现有二进制被替换"
grep -qi 'Signature file' "${SANDBOX}/upgrade-unsigned.log" || fail "升级缺签名报错不明确"
pass "升级缺签名时保留旧二进制"

echo "--- upgrade：拒绝降级 ---"
if run_installer upgrade --version v0.1.0 > "${SANDBOX}/downgrade.log" 2>&1; then
  fail "降级居然成功了"
fi
grep -qi 'not newer\|downgrade\|必须比当前' "${SANDBOX}/downgrade.log" || fail "降级报错文案不明确"
pass "降级被拒绝"

echo "--- 版本字符串校验：路径穿越 / 特殊字符在改动前拒绝 ---"
VERSION_SAFE_TARGET="$(readlink "${PREFIX}/opt/pierwave/current")"
VERSION_SAFE_RELEASES="$(ls "${PREFIX}/opt/pierwave/releases" | LC_ALL=C sort)"
VERSION_BAD_LIST=("../escape" "v1.0.0/../../x" "v1..0" ".hidden" "-oops" "v1.0.0;id" 'v1.0.0$(id)' "v1 0" 'v1\0' "v/1")
VERSION_FRESH="$(fresh_prefix version-validation-fresh)"
for VERSION_BAD in "${VERSION_BAD_LIST[@]}"; do
  if run_installer upgrade --version "${VERSION_BAD}" > "${SANDBOX}/version-bad-upgrade.log" 2>&1; then
    fail "非法版本 '${VERSION_BAD}' 居然通过 upgrade 校验"
  fi
  grep -q 'Invalid release version' "${SANDBOX}/version-bad-upgrade.log" \
    || { cat "${SANDBOX}/version-bad-upgrade.log"; fail "非法版本 '${VERSION_BAD}' 的报错不明确"; }
  [ "$(readlink "${PREFIX}/opt/pierwave/current")" = "${VERSION_SAFE_TARGET}" ] \
    || fail "非法版本 '${VERSION_BAD}' 改变了 current 链接"
  [ "$(ls "${PREFIX}/opt/pierwave/releases" | LC_ALL=C sort)" = "${VERSION_SAFE_RELEASES}" ] \
    || fail "非法版本 '${VERSION_BAD}' 创建了版本目录"
  [ "$("${PREFIX}/usr/local/bin/pierwave-master")" = "new-binary" ] \
    || fail "非法版本 '${VERSION_BAD}' 改动了已安装二进制"
  if [ -e "${PREFIX}/opt/pierwave/escape" ] || [ -e "${SANDBOX}/escape" ]; then
    fail "非法版本 '${VERSION_BAD}' 写出了前缀之外/逃逸路径"
  fi
  if run_installer_at "${VERSION_FRESH}" "${OPENSSL_BIN}" install --version "${VERSION_BAD}" \
       --admin-password "pw-version-bad" > "${SANDBOX}/version-bad-install.log" 2>&1; then
    fail "非法版本 '${VERSION_BAD}' 居然通过 install 校验"
  fi
  grep -q 'Invalid release version' "${SANDBOX}/version-bad-install.log" \
    || { cat "${SANDBOX}/version-bad-install.log"; fail "非法版本 '${VERSION_BAD}' 的 install 报错不明确"; }
  [ ! -e "${VERSION_FRESH}/usr/local/bin/pierwave-master" ] \
    || fail "非法版本 '${VERSION_BAD}' 仍写入了 BIN_PATH"
  [ ! -e "${VERSION_FRESH}/opt/pierwave/current" ] \
    || fail "非法版本 '${VERSION_BAD}' 仍创建了 current"
  [ ! -e "${VERSION_FRESH}/opt/pierwave/releases" ] \
    || fail "非法版本 '${VERSION_BAD}' 仍创建了 releases"
done
pass "版本字符串含 /、..、前导 . / -、空白或 shell 元字符时在下载/改动前拒绝"

echo "--- upgrade：健康检查失败要回滚二进制、前端与 unit ---"
# 关掉 SKIP_HEALTH 并指向一个必然连不上的端口 → report_runtime 失败 → 回滚
ROLLBACK_CURRENT_BEFORE="$(readlink "${PREFIX}/opt/pierwave/current")"
ROLLBACK_OLD_RELEASE="${PREFIX}/opt/pierwave/releases/v0.2.0/pierwave-master"
ROLLBACK_OLD_HASH="$(sha256_file "${ROLLBACK_OLD_RELEASE}")"
PATH="${STUB_BIN}:${PATH}" \
PIERWAVE_PREFIX="${PREFIX}" PIERWAVE_TEST_MODE=1 \
PIERWAVE_SYSTEMCTL="${STUB_BIN}/systemctl" \
PIERWAVE_RELEASE_BASE="file://${RELEASE}" PIERWAVE_LATEST_VERSION="v0.2.0" \
PIERWAVE_AGENT_RELEASE_BASE="file://${AGENT_RELEASE}" PIERWAVE_AGENT_LATEST_VERSION="${AGENT_VERSION}" \
PIERWAVE_AGENT_TARGETS="x86_64-unknown-linux-musl aarch64-unknown-linux-musl" \
PIERWAVE_XRAY_BIN="${STUB_BIN}/xray" \
PIERWAVE_TEST_RELEASE_PUBKEY="${TEST_RELEASE_PUBKEY}" PIERWAVE_TEST_OPENSSL="${OPENSSL_BIN}" \
PIERWAVE_HEALTH_URL="http://127.0.0.1:9/api/v1/health" \
PIERWAVE_HEALTH_TRIES=2 \
bash "${INSTALL_SH}" upgrade --version v0.3.0 > "${SANDBOX}/upgrade.log" 2>&1 || true
grep -qi 'rolling back\|Rolled back' "${SANDBOX}/upgrade.log" || fail "回滚没有被触发：$(tail -5 "${SANDBOX}/upgrade.log")"
[ "$("${PREFIX}/usr/local/bin/pierwave-master")" = "new-binary" ] || fail "回滚后二进制不是旧版本"
[ "$(readlink "${PREFIX}/opt/pierwave/current")" = "${ROLLBACK_CURRENT_BEFORE}" ] \
  || fail "回滚后 current 没有切回旧版本目录"
[ -L "${PREFIX}/usr/local/bin/pierwave-master" ] || fail "回滚后 BIN_PATH 不再是指向 current 的符号链接"
[ "$(readlink "${PREFIX}/usr/local/bin/pierwave-master")" = "${PREFIX}/opt/pierwave/current/pierwave-master" ] \
  || fail "回滚后 BIN_PATH 没有恢复为旧链接"
[ "$(sha256_file "${ROLLBACK_OLD_RELEASE}")" = "${ROLLBACK_OLD_HASH}" ] \
  || fail "回滚覆盖了旧版本目录里的二进制"
grep -q 'v0.2.0' "${PREFIX}/opt/pierwave/web/dist/index.html" || fail "回滚后前端不是旧版本"
pass "健康检查失败触发回滚：current 切回旧版本目录、BIN 链接恢复、旧版本二进制未被覆盖"

echo "--- 首次迁移：旧普通文件 BIN_PATH 备份进 releases/legacy-<version> 并生成 current 链接 ---"
LEGACY_UPG="$(fresh_prefix upgrade-legacy-migration)"
mkdir -p "${LEGACY_UPG}/usr/local/bin"
cat > "${LEGACY_UPG}/usr/local/bin/pierwave-master" <<'LEGACY_BIN'
#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.1.0"; exit 0; fi
echo "old-binary"
LEGACY_BIN
chmod 0755 "${LEGACY_UPG}/usr/local/bin/pierwave-master"
LEGACY_BIN_HASH="$(sha256_file "${LEGACY_UPG}/usr/local/bin/pierwave-master")"
run_installer_at "${LEGACY_UPG}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
  > "${SANDBOX}/upgrade-legacy-migration.log" 2>&1 \
  || { cat "${SANDBOX}/upgrade-legacy-migration.log"; fail "旧普通文件安装首次 upgrade 失败"; }
grep -q 'Migrated legacy plain binary' "${SANDBOX}/upgrade-legacy-migration.log" \
  || fail "首次迁移没有报告旧二进制迁移"
[ -L "${LEGACY_UPG}/opt/pierwave/current" ] || fail "首次迁移后没有生成 current 链接"
[ "$(readlink "${LEGACY_UPG}/opt/pierwave/current")" = "${LEGACY_UPG}/opt/pierwave/releases/v0.3.0" ] \
  || fail "首次迁移后 current 没有指向新版本目录"
[ -L "${LEGACY_UPG}/usr/local/bin/pierwave-master" ] || fail "首次迁移后 BIN_PATH 仍是普通文件"
[ "$(readlink "${LEGACY_UPG}/usr/local/bin/pierwave-master")" = "${LEGACY_UPG}/opt/pierwave/current/pierwave-master" ] \
  || fail "首次迁移后 BIN_PATH 没有指向 current/pierwave-master"
[ "$("${LEGACY_UPG}/usr/local/bin/pierwave-master")" = "newest-binary" ] || fail "首次迁移后不是新版本"
[ -x "${LEGACY_UPG}/opt/pierwave/releases/legacy-0.1.0/pierwave-master" ] \
  || fail "旧普通文件没有纳入 releases/legacy-<version>"
[ "$("${LEGACY_UPG}/opt/pierwave/releases/legacy-0.1.0/pierwave-master")" = "old-binary" ] \
  || fail "legacy 版本目录里的不是旧二进制"
[ "$(sha256_file "${LEGACY_UPG}/opt/pierwave/releases/legacy-0.1.0/pierwave-master")" = "${LEGACY_BIN_HASH}" ] \
  || fail "legacy 版本目录里的旧二进制内容被改写"
[ "$(mode_of "${LEGACY_UPG}/opt/pierwave/releases/legacy-0.1.0/pierwave-master")" = "755" ] \
  || fail "legacy 版本目录二进制权限不是 0755"
LEGACY_STATUS="$(run_installer_at "${LEGACY_UPG}" "${OPENSSL_BIN}" status 2>&1 || true)"
printf '%s' "${LEGACY_STATUS}" | grep -q 'Version : 0.3.0' \
  || fail "迁移后 status 没有走 current 链接报出版本：${LEGACY_STATUS}"
pass "首次迁移：旧普通文件进入 releases/legacy-0.1.0，current 与 BIN 符号链接可用"

echo "--- 首次迁移失败回滚：恢复普通文件 BIN_PATH 并移除 current（旧 current 不存在） ---"
LEGACY_FAIL="$(fresh_prefix upgrade-legacy-rollback)"
mkdir -p "${LEGACY_FAIL}/usr/local/bin"
cat > "${LEGACY_FAIL}/usr/local/bin/pierwave-master" <<'LEGACY_FAIL_BIN'
#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.1.0"; exit 0; fi
echo "old-binary"
LEGACY_FAIL_BIN
chmod 0755 "${LEGACY_FAIL}/usr/local/bin/pierwave-master"
LEGACY_FAIL_HASH="$(sha256_file "${LEGACY_FAIL}/usr/local/bin/pierwave-master")"
if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
   RUN_HEALTH_URL="http://127.0.0.1:9/api/v1/health" \
     run_installer_at "${LEGACY_FAIL}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
     > "${SANDBOX}/upgrade-legacy-rollback.log" 2>&1; then
  cat "${SANDBOX}/upgrade-legacy-rollback.log"
  fail "首次迁移升级的健康检查失败却成功退出"
fi
grep -q 'rolling back' "${SANDBOX}/upgrade-legacy-rollback.log" \
  || { cat "${SANDBOX}/upgrade-legacy-rollback.log"; fail "首次迁移升级失败没有触发回滚"; }
[ -f "${LEGACY_FAIL}/usr/local/bin/pierwave-master" ] || fail "回滚后旧普通文件二进制不存在"
[ ! -L "${LEGACY_FAIL}/usr/local/bin/pierwave-master" ] || fail "回滚后 BIN_PATH 仍为符号链接，应恢复普通文件"
[ "$(sha256_file "${LEGACY_FAIL}/usr/local/bin/pierwave-master")" = "${LEGACY_FAIL_HASH}" ] \
  || fail "回滚后的普通文件不是旧二进制"
[ "$("${LEGACY_FAIL}/usr/local/bin/pierwave-master")" = "old-binary" ] \
  || fail "回滚后旧二进制无法运行"
if [ -e "${LEGACY_FAIL}/opt/pierwave/current" ] || [ -L "${LEGACY_FAIL}/opt/pierwave/current" ]; then
  fail "首次迁移回滚后应移除原本不存在的 current 链接"
fi
LEGACY_FAIL_STATUS="$(run_installer_at "${LEGACY_FAIL}" "${OPENSSL_BIN}" status 2>&1 || true)"
printf '%s' "${LEGACY_FAIL_STATUS}" | grep -q 'Version : 0.1.0' \
  || fail "首次迁移回滚后 status 没有报出旧版本：${LEGACY_FAIL_STATUS}"
pass "首次迁移失败回滚恢复普通文件 BIN_PATH 与旧版本，current 不残留"

echo "--- upgrade 成功：升级前数据库备份、版本元数据、权限与保留策略 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  BAK="$(fresh_prefix upgrade-db-backup)"
  run_installer_at "${BAK}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-db-backup" \
    >/dev/null 2>&1 || fail "数据库备份用例的初始安装失败"
  make_upgrade_db "${BAK}/var/lib/pierwave/pierwave.db" "pre-upgrade-data"
  mkdir -p "${BAK}/opt/pierwave/backups"
  mkdir -p "${BAK}/opt/pierwave/backups/upgrade-20200101-000000" \
    "${BAK}/opt/pierwave/backups/upgrade-20200102-000000" \
    "${BAK}/opt/pierwave/backups/upgrade-20200103-000000"
  echo keep > "${BAK}/opt/pierwave/backups/keep-me.txt"
  RUN_UPGRADE_BACKUP_KEEP=2 \
    run_installer_at "${BAK}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
    > "${SANDBOX}/upgrade-db-backup.log" 2>&1 \
    || { cat "${SANDBOX}/upgrade-db-backup.log"; fail "带数据库的 upgrade 成功路径失败"; }
  [ "$("${BAK}/usr/local/bin/pierwave-master")" = "newest-binary" ] \
    || fail "带数据库的 upgrade 没替换二进制"
  grep -q 'Database backup: ' "${SANDBOX}/upgrade-db-backup.log" \
    || fail "upgrade 没有报告数据库备份路径"
  grep -q 'Upgrade backups kept' "${SANDBOX}/upgrade-db-backup.log" \
    || fail "upgrade 成功后没有执行备份保留策略"
  grep -q 'Pre-upgrade database snapshot kept' "${SANDBOX}/upgrade-db-backup.log" \
    || fail "upgrade 成功提示没有说明保留升级前快照的策略"
  grep -q 'rollback keeps the database' "${SANDBOX}/upgrade-db-backup.log" \
    || fail "upgrade 成功提示没有说明回滚保留数据库（英文）"
  grep -q '回滚保留数据库' "${SANDBOX}/upgrade-db-backup.log" \
    || fail "upgrade 成功提示没有说明回滚保留数据库（中文）"
  grep -q -- '--restore-db' "${SANDBOX}/upgrade-db-backup.log" \
    || fail "upgrade 成功提示没有说明只有 --restore-db 才恢复快照"
  if grep -q 'rollback restores this snapshot\|discards later writes' "${SANDBOX}/upgrade-db-backup.log"; then
    fail "upgrade 成功提示仍声称自动回滚会恢复快照并丢弃写入"
  fi
  NEW_BAK="$(ls -d "${BAK}"/opt/pierwave/backups/upgrade-* | LC_ALL=C sort | tail -1)"
  [ -f "${NEW_BAK}/pierwave.db" ] || fail "没有生成升级前数据库备份"
  [ ! -e "${NEW_BAK}/migrated.db" ] || fail "成功升级不应生成回滚专用的 migrated.db"
  [ -f "${NEW_BAK}/meta.txt" ] || fail "备份目录缺少 meta.txt"
  grep -q 'from_version=0.1.0' "${NEW_BAK}/meta.txt" || fail "备份元数据没有记录旧版本"
  grep -q 'to_version=v0.3.0' "${NEW_BAK}/meta.txt" || fail "备份元数据没有记录目标版本"
  grep -q 'db_present=1' "${NEW_BAK}/meta.txt" || fail "备份元数据没有记录数据库状态"
  if [ "${HAVE_SQLITE3}" = "1" ]; then
    grep -q 'backup_method=sqlite3-backup' "${NEW_BAK}/meta.txt" \
      || fail "有 sqlite3 时没有使用 .backup"
  else
    grep -q 'backup_method=file-copy' "${NEW_BAK}/meta.txt" \
      || fail "没有 sqlite3 时没有记录 file-copy 备份"
  fi
  [ "$(sqlite_rows "${NEW_BAK}/pierwave.db" 'SELECT name FROM users')" = "pre-upgrade-data" ] \
    || fail "备份数据库里不是升级前的数据"
  [ "$(mode_of "${BAK}/opt/pierwave/backups")" = "700" ] || fail "备份根目录权限不是 700"
  [ "$(mode_of "${NEW_BAK}")" = "700" ] || fail "备份目录权限不是 700"
  [ "$(mode_of "${NEW_BAK}/pierwave.db")" = "600" ] || fail "备份数据库权限不是 600"
  [ "$(mode_of "${NEW_BAK}/meta.txt")" = "600" ] || fail "备份元数据权限不是 600"
  [ -d "${BAK}/opt/pierwave/backups/upgrade-20200103-000000" ] \
    || fail "保留策略删掉了不该删的较新备份"
  [ ! -e "${BAK}/opt/pierwave/backups/upgrade-20200101-000000" ] \
    || fail "保留策略没有清理最旧备份（1）"
  [ ! -e "${BAK}/opt/pierwave/backups/upgrade-20200102-000000" ] \
    || fail "保留策略没有清理最旧备份（2）"
  [ -f "${BAK}/opt/pierwave/backups/keep-me.txt" ] || fail "保留策略误删了非 upgrade-* 文件"
  pass "upgrade 保留可恢复的升级前数据库备份，并只保留最近 N 个"
else
  echo "  SKIP 数据库备份 / 保留策略用例（缺少 python3）"
fi

echo "--- KEEP 非法值 / 0 / 负数：告警后回落 5，仍正常清理而不报算术错误 ---"
KEEP_INDEX=0
for KEEP_VALUE in "abc" "0" "-1" "000"; do
  KEEP_INDEX=$((KEEP_INDEX + 1))
  KP="$(fresh_prefix "keep-invalid-${KEEP_INDEX}")"
  run_installer_at "${KP}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-keep-invalid" \
    >/dev/null 2>&1 || fail "KEEP 非法值用例的初始安装失败（${KEEP_VALUE}）"
  for n in 1 2 3 4 5 6; do
    mkdir -p "${KP}/opt/pierwave/backups/upgrade-2020010${n}-000000"
  done
  RUN_UPGRADE_BACKUP_KEEP="${KEEP_VALUE}" \
    run_installer_at "${KP}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
    > "${SANDBOX}/keep-invalid-${KEEP_INDEX}.log" 2>&1 \
    || { cat "${SANDBOX}/keep-invalid-${KEEP_INDEX}.log"; fail "KEEP=${KEEP_VALUE} 时 upgrade 失败"; }
  grep -q 'PIERWAVE_UPGRADE_BACKUP_KEEP' "${SANDBOX}/keep-invalid-${KEEP_INDEX}.log" \
    || fail "KEEP=${KEEP_VALUE} 没有告警"
  if grep -q 'integer expression expected' "${SANDBOX}/keep-invalid-${KEEP_INDEX}.log"; then
    fail "KEEP=${KEEP_VALUE} 触发了算术错误：$(cat "${SANDBOX}/keep-invalid-${KEEP_INDEX}.log")"
  fi
  KEPT="$(ls -d "${KP}"/opt/pierwave/backups/upgrade-* 2>/dev/null | wc -l | tr -d ' ')"
  [ "${KEPT}" = "5" ] || fail "KEEP=${KEEP_VALUE} 未回落到 5（实际保留 ${KEPT} 个）"
  [ "$(readlink "${KP}/opt/pierwave/current")" = "${KP}/opt/pierwave/releases/v0.3.0" ] \
    || fail "KEEP=${KEEP_VALUE} 清理时破坏了 current 链接"
  [ -x "${KP}/opt/pierwave/releases/v0.1.0/pierwave-master" ] \
    || fail "KEEP=${KEEP_VALUE} 清理误删了回滚所需的旧版本目录"
done
pass "KEEP 非数字 / 0 / 负数 / 全零告警后回落 5，并继续按 5 清理；current 与旧版本目录不受影响"

echo "--- upgrade 兼容失败：保留迁移后数据库，回滚二进制且旧版本能读新 schema 并通过健康检查 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  RBK="$(fresh_prefix upgrade-db-rollback)"
  run_installer_at "${RBK}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-db-rollback" \
    >/dev/null 2>&1 || fail "迁移回滚用例的初始安装失败"
  make_upgrade_db "${RBK}/var/lib/pierwave/pierwave.db" "old-data"
  RBK_CURRENT_BEFORE="$(readlink "${RBK}/opt/pierwave/current")"
  RBK_OLD_HASH="$(sha256_file "${RBK}/opt/pierwave/releases/v0.1.0/pierwave-master")"
  ROLLBACK_STATE="${SANDBOX}/rollback-health.state"
  printf 'ok\n' > "${ROLLBACK_STATE}"
  ROLLBACK_HOOK="${SANDBOX}/rollback-migration-hook.sh"
  make_migration_hook "${ROLLBACK_HOOK}" "${RBK}" "${ROLLBACK_STATE}"
  start_health_server "ok" "${ROLLBACK_STATE}" || fail "迁移回滚用例的 health fixture 启动失败"
  : > "${SYSTEMCTL_LOG}"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_SYSTEMCTL_HOOK="${ROLLBACK_HOOK}" \
       run_installer_at "${RBK}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
       > "${SANDBOX}/upgrade-db-rollback.log" 2>&1; then
    stop_health_server
    cat "${SANDBOX}/upgrade-db-rollback.log"
    fail "新版本迁移后健康检查失败，upgrade 居然成功"
  fi
  stop_health_server
  grep -q 'rolling back' "${SANDBOX}/upgrade-db-rollback.log" \
    || { cat "${SANDBOX}/upgrade-db-rollback.log"; fail "健康检查失败没有触发回滚"; }
  grep -q 'Rolled back to 0.1.0' "${SANDBOX}/upgrade-db-rollback.log" \
    || { cat "${SANDBOX}/upgrade-db-rollback.log"; fail "回滚后没有确认旧版本重新健康"; }
  [ "$("${RBK}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "回滚后二进制不是旧版本"
  [ "$(readlink "${RBK}/opt/pierwave/current")" = "${RBK_CURRENT_BEFORE}" ] \
    || fail "兼容回滚后 current 没有切回旧版本目录"
  [ "$(unit_enabled_state "${RBK}")" = "enabled" ] \
    || fail "兼容升级失败不应禁用 unit"
  if grep -q '^disable pierwave-master$' "${SYSTEMCTL_LOG}"; then
    fail "兼容升级失败误调用了 systemctl disable"
  fi
  [ "$(sha256_file "${RBK}/opt/pierwave/releases/v0.1.0/pierwave-master")" = "${RBK_OLD_HASH}" ] \
    || fail "兼容回滚覆盖了旧版本目录二进制"
  grep -q 'v0.1.0' "${RBK}/opt/pierwave/web/dist/index.html" || fail "回滚后前端不是旧版本"
  [ "$(sqlite_rows "${RBK}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || fail "兼容回滚后数据库没有保留迁移后的数据（快照之后的写入被恢复了？）"
  [ -n "$(sqlite_rows "${RBK}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "兼容回滚后数据库没有保留新 schema 的迁移表"
  [ "$(mode_of "${RBK}/var/lib/pierwave/pierwave.db")" = "600" ] \
    || fail "保留的数据库权限不是 600"
  [ "$(mode_of "${RBK}/var/lib/pierwave")" = "700" ] || fail "数据目录权限不是 700"
  RBAK="$(ls -d "${RBK}"/opt/pierwave/backups/upgrade-* | LC_ALL=C sort | tail -1)"
  [ "$(sqlite_rows "${RBAK}/pierwave.db" 'SELECT name FROM users')" = "old-data" ] \
    || fail "回滚用例没有保留升级前备份"
  [ ! -e "${RBAK}/migrated.db" ] || fail "兼容失败未恢复数据库时不应生成 migrated.db"
  grep -q 'Database kept at' "${SANDBOX}/upgrade-db-rollback.log" \
    || fail "兼容回滚提示没有说明数据库保留"
  grep -q '数据库保留' "${SANDBOX}/upgrade-db-rollback.log" \
    || fail "兼容回滚提示没有中文说明数据库保留"
  grep -q 'NOT auto-restored' "${SANDBOX}/upgrade-db-rollback.log" \
    || fail "兼容回滚提示没有说明快照未自动恢复"
  grep -q '未自动恢复' "${SANDBOX}/upgrade-db-rollback.log" \
    || fail "兼容回滚提示没有中文说明快照未自动恢复"
  grep -q -- '--restore-db' "${SANDBOX}/upgrade-db-rollback.log" \
    || fail "兼容回滚提示没有告诉操作者可用 --restore-db"
  if grep -q 'Rollback restored the pre-upgrade database snapshot' "${SANDBOX}/upgrade-db-rollback.log"; then
    fail "未带 --restore-db 的兼容回滚居然恢复了数据库快照"
  fi
  pass "兼容升级健康失败：保留新 schema 数据库和写入，二进制回滚，旧版本健康"
else
  echo "  SKIP 兼容升级失败保留数据库用例（缺少 python3）"
fi

echo "--- compatible 升级 + --restore-db：显式确认后恢复快照（数据丢失） ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  RDB="$(fresh_prefix upgrade-db-restore)"
  run_installer_at "${RDB}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-db-restore" \
    >/dev/null 2>&1 || fail "compatible --restore-db 用例的初始安装失败"
  make_upgrade_db "${RDB}/var/lib/pierwave/pierwave.db" "old-data"
  RDB_CURRENT_BEFORE="$(readlink "${RDB}/opt/pierwave/current")"
  RDB_STATE="${SANDBOX}/restore-db-health.state"
  printf 'ok\n' > "${RDB_STATE}"
  RDB_HOOK="${SANDBOX}/restore-db-migration-hook.sh"
  make_migration_hook "${RDB_HOOK}" "${RDB}" "${RDB_STATE}"
  start_health_server "ok" "${RDB_STATE}" || fail "compatible --restore-db 用例的 health fixture 启动失败"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_SYSTEMCTL_HOOK="${RDB_HOOK}" \
       run_installer_at "${RDB}" "${OPENSSL_BIN}" upgrade --version v0.3.0 --restore-db \
       > "${SANDBOX}/upgrade-db-restore.log" 2>&1; then
    stop_health_server
    cat "${SANDBOX}/upgrade-db-restore.log"
    fail "带 --restore-db 的失败升级居然成功"
  fi
  stop_health_server
  grep -q 'Data loss confirmed by --restore-db\|DATA LOSS CONFIRMED' "${SANDBOX}/upgrade-db-restore.log" \
    || { cat "${SANDBOX}/upgrade-db-restore.log"; fail "compatible --restore-db 没有明确数据丢失确认"; }
  grep -q 'Writes made after that snapshot are lost' "${SANDBOX}/upgrade-db-restore.log" \
    || fail "compatible --restore-db 提示没有说明写入会丢失（英文）"
  grep -q '快照之后的写入会丢失' "${SANDBOX}/upgrade-db-restore.log" \
    || fail "compatible --restore-db 提示没有说明写入会丢失（中文）"
  [ "$("${RDB}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "compatible --restore-db 后二进制不是旧版本"
  [ "$(readlink "${RDB}/opt/pierwave/current")" = "${RDB_CURRENT_BEFORE}" ] \
    || fail "compatible --restore-db 后 current 没有切回旧版本目录"
  [ "$(sqlite_rows "${RDB}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "old-data" ] \
    || fail "compatible --restore-db 没有恢复升级前数据库"
  [ -z "$(sqlite_rows "${RDB}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "compatible --restore-db 后仍保留迁移表"
  RDB_BAK="$(ls -d "${RDB}"/opt/pierwave/backups/upgrade-* | LC_ALL=C sort | tail -1)"
  [ "$(sqlite_rows "${RDB_BAK}/pierwave.db" 'SELECT name FROM users')" = "old-data" ] \
    || fail "compatible --restore-db 用例快照不是升级前数据"
  [ -f "${RDB_BAK}/migrated.db" ] || fail "compatible --restore-db 回滚没有保留 migrated.db"
  [ "$(sqlite_rows "${RDB_BAK}/migrated.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || fail "compatible --restore-db 的 migrated.db 不是迁移后数据"
  grep -q 'Writes made after that snapshot are lost' "${SANDBOX}/upgrade-db-restore.log" \
    || fail "compatible --restore-db 回滚提示没有说明写入丢失"
  pass "compatible 升级失败时带 --restore-db 才恢复快照并保留 migrated.db 证据"
else
  echo "  SKIP compatible --restore-db 用例（缺少 python3）"
fi

echo "--- upgrade 兼容失败：新版本 systemctl restart 失败也保留数据库并回滚二进制 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  RFAIL="$(fresh_prefix upgrade-restart-failure)"
  run_installer_at "${RFAIL}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-restart-fail" \
    >/dev/null 2>&1 || fail "启动失败回滚用例的初始安装失败"
  make_upgrade_db "${RFAIL}/var/lib/pierwave/pierwave.db" "old-data"
  RFAIL_STATE="${SANDBOX}/restart-failure.state"
  printf 'ok\n' > "${RFAIL_STATE}"
  RFAIL_HOOK="${SANDBOX}/restart-failure-hook.sh"
  make_migration_hook "${RFAIL_HOOK}" "${RFAIL}" "${RFAIL_STATE}" 1
  : > "${SYSTEMCTL_LOG}"
  if RUN_SYSTEMCTL_HOOK="${RFAIL_HOOK}" \
     run_installer_at "${RFAIL}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
     > "${SANDBOX}/upgrade-restart-failure.log" 2>&1; then
    cat "${SANDBOX}/upgrade-restart-failure.log"
    fail "新版本启动失败时 upgrade 居然成功"
  fi
  grep -q 'rolling back' "${SANDBOX}/upgrade-restart-failure.log" \
    || { cat "${SANDBOX}/upgrade-restart-failure.log"; fail "启动失败没有触发回滚"; }
  grep -q 'Rolled back to 0.1.0' "${SANDBOX}/upgrade-restart-failure.log" \
    || { cat "${SANDBOX}/upgrade-restart-failure.log"; fail "启动失败回滚后旧版本没有恢复健康"; }
  [ "$("${RFAIL}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "启动失败回滚后二进制不是旧版本"
  [ "$(unit_enabled_state "${RFAIL}")" = "enabled" ] \
    || fail "新版本 restart 失败的兼容回滚不应禁用 unit"
  if grep -q '^disable pierwave-master$' "${SYSTEMCTL_LOG}"; then
    fail "新版本 restart 失败的兼容回滚误调用了 systemctl disable"
  fi
  [ "$(sqlite_rows "${RFAIL}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || fail "启动失败回滚后数据库应保留迁移后的数据"
  [ -n "$(sqlite_rows "${RFAIL}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "启动失败回滚后数据库应保留迁移表"
  RFAIL_BAK="$(ls -d "${RFAIL}"/opt/pierwave/backups/upgrade-* | LC_ALL=C sort | tail -1)"
  [ ! -e "${RFAIL_BAK}/migrated.db" ] || fail "启动失败兼容回滚不应生成 migrated.db"
  grep -q 'Database kept at' "${SANDBOX}/upgrade-restart-failure.log" \
    || { cat "${SANDBOX}/upgrade-restart-failure.log"; fail "启动失败回滚没有说明数据库保留"; }
  grep -q -- '--restore-db' "${SANDBOX}/upgrade-restart-failure.log" \
    || fail "启动失败回滚没有提示 --restore-db"
  pass "新版本 systemctl restart 失败也保留迁移后数据库并回滚旧二进制"
else
  echo "  SKIP 启动失败回滚用例（缺少 python3）"
fi

echo "--- sqlite3 不可用：停服复制数据库（含 WAL/SHM），兼容失败保留数据库并回滚二进制 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  FALLBACK="$(fresh_prefix upgrade-no-sqlite3)"
  run_installer_at "${FALLBACK}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-no-sqlite3" \
    >/dev/null 2>&1 || fail "无 sqlite3 用例的初始安装失败"
  FALLBACK_DB="${FALLBACK}/var/lib/pierwave/pierwave.db"
  make_upgrade_db "${FALLBACK_DB}" "old-data" 1
  if [ ! -f "${FALLBACK_DB}-wal" ] || [ ! -f "${FALLBACK_DB}-shm" ]; then
    fail "测试夹具没有留下 WAL/SHM（无法覆盖停服复制路径）"
  fi
  FALLBACK_STATE="${SANDBOX}/fallback-health.state"
  printf 'ok\n' > "${FALLBACK_STATE}"
  FALLBACK_HOOK="${SANDBOX}/fallback-migration-hook.sh"
  make_migration_hook "${FALLBACK_HOOK}" "${FALLBACK}" "${FALLBACK_STATE}"
  start_health_server "ok" "${FALLBACK_STATE}" || fail "无 sqlite3 用例的 health fixture 启动失败"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_SQLITE3="/nonexistent/sqlite3" \
     RUN_SYSTEMCTL_HOOK="${FALLBACK_HOOK}" \
       run_installer_at "${FALLBACK}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
       > "${SANDBOX}/upgrade-no-sqlite3.log" 2>&1; then
    stop_health_server
    cat "${SANDBOX}/upgrade-no-sqlite3.log"
    fail "无 sqlite3 时升级失败路径居然成功"
  fi
  stop_health_server
  grep -q 'method: file-copy' "${SANDBOX}/upgrade-no-sqlite3.log" \
    || { cat "${SANDBOX}/upgrade-no-sqlite3.log"; fail "无 sqlite3 时没有走停服复制备份"; }
  FBAK="$(ls -d "${FALLBACK}"/opt/pierwave/backups/upgrade-* | LC_ALL=C sort | tail -1)"
  grep -q 'backup_method=file-copy' "${FBAK}/meta.txt" || fail "meta 没有记录 file-copy"
  grep -q 'wal_present=1' "${FBAK}/meta.txt" || fail "meta 没有记录 WAL"
  grep -q 'shm_present=1' "${FBAK}/meta.txt" || fail "meta 没有记录 SHM"
  [ -f "${FBAK}/pierwave.db" ] && [ -f "${FBAK}/pierwave.db-wal" ] && [ -f "${FBAK}/pierwave.db-shm" ] \
    || fail "停服备份没有同时保存 db / WAL / SHM"
  [ "$(mode_of "${FBAK}/pierwave.db")" = "600" ] || fail "WAL 模式备份数据库权限不是 600"
  [ "$(mode_of "${FBAK}/pierwave.db-wal")" = "600" ] || fail "备份 WAL 权限不是 600"
  [ "$("${FALLBACK}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "回滚后二进制不是旧版本"
  [ "$(sqlite_rows "${FALLBACK_DB}" 'SELECT name FROM users')" = "new-version-data" ] \
    || fail "无 sqlite3 兼容回滚后数据库应保留迁移后的数据"
  [ -n "$(sqlite_rows "${FALLBACK_DB}" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "无 sqlite3 兼容回滚后数据库应保留迁移表"
  [ ! -e "${FBAK}/migrated.db" ] || fail "无 sqlite3 兼容回滚（未恢复快照）不应生成 migrated.db"
  grep -q 'Database kept at' "${SANDBOX}/upgrade-no-sqlite3.log" \
    || fail "无 sqlite3 兼容回滚没有说明数据库保留"
  pass "无 sqlite3 时停服复制 db+WAL+SHM，兼容失败保留迁移后数据库并回滚二进制"
else
  echo "  SKIP 无 sqlite3 / WAL 用例（缺少 python3）"
fi

echo "--- 数据库备份失败：拒绝升级，安装与数据库保持不变 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  BFAIL="$(fresh_prefix upgrade-backup-fail)"
  run_installer_at "${BFAIL}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-backup-fail" \
    >/dev/null 2>&1 || fail "备份失败用例的初始安装失败"
  make_upgrade_db "${BFAIL}/var/lib/pierwave/pierwave.db" "must-survive"
  : > "${BFAIL}/opt/pierwave/backups"
  : > "${SYSTEMCTL_LOG}"
  if run_installer_at "${BFAIL}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
     > "${SANDBOX}/upgrade-backup-fail.log" 2>&1; then
    cat "${SANDBOX}/upgrade-backup-fail.log"
    fail "数据库备份失败时 upgrade 居然继续"
  fi
  grep -q 'Database backup failed' "${SANDBOX}/upgrade-backup-fail.log" \
    || { cat "${SANDBOX}/upgrade-backup-fail.log"; fail "备份失败没有明确报错"; }
  grep -qi 'not changed\|未改动' "${SANDBOX}/upgrade-backup-fail.log" \
    || fail "备份失败没有说明安装保持不变"
  [ "$("${BFAIL}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "备份失败后二进制被替换"
  grep -q 'v0.1.0' "${BFAIL}/opt/pierwave/web/dist/index.html" || fail "备份失败后前端被替换"
  [ "$(sqlite_rows "${BFAIL}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "must-survive" ] \
    || fail "备份失败后数据库被改动"
  [ ! -e "${BFAIL}/usr/local/bin/pierwave-master.bak" ] || fail "备份失败后仍创建了 .bak"
  if grep -Eq '^(restart|stop) pierwave-master' "${SYSTEMCTL_LOG}"; then
    fail "备份失败时仍然重启/停止了服务"
  fi
  pass "数据库备份失败时拒绝升级，现有安装与数据库保持不变"
else
  echo "  SKIP 备份失败用例（缺少 python3）"
fi

echo "--- schema 探测：未知输出按 breaking，无 --maintenance 在改动前拒绝 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  UNK="$(fresh_prefix upgrade-schema-unknown)"
  run_installer_at "${UNK}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-schema-unknown" \
    >/dev/null 2>&1 || fail "未知 schema 输出用例的初始安装失败"
  make_upgrade_db "${UNK}/var/lib/pierwave/pierwave.db" "keep-unknown"
  cp -f "${UNK}/etc/pierwave/pierwave.env" "${SANDBOX}/schema-unknown-env.before"
  : > "${SYSTEMCTL_LOG}"
  if run_installer_at "${UNK}" "${OPENSSL_BIN}" upgrade --version v0.12.0 \
     > "${SANDBOX}/upgrade-schema-unknown.log" 2>&1; then
    cat "${SANDBOX}/upgrade-schema-unknown.log"
    fail "未知 schema 输出没有按 breaking 拒绝升级"
  fi
  grep -q 'Schema compatibility probe' "${SANDBOX}/upgrade-schema-unknown.log" \
    || fail "未知 schema 输出没有记录探测结果"
  grep -q 'unrecognized output' "${SANDBOX}/upgrade-schema-unknown.log" \
    || fail "未知 schema 输出没有说明无法识别"
  grep -q -- '--maintenance' "${SANDBOX}/upgrade-schema-unknown.log" \
    || fail "未知 schema 输出没有提示维护窗口"
  [ "$("${UNK}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "未知 schema 输出后二进制被替换"
  [ "$(sqlite_rows "${UNK}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "keep-unknown" ] \
    || fail "未知 schema 输出后数据库被改动"
  cmp -s "${UNK}/etc/pierwave/pierwave.env" "${SANDBOX}/schema-unknown-env.before" \
    || fail "未知 schema 输出被拒绝后配置被改动"
  [ ! -e "${UNK}/usr/local/bin/pierwave-master.bak" ] || fail "未知 schema 输出被拒绝后仍创建了 .bak"
  if ls -d "${UNK}"/opt/pierwave/backups/upgrade-* >/dev/null 2>&1; then
    fail "未知 schema 输出被拒绝前不应创建 upgrade 快照"
  fi
  if grep -Eq '^(restart|stop) pierwave-master' "${SYSTEMCTL_LOG}"; then
    fail "未知 schema 输出被拒绝时不应停止/重启服务"
  fi
  pass "schema 未知输出按 breaking 处理并在改动前拒绝"
else
  echo "  SKIP schema 未知输出用例（缺少 python3）"
fi

echo "--- schema 探测：旧二进制不认识 --schema-compat 会启动服务，短超时后按 breaking，且用临时目录/临时 DB/0 端口 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  LEG="$(fresh_prefix upgrade-schema-legacy)"
  run_installer_at "${LEG}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-schema-legacy" \
    >/dev/null 2>&1 || fail "旧二进制探测用例的初始安装失败"
  make_upgrade_db "${LEG}/var/lib/pierwave/pierwave.db" "keep-legacy"
  rm -f "${SANDBOX}/schema-probe-isolation.txt"
  : > "${SYSTEMCTL_LOG}"
  if run_installer_at "${LEG}" "${OPENSSL_BIN}" upgrade --version v0.11.0 \
     > "${SANDBOX}/upgrade-schema-legacy.log" 2>&1; then
    cat "${SANDBOX}/upgrade-schema-legacy.log"
    fail "旧二进制不认识 --schema-compat 时没有按 breaking 拒绝"
  fi
  grep -q 'Schema compatibility probe' "${SANDBOX}/upgrade-schema-legacy.log" \
    || fail "旧二进制探测没有记录结果"
  grep -q 'timed out' "${SANDBOX}/upgrade-schema-legacy.log" \
    || fail "旧二进制探测没有说明超时并按 breaking 处理"
  grep -q -- '--maintenance' "${SANDBOX}/upgrade-schema-legacy.log" \
    || fail "旧二进制探测失败没有提示维护窗口"
  [ "$("${LEG}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "旧二进制探测后二进制被替换"
  [ "$(sqlite_rows "${LEG}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "keep-legacy" ] \
    || fail "旧二进制探测后真实数据库被改动"
  [ -f "${SANDBOX}/schema-probe-isolation.txt" ] || fail "没有记录探测环境（旧二进制可能没有启动？）"
  IFS='|' read -r PROBE_DB PROBE_ADDR PROBE_CWD < "${SANDBOX}/schema-probe-isolation.txt"
  case "${PROBE_DB}" in
    *"/probe.db?mode=rwc") ;;
    *) fail "schema 探测没有使用临时数据库：${PROBE_DB}" ;;
  esac
  case "${PROBE_DB}" in
    *"${LEG}/var/lib/pierwave"*) fail "schema 探测用了真实数据库路径：${PROBE_DB}" ;;
  esac
  [ "${PROBE_ADDR}" = "127.0.0.1:0" ] || fail "schema 探测没有绑定临时 0 端口：${PROBE_ADDR}"
  case "${PROBE_CWD}" in
    "${LEG}"*) fail "schema 探测没有在临时目录运行：${PROBE_CWD}" ;;
  esac
  [ ! -d "${PROBE_CWD}" ] || fail "schema 探测的临时目录没有清理：${PROBE_CWD}"
  if grep -Eq '^(restart|stop) pierwave-master' "${SYSTEMCTL_LOG}"; then
    fail "旧二进制探测被拒绝时不应停止/重启服务"
  fi
  pass "旧二进制启动服务被短超时终止，探测使用临时目录/临时 DB/0 端口并按 breaking 处理"
else
  echo "  SKIP 旧二进制 schema 探测用例（缺少 python3）"
fi

echo "--- schema 资产：签名清单覆盖的 compatible 资产优先，不触发二进制探测 ---"
ASSET_OK="$(fresh_prefix schema-asset-compatible)"
run_installer_at "${ASSET_OK}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-asset-ok" \
  >/dev/null 2>&1 || fail "schema 资产 compatible 用例的初始安装失败"
grep -q 'schema-compat' "${RELEASE}/v0.13.0/SHA256SUMS-${TARGET}" \
  || fail "schema-compat 资产夹具没有被签名清单覆盖"
rm -f "${SANDBOX}/schema-probe-isolation.txt"
run_installer_at "${ASSET_OK}" "${OPENSSL_BIN}" upgrade --version v0.13.0 \
  > "${SANDBOX}/schema-asset-compatible.log" 2>&1 \
  || { cat "${SANDBOX}/schema-asset-compatible.log"; fail "已签名 compatible 资产存在时升级失败"; }
grep -q 'from the signed schema-compat asset' "${SANDBOX}/schema-asset-compatible.log" \
  || fail "没有使用已签名的 schema-compat 资产"
grep -q 'sha256 matched the verified manifest' "${SANDBOX}/schema-asset-compatible.log" \
  || fail "没有说明 schema-compat 资产 sha256 与已验签清单一致"
[ ! -e "${SANDBOX}/schema-probe-isolation.txt" ] \
  || fail "已签名 schema-compat 资产可用时仍运行了二进制探测"
[ "$(readlink "${ASSET_OK}/opt/pierwave/current")" = "${ASSET_OK}/opt/pierwave/releases/v0.13.0" ] \
  || fail "已签名 compatible 资产没有允许升级"
pass "已签名清单覆盖的 compatible schema-compat 资产优先于二进制探测"

echo "--- schema 资产：签名清单覆盖的 breaking 资产在改动前拒绝 ---"
ASSET_BREAKING="$(fresh_prefix schema-asset-breaking)"
run_installer_at "${ASSET_BREAKING}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-asset-breaking" \
  >/dev/null 2>&1 || fail "schema 资产 breaking 用例的初始安装失败"
if run_installer_at "${ASSET_BREAKING}" "${OPENSSL_BIN}" upgrade --version v0.14.0 \
   > "${SANDBOX}/schema-asset-breaking.log" 2>&1; then
  cat "${SANDBOX}/schema-asset-breaking.log"
  fail "已签名 breaking 资产存在时升级居然成功"
fi
grep -q 'breaking from the signed schema-compat asset' "${SANDBOX}/schema-asset-breaking.log" \
  || fail "没有读取已签名 breaking 资产"
grep -q -- '--maintenance' "${SANDBOX}/schema-asset-breaking.log" \
  || fail "已签名 breaking 资产没有提示维护窗口"
[ "$(readlink "${ASSET_BREAKING}/opt/pierwave/current")" = "${ASSET_BREAKING}/opt/pierwave/releases/v0.1.0" ] \
  || fail "已签名 breaking 资产没有在改动前拒绝"
pass "已签名清单覆盖的 breaking schema-compat 资产按 breaking 拒绝"

echo "--- schema 资产：未列入签名清单的资产不被信任，回退探测 ---"
ASSET_UNLISTED="$(fresh_prefix schema-asset-unlisted)"
run_installer_at "${ASSET_UNLISTED}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-asset-unlisted" \
  >/dev/null 2>&1 || fail "schema 资产 unlisted 用例的初始安装失败"
if grep -q 'schema-compat' "${RELEASE}/v0.15.0/SHA256SUMS-${TARGET}"; then
  fail "unlisted 夹具的签名清单不应包含 schema-compat"
fi
run_installer_at "${ASSET_UNLISTED}" "${OPENSSL_BIN}" upgrade --version v0.15.0 \
  > "${SANDBOX}/schema-asset-unlisted.log" 2>&1 \
  || { cat "${SANDBOX}/schema-asset-unlisted.log"; fail "未列入清单的资产导致升级失败"; }
grep -q 'does not list schema-compat' "${SANDBOX}/schema-asset-unlisted.log" \
  || fail "未列入签名清单的 schema-compat 资产没有告警并忽略"
grep -q 'Schema compatibility probe' "${SANDBOX}/schema-asset-unlisted.log" \
  || fail "未列入签名清单的资产没有回退二进制探测"
pass "未列入签名清单的 schema-compat 资产不被信任，回退二进制探测"

echo "--- schema 资产：列入清单但 sha256 不匹配的资产不被信任，回退探测 ---"
ASSET_TAMPERED="$(fresh_prefix schema-asset-tampered)"
run_installer_at "${ASSET_TAMPERED}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-asset-tampered" \
  >/dev/null 2>&1 || fail "schema 资产 tampered 用例的初始安装失败"
run_installer_at "${ASSET_TAMPERED}" "${OPENSSL_BIN}" upgrade --version v0.16.0 \
  > "${SANDBOX}/schema-asset-tampered.log" 2>&1 \
  || { cat "${SANDBOX}/schema-asset-tampered.log"; fail "sha256 不匹配的 schema 资产导致升级失败"; }
grep -q 'schema-compat asset sha256 mismatch' "${SANDBOX}/schema-asset-tampered.log" \
  || fail "sha256 不匹配的 schema-compat 资产没有告警"
grep -q 'Schema compatibility probe' "${SANDBOX}/schema-asset-tampered.log" \
  || fail "sha256 不匹配的 schema-compat 资产没有回退二进制探测"
if grep -q 'from the signed schema-compat asset' "${SANDBOX}/schema-asset-tampered.log"; then
  fail "sha256 不匹配的 schema-compat 资产被信任了"
fi
pass "sha256 不匹配的 schema-compat 资产不被信任，回退二进制探测"

echo "--- schema 资产：签名覆盖但内容非法的资产不被信任，回退探测 ---"
ASSET_INVALID="$(fresh_prefix schema-asset-invalid)"
run_installer_at "${ASSET_INVALID}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-asset-invalid" \
  >/dev/null 2>&1 || fail "schema 资产 invalid 用例的初始安装失败"
run_installer_at "${ASSET_INVALID}" "${OPENSSL_BIN}" upgrade --version v0.17.0 \
  > "${SANDBOX}/schema-asset-invalid.log" 2>&1 \
  || { cat "${SANDBOX}/schema-asset-invalid.log"; fail "内容非法的 schema 资产导致升级失败"; }
grep -q 'unrecognized content after sha256 verification' "${SANDBOX}/schema-asset-invalid.log" \
  || fail "内容非法的 schema-compat 资产没有告警"
grep -q 'Schema compatibility probe' "${SANDBOX}/schema-asset-invalid.log" \
  || fail "内容非法的 schema-compat 资产没有回退二进制探测"
pass "签名覆盖但内容非法的 schema-compat 资产不被信任，回退二进制探测"

echo "--- schema 版本分档：目标低于 0.20.0 直接按 breaking 跳过探测 ---"
SCHEMA_OLD="$(fresh_prefix schema-version-gate)"
run_installer_at "${SCHEMA_OLD}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-schema-gate" \
  >/dev/null 2>&1 || fail "schema 版本分档用例的初始安装失败"
rm -f "${SANDBOX}/schema-probe-isolation.txt"
if RUN_SCHEMA_COMPAT_MIN_VERSION="0.20.0" \
   run_installer_at "${SCHEMA_OLD}" "${OPENSSL_BIN}" upgrade --version v0.11.0 \
   > "${SANDBOX}/schema-version-gate.log" 2>&1; then
  cat "${SANDBOX}/schema-version-gate.log"
  fail "低于 0.20.0 的旧目标版本没有按 breaking 拒绝"
fi
grep -q 'predates --schema-compat' "${SANDBOX}/schema-version-gate.log" \
  || fail "目标低于 0.20.0 没有说明版本分档"
grep -q 'probe skipped' "${SANDBOX}/schema-version-gate.log" \
  || fail "目标低于 0.20.0 没有跳过探测"
if grep -q 'timed out' "${SANDBOX}/schema-version-gate.log"; then
  fail "目标低于 0.20.0 仍然等待了探测超时"
fi
[ ! -e "${SANDBOX}/schema-probe-isolation.txt" ] \
  || fail "目标低于 0.20.0 按版本跳过探测时仍启动了二进制"
pass "目标低于 0.20.0 按版本确定地跳过探测并按 breaking 拒绝"

echo "--- breaking 升级无 --maintenance：在改动前拒绝并提示维护窗口 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  BNO="$(fresh_prefix upgrade-breaking-refuse)"
  run_installer_at "${BNO}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-breaking-refuse" \
    >/dev/null 2>&1 || fail "breaking 拒绝用例的初始安装失败"
  make_upgrade_db "${BNO}/var/lib/pierwave/pierwave.db" "keep-breaking-refuse"
  cp -f "${BNO}/etc/pierwave/pierwave.env" "${SANDBOX}/breaking-refuse-env.before"
  : > "${SYSTEMCTL_LOG}"
  if run_installer_at "${BNO}" "${OPENSSL_BIN}" upgrade --version v0.10.0 \
     > "${SANDBOX}/upgrade-breaking-refuse.log" 2>&1; then
    cat "${SANDBOX}/upgrade-breaking-refuse.log"
    fail "breaking 升级没有 --maintenance 居然继续"
  fi
  grep -q 'Schema compatibility probe' "${SANDBOX}/upgrade-breaking-refuse.log" \
    || fail "breaking 拒绝用例没有记录 schema 探测结果"
  grep -q 'breaking' "${SANDBOX}/upgrade-breaking-refuse.log" \
    || fail "breaking 拒绝用例没有说明探测结果是 breaking"
  grep -q 'maintenance' "${SANDBOX}/upgrade-breaking-refuse.log" \
    || fail "breaking 拒绝用例没有提示维护窗口"
  grep -q -- '--maintenance' "${SANDBOX}/upgrade-breaking-refuse.log" \
    || fail "breaking 拒绝用例没有给出 --maintenance 选项"
  [ "$("${BNO}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "breaking 被拒绝后二进制被替换"
  grep -q 'v0.1.0' "${BNO}/opt/pierwave/web/dist/index.html" || fail "breaking 被拒绝后前端被替换"
  [ "$(sqlite_rows "${BNO}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "keep-breaking-refuse" ] \
    || fail "breaking 被拒绝后数据库被改动"
  cmp -s "${BNO}/etc/pierwave/pierwave.env" "${SANDBOX}/breaking-refuse-env.before" \
    || fail "breaking 被拒绝后配置被改动"
  [ ! -e "${BNO}/usr/local/bin/pierwave-master.bak" ] || fail "breaking 被拒绝后仍创建了 .bak"
  if ls -d "${BNO}"/opt/pierwave/backups/upgrade-* >/dev/null 2>&1; then
    fail "breaking 被拒绝前不应创建 upgrade 快照"
  fi
  if grep -Eq '^(restart|stop) pierwave-master' "${SYSTEMCTL_LOG}"; then
    fail "breaking 被拒绝时不应停止/重启服务"
  fi
  pass "breaking 升级缺 --maintenance 在改动前拒绝，安装与数据库保持不变"
else
  echo "  SKIP breaking 拒绝用例（缺少 python3）"
fi

echo "--- breaking + --maintenance 失败默认：不恢复 DB、停止服务、保留 migrated.db/快照并提示 --restore-db ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  BRK="$(fresh_prefix upgrade-breaking-default)"
  run_installer_at "${BRK}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-breaking-default" \
    >/dev/null 2>&1 || fail "breaking 维护失败用例的初始安装失败"
  make_upgrade_db "${BRK}/var/lib/pierwave/pierwave.db" "old-data"
  BRK_STATE="${SANDBOX}/breaking-default-health.state"
  printf 'ok\n' > "${BRK_STATE}"
  BRK_HOOK="${SANDBOX}/breaking-default-hook.sh"
  make_migration_hook "${BRK_HOOK}" "${BRK}" "${BRK_STATE}" 0 "" "breaking-binary"
  start_health_server "ok" "${BRK_STATE}" || fail "breaking 维护失败用例的 health fixture 启动失败"
  : > "${SYSTEMCTL_LOG}"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_SYSTEMCTL_HOOK="${BRK_HOOK}" \
       run_installer_at "${BRK}" "${OPENSSL_BIN}" upgrade --version v0.10.0 --maintenance \
       > "${SANDBOX}/upgrade-breaking-default.log" 2>&1; then
    stop_health_server
    cat "${SANDBOX}/upgrade-breaking-default.log"
    fail "breaking + --maintenance 健康失败居然成功"
  fi
  BRK_BAK="$(ls -d "${BRK}"/opt/pierwave/backups/upgrade-* | LC_ALL=C sort | tail -1)"
  grep -q 'Maintenance mode: stopping' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; cat "${SANDBOX}/upgrade-breaking-default.log"; fail "维护模式没有先停服务再做快照"; }
  grep -q 'Breaking upgrade failed' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; fail "breaking 失败没有明确报告"; }
  grep -q 'NOT restored' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; fail "breaking 失败默认路径没有说明未恢复数据库"; }
  grep -q -- '--restore-db' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; fail "breaking 失败默认路径没有提示 --restore-db"; }
  grep -q 'migrated database' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; fail "breaking 失败默认路径没有给出 migrated.db 路径"; }
  [ "$("${BRK}/usr/local/bin/pierwave-master")" = "old-binary" ] \
    || { stop_health_server; fail "breaking 失败后旧二进制没有还原"; }
  [ "$(readlink "${BRK}/opt/pierwave/current")" = "${BRK}/opt/pierwave/releases/v0.1.0" ] \
    || { stop_health_server; fail "breaking 失败后 current 没有切回旧版本目录"; }
  [ -L "${BRK}/usr/local/bin/pierwave-master" ] \
    || { stop_health_server; fail "breaking 失败后 BIN_PATH 不再是符号链接"; }
  grep -q 'v0.1.0' "${BRK}/opt/pierwave/web/dist/index.html" \
    || { stop_health_server; fail "breaking 失败后前端没有回滚"; }
  [ "$(sqlite_rows "${BRK}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || { stop_health_server; fail "breaking 失败默认路径不应恢复数据库"; }
  [ -n "$(sqlite_rows "${BRK}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || { stop_health_server; fail "breaking 失败默认路径数据库丢了迁移后的 schema"; }
  [ "$(sqlite_rows "${BRK_BAK}/pierwave.db" 'SELECT name FROM users')" = "old-data" ] \
    || { stop_health_server; fail "breaking 失败默认路径没有保留升级前快照"; }
  [ -f "${BRK_BAK}/migrated.db" ] \
    || { stop_health_server; fail "breaking 失败默认路径没有保留 migrated.db"; }
  [ "$(sqlite_rows "${BRK_BAK}/migrated.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || { stop_health_server; fail "breaking 失败的 migrated.db 不是迁移后数据"; }
  [ "$(mode_of "${BRK_BAK}/migrated.db")" = "600" ] \
    || { stop_health_server; fail "breaking 失败的 migrated.db 权限不是 600"; }
  [ -f "${BRK_BAK}/restore-required" ] \
    || { stop_health_server; fail "breaking 失败默认路径没有留下待恢复标记"; }
  [ "$(grep -E '^(start|stop|restart) pierwave-master' "${SYSTEMCTL_LOG}" | tail -1)" = "stop pierwave-master" ] \
    || { stop_health_server; fail "breaking 失败默认路径没有保持服务停止（或重启了旧版本）"; }
  [ "$(unit_enabled_state "${BRK}")" = "disabled" ] \
    || { stop_health_server; fail "breaking 失败默认路径没有禁用 unit（重启会自启旧二进制）"; }
  grep -q '^disable pierwave-master$' "${SYSTEMCTL_LOG}" \
    || { stop_health_server; fail "breaking 失败默认路径没有调用 systemctl disable"; }
  grep -q 'Disabled pierwave-master' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; fail "breaking 失败默认路径日志没有说明 unit 已禁用"; }
  grep -q 'reboot' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; fail "breaking 失败默认路径日志没有说明重启自动启动风险"; }
  grep -q 'systemctl enable pierwave-master' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; fail "breaking 失败默认路径日志没有给出重新启用服务的方式"; }
  grep -q '已禁用' "${SANDBOX}/upgrade-breaking-default.log" \
    || { stop_health_server; fail "breaking 失败默认路径日志缺少中文禁用说明"; }
  pass "breaking + --maintenance 失败默认：不自动恢复 DB、服务停止、保留 migrated.db/快照并提示 --restore-db"

  RESTORE_RC=0
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
  RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
  RUN_SYSTEMCTL_HOOK="${BRK_HOOK}" \
    run_installer_at "${BRK}" "${OPENSSL_BIN}" upgrade --restore-db \
    > "${SANDBOX}/upgrade-breaking-restore.log" 2>&1 || RESTORE_RC=$?
  stop_health_server
  if [ "${RESTORE_RC}" != "0" ]; then
    cat "${SANDBOX}/upgrade-breaking-restore.log"
    fail "后续 --restore-db 显式恢复失败"
  fi
  grep -q 'DATA LOSS CONFIRMED' "${SANDBOX}/upgrade-breaking-restore.log" \
    || fail "后续 --restore-db 没有明确数据丢失确认"
  grep -q 'Restored pre-upgrade database' "${SANDBOX}/upgrade-breaking-restore.log" \
    || fail "后续 --restore-db 没有恢复升级前数据库"
  grep -q 'previous version is running again' "${SANDBOX}/upgrade-breaking-restore.log" \
    || fail "后续 --restore-db 没有重启旧二进制"
  [ "$(sqlite_rows "${BRK}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "old-data" ] \
    || fail "后续 --restore-db 没有恢复快照数据"
  [ -z "$(sqlite_rows "${BRK}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "后续 --restore-db 后仍保留迁移表"
  [ ! -e "${BRK_BAK}/restore-required" ] || fail "后续 --restore-db 成功后没有清除恢复标记"
  [ -f "${BRK_BAK}/migrated.db" ] || fail "后续 --restore-db 后 migrated.db 丢失"
  [ "$("${BRK}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "后续 --restore-db 后二进制不是旧版本"
  [ "$(readlink "${BRK}/opt/pierwave/current")" = "${BRK}/opt/pierwave/releases/v0.1.0" ] \
    || fail "后续 --restore-db 后 current 不是旧版本目录"
  [ "$(grep -E '^(start|stop|restart) pierwave-master' "${SYSTEMCTL_LOG}" | tail -1)" = "restart pierwave-master" ] \
    || fail "后续 --restore-db 没有重启服务"
  [ "$(unit_enabled_state "${BRK}")" = "enabled" ] \
    || fail "后续 --restore-db 没有重新 enable unit"
  grep -q '^enable pierwave-master$' "${SYSTEMCTL_LOG}" \
    || fail "后续 --restore-db 没有调用 systemctl enable"
  grep -q 'Re-enabled pierwave-master' "${SANDBOX}/upgrade-breaking-restore.log" \
    || fail "后续 --restore-db 日志没有说明 unit 已重新启用"
  BRK_ENABLE_LINE="$(grep -n '^enable pierwave-master$' "${SYSTEMCTL_LOG}" | tail -1 | cut -d: -f1)"
  BRK_RESTART_LINE="$(grep -n '^restart pierwave-master$' "${SYSTEMCTL_LOG}" | tail -1 | cut -d: -f1)"
  if [ -z "${BRK_ENABLE_LINE}" ] || [ -z "${BRK_RESTART_LINE}" ] \
     || [ "${BRK_ENABLE_LINE}" -ge "${BRK_RESTART_LINE}" ]; then
    fail "后续 --restore-db 没有在重启前重新 enable unit"
  fi
  pass "破坏性失败后加 --restore-db 才恢复快照并重启旧二进制（显式数据丢失确认）"
else
  echo "  SKIP breaking 维护模式失败用例（缺少 python3）"
fi

echo "--- breaking + --maintenance + --restore-db：同一次失败回滚中显式恢复快照并重启旧二进制 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  BRR="$(fresh_prefix upgrade-breaking-restore)"
  run_installer_at "${BRR}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-breaking-restore" \
    >/dev/null 2>&1 || fail "breaking --restore-db 用例的初始安装失败"
  make_upgrade_db "${BRR}/var/lib/pierwave/pierwave.db" "old-data"
  BRR_STATE="${SANDBOX}/breaking-restore-health.state"
  printf 'ok\n' > "${BRR_STATE}"
  BRR_HOOK="${SANDBOX}/breaking-restore-hook.sh"
  make_migration_hook "${BRR_HOOK}" "${BRR}" "${BRR_STATE}" 0 "" "breaking-binary"
  start_health_server "ok" "${BRR_STATE}" || fail "breaking --restore-db 用例的 health fixture 启动失败"
  : > "${SYSTEMCTL_LOG}"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_SYSTEMCTL_HOOK="${BRR_HOOK}" \
       run_installer_at "${BRR}" "${OPENSSL_BIN}" upgrade --version v0.10.0 --maintenance --restore-db \
       > "${SANDBOX}/upgrade-breaking-restore-inline.log" 2>&1; then
    stop_health_server
    cat "${SANDBOX}/upgrade-breaking-restore-inline.log"
    fail "breaking + --maintenance + --restore-db 健康失败居然成功"
  fi
  stop_health_server
  grep -q 'DATA LOSS CONFIRMED' "${SANDBOX}/upgrade-breaking-restore-inline.log" \
    || { cat "${SANDBOX}/upgrade-breaking-restore-inline.log"; fail "breaking + --restore-db 没有数据丢失确认"; }
  grep -q 'Writes made after that snapshot are lost' "${SANDBOX}/upgrade-breaking-restore-inline.log" \
    || fail "breaking + --restore-db 没有说明写入会丢失（英文）"
  grep -q '快照之后的写入会丢失' "${SANDBOX}/upgrade-breaking-restore-inline.log" \
    || fail "breaking + --restore-db 没有说明写入会丢失（中文）"
  grep -q 'Rolled back to 0.1.0' "${SANDBOX}/upgrade-breaking-restore-inline.log" \
    || fail "breaking + --restore-db 回滚后旧版本没有重新健康"
  [ "$("${BRR}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "breaking + --restore-db 后二进制不是旧版本"
  [ "$(readlink "${BRR}/opt/pierwave/current")" = "${BRR}/opt/pierwave/releases/v0.1.0" ] \
    || fail "breaking + --restore-db 后 current 没有切回旧版本目录"
  [ "$(sqlite_rows "${BRR}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "old-data" ] \
    || fail "breaking + --restore-db 没有恢复升级前数据库"
  [ -z "$(sqlite_rows "${BRR}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "breaking + --restore-db 后仍保留迁移表"
  BRR_BAK="$(ls -d "${BRR}"/opt/pierwave/backups/upgrade-* | LC_ALL=C sort | tail -1)"
  [ "$(sqlite_rows "${BRR_BAK}/pierwave.db" 'SELECT name FROM users')" = "old-data" ] \
    || fail "breaking + --restore-db 用例快照不是升级前数据"
  [ -f "${BRR_BAK}/migrated.db" ] || fail "breaking + --restore-db 没有保留 migrated.db"
  [ "$(sqlite_rows "${BRR_BAK}/migrated.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || fail "breaking + --restore-db 的 migrated.db 不是迁移后数据"
  [ ! -e "${BRR_BAK}/restore-required" ] || fail "当场带 --restore-db 不应留下待恢复标记"
  [ "$(grep -E '^(start|stop|restart) pierwave-master' "${SYSTEMCTL_LOG}" | tail -1)" = "restart pierwave-master" ] \
    || fail "breaking + --restore-db 没有重启旧二进制"
  [ "$(unit_enabled_state "${BRR}")" = "enabled" ] \
    || fail "breaking + --restore-db 当场恢复后 unit 不应被禁用"
  if grep -q '^disable pierwave-master$' "${SYSTEMCTL_LOG}"; then
    fail "breaking + --restore-db 当场恢复不应禁用 unit"
  fi
  pass "breaking + --maintenance + --restore-db 在同一次回滚中恢复快照并重启旧二进制"
else
  echo "  SKIP breaking --restore-db 用例（缺少 python3）"
fi

echo "--- releases 清理：多次升级后保留 N 个，current 与回滚目标可用 ---"
PRUNE_OK="$(fresh_prefix releases-prune-ok)"
run_installer_at "${PRUNE_OK}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-prune-ok" \
  >/dev/null 2>&1 || fail "releases 清理用例的初始安装失败"
RUN_RELEASE_KEEP=2 run_installer_at "${PRUNE_OK}" "${OPENSSL_BIN}" upgrade --version v0.2.0 \
  > "${SANDBOX}/releases-prune-ok-1.log" 2>&1 \
  || { cat "${SANDBOX}/releases-prune-ok-1.log"; fail "KEEP=2 的第一次升级失败"; }
RUN_RELEASE_KEEP=2 run_installer_at "${PRUNE_OK}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
  > "${SANDBOX}/releases-prune-ok-2.log" 2>&1 \
  || { cat "${SANDBOX}/releases-prune-ok-2.log"; fail "KEEP=2 的第二次升级失败"; }
[ "$(readlink "${PRUNE_OK}/opt/pierwave/current")" = "${PRUNE_OK}/opt/pierwave/releases/v0.3.0" ] \
  || fail "KEEP=2 后 current 不是最新版本"
[ ! -e "${PRUNE_OK}/opt/pierwave/releases/v0.1.0" ] \
  || fail "KEEP=2 后最旧版本目录没有删除"
[ -x "${PRUNE_OK}/opt/pierwave/releases/v0.2.0/pierwave-master" ] \
  || fail "KEEP=2 清理删除了回滚所需的上一版本"
[ "$("${PRUNE_OK}/opt/pierwave/releases/v0.2.0/pierwave-master")" = "new-binary" ] \
  || fail "保留的上一版本目录内容不可用"
RUN_RELEASE_KEEP=3 run_installer_at "${PRUNE_OK}" "${OPENSSL_BIN}" upgrade --version v0.18.0 \
  > "${SANDBOX}/releases-prune-ok-3.log" 2>&1 \
  || { cat "${SANDBOX}/releases-prune-ok-3.log"; fail "KEEP=3 的第三次升级失败"; }
RUN_RELEASE_KEEP=3 run_installer_at "${PRUNE_OK}" "${OPENSSL_BIN}" upgrade --version v0.19.0 \
  > "${SANDBOX}/releases-prune-ok-4.log" 2>&1 \
  || { cat "${SANDBOX}/releases-prune-ok-4.log"; fail "KEEP=3 的第四次升级失败"; }
PRUNE_NAMES="$(ls "${PRUNE_OK}/opt/pierwave/releases" | LC_ALL=C sort | tr '\n' ' ')"
[ "${PRUNE_NAMES}" = "v0.18.0 v0.19.0 v0.3.0 " ] \
  || fail "多次升级后没有按 KEEP=3 保留最近版本：${PRUNE_NAMES}"
[ "$(readlink "${PRUNE_OK}/opt/pierwave/current")" = "${PRUNE_OK}/opt/pierwave/releases/v0.19.0" ] \
  || fail "多次升级后 current 不是最新版本"
[ -x "${PRUNE_OK}/opt/pierwave/releases/v0.18.0/pierwave-master" ] \
  || fail "多次升级后上一版本目录不可用"
grep -q 'Release directories kept' "${SANDBOX}/releases-prune-ok-4.log" \
  || fail "成功升级没有记录版本目录保留结果"
pass "多次升级后只保留 KEEP 个最近版本，current 与回滚目标可用"

echo "--- releases 清理：同版本 sha 目录计数，符号链接与未知名称目录不误删 ---"
PRUNE_EDGE="$(fresh_prefix releases-prune-edge)"
run_installer_at "${PRUNE_EDGE}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-prune-edge" \
  >/dev/null 2>&1 || fail "releases 边界清理用例的初始安装失败"
EDGE_RELEASES="${PRUNE_EDGE}/opt/pierwave/releases"
for EDGE_SUFFIX in aaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbb cccccccccccccccc; do
  mkdir -p "${EDGE_RELEASES}/v0.1.1-${EDGE_SUFFIX}"
  printf '%s\n' "${EDGE_SUFFIX}" > "${EDGE_RELEASES}/v0.1.1-${EDGE_SUFFIX}/marker"
done
mkdir -p "${EDGE_RELEASES}/not-a-release"
printf 'keep\n' > "${EDGE_RELEASES}/not-a-release/marker"
mkdir -p "${EDGE_RELEASES}/v0.1.2 bad"
printf 'keep\n' > "${EDGE_RELEASES}/v0.1.2 bad/marker"
mkdir -p "${SANDBOX}/release-prune-symlink-target"
printf 'keep\n' > "${SANDBOX}/release-prune-symlink-target/marker"
ln -s "${SANDBOX}/release-prune-symlink-target" "${EDGE_RELEASES}/v0.99.0"
RUN_RELEASE_KEEP=3 run_installer_at "${PRUNE_EDGE}" "${OPENSSL_BIN}" upgrade --version v0.2.0 \
  > "${SANDBOX}/releases-prune-edge.log" 2>&1 \
  || { cat "${SANDBOX}/releases-prune-edge.log"; fail "releases 边界清理升级失败"; }
[ -x "${EDGE_RELEASES}/v0.1.0/pierwave-master" ] \
  || fail "边界清理删除了回滚所需的 v0.1.0"
[ -d "${EDGE_RELEASES}/v0.1.1-cccccccccccccccc" ] \
  || fail "同版本的最新 sha 目录没有保留"
[ ! -e "${EDGE_RELEASES}/v0.1.1-aaaaaaaaaaaaaaaa" ] \
  || fail "超出 KEEP 的同版本 sha 目录没有删除"
[ ! -e "${EDGE_RELEASES}/v0.1.1-bbbbbbbbbbbbbbbb" ] \
  || fail "超出 KEEP 的同版本 sha 目录没有删除"
[ -d "${EDGE_RELEASES}/not-a-release" ] \
  || fail "无法识别版本的目录被误删"
[ -d "${EDGE_RELEASES}/v0.1.2 bad" ] \
  || fail "非法名称的目录被误删"
[ -L "${EDGE_RELEASES}/v0.99.0" ] && [ -d "${SANDBOX}/release-prune-symlink-target" ] \
  || fail "清理跟随或删除了符号链接目标"
[ -f "${SANDBOX}/release-prune-symlink-target/marker" ] \
  || fail "符号链接目标内容被清理破坏"
pass "同版本 sha 目录按版本计数清理；符号链接与未知/非法名称目录保持不动"

echo "--- releases 清理：非法 KEEP 告警并回落 5 ---"
KEEP_INDEX=0
for KEEP_VALUE in "abc" "0" "-1" "000"; do
  KEEP_INDEX=$((KEEP_INDEX + 1))
  RKI="$(fresh_prefix "releases-keep-invalid-${KEEP_INDEX}")"
  run_installer_at "${RKI}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-release-keep" \
    >/dev/null 2>&1 || fail "非法 RELEASE_KEEP=${KEEP_VALUE} 用例的初始安装失败"
  for KEEP_N in 1 2 3 4 5 6 7; do
    mkdir -p "${RKI}/opt/pierwave/releases/v0.1.${KEEP_N}"
  done
  RUN_RELEASE_KEEP="${KEEP_VALUE}" run_installer_at "${RKI}" "${OPENSSL_BIN}" upgrade --version v0.2.0 \
    > "${SANDBOX}/releases-keep-invalid-${KEEP_INDEX}.log" 2>&1 \
    || { cat "${SANDBOX}/releases-keep-invalid-${KEEP_INDEX}.log"; fail "RELEASE_KEEP=${KEEP_VALUE} 时升级失败"; }
  grep -q 'PIERWAVE_RELEASE_KEEP' "${SANDBOX}/releases-keep-invalid-${KEEP_INDEX}.log" \
    || fail "RELEASE_KEEP=${KEEP_VALUE} 没有告警"
  if grep -q 'integer expression expected' "${SANDBOX}/releases-keep-invalid-${KEEP_INDEX}.log"; then
    fail "RELEASE_KEEP=${KEEP_VALUE} 触发了算术错误"
  fi
  RKI_KEPT="$(ls -d "${RKI}"/opt/pierwave/releases/* 2>/dev/null | wc -l | tr -d ' ')"
  [ "${RKI_KEPT}" = "5" ] || fail "RELEASE_KEEP=${KEEP_VALUE} 未回落到 5（实际保留 ${RKI_KEPT} 个）"
  [ -x "${RKI}/opt/pierwave/releases/v0.1.0/pierwave-master" ] \
    || fail "RELEASE_KEEP=${KEEP_VALUE} 清理误删回滚目标"
  [ "$(readlink "${RKI}/opt/pierwave/current")" = "${RKI}/opt/pierwave/releases/v0.2.0" ] \
    || fail "RELEASE_KEEP=${KEEP_VALUE} 清理破坏了 current"
done
pass "RELEASE_KEEP 非数字 / 0 / 负数 / 全零告警后回落 5，但 current 与回滚目标不受影响"

echo "--- releases 清理失败只 warn，不影响升级成功 ---"
PRUNE_FAIL="$(fresh_prefix releases-prune-failure)"
run_installer_at "${PRUNE_FAIL}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-prune-fail" \
  >/dev/null 2>&1 || fail "清理失败用例的初始安装失败"
PRUNE_LOCKED="${PRUNE_FAIL}/opt/pierwave/releases/v0.1.5-locked"
mkdir -p "${PRUNE_LOCKED}/sub"
printf 'locked\n' > "${PRUNE_LOCKED}/sub/file"
chmod 555 "${PRUNE_LOCKED}/sub"
if ! RUN_RELEASE_KEEP=1 run_installer_at "${PRUNE_FAIL}" "${OPENSSL_BIN}" upgrade --version v0.2.0 \
     > "${SANDBOX}/releases-prune-failure.log" 2>&1; then
  chmod -R u+rwX "${PRUNE_LOCKED}" 2>/dev/null || true
  cat "${SANDBOX}/releases-prune-failure.log"
  fail "版本目录清理失败不应导致升级失败"
fi
chmod -R u+rwX "${PRUNE_LOCKED}" 2>/dev/null || true
grep -q 'Could not remove old release directory' "${SANDBOX}/releases-prune-failure.log" \
  || fail "清理失败没有只发告警"
grep -q 'Upgrade finished' "${SANDBOX}/releases-prune-failure.log" \
  || fail "清理失败时升级没有完成"
[ "$(readlink "${PRUNE_FAIL}/opt/pierwave/current")" = "${PRUNE_FAIL}/opt/pierwave/releases/v0.2.0" ] \
  || fail "清理失败后 current 不正确"
[ -d "${PRUNE_LOCKED}" ] || fail "清理失败后目录应保持原样（而不是假装成功）"
rm -rf "${PRUNE_LOCKED}" 2>/dev/null || true
pass "版本目录清理失败只 warn，升级仍成功且 current 正常"

echo "--- 安装锁：持锁时第二次 upgrade 快速失败（双语），释放后可继续 ---"
LOCKP="$(fresh_prefix install-lock)"
run_installer_at "${LOCKP}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-install-lock" \
  >/dev/null 2>&1 || fail "安装锁用例的初始安装失败"
LOCK_DIR="${LOCKP}/opt/pierwave/.install-lock.d"
[ ! -e "${LOCK_DIR}" ] || fail "成功安装后 mkdir 锁目录没有释放"
mkdir -p "${LOCK_DIR}"
chmod 700 "${LOCK_DIR}"
sleep 30 &
LOCK_HOLDER_PID=$!
printf '%s\n' "${LOCK_HOLDER_PID}" > "${LOCK_DIR}/pid"
chmod 600 "${LOCK_DIR}/pid"
LOCK_BEFORE_CURRENT="$(readlink "${LOCKP}/opt/pierwave/current")"
LOCK_REJECT_RC=0
RUN_INSTALL_LOCK_MODE=mkdir run_installer_at "${LOCKP}" "${OPENSSL_BIN}" upgrade --version v0.2.0 \
  > "${SANDBOX}/install-lock-held.log" 2>&1 || LOCK_REJECT_RC=$?
kill "${LOCK_HOLDER_PID}" 2>/dev/null || true
wait "${LOCK_HOLDER_PID}" 2>/dev/null || true
[ "${LOCK_REJECT_RC}" != "0" ] || fail "持锁时第二次 upgrade 居然成功"
grep -q 'already running' "${SANDBOX}/install-lock-held.log" \
  || fail "持锁拒绝没有英文提示"
grep -q '另一个 PierWave 安装/升级任务正在运行' "${SANDBOX}/install-lock-held.log" \
  || fail "持锁拒绝没有中文提示"
grep -q "PID ${LOCK_HOLDER_PID}" "${SANDBOX}/install-lock-held.log" \
  || fail "持锁拒绝没有给出持锁 PID"
[ "$(readlink "${LOCKP}/opt/pierwave/current")" = "${LOCK_BEFORE_CURRENT}" ] \
  || fail "持锁拒绝时仍改动了 current"
[ ! -e "${LOCKP}/opt/pierwave/releases/v0.2.0" ] \
  || fail "持锁拒绝时仍写入了新版本目录"
[ -f "${LOCK_DIR}/pid" ] || fail "被拒绝的安装器删掉了别人的锁"
RUN_INSTALL_LOCK_MODE=mkdir run_installer_at "${LOCKP}" "${OPENSSL_BIN}" upgrade --version v0.2.0 \
  > "${SANDBOX}/install-lock-stale.log" 2>&1 \
  || { cat "${SANDBOX}/install-lock-stale.log"; fail "死 PID 残留锁阻塞了后续 upgrade"; }
grep -q 'Removing stale install lock' "${SANDBOX}/install-lock-stale.log" \
  || fail "死 PID 残留锁没有自动清除"
[ ! -e "${LOCK_DIR}" ] || fail "升级成功后 mkdir 锁目录没有释放"
[ "$(readlink "${LOCKP}/opt/pierwave/current")" = "${LOCKP}/opt/pierwave/releases/v0.2.0" ] \
  || fail "残留锁清除后 upgrade 没有成功"
pass "持锁第二次 upgrade 快速失败并给出双语提示；死 PID 残留锁自动清除后可继续"

echo "--- 安装锁：无 PID 的残留 mkdir 锁不永久阻塞 ---"
mkdir -p "${LOCK_DIR}"
chmod 700 "${LOCK_DIR}"
RUN_INSTALL_LOCK_MODE=mkdir run_installer_at "${LOCKP}" "${OPENSSL_BIN}" upgrade --version v0.3.0 \
  > "${SANDBOX}/install-lock-nopid.log" 2>&1 \
  || { cat "${SANDBOX}/install-lock-nopid.log"; fail "无 PID 的残留 mkdir 锁导致 upgrade 永久阻塞"; }
grep -q 'no valid owner PID' "${SANDBOX}/install-lock-nopid.log" \
  || fail "无 PID 的残留锁没有告警并清除"
[ ! -e "${LOCK_DIR}" ] || fail "无 PID 的残留锁在成功后没有释放"
[ "$(readlink "${LOCKP}/opt/pierwave/current")" = "${LOCKP}/opt/pierwave/releases/v0.3.0" ] \
  || fail "无 PID 残留锁清除后 upgrade 没有成功"
pass "无 PID 的残留 mkdir 锁等待短暂 owner 窗口后自动清除，不永久阻塞"

echo "--- 安装锁：失败退出后释放，下一次 upgrade 可继续 ---"
if RUN_INSTALL_LOCK_MODE=mkdir run_installer_at "${LOCKP}" "${OPENSSL_BIN}" upgrade --version v0.4.0 \
   > "${SANDBOX}/install-lock-failure.log" 2>&1; then
  cat "${SANDBOX}/install-lock-failure.log"
  fail "缺签名的 upgrade 居然成功"
fi
[ ! -e "${LOCK_DIR}" ] || fail "失败退出后 mkdir 锁目录没有释放"
RUN_INSTALL_LOCK_MODE=mkdir run_installer_at "${LOCKP}" "${OPENSSL_BIN}" upgrade --version v0.18.0 \
  > "${SANDBOX}/install-lock-after-failure.log" 2>&1 \
  || { cat "${SANDBOX}/install-lock-after-failure.log"; fail "失败退出后的残留锁阻塞了后续 upgrade"; }
[ "$(readlink "${LOCKP}/opt/pierwave/current")" = "${LOCKP}/opt/pierwave/releases/v0.18.0" ] \
  || fail "失败退出后释放锁的 upgrade 没有成功"
[ ! -e "${LOCK_DIR}" ] || fail "成功升级后 mkdir 锁目录没有释放"
pass "失败退出（trap）释放锁，随后 upgrade 可继续成功"

if [ "$(uname -s)" = "Linux" ] && command -v flock >/dev/null 2>&1; then
  echo "--- 安装锁：flock 持锁时第二次 upgrade 失败，释放后可继续 ---"
  LOCKF="$(fresh_prefix install-lock-flock)"
  RUN_INSTALL_LOCK_MODE=flock run_installer_at "${LOCKF}" "${OPENSSL_BIN}" install --version v0.1.0 \
    --admin-password "pw-install-lock-flock" >/dev/null 2>&1 \
    || fail "flock 锁用例的初始安装失败"
  LOCKF_FILE="${LOCKF}/opt/pierwave/.install.lock"
  [ -f "${LOCKF_FILE}" ] || fail "flock 模式没有创建锁文件"
  LOCKF_READY="${SANDBOX}/install-lock-flock-ready"
  rm -f "${LOCKF_READY}"
  (
    exec 9>>"${LOCKF_FILE}"
    flock -n 9 || exit 1
    printf '%s\n' "${BASHPID:-$$}" > "${LOCKF_FILE}"
    : > "${LOCKF_READY}"
    sleep 30
  ) &
  LOCKF_HOLDER=$!
  LOCKF_READY_TRIES=0
  while [ ! -e "${LOCKF_READY}" ] && [ "${LOCKF_READY_TRIES}" -lt 100 ]; do
    sleep 0.05
    LOCKF_READY_TRIES=$((LOCKF_READY_TRIES + 1))
  done
  [ -e "${LOCKF_READY}" ] || fail "flock 持锁辅助进程没有拿到锁"
  LOCKF_REJECT_RC=0
  RUN_INSTALL_LOCK_MODE=flock run_installer_at "${LOCKF}" "${OPENSSL_BIN}" upgrade --version v0.2.0 \
    > "${SANDBOX}/install-lock-flock-held.log" 2>&1 || LOCKF_REJECT_RC=$?
  kill "${LOCKF_HOLDER}" 2>/dev/null || true
  wait "${LOCKF_HOLDER}" 2>/dev/null || true
  [ "${LOCKF_REJECT_RC}" != "0" ] || fail "flock 持锁时第二次 upgrade 居然成功"
  grep -q 'already running' "${SANDBOX}/install-lock-flock-held.log" \
    || fail "flock 持锁拒绝没有英文提示"
  grep -q '另一个 PierWave 安装/升级任务正在运行' "${SANDBOX}/install-lock-flock-held.log" \
    || fail "flock 持锁拒绝没有中文提示"
  RUN_INSTALL_LOCK_MODE=flock run_installer_at "${LOCKF}" "${OPENSSL_BIN}" upgrade --version v0.2.0 \
    > "${SANDBOX}/install-lock-flock-released.log" 2>&1 \
    || { cat "${SANDBOX}/install-lock-flock-held.log"; fail "flock 释放后 upgrade 失败"; }
  [ "$(readlink "${LOCKF}/opt/pierwave/current")" = "${LOCKF}/opt/pierwave/releases/v0.2.0" ] \
    || fail "flock 释放后 upgrade 没有成功"
  pass "flock 持锁时第二次 upgrade 快速失败（双语），进程退出释放锁后可继续"
else
  echo "  SKIP flock 锁用例（当前系统没有 flock；mkdir fallback 用例已覆盖）"
fi

echo "--- uninstall：默认保留数据目录 ---"
mkdir -p "${PREFIX}/var/lib/pierwave"
echo "keep-me" > "${PREFIX}/var/lib/pierwave/pierwave.db"
run_installer uninstall >/dev/null 2>&1 || fail "uninstall 失败"
[ ! -f "${PREFIX}/usr/local/bin/pierwave-master" ] || fail "二进制没删"
[ ! -L "${PREFIX}/usr/local/bin/pierwave-master" ] || fail "BIN_PATH 符号链接没删"
[ ! -e "${PREFIX}/opt/pierwave/current" ] || fail "current 符号链接没删"
[ ! -e "${PREFIX}/opt/pierwave/releases" ] || fail "releases 版本目录没删"
[ ! -f "${PREFIX}/etc/systemd/system/pierwave-master.service" ] || fail "unit 没删"
[ ! -e "${PREFIX}/opt/pierwave/web" ] || fail "前端没删"
[ ! -e "${PREFIX}/opt/pierwave/agent-dist" ] || fail "Agent 分发没删"
[ ! -e "${PREFIX}/opt/pierwave/.install.lock" ] || fail "安装锁文件没删"
[ ! -e "${PREFIX}/opt/pierwave/.install-lock.d" ] || fail "mkdir 锁目录没删"
[ -f "${PREFIX}/var/lib/pierwave/pierwave.db" ] || fail "数据目录被误删了"
pass "卸载移除 BIN 符号链接 / current / releases / 前端 / Agent 分发但保留数据"

echo "--- 卸载保留数据后重装：不再打印不会生效的一次性管理员密码 ---"
REINSTALL="$(fresh_prefix reinstall-existing-data)"
run_installer_at "${REINSTALL}" "${OPENSSL_BIN}" install --version v0.2.0 \
  --admin-password "original-admin-pw" >/dev/null 2>&1 \
  || fail "重装用例的初始安装失败"
printf 'existing-database\n' > "${REINSTALL}/var/lib/pierwave/pierwave.db"
run_installer_at "${REINSTALL}" "${OPENSSL_BIN}" uninstall >/dev/null 2>&1 \
  || fail "重装用例的卸载失败"
[ -f "${REINSTALL}/var/lib/pierwave/pierwave.db" ] || fail "卸载误删了数据库"
[ ! -e "${REINSTALL}/etc/pierwave/pierwave.env" ] || fail "卸载应删除 env 文件"
run_installer_at "${REINSTALL}" "${OPENSSL_BIN}" install --version v0.2.0 \
  > "${SANDBOX}/reinstall-existing.log" 2>&1 \
  || { cat "${SANDBOX}/reinstall-existing.log"; fail "保留数据重装失败"; }
[ -f "${REINSTALL}/etc/pierwave/pierwave.env" ] || fail "重装没有生成 env 文件"
grep -q 'already contains users' "${SANDBOX}/reinstall-existing.log" \
  || fail "已有数据重装没有提示数据库已有用户：$(tail -20 "${SANDBOX}/reinstall-existing.log")"
grep -q 'existing administrator' "${SANDBOX}/reinstall-existing.log" \
  || fail "已有数据重装没有提示使用已有管理员"
if grep -q 'Generated admin password' "${SANDBOX}/reinstall-existing.log"; then
  fail "已有数据时仍然打印了一次性密码"
fi
grep -q 'PIERWAVE_ADMIN_PASSWORD only applies' "${SANDBOX}/reinstall-existing.log" \
  || fail "没有说明 env 密码只对首次建库生效"
run_installer_at "${REINSTALL}" "${OPENSSL_BIN}" uninstall >/dev/null 2>&1 \
  || fail "重装用例的再次卸载失败"
run_installer_at "${REINSTALL}" "${OPENSSL_BIN}" install --version v0.2.0 \
  --admin-password "ignored-new-pw" > "${SANDBOX}/reinstall-explicit.log" 2>&1 \
  || { cat "${SANDBOX}/reinstall-explicit.log"; fail "已有数据重装（显式密码）失败"; }
if grep -q 'Generated admin password\|ignored-new-pw' "${SANDBOX}/reinstall-explicit.log"; then
  fail "已有数据时显式 --admin-password 被误报为生效密码"
fi
grep -q 'Ignoring --admin-password' "${SANDBOX}/reinstall-explicit.log" \
  || fail "已有数据时没有说明 --admin-password 不会重置密码"
pass "已有数据重装只提示使用已有管理员，不再打印一次性密码"

echo "--- 已有数据重装：短 --admin-password 被忽略，env 不保留无效密码 ---"
SHORT_REINSTALL="$(fresh_prefix reinstall-short-password)"
run_installer_at "${SHORT_REINSTALL}" "${OPENSSL_BIN}" install --version v0.2.0 \
  --admin-password "original-admin-pw" >/dev/null 2>&1 \
  || fail "重装短密码用例的初始安装失败"
printf 'existing-database\n' > "${SHORT_REINSTALL}/var/lib/pierwave/pierwave.db"
run_installer_at "${SHORT_REINSTALL}" "${OPENSSL_BIN}" uninstall >/dev/null 2>&1 \
  || fail "重装短密码用例的卸载失败"
run_installer_at "${SHORT_REINSTALL}" "${OPENSSL_BIN}" install --version v0.2.0 \
  --admin-password "1234567" > "${SANDBOX}/reinstall-short-password.log" 2>&1 \
  || { cat "${SANDBOX}/reinstall-short-password.log"; fail "已有数据重装被短 --admin-password 阻断"; }
grep -q 'shorter than 8 characters and is not kept' "${SANDBOX}/reinstall-short-password.log" \
  || fail "已有数据重装没有提示无效 --admin-password 未被保留"
ENV_PW="$(sed -n 's/^PIERWAVE_ADMIN_PASSWORD=//p' "${SHORT_REINSTALL}/etc/pierwave/pierwave.env")"
[ -n "${ENV_PW}" ] || fail "重装后的 env 没有管理员密码行"
[ "${#ENV_PW}" -ge 8 ] || fail "重装后的 env 保留了不足 8 位的密码（长度 ${#ENV_PW}）"
[ "${ENV_PW}" != "1234567" ] || fail "重装后的 env 保留了无效的 --admin-password"
if grep -q 'Generated admin password' "${SANDBOX}/reinstall-short-password.log"; then
  fail "已有数据时不应打印不会生效的密码"
fi
pass "已有数据重装忽略短密码，env 写入合法随机占位且不打印"

echo "--- 已有安装 / 数据库上重跑 install：先快照旧 DB 与配置，成功后保留 install-* 快照 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  ISNAP="$(fresh_prefix install-existing-snapshot)"
  run_installer_at "${ISNAP}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "install-orig-pw" \
    >/dev/null 2>&1 || fail "install 快照用例的初始安装失败"
  make_upgrade_db "${ISNAP}/var/lib/pierwave/pierwave.db" "install-old-data"
  cp -f "${ISNAP}/etc/pierwave/pierwave.env" "${SANDBOX}/install-existing-env.before"
  run_installer_at "${ISNAP}" "${OPENSSL_BIN}" install --version v0.3.0 --admin-password "install-ignored-pw" \
    > "${SANDBOX}/install-existing-snapshot.log" 2>&1 \
    || { cat "${SANDBOX}/install-existing-snapshot.log"; fail "已有安装上重跑 install 失败"; }
  [ "$("${ISNAP}/usr/local/bin/pierwave-master")" = "newest-binary" ] \
    || fail "已有安装重跑 install 没有更新二进制"
  grep -q 'PIERWAVE_ADMIN_PASSWORD=install-orig-pw' "${ISNAP}/etc/pierwave/pierwave.env" \
    || fail "已有安装重跑 install 覆盖了已有密码"
  if grep -q 'install-ignored-pw' "${ISNAP}/etc/pierwave/pierwave.env"; then
    fail "已有安装重跑 install 使用了新的 --admin-password"
  fi
  grep -q 'Existing installation detected' "${SANDBOX}/install-existing-snapshot.log" \
    || fail "已有安装重跑 install 没有报告检测到已有安装"
  grep -q 'Install snapshot: ' "${SANDBOX}/install-existing-snapshot.log" \
    || fail "已有安装重跑 install 没有报告快照路径"
  grep -q 'Install snapshot kept at' "${SANDBOX}/install-existing-snapshot.log" \
    || fail "已有安装重跑 install 成功后没有说明快照保留策略"
  ISNAP_DIR="$(ls -d "${ISNAP}"/opt/pierwave/backups/install-* | LC_ALL=C sort | tail -1)"
  [ -f "${ISNAP_DIR}/pierwave.db" ] || fail "install-* 快照里没有旧数据库"
  [ "$(sqlite_rows "${ISNAP_DIR}/pierwave.db" 'SELECT name FROM users')" = "install-old-data" ] \
    || fail "install-* 快照里的数据库不是重装前的数据"
  [ -f "${ISNAP_DIR}/pierwave.env" ] || fail "install-* 快照里没有旧配置"
  cmp -s "${ISNAP_DIR}/pierwave.env" "${SANDBOX}/install-existing-env.before" \
    || fail "install-* 快照里的配置与原配置不一致"
  grep -q 'operation=install' "${ISNAP_DIR}/meta.txt" || fail "meta 没有记录 operation=install"
  grep -q 'config_present=1' "${ISNAP_DIR}/meta.txt" || fail "meta 没有记录配置快照"
  grep -q 'from_version=0.1.0' "${ISNAP_DIR}/meta.txt" || fail "meta 没有记录重装前版本"
  [ "$(mode_of "${ISNAP_DIR}/pierwave.db")" = "600" ] || fail "install 快照数据库权限不是 600"
  [ "$(mode_of "${ISNAP_DIR}/pierwave.env")" = "600" ] || fail "install 快照配置权限不是 600"
  pass "已有安装重跑 install 前快照旧 DB 与配置，成功后保留 install-* 快照"
else
  echo "  SKIP 已有安装重跑 install 快照用例（缺少 python3）"
fi

echo "--- 已有安装上 install 快照失败：拒绝安装，现有安装与数据库保持不变 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  IFAIL="$(fresh_prefix install-existing-snapshot-fail)"
  run_installer_at "${IFAIL}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "install-fail-pw" \
    >/dev/null 2>&1 || fail "install 快照失败用例的初始安装失败"
  make_upgrade_db "${IFAIL}/var/lib/pierwave/pierwave.db" "must-survive-install"
  cp -f "${IFAIL}/etc/pierwave/pierwave.env" "${SANDBOX}/install-fail-env.before"
  : > "${IFAIL}/opt/pierwave/backups"
  if run_installer_at "${IFAIL}" "${OPENSSL_BIN}" install --version v0.3.0 \
     > "${SANDBOX}/install-snapshot-fail.log" 2>&1; then
    cat "${SANDBOX}/install-snapshot-fail.log"
    fail "install 快照失败时居然继续"
  fi
  grep -q 'Install aborted' "${SANDBOX}/install-snapshot-fail.log" \
    || { cat "${SANDBOX}/install-snapshot-fail.log"; fail "install 快照失败没有明确拒绝"; }
  grep -qi 'not changed\|未改动' "${SANDBOX}/install-snapshot-fail.log" \
    || fail "install 快照失败没有说明现有安装未改动"
  [ "$("${IFAIL}/usr/local/bin/pierwave-master")" = "old-binary" ] \
    || fail "install 快照失败后二进制被替换"
  grep -q 'v0.1.0' "${IFAIL}/opt/pierwave/web/dist/index.html" \
    || fail "install 快照失败后前端被替换"
  cmp -s "${IFAIL}/etc/pierwave/pierwave.env" "${SANDBOX}/install-fail-env.before" \
    || fail "install 快照失败后配置被改动"
  [ "$(sqlite_rows "${IFAIL}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "must-survive-install" ] \
    || fail "install 快照失败后数据库被改动"
  pass "已有安装上 install 快照失败会拒绝安装，现有二进制 / 配置 / 数据库保持不变"
else
  echo "  SKIP install 快照失败用例（缺少 python3）"
fi

echo "--- 已有 DB 重跑 install 兼容失败：保留数据库，回滚二进制 / 配置并保留快照 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  IRBK="$(fresh_prefix install-existing-rollback)"
  run_installer_at "${IRBK}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "install-rb-pw" \
    >/dev/null 2>&1 || fail "install 回滚用例的初始安装失败"
  make_upgrade_db "${IRBK}/var/lib/pierwave/pierwave.db" "old-install-data"
  cp -f "${IRBK}/etc/pierwave/pierwave.env" "${SANDBOX}/install-rollback-env.before"
  IRBK_STATE="${SANDBOX}/install-rollback-health.state"
  printf 'ok\n' > "${IRBK_STATE}"
  IRBK_HOOK="${SANDBOX}/install-rollback-hook.sh"
  make_migration_hook "${IRBK_HOOK}" "${IRBK}" "${IRBK_STATE}" 0 "${IRBK}/etc/pierwave/pierwave.env"
  start_health_server "ok" "${IRBK_STATE}" || fail "install 回滚用例的 health fixture 启动失败"
  : > "${SYSTEMCTL_LOG}"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_SYSTEMCTL_HOOK="${IRBK_HOOK}" \
       run_installer_at "${IRBK}" "${OPENSSL_BIN}" install --version v0.3.0 \
       > "${SANDBOX}/install-existing-rollback.log" 2>&1; then
    stop_health_server
    cat "${SANDBOX}/install-existing-rollback.log"
    fail "已有 DB 重跑 install 健康检查失败时居然成功"
  fi
  stop_health_server
  grep -q 'rolling back' "${SANDBOX}/install-existing-rollback.log" \
    || { cat "${SANDBOX}/install-existing-rollback.log"; fail "已有 DB 重跑 install 失败没有触发回滚"; }
  grep -q 'Rolled back to the previous installation' "${SANDBOX}/install-existing-rollback.log" \
    || { cat "${SANDBOX}/install-existing-rollback.log"; fail "已有 DB 重跑 install 回滚后旧版本没有恢复健康"; }
  [ "$("${IRBK}/usr/local/bin/pierwave-master")" = "old-binary" ] \
    || fail "install 回滚后二进制不是旧版本"
  [ "$(unit_enabled_state "${IRBK}")" = "enabled" ] \
    || fail "install 兼容失败不应禁用 unit"
  if grep -q '^disable pierwave-master$' "${SYSTEMCTL_LOG}"; then
    fail "install 兼容失败误调用了 systemctl disable"
  fi
  grep -q 'v0.1.0' "${IRBK}/opt/pierwave/web/dist/index.html" \
    || fail "install 回滚后前端不是旧版本"
  cmp -s "${IRBK}/etc/pierwave/pierwave.env" "${SANDBOX}/install-rollback-env.before" \
    || fail "install 回滚后配置没有恢复为旧版本"
  [ "$(sqlite_rows "${IRBK}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || fail "install 兼容回滚后数据库应保留迁移后的数据"
  [ -n "$(sqlite_rows "${IRBK}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "install 兼容回滚后数据库应保留新版本迁移表"
  IRBK_DIR="$(ls -d "${IRBK}"/opt/pierwave/backups/install-* | LC_ALL=C sort | tail -1)"
  [ -f "${IRBK_DIR}/pierwave.db" ] || fail "install 回滚没有保留重装前数据库快照"
  [ "$(sqlite_rows "${IRBK_DIR}/pierwave.db" 'SELECT name FROM users')" = "old-install-data" ] \
    || fail "install 回滚快照里的数据库不是重装前数据"
  [ -f "${IRBK_DIR}/pierwave.env" ] || fail "install 回滚没有保留原配置快照"
  cmp -s "${IRBK_DIR}/pierwave.env" "${SANDBOX}/install-rollback-env.before" \
    || fail "install 回滚快照里的配置不是原配置"
  [ ! -e "${IRBK_DIR}/migrated.db" ] || fail "install 兼容回滚未恢复数据库时不应生成 migrated.db"
  grep -q 'Database kept at' "${SANDBOX}/install-existing-rollback.log" \
    || fail "install 兼容回滚提示没有说明数据库保留"
  grep -q '数据库保留' "${SANDBOX}/install-existing-rollback.log" \
    || fail "install 兼容回滚提示没有中文说明数据库保留"
  grep -q 'NOT auto-restored' "${SANDBOX}/install-existing-rollback.log" \
    || fail "install 兼容回滚提示没有说明快照未自动恢复"
  grep -q -- '--restore-db' "${SANDBOX}/install-existing-rollback.log" \
    || fail "install 兼容回滚提示没有告诉操作者可用 --restore-db"
  if grep -q 'Rollback restored the pre-install database snapshot' "${SANDBOX}/install-existing-rollback.log"; then
    fail "未带 --restore-db 的 install 兼容回滚居然恢复了数据库快照"
  fi
  pass "已有 DB 重跑 install 兼容失败：保留数据库，回滚二进制 / 配置，快照保留待 --restore-db"
else
  echo "  SKIP 已有 DB 重跑 install 回滚用例（缺少 python3）"
fi

echo "--- 覆盖 install 的 breaking 无 --maintenance：在改动前拒绝 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  IBNO="$(fresh_prefix install-breaking-refuse)"
  run_installer_at "${IBNO}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-install-breaking" \
    >/dev/null 2>&1 || fail "install breaking 拒绝用例的初始安装失败"
  make_upgrade_db "${IBNO}/var/lib/pierwave/pierwave.db" "keep-install-breaking-refuse"
  cp -f "${IBNO}/etc/pierwave/pierwave.env" "${SANDBOX}/install-breaking-refuse-env.before"
  : > "${SYSTEMCTL_LOG}"
  if run_installer_at "${IBNO}" "${OPENSSL_BIN}" install --version v0.10.0 \
     > "${SANDBOX}/install-breaking-refuse.log" 2>&1; then
    cat "${SANDBOX}/install-breaking-refuse.log"
    fail "覆盖 install 的 breaking 没有 --maintenance 居然继续"
  fi
  grep -q 'Schema compatibility probe' "${SANDBOX}/install-breaking-refuse.log" \
    || fail "install breaking 拒绝用例没有记录 schema 探测结果"
  grep -q 'maintenance' "${SANDBOX}/install-breaking-refuse.log" \
    || fail "install breaking 拒绝用例没有提示维护窗口"
  grep -q -- '--maintenance' "${SANDBOX}/install-breaking-refuse.log" \
    || fail "install breaking 拒绝用例没有给出 --maintenance 选项"
  [ "$("${IBNO}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "install breaking 被拒绝后二进制被替换"
  [ "$(sqlite_rows "${IBNO}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "keep-install-breaking-refuse" ] \
    || fail "install breaking 被拒绝后数据库被改动"
  cmp -s "${IBNO}/etc/pierwave/pierwave.env" "${SANDBOX}/install-breaking-refuse-env.before" \
    || fail "install breaking 被拒绝后配置被改动"
  if ls -d "${IBNO}"/opt/pierwave/backups/install-* >/dev/null 2>&1; then
    fail "install breaking 被拒绝前不应创建 install 快照"
  fi
  if grep -Eq '^(restart|stop) pierwave-master' "${SYSTEMCTL_LOG}"; then
    fail "install breaking 被拒绝时不应停止/重启服务"
  fi
  pass "已有安装上 install 遇到 breaking 同样必须 --maintenance，否则改动前拒绝"
else
  echo "  SKIP install breaking 拒绝用例（缺少 python3）"
fi

echo "--- 覆盖 install breaking + --maintenance + --restore-db：失败时显式恢复快照并重启旧二进制 ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  IBR="$(fresh_prefix install-breaking-restore)"
  run_installer_at "${IBR}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-install-br-restore" \
    >/dev/null 2>&1 || fail "install breaking --restore-db 用例的初始安装失败"
  make_upgrade_db "${IBR}/var/lib/pierwave/pierwave.db" "old-install-data"
  cp -f "${IBR}/etc/pierwave/pierwave.env" "${SANDBOX}/install-br-restore-env.before"
  IBR_STATE="${SANDBOX}/install-breaking-restore-health.state"
  printf 'ok\n' > "${IBR_STATE}"
  IBR_HOOK="${SANDBOX}/install-breaking-restore-hook.sh"
  make_migration_hook "${IBR_HOOK}" "${IBR}" "${IBR_STATE}" 0 "${IBR}/etc/pierwave/pierwave.env" "breaking-binary"
  start_health_server "ok" "${IBR_STATE}" || fail "install breaking --restore-db 用例的 health fixture 启动失败"
  : > "${SYSTEMCTL_LOG}"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_SYSTEMCTL_HOOK="${IBR_HOOK}" \
       run_installer_at "${IBR}" "${OPENSSL_BIN}" install --version v0.10.0 --maintenance --restore-db \
       > "${SANDBOX}/install-breaking-restore.log" 2>&1; then
    stop_health_server
    cat "${SANDBOX}/install-breaking-restore.log"
    fail "install breaking + --maintenance + --restore-db 健康失败居然成功"
  fi
  stop_health_server
  grep -q 'Maintenance mode: stopping' "${SANDBOX}/install-breaking-restore.log" \
    || { cat "${SANDBOX}/install-breaking-restore.log"; fail "install 维护模式没有先停服务再做快照"; }
  grep -q 'DATA LOSS CONFIRMED' "${SANDBOX}/install-breaking-restore.log" \
    || { cat "${SANDBOX}/install-breaking-restore.log"; fail "install breaking + --restore-db 没有数据丢失确认"; }
  grep -q 'Writes made after that snapshot are lost' "${SANDBOX}/install-breaking-restore.log" \
    || fail "install breaking + --restore-db 没有说明写入会丢失（英文）"
  grep -q '快照之后的写入会丢失' "${SANDBOX}/install-breaking-restore.log" \
    || fail "install breaking + --restore-db 没有说明写入会丢失（中文）"
  grep -q 'Rolled back to the previous installation' "${SANDBOX}/install-breaking-restore.log" \
    || fail "install breaking + --restore-db 回滚后旧版本没有恢复健康"
  [ "$("${IBR}/usr/local/bin/pierwave-master")" = "old-binary" ] || fail "install breaking + --restore-db 后二进制不是旧版本"
  cmp -s "${IBR}/etc/pierwave/pierwave.env" "${SANDBOX}/install-br-restore-env.before" \
    || fail "install breaking + --restore-db 后配置没有恢复"
  [ "$(sqlite_rows "${IBR}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "old-install-data" ] \
    || fail "install breaking + --restore-db 没有恢复安装前数据库"
  [ -z "$(sqlite_rows "${IBR}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "install breaking + --restore-db 后仍保留迁移表"
  IBR_BAK="$(ls -d "${IBR}"/opt/pierwave/backups/install-* | LC_ALL=C sort | tail -1)"
  [ "$(sqlite_rows "${IBR_BAK}/pierwave.db" 'SELECT name FROM users')" = "old-install-data" ] \
    || fail "install breaking + --restore-db 用例快照不是安装前数据"
  [ -f "${IBR_BAK}/migrated.db" ] || fail "install breaking + --restore-db 没有保留 migrated.db"
  [ "$(sqlite_rows "${IBR_BAK}/migrated.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || fail "install breaking + --restore-db 的 migrated.db 不是迁移后数据"
  [ "$(grep -E '^(start|stop|restart) pierwave-master' "${SYSTEMCTL_LOG}" | tail -1)" = "restart pierwave-master" ] \
    || fail "install breaking + --restore-db 没有重启旧二进制"
  [ "$(unit_enabled_state "${IBR}")" = "enabled" ] \
    || fail "install breaking + --restore-db 当场恢复后 unit 不应被禁用"
  if grep -q '^disable pierwave-master$' "${SYSTEMCTL_LOG}"; then
    fail "install breaking + --restore-db 当场恢复不应禁用 unit"
  fi
  pass "覆盖 install 的 breaking + --maintenance + --restore-db 恢复快照并重启旧二进制"
else
  echo "  SKIP install breaking --restore-db 用例（缺少 python3）"
fi

echo "--- 覆盖 install breaking + --maintenance 失败默认：不恢复 DB、停服并留下安装前快照等待 --restore-db ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  IBD="$(fresh_prefix install-breaking-default)"
  run_installer_at "${IBD}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-install-br-default" \
    >/dev/null 2>&1 || fail "install breaking 默认失败用例的初始安装失败"
  make_upgrade_db "${IBD}/var/lib/pierwave/pierwave.db" "old-install-data"
  cp -f "${IBD}/etc/pierwave/pierwave.env" "${SANDBOX}/install-br-default-env.before"
  IBD_STATE="${SANDBOX}/install-breaking-default-health.state"
  printf 'ok\n' > "${IBD_STATE}"
  IBD_HOOK="${SANDBOX}/install-breaking-default-hook.sh"
  make_migration_hook "${IBD_HOOK}" "${IBD}" "${IBD_STATE}" 0 "${IBD}/etc/pierwave/pierwave.env" "breaking-binary"
  start_health_server "ok" "${IBD_STATE}" || fail "install breaking 默认失败用例的 health fixture 启动失败"
  : > "${SYSTEMCTL_LOG}"
  if RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
     RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
     RUN_SYSTEMCTL_HOOK="${IBD_HOOK}" \
       run_installer_at "${IBD}" "${OPENSSL_BIN}" install --version v0.10.0 --maintenance \
       > "${SANDBOX}/install-breaking-default.log" 2>&1; then
    stop_health_server
    cat "${SANDBOX}/install-breaking-default.log"
    fail "install breaking + --maintenance 健康失败居然成功"
  fi
  IBD_BAK="$(ls -d "${IBD}"/opt/pierwave/backups/install-* | LC_ALL=C sort | tail -1)"
  grep -q 'Breaking install failed' "${SANDBOX}/install-breaking-default.log" \
    || { stop_health_server; cat "${SANDBOX}/install-breaking-default.log"; fail "install breaking 失败没有明确报告"; }
  grep -q 'NOT restored' "${SANDBOX}/install-breaking-default.log" \
    || { stop_health_server; fail "install breaking 失败默认路径没有说明未恢复数据库"; }
  grep -q -- '--restore-db' "${SANDBOX}/install-breaking-default.log" \
    || { stop_health_server; fail "install breaking 失败默认路径没有提示 --restore-db"; }
  [ "$("${IBD}/usr/local/bin/pierwave-master")" = "old-binary" ] \
    || { stop_health_server; fail "install breaking 失败后旧二进制没有还原"; }
  cmp -s "${IBD}/etc/pierwave/pierwave.env" "${SANDBOX}/install-br-default-env.before" \
    || { stop_health_server; fail "install breaking 失败后配置没有回滚"; }
  [ "$(sqlite_rows "${IBD}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || { stop_health_server; fail "install breaking 失败默认路径不应恢复数据库"; }
  [ -f "${IBD_BAK}/migrated.db" ] \
    || { stop_health_server; fail "install breaking 失败默认路径没有保留 migrated.db"; }
  [ "$(sqlite_rows "${IBD_BAK}/migrated.db" 'SELECT name FROM users')" = "new-version-data" ] \
    || { stop_health_server; fail "install breaking 失败的 migrated.db 不是迁移后数据"; }
  [ "$(sqlite_rows "${IBD_BAK}/pierwave.db" 'SELECT name FROM users')" = "old-install-data" ] \
    || { stop_health_server; fail "install breaking 失败默认路径没有保留安装前快照"; }
  [ -f "${IBD_BAK}/restore-required" ] \
    || { stop_health_server; fail "install breaking 失败默认路径没有留下待恢复标记"; }
  [ "$(grep -E '^(start|stop|restart) pierwave-master' "${SYSTEMCTL_LOG}" | tail -1)" = "stop pierwave-master" ] \
    || { stop_health_server; fail "install breaking 失败默认路径没有保持服务停止"; }
  [ "$(unit_enabled_state "${IBD}")" = "disabled" ] \
    || { stop_health_server; fail "install breaking 失败默认路径没有禁用 unit"; }
  grep -q '^disable pierwave-master$' "${SYSTEMCTL_LOG}" \
    || { stop_health_server; fail "install breaking 失败默认路径没有调用 systemctl disable"; }
  grep -q 'Disabled pierwave-master' "${SANDBOX}/install-breaking-default.log" \
    || { stop_health_server; fail "install breaking 失败默认路径日志没有说明 unit 已禁用"; }
  grep -q 'systemctl enable pierwave-master' "${SANDBOX}/install-breaking-default.log" \
    || { stop_health_server; fail "install breaking 失败默认路径日志没有给出重新启用服务的方式"; }
  pass "覆盖 install breaking 失败默认不恢复 DB、停服并保留 migrated.db/快照/恢复提示"

  IBD_RC=0
  RUN_SKIP_HEALTH=0 RUN_HEALTH_TRIES=2 \
  RUN_HEALTH_URL="http://127.0.0.1:${HEALTH_PORT}/api/v1/health" \
  RUN_SYSTEMCTL_HOOK="${IBD_HOOK}" \
    run_installer_at "${IBD}" "${OPENSSL_BIN}" install --restore-db \
    > "${SANDBOX}/install-breaking-default-restore.log" 2>&1 || IBD_RC=$?
  stop_health_server
  if [ "${IBD_RC}" != "0" ]; then
    cat "${SANDBOX}/install-breaking-default-restore.log"
    fail "install breaking 失败后 --restore-db 恢复失败"
  fi
  grep -q 'DATA LOSS CONFIRMED' "${SANDBOX}/install-breaking-default-restore.log" \
    || fail "install 后续 --restore-db 没有明确数据丢失确认"
  [ "$(sqlite_rows "${IBD}/var/lib/pierwave/pierwave.db" 'SELECT name FROM users')" = "old-install-data" ] \
    || fail "install 后续 --restore-db 没有恢复安装前数据库"
  [ -z "$(sqlite_rows "${IBD}/var/lib/pierwave/pierwave.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")" ] \
    || fail "install 后续 --restore-db 后仍保留迁移表"
  [ ! -e "${IBD_BAK}/restore-required" ] || fail "install 后续 --restore-db 成功后没有清除恢复标记"
  [ "$(grep -E '^(start|stop|restart) pierwave-master' "${SYSTEMCTL_LOG}" | tail -1)" = "restart pierwave-master" ] \
    || fail "install 后续 --restore-db 没有重启旧二进制"
  [ "$(unit_enabled_state "${IBD}")" = "enabled" ] \
    || fail "install 后续 --restore-db 没有重新 enable unit"
  grep -q '^enable pierwave-master$' "${SYSTEMCTL_LOG}" \
    || fail "install 后续 --restore-db 没有调用 systemctl enable"
  pass "install breaking 失败后加 --restore-db 才恢复快照并重启旧二进制"
else
  echo "  SKIP install breaking 默认失败用例（缺少 python3）"
fi

echo "--- 全新 install 不创建 install-* 快照 ---"
FRESH_SNAP="$(fresh_prefix fresh-no-snapshot)"
run_installer_at "${FRESH_SNAP}" "${OPENSSL_BIN}" install --version v0.1.0 --admin-password "pw-fresh-no-snap" \
  > "${SANDBOX}/fresh-no-snapshot.log" 2>&1 \
  || { cat "${SANDBOX}/fresh-no-snapshot.log"; fail "全新安装（无快照用例）失败"; }
if [ -e "${FRESH_SNAP}/opt/pierwave/backups" ]; then
  fail "全新安装不应创建 install-* 快照或备份目录"
fi
if grep -q 'Install snapshot' "${SANDBOX}/fresh-no-snapshot.log"; then
  fail "全新安装不应报告 install 快照"
fi
pass "全新安装不创建快照，布局与行为保持不变"

echo "--- uninstall --purge：连数据一起删 ---"
run_installer install --admin-password "test-password-123" >/dev/null 2>&1
mkdir -p "${PREFIX}/var/lib/pierwave" && echo x > "${PREFIX}/var/lib/pierwave/pierwave.db"
run_installer uninstall --purge >/dev/null 2>&1 || fail "uninstall --purge 失败"
[ ! -d "${PREFIX}/var/lib/pierwave" ] || fail "--purge 没有删数据目录"
pass "--purge 删除数据目录"

echo "--- uninstall：默认保留升级备份，--purge 才删除 ---"
UB="$(fresh_prefix uninstall-backups)"
mkdir -p "${UB}/opt/pierwave/backups/upgrade-keepme"
echo keep > "${UB}/opt/pierwave/backups/upgrade-keepme/pierwave.db"
run_installer_at "${UB}" "${OPENSSL_BIN}" uninstall >/dev/null 2>&1 || fail "uninstall（保留备份用例）失败"
[ -d "${UB}/opt/pierwave/backups/upgrade-keepme" ] || fail "普通 uninstall 误删了升级备份"
run_installer_at "${UB}" "${OPENSSL_BIN}" uninstall --purge >/dev/null 2>&1 \
  || fail "uninstall --purge（保留备份用例）失败"
[ ! -e "${UB}/opt/pierwave/backups" ] || fail "uninstall --purge 没有删除升级备份"
pass "uninstall 默认保留升级备份，--purge 才删除"

echo "--- 安全护栏：前缀外的路径必须被拒绝 ---"
echo "--- test-install 必须用 bash 运行（sh / POSIX 模式给出清晰错误） ---"
if PIERWAVE_TEST_SHELL_GUARD_ONLY=1 sh "${ROOT}/scripts/test-install.sh" \
   > "${SANDBOX}/sh-invocation.log" 2>&1; then
  fail "sh 调用 test-install 居然通过（应提示必须用 bash）"
fi
grep -q 'must be run with bash' "${SANDBOX}/sh-invocation.log" \
  || fail "sh 调用没有给出英文 bash 提示：$(cat "${SANDBOX}/sh-invocation.log")"
grep -q '必须用 bash' "${SANDBOX}/sh-invocation.log" \
  || fail "sh 调用没有给出中文 bash 提示"
grep -q 'bash scripts/test-install.sh' "${SANDBOX}/sh-invocation.log" \
  || fail "sh 调用提示没有给出正确的 bash 命令"
pass "sh 调用给出清晰的中英双语 bash 提示"

echo "--- bash 3.2：变量后紧跟全角标点必须写 \${VAR} ---"
if [ "${HAVE_PYTHON}" = "1" ]; then
  if ! python3 - "${INSTALL_SH}" "${ROOT}/scripts/verify-xray.sh" "${ROOT}/scripts/test-install.sh" <<'PY'
import re
import sys

pattern = re.compile(r"(?<!\\)\$[A-Za-z_][A-Za-z0-9_]*(?=[^\x00-\x7f])")
bad = []
for path in sys.argv[1:]:
    with open(path, encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            for match in pattern.finditer(line):
                bad.append(f"{path}:{number}: {match.group(0)} ... {line.strip()[:120]}")
if bad:
    sys.stderr.write("\n".join(bad) + "\n")
    sys.exit(1)
PY
  then
    fail "发现变量后紧跟全角标点但未加花括号（bash 3.2 会解析成变量名的一部分）"
  fi
  pass "install.sh / verify-xray.sh / test-install.sh 没有变量后裸接全角标点"
else
  echo "  SKIP bash 3.2 全角标点扫描（缺少 python3）"
fi

echo "--- --help 与非 root 提示：中英双语 + 安全下载命令 ---"
HELP_TEXT="$(bash "${INSTALL_SH}" --help)"
printf '%s' "${HELP_TEXT}" | grep -q 'Safe download and install' \
  || fail "--help 缺少英文安全下载命令说明"
printf '%s' "${HELP_TEXT}" | grep -q '安全下载并安装' \
  || fail "--help 缺少中文安全下载命令说明"
printf '%s' "${HELP_TEXT}" | grep -q 'mktemp' \
  || fail "--help 的安全下载命令没有使用 mktemp"
printf '%s' "${HELP_TEXT}" | grep -q 'PIERWAVE_UPGRADE_BACKUP_KEEP' \
  || fail "--help 没有说明 PIERWAVE_UPGRADE_BACKUP_KEEP"
printf '%s' "${HELP_TEXT}" | grep -q -- '--maintenance' \
  || fail "--help 没有说明 --maintenance"
printf '%s' "${HELP_TEXT}" | grep -q -- '--restore-db' \
  || fail "--help 没有说明 --restore-db"
printf '%s' "${HELP_TEXT}" | grep -q '数据丢失确认' \
  || fail "--help 没有说明 --restore-db 的数据丢失后果"
if printf '%s' "${HELP_TEXT}" | grep -Eq 'curl[^|]*\|[^|]*(sudo[[:space:]]+)?bash'; then
  fail "--help 仍包含不安全的 curl | bash 下载命令"
fi
if [ "$(id -u)" -ne 0 ]; then
  if PIERWAVE_PREFIX="${SANDBOX}/nonroot-prefix" bash "${INSTALL_SH}" install \
     > "${SANDBOX}/nonroot.log" 2>&1; then
    fail "非 root 运行 install 居然成功"
  fi
  grep -q 'must run as root' "${SANDBOX}/nonroot.log" || fail "非 root 提示缺少英文"
  grep -q '需要 root 权限' "${SANDBOX}/nonroot.log" || fail "非 root 提示缺少中文"
  grep -q 'mktemp' "${SANDBOX}/nonroot.log" || fail "非 root 提示没有给出安全下载命令"
  grep -q '安全下载' "${SANDBOX}/nonroot.log" || fail "非 root 提示缺少中文安全命令说明"
fi
pass "--help / 非 root 提示为中英双语并给出安全下载命令（非 root 用例按当前用户条件执行）"

if PIERWAVE_PREFIX="/" PIERWAVE_TEST_MODE=1 PIERWAVE_SYSTEMCTL="${STUB_BIN}/systemctl" \
   bash "${INSTALL_SH}" uninstall --purge > "${SANDBOX}/danger.log" 2>&1; then
  fail "PREFIX=/ 时居然执行了 uninstall"
fi
grep -qi 'outside prefix\|refusing\|requires PIERWAVE_PREFIX\|test mode requires' "${SANDBOX}/danger.log" || fail "护栏没有给出明确拒绝"
pass "越界路径被拒绝"

# ---- 最后一道检查：沙箱外没有被动过 ----
[ -e /etc/pierwave ] && fail "真机的 /etc/pierwave 被创建了！"
[ -e /usr/local/bin/pierwave-master ] && fail "真机的 /usr/local/bin/pierwave-master 被创建了！"
pass "沙箱外没有任何改动"

echo "PASS install.sh 自测通过（沙箱：${SANDBOX}）"
