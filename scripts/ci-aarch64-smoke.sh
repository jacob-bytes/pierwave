#!/usr/bin/env bash
# CI/本地辅助：真实启动 aarch64-unknown-linux-musl 的 pierwave-master。
#
# 检查项：
#   - `--version` 输出与仓库 Cargo.toml 的 workspace version 一致；
#   - 用临时 SQLite、临时 web fixture（<div id="root"></div>）、随机回环端口启动；
#   - 轮询 /api/v1/health，断言 status=ok 且 version 与 Cargo 版本一致；
#   - 断言 / 返回 text/html 且包含 id="root"；
#   - 任一项失败都打印主控日志并以非零退出。
#
# 用法：
#   ./scripts/ci-aarch64-smoke.sh [--backend auto|qemu|docker|native] [--image IMAGE] BINARY
#
# backend=auto：Linux aarch64 直接运行；否则优先 qemu-aarch64-static / qemu-aarch64；
# 再否则用 docker run --platform linux/arm64（CI 需先 docker/setup-qemu-action）。
# 环境变量：
#   PIERWAVE_AARCH64_RUNNER  指定 qemu 命令（可带参数，如 "qemu-aarch64-static"）
#   PIERWAVE_AARCH64_IMAGE   指定 arm64 Docker 镜像（默认 alpine:3.20）
#   PIERWAVE_AARCH64_TIMEOUT 健康检查等待秒数（默认 180）
#   PIERWAVE_REPO_ROOT       读取 Cargo.toml 的仓库根目录（默认本脚本上一级）
set -euo pipefail

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//' >&2
}

backend="auto"
image="${PIERWAVE_AARCH64_IMAGE:-alpine:3.20}"
bin=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --backend)
      [ "$#" -ge 2 ] || { echo "--backend 需要参数" >&2; exit 2; }
      backend="$2"; shift 2 ;;
    --backend=*) backend="${1#*=}"; shift ;;
    --image)
      [ "$#" -ge 2 ] || { echo "--image 需要参数" >&2; exit 2; }
      image="$2"; shift 2 ;;
    --image=*) image="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    --)
      shift
      [ "$#" -eq 1 ] && [ -z "$bin" ] || { usage; exit 2; }
      bin="$1"; shift ;;
    -*) echo "未知参数：$1" >&2; usage; exit 2 ;;
    *)
      [ -z "$bin" ] || { echo "多余参数：$1" >&2; usage; exit 2; }
      bin="$1"; shift ;;
  esac
done

[ -n "$bin" ] || { usage; exit 2; }
[ -x "$bin" ] || { echo "二进制不存在或不可执行：$bin" >&2; exit 2; }
case "$backend" in
  auto|qemu|docker|native) ;;
  *) echo "未知 backend：$backend" >&2; exit 2 ;;
esac

for tool in curl python3; do
  command -v "$tool" >/dev/null 2>&1 || { echo "缺少 $tool，无法运行冒烟" >&2; exit 2; }
done

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="${PIERWAVE_REPO_ROOT:-$(cd "$script_dir/.." && pwd)}"
cargo_toml="$repo_root/Cargo.toml"
[ -f "$cargo_toml" ] || { echo "找不到 $cargo_toml" >&2; exit 2; }
expected="$(sed -n 's/^version = "\(.*\)"/\1/p' "$cargo_toml" | head -n 1)"
[ -n "$expected" ] || { echo "无法从 $cargo_toml 读取 workspace version" >&2; exit 2; }

host_os="$(uname -s)"
host_arch="$(uname -m)"
native_arch=0
if [ "$host_os" = "Linux" ] && { [ "$host_arch" = "aarch64" ] || [ "$host_arch" = "arm64" ]; }; then
  native_arch=1
fi

