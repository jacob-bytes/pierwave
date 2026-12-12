#!/usr/bin/env bash
# install.sh 的自测：把脚本关进临时前缀，用 stub 的 systemctl 与本地假 release，
# 完整跑 install → status → upgrade → uninstall，断言文件布局与删除语义。
#
# 安全前提（缺一不可，任何一条不满足就立刻退出，绝不碰真机）：
#   1. PIERWAVE_PREFIX 必须是我们自己建的临时目录，且位于 $TMPDIR 下
#   2. systemctl 用 stub，绝不调用真 systemd
#   3. release 用本地目录，不走网络
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INSTALL_SH="${ROOT}/scripts/install.sh"
[ -x "${INSTALL_SH}" ] || { echo "找不到 ${INSTALL_SH}"; exit 1; }

SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-install-test.XXXXXX")"
SANDBOX="$(cd "${SANDBOX}" && pwd -P)"

cleanup() { rm -rf "${SANDBOX}"; }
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
STUB_BIN="${SANDBOX}/bin"
SYSTEMCTL_LOG="${SANDBOX}/systemctl.log"
export SYSTEMCTL_LOG
mkdir -p "${PREFIX}" "${RELEASE}/v0.1.0" "${RELEASE}/v0.2.0" "${RELEASE}/v0.3.0" "${STUB_BIN}"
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
  is-active) echo active ;;
  status) echo "stub: active" ;;
  *) : ;;
esac
exit 0
STUB
chmod +x "${STUB_BIN}/systemctl"

# ---- 假 release：每个版本由测试生成清单与临时签名 ----
make_release() {
  local version="$1" payload="$2"
  local dir="${RELEASE}/${version}"
  local target="x86_64-unknown-linux-musl"
  mkdir -p "${dir}"
  [ "$(uname -m)" = "arm64" ] && target="aarch64-unknown-linux-musl"
  [ "$(uname -m)" = "aarch64" ] && target="aarch64-unknown-linux-musl"
  # 假二进制要能被 `--version` 调用，否则 status/upgrade 拿不到版本
  cat > "${dir}/pierwave-master-${target}" <<FAKE
#!/bin/sh
[ "\$1" = "--version" ] && echo "${version#v}" && exit 0
echo "${payload}"
FAKE
  chmod +x "${dir}/pierwave-master-${target}"
  (cd "${dir}" && sha256sum "pierwave-master-${target}" > "SHA256SUMS-${target}")
  sign_manifest "${dir}/SHA256SUMS-${target}"
  echo "${target}" > "${SANDBOX}/target"
}
make_release "v0.1.0" "old-binary"
TARGET="$(cat "${SANDBOX}/target")"
make_release "v0.2.0" "new-binary"
make_release "v0.3.0" "newest-binary"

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
  PIERWAVE_RELEASE_BASE="file://${RELEASE}" \
  PIERWAVE_LATEST_VERSION="v0.2.0" \
  PIERWAVE_SKIP_HEALTH=1 \
  PIERWAVE_TEST_RELEASE_PUBKEY="${TEST_RELEASE_PUBKEY}" \
  PIERWAVE_TEST_OPENSSL="${openssl_bin}" \
  bash "${INSTALL_SH}" "$@"
}

run_installer() {
  # 每个用例都从干净前缀开始，避免相互影响
  run_installer_at "${PREFIX}" "${OPENSSL_BIN}" "$@"
}

fail() { echo "  FAIL $*" >&2; exit 1; }
pass() { echo "  ok $*"; }

echo "--- install：文件布局与权限 ---"
run_installer install --admin-password "test-password-123" > "${SANDBOX}/install.log" 2>&1 \
  || { cat "${SANDBOX}/install.log"; fail "install 退出码非 0"; }
[ -x "${PREFIX}/usr/local/bin/pierwave-master" ] || fail "二进制没装上"
[ "$("${PREFIX}/usr/local/bin/pierwave-master")" = "new-binary" ] || fail "装错了版本"
[ -f "${PREFIX}/etc/pierwave/pierwave.env" ] || fail "配置文件没写"
[ "$(stat -c '%a' "${PREFIX}/etc/pierwave/pierwave.env" 2>/dev/null || stat -f '%Lp' "${PREFIX}/etc/pierwave/pierwave.env")" = "600" ] \
  || fail "配置文件权限不是 600"
grep -q 'PIERWAVE_ADMIN_PASSWORD=test-password-123' "${PREFIX}/etc/pierwave/pierwave.env" \
  || fail "密码没写进 env 文件"
