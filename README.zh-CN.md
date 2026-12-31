# PierWave

[English](README.md) | **简体中文**

用 Rust 写的 Xray 代理面板：主控（master）+ Agent + Web UI。Agent 反向连入主控，服务器不必开放管理端口，
配置以期望态下发并由 Agent 收敛，NAT 后的机器也能管。主控与 Agent 都是单二进制。

![概览：流量趋势、协议分布与头部服务器](docs/images/readme/zh/overview.png)

## 它解决什么

多机跑 Xray，麻烦的不是装 Xray，而是节点与用户怎么对应、流量怎么算、用完怎么断；PierWave 把这些收进一个控制面：

- **只有 Agent 连出来**：WebSocket 反向连接，不在每台服务器上开管理端口，也不怕 NAT。
- **下发期望态**：主控给完整配置，Agent 校验、备份、原子替换，失败回滚；没有逐条命令 RPC。
- **凭据是派生的**：每个「用户 × 节点」的 UUID 由 HMAC 派生，不存表；订阅与服务端配置同源。

## 功能

### 服务器与 Agent
- 建服务器时发一次性 token（只存哈希），安装命令只出现一次；丢失可重置令牌。
- Agent 反向 WebSocket 连入，心跳上报版本、负载、内存、磁盘、网卡与流量计数。
- 可绑定网卡、限定允许端口区间与额外端口、填写跳间内网地址。
- Agent 升级产物走 Ed25519 + SHA256 校验；新版本首次 Ack 后还要稳定运行一个窗口（`upgrade_confirm_stable_secs`，默认 60 秒；启用回滚看门狗时自动收窄到其超时之前）才确认升级，窗口内崩溃仍会回滚。升级历史额外返回派生 `phase`（`waiting_ack`、`stabilizing`、`succeeded`、`failed`、`cancelled`）。

### 节点
- 协议 × 传输 × 安全层：vless / vmess / trojan / shadowsocks，tcp / ws / grpc / httpupgrade / xhttp，none / tls / reality。表单与 API 共同约束 28 种组合：vless tcp（none/tls/reality）、其它传输（none/tls），vmess 五种传输（none/tls），trojan tcp（none/tls）、其它传输（tls），shadowsocks tcp+none。Xray 26 已移除的 http/h2/quic 与 mKCP 传输、以及 SOCKS/HTTP 入站协议不再提供。
- TLS 证书随期望态下发（私钥 0600），REALITY 公钥由私钥反推；节点可打标签、标地区、设带宽上限。
- NAT 部署可单独填对外端口：订阅与探测用 `public_port`，Agent 仍监听 `port`。

### 订阅
- 14 种客户端格式：clash / mihomo / stash / surge / egern / surfboard / loon / qx / singbox / uri / shadowrocket / v2ray，以及 singbox-full / surge-full。
- `?target=` 指定格式，否则按 UA 嗅探；响应带 `Subscription-Userinfo`，客户端直接显示流量与到期。
- 订阅模板把代理组变成声明式数据（select / url-test / fallback / load-balance，按标签、地区、协议筛选），规则模板可绑到用户或套餐。

### 用户与套餐
- 一个用户可挂多张套餐实例，各自额度、到期日、重置日；扣费按创建顺序瀑布分配。用户级额度仍是跨套餐的账户总闸。
- 方向（双向 / 仅上行 / 仅下行）× 节点倍率，换算口径只有一处实现。
- 额度用尽或到期会自动从服务器配置移除（断流），续费后对账恢复；过期实例可在概览批量续期，超额用户可批量停用。
- 自助商店：上架套餐带人民币价格；会员下单时可确认价格、取消待处理订单、使用兑换码。管理员取消已付款订单必须确认退款，记录退款备注与时间；不执行在线退款。见 [docs/STORE.md](docs/STORE.md)。
- 下单与兑换会冻结当时的条款：额度、限速、套餐名称、节点范围、转发/建链额度与白名单，以及规则/订阅模板绑定。之后修改模板不会静默改变已购实例；同模板续费继承最近有效实例的重置日。

