# 真实 Xray 验证 / Real Xray verification

验证脚本：`scripts/verify-xray.sh`
验证辅助程序：`crates/master/src/verify_xray.rs`（`pierwave-master verify-xray` 子命令）
旧 example 入口：`crates/domain/examples/verify_xray_matrix.rs`（复用同一实现）
一键 bootstrap：`scripts/verify-xray-bootstrap.sh`

真实 mihomo / sing-box 客户端矩阵（28 组合 × 两个客户端）见 `docs/VERIFY-CLIENTS.md`，
入口是 `./scripts/verify-xray.sh --clients`。本页的 Xray 矩阵、基础模式与 `--test-only` 保持不变。

## 中文

`scripts/verify-xray.sh` 不再手写服务端 / 客户端配置：它调用真实领域层生成器
`xray::build_config_checked_with_certs` 生成服务端配置，调用真实订阅渲染器
（`subscribe::find_exporter("uri")` / `find_exporter("v2ray")`）产出客户端链接，
再从这些链接解析出真实 Xray 客户端配置，最后启动真实 Xray 做端到端握手。

### 用法

```bash
# 基础单组合（VLESS + TCP + REALITY，含用户级统计计数器检查）
./scripts/verify-xray.sh
make verify-xray                      # 先 cargo build --release -p pierwave-master，再跑上面这条

# 28 种 protocol × transport × security 的矩阵
HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 \
  ALL_PROXY=http://127.0.0.1:7890 ./scripts/verify-xray.sh --matrix

# 指定已有 Xray（可固定版本）
./scripts/verify-xray.sh --matrix --xray-bin /path/to/xray

# 只校验一份已有配置
./scripts/verify-xray.sh --test-only /path/to/config.json
```

`--matrix` 可单独运行，不依赖基础模式。`--xray-bin PATH`、`--test-only PATH` 的旧用法保持不变。
脚本自动读取 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（curl 的默认行为）下载 Xray；
如本机 PATH 里已有 `xray` 就直接使用它。临时 Xray 二进制、配置、日志都在 `mktemp`
目录里，退出时清理；所有端口都是 127.0.0.1 上的随机高位端口，进程由 trap 统一 kill。

退出码：`0` = 全部 PASS（允许明确记录的 SKIP）；`1` = 有 FAIL 或基础设施错误；`2` = 参数错误。

### 一键 bootstrap（无源码树，Linux）

```bash
# 基础模式（无参数）：下载脚本 + pierwave-master 后执行
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" | bash

# 28 种组合的真实 Xray 矩阵
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" | bash -s -- --matrix

# 28 组合 × 真实 mihomo / sing-box 客户端
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" | bash -s -- --clients

# 用已有的 master（仍需带 verify-xray 子命令）绕开下载
PIERWAVE_BIN=/path/to/pierwave-master ./scripts/verify-xray-bootstrap.sh --matrix
```

bootstrap 只支持 Linux（`x86_64` / `aarch64`），把 `verify-xray.sh` 与 latest release 的
`pierwave-master-<arch>-unknown-linux-musl` 下载到 `mktemp` 目录，执行后退出时删除；
不安装软件、不改系统目录。参数原样传给 `verify-xray.sh`（`--matrix`、`--clients`、
`--test-only cfg.json`、`--xray-bin` 等）。

依赖：

- 必需：`bash`、`curl`、`mktemp`；基础 / 矩阵模式需要访问 GitHub 下载 Xray（或
  `--xray-bin` 指定已有 Xray 26.2.6+）并能直连 REALITY 目标（TLS1.3 + HTTP/2）。
- `--matrix` 和 `--clients` 还需要 `python3`（本机 HTTP 回显目标）。`--clients` 另需
  mihomo / sing-box（不在 PATH 时各自下载 latest release，可用 `--mihomo-bin` /
  `--singbox-bin` 指定）以及 mihomo GeoIP 数据库（自动下载，可用
  `VERIFY_CLIENTS_GEOIP_MMDB` 指定本地文件）；详见 [VERIFY-CLIENTS.md](VERIFY-CLIENTS.md)。
- **不需要源码树、cargo 或 Rust**：服务端配置、订阅链接与客户端配置由
  `pierwave-master verify-xray combos|case|client-case` 自包含子命令生成。
- 下载的 master 必须包含 `verify-xray` 子命令（本次改动之后的 release）。bootstrap
  会先限时探测 `verify-xray combos`；旧版 master 会明确报错退出，不会假装跑完矩阵，
  也不会静默落到不存在的源码构建。

辅助程序选择顺序（本地源码树也适用）：

1. `VERIFY_XRAY_HELPER_BIN` 指定的独立 `verify_xray_matrix` 二进制；
2. `pierwave-master verify-xray` 子命令（master 不比源码旧时优先）；
3. 源码树 + cargo 构建 `crates/domain/examples/verify_xray_matrix.rs`
   （它是 `crates/master/src/verify_xray.rs` 的轻量入口，共用同一实现）；
