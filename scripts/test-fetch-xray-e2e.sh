#!/usr/bin/env bash
# fetch-xray-e2e.sh 的离线自测：不需要真实 Xray，不访问外网。
#
# 用本地 HTTP 服务器 + fake zip/官方格式 .dgst 覆盖：
#   - 校验通过的 fake zip：exit 0，stdout 输出可执行 xray 路径；
#   - zip 被篡改（.dgst 未变）：非 0 退出，不输出/不解压未校验二进制；
#   - .dgst 缺合法 SHA2-256 行：非 0 退出，不输出未校验二进制；
#   - .dgst 下载失败（404）：exit 0、stdout 为空，走结构校验 fallback；
#   - 网络失败（连接被拒）：exit 0、stdout 为空，走结构校验 fallback；
#   - CI 使用固定版本 + 校验脚本，不再从 releases/latest 下载 Xray。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FETCH="${ROOT}/scripts/fetch-xray-e2e.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-fetch-xray-test.XXXXXX")"
SERVER_PID=""

cleanup() {
  if [ -n "${SERVER_PID}" ]; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
  rm -rf "${TMP}"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local label=$1 needle=$2 haystack=$3
  case "${haystack}" in
    *"${needle}"*) ;;
    *) fail "${label} 缺少「${needle}」：
${haystack}" ;;
  esac
}

bash -n "${FETCH}" "${ROOT}/scripts/test-fetch-xray-e2e.sh" \
  || fail "bash -n 语法检查失败"
echo "ok bash -n fetch-xray-e2e.sh / test-fetch-xray-e2e.sh"

CI="${ROOT}/.github/workflows/ci.yml"
grep -q 'scripts/fetch-xray-e2e.sh' "${CI}" \
  || fail "ci.yml 没有使用 scripts/fetch-xray-e2e.sh"
grep -q 'XRAY_E2E_VERSION' "${CI}" \
  || fail "ci.yml 没有用 XRAY_E2E_VERSION 固定 Xray 版本"
if grep -q 'releases/latest/download' "${CI}"; then
  fail "ci.yml 仍从 releases/latest/download 下载 Xray（无法保证 .dgst 稳定存在）"
fi
echo "ok ci.yml 使用 fetch-xray-e2e.sh 与固定版本 env，不再下载 latest"

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) ASSET="Xray-linux-64.zip" ;;
  Linux/aarch64|Linux/arm64) ASSET="Xray-linux-arm64-v8a.zip" ;;
  Darwin/arm64) ASSET="Xray-macos-arm64-v8a.zip" ;;
  Darwin/x86_64) ASSET="Xray-macos-64.zip" ;;
  *)
    echo "SKIP: 不支持的平台 $(uname -s)/$(uname -m)，跳过 fetch-xray-e2e 自测"
    exit 0
    ;;
esac

WWW="${TMP}/www"
mkdir -p "${WWW}"

# 生成 fake release：zip 里是能响应 `version` 的 fake xray，.dgst 用官方
# `SHA2-256= <hex>` 格式（另带一行 MD5 模拟真实文件格式）。
make_release() {
  local version=$1 mode=$2 dir="${WWW}/${1}"
  mkdir -p "${dir}"
  python3 - "${dir}/${ASSET}" "${dir}/${ASSET}.dgst" "${mode}" <<'PY'
import hashlib
import sys
import zipfile

zip_path, dgst_path, mode = sys.argv[1], sys.argv[2], sys.argv[3]
payload = b'#!/bin/sh\nif [ "${1:-}" = "version" ]; then echo "Xray 26.11.9-fixture"; fi\n'

with zipfile.ZipFile(zip_path, "w") as archive:
    info = zipfile.ZipInfo("xray")
    info.external_attr = 0o100755 << 16
    archive.writestr(info, payload)

digest = hashlib.sha256(open(zip_path, "rb").read()).hexdigest()
dgst = f"MD5= 00000000000000000000000000000000\nSHA2-256= {digest}\n"

if mode == "tampered":
    with open(zip_path, "ab") as handle:
        handle.write(b"tampered-after-checksum")
elif mode == "malformed":
    dgst = "MD5= 00000000000000000000000000000000\nSHA1= 0000000000000000000000000000000000000000\n"
elif mode == "missing-dgst":
    sys.exit(0)

with open(dgst_path, "w", encoding="utf-8") as handle:
    handle.write(dgst)
PY
}

make_release good good
make_release tampered tampered
make_release malformed malformed
make_release missing-dgst missing-dgst

# 本地 HTTP 服务器，端口 0 让内核挑一个空闲端口，从 http.server 的日志里取。
python3 -u -m http.server 0 --bind 127.0.0.1 --directory "${WWW}" \
  >"${TMP}/server.log" 2>&1 &
SERVER_PID=$!
PORT=""
for _ in $(seq 1 100); do
  PORT="$(sed -nE 's/.* port ([0-9]+).*/\1/p' "${TMP}/server.log" | head -n 1 || true)"
  [ -n "${PORT}" ] && break
  sleep 0.1
done
if [ -z "${PORT}" ]; then
  cat "${TMP}/server.log" >&2 || true
  fail "本地 fake release HTTP 服务器没有启动"
fi
BASE="http://127.0.0.1:${PORT}"
echo "ok 本地 fake release 服务器：${BASE}"