### 转发与链
- 四种引擎：native（Agent 自建转发）、realm（受管子进程）、nftables（内核 DNAT）、tunnel（自研 TLS/Noise 帧中继）。
- 1–6 跳，每跳可单机或分组；六种选路：轮询、主备、最低延迟、IP 哈希、加权、最少连接。
- 入口与中间端口自动分配，链模板 + 用户自助建链；单跳转发同样做流量计量与日表对账。
- 链健康来自逐跳 TCP 探测：只有 native + TCP 链可测；realm / nftables / tunnel 显示「未知（不可测）」，不会误报失败。

### 可观测
- 概览汇总在线率、今日/本月流量、协议分布与趋势、Top 服务器与用户、链路健康。
- 公开探针页无需登录：24h/7d 可用率、负载/内存/磁盘、当前速率与累计流量，可整体关闭。
- 速率由心跳的网卡计数差分算出，可用率是 TCP 探测成功率的近似；告警覆盖 11 类事件（服务器离线、额度耗尽、链路降级、升级失败、备份失败、有新版本、登录失败、新 IP 登录、订阅新客户端、CPU 持续高、连接数突增），走 Telegram / https Webhook，带可配置冷却（默认 600 秒）；CPU/连接异常检测使用独立的 30 分钟冷却。Webhook 只接受 `https://`。
- 升级说明：旧的 `http://` Webhook 会保留但标记无效（不投递告警），改成 https 后恢复；链可用率告警带连续成功恢复迟滞；管理端可在用户菜单重置账户累计用量。见 [docs/ROUND-16.md](docs/ROUND-16.md)。

### 运维
- 备份是 SQLite 单文件快照（VACUUM INTO + gzip），默认用 AES-256-GCM 的 `PWSB` 信封加密（`backup_encrypt=true`），可定时上传 WebDAV，并按保留份数清理自己的文件。原 `secret.key` / `PIERWAVE_SECRET_KEY` 必须单独保管：换机恢复加密备份时缺了它无法解密。见 [docs/BACKUP_ENCRYPTION.md](docs/BACKUP_ENCRYPTION.md)。
- 恢复是显式动作：已有待恢复文件时必须带 `?overwrite=true` 才能覆盖，恢复前校验待恢复文件的摘要与可用磁盘空间，并支持 WAL 模式的裸 `.db` 备份。
- `/api/v1/ready` 是就绪探针（只读数据库探测，并校验已保存的 HMAC 密钥能否用当前主密钥解密；未就绪返回 503），`/api/v1/health` 仍只表示进程存活；Docker 健康检查、systemd 安装/升级与状态检查均探测 `/ready`。
- 版本更新检测覆盖主控与 Agent 版本分布，审计日志记录管理动作；另有只读 MCP stdio 服务与管理员 Telegram Bot（`/status`、`/servers`、`/user`、`/chain`）。

## 架构

```
        浏览器 / 订阅客户端
               │ HTTPS
       ┌───────▼─────────────────────────────┐
       │ pierwave-master                     │
       │ axum API · SPA · 订阅渲染 · 调度器   │
       └───────┬─────────────────────▲───────┘
               │ 期望态 + 文件        │ 心跳 / 流量 / 探测
               │ （Agent 反向 WS）    │
       ┌───────▼────────┐    ┌────────┴────────┐
       │ pierwave-agent │    │ pierwave-agent  │
       └───────┬────────┘    └────────┬────────┘
               │ 本地 stats API        │
           xray-core               xray-core
```

主控只生成 DesiredState：节点配置、证书文件、转发与隧道。Agent 先跑 `xray -test`，
按目标权限落盘证书，再原子替换配置，失败保留旧配置；心跳只上报事实，Agent 侧唯一的动作是「收敛到期望态」。

### Crate 划分