4. 源码构建失败时回退到 master 子命令（可能比源码旧，会打印 WARN）。

环境变量：

| 变量 | 作用 |
|---|---|
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` | 下载 Xray 时使用（curl 自动读取） |
| `VERIFY_XRAY_REALITY_DEST` | REALITY 的 `dest` 候选，空格或逗号分隔；默认 `www.apple.com:443 www.example.com:443`，按顺序预检并取第一个 TLS1.3+HTTP/2 直连通过的 |
| `VERIFY_XRAY_REALITY_SNI` | REALITY 的 `serverNames`/SNI；默认取当前候选 `dest` 的主机部分 |
| `VERIFY_XRAY_HELPER_BIN` | 直接用已有的独立 `verify_xray_matrix` 二进制（跳过 master / 构建） |
| `PIERWAVE_BIN` | 指定 `pierwave-master` 路径（用于 `verify-xray` 辅助子命令与 publicKey 反推）；bootstrap 也接受它跳过下载 |
| `CARGO`、`CARGO_HOME`、`CARGO_TARGET_DIR` | 构建 example 时使用；仓库内有 `.cargo-home` 且未设置 `CARGO_HOME` 时自动用它 |

前置条件：bootstrap / 发布二进制用 master 的 `verify-xray` 子命令，不需要源码树或
cargo。源码树里如果 master 缺失或过期，脚本会执行
`cargo build --example verify_xray_matrix -p pierwave-domain`（`CARGO_HOME` 按上表处理）。
矩阵还需要 `python3`（本机 HTTP 回显目标）；REALITY 探测优先用
`openssl s_client -tls1_3 -alpn h2`，没有 openssl 时退回 `curl --noproxy '*' --http2`。
需要 Xray 26.2.6+：旧版客户端字段已被 Xray 26 移除/改名。

REALITY 需要从本机**直连**一个真实 TLS1.3 + HTTP/2 站点（探测绕过 HTTP 代理），并让
REALITY 的真实握手也能完成。以前默认的 `www.microsoft.com:443` 在本机探测能通过，
但 REALITY 握手会失败，所以默认改为 `www.apple.com:443` → `www.example.com:443`：
每个候选先预检，第一个通过的成为 `REALITY_DEST` / `REALITY_SNI`，失败时打印原因并尝试
下一个；全部失败则打印可操作提示，并把 `security=reality` 组合记为 `SKIP`。
可用 `VERIFY_XRAY_REALITY_DEST` 切换（支持多个候选）或 `VERIFY_XRAY_REALITY_SNI` 覆盖 SNI。
网络环境不同结果会不同：预检通过也不保证真实握手成功，仍以矩阵实际握手结果为准。

### 每个矩阵组合做什么

1. `verify-xray combos`（独立 example 为 `verify_xray_matrix combos`）直接按
   `xray::combination_supported` 打印当前 28 种组合
   （vless 11 + vmess 10 + trojan 6 + shadowsocks 1）。
2. helper 按协议的 settings / 传输层 / 安全层构造节点片段，调用
   `xray::build_config_checked_with_certs(&ServerPlan)`；warnings 必须为空，并校验
   inbound 的 protocol/port/network/security 与请求一致、TLS 证书路径已写入、
   REALITY 的 privateKey/serverNames/shortIds 已写入。
3. helper 用 `SubNode::from_node` 走真实订阅视图，渲染 `uri` 与 `v2ray` 两种导出器；
   逐组合校验两边都恰好有一个有效节点、v2ray 的 base64 解码等于 uri，然后**从渲染后的
   链接文本**解析并构造两份 Xray 客户端配置。矩阵按组合序号交替实跑 `uri` / `v2ray`
   两种链接（两者都会被 `xray -test`）。
4. 脚本对 server / client-uri / client-v2ray 三份配置执行 `xray run -test`，然后起真实
   Xray 服务端、等 inbound 与 API 监听、起真实客户端 socks、等 socks 监听；通过
   SOCKS 访问本机 `http://127.0.0.1:<target>/echo.txt`，要求 HTTP 200 且响应体逐字节
   等于预置文本，再 kill 服务端与客户端进入下一组合。
5. TLS：`xray tls cert --domain=localhost --file=...` 真实生成证书/私钥；REALITY：
   `xray x25519` 真实生成 keypair，私钥交给生成器，公钥由领域的
   `reality::public_key_from_private` 反推进订阅链接。

测试专用的透明适配（不改变「生成器 / 订阅」这条真实链路）：

- 生成器默认不写 `listen`；helper 把节点 inbound 的 `listen` 设为 `127.0.0.1`，并把
  固定的 API 端口 10085 改成每个组合的空闲端口。
- `--allow-local-target`（仅矩阵使用）移除生成器内置的私网拦截路由规则，并给
  `direct` freedom 出站加 `finalRules: [{"action":"allow"}]`：Xray 26 的 freedom 出站
  默认还会再拦一次回环目标。否则无法用本机 HTTP 目标做回显。
