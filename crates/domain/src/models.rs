use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use sqlx::FromRow;

use crate::subscription_template::SubscriptionGroup;

#[derive(Debug, Clone, FromRow, Serialize)]
pub struct User {
    pub id: String,
    pub username: String,
    #[serde(skip)]
    pub password_hash: String,
    pub role: String,
    pub status: String,
    pub short_code: String,
    /// 订阅短码最后一次被重置的时间（Unix 秒）；建号时 = `created_at`。
    pub short_code_updated_at: i64,
    /// 订阅凭据世代（迁移 0098）：0 = 历史派生；每次重置订阅链接 +1，
    /// 让该用户全部节点的 UUID / SS2022 密码一起轮换。内部字段，不对外序列化。
    #[serde(skip)]
    #[sqlx(default)]
    pub subscription_credential_version: i64,
    pub quota_bytes: Option<i64>,
    pub used_bytes: i64,
    /// 用户级规则模板绑定；`null` = 跟随当前套餐 / 全局默认。
    pub rule_template_id: Option<String>,
    /// 用户级订阅模板绑定；`null` = 跟随当前套餐 / 无模板（硬编码分组）。
    pub subscription_template_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, FromRow)]
pub struct Session {
    pub id: String,
    pub user_id: String,
    pub token_hash: String,
    pub expires_at: i64,
    pub created_at: i64,
    /// 签发时的 User-Agent；老会话或非浏览器客户端可能为空。
    pub user_agent: Option<String>,
    /// 签发时的客户端 IP；老会话为空。
    pub ip: Option<String>,
    /// 最近一次活跃时间（Unix 秒）；主控按低频节流写回。
    pub last_seen_at: Option<i64>,
}

/// 一次成功认证的会话身份：用户 + 会话 id/最近活跃时间。
///
/// 只用于主控内部（鉴权提取器与低频 `last_seen_at` 写回），
/// `token_hash` 不参与查询结果也不对外暴露。
#[derive(Debug, Clone, FromRow)]
pub struct SessionAuth {
    #[sqlx(flatten)]
    pub user: User,
    pub session_id: String,
    pub session_last_seen_at: Option<i64>,
}

/// 用户端「最近登录」的一行：只放可展示字段，不含 token / 密码。
#[derive(Debug, Clone, Serialize)]
pub struct LoginRecord {
    pub id: String,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
    pub created_at: i64,
}

/// 一次成功登录的明细（迁移 0071 / 0074）；用户端登录历史直接按它组装响应。
///
/// `is_new_ip` 是 `login_ips::record` 的返回值（该用户第一次从这个 IP 登录），
/// 不根据历史行反推：保留期只有 200 条，反推会在裁剪后误判。
///
/// `is_new_device` 自迁移 0074 起是表里的列：写入时由
/// [`crate::repo::login_events::record`] 按「该用户此前是否出现过相同的登录
/// 环境」判定。登录环境用 [`crate::user_agent::device_key`]：browser + os 类型
/// 都识别出来时只看类型（版本升级不算新设备），否则回退归一化后的完整 UA；
/// 空 UA 不算新设备。历史行也用同一个键函数参与比较，列表直接读取列值。
#[derive(Debug, Clone, FromRow)]
pub struct LoginEvent {
    pub id: String,
    pub user_id: String,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
    /// `Chrome` / `Safari` / `Firefox` / `Edge` / `curl` / `other`。
    pub browser: String,
    /// `macOS` / `Windows` / `Linux` / `iOS` / `Android` / `other`。
    pub os: String,
    pub is_new_ip: bool,
    pub is_new_device: bool,
    pub created_at: i64,
}

/// 一次成功的订阅拉取（迁移 0070 / 0072）。
///
/// `is_new_client` 自迁移 0072 起是表里的列：写入时由
/// [`crate::repo::subscription_fetches::record`] 按「该 client 是否已出现过」
/// 定值，列表直接读取。因此裁剪掉更早的历史后，徽章不会漂移——同一个 client
/// 的首次记录即使被裁掉，剩下的记录也仍然保持写入时的 `false`。
///
/// 同一 `(user_id, client, ip)` 在 60 秒内的重复拉取只更新已有行（`fetched_at`
/// / `target` / `user_agent`），不新增行；`is_new_client` 保持该行写入时的值。
#[derive(Debug, Clone, FromRow)]
pub struct SubscriptionFetch {
    pub id: String,
    pub user_id: String,
    pub short_code: String,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
    /// `clash` / `singbox` / `v2rayn` / `shadowrocket` / `browser` / `other`。
    pub client: String,
    /// 本次真正渲染的导出器 id（与 `?target=` / UA 嗅探结果一致）。
    pub target: String,
    pub fetched_at: i64,
    pub is_new_client: bool,
}

/// 作用域化 API Token（迁移 0054）。
///
/// 明文只在创建时返回一次；这里只有哈希，序列化时也会被跳过，
/// 因此任何列表/详情响应都不可能泄露哈希或明文。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct ApiToken {
    pub id: String,
    pub name: String,
    #[serde(skip)]
    pub token_hash: String,
    /// `read`（默认）或 `admin`。
    pub scope: String,
    /// 创建者用户 id（迁移 0090）。
    ///
    /// `None` 表示迁移前的无属主旧 token：不按某个具体账号的属主关系吊销，
    /// 但管理员凭据变化时会保守地全部吊销；新 token 一定绑定创建者。
    pub owner_user_id: Option<String>,
    pub created_at: i64,
    /// 最近一次通过 Bearer 使用的时间（异步批量写回）；NULL = 从未使用。
    pub last_used_at: Option<i64>,
    /// NULL = 永久有效。
    pub expires_at: Option<i64>,
    /// NULL = 未吊销。
    pub revoked_at: Option<i64>,
}

