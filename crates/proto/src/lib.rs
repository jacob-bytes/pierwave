//! 主控 ↔ Agent 的线协议，以及给前端/订阅器复用的视图模型。
//!
//! 原则：消息只增不改。改字段必须同时升 `PROTOCOL_VERSION`，
//! 旧 Agent 收到不认识的 variant 应当忽略而不是崩溃。

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 39;

/// 主控开始识别 Agent 运行期错误上报 [`RuntimeReport`] 的最低 Agent 协议版本
/// （协议 39）。
///
/// `RuntimeReport` 是纯增量的 Agent→Master 消息：旧 Agent 不发；旧主控的
/// `AgentMessage` 没有这个 variant，会把它当成未知消息忽略（只记 warn），
/// 不影响连接与既有心跳 / 流量上报。主控收到后只更新仍为 pending 的升级记录
/// 的 error 文本并记录 tc 告警，不改变升级状态机与既有字段语义。
pub const RUNTIME_REPORT_PROTOCOL_VERSION: u32 = 39;

/// 主控开始识别 Agent 实例身份（[`AgentHello::instance_id`] /
/// [`AgentHello::boot_id`]）的最低 Agent 协议版本（协议 38）。
///
/// 字段是**纯增量**且可选：旧 Agent 的 JSON 缺少这两个字段，反序列化成
/// `None`，主控走 legacy 的 hostname-only 顶替路径；新 Agent 每次握手都带上
/// 持久化的 `instance_id` 与当前进程的 `boot_id`。主控据此区分「同一实例
/// 重连」和「同主机上的另一个实例」，后者只有在旧连接不再响应 Ping 时才
/// 允许接管。`boot_id` 与流量上报里的 [`TrafficReport::boot_id`] 不是同一个
/// 语义：后者是持久化的流量幂等身份，跨进程重启不变。
pub const AGENT_IDENTITY_PROTOCOL_VERSION: u32 = 38;

/// 主控开始把 DNS 解析结果固定进期望态的最低 Agent 协议版本（协议 36）：
/// `DesiredForward.resolved_ip`（单目标兼容字段）与
/// `ForwardTarget.resolved_ip`（每个候选目标自己的固定地址）。
///
/// 字段是**纯增量**：旧 Agent 的 serde 默认忽略未知键，仍按 `host` 自行解析
/// DNS，行为与升级前一致；新 Agent 看到 `Some(ip)` 时直接连这个 IP 字面量，
/// 看到 `None`（旧主控 / 主控解析失败）时回退用 `host` 自行解析。因此主控
/// 保存与下发**不设版本门禁**，也可以对旧 Agent 填这两个字段（它们会忽略）。
/// 这个常量标记 Agent 侧「认识 pin 字段」的最低版本，供前端提示与能力判断。
pub const TARGET_PIN_PROTOCOL_VERSION: u32 = 36;

/// 主控开始把隧道每一跳的 DNS 解析结果固定进期望态的最低 Agent 协议版本
/// （协议 37）：
/// `TunnelSpec.resolved_ip`（Dialer 拨号 `remote` 的目标地址）与
/// `TunnelDownstream.resolved_ip`（中间跳拨号下一跳 `remote` 的目标地址）。
///
/// 字段是**纯增量**：旧 Agent 的 serde 默认忽略未知键，仍按 `remote` 自行
/// 解析 DNS，行为与升级前一致；新 Agent 看到 `Some(ip)` 时直接连这个 IP
/// 字面量，看到 `None`（旧主控 / 解析失败）时回退用 `remote` 里的 host
/// 自行解析。`remote` / `allowed_targets` / SNI 仍保持原来的域名，不因 pin
/// 改写。主控保存与下发**不设版本门禁**，也可以对旧 Agent 填这两个字段
/// （它们会忽略）。这个常量标记 Agent 侧「认识 tunnel pin 字段」的最低版本。
pub const TUNNEL_PIN_PROTOCOL_VERSION: u32 = 37;

/// 主控开始对流量上报回 **`TrafficAck`** 的最低协议版本。
///
/// 协议 34 及更早的主控没有确认消息：Agent 发送成功就推进采样基线，主控落库
/// 失败时那一段字节会永久丢失。协议 35 起主控只有在事务**提交成功后**才回
/// `TrafficAck { boot_id, seq }`；Agent 收到匹配的确认才推进基线，否则保留
/// pending 并在重连后重发同一个 `seq`（主控按 `(server_id, boot_id, seq)` 幂等去重）。
///
/// 旧 Agent 会忽略不认识的 `traffic_ack` 消息；新 Agent 连接旧主控时按
/// [`PROTOCOL_VERSION`] 之前的行为处理（发送成功即 ack），不会永远卡住。
pub const TRAFFIC_ACK_PROTOCOL_VERSION: u32 = 35;

/// 主控开始支持 **nftables 多目标选路**（`DesiredForward.targets` 里超过一个
/// 成员 + `strategy = round_robin / weighted / ip_hashed`）的最低 Agent 协议版本。
///
/// 多目标规则完全由 Agent 从既有 `targets` / `strategy` 推导，没有新增字段；
/// 但旧 Agent 的 nftables 引擎只接受单目标，收到多成员组会让规则未监听。
/// 主控据此在保存/下发两条路径上要求整条链的 Agent 升级，绝不静默降级成
/// 「只发第一个目标」（那会让其余目标永远收不到流量）。
pub const NFTABLES_MULTI_TARGET_PROTOCOL_VERSION: u32 = 29;

/// 主控开始支持 **PROXY protocol v2 透传**（`DesiredForward.proxy_protocol`）
/// 的最低 Agent 协议版本。
///
/// 旧 Agent 的 `DesiredForward` 没有该字段，serde 会把未知键**静默忽略**：
/// 期望态照常解析、端口照常监听，但落地永远收不到真实来源 IP——这是最危险
/// 的「看起来成功了」。主控据此在保存/下发两条路径上要求该 Agent 升级，
/// 绝不静默忽略。
pub const PROXY_PROTOCOL_VERSION: u32 = 28;

/// 主控开始支持加权 / 最少连接选路（`ForwardStrategy::Weighted` /
/// `ForwardStrategy::LeastConn` + `ForwardTarget.weight`）的最低 Agent 协议版本。
///
/// 旧 Agent 的 `ForwardStrategy` 枚举没有这两个变体，收到后会让**整份期望态**
/// 反序列化失败（同一台服务器上的所有转发一起消失）。主控据此在保存/下发
/// 两条路径上要求整条链的 Agent 都升级，绝不静默降级成轮询。
pub const CHAIN_STRATEGY_PROTOCOL_VERSION: u32 = 27;

/// 主控开始支持 3–6 跳隧道（`TunnelSpec.downstream`）的最低 Agent 协议版本。
///
/// 旧 Agent 不认识 `downstream` 字段，会把中间跳当成出口 Listener 直接用首帧
/// 目标连出去——链路仍然加密，但**跳数被静默截短**。主控据此在保存/下发两条
/// 路径上拒绝把 3+ 跳隧道下发到旧 Agent，绝不降级。
pub const TUNNEL_MULTIHOP_PROTOCOL_VERSION: u32 = 24;

/// 主控开始支持 **隧道引擎的安全封装**（`engine = tunnel` 的 TLS / Noise
/// 握手与帧中继）的最低 Agent 协议版本（协议 20）。
///
/// 仅常量：供主控 / 域层在下发或保存链时做能力门禁，不改动任何 wire 字段，
/// 也不改变 [`PROTOCOL_VERSION`]。协议 20 之前的 Agent 不认识 tunnel 引擎。
pub const TUNNEL_SECURITY_PROTOCOL_VERSION: u32 = 20;

/// 主控开始支持 **隧道 UDP 中继**（QUIC 承载 UDP 数据报）的最低 Agent 协议
/// 版本（协议 21）。
///
/// 仅常量：供主控 / 域层做能力门禁。后续的 Noise + UDP 需要协议 25
/// （[`TUNNEL_NOISE_UDP_PROTOCOL_VERSION`]），3–6 跳需要协议 24
/// （[`TUNNEL_MULTIHOP_PROTOCOL_VERSION`]），都严格晚于本常量。
pub const TUNNEL_UDP_PROTOCOL_VERSION: u32 = 21;

/// 主控开始支持 **Noise 模式 + UDP 中继**（QUIC 用 hop_secret 派生的自签证书 +
/// 指纹固定）的最低 Agent 协议版本。
///
/// 协议 24 及更早的 Agent 收到 `security = noise` + `udp = true` 会让整个
/// 端点启动失败（旧代码在 `validate_spec` 直接拒绝）。主控据此在保存/下发
/// 两条路径上要求两端都升级，绝不悄悄把 UDP 关掉或退化成 TLS/明文。
pub const TUNNEL_NOISE_UDP_PROTOCOL_VERSION: u32 = 25;

/// 主控开始理解 `protocol = udp`（仅 UDP）的最低 Agent 协议版本。
///
/// 旧 Agent 会忽略 `DesiredForward.protocol`，只按旧的 `udp` 镜像位监听 TCP；
/// 主控据此在保存/下发两条路径上做能力门禁，绝不静默降级。
pub const UDP_PROTOCOL_VERSION: u32 = 16;

/// Agent 建连后的第一条消息。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentHello {
    pub token: String,
    pub hostname: String,
    pub agent_version: String,
    /// external | embedded
    pub xray_mode: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// 持久化的 Agent 安装实例 UUID（`state_dir/instance-id`）。同一安装重启
    /// 不变；复制 state_dir 会复制它。旧 Agent 缺少该字段 → `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    /// 当前 Agent **进程**启动时生成的随机 UUID，每次进程启动变化。用于区分
    /// 同一实例的进程重连和同主机上的另一个进程。旧 Agent 缺少该字段 → `None`。
    ///
    /// 不要与 [`TrafficReport::boot_id`] 混淆：后者是持久化的流量幂等身份，
    /// 用来跨重启重放未确认的流量报告，重启后保持不变。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerAck {
    pub server_id: String,
    pub protocol_version: u32,
    pub config_version: i64,
    pub heartbeat_secs: u64,
}

/// Agent 本机的一块网卡。
///
/// `addresses` 只放 IP 字面量（v4 / v6），**不带 CIDR 前缀**：主控要把它
/// 直接写进 Xray 的 `listen` / `sendThrough`，带 `/24` 会让配置非法。
/// 旧主控会忽略整个字段（`#[serde(default)]`）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkInterface {
    /// 网卡名，例如 `eth0` / `ens3`。
    pub name: String,
    /// 本机该网卡的 IP（v4 / v6），不含 CIDR。
    #[serde(default)]
    pub addresses: Vec<String>,
}