- Xray 26 移除了客户端 TLS 的 `allowInsecure`，改为
  `pinnedPeerCertSha256`；helper 用 `xray tls hash --cert` 算出生成证书的 SHA-256 并在
  客户端配置里 pin 它（自签测试证书，只用于验证）。
- Xray 26 把 REALITY 客户端公钥字段从 `publicKey` 改名为 `password`；客户端配置同时
  写两者，兼容 26 与旧版。订阅链接本身仍用标准 `pbk` 参数（领域订阅的既有输出）。
- Shadowsocks 的服务器主密钥与每用户密钥都走领域层真实的 SS2022 派生
  （`credentials::ss2022_user_key_len`）。

> **VLESS / Trojan 明文 + 公网 IP 的矩阵盲区：** 矩阵里的 `vless tcp/ws/grpc/httpupgrade none`
> 与 `trojan tcp none` 使用 `127.0.0.1`（helper 把 inbound `listen` 设为回环）。Xray 26 允许
> 无 TLS 的 VLESS / Trojan 连接私网 / 回环或域名，但**拒绝公网 IP 字面量**：VLESS 的任意
> 传输（含 WS）会报 `vless without TLS or other encryption is prohibited unless the server
> address is a private IP or domain`，明文 Trojan 会报 `trojan without TLS is prohibited
> unless the server address is a private IP or domain`。因此这些 PASS 不能证明公网 IP 部署
> 可用；面板节点表单会在 VLESS/Trojan + `security=none` + 公网 IP 时显示非阻断告警，
> 公网部署请使用 TLS / REALITY 或把服务器地址填成域名。
>
> **Loopback blind spot:** the matrix runs `vless … none` and `trojan tcp none` against
> `127.0.0.1`. Xray 26 permits plaintext VLESS / Trojan only for private/loopback addresses
> or domains and rejects a public IP literal — VLESS on every transport (`vless without TLS
> or other encryption is prohibited unless the server address is a private IP or domain`)
> and plaintext Trojan (`trojan without TLS is prohibited unless the server address is a
> private IP or domain`). Those PASS rows therefore do not cover public-IP deployments; the
> node form shows a non-blocking warning for VLESS/Trojan + `security=none` on a public IP,
> and public deployments should use TLS/REALITY or a domain.

### 本次实测结果（2026-12-16）

- 平台：macOS arm64。
- 真实 Xray：`Xray 26.11.9 (Xray, Penetrates Everything.) 676eaf6 (go1.27.3 darwin/arm64)`
  （脚本启动时打印 `真实 Xray：$(xray version | head -1)`，矩阵汇总标题也带同一版本）。
- 命令：带三个代理环境变量执行 `./scripts/verify-xray.sh --matrix`（脚本经代理从
  GitHub releases 下载对应平台的最新资源 `Xray-macos-arm64-v8a.zip`）；开发中另用
  `--xray-bin` 指向手动下载的同一 v26.11.9 二进制复跑过一次。
- 结果：**PASS=28，SKIP=0，FAIL=0**，退出码 0。每个 PASS 都完成了真实 Xray
  服务端 + 客户端握手、SOCKS 访问本机目标得到 HTTP 200、回显 29 字节，并且该组合的
  uri 与 v2ray 订阅都成功解析出节点。两种订阅格式各实跑 14 个组合。

| protocol | transport | security | result |
|---|---|---|---|
| vless | tcp | none | PASS |
| vless | tcp | tls | PASS |
| vless | tcp | reality | PASS |
| vless | ws | none | PASS |
| vless | ws | tls | PASS |
| vless | grpc | none | PASS |
| vless | grpc | tls | PASS |
| vless | httpupgrade | none | PASS |
| vless | httpupgrade | tls | PASS |
| vless | xhttp | none | PASS |
| vless | xhttp | tls | PASS |
| vmess | tcp | none | PASS |
| vmess | tcp | tls | PASS |
| vmess | ws | none | PASS |
| vmess | ws | tls | PASS |
| vmess | grpc | none | PASS |
| vmess | grpc | tls | PASS |
| vmess | httpupgrade | none | PASS |
| vmess | httpupgrade | tls | PASS |
| vmess | xhttp | none | PASS |
| vmess | xhttp | tls | PASS |
| trojan | tcp | none | PASS |
| trojan | tcp | tls | PASS |
| trojan | ws | tls | PASS |
| trojan | grpc | tls | PASS |
| trojan | httpupgrade | tls | PASS |
| trojan | xhttp | tls | PASS |
| shadowsocks | tcp | none | PASS |

### 2026-12-17 复测（默认目标改为 Apple）

- Xray 26.11.9（Homebrew bottle 中的官方 26.11.9 二进制，`xray version` 输出
  `Custom (go1.27.3 darwin/arm64)`）；`./scripts/verify-xray.sh --matrix --xray-bin <xray>`，
  不设置 `VERIFY_XRAY_REALITY_DEST`。
