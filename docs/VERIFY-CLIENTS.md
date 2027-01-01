# 真实 mihomo / sing-box 客户端验证 / Real mihomo & sing-box client verification

- 入口 / Entry: `./scripts/verify-xray.sh --clients`
- 辅助程序 / Helper: `crates/master/src/verify_xray.rs` (`pierwave-master verify-xray client-case`)
  ；`crates/domain/examples/verify_xray_matrix.rs` 是同一实现的旧 example 入口
- 实测日期 / Date: 2026-12-17，macOS arm64（Darwin/arm64）
- 实测范围 / Scope: 28 个受支持 `protocol × transport × security` 组合 × mihomo、sing-box 两个真实客户端

## 中文

### 本次结果

`./scripts/verify-xray.sh --clients` **退出码 0**：原样订阅（不是候选修复夹具）在两个真实客户端上
`FAIL=0`。剩余 9 个 SKIP 全部是客户端能力不支持，且订阅导出器已经不再写出这些节点
（`clients.json` 对应 `exported=false`）。

| 客户端 | PASS | SKIP | FAIL |
|---|---:|---:|---:|
| mihomo | 24 | 4 | 0 |
| sing-box | 23 | 5 | 0 |
| 合计 | 47 | 9 | 0 |

`PASS` 的判定没有放宽：客户端 `-t` / `check` 通过，真实进程启动并监听 mixed 端口，再经
SOCKS 访问本机 HTTP 目标，要求 HTTP 200 且响应体逐字节等于预置回显（本次 29 字节）。

### 本次实测版本

| 组件 | 产物 | 版本 |
|---|---|---|
| Xray | 脚本从 GitHub latest 自动下载 `Xray-macos-arm64-v8a.zip` | `Xray 26.11.9 (Xray, Penetrates Everything.) 676eaf6 (go1.27.3 darwin/arm64)` |
| mihomo | 脚本从 `MetaCubeX/mihomo` latest 自动下载 `mihomo-darwin-arm64-v1.19.35.gz` | `Mihomo Meta v1.19.35 darwin arm64 with go1.26.12 Sat Dec 12 09:38:19 UTC 2026` |
| sing-box | 脚本从 `SagerNet/sing-box` latest 自动下载 `sing-box-1.14.9-darwin-arm64.tar.gz` | `sing-box version 1.14.9` |
| GeoIP | `MetaCubeX/meta-rules-dat` latest 的 `geoip.metadb`，curl 预置到临时 `-d` 目录 | 同一天 |

三个二进制都下载到 `mktemp` 工作目录并由 trap 退出时删除，本次没有使用系统里可能存在的旧版本。

### 命令

```bash
# 本机 GitHub 访问需要代理；脚本里的 curl 会读取这些环境变量
export HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 ALL_PROXY=http://127.0.0.1:7890

# 全自动：Xray / mihomo / sing-box 均使用 latest release
./scripts/verify-xray.sh --clients

# 固定已有二进制（可选）
./scripts/verify-xray.sh --clients \
  --xray-bin /path/to/xray --mihomo-bin /path/to/mihomo --singbox-bin /path/to/sing-box

# 无源码树（Linux）：bootstrap 下载 verify-xray.sh + pierwave-master，不需要 cargo
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" \
  | bash -s -- --clients
```

可选环境变量：`VERIFY_CLIENTS_GEOIP_MMDB=/path/to/geoip.metadb`（离线/慢网时跳过 mihomo GeoIP 下载）；
`VERIFY_XRAY_REALITY_DEST` / `VERIFY_XRAY_REALITY_SNI` 沿用原脚本的 REALITY 目标配置。
`--clients` 与 `--matrix` / `--test-only` 互斥；`--mihomo-bin` / `--singbox-bin` 只能与 `--clients` 同用；
原有基础模式、`--matrix`、`--test-only`、`--xray-bin` 用法保持不变。
`--clients` 依赖 `python3`；Xray、mihomo、sing-box 不在 PATH 时自动下载 latest release
（也可用 `--xray-bin` / `--mihomo-bin` / `--singbox-bin`），mihomo 的 GeoIP 数据库自动下载
（可用 `VERIFY_CLIENTS_GEOIP_MMDB`）。bootstrap 需要最新 release 的 `pierwave-master`
包含 `verify-xray` 子命令（见 [VERIFY-XRAY.md](VERIFY-XRAY.md)）；无源码树不需要 cargo / Rust。

