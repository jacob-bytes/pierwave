# PierWave 主控镜像（多阶段构建）。
#
# 只打包主控：Agent 必须跑在宿主机上（要管 xray 进程、写 /etc/xray、重启 systemd 服务），
# 放进容器里既拿不到宿主机的 xray，也做不了进程守护。
#
#   docker build -t pierwave:latest .
#   docker run -d -p 127.0.0.1:8787:8787 -v pierwave-data:/data \
#     -e PIERWAVE_ADMIN_PASSWORD=<强密码> pierwave:latest
#
# 运行期是非 root（uid/gid 1000）：只需要写 /data（数据库、secret.key、Agent 缓存），
# 不需要任何 Linux capability。直接 `docker run` 时 /data 属主已是 1000；compose 用
# 一次性 `prepare-data` 服务修正 bind mount 的属主，也可用 `--user "$(id -u):$(id -g)"`
# 覆盖运行用户；见 docker-compose.yml。

# ---------- 前端 ----------
FROM node:22-bookworm-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
# 预压缩在构建期完成：运行期不再为每个资源现压，直接发 .gz 字节。
COPY scripts/precompress-web.mjs /app/scripts/precompress-web.mjs
RUN npm run build && node /app/scripts/precompress-web.mjs dist

# ---------- 主控 ----------
# 与仓库根目录 rust-toolchain.toml 相同的版本：镜像构建和 CI 用同一个 Rust。
FROM rust:1.98.1-slim-bookworm AS builder
WORKDIR /app
# 先只拷 manifest，让依赖层可以缓存
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p pierwave-master

# ---------- 运行 ----------
FROM debian:bookworm-slim
# curl 是中转 Agent 发布产物时回源用的，运行期必须存在。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl tzdata \
 && rm -rf /var/lib/apt/lists/*

# 固定 uid/gid 1000：和大多数 Linux 宿主机的首个普通用户一致，bind mount 开箱可写；
# 不一致时由 compose 的 `user:` 覆盖。非 root 进程绑 8787 不需要特权。
RUN groupadd --gid 1000 pierwave \
 && useradd --uid 1000 --gid 1000 --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin pierwave \
 && mkdir -p /data \
 && chown pierwave:pierwave /data

COPY --from=builder /app/target/release/pierwave-master /usr/local/bin/pierwave-master
COPY --from=web /app/web/dist /srv/web

# 生产 release 默认只打 info；排障时用 -e PIERWAVE_LOG=debug 覆盖。
ENV PIERWAVE_WEB_DIR=/srv/web \
    PIERWAVE_ADDR=0.0.0.0:8787 \
    PIERWAVE_DB="sqlite:///data/pierwave.db?mode=rwc" \
    PIERWAVE_AGENT_CACHE=/data/agent-cache \
    PIERWAVE_LOG=info

VOLUME ["/data"]
EXPOSE 8787
STOPSIGNAL SIGTERM
USER pierwave

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/api/v1/health || exit 1

ENTRYPOINT ["/usr/local/bin/pierwave-master"]