impl NetworkInterface {
    /// 选一个可以写进 Xray 配置的地址：优先 IPv4，其次 IPv6。
    ///
    /// 跳过 unspecified（`0.0.0.0` / `::`）与 link-local（`169.254.0.0/16` /
    /// `fe80::/10`）：前者等于「没限制」，后者离开本链路就不可达，都不能
    /// 用来实现「限定从某块网卡出入流量」。没有可用地址时返回 `None`，
    /// 调用方必须把服务器标成 blocked，绝不回退 `0.0.0.0`。
    pub fn preferred_address(&self) -> Option<&str> {
        let parsed: Vec<(&str, std::net::IpAddr)> = self
            .addresses
            .iter()
            .filter_map(|raw| {
                raw.trim()
                    .parse::<std::net::IpAddr>()
                    .ok()
                    .map(|ip| (raw.trim(), ip))
            })
            .collect();
        parsed
            .iter()
            .find(|(_, ip)| match ip {
                std::net::IpAddr::V4(addr) => !addr.is_unspecified() && !addr.is_link_local(),
                std::net::IpAddr::V6(_) => false,
            })
            .or_else(|| {
                parsed.iter().find(|(_, ip)| match ip {
                    std::net::IpAddr::V6(addr) => {
                        !addr.is_unspecified() && !addr.is_unicast_link_local()
                    }
                    std::net::IpAddr::V4(_) => false,
                })
            })
            .map(|(raw, _)| *raw)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Heartbeat {
    pub seq: u64,
    /// Agent 自己编译进去的线协议版本。
    ///
    /// 旧 Agent 没有该字段 → `0`（未知）。主控据此判断「仅 UDP」能力：
    /// `protocol = udp` 需要 `>= UDP_PROTOCOL_VERSION`（16），旧 Agent 会忽略
    /// `DesiredForward.protocol` 而只按 `udp` 镜像位监听 TCP，必须挡在保存和
    /// 下发两条路径上。
    #[serde(default)]
    pub protocol_version: u32,
    /// Agent 版本。心跳也带一份，主控才能在「重连间隙」和「升级后」感知版本变化；
    /// 缺省为空串，兼容不认识这个字段的旧 Agent。
    #[serde(default)]
    pub agent_version: String,
    /// CPU 架构（`x86_64` / `aarch64`），主控据此选择升级产物。
    /// 缺省为空串时主控回落到 `PIERWAVE_AGENT_TARGET` 配置。
    #[serde(default)]
    pub arch: String,
    /// 操作系统名称（`/etc/os-release` 的 `NAME`）。
    /// 旧 Agent 不上报时为 `None`，主控保持 null。
    #[serde(default)]
    pub os_name: Option<String>,
    /// 操作系统版本（`/etc/os-release` 的 `VERSION_ID`）。
    #[serde(default)]
    pub os_version: Option<String>,
    /// 虚拟化类型（`kvm` / `vmware` / `none` 等）。
    /// 裸机、探测失败或旧 Agent 不上报时为 `None`。
    #[serde(default)]
    pub virt: Option<String>,
    /// Agent 本机是否装有可用的 realm 引擎（`realm_bin` 存在且可执行）。
    /// `None` = 旧 Agent 未上报，主控保持 NULL（未知），不能当成「没装」。
    #[serde(default)]
    pub realm_available: Option<bool>,
    /// 本机是否具备可用的 nftables 引擎（`nft` 可执行且当前进程有
    /// CAP_NET_ADMIN；心跳时实际执行一次 `nft list tables`，并额外用
    /// `nft -c` 探测 `numgen`/`vmap`/`jhash` 多目标语法是否可用）。
    ///
    /// `None` = 旧 Agent 未上报；`Some(false)` = 明确不可用。
    /// 主控只有看到 `Some(true)` 才允许保存/下发 nftables 规则，避免旧 Agent
    /// 收到不认识的新枚举值而整份期望态解析失败。
    #[serde(default)]
    pub nftables_available: Option<bool>,
    /// 本机是否具备 P16 隧道引擎（TLS + 自有 CA 的帧中继）。
    ///
    /// `None` = 旧 Agent 未上报；只有 `Some(true)` 才允许主控保存/下发
    /// `engine = tunnel` 的链，未知一律按不支持处理（fail closed）。
    #[serde(default)]
    pub tunnel_available: Option<bool>,
    /// 本机 realm 是否带 `transport` feature（`realm --version` 输出包含
    /// `[transport]`）。
    ///
    /// `None` = 旧 Agent 未上报 / 无法判定（二进制不存在、命令超时）；
    /// `Some(false)` = 明确不支持。主控只有看到 `Some(true)` 才会下发 TLS 链，
    /// 未知一律按不支持处理（fail closed，绝不回退明文）。
    #[serde(default)]
    pub realm_transport: Option<bool>,
    /// 各转发规则的监听状态。
    #[serde(default)]
    pub forwards: Vec<ForwardStatus>,
    /// Agent 到探测目标（默认 1.1.1.1:443）的 TCP 握手往返毫秒数。
    /// `None` = 这轮没探测成功或旧 Agent 不认识该字段。
    #[serde(default)]
    pub latency_ms: Option<u32>,
    /// 本机网卡（名称 + 地址），供主控做「限定从某块网卡出入流量」的配置注入。
    ///
    /// 旧 Agent 没有该字段 → 空数组。空数组本身无法区分「旧 Agent」
    /// 与「新 Agent 采集失败」，所以另带 [`Heartbeat::interfaces_reported`]。
    #[serde(default)]
    pub interfaces: Vec<NetworkInterface>,
    /// 本 Agent 是否支持网卡上报：新版每次心跳都写 `true`（即使采集失败、
    /// `interfaces` 为空）；旧 Agent 没有该字段 → `false`。
    ///
    /// 主控用 `true` 推进 `servers.interfaces_reported_at`，从而区分
    /// 「从未上报」（`nic_unverified = true`）与「上报过但当前没有网卡」。
    #[serde(default)]
    pub interfaces_reported: bool,
    /// 本机所有**非 `lo`** 网卡自内核启动以来的累计接收字节数（协议 26 起）。
    ///
    /// 与 [`Heartbeat::net_tx_bytes`]、[`Heartbeat::net_at`] 是同一次采集的
    /// 快照；主控用两次心跳的差值 / 时间差算「当前速率」。`None` = 旧 Agent
    /// （协议 < 26）或平台不支持（macOS 没有 `/proc/net/dev`）。
    ///
    /// **只用于展示，不参与计费**：计费走 Xray / 转发规则的独立计数器。
    #[serde(default)]
    pub net_rx_bytes: Option<u64>,
    /// 同 [`Heartbeat::net_rx_bytes`]，发送方向（本机发出）。
    #[serde(default)]
    pub net_tx_bytes: Option<u64>,
    /// 上面两个计数器的采集时刻（Unix 秒）。
    ///
    /// 必须与计数器同时上报：主控用 `net_at` 的差值做分母，缺失时无法算速率，
    /// 只能保持「无数据」而不是猜一个值。
    #[serde(default)]
    pub net_at: Option<i64>,
    /// CPU 使用率（百分比，0–100，协议 31 起）。
    ///
    /// Agent 在 Linux 上对 `/proc/stat` 的聚合 `cpu` 行做两次采样，用
    /// `(total_delta - idle_delta) / total_delta` 计算（见 `docs/TELEMETRY.md`）。
    ///
    /// `None` = 未知：旧 Agent（协议 < 31）、平台不支持（macOS 没有
    /// `/proc/stat`）、进程启动后第一次采样还没有基线、或本次读取/解析失败。
    /// `Some(0.0)` 是「采样成功且完全空闲」，与 `None` 必须能区分；主控与前端
    /// 都不得把未知当成 0。
    #[serde(default)]
    pub cpu_percent: Option<f32>,
    /// TCP **ESTABLISHED** 连接数（协议 32 起）。
    ///
    /// Agent 在 Linux 上读取 `/proc/net/tcp` + `/proc/net/tcp6`，只统计状态列为
    /// `01` 的条目（见 `crates/agent/src/metrics.rs`）。
    ///
    /// `None` = 未知：旧 Agent（协议 < 32）、非 Linux 平台、任一文件读取失败。
    /// `Some(0)` 是「读取成功且当前没有 ESTABLISHED 连接」，与 `None` 必须能区分；
    /// 主控与前端都不得把未知当成 0。
    #[serde(default)]
    pub conn_count: Option<u32>,
    /// 系统进程总数（协议 32 起）。
    ///
    /// 与负载取自同一个 `/proc/loadavg`：第 4 列 `running/total` 里的 `total`
    /// （当前可运行的进程数 / 系统总进程数）。`None` = 旧 Agent / 非 Linux /
    /// 读取或解析失败；`Some(n)` 是真实读数，`0` 只在解析成功且内核确实报告 0
    /// 时出现（正常情况下不会）。
    #[serde(default)]
    pub process_count: Option<u32>,
    pub uptime_secs: u64,
    pub load1: f32,
    pub mem_used: u64,
    pub mem_total: u64,
    pub disk_used: u64,
    pub disk_total: u64,
    pub xray_running: bool,
    pub nginx_running: bool,
}

/// 期望态：Agent 幂等收敛到这份配置，失败回滚上一版。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesiredState {
    pub version: i64,
    /// 完整的 Xray 配置（原样落盘，不做二次建模）
    pub xray: serde_json::Value,
    #[serde(default)]
    pub files: Vec<ManagedFile>,
    /// 期望的 Agent 升级目标。None = 不需要升级。
    #[serde(default)]
    pub agent_upgrade: Option<AgentUpgradePlan>,
    /// 期望的端口转发规则（Agent 原生 TCP 监听，不经 Xray）。
    /// 旧主控不下发时为空，Agent 视为「没有转发」并停掉自己的监听。
    #[serde(default)]
    pub forwards: Vec<DesiredForward>,
    /// 本次期望态里**已启用**节点的限速信息，供 Agent 生成 tc 规则。
    ///
    /// 只放 Agent 需要的最小集合：它拿不到服务器的节点表，而 xray JSON 里
    /// 没有「这个 inbound 对应哪个节点 id」。旧主控不下发该字段时为空，
    /// Agent 视为「没有任何限速」并清掉自己建的 qdisc。
    #[serde(default)]
    pub nodes: Vec<DesiredNode>,
}

/// 一条端口转发：Agent 在 `listen_port` 上监听，把连接原样转到 `target`。
///
/// 与 Xray 节点是两套并行系统：转发走裸 TCP，不进代理协议栈，
/// 因此也没有 `email`/统计计数器——它不计入用户流量。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesiredForward {
    pub id: String,
    pub listen_port: i64,
    /// 单目标兼容字段：旧主控只下发这一对，`targets` 为空时 Agent 用它。
    pub target_host: String,
    pub target_port: i64,
    /// 单目标兼容字段：主控解析 `target_host` 得到的固定 IP（协议 36 起）。
    ///
    /// 仅当 [`DesiredForward::targets`] 为空时有意义；多目标时每个候选的固定
    /// 地址在 [`ForwardTarget::resolved_ip`]，本字段为 `None`。`Some(ip)` =
    /// Agent 应直接连这个 IP 字面量、不再本地查 DNS；`None` = 主控解析失败 /
    /// 旧主控未下发，Agent 回退用 `target_host` 自行解析。
    ///
    /// 旧 Agent 会忽略这个未知字段（serde 默认行为），字段纯增量、不需要
    /// 版本门禁。`None` 时序列化省略键，旧主控报文逐字节不变。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_ip: Option<String>,
    /// 候选目标（组内成员）。空 = 退回 `target_host:target_port`。
    #[serde(default)]
    pub targets: Vec<ForwardTarget>,
    /// 从候选里怎么挑一个。旧主控不下发时为轮询。
    #[serde(default)]
    pub strategy: ForwardStrategy,
    /// 用哪个转发引擎实现这条规则。
    ///
    /// 旧主控不下发该字段，反序列化后是 [`ForwardEngine::Native`]，
    /// 与升级前的行为完全一致。
    #[serde(default)]
    pub engine: ForwardEngine,
    /// 旧版兼容位：这条规则是否**额外**在 `listen_port` 上监听 UDP。
    ///
    /// 新主控以 [`DesiredForward::protocol`] 为准；这一位只用于让升级后的
    /// Agent 继续兼容「只会下发 `udp` 布尔值」的旧主控。读时必须用
    /// [`DesiredForward::effective_protocol`]，它会把 `protocol = tcp` 且
    /// `udp = true` 的旧报文解释成 [`ForwardProtocol::Both`]。
    #[serde(default)]
    pub udp: bool,
    /// 这条规则要监听的协议（`tcp` / `udp` / `both`）。
    ///
    /// 新主控下发该字段；旧主控没有它，反序列化后是 [`ForwardProtocol::Tcp`]，
    /// 再由 [`DesiredForward::effective_protocol`] 结合旧 `udp` 位还原语义。
    #[serde(default)]
    pub protocol: ForwardProtocol,
    /// realm 这一跳的**入站** transport 串，例如
    /// `tls;cert=/usr/local/etc/xray/certs/<id>.pem;key=/usr/local/etc/xray/certs/<id>.key`。
    ///
    /// `None` = 明文监听（旧主控不下发时也是 `None`，行为与升级前一致）。
    /// 只对 `engine == realm` 有意义；字符串由主控的 `TransportSpec` 生成，
    /// Agent 不接受用户自由文本，只按白名单校验后写进 realm.toml。
    #[serde(default)]
    pub listen_transport: Option<String>,
    /// realm 这一跳的**出站** transport 串，例如 `tls;sni=hop1.example.com`。
    ///
    /// `None` = 明文出站。
    #[serde(default)]
    pub remote_transport: Option<String>,
    /// 这条规则在本机监听的地址；`None` = 沿用 Agent 的全局 `forward_bind`。
    ///
    /// 主控给服务器配置了 `nic_name` 时才会下发具体地址（例如 `10.0.0.2`），
    /// 让链路/隧道的入口只在这块网卡上监听。旧主控不下发时为 `None`，
    /// Agent 的行为与升级前逐字节一致。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen_host: Option<String>,
    /// `true` = 该端点的 realm 配置必须写 `network = { use_udp = false }`。
    ///
    /// UDP 不走 transport，加密端点必须显式关掉，否则同端口仍会明文转发 UDP。
    /// 旧主控不下发时为 `false`，保持原有行为（全局 `use_udp = true`）。
    #[serde(default)]
    pub disable_udp: bool,
    /// `true` = 连上目标后、转发第一个字节前，先写一个 PROXY protocol v2 头，
    /// 让落地看到入口连接的真实来源地址（协议 28 起）。
    ///
    /// 旧主控不下发时为 `false`，报文与升级前逐字节一致；旧 Agent 会把这个
    /// 未知字段**静默忽略**（serde 默认行为），因此主控必须在保存/下发两条
    /// 路径上做版本门禁（[`PROXY_PROTOCOL_VERSION`]），绝不能静默失效。
    ///
    /// 只对 TCP 生效，且必须由用户显式开启：目标服务不认 v2 头时会把头当
    /// 垃圾数据，连接会失败。
    #[serde(default)]
    pub proxy_protocol: bool,
    /// P16 隧道参数；`Some` 时 `engine` 必须是 [`ForwardEngine::Tunnel`]。
    ///
    /// 旧主控不下发该字段（`None`），行为与升级前完全一致。
    #[serde(default)]
    pub tunnel: Option<TunnelSpec>,
}

/// 隧道里一端扮演的角色。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TunnelRole {
    /// 接受对端隧道连接，校验首帧目标后连出去（出口）。
    Listener,
    /// 监听客户端明文连接，把它送进对端 Listener（入口）。
    Dialer,
}

/// 隧道的安全模式：两端必须一致。
///
/// * [`TunnelSecurity::Tls`]：主控自有 CA 签发的证书 + rustls（P16.1，默认）；
/// * [`TunnelSecurity::Noise`]：无证书，`hop_secret` 派生的静态密钥 + PSK
///   （P16.2，Noise IK）。
///
/// 旧主控不下发该字段，反序列化后是 [`TunnelSecurity::Tls`]，
/// 与升级前「只支持 TLS」的行为完全一致。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum TunnelSecurity {
    /// TLS + 自有 CA（默认）。
    #[default]
    Tls,
    /// Noise/PSK：不需要证书，只共享 `hop_secret`。
    Noise,
}

impl TunnelSecurity {
    /// 从数据库/API 里的字符串读取；未知值回落 `tls`（读路径不能因脏值失败）。
    pub fn from_name(raw: &str) -> Self {
        match raw.trim() {
            "noise" => Self::Noise,
            _ => Self::Tls,
        }
    }

    /// 稳定的 snake_case 名字（与线协议、数据库、API 一致）。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tls => "tls",
            Self::Noise => "noise",
        }
    }

    /// 是否是 Noise 模式。
    pub fn is_noise(self) -> bool {
        self == Self::Noise
    }
}

