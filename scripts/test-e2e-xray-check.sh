#!/usr/bin/env bash
# e2e Xray 校验自测：不需要真实 Xray，也不依赖外网。
#
# 覆盖：fake Xray（-test 成功/失败、显式指定/PATH 探测）、无 Xray 时严格结构校验
# 成功与失败、e2e 脚本不再把 xray_test_command 写成 "true"。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECK="${ROOT}/scripts/e2e-xray-check.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-e2e-xray-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

assert_contains() {
  local label=$1 needle=$2 haystack=$3
  case "${haystack}" in
    *"${needle}"*) ;;
    *)
      echo "FAIL: ${label} 缺少「${needle}」" >&2
      printf '%s\n' "${haystack}"
      exit 1
      ;;
  esac
}

# 回归护栏：e2e 不能再用恒真命令跳过 Xray 校验。
if grep -n 'xray_test_command = "true"' "${ROOT}/scripts/e2e.sh" "${ROOT}/scripts/e2e-realtime.sh"; then
  echo "FAIL: e2e 仍把 xray_test_command 写成 \"true\"" >&2
  exit 1
fi
for script in "${ROOT}/scripts/e2e.sh" "${ROOT}/scripts/e2e-realtime.sh"; do
  grep -q 'scripts/e2e-xray-check.sh' "${script}" \
    || { echo "FAIL: ${script} 未使用 e2e-xray-check.sh" >&2; exit 1; }
  grep -q -- '--describe' "${script}" \
    || { echo "FAIL: ${script} 没有打印本次 Xray 校验方式" >&2; exit 1; }
done
bash -n "${ROOT}/scripts/e2e.sh" "${ROOT}/scripts/e2e-realtime.sh" \
  "${ROOT}/scripts/e2e-xray-check.sh" "${ROOT}/scripts/test-e2e-xray-check.sh"
echo "ok e2e 脚本引用 e2e-xray-check.sh，且不再有 xray_test_command = \"true\""

VALID="${TMP}/valid.json"
cat > "${VALID}" <<'JSON'
{
  "log": {"loglevel": "warning"},
  "stats": {},
  "policy": {
    "system": {"statsInboundUplink": true, "statsInboundDownlink": true},
    "levels": {"0": {"statsUserUplink": true, "statsUserDownlink": true}}
  },
  "api": {"tag": "api", "services": ["StatsService"]},
  "inbounds": [
    {
      "tag": "node-1", "listen": "0.0.0.0", "port": 443, "protocol": "vless",
      "settings": {"clients": [], "decryption": "none"},
      "streamSettings": {"network": "tcp", "security": "none"}
    },
    {
      "tag": "api", "listen": "127.0.0.1", "port": 10085, "protocol": "dokodemo-door",
      "settings": {"address": "127.0.0.1", "network": "tcp"}
    }
  ],
  "outbounds": [
    {"tag": "direct", "protocol": "freedom", "settings": {"domainStrategy": "UseIP"}},
    {"tag": "blocked", "protocol": "blackhole", "settings": {}},
    {"tag": "api", "protocol": "freedom", "settings": {"domainStrategy": "UseIP"}}
  ],
  "routing": {
    "domainStrategy": "IPOnDemand",
    "rules": [
      {"type": "field", "inboundTag": ["api"], "outboundTag": "api"},
      {"type": "field", "ip": ["127.0.0.0/8"], "outboundTag": "blocked"},
      {"type": "field", "domain": ["example.com"], "outboundTag": "direct"}
    ]
  }
}
JSON
python3 -m json.tool "${VALID}" >/dev/null

# 只含 bash/python3/dirname 的 PATH：保证 `command -v xray` 找不到。
NOXRAY_PATH="${TMP}/no-xray-bin"
mkdir -p "${NOXRAY_PATH}"
for tool in bash python3 dirname; do
  target="$(command -v "${tool}" || true)"
  [ -n "${target}" ] || { echo "FAIL: 找不到 ${tool}，无法构造无 Xray 的 PATH" >&2; exit 1; }
  ln -s "${target}" "${NOXRAY_PATH}/${tool}"
done

run_noxray() {
  PATH="${NOXRAY_PATH}" "${CHECK}" "$@"
}

FAKE_OK="${TMP}/fake-xray-ok"
cat > "${FAKE_OK}" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "${FAKE_XRAY_LOG:?FAKE_XRAY_LOG is required}"
exit 0
SH
chmod +x "${FAKE_OK}"