#[derive(Debug, Clone, FromRow, Serialize)]
pub struct Server {
    pub id: String,
    pub name: String,
    pub address: String,
    #[serde(skip)]
    pub token_hash: String,
    pub xray_mode: String,
    pub status: String,
    pub last_seen_at: Option<i64>,
    pub config_version: i64,
    pub created_at: i64,
    /// 以下是 Agent 心跳带来的健康数据；没连过的服务器全是 None。
    pub agent_version: Option<String>,
    /// 最近一次成功握手接纳的 Agent Hello 上报的主机名（迁移 0094）。
    /// NULL = 旧库历史行 / 还没由协议 38 握手写入。
    ///
    /// `#[sqlx(default)]`：停在 0094 之前 schema 的迁移测试仍会 `SELECT *`，
    /// 缺列时按 `None` 读取而不是让整行映射失败。
    #[sqlx(default)]
    pub agent_hostname: Option<String>,
    /// 最近一次成功握手接纳的 Agent 持久化实例 ID（协议 38，迁移 0094）。
    /// NULL = 旧 Agent 未上报或历史行；旧 Agent 重新握手不会清掉已有值。
    #[sqlx(default)]
    pub agent_instance_id: Option<String>,
    /// 最近一次成功握手接纳的 Agent 进程级 boot_id（协议 38，迁移 0094）。
    /// 只留作诊断，不在服务器详情里单独展示；与流量上报的 `boot_id` 无关。
    #[sqlx(default)]
    pub agent_boot_id: Option<String>,
    pub xray_running: Option<bool>,
    pub nginx_running: Option<bool>,
    pub load1: Option<f64>,
    /// Agent 上报的整机 CPU 使用率（百分比 0–100，迁移 0078）。
    ///
    /// `None` = 未知：旧 Agent（协议 < 31）/ macOS 等平台不支持 / 进程启动后
    /// 第一次采样还没有基线 / 本次读取失败。前端必须显示 `—`，不能显示 0。
    /// `Some(0.0)` 是「采样成功且完全空闲」。
    pub cpu_percent: Option<f64>,
    /// Agent 上报的 TCP ESTABLISHED 连接数（迁移 0079）。
    ///
    /// `None` = 未知：旧 Agent（协议 < 32）/ 非 Linux / `/proc/net/tcp*` 读取失败。
    /// `Some(0)` 是「读取成功且当前没有 ESTABLISHED 连接」，前端不能把两者混用。
    pub conn_count: Option<i64>,
    /// Agent 上报的进程/线程调度实体总数（`/proc/loadavg` 第 4 列
    /// `running/total` 的 `total`，迁移 0079）。
    /// `None` = 未知；与 [`Server::conn_count`] 同一套 NULL 语义。
    pub process_count: Option<i64>,
    pub mem_used: Option<i64>,
    pub mem_total: Option<i64>,
    pub disk_used: Option<i64>,
    pub disk_total: Option<i64>,
    pub uptime_secs: Option<i64>,
    /// Agent 到公网探测目标的 TCP 握手 RTT（毫秒）；None = 探测失败或旧 Agent。
    pub latency_ms: Option<i64>,
    /// 最近一次由两次心跳算出的接收速率（字节/秒）。
    ///
    /// `None` = 旧 Agent（协议 < 26）未上报、首次心跳还没有基线、或计数回绕
    /// 导致本次差值被丢弃。前端必须显示 `—`，不能显示 0。
    /// **只用于展示，不参与计费。**
    pub net_rx_bps: Option<f64>,
    /// 同 [`Server::net_rx_bps`]，发送方向。
    pub net_tx_bps: Option<f64>,
    /// Agent 最近一次心跳上报的**累计**接收字节（自开机以来，非 `lo` 网卡）。
    ///
    /// 它同时是下一次速率差分的基线；只给公开探针页展示「累计流量」用，
    /// 不进入管理端 JSON（`#[serde(skip)]`），也不参与计费。
    #[serde(skip)]
    pub net_rx_bytes: Option<i64>,
    /// 同 [`Server::net_rx_bytes`]，发送方向。
    #[serde(skip)]
    pub net_tx_bytes: Option<i64>,
    pub health_at: Option<i64>,
    /// 是否允许下发 Agent 升级计划。
    pub allow_agent_upgrade: bool,
    /// 期望的 Agent 版本；NULL = 没有待执行的升级。
    pub agent_target_version: Option<String>,
    /// Agent 上报的 CPU 架构（x86_64 / aarch64）；空串 = 未知。
    pub arch: String,
    /// Agent 上报的线协议版本；`None` = 旧 Agent / 从未上报。
    ///
    /// `protocol = udp` 需要 `>= 16`。未知一律按不支持处理：旧 Agent 会忽略
    /// `protocol` 而只按 `udp` 镜像位监听 TCP，静默失效必须堵住。
    pub protocol_version: Option<i64>,
    /// Agent 从 `/etc/os-release` 读到的发行版名称；NULL = 旧 Agent 或读不到。
    pub os_name: Option<String>,
    /// Agent 从 `/etc/os-release` 读到的版本号；NULL = 旧 Agent 或读不到。
    pub os_version: Option<String>,
    /// Agent 探测到的虚拟化类型（kvm / vmware / ...）；NULL = 裸机或读不到。
    pub virt: Option<String>,
    /// Agent 上报的 realm 可用性（`realm_bin` 存在且可执行）。
    /// NULL = 旧 Agent 未上报 / 从未连过；false 才是明确「没装」。
    pub realm_available: Option<bool>,
    /// Agent 上报的 realm 是否带 `transport` feature（`realm --version` 含
    /// `[transport]`）。NULL = 未知（旧 Agent / 无法判定），按不支持处理。
    pub realm_transport: Option<bool>,
    /// Agent 上报的 nftables 引擎是否可用（`nft` 存在且有 CAP_NET_ADMIN）。
    /// NULL = 旧 Agent 未上报 / 从未连过；false = 明确不可用。
    pub nftables_available: Option<bool>,
    /// Agent 上报的 P16 隧道引擎是否可用。
    /// NULL = 旧 Agent 未上报 / 从未连过；只有 true 才允许保存 tunnel 链。
    pub tunnel_available: Option<bool>,
    /// 是否出现在无需登录的公开状态页（迁移 0064）。
    ///
    /// 默认 `true`：升级前就存在的服务器全部继续公开，与旧行为一致。设为
    /// `false` 后该服务器从公开接口的 `servers` / `groups` / `summary` /
    /// `series` 里一起消失，而不是只藏起某一处；不参与鉴权或期望态下发。
    pub public_visible: bool,
    /// 是否在公开状态页展示这台服务器的费用与到期（迁移 0102）。
    ///
    /// 迁移默认 `true`（存量服务器行为不变）；API 新建默认 `false`，只有请求
    /// 显式传 `true` 才公开。全局设置 `public_billing_visible = 0` 仍是总开关。
    ///
    /// `#[sqlx(default)]` 让只迁移到旧版本的迁移测试 / 旧 schema 查询也能解码；
    /// 缺失列 = `None`（按迁移 0102 之前的语义视为公开，而不是隐藏）。生产
    /// 启动总是先跑完所有迁移，字段为 `Some(true/false)`。
    #[sqlx(default)]
    pub public_billing_visible: Option<bool>,
    /// 管理员填写的国家/地区代码（ISO 3166-1 alpha-2）；NULL = 未填写。
    pub country_code: Option<String>,
    /// 服务器分组名（最长 32 个字符）；NULL = 未分组。
    ///
    /// 只是展示维度：公开探针页按它聚合，不参与鉴权或期望态下发。
    pub group_name: Option<String>,
    /// 到期日，`YYYY-MM-DD` 文本；`None` = 未填写。
    ///
    /// 与下面三列一起构成「费用与到期」展示元数据（迁移 0061）：填写后
    /// **公开探针页对所有人可见**，不参与鉴权或期望态下发。写路径校验见
    /// [`crate::billing::BillingMeta::validated`]。
    pub paid_until: Option<String>,
    /// 价格（`currency` 的最小单位，通常为「分」）；`None` = 未填写。
    ///
    /// 写路径要求 `0 <= price_cents <= 999_999_999`（约 1000 万元上限）。
    pub price_cents: Option<i64>,
    /// 币种，3 位大写字母（CNY / USD / EUR ...）；`None` = 未填写。
    pub currency: Option<String>,
    /// 计费周期数量（1..=1200，1200 个月 = 100 年）；`None` = 未填写。
    ///
    /// 与 [`Server::billing_cycle_unit`] 必须同时有值或同时为空。写路径由
    /// [`crate::billing::BillingMeta::validated`] 校验。
    pub billing_cycle_count: Option<i64>,
    /// 计费周期单位（`month` / `year` / `once`）；`None` = 未填写。
    pub billing_cycle_unit: Option<String>,
    /// 旧版单值计费周期（`monthly` / `yearly` / `once`），由数量 + 单位派生。
    ///
    /// **只为旧客户端 / 旧备份保留**：写路径始终与上面两列一起维护，读接口
    /// （管理端与公开页）返回派生值而不是直接回显这一列。`3 个月` 这类没有
    /// 旧值对应的周期，这里就是 `null`。
    pub billing_cycle: Option<String>,
    /// 允许的端口区间起点（含）；`None` = 该侧不设边界。
    ///
    /// 与 [`Server::port_end`]、[`Server::port_allow_json`] 一起构成允许集合：
    /// 区间 ∪ 额外端口；三者都为空才是「不限制」（旧行为）。写路径由
    /// [`crate::port_policy::PortPolicy`] 统一校验。
    pub port_start: Option<i64>,
    /// 允许的端口区间终点（含）；`None` = 该侧不设边界。
    pub port_end: Option<i64>,
    /// 区间之外额外允许的端口，JSON 数组文本（库内是 TEXT）。
    ///
    /// 对外序列化成 `port_allow` 数组；非法/损坏的值按空数组处理，避免
    /// 一个坏字段把响应变成 500。
    #[serde(rename = "port_allow", serialize_with = "port_allow_json_as_value")]
    pub port_allow_json: String,
    /// 链路跳间寻址使用的内网地址；`None` = 未填写。
    ///
    /// 只有收到该服务器作为下一跳的链路组显式开启 `use_internal_address` 时
    /// 才生效；没有填写就必须在保存链时 400，绝不静默回退公网地址。
    pub internal_address: Option<String>,
    /// 限定出入流量的网卡名；`None` = 不限制（旧行为）。
    ///
    /// 有值时主控把 xray 入站的 `listen`、出站的 `sendThrough` 以及链路/隧道
    /// 转发的监听地址都固定到该网卡地址；网卡没有可用地址时整个服务器阻断下发。
    pub nic_name: Option<String>,
    /// Agent 最近一次心跳上报的网卡列表，JSON 数组文本（地址不带 CIDR）。
    ///
    /// 默认 `'[]'` = 尚未上报；响应里序列化成 `interfaces` 数组。
    #[serde(rename = "interfaces", serialize_with = "interfaces_json_as_value")]
    pub interfaces_json: String,
    /// 最近一次新版 Agent 明确上报网卡的时间（Unix 秒）；`None` = 从未上报。
    ///
    /// 与 `interfaces_json` 配合区分三种状态：从未上报（NULL，前端提示
    /// 「尚未上报网卡」）、已上报但当前无网卡（空数组 + 时间戳）、已上报有网卡。
    pub interfaces_reported_at: Option<i64>,
    /// 最近一次 Agent `ApplyResult` 的结论：`ok` / `partial` / `failed`。
    ///
    /// `None` = 从未上报（旧 Agent 或刚创建）。`partial` 表示受管文件
    /// 两阶段提交在提交阶段失败：失败点之前的文件已经对线上生效。
    pub apply_status: Option<String>,
    /// 最近一次 `ApplyResult.error` 的原文；成功时为 `None`。
    ///
    /// DB 里保存原文（排障用）；对外序列化时只去掉 `[agent.*]` 内部标记与
    /// 「回滚前提前上报」样板句（`crate::apply::display_apply_error`），真正原因
    /// 原样保留、不截断。
    #[serde(serialize_with = "apply_error_for_display")]
    pub apply_error: Option<String>,
    /// 最近一次 `ApplyResult.version`：Agent 已收敛（或尝试收敛）到的配置版本。
    pub apply_version: Option<i64>,
    /// 收到最近一次 `ApplyResult` 的时间（Unix 秒）。
    pub apply_at: Option<i64>,
    /// 部分成功的结构化详情，JSON 文本（`crate::apply::PartialApply`）；
    /// `None` = 不是 partial。
    ///
    /// 对外序列化成 `apply_partial` 对象（含 `effective_count`）；
    /// 损坏的值按 `null` 输出，避免一个坏字段把整台服务器的响应变成 500。
    #[serde(
        rename = "apply_partial",
        serialize_with = "apply_partial_json_as_value"
    )]
    pub apply_partial_json: Option<String>,
}

/// `apply_partial` 的对外形态：解析后的 JSON 对象；`None` / 坏 JSON 一律 `null`。
/// 管理员 API 展示用的 `apply_error`：DB 原文只在序列化时去掉内部标记，
/// 不写回、不截断真实失败原因。
fn apply_error_for_display<S>(raw: &Option<String>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match raw {
        Some(text) => serializer.serialize_some(&crate::apply::display_apply_error(text)),
        None => serializer.serialize_none(),
    }
}

fn apply_partial_json_as_value<S>(raw: &Option<String>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match raw
        .as_deref()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
    {
        Some(value) => value.serialize(serializer),
        None => serializer.serialize_none(),
    }
}

/// 服务器 + 该服务器的节点统计（列表页只读聚合，不落库）。
///
/// SQL 只做一次 `GROUP BY`，把每台服务器的节点数、启用数与协议串一起带出来；
/// 协议排序在这里完成，避免主控为每台服务器再查一次节点（N+1）。
#[derive(Debug, Clone)]
pub struct ServerWithNodeStats {
    pub server: Server,
    /// 该服务器上的节点总数（含停用节点）。
    pub node_count: i64,
    /// 其中 `enabled = 1` 的节点数。
    pub node_enabled_count: i64,
    /// 去重后的协议，按节点数降序、同数按名称升序，最多 4 个。
    pub node_protocols: Vec<String>,
}

impl<'r> FromRow<'r, sqlx::sqlite::SqliteRow> for ServerWithNodeStats {
    fn from_row(row: &'r sqlx::sqlite::SqliteRow) -> Result<Self, sqlx::Error> {
        use sqlx::Row;

        // `s.*` 先按 [`Server`] 的字段读出来；聚合列是查询里额外选择的别名。
        let server = Server::from_row(row)?;
        let raw: String = row.try_get("node_protocols_raw")?;
        Ok(Self {
            server,
            node_count: row.try_get("node_count")?,
            node_enabled_count: row.try_get("node_enabled_count")?,
            node_protocols: rank_node_protocols(&raw),
        })
    }
}

/// 把 `GROUP_CONCAT(protocol)` 的原始串排成「节点数降序 → 名称升序」。
///
/// 不在这里截断：前端要显示「+N」，必须知道完整协议种类数。截断留给展示层。
///
/// 聚合里协议出现一次就代表一个节点，所以出现次数就是该协议的节点数。
/// 空串（服务器没有节点）返回空数组；未知协议原样保留，便于排查脏数据。
pub fn rank_node_protocols(raw: &str) -> Vec<String> {
    use std::collections::HashMap;

    let mut counts: HashMap<&str, usize> = HashMap::new();
    for protocol in raw.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        *counts.entry(protocol).or_default() += 1;
    }

    let mut ranked: Vec<(&str, usize)> = counts.into_iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    ranked
        .into_iter()
        .map(|(protocol, _)| protocol.to_string())
        .collect()
}

/// 一条单跳端口转发规则（协议由 [`Forward::protocol`] 决定）。
///
/// `listen_port` 在同一个 `server_id` 内唯一；`enabled = 0` 的规则不开监听，
/// 但仍保留在库里（方便随时恢复，也继续占用端口，避免恢复时才发现冲突）。
///
/// `engine` 只允许 `native` / `realm` / `nftables`，由 `engine::normalize`
/// 在写路径校验；历史行由迁移默认成 `native`。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct Forward {
    pub id: String,
    pub server_id: String,
    pub name: String,
    pub listen_port: i64,
    pub target_host: String,
    pub target_port: i64,
    pub enabled: bool,
    /// 转发引擎：`native`（Agent 自己监听）、`realm`（受管子进程）
    /// 或 `nftables`（内核 DNAT）。
    pub engine: String,
    /// 是否在同一端口号上**再**监听一个 UDP socket。
    ///
    /// 仅为兼容旧 API/旧 Agent 保留的镜像列；读写路径以 [`Forward::protocol`]
    /// 为准，新写入时由仓储按协议同步这一列，不再单独修改。
    pub udp: bool,
    /// 监听的协议：`tcp`（默认）/ `udp` / `both`。迁移 0034 之前的 `udp`
    /// 布尔位只在迁移里作为来源，之后不再参与行为判断。
    pub protocol: String,
    /// 是否在连上目标后先写 PROXY protocol v2 头（迁移 0056 / 协议 28）。
    ///
    /// 只在 `protocol = tcp`、`engine = native` 且 Agent 协议 >= 28 时可用；
    /// 写路径拒绝其它组合，读路径（列表/下发）按 blocked 跳过历史脏数据。
    pub proxy_protocol: bool,
    /// 创建者用户 id（迁移 0044）；`None` = 管理员创建。
    ///
    /// 自助转发接口只按这一列过滤，绝不相信请求里的用户身份。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_user_id: Option<String>,
    /// 是否把这条规则的流量计入创建者套餐（迁移 0044，第二期开始生效）。
    ///
    /// 只有同时满足 `owner_user_id IS NOT NULL AND count_traffic = 1 AND enabled = 1`
    /// 的规则才参与采样；管理员规则没有归属用户，即使置 1 也不会计费。
    pub count_traffic: bool,
    /// 上一次采样时的入方向累计字节（迁移 0045）；只用于算差值，不对外暴露。
    #[serde(skip)]
    pub last_traffic_in: i64,
    /// 上一次采样时的出方向累计字节（迁移 0045）；只用于算差值，不对外暴露。
    #[serde(skip)]
    pub last_traffic_out: i64,
    /// 上一次**成功认领增量**的 Unix 秒（迁移 0051）；0 = 从未采样。
    ///
    /// 采样窗口是 `[last_sampled_at, now)`，增量按窗口落在各 UTC+8 自然日的
    /// 秒数比例分摊。与累计计数器一样只用于内部记账，不对外暴露。
    #[serde(skip)]
    pub last_sampled_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 心跳缓存的一行转发运行状态（原始行）。