- 默认候选预检选中 `www.apple.com:443`，结果 **PASS=28、SKIP=0、FAIL=0**，退出码 0。
- 另用 `VERIFY_XRAY_REALITY_DEST='127.0.0.1:1,www.apple.com:443'` 复跑：先打印
  `127.0.0.1:1` 预检失败并回退到 `www.apple.com:443`，结果同样
  **PASS=28、SKIP=0、FAIL=0**。
- `VERIFY_XRAY_REALITY_DEST=127.0.0.1:1` 复跑：打印所有候选预检失败的可操作提示，
  `PASS=27、SKIP=1、FAIL=0`，SKIP 行写明目标不可直连，退出码 0。

### SKIP 规则 / FAIL 规则

当前环境没有 SKIP。脚本不会把没验证的组合写成 PASS：

- 起矩阵前会用 `openssl s_client -tls1_3 -alpn h2`（或 curl 回退）探测
  `VERIFY_XRAY_REALITY_DEST`（默认 `www.apple.com:443 www.example.com:443`，空格/逗号分隔）
  的候选，取第一个通过的；全部失败时打印原因，仅 `security=reality` 的组合记为
  `SKIP`，原因写明「REALITY 目标 … 无法直连（需要 TLS1.3+HTTP/2 出口），未验证该组合」，
  其余 27 个组合照常实测。
- 生成器 warnings 非空、`xray -test` 失败、服务端/客户端未监听、SOCKS 请求失败、
  非 200 或回显不一致，都记 `FAIL` 并以退出码 1 结束。
- 矩阵末尾打印完整 28 行结果表（protocol / transport / security / result / detail）
  和 `PASS=x SKIP=y FAIL=z / 共 N` 汇总。

另外用 `VERIFY_XRAY_REALITY_DEST=127.0.0.1:1 ./scripts/verify-xray.sh --matrix --xray-bin ...`
复验过 SKIP 路径：结果为 `PASS=27 SKIP=1 FAIL=0`、退出码 0，SKIP 行明确写出目标不可直连。

其它已知边界：本机 HTTP 目标检查依赖测试夹具移除私网拦截（见上）；TLS 是自签测试
证书并用 pin 校验，不是公网 CA 证书；REALITY 目标预检与基础模式的外网 204 检查需要直连
出口（本机防火墙/网络阻断 TLS1.3、HTTP/2 或目标站点时会失败或 SKIP，取决于当前网络）。

### e2e 中的 Xray 校验边界

`scripts/e2e.sh` 与 `scripts/e2e-realtime.sh` 不再用 `xray_test_command = "true"`
跳过校验。Agent 每次原子替换 `config.json` 前，都会通过 `scripts/e2e-xray-check.sh`
校验临时文件 `config.new.json`：

1. `PIERWAVE_E2E_XRAY_BIN` 指定了 Xray（必须是可执行文件；显式指定失效会直接失败，
   不会静默回退）→ 执行真实 `xray run -test -config <config.new.json>`；
2. 否则 PATH 中有 `xray` → 同样执行真实 `xray run -test -config <config.new.json>`；
3. 两者都没有 → `scripts/e2e-xray-structure.py` 严格解析 JSON 并断言关键结构：
   `stats == {}`、`policy.system` 的入站计数开关、每个 `policy.levels` 档位的用户计数
   开关、只监听 `127.0.0.1:10085` 的 API 入站与 `StatsService`、`IPOnDemand`、
   首条 API 路由、内置/自定义 outbound 与路由引用一致等。此时日志明确打印
   「未找到 Xray…退回严格结构校验…真实 Xray 校验由 verify-xray 覆盖」。

结构校验只能证明生成的 JSON 满足 e2e 依赖的结构不变量，**不能**证明某个真实 Xray
版本接受这些字段；真实 `xray run -test`、握手和统计计数器由 `scripts/verify-xray.sh`
覆盖（见本页；CI 的 `verify.yml` 和 release 的 verify job 会跑）。本地默认同样不联网：
有 `PIERWAVE_E2E_XRAY_BIN` 或 PATH 中的 `xray` 时走真实校验，否则走结构校验。

CI 的 `e2e` job 把 Xray 固定到 workflow env `XRAY_E2E_VERSION`（当前 `v26.11.9`），
用 `scripts/fetch-xray-e2e.sh` 从 XTLS/Xray-core 同 tag 的 release 下载
`Xray-linux-64.zip` 与官方 `Xray-linux-64.zip.dgst`，读取 `.dgst` 里的 `SHA2-256=`
行校验 zip 的 SHA-256；不再从会漂移的 `latest` 下载。策略：

- 只有校验通过才解压，并把 `xray` 绝对路径写到 stdout；workflow 仅在 stdout 非空时
  设置 `PIERWAVE_E2E_XRAY_BIN`。
