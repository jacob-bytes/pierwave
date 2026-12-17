#!/usr/bin/env bash
# 一键在 Linux 机器上跑真机验证（无源码树）：
#   curl -fsSL https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh | bash
#   curl -fsSL .../verify-xray-bootstrap.sh | bash -s -- --matrix
#   curl -fsSL .../verify-xray-bootstrap.sh | bash -s -- --clients
#
# 只做三件事：把验证脚本与 pierwave-master 二进制取到临时目录、执行、删掉自己下载的东西。
# 不安装任何软件、不改系统目录。验证脚本自己负责清理它创建的进程与端口。
#
# 依赖：bash、curl、mktemp（以及验证本身需要的工具：按需下载 Xray / mihomo / sing-box；
# --matrix / --clients 还需要 python3 启动本机 HTTP 回显目标；REALITY 预检用 openssl，
# 没有时回退 curl）。不需要源码树、cargo 或 Rust 工具链——配置生成由 pierwave-master 的
# 自包含 `verify-xray` 子命令完成。
set -euo pipefail

REPO="jacob-bytes/pierwave"
REF="${PIERWAVE_REF:-main}"
# raw.githubusercontent.com 会缓存几分钟，加时间戳确保拿到最新脚本
CACHEBUST="$(date +%s)"
BOOT_VERSION="2026-12-17.2"

say() { printf '\033[36m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31mFAIL\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法 / Usage:
  curl -fsSL <raw>/scripts/verify-xray-bootstrap.sh | bash
  curl -fsSL <raw>/scripts/verify-xray-bootstrap.sh | bash -s -- --matrix
  curl -fsSL <raw>/scripts/verify-xray-bootstrap.sh | bash -s -- --clients
  ./scripts/verify-xray-bootstrap.sh [verify-xray.sh 的参数]

参数原样传给 verify-xray.sh：--matrix（28 组合矩阵）、--clients（真实 mihomo /
sing-box 客户端矩阵）、基础模式（无参数）、--test-only cfg.json、--xray-bin PATH 等。

环境变量 / Env:
  PIERWAVE_REF=main          下载 verify-xray.sh 的 git ref（master 始终用 latest release）
  PIERWAVE_BIN=/path/master  跳过下载，直接用指定的 pierwave-master（必须带 verify-xray 子命令）
  VERIFY_XRAY_* / HTTP_PROXY 原样传给 verify-xray.sh（见 docs/VERIFY-XRAY.md）

bootstrap 只支持 Linux。其它平台请在源码树中运行 ./scripts/verify-xray.sh。
EOF
}

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  usage
  exit 0
fi

if [ "$(uname -s)" != "Linux" ]; then
  die "bootstrap 只支持 Linux（当前 $(uname -s)）；其它平台请在源码树中运行 ./scripts/verify-xray.sh"
fi
command -v curl >/dev/null 2>&1 || die "缺少依赖：curl"

case "$(uname -m)" in
  x86_64|amd64)  ARCH="x86_64" ;;
  aarch64|arm64) ARCH="aarch64" ;;
  *) die "不支持的架构：$(uname -m)" ;;
esac

WORK="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-boot.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM

say "bootstrap $BOOT_VERSION"
say "下载验证脚本（${REF}，cache-bust=${CACHEBUST}）"
curl -fsSL "https://raw.githubusercontent.com/$REPO/$REF/scripts/verify-xray.sh?v=$CACHEBUST" -o "$WORK/verify-xray.sh" \
  || die "下载验证脚本失败；确认这台机器能访问 raw.githubusercontent.com"
chmod +x "$WORK/verify-xray.sh"

if [ -n "${PIERWAVE_BIN:-}" ]; then
  [ -x "${PIERWAVE_BIN}" ] || die "PIERWAVE_BIN 不可执行：${PIERWAVE_BIN}"
  MASTER_BIN="${PIERWAVE_BIN}"
  say "使用指定的 pierwave-master：${MASTER_BIN}"
else
  say "下载 pierwave-master（${ARCH}）"
  curl -fsSL --retry 2 \
    "https://github.com/$REPO/releases/latest/download/pierwave-master-${ARCH}-unknown-linux-musl" \
    -o "$WORK/pierwave-master" \
    || die "下载 pierwave-master 失败；可从 Releases 页面手动下载后用 PIERWAVE_BIN 指定"
  chmod +x "$WORK/pierwave-master"
  MASTER_BIN="$WORK/pierwave-master"
fi

# 旧版 master 不认识 verify-xray 子命令时会直接启动主控并阻塞，所以限时执行，
# 并在临时目录里跑（旧版可能在那里建库）。必须看到真正的组合输出才算支持。
probe_helper() {
  local out=""
  if command -v timeout >/dev/null 2>&1; then
    out="$( cd "${WORK}" 2>/dev/null && \
      PIERWAVE_ADDR="127.0.0.1:0" \
      PIERWAVE_DB="sqlite://${WORK}/helper-probe.db?mode=rwc" \
      timeout 10 "${MASTER_BIN}" verify-xray combos 2>/dev/null | head -1 || true )"
  else
    local logfile="${WORK}/helper-probe.out"
    ( cd "${WORK}" 2>/dev/null && \
      PIERWAVE_ADDR="127.0.0.1:0" \
      PIERWAVE_DB="sqlite://${WORK}/helper-probe.db?mode=rwc" \
      exec "${MASTER_BIN}" verify-xray combos ) >"${logfile}" 2>/dev/null &
    local pid=$!
    ( sleep 10; kill "${pid}" 2>/dev/null ) >/dev/null 2>&1 &
    local watcher=$!
    wait "${pid}" 2>/dev/null || true
    kill "${watcher}" 2>/dev/null || true
    wait "${watcher}" 2>/dev/null || true
    out="$(head -1 "${logfile}" 2>/dev/null || true)"
  fi
  case "${out}" in
    "vless "*) return 0 ;;
  esac
  return 1
}

say "检查 pierwave-master 的 verify-xray 验证子命令"
if ! probe_helper; then
  die "这个 pierwave-master 不支持 verify-xray 验证子命令（多半是旧版 Release）；bootstrap 不构建源码。可用源码树运行 ./scripts/verify-xray.sh，或换用包含该子命令的 master（PIERWAVE_BIN 指定）"
fi

say "开始验证（脚本退出时会清理端口与进程）"
set +e
PIERWAVE_BIN="${MASTER_BIN}" "$WORK/verify-xray.sh" "$@"
code=$?
set -e

say "bootstrap 清理：删除临时文件 $WORK"
exit "$code"