#[derive(Debug, Clone, FromRow)]
pub struct ForwardStatusRow {
    pub server_id: String,
    pub forward_id: String,
    pub listening: bool,
    pub error: String,
    /// 目标可达性；`None` = 还没探测过 / 旧 Agent 没上报。
    pub target_ok: Option<bool>,
    /// 加密链握手失败原因码；`None` = 未探测 / 成功 / 旧 Agent 没上报。
    pub target_error: Option<String>,
    /// 连续 `target_ok=false` 的次数；非 false 会清零。
    pub target_fail_count: i64,
    /// 逐目标探测结果的 JSON 数组（迁移 0035）；`None` = 未探测 / 旧 Agent。
    ///
    /// 仓储只负责存取这段 JSON，不解释内容：主控把它反序列化成
    /// `pierwave_proto::TargetProbe`，避免 domain 依赖线协议。
    pub targets_json: Option<String>,
    /// Agent 统计的入方向累计字节（迁移 0036）。
    /// `None` = 没有数据源（realm）/ 旧 Agent 未上报；`Some(0)` = 确实为 0。
    pub traffic_in: Option<i64>,
    /// Agent 统计的出方向累计字节（迁移 0036）；nftables / realm 为 `None`。
    pub traffic_out: Option<i64>,
    pub updated_at: i64,
}

/// 链视图用的一行「最近逐目标探测」：只取 `forward_status` 的两个字段。
///
/// `targets_json` 是 Agent 上报的 `TargetProbe` 数组（含协议 30 的 `active`）；
/// 仓储只负责原样取出，不解释内容——domain 不依赖线协议，解析放在调用方。
/// 旧 Agent / 未探测的规则该列为 `NULL`。
#[derive(Debug, Clone, FromRow)]
pub struct ForwardTargetsRow {
    pub forward_id: String,
    pub targets_json: Option<String>,
}

/// 合并进列表的运行时状态：心跳里没有这条规则时为 `None`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ForwardRuntime {
    pub listening: bool,
    pub error: String,
    /// 目标可达性；`None` = 还没探测过 / 旧 Agent 没上报。
    pub target_ok: Option<bool>,
    /// 加密链握手失败原因码；`None` = 未探测 / 成功 / 旧 Agent 没上报。
    pub target_error: Option<String>,
    /// 连续两次目标不可达。
    pub degraded: bool,
    pub updated_at: i64,
}

/// 转发列表视图：规则字段平铺，运行时状态放在 `runtime`，没有心跳时为 `null`。
#[derive(Debug, Clone, Serialize)]
pub struct ForwardView {
    #[serde(flatten)]
    pub forward: Forward,
    pub runtime: Option<ForwardRuntime>,
    /// 配置层面无法下发时的稳定错误码（仅 UDP / PROXY protocol 遇到旧 Agent 等）。
    ///
    /// `None` 时字段完全不出现，旧响应形状逐字节不变。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_code: Option<String>,
    /// 与 `blocked_code` 配套的中文兜底说明；列表直接展示给用户。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

/// 用户自助转发的对外视图：规则 + 服务器展示信息 + 入口地址。
///
/// `entry_address` = `服务器地址:自动分配的监听端口`，用户不需要再做拼接。
/// 只返回给 `/api/v1/me/forwards`，管理员仍用 [`ForwardView`]（形状不变）。
#[derive(Debug, Clone, Serialize)]
pub struct UserForwardView {
    #[serde(flatten)]
    pub forward: Forward,
    pub server_name: String,
    pub server_address: String,
    /// `服务器地址:监听端口`；IPv6 会带方括号。
    pub entry_address: String,
    /// 与管理员列表同口径的「仅 UDP + 旧 Agent」门禁提示。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

impl UserForwardView {
    /// 用规则和所属服务器拼出用户视角；不查库。
    pub fn new(forward: Forward, server: &Server) -> Self {
        Self {
            entry_address: crate::forwards::entry_address(&server.address, forward.listen_port),
            server_name: server.name.clone(),
            server_address: server.address.clone(),
            forward,
            blocked_code: None,
            blocked_reason: None,
        }
    }
}

/// 一条线性多跳链。跳（组）的配置在 `chain_groups`，这里只放链级字段。
///
/// `engine` 是整条链的引擎：推导时透传到每一跳的 `DesiredForward`，
/// 不支持一条链里混用两种引擎（同一台服务器上的不同链可以不同）。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct Chain {
    pub id: String,
    pub name: String,
    pub target_host: String,
    pub target_port: i64,
    pub enabled: bool,
    /// 链的转发引擎：`native`、`realm` 或 `nftables`。
    pub engine: String,
    /// 整条链是否同时监听 UDP：推导时透传到每一跳（每跳用各自的 `listen_port`）。
    ///
    /// 仅为兼容旧 API/旧 Agent 保留的镜像列；行为以 [`Chain::protocol`] 为准。
    pub udp: bool,
    /// 整条链的协议：`tcp`（默认）/ `udp` / `both`，推导时原样透传到每一跳。
    pub protocol: String,
    /// 是否让**最后一跳**在连上链目标后先写 PROXY protocol v2 头（迁移 0056）。
    ///
    /// 只有真正连目标的那一跳有意义；中间跳下发的 `DesiredForward.proxy_protocol`
    /// 永远是 `false`。写路径拒绝 UDP / 非 native 引擎 / 旧 Agent。
    pub proxy_protocol: bool,
    /// 跳间加密模式：`none`（默认，明文）或 `tls`（单向 TLS）。
    pub transport: String,
    /// P16 隧道引擎的安全模式：`tls`（默认，自有 CA）或 `noise`（Noise/PSK）。
    ///
    /// 只对 `engine = tunnel` 有意义；历史行由迁移 0038 默认成 `tls`，
    /// 读路径遇到未知值回落 `tls`（见 [`crate::tunnel_security`]）。
    pub tunnel_security: String,
    /// 用户自助建链时使用的链模板 id；`None` = 管理员手建。
    ///
    /// 不设外键：模板删除后既有链仍然可用（Agent 侧只认 groups），
    /// 保留 id 只是为了审计与「来自哪个模板」的展示。
    pub template_id: Option<String>,
    /// 创建者；`None` = 管理员创建（历史行全部为 NULL，行为不变）。
    ///
    /// 用户端列表/删除都按它过滤；管理员链列表仍能看到全部，并标注来源。
    pub owner_user_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 一条链模板：管理员预先定义的「链形态」。
///
/// 用户建链时只选模板 + 填目标，模板里的组、引擎、加密方式原样展开；
/// `groups_json` 是 `[{ seq, strategy, server_ids }]` 的 JSON 文本。
#[derive(Debug, Clone, FromRow)]
pub struct ChainTemplate {
    pub id: String,
    pub name: String,
    /// `native` / `realm` / `nftables` / `tunnel`。
    pub engine: String,
    /// 隧道安全模式：`tls`（默认）/ `noise`；仅 `engine = tunnel` 有意义。
    pub security: String,
    /// realm 跳间加密：`none`（默认）/ `tls`；模板当前只允许 `none`。
    pub transport: String,
    /// 链的监听协议：`tcp`（默认）/ `udp` / `both`。
    pub protocol: String,
    /// `[{ seq, strategy, server_ids }]`；解析与校验见 [`crate::chain_templates`]。
    pub groups_json: String,
    pub enabled: bool,
    pub created_at: i64,
}

/// 模板里的一组（写进 `groups_json` 的形态）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChainTemplateGroup {
    /// 组在链里的顺序，0 = 入口组。
    pub seq: i64,
    /// 选路策略（`round_robin` / `failover` / `lowest_latency` / `ip_hashed`）。
    pub strategy: String,
    /// 组内成员服务器；同一组内与整条模板内都不能重复。
    pub server_ids: Vec<String>,
}

/// 链里的一「组」：组内 1..N 台服务器，由上一跳按 `strategy` 选一台。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct ChainGroup {
    pub id: String,
    pub chain_id: String,
    /// 组在链里的顺序，0 = 入口组。
    pub seq: i64,
    /// 可选展示名。
    pub name: Option<String>,
    /// 选路策略（`round_robin` / `failover` / `lowest_latency` / `ip_hashed`）。
    pub strategy: String,
    /// 该组 realm 监听使用的证书 id；`None` = 明文。入口组（seq = 0）必须为 `None`。
    pub cert_id: Option<String>,
    /// 入口组的公网展示端口；`None` = 与入口成员的 `listen_port` 相同。
    ///
    /// 仅 `seq = 0` 有意义，且**只用于展示**（链列表 / 拓扑入口列）；
    /// 链下发仍然只用 `chain_group_members.listen_port`。
    pub public_port: Option<i64>,
    /// 该组是否用**成员服务器的内网地址**被上一跳寻址。
    ///
    /// 每组一个开关：开启后，上一跳下发的 target 使用本组成员的
    /// `servers.internal_address`；本组任一成员没填内网地址时保存链直接 400。
    /// 入口组（seq = 0）没有上一跳，开关不产生地址变化。默认 false = 旧行为。
    pub use_internal_address: bool,
}

/// 组内一个成员 + 推导/展示所需的服务器字段。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct ChainGroupMember {
    pub group_id: String,
    pub chain_id: String,
    /// 所属组的 seq；按组聚合时用。
    pub seq: i64,
    /// 所属组的策略；下发时取**下一组**的它。
    pub strategy: String,
    pub server_id: String,
    pub server_name: String,
    /// 该成员服务器的运行状态（`servers.status`：online / offline / …）。
    ///
    /// 链视图的 `nodes[].status` 直接透传它；链下发与探测口径都不读这个字段。
    pub server_status: String,
    /// 下一跳 target 用；只给下发/校验，不直接出现在 API 响应里。
    pub server_address: String,
    /// 该成员服务器的内网地址；`None` = 未填写。组开关开启时用它替代
    /// [`ChainGroupMember::server_address`] 作为上一跳的 target。
    pub server_internal_address: Option<String>,
    pub listen_port: i64,
    /// 主备用：小的优先。
    pub priority: i64,
    /// 预留给加权，本轮只存不用。
    pub weight: i64,
    /// 该成员所在服务器的 realm transport 能力缓存（NULL = 未知）。
    /// 下发 TLS 链前必须逐台检查，未知按不支持处理。
    pub realm_transport: Option<bool>,
    /// 该成员所在服务器的 nftables 能力缓存（NULL = 未知）。
    /// nftables 链下发前逐台检查，未知按不支持处理。
    pub nftables_available: Option<bool>,
    /// 该成员所在服务器的 P16 隧道能力缓存（NULL = 未知）。
    /// tunnel 链下发前逐台检查，未知按不支持处理（旧 Agent 直接拒绝保存）。
    pub tunnel_available: Option<bool>,
    /// 该成员所在服务器上报的 Agent 线协议版本（NULL = 未上报 / 旧 Agent）。
    /// 仅 UDP 链要求每一跳都 `>= 16`，未知按不支持处理。
    pub server_protocol_version: Option<i64>,
    /// 该成员所在服务器的最后一次心跳（Unix 秒）；`None` = 从未连过。
    /// 链视图把它格式化成 ISO8601 字符串对外返回。
    pub last_seen_at: Option<i64>,
}

/// 一个有成员的组。
#[derive(Debug, Clone)]
pub struct ChainGroupWithMembers {
    pub group: ChainGroup,
    pub members: Vec<ChainGroupMember>,
}

/// 一条链及其按 `seq` 升序的组。
#[derive(Debug, Clone)]
pub struct ChainWithGroups {
    pub chain: Chain,
    pub groups: Vec<ChainGroupWithMembers>,
}