if [ "$backend" = "auto" ]; then
  if [ "$native_arch" = 1 ]; then
    backend="native"
  elif [ -n "${PIERWAVE_AARCH64_RUNNER:-}" ]; then
    backend="qemu"
  elif command -v qemu-aarch64-static >/dev/null 2>&1 || command -v qemu-aarch64 >/dev/null 2>&1; then
    backend="qemu"
  elif command -v docker >/dev/null 2>&1; then
    backend="docker"
  else
    echo "没有可用的 qemu-aarch64-static / qemu-aarch64，也没有 docker，无法运行 aarch64 二进制。" >&2
    echo "Linux 可安装 qemu-user-static，或安装 Docker 后重试。" >&2
    exit 2
  fi
fi

runner=()
if [ "$backend" = "qemu" ]; then
  if [ -n "${PIERWAVE_AARCH64_RUNNER:-}" ]; then
    read -r -a runner <<< "${PIERWAVE_AARCH64_RUNNER}"
  elif command -v qemu-aarch64-static >/dev/null 2>&1; then
    runner=(qemu-aarch64-static)
  elif command -v qemu-aarch64 >/dev/null 2>&1; then
    runner=(qemu-aarch64)
  else
    echo "backend=qemu，但 PATH 里没有 qemu-aarch64-static / qemu-aarch64" >&2
    exit 2
  fi
  command -v "${runner[0]}" >/dev/null 2>&1 || {
    echo "找不到 qemu 命令：${runner[0]}" >&2
    exit 2
  }
fi

if [ "$backend" = "docker" ]; then
  command -v docker >/dev/null 2>&1 || { echo "backend=docker，但找不到 docker 命令" >&2; exit 2; }
  docker info >/dev/null 2>&1 || { echo "Docker daemon 不可用" >&2; exit 2; }
fi

timeout="${PIERWAVE_AARCH64_TIMEOUT:-180}"
case "$timeout" in
  ''|*[!0-9]*) echo "PIERWAVE_AARCH64_TIMEOUT 必须是正整数：$timeout" >&2; exit 2 ;;
esac
[ "$timeout" -gt 0 ] || { echo "PIERWAVE_AARCH64_TIMEOUT 必须是正整数：$timeout" >&2; exit 2; }

work="$(mktemp -d "${TMPDIR:-/tmp}/pierwave-aarch64-smoke.XXXXXX")"
log="$work/master.log"
health_file="$work/health.json"
headers_file="$work/root.headers"
body_file="$work/root.html"
pid=""
docker_name=""

abs_bin="$(cd "$(dirname "$bin")" && pwd)/$(basename "$bin")"
app_dir="$(dirname "$abs_bin")"
app_name="$(basename "$abs_bin")"

show_logs() {
  if [ -n "$docker_name" ] && command -v docker >/dev/null 2>&1; then
    echo "----- docker logs (${docker_name}) -----" >&2
    docker logs "$docker_name" 2>&1 | tail -n 200 >&2 || true
    docker inspect -f 'status={{.State.Status}} exit={{.State.ExitCode}}' "$docker_name" 2>/dev/null >&2 || true
  fi
  if [ -s "$log" ]; then
    echo "----- master log (${log}) -----" >&2
    tail -n 200 "$log" >&2 || true
  fi
}

cleanup() {
  local status=$?
  trap - EXIT
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  if [ -n "$docker_name" ]; then
    docker rm -f "$docker_name" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

fail() {
  echo "::error::$*" >&2
  show_logs
  exit 1
}

run_version() {
  if [ "$backend" = "docker" ]; then
    docker run --rm --platform linux/arm64 --user "$(id -u):$(id -g)" \
      --volume "${app_dir}:/app:ro" \
      --entrypoint "/app/${app_name}" "$image" --version
  elif [ "$backend" = "qemu" ]; then
    "${runner[@]}" "$abs_bin" --version
  else
    "$abs_bin" --version
  fi
}

version_err="$work/version.err"
if ! got="$(run_version 2>"$version_err")"; then
  cat "$version_err" >&2 || true
  fail "aarch64 产物无法执行 --version（backend=${backend}）"
fi
if [ -s "$version_err" ]; then
  cat "$version_err" >&2 || true
fi
got="$(printf '%s\n' "$got" | tr -d '\r' | awk 'NF { line = $0 } END { print line }')"
[ "$got" = "$expected" ] || fail "--version 输出 '${got}'，期望 Cargo.toml 的 '${expected}'"
echo "aarch64 --version ok: ${got}"

mkdir -p "$work/web"
printf '<div id="root"></div>\n' > "$work/web/index.html"

port="$(python3 - <<'PY'
import socket

with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
    sock.bind(("127.0.0.1", 0))
    print(sock.getsockname()[1])
PY
)"
case "$port" in
  ''|*[!0-9]*) fail "无法分配随机回环端口" ;;
