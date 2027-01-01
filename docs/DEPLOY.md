# 部署

<a id="prerequisites"></a>
## 部署前置条件 / Network & host prerequisites

部署前先核对下面这张表。未列出的端口一律不需要对外开放；主控本身只监听 HTTP，TLS 终止在反向代理。
Check this table before deploying. No port not listed here needs to be exposed; the master only
serves plain HTTP and TLS terminates at the reverse proxy.

| 项目 / Item | 方向与端口 / Direction & port | 说明 / Notes |
|---|---|---|
| 面板与反代 / Panel & reverse proxy | 公网 `443/tcp` → 反代 → 主控 `127.0.0.1:8787` | 浏览器、API 与订阅走 HTTPS；`/api/agent/ws`、`/api/v1/public/ws` 需要 WebSocket upgrade；透传 `X-Forwarded-Proto`/`Host`，按 `PIERWAVE_TRUSTED_PROXIES` 覆盖 `X-Forwarded-For`。不要把 8787 直接发布到公网。 |
| 主控回环监听 / Master loopback | `127.0.0.1:8787/tcp` | systemd 安装器默认只绑 `127.0.0.1`；Docker 容器内监听 `0.0.0.0:8787`，但 compose 只把端口发布到宿主机 `127.0.0.1:8787`（等效回环）。systemd 下 `--bind` 显式传非回环地址会告警。`PIERWAVE_ADDR` 里的 IPv6 写成 `[::1]:8787`。 |
| Agent 出站 / Agent outbound | Agent → 主控 `443/tcp`（`wss://<面板域名>/api/agent/ws`） | Agent 只反向连出，不开放管理入站端口；安装/升级脚本与发布产物也经主控（HTTPS）。NAT 后可用。每台 Agent 主机还需本机 Xray-core 与运行中的 `xray` 服务。 |
| 节点监听 / Node listeners | 各节点 `port`（NAT 另设 `public_port`） | 在防火墙与服务器「允许端口」里放行；订阅与探测用 `public_port`，Agent 仍监听 `port`。端口按节点协议（TCP/UDP）放行。 |
| 转发入口 / Forward entry | 入口端口 → 客户端/用户 | 入口端口可显式填写或由主控从 `20000–29999` 自动分配；只对真实客户端网段开放。 |
| 转发目标与跳间 / Targets & hop ports | 最后一跳 → 目标端口；链成员之间 `20000–29999`（或显式端口） | 中间跳端口只放行上一跳出口 IP；目标端口由最后一跳访问。UDP 规则使用 `udp`/`both` 协议时需放行 UDP；realm 的加密端点仍是无客户端认证的开放中继，必须用防火墙限制来源。 |
| Xray 统计 API / Stats API | `127.0.0.1:10085/tcp`（本机回环） | Agent 的健康检查、流量采样与 `statsquery` 使用；**不要**暴露到公网，也不要用作转发/节点端口（保留端口）。 |
| realm 引擎 / realm engine | 可选；`/usr/lib/pierwave/bin/realm` | 规则显式选择 realm，或需要 native/nftables 不支持的能力（例如 UDP 转发、`least_conn` 选路）时需要；`install.sh` 会尝试从 GitHub 下载并校验内联 sha256，失败只跳过安装（面板仍可用）。 |
| nftables 引擎 / nftables engine | Linux 内核 `nf_tables`、`nft` 命令、`CAP_NET_ADMIN`、conntrack | Agent 以 root 运行 systemd unit 时具备 `CAP_NET_ADMIN`；需要 `nf_conntrack`（用于清理随规则删除的连接跟踪项）。非 Linux 或没有 `nft` 时该引擎不可用，改用 native/realm/tunnel。多目标选路使用 `vmap { … goto 目标链 }` + 目标链内 `meta l4proto tcp\|udp dnat …`：**修复后的 Agent 在 nft 1.0.6（Debian 12）与 1.1.3（Debian 13）上均可用**；**旧 Agent（仍生成 `vmap { … dnat … }`）在 nft 1.1.3 上会因语法探测失败而保持 `nftables_available=false`**，升级 Agent 后重新应用即可。另注意 nftables 的 DNAT 目标不要填 `127.0.0.1`：受内核 `route_localnet=0` 限制，回环目标可能无法送达；请使用该机非回环地址（如内网或公网 IP）。 |
| tunnel 引擎 / tunnel engine | 链成员之间所选端口（TCP，`both` 时同端口 QUIC/UDP） | 自研 TLS/Noise 帧中继；`tls` 模式需要每跳受信证书（或主控 CA），`noise` 模式无需 CA；按 `protocol` 放行 TCP/UDP。 |
| 主控出站 GitHub / Master outbound GitHub | `https://github.com`、`https://api.github.com`、`https://objects.githubusercontent.com`（443） | `install.sh` 下载主控/Agent 发布与 realm、主控为中转下载 Agent、更新检查、国家探测默认走 `https://www.cloudflare.com/cdn-cgi/trace`。离线或受限网络：用 `PIERWAVE_RELEASE_BASE` / `PIERWAVE_AGENT_RELEASE_BASE` / `PIERWAVE_AGENT_DIST` 提供本地镜像；在「设置」关闭更新检查（`update_check_enabled`）或关闭国家自动探测（`master_geo_auto=false`，可另配 `master_geo_url`）。 |
| 外部回调 / External callbacks | 主控 → Webhook（仅 `https://`）、Telegram API、WebDAV | 告警与异地备份的出站；不需要任何入站回调端口。Webhook 仅接受 https，旧的 http 值会被保留但标记无效且不投递。 |

能力边界：nftables 仅 Linux；Agent 侧转发/隧道依赖 systemd 与 root；统计 API 与主控回环地址不要通过反代暴露。
nftables 补充：修复后的 Agent 用 `vmap goto` 目标链做 DNAT，nft 1.0.6 与 1.1.3 均已实测可用；旧 Agent 在 1.1.3 上仍不可用。DNAT 目标避免 `127.0.0.1`（`route_localnet=0`），改用该机非回环地址。
`docs/DEPLOY.md` 各引擎章节给出具体配置与验证命令。

> Capability boundaries: nftables is Linux-only; Agent forwarding/tunnels assume systemd and root;
> never expose the stats API or the master loopback address through the reverse proxy. See the
> engine sections below for configuration and verification commands.
> nftables note: fixed agents emit `vmap { … goto target-chain }` plus target-chain DNAT and work
> on both nft 1.0.6 and 1.1.3; older agents still fail the syntax probe on 1.1.3. Avoid
> `127.0.0.1` as an nftables DNAT target (`route_localnet=0`); use a non-loopback address of
> the host instead.

## Docker（推荐给只想快速看效果的人）

```bash
git clone https://github.com/jacob-bytes/pierwave.git && cd pierwave
cp .env.example .env      # 填 PIERWAVE_ADMIN_PASSWORD
docker compose up -d
```

- 面板：`http://127.0.0.1:8787`。compose **默认只把端口发布到宿主机回环地址**，
  公网访问请在前面加 nginx / Caddy 并启用 HTTPS（见下一节），不要把端口改成 `0.0.0.0`。
- 首次登录：用户名固定 `admin`，密码来自 `.env` 的 `PIERWAVE_ADMIN_PASSWORD`（至少 8 个字符，
  建议 12 位以上；为空时 compose 直接拒绝启动）。若绕过 compose 直接 `docker run` 且没有设置
  该变量，主控首次建库时会生成随机密码并写到 `/data/initial-admin-password`（0600），日志只输出
  该路径；仅当数据库在内存中或该文件写失败且 stderr 是交互终端时才打印到终端，非交互运行不会
  输出明文。登录后请立即在「账号设置」修改密码并删除该文件。已有数据库不会因修改 `.env` 或重装
  而重置管理员密码。
- 数据：`./data`（bind mount，含 `pierwave.db`、`secret.key` 与 `agent-cache/`），重建容器不丢。
- 健康检查：compose 的 `healthcheck` 与镜像 `HEALTHCHECK` 都探就绪接口
  `/api/v1/ready`（数据库探测与主密钥检查通过时 200；存活但未就绪 503），`/api/v1/health` 仅表示进程存活。
- 日志：compose 给主控服务设置了 `json-file` 驱动上限（单文件 10 MiB、最多 3 个），避免长期
  运行写满磁盘；改用 journald / fluentd 等驱动时请保留同样的上限。
- 前端在**镜像构建阶段**完成 `npm run build` 与预压缩，运行期不依赖 Node；
  镜像内也保留 `curl`（Agent 升级中转回源要用）。
- 容器以非 root（uid/gid 1000）运行，只写 `/data`，不需要任何 capability。
  compose 会先跑一个一次性的 `prepare-data` 容器，把 `./data` 的属主改成运行用户
  （全新机器上 bind mount 常由 Docker 以 root 创建，不处理会写不了 SQLite）。
  宿主机用户不是 1000 时，用
  `PIERWAVE_UID=$(id -u) PIERWAVE_GID=$(id -g) docker compose up -d`，
  `prepare-data` 会按同一组变量 chown，**不需要**手动处理目录。
- **Agent 不进容器**：它需要操作宿主机的 xray 进程与 systemd。
- **Agent 分发**：镜像不内置 Agent 安装包；systemd 安装器会自动下载到
  `/opt/pierwave/agent-dist`。Docker 部署需要自己把含 `pierwave-agent-<target>`、
  `SHA256SUMS-<target>` 与 `.sig` 的目录挂进容器并把 `PIERWAVE_AGENT_DIST` 指过去，
  否则面板纳管会返回 `502 install.dist_unavailable`。

### 反代与 HTTPS / Reverse proxy and HTTPS

主控自身只监听 HTTP，TLS 必须由反向代理终止。把面板域名反代到
`127.0.0.1:8787`，并注意以下几点：

1. **WebSocket**：`/api/agent/ws` 与 `/api/v1/public/ws` 需要 upgrade 头；
2. **真实客户端 IP**：用 `$remote_addr` **覆盖** `X-Forwarded-For`，不要追加；
3. **协议与 Host**：透传 `X-Forwarded-Proto: https` 与原始 `Host`，**并用
   `$http_host` 覆盖 `X-Forwarded-Host`**（不要透传客户端自带值；面板的 CSRF
   同源校验优先采信 `X-Forwarded-Host`，不覆盖会让伪造头通过同源判定）。nginx 要写
   `proxy_set_header Host $http_host;` ——`$host` 会丢掉非默认端口；否则生成的
   Agent 安装命令会退回 `http://`，面板的 CSRF 同源校验也会对不上；
4. **概览筛选查询串**：GET 的 `server_ids` 上限是 **128** 个（与 Web 的
   `SERVER_IDS_GET_LIMIT` 一致；128 个 legacy UUID 约 4.8 KB、compact 约
   2.7 KB，nginx 默认 `large_client_header_buffers 4 8k` 已足够，**不需要**
   为筛选放宽请求行）。更大的筛选 Web 会自动改走同一路径的 **POST + JSON
   body**，支持去重后最多 **500** 个 id，不占请求行。旧客户端若仍发超限 GET，
   主控返回 400 `query.server_ids_too_many_get`（`params.limit` / `actual`，
   提示改用 POST）；若请求先被反代的请求行上限拦下则是反代的 **414**。POST
   超过 500 个返回 400 `query.server_ids_too_many`（见
   [OVERVIEW-SERVER-FILTER.md](OVERVIEW-SERVER-FILTER.md)）。
5. **上传体积**：备份恢复等接口会上传较大的文件，nginx 默认
   `client_max_body_size 1m` 会直接返回 **413**（请求没到主控）。按
   `PIERWAVE_BACKUP_MAX_BYTES`（默认 2 GiB）调整，例如：

   ```nginx
   # server {} 中
   client_max_body_size 2g;
   ```

nginx 示例（`map` 放在 `http {}` 里）：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    http2 on;
    server_name panel.example.com;

    # 概览筛选 GET 最多 128 个 UUID（约 4.8 KB，默认 8k 请求行已够）；
    # 更大筛选由 Web 自动走 POST JSON body（最多 500 个）。
    # 备份恢复等上传较大；默认 1m 会 413。按 PIERWAVE_BACKUP_MAX_BYTES 调整。
    client_max_body_size 2g;

    ssl_certificate     /etc/letsencrypt/live/panel.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/panel.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        # 保留客户端原始 Host（含非默认端口）；$host 会丢掉端口。
        proxy_set_header Host $http_host;
        # 覆盖而不是透传：CSRF 同源判定采信 X-Forwarded-Host，不能被客户端伪造。
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        # 覆盖而不是追加：不要让客户端自带的值传进来
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}
```

Caddy 更简单（自动签发证书、自动处理 WebSocket 与转发头）：

```caddyfile
panel.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

**Docker 下的真实 IP**：compose 把端口发布在 `127.0.0.1`，宿主机的反代连进来后，
容器看到的来源是 Docker 网桥网关（通常 `172.x.x.x`），不是 `127.0.0.1`。
需要按真实 IP 做登录限流/审计时，在 `.env` 里设置并取消 `docker-compose.yml`
中对应行的注释：

```dotenv
PIERWAVE_TRUSTED_PROXIES=172.16.0.0/12
```

该列表会**替换**默认的回环信任；反代在其它内网机器上时改成对应 CIDR。
反代与主控同机、直接用 systemd 部署（非 Docker）时默认只信回环，无需设置。

> **⚠️ 不设置会怎样**：Docker 默认拓扑下所有访客共享网桥 IP，登录限流、
> 审计与公开页限流都会落在同一个桶里（不是安全漏洞，但会让限流误伤、日志
> 无法区分访客）。因此配置为空时，主控启动会打一条 `warn` 提醒设置
> `PIERWAVE_TRUSTED_PROXIES`；**不会**为了“能用”而默认信任任意网段。
> 只把真正运行反代的网段写进列表，不要用 `0.0.0.0/0`。
>
> **⚠️ What happens if unset**: in the default Docker topology every visitor
> shares the bridge IP, so login rate limiting, audit and public-status limits
> all land in one bucket (not a security hole, but limits misfire and logs cannot
> distinguish visitors). The master logs a warning at startup when the list is
> empty. It never trusts arbitrary networks by default; add only the reverse
> proxy CIDR, never `0.0.0.0/0`.

> **English.** `docker compose up -d` publishes port 8787 on **loopback only**
> (`127.0.0.1`); put nginx or Caddy in front for public access and TLS. The image
> builds the SPA during `docker build` (Node is not needed at runtime) and runs as
> a non-root user (uid/gid 1000) that only writes `/data`. A one-shot `prepare-data`
> compose service chowns the `./data` bind mount to the runtime user first (Docker
> often creates that directory as root on a fresh host), so no manual `chown` is
> needed; if your host user is not 1000, pass
> `PIERWAVE_UID=$(id -u) PIERWAVE_GID=$(id -g)` and the same service uses those ids.
> The reverse proxy must upgrade WebSocket connections
> (`/api/agent/ws`, `/api/v1/public/ws`), overwrite `X-Forwarded-For` with
> `$remote_addr`, and forward `X-Forwarded-Proto: https` and the original `Host`,
> **overwriting `X-Forwarded-Host` with `$http_host`** (the CSRF same-origin check
> trusts that header, so it must never carry a client-supplied value) so generated
> install commands stay on `https://` and CSRF same-origin checks pass. On nginx use
> `proxy_set_header Host $http_host;` (not `$host`, which drops a non-default port)
> and raise the upload limit — nginx's `client_max_body_size`
> defaults to `1m` and answers **413** for backup restore uploads; set it to match
> `PIERWAVE_BACKUP_MAX_BYTES` (default 2 GiB), for example `2g;`:
>
> ```nginx
> # Preserve the client's Host including a non-default port; $host drops the port.
> proxy_set_header Host $http_host;
> # Overwrite X-Forwarded-Host: the CSRF check trusts it and it must not be spoofable.
> proxy_set_header X-Forwarded-Host $http_host;
> # Backup restore uploads are large; nginx's 1m default returns 413.
> client_max_body_size 2g;
> ```
>
> The overview filter accepts at most **128** `server_ids` on GET (128 legacy
> UUIDs are ~4.8 KB, inside nginx's default 8 KB request line, so no request-line
> enlargement is needed). Larger filters automatically use POST + JSON body on
> the same paths, accepting up to **500** ids after dedupe. A legacy oversized
> GET is rejected by the master with 400 `query.server_ids_too_many_get`
> (`params.limit` / `actual`, telling clients to use POST); a request stopped by
> the proxy's request-line limit first gets its **414**. POST with more than 500
> ids returns 400 `query.server_ids_too_many`
> (see [OVERVIEW-SERVER-FILTER.md](OVERVIEW-SERVER-FILTER.md)).
> Behind Docker the container sees the bridge gateway as the peer; set
> `PIERWAVE_TRUSTED_PROXIES` (for example `172.16.0.0/12`) to trust the forwarded
> client address. That list replaces the loopback default; a same-host systemd
> deployment needs no extra setting.
> The image does not bundle an Agent distribution. The systemd installer downloads one to
> `/opt/pierwave/agent-dist`; a Docker deployment must mount a directory containing
> `pierwave-agent-<target>`, `SHA256SUMS-<target>` and its `.sig` and set
> `PIERWAVE_AGENT_DIST` to it, or panel enrollment returns `502 install.dist_unavailable`.

### Docker 升级、回滚与备份 / Docker upgrade, rollback and backup

**固定镜像标签。** compose 默认用 `build: .` + `image: pierwave:latest`；生产环境请在每次升级前
给当前镜像打固定标签（例如 `docker tag pierwave:latest pierwave:<当前版本>`），或把 `image:`
固定到具体版本 / digest，不要长期依赖 `latest`。

**升级步骤：**

1. **先备份**：在面板「设置 → 备份」导出（默认已用 `PWSB` 加密），并单独保存 `data/secret.key`
   （或记录 `PIERWAVE_SECRET_KEY`）；如需文件级快照：
   `docker compose stop pierwave && tar -czf pierwave-data-<时间>.tar.gz data && docker compose start pierwave`
   （归档含证书私钥与密码哈希，权限请设为 0600）。compose 默认用 bind mount `./data`；若改用
   命名 volume（如 `pierwave-data`），用一次性容器做等价快照：
   `docker run --rm -v pierwave-data:/data -v "$PWD":/backup alpine tar czf /backup/pierwave-data-<时间>.tar.gz -C /data .`
   （或在升级前给该 volume 打快照 / 由存储层做快照）。镜像内**没有** `sqlite3`；手工一致性备份请在
   宿主机用 `sqlite3 data/pierwave.db ".backup '<路径>'"`，或停容器后复制整个 `data/`（含 `-wal`/`-shm`）。
2. **取新版本**：`git fetch --tags && git checkout <vX.Y.Z>` 后 `docker compose build pierwave`；
   使用预构建镜像时改为拉取固定标签并 `docker compose pull pierwave`。
3. **重建**：`docker compose up -d --force-recreate prepare-data pierwave`（`prepare-data` 会按
   `PIERWAVE_UID`/`PIERWAVE_GID` 修正 `./data` 属主）。
4. **验证**：`docker compose ps` 显示 healthy；`curl -fsS http://127.0.0.1:8787/api/v1/ready`
   返回 200；面板 HTML 含 `<div id="root">`；`docker compose logs --tail=100 pierwave` 无迁移/启动错误。

**回滚：**

1. 停新容器并保留现场：`docker compose stop pierwave`。
2. 切回升级前的旧镜像标签（或 `git checkout <旧 tag>` 后重新 build），
   `docker compose up -d --force-recreate pierwave`。
3. **数据库**：新版本可能已迁移 schema，旧二进制未必能读新库。停服后还原升级前备份或 `./data`
   快照；恢复时保留 `data/secret.key`（或同一 `PIERWAVE_SECRET_KEY`），否则加密备份与设置秘密
   无法解密。恢复后重新登录、核对 `/api/v1/ready` 与 Agent 连接。
4. 若镜像内恢复走的是面板 API，需要先用新版本启动并上传备份；确认无法启动时按上文宿主机
   `sqlite3` / `data/` 快照回退。

**日志上限**：compose 已为主控服务配置 `json-file` 驱动 `max-size: 10m`、`max-file: 3`；改用
journald / fluentd 等驱动时请保留等价上限，并用 `docker inspect` 核对，避免长期运行写满磁盘。

> **English.** Pin the image tag/digest before upgrading. Back up through the panel (encrypted by
> default) or with host-side `sqlite3` (the image has no `sqlite3`), keep `data/secret.key` separate,
> then build/pull the target tag, recreate the stack and verify `/api/v1/ready` plus the panel HTML.
> To roll back, stop the service, recreate the previous image tag, and restore the pre-upgrade
> backup/data snapshot if the old binary cannot read the migrated schema. The compose service caps
> `json-file` logs at 10 MiB × 3 files; keep an equivalent cap with other drivers.