impl std::fmt::Display for TunnelSecurity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// P16 隧道的一条链路参数。
///
/// 2 跳链的形态：
///
/// * 入口服务器（第 0 跳）拿 [`TunnelRole::Dialer`]：公开监听 `listen`，
///   每来一条客户端连接就连 `remote`（下一跳 Listener），首帧请求
///   `allowed_targets` 里的地址；
/// * 出口服务器（第 1 跳）拿 [`TunnelRole::Listener`]：在 `listen` 上接受
///   TLS 隧道，首帧地址必须命中 `allowed_targets`，然后才连目标。
///
/// 3–6 跳链在上面的基础上给**中间跳**（第 1..n-2 跳）加
/// [`TunnelSpec::downstream`]：它同时是 Listener（接上一跳）和 Dialer
/// （连下一跳），因此相邻每一段都是独立的加密隧道。入口 Dialer 与每一段的
/// `hop_id` / `hop_secret` 都不同（按 `tunnel/{chain_id}/{seq}` 派生），
/// 一段密钥泄漏不会影响其它段。
///
/// `hop_secret` 是 base64 的 32 字节 HMAC 密钥，由主控按
/// `HMAC(master_secret, "tunnel/{chain_id}/{seq}")` 派生。证书/CA 的路径
/// 由主控决定，并通过 `DesiredState.files` 同批下发。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TunnelSpec {
    pub role: TunnelRole,
    /// 两端一致的链路标识（ClientHello 用；1..=255 字节）。
    pub hop_id: String,
    /// Listener/Dialer 监听的地址，如 `0.0.0.0:19401`。
    pub listen: String,
    /// Dialer 连接的对端 Listener 地址；Listener 侧为空串。
    pub remote: String,
    /// 两端一致的隧道安全模式。
    ///
    /// 旧主控不下发时为 [`TunnelSecurity::Tls`]；`Noise` 模式下三个证书
    /// 路径字段都为空串，Agent 不会读取它们。
    #[serde(default)]
    pub security: TunnelSecurity,
    /// Listener 的证书路径（PEM）；Dialer 侧为空串，Noise 模式为空串。
    pub cert_pem_path: String,
    /// Listener 的私钥路径（PEM）；Dialer 侧为空串，Noise 模式为空串。
    pub key_pem_path: String,
    /// Dialer 只信任的 CA 路径（PEM）；Listener 侧为空串，Noise 模式为空串。
    pub ca_pem_path: String,
    /// base64(32B) 的每链路 HMAC 密钥。
    pub hop_secret: String,
    /// 允许/请求的目标地址白名单。空 = 拒绝一切（fail closed）。
    #[serde(default)]
    pub allowed_targets: Vec<TunnelTargetRule>,
    /// 这条隧道是否同时中继 UDP（P16.3，QUIC datagram）。
    ///
    /// 由链的 `protocol = udp / both` 推导：`true` 时 Dialer 在 `listen`
    /// 端口上额外绑一个 UDP 监听，Listener 在同一端口上起 QUIC endpoint。
    /// 旧主控不下发时为 `false`，也就是纯 TCP 隧道，行为与升级前一致。
    ///
    /// `tls` 模式用主控 CA 签发的证书校验 QUIC；`noise` 模式（协议 25 起）
    /// 用 `hop_secret` 确定性派生的自签证书 + 指纹固定，不需要证书文件。
    /// 旧主控不会下发 `noise + udp`（保存/下发双重门禁）。
    #[serde(default)]
    pub udp: bool,
    /// 中间跳的下一跳 dialer（P16 多跳，3–6 跳链）。
    ///
    /// * `None`：2 跳链的出口 Listener，或者入口 Dialer，行为与升级前完全
    ///   一致；序列化时这个键**完全不出现**，2 跳配置逐字节不变；
    /// * `Some`：中间跳（既被上一跳连、又主动连下一跳）。Listener 收到首帧、
    ///   通过白名单校验后不再 `connect_target`，而是用这个内嵌 dialer 向下一跳
    ///   建一条**新的加密隧道**，帧层到帧层双向搬运。
    ///
    /// 只有 `role = Listener` 才有意义；`role = Dialer` 时必须是 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downstream: Option<Box<TunnelDownstream>>,
    /// Dialer 拨号 `remote` 的目标地址（协议 37）。
    ///
    /// * `Some("1.2.3.4")`：主控解析 `remote` 的 host 得到的 IP 字面量
    ///   （优先 IPv4，否则 IPv6；`Canonical` 文本形式），Agent 直接连它，
    ///   不再自行解析 DNS；
    /// * `None`：旧主控 / 解析失败 / Listener 侧无意义 → Agent 回退用
    ///   `remote` 里的 host 自行解析。
    ///
    /// `remote` 字符串与原域名白名单、TLS SNI 都保持原样，此字段只影响
    /// 「连到哪个地址」。旧 Agent 忽略未知键，行为不变。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_ip: Option<String>,
}

/// 中间跳的下一跳参数（`TunnelSpec.downstream`）。
///
/// 安全模式（TLS/Noise）与链一致，沿用父级 [`TunnelSpec::security`]，不在这里
/// 重复。TLS 模式必须有 `ca_pem_path`；Noise 模式三个证书路径都为空串。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TunnelDownstream {
    /// 本段（中间跳 → 下一跳）的链路标识，与下一跳 Listener 的 `hop_id` 相同。
    pub hop_id: String,
    /// 下一跳 Listener 的地址（`host:port`）。
    pub remote: String,
    /// base64(32B) 的每段 HMAC 密钥；与下一跳 Listener 的 `hop_secret` 相同。
    pub hop_secret: String,
    /// 只信任的 CA（PEM）；TLS 模式必填，Noise 模式为空串。
    #[serde(default)]
    pub ca_pem_path: String,
    /// 本条 dialer 的白名单：第一条约束 `remote`（下一跳），最后一条是每连接
    /// 请求的目标（链目标）。空 = 拒绝一切（fail closed）。
    #[serde(default)]
    pub allowed_targets: Vec<TunnelTargetRule>,
    /// 中间跳拨号本段 `remote` 的目标地址（协议 37）。
    ///
    /// 语义与 [`TunnelSpec::resolved_ip`] 相同：`Some` = 主控固定好的 IP
    /// 字面量，`None` = 旧主控 / 解析失败，Agent 回退用 `remote` 的 host
    /// 自行解析。`remote` / 白名单 / SNI 保持原域名不变。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_ip: Option<String>,
}

/// 隧道目标白名单规则。
///
/// * `host` 是 IP 字面量时按**精确 IP**匹配；
/// * 否则按域名后缀匹配：`example.com` 命中 `example.com` 与
///   `*.example.com`，`*.example.com` 只命中子域；
/// * `ports` 是闭区间；`None` = 任意端口。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TunnelTargetRule {
    pub host: String,
    #[serde(default)]
    pub ports: Option<(u16, u16)>,
}

/// 一条转发规则监听的协议。
///
/// 存储与 API 里的字符串值就是这里的 snake_case 名字，两侧必须保持一致。
/// 旧的布尔列 `udp` 只作为迁移来源，读路径以本枚举为准。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ForwardProtocol {
    /// 只监听 TCP（默认，与升级前 `udp = false` 完全一致）。
    #[default]
    Tcp,
    /// 只监听 UDP（仅 `native` / `nftables` 引擎支持）。
    Udp,
    /// 同一端口号上 TCP 与 UDP 都监听。
    Both,
}

impl ForwardProtocol {
    /// 把数据库/API 里的协议名映射成协议枚举。
    ///
    /// 未知值与空串一律回落 `tcp`：写路径由领域层严格校验，读路径的兜底
    /// 必须保证旧数据仍能下发，而且最保守的结果是「只监听 TCP」，不会
    /// 凭空多开一个 UDP 端口。
    pub fn from_name(raw: &str) -> Self {
        match raw.trim() {
            "udp" => Self::Udp,
            "both" => Self::Both,
            _ => Self::Tcp,
        }
    }

    /// 稳定的 snake_case 名字（与数据库/API 一致）。
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tcp => "tcp",
            Self::Udp => "udp",
            Self::Both => "both",
        }
    }

    /// 是否监听 TCP。
    pub const fn allows_tcp(self) -> bool {
        matches!(self, Self::Tcp | Self::Both)
    }

    /// 是否监听 UDP。
    pub const fn allows_udp(self) -> bool {
        matches!(self, Self::Udp | Self::Both)
    }
}

impl DesiredForward {
    /// 实际生效的协议：兼容旧主控的 `udp = true`。
    ///
    /// 新主控会把 `protocol` 与旧 `udp` 位同时填好；旧主控没有 `protocol`
    /// （默认 `tcp`），但可能下发 `udp = true`，那种报文必须继续同时监听两种协议。
    pub fn effective_protocol(&self) -> ForwardProtocol {
        if self.protocol == ForwardProtocol::Tcp && self.udp {
            ForwardProtocol::Both
        } else {
            self.protocol
        }
    }

    /// 单目标兼容字段实际要连接的 host：优先主控固定的 `resolved_ip`，
    /// 没有时回退 `target_host` 自行解析（旧主控 / 解析失败）。
    ///
    /// `targets` 非空时这个字段没有意义，必须改用每个
    /// [`ForwardTarget::connect_host`]。
    pub fn single_target_connect_host(&self) -> &str {
        self.resolved_ip
            .as_deref()
            .unwrap_or(self.target_host.as_str())
    }
}

/// 转发引擎。
///
/// `native` 是 Agent 自带的 TCP 监听（[`DesiredForward`] 里的实现）；
/// `realm` 交给受管的 realm 子进程（`realm -c <config>`）；哪些协议监听
/// 由 [`DesiredForward::protocol`] 决定（`both` 写 `use_udp = true`，
/// `tcp` 写 `use_udp = false`，`udp` 被主控拒绝）。
///
/// 存储与 API 里的字符串值就是这里的 snake_case 名字，两侧必须保持一致。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ForwardEngine {
    /// Agent 自己监听并转发（默认，行为与旧版本一致）。
    #[default]
    Native,
    /// 外接 realm 子进程。
    Realm,
    /// 内核 nftables DNAT（需要 root / CAP_NET_ADMIN）。
    Nftables,
    /// P16 自研 TLS 隧道（帧中继，自有 CA）。
    Tunnel,
}

impl ForwardEngine {
    /// 把数据库/API 里的引擎名映射成协议枚举。
    ///
    /// 认 `realm` / `nftables`，其余（含未知值与空串）一律按 `native` 处理：
    /// 写路径已由领域层严格校验，读路径的兜底必须保证旧数据仍能下发。
    pub fn from_name(raw: &str) -> Self {
        match raw.trim() {
            "realm" => Self::Realm,
            "nftables" => Self::Nftables,
            "tunnel" => Self::Tunnel,
            _ => Self::Native,
        }
    }
}

/// 一个候选目标：某台服务器的地址与端口。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ForwardTarget {
    pub host: String,
    pub port: i64,
    /// 用于把运行状态回报给主控（哪个成员在接流量）。
    #[serde(default)]
    pub server_id: String,
    /// 主控在期望态渲染时解析并固定的 IP 字面量（协议 36 起）。
    ///
    /// `Some(ip)` = 主控解析 `host` 得到的地址（优先 IPv4，否则第一个地址），
    /// Agent 应直接连这个 IP、不再做 DNS 解析；`None` = 主控解析失败 / 旧主控
    /// 未下发，Agent 回退用 `host` 自行解析。旧 Agent 会忽略这个未知字段，
    /// 字段纯增量、不需要版本门禁。`None` 时序列化省略键。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_ip: Option<String>,
    /// 加权选路里的相对权重（1–100，缺省 1）。
    ///
    /// 协议 27 起下发；旧 Agent 的 serde 会忽略这个不认识的字段，因此
    /// **只有** `strategy = weighted` 才会让旧 Agent 解析失败。主控在
    /// 保存/下发两条路径上都做了版本门禁，不会把 `weighted` 发给旧 Agent。
    #[serde(default = "default_target_weight")]
    pub weight: u32,
}

impl ForwardTarget {
    /// 实际要连接的 host：优先主控固定的 `resolved_ip`，没有时回退 `host`
    /// 自行解析（旧主控 / 解析失败）。
    pub fn connect_host(&self) -> &str {
        self.resolved_ip.as_deref().unwrap_or(self.host.as_str())
    }
}

/// `ForwardTarget.weight` 的缺省值：1（等权）。
pub const fn default_target_weight() -> u32 {
    1
}

/// 组内选路策略。Agent 侧按连接执行。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ForwardStrategy {
    /// 按顺序轮流（默认）。
    #[default]
    RoundRobin,
    /// 主备：总是用第一个可用的，前面的通了就换回来。
    Failover,
    /// 只选当前探测延迟最低的，全部不通时按顺序回退。
    LowestLatency,
    /// 按客户端 IP 做一致性哈希，同一来源尽量落到同一台。
    IpHashed,
    /// 按成员 `weight` 做平滑加权随机（协议 27 起）。
    ///
    /// 不是朴素独立随机：每个权重窗口内按权重精确分块后再洗牌，短期不会
    /// 连续压到同一台，长期比例收敛到权重占比（不是严格逐次比例）。
    Weighted,
    /// 选当前活跃连接数最少的成员，平局按轮询（协议 27 起）。
    LeastConn,
}

impl ForwardStrategy {
    /// 是否会用到 [`ForwardTarget::weight`]。只有加权策略读取权重。
    pub const fn uses_weight(self) -> bool {
        matches!(self, Self::Weighted)
    }

    /// 是否只有协议 27+ 的 Agent 才认识。
    ///
    /// 主控的保存/下发门禁与前端提示都以它为准；不要在各处手写变体列表。
    pub const fn requires_agent_v27(self) -> bool {
        matches!(self, Self::Weighted | Self::LeastConn)
    }
}