- zip 下载失败、`.dgst` 下载失败（含 404）、解压失败或 `xray version` 失败：打印
  warning，stdout 为空，e2e 显式退回严格结构校验；不会使用未校验的二进制，默认 CI
  也不会因外网失败。
- zip 的 SHA2-256 与 `.dgst` 不匹配，或下载到的 `.dgst` 没有合法 SHA2-256 行：脚本
  非 0 退出，CI step 直接失败；不回退到结构校验，也不解压/使用该二进制。

### 更新 CI e2e 的固定 Xray 版本

1. 选定可靠的 XTLS/Xray-core release tag（当前 `v26.11.9`），确认该 tag 的资产里有
   `Xray-linux-64.zip` 和 `Xray-linux-64.zip.dgst`，且 `.dgst` 含 `SHA2-256=` 行：
   `curl -fsSL https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-linux-64.zip.dgst`
2. 修改 `.github/workflows/ci.yml` 中 e2e job 的 `XRAY_E2E_VERSION`。
3. 本地跑 `./scripts/test-fetch-xray-e2e.sh`（离线 fake release 自测），再跑一次真实
   下载校验：`tmp=$(mktemp -d); ./scripts/fetch-xray-e2e.sh --version v26.11.9 --dest "$tmp"`。
   成功时 stdout 输出校验通过的 xray 路径。
4. 不要改回 `releases/latest/download`。若该 tag 没有 `.dgst`，换一个有 `.dgst` 的固定
   tag，或另选固定版本的校验来源并同步更新本页和脚本策略。

`./scripts/test-e2e-xray-check.sh` 是不需要真实 Xray、不依赖外网的自测：fake Xray
模拟 `-test` 成功/失败（含退出码透传与显式指定失效）、PATH 探测、无 Xray 时结构校验
成功/失败，以及 e2e 脚本不再使用恒真命令。

`./scripts/test-fetch-xray-e2e.sh` 也是离线自测：本地 fake zip + 官方格式 `.dgst` 的
成功路径、zip 篡改（校验和不匹配必须失败且不解压）、`.dgst` 缺合法 SHA2-256 行、
`.dgst` 404 与网络失败时 exit 0 且 stdout 为空的结构校验 fallback，以及 `ci.yml`
使用固定版本/校验脚本的回归护栏。

### 回归检查

```bash
bash -n scripts/verify-xray.sh scripts/verify-xray-bootstrap.sh
bash -n scripts/e2e.sh scripts/e2e-realtime.sh scripts/e2e-xray-check.sh scripts/test-e2e-xray-check.sh
bash -n scripts/fetch-xray-e2e.sh scripts/test-fetch-xray-e2e.sh
./scripts/test-e2e-xray-check.sh
./scripts/test-fetch-xray-e2e.sh
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-master verify_xray::tests
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-domain --example verify_xray_matrix
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-domain --lib xray::       # 49 passed
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-domain --lib subscribe::  # 81 passed
CARGO_HOME=$PWD/.cargo-home cargo clippy -p pierwave-master -- -D warnings
CARGO_HOME=$PWD/.cargo-home cargo clippy -p pierwave-domain --example verify_xray_matrix -- -D warnings
```

`--test-only`（合法配置 exit 0、非法 JSON exit 1）与基础模式（含 StatsService 的
user 计数器）也已用 Xray 26.11.9 复跑通过。

## English

The helper implementation now lives in `crates/master/src/verify_xray.rs` and is exposed
as the `pierwave-master verify-xray` subcommand;
`crates/domain/examples/verify_xray_matrix.rs` is a thin example wrapper around the same
code. One-command bootstrap lives in `scripts/verify-xray-bootstrap.sh`.

The real mihomo / sing-box client matrix (28 combos × both clients) lives in
`docs/VERIFY-CLIENTS.md` and is entered with `./scripts/verify-xray.sh --clients`. The Xray
matrix, base mode, and `--test-only` documented on this page are unchanged.

`scripts/verify-xray.sh` no longer hand-writes server/client configs. It calls the real
domain generator `xray::build_config_checked_with_certs`, renders real subscriptions with
`subscribe::find_exporter("uri")` and `find_exporter("v2ray")`, builds real Xray client
configs from those rendered links, and then starts real Xray for an end-to-end handshake.

### Usage

```bash
./scripts/verify-xray.sh                         # base single combo (VLESS/TCP/REALITY + stats)
make verify-xray                                 # builds release master, then runs the base combo
HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 \
  ALL_PROXY=http://127.0.0.1:7890 ./scripts/verify-xray.sh --matrix
./scripts/verify-xray.sh --matrix --xray-bin /path/to/xray
./scripts/verify-xray.sh --test-only /path/to/config.json
```