<a id="health-checks"></a>
## 健康检查：liveness 与 readiness / Health checks: liveness and readiness

| 端点 / Endpoint | 语义 / Meaning | 何时用 / When to use |
|---|---|---|
| `GET /api/v1/health` | **liveness**：进程能提供 HTTP 服务即 200，不查数据库，返回 `status` 与 `panel_name` / process is serving; no database check | systemd 重启判定、进程存活监控、负载均衡的存活检查 / process-alive monitoring and restart decisions |
| `GET /api/v1/ready` | **readiness**：未认证（read-scope API Token 也允许），绕过设置缓存，直接做 2 秒超时的只读数据库探测（`SELECT 1` + `SELECT COUNT(*) FROM settings`），并确认已保存的 `hmac_secret_v1`（若存在）能用当前主密钥解密；就绪返回 200 `{"status":"ready"}`，否则 503 `{"status":"not_ready"}`（响应体只有 `status`，错误细节只写 WARN 日志）/ unauthenticated (read-scope API tokens allowed too), bypasses the settings cache, direct 2s read-only DB probe (`SELECT 1` + `SELECT COUNT(*) FROM settings`) plus a check that stored `hmac_secret_v1` (if present) decrypts with the current master key; 200 `{"status":"ready"}` or 503 `{"status":"not_ready"}` (body has only `status`; error detail is logged at WARN) | Docker `HEALTHCHECK` / compose、systemd 安装器 install/upgrade/status、反代或负载均衡上游就绪、外部监控 / Docker healthcheck, installer probes, upstream readiness and external monitoring |

- 两个端点都不需要登录、都不进公开状态页限流桶（与 `/api/v1/health` 同级的公开白名单）；read-scope API Token 也可访问两者，且不受按 IP 的认证失败锁定影响。
- 安装器优先探 `/api/v1/ready`；只有返回 **404**（旧主控还没有该路由）才回退探
  `/api/v1/health`；`/ready` 返回 **503** 视为失败，不回退——否则数据库故障会被 `/health` 的
  200 掩盖。`install` / `upgrade` / `status` 共用同一套探测逻辑（`status` 的失败只告警）。
- 探测地址由实际绑定地址推导：`0.0.0.0` → `127.0.0.1`、`::` → `[::1]`、具体 IP → 自身、
  IPv6 加方括号。`upgrade` / `status` / `restart` 不带 `--bind`/`--port` 时从 systemd unit 的
  `Environment=`/`EnvironmentFile=`（含 drop-in）与 `/etc/pierwave/pierwave.env` 读取
  `PIERWAVE_ADDR`；显式参数优先。`PIERWAVE_HEALTH_URL` 可显式覆盖 API 探测 URL（测试/自定义）。
- 外部监控建议：每 30–60 秒 GET `https://<面板>/api/v1/ready`，连续 2–3 次非 200 告警；进程
  存活用 `/api/v1/health`；不要用 `/ready` 的数据库检查触发自动重启（数据库短暂抖动不应重启
  主控）。同时检查 `/` 返回含 `<div id="root">` 的 HTML。两者都不限流，适合秒级轮询。
- 安装 / 升级总结会打印探测结果（`ready` / `health` / `custom`），失败时打印实际探测 URL 与
  HTTP 状态（503 还会解释「存活但未就绪」）。

> **English.** `/api/v1/health` is liveness (process serving, no DB check); `/api/v1/ready` is
> readiness (unauthenticated; read-scope API tokens allowed too; bypasses the settings cache and
> runs a 2 s read-only DB probe — `SELECT 1` + `SELECT COUNT(*) FROM settings` — plus a check that
> the stored `hmac_secret_v1`, if present, decrypts with the current master key; 200 `ready` / 503
> `not_ready`, body has only `status` and error details are logged at WARN). Both are public and rate-limit exempt.
> The installer probes `/ready` first and falls back
> to `/health` only on HTTP 404 (older masters); a 503 is a failure. Probe hosts are derived from
> the actual bind (`0.0.0.0`→`127.0.0.1`, `::`→`[::1]`, a specific IP→itself, IPv6 bracketed), and
> `upgrade`/`status` read the configured `PIERWAVE_ADDR` (unit `Environment=`/`EnvironmentFile=`,
> drop-ins, then env file; explicit flags win). Use `/ready` for Docker/upstream readiness and
> external alerting, `/health` for liveness.

## systemd（生产推荐）

```bash
sudo bash scripts/install.sh install
sudo scripts/install.sh status
sudo scripts/install.sh upgrade
sudo scripts/install.sh uninstall --purge   # 连数据一起删，谨慎
```

`install` 下载并验签主控二进制与 Agent 分发目录；`>=0.20.5` 默认使用二进制内嵌 SPA，
不下载也不要求 web 包。新 release 不再发布 `pierwave-web-<tag>.tar.gz`（它只是 workflow
内部 artifact，不上传为 release 资产，也不在 `SHA256SUMS-<target>` 中）。`<0.20.5` 的旧
release 仍可能有该包，安装器保留旧版本验签安装；`--web-archive` / `PIERWAVE_WEB_ARCHIVE`
只适用于这些旧版本，对 `>=0.20.5` 显式指定会被明确拒绝（不会静默跳过，也不会安装未验证
内容），外部前端覆盖请用 `PIERWAVE_WEB_DIR`。使用旧版 install.sh（`<=0.20.5`）安装新
release 时可能仍会找 web tar 而失败，请用新 release 自带的 `scripts/install.sh`。
主控二进制下载失败时不再用 `curl -f` 吞掉响应体，而是打印 HTTP 状态、主控返回的响应体
（含 `install.dist_unavailable` 等错误码）与 curl 错误，并以非 0 退出。

| 路径 | 内容 |
|---|---|
| `/opt/pierwave/releases/<version>/pierwave-master` | 版本化主控二进制（每个版本一个目录，0755；不覆盖；安装/升级成功后按 `PIERWAVE_RELEASE_KEEP` 清理旧目录） |
| `/opt/pierwave/current` | 指向当前版本目录的符号链接（临时链接 + rename 原子切换） |
| `/opt/pierwave/web/dist` | 面板前端（只在 `<0.20.5` 旧版本或旧的显式 web 包安装时更新；`>=0.20.5` 默认使用内嵌 SPA 且全新安装不创建此目录，升级时保留已有目录供旧二进制回滚与显式 `PIERWAVE_WEB_DIR` 覆盖） |
| `/opt/pierwave/agent-dist` | Agent 分发目录（`PIERWAVE_AGENT_DIST`），供 `/api/agent/install/{target}` 下发 |
| `/opt/pierwave/backups` | 升级前 / 已有安装重装前的数据库一致性快照与配置（`upgrade-<时间戳>/`、`install-<时间戳>/`，见下） |
| `/etc/pierwave/pierwave.env` | 监听地址、数据库、Agent 发布缓存（`PIERWAVE_AGENT_CACHE`）、管理员密码（0600） |
| `/var/lib/pierwave` | 数据目录（数据库、`secret.key`、`agent-cache/`；保留，除非 `uninstall --purge`） |

systemd unit 设置 `WorkingDirectory=/opt/pierwave` 与
`Environment=PIERWAVE_AGENT_DIST=/opt/pierwave/agent-dist`，**不再写
`PIERWAVE_WEB_DIR`**：`>=0.20.5` 的发布二进制内嵌 SPA，默认使用编译期前端；旧版本或
旧显式前端包留下的 `/opt/pierwave/web/dist` 让未启用 feature 的旧二进制回滚时仍能按
`WorkingDirectory` 下的相对路径 `web/dist` 找到前端，也用于显式 `PIERWAVE_WEB_DIR`
覆盖。升级时旧的受管 unit 模板（带 `PIERWAVE_WEB_DIR`）会自动刷新为不带该变量的新模板；
与已知默认模板不同的手写/自定义 unit 不覆盖，只打印 warning。

**默认回环绑定与 `--bind` / Loopback default and `--bind`：** 全新安装默认写
`PIERWAVE_ADDR=127.0.0.1:8787`，unit 的 `ReadWritePaths=/var/lib/pierwave` 只放行数据目录。
面板只监听回环时不会被其他主机以明文 HTTP 访问；对外提供服务请在前面配置 HTTPS 反向代理，并在
纳管 Agent 前设置 `agent_base_url`（设置页）或让反代透传 `X-Forwarded-Proto: https`，安装命令
才会是 `https://`。需要监听其他网卡时显式传 `--bind <地址>`（不带端口的 IPv4 或 IPv6：
`10.0.0.5`、`::1` 或 `[::1]`；`PIERWAVE_ADDR` 里 IPv6 写成 `[::1]:8787`）；任何非回环地址都会
在改动前和安装总结里打印醒目安全警告。`--bind` 在全新安装写入 env；已有安装显式传
`--bind`/`--port` 时会更新 env 里的 `PIERWAVE_ADDR`（保留管理员密码与其它键），环境变量
`PIERWAVE_ADDR` 仅在未显式传参时作为安装初始值，且已有安装的 unit/env 配置在探测时优先。
非法值（主机名、带端口、越界 IPv4、非法 IPv6）会在下载/改动任何文件前拒绝。
旧安装器写入的非回环地址（如 `0.0.0.0:8787`）不会被自动改写；`install` / `status` 会持续打印
安全警告，确认要改回回环时用 `sudo scripts/install.sh install --bind 127.0.0.1`。

**Agent 发布缓存 / Agent release cache：** 旧安装器没有设置 `PIERWAVE_AGENT_CACHE`，主控默认
相对路径 `data/agent-cache`，在 `WorkingDirectory=/opt/pierwave` 且 `ProtectSystem=strict` 下
只读，发布缓存写入会失败（`cache_release` 非致命，路径无父目录/创建/写入/改名失败都会记 WARN 日志，产物仍
照常返回给请求方）。安装器现在：

- 全新安装写入 `PIERWAVE_AGENT_CACHE=/var/lib/pierwave/agent-cache`，并创建该目录（0700，位于
  `ReadWritePaths` 内）；`install` 对已有安装会自动把该键补进 `pierwave.env`（自定义值保留并
  在不在数据目录下时告警）。
- 缓存属于数据目录：`uninstall` 默认保留，`--purge` 与数据一起删除；目录内含 Agent 发布
  二进制（已验签副本），按数据目录同一保留策略管理。
- 可用 `PIERWAVE_AGENT_CACHE` 自定义缓存位置；若放到数据目录外，需同时在 unit 的
  `ReadWritePaths` 里放行，否则 systemd 下仍不可写。

**首次登录 / First login：** 用户名固定为 `admin`。密码来源按优先级：

1. 安装器生成并写入 `/etc/pierwave/pierwave.env` 的 `PIERWAVE_ADMIN_PASSWORD`（全新安装且未显式
   传 `--admin-password` 时会打印一次；显式传入时只写入 env、不打印；已有数据库/已有 env 不会
   重置，已有数据重装也不会打印新的一次性密码）；
2. 启动主控时显式设置的 `PIERWAVE_ADMIN_PASSWORD`（仅首次建库生效，至少 8 个字符，建议 12 位
   以上）；
3. 新库且未设置密码变量时，主控生成随机密码写入 `<数据目录>/initial-admin-password`（0600），
   日志只输出该路径，不再把明文写进日志。仅当数据库在内存中或该文件写失败、且 stderr 是交互
   终端时才直接打印到终端；非交互场景不会输出明文。Docker 下即 `/data/initial-admin-password`。
   登录后请立即修改密码并删除该文件。

不存在默认弱密码。登录后可在面板「账号设置」修改密码；`/etc/pierwave/pierwave.env` 里的值
不会因升级/重装覆盖已有数据库的管理员密码。

**版本目录布局：** 主控二进制不再直接写进 `/usr/local/bin/pierwave-master`。安装/升级先写入
`/opt/pierwave/releases/<version>/pierwave-master`（0755），再用同目录临时链接 rename 原子更新
`/opt/pierwave/current` 指向该版本目录；`/usr/local/bin/pierwave-master` 是指向
`/opt/pierwave/current/pierwave-master` 的符号链接，systemd unit 的 `ExecStart` 仍是
`/usr/local/bin/pierwave-master`（重启时解析 `current`）。版本字符串只允许字母、数字、`.`、
`_`、`-`（禁止 `/`、`..`、前导 `.` / `-`，最长 64 字符），非法版本在下载/改动前拒绝。
已有旧安装的 `/usr/local/bin/pierwave-master` 仍是普通文件时，首次 `install` / `upgrade`
会把它备份到 `/opt/pierwave/releases/legacy-<旧版本>/pierwave-master`（0755），生成 `current`
链接并把旧路径改为符号链接，随后再把 `current` 切到新版本。重复安装同一版本会复用内容相同的
版本目录（幂等）；版本目录永不覆盖：同版本内容不同时会另建
`releases/<version>-<sha16>/` 目录（再撞名时带 `-<pid>` 后缀）。升级前记录旧 `current` 目标；
兼容升级失败回滚只把 `current` 切回旧版本目录并恢复 `BIN_PATH` 的旧形态（首次迁移时是普通
文件），不复制覆盖版本目录。**安装/升级成功后**按 `PIERWAVE_RELEASE_KEEP`（默认 5；非数字、`0`、
负数告警并回落 5）清理 `releases/` 下的旧版本目录：始终保留 `current` 目标、切换前的
`current` 目标（回滚所需）以及当前 `BIN_PATH` 解析到的版本目录（即使超过上限）；同版本的
`-<sha16>` 目录也计入保留数量。只处理 `releases/` 直接子目录中的真实目录（不跟随、不删除
符号链接；名称非法或无法解析版本号的目录保持不动）；清理失败只告警，不影响已经成功的
安装/升级。`PIERWAVE_UPGRADE_BACKUP_KEEP` 仍然只清理 `backups/upgrade-*`，不会碰 `releases/`；
`uninstall` 逻辑不变，仍移除 `current` 链接与整个 `releases/` 树（`--purge` 仍按原逻辑删除
数据目录与 `backups/`）。

**并发安装锁：** `install` / `upgrade` 开始改动前会获取安装器互斥锁。Linux 且系统有
`flock` 时用 `flock` 锁文件 `/opt/pierwave/.install.lock`；其余情况（包括 macOS）退回 `mkdir` 原子锁
`/opt/pierwave/.install-lock.d`（0700，内部 PID 文件 0600）。第二个 `install` / `upgrade`
会立即失败并给出双语提示（不等待、不覆盖正在进行的操作）；正常结束、失败回滚或信号退出时
由退出 trap 释放。`mkdir` 锁记录持有者 PID：持有者已不存在时自动清除残留锁；若 PID 被
复用，错误提示会给出手动 `rm -rf` 锁目录的确认命令。`uninstall` 不获取该锁；其删除/保留
语义不变，并会清理安装锁文件。

**健康检查看两处**：API 与 `/`。API 优先探就绪接口 `/api/v1/ready`（数据库探测与主密钥检查通过时 200；
503 表示存活但未就绪），仅当 `/ready` 返回 **404**（旧主控没有该路由）才回退探
`/api/v1/health`（存活）；503 不回退。`/` 必须返回 HTML 且包含 `<div id="root">`；只有 API
正常、首页 404/空白或前端缺失都算失败，`install` / `upgrade` 非 0 退出。探测地址由实际
绑定地址推导（`0.0.0.0`/`::` 探回环，具体 IP 探自身，IPv6 加方括号），端口/地址从已配置的
`PIERWAVE_ADDR` 读取（显式 `--port`/`--bind` 优先）。`>=0.20.5` 经二进制内嵌 SPA 提供时不会
跳过首页检查，失败文案会说明内嵌前端未正确提供（不会要求安装 `web/dist`）；旧版文件系统模式
仍提示如何补装前端。失败时的回滚语义见下；`--restore-db` 只有显式确认才会恢复数据库快照。
如果连 API 都不通，报错会说明 API 无响应（并打印实际探测 URL 与 HTTP 状态），不会误导去重装
前端。`status` 使用同一套探测逻辑，失败只告警并给出探测 URL/状态码。

**schema 兼容性探测（升级 / 覆盖已有安装）：** 安装器优先读取同发布的 `schema-compat`
资产（release workflow 在打包前用同 tag 构建的主控执行 `--schema-compat` 生成）。
**只有该资产列在已通过 Ed25519 验签的 `SHA256SUMS-<target>` 中、sha256 与清单一致、内容恰为
`compatible` 或 `breaking` 时才信任**；缺失、未列入签名清单、sha256 不匹配或内容非法时会
记录告警并回退。
回退时，若目标版本早于 0.20.0（`--schema-compat` 引入之前），已知它不认识该参数，直接按
breaking 处理并跳过探测（不再空等 6 秒）；其余目标用刚下载并验签的新二进制在临时目录、临时
数据库（`PIERWAVE_DB=sqlite://<tmp>/probe.db?mode=rwc`）和 `127.0.0.1:0` 上探测，约 6 秒
超时后终止，不会碰真实数据或端口。只有输出 `compatible` 才按兼容升级处理；`breaking`、未知
输出、非 0 退出或超时一律按 breaking 处理（fail safe），结果会写入日志。全新安装（不存在
已有安装/数据）不做探测。该探测只存在于 Linux systemd 安装路径（安装器只支持 Linux
x86_64 / aarch64），没有额外的平台分档。

**兼容升级（默认，`compatible`）：** `upgrade` 在启动新版本（以及任何数据库迁移）之前，把
`/var/lib/pierwave/pierwave.db` 一致性快照到 `/opt/pierwave/backups/upgrade-<时间戳>/`：
有 `sqlite3` 时用 `.backup`（结果自包含，已合并 WAL 内容）；没有 `sqlite3` 时先停服，再复制
`pierwave.db` 与 `pierwave.db-wal` / `pierwave.db-shm`。备份目录 0700，数据库与 `meta.txt`
（记录升级前后版本、备份方式与是否包含 WAL/SHM）均为 0600。**快照失败会直接拒绝升级**，
现有安装与数据库保持不变；若已因无 `sqlite3` 停服，会先重新启动旧服务。
生产主机建议预装 `sqlite3` CLI：否则升级 / 重装快照会退化为短暂停服复制，增加升级窗口。
新版本健康检查失败或升级过程中出错时，先停服，回滚二进制、前端、Agent 分发目录与 unit，
随后重启并确认旧版本重新通过健康检查；**数据库保留（包括快照之后的写入）**，不会自动恢复
快照。快照仍保留作为灾难恢复；日志会明确说明“数据库保留，快照未自动恢复；如需恢复用
`--restore-db`”。只有显式加 `--restore-db` 才会把当前（已完成迁移）的数据库另存为
`<快照目录>/migrated.db`（没有 `sqlite3` 时按原始字节同时保存 `migrated.db-wal` /
`migrated.db-shm`，均为 0600），再恢复升级前快照（含 WAL/SHM，恢复后 0600）；日志会给出
`migrated.db` 路径并明确提示**快照之后的写入会丢失（数据丢失确认）**。
升级成功后继续保留升级前快照（只有 `pierwave.db`，不会生成 `migrated.db`），日志说明自动
回滚保留数据库、不会恢复该快照、只有 `--restore-db` 才恢复，并按
`PIERWAVE_UPGRADE_BACKUP_KEEP`（默认保留最近 5 个；非数字、`0`、负数会告警并回落 5，
清理不会因此跳过）清理旧的 `upgrade-*` 快照；失败回滚留下的快照会保留下来供恢复。

**破坏性升级（`breaking` 或无法判断）：** 必须加 `--maintenance`，否则会在改动前拒绝并提示
先安排维护窗口（不创建快照、不停止服务、不替换任何文件）。维护模式先停服务，再对数据库做
停写快照，然后才安装/启动新版本。失败时默认**不自动恢复数据库**，也不重启旧二进制（旧
二进制可能读不了新 schema）：服务保持停止并执行 `systemctl disable pierwave-master` 禁用
unit（否则机器重启时 systemd 会自动用已还原的旧二进制启动在迁移后的新库上），保留
`migrated.db`、升级前快照与日志，并提示用 `--restore-db` 显式确认。日志会明确说明 unit 已
禁用、重启不会再自动启动，以及恢复方式；若 `systemctl disable` 本身失败会报错并提示重启前
手动执行。只有 `--restore-db` 才恢复快照、重新 `systemctl enable pierwave-master` 并重启旧
二进制，同时明确提示数据丢失；若当场没带 `--restore-db`，快照目录里会留下
`restore-required` 标记，之后在 `upgrade` 或 `install` 上加 `--restore-db` 即可恢复该快照、
重新启用 unit 并重启旧二进制，不会重新下载或升级。兼容升级失败仍按原语义回滚并重启旧版本，
**不会禁用 unit**。兼容升级也可以加 `--maintenance`（同样先停服再快照）。