esac

local_env() {
  PIERWAVE_ADDR="127.0.0.1:${port}" \
  PIERWAVE_DB="sqlite://${work}/pierwave.db?mode=rwc" \
  PIERWAVE_WEB_DIR="${work}/web" \
  PIERWAVE_ADMIN_PASSWORD="aarch64-smoke-pass" \
    "$@" >"$log" 2>&1 &
  pid=$!
}

if [ "$backend" = "docker" ]; then
  docker_name="pierwave-aarch64-smoke-$$-${RANDOM}"
  if ! docker run --name "$docker_name" --detach --platform linux/arm64 \
      --user "$(id -u):$(id -g)" \
      --workdir /data \
      --publish "127.0.0.1:${port}:${port}" \
      --env "PIERWAVE_ADDR=0.0.0.0:${port}" \
      --env "PIERWAVE_DB=sqlite:///data/pierwave.db?mode=rwc" \
      --env "PIERWAVE_WEB_DIR=/web" \
      --env "PIERWAVE_ADMIN_PASSWORD=aarch64-smoke-pass" \
      --volume "${app_dir}:/app:ro" \
      --volume "$work:/data" \
      --volume "$work/web:/web:ro" \
      --entrypoint "/app/${app_name}" \
      "$image" >"$work/docker-run.out" 2>"$work/docker-run.err"; then
    cat "$work/docker-run.err" >&2 || true
    fail "docker run --platform linux/arm64 启动失败"
  fi
elif [ "$backend" = "qemu" ]; then
  local_env "${runner[@]}" "$abs_bin"
else
  local_env "$abs_bin"
fi

is_alive() {
  if [ -n "$docker_name" ]; then
    [ "$(docker inspect -f '{{.State.Running}}' "$docker_name" 2>/dev/null || true)" = "true" ]
  else
    kill -0 "$pid" 2>/dev/null
  fi
}

health_ok=0
for _ in $(seq 1 "$timeout"); do
  if ! is_alive; then
    break
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:${port}/api/v1/health" -o "$health_file" 2>/dev/null; then
    health_ok=1
    break
  fi
  sleep 1
done

if [ "$health_ok" != 1 ]; then
  fail "aarch64 主控没有在 ${timeout}s 内通过 /api/v1/health（进程已退出或未就绪）"
fi

if ! python3 - "$health_file" "$expected" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as fh:
    data = json.load(fh)
assert data.get("status") == "ok", data
assert data.get("version") == sys.argv[2], (data.get("version"), sys.argv[2])
print("aarch64 health ok:", data.get("version"))
PY
then
  fail "health 响应不符合预期（status 必须为 ok，version 必须为 ${expected}）"
fi

if ! curl -fsS --max-time 10 -D "$headers_file" -o "$body_file" "http://127.0.0.1:${port}/"; then
  fail "GET / 失败"
fi
if ! grep -qi '^content-type:[[:space:]]*text/html' "$headers_file"; then
  echo "----- response headers -----" >&2
  cat "$headers_file" >&2 || true
  fail "/ 的 Content-Type 不是 text/html"
fi
if ! grep -q 'id="root"' "$body_file"; then
  echo "----- body (first 200 bytes) -----" >&2
  head -c 200 "$body_file" >&2 || true
  echo >&2
  fail "/ 返回的 HTML 不包含 id=\"root\""
fi

echo "aarch64 SPA ok: / returned text/html with id=\"root\""
echo "aarch64 smoke passed (backend=${backend}, version=${got})"