### 每个用例做什么

1. helper `client-case`：用真实 `xray::build_config_checked_with_certs` 生成 Xray 服务端配置；
   用真实订阅视图 `SubNode::from_node` 和 `subscribe::find_exporter` 的 **`mihomo`** /
   **`singbox-full`** 导出器写出真实订阅（`clients.json` 记录每个导出器是否真的写出了节点）。
   另写一份客户端可运行副本，只替换本地 mixed 入站端口：
   `mihomo` 的 `mixed-port: 7890`、`singbox-full` 的 `inbounds[0].listen_port`。
2. 对 `server.json` 跑 `xray run -test`，起真实 Xray 服务端（节点 + API 端口随机、仅 127.0.0.1）。
3. mihomo：`mihomo -d <temp> -t -f client-mihomo.yaml` 校验；启动后等 mixed 端口；
   经 `curl --socks5-hostname` 访问本机 `http://127.0.0.1:<target>/echo.txt`。
4. sing-box：`sing-box check -c client-singbox-full.json`；`sing-box run` 启动后等 mixed 端口，
   同样经 SOCKS 访问本机回显目标。
5. 每个用例结束都 kill 服务端/客户端/HTTP 目标；随机端口互不冲突；整个 `WORK` 目录
   （配置、日志、二进制、GeoIP）退出时删除。
6. **SKIP 判定**：`clients.json.exported == false`（订阅导出器按客户端能力跳过该节点），或
   REALITY 探测目标不可直连（本次未触发）。SKIP 行写明原因，绝不计入 PASS。

脚本仍保留「候选修复夹具」诊断列，但本次没有失败用例，诊断结果与严格结果相同（全是 PASS 或 SKIP），
没有用于判定产品通过。

### 组合表（真实订阅输出，原样）

| protocol | transport | security | mihomo | sing-box |
|---|---|---|---|---|
| vless | tcp | none | PASS | PASS |
| vless | tcp | tls | PASS | PASS |
| vless | tcp | reality | PASS | PASS |
| vless | ws | none | PASS | PASS |
| vless | ws | tls | PASS | PASS |
| vless | grpc | none | PASS | PASS |
| vless | grpc | tls | PASS | PASS |
| vless | httpupgrade | none | PASS | PASS |
| vless | httpupgrade | tls | PASS | PASS |
| vless | xhttp | none | PASS | SKIP |
| vless | xhttp | tls | PASS | SKIP |
| vmess | tcp | none | PASS | PASS |
| vmess | tcp | tls | PASS | PASS |
| vmess | ws | none | PASS | PASS |
| vmess | ws | tls | PASS | PASS |
| vmess | grpc | none | PASS | PASS |
| vmess | grpc | tls | PASS | PASS |
| vmess | httpupgrade | none | PASS | PASS |
| vmess | httpupgrade | tls | PASS | PASS |
| vmess | xhttp | none | SKIP | SKIP |
| vmess | xhttp | tls | SKIP | SKIP |
| trojan | tcp | none | SKIP | PASS |
| trojan | tcp | tls | PASS | PASS |
| trojan | ws | tls | PASS | PASS |
| trojan | grpc | tls | PASS | PASS |
| trojan | httpupgrade | tls | PASS | PASS |
| trojan | xhttp | tls | SKIP | SKIP |
| shadowsocks | tcp | none | PASS | PASS |

### SKIP 原因（9 个）