/// Agent 回报的转发运行状态（心跳里带）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ForwardStatus {
    pub id: String,
    /// 监听是否成功。与 `target_ok` 是两件事：端口绑上了不等于目标可达。
    pub listening: bool,
    /// 监听失败的原因（端口被占用等）；正常时为空串。
    #[serde(default)]
    pub error: String,
    /// 目标 TCP 探测结果。`None` = 本轮尚未探测 / 旧 Agent 不认识该字段。
    #[serde(default)]
    pub target_ok: Option<bool>,
    /// 加密链路的握手失败原因（`None` = 未探测或成功）。
    ///
    /// 只对带 `remote_transport = "tls;sni=…"` 的 realm 规则填写；值是稳定的
    /// 英文短串（`tcp_connect_failed` / `cert_expired` / `unknown_issuer` /
    /// `name_mismatch` / `handshake_failed` / `timeout`），由主控/前端翻译，
    /// 不带 rustls 的 Debug 文本。旧 Agent 不认识该字段时为 `None`。
    #[serde(default)]
    pub target_error: Option<String>,
    /// 逐目标 TCP 握手探测结果。
    ///
    /// 每个元素对应这条规则的一个 target（`server_id` 来自
    /// [`ForwardTarget::server_id`]）。空数组 = 本轮没有探测（旧 Agent、
    /// UDP 规则、nftables 引擎），主控必须把链路延迟显示成 null 而不是 0。
    /// 失败的目标也要出现在数组里（`ok = false`、`latency_ms = None`），
    /// 这样主控才能区分「探了但不可达」与「根本没探」。
    #[serde(default)]
    pub targets: Vec<TargetProbe>,
    /// 这条规则自监听启动以来从客户端方向收到的字节数（累计值）。
    ///
    /// `None` = 该引擎/协议没有数据源（realm、native 的 UDP-only 规则）或
    /// 旧 Agent 根本没上报。**绝不能把未知写成 0**：0 只表示「确实累计了 0 字节」。
    /// 目前 native 只统计 TCP accept 循环里的字节；nftables 只统计 DNAT 规则
    /// 入方向的计数。单位是字节。
    #[serde(default)]
    pub traffic_in: Option<u64>,
    /// 这条规则自监听启动以来发回客户端方向的字节数（累计值）。
    ///
    /// nftables 的 DNAT counter 只看到一个方向，因此该字段为 `None`；
    /// 只有 native 的 TCP 双向拷贝能同时给出两个方向。
    #[serde(default)]
    pub traffic_out: Option<u64>,
    /// 自监听启动以来对**每个目标**做的 TCP 探测累计次数（协议 26 起）。
    ///
    /// 主控用相邻两次心跳的差值算出「这一段窗口内探了多少次」，再和
    /// `probe_failures` 的差值一起聚合成可用率 / 丢包近似。
    /// `None` = 旧 Agent、该规则不做目标探测（UDP / 仅 UDP 协议）或还没探过；
    /// 绝不能把未知写成 0。
    #[serde(default)]
    pub probe_attempts: Option<u64>,
    /// 上述探测中失败（含超时）的累计次数。
    ///
    /// 失败率 = `Δprobe_failures / Δprobe_attempts`，是**探测失败率**，
    /// 只近似丢包（真实丢包率需要业务报文统计，见 docs/TELEMETRY.md）。
    /// `None` = 未知，绝不等于 0。
    #[serde(default)]
    pub probe_failures: Option<u64>,
}

/// 一个目标最近一轮 TCP 握手探测的结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct TargetProbe {
    /// 目标服务器 id；旧主控的单目标兼容格式没有它（空串）。
    pub server_id: String,
    /// 这一轮 TCP 握手是否成功。
    pub ok: bool,
    /// TCP 握手往返毫秒数；失败 / 旧 Agent 未记录时为 `None`，绝不能是 0。
    #[serde(default)]
    pub latency_ms: Option<u32>,
    /// 这一轮该目标是否是 Agent 的**当前选中**（协议 30 起）。
    ///
    /// 只对 `failover` / `lowest_latency` 且存在确定答案时上报：同一条规则的
    /// 探测数组里至多一个 `Some(true)`，其余 `Some(false)`。轮询 / 哈希 /
    /// 加权 / 最少连接没有单一选中项，以及旧 Agent 不认识该字段，一律 `None`
    /// （`null` 与缺键都表示「未知」，不能当成 `false`）。
    ///
    /// 键只在有答案时出现（`None` 直接省略），旧主控会忽略未知键。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
}

/// 期望态里的单个节点（仅 Agent 生成 tc 规则需要的字段）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesiredNode {
    pub id: String,
    pub tag: String,
    pub port: i64,
    /// 节点带宽上限（kbps）；`0` = 不限。
    #[serde(default)]
    pub bandwidth_kbps: i64,
}

/// 主控下发的 Agent 自升级计划。
///
/// 它仍然属于「期望态」：Agent 每次收敛都会比较 `version` 与自身版本，
/// 只有目标版本更新时才执行一次，重复下发是幂等的。
/// 所有 URL 指向主控中转（`/api/agent/release/...`），由主控负责回源 GitHub 并缓存，
/// 这样内网机器不直连 GitHub 也能升级。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentUpgradePlan {
    pub version: String,
    pub asset_url: String,
    pub sums_url: String,
    pub sig_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManagedFile {
    pub path: String,
    pub content: String,
    #[serde(default)]
    pub mode: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyResult {
    pub version: i64,
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
}

/// 按用户凭据（Xray email）聚合的增量；采集时已冻结加权倍率。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrafficDelta {
    pub email: String,
    pub uplink: u64,
    pub downlink: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrafficReport {
    /// 单调递增，主控用 (server_id, seq) 去重
    pub seq: u64,
    /// Agent 每次启动生成，用于识别 xray 计数器重置
    pub boot_id: String,
    pub deltas: Vec<TrafficDelta>,
}

/// Agent 每秒发送一次的轻量网卡计数帧（协议 33 起）。
///
/// 与 15 秒心跳里的 `net_rx_bytes` / `net_tx_bytes` / `net_at` **同源**
/// （都来自 `/proc/net/dev` 的非 `lo` 网卡累计计数），但频率是 1 秒一次：
/// 主控只把它用于公开页的实时速率，**不写数据库**。
///
/// 旧 Agent 不会发送该消息；旧主控会忽略不认识的 variant。新主控对只发心跳
/// 的旧 Agent 继续用 15 秒心跳计数兜底算速率，公开页不会因此变成空白。
///
/// `at` 是采集时刻（Unix 秒），必须与两个计数来自同一次读取；读取失败时
/// Agent 直接不发帧，绝不发 `0`（0 会被读成「没有流量」）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct NetSample {
    /// 采集时刻（Unix 秒）。
    pub at: i64,
    /// 所有非 `lo` 网卡的累计接收字节。
    pub rx_bytes: u64,
    /// 所有非 `lo` 网卡的累计发送字节。
    pub tx_bytes: u64,
}

/// Agent 上报的「替换前升级失败」原因（协议 39）。
///
/// 只描述下载 / 签名 / 校验 / 暂存等**尚未替换二进制**的失败：成功、目标版本
/// 变化或计划清除后 Agent 不再上报旧错误。主控只把它写到仍为 pending 且目标
/// 版本匹配的升级记录上，不提前把 pending 判失败。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct AgentUpgradeFailure {
    /// 失败的目标版本（Agent 期望态里的 `AgentUpgradePlan.version`）。
    pub version: String,
    /// 可读错误文本（下载 / 校验 / 暂存失败原因）。
    pub error: String,
    /// 距离下一次自动重试还有多少秒；`0` = 立即重试或已无等待窗口。
    #[serde(default)]
    pub retry_after_secs: u64,
}