**systemd 提交点 / commit point：** 安装器按“下载验签并落盘到临时区 → 快照 → 写入并
`systemctl restart` → 健康检查 / 自动回滚”执行。`systemctl restart` 是提交点：一旦交给
PID1 就无法撤回；提交点之前失败或取消不会启动新版本，可以完整回滚。提交点之后不会再并发
发出第二个 restart，而是等待当前 job 返回，再由健康检查决定是否回滚；只有回滚流程才会
用旧版本再次 restart。主控二进制位于版本目录 `releases/<version>/pierwave-master`，
`/usr/local/bin/pierwave-master` 经 `current` 符号链接解析；升级先把新版本写进自己的
目录，再原子切换 `current`，回滚切回旧 `current` 目标（不覆盖版本目录）。提交点语义相同。

**已有安装上重新 `install`：** 检测到已有二进制 / 配置 / 数据库 / 前端 / Agent 分发 /
unit 时，`install` 会先在 `/opt/pierwave/backups/install-<时间戳>/` 保存数据库一致性快照
（`pierwave.db`）与现有配置（`pierwave.env`，0600），并把二进制、前端、Agent 分发目录与
unit 快照放进工作目录；全部下载、验签和快照都成功后才改动安装。它与 `upgrade` 使用同一套
schema 探测与回滚规则：目标二进制报告 breaking 时必须 `--maintenance`，否则改动前拒绝。
兼容失败会回滚二进制 / 前端 / Agent 分发 / unit / 配置，**保留数据库**（包含快照之后的
写入）并重启旧安装，快照保留，且不会禁用 unit；带 `--restore-db` 才恢复快照（数据丢失
确认）。breaking 失败默认停止服务、禁用 unit（`systemctl disable pierwave-master`）、不恢复
数据库、保留 `migrated.db`/快照并提示 `--restore-db`；只有带 `--restore-db` 才恢复快照、
重新 `systemctl enable pierwave-master` 并重启旧二进制。快照失败会拒绝安装，现有安装保持
不变。
`install-*` 快照不参与 `PIERWAVE_UPGRADE_BACKUP_KEEP` 的自动清理，会保留到人工删除或
`uninstall --purge`。全新安装不创建快照，布局与行为不变。

**端口、绑定与重装：** `upgrade` / `status` / `restart` 不带 `--port` / `--bind` 时从
systemd unit 的 `Environment=` / `EnvironmentFile=`（含 drop-in）或
`/etc/pierwave/pierwave.env` 的 `PIERWAVE_ADDR` 读取地址与端口，读不到才回落到
`127.0.0.1:8787`；显式 `--port` / `--bind` 优先（分别覆盖端口与地址）。健康探测地址由读到的
绑定地址推导（`0.0.0.0` → `127.0.0.1`、`::` → `[::1]`、具体 IP → 自身、IPv6 加方括号）；
安装器进程的 `PIERWAVE_ADDR` 只在没有已配置地址且未显式传参时作为初始值。已有安装显式传
`--bind` / `--port` 时，`install` 会更新 env 中的 `PIERWAVE_ADDR`（保留密码与其它键；升级失败
回滚会还原旧 env）。
卸载保留数据后重新 `install`：如果数据库里已有用户，安装器不再生成/打印“一次性管理员密码”
（`PIERWAVE_ADMIN_PASSWORD` 只对首次建库生效），而是提示使用已有管理员账号；重装不会重置
已有管理员密码。

**前端包与离线 / 旧安装兼容：**

- 新 release（`>=0.20.5`）不再发布 `pierwave-web-<tag>.tar.gz`：release workflow 只把它
  作为内部 artifact 供 verify / embed 构建解压 `web/dist`，不会上传为 GitHub Release 资产，
  也不写进任何 `SHA256SUMS-<target>`（签名清单只覆盖主控二进制与 `schema-compat`）；
- `<0.20.5` 的旧 release 仍可能有 web 包（旧清单也列出它）；安装器对旧版本保留原有验签、
  解压、安装逻辑，旧版本的 `--web-archive` / `PIERWAVE_WEB_ARCHIVE` 也仍按签名清单验签；
- 目标 `>=0.20.5` 默认不请求、也不要求该前端包（`fetch_web` 跳过下载）；
  全新安装不创建 `/opt/pierwave/web/dist`，由内嵌 SPA 通过首页健康检查；
- 从旧版升级到 `>=0.20.5` 时保留已有 `/opt/pierwave/web/dist` 原内容不动，不删除也不替换，
  这样回滚到旧二进制仍能按 `WorkingDirectory` 下的相对 `web/dist` 找到旧 web；
- 对 `>=0.20.5` 显式指定 `--web-archive` / `PIERWAVE_WEB_ARCHIVE` 会被明确拒绝（双语报错：
  新版本内嵌前端，不再发布 web-archive，签名清单里也没有它可供验签），不会静默跳过，也不会
  安装未验证内容；unit 仍不写 `PIERWAVE_WEB_DIR`，运行期要覆盖内嵌前端请在 `/etc/pierwave`
  或 systemd 中显式设置 `PIERWAVE_WEB_DIR`；
- `<0.20.5` 保持原逻辑：全新安装找不到前端包会直接失败（不会装出空白面板）；旧发布
  没有前端包或下载不可用时保留已有 `/opt/pierwave/web/dist/index.html` 并警告；
- 使用旧版 install.sh（`<=0.20.5`）安装新 release 时，可能仍会寻找 web tar 而失败；请使用
  新 release 自带的 `scripts/install.sh`；
- 离线镜像：把主控二进制、清单与 `.sig` 放在同一目录并设置
  `PIERWAVE_RELEASE_BASE=file:///path/to/mirror`；`<0.20.5` 旧版本还需要放前端包，也可以
  用 `--web-archive` / `PIERWAVE_WEB_ARCHIVE` 指定本机官方包（仍按签名清单校验）。

**Agent 分发目录（面板纳管的前提）：** `install` 默认从
[pierwave-agent](https://github.com/jacob-bytes/pierwave-agent/releases) 的 latest 下载
x86_64 与 aarch64 的 `pierwave-agent-<target>`、`SHA256SUMS-<target>` 与 `.sig`，验签后放进
`/opt/pierwave/agent-dist`。版本用 `PIERWAVE_AGENT_VERSION` 或 `install --agent-version <tag>`
固定；离线镜像用 `PIERWAVE_AGENT_RELEASE_BASE=file:///path/to/agent-mirror`（按
`{base}/{tag}/{file}` 摆放）与 `PIERWAVE_AGENT_LATEST_URL=file:///path/to/latest.json`。下载失败或版本
无法确定时只警告、主控面板仍可用，但会明确说明面板纳管会返回
`502 install.dist_unavailable`（签名资产不完整时 `502 install.signature_missing`），并给出
重跑 / 镜像 / 指定版本的修复方式；不会静默成功。部分架构失败时保留该架构已有文件。

**Xray：** 每台运行 Agent 的主机需要 **Xray-core**（PATH 中的 `xray`）与默认名为 `xray`
的服务；Agent 默认执行 `xray run -test -config` 与 `systemctl restart xray`。生成的配置不使用
`geoip:` / `geosite:`，因此不需要 `geoip.dat` / `geosite.dat`。`install.sh` 在启动主控前检查
本机 `xray` 二进制，并用 `systemctl is-active xray` 检查服务：二进制或服务缺失/不是 active
都强提示但不阻断仅装主控（提示会明确 Agent 首次下发要执行 `systemctl restart xray`）；
修改 systemd 或 xray 配置**不会**自动进行。`install --with-xray` 会下载官方 Xray-core 资产，
用官方 `.dgst` 的 `SHA2-256` 校验后安装到 `/usr/local/bin/xray`（**不**创建 `xray.service`
或 xray 配置文件），装完同样提示 `xray` 服务仍需自行启用。

**Xray 26 的 VLESS / Trojan 明文限制：** Xray 26 客户端拒绝「VLESS + 无 TLS/加密 +
公网 IP 字面量」的出站（**任意传输**，包括 WS；报 `vless without TLS or other
encryption is prohibited unless the server address is a private IP or domain`），也拒绝
明文 Trojan（`trojan without TLS is prohibited unless the server address is a private
IP or domain`，受支持组合里即 `trojan + tcp + none`）。面板节点表单命中「VLESS/Trojan +
`security=none` + 公网 IP」时会给出非阻断告警；建议优先使用 TLS / REALITY，或把服务器
地址填成域名；VMess / Shadowsocks 同条件可建立连接（但 Xray 26 已对它们发出弃用警告）。
VLESS 回环地址的验证矩阵无法覆盖这条公网限制，见 [VERIFY-XRAY.md](VERIFY-XRAY.md)。

**升级 / 卸载：** `upgrade` 新增版本目录 `releases/<version>` 并原子切换 `current`，同时更新
`/opt/pierwave/agent-dist` 与 unit；`/opt/pierwave/web` 只在 `<0.20.5` 旧版本（含旧的显式前端包）时更新，
`>=0.20.5` 默认跳过下载并保留已有目录供回滚，
升级前用新二进制探测 `--schema-compat` 并做数据库快照；兼容升级失败时回滚二进制 / 前端 /
Agent 分发 / unit 并**保留数据库**（快照不自动恢复，只有 `--restore-db` 才恢复并丢弃之后的
写入）；breaking 升级必须 `--maintenance`，失败默认停服、禁用 unit（防止重启自动用旧二进制
启动在迁移后的新库上）、不恢复数据库并提示 `--restore-db`，恢复时重新启用 unit 并重启旧版本。
`uninstall` 移除二进制、`current` 链接、`releases/`、配置、unit、前端（存在时；无 `web/dist`
也安全）与 Agent 分发目录，保留数据目录与
`/opt/pierwave/backups` 除非加 `--purge`（此时数据目录与升级/安装快照一起删除）；
`--with-xray` 安装的 xray 不会被卸载。

> **English.** `install` downloads and verifies the master binary and Agent distribution.
> `>=0.20.5` defaults to the SPA embedded in the binary and neither downloads nor requires a
> web bundle; new releases no longer publish `pierwave-web-<tag>.tar.gz` (it is only a
> workflow-internal artifact, never a GitHub Release asset and never listed in
> `SHA256SUMS-<target>`). Releases `<0.20.5` may still ship it, and the installer keeps the
> verified install path for those old versions; `--web-archive` / `PIERWAVE_WEB_ARCHIVE` only
> apply to those old releases, and on `>=0.20.5` an explicit value is rejected with a clear
> bilingual error (never silently skipped, never installing unverified content). Use
> `PIERWAVE_WEB_DIR` for an external frontend override. Installing a new release with an old
> `install.sh` (`<=0.20.5`) may still look for the web tar and fail; use the
> `scripts/install.sh` from the new release. A failed master binary download prints the HTTP status, response body
> (including error codes such as `install.dist_unavailable`) and curl error instead of only
> a curl exit code, and exits non-zero. The systemd unit sets `WorkingDirectory=/opt/pierwave`
> and `PIERWAVE_AGENT_DIST` and no longer sets `PIERWAVE_WEB_DIR`: a `>=0.20.5` release binary
> serves its embedded SPA by default. An existing `/opt/pierwave/web/dist` (installed by an
> older version or an older explicit bundle) is preserved on upgrade for rollback to feature-off
> binaries (relative `web/dist` under `WorkingDirectory`) and for explicit `PIERWAVE_WEB_DIR`
> overrides; a fresh `>=0.20.5` install does not create it. Upgrading a managed old-template
> unit (with `PIERWAVE_WEB_DIR`) refreshes it to the current template without that variable;
> locally modified/custom units are kept with a warning instead of being overwritten. The
> health check probes `/api/v1/ready` first (readiness; 200 ready, 503 not ready) and falls back
> to `/api/v1/health` only on HTTP 404 (older masters); 503 is a failure, not a fallback. It also
> requires `/` returning HTML with `<div id="root">`, including for the embedded SPA; probe hosts
> are derived from the actual bind (`0.0.0.0`→`127.0.0.1`, `::`→`[::1]`, a specific IP→itself,
> IPv6 bracketed) and `status` uses the same logic (warn-only). Failure text distinguishes embedded mode (no
> `web/dist` required) from the legacy filesystem message. The old `<0.20.5` behavior is
> unchanged: a fresh install fails when the web bundle is missing and an existing frontend is
> kept when an older release has no bundle; if the API itself is down the error says so instead
> of suggesting a frontend reinstall. An install over an existing installation snapshots first
> and rolls back on failure (see below). Offline mirrors can use
> `PIERWAVE_RELEASE_BASE=file:///...`; for old `<0.20.5` releases an explicit
> `--web-archive`/`PIERWAVE_WEB_ARCHIVE` is still verified against the signed manifest. The Agent
> distribution defaults to the latest `pierwave-agent` release for both architectures and is
> signature-verified; `PIERWAVE_AGENT_VERSION` / `--agent-version` pin the tag. Download failures
> only warn (the panel stays usable) but state explicitly that panel enrollment will return
> `502 install.dist_unavailable` / `502 install.signature_missing` and how to fix it. For an
> offline mirror set `PIERWAVE_AGENT_RELEASE_BASE=file:///path/to/agent-mirror` and
> `PIERWAVE_AGENT_LATEST_URL=file:///path/to/latest.json`. Every Agent host needs Xray-core and
> a running `xray` service; `geoip.dat` / `geosite.dat` are not needed.
> `install.sh` checks the local `xray` binary and `systemctl is-active xray` before starting
> (strong bilingual warning when either is missing or inactive, not blocking for a master-only
> host; the Agent runs `systemctl restart xray` on first push) and never modifies systemd or
> xray config on its own. `--with-xray` downloads the official binary, verifies the published
> `.dgst` SHA2-256 and installs it without creating a service or config, then still warns that
> an `xray` service must be enabled separately. Before changing installed files, the installer
> reads the same release's `schema-compat` asset (generated by the release workflow by running
> the master built from that tag with `--schema-compat`). It trusts **only** an asset that is
> listed in the Ed25519-verified `SHA256SUMS-<target>`, whose sha256 matches that manifest and
> whose content is exactly `compatible` or `breaking`; missing, unlisted, mismatched or
> malformed assets warn and fall back.
> On fallback, a target older than 0.20.0 (before `--schema-compat` existed) is known not to
> understand the flag, so it is treated as breaking without running the probe (no six-second
> wait). Other targets probe the freshly downloaded, signature-verified binary in a temporary
> directory with a temporary database (`PIERWAVE_DB=sqlite://<tmp>/probe.db?mode=rwc`) and a
> `127.0.0.1:0` address, with a short (~6 s) timeout. Only `compatible` is treated as
> compatible; `breaking`, unknown output, a nonzero exit and timeout are all treated as
> breaking (fail safe) and logged. Fresh installs (no existing installation/data) skip the
> probe. This probe only exists on the Linux systemd installer path (the installer supports
> only Linux x86_64 / aarch64); there is no further per-platform timeout tier.
> **Versioned releases.** The master binary lives at
> `/opt/pierwave/releases/<version>/pierwave-master` (0755); `/opt/pierwave/current` is a symlink
> to the active version directory, updated atomically (temporary symlink + rename).
> `/usr/local/bin/pierwave-master` is a symlink to `/opt/pierwave/current/pierwave-master`; the
> systemd unit's `ExecStart` stays on that path and resolves `current` on restart. Version strings
> are validated (letters, digits, `.`, `_`, `-`; no `/`, `..`, leading `.` or `-`; at most 64
> characters) and invalid versions are rejected before any download or change. A legacy
> plain-file `/usr/local/bin/pierwave-master` is migrated on the first install/upgrade: it is
> preserved as `/opt/pierwave/releases/legacy-<old-version>/pierwave-master` (0755), `current`
> is created, and the old path becomes a symlink before `current` switches to the new release.
> Reinstalling the same version reuses the identical version directory (idempotent); version
> directories are never overwritten (different bytes under the same version use
> `releases/<version>-<sha16>/`, and an additional collision uses a `-<pid>` suffix). The
> previous `current` target is recorded before an upgrade; rollback switches `current` back to
> it and restores the old `BIN_PATH` form (a plain file for the first migration) without
> copying over version directories. **After a successful install/upgrade** old release
> directories are pruned according to `PIERWAVE_RELEASE_KEEP` (default 5; non-numeric, zero or
> negative values warn and fall back to 5). The `current` target, the previous `current` target
> needed for rollback, and the directory currently resolved from `BIN_PATH` are always kept
> (even above the limit); `-<sha16>` variants count toward the limit. Only real direct
> subdirectories of `releases/` are considered: symlinks are never followed or deleted, and
> names that are invalid or have no parsable version are left untouched. Pruning failures only
> warn and never fail a successful install/upgrade. `PIERWAVE_UPGRADE_BACKUP_KEEP` still only
> cleans `backups/upgrade-*`. `uninstall` is unchanged and removes the `current` symlink and
> the whole `releases/` tree (`--purge` keeps its existing data/backups semantics).
> **Install lock.** `install` and `upgrade` acquire an installer mutex before changing
> anything. On Linux, when available, this is an `flock` on `/opt/pierwave/.install.lock`;
> otherwise (including macOS) the fallback is an atomic `mkdir` lock at
> `/opt/pierwave/.install-lock.d` (0700, with a 0600 PID file). A second install/upgrade fails
> fast with a bilingual message (no waiting, no overwriting the active operation). The exit
> trap releases the lock on success, failure rollback or signal exit. The `mkdir` lock records
> its holder PID: a lock whose PID is gone is removed automatically, and if the PID was reused
> the error message includes the manual `rm -rf` command after confirming no installer runs.
> `uninstall` does not take this lock; its delete/keep semantics are unchanged, and it also
> removes the install lock file.
> A compatible upgrade takes a consistent snapshot of `/var/lib/pierwave/pierwave.db` under
> `/opt/pierwave/backups/upgrade-<timestamp>/` before starting the new version (and any
> migration): it uses sqlite3 `.backup` when available, otherwise it stops the service and
> copies `pierwave.db` together with `-wal` / `-shm`; a `meta.txt` records the source/target
> versions, method and whether WAL/SHM were captured. Backup dirs are 0700 and the
> database/metadata files are 0600. A failed snapshot aborts the upgrade with the installation
> unchanged. On health-check failure (or any error once the upgrade starts applying) the
> installer stops the service, restores the binary, frontend, Agent distribution and unit, then
> restarts and verifies the previous version is healthy; **the database is kept, including
> writes made after the snapshot**. The snapshot remains for disaster recovery and is not
> auto-restored; the log says so and points to `--restore-db`. Only an explicit `--restore-db`
> restores the snapshot: the current (post-migration) database is first saved as
> `<backup-dir>/migrated.db` (with `-wal` / `-shm` copies on the file-copy path, all 0600), the
> snapshot (including WAL/SHM, 0600 after restore) is put back, and the log warns that
> **writes made after the snapshot are lost (data-loss confirmation)**. Successful upgrades
> keep the snapshot (no `migrated.db` is created), log that rollback keeps the database and only
> `--restore-db` restores the snapshot, and prune older `upgrade-*` snapshots using
> `PIERWAVE_UPGRADE_BACKUP_KEEP` (default 5; non-numeric, zero or negative values warn and
> fall back to 5, and pruning still runs).
> A breaking upgrade requires `--maintenance`; without it the installer refuses before any
> change (no snapshot, no service stop, no file changes) and tells the operator to schedule a
> maintenance window. Maintenance mode stops the service first, then takes the stopped-writes
> snapshot, then installs/restarts the new version. A failed breaking upgrade does not restore
> the database by default and does not restart the old binary (it may not read the new schema):
> the service stays stopped and the installer runs `systemctl disable pierwave-master` so a
> machine reboot cannot have systemd autostart the restored old binary against the migrated
> database; `migrated.db`, the pre-upgrade snapshot and logs are kept, and the output points to
> `--restore-db`. The log states explicitly that the unit is disabled, that a reboot will not
> start it automatically, and how to recover; if `systemctl disable` itself fails, an error tells
> the operator to run it manually before rebooting. Only `--restore-db` restores the snapshot,
> re-enables the unit (`systemctl enable pierwave-master`) and restarts the old binary, with an
> explicit data-loss warning. If it was not supplied in the same run, a `restore-required` marker
> is left in the snapshot directory; a later `upgrade` / `install` with `--restore-db` restores
> that snapshot, re-enables the unit and restarts the old binary without downloading or
> upgrading again. A failed compatible upgrade still rolls back and restarts the previous
> version and **never disables the unit**. Compatible upgrades may also use `--maintenance`
> (stop before snapshot).
> `systemctl restart` is the systemd **commit point**: once handed to PID 1 it cannot be
> withdrawn. Failures or cancellation before it can roll back completely and never start the
> new version; after it the installer never issues a second restart concurrently — it waits for
> the current job to return and lets the health check decide whether to roll back (only the
> rollback path starts the old version again). The binary lives in a versioned directory
> (`releases/<version>/pierwave-master`) reached through `/opt/pierwave/current`; an upgrade
> installs the new version into its own directory, then atomically switches `current`, and
> rollback switches `current` back to the old target without overwriting version directories.
> The commit-point semantics are unchanged.
> Re-running `install` over an existing installation/database uses the same schema-probe and
> rollback rules: a breaking target requires `--maintenance`; a compatible failure keeps the
> database, rolls back binary/config/frontend/Agent distribution/unit and restarts the previous
> installation without disabling the unit; a breaking failure stays stopped, disables the unit
> (`systemctl disable pierwave-master`, so a reboot cannot autostart the old binary against the
> migrated database) and does not restore the database unless `--restore-db` is given; that
> restore path re-enables the unit (`systemctl enable pierwave-master`) and restarts the old
> binary. It first
> snapshots the database and existing `pierwave.env` under
> `/opt/pierwave/backups/install-<timestamp>/` and snapshots the binary, frontend, Agent
> distribution and unit in its work directory. A failed snapshot aborts the install with the
> existing installation unchanged. `install-*` snapshots are not auto-pruned and remain until
> removed manually or with `uninstall --purge`; a fresh install creates no snapshot.
> `uninstall` removes the program
> files (including the `current` symlink and `releases/`) but keeps the data directory and
> `/opt/pierwave/backups` unless `--purge` (which also
> deletes upgrade/install snapshots), and leaves an xray binary installed by `--with-xray` in place.
> Without `--port`, `upgrade` / `status` / `restart` read the port from
> `PIERWAVE_ADDR` in `/etc/pierwave/pierwave.env` or from the unit's
> `Environment=` / `EnvironmentFile=` (falling back to 8787); an explicit `--port` wins.
> Reinstalling after an uninstall that kept the data directory does not print a new one-time
> admin password when the database already has users: `PIERWAVE_ADMIN_PASSWORD` only applies when
> the database is first created, and reinstalling never resets an existing administrator
> password — use the existing administrator account.