| 组合 | 客户端 | 原因 |
|---|---|---|
| vless xhttp none/tls，vmess xhttp none/tls，trojan xhttp tls | sing-box | `singbox_outbound` 不支持 xhttp 传输层，`singbox` / `singbox-full` 导出时跳过该节点（`exported=false`）。`singbox-full` 此时只剩兜底 `selector→direct`，直接 curl 会走直连得到 200，所以脚本必须按 `exported` 判 SKIP，不能算 PASS。 |
| vmess xhttp none/tls，trojan xhttp tls | mihomo | mihomo 的 xhttp 只实现于 VLESS 出站；`clash` / `mihomo` / `stash` 导出器按客户端能力跳过该节点（`exported=false`），不再写出必然失败的节点。 |
| trojan tcp none | mihomo | mihomo 的 Trojan 出站固定走 TLS，没有明文模式；导出器跳过该节点（`exported=false`）。sing-box 支持明文 trojan，因此该组合在 sing-box 是 PASS。 |

REALITY 目标探测（`openssl s_client -tls1_3 -alpn h2` / curl 回退）失败时，所有 `security=reality`
组合会在两个客户端上都记 SKIP 并写明目标不可直连。该次实测时目标 `www.microsoft.com:443`
可直连，未触发；当前脚本的默认候选已改为 `www.apple.com:443` → `www.example.com:443`
并逐项预检（见 [VERIFY-XRAY.md](VERIFY-XRAY.md)），实际结果仍取决于当前网络。

### 已修复的导出缺陷（领域层，本次全部落地）

| # | 位置 / 影响 | 修复后的输出形状 | 真实客户端证据 |
|---|---|---|---|
| 1 | `singbox-full` 写入了已移除的 `route.rules[].geoip` | 完整配置不写 legacy `geoip` 字段：默认 `GEOIP,CN,DIRECT` 改写成 `route.rules[].rule_set` 的 `geoip-cn` 引用 + 远程 `route.rule_set`（sing-geoip `.srs`），`MATCH,PROXY` 仍进入 `route.final`；后续 W0-A-01 修复后 `?target=singbox` 片段同样输出 `rule_set`（不再写 legacy `geoip` / `block`，且不插 `resolve`） | 跳过版本已通过真实客户端验证；改为 `rule_set` 后的输出由单测覆盖，真实客户端矩阵未复跑 |
| 2 | `singbox-full` 缺 `route.default_domain_resolver` | 写入 `"default_domain_resolver": "dns-local"` | 全部已导出 sing-box 组合 `sing-box check` + 实跑 PASS |
| 3 | `dns-local` 的 `detour: "direct"` 指向空 direct 出站 | `dns-local` 不写 `detour`；`dns-remote` 保留 `detour: selector` | 全部已导出 sing-box 组合 PASS，不再报 `detour to an empty direct outbound makes no sense` |
| 4 | sing-box Shadowsocks outbound `type: "ss"` | 写 `"type": "shadowsocks"`（`singbox` 与 `singbox-full` 共用） | `shadowsocks tcp none` 在 sing-box PASS |
| 5 | sing-box vmess + TLS 的 `security: "auto"` 被 Xray 拒绝 | TLS 开启时写 `"security": "aes-128-gcm"`，非 TLS 保持 `"auto"` | vmess 的 tcp/ws/grpc/httpupgrade × none/tls 都 PASS |
| 6 | mihomo REALITY 缺 ML-KEM key share 开关 | `reality-opts.support-x25519mlkem768: true`（`clash` / `mihomo` / `stash` 共用） | `vless tcp reality` 两客户端 PASS |
| 7 | mihomo VLESS xhttp 丢 path | `network: xhttp` + `xhttp-opts.path`，有 host 时再写 `xhttp-opts.host` | vless xhttp none/tls 在 mihomo PASS |
| 8 | mihomo HTTPUpgrade 编码不被识别 | `network: ws` + `ws-opts.path` + `ws-opts.v2ray-http-upgrade: true`（host 在 `ws-opts.headers.Host`） | vless/vmess/trojan 的 httpupgrade 共 5 个组合在 mihomo PASS |
| 9 | mihomo 仍导出 vmess/trojan xhttp、trojan tcp none | `clash` / `mihomo` / `stash` 导出按客户端能力跳过这些节点并记 warn；模板组里对被跳过节点的引用同步剪掉，被剪空的自动组移除，不留悬空组引用。`singbox` / `singbox-full` 本来就会跳过 xhttp | 对应 4 个 mihomo SKIP 都来自 `exported=false`，其余 24 个 mihomo PASS |