/// 删除用户的结果：是否真的删掉，以及需要重新下发期望态的服务器。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserDeleteOutcome {
    pub deleted: bool,
    /// 该用户名下的转发 / 链成员所在的服务器（去重、排序）。
    pub affected_servers: Vec<String>,
    /// 随删除一起转给其他用户的兑换码数量（生成者归属不丢）。
    pub reassigned_redeem_codes: u64,
    /// 仍处于 `pending` / `paid` 的未完成订单数；> 0 时**没有删除用户**，
    /// 调用方应返回 409 `user.open_orders_exist`。
    pub open_orders: i64,
    /// 随删除一起被级联清理的历史（`fulfilled` / `cancelled`）订单数量。
    pub deleted_orders: i64,
    /// 上述历史订单的金额合计（整数分）。审计 `user.delete` 必须记录，
    /// 避免历史订单随级联删除无声消失。
    pub deleted_orders_amount_cents: i64,
}

/// 删除服务器前的引用：哪条链的哪一跳仍在使用这台服务器。
#[derive(Debug, Clone, FromRow)]
pub struct ChainServerReference {
    pub chain_id: String,
    pub chain_name: String,
    pub seq: i64,
}

/// 另一条链已经占用了某台服务器的某个监听端口。
#[derive(Debug, Clone, FromRow)]
pub struct ChainMemberPortConflict {
    pub chain_id: String,
    pub chain_name: String,
    pub seq: i64,
    pub listen_port: i64,
}

/// 一次 Agent 自升级尝试。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct AgentUpgrade {
    pub id: String,
    pub server_id: String,
    pub from_version: String,
    pub to_version: String,
    /// pending | succeeded | failed
    pub status: String,
    pub error: String,
    /// 第一次看到「目标版本已生效」的时间；稳定窗口从这里开始计时。
    pub confirmed_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 一次批量 Agent 升级。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct AgentUpgradeBatch {
    pub id: String,
    /// 各台起始版本可能不同，批量层留空。
    pub from_version: String,
    pub to_version: String,
    /// running | succeeded | failed | cancelled
    pub status: String,
    pub stop_on_failure: bool,
    pub concurrency: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 批量升级里的一台服务器。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct AgentUpgradeBatchItem {
    pub batch_id: String,
    pub server_id: String,
    pub upgrade_id: Option<String>,
    /// queued | running | succeeded | failed | skipped | cancelled
    pub status: String,
    pub error: String,
    pub updated_at: i64,
}

/// 批次详情里的 item：额外带服务器名与当前 Agent 版本，前端不用二次查询。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct AgentUpgradeBatchItemView {
    pub batch_id: String,
    pub server_id: String,
    pub server_name: String,
    pub agent_version: Option<String>,
    pub upgrade_id: Option<String>,
    pub status: String,
    pub error: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, FromRow, Serialize)]
pub struct Node {
    pub id: String,
    pub server_id: String,
    pub tag: String,
    pub name: String,
    pub protocol: String,
    pub transport: String,
    pub security: String,
    pub port: i64,
    /// 订阅里给用户看的对外端口；`None` = 与 [`Node::port`] 相同。
    ///
    /// NAT 机器上监听端口（`port`）与公网端口往往不同；这里只影响订阅与展示，
    /// Agent 仍然只按 `port` 监听。
    pub public_port: Option<i64>,
    /// 库里存的是 JSON 文本；对外直接暴露成 JSON 对象，前端不用二次 parse。
    #[serde(rename = "config", serialize_with = "config_json_as_value")]
    pub config_json: String,
    pub enabled: i64,
    pub created_at: i64,
    /// 绑定的证书 id；`security = tls` 的节点必须非空（接口层校验）。
    pub cert_id: Option<String>,
    /// 节点带宽上限（kbps）。`None` / `0` = 不限；由 Agent 用 tc 精确限速。
    pub bandwidth_kbps: Option<i64>,
    /// 节点标签（迁移 0052）：库里是 JSON 数组文本，对外序列化成字符串数组。
    #[serde(serialize_with = "string_array_json_as_value")]
    pub tags: String,
    /// 节点地区（迁移 0052）：单值，如 `HK`；`None` = 未设置。
    pub region: Option<String>,
}

impl Node {
    /// 解析后的标签列表；脏数据退化成空数组而不是让订阅 500。
    pub fn tag_list(&self) -> Vec<String> {
        serde_json::from_str(&self.tags).unwrap_or_default()
    }
}

/// 校验节点 tag 里不含 `@`。
///
/// Xray 的流量统计 email 是 `{user_id}@{node_tag}`，最后一个 `@` 在 tag 里时
/// 归因会错位（历史实现按 `rsplit_once('@')` 拆分，tag 含 `@` 的节点流量会被
/// 记到不存在的用户上）。现在统计侧统一按**第一个** `@` 拆分，同时新建/更新
/// 节点时拒绝 `@`；旧数据仍能按首 `@` 正确归因。
pub fn validate_node_tag(raw: &str) -> Result<(), crate::error::DomainError> {
    if raw.contains('@') {
        return Err(crate::error::DomainError::with_params(
            "node.tag_invalid",
            serde_json::json!({ "tag": raw.trim() }),
            "节点 tag 不能包含 @：流量统计用 @ 分隔用户与节点 \
             / Node tags cannot contain @: the traffic stats email uses @ to separate the user from the node",
        ));
    }
    Ok(())
}

/// 服务器上的一条自定义出站。
///
/// `tag` / `protocol` 是权威字段：`config_json` 在生成配置时被合并进出站对象，
/// 但同名键一律以这两列为准（和 [`Node`] 的 tag/port/protocol 处理方式一致）。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct Outbound {
    pub id: String,
    pub server_id: String,
    pub tag: String,
    pub protocol: String,
    /// 库里存 JSON 文本，对外直接暴露成 `config` 对象。
    #[serde(rename = "config", serialize_with = "config_json_as_value")]
    pub config_json: String,
    pub enabled: i64,
    pub created_at: i64,
}

/// 服务器上的一条路由规则。
///
/// `inbound_tag` / `domain` / `ip` 至少一个非空；`domain` / `ip` 是逗号分隔的
/// Xray 匹配串。生成配置时按 `sort_order, created_at` 顺序接在 api 规则后面。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct RoutingRule {
    pub id: String,
    pub server_id: String,
    pub sort_order: i64,
    pub inbound_tag: Option<String>,
    pub domain: Option<String>,
    pub ip: Option<String>,
    pub outbound_tag: String,
    pub enabled: i64,
    pub created_at: i64,
}

/// 上传的证书：私钥只落库，任何列表/详情视图都不带出去。
#[derive(Debug, Clone, FromRow)]
pub struct Certificate {
    pub id: String,
    pub name: String,
    /// JSON 数组文本，对外由 [`CertificateView`] 展开。
    pub domains: String,
    pub cert_pem: String,
    pub key_pem: String,
    pub not_before: i64,
    pub not_after: i64,
    pub created_at: i64,
}

/// 证书元数据视图：**没有** `cert_pem` / `key_pem`。
///
/// `days_left` 由仓储按调用时刻算好，口径见 `certificate::days_left`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CertificateView {
    pub id: String,
    pub name: String,
    pub domains: Vec<String>,
    pub not_before: i64,
    pub not_after: i64,
    pub days_left: i64,
    pub has_key: bool,
    pub created_at: i64,
}

/// 审计日志的原始行：`detail` 是库里存的 JSON 文本，`actor_name` 靠 LEFT JOIN 带出。
///
/// 单独拆一行模型是因为 `detail` 需要在读出后解析成 JSON 对象再对外，
/// 而 sqlx 不会替我们做这层转换。
#[derive(Debug, Clone, FromRow)]
pub struct AuditRow {
    pub id: String,
    pub actor_id: Option<String>,
    pub actor_name: Option<String>,
    pub action: String,
    pub target: Option<String>,
    pub detail: Option<String>,
    pub created_at: i64,
}

/// 审计日志对外视图：`detail` 已解析成 JSON 对象（解析失败时保留原始字符串）。
#[derive(Debug, Clone, Serialize)]
pub struct AuditEntry {
    pub id: String,
    pub actor_id: Option<String>,
    pub actor_name: Option<String>,
    pub action: String,
    pub target: Option<String>,
    pub detail: Option<Value>,
    pub created_at: i64,
}

impl From<AuditRow> for AuditEntry {
    fn from(row: AuditRow) -> Self {
        Self {
            id: row.id,
            actor_id: row.actor_id,
            actor_name: row.actor_name,
            action: row.action,
            target: row.target,
            detail: row
                .detail
                .map(|raw| serde_json::from_str(&raw).unwrap_or(Value::String(raw))),
            created_at: row.created_at,
        }
    }
}

/// 管理员视角的全局节点列表项：节点 + 所属服务器名（选择器要按服务器分组）。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct NodeListItem {
    #[sqlx(flatten)]
    #[serde(flatten)]
    pub node: Node,
    pub server_name: String,
    /// 所属服务器地址（JOIN servers 带出，只读）。
    ///
    /// 建链时的「从节点选择」用它回填 `target_host`；不落 `nodes` 表，
    /// 服务器地址变更后无需同步节点行。
    pub server_address: String,
}

/// 订阅装配用：节点 + 所属服务器地址。
///
/// 订阅端点要跨服务器取节点，地址不在 `nodes` 表里，靠 JOIN 一次带出，
/// 避免 master 里出现 N+1 或直接写 SQL。
#[derive(Debug, Clone, FromRow)]
pub struct NodeWithServer {
    #[sqlx(flatten)]
    pub node: Node,
    pub server_address: String,
}

/// `nodes.tags`（TEXT，JSON 数组）→ 响应里的字符串数组；脏数据按空数组输出。
fn string_array_json_as_value<S>(raw: &str, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    let value = serde_json::from_str::<Value>(raw)
        .ok()
        .filter(Value::is_array)
        .unwrap_or_else(|| serde_json::json!([]));
    value.serialize(serializer)
}

fn config_json_as_value<S>(raw: &str, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    let value =
        serde_json::from_str::<serde_json::Value>(raw).unwrap_or_else(|_| serde_json::json!({}));
    value.serialize(serializer)
}

/// `servers.port_allow_json`（TEXT）→ 响应里的 `port_allow` 数组。
///
/// 损坏的值按空数组输出，避免一个坏字段让整台服务器的响应变成 500；
/// 写路径总是写规范化的升序数组（见 [`crate::port_policy::PortPolicy`]）。
fn port_allow_json_as_value<S>(raw: &str, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    let value = serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .filter(serde_json::Value::is_array)
        .unwrap_or_else(|| serde_json::json!([]));
    value.serialize(serializer)
}

/// 网卡列表的对外形态：JSON 数组；损坏的值按空数组输出，避免一个坏字段
/// 把整台服务器的响应变成 500（与 `port_allow` 的处理一致）。
fn interfaces_json_as_value<S>(raw: &str, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    let value = serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .filter(serde_json::Value::is_array)
        .unwrap_or_else(|| serde_json::json!([]));
    value.serialize(serializer)
}