| Crate | 职责 |
|---|---|
| `pierwave-proto` | 主控↔Agent 线协议、跨端 DTO |
| `pierwave-common` | 主控与 Agent 共用的底层工具：私有文件权限、发布验签/校验和、可翻译错误 |
| `pierwave-domain` | 数据模型、SQL 与业务规则；re-export `pierwave-common` |
| `pierwave-master` | axum API、鉴权、SPA 静态资源 |
| `pierwave-agent` | 收敛器、进程监督、上报；只依赖 `common` + `proto`，**不依赖** `domain`；自 0.19.x 起在 [pierwave-agent](https://github.com/jacob-bytes/pierwave-agent) 按独立 `v*` 版本线发布 |
| `pierwave-mcp` | 只读 MCP stdio 服务 |

Agent 不依赖 `pierwave-domain`：它只共享 `pierwave-common`，因此不带主控的 SQL/tokio 依赖。
自 0.19.x 起它在独立仓库按自己的 `v*` 版本线发布；主仓保留 `crates/agent` 源码用于 e2e 与验证，
不再随主控发布。

## 界面

| 公开探针 | 服务器 |
|---|---|
| ![公开探针页：公开节点、可用率与实时速率](docs/images/readme/zh/status.png) | ![服务器列表：Agent、Xray 状态、负载与心跳](docs/images/readme/zh/servers.png) |

| 节点详情 | 设置 |
|---|---|
| ![节点详情：可用率、运行环境与费用](docs/images/readme/zh/status-detail.png) | ![设置：对外地址、Agent 升级与公开状态页](docs/images/readme/zh/settings.png) |

| 转发链 | 订阅模板 |
|---|---|
| ![转发链：引擎、状态与可用率](docs/images/readme/zh/chains.png) | ![订阅模板：代理组、使用情况与更新时间](docs/images/readme/zh/subscription-templates.png) |

用户端只返回当前登录用户的数据：额度、用量、订阅链接、自助转发、套餐与登录设备。

| 用户端 | 登录页 |
|---|---|
| ![用户端：额度、用量、资源与登录设备](docs/images/readme/zh/me.png) | ![登录页](docs/images/readme/zh/login.png) |

## 快速开始

对外暴露面板前，先对照[部署前置条件（网络与主机）](docs/DEPLOY.md#prerequisites)：
HTTPS 反向代理、回环 8787、Agent 出站 `wss://` 443、节点/转发端口、统计 API
`127.0.0.1:10085`、`nft`/realm/tunnel 能力，以及可关闭的外部检查。

### Docker
```bash
git clone https://github.com/jacob-bytes/pierwave.git && cd pierwave
cp .env.example .env      # 填 PIERWAVE_ADMIN_PASSWORD
docker compose up -d
```

面板**只发布到回环地址**（`http://127.0.0.1:8787`）；公网访问请在前面加 nginx / Caddy 并启用
HTTPS，反代与 `X-Forwarded-*` 要求见 [docs/DEPLOY.md](docs/DEPLOY.md)。
用户名为 `admin`；密码来自 `.env` 里的 `PIERWAVE_ADMIN_PASSWORD`（为空时 compose 拒绝启动）。
若绕过 compose 直接 `docker run` 且没有设置密码变量，主控首次建库时会把随机密码写入
`/data/initial-admin-password`（0600），日志只输出该路径（仅当数据库在内存中或该文件写入失败、
且 stderr 是交互终端时才打印到终端；非交互运行不会输出明文）。修改密码后请删除该文件。
镜像在 `docker build` 阶段构建前端，运行期以非 root（uid/gid 1000）只写 `/data`；
compose 会先用一次性 `prepare-data` 容器把 `./data` 的属主改成运行用户。
数据库、`secret.key` 与 Agent 发布缓存都在 `./data`（bind mount），重建容器不丢数据。
宿主机用户不是 1000 时，给 compose 传 `PIERWAVE_UID=$(id -u) PIERWAVE_GID=$(id -g)` 即可。
Agent 不要放进容器：它要守护宿主机的 xray 进程与 systemd 服务。

### systemd
```bash
git clone https://github.com/jacob-bytes/pierwave.git && cd pierwave
sudo bash scripts/install.sh install
sudo scripts/install.sh status
```

脚本会校验发布产物（Ed25519 签名 + SHA256），把已签名的 Agent 分发目录装到
`/opt/pierwave/agent-dist`，写 systemd unit、生成管理员密码并打印一次，启动后检查 API 健康
端点与 `/` 的面板 HTML。安装器默认只监听**回环**（`127.0.0.1:8787`），并把
`PIERWAVE_AGENT_CACHE=/var/lib/pierwave/agent-cache` 写进配置（位于 unit 可写的数据目录内），
因此面板不会以明文 HTTP 暴露给其他主机，Agent 发布缓存在 `ProtectSystem=strict` 下也能写入。
请在前面配置 HTTPS 反向代理，并在纳管 Agent 前配置 `agent_base_url`（设置页）或透传
`X-Forwarded-Proto: https`；Agent 安装命令必须是 `https://`。需要监听其他网卡时显式传
`--bind <地址>`（不带端口的 IPv4/IPv6，例如 `10.0.0.5` 或 `::1`；IPv6 在 `PIERWAVE_ADDR`
里写成方括号形式）；任何非回环绑定都会打印醒目安全警告。`upgrade` / `status` 按实际绑定
地址推导健康探测地址（`0.0.0.0`/`::` 探测回环，具体 IP 探测自身），优先探测 `/api/v1/ready`，
仅当 `/ready` 返回 404（旧主控）时回退 `/api/v1/health`。登录用户名 `admin`：密码来自
`/etc/pierwave/pierwave.env`（`PIERWAVE_ADMIN_PASSWORD`）；新库会生成随机密码打印一次
（若主控在未设置该变量时自行初始化新库，则写入 `<数据目录>/initial-admin-password`（0600），
日志只输出路径；仅在本机交互终端且文件写不了时才回退打印到终端）。修改密码后请删除该文件。
`>=0.20.5` 的发布把面板前端内嵌在主控二进制中（旧版本发布会装到
`/opt/pierwave/web/dist`；外部前端覆盖请用 `PIERWAVE_WEB_DIR`）。后续：

```bash
sudo scripts/install.sh upgrade
sudo scripts/install.sh uninstall --purge   # 连数据一起删，谨慎
```

`upgrade` 在启动新版本前把数据库一致性快照保存到 `/opt/pierwave/backups/upgrade-<时间戳>/`，默认
保留最近 5 个（`PIERWAVE_UPGRADE_BACKUP_KEEP`；非数字、0、负数告警并回落 5）。快照失败则直接
拒绝升级，现有安装与数据库保持不变。安装器先检查目标二进制的 schema 兼容性（已签名的
`schema-compat` 资产，或目标二进制的 `--schema-compat` 探测）：

- **兼容升级失败（默认）**：先停服，回滚二进制、前端、Agent 分发与 unit，**保留数据库**
  （包括快照之后的写入），重启并确认旧版本健康。升级前快照保留作灾难恢复，**不会自动恢复**；
  只有显式 `--restore-db` 才会先把迁移后的数据库另存为 `<快照>/migrated.db`、再恢复升级前快照
  （含 WAL/SHM），并提示快照之后的写入会丢失。保留数据库的默认路径不会生成 `migrated.db`。
- **破坏性升级（`breaking` 或无法判断）**：必须加 `--maintenance`，否则在改动前拒绝。维护模式
  先停服再做停写快照。破坏性升级失败时，服务保持**停止**并 `systemctl disable` unit（避免重启
  自动用旧二进制启动在迁移后的新库上），迁移后的数据库另存为 `<快照>/migrated.db`，快照不自动
  恢复，输出提示用 `install.sh upgrade --restore-db`（或之后的 `install --restore-db`）。只有
  `--restore-db` 才恢复升级前快照、重新启用 unit 并启动旧版本。兼容升级也可以加 `--maintenance`
  （先停服再快照），失败时不会禁用 unit。

已有安装上重新 `install` 也会先把数据库与现有配置快照到
`/opt/pierwave/backups/install-<时间戳>/`，并遵循同一套兼容性/回滚规则；`install-*` 快照不参与
自动清理（需手动删除或 `uninstall --purge`），全新安装不创建快照。完整语义与恢复命令见
[docs/DEPLOY.md](docs/DEPLOY.md) 与 [docs/RELEASE.md](docs/RELEASE.md)。

每台运行 Agent 的主机都需要 Xray-core（PATH 中的 `xray` 与运行中的 `xray` 服务）；
不需要 `geoip.dat` / `geosite.dat`。`sudo scripts/install.sh install --with-xray` 会在主控同机
安装官方二进制（按官方 `.dgst` 的 SHA2-256 校验），但不会创建 xray 服务或配置。主控安装时若
Agent 分发下载失败，会明确警告面板纳管将返回 502；镜像与 `PIERWAVE_AGENT_VERSION` 见
[docs/DEPLOY.md](docs/DEPLOY.md)。

文件位置：二进制 `/usr/local/bin/pierwave-master`、配置 `/etc/pierwave/pierwave.env`（0600）、数据 `/var/lib/pierwave`、unit `pierwave-master.service`。

### 安装 Agent
在面板「服务器 → 添加」复制一次性命令，到目标主机执行：

```bash
(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL "https://<主控地址>/api/agent/install.sh?token=<token>" -o "$TMP" && sudo bash "$TMP")
```

命令用 `mktemp` 把脚本下载到 0600 临时文件，退出、Ctrl-C 或断线（HUP）时删除。下载失败会以非 0
退出，不会执行空脚本；带 token 的脚本也不会留在可预测路径上。URL 用双引号包住，整条命令在
bash / zsh 里都能直接粘贴执行（zsh 不会展开引号里的 `?`）。

脚本按架构下载 Agent、写 `/etc/pierwave-agent/config.toml`（0600）、装 systemd 并启动。
生成脚本同样支持 `install` / `upgrade` / `uninstall`；升级与卸载读取本机配置里的
`token` 与 `master_url`，面板常驻命令不再内嵌明文 token。
预编译的 Linux 二进制（musl，x86_64 / aarch64）在
[pierwave-agent](https://github.com/jacob-bytes/pierwave-agent/releases) 仓库发布，主控的
安装/升级中转默认也从那里回源；把 `pierwave-agent-<target>` 放进 `PIERWAVE_AGENT_DIST`
指向的目录即可离线安装。

端口、数据库、前端目录等环境变量与反代要求见 [docs/DEPLOY.md](docs/DEPLOY.md)。

## 安全说明

服务器 token 只存哈希；每个「用户 × 节点」凭据由 HMAC 派生；链路证书或能力不满足时整链拒绝下发
（fail closed），绝不回落到明文。

## 文档

- [部署与运维](docs/DEPLOY.md)
- [备份与秘密加密](docs/BACKUP_ENCRYPTION.md)
- [施工计划](docs/PLAN.md)
- [流量计量](docs/METERING.md)
- [订阅与客户端格式](docs/SUBSCRIBE.md)
- [自助商店](docs/STORE.md)
- [转发链模板与用户自助](docs/CHAIN-TEMPLATES.md)
- [实时速率与可用率](docs/TELEMETRY.md)
- [错误码](docs/ERRORS.md)
- [只读 MCP](docs/MCP.md)

## 开发

```bash
make check    # fmt + clippy(-D warnings) + test + web build + web test
make e2e      # 起真实 master + agent，验证下发、计量、订阅闭环
make size     # 查看各部分构建缓存占用
make clean    # 删除 target/ 与 web/dist，保留离线依赖缓存
```

`target/` 会随每次构建和每个交叉编译目标增长；工作区涨到几十 GB 时，先用
`make size` 看是哪里，再用 `make clean` 回收。**保留 `.cargo-home/`**——它是
离线依赖缓存，在受限网络下重建代价很高。

工程约定见 [AGENTS.md](AGENTS.md)；用户自助转发见 [docs/USER-FORWARDS.md](docs/USER-FORWARDS.md)。

## 许可证与贡献

[AGPL-3.0](LICENSE)。可以自建、修改、再分发；如果把修改版作为网络服务对外提供，需按 AGPL-3.0 公开修改。商业授权请联系维护者。
提交前请读 [CONTRIBUTING.md](CONTRIBUTING.md)：提交 PR 即表示同意以 AGPL-3.0 授权，并授予维护者再许可权。