兼容性 / 网络依赖：

- sing-box 完整配置 **不改变**其它导出格式；`singbox` 片段已同步到 sing-box 1.12+
  规则格式（`GEOIP` → 远程 `rule_set`、`REJECT` → `action: reject`，不再输出 legacy
  `geoip` / `block`），但片段没有 DNS / 入站 / `default_domain_resolver`，不能插
  `action: resolve`，因此仍推荐 `singbox-full`。两种目标在模板含 `GEOIP` 时都会写入
  远程 `rule_set`（官方 sing-geoip `.srs`），客户端运行时需要下载一次；没有 GEOIP 规则时
  仍离线可启动。规则模板保存校验会拒绝 `GEOSITE` / `DST-PORT`
  等并非所有客户端都能表达的写法（400，带规则序号与目标列表）。
- mihomo 新字段（`support-x25519mlkem768`、`xhttp-opts`、ws HTTPUpgrade 编码）由 `clash_proxy` /
  `clash_transport` 共用，因此 `clash` / `stash` 也同步得到；mihomo 1.19.35 实测接受。旧版通用
  Clash / Stash 核心对未知字段可能忽略，或需要更新到支持这些字段的版本。
- 验证前置依赖不变：mihomo 的 `GEOIP,CN,DIRECT` 规则仍需要 `geoip.metadb`，脚本用 curl（可走代理）
  预置到临时 `-d` 目录；可用 `VERIFY_CLIENTS_GEOIP_MMDB` 指定本地文件。REALITY 需要可直连的
  TLS1.3 + HTTP/2 目标，否则该组组合记 SKIP。

### 单测与回归

新增/更新的订阅单测覆盖真实客户端配置形状：

- mihomo / clash / stash 的 REALITY `support-x25519mlkem768`、xhttp `xhttp-opts.path` /
  `host`、HTTPUpgrade 的 ws+`v2ray-http-upgrade` 编码；
- 客户端能力跳过与模板组剪枝（vmess/trojan xhttp、trojan none 不出现，组内无悬空引用）；
- sing-box outbound `shadowsocks` 类型、vmess+TLS `aes-128-gcm`（非 TLS 仍 `auto`）；
- `singbox-full` 无 legacy `geoip`、`default_domain_resolver: dns-local`、`dns-local` 无
  `detour`、无 legacy `block` 出站、默认规则被跳过后的空 `rules` 仍可运行；
- 更新 golden 输出（`subscribe_golden_public_port_null.txt`）与 helper example 的导出预期
  （mihomo 4 个、sing-box 5 个 SKIP）。

复跑命令：

```bash
make check

bash -n scripts/verify-xray.sh
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-domain --lib subscribe::
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-domain --example verify_xray_matrix

# 原有入口保持可用
./scripts/verify-xray.sh --matrix [--xray-bin PATH]
./scripts/verify-xray.sh --test-only cfg.json
./scripts/verify-xray.sh                       # 基础 VLESS+TCP+REALITY+Stats
```

### 测试专用适配（不改生成器与订阅字段的语义）

- helper 用真实 `xray::build_config_checked_with_certs` 生成服务端配置；只把节点 inbound 的 `listen`
  改成 `127.0.0.1`、把固定 API 端口改成随机空闲端口；`--allow-local-target` 移除生成器内置私网拦截规则，
  并给 direct freedom 出站加 `finalRules: [{"action":"allow"}]`（沿用既有 matrix 的做法，否则本机回环目标
  会被 Xray 26 的 freedom 出站拦掉）。
- 客户端副本只换本地 mixed 端口（见上）。其余字段逐字来自真实订阅渲染器的输出；
  `subscription.mihomo` / `subscription.singbox-full` 是未经修改的原始订阅文本。