#[derive(Debug, Clone, FromRow, Serialize)]
pub struct Package {
    pub id: String,
    pub name: String,
    pub quota_bytes: Option<i64>,
    pub period_days: Option<i64>,
    pub direction: String,
    pub node_ratio: f64,
    /// 套餐限速档位（kbps）。`None` / `0` = 不限；只能映射成 Xray
    /// `policy.levels.N.bufferSize`，是近似限速而不是精确带宽。
    pub speed_limit_kbps: Option<i64>,
    /// 套餐级规则模板绑定；`null` = 套餐内用户未单独指定时跟随全局默认。
    pub rule_template_id: Option<String>,
    /// 套餐级订阅模板绑定；`null` = 不指定，用户未单独绑定则回落硬编码分组。
    pub subscription_template_id: Option<String>,
    /// 每个用户最多能创建多少条自助转发；0 = 不允许（迁移 0044 默认值）。
    pub forward_limit: i64,
    /// 每个用户最多能创建多少条自助链；0 = 不允许（迁移 0046 默认值）。
    pub chain_limit: i64,
    pub created_at: i64,
    /// 当前仍**有效**（`package_status_at == active`）的实例数；过期 /
    /// 停用 / 用尽的历史实例不算，也不再阻止删除模板。
    ///
    /// `packages::list` / `find_by_id` 用一条聚合查询带出，前端删除前据此提前禁用按钮。
    pub user_count: i64,
    /// 显式绑定的节点 id（升序）；未设范围时为空，此时该套餐可见全部节点。
    ///
    /// 与 [`Self::node_count`] 搭配才能区分「未设范围」和「显式一个都不给」：
    /// 前者 `node_ids` 为空但 `node_count` 是全部节点数，后者两者都为 0。
    #[sqlx(skip)]
    pub node_ids: Vec<String>,
    /// 实际可见节点数：未设范围时 = 全部节点数；显式空范围时 = 0。
    #[sqlx(skip)]
    pub node_count: usize,
    /// `all` = 未设范围（含以后新增的节点）；`custom` = 显式设过范围。
    ///
    /// 只靠 `node_ids`/`node_count` 在「系统里一个节点都没有」时无法区分
    /// 「全部」和「一个都不给」，这个字段把意图直接暴露出来。
    #[sqlx(skip)]
    pub node_scope: String,
    /// 允许自助转发落地的服务器 id（升序）；空 = 一台都不允许。
    ///
    /// 与节点范围不同，这里没有「未设置 = 全部」的历史语义：迁移 0044 之前
    /// 所有套餐都是空表，升级后默认就是「不允许任何服务器」。
    #[sqlx(skip)]
    pub forward_server_ids: Vec<String>,
    /// 允许用户自助使用的链模板 id（升序）；空 = 一个都不允许。
    ///
    /// 与自助转发白名单同一套语义：迁移 0046 之前没有行，升级后默认就是
    /// 「不允许任何模板」。
    #[sqlx(skip)]
    pub chain_template_ids: Vec<String>,
    /// 是否在用户自助商店展示（迁移 0076）。默认 0，历史套餐升级后不会自动上架。
    pub store_visible: bool,
    /// 商店价格（人民币整数分）。`None` = 未定价；上架时接口层要求 > 0。
    pub price_cents: Option<i64>,
    /// 商店排序值：越大越靠前；相同值再按价格升序。
    pub store_sort: i64,
    /// 商店展示的补充说明；`None` = 不展示。
    pub store_note: Option<String>,
}

#[derive(Debug, Clone, FromRow, Serialize)]
pub struct UserPackage {
    pub id: String,
    pub user_id: String,
    pub package_id: String,
    pub quota_override: Option<i64>,
    pub used_bytes: i64,
    pub direction: String,
    pub node_ratio: f64,
    pub expires_at: Option<i64>,
    pub reset_day: Option<i64>,
    pub status: String,
    pub created_at: i64,
}

/// 商店里的套餐展示行（迁移 0076）。
///
/// 只包含用户端需要的字段；节点范围/模板绑定等管理端信息不出现在商店接口里。
/// `price_cents` 在 SQL 里过滤了 NULL / <= 0，因此这里用非空 `i64`。
#[derive(Debug, Clone, FromRow)]
pub struct StorePackage {
    pub id: String,
    pub name: String,
    pub price_cents: i64,
    pub period_days: Option<i64>,
    pub quota_bytes: Option<i64>,
    pub speed_limit_kbps: Option<i64>,
    pub forward_limit: i64,
    pub chain_limit: i64,
    pub store_note: Option<String>,
}

/// 订单（迁移 0076，取消时间见迁移 0092，退款记录与兑换码脱敏后缀见 0108）。
///
/// `package_name_snapshot` 与 `amount_cents` 在下单时冻结；`currency` 恒为
/// `CNY`（迁移里的 CHECK 约束 + 接口层校验）。状态迁移严格为
/// `pending -> paid -> fulfilled`，以及用户自助取消的 `pending -> cancelled`；
/// 管理员取消 `pending|paid -> cancelled`（`paid` 必须确认退款）。`cancelled`
/// 与 `fulfilled` 都是终态，取消后可以重新下单同套餐。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct Order {
    pub id: String,
    pub user_id: String,
    pub package_id: String,
    pub package_name_snapshot: String,
    pub amount_cents: i64,
    pub currency: String,
    pub status: String,
    pub note: Option<String>,
    /// `manual` = 用户自助下单；`redeem` = 兑换码开通记录。
    pub provider: String,
    pub created_at: i64,
    pub paid_at: Option<i64>,
    pub fulfilled_at: Option<i64>,
    /// 用户取消时间（Unix 秒）；非 cancelled 订单为空。
    pub cancelled_at: Option<i64>,
    /// 管理员取消已支付订单并确认退款的时间（Unix 秒，迁移 0108）。
    /// 只有 `paid -> cancelled` 会写入；`pending` 取消为 NULL。
    pub refunded_at: Option<i64>,
    /// 管理员填写的退款备注（已 trim；迁移 0108）。仅已确认退款的取消有值。
    pub refund_note: Option<String>,
    /// 确认退款的管理员用户 id（迁移 0108）。
    pub refunded_by: Option<String>,
    pub assigned_package_instance_id: Option<String>,
    /// 兑换码开通记录的兑换码末尾 4 位（脱敏，迁移 0108）；手动订单为 NULL。
    /// 完整明文码只存在于 `redeem_codes.code`，不写入订单 / 审计 / 日志。
    pub redeem_code_last4: Option<String>,
    /// 管理端订单列表按 `user_id` 左连接 `users.username`；其它 `SELECT *`
    /// 查询（用户端 / 单条读取）没有该列，由 `sqlx(default)` 填 None。
    #[sqlx(default)]
    pub username: Option<String>,
    /// 下单（或兑换码兑换）时冻结的商品条款 JSON；历史订单为 NULL，开通时
    /// 回退到套餐模板现值。接口里解析成 JSON 对象输出，损坏时输出 null。
    #[serde(serialize_with = "terms_snapshot_as_json")]
    pub terms_snapshot: Option<String>,
}

/// 订单商品条款快照（迁移 0099）。
///
/// `name` / `price_cents` / `currency` 与订单既有列重复，但放在同一份 JSON
/// 里便于审计与未来扩展；开通与续期都只读这一份快照，不再读模板现值。
/// `entitlements`（迁移 0110）冻结自助转发/建链额度与白名单、节点范围与
/// 规则/订阅模板绑定；历史订单缺字段为 `None`，读取时回退到套餐模板现值。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrderTerms {
    pub name: String,
    pub price_cents: i64,
    pub currency: String,
    pub quota_bytes: Option<i64>,
    pub period_days: Option<i64>,
    pub speed_limit_kbps: Option<i64>,
    pub direction: String,
    pub node_ratio: f64,
    /// 购买 / 兑换时冻结的其余套餐权益；`None` = 历史订单，继续跟随模板。
    #[serde(default)]
    pub entitlements: Option<OrderEntitlements>,
}

/// 套餐权益快照（迁移 0110）：下单 / 兑换码兑换时从套餐模板冻结，开通时
/// 写入 `user_packages.entitlements_snapshot`。
///
/// 这些字段此前都实时读模板，管理员改模板会静默改变已购实例的权益。
/// 字段与 `packages` / 关联表一一对应，但**不**随模板后续修改而变化。
/// `rule_template_id` / `subscription_template_id` 显式为 `None` 表示「购买时
/// 就没有绑定」，与「历史实例没有快照」是两回事：前者不回退 live。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderEntitlements {
    /// 每个用户最多能创建多少条自助转发；0 = 不允许。
    pub forward_limit: i64,
    /// 允许自助转发落地的服务器 id（升序）；空 = 一台都不允许。
    #[serde(default)]
    pub forward_server_ids: Vec<String>,
    /// 每个用户最多能创建多少条自助链；0 = 不允许。
    pub chain_limit: i64,
    /// 允许用户自助使用的链模板 id（升序）；空 = 一个都不允许。
    #[serde(default)]
    pub chain_template_ids: Vec<String>,
    /// `false` = 未设范围（全部节点）；`true` = 只允许 `node_ids`。
    pub node_scope_explicit: bool,
    /// 显式节点范围（升序）；`node_scope_explicit = false` 时为空。
    #[serde(default)]
    pub node_ids: Vec<String>,
    /// 套餐级规则模板绑定；`None` = 购买时未绑定（不回落 live）。
    #[serde(default)]
    pub rule_template_id: Option<String>,
    /// 套餐级订阅模板绑定；`None` = 购买时未绑定（不回落 live）。
    #[serde(default)]
    pub subscription_template_id: Option<String>,
}

impl OrderEntitlements {
    /// 用套餐模板当前值构造权益快照（调用方需保证 `Package` 已由
    /// `packages::find_by_id` / `list` 补全节点范围与白名单）。
    pub fn from_package(package: &Package) -> Self {
        Self {
            forward_limit: package.forward_limit,
            forward_server_ids: package.forward_server_ids.clone(),
            chain_limit: package.chain_limit,
            chain_template_ids: package.chain_template_ids.clone(),
            node_scope_explicit: package.node_scope == "custom",
            node_ids: package.node_ids.clone(),
            rule_template_id: package.rule_template_id.clone(),
            subscription_template_id: package.subscription_template_id.clone(),
        }
    }
}

impl OrderTerms {
    /// 用下单时的套餐模板值构造条款快照。
    pub fn from_package(package: &Package, price_cents: i64) -> Self {
        Self {
            name: package.name.clone(),
            price_cents,
            currency: "CNY".to_string(),
            quota_bytes: package.quota_bytes,
            period_days: package.period_days,
            speed_limit_kbps: package.speed_limit_kbps,
            direction: package.direction.clone(),
            node_ratio: package.node_ratio,
            entitlements: Some(OrderEntitlements::from_package(package)),
        }
    }
}

impl Order {
    /// 解析下单时冻结的条款快照；历史订单（NULL）或损坏 JSON 返回 None，
    /// 调用方据此回退到当前套餐模板。
    pub fn snapshot_terms(&self) -> Option<OrderTerms> {
        self.terms_snapshot
            .as_deref()
            .and_then(|raw| serde_json::from_str::<OrderTerms>(raw).ok())
    }
}

fn terms_snapshot_as_json<S>(raw: &Option<String>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match raw
        .as_deref()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
    {
        Some(value) => value.serialize(serializer),
        None => serializer.serialize_none(),
    }
}

/// 兑换码（迁移 0076）。
///
/// `code` 是大写 base32；接口层生成时返回一次明文，之后只用于兑换和管理端
/// 查询。`used_at` 为空表示未使用，`used_by` 与它同时写入。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct RedeemCode {
    pub code: String,
    pub package_id: String,
    /// 生成者。迁移 0097 恢复了 0076 的 `NOT NULL` 约束；删除生成者时由
    /// 应用在同一事务把它转给当前操作管理员，不会留下 NULL。
    pub created_by: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub used_by: Option<String>,
    pub used_at: Option<i64>,
    /// 管理端显式作废时间（迁移 0100）；与 `used_at` 分开记录。
    pub revoked_at: Option<i64>,
}

/// 套餐实例视图：join 套餐模板带出名称与「生效额度」。
///
/// `quota_bytes` 是生效值：`quota_override` 为空时沿用套餐额度；
/// 显式写 0 原样返回 0，由展示层按「显式不限」处理（区别于 null 的继承语义）。
/// `quota_override` 同时原样回显，前端才能把「改回继承」表达成显式 `null`。
///
/// `status` 是**计算值**（`active | expired | exhausted | disabled`），库里存的
/// 原始状态在 `raw_status` 里，不对外暴露。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct UserPackageView {
    pub id: String,
    /// 仅用于按用户分组装配，不对外暴露。
    #[serde(skip)]
    pub user_id: String,
    pub package_id: String,
    pub package_name: String,
    /// 原始覆写值：null = 继承套餐额度，0 = 显式不限，N = 覆写。
    pub quota_override: Option<i64>,
    pub quota_bytes: Option<i64>,
    pub used_bytes: i64,
    pub expires_at: Option<i64>,
    pub reset_day: Option<i64>,
    /// 库里存的原始状态，只用于计算 `status`。
    #[serde(skip)]
    pub raw_status: String,
    /// 视图层计算后的状态，见 [`UserPackageView::status_at`]。
    #[sqlx(default)]
    pub status: String,
    pub direction: String,
    pub node_ratio: f64,
    /// 套餐限速档位（kbps），来自所引用套餐模板的 `packages.speed_limit_kbps`。
    ///
    /// `None` / `0` 都表示不限；它是 Xray `bufferSize` 换算出的近似限速，
    /// 不是精确带宽。多个实例并存时由调用方按「主套餐」口径取用。
    pub speed_limit_kbps: Option<i64>,
}

