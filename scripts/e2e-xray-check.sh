#!/usr/bin/env bash
# e2e 的 xray_test_command 适配器：Agent 每次原子替换 config.json 前会调用它校验
# 临时文件 config.new.json。
#
# 选择顺序：
#   1. PIERWAVE_E2E_XRAY_BIN 指定的 Xray（显式指定失效直接失败，不静默回退）；
#   2. PATH 里的 xray；
#   3. 以上都没有：scripts/e2e-xray-structure.py 的严格 JSON/结构校验。
#
# 用法：
#   e2e-xray-check.sh --describe       打印本次选择的校验方式（e2e 启动日志用）
#   e2e-xray-check.sh <config.new.json> 校验配置；失败时非 0 退出
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

resolve_xray() {
  if [ -n "${PIERWAVE_E2E_XRAY_BIN:-}" ]; then
    if [ ! -x "${PIERWAVE_E2E_XRAY_BIN}" ]; then
      echo "FAIL: PIERWAVE_E2E_XRAY_BIN 指向的 Xray 不可执行：${PIERWAVE_E2E_XRAY_BIN}" >&2
      return 1
    fi
    printf '%s\n' "${PIERWAVE_E2E_XRAY_BIN}"
    return 0
  fi
  command -v xray 2>/dev/null || true
}

XRAY_BIN="$(resolve_xray)" || exit 1

if [ "${1:-}" = "--describe" ]; then
  if [ "$#" -ne 1 ]; then
    echo "用法：e2e-xray-check.sh --describe" >&2
    exit 2
  fi
  if [ -n "${XRAY_BIN}" ]; then
    echo "e2e xray 校验：使用真实 Xray（${XRAY_BIN}）→ xray run -test -config config.new.json"
  else
    echo "e2e xray 校验：未找到 Xray（PIERWAVE_E2E_XRAY_BIN 未设置且 PATH 无 xray），退回严格结构校验（scripts/e2e-xray-structure.py）；真实 Xray 校验由 verify-xray 覆盖"
  fi
  exit 0
fi

if [ "$#" -ne 1 ]; then
  echo "用法：e2e-xray-check.sh <config.new.json>" >&2
  exit 2
fi
CONFIG=$1
if [ ! -f "${CONFIG}" ]; then
  echo "FAIL: e2e 待校验的 Xray 配置不存在：${CONFIG}" >&2
  exit 1
fi

if [ -n "${XRAY_BIN}" ]; then
  exec "${XRAY_BIN}" run -test -config "${CONFIG}"
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "FAIL: 未找到 Xray 且找不到 python3，无法做结构校验" >&2
  exit 1
fi
exec python3 "${HERE}/e2e-xray-structure.py" "${CONFIG}"