- TLS：`xray tls cert --domain=localhost` 生成自签证书。helper 的节点片段设 `allowInsecure: true`，
  所以真实订阅里 mihomo 有 `skip-cert-verify: true`、sing-box 有 `tls.insecure: true`；这是测试证书适配，
  Xray 自身的 matrix 客户端仍用证书 SHA-256 pin。REALITY 由 `xray x25519` 真实生成 keypair，
  公钥通过领域层 `reality::public_key_from_private` 反推。
- 本机 HTTP 目标是 python3 的 `http.server`，回显体是随机生成的 `pierwave-xray-clients-ok-<N>`；
  只验证经客户端的 HTTP 200 + 逐字节回显，不做 UDP、DNS 域名解析或公网 204。

### 剩余与范围

- 本次只测 macOS arm64、Xray 26.11.9、mihomo 1.19.35、sing-box 1.14.9、TCP/HTTP 目标（回环）。
  未覆盖 UDP、真实公网域名解析/204、其它架构，也未单独实跑 `singbox` 片段与 `clash` 导出器。
- REALITY 需要外网直连 TLS1.3 + HTTP/2 的 dest；脚本已有探测与 SKIP 路径，本次未触发。

## English

### Result

`./scripts/verify-xray.sh --clients` **exits 0**: the shipped subscriptions (not candidate-fix fixtures)
produce `FAIL=0` against both real clients. All 9 remaining SKIPs are client capability gaps, and the
subscription exporters no longer emit those nodes (`clients.json` reports `exported=false`).

| Client | PASS | SKIP | FAIL |
|---|---:|---:|---:|
| mihomo | 24 | 4 | 0 |
| sing-box | 23 | 5 | 0 |
| total | 47 | 9 | 0 |

The `PASS` criterion is unchanged: the client passes `-t` / `check`, starts a real process listening on
the mixed port, then a SOCKS request to the local HTTP target must return HTTP 200 with a byte-exact
echo (29 bytes in this run).

### Versions in this run

| Component | Artifact | Version |
|---|---|---|
| Xray | script auto-downloaded `Xray-macos-arm64-v8a.zip` from GitHub latest | `Xray 26.11.9 (Xray, Penetrates Everything.) 676eaf6 (go1.27.3 darwin/arm64)` |
| mihomo | script auto-downloaded `mihomo-darwin-arm64-v1.19.35.gz` from `MetaCubeX/mihomo` latest | `Mihomo Meta v1.19.35 darwin arm64 with go1.26.12 Sat Dec 12 09:38:19 UTC 2026` |
| sing-box | script auto-downloaded `sing-box-1.14.9-darwin-arm64.tar.gz` from `SagerNet/sing-box` latest | `sing-box version 1.14.9` |
| GeoIP | latest `geoip.metadb` from `MetaCubeX/meta-rules-dat`, pre-seeded into a temporary `-d` dir via curl | fetched the same day |

All three binaries were downloaded into the `mktemp` workspace and removed by the trap on exit; the run
did not use an older client that might already be installed on the machine.

### Commands

```bash
# GitHub needs a proxy on this host; curl in the script reads these variables
export HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 ALL_PROXY=http://127.0.0.1:7890

# fully automatic: Xray / mihomo / sing-box all from the latest release
./scripts/verify-xray.sh --clients

# optionally pin existing binaries
./scripts/verify-xray.sh --clients \
  --xray-bin /path/to/xray --mihomo-bin /path/to/mihomo --singbox-bin /path/to/sing-box

# no source tree (Linux): bootstrap downloads verify-xray.sh + pierwave-master, no cargo needed
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" \
  | bash -s -- --clients
```