`--matrix` runs standalone. The old `--test-only` / `--xray-bin` and the base single-combo
mode are preserved. Xray is downloaded from GitHub with curl, which honours
`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`; an `xray` already on PATH is used directly. All
temporary files and processes live in a `mktemp` directory and are cleaned up by a trap;
every listener is on a random high port bound to 127.0.0.1.

Exit codes: `0` = all PASS (explicit SKIPs allowed); `1` = any FAIL or infrastructure
error; `2` = bad arguments.

### One-command bootstrap (no source tree, Linux)

```bash
# base mode (no arguments)
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" | bash

# 28-combination real Xray matrix
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" | bash -s -- --matrix

# 28 combinations × real mihomo / sing-box clients
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" | bash -s -- --clients

# use an existing master (must include the verify-xray subcommand) instead of downloading
PIERWAVE_BIN=/path/to/pierwave-master ./scripts/verify-xray-bootstrap.sh --matrix
```

Bootstrap is Linux-only (`x86_64` / `aarch64`). It downloads `verify-xray.sh` and the
latest `pierwave-master-<arch>-unknown-linux-musl` into a `mktemp` directory and removes
them when it exits; it installs nothing and does not touch system directories. Arguments
are passed through to `verify-xray.sh` (`--matrix`, `--clients`, `--test-only cfg.json`,
`--xray-bin`, ...).

Dependencies:

- Required: `bash`, `curl`, `mktemp`; base / matrix mode needs GitHub access to download
  Xray (or an existing Xray 26.2.6+ via `--xray-bin`) and a directly reachable REALITY
  target (TLS 1.3 + HTTP/2).
- `--matrix` and `--clients` also need `python3` for the local HTTP echo target. `--clients`
  additionally needs mihomo / sing-box (downloaded from latest release when not on PATH;
  override with `--mihomo-bin` / `--singbox-bin`) and the mihomo GeoIP database (downloaded
  automatically; set `VERIFY_CLIENTS_GEOIP_MMDB` for a local copy). See
  [VERIFY-CLIENTS.md](VERIFY-CLIENTS.md).
- **No source tree, cargo or Rust is needed**: the server config, subscriptions and client
  configs are produced by the bundled `pierwave-master verify-xray combos|case|client-case`
  subcommand.
- The downloaded master must include the `verify-xray` subcommand (a release containing this
  change). Bootstrap first probes `verify-xray combos` with a timeout; an old master fails
  with a clear error instead of pretending to run the matrix or silently falling back to a
  source build that does not exist.

Helper resolution order (also used in source checkouts):

1. `VERIFY_XRAY_HELPER_BIN` (standalone `verify_xray_matrix` binary);
2. the `pierwave-master verify-xray` subcommand (preferred when the master is not older
   than the sources);
3. `crates/domain/examples/verify_xray_matrix.rs` built with cargo in a source checkout
   (a thin entry point sharing `crates/master/src/verify_xray.rs`);
4. the master subcommand as a fallback when the source build fails (prints a WARN if it may
   be older than the sources).

Environment: `VERIFY_XRAY_REALITY_DEST` (space/comma-separated candidates; default
`www.apple.com:443 www.example.com:443`, the first candidate passing a direct
TLS1.3+HTTP/2 probe is used), `VERIFY_XRAY_REALITY_SNI` (defaults to the chosen candidate's
host), `VERIFY_XRAY_HELPER_BIN` (standalone helper binary), `PIERWAVE_BIN` (master path,
also accepted by bootstrap to skip the download), `CARGO`, `CARGO_HOME`,
`CARGO_TARGET_DIR`. In a source checkout the helper may be built with
`cargo build --example verify_xray_matrix -p pierwave-domain`; when `CARGO_HOME` is unset
and the repository has `.cargo-home`, that local cache is used. Bootstrap / a release
master needs no Rust toolchain. Requirements: the helper CLI, `python3` for the matrix
HTTP echo target, and Xray 26.2.6+ (26 renamed the REALITY client key field to `password`
and removed the client `allowInsecure` option). REALITY reachability is probed with
`openssl s_client -tls1_3 -alpn h2` (falling back to `curl --noproxy '*' --http2`).
REALITY needs a directly reachable TLS1.3 + HTTP/2 target (the probe bypasses HTTP proxies)
and a real REALITY handshake that succeeds. The old default `www.microsoft.com:443` passed
the local probe but failed the handshake, so the defaults are now `www.apple.com:443` then
`www.example.com:443`: candidates are probed in order, the first passing one becomes
`REALITY_DEST` / `REALITY_SNI`, probe failures are printed and the next candidate is tried,
and if all fail an actionable warning is printed and `security=reality` cases are recorded
`SKIP`. Switch targets with `VERIFY_XRAY_REALITY_DEST` (multiple candidates allowed) or
override the SNI with `VERIFY_XRAY_REALITY_SNI`. Results depend on the network: a passing
probe does not guarantee a successful handshake; the real matrix handshake is authoritative.

### What one matrix case does