## 前端内嵌（embed-web）/ Embedded web

`pierwave-master` 支持用 Cargo feature `embed-web` 在编译期把 `web/dist` 嵌入二进制；
未启用时行为完全不变（仍从 `PIERWAVE_WEB_DIR` 或默认 `web/dist` 读取）。

```bash
make web-build
cargo build --release -p pierwave-master --features embed-web
```

- 构建前必须有 `web/dist/index.html`（`make web-build` 会同时生成 `.gz` 变体）；
  缺少目录/入口或 `.gz` 比源文件旧时构建失败并给出提示，不会静默用旧压缩产物。
- 嵌入时存在 `.gz` 的文本资产只嵌入 gzip 字节，不再嵌 raw；运行期接受 gzip 时直接发送
  `Bytes::from_static`，不接受时按需解压一次并缓存在定长 `OnceLock` 中（不随请求增长，
  不每请求重压、不读文件系统）。没有 `.gz` 的小文本/字体/图片嵌入原始字节。
- 静态缓存语义不变：index/SPA fallback `no-cache` + 强 ETag + 304，hashed `/assets/*`
  `immutable`；gzip 与 identity 的 ETag 用 `-gz` 后缀区分，有 `.gz` 时带
  `Vary: Accept-Encoding`。直接请求 `.gz`、缺失的 `/assets/*` 仍是 404，SPA 路由回落
  `index.html`，`/api` 不受影响。
- **显式设置 `PIERWAVE_WEB_DIR` 时始终走文件系统覆盖**，即使在 `embed-web` 构建中也是如此
  （开发 / 自定义前端 / 排障）。未设置时才使用内嵌资源；启动日志会标明 `web = embedded`
  或 `web dir = ...`。systemd 安装器不再写入 `PIERWAVE_WEB_DIR`；`>=0.20.5` 全新安装
  默认不下载/不创建 `/opt/pierwave/web/dist`，由内嵌 SPA 提供前端；升级时保留已有目录，
  供旧版本回滚（旧二进制默认读取 `WorkingDirectory` 下的相对 `web/dist`）与显式覆盖。
- 构建期可用 `PIERWAVE_EMBED_WEB_DIR` 指定另一个 dist 目录（默认取
  `<CARGO_MANIFEST_DIR>/../../web/dist`）；这是构建环境变量，与运行期的
  `PIERWAVE_WEB_DIR` 无关。

例如本地验证内嵌构建：

```bash
make web-embed-check   # make web-build + cargo test -p pierwave-master --features embed-web
```

> **English.** The `embed-web` Cargo feature embeds `web/dist` into `pierwave-master` at
> compile time; without it, behavior is unchanged (filesystem `PIERWAVE_WEB_DIR` or default
> `web/dist`). Run `make web-build` first: the build requires `web/dist/index.html` (Vite
> also produces `.gz` variants) and fails on a missing entry or a `.gz` older than its source.
> Text assets with a `.gz` sibling embed gzip bytes only (`raw` is not also embedded); gzip
> requests are served directly from static bytes, identity requests inflate once into a
> bounded per-asset `OnceLock` cache (no per-request recompression or filesystem reads).
> Assets without `.gz` embed raw bytes. Cache semantics are unchanged: index/SPA fallback
> `no-cache` + strong ETag + 304, hashed `/assets/*` immutable, gzip/identity ETags differ
> by a `-gz` suffix and `Vary: Accept-Encoding` is set when a `.gz` exists. Direct `.gz` and
> missing `/assets/*` requests 404, SPA routes fall back to `index.html`, and `/api` is
> untouched. **An explicit `PIERWAVE_WEB_DIR` always wins and uses the filesystem**, even in
> an `embed-web` build; only when it is unset are assets served from the embedded table.
> The startup log says `web = embedded` or `web dir = ...`. The systemd installer no longer
> sets `PIERWAVE_WEB_DIR`, so newly installed/upgraded `embed-web` binaries serve the
> compiled-in SPA by default. A fresh `>=0.20.5` install does not download or create
> `/opt/pierwave/web/dist`; upgrades preserve an existing tree for rollback to older binaries
> (relative `web/dist` under `WorkingDirectory`) and explicit overrides. At build time `PIERWAVE_EMBED_WEB_DIR` can point at another dist
> directory (default `<CARGO_MANIFEST_DIR>/../../web/dist`); it is unrelated to the runtime
> `PIERWAVE_WEB_DIR`. `make web-embed-check` builds the web assets and runs the feature tests.
> See [EMBEDDED-WEB.md](EMBEDDED-WEB.md) for details.

## 从源码构建

```bash
make web-build
cargo build --release -p pierwave-master -p pierwave-agent
# 发布用自包含前端的主控：cargo build --release -p pierwave-master --features embed-web
```

Linux 发布产物用 musl 静态链接；`aarch64` 需要 `cross`（见 `.github/workflows/release.yml`）。

## 发布签名

产物附带 `SHA256SUMS-<target>` 与 `.sig`；公钥编译期内置，安装脚本与 Agent 都会验签。
签名清单只覆盖主控二进制与 `schema-compat`；新 release 的 `pierwave-web-<tag>.tar.gz` 只是
workflow 内部 artifact，不发布、也不在清单里。`<0.20.5` 的旧 release 仍可能有 web 包并在
旧清单中列出，旧版本安装与旧 `--web-archive` 仍按那份签名清单验签。安装器还会用同一公钥
校验下载下来的 Agent 分发目录（`SHA256SUMS-<target>` + `.sig`）。
Agent 安装专用端点 `/api/agent/install/{target}` 在返回二进制前强制验签 + 校验 sha256，
缺少签名资产或校验失败时直接拒绝，不会回退到明文下载。
私钥只存在于仓库 Secret `PIERWAVE_RELEASE_SIGNING_KEY`，轮换步骤见 [RELEASE.md](RELEASE.md)。

**主控自装也会 fail closed。** `scripts/install.sh install` / `upgrade` 要求
`SHA256SUMS-<target>` 与 `.sig` 同时存在，并用 OpenSSL 3+ 验证 Ed25519 签名：
缺清单、缺签名、找不到 OpenSSL 3、签名不匹配或 sha256 不一致都会打印明确错误并以
非 0 退出，**绝不会安装或替换二进制**；「只校验和」的回退已删除。`scripts/test-install.sh`
在沙箱里临时生成 Ed25519 密钥与签名跑成功路径（测试夹具通过仅在
`PIERWAVE_TEST_MODE=1` 时生效的 `PIERWAVE_TEST_RELEASE_PUBKEY` /
`PIERWAVE_TEST_OPENSSL` 注入），生产路径没有关闭验签的开关。自测必须用 bash 运行
（`make test-install` 或 `bash scripts/test-install.sh`）；不要用 `sh` 或 POSIX 模式——POSIX
模式下函数调用前的环境赋值会泄漏到后续用例（曾让非默认端口用例失败）。脚本在 `sh`
调用时会立即打印清晰的中英双语错误并以非 0 退出。

> **English.** Release artifacts ship with `SHA256SUMS-<target>` and `.sig`; the public key is
> compiled into the binaries. The signed manifest covers only the master binary and
> `schema-compat`; the new-release `pierwave-web-<tag>.tar.gz` is a workflow-internal artifact
> only, never published and never listed. Old `<0.20.5` releases may still ship a web bundle
> listed in their old manifest, and old-version installs / old explicit `--web-archive` are
> still verified against that signed manifest. The
> installer verifies the downloaded Agent distribution with the same key. The agent install-only endpoint
> `/api/agent/install/{target}` verifies the signed manifest and the binary checksum before
> returning any bytes, and fails closed when signed assets are missing or invalid.
> The master self-installer (`scripts/install.sh install` / `upgrade`) now fails closed too:
> it requires both `SHA256SUMS-<target>` and its `.sig`, verifies the Ed25519 signature with
> OpenSSL 3+, and exits non-zero on a missing manifest/signature, a missing or too-old
> OpenSSL, a bad signature or a checksum mismatch — **before** installing or replacing the
> binary. There is no checksum-only fallback. `scripts/test-install.sh` generates a temporary
> Ed25519 key/signature inside its sandbox (fixtures are injected through
> `PIERWAVE_TEST_RELEASE_PUBKEY` / `PIERWAVE_TEST_OPENSSL`, which only take effect with
> `PIERWAVE_TEST_MODE=1`); production has no switch that disables verification.
> The self-test must run under bash (`make test-install` or `bash scripts/test-install.sh`),
> not `sh` / POSIX mode: in POSIX mode environment assignments before a function call leak
> into later cases (which broke the non-default-port case). Invoking it with `sh` now exits
> immediately with a clear bilingual error and non-zero status.
# 部署

## 主控（一台有公网域名的机器）

```bash
cargo build --release -p pierwave-master          # 或从 CI 取产物
PIERWAVE_ADMIN_PASSWORD='换成强密码' ./pierwave-master
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PIERWAVE_ADDR` | `127.0.0.1:8787` | 监听地址 `host:port`（IPv6 必须写成 `[::1]:8787`）。主控与安装器默认都只监听回环，由 nginx/caddy 终止 TLS 后反代；systemd 安装器用 `--bind` 显式改地址（默认 `127.0.0.1`，非回环会告警），并把推导出的探测地址用于 `/api/v1/ready`；安装器进程的 `PIERWAVE_ADDR` 仅在未传 `--bind`/`--port` 时作为初始值，已有安装的 unit/env 配置在探测时优先 / listen address `host:port` (IPv6 bracketed). Defaults to loopback for both the master and the installer; `--bind` changes it explicitly (non-loopback warns) and the derived probe host is used for `/api/v1/ready`; an ambient `PIERWAVE_ADDR` seeds install values only when flags are omitted, and existing unit/env config wins for probing |
| `PIERWAVE_LOG` | release `info`；debug `info,pierwave_master=debug,tower_http=debug` | 日志过滤器（`tracing::EnvFilter` 语法）。覆盖 `RUST_LOG`；空值按未设置处理 / Log filter (`tracing::EnvFilter` syntax). Takes precedence over `RUST_LOG`; blank values are treated as unset |
| `PIERWAVE_TRUSTED_PROXIES` | 回环 | 逗号分隔的 IP/CIDR（IPv4/IPv6），只有这些反代地址转发的 `X-Forwarded-For` 会被采信；未设置或解析失败时只信回环并打一条 warn（Docker 默认网桥下需显式设置，否则访客共享限流桶）。**设置后替换默认值**，本机反代要显式写 `127.0.0.1` / `::1` / Comma-separated IPs/CIDRs (IPv4/IPv6) whose forwarded `X-Forwarded-For` is trusted; defaults to loopback only, and invalid/unset values fall back to loopback with a warning. The explicit list **replaces** the default, so include `127.0.0.1` / `::1` if a local proxy is used. In the default Docker bridge topology every visitor shares the bridge IP, so set it explicitly |
| `PIERWAVE_DB` | `sqlite://data/pierwave.db?mode=rwc` | 数据库 |
| `PIERWAVE_SQLITE_CACHE_MIB` | `64` | 每条 SQLite 连接的 page cache（MiB，1–512；越界夹到边界，非数字 / 负数回落 64）。默认 8 连接 × 64 MiB；只影响新建连接，需重启 / Per-connection SQLite page cache in MiB (1–512; out-of-range clamps, non-numeric/negative falls back to 64). Defaults to 8 connections × 64 MiB; affects new connections only, restart required |
| `PIERWAVE_SQLITE_MMAP_MIB` | `256` | SQLite mmap 上限（MiB，0–4096；0 = 关闭 mmap；越界夹到边界，非法值回落 256）。平台 / 编译选项不支持时 SQLite 自动忽略；需重启 / SQLite mmap limit in MiB (0–4096; 0 disables mmap; out-of-range clamps, invalid falls back to 256). SQLite ignores it on unsupported platforms; restart required |
| `PIERWAVE_WEB_DIR` | `web/dist`（`embed-web` 构建未设置时用内嵌表） | 前端产物目录（`make web-build` 生成）；**显式设置始终走文件系统覆盖**，`embed-web` 构建也优先它 / frontend directory; an explicit value always overrides (even an `embed-web` build). When unset, an `embed-web` build serves the compiled-in table and other builds use `web/dist`. The systemd installer no longer sets it (embedded SPA by default); `/opt/pierwave/web/dist` stays for rollback and explicit overrides |
| `PIERWAVE_SECRET_KEY` | 未设置 | 备份/设置加密的主密钥，base64 的 32 字节；未设置时自动生成 `data/secret.key`（0600）。**必须备份**，丢失后已加密的备份与设置无法解密 / master key for backup and secret encryption; auto-generated as `data/secret.key` when unset. Back it up: losing it makes encrypted data unrecoverable |
| `PIERWAVE_ADMIN_PASSWORD` | 未设置（Docker compose 必填；systemd 安装器写入 env） | 仅首次建库时生效，至少 8 个字符（建议 12 位以上）；太短会启动失败且不创建数据库。未设置时生成的随机密码写入 `<数据库目录>/initial-admin-password`（0600），日志只输出该路径（仅当数据库在内存中或文件写入失败且 stderr 是交互终端时才打印到终端）；明文不写进日志 / used only when the database is first created; minimum 8 characters, 12+ recommended; a shorter value aborts startup before the database is created. When unset, the generated password is written to `<db-dir>/initial-admin-password` (0600) and only that path is logged (an interactive terminal fallback prints it only when the DB is in memory or the file cannot be written); plaintext is never written to logs |
| `PIERWAVE_AGENT_RELEASE_SOURCE` | `https://github.com/jacob-bytes/pierwave-agent/releases/download` | Agent 发布产物回源地址，按 `{source}/{version}/{file}` 拼接；离线时可指向本地目录 / Origin for agent release artifacts, joined as `{source}/{version}/{file}`; a local directory works offline |
| `PIERWAVE_AGENT_LATEST_URL` | `https://api.github.com/repos/jacob-bytes/pierwave-agent/releases/latest` | 查询 Agent 最新版本的 GitHub API；可指向本地 JSON 文件 / GitHub API endpoint for the latest agent version; a local JSON file works offline |
| `PIERWAVE_AGENT_DIST` | 未设置 | Agent 安装分发包目录：`pierwave-agent-<target>` + `SHA256SUMS-<target>` + `SHA256SUMS-<target>.sig`。`/api/agent/download/*` 与 `/api/agent/install/{target}` 都必须验签成功才返回；systemd 安装器设为 `/opt/pierwave/agent-dist` / Agent distribution directory containing the binary, `SHA256SUMS-<target>` and its `.sig`; both the install endpoint and the legacy download path refuse to serve unless verification passes; the systemd installer sets `/opt/pierwave/agent-dist` |
| `PIERWAVE_AGENT_CACHE` | `data/agent-cache`（相对 `WorkingDirectory`；Docker 镜像为 `/data/agent-cache`） | Agent 发布缓存目录（`{cache}/{version}/{file}`）。systemd 安装器写入 `/var/lib/pierwave/agent-cache`（全新安装创建 0700，已有安装自动补键），位于 unit 的 `ReadWritePaths` 内；放到数据目录外需同时加入 `ReadWritePaths`，否则 `ProtectSystem=strict` 下只读（`cache_release` 失败只记 WARN，不阻断下载）/ Agent release cache. The systemd installer writes `/var/lib/pierwave/agent-cache` (0700, inside `ReadWritePaths`; old installs get the key added); a path outside the data dir also needs `ReadWritePaths` or writes fail read-only under `ProtectSystem=strict` (`cache_release` logs WARN and stays non-fatal) |
| `PIERWAVE_UPGRADE_BACKUP_KEEP` | `5` | `install.sh upgrade` 成功后保留的 `/opt/pierwave/backups/upgrade-*` 快照数量（正整数；非数字、0、负数告警并回落 5，仍继续清理）；只由安装脚本使用 / Number of `/opt/pierwave/backups/upgrade-*` snapshots kept after a successful `install.sh upgrade` (positive integer; non-numeric, zero and negative values warn and fall back to 5; pruning still runs); used only by the installer |
| `PIERWAVE_RELEASE_KEEP` | `5` | `install.sh` 安装/升级成功后保留的 `/opt/pierwave/releases/` 版本目录数量（正整数；非数字、0、负数告警并回落 5）；`current`、回滚所需的上一版本与当前 `BIN_PATH` 目标始终保留，清理失败只告警 / Number of `/opt/pierwave/releases/` version directories kept after a successful `install.sh` install/upgrade (positive integer; non-numeric, zero and negative values warn and fall back to 5); the current target, the rollback target and the active `BIN_PATH` target are always kept; pruning failures only warn |
| `PIERWAVE_ENFORCE` | 开 | 设为 `0` 关闭超额断流 |
| `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER` | 关闭 | 设为 `1` 才恢复旧 Agent（Hello 缺 `instance_id`/`boot_id`）的 hostname-only 顶替；默认关闭——活跃连接存在时旧 Agent 新连接被 1008 拒绝，只在无连接/旧连接过期后允许接管；紧急兼容用，重启主控生效 / Set to `1` to restore hostname-only takeover for legacy Agents missing `instance_id`/`boot_id`; off by default (an active connection makes the master reject a new legacy connection with 1008; takeover is allowed only when no connection exists or the old one is stale). Emergency compatibility only; restart the master |
| `PIERWAVE_CHAIN_AVAILABILITY_THRESHOLD` | `99` | 链可用率告警阈值（百分比 0–100）/ Chain availability alert threshold (percent, 0–100) |
| `PIERWAVE_CHAIN_DEGRADED_STREAK` | `3` | 连续多少次心跳低于阈值才告警（1–100）/ Consecutive low-availability checks before alerting (1–100) |
| `PIERWAVE_HEARTBEAT_TIMEOUT_SECS` | `90` | 心跳超时判定阈值（秒，正整数）：超过该时长没有心跳就把服务器标为离线并发 `server_offline` 告警 / Heartbeat timeout in seconds (positive integer); a server with no heartbeat for longer is marked offline and a `server_offline` alert is sent |
| `PIERWAVE_PUBLIC_RATE_LIMIT_PER_MIN` | `60` | 公开状态页每 IP 每分钟读取上限（正整数；空串 / `0` / 负数 / 非数字等非法值回落 60 并打一条 warn）/ Per-IP reads per minute for the public status page (positive integer; invalid values such as empty, `0`, negative or non-numeric fall back to 60 with a warning) |
| `PIERWAVE_SUB_RATE_LIMIT_PER_MIN` | `60` | 订阅入口 `GET /api/v1/sub/{short_code}` 每 IP 每分钟读取上限，用于挡短码枚举；与公开状态页独立计数（正整数，非法值回落 60）/ Per-IP reads per minute for the subscription endpoint, used to slow down short-code enumeration; independent from the public-status bucket (positive integer, invalid values fall back to 60) |
| `PIERWAVE_RETENTION_CHUNK_DELAY_MS` | `30` | 保留期清理每删完 5000 行后让出写锁的毫秒数（0–1000，0 表示不让步；非数字回落 30）。审计实测 20–50ms 足够让心跳 / 审计 / 流量写入插入 / Milliseconds to yield the write lock after each 5,000-row retention chunk (0–1000; 0 disables the pause; non-numeric falls back to 30). Audit measurements show 20–50 ms is enough for heartbeat / audit / traffic writes to interleave |
| `PIERWAVE_RETENTION_BUDGET_MS` | `5000` | 保留期清理单轮时间预算（毫秒，≥100，上限 600000；非法值回落 5000）。撞到预算未清完会 5 秒后续跑，不会一次跑满首轮 43s / Per-round time budget for retention cleanup in milliseconds (at least 100, capped at 600,000; invalid values fall back to 5,000). An unfinished round resumes after 5 seconds instead of running the whole 43-second first pass |
| `PIERWAVE_RETENTION_BUDGET_CHUNKS` | `100` | 保留期清理单轮块数预算（≥1，上限 100000；0 / 非法值回落 100）。与时间预算先到先停 / Per-round chunk budget for retention cleanup (at least 1, capped at 100,000; 0 or invalid values fall back to 100). The time and chunk budgets stop the round at whichever limit is reached first |
| `PIERWAVE_BACKUP_MAX_BYTES` | `2147483648`（2 GiB） | **导出 / 恢复 / 异地备份共用**的数据库大小上限，单位字节（正整数）。字节变量优先于历史变量 `PIERWAVE_MAX_BACKUP_MB`；非法值打 warn 并回落默认值。`GET /api/v1/backup/info` 与恢复超限错误返回同一个实际生效值 / Database size limit shared by **export, restore and off-site backup**, in bytes (positive integer). Takes precedence over the legacy `PIERWAVE_MAX_BACKUP_MB`; invalid values warn and fall back to the default. `GET /api/v1/backup/info` and restore errors report the same effective value |
| `PIERWAVE_MAX_BACKUP_MB` | 跟随默认 2 GiB | 兼容旧配置：导出 / 恢复 / 异地备份上限，单位 MB（正整数）；设置了 `PIERWAVE_BACKUP_MAX_BYTES` 时以字节变量为准 / Legacy compatibility: export / restore / off-site backup limit in megabytes (positive integer); ignored when `PIERWAVE_BACKUP_MAX_BYTES` is set |