/// Agent 运行期错误快照（协议 39）。
///
/// Agent 在心跳 tick（或升级失败 / tc 状态变化）时按需带上：有升级失败或
/// tc 错误时才发送，且同一连接内只在内容变化时重复，重连后会重新发送；
/// 没有错误时不发空帧。旧主控不认识 `runtime_report` variant，会把它当
/// 未知消息忽略（只记日志），不会断开连接；旧 Agent 不发。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct RuntimeReport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upgrade_failure: Option<AgentUpgradeFailure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tc_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentMessage {
    Hello(AgentHello),
    Heartbeat(Heartbeat),
    ApplyResult(ApplyResult),
    Traffic(TrafficReport),
    /// 1 秒一次的实时网卡计数（协议 33）。旧 Agent 不发。
    NetSample(NetSample),
    /// 运行期错误上报（协议 39）：升级替换前失败原因与 tc 错误。
    ///
    /// 纯增量 variant：旧 Agent 不发，旧主控会把未知 variant 当不可解析消息
    /// 忽略（只记 warn），连接继续；没有错误时 Agent 不发空帧。
    RuntimeReport(RuntimeReport),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MasterMessage {
    Ack(ServerAck),
    Desired(DesiredState),
    Ping,
    /// 流量上报已提交（或该 `(boot_id, seq)` 已经提交过）的确认（协议 35）。
    ///
    /// 只在主控事务**提交成功后**发送；落库失败/回滚时不发。`boot_id` 与
    /// `seq` 原样回显 Agent 的上报，Agent 只推进匹配的那一份 pending。
    /// 旧 Agent 不认识这个 variant，会把它当成未知消息忽略。
    TrafficAck {
        boot_id: String,
        seq: u64,
    },
    /// 握手失败等致命错误：Agent 应记录并退出重试
    Error {
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_messages_roundtrip() {
        let msg = AgentMessage::Hello(AgentHello {
            token: "t".into(),
            hostname: "hk-1".into(),
            agent_version: "0.1.0".into(),
            xray_mode: "external".into(),
            capabilities: vec!["xray".into()],
            instance_id: None,
            boot_id: None,
        });
        let json = serde_json::to_string(&msg).unwrap();
        assert!(json.contains("\"type\":\"hello\""));
        let back: AgentMessage = serde_json::from_str(&json).unwrap();
        assert!(matches!(back, AgentMessage::Hello(_)));
    }

    /// 协议 38：实例身份字段是纯增量。旧 Agent 的 Hello 没有这两个字段，
    /// 必须照旧解析成 `None`（走 legacy hostname-only 路径）；新 Agent 的
    /// `instance_id`（持久化）与 `boot_id`（进程级）必须原样往返。
    #[test]
    fn agent_hello_identity_roundtrips_and_legacy_hello_still_parses() {
        let old = r#"{
            "type": "hello",
            "token": "t",
            "hostname": "hk-1",
            "agent_version": "0.19.13",
            "xray_mode": "external",
            "capabilities": ["xray"]
        }"#;
        let parsed: AgentMessage = serde_json::from_str(old).unwrap();
        let AgentMessage::Hello(hello) = parsed else {
            panic!("旧 Hello 必须仍然解析为 Hello");
        };
        assert_eq!(hello.instance_id, None);
        assert_eq!(hello.boot_id, None);

        let new = AgentMessage::Hello(AgentHello {
            token: "t".into(),
            hostname: "hk-1".into(),
            agent_version: "0.19.15".into(),
            xray_mode: "external".into(),
            capabilities: vec!["xray".into()],
            instance_id: Some("11111111-1111-4111-8111-111111111111".into()),
            boot_id: Some("22222222-2222-4222-8222-222222222222".into()),
        });
        let value = serde_json::to_value(&new).unwrap();
        assert_eq!(value["instance_id"], "11111111-1111-4111-8111-111111111111");
        assert_eq!(value["boot_id"], "22222222-2222-4222-8222-222222222222");
        let back: AgentMessage = serde_json::from_value(value).unwrap();
        let AgentMessage::Hello(back) = back else {
            panic!("新 Hello 必须往返为 Hello");
        };
        assert_eq!(
            back.instance_id.as_deref(),
            Some("11111111-1111-4111-8111-111111111111")
        );
        assert_eq!(
            back.boot_id.as_deref(),
            Some("22222222-2222-4222-8222-222222222222")
        );
    }

    /// `None` 必须省略键：旧 Agent 的 Hello JSON 形状不变。
    #[test]
    fn agent_hello_without_identity_serializes_the_legacy_shape() {
        let hello = AgentHello {
            token: "t".into(),
            hostname: "hk-1".into(),
            agent_version: "0.19.13".into(),
            xray_mode: "external".into(),
            capabilities: Vec::new(),
            instance_id: None,
            boot_id: None,
        };
        let value = serde_json::to_value(&hello).unwrap();
        assert!(value.get("instance_id").is_none(), "{value}");
        assert!(value.get("boot_id").is_none(), "{value}");
    }

    /// 协议 33：每秒网卡帧必须与既有消息用同一套 `type` tag，
    /// 三个字段原样往返，旧 Agent 的 Hello / Heartbeat 仍能正常解析。
    #[test]
    fn net_sample_roundtrips_as_agent_message() {
        let msg = AgentMessage::NetSample(NetSample {
            at: 1_763_000_001,
            rx_bytes: 12_345,
            tx_bytes: 67_890,
        });
        let json = serde_json::to_string(&msg).unwrap();
        assert!(json.contains("\"type\":\"net_sample\""), "{json}");
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["at"], 1_763_000_001);
        assert_eq!(value["rx_bytes"], 12_345);
        assert_eq!(value["tx_bytes"], 67_890);

        let back: AgentMessage = serde_json::from_str(&json).unwrap();
        match back {
            AgentMessage::NetSample(sample) => assert_eq!(
                sample,
                NetSample {
                    at: 1_763_000_001,
                    rx_bytes: 12_345,
                    tx_bytes: 67_890,
                }
            ),
            other => panic!("反序列化成了错误的消息：{other:?}"),
        }

        // 旧 Agent 不发这个帧；它们的旧消息形状必须保持可解析。
        let old = r#"{"type":"heartbeat","seq":1,"protocol_version":32,"uptime_secs":9,"load1":0.0,"mem_used":0,"mem_total":0,"disk_used":0,"disk_total":0,"xray_running":true,"nginx_running":false}"#;
        let parsed: AgentMessage = serde_json::from_str(old).unwrap();
        assert!(matches!(parsed, AgentMessage::Heartbeat(_)));
    }

    /// 协议 35：确认消息沿用现有 `type` tag，`boot_id`/`seq` 原样往返；
    /// 旧 Agent 的 MasterMessage 里没有这个 variant，反序列化会走未知消息分支
    /// （Agent 只记 warn），旧 Agent 上报的 JSON 本身完全不变。
    #[test]
    fn traffic_ack_roundtrips_and_stays_additive() {
        let msg = MasterMessage::TrafficAck {
            boot_id: "boot-1".into(),
            seq: 42,
        };
        let json = serde_json::to_string(&msg).unwrap();
        assert!(json.contains("\"type\":\"traffic_ack\""), "{json}");
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["boot_id"], "boot-1");
        assert_eq!(value["seq"], 42);

        let back: MasterMessage = serde_json::from_str(&json).unwrap();
        match back {
            MasterMessage::TrafficAck { boot_id, seq } => {
                assert_eq!(boot_id, "boot-1");
                assert_eq!(seq, 42);
            }
            other => panic!("反序列化成了错误的消息：{other:?}"),
        }

        // 旧 Agent 的流量上报没有新增字段，形状不变。
        let old = r#"{"type":"traffic","seq":7,"boot_id":"boot-1","deltas":[{"email":"a@b","uplink":1,"downlink":2}]}"#;
        assert!(matches!(
            serde_json::from_str::<AgentMessage>(old).unwrap(),
            AgentMessage::Traffic(_)
        ));
    }

    /// 协议 39：RuntimeReport 是纯增量 Agent→Master 消息。完整形态原样往返，
    /// 缺字段按 `None` / `0` 兜底，旧 Agent 的既有消息形状不变。
    #[test]
    fn runtime_report_roundtrips_and_stays_additive() {
        let msg = AgentMessage::RuntimeReport(RuntimeReport {
            upgrade_failure: Some(AgentUpgradeFailure {
                version: "0.21.0".into(),
                error: "下载校验失败：sha256 mismatch".into(),
                retry_after_secs: 30,
            }),
            tc_error: Some("tc qdisc show failed".into()),
        });
        let json = serde_json::to_string(&msg).unwrap();
        assert!(json.contains("\"type\":\"runtime_report\""), "{json}");
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["upgrade_failure"]["version"], "0.21.0");
        assert_eq!(value["upgrade_failure"]["retry_after_secs"], 30);
        assert_eq!(value["tc_error"], "tc qdisc show failed");

        let back: AgentMessage = serde_json::from_str(&json).unwrap();
        match back {
            AgentMessage::RuntimeReport(report) => {
                assert_eq!(report.upgrade_failure.as_ref().unwrap().version, "0.21.0");
                assert_eq!(
                    report.upgrade_failure.as_ref().unwrap().retry_after_secs,
                    30
                );
                assert_eq!(report.tc_error.as_deref(), Some("tc qdisc show failed"));
            }
            other => panic!("反序列化成了错误的消息：{other:?}"),
        }

        // 字段全部可选：只带 tc_error / 只带升级失败 / 空对象都必须能解析。
        let only_tc: RuntimeReport = serde_json::from_str(r#"{"tc_error":"boom"}"#).unwrap();
        assert!(only_tc.upgrade_failure.is_none());
        assert_eq!(only_tc.tc_error.as_deref(), Some("boom"));
        let only_upgrade: RuntimeReport = serde_json::from_str(
            r#"{"upgrade_failure":{"version":"1.2.3","error":"download failed"}}"#,
        )
        .unwrap();
        assert_eq!(
            only_upgrade
                .upgrade_failure
                .as_ref()
                .unwrap()
                .retry_after_secs,
            0,
            "旧 / 精简 JSON 缺少 retry_after_secs 时必须按 0 解析"
        );
        let empty: RuntimeReport = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, RuntimeReport::default());
        // None 字段省略键：没有错误时不产生空壳键。
        let empty_json =
            serde_json::to_string(&AgentMessage::RuntimeReport(RuntimeReport::default())).unwrap();
        assert!(!empty_json.contains("upgrade_failure"), "{empty_json}");
        assert!(!empty_json.contains("tc_error"), "{empty_json}");

        // 旧 Agent 的既有消息形状保持不变、照常解析。
        let old_heartbeat = r#"{"type":"heartbeat","seq":1,"protocol_version":38,"uptime_secs":9,"load1":0.0,"mem_used":0,"mem_total":0,"disk_used":0,"disk_total":0,"xray_running":true,"nginx_running":false}"#;
        assert!(matches!(
            serde_json::from_str::<AgentMessage>(old_heartbeat).unwrap(),
            AgentMessage::Heartbeat(_)
        ));
    }

    /// 旧主控（协议 38）的 `AgentMessage` 没有 `runtime_report`：serde 遇到未知
    /// variant 返回 Err，主控只记 warn 并忽略该帧，连接继续。这里用只含旧
    /// variant 的镜像枚举模拟旧主控，确认新帧不会破坏旧消息解析。
    #[test]
    fn legacy_master_ignores_runtime_report_unknown_variant() {
        #[derive(Debug, Deserialize)]
        #[serde(tag = "type", rename_all = "snake_case")]
        enum LegacyAgentMessage {
            Hello,
            Heartbeat(Box<Heartbeat>),
            ApplyResult,
            Traffic,
            NetSample,
        }

        let report = serde_json::to_string(&AgentMessage::RuntimeReport(RuntimeReport {
            upgrade_failure: None,
            tc_error: Some("tc boom".into()),
        }))
        .unwrap();
        assert!(
            serde_json::from_str::<LegacyAgentMessage>(&report).is_err(),
            "旧主控不认识 runtime_report，只能走「未知消息忽略」分支"
        );
        let old = r#"{"type":"heartbeat","seq":1,"protocol_version":38,"uptime_secs":9,"load1":0.0,"mem_used":0,"mem_total":0,"disk_used":0,"disk_total":0,"xray_running":true,"nginx_running":false}"#;
        match serde_json::from_str::<LegacyAgentMessage>(old).unwrap() {
            LegacyAgentMessage::Heartbeat(hb) => assert_eq!(hb.seq, 1),
            other => panic!("新增 variant 不能影响旧主控对旧消息的解析：{other:?}"),
        }
    }

    #[test]
    fn desired_state_carries_raw_xray_json() {
        let state = MasterMessage::Desired(DesiredState {
            version: 7,
            xray: serde_json::json!({"inbounds": [], "outbounds": []}),
            files: vec![],
            agent_upgrade: None,
            nodes: vec![],
            forwards: vec![],
        });
        let json = serde_json::to_string(&state).unwrap();
        let back: MasterMessage = serde_json::from_str(&json).unwrap();
        match back {
            MasterMessage::Desired(d) => assert_eq!(d.version, 7),
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn forward_status_target_ok_is_optional_for_old_agents() {
        // 旧 Agent 的 JSON 没有 target_ok / target_error：反序列化必须是 None，而不是报错。
        let old = r#"{"id":"fwd-1","listening":true,"error":""}"#;
        let status: ForwardStatus = serde_json::from_str(old).unwrap();
        assert_eq!(status.target_ok, None);
        assert_eq!(
            status.target_error, None,
            "旧 Agent 没有 target_error 时必须解析为 None（主控落 NULL）"
        );
        assert!(
            status.targets.is_empty(),
            "旧 Agent 没有 targets 时必须解析成空数组（未探测，不是 0ms）"
        );

        // 新 Agent 上报的目标可达性与 listening 相互独立。
        let new = ForwardStatus {
            id: "fwd-2".into(),
            listening: true,
            error: String::new(),
            target_ok: Some(false),
            target_error: Some("cert_expired".into()),
            targets: Vec::new(),
            traffic_in: Some(1024),
            traffic_out: Some(2048),
            probe_attempts: None,
            probe_failures: None,
        };
        let json = serde_json::to_value(&new).unwrap();
        assert_eq!(json["listening"], true);
        assert_eq!(json["target_ok"], false);
        assert_eq!(json["target_error"], "cert_expired");
        let back: ForwardStatus = serde_json::from_value(json).unwrap();
        assert_eq!(back, new, "新字段必须能往返");
    }

    /// 握手成功 / 未探测时 `target_error` 序列化成 null（与 target_ok 一致），
    /// 主控反序列化后仍是 None，不能变成空串。
    #[test]
    fn forward_status_target_error_serializes_null_when_none() {
        let status = ForwardStatus {
            id: "fwd-3".into(),
            listening: true,
            error: String::new(),
            target_ok: Some(true),
            target_error: None,
            targets: Vec::new(),
            traffic_in: None,
            traffic_out: None,
            probe_attempts: None,
            probe_failures: None,
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["target_error"], serde_json::Value::Null, "{json}");
        let back: ForwardStatus = serde_json::from_value(json).unwrap();
        assert_eq!(back.target_error, None);
    }

    #[test]
    fn forward_udp_defaults_to_false_for_old_masters() {
        assert_eq!(
            PROTOCOL_VERSION, 39,
            "RuntimeReport 是线协议增量，必须升协议版本"
        );
        assert_eq!(
            RUNTIME_REPORT_PROTOCOL_VERSION, 39,
            "主控从协议 39 起识别 Agent 运行期错误上报 RuntimeReport"
        );
        assert_eq!(
            AGENT_IDENTITY_PROTOCOL_VERSION, 38,
            "主控从协议 38 起识别 Agent 持久化 instance_id 与进程级 boot_id"
        );
        assert_eq!(
            TRAFFIC_ACK_PROTOCOL_VERSION, 35,
            "主控从协议 35 起才对流量上报回确认"
        );
        assert_eq!(
            TARGET_PIN_PROTOCOL_VERSION, 36,
            "主控从协议 36 起才在期望态里固定 DNS 解析结果"
        );
        assert_eq!(
            TUNNEL_PIN_PROTOCOL_VERSION, 37,
            "主控从协议 37 起才在期望态里固定隧道 remote 的 DNS 解析结果"
        );
        assert_eq!(
            NFTABLES_MULTI_TARGET_PROTOCOL_VERSION, 29,
            "nftables 多目标从协议 29 开始支持"
        );
        assert_eq!(
            PROXY_PROTOCOL_VERSION, 28,
            "PROXY protocol v2 从协议 28 开始支持"
        );
        assert_eq!(
            CHAIN_STRATEGY_PROTOCOL_VERSION, 27,
            "新策略与 ForwardTarget.weight 从协议 27 开始支持"
        );
        assert_eq!(
            TUNNEL_MULTIHOP_PROTOCOL_VERSION, 24,
            "3–6 跳隧道从协议 24 开始支持"
        );
        assert_eq!(
            TUNNEL_SECURITY_PROTOCOL_VERSION, 20,
            "隧道安全封装从协议 20 开始支持"
        );
        assert_eq!(
            TUNNEL_UDP_PROTOCOL_VERSION, 21,
            "隧道 UDP 中继从协议 21 开始支持"
        );
        assert_eq!(
            TUNNEL_NOISE_UDP_PROTOCOL_VERSION, 25,
            "Noise + UDP 从协议 25 开始支持"
        );
        assert_eq!(UDP_PROTOCOL_VERSION, 16, "仅 UDP 从协议 16 开始支持");
        // 能力版本映射必须随协议演进单调递增，且都已被当前协议覆盖：
        // 隧道安全封装(20) < 隧道 UDP(21) < 多跳(24) < Noise+UDP(25) <= 当前协议。
        const {
            assert!(
                TUNNEL_SECURITY_PROTOCOL_VERSION < TUNNEL_UDP_PROTOCOL_VERSION
                    && TUNNEL_UDP_PROTOCOL_VERSION < TUNNEL_MULTIHOP_PROTOCOL_VERSION
                    && TUNNEL_MULTIHOP_PROTOCOL_VERSION < TUNNEL_NOISE_UDP_PROTOCOL_VERSION
                    && TUNNEL_NOISE_UDP_PROTOCOL_VERSION <= PROTOCOL_VERSION,
                "隧道能力门禁版本必须单调递增且不高于当前 PROTOCOL_VERSION"
            );
        }

        // 旧主控的 JSON 没有 udp：必须解析成 false，也就是「只监听 TCP」，
        // 升级 Agent 不能因此凭空多开一个 UDP 端口。
        let old = r#"{
            "id": "fwd-1",
            "listen_port": 8443,
            "target_host": "10.0.0.8",
            "target_port": 443,
            "targets": [],
            "strategy": "round_robin",
            "engine": "native"
        }"#;
        let forward: DesiredForward = serde_json::from_str(old).unwrap();
        assert!(!forward.udp, "旧主控不下发 udp 时必须按 false 处理");
        assert_eq!(
            forward.protocol,
            ForwardProtocol::Tcp,
            "旧主控没有 protocol 时必须解析成 tcp"
        );
        assert_eq!(forward.effective_protocol(), ForwardProtocol::Tcp);
        // 旧主控没有 transport 字段：必须解析成「明文 + 不关 UDP」，
        // 升级 Agent 不能因此改变任何既有明文规则的行为。
        assert_eq!(forward.listen_transport, None);
        assert_eq!(forward.remote_transport, None);
        assert!(!forward.disable_udp);
        assert!(
            !forward.proxy_protocol,
            "旧主控不下发 proxy_protocol 时必须按 false 处理，不能偷偷开启"
        );

        // 新主控显式开启时按布尔值往返，不能丢字段。
        let enabled = DesiredForward {
            udp: true,
            ..forward
        };
        let json = serde_json::to_value(&enabled).unwrap();
        assert_eq!(json["udp"], true);
        let back: DesiredForward = serde_json::from_value(json).unwrap();
        assert_eq!(back, enabled);
        assert_eq!(
            back.effective_protocol(),
            ForwardProtocol::Both,
            "旧主控 udp=true 必须继续表示两种协议都开"
        );
    }

    #[test]
    fn forward_protocol_defaults_to_tcp_and_roundtrips() {
        let old = r#"{
            "id": "fwd-1",
            "listen_port": 8443,
            "target_host": "10.0.0.8",
            "target_port": 443,
            "targets": [],
            "strategy": "round_robin",
            "engine": "native"
        }"#;
        let forward: DesiredForward = serde_json::from_str(old).unwrap();
        assert_eq!(ForwardProtocol::default(), ForwardProtocol::Tcp);
        assert_eq!(forward.protocol, ForwardProtocol::Tcp);
        assert_eq!(ForwardProtocol::from_name(" tcp "), ForwardProtocol::Tcp);
        assert_eq!(ForwardProtocol::from_name("udp"), ForwardProtocol::Udp);
        assert_eq!(ForwardProtocol::from_name("both"), ForwardProtocol::Both);
        assert_eq!(
            ForwardProtocol::from_name("wireguard"),
            ForwardProtocol::Tcp,
            "未知值必须保守回落 tcp"
        );
        assert_eq!(ForwardProtocol::Tcp.as_str(), "tcp");

        for protocol in [
            ForwardProtocol::Tcp,
            ForwardProtocol::Udp,
            ForwardProtocol::Both,
        ] {
            let spec = DesiredForward {
                protocol,
                ..forward.clone()
            };
            let json = serde_json::to_value(&spec).unwrap();
            assert_eq!(json["protocol"], protocol.as_str());
            let back: DesiredForward = serde_json::from_value(json).unwrap();
            assert_eq!(back.protocol, protocol);
            assert_eq!(back, spec);
            assert_eq!(back.effective_protocol(), protocol);
        }

        assert!(ForwardProtocol::Tcp.allows_tcp());
        assert!(!ForwardProtocol::Tcp.allows_udp());
        assert!(!ForwardProtocol::Udp.allows_tcp());
        assert!(ForwardProtocol::Udp.allows_udp());
        assert!(ForwardProtocol::Both.allows_tcp());
        assert!(ForwardProtocol::Both.allows_udp());
    }

    #[test]
    fn hop_transport_fields_roundtrip_and_stay_optional() {
        let mut forward: DesiredForward = serde_json::from_str(
            r#"{
                "id": "chain-c1-1",
                "listen_port": 30002,
                "target_host": "10.0.0.3",
                "target_port": 30003,
                "targets": [],
                "strategy": "round_robin",
                "engine": "realm"
            }"#,
        )
        .unwrap();
        assert_eq!(forward.listen_transport, None);
        assert_eq!(forward.remote_transport, None);
        assert!(!forward.disable_udp);

        forward.listen_transport = Some(
            "tls;cert=/usr/local/etc/xray/certs/c1.pem;key=/usr/local/etc/xray/certs/c1.key".into(),
        );
        forward.remote_transport = Some("tls;sni=hop2.example.com".into());
        forward.disable_udp = true;

        let json = serde_json::to_value(&forward).unwrap();
        assert_eq!(json["disable_udp"], true);
        assert_eq!(json["remote_transport"], "tls;sni=hop2.example.com");
        assert_eq!(
            json["listen_transport"],
            forward.listen_transport.clone().unwrap()
        );
        let back: DesiredForward = serde_json::from_value(json).unwrap();
        assert_eq!(back, forward);
    }

    /// 逐目标探测结果只加字段：旧 Agent 报文解析成空数组，新报文原样往返，
    /// 失败的延迟必须是 null（而不是 0ms）。
    #[test]
    fn forward_status_carries_per_target_probes() {
        let old = r#"{"id":"fwd-1","listening":true,"error":"","target_ok":true}"#;
        let status: ForwardStatus = serde_json::from_str(old).unwrap();
        assert!(status.targets.is_empty(), "旧 Agent 没有 targets 字段");

        let status = ForwardStatus {
            id: "fwd-2".into(),
            listening: true,
            error: String::new(),
            target_ok: Some(true),
            target_error: None,
            targets: vec![
                TargetProbe {
                    server_id: "srv-a".into(),
                    ok: true,
                    latency_ms: Some(23),
                    active: None,
                },
                TargetProbe {
                    server_id: "srv-b".into(),
                    ok: false,
                    latency_ms: None,
                    active: None,
                },
            ],
            traffic_in: None,
            traffic_out: None,
            probe_attempts: None,
            probe_failures: None,
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["targets"][0]["server_id"], "srv-a");
        assert_eq!(json["targets"][0]["latency_ms"], 23);
        assert_eq!(
            json["targets"][1]["latency_ms"],
            serde_json::Value::Null,
            "失败目标不能把延迟写成 0"
        );
        let back: ForwardStatus = serde_json::from_value(json).unwrap();
        assert_eq!(back, status, "逐目标探测结果必须能往返");
    }

    /// `active` 是协议 30 新增的可选字段：旧 Agent 无键 / 显式 null 都解析成
    /// None，Some(true) 能往返，None 不输出键（与旧 Agent 报文逐字节一致）。
    #[test]
    fn target_probe_active_is_optional_and_roundtrips() {
        let old = r#"{"server_id":"srv-a","ok":true,"latency_ms":17}"#;
        let probe: TargetProbe = serde_json::from_str(old).unwrap();
        assert_eq!(
            probe.active, None,
            "旧 Agent 没有 active 键时必须解析为 None"
        );

        let explicit_null = r#"{"server_id":"srv-a","ok":true,"latency_ms":17,"active":null}"#;
        let probe: TargetProbe = serde_json::from_str(explicit_null).unwrap();
        assert_eq!(probe.active, None, "显式 null 同样表示未知");

        let active = TargetProbe {
            server_id: "srv-b".into(),
            ok: true,
            latency_ms: Some(5),
            active: Some(true),
        };
        let json = serde_json::to_value(&active).unwrap();
        assert_eq!(json["active"], true);
        let back: TargetProbe = serde_json::from_value(json).unwrap();
        assert_eq!(back, active, "active 必须能往返");

        let inactive = TargetProbe {
            server_id: "srv-c".into(),
            ok: true,
            latency_ms: Some(6),
            active: None,
        };
        let json = serde_json::to_value(&inactive).unwrap();
        assert!(
            json.get("active").is_none(),
            "None 不能输出 active 键（旧主控/旧 Agent 报文保持不变）：{json}"
        );
    }

    /// 每跳流量是可选字段：旧 Agent 不上报时必须是 None（主控落 NULL），
    /// 新 Agent 的 0 与「没有数据源」必须能区分。
    #[test]
    fn forward_status_traffic_is_optional_and_roundtrips() {
        let old = r#"{"id":"fwd-1","listening":true,"error":"","target_ok":true}"#;
        let status: ForwardStatus = serde_json::from_str(old).unwrap();
        assert_eq!(status.traffic_in, None);
        assert_eq!(status.traffic_out, None);

        let status = ForwardStatus {
            id: "fwd-2".into(),
            listening: true,
            error: String::new(),
            target_ok: Some(true),
            target_error: None,
            targets: Vec::new(),
            traffic_in: Some(0),
            traffic_out: None,
            probe_attempts: None,
            probe_failures: None,
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["traffic_in"], 0, "0 是「已统计但确实是 0 字节」");
        assert_eq!(
            json["traffic_out"],
            serde_json::Value::Null,
            "无数据源必须是 null，不能编造 0"
        );
        let back: ForwardStatus = serde_json::from_value(json).unwrap();
        assert_eq!(back, status);

        // 未知引擎/旧 Agent 的缺省反序列化不能报错。
        let old = r#"{"id":"fwd-3","listening":false,"error":"x"}"#;
        let status: ForwardStatus = serde_json::from_str(old).unwrap();
        assert_eq!(status.traffic_in, None);
        assert_eq!(status.traffic_out, None);
    }

    #[test]
    fn old_heartbeat_without_os_fields_deserializes_as_none() {
        // 旧 Agent 的 JSON 没有 os_name / os_version / virt：
        // 必须能解析成功且保持 None，主控据此落 NULL，而不是报错或写空串。
        let old = r#"{
            "seq": 1,
            "agent_version": "0.1.0",
            "arch": "x86_64",
            "uptime_secs": 2,
            "load1": 0.1,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true
        }"#;
        let heartbeat: Heartbeat = serde_json::from_str(old).unwrap();
        assert_eq!(heartbeat.os_name, None);
        assert_eq!(heartbeat.os_version, None);
        assert_eq!(heartbeat.virt, None);
        assert_eq!(
            heartbeat.realm_available, None,
            "旧 Agent 没有 realm_available 时必须解析为 None（主控落 NULL）"
        );
        assert_eq!(
            heartbeat.realm_transport, None,
            "旧 Agent 没有 realm_transport 时必须解析为 None（未知按不支持处理）"
        );

        // 新 Agent 上报后 round-trip 不丢字段。
        let heartbeat = Heartbeat {
            os_name: Some("Debian GNU/Linux".into()),
            os_version: Some("12".into()),
            virt: Some("kvm".into()),
            realm_available: Some(true),
            realm_transport: Some(true),
            ..heartbeat
        };
        let json = serde_json::to_value(&heartbeat).unwrap();
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.os_name.as_deref(), Some("Debian GNU/Linux"));
        assert_eq!(back.os_version.as_deref(), Some("12"));
        assert_eq!(back.virt.as_deref(), Some("kvm"));
        assert_eq!(back.realm_available, Some(true));
        assert_eq!(back.realm_transport, Some(true));

        // false 是「明确没装」，与 None（未知）必须能区分。
        let not_installed = Heartbeat {
            realm_available: Some(false),
            ..heartbeat
        };
        let json = serde_json::to_value(&not_installed).unwrap();
        assert_eq!(json["realm_available"], false);
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.realm_available, Some(false));
        assert_eq!(
            back.realm_transport,
            Some(true),
            "未安装 realm 不代表 transport 能力字段被丢掉"
        );
    }

    #[test]
    fn forward_engine_defaults_to_native_for_old_masters() {
        // 旧主控的 JSON 没有 engine：必须解析成 native，行为与升级前一致。
        let old = r#"{
            "id": "fwd-1",
            "listen_port": 8443,
            "target_host": "10.0.0.8",
            "target_port": 443,
            "targets": [],
            "strategy": "round_robin"
        }"#;
        let forward: DesiredForward = serde_json::from_str(old).unwrap();
        assert_eq!(forward.engine, ForwardEngine::Native);
        assert_eq!(ForwardEngine::default(), ForwardEngine::Native);

        // 新主控显式下发 realm 时按 snake_case 往返。
        let realm = DesiredForward {
            engine: ForwardEngine::Realm,
            ..forward.clone()
        };
        let json = serde_json::to_value(&realm).unwrap();
        assert_eq!(json["engine"], "realm");
        let back: DesiredForward = serde_json::from_value(json).unwrap();
        assert_eq!(back, realm);

        // 未知值按 native 处理：读路径不能因为脏数据拒绝整份期望态。
        assert_eq!(
            ForwardEngine::from_name("  native "),
            ForwardEngine::Native,
            "允许首尾空白"
        );
        assert_eq!(
            ForwardEngine::from_name("wireguard"),
            ForwardEngine::Native,
            "未知引擎回落 native"
        );
        assert_eq!(
            ForwardEngine::from_name("realm"),
            ForwardEngine::Realm,
            "realm 必须被识别"
        );
        assert_eq!(
            ForwardEngine::from_name("tunnel"),
            ForwardEngine::Tunnel,
            "tunnel 必须被识别"
        );
    }

    /// 隧道字段是新增的可选段：旧主控报文没有它，新报文原样往返，
    /// 且引擎 `tunnel` 必须能序列化成稳定的 snake_case。
    #[test]
    fn tunnel_spec_roundtrips_and_defaults_to_none() {
        let old = r#"{
            "id": "chain-c1-0",
            "listen_port": 19401,
            "target_host": "10.0.0.2",
            "target_port": 19402,
            "targets": [],
            "strategy": "round_robin",
            "engine": "native"
        }"#;
        let forward: DesiredForward = serde_json::from_str(old).unwrap();
        assert_eq!(
            forward.tunnel, None,
            "旧主控没有 tunnel 段时必须解析成 None"
        );

        let spec = TunnelSpec {
            role: TunnelRole::Listener,
            hop_id: "c1:1".into(),
            listen: "0.0.0.0:19402".into(),
            remote: String::new(),
            security: TunnelSecurity::Tls,
            cert_pem_path: "/usr/local/etc/pierwave/tunnel/srv-b.pem".into(),
            key_pem_path: "/usr/local/etc/pierwave/tunnel/srv-b.key".into(),
            ca_pem_path: String::new(),
            hop_secret: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=".into(),
            allowed_targets: vec![TunnelTargetRule {
                host: "example.com".into(),
                ports: Some((443, 443)),
            }],
            udp: false,
            downstream: None,
            resolved_ip: None,
        };
        let mut with_tunnel = forward.clone();
        with_tunnel.engine = ForwardEngine::Tunnel;
        with_tunnel.tunnel = Some(spec.clone());
        let json = serde_json::to_value(&with_tunnel).unwrap();
        assert_eq!(json["engine"], "tunnel");
        assert_eq!(json["tunnel"]["role"], "listener");
        assert_eq!(
            json["tunnel"]["security"], "tls",
            "security 必须是稳定的 snake_case 字符串"
        );
        assert_eq!(
            json["tunnel"]["allowed_targets"][0]["ports"],
            serde_json::json!([443, 443])
        );
        // 2 跳配置逐字节不变：downstream=None 时这个键不能出现在线上 JSON。
        assert!(
            json["tunnel"].get("downstream").is_none(),
            "2 跳隧道不能出现 downstream 键：{json}"
        );
        let back: DesiredForward = serde_json::from_value(json).unwrap();
        assert_eq!(back, with_tunnel);
        assert_eq!(back.tunnel, Some(spec));

        // 旧主控没有 security：必须按 TLS 解析，行为与升级前一致。
        let old_tunnel = with_tunnel.clone();
        let mut old_json = serde_json::to_value(&old_tunnel).unwrap();
        old_json["tunnel"]
            .as_object_mut()
            .unwrap()
            .remove("security");
        let back: DesiredForward = serde_json::from_value(old_json).unwrap();
        assert_eq!(
            back.tunnel.as_ref().map(|tunnel| tunnel.security),
            Some(TunnelSecurity::Tls),
            "旧主控不下发 security 时必须默认 TLS"
        );
        assert_eq!(
            back.tunnel.as_ref().map(|tunnel| tunnel.udp),
            Some(false),
            "旧主控不下发 udp 时必须是纯 TCP 隧道"
        );

        // 新主控显式开启 UDP 时按布尔值往返，不能丢字段。
        let udp_tunnel = TunnelSpec {
            udp: true,
            ..with_tunnel.tunnel.clone().unwrap()
        };
        let json = serde_json::to_value(&udp_tunnel).unwrap();
        assert_eq!(json["udp"], true);
        let back: TunnelSpec = serde_json::from_value(json).unwrap();
        assert!(back.udp, "udp=true 必须原样往返");

        // Noise 模式原样往返；证书路径为空串是合法状态。
        let mut noise_tunnel = old_tunnel.tunnel.clone().unwrap();
        noise_tunnel.security = TunnelSecurity::Noise;
        noise_tunnel.cert_pem_path.clear();
        noise_tunnel.key_pem_path.clear();
        noise_tunnel.ca_pem_path.clear();
        let json = serde_json::to_value(&noise_tunnel).unwrap();
        assert_eq!(json["security"], "noise");
        assert_eq!(json["cert_pem_path"], "");
        let back: TunnelSpec = serde_json::from_value(json).unwrap();
        assert_eq!(back.security, TunnelSecurity::Noise);
        assert!(back.cert_pem_path.is_empty());

        // Dialer 是另一个稳定枚举值。
        let dialer = TunnelSpec {
            role: TunnelRole::Dialer,
            ..with_tunnel.tunnel.clone().unwrap()
        };
        let json = serde_json::to_value(&dialer).unwrap();
        assert_eq!(json["role"], "dialer");
        let back: TunnelSpec = serde_json::from_value(json).unwrap();
        assert_eq!(back.role, TunnelRole::Dialer);
    }

    /// 3–6 跳链的中间跳：`downstream` 是新增可选段，原样往返，
    /// 旧主控报文解析成 `None`（2 跳行为不变）。
    #[test]
    fn tunnel_downstream_roundtrips_and_defaults_to_none() {
        let mut spec = TunnelSpec {
            role: TunnelRole::Listener,
            hop_id: "c1:1".into(),
            listen: "0.0.0.0:19402".into(),
            remote: String::new(),
            security: TunnelSecurity::Tls,
            cert_pem_path: "/tunnel/srv-b.pem".into(),
            key_pem_path: "/tunnel/srv-b.key".into(),
            ca_pem_path: "/tunnel/ca.pem".into(),
            hop_secret: "c2VjcmV0LTE=".into(),
            allowed_targets: vec![TunnelTargetRule {
                host: "1.1.1.1".into(),
                ports: Some((443, 443)),
            }],
            udp: false,
            downstream: None,
            resolved_ip: None,
        };
        // 旧主控的中间跳报文没有 downstream：必须是 None，不能靠猜。
        let back: TunnelSpec =
            serde_json::from_value(serde_json::to_value(&spec).unwrap()).unwrap();
        assert_eq!(back.downstream, None);

        spec.downstream = Some(Box::new(TunnelDownstream {
            hop_id: "c1:2".into(),
            remote: "10.0.0.3:19403".into(),
            hop_secret: "c2VjcmV0LTI=".into(),
            ca_pem_path: "/tunnel/ca.pem".into(),
            allowed_targets: vec![
                TunnelTargetRule {
                    host: "10.0.0.3".into(),
                    ports: Some((19403, 19403)),
                },
                TunnelTargetRule {
                    host: "1.1.1.1".into(),
                    ports: Some((443, 443)),
                },
            ],
            resolved_ip: None,
        }));
        let json = serde_json::to_value(&spec).unwrap();
        assert_eq!(json["downstream"]["hop_id"], "c1:2");
        assert_eq!(json["downstream"]["remote"], "10.0.0.3:19403");
        assert_eq!(
            json["downstream"]["allowed_targets"][0]["ports"],
            serde_json::json!([19403, 19403])
        );
        let back: TunnelSpec = serde_json::from_value(json).unwrap();
        assert_eq!(back, spec);
    }

    /// 协议 37：TunnelSpec/TunnelDownstream 的 `resolved_ip` 是纯增量字段。
    /// 旧头缺失时解析成 None 且不在新报文里出现；新头 Some 时原样往返；
    /// 旧 Agent 的 serde 忽略未知键，仍能解析新报文（行为不变）。
    #[test]
    fn tunnel_pins_are_optional_and_ignored_by_old_agents() {
        use serde::Deserialize;

        // 旧 Agent 眼里的 TunnelSpec / TunnelDownstream：没有 resolved_ip 字段。
        #[derive(Debug, Deserialize)]
        struct LegacyTunnelSpec {
            hop_id: String,
            remote: String,
            downstream: Option<Box<LegacyTunnelDownstream>>,
        }
        #[derive(Debug, Deserialize)]
        struct LegacyTunnelDownstream {
            hop_id: String,
            remote: String,
        }

        let mut spec = TunnelSpec {
            role: TunnelRole::Dialer,
            hop_id: "c1:1".into(),
            listen: "0.0.0.0:19401".into(),
            remote: "next.example:19402".into(),
            security: TunnelSecurity::Tls,
            cert_pem_path: String::new(),
            key_pem_path: String::new(),
            ca_pem_path: "/tunnel/ca.pem".into(),
            hop_secret: "c2VjcmV0LTE=".into(),
            allowed_targets: Vec::new(),
            udp: false,
            downstream: None,
            resolved_ip: None,
        };

        // None 时线上 JSON 不出现该键（旧主控 fixture 逐字节兼容）。
        let json = serde_json::to_value(&spec).unwrap();
        assert!(
            json.get("resolved_ip").is_none(),
            "resolved_ip=None 时不能序列化这个键: {json}"
        );
        // 旧主控 fixture（无 resolved_ip）解析成 None。
        let old: TunnelSpec = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(old.resolved_ip, None);

        // Some 时原样往返，值就是 IP 字面量。
        spec.resolved_ip = Some("198.51.100.7".into());
        let json = serde_json::to_value(&spec).unwrap();
        assert_eq!(json["resolved_ip"], "198.51.100.7");
        let back: TunnelSpec = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(back, spec);

        // 中间跳的 downstream pin 同理。
        spec.role = TunnelRole::Listener;
        spec.remote = String::new();
        spec.resolved_ip = None;
        spec.downstream = Some(Box::new(TunnelDownstream {
            hop_id: "c1:2".into(),
            remote: "hop3.example:19403".into(),
            hop_secret: "c2VjcmV0LTI=".into(),
            ca_pem_path: "/tunnel/ca.pem".into(),
            allowed_targets: Vec::new(),
            resolved_ip: Some("2001:db8::7".into()),
        }));
        let json = serde_json::to_value(&spec).unwrap();
        assert_eq!(json["downstream"]["resolved_ip"], "2001:db8::7");
        let back: TunnelSpec = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(back, spec);

        // 旧 Agent 忽略两个未知 pin 键，原 remote / hop 语义不变。
        let legacy: LegacyTunnelSpec = serde_json::from_value(json).unwrap();
        assert_eq!(legacy.hop_id, "c1:1");
        assert_eq!(legacy.remote, "");
        let legacy_downstream = legacy.downstream.expect("旧 Agent 仍须看到 downstream");
        assert_eq!(legacy_downstream.remote, "hop3.example:19403");
        assert_eq!(legacy_downstream.hop_id, "c1:2");
    }

    /// 心跳新增 `tunnel_available`：旧 Agent 缺失 = None，明确值原样往返。
    #[test]
    fn heartbeat_protocol_version_defaults_to_zero_for_old_agents() {
        // 旧 Agent 的心跳没有 protocol_version：必须解析成 0（未知），
        // 主控据此拒绝仅 UDP，绝不能把「未知」当成新版本。
        let old = r#"{
            "seq": 1,
            "uptime_secs": 1,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": false,
            "nginx_running": false
        }"#;
        let hb: Heartbeat = serde_json::from_str(old).unwrap();
        assert_eq!(hb.protocol_version, 0, "旧 Agent 缺省必须是 0");

        // 新 Agent 带上版本后必须能往返，且不影响其它可选字段。
        let hb = Heartbeat {
            protocol_version: PROTOCOL_VERSION,
            ..hb
        };
        let json = serde_json::to_value(&hb).unwrap();
        assert_eq!(json["protocol_version"], PROTOCOL_VERSION);
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.protocol_version, PROTOCOL_VERSION);
        assert_eq!(back.interfaces, hb.interfaces);
    }

    #[test]
    fn heartbeat_tunnel_availability_is_optional() {
        let old = r#"{
            "seq": 1,
            "uptime_secs": 1,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": false,
            "nginx_running": false
        }"#;
        let hb: Heartbeat = serde_json::from_str(old).unwrap();
        assert_eq!(hb.tunnel_available, None, "旧 Agent 未上报必须是 None");

        let hb = Heartbeat {
            tunnel_available: Some(true),
            ..hb
        };
        let json = serde_json::to_value(&hb).unwrap();
        assert_eq!(json["tunnel_available"], true);
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.tunnel_available, Some(true));
    }

    #[test]
    fn old_heartbeat_has_no_interfaces_and_new_one_roundtrips() {
        let old = r#"{
            "seq": 1,
            "uptime_secs": 1,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": false,
            "nginx_running": false
        }"#;
        let hb: Heartbeat = serde_json::from_str(old).unwrap();
        assert!(
            hb.interfaces.is_empty(),
            "旧 Agent 没有 interfaces 时必须解析成空数组，不能报错"
        );
        assert!(
            !hb.interfaces_reported,
            "旧 Agent 没有 interfaces_reported 时必须解析成 false"
        );

        let hb = Heartbeat {
            interfaces_reported: true,
            interfaces: vec![NetworkInterface {
                name: "eth0".into(),
                addresses: vec!["10.0.0.2".into(), "2001:db8::2".into()],
            }],
            ..hb
        };
        let json = serde_json::to_value(&hb).unwrap();
        assert_eq!(json["interfaces"][0]["name"], "eth0");
        assert_eq!(
            json["interfaces"][0]["addresses"][0], "10.0.0.2",
            "线协议里地址不能带 CIDR"
        );
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.interfaces, hb.interfaces);
        assert!(back.interfaces_reported);
    }

    #[test]
    fn heartbeat_net_counters_are_optional_and_roundtrip() {
        // 旧 Agent（协议 < 26）的报文没有这三个字段：必须解析成 None，
        // 主控据此保持 NULL，前端显示 `—`，绝不能当成 0 字节。
        let old = r#"{
            "seq": 3,
            "uptime_secs": 1,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": true,
            "nginx_running": true
        }"#;
        let hb: Heartbeat = serde_json::from_str(old).unwrap();
        assert_eq!(hb.net_rx_bytes, None);
        assert_eq!(hb.net_tx_bytes, None);
        assert_eq!(hb.net_at, None);

        // 新 Agent 的 0 是「确实累计 0 字节」，与 None（未知）必须能区分。
        let hb = Heartbeat {
            net_rx_bytes: Some(0),
            net_tx_bytes: Some(1024),
            net_at: Some(1_700_000_000),
            ..hb
        };
        let json = serde_json::to_value(&hb).unwrap();
        assert_eq!(json["net_rx_bytes"], 0);
        assert_eq!(json["net_tx_bytes"], 1024);
        assert_eq!(json["net_at"], 1_700_000_000_i64);
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.net_rx_bytes, hb.net_rx_bytes);
        assert_eq!(back.net_tx_bytes, hb.net_tx_bytes);
        assert_eq!(back.net_at, hb.net_at);
    }

    /// CPU 使用率是协议 31 的可选字段：旧 Agent 缺省 None，
    /// 「采样成功且为 0%」与「未知」必须能区分。
    #[test]
    fn heartbeat_cpu_percent_is_optional_and_roundtrips() {
        let old = r#"{
            "seq": 4,
            "uptime_secs": 1,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": true,
            "nginx_running": true
        }"#;
        let hb: Heartbeat = serde_json::from_str(old).unwrap();
        assert_eq!(
            hb.cpu_percent, None,
            "旧 Agent / 首次采样没有该字段时必须解析成 None（主控落 NULL）"
        );

        // 0.0 是「有数据且完全空闲」，不能被折叠成 None。
        let hb = Heartbeat {
            cpu_percent: Some(0.0),
            ..hb
        };
        let json = serde_json::to_value(&hb).unwrap();
        assert_eq!(json["cpu_percent"], serde_json::json!(0.0));
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.cpu_percent, Some(0.0));

        // 正常百分比往返。
        let hb = Heartbeat {
            cpu_percent: Some(37.5),
            ..hb
        };
        let json = serde_json::to_value(&hb).unwrap();
        assert_eq!(json["cpu_percent"], serde_json::json!(37.5));
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.cpu_percent, Some(37.5));

        // 显式 null 也必须是 None（新 Agent 读取失败时会这样上报）。
        let explicit_null: Heartbeat =
            serde_json::from_str(r#"{"seq":1,"cpu_percent":null,"uptime_secs":0,"load1":0.0,"mem_used":0,"mem_total":0,"disk_used":0,"disk_total":0,"xray_running":false,"nginx_running":false}"#)
                .unwrap();
        assert_eq!(explicit_null.cpu_percent, None);
    }

    /// 协议 32 新增 `conn_count` / `process_count`：旧 Agent 缺字段 → None，
    /// 「读取成功且为 0」与「未知」必须能区分，显式 null 也解析为 None。
    #[test]
    fn heartbeat_conn_and_process_counts_are_optional_and_roundtrip() {
        let old = r#"{
            "seq": 5,
            "uptime_secs": 1,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": true,
            "nginx_running": true
        }"#;
        let hb: Heartbeat = serde_json::from_str(old).unwrap();
        assert_eq!(
            hb.conn_count, None,
            "旧 Agent 没有 conn_count 时必须解析成 None（主控落 NULL）"
        );
        assert_eq!(
            hb.process_count, None,
            "旧 Agent 没有 process_count 时必须解析成 None（主控落 NULL）"
        );

        // 0 是「读取成功且确实为 0」，与未知必须能区分。
        let hb = Heartbeat {
            conn_count: Some(0),
            process_count: Some(0),
            ..hb
        };
        let json = serde_json::to_value(&hb).unwrap();
        assert_eq!(json["conn_count"], 0);
        assert_eq!(json["process_count"], 0);
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.conn_count, Some(0));
        assert_eq!(back.process_count, Some(0));

        // 正常读数往返。
        let hb = Heartbeat {
            conn_count: Some(1_234),
            process_count: Some(5_678),
            ..hb
        };
        let json = serde_json::to_value(&hb).unwrap();
        assert_eq!(json["conn_count"], 1_234);
        assert_eq!(json["process_count"], 5_678);
        let back: Heartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(back.conn_count, Some(1_234));
        assert_eq!(back.process_count, Some(5_678));

        // 新 Agent 读取失败时会显式发 null。
        let explicit_null: Heartbeat = serde_json::from_str(
            r#"{"seq":1,"conn_count":null,"process_count":null,"uptime_secs":0,"load1":0.0,"mem_used":0,"mem_total":0,"disk_used":0,"disk_total":0,"xray_running":false,"nginx_running":false}"#,
        )
        .unwrap();
        assert_eq!(explicit_null.conn_count, None);
        assert_eq!(explicit_null.process_count, None);
    }

    /// 探测窗口计数同样是可选字段：旧 Agent 缺省为 None，
    /// 「有值但为 0」与「没有数据源」不能混淆。
    #[test]
    fn forward_status_probe_counters_are_optional() {
        let old = r#"{"id":"fwd-1","listening":true,"error":"","target_ok":true}"#;
        let status: ForwardStatus = serde_json::from_str(old).unwrap();
        assert_eq!(status.probe_attempts, None);
        assert_eq!(status.probe_failures, None);

        let status = ForwardStatus {
            probe_attempts: Some(120),
            probe_failures: Some(3),
            ..status
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["probe_attempts"], 120);
        assert_eq!(json["probe_failures"], 3);
        let back: ForwardStatus = serde_json::from_value(json).unwrap();
        assert_eq!(back.probe_attempts, Some(120));
        assert_eq!(back.probe_failures, Some(3));
    }

    #[test]
    fn preferred_interface_address_skips_unspecified_and_link_local() {
        let iface = NetworkInterface {
            name: "eth0".into(),
            addresses: vec![
                "fe80::1".into(),
                "0.0.0.0".into(),
                "169.254.10.1".into(),
                "2001:db8::2".into(),
                "10.0.0.2".into(),
            ],
        };
        assert_eq!(
            iface.preferred_address(),
            Some("10.0.0.2"),
            "有 IPv4 时必须优先 IPv4，并跳过 link-local / unspecified"
        );

        let v6_only = NetworkInterface {
            name: "eth0".into(),
            addresses: vec!["fe80::1".into(), "2001:db8::2".into()],
        };
        assert_eq!(v6_only.preferred_address(), Some("2001:db8::2"));

        let none = NetworkInterface {
            name: "eth0".into(),
            addresses: vec!["fe80::1".into(), "0.0.0.0".into(), "not-an-ip".into()],
        };
        assert_eq!(
            none.preferred_address(),
            None,
            "没有可用地址时不能回退 0.0.0.0"
        );
    }

    /// 协议 26 的 Agent 结构快照：用来证明「新字段对旧 Agent 是未知字段」。
    ///
    /// 刻意不加 `deny_unknown_fields`——旧代码就是这样，serde 默认忽略未知键。
    #[derive(Debug, Deserialize)]
    struct LegacyV26ForwardTarget {
        host: String,
        port: i64,
        #[serde(default)]
        server_id: String,
    }

    /// 协议 26 的 `ForwardStrategy`（没有 weighted / least_conn）。
    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum LegacyV26Strategy {
        RoundRobin,
        Failover,
        LowestLatency,
        IpHashed,
    }

    #[test]
    fn forward_target_weight_defaults_and_roundtrips() {
        // 旧主控的成员没有 weight：必须解析成 1，等价于等权，不能报错。
        let old = r#"{"host":"10.0.0.2","port":9002,"server_id":"srv-b"}"#;
        let target: ForwardTarget = serde_json::from_str(old).unwrap();
        assert_eq!(target.weight, 1, "旧主控不下发 weight 时缺省 1");

        let weighted = ForwardTarget {
            weight: 7,
            ..target
        };
        let json = serde_json::to_value(&weighted).unwrap();
        assert_eq!(json["weight"], 7, "主控必须把成员权重原样下发给新 Agent");
        let back: ForwardTarget = serde_json::from_value(json).unwrap();
        assert_eq!(back, weighted);
    }

    /// 协议 35 的 Agent 结构快照：没有 `resolved_ip` 字段。
    ///
    /// 同样刻意不加 `deny_unknown_fields`——旧代码就是这样，serde 默认忽略
    /// 未知键。新主控填了 `resolved_ip` 之后，旧 Agent 仍能解析整份报文并
    /// 继续按 `host` 自行解析 DNS（pin 只对新 Agent 生效，不设下发门禁）。
    #[derive(Debug, Deserialize)]
    struct LegacyV35ForwardTarget {
        host: String,
        port: i64,
        #[serde(default)]
        server_id: String,
        #[serde(default = "default_target_weight")]
        weight: u32,
    }

    #[derive(Debug, Deserialize)]
    struct LegacyV35Forward {
        id: String,
        listen_port: i64,
        target_host: String,
        target_port: i64,
        #[serde(default)]
        targets: Vec<LegacyV35ForwardTarget>,
        #[serde(default)]
        proxy_protocol: bool,
    }

    #[test]
    fn resolved_ip_defaults_none_and_old_agents_ignore_it() {
        let old = r#"{
            "id": "fwd-1",
            "listen_port": 8443,
            "target_host": "10.0.0.8",
            "target_port": 443,
            "targets": [{"host":"10.0.0.9","port":9002,"server_id":"srv-b"}]
        }"#;
        let forward: DesiredForward = serde_json::from_str(old).unwrap();
        assert_eq!(forward.resolved_ip, None, "旧主控不下发时缺省 null");
        assert_eq!(forward.targets[0].resolved_ip, None);
        assert_eq!(forward.single_target_connect_host(), "10.0.0.8");
        assert_eq!(forward.targets[0].connect_host(), "10.0.0.9");

        // None 时序列化省略键，未 pin 的报文不凭空多出字段。
        let json = serde_json::to_value(&forward).unwrap();
        assert!(json.get("resolved_ip").is_none(), "{json}");
        assert!(json["targets"][0].get("resolved_ip").is_none(), "{json}");

        // 新主控下发单目标固定地址：单目标兼容字段能往返。
        let pinned = DesiredForward {
            resolved_ip: Some("203.0.113.10".into()),
            targets: Vec::new(),
            ..forward.clone()
        };
        let json = serde_json::to_value(&pinned).unwrap();
        assert_eq!(json["resolved_ip"], "203.0.113.10");
        let back: DesiredForward = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(back, pinned);
        assert_eq!(back.single_target_connect_host(), "203.0.113.10");

        // 多目标：每个 ForwardTarget 自带固定地址，单目标字段保持 None。
        let grouped = DesiredForward {
            targets: vec![ForwardTarget {
                host: "10.0.0.9".into(),
                port: 9002,
                server_id: "srv-b".into(),
                weight: 1,
                resolved_ip: Some("2001:db8::10".into()),
            }],
            ..forward.clone()
        };
        assert_eq!(grouped.resolved_ip, None);
        let json = serde_json::to_value(&grouped).unwrap();
        assert!(json.get("resolved_ip").is_none(), "{json}");
        assert_eq!(json["targets"][0]["resolved_ip"], "2001:db8::10");
        let back: DesiredForward = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(back, grouped);
        assert_eq!(back.targets[0].connect_host(), "2001:db8::10");

        let legacy: LegacyV35Forward = serde_json::from_value(json)
            .expect("协议 35 的旧 Agent 必须忽略未知的 resolved_ip 字段");
        assert_eq!(legacy.id, "fwd-1");
        assert_eq!(legacy.listen_port, 8443);
        assert_eq!(legacy.target_host, "10.0.0.8");
        assert_eq!(legacy.target_port, 443);
        assert_eq!(legacy.targets[0].host, "10.0.0.9");
        assert_eq!(legacy.targets[0].port, 9002);
        assert_eq!(legacy.targets[0].server_id, "srv-b");
        assert_eq!(legacy.targets[0].weight, 1);
        assert!(!legacy.proxy_protocol);
    }

    /// 协议 27 的 Agent 结构快照：没有 `proxy_protocol` 字段。
    ///
    /// 旧代码就是这样——没有 `deny_unknown_fields`，serde 默认忽略未知键。
    /// 用它证明「新主控下发 proxy_protocol=true 时旧 Agent 不会整份解析失败」，
    /// 同时也说明为什么必须在保存/下发前做版本门禁（否则开关会被静默丢掉）。
    #[derive(Debug, Deserialize)]
    struct LegacyV27Forward {
        id: String,
        listen_port: i64,
        #[serde(default)]
        udp: bool,
    }

    #[test]
    fn proxy_protocol_defaults_off_and_roundtrips() {
        // 旧主控 / 旧配置没有该字段：必须解析成 false（不改变既有转发行为）。
        let old = r#"{
            "id": "fwd-1",
            "listen_port": 8443,
            "target_host": "10.0.0.8",
            "target_port": 443
        }"#;
        let forward: DesiredForward = serde_json::from_str(old).unwrap();
        assert!(!forward.proxy_protocol, "缺省必须是关闭");

        // 新主控显式开启：布尔值必须原样往返。
        let enabled = DesiredForward {
            proxy_protocol: true,
            ..forward
        };
        let json = serde_json::to_value(&enabled).unwrap();
        assert_eq!(json["proxy_protocol"], true);
        let back: DesiredForward = serde_json::from_value(json).unwrap();
        assert!(back.proxy_protocol);
        assert_eq!(back, enabled);

        // 协议 27 的旧 Agent：未知字段被忽略，整份报文仍能解析；
        // 这正是「静默失效」的风险，主控必须挡在保存/下发之前。
        let legacy: LegacyV27Forward =
            serde_json::from_value(serde_json::to_value(&enabled).unwrap())
                .expect("旧 Agent 必须容忍未知的 proxy_protocol 字段");
        assert_eq!(legacy.id, "fwd-1");
        assert_eq!(legacy.listen_port, 8443);
        assert!(!legacy.udp);
    }

    /// 旧 Agent（协议 26）解析新报文：`weight` 是未知字段，必须被忽略，
    /// 整份期望态不能因此失败。
    #[test]
    fn v26_agent_ignores_unknown_target_weight() {
        let target = ForwardTarget {
            host: "10.0.0.2".into(),
            port: 9002,
            server_id: "srv-b".into(),
            weight: 42,
            resolved_ip: None,
        };
        let json = serde_json::to_string(&target).unwrap();
        let legacy: LegacyV26ForwardTarget =
            serde_json::from_str(&json).expect("旧 Agent 必须忽略未知字段 weight");
        assert_eq!(legacy.host, "10.0.0.2");
        assert_eq!(legacy.port, 9002);
        assert_eq!(legacy.server_id, "srv-b");
    }

    /// 旧枚举不认识新策略：这正是保存/下发必须门禁、绝不可静默降级的原因。
    /// 新 Agent 必须认识全部 6 个值。
    #[test]
    fn v26_agent_rejects_new_strategies_but_supports_old_ones() {
        for raw in ["round_robin", "failover", "lowest_latency", "ip_hashed"] {
            let old: LegacyV26Strategy = serde_json::from_value(serde_json::json!(raw)).unwrap();
            let new: ForwardStrategy = serde_json::from_value(serde_json::json!(raw)).unwrap();
            assert_eq!(
                format!("{old:?}"),
                format!("{new:?}"),
                "旧策略 {raw} 的语义在新旧版本间必须一致"
            );
        }
        for raw in ["weighted", "least_conn"] {
            assert!(
                serde_json::from_value::<LegacyV26Strategy>(serde_json::json!(raw)).is_err(),
                "协议 26 的 Agent 不认识 {raw}：主控必须挡在保存/下发之前"
            );
            let expected = match raw {
                "weighted" => ForwardStrategy::Weighted,
                "least_conn" => ForwardStrategy::LeastConn,
                other => panic!("unexpected strategy {other}"),
            };
            let strategy: ForwardStrategy = serde_json::from_value(serde_json::json!(raw)).unwrap();
            assert_eq!(strategy, expected);
        }
    }

    #[test]
    fn new_strategies_are_multi_member_only_and_require_v27() {
        assert_eq!(
            CHAIN_STRATEGY_PROTOCOL_VERSION, 27,
            "新策略的最低版本是 27，不随之后的协议版本一起上移"
        );
        for strategy in [ForwardStrategy::Weighted, ForwardStrategy::LeastConn] {
            assert!(strategy.requires_agent_v27(), "{strategy:?} 需要协议 27");
        }
        for strategy in [
            ForwardStrategy::RoundRobin,
            ForwardStrategy::Failover,
            ForwardStrategy::LowestLatency,
            ForwardStrategy::IpHashed,
        ] {
            assert!(
                !strategy.requires_agent_v27(),
                "{strategy:?} 在协议 26 及更早已存在"
            );
        }
        assert!(ForwardStrategy::Weighted.uses_weight());
        assert!(!ForwardStrategy::LeastConn.uses_weight());
        assert!(!ForwardStrategy::RoundRobin.uses_weight());

        // 线上的 snake_case 名字必须稳定（数据库 / API / 前端共用）。
        assert_eq!(
            serde_json::to_value(ForwardStrategy::Weighted).unwrap(),
            serde_json::json!("weighted")
        );
        assert_eq!(
            serde_json::to_value(ForwardStrategy::LeastConn).unwrap(),
            serde_json::json!("least_conn")
        );
    }
}