1. `verify-xray combos` (or `verify_xray_matrix combos` via the standalone example) prints
   the 28 combinations directly from `xray::combination_supported`
   (vless 11 + vmess 10 + trojan 6 + shadowsocks 1).
2. The helper builds a node fragment and calls the real generator. Generation warnings
   must be empty; the generated inbound protocol/port/network/security, bound TLS cert
   paths, and REALITY privateKey/serverNames/shortIds are asserted against the request.
3. The helper runs `SubNode::from_node`, renders both the `uri` and `v2ray` exporters,
   asserts each has exactly one valid node and that the base64 `v2ray` payload decodes to
   the same link as `uri`, then parses the **rendered link text** into two real Xray
   client configs. The matrix alternates which format is actually exercised; both are
   validated with `xray -test` for every combination.
4. The script runs `xray run -test` on server / client-uri / client-v2ray, starts the real
   server inbound and API listener, starts the real client socks listener, requests the
   local `http://127.0.0.1:<target>/echo.txt` through SOCKS, requires HTTP 200 and a
   byte-exact body echo, then kills that case's client and server.
5. TLS certificates/keys come from `xray tls cert --domain=localhost`; REALITY key pairs
   come from `xray x25519`, with the public key derived by
   `reality::public_key_from_private` for the subscription link.

Test-only, explicitly documented fixture adaptations (they do not change the generated
inbound shape): bind the generated inbound `listen` to 127.0.0.1 and move the fixed API
port 10085 to a free port; `--allow-local-target` (matrix only) removes the generated
private-network block route and adds `finalRules: [{"action":"allow"}]` to the `direct`
freedom outbound because Xray 26's freedom outbound also blocks loopback targets by
default; TLS client configs pin the generated certificate SHA-256 (`xray tls hash`)
because Xray 26 removed `allowInsecure`; REALITY client configs write both `password`
(Xray 26) and `publicKey` (older), both from the subscription's standard `pbk` parameter.
Shadowsocks server/user keys use the real `credentials::ss2022_user_key_len` derivation.

### Result (2026-12-16)

macOS arm64, real Xray
`Xray 26.11.9 (Xray, Penetrates Everything.) 676eaf6 (go1.27.3 darwin/arm64)`.
The script prints this via `$(xray version | head -1)` and repeats it in the matrix
summary header. `./scripts/verify-xray.sh --matrix` downloaded the platform asset
`Xray-macos-arm64-v8a.zip` through the proxy env vars; a second run used `--xray-bin`
with the same v26.11.9 binary.

**PASS=28, SKIP=0, FAIL=0, exit code 0.** Every PASS has a real Xray server/client
handshake, an HTTP 200 over SOCKS to the local target with a 29-byte exact echo, and
both uri and v2ray subscriptions parsed for that combination (14 cases actually ran
each format). The full 28-row table is identical to the Chinese section above.

### 2026-12-17 re-run (default target switched to Apple)

- Xray 26.11.9 (official 26.11.9 binary from the Homebrew bottle;
  `xray version` reports `Custom (go1.27.3 darwin/arm64)`),
  `./scripts/verify-xray.sh --matrix --xray-bin <xray>` with no
  `VERIFY_XRAY_REALITY_DEST` override.
- The default candidate probe selected `www.apple.com:443`: **PASS=28, SKIP=0, FAIL=0**,
  exit code 0.
- A second run with `VERIFY_XRAY_REALITY_DEST='127.0.0.1:1,www.apple.com:443'` printed the
  failed probe for `127.0.0.1:1`, fell back to `www.apple.com:443`, and again reported
  **PASS=28, SKIP=0, FAIL=0**.
- With `VERIFY_XRAY_REALITY_DEST=127.0.0.1:1` the script printed the actionable "all
  candidates failed" warning and reported **PASS=27, SKIP=1, FAIL=0**, exit code 0, with
  the SKIP row naming the unreachable target.

### SKIP / FAIL rules

No combinations were skipped in this environment. The script never reports an
unverified case as PASS:

- Before the loop, the `VERIFY_XRAY_REALITY_DEST` candidates (default
  `www.apple.com:443 www.example.com:443`, space/comma separated) are probed in order for
  direct TLS 1.3 + HTTP/2 (openssl, with a curl fallback) and the first passing one is
  used. If all fail, the reasons are printed and only `security=reality` combinations are
  recorded `SKIP` with the explicit reason that the REALITY target is not directly
  reachable; the other 27 still run.
- Non-empty generator warnings, `xray -test` failures, listener timeouts, SOCKS errors,
  non-200 HTTP codes, or mismatched echo bodies are `FAIL` and yield exit code 1.
- The matrix prints all 28 rows (protocol / transport / security / result / detail) plus
  a `PASS=x SKIP=y FAIL=z / of N` summary.

The SKIP path was also verified with
`VERIFY_XRAY_REALITY_DEST=127.0.0.1:1 ./scripts/verify-xray.sh --matrix --xray-bin ...`:
`PASS=27 SKIP=1 FAIL=0`, exit code 0, with the SKIP row naming the unreachable target.