FAKE_FAIL="${TMP}/fake-xray-fail"
cat > "${FAKE_FAIL}" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "${FAKE_XRAY_LOG:?FAKE_XRAY_LOG is required}"
echo "fake xray: rejected config (simulated -test failure)" >&2
exit 7
SH
chmod +x "${FAKE_FAIL}"

# ---------------------------------------------------------------- 指定 Xray（成功）
FAKE_LOG="${TMP}/explicit-ok.args"
if ! PIERWAVE_E2E_XRAY_BIN="${FAKE_OK}" FAKE_XRAY_LOG="${FAKE_LOG}" \
  "${CHECK}" "${VALID}" > "${TMP}/explicit-ok.out" 2>&1; then
  echo "FAIL: 指定 fake Xray 的成功路径应 exit 0" >&2
  cat "${TMP}/explicit-ok.out"
  exit 1
fi
[ "$(cat "${FAKE_LOG}")" = "run -test -config ${VALID}" ] \
  || { echo "FAIL: 不是以 run -test -config <config> 调用 Xray：$(cat "${FAKE_LOG}")" >&2; exit 1; }
if ! describe="$(PIERWAVE_E2E_XRAY_BIN="${FAKE_OK}" "${CHECK}" --describe 2>&1)"; then
  echo "FAIL: --describe（指定 Xray）失败" >&2
  exit 1
fi
assert_contains "--describe 指定 Xray" "使用真实 Xray" "${describe}"
echo "ok 指定 Xray：以 run -test -config <config> 调用，成功退出 0"

# ---------------------------------------------------------------- 指定 Xray（失败）
FAKE_LOG="${TMP}/explicit-fail.args"
status=0
if PIERWAVE_E2E_XRAY_BIN="${FAKE_FAIL}" FAKE_XRAY_LOG="${FAKE_LOG}" \
  "${CHECK}" "${VALID}" > "${TMP}/explicit-fail.out" 2>&1; then
  echo "FAIL: fake Xray 退出 7 时校验器不应 exit 0" >&2
  exit 1
else
  status=$?
fi
[ "${status}" -eq 7 ] \
  || { echo "FAIL: 应原样传递 fake Xray 退出码 7，实际 ${status}" >&2; cat "${TMP}/explicit-fail.out"; exit 1; }
assert_contains "fake Xray 失败透传" "rejected config" "$(cat "${TMP}/explicit-fail.out")"
[ "$(cat "${FAKE_LOG}")" = "run -test -config ${VALID}" ] \
  || { echo "FAIL: 失败路径的调用参数不对：$(cat "${FAKE_LOG}")" >&2; exit 1; }
echo "ok 指定 Xray：-test 失败（exit 7）会失败并透传输出"

# ---------------------------------------------------------------- 显式指定但不可执行
status=0
if PIERWAVE_E2E_XRAY_BIN="${TMP}/missing-xray" PATH="${NOXRAY_PATH}" \
  "${CHECK}" "${VALID}" > "${TMP}/missing.out" 2>&1; then
  echo "FAIL: 显式指定不存在的 Xray 不应成功" >&2
  exit 1
else
  status=$?
fi
[ "${status}" -ne 0 ] || { echo "FAIL: 显式指定不存在的 Xray 应非 0 退出" >&2; exit 1; }
assert_contains "显式 Xray 不可执行" "不可执行" "$(cat "${TMP}/missing.out")"
case "$(cat "${TMP}/missing.out")" in
  *"结构校验通过"*)
    echo "FAIL: 显式指定的 Xray 失效时不能静默退回结构校验" >&2
    exit 1
    ;;
esac
echo "ok 显式指定的 Xray 不可执行时直接失败，不静默回退"

# ---------------------------------------------------------------- PATH 中的 xray
PATH_BIN="${TMP}/path-bin"
mkdir -p "${PATH_BIN}"
for tool in bash python3 dirname; do
  ln -s "$(command -v "${tool}")" "${PATH_BIN}/${tool}"
done
ln -s "${FAKE_OK}" "${PATH_BIN}/xray"
FAKE_LOG="${TMP}/path.args"
if ! PATH="${PATH_BIN}" FAKE_XRAY_LOG="${FAKE_LOG}" \
  "${CHECK}" "${VALID}" > "${TMP}/path.out" 2>&1; then
  echo "FAIL: PATH 中的 fake Xray 成功路径应 exit 0" >&2
  cat "${TMP}/path.out"
  exit 1
fi
[ "$(cat "${FAKE_LOG}")" = "run -test -config ${VALID}" ] \
  || { echo "FAIL: PATH xray 的调用参数不对：$(cat "${FAKE_LOG}")" >&2; exit 1; }