> SQLite 的 `cache_size` / `mmap_size` 是**连接级 PRAGMA**，必须在打开每条连接前下发，所以只提供环境变量（不在设置页里，改了要对新连接生效必须重启主控）；默认仍是 `8 × 64 MiB` cache + `256 MiB` mmap。
> SQLite `cache_size` / `mmap_size` are per-connection PRAGMAs and must be applied when each connection opens, so they are environment-only (not settings-page fields; restart the master for new connections to pick them up). The defaults remain 8 × 64 MiB cache + 256 MiB mmap.

登录限流的阈值、锁定时长、会话有效期、面板名称都在「设置」页里改（存 `settings` 表），不用重启。所有管理员账号都不参与跨 IP 的账号级锁定（单来源限流不变），普通用户保持完整锁定，细节见 [SESSIONS.md](SESSIONS.md) §9。/ Login thresholds and lock duration are live settings; admin accounts are exempt from the cross-IP account bucket only (per-source limits still apply), while regular users keep the full lockout, see [SESSIONS.md](SESSIONS.md) §9.

**心跳超时 / Heartbeat timeout**：Agent 心跳默认 15 秒一次，主控每 60 秒扫一次
`servers.last_seen_at`，超过阈值（默认 90 秒）未更新就把仍在
`online` 的服务器标成 `offline`，并发出一次 `server_offline` 告警（走现有渠道与冷却）。

- 只处理 `status = 'online'` 的行：已经离线的服务器不会重复告警；
- `last_seen_at IS NULL`（从未连过）的服务器永远跳过，不会被判成「超时离线」；
- 心跳恢复后 `update_health` 会立刻把状态改回 `online`，无需人工介入；
- 该判定只改 `status`，不会断开 Agent 的 WebSocket；连接真的断了仍由原有的断开路径处理。

The master sweeps `servers.last_seen_at` every 60 seconds. A server that is still
`online` but has not been updated for longer than the timeout (default 90 seconds) is marked `offline` and one `server_offline` alert is delivered
through the existing channels and cooldown. Rows with `last_seen_at IS NULL` (never
connected) are skipped, already-offline rows are never re-alerted, and a recovered
heartbeat flips the server back to `online` automatically. The sweep only changes
`status`; it never closes the Agent WebSocket.

**反代要点**：`/api/agent/ws` 必须支持 WebSocket 升级；`X-Forwarded-Proto` 要透传——主控靠它生成安装命令里的 `https://`。

**关于 `X-Forwarded-For`**：主控只采信**可信反代**转发的 XFF（用于登录限流、审计与公开页限流）。
- 默认只信任回环（`127.0.0.0/8`、`::1/128`）：Nginx/Caddy 与 master 同机、master 监听 `127.0.0.1` 时直接生效，建议用 `$remote_addr` 覆盖而不是透传客户端值；
- 面板跑在 LAN / VPN、反代在其它内网机器上时，显式设置 `PIERWAVE_TRUSTED_PROXIES`（逗号分隔的 IP/CIDR，IPv4/IPv6，例如 `10.0.0.0/8,fd00::/8`）。**设置后列表替换默认值**，需要回环时把 `127.0.0.1` / `::1` 一起写进去；
- 不在可信列表里的直连对端（公网**或私网**）→ XFF 被忽略，一律按真实对端 IP 计数。内网机器不能再伪造 XFF 绕过限流；
- 配置为空 / 任一段解析失败 → 回落到只信回环并打一条 warn，不会部分采信。

**CSRF / Origin 校验**：携带 `pierwave_session` Cookie 的
`POST`/`PUT`/`PATCH`/`DELETE` 必须同源。
- 有 `Origin`：scheme / host / port 必须与请求 Host 一致（Host 取
  `X-Forwarded-Host`，协议取 `X-Forwarded-Proto`），否则 `403` +
  `auth.csrf_rejected`；
- 无 `Origin` 但 `Sec-Fetch-Site: cross-site`：拒绝；
- 无 `Origin` 且无 `Sec-Fetch-Site`（curl / CLI）：放行；
- 只有**不带会话 Cookie 的纯 Bearer** 请求跳过校验；只要请求带了
  `pierwave_session` Cookie，即使同时附带任意 / 无效的 `Authorization`，
  `Origin` 不匹配仍返回 403 `auth.csrf_rejected`。

English: only a **trusted reverse proxy** may set the client address. Loopback is
trusted by default; for a LAN/VPN proxy set `PIERWAVE_TRUSTED_PROXIES` to a
comma-separated list of IPs/CIDRs (IPv4 and IPv6). The explicit list replaces the
default, so include `127.0.0.1` / `::1` when a local proxy is still in use. Any
other direct peer (public **or private**) has its `X-Forwarded-For` ignored, and
an empty or invalid list falls back to loopback-only with a warning.

Cookie-session `POST`/`PUT`/`PATCH`/`DELETE` requests must be same-origin: a
present `Origin` must match the request Host (honouring `X-Forwarded-Host` and
`X-Forwarded-Proto`), or the request is rejected with `403` +
`auth.csrf_rejected`; without `Origin`, `Sec-Fetch-Site: cross-site` is rejected
while header-less CLI requests are allowed. Only a pure Bearer request **without**
the session Cookie skips CSRF validation; any request carrying
`pierwave_session` is still checked even if it also has an arbitrary / invalid
`Authorization: Bearer` header.

**公开状态页限流 / Public status rate limiting**：`GET /api/v1/public/status` 与
`GET /api/v1/public/status/{id}` 按客户端 IP 限流，默认每 IP **每分钟 60 次**，
超限返回 `429` + `Retry-After`（`code = public_status.rate_limited`）。

- 列表与详情**共用同一个桶**；阈值用 `PIERWAVE_PUBLIC_RATE_LIMIT_PER_MIN` 调整，
  空串 / `0` / 负数 / 非数字等非法值回落 60。
