#!/usr/bin/env bash
# 本地自测：构建 aarch64-unknown-linux-musl 的 pierwave-master，然后真实启动它。
#
# 需要 cross 与 Docker（cross 借助 Docker 里的 musl 交叉工具链构建）。
# 构建后调用 scripts/ci-aarch64-smoke.sh：PATH 里有 qemu-aarch64-static 时优先 qemu，
# 否则用 docker run --platform linux/arm64（本地 Docker Desktop 通常已内置 binfmt）。
#
#   ./scripts/ci-aarch64-smoke-local.sh
#   ./scripts/ci-aarch64-smoke-local.sh --backend docker
#   SKIP_BUILD=1 ./scripts/ci-aarch64-smoke-local.sh   # 复用已有目标产物
# 其余参数原样传给 ci-aarch64-smoke.sh（--image、--backend 等）。
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
bin_rel="target/aarch64-unknown-linux-musl/release/pierwave-master"

cd "$repo_root"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  if ! command -v cross >/dev/null 2>&1; then
    echo "找不到 cross。请先安装 cross（需要 Docker）：" >&2
    echo "  cargo install cross --locked" >&2
    echo "或先手动构建后用 SKIP_BUILD=1 复用 ${bin_rel}。" >&2
    exit 2
  fi
  cross build --release --locked --target aarch64-unknown-linux-musl -p pierwave-master
fi

if [ "$#" -gt 0 ]; then
  exec "$script_dir/ci-aarch64-smoke.sh" "$@" "$bin_rel"
else
  exec "$script_dir/ci-aarch64-smoke.sh" "$bin_rel"
fi