/// 计算套餐实例状态所需的最小事实；视图与订阅授权共用同一套口径。
///
/// 顺序即优先级：`disabled` > `expired` > `exhausted` > `active`。
pub fn package_status_at(
    raw_status: &str,
    expires_at: Option<i64>,
    quota_bytes: Option<i64>,
    used_bytes: i64,
    now: i64,
) -> &'static str {
    if raw_status != "active" {
        return "disabled";
    }
    if expires_at.is_some_and(|expires_at| expires_at <= now) {
        return "expired";
    }
    // 0 表示显式不限，不算用尽；只有正额度且已用 >= 额度才算 exhausted。
    if quota_bytes.is_some_and(|quota| quota > 0 && used_bytes >= quota) {
        return "exhausted";
    }
    "active"
}

/// 套餐实例是否还能用（订阅资格/下发的唯一口径）。
pub fn package_is_usable_at(
    raw_status: &str,
    expires_at: Option<i64>,
    quota_bytes: Option<i64>,
    used_bytes: i64,
    now: i64,
) -> bool {
    package_status_at(raw_status, expires_at, quota_bytes, used_bytes, now) == "active"
}

impl UserPackageView {
    /// 按给定时刻计算状态。
    pub fn status_at(&self, now: i64) -> &'static str {
        package_status_at(
            &self.raw_status,
            self.expires_at,
            self.quota_bytes,
            self.used_bytes,
            now,
        )
    }

    /// 用给定时刻的状态覆盖 `status` 字段；仓储在读出原始行后统一调用。
    pub fn resolve_status(mut self, now: i64) -> Self {
        self.status = self.status_at(now).to_string();
        self
    }

    /// 该实例当前是否还能用（订阅资格判定复用它）。
    pub fn is_usable(&self) -> bool {
        self.is_usable_at(crate::time::now())
    }

    pub fn is_usable_at(&self, now: i64) -> bool {
        self.status_at(now) == "active"
    }
}