[ -f "${PREFIX}/etc/systemd/system/pierwave-master.service" ] || fail "systemd unit 没装"
grep -q 'EnvironmentFile=' "${PREFIX}/etc/systemd/system/pierwave-master.service" || fail "unit 没引用 env 文件"
grep -q 'restart' "${SYSTEMCTL_LOG}" || fail "没有调用 systemctl restart"
pass "install 布局正确（binary / env 0600 / unit / restart）"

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
run_installer install --admin-password "another-password" >/dev/null 2>&1 || fail "重复 install 失败"
grep -q 'test-password-123' "${PREFIX}/etc/pierwave/pierwave.env" \
  || fail "重复 install 覆盖了已有密码"
pass "重复 install 保留原密码"

echo "--- status：报告版本与路径 ---"
OUT="$(run_installer status 2>&1)" || fail "status 退出码非 0"
printf '%s' "${OUT}" | grep -q "0.2.0" || fail "status 没报出版本：${OUT}"
printf '%s' "${OUT}" | grep -q "${PREFIX}/usr/local/bin/pierwave-master" || fail "status 没报出路径"
pass "status 输出包含版本与路径"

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

echo "--- upgrade：健康检查失败要回滚 ---"
# 关掉 SKIP_HEALTH 并指向一个必然连不上的端口 → report_runtime 失败 → 回滚 .bak
PATH="${STUB_BIN}:${PATH}" \
PIERWAVE_PREFIX="${PREFIX}" PIERWAVE_TEST_MODE=1 \
PIERWAVE_SYSTEMCTL="${STUB_BIN}/systemctl" \
PIERWAVE_RELEASE_BASE="file://${RELEASE}" PIERWAVE_LATEST_VERSION="v0.2.0" \
PIERWAVE_TEST_RELEASE_PUBKEY="${TEST_RELEASE_PUBKEY}" PIERWAVE_TEST_OPENSSL="${OPENSSL_BIN}" \
PIERWAVE_HEALTH_URL="http://127.0.0.1:9/api/v1/health" \
bash "${INSTALL_SH}" upgrade --version v0.3.0 > "${SANDBOX}/upgrade.log" 2>&1 || true
grep -qi 'rolling back\|Rolled back' "${SANDBOX}/upgrade.log" || fail "回滚没有被触发：$(tail -5 "${SANDBOX}/upgrade.log")"
[ "$("${PREFIX}/usr/local/bin/pierwave-master")" = "new-binary" ] || fail "回滚后二进制不是旧版本"
pass "健康检查失败触发回滚（二进制已还原）"

echo "--- uninstall：默认保留数据目录 ---"
mkdir -p "${PREFIX}/var/lib/pierwave"
echo "keep-me" > "${PREFIX}/var/lib/pierwave/pierwave.db"
run_installer uninstall >/dev/null 2>&1 || fail "uninstall 失败"
[ ! -f "${PREFIX}/usr/local/bin/pierwave-master" ] || fail "二进制没删"
[ ! -f "${PREFIX}/etc/systemd/system/pierwave-master.service" ] || fail "unit 没删"
[ -f "${PREFIX}/var/lib/pierwave/pierwave.db" ] || fail "数据目录被误删了"
pass "卸载移除程序但保留数据"

echo "--- uninstall --purge：连数据一起删 ---"
run_installer install --admin-password "test-password-123" >/dev/null 2>&1
mkdir -p "${PREFIX}/var/lib/pierwave" && echo x > "${PREFIX}/var/lib/pierwave/pierwave.db"
run_installer uninstall --purge >/dev/null 2>&1 || fail "uninstall --purge 失败"
[ ! -d "${PREFIX}/var/lib/pierwave" ] || fail "--purge 没有删数据目录"
pass "--purge 删除数据目录"

echo "--- 安全护栏：前缀外的路径必须被拒绝 ---"
if PIERWAVE_PREFIX="/" PIERWAVE_TEST_MODE=1 PIERWAVE_SYSTEMCTL="${STUB_BIN}/systemctl" \
   bash "${INSTALL_SH}" uninstall --purge > "${SANDBOX}/danger.log" 2>&1; then
  fail "PREFIX=/ 时居然执行了 uninstall"
fi
grep -qi 'outside prefix\|refusing\|requires PIERWAVE_PREFIX' "${SANDBOX}/danger.log" || fail "护栏没有给出明确拒绝"
pass "越界路径被拒绝"

# ---- 最后一道检查：沙箱外没有被动过 ----
[ -e /etc/pierwave ] && fail "真机的 /etc/pierwave 被创建了！"
[ -e /usr/local/bin/pierwave-master ] && fail "真机的 /usr/local/bin/pierwave-master 被创建了！"
pass "沙箱外没有任何改动"

echo "PASS install.sh 自测通过（沙箱：${SANDBOX}）"