if ! describe="$(PATH="${PATH_BIN}" "${CHECK}" --describe 2>&1)"; then
  echo "FAIL: --describe（PATH Xray）失败" >&2
  exit 1
fi
assert_contains "--describe PATH Xray" "使用真实 Xray" "${describe}"
echo "ok PATH 中的 xray 会被探测并用于真实校验"

# ---------------------------------------------------------------- 无 Xray：结构校验成功
if ! out="$(run_noxray "${VALID}" 2>&1)"; then
  echo "FAIL: 无 Xray 时严格结构校验应通过" >&2
  printf '%s\n' "${out}"
  exit 1
fi
assert_contains "结构校验成功输出" "结构校验通过" "${out}"
assert_contains "结构校验成功输出" "真实 Xray 校验由 verify-xray 覆盖" "${out}"
if ! describe="$(run_noxray --describe 2>&1)"; then
  echo "FAIL: --describe（无 Xray）失败" >&2
  exit 1
fi
assert_contains "--describe 无 Xray" "未找到 Xray" "${describe}"
assert_contains "--describe 无 Xray" "真实 Xray 校验由 verify-xray 覆盖" "${describe}"
echo "ok 无 Xray：严格结构校验通过并明确说明 verify-xray 覆盖真实校验"

# e2e-realtime 没有业务节点，初始配置只有 api 入站；结构校验也必须接受这种形态。
python3 - "${VALID}" "${TMP}/valid-api-only.json" <<'PY'
import json
import sys

cfg = json.load(open(sys.argv[1], encoding="utf-8"))
cfg["inbounds"] = [inbound for inbound in cfg["inbounds"] if inbound["tag"] == "api"]
json.dump(cfg, open(sys.argv[2], "w", encoding="utf-8"))
PY
if ! out="$(run_noxray "${TMP}/valid-api-only.json" 2>&1)"; then
  echo "FAIL: 仅 api 入站的配置（e2e-realtime 初始态）应通过结构校验" >&2
  printf '%s\n' "${out}"
  exit 1
fi
echo "ok 无 Xray：仅 api 入站的配置（e2e-realtime 初始态）结构校验通过"

# ---------------------------------------------------------------- 无 Xray：结构校验失败
python3 - "${VALID}" "${TMP}" <<'PY'
import copy
import json
import sys

valid_path, out_dir = sys.argv[1], sys.argv[2]
with open(valid_path, encoding="utf-8") as handle:
    valid = json.load(handle)


def emit(name, mutate):
    cfg = copy.deepcopy(valid)
    mutate(cfg)
    with open(f"{out_dir}/bad-{name}.json", "w", encoding="utf-8") as handle:
        json.dump(cfg, handle)


emit("stats-missing", lambda cfg: cfg.pop("stats"))
emit("api-exposed", lambda cfg: cfg["inbounds"][-1].__setitem__("listen", "0.0.0.0"))
emit(
    "api-extra-service",
    lambda cfg: cfg["api"].__setitem__("services", ["StatsService", "HandlerService"]),
)


def user_stats_off(cfg):
    cfg["policy"]["levels"]["0"]["statsUserUplink"] = False


emit("user-stats-off", user_stats_off)


def api_rule_missing(cfg):
    cfg["routing"]["rules"] = cfg["routing"]["rules"][1:]


emit("api-rule-missing", api_rule_missing)


def ghost_outbound(cfg):
    cfg["routing"]["rules"].append(
        {"type": "field", "domain": ["ghost.example"], "outboundTag": "ghost"}
    )


emit("ghost-outbound", ghost_outbound)


def ghost_inbound(cfg):
    cfg["routing"]["rules"].append(
        {"type": "field", "inboundTag": ["ghost"], "outboundTag": "direct"}
    )


emit("ghost-inbound", ghost_inbound)


def duplicate_inbound_tag(cfg):
    cfg["inbounds"][0]["tag"] = "api"


emit("duplicate-inbound-tag", duplicate_inbound_tag)

with open(f"{out_dir}/bad-invalid-json.json", "w", encoding="utf-8") as handle:
    handle.write("{not json")
PY

for bad in "${TMP}"/bad-*.json; do
  if out="$(run_noxray "${bad}" 2>&1)"; then
    echo "FAIL: 无 Xray 结构校验应拒绝 $(basename "${bad}")，但 exit 0" >&2
    printf '%s\n' "${out}"
    exit 1
  fi
  assert_contains "结构校验失败输出（$(basename "${bad}")）" "FAIL:" "${out}"
  echo "ok 无 Xray：结构校验拒绝 $(basename "${bad}")"
done

echo "PASS e2e Xray 校验自测全部通过"