/// 规则模板的原始行：`rules` 是库里存的 JSON 数组文本。
///
/// 单独拆一行模型是因为 `rules` 需要在读出后解析成数组再对外，
/// 和 [`AuditRow`] / [`Certificate`] 的处理方式一致。
#[derive(Debug, Clone, FromRow)]
pub struct RuleTemplateRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub rules: String,
    pub is_default: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 规则模板对外视图：`rules` 已解析成字符串数组，`is_default` 是布尔值。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RuleTemplate {
    pub id: String,
    pub name: String,
    pub description: String,
    pub rules: Vec<String>,
    pub is_default: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<RuleTemplateRow> for RuleTemplate {
    fn from(row: RuleTemplateRow) -> Self {
        Self {
            id: row.id,
            name: row.name,
            description: row.description,
            // 写入前都过校验，脏数据（手工改库）退化成空数组而不是 500。
            rules: serde_json::from_str(&row.rules).unwrap_or_default(),
            is_default: row.is_default != 0,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

/// 订阅模板的库行：`groups_json` 是原始 JSON 文本。
#[derive(Debug, Clone, FromRow)]
pub struct SubscriptionTemplateRow {
    pub id: String,
    pub name: String,
    pub groups_json: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 订阅模板对外视图：`groups` 已解析成声明式分组数组。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SubscriptionTemplate {
    pub id: String,
    pub name: String,
    pub groups: Vec<SubscriptionGroup>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<SubscriptionTemplateRow> for SubscriptionTemplate {
    fn from(row: SubscriptionTemplateRow) -> Self {
        Self {
            id: row.id,
            name: row.name,
            // 写入前都过校验，脏数据（手工改库）退化成空数组而不是 500。
            groups: serde_json::from_str(&row.groups_json).unwrap_or_default(),
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

/// 用户列表/详情视图：用户本体 + 名下所有套餐实例（一次查询装配）。
#[derive(Debug, Clone, Serialize)]
pub struct UserView {
    pub id: String,
    pub username: String,
    pub role: String,
    pub status: String,
    pub short_code: String,
    pub quota_bytes: Option<i64>,
    pub used_bytes: i64,
    /// 用户级规则模板绑定；订阅解析从这一级开始（`?rule=` 之后）。
    pub rule_template_id: Option<String>,
    /// 用户级订阅模板绑定；订阅解析从这一级开始。
    pub subscription_template_id: Option<String>,
    pub created_at: i64,
    /// 名下套餐实例数；与 `packages.len()` 一致，方便前端分页/汇总时少算一次。
    pub package_count: i64,
    pub packages: Vec<UserPackageView>,
    /// 是否已超出账户总额度（`users.quota_bytes` 非空且 `used_bytes >= quota_bytes`）。
    /// 由后端算，前端不要自己拿 used/quota 去比。
    pub quota_exceeded: bool,
    /// 当前生效套餐实例的额度合计；`null` 表示其中至少一张不限量（合计也就无上限）。
    ///
    /// 有生效卡时只看 `status == active` 的实例（与 `/me/summary` 页面、
    /// 订阅流量头的 active 口径一致）；没有生效卡但仍有历史卡时回退到全部
    /// 实例聚合，避免「已用 0 / 某张卡额度」的误导组合。
    pub package_quota_bytes: Option<i64>,
    /// 与 `package_quota_bytes` 同一批实例的已用合计（active 优先，否则历史）。
    pub package_used_bytes: i64,
    /// 名下实例里最严重的状态：`exhausted > expired > disabled > active`；无实例为 `none`。
    ///
    /// 用户被断流时 `users.status` 仍是 `active`，只看账号状态会漏掉真正的问题。
    pub package_worst_status: String,
}

impl From<(User, Vec<UserPackageView>)> for UserView {
    fn from((user, packages): (User, Vec<UserPackageView>)) -> Self {
        // 套餐流量列的聚合口径与 /me/summary 对齐：有 active 卡时只算 active
        // 卡（不把过期 / 用尽旧卡的历史累计混进来）；全都没有生效卡时回退到
        // 全部历史实例，保留「已用满 / 已过期」的展示。
        let basis: Vec<UserPackageView> = if packages.iter().any(|item| item.status == "active") {
            packages
                .iter()
                .filter(|item| item.status == "active")
                .cloned()
                .collect()
        } else {
            packages.clone()
        };
        let has_active = packages.iter().any(|item| item.status == "active");
        let quota_exceeded = user
            .quota_bytes
            .is_some_and(|quota| user.used_bytes >= quota);
        let active_used: i64 = basis
            .iter()
            .map(|item| item.used_bytes.max(0))
            .fold(0i64, i64::saturating_add);
        // 有 active 卡且账户总闸未满时走统一的 active_usage 口径：账户总闸
        // 剩余额度同样约束套餐剩余，历史旧卡占用不会让 remaining 虚高。
        // 账户总闸已满时保留既有行为（套餐列仍显示 active 卡自身用量，
        // 超额状态由 quota_exceeded 单独表达）。
        let (package_quota_bytes, package_used_bytes) = if has_active && !quota_exceeded {
            let usage = active_usage(
                active_used,
                aggregate_quota(&basis),
                user.used_bytes,
                user.quota_bytes,
            );
            (usage.quota_bytes, usage.used_bytes)
        } else {
            (
                crate::subscribe::clamped_total(aggregate_quota(&basis), user.quota_bytes)
                    .and_then(|limit| i64::try_from(limit).ok()),
                active_used,
            )
        };
        Self {
            id: user.id,
            username: user.username,
            role: user.role,
            status: user.status,
            short_code: user.short_code,
            quota_bytes: user.quota_bytes,
            used_bytes: user.used_bytes,
            rule_template_id: user.rule_template_id,
            subscription_template_id: user.subscription_template_id,
            created_at: user.created_at,
            package_count: packages.len() as i64,
            quota_exceeded,
            // 与 /me/summary 同一条口径：套餐合计还要再受账户总额度总闸约束
            // （`clamped_total`），列表里的「套餐额度」不能显示成比账户可用额度更大。
            package_quota_bytes,
            package_used_bytes,
            package_worst_status: worst_status(&packages).to_string(),
            packages,
        }
    }
}

/// PATCH 请求字段的三态：字段缺失 / 显式 null / 具体值。
///
/// 只用 `Option<T>` 无法区分「没传」和「传了 null」，而 PATCH 语义要求
/// 后者把可空列清空，所以这里显式建模。`#[serde(default)]` 负责缺失态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Patch<T> {
    #[default]
    Missing,
    Null,
    Value(T),
}

impl<T> Patch<T> {
    pub fn is_set(&self) -> bool {
        !matches!(self, Self::Missing)
    }

    /// 转成要写库的值：缺失与 null 都是 `None`，调用方用 `is_set()` 区分是否更新。
    pub fn value(self) -> Option<T> {
        match self {
            Self::Value(value) => Some(value),
            Self::Missing | Self::Null => None,
        }
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Patch<T> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        Ok(match Option::<T>::deserialize(deserializer)? {
            Some(value) => Self::Value(value),
            None => Self::Null,
        })
    }
}

/// 登录后的当前用户视图（不含密码哈希）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionUser {
    pub id: String,
    pub username: String,
    pub role: String,
    pub short_code: String,
}

/// 管理端概览：只放聚合后的计数，不携带任何明细行。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Overview {
    pub servers: ServerStats,
    pub users: UserStats,
    pub packages: PackageStats,
    pub traffic: TrafficStats,
    pub alerts: AlertStats,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ServerStats {
    pub total: i64,
    pub online: i64,
}

/// 公开状态页的汇总数字。
///
/// 刻意不包含用户/套餐/证书等管理端口径：这个结构会被原样序列化到
/// 无需登录的 `/api/v1/public/status`，字段本身即白名单。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PublicSummary {
    pub servers_total: i64,
    pub servers_online: i64,
    pub nodes_total: i64,
    pub traffic_today: i64,
    pub traffic_month: i64,
    /// 主控所在国家/地区代码（ISO 3166-1 alpha-2，大写）；未公开/未配置为 `None`。
    ///
    /// 由主控按 `settings.public_master_location` 与有效国家
    /// （`master_country_override` 优先，否则 `master_country_detected`）填充：
    /// 开关关闭时恒为 `None`，即使数据库里已经配置/探测到代码也不泄漏。
    pub master_country_code: Option<String>,
}

/// 一条服务器采样（调度器每 1 分钟写一行）。
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ServerSample {
    pub server_id: String,
    pub ts: i64,
    /// 这一行覆盖的秒数（迁移 0084）：新采样是 60，0.19.9 及更早的存量行是
    /// 300。中断分钟按它加权，**不能**再假设一行就是 1 分钟。
    ///
    /// English: seconds covered by this row (migration 0084): 60 for new samples,
    /// 300 for legacy rows from 0.19.9 and earlier. Outage minutes weight by it.
    pub sample_secs: i64,
    pub online: bool,
    pub load1: f64,
    pub mem_used: i64,
    pub mem_total: i64,
    pub disk_used: i64,
    pub disk_total: i64,
    /// 采样时刻的整机 CPU 使用率（0–100）；NULL = 未知（迁移 0079）。
    pub cpu_percent: Option<f64>,
    /// 采样时刻的 TCP ESTABLISHED 连接数；NULL = 未知，不能当成 0。
    pub conn_count: Option<i64>,
    /// 采样时刻的进程/线程调度实体总数（`/proc/loadavg` 的 `running/total`）；
    /// NULL = 未知，不能当成 0。
    pub process_count: Option<i64>,
    /// 采样时刻的 TCP 握手 RTT（毫秒）；NULL = 当时没有有效探测结果。
    pub latency_ms: Option<i64>,
    /// 采样时刻的接收速率（字节/秒）；NULL = 当时没有可用速率（旧 Agent / 回绕被丢弃）。
    pub rx_bps: Option<f64>,
    /// 采样时刻的发送速率（字节/秒）；NULL 的含义同上。
    pub tx_bps: Option<f64>,
}

/// 管理端指标历史的一个桶（一台服务器、一个下采样步长）。
///
/// 由 `repo::server_metrics::series` 返回：`ts` 是桶起点，所有数值都是桶内
/// `AVG`。SQLite 的 `AVG` 自动跳过 NULL，整桶都没有有效值时是 `None`，接口
/// 层序列化为 `null`，**不是 0**（0 会被前端画成「机器空闲 / 零连接」）。
///
/// 整数类指标（内存 / 磁盘字节、连接数、进程数）也用 `f64` 承载：rollup 表
/// 的对应列是 REAL，因为桶内平均可能是小数（例如 1.5 个连接）；API 序列化
/// 时整数值再以整数外观输出。
#[derive(Debug, Clone, Copy, PartialEq, FromRow)]
pub struct ServerMetricPoint {
    /// 桶起点（Unix 秒，按请求的步长对齐）。
    pub ts: i64,
    /// 桶内 `AVG(cpu_percent)`（0–100）；整桶 NULL 时为 `None`。
    pub cpu_percent: Option<f64>,
    /// 桶内 `AVG(load1)`。
    pub load1: Option<f64>,
    /// 桶内 `AVG(mem_used)`（字节）。
    pub mem_used: Option<f64>,
    /// 桶内 `AVG(mem_total)`（字节）。
    pub mem_total: Option<f64>,
    /// 桶内 `AVG(disk_used)`（字节）。
    pub disk_used: Option<f64>,
    /// 桶内 `AVG(disk_total)`（字节）。
    pub disk_total: Option<f64>,
    /// 桶内 `AVG(rx_bps)`（字节/秒）。
    pub rx_bps: Option<f64>,
    /// 桶内 `AVG(tx_bps)`（字节/秒）。
    pub tx_bps: Option<f64>,
    /// 桶内 `AVG(conn_count)`（TCP ESTABLISHED 连接数）。
    pub conn_count: Option<f64>,
    /// 桶内 `AVG(process_count)`（进程/线程调度实体总数）。
    pub process_count: Option<f64>,
}

/// 一台服务器在 24h / 7d 窗口内的可用率；没有采样时对应字段为 `None`。
#[derive(Debug, Clone, FromRow)]
pub struct ServerUptime {
    pub server_id: String,
    pub uptime_24h: Option<f64>,
    pub uptime_7d: Option<f64>,
}

/// 一台服务器 24h 的采样汇总：在线占比 + 在线采样延迟。
///
/// 只有窗口内**至少有一条采样**的服务器才会出现在结果里；没有采样就没有
/// 这一行，调用方据此区分「没有数据」与「可用率为 0」。`latency_ms` 为
/// `None` 表示有采样但没有一次有效延迟（旧 Agent / 探测失败），不能写成 0。
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct ServerUptimeMetrics {
    pub server_id: String,
    /// 24h 窗口内的采样行数；有这一行就必然 >= 1。
    pub samples: i64,
    /// 窗口内 `online = 1` 的采样行数（0..=samples）。
    pub online_samples: i64,
    /// 在线采样的平均 RTT（毫秒，四舍五入）；没有有效延迟时为 `None`。
    pub latency_ms: Option<i64>,
}

/// 一台服务器某个小时桶内的平均在线比例。
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ServerHourlyBucket {
    pub server_id: String,
    /// 小时起点（Unix 秒，整点）。
    pub ts: i64,
    pub online_ratio: f64,
}

/// 管理员「服务器态势」接口的 24h 汇总行（每台服务器一行，跨服务器一次 GROUP BY）。
///
/// `samples` / `online_samples` 是 5 分钟采样的原始计数，接口层用它算加权
/// 可用率：先按服务器算，再按样本数加权成全局 24h 可用率，而不是把各服务器
/// 的均值再平均（那会让采样少的机器权重过大）。
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ServerHealthSummaryRow {
    pub server_id: String,
    /// 窗口内采样行数；有这一行就必然 >= 1。
    pub samples: i64,
    /// 窗口内 `online = 1` 的采样行数（0..=samples）。
    pub online_samples: i64,
    /// 窗口内单次采样的最坏磁盘占用比（0..1）；没有有效 `disk_total` 时为 `None`。
    pub worst_disk_ratio: Option<f64>,
}

/// 管理员「服务器态势」接口的一个时间桶（跨服务器一次 GROUP BY）。
///
/// 只返回**有采样**的 `(server, bucket)`；没有采样的桶由接口层补 `null`，
/// 绝不补 0（0 会被画成「机器好好的、负载为零」）。`samples` /
/// `online_samples` 会原样下发：前端按桶做加权平均时，`online` 的多数判定
/// 不能替代真实比例（7/12 在线在 `online = true` 下会被误当成 100%）。
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ServerHealthBucketRow {
    pub server_id: String,
    /// 桶起点（Unix 秒，按请求的桶宽对齐）。
    pub ts: i64,
    /// 桶内采样行数；有这一行就必然 >= 1。
    pub samples: i64,
    /// 桶内 `online = 1` 的采样行数。
    pub online_samples: i64,
    /// 桶内 `AVG(load1)`。
    pub load1: f64,
    /// 桶内有效采样的 `AVG(mem_used / mem_total)`；没有有效分母时为 `None`。
    pub mem_ratio: Option<f64>,
    /// 桶内有效采样的 `AVG(disk_used / disk_total)`；没有有效分母时为 `None`。
    pub disk_ratio: Option<f64>,
}

/// 公开状态页迷你图的一个 5 分钟桶，**跨服务器**聚合（只含在线采样）。
///
/// 三个数值列都是 `Option`：桶里没有任何可用数据时是 `None`（接口序列化为
/// `null`），不是 0。0 会被前端画成「完全没有流量 / 0 ms」，与「没有数据」混淆。
#[derive(Debug, Clone, Copy, PartialEq, FromRow)]
pub struct ServerSeriesBucket {
    /// 桶起点（Unix 秒，已对齐到 300 秒）。
    pub ts: i64,
    /// 桶内所有在线服务器的接收速率之和（字节/秒）；全为 NULL 时是 `None`。
    pub rate_rx_bps: Option<f64>,
    /// 同 [`ServerSeriesBucket::rate_rx_bps`]，发送方向。
    pub rate_tx_bps: Option<f64>,
    /// 桶内在线服务器延迟的算术平均（毫秒，四舍五入为整数）；全为 NULL 时是 `None`。
    pub latency_ms: Option<i64>,
}

/// 一台服务器某个 UTC+8 自然日的公开可用率桶（公开节点详情页 `buckets_7d`）。
///
/// `online_ratio` 是当天的 `AVG(online)`；查询只返回有采样的日子，空日子由
/// 接口层补 `null`，**不用 0 冒充「完美可用」**。`day` 与 `traffic_daily.day`
/// 同口径（UTC+8），不是 UTC 日期。
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ServerDailyBucket {
    pub server_id: String,
    /// UTC+8 自然日，`YYYY-MM-DD`。
    pub day: String,
    /// 当天 `AVG(online)`，0..1；有采样时不会为 NULL。
    pub online_ratio: Option<f64>,
    /// 当天采样行数（5 分钟粒度）；没有采样的日子不会出现在查询结果里。
    pub samples: i64,
}

/// 一台服务器某个 UTC+8 自然日内 6 小时段的公开可用率桶
/// （公开节点详情页 `buckets_7d_6h`）。
///
/// 段按 UTC+8 的 00–06 / 06–12 / 12–18 / 18–24 切分，`start_ts` 就是段起点的
/// UTC Unix 秒。`online_ratio` 是段内 `AVG(online)`；查询只返回有采样的段，
/// 空段由接口层补 `null` + `samples: 0`，**不用 0 冒充「完美可用」**。
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ServerSixHourBucket {
    pub server_id: String,
    /// 段起点（Unix 秒，UTC，对齐到 UTC+8 的 6 小时边界）。
    pub start_ts: i64,
    /// 段内 `AVG(online)`，0..1；有采样时不会为 NULL。
    pub online_ratio: Option<f64>,
    /// 段内采样行数（5 分钟粒度，整段为 72）；没有采样的段不会出现在查询结果里。
    pub samples: i64,
}

/// 一台服务器某个整点小时桶的公开趋势（公开节点详情页 `series_24h`）。
///
/// 四个数值列都是 `Option`：该小时内没有**在线**采样时是 `None`（接口序列化为
/// `null`），不是 0。`outage_secs` 是该小时 `online = 0` 的采样覆盖秒数，
/// 调用方除以 60 得到中断分钟数；旧 300 秒行按 5 分钟计入，不会低估。
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ServerHourlySeriesBucket {
    pub server_id: String,
    /// 小时起点（Unix 秒，整点）。
    pub ts: i64,
    /// 该小时在线采样的 `AVG(rx_bps)`（NULL 不参与平均）；没有在线采样时是 `None`。
    pub rate_rx_bps: Option<f64>,
    /// 同 [`ServerHourlySeriesBucket::rate_rx_bps`]，发送方向。
    pub rate_tx_bps: Option<f64>,
    /// 该小时在线采样的 `ROUND(AVG(latency_ms))`；没有有效值时为 `None`。
    pub latency_ms: Option<i64>,
    /// 该小时 `online = 0` 的采样覆盖秒数；全在线是 0。
    pub outage_secs: i64,
}

/// 一台服务器上启用的入站数量（公开节点详情页 `inbound_count`）。
///
/// 只暴露**数量**：不读协议、端口、tag、地址或配置，避免公开页泄露拓扑。
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct ServerInboundCount {
    pub server_id: String,
    pub inbound_count: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct UserStats {
    pub total: i64,
    pub active: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PackageStats {
    /// 套餐模板数。
    pub total: i64,
    /// 已售出的套餐实例数（user_packages 行数）。
    pub instances: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct TrafficStats {
    /// 今天（UTC+8）的加权流量。
    pub today_bytes: i64,
    /// 本月（UTC+8）的加权流量。
    pub month_bytes: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct AlertStats {
    pub expired_instances: i64,
    pub exhausted_instances: i64,
    pub offline_servers: i64,
    /// 30 天内到期（含已过期）的证书数；没有证书时恒为 0。
    pub expiring_certs: i64,
}

/// 趋势图的一天：`date` 是 UTC+8 自然日，缺数据的天由仓储补 0。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct TrafficDay {
    pub date: String,
    pub uplink: i64,
    pub downlink: i64,
    pub weighted: i64,
}

/// 节点维度流量聚合（`days` 窗口内），附带今日/本月加权值。
///
/// `node_tag` 来自 `traffic_node_daily`，节点元数据来自 `nodes` JOIN；节点一旦
/// 删除，历史行仍在库里但不会再出现在列表/详情里（详见迁移 0009 的注释）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, FromRow)]
pub struct NodeTrafficRow {
    pub node_id: String,
    pub node_tag: String,
    pub name: String,
    pub server_id: String,
    pub server_name: String,
    pub protocol: String,
    pub transport: String,
    pub security: String,
    pub uplink: i64,
    pub downlink: i64,
    pub weighted: i64,
    pub today_bytes: i64,
    pub month_bytes: i64,
}

/// 某节点下单个用户的流量切片（`days` 窗口内，按 `weighted` 降序）。
///
/// `user_id = ''` 的无法归因流量不会出现在这里，但仍计入节点总量。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, FromRow)]
pub struct NodeUserRow {
    pub user_id: String,
    pub username: String,
    pub uplink: i64,
    pub downlink: i64,
    pub weighted: i64,
}

/// 转发对账窗口的合计：`bytes` 是原始上下行之和，`weighted` 是计费值。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ForwardTrafficTotals {
    pub bytes: i64,
    pub weighted: i64,
}

/// 转发对账的一天；`day` 是 UTC+8 自然日，缺数据的天由仓储补 0。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ForwardTrafficDay {
    pub day: String,
    pub bytes: i64,
    pub weighted: i64,
}

/// 按转发规则聚合的一行（窗口内）。
///
/// 转发或用户被删除后 `forward_traffic_daily` 的历史行仍在：JOIN 不到名字时
/// `name` / `user_name` 回落为「已删除」，并用 `forward_deleted` / `user_deleted`
/// 标记，前端可据此按当前语言显示，而不是丢掉整行。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ForwardTrafficRow {
    pub forward_id: String,
    pub name: String,
    pub forward_deleted: bool,
    pub user_id: String,
    pub user_name: String,
    pub user_deleted: bool,
    pub bytes: i64,
    pub weighted: i64,
}

/// `GET /api/v1/forward-traffic` 的完整响应。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ForwardTrafficSummary {
    pub totals: ForwardTrafficTotals,
    /// 窗口内每天一行（升序、缺失日补 0）。
    pub days: Vec<ForwardTrafficDay>,
    /// 窗口内按转发规则聚合；已删除的转发/用户保留行。
    pub by_forward: Vec<ForwardTrafficRow>,
}

/// 转发链入口对流窗口的合计（迁移 0073）。
///
/// 口径与 [`ForwardTrafficTotals`] 相同，但来源是 `chain_traffic_daily`：
/// `bytes` 是链入口的原始上下行之和，`weighted` 是按套餐口径换算后的值。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ChainTrafficTotals {
    pub bytes: i64,
    pub weighted: i64,
}

/// 转发链入口对流的一天；`day` 是 UTC+8 自然日，缺数据的天由仓储补 0。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ChainTrafficDay {
    pub day: String,
    pub bytes: i64,
    pub weighted: i64,
}

/// `repo::chain_traffic::summary` 的完整结果。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ChainTrafficSummary {
    pub totals: ChainTrafficTotals,
    /// 窗口内每天一行（升序、缺失日补 0）。
    pub days: Vec<ChainTrafficDay>,
}

/// 一条断流事件：某用户被从某台服务器的下发配置中移除，或重新加回。
///
/// `kind` 是 `removed` / `restored`；`message` 是落库时定稿的中文说明，前端直接
/// 展示即可；`reason` 保留机器可读的原因码（`exhausted` / `expired` / `disabled` /
/// `inactive` / `recovered`，多因逗号分隔）供筛选/统计使用。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct EnforcementEvent {
    pub id: String,
    /// `removed` | `restored`。
    pub kind: String,
    pub user_id: String,
    pub username: String,
    pub server_id: String,
    pub server_name: String,
    pub reason: String,
    pub message: String,
    pub created_at: i64,
}

/// 管理端事件列表用的完整视图：在 [`EnforcementEvent`] 基础上带上确认状态、
/// 发布时的配置版本与最终确认时间。
///
/// `status` 取值：`applied`（已确认）/ `pending`（等 Agent 确认）/ `superseded`
/// （版本被覆盖，从未生效）/ `expired`（超过保留期或服务器已删除，不再重试）。
/// 默认事件列表（`status=applied`）不含 pending，避免把未生效的意图写进完成日志。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct EnforcementEventAdminView {
    pub id: String,
    pub kind: String,
    pub user_id: String,
    pub username: String,
    pub server_id: String,
    pub server_name: String,
    pub reason: String,
    pub message: String,
    pub created_at: i64,
    pub status: String,
    pub config_version: Option<i64>,
    pub applied_at: Option<i64>,
}