- `GET /api/v1/public/ws` 的 Upgrade 也计入这个桶（每次升级 1 次，长连接不按秒
  计数）。WS 另有独立的连接上限（全局 128、单 IP 8，回环不豁免）、60 秒空闲超时
  与 5 秒写超时；慢客户端会被断开并释放名额，详见
  [PUBLIC-STATUS.md](PUBLIC-STATUS.md#实时速率-websocket--real-time-rate-websocket)。
- `/api/v1/health` 与 `/api/v1/ready` **不限流**：监控探针通常按秒级轮询，把它们和公开页塞进同一个桶
  只会让面板被刷时变成监控误报。管理端 `/api/v1/public-status/*` 走鉴权，也不在这个桶里。
- 与登录 / Bearer 认证失败限流是**两张独立的表**：读公开页再多也不会把登录或
  Bearer 打成 `429`，撞库失败也不消耗公开页的额度。
- 反代必须按上面的 XFF 规则传真实客户端地址（`$remote_addr` 覆盖最稳），否则
  所有请求会落到同一个桶，或者被伪造头绕过。
- 30 秒快照过期或冷启动时只允许一个请求重建（单飞），其余请求等同一结果；
  等待超过 5 秒返回 `503`（`code = public_status.overloaded`）。细节与指标日志见
  [PUBLIC-STATUS.md](PUBLIC-STATUS.md)。

English: the public endpoints are rate-limited per client IP — 60 requests per
minute by default, `429` + `Retry-After` (code `public_status.rate_limited`)
when exceeded. The list and the detail share one bucket; tune the threshold with
`PIERWAVE_PUBLIC_RATE_LIMIT_PER_MIN` (invalid values fall back to 60). The
WebSocket Upgrade at `/api/v1/public/ws` counts once against the same bucket
(the long-lived socket is not counted per second). The WS has its own limits:
128 concurrent connections globally, 8 per IP (loopback is not exempt), a
60-second idle timeout and a 5-second write timeout; slow clients are
disconnected and their permit released. See
[PUBLIC-STATUS.md](PUBLIC-STATUS.md#实时速率-websocket--real-time-rate-websocket).
`/api/v1/health` and `/api/v1/ready` are deliberately **not** limited, because they are monitoring
probes and folding them into the same bucket would turn load on the public page
into false alarms; the authenticated `/api/v1/public-status/*` admin endpoints
are outside this bucket too. The subscription endpoint
`GET /api/v1/sub/{short_code}` has a **separate** per-IP bucket (60 requests per
minute by default, `PIERWAVE_SUB_RATE_LIMIT_PER_MIN`, `429` +
`subscribe.rate_limited`) that slows down short-code enumeration without
consuming the public-status budget. This limiter is fully separate from the
login / Bearer auth-failure limiter in both directions. The reverse proxy must
forward the real client address following the XFF rules above (`$remote_addr`
overwrite is safest), otherwise every request lands in one bucket or forged
hops bypass the limit. When the 30-second snapshot expires (or on cold start)
only one request rebuilds it (single-flight); waiters share that result and get
`503` (`public_status.overloaded`) after waiting 5 seconds. See
[PUBLIC-STATUS.md](PUBLIC-STATUS.md) for details and the metric logs.

## Agent 一键安装

面板「服务器 → 添加」生成 token 后会给出一条命令，形如：

```bash
(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL "https://panel.example.com/api/agent/install.sh?token=…" -o "$TMP" && sudo bash "$TMP")
```

先下载再执行：`curl` 返回 400 / 连接失败时整条命令非 0，且不会把空输入交给
`bash`（旧写法把下载结果直接通过管道交给 sudo bash，会以 0 退出并吞掉安装失败）。命令用 `mktemp`
创建权限 0600 的临时文件，正常退出、Ctrl-C 或断线（HUP）时由 `trap` 清理，带 token
的脚本不会落在可预测路径上。

脚本会按 `uname -m` 选架构、从安装专用端点
`/api/agent/install/<target>` 下载二进制、写 `/etc/pierwave-agent/config.toml`（0600）、
装 systemd 单元并启动。下载请求需要该服务器的 token：脚本用
`Authorization: Bearer <token>`（手工调试也可用 `?token=`）。

生成脚本支持 `install`（默认）、`upgrade` 与 `uninstall`。升级/卸载优先从
`/etc/pierwave-agent/config.toml` 读取 `master_url` 与 `token`，不依赖面板命令里写死的地址；
配置文件缺失会明确失败。`upgrade` 只替换 `/usr/local/bin/pierwave-agent`，重启
`pierwave-agent.service` 并用 `systemctl is-active` 确认运行状态；`uninstall` 停用并移除 unit、二进制与配置，保留 Xray 与
`/var/lib/pierwave-agent`。

`install` 每次都会执行 `systemctl enable --now pierwave-agent` 之后再显式
`systemctl restart pierwave-agent`，并用 `systemctl is-active --quiet pierwave-agent`
确认运行状态——在已经运行 Agent 的主机上重跑安装也会重启旧进程以加载新二进制与新配置，
重启失败或重启后不是 active 时脚本以非 0 退出并给出排查命令。下载 Agent 二进制时脚本
不加 `curl -f`，失败会打印 HTTP 状态（如 `502` / `400`）、主控返回的错误响应体
（如 `install.dist_unavailable` / `install.https_required`）和 curl 错误，而不是只报一个
curl 退出码。

**升级安全与回滚。** 覆盖 `/usr/local/bin/pierwave-agent` 前会把现有二进制备份为
`/usr/local/bin/pierwave-agent.bak`（权限 0755）；新二进制 `systemctl restart` 或
`is-active` 失败时自动恢复旧二进制并重启旧版本，脚本仍以非 0 退出并输出中英双语
回滚结论。下载响应带 `X-Checksum-Sha256` 时脚本在本机再校验一次 sha256，不匹配
（或本机没有 `sha256sum` / `shasum` / `openssl`）拒绝安装、不覆盖旧二进制；响应不带
该头时保持兼容。`upgrade` 只允许 `https://`，仅回环地址（`127.0.0.1` / `localhost` /
`[::1]`）允许明文 `http://`；非回环 `http://` 在下载前直接失败（中英提示），
`uninstall` 不受此限制。安装的 unit 在 `[Service]` 段包含 `LimitNOFILE=65535`
（与 Agent 自升级迁移模板一致），`uninstall` 同时删除 `.bak`。

**心跳大小。** Agent 心跳发送预算为 7 MiB（超限先裁剪逐目标探测/错误详情）；
主控 Agent 反向 WebSocket 入站上限为 8 MiB（消息与单帧同为 8 MiB），只放宽 Agent
入站，不放宽鉴权或其它 HTTP 端点；鉴权失败、超长 Hello 字段等门禁不变。

**目标主机需要 Xray-core。** Agent 默认执行 `xray run -test -config` 与
`systemctl restart xray`，因此请先把 Xray-core 安装到 PATH 并让 `xray` 服务运行起来；
安装/升级脚本会用 `systemctl is-active xray` 检查服务：缺少 `xray` 二进制或服务不是
`active` 时都会打印中英双语明确警告（说明 Agent 首次下发会执行 `systemctl restart xray`），
但不会自动创建或修改 xray 的 systemd 单元。PierWave 生成的配置使用显式 CIDR，
**不需要** `geoip.dat` / `geosite.dat`。`scripts/install.sh --with-xray` 只在主控同机安装
官方二进制，不创建 xray 配置或 service；装完同样会检查并提示 `xray` 服务仍需自行启用。

> **English.** The generated script accepts `install` (default), `upgrade` and `uninstall`.
> Upgrade/uninstall prefer `master_url` and `token` from `/etc/pierwave-agent/config.toml`
> instead of the address baked into the panel command; a missing config fails clearly.
> `upgrade` replaces only `/usr/local/bin/pierwave-agent`, restarts the service and checks
> `systemctl is-active` before reporting success;
> `uninstall` disables and removes the unit, binary and config, keeping Xray and
> `/var/lib/pierwave-agent`. Every Agent host needs Xray-core: the Agent defaults to
> `xray run -test -config` and `systemctl restart xray`, so install Xray-core on PATH and
> keep an `xray` service running; install/upgrade checks both for the binary and for
> `systemctl is-active xray`, prints a clear bilingual warning when either is missing (the
> Agent runs `systemctl restart xray` on the first push), and never creates or modifies xray
> systemd units. Re-running `install` always does an explicit `systemctl restart
> pierwave-agent` after `enable --now` and then checks `systemctl is-active --quiet
> pierwave-agent`, so a previously running Agent is restarted; a failed restart or inactive
> service exits non-zero with troubleshooting commands. Failed Agent downloads print the
> HTTP status (`502` / `400`) and the master's error body (e.g. `install.dist_unavailable` /
> `install.https_required`) plus the curl error instead of only a curl exit code. `geoip.dat`
> / `geosite.dat` are not required (explicit CIDR rules are generated). `scripts/install.sh
> --with-xray` only installs the official binary on the master host, does not create an xray
> config or service, and still warns that an `xray` service must be enabled separately.
> Before replacing `/usr/local/bin/pierwave-agent`, install/upgrade backs up the existing
> binary as `/usr/local/bin/pierwave-agent.bak`; if `systemctl restart` or `is-active`
> fails, the old binary is restored and restarted and the script exits non-zero with a
> bilingual rollback result. When the download response carries `X-Checksum-Sha256`, the
> script verifies sha256 locally and refuses to install/overwrite on mismatch (or when no
> `sha256sum` / `shasum` / `openssl` is present); responses without the header stay
> compatible. `upgrade` accepts only `https://`, with plaintext `http://` limited to
> loopback (`127.0.0.1` / `localhost` / `[::1]`); non-loopback `http://` fails before
> downloading (`uninstall` is not restricted). The installed unit sets
> `LimitNOFILE=65535` inside `[Service]` (matching the Agent self-upgrade migration
> template), and `uninstall` removes the `.bak` too. The Agent heartbeat budget is 7 MiB
> (over-budget heartbeats trim per-target probes/errors); the master accepts Agent
> reverse-WebSocket frames/messages up to 8 MiB, without loosening authentication or any
> other HTTP endpoint.

**自定义 xray systemd unit。** 如果 Xray 的 unit 不叫 `xray`（例如 `xray@node`），
在 `/etc/pierwave-agent/config.toml` 里设置 `xray_unit = "xray@node"`，并**同时**
把 `restart_command` / `xray_stop_command` 改成对应 unit 的命令（默认为
`systemctl restart xray` / `systemctl stop xray`，不会自动跟随 `xray_unit`）。
心跳的 `xray_running`、健康回退与看门狗会按 `xray_unit` 检查
`systemctl is-active`；安装 / 升级脚本的前置检查仍只检查名为 `xray` 的服务。
`xray_unit` 留空（或纯空白）回落默认 `xray`，默认行为不变；采集自定义 unit
的日志时还要同步设置 `xray_log_command`。

> **English.** If the Xray unit is not named `xray` (for example `xray@node`), set
> `xray_unit = "xray@node"` in `/etc/pierwave-agent/config.toml` and **also**
> override `restart_command` / `xray_stop_command` with commands targeting that
> unit (their defaults are `systemctl restart xray` / `systemctl stop xray` and do
> not follow `xray_unit`). The heartbeat `xray_running`, health fallback and
> watchdog check `systemctl is-active` through `xray_unit`; the installer's
> preflight check still only looks at a service named `xray`. An empty or
> whitespace-only `xray_unit` falls back to `xray`, keeping defaults unchanged.
> Change `xray_log_command` too if you need logs from the custom unit.

**安装包必须先验签。** 主控在返回二进制之前会：

1. 读取 `PIERWAVE_AGENT_DIST` 下的 `SHA256SUMS-<target>` 与 `SHA256SUMS-<target>.sig`；
2. 用编译期内置的 Ed25519 公钥（`PIERWAVE_RELEASE_PUBKEY`，未注入时用开发公钥）验签；
3. 把 `pierwave-agent-<target>` 的 sha256 与签名清单比对。

三步全部通过才返回字节，并附带 `X-Checksum-Sha256`。**任何一步失败都拒绝下发，绝不回退到明文或只校验和：**

| 情况 | HTTP | `code` |
|---|---|---|
| 未配置 `PIERWAVE_AGENT_DIST` | 502 | `install.dist_unavailable` |
| 缺少 `SHA256SUMS-<target>` 或 `.sig` | 502 | `install.signature_missing` |
| 缺少二进制 | 502 | `install.binary_missing` |
| 签名不匹配 | 403 | `install.signature_invalid` |
| 清单里没有该二进制 | 403 | `install.checksum_missing` |
| 二进制 sha256 不匹配 | 403 | `install.checksum_mismatch` |
| 非法 target / 路径穿越 | 404 | `install.target_not_found` |

旧的 `/api/agent/download/<file>` 只供旧安装脚本与既有流程使用；它只接受
`pierwave-agent-<target>`，并复用同一套「清单验签 → 校验二进制 sha256」流程，
验不过同样拒绝下发。新生成的安装脚本不会再调用它。

**HTTP 限制。** 对外地址是 `http://` 且主机不是回环时，`/api/agent/install.sh`
直接返回 `400 install.https_required`，不生成脚本——否则 `curl -o … && sudo bash …`
会让 root 通过明文下载并执行远端内容。只有 `127.0.0.1` / `::1` / `localhost`
的 `http://` 回环地址允许用于本地开发；生产环境请把「Agent 纳管地址」配成
`https://`，或让反向代理透传 `X-Forwarded-Proto: https`。面板生成的安装 /
升级 / 卸载命令使用本机配置里的 `master_url`：`https://` 时用
`--proto '=https' --tlsv1.2` 锁定协议；误配的明文公网地址会被安装脚本端点拒绝，
不会静默降级。

Agent 自 0.19.x 起在独立仓库发布，主控默认从
[jacob-bytes/pierwave-agent](https://github.com/jacob-bytes/pierwave-agent/releases) 回源；
主仓 `v*` 的 Releases 不再包含任何 agent 产物。升级走的是同一条回源链路
（`/api/agent/release/{version}/{file}`）。

部署前要做三件事（或者直接从上面 Agent 仓库的 Releases 下载对应架构的
`pierwave-agent-<target>`、清单与签名放进分发目录，跳过编译）：

```bash
# 1) 交叉编译（本机没有对应 target 就先 rustup target add）
cargo build --release -p pierwave-agent --target x86_64-unknown-linux-musl
cargo build --release -p pierwave-agent --target aarch64-unknown-linux-musl

# 2) 把产物放进 PIERWAVE_AGENT_DIST 指向的目录，文件名必须与脚本预期一致
mkdir -p /srv/pierwave/dist
cp target/x86_64-unknown-linux-musl/release/pierwave-agent \
   /srv/pierwave/dist/pierwave-agent-x86_64-unknown-linux-musl

# 3) 生成清单并签名；私钥必须与主控编译期内置的公钥对应。
#    CI 发布已经自动完成这一步，手工分发时不要漏掉 .sig。
#    私钥从环境变量 PIERWAVE_RELEASE_SIGNING_KEY 读取，绝不写进仓库。
(cd /srv/pierwave/dist && \
  sha256sum pierwave-agent-x86_64-unknown-linux-musl \
  > SHA256SUMS-x86_64-unknown-linux-musl)
./target/release/pierwave-master sign-release \
  "$PIERWAVE_RELEASE_SIGNING_KEY" \
  /srv/pierwave/dist/SHA256SUMS-x86_64-unknown-linux-musl \
  /srv/pierwave/dist/SHA256SUMS-x86_64-unknown-linux-musl.sig
```

> **English.** The panel command now uses
> `(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL … -o "$TMP" && sudo bash "$TMP")`.
> The script is downloaded before it is executed so a curl failure (HTTP 400 / connection
> failure) makes the whole command exit non-zero instead of feeding an empty script to `bash`.
> The file is created by `mktemp` with mode 0600 and removed by the `trap` on normal exit,
> Ctrl-C or a dropped connection (HUP), so the token never stays at a predictable path.
> The generated script downloads
> from the install-only endpoint `/api/agent/install/<target>`. Before returning any
> bytes, the master reads `SHA256SUMS-<target>` and its `.sig` from
> `PIERWAVE_AGENT_DIST`, verifies the manifest with the embedded Ed25519 public key, and
> verifies the binary's sha256 against that signed manifest. The download requires the
> server token (`Authorization: Bearer`, or `?token=` when debugging by hand); the response
> carries `X-Checksum-Sha256`. Any missing file, bad signature, or checksum mismatch is rejected
> (`502 install.signature_missing` / `install.dist_unavailable`, `403
> install.signature_invalid` / `install.checksum_mismatch`); there is **no** fallback to
> plaintext or checksum-only downloads. The legacy `/api/agent/download/<file>` endpoint remains
> for old install scripts and existing flows, but accepts only
> `pierwave-agent-<target>` and runs the same signed-manifest and sha256
> verification (unverified bytes are refused). Plaintext `http://` installs are
> refused with `400 install.https_required` unless the host is loopback
> (`127.0.0.1`, `::1`, `localhost`); configure an `https://` agent base URL or forward
> `X-Forwarded-Proto: https` in production. Install commands lock the protocol derived from
> the panel base (`--proto '=https' --tlsv1.2`); the upgrade/uninstall commands choose their
> protocol flags from the Agent's local `master_url`.

### 旧主控的兜底 / Older masters

0.19.0 之前的主控默认指向主仓 `jacob-bytes/pierwave`（那时 agent 产物还在主仓），而主仓 `v*`
已不再包含 agent 产物，这类主控的安装/升级会拿不到文件（回源 404）。不用换二进制，给主控设置两个环境变量并重启即可：

```bash
PIERWAVE_AGENT_RELEASE_SOURCE=https://github.com/jacob-bytes/pierwave-agent/releases/download
PIERWAVE_AGENT_LATEST_URL=https://api.github.com/repos/jacob-bytes/pierwave-agent/releases/latest
```

0.19.x 起这两个默认值已经指向 Agent 仓库，无需配置；显式设置仍会覆盖默认值，用于自建镜像或离线目录。
本地目录镜像按 `{source}/{tag}/{file}` 摆放，例如
`/srv/pierwave/agent/<tag>/pierwave-agent-x86_64-unknown-linux-musl`。

> **English.** Masters before 0.19.0 default to `jacob-bytes/pierwave`; because `v*`
> releases there no longer contain agent artifacts, install/upgrade cannot fetch the files
> (origin 404). No binary swap is needed — set the two environment variables above on the
> master and restart it. The 0.19.x defaults already point at the agent repository; explicit
> values still override them for a mirror or an offline directory laid out as
> `{source}/{tag}/{file}`.

### 签名密钥轮换后的升级 / Upgrading after a key rotation

签名密钥轮换前安装的 Agent 内置旧公钥，**批量升级会验签失败**，这类节点需要重新安装
（见 [RELEASE.md](RELEASE.md)）。

> **English.** Agents installed before the signing-key rotation embed the old public key;
> batch upgrades will fail signature verification, so those nodes must be reinstalled (see
> [RELEASE.md](RELEASE.md)).

## 明文 `ws://` 限制

Agent 支持 `http://`（内部转成 `ws://`）与 `https://`（`wss://`）。两者都能连，
但 `ws://` **不加密**：Agent token 与全部业务流量在链路上是明文。

因此从本版本起，Agent 启动时若 `master_url` 是 `http://` 且主机不是回环
（`127.0.0.1` / `::1` / `localhost`），**默认拒绝启动**并打印中英双语错误。
回环地址（本机反代 / 端口转发）不受影响。确需在受信任网络里用明文时，显式设置：

```bash
sudo systemctl edit pierwave-agent
# [Service]
# Environment=PIERWAVE_AGENT_ALLOW_INSECURE=1
sudo systemctl daemon-reload && sudo systemctl restart pierwave-agent
```

生产部署请直接给主控配 HTTPS 域名，让 Agent 用 `wss://`；不要用这个开关把暴露在公网的
主控降级成明文。

Agent 的 `wss://` 使用 rustls + 内置的 `webpki-roots`（Mozilla 信任根）做真实 TLS
握手与证书校验；`http://` / `ws://` 则保持明文。主控换用自签或私有 CA 证书时 Agent
不会信任（宁可连接失败，也不会跳过校验），请使用公网 CA 证书，或在本机回环反代后
用 `http://127.0.0.1:8787` 连接。

> **Plaintext `ws://` is rejected by default.** An Agent whose `master_url` is `http://`
> (which becomes `ws://`) and whose host is not loopback (`127.0.0.1`, `::1`, `localhost`)
> refuses to start, because the Agent token and all traffic would travel in clear text.
> Loopback setups (local reverse proxy / port forwarding) are unaffected. If you really
> need plaintext on a trusted network, set `PIERWAVE_AGENT_ALLOW_INSECURE=1` for the
> systemd unit as shown above. Production deployments should terminate TLS at the master
> and use `wss://` instead of disabling this check.
>
> Agent `wss://` performs a real TLS handshake using rustls with the compiled-in
> `webpki-roots` (Mozilla trust anchors); `http://` / `ws://` stays plaintext. A
> self-signed or private-CA certificate on the master is not trusted by the Agent (it
> prefers a failed connection over skipping verification). Use a publicly trusted
> certificate, or proxy locally over loopback and connect to `http://127.0.0.1:8787`.

## 连接令牌重置与服务器命令

明文 token 只在创建与重置时返回一次。丢失后不必删服务器：管理员调用
`POST /api/v1/servers/{id}/token` 会生成新 token、覆盖 `token_hash` 并返回新的
`install_command`；旧的 token **立即失效**。已连上的 Agent 会收到专用 Close code
`4005`（删除服务器为 `4004`），停止自己管理的 xray、转发与隧道并清空本地缓存，进入
安全态；同时删除 Agent 管理的 xray 配置、备份与校验临时文件，使主机重启后即使
systemd 尝试启动 xray 也无配置可用。Agent 不会执行 `systemctl disable xray`、不改动
xray 的启用状态；需要禁止开机自启时由运维自行管理（见
[AGENT-STATE.md](AGENT-STATE.md) 的安全态边界）。重新取安装命令（或更新 token）并
重启 Agent 后，新期望态会重新写出配置。审计动作是
`server.token_rotated`，只记服务器信息，不记明文 token。

服务器 JSON 还有一组常驻命令：`install`（只在创建 / 重置响应里出现，一次性）、
`upgrade`、`uninstall`、`stop`、`restart`。`upgrade` / `uninstall` 从 Agent 本机
`/etc/pierwave-agent/config.toml` 读取 `master_url` 与 `token` 后取脚本，面板不保存也不回显
明文 token，也不依赖当前面板 base：

```sh
TOKEN=$(sed -n 's/^token[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' /etc/pierwave-agent/config.toml); MASTER=$(sed -n 's/^master_url[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' /etc/pierwave-agent/config.toml); MASTER=$(printf '%s' "$MASTER" | sed 's#/*$##'); (umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; set --; case "$MASTER" in https://*) set -- --proto '=https' --tlsv1.2;; esac; curl "$@" -fsSL "$MASTER/api/agent/install.sh?token=$TOKEN" -o "$TMP" && sh "$TMP" upgrade)
```

`uninstall` 使用同一条命令、把最后的 `upgrade` 换成 `uninstall`。两者同样用 `mktemp`
创建 0600 临时文件并由 `trap` 在退出 / Ctrl-C / 断线时清理。生成脚本自身也接受
`install|upgrade|uninstall`，升级/卸载优先使用本机配置；配置缺失会明确报错。`stop` / `restart`
操作 Agent 的 systemd 单元。`scripts/install.sh`（主控自身的安装器）与 Agent 脚本的子命令名一致。
安装、升级、卸载三条命令都能直接粘贴进 `sh` / `bash` / `zsh`：curl 的协议参数通过
`set --` + `"$@"` 显式传参（zsh 不会像 bash 那样按空格拆开未加引号的变量），安装命令里的
URL 用双引号包住，避免 zsh 把 `?` 当作 glob。三条命令都保留 mktemp 0600 临时文件、trap
清理与 curl / 脚本失败退出码。

> All three commands (install, upgrade, uninstall) paste cleanly into `sh`, `bash` and `zsh`.
> The curl protocol flags are passed as explicit arguments via `set --` and `"$@"` (zsh does
> not word-split an unquoted variable the way bash does), and the install URL is double-quoted
> so zsh does not expand `?` as a glob. All three keep the 0600 `mktemp` file, the cleanup
> `trap`, and the curl / script failure exit code.

### 节点变更即时下发 / Node changes apply immediately

新建、编辑（端口 / 协议 / 传输 / 安全层 / 名称 / config / 证书 / 带宽 / 标签 / 地区）、
启停和删除节点，在写库成功后都会**先标脏再立即 apply**：成功时 `config_version` 立即 +1，
新的期望态广播给 Agent，订阅（读当前库）与服务器实际监听保持一致。立即 apply 失败不回滚
已保存的节点，脏标记保留给后台对账重试；「应用配置」按钮仍然保留，可随时手动再下发一次
（每次 +1）。旧模型里只有停用/删除即时下发、端口/新建要等手动 apply 的差异已移除。

> Creating, editing (port / protocol / transport / security / name / config / certificate /
> bandwidth / tags / region), enabling, disabling and deleting a node all mark the server
> dirty and attempt an immediate apply after the write succeeds: on success `config_version`
> increments immediately and the new desired state is broadcast, so subscriptions (which read
> the current database) match what the Agent listens on. A failed immediate apply does not
> roll back the saved node; the dirty flag stays for the background reconciler to retry, and
> the manual Apply config button remains available to deliver again on demand. The old split
> where only disable/delete applied immediately and create/port edits waited for a manual
> apply is gone.

Agent 自升级只替换二进制；新版本启动时会补齐 `config.toml` 的新增字段，并在
systemd unit 仍是已知默认模板时刷新 unit（手改过的 unit 保留并打印 warning
提示人工对比当前安装脚本模板）。下载 / 验签 / 校验 / 暂存等尚未替换二进制的
普通升级失败只走进程内 30 秒 → 5 分钟退避（不写 `upgrade-failed`，不进入 30 分钟
持久冷却）；只有看门狗回滚 / 替换后未确认才写入 0600 的 `upgrade-failed`，同一
目标版本在 30 分钟持久冷却窗口内不再自动重装。目标版本变化、主控清空 target
（如 900 秒超时）、升级成功或冷却到期后恢复尝试。详见
[AGENT-STATE.md](AGENT-STATE.md)。

An Agent self-upgrade only replaces the binary; on startup the new version adds
newly introduced `config.toml` fields and refreshes the systemd unit only when it
still matches a known default template (locally modified units are kept with a
warning to compare against the current installer template). Ordinary upgrade
failures before the binary is replaced (download / signature / verification /
staging) only use the in-memory 30s → 5min backoff (no `upgrade-failed`, no
30-minute persistent cooldown). Only a watchdog rollback / unconfirmed install
after replacement writes the 0600 `upgrade-failed` marker, and the same target
version is not reinstalled during its 30-minute persistent cooldown. A target
version change, the master clearing the target (e.g. 900s timeout), success, or
cooldown expiry allows retries again. See
[AGENT-STATE.md](AGENT-STATE.md).

### 取消 Agent 升级 / Cancelling Agent upgrades

- **单台**：`POST /api/v1/servers/{id}/upgrade/cancel`（管理员）。没有进行中的升级时幂等返回
  `{ "cancelled": false }`；有 pending 时在同一事务里清空 `agent_target_version` 并把记录标为
  `cancelled`，返回 `{ "cancelled": true }`，写 `agent.upgrade.cancel` 审计，并立即重发当前
  期望态（版本号不变），在线 Agent 收到 `agent_upgrade = None` 后停止重试。关闭服务器的
  `allow_agent_upgrade` 同样会清空目标并把 pending 标为 `cancelled`。
- **只清目标，不回滚当前版本**：取消不会把已经替换成功的 Agent 降级，也不会撤销已完成的
  配置/迁移；若下载、校验或重启尚未发生，Agent 只是不再继续这个目标。批量里已经开始的项
  不会被中途打断（见下一条）。
- **批量**：`POST /api/v1/agent-upgrades/batches/{id}/cancel` 把剩余 `queued` 项立即标为
  `cancelled`；**已经在跑的升级不打断**，等它自然收敛后批次变为 `cancelled`。批次已结束时
  返回 400 `upgrade_batch.not_running`。
- 主控每分钟巡检：超过 900 秒未确认的 pending 升级会被标为 `failed`、清空目标并发
  `upgrade_failed` 告警；取消是主动的立即清理，与超时失败互不冲突。详见
  [ERRORS.md](ERRORS.md) 与 [AGENT-STATE.md](AGENT-STATE.md)。

> **English.** `POST /api/v1/servers/{id}/upgrade/cancel` (admin) is idempotent: it returns
> `{"cancelled":false}` when no upgrade is pending, otherwise clears `agent_target_version`, marks
> the pending record `cancelled`, writes an `agent.upgrade.cancel` audit entry and republishes the
> current desired state so the online Agent sees `agent_upgrade = None`. It only clears the target:
> an already-replaced Agent is not downgraded and completed migrations are not undone. Disabling
> `allow_agent_upgrade` also cancels pending upgrades. `POST
> /api/v1/agent-upgrades/batches/{id}/cancel` cancels queued items immediately but lets an
> in-flight upgrade finish before the batch becomes `cancelled`.

对外地址（`agent_base_url` 或请求头推导）是非回环的 `http://` 时，安装脚本端点会
拒绝生成脚本，因此创建 / 重置响应里的 `install_command` 不再输出必然失败的
`curl --proto '=https' … http://…`，而是一条中英双语提示：把「Agent 纳管地址」
配置成 `https://`，或让反向代理透传 `X-Forwarded-Proto: https`。此时
`commands.install` 是同一提示；`commands.upgrade` / `commands.uninstall` 仍可用（它们读取
Agent 本机配置，不依赖这个 base），`stop` / `restart` 不受影响；管理员仍可在概览页复制带 `<token>`
占位符的安装模板，手动替换 token 后使用。回环 `http://`（本地开发）与 HTTPS
继续生成正常命令。

> **Token rotation.** The plaintext token is returned only on create and on
> `POST /api/v1/servers/{id}/token`. Rotation overwrites `token_hash`, so the old token stops
> working immediately. A connected Agent receives a dedicated close code (`4005`; deleting the
> server uses `4004`), stops its managed xray, forwards and tunnels, clears the local caches,
> removes its managed xray config, backup and validation temp files (so a reboot cannot bring
> xray up with an old config), and parks in a safe state. The Agent does not run
> `systemctl disable xray` or change the unit's enablement; operators manage boot enablement
> themselves (see the safe-state boundary in [AGENT-STATE.md](AGENT-STATE.md)). Reinstall from
> the panel (or update the token), restart the Agent, and the next desired state rewrites the
> config. The audit action is `server.token_rotated`; plaintext tokens are never written to the
> audit log. The server JSON exposes a token-independent `commands` object: `install` is only
> present in create/rotate responses, while `upgrade`, `uninstall`, `stop`, and `restart` can
> be fetched at any time. The `upgrade` / `uninstall` commands read `token` and `master_url`
> from `/etc/pierwave-agent/config.toml` on the Agent host, so the panel neither stores nor
> echoes the plaintext token for them; the generated Agent script itself also prefers that
> local config and rejects a missing config with a clear error.
>
> When the public base (`agent_base_url` or the request headers) is a non-loopback `http://`
> URL, the install-script endpoint refuses to render a script. Create/rotate responses
> therefore stop emitting the inevitably failing `curl --proto '=https' … http://…` command:
> `install_command` becomes a bilingual notice asking the administrator to configure an
> `https://` agent base URL or forward `X-Forwarded-Proto: https`, `commands.install` carries
> the same notice; `commands.upgrade` / `commands.uninstall` stay available because they read
> the Agent's local config instead of this base (`stop` / `restart` are unchanged). The install template with a `<token>`
> placeholder remains available on the overview page for manual copying. Loopback `http://`
> (local development) and HTTPS keep generating the normal commands.

## 服务器分组

`servers.group_name`（迁移 `0039`，可空）只是展示维度。创建 / PATCH 时接受
`group_name`：自动去首尾空白，空串清空为 `NULL`，最长 32 个字符，拒绝控制字符
（错误码见 [ERRORS.md](ERRORS.md)）。公开状态页的 `GET /api/v1/public/status`
增加 `groups` 数组，具名分组按名称升序、未分组用 `name: null` 放在最后；`uptime_24h` 是组内可用率
的算术平均，无采样时为 `null`。同一接口的迷你图 `series`（窗口、桶、`null` 语义）见
[PUBLIC-STATUS.md](PUBLIC-STATUS.md)。

> **Server groups.** `servers.group_name` (migration `0039`, nullable) is presentation-only.
> Create/PATCH accept `group_name`, trimming whitespace, turning an empty string into `NULL`,
> limiting it to 32 characters, and rejecting control characters (see [ERRORS.md](ERRORS.md)).
> The public `GET /api/v1/public/status` response gains a `groups` array with named groups sorted by
> name and ungrouped servers (`name: null`) last; `uptime_24h` is the mean member uptime and is `null`
> when no samples exist. The same response's mini-chart `series` (window, buckets, `null` semantics)
> is documented in [PUBLIC-STATUS.md](PUBLIC-STATUS.md).

## 服务器费用与到期 / Server cost and expiry

迁移 `0061` 给 `servers` 增加费用/到期展示字段，迁移 `0067` 把计费周期扩展为
「数量 + 单位」并新增两列。它们都不参与鉴权、期望态下发、限速或用户计费，改它们
不会触发 Agent 下发；只是给公开探针页提供展示数据。迁移 `0062` / `0065` 是一次性
数据修复（见下）。

| 字段 | 类型 | 含义 |
|---|---|---|
| `paid_until` | `TEXT`，`YYYY-MM-DD` | 到期日：`1970-01-01` 到 `2100-12-31` 之间真实存在的日期 |
| `price_cents` | `INTEGER` | 价格（分）；`0` 合法，上限 `999_999_999`（约 1000 万元）；只接受整数或 `null` |
| `currency` | `TEXT` | 3 位大写币种代码（`CNY` / `USD` / `EUR` ...） |
| `billing_cycle_count` | `INTEGER` | 计费周期数量：`1..=1200`（1200 个月 = 100 年）；与单位成对 |
| `billing_cycle_unit` | `TEXT` | 计费周期单位：`month` / `year` / `once`；与数量成对 |
| `billing_cycle` | `TEXT` | 旧版单值周期（`monthly` / `yearly` / `once`），**只读派生镜像**，兼容旧客户端 |

创建与 `PATCH /api/v1/servers[/{id}]` 接受这些**扁平字段**（命名与列名一致）：

- `paid_until` 与计费周期可以独立填写；
- **`billing_cycle_count` 与 `billing_cycle_unit` 必须成对**：同时有值或同时为空。
  数量是 `1..=1200` 的整数，单位只能是 `month` / `year` / `once`；`once` 时数量
  必须是 `1`（`2 + once` 返回 400，而不是静默改成 1）。只填一半返回 400
  `server.billing_cycle_pair_incomplete`，`params.missing` 指明缺哪个。
- 旧字段 `billing_cycle` 仍可作为**兼容输入**（按 1 个月 / 1 年 / 一次性映射）；
  新字段同时出现时以新字段为准。响应里的 `billing_cycle` 永远是派生值：
  `1 month → monthly`、`1 year → yearly`、`once → once`，其它组合（3 个月、2 年）
  为 `null`，旧客户端读到的语义不变。
- **`price_cents` 与 `currency` 必须成对**：同时有值或同时为空。只填一半返回 400
  `server.billing_pair_incomplete`，`params.missing` 指明缺哪个（`price_cents` / `currency`）。
  这样后端与前端契约一致：不会出现「管理员填了价格，公开页却因为缺币种整组隐藏」。
- **`price_cents` 只接受整数或 `null`**；空串（`""`）不是合法整数，请发 `null`。JSON 类型
  错误（例如把 `""` 发给整数字段）由全局映射返回 422 + `request.invalid_json`，
  `params.detail` 带原始字段信息，前端可按 code 翻译。
- PATCH 不传 = 不改，传 `null` 或空串 = 清空。价格与币种按**成对写入**：只传其中
  一个时，另一列用读取到的有效值一起写进同一条 `UPDATE`，两个并发部分更新不会留下
  「有价格没币种」的半对行；读路径遇到历史半对行时把两列整组降级为 `null`。
- 校验失败返回 400，错误码 `server.paid_until_invalid` / `server.price_cents_invalid` /
  `server.currency_invalid` / `server.billing_cycle_count_invalid` /
  `server.billing_cycle_unit_invalid` / `server.billing_cycle_once_count_invalid` /
  `server.billing_cycle_pair_incomplete` / `server.billing_cycle_invalid`（旧字段）/
  `server.billing_pair_incomplete`，`params` 带 `field` 与允许范围（完整表见
  [ERRORS.md](ERRORS.md)）。管理员服务器列表与公开探针页都返回这些字段。
- 公开页是否展示它们由设置项 `public_billing_visible`（默认 `"1"`）与每台服务器的
  `servers.public_billing_visible`（迁移 `0102`，存量默认 `1`）共同控制：任一为 0 时
  该服务器的费用字段（含计费周期三列）一律返回 `null`，顶层 / 该服务器
  `billing_hidden = true`，前端据此显示「未公开」而不是「未填写」。**API 新建服务器
  的 `public_visible` 与 `public_billing_visible` 都默认 `false`**，只有请求显式传
  `true` 才公开（DB 迁移默认值保持 `1`，存量服务器行为不变）。单个服务器是否出现在
  公开页由 `servers.public_visible`（迁移 `0064`）控制，详见
  [PUBLIC-STATUS.md](PUBLIC-STATUS.md)。

**脏数据承诺 / Dirty-data contract：值域非法按 `null` 处理；列类型被写坏由 `0062` 迁移
一次性修复。** 读路径（公开页、管理端列表）始终容错：非法值逐字段降级为 `null`，不会让
页面 500；但「TEXT 被写进 INTEGER 列」这类类型损坏会让 `Server::from_row` 解码失败，
迁移 `0062` 在升级时把类型损坏与值域非法的列一次性置 `NULL`（可重复执行，只改这四列）。
正常写入路径产生不了这类值。

> **Server cost and expiry.** Migration `0061` adds optional display columns to
> `servers`, and migration `0067` expands the billing cycle into a count + unit pair.
> Migration `0062` is a one-off repair of legacy dirty values. None of them affect auth,
> desired-state dispatch, rate limits or user billing.
> `paid_until` is a real `YYYY-MM-DD` date between `1970-01-01` and `2100-12-31`.
> `price_cents` accepts **only an integer or `null`** — send `null`, not `""`, to clear it;
> a JSON type error is mapped globally to 422 + `request.invalid_json`. `paid_until` and the
> billing cycle may be set independently, but **`price_cents` and `currency` must be
> provided together**, and so must **`billing_cycle_count` and `billing_cycle_unit`**
> (both set or both empty), otherwise 400 `server.billing_pair_incomplete` /
> `server.billing_cycle_pair_incomplete` with `params.missing`. The count is `1..=1200`,
> the unit is `month` / `year` / `once`, and `once` requires count `1` (rejected, not
> silently normalized). PATCH is tri-state per field (omitted = unchanged, `null`/empty =
> clear; an explicit `null` on either cycle field clears the pair). Price/currency are
> written **as a pair**, and the cycle's three columns (count, unit, derived legacy
> `billing_cycle`) are written together. The read path degrades legacy half pairs to
> `null`. Invalid values return 400 (codes and params in [ERRORS.md](ERRORS.md)). Admin
> lists and the public probe return the fields, including the derived legacy
> `billing_cycle`: `1 month → "monthly"`, `1 year → "yearly"`, `once → "once"`, anything
> else (3 months, 2 years) is `null`. The old `billing_cycle` input is still accepted as
> a compatibility fallback (mapped to one unit); new fields take precedence.
> Whether the public page shows them is controlled by the global
> `public_billing_visible` setting (default `"1"`) together with each server's
> `servers.public_billing_visible` (migration `0102`, default `1` for existing rows):
> when either is off, that server's billing fields are `null` and the top-level /
> per-server `billing_hidden` is `true`, so the UI can say "not public" instead of
> "not set". **API creation defaults both `public_visible` and
> `public_billing_visible` to `false`**; only an explicit `true` publishes them
> (the DB migration defaults stay `1`, so existing servers are unchanged).
> Per-server page visibility is `servers.public_visible` (migration `0064`); see
> [PUBLIC-STATUS.md](PUBLIC-STATUS.md).
>
> **Dirty-data contract: out-of-domain values read as `null`; wrong column storage classes
> are repaired once by migration `0062`.** Reads never 500 on dirty values; `0062` resets
> both wrong storage classes and out-of-domain values to `NULL` (idempotent, only these four
> columns). The normal write path cannot produce such values.

> **⚠️ 公开可见：探针页 `/status` 不需要登录。API 新建服务器默认不公开
> （`public_visible=false`），费用与到期也默认不公开（`public_billing_visible=false`）；
> 管理员显式打开且全局 `public_billing_visible` 开启后，填写的内容对所有人可见。**
>
> **⚠️ Public by design: the probe page `/status` needs no login. New servers created
> through the API default to hidden (`public_visible=false`), and billing defaults to
> hidden (`public_billing_visible=false`); once the admin explicitly opts in and the
> global `public_billing_visible` is on, the filled-in values are visible to everyone.**

## 日志与备份

- 日志走 stdout，交给 systemd/journald 或容器日志驱动；
- 默认级别：**release 构建为 `info`**，debug 构建为
  `info,pierwave_master=debug,tower_http=debug`。用 `PIERWAVE_LOG` 或
  `RUST_LOG` 覆盖，`PIERWAVE_LOG` 优先（例如 `PIERWAVE_LOG=debug` 临时排障）；
  空值按未设置处理。Dockerfile 与 compose 会显式传入 `PIERWAVE_LOG=info`，
  不会因为镜像启动把 debug 日志带进生产。
  / Log level: **`info` in release builds**, and
  `info,pierwave_master=debug,tower_http=debug` in debug builds. Override it
  with `PIERWAVE_LOG` or `RUST_LOG` (`PIERWAVE_LOG` wins); blank values are
  treated as unset. The Dockerfile and compose pass `PIERWAVE_LOG=info`
  explicitly, so a production container does not start with request-level debug
  logging.
- 备份数据库与证书：SQLite 用 WAL，拷之前先 `sqlite3 pierwave.db ".backup"`，不要直接 cp 主库
  （直接 cp 主库会漏掉还在 `-wal` 里未 checkpoint 的已提交数据）。`.backup` 产物可能保留
  WAL 文件头但没有 `-wal`/`-shm` 旁路；这种裸 `.db`（或 gzip 后的 `.db.gz`）可以直接通过
  `POST /api/v1/backup/restore` 上传或在停服后手工放为 `<db>.restore-pending`，校验/秘密
  扫描/预览会在不改原文件的前提下安全读取（`immutable=1` 或私有临时副本）。手工放/替换
  pending 时如旁边有旧的 `<db>.restore-pending.meta`，请一并删除（否则启动会按摘要不一致
  拒绝）；
  / Back up the database and certificates: SQLite uses WAL, so run
  `sqlite3 pierwave.db ".backup"` before copying instead of directly copying the main file
  (a plain copy misses committed data still in `-wal`). A `.backup` artifact may keep the
  WAL header without `-wal`/`-shm` sidecars; such a raw `.db` (or gzipped `.db.gz`) can be
  uploaded through `POST /api/v1/backup/restore` or manually placed as
  `<db>.restore-pending` while stopped. Validation, secret scanning and preview read it
  safely without modifying the original (`immutable=1` or a private temporary copy). When
  manually placing or replacing pending, delete any stale
  `<db>.restore-pending.meta` next to it (otherwise startup rejects the digest mismatch).
- 证书私钥在库里，备份即包含私钥，注意存放权限；
- **不要把 `data/secret.key` 打进数据库备份包**：主密钥必须与数据分开保管，否则一份泄漏的
  备份包会同时带走密文和钥匙，加密备份/设置就失去意义；恢复时也容易把错误实例的密钥
  一起带过去。
  / **Never bundle `data/secret.key` into the database backup archive.** Keep the master key
  separate from the data: a leaked archive would otherwise contain both ciphertext and key,
  and a restore could silently carry over the wrong instance's key.
- 主密钥：未设置 `PIERWAVE_SECRET_KEY` 时首次启动会生成 `data/secret.key`（0600），
  **必须单独备份**；恢复加密备份或迁移到新机时，要么带上原
  `secret.key`，要么用同样的 `PIERWAVE_SECRET_KEY`（base64 的 32 字节）覆盖。丢失后已加密的
  备份与 `settings` 里的秘密无法解密，详见 [BACKUP_ENCRYPTION.md](BACKUP_ENCRYPTION.md)。
  / Master key: without `PIERWAVE_SECRET_KEY`, the first start creates `data/secret.key` (0600).
  **Back it up separately** from the database: restoring encrypted backups or moving to a new
  host requires either the original file or the same `PIERWAVE_SECRET_KEY` (32 bytes, base64).
  Losing it makes encrypted backups and encrypted `settings` unrecoverable.

- 恢复备份成功后，旧库会保留为 `<db>.pre-restore-<timestamp>` 以便回滚；这些文件是
  **完整旧业务库**（含证书私钥与密码哈希），启动时自动清理超过 7 天的副本。确认不再
  回滚后也可以停服手动删除：`rm -f data/pierwave.db.pre-restore-*`。
  / After a successful restore, the old database is kept as
  `<db>.pre-restore-<timestamp>` for rollback. These are **full old business databases**
  (including certificate private keys and password hashes); startup removes copies older
  than 7 days. Once rollback is no longer needed, stop the service and delete them with
  `rm -f data/pierwave.db.pre-restore-*`.

- 恢复上传默认**拒绝覆盖**已存在的 `<db>.restore-pending`：返回 409
  `backup.restore_pending_exists`。确认覆盖同一时间只保留新备份时，在请求上加
  `?overwrite=true`；响应与 `GET /api/v1/backup/info` 的 `pending` 会给出
  `sha256` / `archive_sha256` 摘要（旧 pending 无 sidecar 时为 `null`）。启动应用恢复时
  会核对摘要；应用失败（旧库损坏/0 字节、权限、磁盘、rename/fsync 失败）会保留
  pending 与旧库并继续用旧库启动，不会让主控无法启动。旧库不可读时恢复会把服务器
  `config_version` 提升到 `max(备份版本, 当前 Unix 秒) + 1` 并记录告警，避免 Agent
  版本回退冲突。详见 [BACKUP_ENCRYPTION.md](BACKUP_ENCRYPTION.md)。
  / A restore upload **refuses to overwrite** an existing `<db>.restore-pending` by
  default (409 `backup.restore_pending_exists`). Append `?overwrite=true` when you
  intentionally want to replace it. The restore response and `pending` in
  `GET /api/v1/backup/info` include `sha256` / `archive_sha256` digests (`null` for legacy
  pending files without a sidecar). Startup verifies the digest; restore-apply failures
  (corrupt/zero-byte old database, permission, disk, rename/fsync failures) keep both the
  pending file and the old database and let the master start on the old database instead of
  exiting. When the old database is unreadable, restored servers are raised to
  `max(backup version, current Unix seconds) + 1` with a warning, avoiding Agent
  config-version regression. See [BACKUP_ENCRYPTION.md](BACKUP_ENCRYPTION.md).

### 备份 / 恢复演练 runbook / Backup and restore drill

建议每次升级主控前后、以及每季度至少做一次完整演练。**生产恢复先在 staging 验证**，不要直接拿
生产库试。

1. **导出**：面板「设置 → 备份」下载，或管理员会话 / 管理员 API Token：

   ```bash
   curl -fsS -H "Authorization: Bearer <admin-token>" \
     -o "pierwave-$(date +%F).db.gz.enc" \
     "https://<面板>/api/v1/backup"
   ```

   默认 `backup_encrypt=true`，导出是 `PWSB` 信封（AES-256-GCM，文件名 `.db.gz.enc`）；在设置里
   关闭后才是明文 `.db.gz`（仍可恢复旧明文备份）。导出/恢复/异地备份共用
   `PIERWAVE_BACKUP_MAX_BYTES`（默认 2 GiB）上限；超限返回 `backup.export_too_large` /
   `backup.restore_too_large`。导出前会用 `df -Pk` 预检备份目录空间（至少约 2 倍库大小 +
   64 MiB；不足直接返回 400 `backup.disk_space_insufficient`，带 `available_bytes` /
   `required_bytes`，不会先写满磁盘）。导出下载是 64 KiB 流式 Body，加解密已原地化；
   恢复加密备份时整份 gzip 产物仍会读进内存（受上面的备份上限约束，分块流式 AEAD 尚未实现）。
   导出、异地备份与恢复共用同一并发闸门，同一时间只跑一个大备份/恢复。

2. **保管 `secret.key`（与备份分开）**：加密备份用导出端主密钥封装。把
   `/var/lib/pierwave/secret.key`（或 `PIERWAVE_SECRET_KEY`，base64 32 字节）放进独立于备份的
   密码库/密钥管理，**不要**和备份包放在一起。跨机恢复必须使用同一把密钥；没有它加密备份与
   `settings` 里的秘密（Telegram Token、Webhook、WebDAV 密码等）都无法解密。确实要丢弃旧秘密时
   才用 `?force=true`（响应带 warning，恢复后相关秘密需重新配置，所有客户端需重新拉取订阅）。

3. **staging 恢复**：起一台同版本（或更新版本）的临时主控，使用同一份 `secret.key` /
   `PIERWAVE_SECRET_KEY`，然后上传备份：

   ```bash
   curl -fsS -H "Authorization: Bearer <admin-token>" \
     -X POST --data-binary @"pierwave-$(date +%F).db.gz.enc" \
     "https://<staging>/api/v1/backup/restore"
   ```

   上传只落盘为 `<db>.restore-pending`（并写 `.meta` 摘要），**重启主控才真正替换**：

   ```bash
   sudo systemctl restart pierwave-master
   ```

   重启后核对：能登录（旧登录态来自备份时刻，需重新登录）；用户/套餐/服务器/节点/转发/链数量
   与预期一致；订阅链接仍能拉取且节点凭据与备份前一致；Agent 重新连入后配置版本与期望态一致；
   设置页里的秘密可用。旧库已改名为 `<db>.pre-restore-<timestamp>`（含 `-wal`/`-shm` 旁路文件）。
   自动演练可直接跑 `./scripts/verify-backup.sh`（临时主控 + 真实 HTTP 导出/恢复 + 重启断言，
   覆盖加密与明文两种路径；`KEEP=1` 保留现场，`BACKUP_WORK=/tmp/x` 指定目录）。

4. **回滚（pre-restore）**：恢复后的旧库只保留 7 天（启动时清理）。需要立即回滚时先停服：

   ```bash
   sudo systemctl stop pierwave-master
   cd /var/lib/pierwave
   ts="$(date +%Y%m%d-%H%M%S)"
   mv pierwave.db "pierwave.db.failed-${ts}"
   [ -e pierwave.db-wal ] && mv pierwave.db-wal "pierwave.db-wal.failed-${ts}"
   [ -e pierwave.db-shm ] && mv pierwave.db-shm "pierwave.db-shm.failed-${ts}"
   # 把 .pre-restore-<ts> 改回主库名；如存在 -wal/-shm 旁路文件一并改回
   mv pierwave.db.pre-restore-<ts> pierwave.db
   [ -e pierwave.db.pre-restore-<ts>-wal ] && mv pierwave.db.pre-restore-<ts>-wal pierwave.db-wal
   [ -e pierwave.db.pre-restore-<ts>-shm ] && mv pierwave.db.pre-restore-<ts>-shm pierwave.db-shm
   rm -f pierwave.db.restore-pending pierwave.db.restore-pending.meta
   sudo systemctl start pierwave-master
   ```

   回滚后核对 `/api/v1/ready`、登录与 Agent 连接。确认不再回滚时先停服再删旧副本：
   `rm -f data/pierwave.db.pre-restore-*`。

5. **保留期与 pending 语义**：恢复上传默认拒绝覆盖已有 `<db>.restore-pending`（409
   `backup.restore_pending_exists`），确认覆盖才加 `?overwrite=true`；响应与
   `GET /api/v1/backup/info` 的 `pending` 给出 `sha256` / `archive_sha256`，启动应用时核对摘要。
   启动应用失败（旧库损坏/权限/磁盘/rename/fsync）会保留 pending 与旧库并继续用旧库启动；旧库
   不可读时会把服务器 `config_version` 提升到 `max(备份版本, 当前 Unix 秒) + 1` 避免 Agent
   版本回退。WebDAV 异地备份默认关闭；启用后默认每 24 小时一次、保留最近 7 份（只删自己前缀
   下的文件），失败写 `backup_webdav_last_error` 并发 `backup_failed` 告警。升级前快照的保留
   策略见上文 `PIERWAVE_UPGRADE_BACKUP_KEEP`，与备份保留期相互独立。细节与格式见
   [BACKUP_ENCRYPTION.md](BACKUP_ENCRYPTION.md)。

> **English drill.** Export via the panel or `GET /api/v1/backup` (encrypted `PWSB` by default);
> store `secret.key` / `PIERWAVE_SECRET_KEY` separately from the archive. Restore on a staging
> master that has the same key, then restart to apply the pending file and verify login, data,
> subscription credentials, Agent convergence and settings secrets. The previous database is kept
> as `<db>.pre-restore-<timestamp>` for 7 days for rollback. Uploads refuse to overwrite an existing
> `restore-pending` (409) unless `?overwrite=true`; digests (`sha256` / `archive_sha256`) are
> verified at startup. `./scripts/verify-backup.sh` runs the encrypted and plaintext round trips
> automatically. WebDAV off-site backup is opt-in (24 h interval, keep 7, failures alert as
> `backup_failed`). Exports pre-check free space (`df -Pk`; 400 `backup.disk_space_insufficient` when
> short), stream the download in 64 KiB chunks, and share one concurrency gate with off-site
> backup/restore; restoring an encrypted archive still reads the whole gzip artifact into memory
> (bounded by `PIERWAVE_BACKUP_MAX_BYTES`). Full format and edge cases:
> [BACKUP_ENCRYPTION.md](BACKUP_ENCRYPTION.md).

<a id="alerts"></a>
## 告警与通知 / Alerts and notifications

**渠道。** 告警支持两种渠道，在面板「设置」中配置，可同时启用：

- **Telegram Bot**：填写 Bot Token 与 Chat ID（管理员 Bot 与告警共用同一组字段）；消息为
  `标题 + 正文` 的 `sendMessage` 请求。
- **Webhook**：只接受 `https://` 地址；每次投递一条 JSON `POST`：
  `{"kind":"...","target":"...","title":"...","body":"...","at":<unix_secs>}`。旧版本留下的
  `http://` 地址会**保留原值但标记无效**（`webhook_url_invalid`），设置页显示打码地址并提示改成
  https，期间不会投递；改成 `https://` 保存后恢复。

渠道密钥（Bot Token、Webhook URL、WebDAV 密码等）在库中加密保存，读取设置时打码；告警投递
失败只记日志并在短延迟后重试一次，不阻塞心跳/断流/更新检查。所有渠道都没有配置或都失败时
不会误记「已通知」。

**11 类事件**（设置项 `alert_events` 是唯一开关，逗号分隔；默认全部开启）：

| `kind` | 触发 |
|---|---|
| `server_offline` | 服务器超过心跳超时（`PIERWAVE_HEARTBEAT_TIMEOUT_SECS`，默认 90 秒）未上报 |
| `user_exhausted` | 用户额度用尽 / 到期被断流 |
| `chain_degraded` | 链可用率连续低于阈值（`PIERWAVE_CHAIN_AVAILABILITY_THRESHOLD` / `PIERWAVE_CHAIN_DEGRADED_STREAK`） |
| `upgrade_failed` | Agent 升级失败（看门狗回滚/未确认，或主控 900 秒超时标 failed） |
| `backup_failed` | WebDAV 异地备份失败或无法启动（设置/凭据/传输/远端写入） |
| `update_available` | 发现新的主控/Agent 版本（与其它事件共用 `alert_events` 与渠道） |
| `login_failed` | 同一用户名连续登录失败达到阈值（默认 5 次 / 10 分钟） |
| `login_new_ip` | 某用户第一次从某个 IP 登录成功 |
| `subscription_new_client` | 某用户第一次用某个客户端拉取订阅 |
| `server_cpu_sustained` | 服务器最近 10 个 1 分钟采样 CPU 全部 ≥ 90% |
| `server_conn_spike` | 服务器连接数连续 3 个采样超过前 30 分钟基线的 3 倍（且不低于 50） |

**冷却。** 普通告警按 `(kind, target)` 去重，`alert_cooldown_secs` 默认 **600 秒**；设为 `0`
表示不做投递冷却（每次都发）。CPU/连接异常检测有**独立的 30 分钟冷却**：同服务器同类异常
30 分钟内只提醒一次，且不受 `alert_cooldown_secs` 影响。投递状态在内存里，主控重启后最多
让同一条告警多发一次。

**测试接口。** `POST /api/v1/alerts/test`（管理员）向所有已配置渠道各发一条测试消息，
不经过 `alert_events` 过滤与冷却。返回 `{ "configured": N, "results": [{"channel","ok","error"}] }`；
没有任何可用渠道时 `configured=0` 且 `message` 说明原因（未配置 / 旧 Webhook 非 https /
秘密解密失败等）。错误中的 URL/Token 会打码。该接口只发送测试消息。

**排查。**

1. 确认至少配了一个渠道，且 `GET /api/v1/settings` 里 `webhook_url_invalid=false`；
   `http://` Webhook 不会被投递，改成 `https://` 重新保存。
2. 调用 `POST /api/v1/alerts/test` 看每个渠道的 `ok`/`error`；Telegram 要先把 Bot 拉进目标群
   或私聊并拿到正确 Chat ID。
3. 检查事件是否在 `alert_events` 里、目标是否还在冷却窗口；`server_cpu_sustained` /
   `server_conn_spike` 需要足够的 1 分钟采样（分别为 10 个 / 3 个）且受 30 分钟独立冷却。
4. 看主控日志里的 `告警投递重试仍失败` / `告警渠道的秘密设置无法解密` 等 warn/error；
   `backup_failed` 还要看 WebDAV 连接与远端目录权限。
5. 当前**没有** `cert_expiring`（证书到期）与磁盘空间告警事件；证书需按 [CERTS.md](CERTS.md)
   自行轮换，磁盘请用主机监控。需要这两类通知请先按 [TODO.md](TODO.md) 排期实现。

> **English.** Two channels: Telegram Bot (token + chat id) and an `https://`-only Webhook that
> receives a JSON POST `{kind,target,title,body,at}`. Legacy `http://` webhooks are preserved but
> flagged invalid (`webhook_url_invalid`) and not delivered until changed to https. The 11 event
> kinds and their trigger conditions are listed above; `alert_events` is the single on/off list.
> Normal alerts are debounced per `(kind, target)` by `alert_cooldown_secs` (default 600 s; `0`
> disables debounce), while CPU/connection anomaly detection has its own independent 30-minute
> cooldown. `POST /api/v1/alerts/test` (admin) sends a test to every configured channel and returns
> `{configured, results:[{channel,ok,error}]}` (plus `message` when nothing is configured/invalid);
> errors mask URLs/tokens. There are currently **no** `cert_expiring` or disk-space alert events;
> use host monitoring for those and see [TODO.md](TODO.md) for planned work.

## 已知边界

- 单主控单写库：SQLite 够用到几千用户，写入放大集中在流量上报（已做批量与幂等）；
- 证书目前只支持手动上传，ACME 未实现；
- 不支持多主控/高可用。

## 可选：realm 转发引擎

`install.sh` 会尝试安装 realm **v2.9.6**（`/usr/lib/pierwave/bin/realm`），用于需要 **UDP** 或带权重负载均衡的转发规则。
二进制从 realm 官方 Release 下载，并**按脚本内联的 sha256 校验**；下载失败、校验不符或架构没有对应哈希时**跳过安装**，
面板照常工作，只是转发规则的「引擎」里选择 realm 时会显示「realm 未安装」。

离线环境可以手动放置：

```bash
install -m 0755 realm /usr/lib/pierwave/bin/realm
systemctl restart pierwave-agent
```

Agent 的 `realm_bin` 配置项可覆盖路径。realm 不可用时 **native 引擎的转发完全不受影响**。

realm 子进程崩溃或被 kill 后，Agent 最多等一个心跳周期（15 秒）就会按已落盘的配置自动重新拉起；
在那之前，面板的监听状态会如实显示「realm 进程已退出（退出码 N）」。二进制存在但不可执行、
或启动即退出时，状态文本同样带启动错误/退出码，不会伪装成监听中。

> If the realm child process crashes or is killed, the Agent restarts it from the on-disk config
> within one heartbeat (15 s). Until then the status column reports the exit code instead of
> pretending the listener is up. A binary that exists but is not executable, or that exits
> immediately, is reported with its spawn error / exit code.

### 默认：realm per-rule worker（legacy 可显式回退）

默认是 `per_rule`：每个 `DesiredForward.id` 一个 realm worker；旧的一台主机一个
realm 进程、读 `<state_dir>/realm.toml` 的行为仍可通过 `legacy` 显式回退。配置在
`/etc/pierwave-agent/config.toml`：

```toml
realm_process_mode = "per_rule"   # 默认 "per_rule"；写 "legacy" 可回退；非法值 warn 后回落 per_rule
realm_max_workers = 32            # 可选，默认 32；0 按 1 处理
```

改完无需重启 Agent：运行期每 5 秒轮询一次配置文件，只热应用
`realm_process_mode` 与 `realm_max_workers`（其它字段变化会 warn 提示需重启）。
没有新增 CLI 参数，主控也不用升级。`per_rule` 下每个 `DesiredForward.id` 有独立配置
`<state_dir>/realm/<清理后的 rule id>-<64 位哈希>.toml`（0600）、独立 realm
子进程、独立 bind 探针/目标探针与独立退避。`listen`/`remote` 仍由规则字段
渲染，证书 `cert`/`key` 路径与 `remote_transport` 的 SNI 不变，`realm_log_level`
也照旧；realm 的 stderr 仍在 `journalctl -u pierwave-agent` 里。

行为：

- 规则 diff：未变化不重启；新增启动；删除先停 worker 再删配置；修改只重启该
  worker（别的规则连接/状态不动）；单条启动失败/崩溃只影响自己。
- 每 worker 独立退避 **5s → 30s → 300s**（稳定运行 60s 后清零）；主循环每 5s
  做一次重试 tick，15s 心跳做完整对账，所以最坏等待 5s 起的一档退避。
- 超过 `realm_max_workers` 时拒绝新增规则并在该规则状态里写明确错误
  （`realm_max_workers=N`），不会悄悄降级；已有 worker 保留。名额只计正在
  运行/首次启动的 worker：启动失败或退避中的 worker 保留规则、状态与退避
  但不占名额，不会挡住新规则；名额被运行中 worker 占满时它的到期重试会延后
  到名额释放（不丢状态、不越限）。调低上限不会杀掉已在运行的 worker。
- 状态仍按 rule id 合并到面板：`listening/error` 来自 bind 探针，
  `target_ok/target_error/targets` 来自该 worker 自己的探针；nft 流量仍按 rule
  id 的 comment 归属（`0.0.0.0`/`::` 规则仍是按端口近似计数）。
- 空期望态、撤销（`apply([])`）、Agent 退出/Drop 会停掉全部 worker 并清掉
  `<state_dir>/realm/*.toml`。

灰度与回滚：默认已为 `per_rule`；如需回退到单进程，把
`realm_process_mode` 改成 `legacy`，无需重启：Agent 会停掉全部 per-rule
worker、清掉 `<state_dir>/realm/*.toml` 并把当前规则合并成 `realm.toml` 起单个
进程。改回 `per_rule` 同理，会停旧单进程后按当前规则重建 workers。切换只
重建 realm 连接，native / nftables / tunnel、心跳与流量上报不受影响；不改
数据库/协议。配置文件读不了或 TOML 非法时保留当前模式与上限并 warn。

剩余限制：nft 计数在通配监听地址上仍是近似归属；除 `realm_process_mode` /
`realm_max_workers` 外的配置字段仍需重启 Agent 才生效。

> **English.** `realm_process_mode` defaults to `per_rule` (set `"legacy"` to
> restore one config `<state_dir>/realm.toml` and one realm process per host;
> invalid values warn and fall back to `per_rule`). Optionally set
> `realm_max_workers` (default 32; 0 is treated as 1). Both are hot-reloaded:
> the Agent polls the config file every 5s and applies only those two fields
> without a restart (other field changes warn that a restart is needed;
> unreadable/invalid TOML keeps the current mode and limit).
> Each `DesiredForward.id` gets a 0600 config at
> `<state_dir>/realm/<sanitized-id>-<hash>.toml`, its own realm child, probes and
> independent 5s→30s→300s backoff (60s stable reset; 5s retry tick plus 15s
> heartbeat). Unchanged rules are untouched, removed rules stop and clean their
> config/state, added rules are capped with an explicit error status when the
> limit is reached, and changed rules restart only their own worker. Only
> running/first-starting workers hold a slot; failed or backing-off workers keep
> their rule, status and backoff without holding a slot, so they do not block
> new rules. When live workers fill the limit, a failed worker's due retry is
> deferred until a slot frees up (no lost state, never over the limit); lowering
> the limit does not kill already-running workers. `listen` /
> `remote` rendering, certificate paths, SNI and `realm_log_level` stay the
> same; realm stderr still goes to `journalctl -u pierwave-agent`. Empty apply,
> revocation, Drop and SIGTERM remove all worker configs and stop the children.
> Switch `realm_process_mode` to `legacy` (or back) without a restart: the
> Agent stops the old model's processes, clears per-rule configs, merges the
> current rules into `realm.toml` (or rebuilds per-rule workers), and only realm
> connections are rebuilt; native / nftables / tunnel, heartbeats and traffic
> reporting are unaffected, with no database or protocol change. Remaining: nft
> attribution for wildcard listen hosts is still approximate, and all other
> config fields still require an Agent restart.

## 协议 38：同主机双 Agent / Protocol 38: dual Agents on one host

协议 38 给 `AgentHello` 增加可选的 `instance_id`（持久化 UUID，
`<state_dir>/instance-id`，0600）与 `boot_id`（每次进程启动新随机 UUID）。
旧 Agent 缺字段仍可首连、也可在当前连接过期/断开后接管；但**默认不再能用
hostname-only 顶替仍然活跃的当前连接**（同 hostname 也会被 1008 拒绝，原因
`another agent instance is already connected with this token; legacy agent
takeover is disabled`）。需要紧急兼容旧行为时，在主控上显式设置
`PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1` 后重启（默认关闭；只认 `1`）：
恢复同 hostname 旧 Agent 顶替、不同 hostname 仍拒绝。**升级窗口风险**：先升
主控再升 Agent 时，同一主机若同时跑着旧版（无身份）和已升级 Agent，旧连接
仍活跃时新版可正常接管；反之旧版在活跃连接上重连/被重复启动会被拒绝，
应停止重复实例并升级 Agent。同 hostname 的不同身份新版 Agent 只有在旧连接
2s 内对 Ping 无活动时才允许接管，旧连接有活动时新连接被拒绝 1008。
`instance-id` 损坏/为空会备份为 `instance-id.corrupt-<unix_secs>[-N]`
后重建。`TrafficReport.boot_id` 的持久流量幂等语义保持不变。

发布顺序：**先 master → 再 proto 38 → 最后 agent**。先升级主控，使其能解析
旧 Agent 缺字段的 Hello 并识别新字段；随后发布协议 crate；最后升级 Agent
开始携带身份。旧 Agent 在“无当前连接 / 旧连接已过期”时仍兼容，但不再能顶替
活跃连接；回滚时先回滚 Agent（新字段是可选增量），再回滚 proto / master。

> **English.** Protocol 38 adds optional `AgentHello.instance_id` (a persistent
> UUID at `<state_dir>/instance-id`, mode 0600) and `AgentHello.boot_id` (a fresh
> random UUID per process start). Legacy Agents without these fields can still
> connect for the first time, or take over once the current connection is stale
> or gone, but by default can no longer replace an active current connection
> (even on the same hostname): the master closes the new connection with 1008
> and the reason `another agent instance is already connected with this token;
> legacy agent takeover is disabled`. Emergency compatibility requires setting
> `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1` on the master and restarting (off by
> default; only `1` counts), restoring same-hostname legacy takeover while a
> different hostname is still rejected. **Upgrade-window risk:** when the master
> is upgraded before Agents, a legacy (no-identity) Agent cannot replace an
> active connection; stop duplicate legacy instances and upgrade the Agent. A
> different identity on the same hostname may take over only if the old
> connection shows no activity after a Ping within 2s; otherwise the new
> connection is rejected with 1008. A corrupt/empty `instance-id` is backed up as
> `instance-id.corrupt-<unix_secs>[-N]` and regenerated.
> `TrafficReport.boot_id` keeps its persistent traffic-idempotency semantics.
> Roll out in the order **master → proto 38 → agent**: upgrade the master first so
> it accepts legacy Hellos without the fields and understands the new ones, then
> publish the protocol crate, then upgrade Agents. Legacy Agents stay compatible
> when there is no current connection or the old one is stale, but can no longer
> replace an active connection; roll back Agents first (the fields are optional
> additions), then proto / master.

## 可选：链路的跳间加密（P15.3）

只对 `engine = realm` 且 **≥2 组**的链生效；入口第一跳、最后一跳到目标仍是明文。

前置条件：

1. realm 必须是带 `transport` feature 的版本（`install.sh` 安装的官方默认资产满足；
   `realm-slim-*` **不带**，会静默忽略加密配置，禁止使用）：

   ```bash
   /usr/lib/pierwave/bin/realm --version
   # 期望形如：2.9.6 [brutal][batched-udp][proxy][balance][transport][multi-thread]
   /usr/lib/pierwave/bin/realm --version | grep -q '\[transport\]' && echo ok
   ```

2. 从第 2 组起，每组准备一张**公网 CA**证书（自签不可用，见 PLAN §2）：
   - 完整链 PEM（leaf + 中间证书），未加密私钥；
   - 必须有 DNS SAN；域名**不需要**解析到该服务器；
   - 同组多台服务器共用同一张证书，**私钥会下发到组内每一台**；
   - 证书到期需手动更换（没有 ACME），到期后链直接不可用，不会回退明文。

启用：先升级主控、再升级全部 Agent（等服务器列表里每台都上报支持 transport），然后
面板 → 转发链 → 引擎选 `realm`、至少两组、跳间加密选 `TLS` → 为每组选证书和域名 →
应用配置。改完先看 `apply` 的 warnings 与链状态。

验证（在入口服务器上，把地址/域名换成你的）：

```bash
# 1. 下一跳确实在做 TLS，且证书域名匹配
openssl s_client -connect 203.0.113.10:30002 -servername hop1.example.com -verify_return_error -brief

# 2. 加密端点不转发 UDP（应无输出）
ss -lun | grep 30002

# 3. 握手失败的原因：agent 会在状态跃迁时打一条 warn（目标/SNI/原因码）；
#    要看 realm 自己的逐连接日志，把 /etc/pierwave-agent/config.toml 里的 realm_log_level 调成 debug 后重启
journalctl -u pierwave-agent -f | grep -iE 'tls|handshake|cert'
```

### 面板上的握手失败：TLS 探针

Agent 每 30 秒对**带 `remote_transport` 的 realm 规则**做一次真实 TLS 握手：
TCP connect（3 秒预算）→ 用与 realm **同一个信任根**（编译进二进制的 Mozilla 根）校验
下一跳证书 → 成功后立即关闭。它不等真实用户流量，所以证书过期/域名配错在链路还没被
访问时就能在面板里看到。

链详情/转发列表的成员行会出现 `target_ok=false` 和 `target_error`：

| `target_error` | 面板含义 |
|---|---|
| `tcp_connect_failed` | 连不上下一跳（端口没开、防火墙、服务器离线） |
| `cert_expired` | 下一跳证书已过期 |
| `unknown_issuer` | 证书不受信任（自签，或只传了 leaf、中间证书不完整） |
| `name_mismatch` | 证书 SAN 与 `sni` 不匹配 |
| `handshake_failed` | 其它 TLS 握手错误（看 realm 原始日志） |
| `timeout` | 3 秒内没完成 TCP 连接或握手 |

这些是稳定短串，主控/前端负责翻译；面板不会显示 rustls 的原始 Debug。**与 realm 日志的
关系**：realm 把单连接握手失败记在 `debug` 级，默认不输出，只有真实流量撞上错误时才看得到；
探针是主动握手，不需要流量就能暴露原因。需要 realm 的原文（例如证书链细节）时，把
`realm_log_level` 调成 `debug` 后重启 Agent，再看 `journalctl -u pierwave-agent`。

探针**只观测，不影响转发**：失败不会摘除成员、不会改 realm 配置，realm 仍按
`balance` 轮询到坏成员；明文中继与只有 `listen_transport` 的规则不会被探测，因此未加密
链路没有额外流量（每个加密出口每 30 秒最多一次握手）。

> The Agent performs a real TLS handshake every 30 seconds for realm rules that have a
> `remote_transport` (3-second budget, the same compiled-in Mozilla roots realm uses, then close).
> The panel shows `target_ok=false` plus a stable `target_error` code (`tcp_connect_failed`,
> `cert_expired`, `unknown_issuer`, `name_mismatch`, `handshake_failed`, `timeout`) that the UI
> translates; raw rustls debug text is never exposed. realm logs per-connection handshake failures
> at `debug` (hidden by default), so raise `realm_log_level` to `debug` when you need the original
> error. The probe only observes: it never removes members or changes realm config, and plaintext or
> listen-only rules are not probed, so unencrypted links see no extra traffic.

网络边界：加密端点的监听端口仍是**开放中继**（单向 TLS 不验证客户端），必须用防火墙只放行
上一跳的出口 IP；入口第一跳端口只放行实际客户端网段。最后一跳→目标、客户端→入口不在本功能内。

**English summary.** Hop-to-hop encryption applies only to `realm` chains with at least two groups. It requires
a realm build with the `transport` feature (`realm --version` must contain `[transport]`; slim builds
silently ignore the option) and one publicly trusted certificate per hop group from the second group
on. The private key is deployed to every member of that group, and certificates must be renewed
manually. Encrypted endpoints disable UDP, and the listener is still an open relay because TLS is
one-way: firewall it to the previous hop only. The first hop and the final hop-to-target leg remain
plaintext.