Environment: `VERIFY_CLIENTS_GEOIP_MMDB=/path/to/geoip.metadb` (skip the mihomo GeoIP fetch),
`VERIFY_XRAY_REALITY_DEST` / `VERIFY_XRAY_REALITY_SNI` as before. `--clients` is mutually exclusive with
`--matrix` / `--test-only`; `--mihomo-bin` / `--singbox-bin` require `--clients`. The old base mode,
`--matrix`, `--test-only`, and `--xray-bin` keep their existing meanings.
`--clients` needs `python3`; Xray, mihomo and sing-box are downloaded from latest release when
not on PATH (or pin them with `--xray-bin` / `--mihomo-bin` / `--singbox-bin`), and mihomo's
GeoIP database is downloaded automatically (or set `VERIFY_CLIENTS_GEOIP_MMDB`). Bootstrap needs
the latest release's `pierwave-master` to include the `verify-xray` subcommand (see
[VERIFY-XRAY.md](VERIFY-XRAY.md)); no cargo / Rust is needed without a source tree.

### Per-case flow

1. helper `client-case`: real `xray::build_config_checked_with_certs` generates the server config; the real
   subscription view (`SubNode::from_node`) renders the **`mihomo`** and **`singbox-full`** exporters via
   `subscribe::find_exporter`. `clients.json` records whether each exporter actually emitted the node.
   The runnable client copy changes only the local mixed port (`mixed-port: 7890` for mihomo,
   `inbounds[0].listen_port` for singbox-full).
2. `xray run -test server.json`; start the real Xray server (node + API on random 127.0.0.1 ports).
3. mihomo: `mihomo -d <temp> -t -f client-mihomo.yaml`; start it, wait for the mixed port, then use
   `curl --socks5-hostname` against the local `http://127.0.0.1:<target>/echo.txt`.
4. sing-box: `sing-box check -c client-singbox-full.json`; `sing-box run`; wait for the mixed port; same
   SOCKS request.
5. Each case kills its client/server/HTTP target; all ports are random; the whole `WORK` directory is
   deleted on exit.
6. **SKIP rules**: `clients.json.exported == false` (the exporter skipped the node for client capability
   reasons), or an unreachable REALITY dest probe (not triggered in this run). Every SKIP states its
   reason and never counts as PASS.

The candidate-fix diagnostic columns remain in the script, but this run had no failures; their results
equal the strict results (PASS or SKIP) and were not used to declare a product pass.

### Combination table (shipped subscriptions, unmodified output)

| protocol | transport | security | mihomo | sing-box |
|---|---|---|---|---|
| vless | tcp | none | PASS | PASS |
| vless | tcp | tls | PASS | PASS |
| vless | tcp | reality | PASS | PASS |
| vless | ws | none | PASS | PASS |
| vless | ws | tls | PASS | PASS |
| vless | grpc | none | PASS | PASS |
| vless | grpc | tls | PASS | PASS |
| vless | httpupgrade | none | PASS | PASS |
| vless | httpupgrade | tls | PASS | PASS |
| vless | xhttp | none | PASS | SKIP |
| vless | xhttp | tls | PASS | SKIP |
| vmess | tcp | none | PASS | PASS |
| vmess | tcp | tls | PASS | PASS |
| vmess | ws | none | PASS | PASS |
| vmess | ws | tls | PASS | PASS |
| vmess | grpc | none | PASS | PASS |
| vmess | grpc | tls | PASS | PASS |
| vmess | httpupgrade | none | PASS | PASS |
| vmess | httpupgrade | tls | PASS | PASS |
| vmess | xhttp | none | SKIP | SKIP |
| vmess | xhttp | tls | SKIP | SKIP |
| trojan | tcp | none | SKIP | PASS |
| trojan | tcp | tls | PASS | PASS |
| trojan | ws | tls | PASS | PASS |
| trojan | grpc | tls | PASS | PASS |
| trojan | httpupgrade | tls | PASS | PASS |
| trojan | xhttp | tls | SKIP | SKIP |
| shadowsocks | tcp | none | PASS | PASS |

### SKIP reasons (9)