/// 套餐实例额度合计：任意一张不限量（生效额度为 `None` 或 `0`）则整体不限。
///
/// 用户列表的 `package_quota_bytes` 与订阅 `Subscription-Userinfo` 的 `total`
/// 共用这一口径：多张卡累加，任何一张不限量都会让合计失去上限。
pub fn aggregate_quota(packages: &[UserPackageView]) -> Option<i64> {
    let mut total: i64 = 0;
    for package in packages {
        match package.quota_bytes {
            Some(quota) if quota > 0 => total = total.saturating_add(quota),
            _ => return None,
        }
    }
    Some(total)
}

/// 生效套餐实例 + 账户总额度总闸的统一用量口径。
///
/// `/me/summary`、订阅 `Subscription-Userinfo` 与用户列表的
/// `package_used_bytes` / `package_quota_bytes` 共用，避免三处各自推导导致
/// 「账户总闸未满但历史已用占用额度」时剩余额度虚高。
///
/// * `active_used`：当前 `status_at(now) == "active"` 实例的已用合计；
/// * `package_total`：同一批 active 实例的额度合计（`aggregate_quota`）；
/// * `account_used` / `account_quota`：`users.used_bytes` / `users.quota_bytes`。
///
/// 口径：
/// 1. 账户总闸已满（`account_quota` 非空且 `account_used >= account_quota`）：
///    used = max(account_used, active_used)，limit = account_quota，remaining = 0；
/// 2. 否则 limit = `clamped_total(package_total, account_quota)`；剩余额度同时
///    受 active 卡余额与账户总闸余额约束：
///    `remaining = min(limit - active_used, account_quota - account_used)`，
///    `used = limit - remaining`。这样历史累计（旧卡过期/用尽）仍在账户总闸里
///    占用额度时，不会把账户剩余夸大成整张总闸；
/// 3. 没有任何额度上限（limit 为 `None` 或 `<= 0`）时 used = active_used，
///    remaining 为 `None`（不限量）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ActiveUsage {
    pub used_bytes: i64,
    pub quota_bytes: Option<i64>,
    pub remaining_bytes: Option<i64>,
}

pub fn active_usage(
    active_used: i64,
    package_total: Option<i64>,
    account_used: i64,
    account_quota: Option<i64>,
) -> ActiveUsage {
    let active_used = active_used.max(0);
    let account_used = account_used.max(0);
    if let Some(quota) = account_quota {
        if account_used >= quota {
            return ActiveUsage {
                used_bytes: account_used.max(active_used),
                quota_bytes: Some(quota),
                remaining_bytes: Some(0),
            };
        }
    }
    let limit = crate::subscribe::clamped_total(package_total, account_quota)
        .and_then(|limit| i64::try_from(limit).ok());
    match limit {
        Some(limit) if limit > 0 => {
            let active_remaining = limit.saturating_sub(active_used).max(0);
            let remaining = match account_quota {
                Some(quota) => active_remaining.min(quota.saturating_sub(account_used).max(0)),
                None => active_remaining,
            };
            ActiveUsage {
                used_bytes: limit.saturating_sub(remaining).max(0),
                quota_bytes: Some(limit),
                remaining_bytes: Some(remaining),
            }
        }
        limit => ActiveUsage {
            used_bytes: active_used,
            quota_bytes: limit,
            remaining_bytes: None,
        },
    }
}

/// 取最严重状态；顺序与「影响用户的程度」一致。
fn worst_status(packages: &[UserPackageView]) -> &'static str {
    if packages.is_empty() {
        return "none";
    }
    let has = |status: &str| packages.iter().any(|p| p.status == status);
    // 只要还有一张生效中的卡，账户就仍可用；不能因为另一张耗尽/过期而
    // 在列表里显示“已被断流”（断流判定也是任何一张可用即保留）。
    if has("active") {
        "active"
    } else if has("exhausted") {
        "exhausted"
    } else if has("expired") {
        "expired"
    } else if has("disabled") {
        "disabled"
    } else {
        "active"
    }
}

#[cfg(test)]
mod node_tag_tests {
    use super::*;

    #[test]
    fn rejects_at_in_node_tag() {
        let error = validate_node_tag("hk@1").unwrap_err();
        assert_eq!(error.code, "node.tag_invalid");
        assert_eq!(error.params["tag"], "hk@1");
        assert!(error.message.contains("不能包含 @"), "{}", error.message);
        assert!(
            error.message.contains("cannot contain @"),
            "{}",
            error.message
        );
    }

    #[test]
    fn normal_tags_are_unchanged() {
        assert!(validate_node_tag("hk-1").is_ok());
        assert!(validate_node_tag("legacy_tag").is_ok());
        assert!(validate_node_tag("  hk-1  ").is_ok());
    }
}

#[cfg(test)]
mod view_tests {
    use super::*;

    fn package(id: &str, quota: Option<i64>, used: i64, status: &str) -> UserPackageView {
        UserPackageView {
            id: id.into(),
            user_id: "u1".into(),
            package_id: "p1".into(),
            package_name: "月卡".into(),
            quota_override: None,
            quota_bytes: quota,
            used_bytes: used,
            expires_at: None,
            reset_day: None,
            raw_status: "active".into(),
            status: status.into(),
            direction: "both".into(),
            node_ratio: 1.0,
            speed_limit_kbps: None,
        }
    }

    fn user(packages: Vec<UserPackageView>) -> UserView {
        user_with_quota(packages, None)
    }

    fn user_with_quota(packages: Vec<UserPackageView>, quota_bytes: Option<i64>) -> UserView {
        UserView::from((
            User {
                id: "u1".into(),
                username: "alice".into(),
                password_hash: String::new(),
                role: "user".into(),
                status: "active".into(),
                short_code: "abc".into(),
                short_code_updated_at: 0,
                subscription_credential_version: 0,
                quota_bytes,
                used_bytes: 0,
                rule_template_id: None,
                subscription_template_id: None,
                created_at: 0,
                updated_at: 0,
            },
            packages,
        ))
    }

    #[test]
    fn aggregates_package_quota_and_usage() {
        let view = user(vec![
            package("a", Some(100), 40, "active"),
            package("b", Some(200), 10, "active"),
        ]);
        assert_eq!(view.package_quota_bytes, Some(300));
        assert_eq!(view.package_used_bytes, 50);
        assert_eq!(view.package_worst_status, "active");
    }

    #[test]
    fn package_quota_is_clamped_by_account_quota_like_me_summary() {
        let clamped = user_with_quota(
            vec![
                package("a", Some(100), 40, "active"),
                package("b", Some(200), 10, "active"),
            ],
            Some(150),
        );
        assert_eq!(clamped.package_quota_bytes, Some(150));

        // 账户闸更大时仍用套餐合计；账户未设置时沿用套餐合计。
        let larger = user_with_quota(vec![package("a", Some(100), 40, "active")], Some(500));
        assert_eq!(larger.package_quota_bytes, Some(100));
        assert_eq!(
            user(vec![package("a", Some(100), 40, "active")]).package_quota_bytes,
            Some(100)
        );

        // 套餐不限量时账户闸仍然生效。
        let unlimited = user_with_quota(vec![package("a", Some(0), 0, "active")], Some(80));
        assert_eq!(unlimited.package_quota_bytes, Some(80));
    }

    #[test]
    fn unlimited_instance_makes_total_unlimited() {
        let view = user(vec![
            package("a", Some(100), 40, "active"),
            package("b", Some(0), 10, "active"),
        ]);
        assert_eq!(view.package_quota_bytes, None, "0 表示显式不限");
    }

    #[test]
    fn worst_status_stays_active_when_another_card_is_usable() {
        let view = user(vec![
            package("a", Some(100), 100, "exhausted"),
            package("b", Some(200), 10, "active"),
        ]);
        assert_eq!(
            view.package_worst_status, "active",
            "还有一张可用卡时不能显示已用尽/已被断流"
        );
        assert!(!view.quota_exceeded, "账户级额度未设，不算超额");

        let all_used = user(vec![
            package("a", Some(100), 100, "exhausted"),
            package("b", Some(200), 200, "exhausted"),
        ]);
        assert_eq!(all_used.package_worst_status, "exhausted");
    }

    #[test]
    fn no_packages_is_none() {
        let view = user(vec![]);
        assert_eq!(view.package_worst_status, "none");
        assert_eq!(view.package_quota_bytes, Some(0));
    }
}