run_fetch() {
  local version=$1 dest=$2 base=$3 out_file=$4 err_file=$5
  if "$FETCH" --version "${version}" --dest "${dest}" --base-url "${base}" \
    >"${out_file}" 2>"${err_file}"; then
    return 0
  else
    return $?
  fi
}

# ---------------------------------------------------------------- 成功路径
DEST="${TMP}/dest-good"
OUT="${TMP}/good.out"
ERR="${TMP}/good.err"
if ! run_fetch good "${DEST}" "${BASE}" "${OUT}" "${ERR}"; then
  cat "${ERR}" >&2
  fail "fake zip/dgst 校验通过时脚本应 exit 0"
fi
DEST_ABS="$(cd "${DEST}" && pwd)"
[ "$(cat "${OUT}")" = "${DEST_ABS}/xray" ] \
  || fail "成功时应只在 stdout 输出 ${DEST_ABS}/xray，实际：$(cat "${OUT}")"
[ -x "${DEST}/xray" ] || fail "成功时应解压出可执行 xray"
"${DEST}/xray" version | grep -q 'Xray 26.11.9-fixture' \
  || fail "解压出的 fake xray 无法运行"
assert_contains "成功路径日志" "SHA2-256 校验通过" "$(cat "${ERR}")"
echo "ok fake zip + 官方 .dgst（SHA2-256）校验通过，输出并解压出可执行 xray"

# ---------------------------------------------------------------- 篡改失败
DEST="${TMP}/dest-tampered"
OUT="${TMP}/tampered.out"
ERR="${TMP}/tampered.err"
status=0
run_fetch tampered "${DEST}" "${BASE}" "${OUT}" "${ERR}" || status=$?
[ "${status}" -ne 0 ] || fail "zip 被篡改时校验和不匹配必须非 0 退出，但 exit 0"
[ ! -s "${OUT}" ] || fail "校验和不匹配时 stdout 不能输出二进制路径：$(cat "${OUT}")"
[ ! -e "${DEST}/xray" ] || fail "校验和不匹配时不能解压出未校验的 xray"
assert_contains "篡改失败日志" "SHA2-256 校验和不匹配" "$(cat "${ERR}")"
echo "ok zip 篡改：SHA2-256 校验和不匹配 → 失败，不回退、不解压"

# ---------------------------------------------------------------- .dgst 缺 SHA2-256
DEST="${TMP}/dest-malformed"
OUT="${TMP}/malformed.out"
ERR="${TMP}/malformed.err"
status=0
run_fetch malformed "${DEST}" "${BASE}" "${OUT}" "${ERR}" || status=$?
[ "${status}" -ne 0 ] || fail ".dgst 缺合法 SHA2-256 时应非 0 退出，但 exit 0"
[ ! -s "${OUT}" ] || fail ".dgst 缺 SHA2-256 时 stdout 不能输出二进制路径"
[ ! -e "${DEST}/xray" ] || fail ".dgst 缺 SHA2-256 时不能解压出未校验的 xray"
assert_contains ".dgst 缺 SHA2-256 日志" "没有合法的 SHA2-256" "$(cat "${ERR}")"
echo "ok .dgst 缺合法 SHA2-256 行 → 失败，不解压未校验二进制"

# ---------------------------------------------------------------- .dgst 下载失败（404）
DEST="${TMP}/dest-missing-dgst"
OUT="${TMP}/missing-dgst.out"
ERR="${TMP}/missing-dgst.err"
if ! run_fetch missing-dgst "${DEST}" "${BASE}" "${OUT}" "${ERR}"; then
  cat "${ERR}" >&2
  fail ".dgst 下载失败时按 best-effort 应 exit 0 走结构校验 fallback"
fi
[ ! -s "${OUT}" ] || fail ".dgst 下载失败时 stdout 应为空（不提供二进制）"
[ ! -e "${DEST}/xray" ] || fail ".dgst 下载失败时不能使用 zip"
assert_contains ".dgst 下载失败日志" "退回严格结构校验" "$(cat "${ERR}")"
echo "ok .dgst 下载失败（404）：exit 0、stdout 为空 → 走严格结构校验 fallback"

# ---------------------------------------------------------------- 网络失败
DEAD_PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
DEST="${TMP}/dest-network"
OUT="${TMP}/network.out"
ERR="${TMP}/network.err"
if ! run_fetch good "${DEST}" "http://127.0.0.1:${DEAD_PORT}" "${OUT}" "${ERR}"; then
  cat "${ERR}" >&2
  fail "网络失败时按 best-effort 应 exit 0 走结构校验 fallback"
fi
[ ! -s "${OUT}" ] || fail "网络失败时 stdout 应为空（不提供二进制）"
[ ! -e "${DEST}/xray" ] || fail "网络失败时不能使用任何未校验二进制"
assert_contains "网络失败日志" "退回严格结构校验" "$(cat "${ERR}")"
echo "ok 网络失败（connection refused）：exit 0、stdout 为空 → 走严格结构校验 fallback"

# ---------------------------------------------------------------- 禁止 latest
status=0
"${FETCH}" --version latest --dest "${TMP}/dest-latest" --base-url "${BASE}" \
  >"${TMP}/latest.out" 2>"${TMP}/latest.err" || status=$?
[ "${status}" -ne 0 ] || fail "--version latest 应被拒绝，不能漂移"
assert_contains "拒绝 latest" "固定" "$(cat "${TMP}/latest.err")"
echo "ok --version latest 被拒绝（必须固定 release tag）"

echo "PASS fetch-xray-e2e 自测全部通过"