| Combos | Client | Reason |
|---|---|---|
| vless xhttp none/tls, vmess xhttp none/tls, trojan xhttp tls | sing-box | `singbox_outbound` does not support xhttp, so `singbox` / `singbox-full` skip the node (`exported=false`). With no node, `singbox-full` only has fallback `selector→direct`; curling that would return 200 via direct, so the script must judge by `exported` and mark SKIP. |
| vmess xhttp none/tls, trojan xhttp tls | mihomo | mihomo implements xhttp only in its VLESS outbound; the `clash` / `mihomo` / `stash` exporters skip these nodes by client capability (`exported=false`) and no longer emit guaranteed-failing nodes. |
| trojan tcp none | mihomo | mihomo's Trojan outbound is always TLS (no plaintext mode); the exporter skips the node (`exported=false`). sing-box supports plaintext trojan, so that combo is PASS there. |

If the REALITY dest probe fails, every `security=reality` combo is SKIP for both clients with the
unreachable-target reason. The dest `www.microsoft.com:443` was reachable in that run; the
script's default candidates are now `www.apple.com:443` → `www.example.com:443`, probed in
order (see [VERIFY-XRAY.md](VERIFY-XRAY.md)). Actual results still depend on the current
network.

### Product fixes landed in the domain layer

| # | Location / impact | Output shape after the fix | Real-client evidence |
|---|---|---|---|
| 1 | `singbox-full` emitted the removed `route.rules[].geoip` | The full config emits no legacy `geoip` field: default `GEOIP,CN,DIRECT` becomes a `route.rules[].rule_set` reference to `geoip-cn` plus a remote `route.rule_set` (sing-geoip `.srs`), while `MATCH,PROXY` still becomes `route.final`; after the W0-A-01 fix the `?target=singbox` fragment also emits `rule_set` (no legacy `geoip` / `block`, no `resolve` action) | the skip version passed real-client checks; the new `rule_set` output is covered by unit tests and was not re-run through the real-client matrix |
| 2 | `singbox-full` lacked `route.default_domain_resolver` | emits `"default_domain_resolver": "dns-local"` | all exported sing-box combos pass `sing-box check` and real traffic |
| 3 | `dns-local` had `detour: "direct"` to an empty direct outbound | no `detour` on `dns-local`; `dns-remote` keeps `detour: selector` | all exported sing-box combos PASS; no `detour to an empty direct outbound makes no sense` |
| 4 | sing-box Shadowsocks outbound wrote `type: "ss"` | writes `"type": "shadowsocks"` (shared by `singbox` and `singbox-full`) | `shadowsocks tcp none` PASS on sing-box |
| 5 | sing-box vmess + TLS used `security: "auto"`, rejected by Xray | TLS writes `"security": "aes-128-gcm"`; non-TLS keeps `"auto"` | all vmess tcp/ws/grpc/httpupgrade × none/tls combos PASS |
| 6 | mihomo REALITY lacked the ML-KEM key-share switch | `reality-opts.support-x25519mlkem768: true` (shared by `clash` / `mihomo` / `stash`) | `vless tcp reality` PASS on both clients |
| 7 | mihomo VLESS xhttp dropped the path | `network: xhttp` + `xhttp-opts.path`, plus `xhttp-opts.host` when a host is set | vless xhttp none/tls PASS on mihomo |
| 8 | mihomo could not parse the HTTPUpgrade encoding | `network: ws` + `ws-opts.path` + `ws-opts.v2ray-http-upgrade: true` (host in `ws-opts.headers.Host`) | the 5 vless/vmess/trojan httpupgrade combos PASS on mihomo |
| 9 | mihomo still emitted vmess/trojan xhttp and trojan tcp none | `clash` / `mihomo` / `stash` exports skip these nodes with a warning; references to skipped nodes are pruned from template groups and emptied auto groups are removed, leaving no dangling group references. `singbox` / `singbox-full` already skipped xhttp | all 4 mihomo SKIPs come from `exported=false`; the other 24 mihomo combos PASS |

Compatibility / network dependencies:

- `singbox-full` does **not** change other export formats or the `singbox` fragment's legacy
  geoip semantics for earlier clients (the fragment still has `geoip` and the legacy `block`
  outbound). When the template contains `GEOIP`, the full config writes a remote `rule_set`
  (official sing-geoip `.srs`), so clients download it once at runtime; without GEOIP rules
  it still starts offline. Rule-template saves reject `GEOSITE` / `DST-PORT` and other
  syntax not expressible by every client (400 with index and target list).
- The new mihomo fields (`support-x25519mlkem768`, `xhttp-opts`, ws HTTPUpgrade encoding) are shared via
  `clash_proxy` / `clash_transport`, so `clash` / `stash` gain them too; mihomo 1.19.35 accepts them.
  Older generic Clash / Stash cores may ignore unknown fields or need an update.
- Verification prerequisites are unchanged: mihomo's `GEOIP,CN,DIRECT` rule still needs `geoip.metadb`
  (pre-seeded by curl through the proxy into the temporary `-d` dir; override with
  `VERIFY_CLIENTS_GEOIP_MMDB`). REALITY needs a directly reachable TLS1.3 + HTTP/2 dest; otherwise those
  combos are SKIP.

### Unit tests and regression

New/updated subscription unit tests cover the real client config shapes:

- mihomo / clash / stash REALITY `support-x25519mlkem768`, xhttp `xhttp-opts.path` / `host`, and the
  HTTPUpgrade ws + `v2ray-http-upgrade` encoding;
- client-capability skips and template group pruning (vmess/trojan xhttp and trojan none are absent; no
  dangling group references);
- sing-box `shadowsocks` outbound type, vmess+TLS `aes-128-gcm` (non-TLS stays `auto`);
- `singbox-full` without legacy `geoip`, with `default_domain_resolver: dns-local`, no `detour` on
  `dns-local`, no legacy `block` outbound, and a runnable config after the default GEOIP rule is skipped;
  the `singbox` fragment likewise uses `rule_set` + `action: reject` without legacy `geoip` / `block`;
- updated golden output (`subscribe_golden_public_port_null.txt`) and helper example expectations
  (mihomo 4 skips, sing-box 5 skips).

Re-run:

```bash
make check

bash -n scripts/verify-xray.sh
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-domain --lib subscribe::
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-domain --example verify_xray_matrix

# existing entry points stay available
./scripts/verify-xray.sh --matrix [--xray-bin PATH]
./scripts/verify-xray.sh --test-only cfg.json
./scripts/verify-xray.sh                       # base VLESS+TCP+REALITY+Stats
```

### Test-only fixture adaptations

- The helper calls the real `xray::build_config_checked_with_certs`; it only binds the node inbound to
  `127.0.0.1` and moves the fixed API port to a random free port. `--allow-local-target` removes the
  generator's private-network block rule and adds `finalRules: [{"action":"allow"}]` to the direct
  freedom outbound (same as the existing matrix; Xray 26 otherwise blocks loopback targets).
- Client copies change only the local mixed port (above). Everything else is byte-for-byte from the real
  exporter; `subscription.mihomo` / `subscription.singbox-full` are the unmodified subscription text.
- TLS uses `xray tls cert --domain=localhost` self-signed certs. The helper node fragment sets
  `allowInsecure: true`, so the real subscriptions carry mihomo `skip-cert-verify: true` and sing-box
  `tls.insecure: true`; the Xray matrix client still uses the certificate SHA-256 pin. REALITY keypairs
  come from `xray x25519`; the public key is derived by the domain-layer
  `reality::public_key_from_private`.
- The target is python3's `http.server`; the echoed body is a random `pierwave-xray-clients-ok-<N>`.
  Only proxied HTTP 200 + byte-exact echo is checked — no UDP, domain DNS resolution, or public 204.

### Remaining and scope

- Only macOS arm64, Xray 26.11.9, mihomo 1.19.35, sing-box 1.14.9, and an HTTP target over loopback were
  tested. UDP, public-domain resolution/204, other architectures, the `singbox` fragment exporter, and
  the `clash` exporter were not exercised separately.
- REALITY needs a directly reachable TLS1.3+HTTP/2 dest; the script has the probe/SKIP path and the dest
  was reachable in this run.