Known boundaries: the local HTTP target needs the documented loopback fixture
adaptation; TLS uses a self-signed generated test certificate pinned by SHA-256; the REALITY
target probe and the base mode's external 204 check need a direct internet path (a host
firewall/network blocking TLS1.3, HTTP/2 or the target sites causes failures or SKIPs
depending on the current network).

### Xray validation boundary in e2e

`scripts/e2e.sh` and `scripts/e2e-realtime.sh` no longer set
`xray_test_command = "true"`. Before each atomic `config.json` replacement the Agent
validates the staged `config.new.json` through `scripts/e2e-xray-check.sh`:

1. If `PIERWAVE_E2E_XRAY_BIN` names an executable Xray, it runs the real
   `xray run -test -config <config.new.json>`. An invalid explicitly specified binary
   fails immediately instead of silently falling back.
2. Otherwise, an `xray` on PATH is used for the same real `xray run -test -config` check.
3. With neither, `scripts/e2e-xray-structure.py` parses the JSON strictly and asserts the
   key structure: `stats == {}`, the `policy.system` inbound counters, user counters on
   every `policy.levels` entry, an API inbound bound only to `127.0.0.1:10085` with
   `StatsService`, `IPOnDemand`, the first API route, and consistent built-in/custom
   outbound and route references. The log then states explicitly that no Xray was found,
   structural validation is being used, and real Xray validation is covered by verify-xray.

Structural validation only proves the generated JSON keeps the invariants e2e relies on;
it **cannot** prove that a real Xray version accepts those fields. A real `xray run -test`,
handshake and stats counters are covered by `scripts/verify-xray.sh` (see this page; the CI
`verify.yml` workflow and the release verify job run it). Local runs are also offline by
default: an Xray from `PIERWAVE_E2E_XRAY_BIN` or PATH gets real validation, otherwise
structural validation is used.

The CI `e2e` job pins Xray with the workflow env `XRAY_E2E_VERSION` (currently
`v26.11.9`) and uses `scripts/fetch-xray-e2e.sh` to download `Xray-linux-64.zip` plus the
official `Xray-linux-64.zip.dgst` from the XTLS/Xray-core release with the same tag. It
validates the zip's SHA-256 against the `SHA2-256=` line in `.dgst`; CI no longer downloads
from the drifting `latest`. Policy:

- Only a verified archive is extracted, and only then is the absolute `xray` path written
  to stdout; the workflow sets `PIERWAVE_E2E_XRAY_BIN` only when stdout is non-empty.
- zip download failure, `.dgst` download failure (including 404), extraction failure, or a
  failing `xray version`: print a warning, leave stdout empty, and let e2e explicitly fall
  back to strict structural validation. No unverified binary is used, and default CI does
  not depend on external network success.
- A zip SHA2-256 mismatch or a downloaded `.dgst` without a valid SHA2-256 line: the script
  exits non-zero and the CI step fails. It does not fall back to structural validation and
  does not extract or use that binary.

### Updating the pinned CI e2e Xray version

1. Pick a trustworthy XTLS/Xray-core release tag (currently `v26.11.9`) and confirm its
   assets include `Xray-linux-64.zip` and `Xray-linux-64.zip.dgst` with a `SHA2-256=` line:
   `curl -fsSL https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-linux-64.zip.dgst`
2. Change `XRAY_E2E_VERSION` in the e2e job of `.github/workflows/ci.yml`.
3. Run `./scripts/test-fetch-xray-e2e.sh` locally (offline fake-release self-test), then do
   one real download check:
   `tmp=$(mktemp -d); ./scripts/fetch-xray-e2e.sh --version v26.11.9 --dest "$tmp"`.
   On success stdout is the verified xray path.
4. Do not switch back to `releases/latest/download`. If a tag has no `.dgst`, pick a pinned
   tag that does (or another pinned checksum source) and update this page and the script
   policy together.

`./scripts/test-e2e-xray-check.sh` is an offline self-test that needs no real Xray: a fake
Xray simulates `-test` success/failure (including exit-code propagation and an invalid
explicit binary), PATH discovery, structural validation success/failure without Xray, and
the e2e scripts no longer using a tautological command.

`./scripts/test-fetch-xray-e2e.sh` is also offline: it covers a local fake zip + official
format `.dgst` success path, a tampered zip (checksum mismatch must fail without
extraction), a `.dgst` without a valid SHA2-256 line, `.dgst` 404 and network failure
falling back with exit 0 and empty stdout, and a regression guard that `ci.yml` uses the
pinned version and the verification script.

Regression commands are in the Chinese section above (`bash -n`, example tests 3 passed,
domain xray tests 49 passed, subscribe tests 81 passed, targeted clippy clean; `--test-only`
valid exit 0 / invalid exit 1 and the base mode with StatsService user counters also
passed on Xray 26.11.9).
