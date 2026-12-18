#!/usr/bin/env bash
# CI e2e 的 Xray 下载 + 校验脚本，也可本地运行（本地自测见 test-fetch-xray-e2e.sh）。
#
# 校验来源：官方 release 里与 zip 同 tag 的 Xray-*.zip.dgst 中的 SHA2-256 行。
# 策略：
#   - 只有 zip 的 SHA2-256 与官方 .dgst 一致，才解压并把校验通过的 xray 绝对路径
#     打印到 stdout；
#   - 校验和不匹配、.dgst 没有合法 SHA2-256 行：非 0 退出，绝不输出二进制，
#     调用方（CI）必须失败，不能退到结构校验掩盖篡改；
#   - zip/.dgst 下载失败、解压失败或 xray version 不可执行：打印 WARN 后 exit 0，
#     stdout 为空，调用方退回严格结构校验（仍然不会使用未校验二进制）；
#   - 诊断信息一律走 stderr，stdout 只用于输出“成功时校验通过的二进制路径”。
#
# 用法：
#   fetch-xray-e2e.sh --version v26.11.9 --dest /path/to/work
#
# 固定 tag 而不是 latest：官方 latest 的资产（尤其 .dgst）可能随发布变化，固定
# tag 后校验和文件与二进制都是确定的。升级流程见 docs/VERIFY-XRAY.md。
#
# 本地 fake release 自测可用 --base-url 或 XRAY_RELEASE_BASE_URL 覆盖
# https://github.com/XTLS/Xray-core/releases/download（URL = <base>/<tag>/<asset>）。
set -euo pipefail

usage() {
  cat <<'USAGE'
用法：fetch-xray-e2e.sh --version <release-tag> --dest <dir> [--base-url <url>]

  --version   固定的 Xray-core release tag（如 v26.11.9），不接受 latest
  --dest      解压 xray 的目录（成功时 stdout 输出 <dest>/xray 的绝对路径）
  --base-url  release 下载根地址，默认 https://github.com/XTLS/Xray-core/releases/download
USAGE
}

die() {
  echo "FAIL: $*" >&2
  exit 1
}

warn() {
  echo "WARN: $*" >&2
}

VERSION=""
DEST=""
BASE_URL="${XRAY_RELEASE_BASE_URL:-https://github.com/XTLS/Xray-core/releases/download}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      VERSION=$2
      shift 2
      ;;
    --dest)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      DEST=$2
      shift 2
      ;;
    --base-url)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      BASE_URL=$2
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "FAIL: 未知参数：$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

[ -n "${VERSION}" ] || { usage >&2; exit 2; }
[ -n "${DEST}" ] || { usage >&2; exit 2; }
case "${VERSION}" in
  latest)
    die "--version 必须是固定的 release tag（如 v26.11.9），不能用 latest；升级流程见 docs/VERIFY-XRAY.md"
    ;;
esac

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) ASSET="Xray-linux-64.zip" ;;
  Linux/aarch64|Linux/arm64) ASSET="Xray-linux-arm64-v8a.zip" ;;
  Darwin/arm64) ASSET="Xray-macos-arm64-v8a.zip" ;;
  Darwin/x86_64) ASSET="Xray-macos-64.zip" ;;
  *)
    warn "不支持的平台 $(uname -s)/$(uname -m)，跳过 Xray 下载；e2e 退回严格结构校验"
    exit 0
    ;;
esac

if ! command -v curl >/dev/null 2>&1; then
  warn "未找到 curl，跳过 Xray 下载；e2e 退回严格结构校验"
  exit 0
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-xray-fetch.XXXXXX")"
trap 'rm -rf "${WORK}"' EXIT

ZIP="${WORK}/${ASSET}"
DGST="${ZIP}.dgst"
BASE="${BASE_URL%/}/${VERSION}"

# 先取小文件 .dgst：它不存在或拿不到就不必下载 zip，直接退回结构校验。
if ! curl -fsSL --retry 2 --connect-timeout 15 --max-time 120 \
  "${BASE}/${ASSET}.dgst" -o "${DGST}"; then
  warn "Xray 校验文件下载失败（${BASE}/${ASSET}.dgst）；e2e 退回严格结构校验（真实 Xray 校验由 verify-xray 覆盖）"
  exit 0
fi

expected="$(awk '
  /^SHA2-256[[:space:]]*=/ {
    sub(/^SHA2-256[[:space:]]*=[[:space:]]*/, "")
    print
    exit
  }
' "${DGST}" | tr -d ' \t\r\n' | tr '[:upper:]' '[:lower:]')"
if ! printf '%s' "${expected}" | grep -Eq '^[0-9a-f]{64}$'; then
  die "Xray .dgst 中没有合法的 SHA2-256 行（${BASE}/${ASSET}.dgst），拒绝使用未校验的二进制"
fi

if ! curl -fsSL --retry 2 --connect-timeout 15 --max-time 120 \
  "${BASE}/${ASSET}" -o "${ZIP}"; then
  warn "Xray 压缩包下载失败（${BASE}/${ASSET}）；e2e 退回严格结构校验（真实 Xray 校验由 verify-xray 覆盖）"
  exit 0
fi

sha256_of() {
  local file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "${file}"
  else
    return 1
  fi
}

if ! actual="$(sha256_of "${ZIP}")"; then
  die "没有可用的 SHA-256 工具（sha256sum / shasum / python3），无法校验 Xray，拒绝使用未校验的二进制"
fi
actual="$(printf '%s' "${actual}" | tr '[:upper:]' '[:lower:]')"
if [ "${actual}" != "${expected}" ]; then
  die "Xray zip SHA2-256 校验和不匹配（expected: ${expected}, got: ${actual}）；拒绝使用未校验的二进制，不做结构校验回退"
fi
echo "Xray ${ASSET} SHA2-256 校验通过：${actual}" >&2

# 校验通过之后才解压；以下失败只会退回严格结构校验，不会使用未经校验的文件。
if ! mkdir -p "${DEST}"; then
  warn "无法创建 Xray 解压目录 ${DEST}；e2e 退回严格结构校验"
  exit 0
fi
DEST="$(cd "${DEST}" && pwd)"

if command -v unzip >/dev/null 2>&1; then
  if ! unzip -q -o "${ZIP}" xray -d "${DEST}"; then
    warn "Xray 压缩包解压失败；e2e 退回严格结构校验（真实 Xray 校验由 verify-xray 覆盖）"
    exit 0
  fi
elif command -v python3 >/dev/null 2>&1; then
  if ! python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extract("xray", sys.argv[2])' "${ZIP}" "${DEST}"; then
    warn "Xray 压缩包解压失败（python3 zipfile）；e2e 退回严格结构校验（真实 Xray 校验由 verify-xray 覆盖）"
    exit 0
  fi
else
  warn "没有 unzip 或 python3，无法解压 Xray；e2e 退回严格结构校验"
  exit 0
fi

BIN="${DEST}/xray"
if [ ! -f "${BIN}" ]; then
  warn "Xray 压缩包内没有 xray 二进制；e2e 退回严格结构校验（真实 Xray 校验由 verify-xray 覆盖）"
  exit 0
fi
if ! chmod +x "${BIN}"; then
  warn "无法给下载的 Xray 加可执行权限；e2e 退回严格结构校验"
  exit 0
fi
if ! "${BIN}" version >/dev/null 2>&1; then
  warn "下载的 Xray 无法运行（xray version 失败）；e2e 退回严格结构校验（真实 Xray 校验由 verify-xray 覆盖）"
  exit 0
fi

printf '%s\n' "${BIN}"
