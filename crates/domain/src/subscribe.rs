//! 订阅视图模型与渲染器。
//!
//! 三层结构（见 `docs/SUBSCRIBE.md`）：
//!
//! ```text
//! nodes + config_json  ──解析/凭据注入──▶  SubNode（与客户端无关）
//!                                           │
//!                          Exporter trait ──┴─▶ Clash YAML / URI 列表 / ...
//! ```
//!
//! `SubNode.params` 里只放**已命名**的语义参数（`uuid` / `password` / `sni` / `path` …），
//! 不允许出现 `ws-opts`、`servername` 这类某一种客户端的字段。加第三种格式时，
//! 只新增一个 `Exporter` 实现并在注册表里加一行，前两种渲染器不用动。

use std::collections::BTreeMap;

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use serde_json::{json, Value};

use crate::credentials;
use crate::models::{Node, RuleTemplate};
use crate::reality;
use crate::subscription_template::{is_reserved_group_name, plan_for_format, GroupKind, GroupPlan};
use crate::xray;

// ---------------------------------------------------------------------------
// 视图模型
// ---------------------------------------------------------------------------

/// 与客户端无关的节点视图。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubNode {
    pub name: String,
    /// `vless` / `vmess` / `trojan` / `ss`。
    pub protocol: String,
    /// 地址（服务器 `address` 字段，可能是域名或 IP）。
    pub server: String,
    pub port: u16,
    /// 对外（公网）端口；`None` = 与 [`SubNode::port`] 相同。
    ///
    /// NAT 机器上 `port` 是 Agent 实际监听的端口，`public_port` 才是用户真正能连到的
    /// 端口。所有导出器必须走 [`SubNode::effective_port`]，不能直接读 `port`。
    pub public_port: Option<u16>,
    /// `tcp` / `ws` / `grpc` / `h2` / ...
    pub transport: String,
    /// `none` / `tls` / `reality`。
    pub security: String,
    /// 节点标签（迁移 0052）；订阅模板的 filter 用它命中节点。
    pub tags: Vec<String>,
    /// 节点地区（迁移 0052），如 `HK`；`None` = 未设置。
    pub region: Option<String>,
    /// 已命名的协议参数，见 `docs/SUBSCRIBE.md` §1。
    pub params: BTreeMap<String, String>,
}

/// 片段里的 Shadowsocks 方法：去空白、转小写；缺失/空白按默认 2022 方法。
///
/// 与 `xray::build_config` 的判定保持一致，否则订阅和服务器会各用一套方法。
fn ss_method(settings: Option<&Value>) -> String {
    settings
        .and_then(|settings| get_str(settings, "method"))
        .map(str::trim)
        .filter(|method| !method.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| xray::SS_DEFAULT_METHOD.to_string())
}

impl SubNode {
    pub fn param(&self, key: &str) -> Option<&str> {
        self.params.get(key).map(String::as_str)
    }

    /// 订阅里给用户的端口：对外端口优先，`None` 时与监听端口相同。
    ///
    /// 所有导出器都只能通过这里取端口；监听端口仍由 Agent 按 `port` 使用。
    pub fn effective_port(&self) -> u16 {
        self.public_port.unwrap_or(self.port)
    }

    /// Shadowsocks 的**客户端密码**。
    ///
    /// * SS2022 多用户：`ServerPassword:UserPassword`（服务端密钥在前）；
    /// * 旧 AEAD 多用户：用户密码就是客户端密码。
    ///
    /// 所有导出器都必须走这个访问器，而不是直接读 `params["password"]`：
    /// 漏拼服务端密钥的订阅在客户端看起来只是「密码错误」，极难排查。
    pub fn ss_client_password(&self) -> String {
        let user_password = self.param("password").unwrap_or_default();
        let server_key = if self.param("method").is_some_and(xray::is_ss2022) {
            self.param("server_password")
        } else {
            None
        };
        credentials::ss_client_password(server_key, user_password)
    }

    /// 从库里的节点（`config_json` 是 Xray 入站片段）装配视图模型。
    ///
    /// 缺关键字段时返回 `None` 并 `tracing::warn!`，**绝不 panic**：订阅是公开端点，
    /// 一条脏数据不能把整个用户的订阅打挂。
    ///
    /// `user_id` / `secret` 用于注入派生凭据（每个 `(user, node)` 一个子账户）。
    ///
    /// 等价于凭据世代 0。生产订阅路径用 [`SubNode::from_node_with_version`]
    /// 传入 `users.subscription_credential_version`，重置订阅后旧凭据会随
    /// 世代一起轮换。
    pub fn from_node(
        node: &Node,
        server_address: &str,
        user_id: &str,
        secret: &str,
    ) -> Option<Self> {
        Self::from_node_with_version(node, server_address, user_id, secret, 0)
    }

    /// 同 [`SubNode::from_node`]，但把用户订阅凭据世代纳入 UUID / SS2022 派生。
    pub fn from_node_with_version(
        node: &Node,
        server_address: &str,
        user_id: &str,
        secret: &str,
        credential_version: i64,
    ) -> Option<Self> {
        let server = server_address.trim();
        if server.is_empty() {
            tracing::warn!(node = %node.id, "节点所属服务器地址为空，订阅跳过该节点");
            return None;
        }
        let Some(port) = u16::try_from(node.port).ok().filter(|port| *port > 0) else {
            tracing::warn!(node = %node.id, port = node.port, "节点端口非法，订阅跳过该节点");
            return None;
        };
        // 对外端口只影响订阅。脏数据（0 / 越界）回落到监听端口并记 warn：
        // 订阅是公开端点，不能因为一个展示字段把整条节点打挂。
        let public_port = node
            .public_port
            .and_then(|value| u16::try_from(value).ok())
            .filter(|value| *value > 0);
        if node.public_port.is_some() && public_port.is_none() {
            tracing::warn!(
                node = %node.id,
                public_port = node.public_port.unwrap_or_default(),
                "节点对外端口非法，订阅回落到监听端口"
            );
        }

        let protocol = match node.protocol.trim().to_ascii_lowercase().as_str() {
            "vless" => "vless",
            "vmess" => "vmess",
            "trojan" => "trojan",
            "shadowsocks" | "ss" => "ss",
            other => {
                tracing::warn!(node = %node.id, protocol = other, "订阅暂不支持该协议，跳过该节点");
                return None;
            }
        };

        // 与 apply / 节点列表标记共用同一套「会被跳过」判据：旧组合、非法
        // REALITY 私钥、坏 SS 设置等在这里就跳过，避免订阅里有、服务器上没有。
        if let Some(problem) = xray::node_issue(node) {
            tracing::warn!(
                node = %node.id,
                code = problem.code,
                reason = %problem.message,
                "节点会被 apply 跳过，订阅同样跳过该节点"
            );
            return None;
        }

        let name = node.name.trim();
        let name = if name.is_empty() {
            let tag = node.tag.trim();
            if tag.is_empty() {
                tracing::warn!(node = %node.id, "节点缺少名称与 tag，订阅跳过该节点");
                return None;
            }
            tag.to_string()
        } else {
            name.to_string()
        };

        let fragment = match serde_json::from_str::<Value>(node.config_json.trim()) {
            Ok(value) if value.is_object() => value,
            _ => {
                tracing::warn!(node = %node.id, "节点 config_json 不是 JSON 对象，订阅跳过该节点");
                return None;
            }
        };
        // 片段里的传输配置可能叫 stream（历史）或 streamSettings（Xray 原生）
        let stream = fragment
            .get("streamSettings")
            .or_else(|| fragment.get("stream"))
            .filter(|value| value.is_object());
        let settings = fragment.get("settings").filter(|value| value.is_object());

        // 片段是事实来源，缺省才回落到节点表里的冗余列（和 xray::build_config 一致）。
        let transport = stream
            .and_then(|stream| get_str(stream, "network"))
            .map(str::to_ascii_lowercase)
            .unwrap_or_else(|| node.transport.trim().to_ascii_lowercase());
        let transport = if transport.is_empty() {
            "tcp".to_string()
        } else {
            transport
        };
        let security = stream
            .and_then(|stream| get_str(stream, "security"))
            .map(str::to_ascii_lowercase)
            .unwrap_or_else(|| node.security.trim().to_ascii_lowercase());
        let security = if security.is_empty() {
            "none".to_string()
        } else {
            security
        };

        // 协议 / 传输 / 安全层必须落在 Xray 26 的支持矩阵里；历史遗留的
        // http/h2/quic/kcp、SOCKS/HTTP 协议或 SS 非 tcp 节点不再出现在订阅里。
        if let Some(problem) = xray::combination_problem(protocol, &transport, &security) {
            tracing::warn!(
                node = %node.id,
                code = problem.code,
                reason = %problem.message,
                "节点协议组合不受支持，订阅跳过该节点"
            );
            return None;
        }

        let mut params = BTreeMap::new();

        // Shadowsocks 的 settings 是订阅凭据的事实来源：方法/密钥/network 任何一项
        // 不合格，发出去的节点都连不上。与 `xray::build_config` 用同一套判定，
        // 脏节点跳过并记 warn，而不是把「订阅里有、服务器上没有」的节点发给用户。
        if protocol == "ss" {
            if let Some(problem) = xray::shadowsocks_problem(&fragment) {
                tracing::warn!(
                    node = %node.id,
                    code = problem.code,
                    reason = %problem.message,
                    "Shadowsocks 节点设置不合法，订阅跳过该节点"
                );
                return None;
            }
            // 订阅天然是「每用户一把密钥」的多用户形态；Xray 只对 AES 实现了
            // SS2022 多用户。发出去的 chacha 节点在服务器上根本不成立，跳过。
            let method = ss_method(settings);
            if xray::ss2022_multiuser_unsupported(&method) {
                tracing::warn!(
                    node = %node.id,
                    method = %method,
                    "SS2022 方法不支持多用户（Xray 仅支持 2022-blake3-aes-*），订阅跳过该节点"
                );
                return None;
            }
        }

        // 凭据：vless/vmess 用派生 UUID，trojan/ss 用同一个 UUID 当密码，
        // 保证一个 (user, node) 只有一个可替换的凭据。
        let uuid = credentials::sub_uuid_versioned(secret, user_id, &node.id, credential_version);
        match protocol {
            "vless" => {
                params.insert("uuid".into(), uuid.clone());
                set(&mut params, "flow", vless_flow(&fragment, &security));
            }
            "vmess" => {
                params.insert("uuid".into(), uuid.clone());
                let alter_id = first_client(&fragment)
                    .and_then(|client| client.get("alterId"))
                    .and_then(Value::as_i64)
                    .or_else(|| {
                        settings
                            .and_then(|settings| settings.get("alterId"))
                            .and_then(Value::as_i64)
                    });
                if let Some(alter_id) = alter_id {
                    params.insert("alter_id".into(), alter_id.to_string());
                }
            }
            "trojan" => {
                params.insert("password".into(), uuid.clone());
            }
            "ss" => {
                let method = ss_method(settings);
                // 与 `xray::build_config` 的每用户凭据保持一致：
                // * SS2022：每用户密钥，长度必须随方法（AES-128 = 16，AES-256 = 32）；
                // * 旧 AEAD：用户密码就是 UUID。
                let user_password = if let Some(key_len) = xray::ss2022_key_len(&method) {
                    credentials::ss2022_user_key_len_versioned(
                        secret,
                        user_id,
                        &node.id,
                        key_len,
                        credential_version,
                    )
                } else {
                    uuid.clone()
                };
                params.insert("method".into(), method.clone());
                params.insert("password".into(), user_password);
                if xray::is_ss2022(&method) {
                    set(
                        &mut params,
                        "server_password",
                        settings
                            .and_then(|settings| get_str(settings, "password"))
                            .map(str::trim)
                            .filter(|key| !key.is_empty())
                            // 与落盘配置统一成标准 base64：订阅里的
                            // `ServerPassword:UserPassword` 必须和服务器逐字节一致。
                            .map(|key| {
                                xray::canonical_ss2022_key(key).unwrap_or_else(|| key.to_string())
                            }),
                    );
                }
            }
            _ => {
                tracing::warn!(node = %node.id, protocol, "未知协议，订阅跳过该节点");
                return None;
            }
        }

        // 安全层参数。
        if security == "tls" {
            if let Some(tls) = stream
                .and_then(|stream| stream.get("tlsSettings"))
                .filter(|value| value.is_object())
            {
                set(
                    &mut params,
                    "sni",
                    get_str(tls, "serverName").map(str::to_string),
                );
                set(
                    &mut params,
                    "fingerprint",
                    get_str(tls, "fingerprint").map(str::to_string),
                );
                set(&mut params, "alpn", join_string_array(tls.get("alpn")));
                set_bool(&mut params, "allow_insecure", tls.get("allowInsecure"));
            }
        } else if security == "reality" {
            if let Some(reality) = stream
                .and_then(|stream| stream.get("realitySettings"))
                .filter(|value| value.is_object())
            {
                set(
                    &mut params,
                    "sni",
                    get_first_str(reality, "serverNames").map(str::to_string),
                );
                // Xray 入站只存 privateKey，客户端需要的是 publicKey。
                // 显式给了 publicKey（导入的配置）就用显式值，否则用 X25519 反推。
                let explicit = get_str(reality, "publicKey").map(str::to_string);
                let derived = if explicit.is_none() {
                    get_str(reality, "privateKey").and_then(reality::public_key_from_private)
                } else {
                    None
                };
                set(&mut params, "public_key", explicit.or(derived));
                set(
                    &mut params,
                    "short_id",
                    get_first_str(reality, "shortIds").map(str::to_string),
                );
                set(
                    &mut params,
                    "fingerprint",
                    get_str(reality, "fingerprint").map(str::to_string),
                );
            }
            if !params.contains_key("public_key") {
                tracing::warn!(
                    node = %node.id,
                    tag = %node.tag,
                    "reality 节点缺少可用的 publicKey（私钥缺失或非法），订阅跳过该节点"
                );
                return None;
            }
        }

        // 传输层参数。
        match transport.as_str() {
            "ws" => {
                if let Some(ws) = stream
                    .and_then(|stream| stream.get("wsSettings"))
                    .filter(|value| value.is_object())
                {
                    let path = get_str(ws, "path")
                        .map(str::to_string)
                        .unwrap_or_else(|| "/".to_string());
                    set(&mut params, "path", Some(path));
                    set(&mut params, "host", header_host(ws.get("headers")));
                }
            }
            "grpc" => {
                if let Some(grpc) = stream
                    .and_then(|stream| stream.get("grpcSettings"))
                    .filter(|value| value.is_object())
                {
                    set(
                        &mut params,
                        "service_name",
                        get_str(grpc, "serviceName").map(str::to_string),
                    );
                }
            }
            "h2" | "http" => {
                let http = stream
                    .and_then(|stream| {
                        stream
                            .get("httpSettings")
                            .or_else(|| stream.get("h2Settings"))
                    })
                    .filter(|value| value.is_object());
                if let Some(http) = http {
                    set(
                        &mut params,
                        "path",
                        get_str(http, "path").map(str::to_string),
                    );
                    set(&mut params, "host", get_host(http.get("host")));
                }
            }
            "httpupgrade" | "xhttp" => {
                let settings_key = if transport == "httpupgrade" {
                    "httpupgradeSettings"
                } else {
                    "xhttpSettings"
                };
                if let Some(transport_settings) = stream
                    .and_then(|stream| stream.get(settings_key))
                    .filter(|value| value.is_object())
                {
                    let path = get_str(transport_settings, "path")
                        .map(str::to_string)
                        .unwrap_or_else(|| "/".to_string());
                    set(&mut params, "path", Some(path));
                    set(
                        &mut params,
                        "host",
                        get_host(transport_settings.get("host"))
                            .or_else(|| header_host(transport_settings.get("headers"))),
                    );
                }
            }
            _ => {}
        }

        Some(Self {
            name,
            protocol: protocol.to_string(),
            server: server.to_string(),
            port,
            public_port,
            transport,
            security,
            tags: node.tag_list(),
            region: node
                .region
                .as_deref()
                .map(str::trim)
                .filter(|region| !region.is_empty())
                .map(str::to_string),
            params,
        })
    }
}

/// 订阅上下文：渲染器只读它，不查库、不碰 HTTP。
pub struct SubContext<'a> {
    pub nodes: &'a [SubNode],
    pub user_label: &'a str,
    pub traffic: Option<TrafficInfo>,
    /// Clash `rules:` 段。URI 渲染器不读它，所以切换规则模板不影响 URI 订阅。
    pub rules: &'a [String],
    /// 订阅模板生成的分组计划。`None` / 空计划 = 沿用硬编码分组，
    /// 输出必须与升级前逐字节一致（golden 覆盖）。
    pub groups: Option<&'a GroupPlan>,
}

/// 内置兜底规则：与旧版写死的两条完全一致。
///
/// 正常情况下订阅端总会拿到默认模板；只有模板表为空（理论上不会）时才用它，
/// 保证「没有任何模板」的极端情况下订阅内容仍和升级前一致。
pub fn default_rules() -> Vec<String> {
    vec!["GEOIP,CN,DIRECT".to_string(), "MATCH,PROXY".to_string()]
}

/// 最终生效的规则：`rules` 用于渲染，`rule_template_*` 用于订阅列表展示。
///
/// 空规则模板视为脏数据（写入校验会拦住），这里仍回落到内置规则，
/// 同时把生效模板报成 `None`，避免前端显示一个实际没参与渲染的模板。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EffectiveRules {
    pub rule_template_id: Option<String>,
    pub rule_template_name: Option<String>,
    pub rules: Vec<String>,
}

/// 把解析出的模板（或 `None`）落成最终生效值。
pub fn effective_rules(template: Option<RuleTemplate>) -> EffectiveRules {
    match template {
        Some(template) if !template.rules.is_empty() => EffectiveRules {
            rule_template_id: Some(template.id),
            rule_template_name: Some(template.name),
            rules: template.rules,
        },
        _ => EffectiveRules {
            rule_template_id: None,
            rule_template_name: None,
            rules: default_rules(),
        },
    }
}

/// 写进 `Subscription-Userinfo` 头的流量信息。
///
/// 口径固定为**当前生效中的套餐实例**：`upload + download` = 这些实例的已用之和
/// （拆不出上下行时记到 `download`），`total` = 这些实例的额度合计。不要用
/// 用户终身累计值，否则「旧卡用尽再买新卡」会让新卡一上线就显示 100%。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TrafficInfo {
    pub upload: u64,
    pub download: u64,
    pub total: Option<u64>,
    pub expire: Option<i64>,
}

/// 套餐额度与账户级总闸取较小值；`package_total = None` 表示套餐显式不限量。
///
/// 账户级 `quota_bytes` 是跨套餐的总闸（见 `docs/PLAN.md` P0-2），
/// 所以 `total` 必须同时受两者约束：套餐合计更大时用账户闸，账户闸更大时用套餐。
/// 两者都不限量时返回 `None`，调用方据此省略 `total`。
pub fn clamped_total(package_total: Option<i64>, account_quota: Option<i64>) -> Option<u64> {
    let total = match (package_total, account_quota) {
        (None, None) => return None,
        (None, Some(account)) => account,
        (Some(total), None) => total,
        (Some(total), Some(account)) => total.min(account),
    };
    u64::try_from(total).ok()
}

impl TrafficInfo {
    /// `upload=..; download=..; total=..; expire=..`，`total` / `expire` 缺失时省略该段。
    pub fn userinfo_header(&self) -> String {
        let mut parts = vec![
            format!("upload={}", self.upload),
            format!("download={}", self.download),
        ];
        if let Some(total) = self.total {
            parts.push(format!("total={total}"));
        }
        if let Some(expire) = self.expire {
            parts.push(format!("expire={expire}"));
        }
        parts.join("; ")
    }
}

// ---------------------------------------------------------------------------
// Exporter 注册表
// ---------------------------------------------------------------------------

pub trait Exporter: Send + Sync {
    fn id(&self) -> &'static str;
    fn content_type(&self) -> &'static str;
    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String>;
}

static EXPORTERS: &[&dyn Exporter] = &[
    &ClashExporter,
    &MihomoExporter,
    &StashExporter,
    &SurgeExporter,
    &EgernExporter,
    &SurfboardExporter,
    &LoonExporter,
    &QxExporter,
    &SingboxExporter,
    &UriExporter,
    &ShadowrocketExporter,
    &V2RayExporter,
    // 完整配置格式追加在末尾：注册表顺序被 400 文案、前端下拉与 golden 输出依赖，
    // 只追加不插队，既有格式的内容与顺序都不变。
    &SingboxFullExporter,
    &SurgeFullExporter,
];

/// 已注册的渲染器；新增格式 = 加一个文件 + 这里加一行。
pub fn exporters() -> &'static [&'static dyn Exporter] {
    EXPORTERS
}

pub fn find_exporter(id: &str) -> Option<&'static dyn Exporter> {
    let id = id.trim();
    EXPORTERS
        .iter()
        .copied()
        .find(|exporter| exporter.id().eq_ignore_ascii_case(id))
}

/// 已注册渲染器的 id 列表，用于 400 错误里告诉用户当前支持什么。
pub fn exporter_ids() -> Vec<&'static str> {
    EXPORTERS.iter().map(|exporter| exporter.id()).collect()
}

/// `?target=` → UA 嗅探 → 回落 clash。
///
/// 显式给了 `target` 就只认已注册的渲染器；未知目标返回 `None`，由调用方转成 400，
/// 而不是把 clash YAML 塞给 sing-box 用户。没给 `target` 时才按 UA 嗅探并回落 clash。
///
/// UA 表按「越具体越靠前」排序：`Shadowrocket` 不能落到 clash，`Stash` 也不能
/// 被 `clash` 兜走；都不认识时才回落 clash。
pub fn select_exporter(
    target: Option<&str>,
    user_agent: Option<&str>,
) -> Option<&'static dyn Exporter> {
    if let Some(target) = target.map(str::trim).filter(|target| !target.is_empty()) {
        return find_exporter(target);
    }
    if let Some(user_agent) = user_agent {
        let user_agent = user_agent.to_ascii_lowercase();
        let id = if user_agent.contains("shadowrocket") {
            "shadowrocket"
        } else if user_agent.contains("v2rayng") || user_agent.contains("v2rayn") {
            "v2ray"
        } else if user_agent.contains("sing-box") || user_agent.contains("singbox") {
            // sing-box 1.12+ 已移除 legacy `geoip` 字段与 `block` 出站；片段已
            // 同步到新格式，但缺少 DNS / 入站 / default_domain_resolver，默认仍
            // 交付可直接运行的完整配置；需要片段的客户端显式带 ?target=singbox。
            "singbox-full"
        } else if user_agent.contains("stash") {
            "stash"
        } else if user_agent.contains("surfboard") {
            "surfboard"
        } else if user_agent.contains("quantumult") {
            "qx"
        } else if user_agent.contains("loon") {
            "loon"
        } else if user_agent.contains("egern") {
            "egern"
        } else if user_agent.contains("surge") {
            "surge"
        } else if user_agent.contains("clash") || user_agent.contains("mihomo") {
            "clash"
        } else {
            return find_exporter("clash");
        };
        if let Some(exporter) = find_exporter(id) {
            return Some(exporter);
        }
    }
    find_exporter("clash")
}

// ---------------------------------------------------------------------------
// Clash / mihomo
// ---------------------------------------------------------------------------

/// mihomo / Stash / Clash Verge 的 YAML。
pub struct ClashExporter;

impl Exporter for ClashExporter {
    fn id(&self) -> &'static str {
        "clash"
    }

    fn content_type(&self) -> &'static str {
        "text/yaml; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        Ok(render_clash_like(ctx, self.id()))
    }
}

/// Clash 兼容 YAML 的正文；`clash` 与 `stash` 共用，只有文件头不同。
///
/// `format` 只影响「这个格式能表达哪些组」的判断（见
/// [`crate::subscription_template::plan_for_format`]），不影响节点表达。
fn render_clash_like(ctx: &SubContext<'_>, format: &str) -> String {
    let mut out = String::new();
    out.push_str("mixed-port: 7890\n");
    out.push_str("allow-lan: false\n");
    out.push_str("mode: rule\n");
    out.push_str("log-level: info\n\n");

    let nodes = clash_render_nodes(ctx.nodes, format);
    out.push_str(&clash_proxies_section(&nodes));
    out.push('\n');

    let plan = templated_plan(ctx, format)
        .map(|plan| prune_plan_to_nodes(plan, &nodes))
        .filter(|plan| !plan.is_empty());
    match &plan {
        Some(plan) => out.push_str(&clash_plan_groups(plan)),
        None => out.push_str(&clash_groups(&nodes)),
    }
    out.push_str("\nrules:\n");
    let rules = match &plan {
        Some(plan) => clash_template_rules(ctx, plan),
        None if ctx.rules.is_empty() => default_rules(),
        None => ctx.rules.to_vec(),
    };
    push_clash_rules(&mut out, &rules);
    out
}

/// mihomo 的 Clash YAML 出站能力边界。
///
/// * `xhttp` 只有 VLESS 出站实现，vmess / trojan 写了也只会得到一条必然失败的节点；
/// * trojan 出站固定走 TLS，没有明文 `trojan + none` 模式。
///
/// 这些限制与 [`singbox_outbound`] 的跳过逻辑一样，只影响导出，不参与
/// `SubNode::from_node`（URI / Surge 等其它格式仍可按自己的表达能力处理）。
fn clash_node_supported(node: &SubNode) -> bool {
    if node.transport == "xhttp" && node.protocol != "vless" {
        return false;
    }
    if node.protocol == "trojan" && node.security == "none" {
        return false;
    }
    true
}

/// 过滤掉该 YAML 客户端表达不了的节点，并记录 warn 级别的跳过计数。
fn clash_render_nodes(nodes: &[SubNode], format: &str) -> Vec<SubNode> {
    let usable: Vec<SubNode> = nodes
        .iter()
        .filter(|node| clash_node_supported(node))
        .cloned()
        .collect();
    let skipped = nodes.len() - usable.len();
    if skipped > 0 {
        tracing::warn!(
            client = format,
            skipped,
            "该客户端无法表达这些节点，订阅跳过（xhttp 仅 VLESS、trojan 必须 TLS）"
        );
    }
    usable
}

/// 模板计划是按全部节点算出来的；导出器跳过节点后必须同步剪掉组里的引用，
/// 否则 mihomo 会因组里出现不存在的节点名而拒收整份配置。
///
/// 自动组被剪空后连同其名字一起从 `select.members` 移除；`select` 即使只剩
/// `DIRECT` 也保留，规则永远有真实存在的落点。
fn prune_plan_to_nodes(mut plan: GroupPlan, nodes: &[SubNode]) -> GroupPlan {
    if plan.groups.is_empty() {
        return plan;
    }
    let kept: std::collections::BTreeSet<&str> =
        nodes.iter().map(|node| node.name.as_str()).collect();
    for group in &mut plan.groups {
        group
            .node_members
            .retain(|name| kept.contains(name.as_str()));
    }
    plan.groups
        .retain(|group| !(group.kind.is_auto() && group.node_members.is_empty()));
    let group_names: std::collections::BTreeSet<String> =
        plan.groups.iter().map(|group| group.name.clone()).collect();
    for group in &mut plan.groups {
        group.members.retain(|member| {
            member == "DIRECT"
                || kept.contains(member.as_str())
                || group_names.contains(member.as_str())
        });
    }
    plan
}

/// 目标格式实际生效的模板计划。
///
/// * 没有模板 / 计划为空 → `None`，调用方走原来的硬编码分组（逐字节兼容）；
/// * 格式表达不了的组由 [`plan_for_format`] 跳过并记 warn，预览接口用同一个
///   函数生成 warning，两边不会漂移。
fn templated_plan(ctx: &SubContext<'_>, format: &str) -> Option<GroupPlan> {
    let plan = ctx.groups.filter(|plan| !plan.is_empty())?;
    let filtered = plan_for_format(plan, format);
    for warning in &filtered.warnings {
        tracing::warn!(format, warning = %warning, "订阅模板告警");
    }
    if filtered.is_empty() {
        None
    } else {
        Some(filtered)
    }
}

/// `proxies:` 段，Clash 与 mihomo 共用。
///
/// 端口、密码、SNI、传输层等字段全在 [`clash_proxy`] 里，mihomo 只换配置骨架，
/// 节点表达不复制第二份——否则两个 YAML 格式迟早漂移。
fn clash_proxies_section(nodes: &[SubNode]) -> String {
    let mut out = String::from("proxies:");
    if nodes.is_empty() {
        out.push_str(" []\n");
    } else {
        out.push('\n');
        for node in nodes {
            out.push_str(&clash_proxy(node));
        }
    }
    out
}

/// 规则原样作为 YAML 双引号标量输出（与旧版 `  - "GEOIP,CN,DIRECT"` 逐字节一致）。
fn push_clash_rules(out: &mut String, rules: &[String]) {
    for rule in rules {
        out.push_str(&format!("  - {}\n", yaml_string(rule)));
    }
}

fn clash_proxy(node: &SubNode) -> String {
    let mut out = String::new();
    out.push_str(&format!("  - name: {}\n", yaml_string(&node.name)));
    out.push_str(&format!("    type: {}\n", node.protocol));
    out.push_str(&format!("    server: {}\n", yaml_string(&node.server)));
    out.push_str(&format!("    port: {}\n", node.effective_port()));

    match node.protocol.as_str() {
        "vless" => {
            out.push_str(&format!(
                "    uuid: {}\n",
                yaml_string(node.param("uuid").unwrap_or_default())
            ));
            push_line(&mut out, "    flow", node.param("flow"));
        }
        "vmess" => {
            out.push_str(&format!(
                "    uuid: {}\n",
                yaml_string(node.param("uuid").unwrap_or_default())
            ));
            let alter_id = node.param("alter_id").unwrap_or("0");
            out.push_str(&format!("    alterId: {alter_id}\n"));
            out.push_str("    cipher: auto\n");
        }
        "trojan" => {
            out.push_str(&format!(
                "    password: {}\n",
                yaml_string(node.param("password").unwrap_or_default())
            ));
        }
        "ss" => {
            out.push_str(&format!(
                "    cipher: {}\n",
                yaml_string(node.param("method").unwrap_or(xray::SS_DEFAULT_METHOD))
            ));
            // SS2022 的客户端密码是 `server:user`，不能直接写用户密钥。
            out.push_str(&format!(
                "    password: {}\n",
                yaml_string(&node.ss_client_password())
            ));
        }
        _ => {}
    }
    out.push_str("    udp: true\n");

    let reality = node.security == "reality";
    if matches!(node.protocol.as_str(), "vless" | "vmess") && is_tls(&node.security) {
        out.push_str("    tls: true\n");
        push_line(&mut out, "    servername", node.param("sni"));
        push_alpn(&mut out, node);
        if node.param("allow_insecure") == Some("true") {
            out.push_str("    skip-cert-verify: true\n");
        }
        if let Some(fingerprint) = node.param("fingerprint") {
            push_line(&mut out, "    client-fingerprint", Some(fingerprint));
        } else if reality {
            out.push_str("    client-fingerprint: chrome\n");
        }
        if reality {
            out.push_str("    reality-opts:\n");
            push_line(&mut out, "      public-key", node.param("public_key"));
            push_line(&mut out, "      short-id", node.param("short_id"));
            // Xray 26.9.8+ 的 REALITY 会校验 ClientHello 里的 X25519MLKEM768；
            // mihomo 需要显式打开这个 key share，否则握手被服务端拒绝。
            out.push_str("      support-x25519mlkem768: true\n");
        }
    } else if node.protocol == "trojan" && is_tls(&node.security) {
        push_line(&mut out, "    sni", node.param("sni"));
        push_alpn(&mut out, node);
        if node.param("allow_insecure") == Some("true") {
            out.push_str("    skip-cert-verify: true\n");
        }
    }

    // ss 没有可用的 Clash 传输层表达，跳过。
    if node.protocol != "ss" {
        clash_transport(&mut out, node);
    }
    out
}

fn clash_transport(out: &mut String, node: &SubNode) {
    match node.transport.as_str() {
        "ws" => {
            out.push_str("    network: ws\n");
            out.push_str("    ws-opts:\n");
            out.push_str(&format!(
                "      path: {}\n",
                yaml_string(node.param("path").unwrap_or("/"))
            ));
            if let Some(host) = node.param("host") {
                out.push_str("      headers:\n");
                out.push_str(&format!("        Host: {}\n", yaml_string(host)));
            }
        }
        "grpc" => {
            out.push_str("    network: grpc\n");
            if let Some(service_name) = node.param("service_name") {
                out.push_str("    grpc-opts:\n");
                out.push_str(&format!(
                    "      grpc-service-name: {}\n",
                    yaml_string(service_name)
                ));
            }
        }
        "h2" => {
            out.push_str("    network: h2\n");
            out.push_str("    h2-opts:\n");
            out.push_str(&format!(
                "      path: {}\n",
                yaml_string(node.param("path").unwrap_or("/"))
            ));
            if let Some(host) = node.param("host") {
                out.push_str("      host:\n");
                out.push_str(&format!("        - {}\n", yaml_string(host)));
            }
        }
        "httpupgrade" => {
            // mihomo 用 ws 的 `v2ray-http-upgrade` 表达 HTTPUpgrade；旧的
            // `network: httpupgrade` + `httpupgrade-opts` 不是它能识别的配置。
            out.push_str("    network: ws\n");
            out.push_str("    ws-opts:\n");
            out.push_str(&format!(
                "      path: {}\n",
                yaml_string(node.param("path").unwrap_or("/"))
            ));
            if let Some(host) = node.param("host") {
                out.push_str("      headers:\n");
                out.push_str(&format!("        Host: {}\n", yaml_string(host)));
            }
            out.push_str("      v2ray-http-upgrade: true\n");
        }
        "xhttp" => {
            out.push_str("    network: xhttp\n");
            out.push_str("    xhttp-opts:\n");
            out.push_str(&format!(
                "      path: {}\n",
                yaml_string(node.param("path").unwrap_or("/"))
            ));
            if let Some(host) = node.param("host") {
                out.push_str(&format!("      host: {}\n", yaml_string(host)));
            }
        }
        transport if transport != "tcp" && !transport.is_empty() => {
            out.push_str(&format!("    network: {transport}\n"));
        }
        _ => {}
    }
}

/// 地区关键词表；命中第一个就归组，都没命中进「其他」。
const REGIONS: &[&str] = &[
    "香港",
    "台湾",
    "日本",
    "新加坡",
    "美国",
    "韩国",
    "英国",
    "德国",
    "澳门",
    "法国",
    "加拿大",
    "澳大利亚",
    "俄罗斯",
    "荷兰",
    "印度",
];

const OTHER_REGION: &str = "其他";

fn region_of(name: &str) -> Option<&'static str> {
    REGIONS.iter().copied().find(|region| name.contains(region))
}

fn clash_groups(nodes: &[SubNode]) -> String {
    let mut regions: Vec<(&'static str, Vec<&str>)> = Vec::new();
    for region in REGIONS {
        let members: Vec<&str> = nodes
            .iter()
            .filter(|node| region_of(&node.name) == Some(*region))
            .map(|node| node.name.as_str())
            .collect();
        if !members.is_empty() {
            regions.push((region, members));
        }
    }
    let others: Vec<&str> = nodes
        .iter()
        .filter(|node| region_of(&node.name).is_none())
        .map(|node| node.name.as_str())
        .collect();
    if !others.is_empty() {
        regions.push((OTHER_REGION, others));
    }

    let mut out = String::from("proxy-groups:\n");
    out.push_str("  - name: \"PROXY\"\n    type: select\n    proxies:\n");
    if !nodes.is_empty() {
        out.push_str("      - \"AUTO\"\n");
    }
    for (region, _) in &regions {
        out.push_str(&format!("      - {}\n", yaml_string(region)));
    }
    out.push_str("      - \"DIRECT\"\n");

    if !nodes.is_empty() {
        push_url_test_group(&mut out, "AUTO", &node_names(nodes));
        for (region, members) in &regions {
            push_url_test_group(&mut out, region, members);
        }
    }
    out
}

/// 模板分组（Clash 骨架）：块状 `proxies:` 列表，与旧 `clash_groups` 风格一致。
fn clash_plan_groups(plan: &GroupPlan) -> String {
    let mut out = String::from("proxy-groups:\n");
    for group in &plan.groups {
        out.push_str(&format!("  - name: {}\n", yaml_string(&group.name)));
        out.push_str(&format!("    type: {}\n", group.kind.as_str()));
        match group.kind {
            GroupKind::UrlTest => {
                out.push_str(&format!("    url: {}\n", yaml_string(MIHOMO_TEST_URL)));
                out.push_str(&format!(
                    "    interval: {}\n",
                    group.interval.unwrap_or(DEFAULT_INTERVAL_SECS)
                ));
                out.push_str("    tolerance: 50\n");
            }
            GroupKind::Fallback => {
                out.push_str(&format!("    url: {}\n", yaml_string(MIHOMO_TEST_URL)));
                out.push_str(&format!(
                    "    interval: {}\n",
                    group.interval.unwrap_or(DEFAULT_INTERVAL_SECS)
                ));
            }
            GroupKind::LoadBalance => {
                out.push_str(&format!("    url: {}\n", yaml_string(MIHOMO_TEST_URL)));
                out.push_str(&format!(
                    "    interval: {}\n",
                    group.interval.unwrap_or(DEFAULT_INTERVAL_SECS)
                ));
                out.push_str(&format!(
                    "    strategy: {}\n",
                    group.strategy.unwrap_or_default().as_str()
                ));
            }
            GroupKind::Select => {}
        }
        out.push_str("    proxies:\n");
        for member in &group.members {
            out.push_str(&format!("      - {}\n", yaml_string(member)));
        }
    }
    out
}

/// 模板分组（mihomo 完整配置）：组内成员用 flow 序列，与旧实现风格一致。
fn mihomo_plan_groups(plan: &GroupPlan) -> String {
    let mut out = String::from("proxy-groups:\n");
    for group in &plan.groups {
        out.push_str(&format!("  - name: {}\n", yaml_string(&group.name)));
        out.push_str(&format!("    type: {}\n", group.kind.as_str()));
        match group.kind {
            GroupKind::UrlTest => {
                out.push_str(&format!("    url: {}\n", yaml_string(MIHOMO_TEST_URL)));
                out.push_str(&format!(
                    "    interval: {}\n",
                    group.interval.unwrap_or(DEFAULT_INTERVAL_SECS)
                ));
            }
            GroupKind::Fallback => {
                out.push_str(&format!("    url: {}\n", yaml_string(MIHOMO_TEST_URL)));
                out.push_str(&format!(
                    "    interval: {}\n",
                    group.interval.unwrap_or(DEFAULT_INTERVAL_SECS)
                ));
            }
            GroupKind::LoadBalance => {
                out.push_str(&format!("    url: {}\n", yaml_string(MIHOMO_TEST_URL)));
                out.push_str(&format!(
                    "    interval: {}\n",
                    group.interval.unwrap_or(DEFAULT_INTERVAL_SECS)
                ));
                out.push_str(&format!(
                    "    strategy: {}\n",
                    group.strategy.unwrap_or_default().as_str()
                ));
            }
            GroupKind::Select => {}
        }
        let members: Vec<&str> = group.members.iter().map(String::as_str).collect();
        push_mihomo_group_proxies(&mut out, &members);
    }
    out
}

/// url-test 的默认测速间隔（秒），与旧 `AUTO` 组一致。
const DEFAULT_INTERVAL_SECS: u32 = 300;

/// 内置（不需要订阅模板定义）的策略名。
///
/// `PROXY` / `AUTO` 由旧版固定分组生成；`DIRECT` / `REJECT*` 是各客户端的
/// 保留出站；`PASS` 是 mihomo 的「不处理」策略。规则模板保存时用这份集合 +
/// 订阅模板里定义的组名做策略名白名单。地区组（香港 / 日本…）只在有对应
/// 节点时才生成，**不算**内置已知策略：`MATCH,香港` 必须由某个订阅模板定义
/// 「香港」组后才允许保存，否则客户端会引用不存在的分组。
pub fn builtin_rule_policy(policy: &str) -> bool {
    let upper = policy.trim().to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "DIRECT"
            | "REJECT"
            | "REJECT-DROP"
            | "REJECT-TINYGIF"
            | "REJECT-IMG"
            | "REJECT-NO-DROP"
            | "PROXY"
            | "AUTO"
            | "PASS"
            | "COMPATIBLE"
    )
}

/// 从一条规则里取出目标策略名；语法不合法（缺字段、多于 4 段、尾部参数既不是
/// `no-resolve`）时返回 `None`。
///
/// 规则模板保存校验复用与渲染相同的 [`parse_rule`]，避免「校验放行、渲染跳过」。
pub fn rule_policy(rule: &str) -> Option<String> {
    parse_rule(rule).map(|(_, _, policy, _)| policy)
}

/// 一条规则会被哪些订阅客户端丢弃（导出器 id；空数组 = 所有带规则段的
/// 客户端都能表达）。
///
/// 规则模板是**全局**的（不按目标客户端分别存储），所以保存校验必须取所有
/// 规则渲染器的交集。这里与渲染侧保持同一份能力口径：
/// * Clash / Stash 对规则类型不过滤（原样写出）；
/// * mihomo、sing-box、sing-box-full 与全部 INI 格式只接受
///   `DOMAIN` / `DOMAIN-SUFFIX` / `DOMAIN-KEYWORD` / `GEOIP` / `IP-CIDR` /
///   `IP-CIDR6` / `MATCH`（`GEOIP` 在 sing-box 两种目标里都映射成远程
///   `rule_set`，默认模板的 `GEOIP,CN,DIRECT` 因此仍保留）；
/// * INI 渲染器只允许把 `no-resolve` 写在 IP 规则上，其它类型会整条跳过。
///
/// 保存时若返回非空，调用方必须 400，不能静默接受后在客户端丢规则。
pub fn rule_dropped_by_targets(rule: &str) -> Vec<&'static str> {
    const COMMON_KINDS: &[&str] = &[
        "DOMAIN",
        "DOMAIN-SUFFIX",
        "DOMAIN-KEYWORD",
        "GEOIP",
        "IP-CIDR",
        "IP-CIDR6",
        "MATCH",
    ];
    const INI_TARGETS: &[&str] = &["surge", "surge-full", "egern", "surfboard", "loon", "qx"];

    let Some((kind, _value, _policy, no_resolve)) = parse_rule(rule) else {
        return Vec::new();
    };
    if !COMMON_KINDS.contains(&kind.as_str()) {
        let mut dropped = vec!["mihomo", "singbox", "singbox-full"];
        dropped.extend_from_slice(INI_TARGETS);
        return dropped;
    }
    if no_resolve && !matches!(kind.as_str(), "IP-CIDR" | "IP-CIDR6") {
        return INI_TARGETS.to_vec();
    }
    Vec::new()
}

/// 规则里的策略是否可以原样保留：`DIRECT` / `REJECT*`，以及模板里真实存在的组名。
fn keeps_policy(policy: &str, plan: &GroupPlan) -> bool {
    let upper = policy.trim().to_ascii_uppercase();
    matches!(upper.as_str(), "DIRECT" | "REJECT" | "REJECT-DROP")
        || plan
            .groups
            .iter()
            .any(|group| group.name.eq_ignore_ascii_case(policy.trim()))
}

/// Clash 规则：只改策略列，规则类型原样保留。
///
/// 模板生效时旧策略名（`PROXY` / `AUTO` / 地区组）不再存在，必须映射到第一个
/// select 组，否则客户端会报「未知策略」。`no-resolve` 之类的尾部参数不动。
fn clash_template_rules(ctx: &SubContext<'_>, plan: &GroupPlan) -> Vec<String> {
    let target = plan
        .policy_target()
        .unwrap_or(MIHOMO_SELECT_GROUP)
        .to_string();
    rules_or_default(ctx)
        .iter()
        .map(|rule| remap_rule_policy(rule, &target, plan))
        .collect()
}

fn remap_rule_policy(rule: &str, target: &str, plan: &GroupPlan) -> String {
    let mut parts: Vec<&str> = rule.split(',').collect();
    let Some(last) = parts.last() else {
        return rule.to_string();
    };
    let policy_index = if last.trim().eq_ignore_ascii_case("no-resolve") {
        parts.len().checked_sub(2)
    } else {
        parts.len().checked_sub(1)
    };
    let Some(index) = policy_index else {
        return rule.to_string();
    };
    let policy = parts[index].trim();
    if keeps_policy(policy, plan) {
        parts[index] = policy;
        return parts.join(",");
    }
    parts[index] = target;
    parts.join(",")
}

/// mihomo 规则：在旧 [`mihomo_rule`] 的类型白名单之上，把策略映射到模板里的组名。
fn mihomo_template_rules(ctx: &SubContext<'_>, plan: &GroupPlan) -> Vec<String> {
    let target = plan.policy_target().map(str::to_string);
    let mut rules: Vec<String> = rules_or_default(ctx)
        .iter()
        .filter_map(|rule| mihomo_template_rule(rule, plan, target.as_deref()))
        .collect();
    if rules.is_empty() {
        rules = default_rules()
            .iter()
            .filter_map(|rule| mihomo_template_rule(rule, plan, target.as_deref()))
            .collect();
    }
    rules
}

fn mihomo_template_rule(rule: &str, plan: &GroupPlan, target: Option<&str>) -> Option<String> {
    let (kind, value, policy, no_resolve) = parse_rule(rule)?;
    if !matches!(
        kind.as_str(),
        "DOMAIN" | "DOMAIN-SUFFIX" | "DOMAIN-KEYWORD" | "GEOIP" | "IP-CIDR" | "IP-CIDR6" | "MATCH"
    ) {
        tracing::warn!(rule = %rule, "规则类型无法在 mihomo 里安全表达，跳过该条规则");
        return None;
    }
    let upper = policy.trim().to_ascii_uppercase();
    let policy = match upper.as_str() {
        "DIRECT" => "DIRECT".to_string(),
        "REJECT" | "REJECT-DROP" => "REJECT".to_string(),
        // 规则模板直接写了模板里的组名 → 保留；其余旧策略名映射到兜底组。
        _ if plan
            .groups
            .iter()
            .any(|group| group.name.eq_ignore_ascii_case(policy.trim())) =>
        {
            policy.trim().to_string()
        }
        _ => target.unwrap_or(MIHOMO_SELECT_GROUP).to_string(),
    };
    let mut line = kind;
    if let Some(value) = value {
        line.push(',');
        line.push_str(&value);
    }
    line.push(',');
    line.push_str(&policy);
    if no_resolve {
        line.push_str(",no-resolve");
    }
    Some(line)
}

fn node_names(nodes: &[SubNode]) -> Vec<&str> {
    nodes.iter().map(|node| node.name.as_str()).collect()
}

fn push_url_test_group(out: &mut String, name: &str, members: &[&str]) {
    out.push_str(&format!("  - name: {}\n", yaml_string(name)));
    out.push_str("    type: url-test\n");
    out.push_str("    url: \"http://www.gstatic.com/generate_204\"\n");
    out.push_str("    interval: 300\n");
    out.push_str("    tolerance: 50\n");
    out.push_str("    proxies:\n");
    for member in members {
        out.push_str(&format!("      - {}\n", yaml_string(member)));
    }
}

fn is_tls(security: &str) -> bool {
    matches!(security, "tls" | "reality" | "xtls")
}

/// 双引号 YAML 标量：节点名里可能有冒号、井号、中文，统一转义最稳。
fn yaml_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if ch.is_control() => out.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn push_line(out: &mut String, key: &str, value: Option<&str>) {
    if let Some(value) = value.filter(|value| !value.is_empty()) {
        out.push_str(&format!("{key}: {}\n", yaml_string(value)));
    }
}

fn push_alpn(out: &mut String, node: &SubNode) {
    let Some(alpn) = node.param("alpn") else {
        return;
    };
    out.push_str("    alpn:\n");
    for item in alpn
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        out.push_str(&format!("      - {}\n", yaml_string(item)));
    }
}

// ---------------------------------------------------------------------------
// mihomo（完整配置）
// ---------------------------------------------------------------------------

/// mihomo 的代理组名。规则里的 `PROXY` / `AUTO` / 地区组都归到「节点选择」，
/// 因为这份配置只生成两个组；不映射就会让客户端报「未知策略」。
const MIHOMO_SELECT_GROUP: &str = "节点选择";
const MIHOMO_AUTO_GROUP: &str = "自动选择";
const MIHOMO_TEST_URL: &str = "http://www.gstatic.com/generate_204";

/// mihomo 的**完整**配置（不是片段）：`mixed-port` / `dns` / `proxies` /
/// `proxy-groups` / `rules` 一次给全，可直接导入。
///
/// 节点表达与 Clash 共用 [`clash_proxy`]（端口、密码、SNI、REALITY、传输层），
/// 本渲染器只负责骨架、两个固定分组和规则策略名映射。无节点时仍输出合法骨架：
/// `proxies: []`、两个组保留但 `proxies: []`、规则仍指向存在的组。
pub struct MihomoExporter;

impl Exporter for MihomoExporter {
    fn id(&self) -> &'static str {
        "mihomo"
    }

    fn content_type(&self) -> &'static str {
        "text/yaml; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        let nodes = clash_render_nodes(ctx.nodes, self.id());
        let mut out = String::new();
        out.push_str("mixed-port: 7890\n");
        out.push_str("allow-lan: false\n");
        out.push_str("mode: rule\n");
        out.push_str("log-level: info\n");
        out.push_str("ipv6: true\n\n");

        out.push_str("dns:\n");
        out.push_str("  enable: true\n");
        out.push_str("  enhanced-mode: fake-ip\n");
        out.push_str("  fake-ip-range: 198.18.0.1/16\n");
        out.push_str("  nameserver:\n");
        out.push_str("    - https://223.5.5.5/dns-query\n");
        out.push_str("    - https://1.1.1.1/dns-query\n\n");

        // 与 clash 逐字段一致；节点名也来自同一个 `SubNode::name`（端点已去重）。
        out.push_str(&clash_proxies_section(&nodes));
        out.push('\n');

        let plan = templated_plan(ctx, self.id())
            .map(|plan| prune_plan_to_nodes(plan, &nodes))
            .filter(|plan| !plan.is_empty());
        match &plan {
            Some(plan) => out.push_str(&mihomo_plan_groups(plan)),
            None => {
                out.push_str("proxy-groups:\n");
                out.push_str(&format!(
                    "  - name: {}\n    type: select\n",
                    yaml_string(MIHOMO_SELECT_GROUP)
                ));
                let mut select_members: Vec<&str> = Vec::new();
                if !nodes.is_empty() {
                    select_members.push(MIHOMO_AUTO_GROUP);
                }
                select_members.extend(node_names(&nodes));
                push_mihomo_group_proxies(&mut out, &select_members);

                out.push_str(&format!(
                    "  - name: {}\n    type: url-test\n    url: {}\n    interval: 300\n",
                    yaml_string(MIHOMO_AUTO_GROUP),
                    yaml_string(MIHOMO_TEST_URL)
                ));
                push_mihomo_group_proxies(&mut out, &node_names(&nodes));
            }
        }
        out.push('\n');

        out.push_str("rules:\n");
        let rules = match &plan {
            Some(plan) => mihomo_template_rules(ctx, plan),
            None => mihomo_rules(ctx),
        };
        for rule in rules {
            out.push_str(&format!("  - {}\n", yaml_string(&rule)));
        }
        Ok(out)
    }
}

/// 组内成员用 flow 序列：空组输出 `proxies: []`，有成员时逐个双引号转义。
///
/// 节点名可能含 `,`、`]`、`"`，只有走 [`yaml_string`] 才不会把 flow 序列截断。
fn push_mihomo_group_proxies(out: &mut String, members: &[&str]) {
    out.push_str("    proxies: [");
    for (index, member) in members.iter().enumerate() {
        if index > 0 {
            out.push_str(", ");
        }
        out.push_str(&yaml_string(member));
    }
    out.push_str("]\n");
}

/// 把规则模板映射成 mihomo 可用的规则。
///
/// 策略名必须指向本配置里真实存在的出站或组：`DIRECT` / `REJECT` 原样保留，
/// 其余（`PROXY`、`AUTO`、地区组名）统一指向「节点选择」。mihomo 不认识的
/// 规则类型（例如没有 providers 的 `RULE-SET`）直接跳过并告警，避免整份配置被拒收。
fn mihomo_rules(ctx: &SubContext<'_>) -> Vec<String> {
    let mut rules: Vec<String> = rules_or_default(ctx)
        .iter()
        .filter_map(|rule| mihomo_rule(rule))
        .collect();
    // 模板里的规则一条都表达不了时回落到内置两条，保证 rules 段永不为空。
    if rules.is_empty() {
        rules = default_rules()
            .iter()
            .filter_map(|rule| mihomo_rule(rule))
            .collect();
    }
    rules
}

fn mihomo_rule(rule: &str) -> Option<String> {
    let (kind, value, policy, no_resolve) = parse_rule(rule)?;
    if !matches!(
        kind.as_str(),
        "DOMAIN" | "DOMAIN-SUFFIX" | "DOMAIN-KEYWORD" | "GEOIP" | "IP-CIDR" | "IP-CIDR6" | "MATCH"
    ) {
        tracing::warn!(rule = %rule, "规则类型无法在 mihomo 里安全表达，跳过该条规则");
        return None;
    }
    let policy = match policy.to_ascii_uppercase().as_str() {
        "DIRECT" => "DIRECT",
        "REJECT" | "REJECT-DROP" => "REJECT",
        _ => MIHOMO_SELECT_GROUP,
    };
    let mut line = kind;
    if let Some(value) = value {
        line.push(',');
        line.push_str(&value);
    }
    line.push(',');
    line.push_str(policy);
    if no_resolve {
        line.push_str(",no-resolve");
    }
    Some(line)
}

// ---------------------------------------------------------------------------
// URI 列表（Shadowrocket / v2rayN / 通用）
// ---------------------------------------------------------------------------

pub struct UriExporter;

impl Exporter for UriExporter {
    fn id(&self) -> &'static str {
        "uri"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        let mut out = String::new();
        for node in ctx.nodes {
            let line = match node.protocol.as_str() {
                "vless" => render_vless(node),
                "vmess" => render_vmess(node),
                "trojan" => render_trojan(node),
                "ss" => render_ss(node),
                other => {
                    tracing::warn!(protocol = other, "URI 渲染器不支持该协议，跳过");
                    continue;
                }
            };
            out.push_str(&line);
            out.push('\n');
        }
        Ok(out)
    }
}

fn render_vless(node: &SubNode) -> String {
    let mut query = Query::default();
    query.push("encryption", Some("none"));
    query.push("type", Some(node.transport.as_str()));
    query.push("security", Some(node.security.as_str()));
    push_transport_query(&mut query, node);
    query.push("flow", node.param("flow"));
    query.push("sni", node.param("sni"));
    query.push("fp", node.param("fingerprint"));
    query.push("pbk", node.param("public_key"));
    query.push("sid", node.param("short_id"));
    query.push("alpn", node.param("alpn"));
    push_allow_insecure(&mut query, node);
    format!(
        "vless://{}@{}:{}{}#{}",
        node.param("uuid").unwrap_or_default(),
        uri_host(&node.server),
        node.effective_port(),
        query.finish(),
        percent_encode(&node.name)
    )
}

fn render_vmess(node: &SubNode) -> String {
    let mut payload = json!({
        "v": "2",
        "ps": node.name,
        "add": node.server,
        "port": node.effective_port().to_string(),
        "id": node.param("uuid").unwrap_or_default(),
        "aid": node.param("alter_id").unwrap_or("0"),
        "scy": "auto",
        "net": node.transport,
        "type": "none",
    });
    if let Some(path) = node.param("path") {
        payload["path"] = json!(path);
    }
    if let Some(host) = node.param("host") {
        payload["host"] = json!(host);
    }
    if node.transport == "grpc" {
        if let Some(service_name) = node.param("service_name") {
            payload["path"] = json!(service_name);
        }
    }
    if is_tls(&node.security) {
        payload["tls"] = json!("tls");
        if let Some(sni) = node.param("sni") {
            payload["sni"] = json!(sni);
        }
        if let Some(fingerprint) = node.param("fingerprint") {
            payload["fp"] = json!(fingerprint);
        }
        if let Some(alpn) = node.param("alpn") {
            payload["alpn"] = json!(alpn);
        }
        // 片段里显式允许不安全证书时，VMess URI 也要带上等价字段：与
        // VLESS/Trojan 的 `allowInsecure=1`、Clash 的 `skip-cert-verify`、
        // sing-box 的 `insecure` 保持一致。此前遗漏会让自签证书的
        // VMess+TLS 节点经 URI 导入后校验失败（Wave 1-A-01）。
        if node.param("allow_insecure") == Some("true") {
            payload["allowInsecure"] = json!(true);
        }
    }
    format!("vmess://{}", STANDARD.encode(payload.to_string()))
}

fn render_trojan(node: &SubNode) -> String {
    let mut query = Query::default();
    query.push(
        "security",
        Some(if node.security == "none" {
            "none"
        } else {
            "tls"
        }),
    );
    query.push("type", Some(node.transport.as_str()));
    push_transport_query(&mut query, node);
    query.push("sni", node.param("sni"));
    query.push("alpn", node.param("alpn"));
    push_allow_insecure(&mut query, node);
    format!(
        "trojan://{}@{}:{}{}#{}",
        percent_encode(node.param("password").unwrap_or_default()),
        uri_host(&node.server),
        node.effective_port(),
        query.finish(),
        percent_encode(&node.name)
    )
}

fn render_ss(node: &SubNode) -> String {
    let method = node.param("method").unwrap_or(xray::SS_DEFAULT_METHOD);
    // SS2022：`userinfo = base64(method:ServerPassword:UserPassword)`。
    let password = node.ss_client_password();
    let userinfo = URL_SAFE_NO_PAD.encode(format!("{method}:{password}"));
    format!(
        "ss://{userinfo}@{}:{}#{}",
        uri_host(&node.server),
        node.effective_port(),
        percent_encode(&node.name)
    )
}

fn push_transport_query(query: &mut Query, node: &SubNode) {
    match node.transport.as_str() {
        "ws" => {
            query.push("path", node.param("path"));
            query.push("host", node.param("host"));
        }
        "grpc" => query.push("serviceName", node.param("service_name")),
        "h2" | "http" => {
            query.push("path", node.param("path"));
            query.push("host", node.param("host"));
        }
        "httpupgrade" | "xhttp" => {
            query.push("path", node.param("path"));
            query.push("host", node.param("host"));
        }
        _ => {}
    }
}

fn push_allow_insecure(query: &mut Query, node: &SubNode) {
    if node.param("allow_insecure") == Some("true") {
        query.push("allowInsecure", Some("1"));
    }
}

/// 按 RFC 3986 的 unreserved 集合做百分号编码（query 值与 fragment 名称共用）。
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(*byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// IPv6 字面量在 URI 里必须加方括号。
fn uri_host(server: &str) -> String {
    if server.contains(':') && !server.starts_with('[') {
        format!("[{server}]")
    } else {
        server.to_string()
    }
}

#[derive(Default)]
struct Query {
    parts: Vec<String>,
}

impl Query {
    fn push(&mut self, key: &str, value: Option<&str>) {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            self.parts.push(format!("{key}={}", percent_encode(value)));
        }
    }

    fn finish(self) -> String {
        if self.parts.is_empty() {
            String::new()
        } else {
            format!("?{}", self.parts.join("&"))
        }
    }
}

// ---------------------------------------------------------------------------
// Stash（Clash 兼容 YAML）
// ---------------------------------------------------------------------------

/// Stash 的配置骨架与 Clash 几乎一致：`proxies` / `proxy-groups` / `rules`，
/// 只是 Stash 识别首行注释为客户端标记。
///
/// 分组类型（`select` / `url-test` / `fallback` / `load-balance` + `strategy`）
/// 与 mihomo 同形，所以直接复用 [`render_clash_like`]，只在文件头加标识；
/// 以后 Clash 侧新增传输表达时 Stash 自动跟上，不会出现两份逐渐漂移的 YAML 逻辑。
pub struct StashExporter;

impl Exporter for StashExporter {
    fn id(&self) -> &'static str {
        "stash"
    }

    fn content_type(&self) -> &'static str {
        "text/yaml; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        Ok(format!("# stash\n{}", render_clash_like(ctx, self.id())))
    }
}

// ---------------------------------------------------------------------------
// Surge / Surfboard / Loon / Quantumult X（INI 家族）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IniFlavor {
    Surge,
    Surfboard,
    Loon,
    Qx,
}

impl IniFlavor {
    fn id(self) -> &'static str {
        match self {
            Self::Surge => "surge",
            Self::Surfboard => "surfboard",
            Self::Loon => "loon",
            Self::Qx => "qx",
        }
    }

    fn is_qx(self) -> bool {
        matches!(self, Self::Qx)
    }
}

/// INI 渲染结果：正文 + 跳过计数。
///
/// 计数不写进正文（客户端不认注释之外的统计），而是回给调用方记 warn；
/// 单测直接断言计数，避免「跳过了一条但没人知道」。
struct IniOutput {
    body: String,
    skipped_nodes: usize,
    skipped_rules: usize,
}

fn log_skipped(client: &str, skipped_nodes: usize, skipped_rules: usize) {
    if skipped_nodes > 0 {
        tracing::warn!(
            client,
            skipped = skipped_nodes,
            "订阅渲染跳过该客户端不支持的节点"
        );
    }
    if skipped_rules > 0 {
        tracing::warn!(
            client,
            skipped = skipped_rules,
            "规则模板里有该客户端映射不了的规则，已跳过"
        );
    }
}

fn rules_or_default(ctx: &SubContext<'_>) -> Vec<String> {
    if ctx.rules.is_empty() {
        default_rules()
    } else {
        ctx.rules.to_vec()
    }
}

/// 节点名放进 INI 的键/值里要避开分隔符：逗号会截断字段，等号会被当成键值分隔。
/// 只替换真正有歧义的字符，普通中英文名保持原样。
fn ini_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        match ch {
            ',' => out.push('，'),
            '=' => out.push('＝'),
            '\n' | '\r' | '\t' => out.push(' '),
            ch if ch.is_control() => {}
            ch => out.push(ch),
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        "node".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 地区分组（与 Clash 同一套 `REGIONS` 顺序），`members` 里是渲染成功的节点。
fn region_groups<'a>(nodes: &[&'a SubNode]) -> Vec<(&'static str, Vec<&'a SubNode>)> {
    let mut groups = Vec::new();
    for region in REGIONS {
        let members: Vec<&SubNode> = nodes
            .iter()
            .copied()
            .filter(|node| region_of(&node.name) == Some(*region))
            .collect();
        if !members.is_empty() {
            groups.push((*region, members));
        }
    }
    let others: Vec<&SubNode> = nodes
        .iter()
        .copied()
        .filter(|node| region_of(&node.name).is_none())
        .collect();
    if !others.is_empty() {
        groups.push((OTHER_REGION, others));
    }
    groups
}

/// 这家客户端能不能表达这个节点。
///
/// 规则偏保守：表达不了就跳过，绝不输出一条会被客户端整份拒收的配置。
/// - REALITY：只有 Surge / Surfboard / Egern 支持（写 `reality-public-key` +
///   `reality-short-id`，Surge 以 public key 启用 REALITY），必须带 public_key；
/// - 传输：INI 家族只支持 tcp / ws，gRPC / h2 / httpupgrade 一律跳过；
/// - Shadowsocks：没有传输层与安全层的表达，只接受 `tcp + none`。
fn ini_supported(flavor: IniFlavor, node: &SubNode) -> bool {
    if !matches!(node.protocol.as_str(), "vless" | "vmess" | "trojan" | "ss") {
        return false;
    }
    if !matches!(node.security.as_str(), "none" | "tls" | "reality" | "xtls") {
        return false;
    }
    if node.security == "reality" {
        if node.protocol != "vless" || node.param("public_key").is_none() {
            return false;
        }
        if matches!(flavor, IniFlavor::Loon | IniFlavor::Qx) {
            return false;
        }
    }
    if node.protocol == "ss" && (node.transport != "tcp" || node.security != "none") {
        return false;
    }
    matches!(node.transport.as_str(), "tcp" | "" | "ws")
}

/// Surge / Surfboard / Loon 的节点行；三家的字段名差异集中在这里。
fn family_node_line(flavor: IniFlavor, node: &SubNode) -> Option<String> {
    if !ini_supported(flavor, node) {
        return None;
    }
    let host = uri_host(&node.server);
    let mut parts: Vec<String> = match node.protocol.as_str() {
        "vless" => vec![
            "vless".into(),
            host,
            node.effective_port().to_string(),
            format!("username={}", node.param("uuid").unwrap_or_default()),
        ],
        "vmess" => vec![
            "vmess".into(),
            host,
            node.effective_port().to_string(),
            format!("username={}", node.param("uuid").unwrap_or_default()),
        ],
        "trojan" => vec![
            "trojan".into(),
            host,
            node.effective_port().to_string(),
            format!("password={}", node.param("password").unwrap_or_default()),
        ],
        "ss" => vec![
            "ss".into(),
            host,
            node.effective_port().to_string(),
            format!(
                "encrypt-method={}",
                node.param("method").unwrap_or(xray::SS_DEFAULT_METHOD)
            ),
            // SS2022 的密码必须带 `server:user` 前缀。
            format!("password={}", node.ss_client_password()),
        ],
        _ => return None,
    };

    if matches!(node.protocol.as_str(), "vless" | "vmess") && is_tls(&node.security) {
        if node.security == "reality" {
            // Surge / Surfboard 当前手册：REALITY 由 `reality-public-key` 启用
            // （隐含 TLS，不需要 `tls=true`/`reality=true`），短 ID 用
            // `reality-short-id`；sni 必须属于服务端 serverNames。
            if let Some(sni) = node.param("sni") {
                parts.push(format!("sni={sni}"));
            }
            parts.push(format!(
                "reality-public-key={}",
                node.param("public_key").unwrap_or_default()
            ));
            if let Some(short_id) = node.param("short_id") {
                parts.push(format!("reality-short-id={short_id}"));
            }
        } else {
            parts.push("tls=true".into());
            if let Some(sni) = node.param("sni") {
                parts.push(format!("sni={sni}"));
            }
            if node.param("allow_insecure") == Some("true") {
                parts.push("skip-cert-verify=true".into());
            }
        }
        if let Some(flow) = node.param("flow") {
            parts.push(format!("flow={flow}"));
        }
    } else if node.protocol == "trojan" {
        if let Some(sni) = node.param("sni") {
            parts.push(format!("sni={sni}"));
        }
        if node.param("allow_insecure") == Some("true") {
            parts.push("skip-cert-verify=true".into());
        }
    }

    if node.transport == "ws" {
        match flavor {
            // Surge / Surfboard 用 ws-* 参数族。
            IniFlavor::Surge | IniFlavor::Surfboard => {
                parts.push("ws=true".into());
                parts.push(format!("ws-path={}", node.param("path").unwrap_or("/")));
                if let Some(ws_host) = node.param("host") {
                    parts.push(format!("ws-headers=Host:{ws_host}"));
                }
            }
            // Loon 用 obfs-* 参数族（字段名与 Surge 不同）。
            IniFlavor::Loon => {
                parts.push("obfs=ws".into());
                parts.push(format!("obfs-uri={}", node.param("path").unwrap_or("/")));
                if let Some(ws_host) = node.param("host") {
                    parts.push(format!("obfs-host={ws_host}"));
                }
            }
            IniFlavor::Qx => return None,
        }
    }

    if !matches!(flavor, IniFlavor::Loon) {
        parts.push("udp-relay=true".into());
    }

    Some(format!("{} = {}", ini_name(&node.name), parts.join(", ")))
}

/// Quantumult X 的 `[server_local]` 行：`协议=host:port, key=value, ...`。
fn qx_node_line(node: &SubNode) -> Option<String> {
    if !ini_supported(IniFlavor::Qx, node) {
        return None;
    }
    let host_port = format!("{}:{}", uri_host(&node.server), node.effective_port());
    let mut parts: Vec<String> = match node.protocol.as_str() {
        "vless" => vec![
            format!("vless={host_port}"),
            "method=none".into(),
            format!("password={}", node.param("uuid").unwrap_or_default()),
        ],
        "vmess" => vec![
            format!("vmess={host_port}"),
            "method=chacha20-poly1305".into(),
            format!("password={}", node.param("uuid").unwrap_or_default()),
        ],
        "trojan" => vec![
            format!("trojan={host_port}"),
            format!("password={}", node.param("password").unwrap_or_default()),
        ],
        "ss" => vec![
            format!("shadowsocks={host_port}"),
            format!(
                "method={}",
                node.param("method").unwrap_or(xray::SS_DEFAULT_METHOD)
            ),
            format!("password={}", node.ss_client_password()),
        ],
        _ => return None,
    };

    let insecure = node.param("allow_insecure") == Some("true");
    if node.transport == "ws" {
        parts.push(format!(
            "obfs={}",
            if is_tls(&node.security) { "wss" } else { "ws" }
        ));
        parts.push(format!("obfs-uri={}", node.param("path").unwrap_or("/")));
        if let Some(ws_host) = node.param("host") {
            parts.push(format!("obfs-host={ws_host}"));
        }
        if insecure {
            parts.push("tls-verification=false".into());
        }
    } else if is_tls(&node.security) {
        if node.protocol == "trojan" {
            parts.push("over-tls=true".into());
            if let Some(sni) = node.param("sni") {
                parts.push(format!("tls-host={sni}"));
            }
        } else {
            parts.push("obfs=over-tls".into());
            if let Some(sni) = node.param("sni") {
                parts.push(format!("obfs-host={sni}"));
            }
        }
        if insecure {
            parts.push("tls-verification=false".into());
        }
    }

    parts.push("udp-relay=true".into());
    parts.push(format!("tag={}", ini_name(&node.name)));
    Some(parts.join(", "))
}

fn push_test_group(out: &mut String, flavor: IniFlavor, name: &str, members: &[&SubNode]) {
    let names: Vec<String> = members.iter().map(|node| ini_name(&node.name)).collect();
    if flavor.is_qx() {
        out.push_str(&format!(
            "url-latency-benchmark={name}, {}, check-interval=300, tolerance=50\n",
            names.join(", ")
        ));
    } else {
        out.push_str(&format!(
            "{name} = url-test, {}, url=http://www.gstatic.com/generate_204, interval=300, tolerance=50\n",
            names.join(", ")
        ));
    }
}

fn push_ini_groups(
    out: &mut String,
    flavor: IniFlavor,
    nodes: &[&SubNode],
    plan: Option<&GroupPlan>,
) {
    if let Some(plan) = plan {
        push_ini_plan_groups(out, flavor, plan);
        return;
    }
    let groups = region_groups(nodes);
    let has_nodes = !nodes.is_empty();
    let direct = if flavor.is_qx() { "direct" } else { "DIRECT" };
    let mut members: Vec<String> = Vec::new();
    if has_nodes {
        members.push("AUTO".into());
    }
    members.extend(groups.iter().map(|(region, _)| (*region).to_string()));
    members.push(direct.into());

    if flavor.is_qx() {
        out.push_str(&format!("static=PROXY, {}\n", members.join(", ")));
    } else {
        out.push_str(&format!("PROXY = select, {}\n", members.join(", ")));
    }
    if !has_nodes {
        return;
    }
    push_test_group(out, flavor, "AUTO", nodes);
    for (region, members) in &groups {
        push_test_group(out, flavor, region, members);
    }
}

/// 模板分组：`name = <type>, member, ...`。
///
/// 不重排成员：组顺序与成员顺序都来自模板/节点原始顺序。无法表达的组在
/// [`plan_for_format`] 阶段就被跳过了，所以这里只会看到目标格式真正支持的组。
///
/// 各 INI 客户端的差异只在组类型参数上：
///
/// | 格式 | url-test | fallback | load-balance |
/// |---|---|---|---|
/// | surge / egern | `url` + `interval` + `tolerance` | `url` + `interval` | `url` + `interval`（轮询） |
/// | surfboard | `url` + `interval` + `tolerance` | `url` + `interval` | 不可表达（已跳过） |
/// | loon | `url` + `interval` + `tolerance` | `url` + `interval` | `url` + `interval` + `algorithm=Round-Robin` |
fn push_ini_plan_groups(out: &mut String, flavor: IniFlavor, plan: &GroupPlan) {
    for group in &plan.groups {
        let members: Vec<String> = group
            .members
            .iter()
            .map(|member| {
                if member.eq_ignore_ascii_case("DIRECT") || member.eq_ignore_ascii_case("REJECT") {
                    member.to_ascii_uppercase()
                } else {
                    ini_name(member)
                }
            })
            .collect();
        let interval = group.interval.unwrap_or(DEFAULT_INTERVAL_SECS);
        let mut line = format!(
            "{} = {}, {}",
            ini_name(&group.name),
            group.kind.as_str(),
            members.join(", ")
        );
        match group.kind {
            GroupKind::Select => {}
            GroupKind::UrlTest => line.push_str(&format!(
                ", url={MIHOMO_TEST_URL}, interval={interval}, tolerance=50"
            )),
            GroupKind::Fallback => {
                line.push_str(&format!(", url={MIHOMO_TEST_URL}, interval={interval}"));
            }
            GroupKind::LoadBalance => {
                line.push_str(&format!(", url={MIHOMO_TEST_URL}, interval={interval}"));
                // Loon 的 load-balance 默认算法不是轮询，必须显式声明才对得上模板。
                if flavor == IniFlavor::Loon {
                    line.push_str(", algorithm=Round-Robin");
                }
            }
        }
        out.push_str(&line);
        out.push('\n');
    }
}

/// 解析 `TYPE,value,policy[,no-resolve]`；`MATCH` 只有 `TYPE,policy`。
fn parse_rule(rule: &str) -> Option<(String, Option<String>, String, bool)> {
    let parts: Vec<&str> = rule.split(',').map(str::trim).collect();
    let kind = parts.first().copied().filter(|kind| !kind.is_empty())?;
    let kind = kind.to_ascii_uppercase();
    if kind == "MATCH" {
        let policy = parts.get(1).copied().filter(|policy| !policy.is_empty())?;
        if parts.len() > 2 {
            return None;
        }
        return Some((kind, None, policy.to_string(), false));
    }
    if parts.len() < 3 {
        return None;
    }
    let value = parts[1];
    let policy = parts[2];
    if value.is_empty() || policy.is_empty() {
        return None;
    }
    let no_resolve = match parts.get(3) {
        None => false,
        Some(option) if option.eq_ignore_ascii_case("no-resolve") => true,
        Some(_) => return None,
    };
    if parts.len() > 4 {
        return None;
    }
    Some((
        kind,
        Some(value.to_string()),
        policy.to_string(),
        no_resolve,
    ))
}

fn surge_rule_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "DOMAIN" => Some("DOMAIN"),
        "DOMAIN-SUFFIX" => Some("DOMAIN-SUFFIX"),
        "DOMAIN-KEYWORD" => Some("DOMAIN-KEYWORD"),
        "IP-CIDR" => Some("IP-CIDR"),
        "IP-CIDR6" => Some("IP-CIDR6"),
        "GEOIP" => Some("GEOIP"),
        _ => None,
    }
}

fn qx_rule_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "DOMAIN" => Some("host"),
        "DOMAIN-SUFFIX" => Some("host-suffix"),
        "DOMAIN-KEYWORD" => Some("host-keyword"),
        "IP-CIDR" => Some("ip-cidr"),
        "IP-CIDR6" => Some("ip6-cidr"),
        "GEOIP" => Some("geoip"),
        _ => None,
    }
}

/// 只把策略名映射到本格式真实存在的出站/策略，映射不到就跳过整条规则，
/// 不生成客户端会报「未知策略」的条目。
///
/// 模板生效时（只可能是 Surge），策略名必须指向本 profile 里真实存在的组：
/// `DIRECT` / `REJECT*` 保留，模板组名原样（按 INI 规则转义），其余旧策略名
/// （`PROXY` / `AUTO` / 地区组）统一映射到兜底组，避免引用不存在的策略。
fn ini_policy(
    flavor: IniFlavor,
    raw: &str,
    nodes: &[&SubNode],
    plan: Option<&GroupPlan>,
) -> Option<String> {
    let upper = raw.to_ascii_uppercase();
    let qx = flavor.is_qx();
    if let Some(plan) = plan {
        if plan.groups.is_empty() {
            return None;
        }
        return match upper.as_str() {
            "DIRECT" => Some(if qx { "direct" } else { "DIRECT" }.to_string()),
            "REJECT" | "REJECT-DROP" => Some(if qx { "reject" } else { "REJECT" }.to_string()),
            _ if plan
                .groups
                .iter()
                .any(|group| group.name.eq_ignore_ascii_case(raw.trim())) =>
            {
                Some(ini_name(
                    plan.groups
                        .iter()
                        .find(|group| group.name.eq_ignore_ascii_case(raw.trim()))?
                        .name
                        .as_str(),
                ))
            }
            _ => plan.policy_target().map(ini_name),
        };
    }
    match upper.as_str() {
        "DIRECT" => Some(if qx { "direct" } else { "DIRECT" }.to_string()),
        "REJECT" | "REJECT-DROP" => Some(if qx { "reject" } else { "REJECT" }.to_string()),
        "PROXY" => Some("PROXY".to_string()),
        "AUTO" if !nodes.is_empty() => Some("AUTO".to_string()),
        other => {
            let region = REGIONS
                .iter()
                .copied()
                .find(|region| region.eq_ignore_ascii_case(other))?;
            if !nodes
                .iter()
                .any(|node| region_of(&node.name) == Some(region))
            {
                return None;
            }
            Some(region.to_string())
        }
    }
}

/// 返回 `(规则行, 是否 FINAL)`；`None` 表示该格式映射不了。
fn ini_rule_line(
    flavor: IniFlavor,
    rule: &str,
    nodes: &[&SubNode],
    plan: Option<&GroupPlan>,
) -> Option<(String, bool)> {
    let (kind, value, policy_raw, no_resolve) = parse_rule(rule)?;
    let policy = ini_policy(flavor, &policy_raw, nodes, plan)?;
    let qx = flavor.is_qx();
    if kind == "MATCH" {
        let line = if qx {
            format!("final, {policy}")
        } else {
            format!("FINAL,{policy}")
        };
        return Some((line, true));
    }
    let kind = if qx {
        qx_rule_kind(&kind)?
    } else {
        surge_rule_kind(&kind)?
    };
    let value = value?;
    if no_resolve && !matches!(kind, "IP-CIDR" | "IP-CIDR6" | "ip-cidr" | "ip6-cidr") {
        return None;
    }
    // GEOIP 的值在 Quantumult X 里习惯小写（geoip, cn, ...）。
    let value = if qx && kind == "geoip" {
        value.to_ascii_lowercase()
    } else {
        value
    };
    let suffix = if no_resolve {
        if qx {
            ", no-resolve"
        } else {
            ",no-resolve"
        }
    } else {
        ""
    };
    let line = if qx {
        format!("{kind}, {value}, {policy}{suffix}")
    } else {
        format!("{kind},{value},{policy}{suffix}")
    };
    Some((line, false))
}

/// 规则段；没有可用的 FINAL 时补一条 `FINAL,DIRECT`，保证配置永远合法。
fn push_ini_rules(
    out: &mut String,
    flavor: IniFlavor,
    rules: &[String],
    nodes: &[&SubNode],
    plan: Option<&GroupPlan>,
) -> usize {
    let mut skipped = 0;
    let mut final_written = false;
    let mut final_skipped = false;
    for rule in rules {
        // 纵深防御：规则行必须单行。即便旧数据 / 绕过校验的调用把换行塞进
        // 规则，也不能在这里拼出 `[Script]` 等新的 INI 段落。
        if rule.contains(['\n', '\r']) {
            tracing::warn!(client = flavor.id(), "规则行包含换行，已跳过该条规则");
            skipped += 1;
            if parse_rule(rule).is_some_and(|(kind, _, _, _)| kind == "MATCH") {
                final_skipped = true;
            }
            continue;
        }
        let mapped = ini_rule_line(flavor, rule, nodes, plan);
        let Some((line, is_final)) = mapped else {
            tracing::warn!(client = flavor.id(), rule = %rule, "规则模板映射不了，跳过该条规则");
            skipped += 1;
            if parse_rule(rule).is_some_and(|(kind, _, _, _)| kind == "MATCH") {
                final_skipped = true;
            }
            continue;
        };
        if is_final && final_written {
            // 模板里出现多条 MATCH 时只保留第一条，客户端不接受重复兜底。
            skipped += 1;
            continue;
        }
        out.push_str(&line);
        out.push('\n');
        final_written = final_written || is_final;
    }
    if !final_written {
        // 不再静默回落 `DIRECT`：未知策略（例如旧模板里的 `MATCH,香港`）如果
        // 映射不到任何真实存在的策略，至少兜底到实际存在的代理组（模板的
        // 第一个 select 组，否则旧版固定的 `PROXY`）。没有任何可用组时才退回
        // DIRECT，并在日志里说明。
        let fallback = match plan {
            Some(plan) => plan.policy_target().map(|name| {
                if flavor.is_qx() {
                    name.replace(',', "，")
                } else {
                    ini_name(name)
                }
            }),
            // 没有订阅模板时，旧版分组永远有 PROXY（无节点时也输出
            // `PROXY = select, DIRECT` / `static=PROXY, direct`）。
            None => Some("PROXY".to_string()),
        };
        match fallback.as_deref() {
            Some(policy) => {
                if final_skipped {
                    tracing::warn!(
                        client = flavor.id(),
                        policy,
                        "规则模板的兜底策略无法映射，已回落到实际存在的代理组"
                    );
                }
                let line = if flavor.is_qx() {
                    format!("final, {policy}\n")
                } else {
                    format!("FINAL,{policy}\n")
                };
                out.push_str(&line);
            }
            None => {
                if final_skipped {
                    tracing::warn!(
                        client = flavor.id(),
                        "规则模板的兜底策略无法映射，且没有可用代理组，退回 DIRECT"
                    );
                }
                out.push_str(if flavor.is_qx() {
                    "final, direct\n"
                } else {
                    "FINAL,DIRECT\n"
                });
            }
        }
    }
    skipped
}

/// `plan` 由模板感知的 INI 格式传入（surge / surge-full / egern / surfboard / loon）；
/// Quantumult X 仍忽略模板：它能表达 `select` / `url-test`，但没有
/// `fallback` / `load-balance`，混合模板会被静默降级，所以本轮保持原行为
/// （见 `docs/SUBSCRIBE.md` §6.3）。
fn render_ini(flavor: IniFlavor, ctx: &SubContext<'_>, plan: Option<&GroupPlan>) -> IniOutput {
    let mut proxies: Vec<(&SubNode, String)> = Vec::new();
    for node in ctx.nodes {
        let line = if flavor.is_qx() {
            qx_node_line(node)
        } else {
            family_node_line(flavor, node)
        };
        match line {
            Some(line) => proxies.push((node, line)),
            None => tracing::warn!(
                client = flavor.id(),
                node = %node.name,
                protocol = %node.protocol,
                transport = %node.transport,
                security = %node.security,
                "该节点在此格式里无法表达，跳过"
            ),
        }
    }
    let skipped_nodes = ctx.nodes.len() - proxies.len();
    let rendered: Vec<&SubNode> = proxies.iter().map(|(node, _)| *node).collect();

    let mut body = String::new();
    if flavor.is_qx() {
        body.push_str("[server_local]\n");
    } else {
        body.push_str("[Proxy]\n");
    }
    for (_, line) in &proxies {
        body.push_str(line);
        body.push('\n');
    }
    body.push('\n');
    body.push_str(if flavor.is_qx() {
        "[policy]\n"
    } else {
        "[Proxy Group]\n"
    });
    push_ini_groups(&mut body, flavor, &rendered, plan);
    body.push('\n');
    body.push_str(if flavor.is_qx() {
        "[filter_local]\n"
    } else {
        "[Rule]\n"
    });

    let rules = rules_or_default(ctx);
    let skipped_rules = push_ini_rules(&mut body, flavor, &rules, &rendered, plan);
    IniOutput {
        body,
        skipped_nodes,
        skipped_rules,
    }
}

/// Surge 与 Egern 共用的正文生成函数。
///
/// Egern 官方支持导入 Surge 配置（我们拿不到它的完整规范文档），所以这里只生成
/// 一份 Surge INI 正文；两个 exporter 的差异只有 `client`（日志归因）与 `header`
/// （文件头标识）。以后修 Surge 的节点/规则表达时 Egern 自动跟上，不会出现两份
/// 逐渐漂移的渲染逻辑。
///
/// **这不是 Egern 专有格式**：若 Egern 后续要求专有字段，需要单独适配。
fn render_surge_compatible(
    client: &'static str,
    header: &str,
    ctx: &SubContext<'_>,
    plan: Option<&GroupPlan>,
) -> anyhow::Result<String> {
    let output = render_ini(IniFlavor::Surge, ctx, plan);
    log_skipped(client, output.skipped_nodes, output.skipped_rules);
    Ok(format!("{header}{}", output.body))
}

pub struct SurgeExporter;

impl Exporter for SurgeExporter {
    fn id(&self) -> &'static str {
        "surge"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        // Surge 正文不加文件头，保持升级前的逐字节输出。
        let plan = templated_plan(ctx, self.id());
        render_surge_compatible(self.id(), "", ctx, plan.as_ref())
    }
}

/// `[General]` 段：日志级别、DNS、局域网绕行与测速地址。
///
/// 与节点无关，所以无节点时这份 profile 仍可导入；不含任何 `443` 之类的端口字面量。
const SURGE_GENERAL_SECTION: &str = concat!(
    "[General]\n",
    "loglevel = notify\n",
    "dns-server = 223.5.5.5, 1.1.1.1\n",
    "skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local\n",
    "bypass-system = true\n",
    "ipv6 = false\n",
    "test-timeout = 5\n",
    "internet-test-url = http://www.gstatic.com/generate_204\n",
    "proxy-test-url = http://www.gstatic.com/generate_204\n",
    "\n",
);

/// Surge 的**完整**配置（不是片段）：`[General]` / `[Proxy]` / `[Proxy Group]` /
/// `[Rule]` 四段齐全，可直接导入。
///
/// 节点行、分组与规则全部复用 [`render_ini`]（`IniFlavor::Surge`）——也就是
/// `?target=surge` 的同一份生成逻辑，不复制第二份协议映射；本渲染器只补 `[General]`
/// 段。`?target=surge` 的片段输出保持逐字节不变。空节点时仍输出四段齐全的最小
/// profile（`[Proxy]` 为空、`PROXY = select, DIRECT`、`FINAL,PROXY`）。
pub struct SurgeFullExporter;

impl Exporter for SurgeFullExporter {
    fn id(&self) -> &'static str {
        "surge-full"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        let plan = templated_plan(ctx, self.id());
        let output = render_ini(IniFlavor::Surge, ctx, plan.as_ref());
        log_skipped(self.id(), output.skipped_nodes, output.skipped_rules);
        Ok(format!("{SURGE_GENERAL_SECTION}{}", output.body))
    }
}

/// Egern（iOS）订阅。
///
/// **假设（assumption）**：Egern 官方支持导入 Surge 配置，我们在无法访问其完整
/// 规范文档的情况下复用 [`SurgeExporter`] 的生成逻辑，输出 Surge 兼容 profile，
/// 只在文件头加 Egern 标识；`Content-Type` 也与 Surge 一致。
///
/// 若 Egern 后续要求专有字段，需要单独适配；**不要据此宣称「完整支持 Egern」**。
pub struct EgernExporter;

/// Egern 文件头：第一行是 Surge 家族约定的 `MANAGED-CONFIG` 指令（Surge 导出器
/// 当前不带文件头，保持升级前的逐字节输出）；后面两行中英双语写明「Surge 兼容」
/// 这个假设，避免被误读成专有格式。
const EGERN_HEADER: &str = concat!(
    "#!MANAGED-CONFIG\n",
    "# Egern（Surge 兼容）：按 Surge 格式输出；若 Egern 后续要求专有字段，需要单独适配。\n",
    "# Egern (Surge-compatible): exported as a Surge profile; if Egern later requires proprietary fields, a dedicated adapter is needed.\n",
);

impl Exporter for EgernExporter {
    fn id(&self) -> &'static str {
        "egern"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        // Egern 是 Surge 兼容格式：分组能力与 Surge 相同（`plan_for_format` 用
        // egern 自己的 id 判定），正文复用同一份 Surge INI 生成逻辑。
        let plan = templated_plan(ctx, self.id());
        render_surge_compatible(self.id(), EGERN_HEADER, ctx, plan.as_ref())
    }
}

pub struct SurfboardExporter;

impl Exporter for SurfboardExporter {
    fn id(&self) -> &'static str {
        "surfboard"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        // Surfboard 的 load-balance 只有随机分配，无法表达轮询/一致性哈希：
        // `plan_for_format` 会把这类组跳过并 warning，绝不输出会被拒收的配置。
        let plan = templated_plan(ctx, self.id());
        let output = render_ini(IniFlavor::Surfboard, ctx, plan.as_ref());
        log_skipped(self.id(), output.skipped_nodes, output.skipped_rules);
        Ok(output.body)
    }
}

pub struct LoonExporter;

impl Exporter for LoonExporter {
    fn id(&self) -> &'static str {
        "loon"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        // Loon 支持 url-test / fallback / load-balance（轮询用 `algorithm=Round-Robin`
        // 显式声明）；一致性哈希没有对应算法，由 `plan_for_format` 跳过。
        let plan = templated_plan(ctx, self.id());
        let output = render_ini(IniFlavor::Loon, ctx, plan.as_ref());
        log_skipped(self.id(), output.skipped_nodes, output.skipped_rules);
        Ok(output.body)
    }
}

pub struct QxExporter;

impl Exporter for QxExporter {
    fn id(&self) -> &'static str {
        "qx"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        // Quantumult X 不接模板：它只有 `static` / `url-latency-benchmark`，
        // 没有 fallback / load-balance，混合模板只能静默降级，所以保持原行为。
        let output = render_ini(IniFlavor::Qx, ctx, None);
        log_skipped(self.id(), output.skipped_nodes, output.skipped_rules);
        Ok(output.body)
    }
}

// ---------------------------------------------------------------------------
// sing-box
// ---------------------------------------------------------------------------

struct SingboxOutput {
    body: String,
    skipped_nodes: usize,
}

/// 单个节点 → sing-box outbound；返回 `None` 表示这个组合 sing-box 也表达不了。
fn singbox_outbound(node: &SubNode) -> Option<Value> {
    if !matches!(node.protocol.as_str(), "vless" | "vmess" | "trojan" | "ss") {
        return None;
    }
    if !matches!(node.security.as_str(), "none" | "tls" | "reality" | "xtls") {
        return None;
    }
    if node.security == "reality" && node.protocol != "vless" {
        return None;
    }
    // Shadowsocks 在 sing-box 里没有传输层字段。
    if node.protocol == "ss" && node.transport != "tcp" {
        return None;
    }

    let outbound_type = if node.protocol == "ss" {
        // sing-box 的 outbound type 是 `shadowsocks`，不是内部简称 `ss`。
        "shadowsocks"
    } else {
        node.protocol.as_str()
    };
    let mut outbound = json!({
        "type": outbound_type,
        "tag": node.name,
        "server": node.server,
        "server_port": node.effective_port(),
    });
    match node.protocol.as_str() {
        "vless" => {
            outbound["uuid"] = json!(node.param("uuid").unwrap_or_default());
            if let Some(flow) = node.param("flow") {
                outbound["flow"] = json!(flow);
            }
        }
        "vmess" => {
            outbound["uuid"] = json!(node.param("uuid").unwrap_or_default());
            // vmess over TLS 时 `auto` 会让 sing-box 1.14 发出的安全类型不被
            // Xray 接受（unknown security type）；非 TLS 保留原来的 `auto`。
            outbound["security"] = json!(if is_tls(&node.security) {
                "aes-128-gcm"
            } else {
                "auto"
            });
            outbound["alter_id"] = json!(node
                .param("alter_id")
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(0));
        }
        "trojan" => {
            outbound["password"] = json!(node.param("password").unwrap_or_default());
        }
        "ss" => {
            outbound["method"] = json!(node.param("method").unwrap_or(xray::SS_DEFAULT_METHOD));
            // sing-box 里 SS2022 的密码同样是 `server:user`。
            outbound["password"] = json!(node.ss_client_password());
        }
        _ => return None,
    }

    if is_tls(&node.security) {
        let mut tls = json!({ "enabled": true });
        if let Some(sni) = node.param("sni") {
            tls["server_name"] = json!(sni);
        }
        if node.param("allow_insecure") == Some("true") {
            tls["insecure"] = json!(true);
        }
        if let Some(alpn) = node.param("alpn") {
            let items: Vec<&str> = alpn
                .split(',')
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .collect();
            if !items.is_empty() {
                tls["alpn"] = json!(items);
            }
        }
        if node.security == "reality" {
            // SubNode::from_node 保证 reality 节点一定有 public_key；手工构造的
            // 脏数据在这里兜底成跳过，而不是产出缺字段的配置。
            let public_key = node.param("public_key")?;
            tls["utls"] = json!({
                "enabled": true,
                "fingerprint": node.param("fingerprint").unwrap_or("chrome"),
            });
            let mut reality = json!({ "enabled": true, "public_key": public_key });
            if let Some(short_id) = node.param("short_id") {
                reality["short_id"] = json!(short_id);
            }
            tls["reality"] = reality;
        }
        outbound["tls"] = tls;
    }

    match node.transport.as_str() {
        "tcp" | "" => {}
        "ws" => {
            let mut transport = json!({
                "type": "ws",
                "path": node.param("path").unwrap_or("/"),
            });
            if let Some(host) = node.param("host") {
                transport["headers"] = json!({ "Host": host });
            }
            outbound["transport"] = transport;
        }
        "grpc" => {
            let mut transport = json!({ "type": "grpc" });
            if let Some(service_name) = node.param("service_name") {
                transport["service_name"] = json!(service_name);
            }
            outbound["transport"] = transport;
        }
        "h2" | "http" => {
            let mut transport = json!({
                "type": "http",
                "path": node.param("path").unwrap_or("/"),
            });
            if let Some(host) = node.param("host") {
                transport["host"] = json!([host]);
            }
            outbound["transport"] = transport;
        }
        "httpupgrade" => {
            let mut transport = json!({
                "type": "httpupgrade",
                "path": node.param("path").unwrap_or("/"),
            });
            if let Some(host) = node.param("host") {
                transport["host"] = json!(host);
            }
            outbound["transport"] = transport;
        }
        _ => return None,
    }

    Some(outbound)
}

// sing-box 1.12 移除了 legacy `route.rules[].geoip` 字段与 1.13 移除了
// legacy `block` 特殊出站：片段与完整配置现在都改用内建 `rule_set` 引用
// （并下发 `route.rule_set` 的远程 geoip-<cc>.srs 定义）与 `action: reject`
// 规则动作。默认模板的 `GEOIP,CN,DIRECT` 因此在两种目标里都有对应规则，
// 显式 `?target=singbox` 也不会在 sing-box 1.12+ 启动失败。

/// `GEOIP,CN,...` 的 country code → sing-geoip rule-set tag（`geoip-cn`）。
fn singbox_geoip_tag(raw: &str) -> Option<String> {
    let code = raw.trim().to_ascii_lowercase();
    if code.is_empty()
        || !code
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return None;
    }
    Some(format!("geoip-{code}"))
}

/// `geoip-cn` tag → 官方 sing-geoip 的二进制 rule-set URL。
fn singbox_geoip_rule_set_url(tag: &str) -> String {
    format!("https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/{tag}.srs")
}

/// 规则 → sing-box route rule；`MATCH` 映射成 `route.final`（不是一条 rule）。
///
/// `policy` 负责把规则里的策略名解析成**本配置里真实存在的出站 tag**；
/// 解析不到就跳过整条规则，不生成客户端会报「未知出站」的条目。
fn singbox_rule_with(
    rule: &str,
    policy: impl Fn(&str) -> Option<String>,
) -> Option<(Value, Option<String>)> {
    let (kind, value, policy_raw, _no_resolve) = parse_rule(rule)?;
    let outbound = policy(&policy_raw)?;
    if kind == "MATCH" {
        return Some((Value::Null, Some(outbound)));
    }
    let value = value?;
    let condition = match kind.as_str() {
        "DOMAIN" => json!({ "domain": [value] }),
        "DOMAIN-SUFFIX" => json!({ "domain_suffix": [value] }),
        "DOMAIN-KEYWORD" => json!({ "domain_keyword": [value] }),
        "IP-CIDR" | "IP-CIDR6" => json!({ "ip_cidr": [value] }),
        "GEOIP" => {
            let tag = singbox_geoip_tag(&value)?;
            json!({ "rule_set": [tag] })
        }
        _ => return None,
    };
    let mut condition = condition;
    condition["outbound"] = json!(outbound);
    Some((condition, None))
}

fn singbox_builtin_policy(raw: &str, has_nodes: bool) -> Option<String> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "DIRECT" => Some("direct".to_string()),
        "REJECT" | "REJECT-DROP" => Some("blocker".to_string()),
        "PROXY" => Some("selector".to_string()),
        "AUTO" if has_nodes => Some("AUTO".to_string()),
        _ => None,
    }
}

/// 模板生效时的策略 → 出站 tag：模板组名原样，其余旧策略名映射到兜底组。
fn singbox_plan_policy(raw: &str, plan: &GroupPlan) -> Option<String> {
    let upper = raw.trim().to_ascii_uppercase();
    match upper.as_str() {
        "DIRECT" => Some("direct".to_string()),
        "REJECT" | "REJECT-DROP" => Some("blocker".to_string()),
        _ => plan
            .groups
            .iter()
            .find(|group| group.name.eq_ignore_ascii_case(raw.trim()))
            .map(|group| group.name.clone())
            .or_else(|| plan.policy_target().map(str::to_string)),
    }
}

/// 节点出站 + 分组（模板生效时用模板组，否则固定 `AUTO` / `selector` / `direct`）。
///
/// `singbox`（片段）与 `singbox-full`（完整配置）共用这一份节点与分组表达；
/// 两者都不再输出 legacy `block` 特殊出站（sing-box 1.13 起已移除），`REJECT`
/// 规则改用 `action: reject` 规则动作。
struct SingboxCore {
    outbounds: Vec<Value>,
    has_nodes: bool,
    skipped_nodes: usize,
    /// 目标格式裁剪后的模板计划；`None` = 没有模板或全被跳过，走固定分组。
    plan: Option<GroupPlan>,
}

/// 模板组 → sing-box group outbound。
///
/// * `select` → `selector`（成员里的 `DIRECT` 映射成 `direct` 出站）；
/// * `url-test` → `urltest`；
/// * `fallback` → `fallback`；
/// * `load-balance` → 没有原生类型，用 `urltest` 近似（warning 由
///   [`plan_for_format`] 给出，不在这里重复判断）。
fn singbox_group_outbound(group: &crate::subscription_template::PlannedGroup) -> Value {
    let members: Vec<String> = group
        .members
        .iter()
        .map(|member| {
            if member.eq_ignore_ascii_case("DIRECT") {
                "direct".to_string()
            } else if member.eq_ignore_ascii_case("REJECT") {
                "blocker".to_string()
            } else {
                member.clone()
            }
        })
        .collect();
    match group.kind {
        GroupKind::Select => json!({
            "type": "selector",
            "tag": group.name,
            // plan 保证 select 至少有一个成员（节点 / 自动组 / DIRECT）。
            "outbounds": members,
            "default": members.first().cloned().unwrap_or_else(|| "direct".to_string()),
        }),
        GroupKind::UrlTest | GroupKind::LoadBalance => json!({
            "type": "urltest",
            "tag": group.name,
            "outbounds": group.node_members,
            "url": MIHOMO_TEST_URL,
            "interval": format!("{}s", group.interval.unwrap_or(DEFAULT_INTERVAL_SECS)),
            "tolerance": 50,
        }),
        GroupKind::Fallback => json!({
            "type": "fallback",
            "tag": group.name,
            "outbounds": group.node_members,
            "url": MIHOMO_TEST_URL,
            "interval": format!("{}s", group.interval.unwrap_or(DEFAULT_INTERVAL_SECS)),
        }),
    }
}

fn singbox_core(ctx: &SubContext<'_>, format: &str) -> SingboxCore {
    let mut outbounds: Vec<Value> = Vec::new();
    let mut node_tags: Vec<&str> = Vec::new();
    let mut skipped_nodes = 0;
    for node in ctx.nodes {
        match singbox_outbound(node) {
            Some(outbound) => {
                node_tags.push(&node.name);
                outbounds.push(outbound);
            }
            None => {
                tracing::warn!(
                    node = %node.name,
                    protocol = %node.protocol,
                    transport = %node.transport,
                    security = %node.security,
                    "该节点在 sing-box 里无法表达，跳过"
                );
                skipped_nodes += 1;
            }
        }
    }

    let plan = templated_plan(ctx, format);
    match &plan {
        Some(plan) => {
            // 模板组按声明顺序输出；组里引用的节点/组名与 outbound tag 同源。
            // 兼容旧数据 / 直接传入的旧计划：与节点或固定 tag 重名的组在这里
            // 再兜一层，跳过它，绝不输出重复的 outbound tag。
            let mut used_tags: Vec<String> =
                node_tags.iter().map(|name| (*name).to_string()).collect();
            for group in &plan.groups {
                if is_reserved_group_name(&group.name)
                    || used_tags.iter().any(|tag| tag == &group.name)
                {
                    tracing::warn!(
                        format,
                        group = %group.name,
                        "代理组与节点或固定出站 tag 重名，sing-box 跳过该组"
                    );
                    continue;
                }
                used_tags.push(group.name.clone());
                outbounds.push(singbox_group_outbound(group));
            }
            // `selector` 仍保留：DNS detour 与兜底规则都引用它，且它是规则
            // 映射不到模板组时的安全落点。
            let target = plan
                .policy_target()
                .filter(|target| !is_reserved_group_name(target))
                .unwrap_or("direct")
                .to_string();
            outbounds.push(json!({
                "type": "selector",
                "tag": "selector",
                "outbounds": [target, "direct"],
                "default": target,
            }));
        }
        None if !node_tags.is_empty() => {
            outbounds.push(json!({
                "type": "urltest",
                "tag": "AUTO",
                "outbounds": node_tags,
                "url": "http://www.gstatic.com/generate_204",
                "interval": "5m",
                "tolerance": 50,
            }));
            outbounds.push(json!({
                "type": "selector",
                "tag": "selector",
                "outbounds": ["AUTO", "direct"],
                "default": "AUTO",
            }));
        }
        None => {
            outbounds.push(json!({
                "type": "selector",
                "tag": "selector",
                "outbounds": ["direct"],
                "default": "direct",
            }));
        }
    }
    outbounds.push(json!({ "type": "direct", "tag": "direct" }));

    SingboxCore {
        has_nodes: !node_tags.is_empty(),
        outbounds,
        skipped_nodes,
        plan,
    }
}

/// 规则模板 → (`route.rules`, `route.final`)；`MATCH` 映射成 `route.final`。
///
/// 片段与完整配置共用：两边映射出来的规则必须完全一致，否则同一个模板在两种
/// 订阅里会走不同的出口。模板生效时策略指向模板组，否则沿用固定出站。
fn singbox_route(
    ctx: &SubContext<'_>,
    has_nodes: bool,
    plan: Option<&GroupPlan>,
) -> (Vec<Value>, String) {
    let mut route_rules: Vec<Value> = Vec::new();
    let mut final_outbound = "selector".to_string();
    for rule in rules_or_default(ctx) {
        let mapped = match plan {
            Some(plan) => singbox_rule_with(&rule, |raw| singbox_plan_policy(raw, plan)),
            None => singbox_rule_with(&rule, |raw| singbox_builtin_policy(raw, has_nodes)),
        };
        let Some((condition, final_policy)) = mapped else {
            tracing::warn!(rule = %rule, "规则模板映射不了 sing-box 规则，跳过该条规则");
            continue;
        };
        if let Some(policy) = final_policy {
            final_outbound = policy;
        } else {
            route_rules.push(condition);
        }
    }
    (route_rules, final_outbound)
}

fn render_singbox(ctx: &SubContext<'_>) -> SingboxOutput {
    let core = singbox_core(ctx, "singbox");
    // 片段已跟上 sing-box 1.12+：GEOIP → 远程 rule_set、REJECT → `action: reject`，
    // 不再输出已移除的 legacy `geoip` 字段与 `block` 出站。片段没有 DNS 小节，
    // 因此不插入完整配置里的 `action: resolve`（它引用 `dns-local`），其余规则
    // 映射与完整配置完全同源。
    let (route_rules, final_outbound, rule_sets) =
        singbox_modern_route(ctx, core.has_nodes, core.plan.as_ref(), false);
    let mut route = json!({
        "rules": route_rules,
        "final": final_outbound,
    });
    if !rule_sets.is_empty() {
        route["rule_set"] = json!(rule_sets);
    }

    let document = json!({
        "log": { "level": "info" },
        "outbounds": core.outbounds,
        "route": route,
    });
    let body = serde_json::to_string_pretty(&document).unwrap_or_else(|_| "{}".to_string());
    SingboxOutput {
        body,
        skipped_nodes: core.skipped_nodes,
    }
}

/// sing-box 1.12+ 的规则：复用 [`singbox_route`]，把 `REJECT` 从 legacy
/// `blocker` 出站换成 `action: reject` 规则动作；GEOIP 已由 [`singbox_route`]
/// 映射成 `rule_set` 引用。
///
/// `MATCH,REJECT` 无法作为 `route.final`（它不是出站），改成末尾一条无条件的
/// `reject` 规则，语义等价。`add_resolve` 仅完整配置使用：它会在第一条 IP 类
/// 规则前插入 `action: resolve`（使用完整配置里的 `dns-local`）；片段没有 DNS
/// 小节，不能引用该 server。
fn singbox_modern_route(
    ctx: &SubContext<'_>,
    has_nodes: bool,
    plan: Option<&GroupPlan>,
    add_resolve: bool,
) -> (Vec<Value>, String, Vec<Value>) {
    // GEOIP 映射成 `route.rule_set` 的远程 sing-geoip rule-set；其它规则照常
    // 映射，MATCH 仍是 route.final。默认模板的 GEOIP,CN,DIRECT 不会消失。
    let (route_rules, mut final_outbound) = singbox_route(ctx, has_nodes, plan);
    let mut rules: Vec<Value> = route_rules
        .into_iter()
        .map(|mut rule| {
            if rule.get("outbound").and_then(Value::as_str) == Some("blocker") {
                if let Some(object) = rule.as_object_mut() {
                    object.remove("outbound");
                    object.insert("action".into(), json!("reject"));
                }
            }
            rule
        })
        .collect();
    // sing-box 对 IP 类规则（`rule_set` / `ip_cidr`）默认不解析域名：规则模板里的
    // `GEOIP,CN,DIRECT` 若没有先 resolve，域名请求永远匹配不到 geoip-cn，会全部
    // 落进 proxy。这里在第一条 IP 类规则前插入一次显式 resolve（使用国内 DoH
    // `dns-local`），域名规则在这个动作之前仍按原顺序先行匹配。
    // 只使用 `dns-local`：裸 `resolve` 会走 dns-remote，把国内域名解析成海外
    // CDN IP，GEOIP,CN 依然不命中。
    if add_resolve {
        let first_ip_rule = rules
            .iter()
            .position(|rule| rule.get("rule_set").is_some() || rule.get("ip_cidr").is_some());
        if let Some(index) = first_ip_rule {
            rules.insert(index, json!({ "action": "resolve", "server": "dns-local" }));
        }
    }
    if final_outbound == "blocker" {
        final_outbound = "selector".to_string();
        rules.push(json!({ "action": "reject" }));
    }
    // 只声明实际被规则引用的 rule-set，按首次出现顺序去重。
    let mut rule_sets: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for rule in &rules {
        let Some(tags) = rule.get("rule_set").and_then(Value::as_array) else {
            continue;
        };
        for tag in tags.iter().filter_map(Value::as_str) {
            if seen.iter().any(|existing| existing == tag) {
                continue;
            }
            seen.push(tag.to_string());
            rule_sets.push(json!({
                "type": "remote",
                "tag": tag,
                "format": "binary",
                "url": singbox_geoip_rule_set_url(tag),
            }));
        }
    }
    (rules, final_outbound, rule_sets)
}

/// sing-box 的**完整**配置：`log` / `dns` / `inbounds`（mixed）/ `outbounds` /
/// `route` 一次给全，可直接 `sing-box run -c`。
///
/// 节点与分组表达复用 [`singbox_core`]（同一个 [`singbox_outbound`]），所以节点字段
/// 与 `?target=singbox` 逐字段一致，不存在第二份协议映射。完整配置为了跟上
/// sing-box 1.12+ / 1.14：DNS 用新的 server 格式且不写指向空 `direct` 出站的
/// detour，`route.default_domain_resolver` 指向 `dns-local`，`REJECT` 用规则动作而不是
/// legacy `block` 出站；已移除的 legacy `GEOIP` 规则改写成官方 sing-geoip 的
/// 远程 `rule_set`（默认模板的 `GEOIP,CN,DIRECT` 因此仍有对应规则）。
/// 片段使用同一套 rule_set / reject 规则，但保留精简骨架（无 DNS / 入站）。
/// 空节点时仍是合法可运行的配置：`selector` 只含 `direct`，DNS 仍指向真实
/// 存在的出站。
fn render_singbox_full(ctx: &SubContext<'_>) -> SingboxOutput {
    let core = singbox_core(ctx, "singbox-full");
    let (route_rules, final_outbound, rule_sets) =
        singbox_modern_route(ctx, core.has_nodes, core.plan.as_ref(), true);
    let mut route = json!({
        "rules": route_rules,
        "final": final_outbound,
        "auto_detect_interface": true,
        "default_domain_resolver": "dns-local",
    });
    if !rule_sets.is_empty() {
        route["rule_set"] = json!(rule_sets);
    }

    // DNS 取向与 mihomo 一致：国内 DoH 走 direct、其余走 selector；两个 DoH 地址
    // 都是 IP 字面量，不会触发自举解析。`type: https` 是 sing-box 1.12+ 的新格式。
    let document = json!({
        "log": { "level": "info", "timestamp": true },
        "dns": {
            "servers": [
                {
                    "type": "https",
                    "tag": "dns-local",
                    "server": "223.5.5.5",
                },
                {
                    "type": "https",
                    "tag": "dns-remote",
                    "server": "1.1.1.1",
                    "detour": "selector",
                },
            ],
            "final": "dns-remote",
        },
        "inbounds": [
            {
                "type": "mixed",
                "tag": "mixed-in",
                "listen": "127.0.0.1",
                "listen_port": 7890,
            },
        ],
        "outbounds": core.outbounds,
        "route": route,
    });
    let body = serde_json::to_string_pretty(&document).unwrap_or_else(|_| "{}".to_string());
    SingboxOutput {
        body,
        skipped_nodes: core.skipped_nodes,
    }
}

pub struct SingboxExporter;

impl Exporter for SingboxExporter {
    fn id(&self) -> &'static str {
        "singbox"
    }

    fn content_type(&self) -> &'static str {
        "application/json; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        let output = render_singbox(ctx);
        log_skipped(self.id(), output.skipped_nodes, 0);
        Ok(output.body)
    }
}

/// sing-box 的**完整**配置（`log` / `dns` / `inbounds` / `outbounds` / `route`），
/// 可直接 `sing-box run -c`。
///
/// 与 `singbox` 的片段格式共用 [`singbox_core`] 与 [`singbox_route`]；完整配置额外
/// 提供 DNS、mixed 入站、`default_domain_resolver` 与 `auto_detect_interface`，并跳过
/// sing-box 1.12+ 已移除的 legacy 字段。片段同样改用 rule_set / `action: reject`，
/// 只是保留精简骨架。
pub struct SingboxFullExporter;

impl Exporter for SingboxFullExporter {
    fn id(&self) -> &'static str {
        "singbox-full"
    }

    fn content_type(&self) -> &'static str {
        "application/json; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        let output = render_singbox_full(ctx);
        log_skipped(self.id(), output.skipped_nodes, 0);
        Ok(output.body)
    }
}

// ---------------------------------------------------------------------------
// Shadowrocket / V2Ray（base64 的 URI 列表）
// ---------------------------------------------------------------------------

/// 标准 base64（带填充）编码 `UriExporter` 的输出。
///
/// Shadowrocket 与 V2RayN 的订阅都接受这种形态；解码后与 `?target=uri`
/// 逐字节一致，只是多了一层传输编码。
fn render_uri_base64(ctx: &SubContext<'_>) -> anyhow::Result<String> {
    let body = UriExporter.render(ctx)?;
    Ok(STANDARD.encode(body.as_bytes()))
}

pub struct ShadowrocketExporter;

impl Exporter for ShadowrocketExporter {
    fn id(&self) -> &'static str {
        "shadowrocket"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        render_uri_base64(ctx)
    }
}

pub struct V2RayExporter;

impl Exporter for V2RayExporter {
    fn id(&self) -> &'static str {
        "v2ray"
    }

    fn content_type(&self) -> &'static str {
        "text/plain; charset=utf-8"
    }

    fn render(&self, ctx: &SubContext<'_>) -> anyhow::Result<String> {
        render_uri_base64(ctx)
    }
}

// ---------------------------------------------------------------------------
// 片段解析小工具
// ---------------------------------------------------------------------------

fn get_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn get_first_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn get_host(value: Option<&Value>) -> Option<String> {
    let value = value?;
    if let Some(host) = value
        .as_str()
        .map(str::trim)
        .filter(|host| !host.is_empty())
    {
        return Some(host.to_string());
    }
    value
        .as_array()
        .and_then(|items| items.first())
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .map(str::to_string)
}

fn header_host(headers: Option<&Value>) -> Option<String> {
    let headers = headers?.as_object()?;
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("host"))
        .and_then(|(_, value)| value.as_str())
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .map(str::to_string)
}

fn join_string_array(value: Option<&Value>) -> Option<String> {
    let items: Vec<&str> = value?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .collect();
    if items.is_empty() {
        None
    } else {
        Some(items.join(","))
    }
}

fn first_client(fragment: &Value) -> Option<&Value> {
    fragment
        .get("settings")?
        .get("clients")?
        .as_array()?
        .first()
}

/// VLESS 客户端的 `flow`：片段第一条 client 显式写了就用它，否则按安全层给默认值。
///
/// 与 `xray::inject_clients` 保持同一套规则（服务端 REALITY / XTLS 的 VLESS 入站
/// 强制 `xtls-rprx-vision`）。表单骨架的 `clients` 是空数组，如果只在第一条
/// client 上找 flow，订阅里所有 REALITY 节点都会缺 flow、客户端握手失败。
fn vless_flow(fragment: &Value, security: &str) -> Option<String> {
    let fragment_flow = first_client(fragment)
        .and_then(|client| get_str(client, "flow"))
        .map(str::trim)
        .filter(|flow| !flow.is_empty())
        .map(str::to_string);
    let stream_flow =
        matches!(security, "reality" | "xtls").then(|| "xtls-rprx-vision".to_string());
    fragment_flow.or(stream_flow)
}

fn set(params: &mut BTreeMap<String, String>, key: &str, value: Option<String>) {
    if let Some(value) = value.filter(|value| !value.is_empty()) {
        params.insert(key.to_string(), value);
    }
}

fn set_bool(params: &mut BTreeMap<String, String>, key: &str, value: Option<&Value>) {
    if let Some(value) = value.and_then(Value::as_bool) {
        params.insert(key.to_string(), value.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::models::Node;
    use crate::subscription_template::{
        plan_for_format, plan_groups, GroupFilter, GroupKind, GroupPlan, LoadBalanceStrategy,
        PlannedGroup, SubscriptionGroup,
    };

    fn node(
        name: &str,
        protocol: &str,
        transport: &str,
        security: &str,
        port: u16,
        params: &[(&str, &str)],
    ) -> SubNode {
        SubNode {
            name: name.into(),
            protocol: protocol.into(),
            server: "203.0.113.10".into(),
            port,
            public_port: None,
            transport: transport.into(),
            security: security.into(),
            tags: Vec::new(),
            region: None,
            params: params
                .iter()
                .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
                .collect(),
        }
    }

    fn fixtures() -> Vec<SubNode> {
        vec![
            node(
                "香港-REALITY",
                "vless",
                "tcp",
                "reality",
                443,
                &[
                    ("uuid", "11111111-1111-4111-8111-111111111111"),
                    ("flow", "xtls-rprx-vision"),
                    ("sni", "www.example.com"),
                    ("public_key", "public-key-abc"),
                    ("short_id", "abcd1234"),
                ],
            ),
            node(
                "日本-WS-TLS",
                "trojan",
                "ws",
                "tls",
                8443,
                &[
                    ("password", "22222222-2222-4222-8222-222222222222"),
                    ("sni", "jp.example.com"),
                    ("path", "/ws"),
                    ("host", "cdn.example.com"),
                ],
            ),
        ]
    }

    #[test]
    fn clash_yaml_parses_with_two_proxies_and_full_groups() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: None,
        };
        let yaml = ClashExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).expect("必须是合法 YAML");

        let proxies = parsed
            .get("proxies")
            .and_then(serde_yaml::Value::as_sequence)
            .expect("proxies 必须是列表");
        assert_eq!(proxies.len(), 2);

        let vless = &proxies[0];
        assert_eq!(vless.get("type").unwrap().as_str(), Some("vless"));
        assert_eq!(vless.get("tls").unwrap().as_bool(), Some(true));
        assert_eq!(
            vless
                .get("reality-opts")
                .and_then(|opts| opts.get("public-key"))
                .and_then(serde_yaml::Value::as_str),
            Some("public-key-abc")
        );
        assert_eq!(
            vless
                .get("client-fingerprint")
                .and_then(serde_yaml::Value::as_str),
            Some("chrome")
        );

        let trojan = &proxies[1];
        assert_eq!(trojan.get("type").unwrap().as_str(), Some("trojan"));
        assert_eq!(
            trojan.get("sni").and_then(serde_yaml::Value::as_str),
            Some("jp.example.com")
        );
        assert_eq!(
            trojan
                .get("ws-opts")
                .and_then(|opts| opts.get("path"))
                .and_then(serde_yaml::Value::as_str),
            Some("/ws")
        );
        assert_eq!(
            trojan
                .get("ws-opts")
                .and_then(|opts| opts.get("headers"))
                .and_then(|headers| headers.get("Host"))
                .and_then(serde_yaml::Value::as_str),
            Some("cdn.example.com")
        );

        let groups = parsed
            .get("proxy-groups")
            .and_then(serde_yaml::Value::as_sequence)
            .expect("proxy-groups 必须是列表");
        let group_names: Vec<&str> = groups
            .iter()
            .filter_map(|group| group.get("name"))
            .filter_map(serde_yaml::Value::as_str)
            .collect();
        for expected in ["PROXY", "AUTO", "香港", "日本"] {
            assert!(group_names.contains(&expected), "缺少分组 {expected}");
        }
        let auto = groups
            .iter()
            .find(|group| group.get("name").and_then(serde_yaml::Value::as_str) == Some("AUTO"))
            .unwrap();
        assert_eq!(
            auto.get("type").and_then(serde_yaml::Value::as_str),
            Some("url-test")
        );
        assert_eq!(
            auto.get("interval").and_then(serde_yaml::Value::as_i64),
            Some(300)
        );
        assert_eq!(
            auto.get("tolerance").and_then(serde_yaml::Value::as_i64),
            Some(50)
        );

        let rules = parsed
            .get("rules")
            .and_then(serde_yaml::Value::as_sequence)
            .expect("rules 必须是列表");
        let rules: Vec<&str> = rules.iter().filter_map(serde_yaml::Value::as_str).collect();
        assert_eq!(rules, vec!["GEOIP,CN,DIRECT", "MATCH,PROXY"]);
    }

    #[test]
    fn clash_yaml_without_nodes_stays_valid() {
        let nodes: Vec<SubNode> = Vec::new();
        let rules = default_rules();
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: None,
        };
        let yaml = ClashExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();

        assert!(parsed
            .get("proxies")
            .and_then(serde_yaml::Value::as_sequence)
            .unwrap()
            .is_empty());
        assert!(parsed.get("rules").is_some());
    }

    #[test]
    fn clash_rules_come_from_context_and_fall_back_to_builtin() {
        let nodes = fixtures();
        let custom = vec![
            "DOMAIN-SUFFIX,example.com,DIRECT".to_string(),
            "MATCH,DIRECT".to_string(),
        ];
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &custom,
            groups: None,
        };
        let yaml = ClashExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
        let rules: Vec<&str> = parsed
            .get("rules")
            .and_then(serde_yaml::Value::as_sequence)
            .expect("rules 必须是列表")
            .iter()
            .filter_map(serde_yaml::Value::as_str)
            .collect();
        assert_eq!(
            rules,
            vec!["DOMAIN-SUFFIX,example.com,DIRECT", "MATCH,DIRECT"]
        );

        // 上下文没给规则时回落到内置两条，YAML 不会出现空的 rules 段。
        let empty: Vec<String> = Vec::new();
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &empty,
            groups: None,
        };
        let yaml = ClashExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
        let rules: Vec<&str> = parsed
            .get("rules")
            .and_then(serde_yaml::Value::as_sequence)
            .unwrap()
            .iter()
            .filter_map(serde_yaml::Value::as_str)
            .collect();
        assert_eq!(rules, vec!["GEOIP,CN,DIRECT", "MATCH,PROXY"]);
    }

    #[test]
    fn mihomo_yaml_has_complete_structure_and_two_group_types() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = MihomoExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&body).expect("必须是合法 YAML");

        // 顶层小节顺序（人眼与客户端都按这个顺序读）。
        let positions: Vec<usize> = ["mixed-port:", "dns:", "proxies:", "proxy-groups:", "rules:"]
            .iter()
            .map(|key| {
                body.find(key)
                    .unwrap_or_else(|| panic!("缺少顶层小节 {key}：{body}"))
            })
            .collect();
        assert!(
            positions.windows(2).all(|pair| pair[0] < pair[1]),
            "顶层小节顺序不对：{positions:?}"
        );

        assert_eq!(parsed["mixed-port"].as_i64(), Some(7890));
        assert_eq!(parsed["allow-lan"].as_bool(), Some(false));
        assert_eq!(parsed["mode"].as_str(), Some("rule"));
        assert_eq!(parsed["log-level"].as_str(), Some("info"));
        assert_eq!(parsed["ipv6"].as_bool(), Some(true));

        let dns = &parsed["dns"];
        assert_eq!(dns["enable"].as_bool(), Some(true));
        assert_eq!(dns["enhanced-mode"].as_str(), Some("fake-ip"));
        assert_eq!(dns["fake-ip-range"].as_str(), Some("198.18.0.1/16"));
        let nameservers: Vec<&str> = dns["nameserver"]
            .as_sequence()
            .expect("nameserver 必须是列表")
            .iter()
            .filter_map(serde_yaml::Value::as_str)
            .collect();
        assert_eq!(
            nameservers,
            vec!["https://223.5.5.5/dns-query", "https://1.1.1.1/dns-query"]
        );

        assert_eq!(parsed["proxies"].as_sequence().unwrap().len(), 2);

        let groups = parsed["proxy-groups"]
            .as_sequence()
            .expect("proxy-groups 必须是列表");
        assert_eq!(groups.len(), 2, "只应有两个固定分组：{groups:?}");

        let select = &groups[0];
        assert_eq!(select["name"].as_str(), Some("节点选择"));
        assert_eq!(select["type"].as_str(), Some("select"));
        assert_eq!(
            yaml_strings(&select["proxies"]),
            vec!["自动选择", "香港-REALITY", "日本-WS-TLS"]
        );

        let auto = &groups[1];
        assert_eq!(auto["name"].as_str(), Some("自动选择"));
        assert_eq!(auto["type"].as_str(), Some("url-test"));
        assert_eq!(
            auto["url"].as_str(),
            Some("http://www.gstatic.com/generate_204")
        );
        assert_eq!(auto["interval"].as_i64(), Some(300));
        assert_eq!(
            yaml_strings(&auto["proxies"]),
            vec!["香港-REALITY", "日本-WS-TLS"]
        );

        assert_eq!(
            yaml_strings(&parsed["rules"]),
            vec!["GEOIP,CN,DIRECT", "MATCH,节点选择"]
        );

        assert_eq!(MihomoExporter.id(), "mihomo");
        assert_eq!(MihomoExporter.content_type(), "text/yaml; charset=utf-8");
    }

    #[test]
    fn mihomo_single_node_keeps_both_groups_and_switches_to_the_select_group() {
        let nodes = vec![fixtures().remove(0)];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = MihomoExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&body).expect("必须是合法 YAML");

        assert_eq!(parsed["proxies"].as_sequence().unwrap().len(), 1);
        let groups = parsed["proxy-groups"].as_sequence().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(
            yaml_strings(&groups[0]["proxies"]),
            vec!["自动选择", "香港-REALITY"]
        );
        assert_eq!(yaml_strings(&groups[1]["proxies"]), vec!["香港-REALITY"]);
        assert_eq!(
            yaml_strings(&parsed["rules"]),
            vec!["GEOIP,CN,DIRECT", "MATCH,节点选择"]
        );
    }

    #[test]
    fn mihomo_multiple_nodes_preserve_order_in_every_group() {
        let mut nodes = fixtures();
        nodes.push(node(
            "美国-VMess",
            "vmess",
            "ws",
            "tls",
            443,
            &[
                ("uuid", "33333333-3333-4333-8333-333333333333"),
                ("alter_id", "0"),
                ("sni", "us.example.com"),
                ("path", "/vm"),
                ("host", "us.example.com"),
            ],
        ));
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = MihomoExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&body).expect("必须是合法 YAML");

        let expected = vec!["香港-REALITY", "日本-WS-TLS", "美国-VMess"];
        assert_eq!(parsed["proxies"].as_sequence().unwrap().len(), 3);
        let groups = parsed["proxy-groups"].as_sequence().unwrap();
        assert_eq!(
            yaml_strings(&groups[0]["proxies"]),
            vec!["自动选择", "香港-REALITY", "日本-WS-TLS", "美国-VMess"]
        );
        assert_eq!(yaml_strings(&groups[1]["proxies"]), expected);
    }

    /// 无节点也必须是「能导入」的完整配置，而不是空文件或缺字段的骨架。
    #[test]
    fn mihomo_without_nodes_is_still_an_importable_config() {
        let nodes: Vec<SubNode> = Vec::new();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = MihomoExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value =
            serde_yaml::from_str(&body).expect("空节点也必须是合法 YAML");

        assert_eq!(parsed["proxies"].as_sequence().unwrap().len(), 0);

        let groups = parsed["proxy-groups"].as_sequence().unwrap();
        assert_eq!(groups.len(), 2, "空节点时两个组仍必须存在");
        for group in groups {
            let proxies = group["proxies"]
                .as_sequence()
                .unwrap_or_else(|| panic!("组的 proxies 必须是列表（不能是 null）：{group:?}"));
            assert!(proxies.is_empty(), "空节点时组应为空：{group:?}");
        }
        // 组仍然存在，所以 MATCH 指向它依然合法；顺序与有节点时一致。
        assert_eq!(
            yaml_strings(&parsed["rules"]),
            vec!["GEOIP,CN,DIRECT", "MATCH,节点选择"]
        );
    }

    /// 防止 mihomo 与 clash 各写一份节点表达后逐渐漂移：proxies 必须逐字段一致。
    #[test]
    fn mihomo_proxies_match_clash_field_by_field() {
        let mut nodes = fixtures();
        nodes.push(node(
            "美国-VMess",
            "vmess",
            "ws",
            "tls",
            443,
            &[
                ("uuid", "33333333-3333-4333-8333-333333333333"),
                ("alter_id", "0"),
                ("sni", "us.example.com"),
                ("path", "/vm"),
                ("host", "us.example.com"),
            ],
        ));
        nodes.push(node(
            "其他-ss",
            "ss",
            "tcp",
            "none",
            8388,
            &[("method", "aes-256-gcm"), ("password", "secret")],
        ));
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);

        let clash: serde_yaml::Value =
            serde_yaml::from_str(&ClashExporter.render(&ctx).unwrap()).unwrap();
        let mihomo: serde_yaml::Value =
            serde_yaml::from_str(&MihomoExporter.render(&ctx).unwrap()).unwrap();

        assert_eq!(
            mihomo["proxies"], clash["proxies"],
            "mihomo 的 proxies 段必须与 clash 逐字段一致"
        );
        // 节点名（含去重后的名字）也必须来自同一处，组里引用的就是 proxies 里的名字。
        assert_eq!(mihomo["proxies"][0]["name"].as_str(), Some("香港-REALITY"));
    }

    /// 节点名里的 `:`、`#`、空格、引号、反斜杠、逗号都不能破坏 YAML。
    #[test]
    fn mihomo_escapes_yaml_special_characters_in_node_names() {
        let names = [
            "香港: 01 # 主力",
            "美国 \"Quoted\" 节点",
            "日本 \\ 反斜杠",
            "逗号, 方括号] 冒号: 井号#",
            "带\"引号\"和,逗号的: #名字",
        ];
        let nodes: Vec<SubNode> = names
            .iter()
            .enumerate()
            .map(|(index, name)| {
                node(
                    name,
                    "vless",
                    "tcp",
                    "tls",
                    443 + index as u16,
                    &[
                        ("uuid", "11111111-1111-4111-8111-111111111111"),
                        ("sni", "example.com"),
                    ],
                )
            })
            .collect();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = MihomoExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&body)
            .unwrap_or_else(|error| panic!("特殊字符节点名破坏了 YAML：{error}\n{body}"));

        let parsed_proxy_names: Vec<&str> = parsed["proxies"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|proxy| proxy["name"].as_str())
            .collect();
        assert_eq!(parsed_proxy_names, names);

        let groups = parsed["proxy-groups"].as_sequence().unwrap();
        let expected_auto: Vec<&str> = std::iter::once("自动选择")
            .chain(names.iter().copied())
            .collect();
        assert_eq!(yaml_strings(&groups[0]["proxies"]), expected_auto);
        assert_eq!(yaml_strings(&groups[1]["proxies"]), names);

        // 双引号名字在原始文本里必须转义，而不是裸写。
        assert!(body.contains("\\\"Quoted\\\""), "{body}");
    }

    fn yaml_strings(value: &serde_yaml::Value) -> Vec<&str> {
        value
            .as_sequence()
            .unwrap_or_else(|| panic!("期望 YAML 列表：{value:?}"))
            .iter()
            .filter_map(serde_yaml::Value::as_str)
            .collect()
    }

    #[test]
    fn uri_export_has_one_line_per_node_with_right_scheme() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: None,
        };
        let body = UriExporter.render(&ctx).unwrap();
        let lines: Vec<&str> = body.lines().filter(|line| !line.is_empty()).collect();

        assert_eq!(lines.len(), 2);
        assert!(
            lines[0].starts_with("vless://11111111-1111-4111-8111-111111111111@203.0.113.10:443?")
        );
        assert!(lines[0].contains("security=reality"));
        assert!(lines[0].contains("pbk=public-key-abc"));
        assert!(lines[0].contains("flow=xtls-rprx-vision"));
        // 名称做了 URL 编码，中文不会以裸字符出现在 URI 里。
        assert!(lines[0].ends_with("#%E9%A6%99%E6%B8%AF-REALITY"));

        assert!(lines[1]
            .starts_with("trojan://22222222-2222-4222-8222-222222222222@203.0.113.10:8443?"));
        assert!(lines[1].contains("type=ws"));
        assert!(lines[1].contains("path=%2Fws"));
        assert!(lines[1].contains("host=cdn.example.com"));
    }

    #[test]
    fn vmess_and_ss_uris_are_well_formed() {
        let vmess = node(
            "美国-01",
            "vmess",
            "ws",
            "tls",
            443,
            &[
                ("uuid", "33333333-3333-4333-8333-333333333333"),
                ("alter_id", "0"),
                ("path", "/vm"),
                ("sni", "us.example.com"),
                ("allow_insecure", "true"),
            ],
        );
        let ss = node(
            "其他-ss",
            "ss",
            "tcp",
            "none",
            8388,
            &[("method", "aes-256-gcm"), ("password", "secret")],
        );
        let nodes = [vmess, ss];
        let rules = default_rules();
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: None,
        };
        let body = UriExporter.render(&ctx).unwrap();
        let lines: Vec<&str> = body.lines().collect();

        let vmess_payload = lines[0].strip_prefix("vmess://").unwrap();
        let decoded = STANDARD.decode(vmess_payload).unwrap();
        let payload: Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(payload["v"], "2");
        assert_eq!(payload["add"], "203.0.113.10");
        assert_eq!(payload["port"], "443");
        assert_eq!(payload["net"], "ws");
        assert_eq!(payload["tls"], "tls");
        assert_eq!(
            payload["allowInsecure"], true,
            "VMess URI 不能漏掉片段里的 allowInsecure（W1-A-01）"
        );

        let ss_payload = lines[1].strip_prefix("ss://").unwrap();
        let (userinfo, rest) = ss_payload.split_once('@').unwrap();
        let decoded = URL_SAFE_NO_PAD.decode(userinfo).unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), "aes-256-gcm:secret");
        assert_eq!(rest, "203.0.113.10:8388#%E5%85%B6%E4%BB%96-ss");
    }

    // -----------------------------------------------------------------
    // Shadowsocks：订阅里每一处密码都必须是客户端可用的形态
    // -----------------------------------------------------------------

    const SS_SECRET: &str = "0123456789abcdef0123456789abcdef";

    fn ss_server_key(bytes: usize) -> String {
        STANDARD.encode(vec![7u8; bytes])
    }

    /// 从真实节点片段走一遍 `SubNode::from_node`，凭据派生和渲染都覆盖到。
    fn ss_sub_node(id: &str, method: &str, server_key: &str) -> SubNode {
        let raw = fragment_node(
            id,
            "香港-SS",
            "shadowsocks",
            "tcp",
            "none",
            8388,
            json!({
                "settings": {"method": method, "password": server_key, "network": "tcp,udp"},
                "stream": {"network": "tcp", "security": "none"}
            }),
        );
        SubNode::from_node(&raw, "203.0.113.10", "user-1", SS_SECRET)
            .expect("合法的 SS 节点应能进订阅")
    }

    fn expected_ss_password(method: &str, server_key: &str, node_id: &str) -> String {
        if let Some(key_len) = xray::ss2022_key_len(method) {
            let user_key = credentials::ss2022_user_key_len(SS_SECRET, "user-1", node_id, key_len);
            format!("{server_key}:{user_key}")
        } else {
            credentials::sub_uuid(SS_SECRET, "user-1", node_id)
        }
    }

    /// 每个导出器都要同时断言 SS2022 与旧 AEAD 两种密码形态。
    ///
    /// 这是本模块最容易漏的地方：clash/uri/INI/sing-box 各写一遍密码字段，
    /// 任何一处直接读 `params["password"]` 都会漏掉 `ServerPassword:` 前缀。
    #[test]
    fn every_exporter_emits_a_client_usable_ss_password() {
        let cases = [
            ("2022-blake3-aes-256-gcm", ss_server_key(32)),
            ("2022-blake3-aes-128-gcm", ss_server_key(16)),
            ("aes-256-gcm", "legacy-server-key".to_string()),
        ];

        for (method, server_key) in cases {
            let node_id = format!("ss-{}", method.replace(['.', ':'], "-"));
            let node = ss_sub_node(&node_id, method, &server_key);
            let expected = expected_ss_password(method, &server_key, &node_id);
            assert_eq!(
                node.ss_client_password(),
                expected,
                "{method}: SubNode 访问器必须给出客户端密码"
            );
            let nodes = [node];
            let rules = default_rules();
            let ctx = sub_context(&nodes, &rules);

            // Clash / mihomo / Stash（同一份 proxies 生成器）。
            for id in ["clash", "mihomo", "stash"] {
                let body = find_exporter(id).unwrap().render(&ctx).unwrap();
                let yaml: serde_yaml::Value = serde_yaml::from_str(&body).unwrap();
                let proxy = &yaml["proxies"][0];
                assert_eq!(proxy["type"].as_str(), Some("ss"), "{id}");
                assert_eq!(proxy["cipher"].as_str(), Some(method), "{id}");
                assert_eq!(
                    proxy["password"].as_str(),
                    Some(expected.as_str()),
                    "{id} 的 password 不是客户端可用的形态：{body}"
                );
            }

            // URI 列表：`ss://base64(method:password)@host:port`。
            let uri_body = find_exporter("uri").unwrap().render(&ctx).unwrap();
            let uri_line = uri_body.trim();
            let (userinfo, _rest) = uri_line
                .strip_prefix("ss://")
                .unwrap()
                .split_once('@')
                .unwrap();
            let decoded = URL_SAFE_NO_PAD.decode(userinfo).unwrap();
            assert_eq!(
                String::from_utf8(decoded).unwrap(),
                format!("{method}:{expected}"),
                "uri 的 userinfo 必须编码完整的客户端密码"
            );

            // Shadowrocket / v2ray 是整份 base64 的 URI 列表。
            for id in ["shadowrocket", "v2ray"] {
                let body = find_exporter(id).unwrap().render(&ctx).unwrap();
                let decoded = STANDARD.decode(body.trim()).unwrap();
                let text = String::from_utf8(decoded).unwrap();
                assert_eq!(text.trim(), uri_line, "{id} 必须复用同一条 ss:// URI");
            }

            // Surge / Egern / Surfboard / Loon / surge-full 的 INI 节点行。
            for id in ["surge", "egern", "surfboard", "loon", "surge-full"] {
                let body = find_exporter(id).unwrap().render(&ctx).unwrap();
                assert!(
                    body.contains(&format!("encrypt-method={method}")),
                    "{id} 缺少 encrypt-method：{body}"
                );
                assert!(
                    body.contains(&format!("password={expected}")),
                    "{id} 的 password 不是客户端可用的形态：{body}"
                );
            }

            // Quantumult X 的 `[server_local]` 行。
            let qx = find_exporter("qx").unwrap().render(&ctx).unwrap();
            assert!(qx.contains(&format!("method={method}")), "{qx}");
            assert!(
                qx.contains(&format!("password={expected}")),
                "qx 的 password 不是客户端可用的形态：{qx}"
            );

            // sing-box 的 outbound（片段与完整配置共用同一份节点表达）。
            for id in ["singbox", "singbox-full"] {
                let singbox = find_exporter(id).unwrap().render(&ctx).unwrap();
                let parsed: Value = serde_json::from_str(&singbox).unwrap();
                let outbound = parsed["outbounds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|outbound| outbound["type"] == "shadowsocks")
                    .unwrap_or_else(|| panic!("{id} 缺少 ss 出站：{singbox}"));
                assert_eq!(outbound["method"], method, "{id}");
                assert_eq!(
                    outbound["password"], expected,
                    "{id} 的 password 不是客户端可用的形态"
                );
            }
        }
    }

    #[test]
    fn ss_2022_password_is_never_the_bare_user_key() {
        let method = "2022-blake3-aes-256-gcm";
        let server_key = ss_server_key(32);
        let node = ss_sub_node("ss-2022-only", method, &server_key);
        let user_key = credentials::ss2022_user_key(SS_SECRET, "user-1", "ss-2022-only");

        assert_eq!(node.param("password"), Some(user_key.as_str()));
        assert_eq!(
            node.ss_client_password(),
            format!("{server_key}:{user_key}"),
            "2022 客户端密码必须是 server:user"
        );
    }

    /// AES-128 的每用户密钥必须是 16 字节，且订阅与下发配置逐字节一致。
    #[test]
    fn ss_2022_aes_128_user_key_is_16_bytes_and_matches_the_config() {
        let method = "2022-blake3-aes-128-gcm";
        let server_key = ss_server_key(16);
        let node = ss_sub_node("ss-2022-128", method, &server_key);
        let expected = credentials::ss2022_user_key_len(SS_SECRET, "user-1", "ss-2022-128", 16);

        assert_eq!(STANDARD.decode(&expected).unwrap().len(), 16);
        assert_eq!(node.param("password"), Some(expected.as_str()));
        assert_eq!(
            node.ss_client_password(),
            format!("{server_key}:{expected}"),
            "客户端密码必须是 server:user，且 user 是 16 字节"
        );
    }

    /// Xray 不支持 SS2022 chacha 的多用户形态，订阅不能发这种节点。
    #[test]
    fn ss_2022_chacha_is_skipped_in_subscriptions() {
        let raw = fragment_node(
            "ss-chacha",
            "香港-SS",
            "shadowsocks",
            "tcp",
            "none",
            8388,
            json!({
                "settings": {
                    "method": "2022-blake3-chacha20-poly1305",
                    "password": ss_server_key(32),
                    "network": "tcp"
                }
            }),
        );
        assert!(
            SubNode::from_node(&raw, "203.0.113.10", "user-1", SS_SECRET).is_none(),
            "chacha 的每用户密钥无法在 Xray 上成立，订阅必须跳过"
        );
    }

    /// 库里存着 URL-safe / 缺 padding 的 SS2022 服务端密钥时，订阅必须同样
    /// 输出标准 base64，否则客户端拿到的 `server:user` 和服务器不一致。
    #[test]
    fn ss_2022_server_key_is_canonicalized_in_the_subscription() {
        let url_safe = URL_SAFE_NO_PAD.encode([7u8; 32]);
        assert!(!url_safe.contains('='));
        let node = ss_sub_node("ss-canonical", "2022-blake3-aes-256-gcm", &url_safe);
        let canonical = ss_server_key(32);
        let user_key = credentials::ss2022_user_key_len(SS_SECRET, "user-1", "ss-canonical", 32);

        assert_eq!(node.param("server_password"), Some(canonical.as_str()));
        assert_eq!(
            node.ss_client_password(),
            format!("{canonical}:{user_key}"),
            "客户端密码里的服务端密钥必须是规范形态"
        );
    }

    #[test]
    fn legacy_ss_password_ignores_the_server_key() {
        let node = ss_sub_node("ss-legacy", "aes-256-gcm", "legacy-server-key");

        assert_eq!(
            node.ss_client_password(),
            credentials::sub_uuid(SS_SECRET, "user-1", "ss-legacy"),
            "旧 AEAD 的用户密码就是客户端密码"
        );
        assert_ne!(node.ss_client_password(), "legacy-server-key");
    }

    #[test]
    fn from_node_skips_shadowsocks_without_a_usable_key() {
        let cases = [
            // 历史 bug 的形态：2022 + 空密钥
            json!({"settings": {"method": "2022-blake3-aes-256-gcm", "password": ""}}),
            // 密钥长度与方法不匹配
            json!({"settings": {"method": "2022-blake3-aes-256-gcm", "password": "AAAA"}}),
            // 旧 AEAD 密码过短
            json!({"settings": {"method": "aes-256-gcm", "password": "short"}}),
            // 方法不在白名单
            json!({"settings": {"method": "aes-256-cfb", "password": "legacy-password"}}),
            // 完全缺 settings：默认 2022 + 空密钥
            json!({}),
        ];

        for (index, config) in cases.into_iter().enumerate() {
            let raw = fragment_node(
                &format!("ss-broken-{index}"),
                "香港-SS",
                "shadowsocks",
                "tcp",
                "none",
                8388,
                config.clone(),
            );
            assert!(
                SubNode::from_node(&raw, "203.0.113.10", "user-1", SS_SECRET).is_none(),
                "不合格的 SS 节点必须被跳过：{config}"
            );
        }
    }

    #[test]
    fn from_node_parses_reality_fragment_and_injects_derived_uuid() {
        let node = fragment_node(
            "node-1",
            "香港 01",
            "vless",
            "tcp",
            "reality",
            443,
            json!({
                "settings": {"clients": [{"id": "ignored", "flow": "xtls-rprx-vision"}], "decryption": "none"},
                "stream": {
                    "network": "tcp",
                    "security": "reality",
                    "realitySettings": {
                        "dest": "www.example.com:443",
                        "serverNames": ["www.example.com"],
                        "publicKey": "public-key-xyz",
                        "privateKey": "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo",
                        "shortIds": ["deadbeef"]
                    }
                }
            }),
        );

        let sub = SubNode::from_node(&node, "1.2.3.4", "user-1", "secret").unwrap();
        let expected = credentials::sub_uuid("secret", "user-1", "node-1");

        assert_eq!(sub.name, "香港 01");
        assert_eq!(sub.protocol, "vless");
        assert_eq!(sub.transport, "tcp");
        assert_eq!(sub.security, "reality");
        assert_eq!(sub.param("uuid"), Some(expected.as_str()));
        assert_eq!(sub.param("flow"), Some("xtls-rprx-vision"));
        assert_eq!(sub.param("sni"), Some("www.example.com"));
        assert_eq!(sub.param("public_key"), Some("public-key-xyz"));
        assert_eq!(sub.param("short_id"), Some("deadbeef"));
    }

    #[test]
    fn from_node_with_version_rotates_uuid_and_ss2022_password_together() {
        let vless = fragment_node(
            "version-node",
            "香港 01",
            "vless",
            "tcp",
            "none",
            443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        );
        let legacy = SubNode::from_node(&vless, "1.2.3.4", "user-1", "secret").unwrap();
        let v0 = SubNode::from_node_with_version(&vless, "1.2.3.4", "user-1", "secret", 0).unwrap();
        assert_eq!(
            v0.param("uuid"),
            Some(credentials::sub_uuid("secret", "user-1", "version-node").as_str())
        );
        let v1 = SubNode::from_node_with_version(&vless, "1.2.3.4", "user-1", "secret", 1).unwrap();
        assert_ne!(
            v1.param("uuid"),
            legacy.param("uuid"),
            "重置后订阅里的 UUID 必须换新"
        );
        assert_eq!(
            v1.param("uuid"),
            Some(credentials::sub_uuid_versioned("secret", "user-1", "version-node", 1).as_str())
        );

        let method = "2022-blake3-aes-256-gcm";
        let server_key = ss_server_key(32);
        let ss = fragment_node(
            "version-ss",
            "香港 SS",
            "shadowsocks",
            "tcp",
            "none",
            8388,
            json!({"settings": {"method": method, "password": server_key, "network": "tcp"}}),
        );
        let old_ss = SubNode::from_node(&ss, "1.2.3.4", "user-1", SS_SECRET).unwrap();
        let new_ss =
            SubNode::from_node_with_version(&ss, "1.2.3.4", "user-1", SS_SECRET, 1).unwrap();
        assert_ne!(
            new_ss.param("password"),
            old_ss.param("password"),
            "SS2022 密码也必须随凭据世代轮换"
        );
        assert_eq!(
            new_ss.param("password"),
            Some(
                credentials::ss2022_user_key_len_versioned(
                    SS_SECRET,
                    "user-1",
                    "version-ss",
                    32,
                    1
                )
                .as_str()
            )
        );
    }

    #[test]
    fn from_node_derives_reality_public_key_from_private_key() {
        // RFC 7748 §6.1 的私钥；Xray 实际输出的是 URL-safe 无填充，这里两种都覆盖。
        let private_hex = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
        let private_bytes = hex::decode(private_hex).unwrap();
        let private_key = URL_SAFE_NO_PAD.encode(private_bytes);
        let node = fragment_node(
            "node-rfc",
            "香港 REALITY",
            "vless",
            "tcp",
            "reality",
            443,
            json!({
                "settings": {"clients": [], "decryption": "none"},
                "stream": {
                    "network": "tcp",
                    "security": "reality",
                    "realitySettings": {
                        "dest": "www.example.com:443",
                        "serverNames": ["www.example.com"],
                        "privateKey": private_key,
                        "shortIds": ["abcd1234"]
                    }
                }
            }),
        );

        let sub = SubNode::from_node(&node, "1.2.3.4", "user-1", "secret").unwrap();
        // 必须与 `xray x25519` 同格式：URL-safe 无填充
        let encoded = sub
            .param("public_key")
            .expect("应从 privateKey 反推出 publicKey");
        assert!(
            !encoded.contains(['+', '/', '=']),
            "订阅里的 publicKey 用了标准 base64：{encoded}"
        );
        let public = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(encoded)
            .unwrap();

        assert_eq!(
            hex::encode(public),
            "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"
        );
    }

    /// 表单骨架的 `clients` 是空数组：REALITY 节点的 flow 仍必须按服务端的
    /// 默认规则落成 `xtls-rprx-vision`，不能因为找不到第一条 client 就漏掉。
    #[test]
    fn from_node_defaults_reality_flow_when_clients_is_empty() {
        let private_hex = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
        let private_key = URL_SAFE_NO_PAD.encode(hex::decode(private_hex).unwrap());
        let node = fragment_node(
            "node-empty-clients",
            "香港 REALITY",
            "vless",
            "tcp",
            "reality",
            443,
            json!({
                "settings": {"clients": [], "decryption": "none"},
                "streamSettings": {
                    "network": "tcp",
                    "security": "reality",
                    "realitySettings": {
                        "dest": "www.example.com:443",
                        "serverNames": ["www.example.com"],
                        "privateKey": private_key,
                        "shortIds": ["abcd1234"],
                        "fingerprint": "chrome"
                    }
                }
            }),
        );

        let sub = SubNode::from_node(&node, "1.2.3.4", "user-1", "secret").unwrap();
        assert_eq!(sub.param("flow"), Some("xtls-rprx-vision"));
        // 其它 REALITY 客户端参数同样来自片段：sni / pbk / sid / fp。
        assert_eq!(sub.param("sni"), Some("www.example.com"));
        assert_eq!(sub.param("fingerprint"), Some("chrome"));
        assert_eq!(sub.param("short_id"), Some("abcd1234"));
        assert!(sub.param("public_key").is_some());
    }

    /// 片段里第一条 client 显式写了 flow 时优先沿用（与 `xray::inject_clients` 一致）。
    #[test]
    fn from_node_prefers_fragment_flow_over_reality_default() {
        let node = fragment_node(
            "node-custom-flow",
            "香港 REALITY",
            "vless",
            "tcp",
            "reality",
            443,
            json!({
                "settings": {
                    "clients": [{"id": "ignored", "flow": "xtls-rprx-vision-udp443"}],
                    "decryption": "none"
                },
                "stream": {
                    "network": "tcp",
                    "security": "reality",
                    "realitySettings": {
                        "dest": "www.example.com:443",
                        "serverNames": ["www.example.com"],
                        "publicKey": "public-key-xyz",
                        "privateKey": "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo",
                        "shortIds": ["abcd1234"]
                    }
                }
            }),
        );

        let sub = SubNode::from_node(&node, "1.2.3.4", "user-1", "secret").unwrap();
        assert_eq!(sub.param("flow"), Some("xtls-rprx-vision-udp443"));
    }

    /// 八种客户端格式都必须写出 REALITY 的 flow；URI 家族还要带齐 sni/fp/pbk/sid。
    #[test]
    fn reality_flow_is_rendered_in_every_client_format() {
        let private_hex = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
        let private_key = URL_SAFE_NO_PAD.encode(hex::decode(private_hex).unwrap());
        let raw = fragment_node(
            "node-flow-formats",
            "香港 REALITY",
            "vless",
            "tcp",
            "reality",
            443,
            json!({
                "settings": {"clients": [], "decryption": "none"},
                "stream": {
                    "network": "tcp",
                    "security": "reality",
                    "realitySettings": {
                        "dest": "www.example.com:443",
                        "serverNames": ["www.example.com"],
                        "privateKey": private_key,
                        "shortIds": ["abcd1234"],
                        "fingerprint": "chrome"
                    }
                }
            }),
        );
        let sub = SubNode::from_node(&raw, "203.0.113.10", "user-1", "secret").unwrap();
        let nodes = vec![sub];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);

        for id in [
            "uri",
            "v2ray",
            "shadowrocket",
            "clash",
            "mihomo",
            "stash",
            "singbox",
            "surge",
        ] {
            let exporter = find_exporter(id).unwrap_or_else(|| panic!("缺少格式 {id}"));
            let body = exporter
                .render(&ctx)
                .unwrap_or_else(|error| panic!("{id} 渲染失败：{error}"));
            let body = if matches!(id, "v2ray" | "shadowrocket") {
                String::from_utf8(STANDARD.decode(body.trim()).unwrap()).unwrap()
            } else {
                body
            };
            assert!(
                body.contains("xtls-rprx-vision"),
                "{id} 必须输出 REALITY 默认 flow：{body}"
            );
            match id {
                "uri" => {
                    assert!(body.contains("flow=xtls-rprx-vision"), "{body}");
                    assert!(body.contains("sni=www.example.com"), "{body}");
                    assert!(body.contains("fp=chrome"), "{body}");
                    assert!(body.contains("pbk="), "{body}");
                    assert!(body.contains("sid=abcd1234"), "{body}");
                }
                "clash" | "mihomo" | "stash" => {
                    let parsed: serde_yaml::Value = serde_yaml::from_str(&body).unwrap();
                    let proxy = &parsed["proxies"][0];
                    assert_eq!(
                        proxy["flow"].as_str(),
                        Some("xtls-rprx-vision"),
                        "{id} 的 flow 字段不对：{body}"
                    );
                    assert_eq!(proxy["servername"].as_str(), Some("www.example.com"));
                    assert_eq!(proxy["client-fingerprint"].as_str(), Some("chrome"));
                }
                "singbox" => {
                    let parsed: Value = serde_json::from_str(&body).unwrap();
                    let vless = parsed["outbounds"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|outbound| outbound["type"] == "vless")
                        .unwrap();
                    assert_eq!(vless["flow"], "xtls-rprx-vision");
                    assert_eq!(
                        vless["tls"]["reality"]["public_key"].as_str().map(str::len),
                        Some(43)
                    );
                    assert_eq!(vless["tls"]["reality"]["short_id"], "abcd1234");
                    assert_eq!(vless["tls"]["utls"]["fingerprint"], "chrome");
                }
                "surge" => {
                    assert!(body.contains("flow=xtls-rprx-vision"), "{body}");
                    assert!(body.contains("sni=www.example.com"), "{body}");
                    assert!(body.contains("reality-public-key="), "{body}");
                    assert!(body.contains("reality-short-id=abcd1234"), "{body}");
                }
                _ => {}
            }
        }
    }

    #[test]
    fn from_node_parses_trojan_ws_tls_fragment() {
        let node = fragment_node(
            "node-2",
            "日本 02",
            "trojan",
            "ws",
            "tls",
            8443,
            json!({
                "settings": {"clients": []},
                "stream": {
                    "network": "ws",
                    "security": "tls",
                    "tlsSettings": {"serverName": "jp.example.com", "allowInsecure": true},
                    "wsSettings": {"path": "/ws", "headers": {"Host": "cdn.example.com"}}
                }
            }),
        );

        let sub = SubNode::from_node(&node, "5.6.7.8", "user-1", "secret").unwrap();

        assert_eq!(sub.transport, "ws");
        assert_eq!(sub.security, "tls");
        assert_eq!(sub.param("password").map(str::len), Some(36));
        assert_eq!(sub.param("sni"), Some("jp.example.com"));
        assert_eq!(sub.param("path"), Some("/ws"));
        assert_eq!(sub.param("host"), Some("cdn.example.com"));
        assert_eq!(sub.param("allow_insecure"), Some("true"));
    }

    #[test]
    fn from_node_skips_reality_without_public_key_instead_of_panicking() {
        let node = fragment_node(
            "node-3",
            "坏节点",
            "vless",
            "tcp",
            "reality",
            443,
            json!({"stream": {"network": "tcp", "security": "reality", "realitySettings": {"serverNames": ["a.com"]}}}),
        );
        assert!(SubNode::from_node(&node, "1.2.3.4", "user-1", "secret").is_none());
    }

    #[test]
    fn from_node_skips_broken_json_and_unknown_protocol() {
        let mut node = fragment_node("node-4", "坏节点", "vless", "tcp", "none", 443, json!({}));
        node.config_json = "not-json".into();
        assert!(SubNode::from_node(&node, "1.2.3.4", "user-1", "secret").is_none());

        let node = fragment_node("node-5", "socks", "socks", "tcp", "none", 1080, json!({}));
        assert!(SubNode::from_node(&node, "1.2.3.4", "user-1", "secret").is_none());
    }

    #[test]
    fn from_node_skips_combinations_outside_the_supported_matrix() {
        for (protocol, transport, security) in [
            ("vless", "http", "none"),
            ("vless", "h2", "none"),
            ("vless", "quic", "tls"),
            ("vless", "kcp", "none"),
            ("shadowsocks", "ws", "none"),
            ("trojan", "tcp", "reality"),
            ("trojan", "ws", "none"),
        ] {
            let node = fragment_node(
                "unsupported",
                "不支持的节点",
                protocol,
                transport,
                security,
                443,
                json!({"stream": {"network": transport, "security": security}}),
            );
            assert!(
                SubNode::from_node(&node, "1.2.3.4", "user-1", "secret").is_none(),
                "{protocol}+{transport}+{security} 必须从订阅里跳过"
            );
        }

        // 新的 httpupgrade / xhttp 组合仍可导出，并带上路径和 Host。
        for (transport, key) in [
            ("httpupgrade", "httpupgradeSettings"),
            ("xhttp", "xhttpSettings"),
        ] {
            let config = json!({
                "stream": {
                    "network": transport,
                    "security": "tls",
                    "tlsSettings": {"serverName": "edge.example.com"},
                    key: {"path": "/edge", "host": "cdn.example.com"}
                }
            });
            let node = fragment_node("edge", "Edge 节点", "vless", transport, "tls", 443, config);
            let sub = SubNode::from_node(&node, "1.2.3.4", "user-1", "secret")
                .unwrap_or_else(|| panic!("{transport} 应当可以导出订阅"));
            assert_eq!(sub.param("path"), Some("/edge"));
            assert_eq!(sub.param("host"), Some("cdn.example.com"));
            let uri = render_vless(&sub);
            assert!(uri.contains("type="), "{uri}");
            assert!(uri.contains("path=%2Fedge"), "{uri}");
            assert!(uri.contains("host=cdn.example.com"), "{uri}");
        }
    }

    #[test]
    fn traffic_userinfo_omits_missing_total_and_expire() {
        let info = TrafficInfo {
            upload: 1,
            download: 2,
            total: None,
            expire: None,
        };
        assert_eq!(info.userinfo_header(), "upload=1; download=2");

        let info = TrafficInfo {
            upload: 1,
            download: 2,
            total: Some(100),
            expire: Some(1_900_000_000),
        };
        assert_eq!(
            info.userinfo_header(),
            "upload=1; download=2; total=100; expire=1900000000"
        );
    }

    #[test]
    fn clamped_total_takes_the_smaller_of_package_and_account() {
        // 套餐合计 / 不限量 / 账户闸三者两两组合。
        assert_eq!(clamped_total(Some(50_000), None), Some(50_000));
        assert_eq!(clamped_total(Some(50_000), Some(30_000)), Some(30_000));
        assert_eq!(clamped_total(Some(50_000), Some(80_000)), Some(50_000));
        assert_eq!(clamped_total(None, Some(8_000)), Some(8_000));
        assert_eq!(clamped_total(None, None), None);
        // 脏数据（负数）不能写进响应头。
        assert_eq!(clamped_total(Some(-1), None), None);
    }

    #[test]
    fn selector_prefers_target_then_user_agent_then_clash() {
        assert_eq!(
            select_exporter(Some("uri"), Some("clash")).map(|e| e.id()),
            Some("uri")
        );
        assert_eq!(
            select_exporter(None, Some("Shadowrocket/2.2.0")).map(|e| e.id()),
            Some("shadowrocket")
        );
        assert_eq!(
            select_exporter(None, Some("clash-verge/1.5 mihomo")).map(|e| e.id()),
            Some("clash")
        );
        assert_eq!(select_exporter(None, None).map(|e| e.id()), Some("clash"));
        // 已注册的 egern 走 ?target=；未注册的 id 不再静默回落，交给调用方转 400。
        assert_eq!(
            select_exporter(Some("egern"), None).map(|e| e.id()),
            Some("egern")
        );
        assert!(select_exporter(Some("hiddify"), None).is_none());
    }

    #[test]
    fn selector_recognizes_every_registered_id_and_new_user_agents() {
        let ids = exporter_ids();
        for id in &ids {
            assert!(ids.contains(id), "注册表里缺少 {id}：{ids:?}");
            assert!(
                select_exporter(Some(id), None).is_some(),
                "?target={id} 没有解析到渲染器"
            );
        }
        for expected in [
            "clash",
            "mihomo",
            "stash",
            "surge",
            "egern",
            "loon",
            "qx",
            "surfboard",
            "singbox",
            "uri",
            "shadowrocket",
            "v2ray",
        ] {
            assert!(ids.contains(&expected), "注册表缺少格式 {expected}");
        }

        let ua_cases = [
            ("Shadowrocket/2.2.0", "shadowrocket"),
            ("v2rayNG/1.8.0", "v2ray"),
            // 当前 sing-box UA 默认拿完整配置；旧片段只在显式 ?target=singbox 时提供。
            ("sing-box/1.14.9", "singbox-full"),
            ("SFA/1.14.9 (sing-box 1.14.9)", "singbox-full"),
            ("Stash/2.2.0", "stash"),
            ("Surfboard/2.0", "surfboard"),
            ("Quantumult%20X/1.4", "qx"),
            ("Loon/3.1", "loon"),
            ("Egern/1.0", "egern"),
            ("Surge/5.0", "surge"),
            ("ClashForAndroid/2.5", "clash"),
        ];
        for (ua, expected) in ua_cases {
            assert_eq!(
                select_exporter(None, Some(ua)).map(|e| e.id()),
                Some(expected),
                "UA {ua} 选错了格式"
            );
        }
    }

    fn sub_context<'a>(nodes: &'a [SubNode], rules: &'a [String]) -> SubContext<'a> {
        SubContext {
            nodes,
            user_label: "alice",
            traffic: None,
            rules,
            groups: None,
        }
    }

    /// `[Proxy]` 段里的节点行（切到 `[Proxy Group]` 之前）。
    fn proxy_lines(body: &str) -> Vec<&str> {
        body.split("[Proxy Group]")
            .next()
            .unwrap_or_default()
            .lines()
            .filter(|line| line.contains(" = "))
            .collect()
    }

    #[test]
    fn stash_reuses_clash_yaml_with_header_and_url_test_auto() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = StashExporter.render(&ctx).unwrap();

        assert!(body.starts_with("# stash\n"));
        let parsed: serde_yaml::Value = serde_yaml::from_str(&body).expect("stash 必须是合法 YAML");
        let proxies = parsed
            .get("proxies")
            .and_then(serde_yaml::Value::as_sequence)
            .expect("proxies 必须是列表");
        assert_eq!(proxies.len(), 2);
        let groups = parsed
            .get("proxy-groups")
            .and_then(serde_yaml::Value::as_sequence)
            .expect("proxy-groups 必须是列表");
        let auto = groups
            .iter()
            .find(|group| group.get("name").and_then(serde_yaml::Value::as_str) == Some("AUTO"))
            .expect("缺少 AUTO 组");
        assert_eq!(
            auto.get("type").and_then(serde_yaml::Value::as_str),
            Some("url-test")
        );
        let rules = parsed
            .get("rules")
            .and_then(serde_yaml::Value::as_sequence)
            .expect("rules 必须是列表");
        assert_eq!(rules[0].as_str(), Some("GEOIP,CN,DIRECT"));
        assert_eq!(rules[1].as_str(), Some("MATCH,PROXY"));
        for node in &nodes {
            assert!(body.contains(&node.name), "缺少节点 {}", node.name);
        }
    }

    #[test]
    fn surge_ini_has_sections_reality_and_final() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Surge, &ctx, None);
        let body = &output.body;

        assert_eq!(output.skipped_nodes, 0);
        assert!(body.contains("[Proxy]"));
        assert!(body.contains("[Proxy Group]"));
        assert!(body.contains("[Rule]"));

        // [Proxy] 段恰好两条节点行。
        let proxy_section = body.split("[Proxy Group]").next().unwrap();
        let proxy_lines = proxy_section
            .lines()
            .filter(|line| line.contains(" = "))
            .count();
        assert_eq!(proxy_lines, 2, "{proxy_section}");

        assert!(body.contains("香港-REALITY = vless, "));
        assert!(body.contains("reality-public-key=public-key-abc"));
        assert!(body.contains("reality-short-id=abcd1234"));
        assert!(!body.contains("reality=true"), "{body}");
        assert!(body.contains("flow=xtls-rprx-vision"));
        assert!(
            !body.contains("tls=true"),
            "REALITY 由 public key 启用：{body}"
        );
        assert!(body.contains("日本-WS-TLS = trojan, "));
        assert!(body.contains("ws=true"));
        assert!(body.contains("ws-path=/ws"));
        assert!(body.contains("ws-headers=Host:cdn.example.com"));

        assert!(body.contains("PROXY = select, AUTO, 香港, 日本, DIRECT"));
        assert!(body.contains("AUTO = url-test, 香港-REALITY, 日本-WS-TLS"));
        assert!(body.contains("url=http://www.gstatic.com/generate_204"));
        assert!(body.contains("GEOIP,CN,DIRECT"));
        assert_eq!(body.lines().last(), Some("FINAL,PROXY"));
    }

    #[test]
    fn surge_maps_rules_and_skips_unknown_kinds() {
        let nodes = fixtures();
        let rules = vec![
            "DOMAIN-SUFFIX,example.com,DIRECT".to_string(),
            "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve".to_string(),
            "RULE-SET,reject,REJECT".to_string(),
            "MATCH,PROXY".to_string(),
        ];
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Surge, &ctx, None);

        assert!(output.body.contains("DOMAIN-SUFFIX,example.com,DIRECT"));
        assert!(output.body.contains("IP-CIDR,10.0.0.0/8,DIRECT,no-resolve"));
        assert!(!output.body.contains("RULE-SET"));
        assert_eq!(output.skipped_rules, 1);
        assert_eq!(output.body.lines().last(), Some("FINAL,PROXY"));
    }

    #[test]
    fn surge_skips_unsupported_transport_and_counts() {
        let nodes = vec![
            node(
                "gRPC-不支持",
                "vless",
                "grpc",
                "tls",
                443,
                &[("uuid", "44444444-4444-4444-8444-444444444444")],
            ),
            node(
                "香港-WS",
                "vless",
                "ws",
                "tls",
                443,
                &[("uuid", "55555555-5555-4555-8555-555555555555")],
            ),
        ];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Surge, &ctx, None);

        assert_eq!(output.skipped_nodes, 1);
        assert!(!output.body.contains("gRPC-不支持"));
        assert!(output.body.contains("香港-WS = vless, "));
    }

    #[test]
    fn surge_without_nodes_is_still_a_valid_skeleton() {
        let nodes: Vec<SubNode> = Vec::new();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Surge, &ctx, None);

        assert_eq!(output.skipped_nodes, 0);
        assert!(output.body.contains("[Proxy]\n\n[Proxy Group]"));
        assert!(output.body.contains("PROXY = select, DIRECT"));
        assert!(!output.body.contains("AUTO = url-test"));
        assert!(output.body.contains("GEOIP,CN,DIRECT"));
        assert_eq!(output.body.lines().last(), Some("FINAL,PROXY"));
    }

    #[test]
    fn egern_reuses_the_surge_body_and_only_differs_in_the_header() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let surge = SurgeExporter.render(&ctx).unwrap();
        let egern = EgernExporter.render(&ctx).unwrap();

        // 文件头：MANAGED-CONFIG 指令 + 中英双语说明「按 Surge 兼容格式输出」。
        assert!(egern.starts_with("#!MANAGED-CONFIG\n"), "{egern}");
        assert!(egern.contains("Surge 兼容"), "{egern}");
        assert!(egern.contains("Surge-compatible"), "{egern}");

        // 去掉文件头后逐字节一致：两个格式共享同一个生成器，没有复制的一份。
        let body = egern
            .strip_prefix(EGERN_HEADER)
            .expect("Egern 必须带统一文件头");
        assert_eq!(body, surge, "Egern 正文必须与 Surge 逐字节一致");

        // 代理行也逐行一致（本轮要求的最直接断言）。
        assert_eq!(proxy_lines(body), proxy_lines(&surge));
        assert_eq!(proxy_lines(body).len(), 2);
    }

    #[test]
    fn multiline_rules_cannot_inject_ini_sections() {
        let nodes = fixtures();
        let rules = vec![
            "DOMAIN-SUFFIX,example.com,DIRECT\n[Script]\nscript = malicious".to_string(),
            "MATCH,PROXY".to_string(),
        ];
        let ctx = sub_context(&nodes, &rules);
        let exporters: &[&dyn Exporter] = &[
            &SurgeExporter,
            &EgernExporter,
            &SurfboardExporter,
            &LoonExporter,
            &SurgeFullExporter,
        ];
        for exporter in exporters {
            let body = exporter.render(&ctx).unwrap();
            assert!(
                !body.contains("[Script]"),
                "{} 不得被规则里的换行注入 [Script]：{body}",
                exporter.id()
            );
        }
    }

    #[test]
    fn egern_renders_nodes_groups_and_rules_with_surge_fields() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = EgernExporter.render(&ctx).unwrap();

        assert!(body.contains("[Proxy]"));
        assert!(body.contains("[Proxy Group]"));
        assert!(body.contains("[Rule]"));

        // 节点行与 Surge 的字段语义一致（REALITY / WS-TLS 都能表达）。
        assert!(body.contains("香港-REALITY = vless, "));
        assert!(body.contains("reality-public-key=public-key-abc"));
        assert!(body.contains("reality-short-id=abcd1234"));
        assert!(!body.contains("reality=true"), "{body}");
        assert!(body.contains("flow=xtls-rprx-vision"));
        assert!(body.contains("日本-WS-TLS = trojan, "));
        assert!(body.contains("ws=true"));
        assert!(body.contains("ws-path=/ws"));
        assert!(body.contains("ws-headers=Host:cdn.example.com"));

        // 分组与规则复用 Surge 的映射，节点一个都不少。
        assert!(body.contains("PROXY = select, AUTO, 香港, 日本, DIRECT"));
        assert!(body.contains("AUTO = url-test, 香港-REALITY, 日本-WS-TLS"));
        assert!(body.contains("GEOIP,CN,DIRECT"));
        assert_eq!(body.lines().last(), Some("FINAL,PROXY"));

        assert_eq!(EgernExporter.id(), "egern");
        assert_eq!(EgernExporter.content_type(), "text/plain; charset=utf-8");
    }

    #[test]
    fn surfboard_supports_reality_and_skips_grpc() {
        let nodes = vec![
            node(
                "香港-REALITY",
                "vless",
                "tcp",
                "reality",
                443,
                &[
                    ("uuid", "11111111-1111-4111-8111-111111111111"),
                    ("sni", "www.example.com"),
                    ("public_key", "public-key-abc"),
                    ("short_id", "abcd1234"),
                ],
            ),
            node(
                "gRPC-节点",
                "trojan",
                "grpc",
                "tls",
                8443,
                &[("password", "secret")],
            ),
        ];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Surfboard, &ctx, None);

        assert_eq!(output.skipped_nodes, 1);
        assert!(output.body.contains("香港-REALITY = vless, "));
        assert!(output.body.contains("reality-public-key=public-key-abc"));
        assert!(output.body.contains("reality-short-id=abcd1234"));
        assert!(
            !output.body.contains("reality=true"),
            "旧 REALITY 字段不应再出现：{}",
            output.body
        );
        assert!(!output.body.contains("gRPC-节点"));
        assert_eq!(output.body.lines().last(), Some("FINAL,PROXY"));
    }

    #[test]
    fn loon_uses_obfs_fields_and_skips_reality() {
        let nodes = vec![
            node(
                "香港-REALITY",
                "vless",
                "tcp",
                "reality",
                443,
                &[
                    ("uuid", "11111111-1111-4111-8111-111111111111"),
                    ("public_key", "public-key-abc"),
                ],
            ),
            node(
                "日本-WS-TLS",
                "trojan",
                "ws",
                "tls",
                8443,
                &[
                    ("password", "22222222-2222-4222-8222-222222222222"),
                    ("sni", "jp.example.com"),
                    ("path", "/ws"),
                    ("host", "cdn.example.com"),
                ],
            ),
            node(
                "美国-VMess",
                "vmess",
                "ws",
                "tls",
                443,
                &[
                    ("uuid", "33333333-3333-4333-8333-333333333333"),
                    ("sni", "us.example.com"),
                    ("path", "/vm"),
                    ("host", "us.example.com"),
                ],
            ),
        ];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Loon, &ctx, None);

        // Loon 不支持 REALITY：该节点跳过并计数。
        assert_eq!(output.skipped_nodes, 1);
        assert!(!output.body.contains("香港-REALITY"));
        assert!(output.body.contains("日本-WS-TLS = trojan, "));
        assert!(output.body.contains("美国-VMess = vmess, "));
        // Loon 的 TLS / WS 字段名与 Surge 不同。
        assert!(output.body.contains("tls=true"));
        assert!(output.body.contains("obfs=ws"));
        assert!(output.body.contains("obfs-uri=/ws"));
        assert!(output.body.contains("obfs-host=cdn.example.com"));
        // Loon 没有 udp-relay 参数，不要生成。
        assert!(!output.body.contains("udp-relay=true"));
        assert!(output
            .body
            .contains("PROXY = select, AUTO, 日本, 美国, DIRECT"));
        assert!(output.body.contains("GEOIP,CN,DIRECT"));
        assert_eq!(output.body.lines().last(), Some("FINAL,PROXY"));
    }

    #[test]
    fn qx_uses_server_local_policy_and_filter_sections() {
        let nodes = vec![
            node(
                "香港-REALITY",
                "vless",
                "tcp",
                "reality",
                443,
                &[
                    ("uuid", "11111111-1111-4111-8111-111111111111"),
                    ("public_key", "public-key-abc"),
                ],
            ),
            node(
                "日本-WS-TLS",
                "trojan",
                "ws",
                "tls",
                8443,
                &[
                    ("password", "22222222-2222-4222-8222-222222222222"),
                    ("sni", "jp.example.com"),
                    ("path", "/ws"),
                    ("host", "cdn.example.com"),
                ],
            ),
            node(
                "plain-vless",
                "vless",
                "tcp",
                "none",
                80,
                &[("uuid", "66666666-6666-4666-8666-666666666666")],
            ),
        ];
        let rules = vec![
            "DOMAIN-SUFFIX,example.com,DIRECT".to_string(),
            "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve".to_string(),
            "GEOIP,CN,DIRECT".to_string(),
            "MATCH,PROXY".to_string(),
        ];
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Qx, &ctx, None);
        let body = &output.body;

        // REALITY 在 Quantumult X 里无法表达，跳过并计数。
        assert_eq!(output.skipped_nodes, 1);
        assert!(!body.contains("香港-REALITY"));
        assert!(body.contains("[server_local]"));
        assert!(body.contains("[policy]"));
        assert!(body.contains("[filter_local]"));
        assert!(body.contains("tag=plain-vless"));
        assert!(body.contains("vless=203.0.113.10:80, method=none, password="));
        assert!(body.contains("trojan=203.0.113.10:8443, password="));
        assert!(body.contains("obfs=wss"));
        assert!(body.contains("tag=日本-WS-TLS"));
        assert!(body.contains("static=PROXY, AUTO, 日本, 其他, direct"));
        assert!(body.contains("url-latency-benchmark=AUTO, 日本-WS-TLS, plain-vless"));
        assert!(body.contains("host-suffix, example.com, direct"));
        assert!(body.contains("ip-cidr, 10.0.0.0/8, direct, no-resolve"));
        assert!(body.contains("geoip, cn, direct"));
        assert_eq!(body.lines().last(), Some("final, PROXY"));
    }

    #[test]
    fn qx_unknown_policy_falls_back_to_existing_proxy_group_not_direct() {
        let nodes = fixtures();
        let rules = vec![
            "RULE-SET,reject,REJECT".to_string(),
            "MATCH,UNKNOWN-POLICY".to_string(),
        ];
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Qx, &ctx, None);

        assert!(!output.body.contains("RULE-SET"));
        assert_eq!(output.skipped_rules, 2);
        // 未知策略不再静默变 FINAL,DIRECT：回落到真实存在的 PROXY 组。
        assert_eq!(output.body.lines().last(), Some("final, PROXY"));
    }

    #[test]
    fn rule_policy_helpers_match_builtin_and_template_groups() {
        for policy in ["PROXY", "DIRECT", "REJECT", "REJECT-DROP", "AUTO", "PASS"] {
            assert!(builtin_rule_policy(policy), "{policy}");
        }
        // 地区组只在有对应节点时生成，不能算内置已知策略。
        assert!(!builtin_rule_policy("香港"));
        assert!(!builtin_rule_policy("UNKNOWN-POLICY"));
        assert_eq!(rule_policy("MATCH,香港").as_deref(), Some("香港"));
        assert_eq!(
            rule_policy("DOMAIN-SUFFIX,example.com,PROXY,no-resolve").as_deref(),
            Some("PROXY")
        );
        assert!(rule_policy("MATCH").is_none());
        assert!(rule_policy("DOMAIN-SUFFIX,example.com").is_none());
        assert!(rule_policy("MATCH,PROXY,extra").is_none());
    }

    #[test]
    fn dropped_rule_clients_match_the_rendering_intersection() {
        for rule in [
            "DOMAIN,example.com,DIRECT",
            "DOMAIN-SUFFIX,example.com,DIRECT",
            "DOMAIN-KEYWORD,example,DIRECT",
            "IP-CIDR,10.0.0.0/8,DIRECT",
            "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
            "IP-CIDR6,2001:db8::/32,DIRECT,no-resolve",
            "GEOIP,CN,DIRECT",
            "MATCH,PROXY",
        ] {
            assert!(
                rule_dropped_by_targets(rule).is_empty(),
                "{rule} 应被所有目标表达"
            );
        }
        for rule in ["GEOSITE,cn,DIRECT", "DST-PORT,443,DIRECT"] {
            let dropped = rule_dropped_by_targets(rule);
            for client in [
                "mihomo",
                "singbox",
                "singbox-full",
                "surge",
                "surge-full",
                "egern",
                "surfboard",
                "loon",
                "qx",
            ] {
                assert!(
                    dropped.contains(&client),
                    "{rule} 应列出 {client}：{dropped:?}"
                );
            }
        }
        // `no-resolve` 只有 IP 规则在 INI 客户端里安全；其它类型会整条被丢掉。
        let dropped = rule_dropped_by_targets("DOMAIN-SUFFIX,example.com,DIRECT,no-resolve");
        assert!(dropped.contains(&"surge"), "{dropped:?}");
        assert!(!dropped.contains(&"mihomo"), "{dropped:?}");
    }

    #[test]
    fn default_template_has_a_matching_rule_in_every_rule_exporter() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        for id in [
            "clash",
            "mihomo",
            "stash",
            "surge",
            "surge-full",
            "egern",
            "surfboard",
            "loon",
            "qx",
        ] {
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let lower = body.to_ascii_lowercase();
            assert!(lower.contains("geoip"), "{id} 丢了默认 GEOIP 规则：{body}");
            assert!(
                lower.contains("match") || lower.contains("final"),
                "{id} 丢了 MATCH / FINAL 兜底：{body}"
            );
        }
        for id in ["singbox", "singbox-full"] {
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let parsed: Value = serde_json::from_str(&body).unwrap();
            let route_rules = parsed["route"]["rules"].as_array().unwrap();
            assert!(
                !route_rules.is_empty(),
                "{id} 的默认模板 rules 为空：{body}"
            );
            assert!(
                route_rules.iter().any(|rule| rule["outbound"] == "direct"),
                "{id} 丢了默认 DIRECT 规则：{body}"
            );
            // 片段与完整配置都已跟上 sing-box 1.12+：GEOIP → 远程 rule_set，
            // 不再输出被移除的 legacy `geoip` 字段。
            assert_eq!(parsed["route"]["rule_set"][0]["tag"], "geoip-cn", "{body}");
            assert!(
                route_rules.iter().all(|rule| rule.get("geoip").is_none()),
                "{id} 不应输出已移除的 geoip 字段：{body}"
            );
            assert!(
                route_rules
                    .iter()
                    .any(|rule| rule["rule_set"] == json!(["geoip-cn"])
                        && rule["outbound"] == "direct"),
                "{id} 丢了默认 GEOIP,DIRECT 规则：{body}"
            );
        }
    }

    #[test]
    fn qx_without_nodes_is_still_a_valid_skeleton() {
        let nodes: Vec<SubNode> = Vec::new();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Qx, &ctx, None);

        assert!(output.body.contains("[server_local]\n\n[policy]"));
        assert!(output.body.contains("static=PROXY, direct"));
        assert!(output.body.contains("geoip, cn, direct"));
        assert_eq!(output.body.lines().last(), Some("final, PROXY"));
    }

    #[test]
    fn singbox_json_has_outbounds_selector_and_reality() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_singbox(&ctx);
        let parsed: Value = serde_json::from_str(&output.body).expect("sing-box 必须是合法 JSON");

        assert_eq!(output.skipped_nodes, 0);
        let outbounds = parsed["outbounds"].as_array().unwrap();
        let tags: Vec<&str> = outbounds
            .iter()
            .filter_map(|outbound| outbound["tag"].as_str())
            .collect();
        for expected in ["香港-REALITY", "日本-WS-TLS", "AUTO", "selector", "direct"] {
            assert!(tags.contains(&expected), "缺少出站 {expected}: {tags:?}");
        }
        assert!(
            !tags.contains(&"blocker"),
            "片段不应再输出已移除的 legacy blocker 出站：{tags:?}"
        );

        let vless = outbounds
            .iter()
            .find(|outbound| outbound["tag"] == "香港-REALITY")
            .unwrap();
        assert_eq!(vless["type"], "vless");
        assert_eq!(vless["uuid"], "11111111-1111-4111-8111-111111111111");
        assert_eq!(vless["flow"], "xtls-rprx-vision");
        assert_eq!(vless["tls"]["enabled"], true);
        assert_eq!(vless["tls"]["server_name"], "www.example.com");
        assert_eq!(vless["tls"]["reality"]["enabled"], true);
        assert_eq!(vless["tls"]["reality"]["public_key"], "public-key-abc");
        assert_eq!(vless["tls"]["reality"]["short_id"], "abcd1234");
        assert_eq!(vless["tls"]["utls"]["enabled"], true);

        let trojan = outbounds
            .iter()
            .find(|outbound| outbound["tag"] == "日本-WS-TLS")
            .unwrap();
        assert_eq!(trojan["type"], "trojan");
        assert_eq!(trojan["transport"]["type"], "ws");
        assert_eq!(trojan["transport"]["path"], "/ws");
        assert_eq!(trojan["transport"]["headers"]["Host"], "cdn.example.com");

        // 默认规则：GEOIP,CN,DIRECT → rule_set geoip-cn + direct；MATCH,PROXY → route.final。
        assert_eq!(
            parsed["route"]["rules"][0]["rule_set"],
            json!(["geoip-cn"]),
            "{parsed}"
        );
        assert_eq!(parsed["route"]["rules"][0]["outbound"], "direct");
        assert_eq!(
            parsed["route"]["rule_set"][0]["tag"], "geoip-cn",
            "{parsed}"
        );
        assert!(
            !output.body.contains("\"geoip\""),
            "片段不应输出已移除的 geoip 字段：{}",
            output.body
        );
        assert_eq!(parsed["route"]["final"], "selector");
    }

    #[test]
    fn singbox_skips_legacy_groups_that_duplicate_existing_tags() {
        let nodes = fixtures();
        let rules = default_rules();
        let mut ctx = sub_context(&nodes, &rules);
        let legacy = |name: &str| PlannedGroup {
            name: name.to_string(),
            kind: GroupKind::Select,
            node_members: Vec::new(),
            members: vec!["DIRECT".to_string()],
            interval: None,
            strategy: None,
            include_auto: false,
        };
        let plan = GroupPlan {
            groups: vec![legacy("selector"), legacy("香港-REALITY")],
            warnings: Vec::new(),
        };
        ctx.groups = Some(&plan);

        for id in ["singbox", "singbox-full"] {
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let parsed: Value = serde_json::from_str(&body).unwrap();
            let tags: Vec<&str> = parsed["outbounds"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|outbound| outbound["tag"].as_str())
                .collect();
            let mut unique = tags.clone();
            unique.sort_unstable();
            unique.dedup();
            assert_eq!(
                tags.len(),
                unique.len(),
                "{id} 不能输出重复的 outbound tag（旧模板数据也不能崩）：{tags:?}"
            );
        }
    }

    #[test]
    fn singbox_maps_domain_cidr_rules_and_skips_unknown() {
        let nodes = fixtures();
        let rules = vec![
            "DOMAIN-SUFFIX,example.com,DIRECT".to_string(),
            "IP-CIDR,10.0.0.0/8,DIRECT".to_string(),
            "RULE-SET,cn,DIRECT".to_string(),
            "MATCH,PROXY".to_string(),
        ];
        let ctx = sub_context(&nodes, &rules);
        let output = render_singbox(&ctx);
        let parsed: Value = serde_json::from_str(&output.body).unwrap();
        let rules = parsed["route"]["rules"].as_array().unwrap();

        assert_eq!(rules.len(), 2, "RULE-SET 应被跳过：{rules:?}");
        assert_eq!(rules[0]["domain_suffix"][0], "example.com");
        assert_eq!(rules[0]["outbound"], "direct");
        assert_eq!(rules[1]["ip_cidr"][0], "10.0.0.0/8");
        assert_eq!(parsed["route"]["final"], "selector");
    }

    #[test]
    fn singbox_without_nodes_still_has_the_required_outbounds() {
        let nodes: Vec<SubNode> = Vec::new();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_singbox(&ctx);
        let parsed: Value = serde_json::from_str(&output.body).expect("空节点也必须是合法 JSON");

        let outbounds = parsed["outbounds"].as_array().unwrap();
        assert_eq!(outbounds.len(), 2);
        let tags: Vec<&str> = outbounds
            .iter()
            .filter_map(|outbound| outbound["tag"].as_str())
            .collect();
        for expected in ["direct", "selector"] {
            assert!(tags.contains(&expected));
        }
        assert!(
            !tags.contains(&"blocker"),
            "空节点片段也不应输出 legacy blocker：{tags:?}"
        );
        assert_eq!(parsed["route"]["final"], "selector");
    }

    #[test]
    fn singbox_skips_unsupported_transport_and_counts() {
        let nodes = vec![
            node(
                "kcp-节点",
                "vless",
                "kcp",
                "none",
                443,
                &[("uuid", "77777777-7777-4777-8777-777777777777")],
            ),
            node(
                "xhttp-节点",
                "vless",
                "xhttp",
                "tls",
                443,
                &[
                    ("uuid", "77777777-7777-4777-8777-777777777777"),
                    ("path", "/xhttp"),
                ],
            ),
            node(
                "ws-节点",
                "vless",
                "ws",
                "tls",
                443,
                &[("uuid", "88888888-8888-4888-8888-888888888888")],
            ),
        ];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_singbox(&ctx);
        let parsed: Value = serde_json::from_str(&output.body).unwrap();

        assert_eq!(output.skipped_nodes, 2);
        let tags: Vec<&str> = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|outbound| outbound["tag"].as_str())
            .collect();
        assert!(tags.contains(&"ws-节点"));
        assert!(!tags.contains(&"kcp-节点"));
        assert!(!tags.contains(&"xhttp-节点"));
    }

    /// mihomo 1.19 的真实字段形状：REALITY 的 ML-KEM 开关、xhttp 的 path/host、
    /// HTTPUpgrade 的 ws 编码。其它 Clash YAML 格式共用同一份 `clash_proxy`。
    #[test]
    fn clash_like_clients_emit_mihomo_114_transport_and_reality_fields() {
        let uuid = "11111111-1111-4111-8111-111111111111";
        let nodes = vec![
            node(
                "reality-节点",
                "vless",
                "tcp",
                "reality",
                443,
                &[
                    ("uuid", uuid),
                    ("public_key", "public-key-abc"),
                    ("short_id", "abcd1234"),
                    ("sni", "www.example.com"),
                ],
            ),
            node(
                "xhttp-节点",
                "vless",
                "xhttp",
                "tls",
                443,
                &[
                    ("uuid", uuid),
                    ("sni", "xhttp.example.com"),
                    ("path", "/pw-verify-xhttp"),
                    ("host", "xhttp.example.com"),
                ],
            ),
            node(
                "httpupgrade-节点",
                "vless",
                "httpupgrade",
                "tls",
                443,
                &[
                    ("uuid", uuid),
                    ("sni", "upgrade.example.com"),
                    ("path", "/pw-verify-upgrade"),
                    ("host", "upgrade.example.com"),
                ],
            ),
        ];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);

        for id in ["clash", "mihomo", "stash"] {
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let parsed: serde_yaml::Value = serde_yaml::from_str(&body).unwrap();
            let proxy = |name: &str| {
                parsed["proxies"]
                    .as_sequence()
                    .unwrap()
                    .iter()
                    .find(|proxy| proxy["name"].as_str() == Some(name))
                    .unwrap_or_else(|| panic!("{id} 缺少代理 {name}：{body}"))
            };

            let reality = proxy("reality-节点");
            assert_eq!(
                reality["reality-opts"]["support-x25519mlkem768"],
                serde_yaml::Value::Bool(true),
                "{id} 必须给 Xray 26.9.8+ REALITY 打开 X25519MLKEM768：{body}"
            );

            let xhttp = proxy("xhttp-节点");
            assert_eq!(xhttp["network"], "xhttp", "{id}");
            assert_eq!(
                xhttp["xhttp-opts"]["path"], "/pw-verify-xhttp",
                "{id} 的 xhttp 不能丢掉 path：{body}"
            );
            assert_eq!(xhttp["xhttp-opts"]["host"], "xhttp.example.com", "{id}");

            let upgrade = proxy("httpupgrade-节点");
            assert_eq!(upgrade["network"], "ws", "{id} 必须用 ws 编码 HTTPUpgrade");
            assert_eq!(upgrade["ws-opts"]["path"], "/pw-verify-upgrade", "{id}");
            assert_eq!(
                upgrade["ws-opts"]["v2ray-http-upgrade"],
                serde_yaml::Value::Bool(true),
                "{id} 缺 v2ray-http-upgrade 标志：{body}"
            );
            assert_eq!(
                upgrade["ws-opts"]["headers"]["Host"], "upgrade.example.com",
                "{id}"
            );
            assert!(
                !body.contains("httpupgrade-opts:") && !body.contains("network: httpupgrade"),
                "{id} 不应再输出 mihomo 不认识的 httpupgrade 编码：{body}"
            );
        }
    }

    /// 不能表达的节点要在 clash / mihomo 导出时跳过，而且模板组不能留下悬空引用。
    #[test]
    fn clash_like_exporters_skip_client_unsupported_nodes_and_prune_the_plan() {
        let nodes = vec![
            node(
                "vless-xhttp",
                "vless",
                "xhttp",
                "tls",
                443,
                &[
                    ("uuid", "11111111-1111-4111-8111-111111111111"),
                    ("path", "/keep"),
                ],
            ),
            node(
                "vmess-xhttp",
                "vmess",
                "xhttp",
                "tls",
                443,
                &[("uuid", "22222222-2222-4222-8222-222222222222")],
            ),
            node(
                "trojan-xhttp",
                "trojan",
                "xhttp",
                "tls",
                443,
                &[("password", "trojan-password")],
            ),
            node(
                "trojan-plain",
                "trojan",
                "tcp",
                "none",
                443,
                &[("password", "trojan-password")],
            ),
            node(
                "trojan-tls",
                "trojan",
                "tcp",
                "tls",
                443,
                &[
                    ("password", "trojan-password"),
                    ("sni", "trojan.example.com"),
                ],
            ),
            node(
                "vmess-httpupgrade",
                "vmess",
                "httpupgrade",
                "tls",
                443,
                &[
                    ("uuid", "33333333-3333-4333-8333-333333333333"),
                    ("path", "/upgrade"),
                    ("sni", "upgrade.example.com"),
                ],
            ),
        ];
        let kept = ["vless-xhttp", "trojan-tls", "vmess-httpupgrade"];
        let rules = default_rules();

        for id in ["clash", "mihomo"] {
            let ctx = sub_context(&nodes, &rules);
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let parsed: serde_yaml::Value = serde_yaml::from_str(&body).unwrap();
            let proxies: Vec<&str> = parsed["proxies"]
                .as_sequence()
                .unwrap()
                .iter()
                .map(|proxy| proxy["name"].as_str().unwrap())
                .collect();
            assert_eq!(proxies, kept, "{id} 没有跳过客户端表达不了的节点：{body}");
            for skipped in ["vmess-xhttp", "trojan-xhttp", "trojan-plain"] {
                assert!(
                    !body.contains(skipped),
                    "{id} 仍导出必死节点 {skipped}：{body}"
                );
            }
        }

        // 模板计划按全部节点算出：跳过节点后组里的成员也必须一起剪掉，
        // 否则 mihomo 会因为组里引用不存在的 proxy 而拒收整份配置。
        let plan = GroupPlan {
            groups: vec![
                PlannedGroup {
                    name: "节点选择".into(),
                    kind: GroupKind::Select,
                    node_members: vec!["vless-xhttp".into(), "vmess-xhttp".into()],
                    members: vec![
                        "自动".into(),
                        "vless-xhttp".into(),
                        "vmess-xhttp".into(),
                        "DIRECT".into(),
                    ],
                    interval: None,
                    strategy: None,
                    include_auto: true,
                },
                PlannedGroup {
                    name: "自动".into(),
                    kind: GroupKind::UrlTest,
                    node_members: vec!["vmess-xhttp".into()],
                    members: vec!["vmess-xhttp".into()],
                    interval: Some(300),
                    strategy: None,
                    include_auto: false,
                },
            ],
            warnings: Vec::new(),
        };
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: Some(&plan),
        };
        for id in ["clash", "mihomo"] {
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let parsed: serde_yaml::Value = serde_yaml::from_str(&body).unwrap();
            let names: Vec<&str> = parsed["proxy-groups"]
                .as_sequence()
                .unwrap()
                .iter()
                .map(|group| group["name"].as_str().unwrap())
                .collect();
            assert_eq!(names, vec!["节点选择"], "{id} 应丢弃被剪空的自动组：{body}");
            let members: Vec<&str> = parsed["proxy-groups"][0]["proxies"]
                .as_sequence()
                .unwrap()
                .iter()
                .map(|member| member.as_str().unwrap())
                .collect();
            assert_eq!(
                members,
                vec!["vless-xhttp", "DIRECT"],
                "{id} 的组仍有悬空引用"
            );
        }
    }

    /// vmess 非 TLS 仍保留原本可用的 auto；TLS 下用显式安全类型。
    #[test]
    fn singbox_vmess_security_is_explicit_only_when_tls_is_enabled() {
        let nodes = vec![
            node(
                "vmess-none",
                "vmess",
                "tcp",
                "none",
                443,
                &[("uuid", "33333333-3333-4333-8333-333333333333")],
            ),
            node(
                "vmess-tls",
                "vmess",
                "tcp",
                "tls",
                443,
                &[
                    ("uuid", "33333333-3333-4333-8333-333333333333"),
                    ("sni", "vmess.example.com"),
                ],
            ),
        ];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        for id in ["singbox", "singbox-full"] {
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let parsed: Value = serde_json::from_str(&body).unwrap();
            let outbound = |name: &str| {
                parsed["outbounds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|outbound| outbound["tag"] == name)
                    .unwrap_or_else(|| panic!("{id} 缺少节点 {name}：{body}"))
            };
            assert_eq!(outbound("vmess-none")["security"], "auto", "{id}");
            assert_eq!(outbound("vmess-tls")["security"], "aes-128-gcm", "{id}");
        }
    }

    // -----------------------------------------------------------------
    // 完整配置：singbox-full / surge-full
    // -----------------------------------------------------------------

    /// 四个协议各一条，用于「与 clash 的 proxies 逐字段一致」的断言。
    fn full_config_nodes() -> Vec<SubNode> {
        let mut nodes = fixtures();
        nodes.push(node(
            "美国-VMess",
            "vmess",
            "ws",
            "tls",
            443,
            &[
                ("uuid", "33333333-3333-4333-8333-333333333333"),
                ("alter_id", "0"),
                ("sni", "us.example.com"),
                ("path", "/vm"),
                ("host", "us.example.com"),
            ],
        ));
        nodes.push(node(
            "其他-SS",
            "ss",
            "tcp",
            "none",
            8388,
            &[("method", "aes-256-gcm"), ("password", "secret")],
        ));
        nodes
    }

    fn outbound_tags(parsed: &Value) -> Vec<&str> {
        parsed["outbounds"]
            .as_array()
            .unwrap_or_else(|| panic!("outbounds 必须是列表：{parsed}"))
            .iter()
            .filter_map(|outbound| outbound["tag"].as_str())
            .collect()
    }

    /// 完整配置里所有被引用的出站（route.final、规则、组、DNS detour）都必须真实存在，
    /// 否则客户端会整份拒收——这比「JSON 能解析」更接近「能 run」。
    fn assert_singbox_references_resolve(parsed: &Value) {
        let tags = outbound_tags(parsed);
        let mut referenced: Vec<&str> = vec![parsed["route"]["final"]
            .as_str()
            .unwrap_or_else(|| panic!("route.final 必须是字符串：{parsed}"))];
        for rule in parsed["route"]["rules"].as_array().unwrap() {
            // `REJECT` 规则是 `action: reject`，没有 outbound；只校验真正指向出站的规则。
            if let Some(outbound) = rule["outbound"].as_str() {
                referenced.push(outbound);
            }
        }
        // route.rules[].rule_set 也必须指向 route.rule_set 里真实声明的 tag。
        let rule_set_tags: Vec<&str> = parsed["route"]["rule_set"]
            .as_array()
            .map(|sets| sets.iter().filter_map(|set| set["tag"].as_str()).collect())
            .unwrap_or_default();
        for rule in parsed["route"]["rules"].as_array().unwrap() {
            if let Some(tags) = rule["rule_set"].as_array() {
                for tag in tags.iter().filter_map(Value::as_str) {
                    assert!(
                        rule_set_tags.contains(&tag),
                        "rule_set 引用了未声明的 tag {tag}：{rule_set_tags:?}"
                    );
                }
            }
        }
        for outbound in parsed["outbounds"].as_array().unwrap() {
            if let Some(members) = outbound["outbounds"].as_array() {
                for member in members {
                    referenced.push(member.as_str().unwrap());
                }
            }
        }
        for tag in referenced {
            assert!(tags.contains(&tag), "引用了不存在的出站 {tag}：{tags:?}");
        }
        for server in parsed["dns"]["servers"].as_array().unwrap() {
            if let Some(detour) = server["detour"].as_str() {
                assert!(
                    tags.contains(&detour),
                    "DNS detour 指向不存在的出站 {detour}：{tags:?}"
                );
            }
        }
        let dns_tags: Vec<&str> = parsed["dns"]["servers"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|server| server["tag"].as_str())
            .collect();
        let resolver = parsed["route"]["default_domain_resolver"]
            .as_str()
            .unwrap_or_else(|| {
                panic!("singbox-full 必须设置 route.default_domain_resolver：{parsed}")
            });
        assert!(
            dns_tags.contains(&resolver),
            "default_domain_resolver 指向不存在的 DNS tag {resolver}：{dns_tags:?}"
        );
    }

    #[test]
    fn singbox_full_json_has_log_dns_inbounds_outbounds_route() {
        let nodes = full_config_nodes();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = SingboxFullExporter.render(&ctx).unwrap();
        let parsed: Value = serde_json::from_str(&body).expect("singbox-full 必须是合法 JSON");

        for key in ["log", "dns", "inbounds", "outbounds", "route"] {
            assert!(parsed.get(key).is_some(), "缺少顶层小节 {key}：{body}");
        }
        assert_eq!(parsed["log"]["level"], "info");
        assert_eq!(parsed["log"]["timestamp"], true);

        // DNS：两个 DoH 服务（sing-box 1.12+ 的 `type: https` 新格式），
        // final 指向其中真实存在的 tag。
        let servers = parsed["dns"]["servers"].as_array().unwrap();
        assert_eq!(servers.len(), 2);
        for server in servers {
            assert_eq!(server["type"], "https", "{server:?}");
            assert!(server["server"].as_str().is_some(), "{server:?}");
        }
        assert!(servers
            .iter()
            .any(|server| server["tag"] == parsed["dns"]["final"]));
        let local = servers
            .iter()
            .find(|server| server["tag"] == "dns-local")
            .unwrap();
        assert!(
            local.get("detour").is_none(),
            "指向空 direct 出站的 detour 会被 sing-box 1.14 拒绝：{local:?}"
        );
        assert_eq!(parsed["route"]["default_domain_resolver"], "dns-local");

        // 入站：mixed，监听 7890。
        let inbounds = parsed["inbounds"].as_array().unwrap();
        assert_eq!(inbounds.len(), 1);
        assert_eq!(inbounds[0]["type"], "mixed");
        assert_eq!(inbounds[0]["listen"], "127.0.0.1");
        assert_eq!(inbounds[0]["listen_port"], 7890);

        // 节点出站：四个协议各一条，tag 与 clash 的 name 同源。
        let node_outbounds: Vec<&Value> = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|outbound| {
                matches!(
                    outbound["type"].as_str(),
                    Some("vless" | "vmess" | "trojan" | "shadowsocks")
                )
            })
            .collect();
        assert_eq!(node_outbounds.len(), nodes.len(), "{body}");

        let tags = outbound_tags(&parsed);
        for expected in ["AUTO", "selector", "direct"] {
            assert!(tags.contains(&expected), "缺少出站 {expected}：{tags:?}");
        }
        // 完整配置不能带 legacy 特殊出站（sing-box 1.13 起已移除）。
        assert!(
            !parsed["outbounds"]
                .as_array()
                .unwrap()
                .iter()
                .any(|outbound| outbound["type"] == "block" || outbound["tag"] == "blocker"),
            "singbox-full 不应输出 legacy block 出站：{body}"
        );
        let auto = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|outbound| outbound["tag"] == "AUTO")
            .unwrap();
        let auto_members: Vec<&str> = auto["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|member| member.as_str().unwrap())
            .collect();
        let node_names: Vec<&str> = nodes.iter().map(|node| node.name.as_str()).collect();
        assert_eq!(auto_members, node_names);

        assert_eq!(parsed["route"]["final"], "selector");
        assert_eq!(parsed["route"]["auto_detect_interface"], true);
        // sing-box 1.12+ 已移除 legacy geoip：默认 GEOIP,CN,DIRECT 改写成
        // route.rule_set 引用，而不是旧 `geoip` 字段。
        let route_rules = parsed["route"]["rules"].as_array().unwrap();
        assert!(
            route_rules.iter().all(|rule| rule.get("geoip").is_none()),
            "singbox-full 不应输出已移除的 geoip 字段：{body}"
        );
        assert!(!body.contains("\"geoip\""), "{body}");
        assert!(
            route_rules
                .iter()
                .any(|rule| rule["rule_set"] == json!(["geoip-cn"])
                    && rule["outbound"] == "direct"),
            "默认 GEOIP,CN,DIRECT 必须在 singbox-full 里保留对应规则：{body}"
        );
        let vmess = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|outbound| outbound["tag"] == "美国-VMess")
            .unwrap();
        assert_eq!(vmess["tls"]["enabled"], true);
        assert_eq!(
            vmess["security"], "aes-128-gcm",
            "vmess+TLS 不能再用 auto（Xray 会拒绝）：{vmess}"
        );
        let shadowsocks = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|outbound| outbound["tag"] == "其他-SS")
            .unwrap();
        assert_eq!(shadowsocks["type"], "shadowsocks");
        assert_singbox_references_resolve(&parsed);

        assert_eq!(SingboxFullExporter.id(), "singbox-full");
        assert_eq!(
            SingboxFullExporter.content_type(),
            "application/json; charset=utf-8"
        );
    }

    #[test]
    fn singbox_full_single_node_keeps_the_complete_skeleton() {
        let nodes = vec![fixtures().remove(0)];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = SingboxFullExporter.render(&ctx).unwrap();
        let parsed: Value = serde_json::from_str(&body).expect("必须是合法 JSON");

        let node_outbounds: Vec<&Value> = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|outbound| outbound["type"] == "vless")
            .collect();
        assert_eq!(node_outbounds.len(), 1);
        assert_eq!(node_outbounds[0]["tag"], "香港-REALITY");

        let auto = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|outbound| outbound["tag"] == "AUTO")
            .unwrap();
        assert_eq!(auto["outbounds"], json!(["香港-REALITY"]));
        assert!(parsed["inbounds"].as_array().is_some());
        assert_eq!(parsed["route"]["final"], "selector");
        assert_singbox_references_resolve(&parsed);
    }

    /// 无节点也必须是「能 run」的最小配置：五段齐全、出站引用全部可解析。
    #[test]
    fn singbox_full_without_nodes_is_still_runnable() {
        let nodes: Vec<SubNode> = Vec::new();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = SingboxFullExporter.render(&ctx).unwrap();
        let parsed: Value =
            serde_json::from_str(&body).expect("空节点 singbox-full 也必须是合法 JSON");

        for key in ["log", "dns", "inbounds", "outbounds", "route"] {
            assert!(parsed.get(key).is_some(), "缺少顶层小节 {key}：{body}");
        }
        let tags = outbound_tags(&parsed);
        assert_eq!(tags, vec!["selector", "direct"]);

        let selector = &parsed["outbounds"][0];
        assert_eq!(selector["type"], "selector");
        assert_eq!(selector["outbounds"], json!(["direct"]));
        assert_eq!(selector["default"], "direct");

        assert_eq!(parsed["inbounds"][0]["type"], "mixed");
        assert_eq!(parsed["route"]["final"], "selector");
        let route_rules = parsed["route"]["rules"].as_array().unwrap();
        assert_eq!(
            route_rules.len(),
            2,
            "默认规则应为 resolve + GEOIP rule_set：{body}"
        );
        assert_eq!(
            route_rules[0],
            json!({ "action": "resolve", "server": "dns-local" }),
            "IP 类规则之前必须先解析域名，否则 GEOIP 不命中域名：{body}"
        );
        assert_eq!(route_rules[1]["rule_set"], json!(["geoip-cn"]), "{body}");
        assert_eq!(route_rules[1]["outbound"], "direct", "{body}");
        assert_eq!(
            parsed["route"]["rule_set"][0],
            json!({
                "type": "remote",
                "tag": "geoip-cn",
                "format": "binary",
                "url": "https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs",
            }),
            "sing-box 1.12+ 用远程 sing-geoip rule-set 表达 GEOIP：{body}"
        );
        assert_singbox_references_resolve(&parsed);
    }

    #[test]
    fn singbox_full_inserts_resolve_only_before_ip_rules() {
        let nodes = fixtures();
        let mixed_rules = vec![
            "DOMAIN-SUFFIX,example.com,DIRECT".to_string(),
            "IP-CIDR,1.1.1.1/32,DIRECT".to_string(),
            "MATCH,PROXY".to_string(),
        ];
        let ctx = sub_context(&nodes, &mixed_rules);
        let body = SingboxFullExporter.render(&ctx).unwrap();
        let parsed: Value = serde_json::from_str(&body).unwrap();
        let rules = parsed["route"]["rules"].as_array().unwrap();
        let resolve_index = rules
            .iter()
            .position(|rule| rule["action"] == "resolve")
            .unwrap_or_else(|| panic!("有 IP 规则时必须插入 resolve：{body}"));
        assert_eq!(
            rules[resolve_index],
            json!({ "action": "resolve", "server": "dns-local" }),
            "{body}"
        );
        let domain_index = rules
            .iter()
            .position(|rule| rule["domain_suffix"] == json!(["example.com"]))
            .unwrap();
        let ip_index = rules
            .iter()
            .position(|rule| rule["ip_cidr"] == json!(["1.1.1.1/32"]))
            .unwrap();
        assert!(
            domain_index < resolve_index && resolve_index < ip_index,
            "resolve 必须排在域名规则之后、IP 规则之前（domain={domain_index}, resolve={resolve_index}, ip={ip_index}）：{body}"
        );
        assert_eq!(
            rules
                .iter()
                .filter(|rule| rule["action"] == "resolve")
                .count(),
            1,
            "多个 IP 规则只需一次 resolve：{body}"
        );

        // 只有域名规则时不应插入无意义的 resolve。
        let domain_only_rules = vec![
            "DOMAIN-SUFFIX,ads.example,REJECT".to_string(),
            "MATCH,DIRECT".to_string(),
        ];
        let ctx = sub_context(&nodes, &domain_only_rules);
        let body = SingboxFullExporter.render(&ctx).unwrap();
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert!(
            parsed["route"]["rules"]
                .as_array()
                .unwrap()
                .iter()
                .all(|rule| rule["action"] != "resolve"),
            "没有 IP 规则时不应插入 resolve：{body}"
        );
    }

    /// 防止 singbox-full 与 clash 各写一份节点表达后逐渐漂移：关键字段必须一致。
    #[test]
    fn singbox_full_matches_clash_field_by_field() {
        let nodes = full_config_nodes();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);

        let clash: serde_yaml::Value =
            serde_yaml::from_str(&ClashExporter.render(&ctx).unwrap()).unwrap();
        let full: Value = serde_json::from_str(&SingboxFullExporter.render(&ctx).unwrap()).unwrap();
        let outbounds = full["outbounds"].as_array().unwrap();

        for proxy in clash["proxies"].as_sequence().unwrap() {
            let name = proxy["name"].as_str().unwrap();
            let outbound = outbounds
                .iter()
                .find(|outbound| outbound["tag"] == name)
                .unwrap_or_else(|| panic!("singbox-full 缺少节点出站 {name}"));
            assert_eq!(
                outbound["server"].as_str(),
                proxy["server"].as_str(),
                "{name} 的 server 与 clash 不一致"
            );
            assert_eq!(
                outbound["server_port"].as_u64(),
                proxy["port"].as_u64(),
                "{name} 的 port 与 clash 不一致"
            );
            match proxy["type"].as_str().unwrap() {
                "vless" | "vmess" => assert_eq!(
                    outbound["uuid"].as_str(),
                    proxy["uuid"].as_str(),
                    "{name} 的 uuid 与 clash 不一致"
                ),
                "trojan" | "ss" => assert_eq!(
                    outbound["password"].as_str(),
                    proxy["password"].as_str(),
                    "{name} 的 password 与 clash 不一致"
                ),
                other => panic!("未覆盖的协议 {other}"),
            }
            if proxy["type"].as_str() == Some("ss") {
                assert_eq!(
                    outbound["method"].as_str(),
                    proxy["cipher"].as_str(),
                    "{name} 的 method 与 clash 不一致"
                );
            }
            let sni = proxy["servername"]
                .as_str()
                .or_else(|| proxy["sni"].as_str());
            if let Some(sni) = sni {
                assert_eq!(
                    outbound["tls"]["server_name"].as_str(),
                    Some(sni),
                    "{name} 的 sni 与 clash 不一致"
                );
            }
        }
    }

    /// JSON 里节点名的引号、反斜杠、换行必须转义，且组引用同一个名字。
    #[test]
    fn singbox_full_escapes_json_special_characters_in_node_names() {
        let names = [
            "香港 \"引号\" 节点",
            "日本 \\ 反斜杠",
            "美国\n换行",
            "逗号, 方括号] 冒号: #",
        ];
        let nodes: Vec<SubNode> = names
            .iter()
            .enumerate()
            .map(|(index, name)| {
                node(
                    name,
                    "vless",
                    "tcp",
                    "tls",
                    443 + index as u16,
                    &[
                        ("uuid", "11111111-1111-4111-8111-111111111111"),
                        ("sni", "example.com"),
                    ],
                )
            })
            .collect();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = SingboxFullExporter.render(&ctx).unwrap();
        let parsed: Value = serde_json::from_str(&body)
            .unwrap_or_else(|error| panic!("特殊字符节点名破坏了 JSON：{error}\n{body}"));

        let parsed_names: Vec<&str> = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|outbound| outbound["type"] == "vless")
            .map(|outbound| outbound["tag"].as_str().unwrap())
            .collect();
        assert_eq!(parsed_names, names);

        let auto = parsed["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|outbound| outbound["tag"] == "AUTO")
            .unwrap();
        let auto_members: Vec<&str> = auto["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|member| member.as_str().unwrap())
            .collect();
        assert_eq!(auto_members, names);

        assert!(body.contains("\\\"引号\\\""), "{body}");
        assert!(body.contains("美国\\n换行"), "{body}");
    }

    /// `REJECT` 不能用 legacy `block` 出站（1.13 移除）：规则要映射成
    /// `action: reject`，`MATCH,REJECT` 则落到末尾一条无条件 reject 规则。
    #[test]
    fn singbox_full_maps_reject_rules_to_rule_actions() {
        let nodes = fixtures();
        let rules = vec![
            "DOMAIN-SUFFIX,ads.example,REJECT".to_string(),
            "MATCH,DIRECT".to_string(),
        ];
        let ctx = sub_context(&nodes, &rules);
        let body = SingboxFullExporter.render(&ctx).unwrap();
        let parsed: Value = serde_json::from_str(&body).expect("必须是合法 JSON");

        let reject = &parsed["route"]["rules"][0];
        assert_eq!(reject["domain_suffix"][0], "ads.example");
        assert_eq!(reject["action"], "reject");
        assert!(reject.get("outbound").is_none(), "{reject:?}");
        assert!(
            !body.contains("blocker"),
            "不应再引用 legacy blocker：{body}"
        );
        assert_singbox_references_resolve(&parsed);

        // 模板以 `MATCH,REJECT` 收尾时，final 不能是 blockers：改成末尾 reject 规则。
        let rules = vec!["MATCH,REJECT".to_string()];
        let ctx = sub_context(&nodes, &rules);
        let body = SingboxFullExporter.render(&ctx).unwrap();
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["route"]["final"], "selector");
        let last = parsed["route"]["rules"].as_array().unwrap().last().unwrap();
        assert_eq!(last["action"], "reject");
        assert!(last.get("outbound").is_none(), "{last:?}");
        assert_singbox_references_resolve(&parsed);
    }

    #[test]
    fn shadowrocket_is_padded_base64_of_the_uri_list() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = ShadowrocketExporter.render(&ctx).unwrap();
        let plain = UriExporter.render(&ctx).unwrap();

        assert!(body.len().is_multiple_of(4), "标准 base64 应带填充");
        assert!(body
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '=')));
        let decoded = STANDARD.decode(&body).expect("必须是标准 base64");
        let text = String::from_utf8(decoded).unwrap();
        assert_eq!(text, plain);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("vless://"));
        assert!(lines[1].starts_with("trojan://"));
        assert!(lines[1].contains("path=%2Fws"));
    }

    #[test]
    fn v2ray_is_base64_alias_of_uri_and_handles_empty_nodes() {
        let nodes = fixtures();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let v2ray = V2RayExporter.render(&ctx).unwrap();
        let shadowrocket = ShadowrocketExporter.render(&ctx).unwrap();
        let plain = UriExporter.render(&ctx).unwrap();

        assert_eq!(v2ray, shadowrocket);
        let decoded = STANDARD.decode(&v2ray).unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), plain);
        assert_eq!(V2RayExporter.id(), "v2ray");
        assert_eq!(V2RayExporter.content_type(), "text/plain; charset=utf-8");

        let empty: Vec<SubNode> = Vec::new();
        let ctx = sub_context(&empty, &rules);
        let body = V2RayExporter.render(&ctx).unwrap();
        assert!(STANDARD.decode(body).unwrap().is_empty());
    }

    #[test]
    fn exporter_ids_are_stable_and_ordered() {
        // 400 的 supported 列表直接来自这里；顺序必须稳定，不能受 HashMap 影响。
        assert_eq!(
            exporter_ids(),
            vec![
                "clash",
                "mihomo",
                "stash",
                "surge",
                "egern",
                "surfboard",
                "loon",
                "qx",
                "singbox",
                "uri",
                "shadowrocket",
                "v2ray",
                "singbox-full",
                "surge-full",
            ]
        );
    }

    #[test]
    fn empty_subscription_is_valid_for_every_format() {
        let nodes: Vec<SubNode> = Vec::new();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);

        for exporter in exporters() {
            let id = exporter.id();
            let body = exporter
                .render(&ctx)
                .unwrap_or_else(|error| panic!("{id} 空节点渲染失败：{error}"));
            match id {
                "clash" | "stash" => {
                    let yaml: serde_yaml::Value =
                        serde_yaml::from_str(&body).unwrap_or_else(|error| {
                            panic!("{id} 空节点不是合法 YAML：{error}\n{body}")
                        });
                    let proxies = yaml
                        .get("proxies")
                        .and_then(serde_yaml::Value::as_sequence)
                        .unwrap_or_else(|| panic!("{id} 缺少 proxies：{body}"));
                    assert!(proxies.is_empty(), "{id} 空节点不应有代理：{body}");
                }
                "mihomo" => {
                    let yaml: serde_yaml::Value =
                        serde_yaml::from_str(&body).unwrap_or_else(|error| {
                            panic!("{id} 空节点不是合法 YAML：{error}\n{body}")
                        });
                    assert!(
                        yaml.get("proxies")
                            .and_then(serde_yaml::Value::as_sequence)
                            .unwrap_or_else(|| panic!("{id} 缺少 proxies：{body}"))
                            .is_empty(),
                        "{id} 空节点不应有代理：{body}"
                    );
                    let groups = yaml
                        .get("proxy-groups")
                        .and_then(serde_yaml::Value::as_sequence)
                        .unwrap_or_else(|| panic!("{id} 缺少 proxy-groups：{body}"));
                    assert_eq!(groups.len(), 2, "{id} 空节点仍应保留两个组：{body}");
                    for group in groups {
                        assert!(
                            group
                                .get("proxies")
                                .and_then(serde_yaml::Value::as_sequence)
                                .is_some_and(|proxies| proxies.is_empty()),
                            "{id} 空节点时组 proxies 必须是 []：{group:?}"
                        );
                    }
                }
                "singbox" | "singbox-full" => {
                    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|error| {
                        panic!("{id} 空节点不是合法 JSON：{error}\n{body}")
                    });
                    let tags: Vec<&str> = parsed["outbounds"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(|outbound| outbound["tag"].as_str())
                        .collect();
                    for expected in ["direct", "selector"] {
                        assert!(tags.contains(&expected), "{id} 缺少 {expected}");
                    }
                    // 片段与完整配置都已改用 `action: reject`，不再输出 legacy blocker。
                    assert!(
                        !tags.contains(&"blocker"),
                        "{id} 不应输出 legacy blocker 出站：{tags:?}"
                    );
                    if id == "singbox-full" {
                        for key in ["log", "dns", "inbounds", "route"] {
                            assert!(
                                parsed.get(key).is_some(),
                                "{id} 空节点缺少顶层小节 {key}：{body}"
                            );
                        }
                        assert_singbox_references_resolve(&parsed);
                    }
                }
                "surge" | "surge-full" | "egern" | "surfboard" | "loon" => {
                    assert!(body.contains("[Proxy]"), "{id} 缺少 [Proxy]");
                    assert!(body.contains("[Proxy Group]"), "{id} 缺少 [Proxy Group]");
                    assert!(body.contains("[Rule]"), "{id} 缺少 [Rule]");
                    assert!(
                        body.lines()
                            .last()
                            .unwrap_or_default()
                            .starts_with("FINAL,"),
                        "{id} 缺少 FINAL：{body}"
                    );
                    if id == "surge-full" {
                        assert!(body.contains("[General]"), "{id} 缺少 [General]");
                    }
                }
                "qx" => {
                    for section in ["[server_local]", "[policy]", "[filter_local]"] {
                        assert!(body.contains(section), "qx 缺少 {section}");
                    }
                    assert!(
                        body.lines()
                            .last()
                            .unwrap_or_default()
                            .starts_with("final,"),
                        "qx 缺少 final：{body}"
                    );
                }
                "uri" => assert!(body.is_empty(), "uri 空节点应输出空文本：{body}"),
                "shadowrocket" | "v2ray" => {
                    let decoded = STANDARD
                        .decode(body.trim())
                        .unwrap_or_else(|error| panic!("{id} 空节点不是合法 base64：{error}"));
                    assert!(decoded.is_empty(), "{id} 空节点解码后应为空");
                }
                other => panic!("新增格式 {other} 没有覆盖空结构断言"),
            }
        }
    }

    #[test]
    fn singbox_single_reality_node_has_reality_tls() {
        let nodes = vec![node(
            "单节点-REALITY",
            "vless",
            "tcp",
            "reality",
            443,
            &[
                ("uuid", "11111111-1111-4111-8111-111111111111"),
                ("flow", "xtls-rprx-vision"),
                ("sni", "www.example.com"),
                ("public_key", "public-key-abc"),
                ("short_id", "abcd1234"),
                ("fingerprint", "chrome"),
            ],
        )];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_singbox(&ctx);

        assert_eq!(output.skipped_nodes, 0);
        let parsed: Value = serde_json::from_str(&output.body).expect("必须是合法 JSON");
        let outbounds = parsed["outbounds"].as_array().unwrap();
        let node_outbounds: Vec<&Value> = outbounds
            .iter()
            .filter(|outbound| outbound["type"] == "vless")
            .collect();
        assert_eq!(node_outbounds.len(), 1, "单节点只应生成一条 vless 出站");
        let vless = node_outbounds[0];
        assert_eq!(vless["tag"], "单节点-REALITY");
        assert_eq!(vless["tls"]["enabled"], true);
        assert_eq!(vless["tls"]["server_name"], "www.example.com");
        assert_eq!(vless["tls"]["reality"]["enabled"], true);
        assert_eq!(vless["tls"]["reality"]["public_key"], "public-key-abc");
        assert_eq!(vless["tls"]["reality"]["short_id"], "abcd1234");
        assert_eq!(vless["tls"]["utls"]["fingerprint"], "chrome");
        assert_eq!(vless["flow"], "xtls-rprx-vision");
    }

    #[test]
    fn surge_single_reality_node_emits_reality_parameters() {
        let nodes = vec![node(
            "单节点-REALITY",
            "vless",
            "tcp",
            "reality",
            443,
            &[
                ("uuid", "11111111-1111-4111-8111-111111111111"),
                ("flow", "xtls-rprx-vision"),
                ("sni", "www.example.com"),
                ("public_key", "public-key-abc"),
                ("short_id", "abcd1234"),
            ],
        )];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let output = render_ini(IniFlavor::Surge, &ctx, None);

        assert_eq!(output.skipped_nodes, 0);
        let proxy_section = output.body.split("[Proxy Group]").next().unwrap();
        assert_eq!(
            proxy_section
                .lines()
                .filter(|line| line.contains(" = "))
                .count(),
            1
        );
        assert!(output.body.contains("单节点-REALITY = vless, "));
        assert!(!output.body.contains("tls=true"), "REALITY 不需要 tls=true");
        assert!(output.body.contains("sni=www.example.com"));
        assert!(output.body.contains("reality-public-key=public-key-abc"));
        assert!(output.body.contains("reality-short-id=abcd1234"));
        assert!(!output.body.contains("reality=true"));
        assert_eq!(output.body.lines().last(), Some("FINAL,PROXY"));
    }

    // -----------------------------------------------------------------
    // surge-full：四段齐全的完整 profile
    // -----------------------------------------------------------------

    /// 解析 surge-full 的 `[Proxy]` 段：`name = proto, host, port, k=v, ...` → 字段表。
    ///
    /// 只取 `[Proxy]` 与 `[Proxy Group]` 之间，避免把 `[General]` 的 `key = value` 行
    /// 也算成节点。
    fn surge_proxy_fields(body: &str) -> BTreeMap<String, BTreeMap<String, String>> {
        let proxy_section = body
            .split_once("[Proxy]\n")
            .map(|(_, rest)| rest)
            .and_then(|rest| rest.split_once("\n[Proxy Group]").map(|(proxy, _)| proxy))
            .unwrap_or_else(|| panic!("缺少 [Proxy] / [Proxy Group] 段：{body}"));
        let mut proxies = BTreeMap::new();
        for line in proxy_section.lines().filter(|line| !line.trim().is_empty()) {
            let (name, rest) = line
                .split_once(" = ")
                .unwrap_or_else(|| panic!("节点行格式不对：{line}"));
            let mut parts = rest.split(", ");
            let protocol = parts.next().unwrap_or_default();
            let server = parts.next().unwrap_or_default();
            let port = parts
                .next()
                .unwrap_or_else(|| panic!("节点行缺少端口：{line}"));
            let mut fields = BTreeMap::from([
                ("protocol".to_string(), protocol.to_string()),
                ("server".to_string(), server.to_string()),
                ("port".to_string(), port.to_string()),
            ]);
            for part in parts {
                let (key, value) = part
                    .split_once('=')
                    .unwrap_or_else(|| panic!("字段格式不对：{part}"));
                fields.insert(key.to_string(), value.to_string());
            }
            proxies.insert(name.to_string(), fields);
        }
        proxies
    }

    #[test]
    fn surge_full_has_all_four_sections_and_reuses_the_surge_body() {
        let nodes = full_config_nodes();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = SurgeFullExporter.render(&ctx).unwrap();
        let surge = SurgeExporter.render(&ctx).unwrap();

        assert!(body.starts_with("[General]\n"), "{body}");
        let positions: Vec<usize> = ["[General]\n", "[Proxy]\n", "[Proxy Group]\n", "[Rule]\n"]
            .iter()
            .map(|section| {
                body.find(section)
                    .unwrap_or_else(|| panic!("缺少段落 {section}：{body}"))
            })
            .collect();
        assert!(
            positions.windows(2).all(|pair| pair[0] < pair[1]),
            "段落顺序不对：{positions:?}"
        );

        assert!(body.contains("loglevel = notify"), "{body}");
        assert!(body.contains("dns-server = 223.5.5.5, 1.1.1.1"), "{body}");
        assert!(
            body.contains("proxy-test-url = http://www.gstatic.com/generate_204"),
            "{body}"
        );

        // 节点行、分组、规则与 ?target=surge 共用同一份正文，没有第二份映射。
        assert_eq!(
            body.strip_prefix(SURGE_GENERAL_SECTION).unwrap(),
            surge,
            "surge-full 的正文必须与 surge 逐字节一致"
        );
        let proxies = surge_proxy_fields(&body);
        assert_eq!(proxies.len(), nodes.len());
        assert!(
            body.contains("PROXY = select, AUTO, 香港, 日本, 美国, 其他, DIRECT"),
            "{body}"
        );
        assert!(
            body.contains("AUTO = url-test, 香港-REALITY, 日本-WS-TLS, 美国-VMess, 其他-SS"),
            "{body}"
        );
        assert!(body.contains("GEOIP,CN,DIRECT"), "{body}");
        assert_eq!(body.lines().last(), Some("FINAL,PROXY"));

        assert_eq!(SurgeFullExporter.id(), "surge-full");
        assert_eq!(
            SurgeFullExporter.content_type(),
            "text/plain; charset=utf-8"
        );
    }

    #[test]
    fn surge_full_single_node_keeps_four_sections_and_final() {
        let nodes = vec![fixtures().remove(0)];
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = SurgeFullExporter.render(&ctx).unwrap();

        let proxies = surge_proxy_fields(&body);
        assert_eq!(proxies.len(), 1);
        assert!(proxies.contains_key("香港-REALITY"));
        assert!(
            body.contains("PROXY = select, AUTO, 香港, DIRECT"),
            "{body}"
        );
        assert!(body.contains("[Proxy]\n香港-REALITY = vless, "), "{body}");
        assert_eq!(body.lines().last(), Some("FINAL,PROXY"));
    }

    /// 无节点也必须是能导入的最小 profile，而不是空文件。
    #[test]
    fn surge_full_without_nodes_is_still_an_importable_profile() {
        let nodes: Vec<SubNode> = Vec::new();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = SurgeFullExporter.render(&ctx).unwrap();

        for section in ["[General]", "[Proxy]", "[Proxy Group]", "[Rule]"] {
            assert!(body.contains(section), "缺少段落 {section}：{body}");
        }
        assert!(body.contains("[Proxy]\n\n[Proxy Group]"), "{body}");
        assert!(body.contains("PROXY = select, DIRECT"), "{body}");
        assert!(!body.contains("AUTO = url-test"), "{body}");
        assert!(body.contains("loglevel = notify"), "{body}");
        assert!(body.contains("GEOIP,CN,DIRECT"), "{body}");
        assert_eq!(body.lines().last(), Some("FINAL,PROXY"));
    }

    /// 与 clash 的 proxies 逐字段一致：server / port / password / uuid / sni。
    #[test]
    fn surge_full_matches_clash_field_by_field() {
        let nodes = full_config_nodes();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);

        let clash: serde_yaml::Value =
            serde_yaml::from_str(&ClashExporter.render(&ctx).unwrap()).unwrap();
        let body = SurgeFullExporter.render(&ctx).unwrap();
        let proxies = surge_proxy_fields(&body);

        for proxy in clash["proxies"].as_sequence().unwrap() {
            let name = proxy["name"].as_str().unwrap();
            let fields = proxies
                .get(name)
                .unwrap_or_else(|| panic!("surge-full 缺少节点 {name}：{proxies:?}"));
            assert_eq!(
                fields["server"],
                proxy["server"].as_str().unwrap(),
                "{name} 的 server 与 clash 不一致"
            );
            assert_eq!(
                fields["port"],
                proxy["port"].as_u64().unwrap().to_string(),
                "{name} 的 port 与 clash 不一致"
            );
            match proxy["type"].as_str().unwrap() {
                "vless" | "vmess" => assert_eq!(
                    fields["username"],
                    proxy["uuid"].as_str().unwrap(),
                    "{name} 的 uuid 与 clash 不一致"
                ),
                "trojan" | "ss" => assert_eq!(
                    fields["password"],
                    proxy["password"].as_str().unwrap(),
                    "{name} 的 password 与 clash 不一致"
                ),
                other => panic!("未覆盖的协议 {other}"),
            }
            if proxy["type"].as_str() == Some("ss") {
                assert_eq!(
                    fields["encrypt-method"],
                    proxy["cipher"].as_str().unwrap(),
                    "{name} 的 method 与 clash 不一致"
                );
            }
            let sni = proxy["servername"]
                .as_str()
                .or_else(|| proxy["sni"].as_str());
            if let Some(sni) = sni {
                assert_eq!(
                    fields.get("sni").map(String::as_str),
                    Some(sni),
                    "{name} 的 sni 与 clash 不一致"
                );
            }
        }
    }

    /// INI 的节点名转义：逗号会截断字段、等号会成为键值分隔，换行/制表会破行。
    /// 转义后节点名与组内引用必须逐字节一致。
    #[test]
    fn surge_full_escapes_ini_special_characters_in_node_names() {
        let names = [
            "香港, 01",
            "美国 = 主力",
            "日本\t制表",
            "美国\n换行",
            "带\"引号\"和: 井号#",
        ];
        let nodes: Vec<SubNode> = names
            .iter()
            .enumerate()
            .map(|(index, name)| {
                node(
                    name,
                    "vless",
                    "tcp",
                    "tls",
                    443 + index as u16,
                    &[
                        ("uuid", "11111111-1111-4111-8111-111111111111"),
                        ("sni", "example.com"),
                    ],
                )
            })
            .collect();
        let rules = default_rules();
        let ctx = sub_context(&nodes, &rules);
        let body = SurgeFullExporter.render(&ctx).unwrap();

        let expected: Vec<String> = names.iter().map(|name| ini_name(name)).collect();
        let proxies = surge_proxy_fields(&body);
        assert_eq!(
            proxies.len(),
            names.len(),
            "特殊字符节点名把节点行截断了：{body}"
        );
        // 每个节点名都按 `ini_name` 的规则转义后出现在 `[Proxy]` 里。
        for name in &expected {
            assert!(proxies.contains_key(name), "缺少节点 {name}：{body}");
        }

        // 组内成员引用的是同一套转义后的名字。
        let auto_line = format!("AUTO = url-test, {}", expected.join(", "));
        assert!(body.contains(&auto_line), "{body}");
        assert!(body.contains("美国 ＝ 主力"), "{body}");
        assert!(body.contains("美国 换行"), "{body}");
        assert!(!body.contains("美国 = 主力"), "{body}");
    }

    // -----------------------------------------------------------------
    // 对外端口（public_port）：只改订阅展示，不改监听
    // -----------------------------------------------------------------

    /// 固定单节点：金标准输出要求它不随测试数据漂移。
    fn golden_nodes() -> Vec<SubNode> {
        vec![node(
            "golden-node",
            "vless",
            "ws",
            "tls",
            443,
            &[
                ("uuid", "11111111-1111-4111-8111-111111111111"),
                ("sni", "example.com"),
                ("path", "/ws"),
                ("host", "cdn.example.com"),
            ],
        )]
    }

    fn golden_subscription() -> String {
        let nodes = golden_nodes();
        let rules = vec!["MATCH,PROXY".to_string()];
        let ctx = sub_context(&nodes, &rules);
        let mut out = String::new();
        for exporter in exporters() {
            let body = exporter
                .render(&ctx)
                .unwrap_or_else(|error| panic!("{} 渲染失败：{error}", exporter.id()));
            out.push_str(&format!("=== {} ===\n{body}\n", exporter.id()));
        }
        out
    }

    /// 金标准：`public_port = NULL` 时所有导出格式必须与引入该字段前逐字节一致。
    #[test]
    fn public_port_null_is_byte_identical_to_the_golden_output() {
        const GOLDEN: &str = include_str!("../testdata/subscribe_golden_public_port_null.txt");
        assert_eq!(golden_subscription(), GOLDEN);
    }

    /// 每个导出格式都必须使用对外端口，而不是监听端口。
    #[test]
    fn public_port_overrides_the_port_in_every_exporter() {
        let mut nodes = golden_nodes();
        nodes[0].public_port = Some(40001);
        let rules = vec!["MATCH,PROXY".to_string()];
        let ctx = sub_context(&nodes, &rules);

        for exporter in exporters() {
            let id = exporter.id();
            let mut body = exporter
                .render(&ctx)
                .unwrap_or_else(|error| panic!("{id} 渲染失败：{error}"));
            // shadowrocket / v2ray 是 base64 包裹的 URI 列表，先解码再断言。
            if matches!(id, "shadowrocket" | "v2ray") {
                body = String::from_utf8(STANDARD.decode(body).unwrap()).unwrap();
            }
            assert!(
                body.contains("40001"),
                "{id} 必须输出对外端口 40001：{body}"
            );
            assert!(!body.contains("443"), "{id} 不应再输出监听端口 443：{body}");
        }
    }

    #[test]
    fn public_port_is_read_from_the_node_and_invalid_values_fall_back() {
        let raw = fragment_node(
            "public-1",
            "NAT-节点",
            "vless",
            "tcp",
            "none",
            443,
            json!({
                "settings": {"clients": [], "decryption": "none"},
                "stream": {"network": "tcp", "security": "none"}
            }),
        );
        let mut raw = raw;
        raw.public_port = Some(40001);
        let sub = SubNode::from_node(&raw, "203.0.113.10", "user-1", "secret").unwrap();
        assert_eq!(sub.port, 443, "监听端口保持原值");
        assert_eq!(sub.effective_port(), 40001);

        // NULL = 与监听端口相同。
        raw.public_port = None;
        let sub = SubNode::from_node(&raw, "203.0.113.10", "user-1", "secret").unwrap();
        assert_eq!(sub.effective_port(), 443);

        // 脏值回落到监听端口，而不是把节点从订阅里丢掉。
        for invalid in [0_i64, -1, 65_536] {
            raw.public_port = Some(invalid);
            let sub = SubNode::from_node(&raw, "203.0.113.10", "user-1", "secret")
                .expect("非法对外端口不能让节点从订阅里消失");
            assert_eq!(sub.effective_port(), 443, "非法值 {invalid} 应回落");
        }
    }

    fn fragment_node(
        id: &str,
        name: &str,
        protocol: &str,
        transport: &str,
        security: &str,
        port: i64,
        config: Value,
    ) -> Node {
        Node {
            id: id.into(),
            server_id: "server-1".into(),
            tag: format!("{protocol}-{id}"),
            name: name.into(),
            protocol: protocol.into(),
            transport: transport.into(),
            security: security.into(),
            port,
            public_port: None,
            config_json: config.to_string(),
            enabled: 1,
            created_at: 1,
            cert_id: None,
            bandwidth_kbps: None,
            tags: "[]".to_string(),
            region: None,
        }
    }

    // -----------------------------------------------------------------------
    // 订阅模板（迁移 0052）
    // -----------------------------------------------------------------------

    fn template_nodes() -> Vec<SubNode> {
        let mut hk = node(
            "香港-1",
            "vless",
            "tcp",
            "reality",
            443,
            &[
                ("uuid", "11111111-1111-4111-8111-111111111111"),
                ("public_key", "public-key-abc"),
            ],
        );
        hk.tags = vec!["香港".into(), "中转".into()];
        hk.region = Some("HK".into());
        let mut jp = node(
            "日本-1",
            "trojan",
            "ws",
            "tls",
            8443,
            &[("password", "22222222-2222-4222-8222-222222222222")],
        );
        jp.tags = vec!["日本".into()];
        jp.region = Some("JP".into());
        vec![hk, jp]
    }

    fn template_groups() -> Vec<SubscriptionGroup> {
        vec![
            SubscriptionGroup {
                name: "节点选择".into(),
                kind: GroupKind::Select,
                filters: vec![GroupFilter {
                    tags: vec!["香港".into()],
                    regions: vec!["HK".into()],
                    protocols: vec!["vless".into()],
                    ..Default::default()
                }],
                include_auto: true,
                interval: None,
                strategy: None,
            },
            SubscriptionGroup {
                name: "自动选择".into(),
                kind: GroupKind::UrlTest,
                filters: vec![GroupFilter::default()],
                include_auto: false,
                interval: Some(120),
                strategy: None,
            },
        ]
    }

    /// `groups = None` 与空的 `GroupPlan` 必须逐字节相等：模板不存在或组全不命中时，
    /// 所有导出格式的输出都必须与升级前完全一致。
    #[test]
    fn empty_group_plan_renders_byte_identical_to_no_plan() {
        let nodes = fixtures();
        let rules = vec!["MATCH,PROXY".to_string()];
        let empty = GroupPlan::default();
        for exporter in exporters() {
            let legacy = exporter
                .render(&sub_context(&nodes, &rules))
                .expect("legacy 渲染失败");
            let ctx = SubContext {
                nodes: &nodes,
                user_label: "alice",
                traffic: None,
                rules: &rules,
                groups: Some(&empty),
            };
            let planned = exporter.render(&ctx).expect("空计划渲染失败");
            assert_eq!(
                legacy,
                planned,
                "{} 空计划必须回落硬编码分组",
                exporter.id()
            );
        }
    }

    #[test]
    fn template_groups_replace_clash_groups_and_remap_rule_policies() {
        let nodes = template_nodes();
        let plan = plan_groups(&template_groups(), &nodes);
        let rules = vec![
            "GEOIP,CN,DIRECT".to_string(),
            "DOMAIN-SUFFIX,example.com,日本".to_string(),
            "MATCH,PROXY".to_string(),
        ];
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: Some(&plan),
        };
        let yaml = ClashExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).expect("合法 YAML");
        let groups = parsed["proxy-groups"].as_sequence().expect("proxy-groups");
        assert_eq!(groups.len(), 2, "{yaml}");
        assert_eq!(groups[0]["name"], "节点选择");
        assert_eq!(groups[0]["type"], "select");
        let members: Vec<&str> = groups[0]["proxies"]
            .as_sequence()
            .unwrap()
            .iter()
            .map(|member| member.as_str().unwrap())
            .collect();
        assert_eq!(members, vec!["自动选择", "香港-1", "DIRECT"]);
        assert_eq!(groups[1]["name"], "自动选择");
        assert_eq!(groups[1]["type"], "url-test");
        assert_eq!(groups[1]["interval"], 120);
        let auto_members: Vec<&str> = groups[1]["proxies"]
            .as_sequence()
            .unwrap()
            .iter()
            .map(|member| member.as_str().unwrap())
            .collect();
        assert_eq!(auto_members, vec!["香港-1", "日本-1"]);

        // 规则：DIRECT 保留；引用了模板里不存在的组（日本）→ 第一个 select 组；
        // MATCH,PROXY 同样映射。
        let rules: Vec<&str> = parsed["rules"]
            .as_sequence()
            .unwrap()
            .iter()
            .map(|rule| rule.as_str().unwrap())
            .collect();
        assert_eq!(
            rules,
            vec![
                "GEOIP,CN,DIRECT",
                "DOMAIN-SUFFIX,example.com,节点选择",
                "MATCH,节点选择"
            ]
        );
    }

    #[test]
    fn template_groups_drive_mihomo_with_flow_members_and_rules() {
        let nodes = template_nodes();
        let plan = plan_groups(&template_groups(), &nodes);
        let rules = vec!["GEOIP,CN,DIRECT".to_string(), "MATCH,PROXY".to_string()];
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: Some(&plan),
        };
        let yaml = MihomoExporter.render(&ctx).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
        let groups = parsed["proxy-groups"].as_sequence().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["name"], "节点选择");
        assert_eq!(
            groups[0]["proxies"].clone(),
            serde_yaml::from_str::<serde_yaml::Value>("[\"自动选择\", \"香港-1\", \"DIRECT\"]")
                .unwrap()
        );
        assert_eq!(groups[1]["interval"], 120);
        let rules: Vec<&str> = parsed["rules"]
            .as_sequence()
            .unwrap()
            .iter()
            .map(|rule| rule.as_str().unwrap())
            .collect();
        assert_eq!(rules, vec!["GEOIP,CN,DIRECT", "MATCH,节点选择"]);
    }

    /// 所有组都不命中 → 渲染层回落硬编码分组，不是输出空 proxy-groups。
    #[test]
    fn all_groups_empty_falls_back_to_hardcoded_groups() {
        let nodes = template_nodes();
        let groups = vec![SubscriptionGroup {
            name: "韩国".into(),
            kind: GroupKind::Select,
            filters: vec![GroupFilter {
                tags: vec!["韩国".into()],
                regions: vec![],
                protocols: vec![],
                ..Default::default()
            }],
            include_auto: false,
            interval: None,
            strategy: None,
        }];
        let plan = plan_groups(&groups, &nodes);
        assert!(plan.is_empty());
        assert!(!plan.warnings.is_empty());
        let rules = vec!["MATCH,PROXY".to_string()];
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: Some(&plan),
        };
        let legacy = ClashExporter.render(&sub_context(&nodes, &rules)).unwrap();
        assert_eq!(ClashExporter.render(&ctx).unwrap(), legacy);
        assert!(legacy.contains("name: \"PROXY\""), "{legacy}");
    }

    /// 只有 url-test 组时，兜底规则指向第一个组，而不是引用不存在的 PROXY。
    #[test]
    fn pure_url_test_template_points_rules_at_the_first_group() {
        let nodes = template_nodes();
        let groups = vec![SubscriptionGroup {
            name: "自动选择".into(),
            kind: GroupKind::UrlTest,
            filters: vec![GroupFilter::default()],
            include_auto: false,
            interval: None,
            strategy: None,
        }];
        let plan = plan_groups(&groups, &nodes);
        let rules = vec!["MATCH,PROXY".to_string()];
        let ctx = SubContext {
            nodes: &nodes,
            user_label: "alice",
            traffic: None,
            rules: &rules,
            groups: Some(&plan),
        };
        let yaml = ClashExporter.render(&ctx).unwrap();
        assert!(yaml.contains("MATCH,自动选择"), "{yaml}");
    }

    // -----------------------------------------------------------------------
    // 第二轮：fallback / load-balance / 排除条件 / 多格式
    // -----------------------------------------------------------------------

    fn new_kind_groups() -> Vec<SubscriptionGroup> {
        vec![
            SubscriptionGroup {
                name: "节点选择".into(),
                kind: GroupKind::Select,
                filters: vec![GroupFilter::default()],
                include_auto: false,
                interval: None,
                strategy: None,
            },
            SubscriptionGroup {
                name: "故障转移".into(),
                kind: GroupKind::Fallback,
                filters: vec![GroupFilter {
                    regions: vec!["HK".into()],
                    ..Default::default()
                }],
                include_auto: false,
                interval: Some(60),
                strategy: None,
            },
            SubscriptionGroup {
                name: "负载均衡".into(),
                kind: GroupKind::LoadBalance,
                filters: vec![GroupFilter {
                    regions: vec!["JP".into()],
                    ..Default::default()
                }],
                include_auto: false,
                interval: Some(120),
                strategy: Some(LoadBalanceStrategy::RoundRobin),
            },
        ]
    }

    fn template_ctx<'a>(
        plan: &'a GroupPlan,
        nodes: &'a [SubNode],
        rules: &'a [String],
    ) -> SubContext<'a> {
        SubContext {
            nodes,
            user_label: "alice",
            traffic: None,
            rules,
            groups: Some(plan),
        }
    }

    /// 四种新组类型在 clash / mihomo / stash 里的 YAML 表达。
    #[test]
    fn new_group_kinds_render_in_clash_mihomo_and_stash() {
        let nodes = template_nodes();
        let plan = plan_groups(&new_kind_groups(), &nodes);
        let rules = vec!["GEOIP,CN,DIRECT".to_string(), "MATCH,PROXY".to_string()];
        let ctx = template_ctx(&plan, &nodes, &rules);

        for id in ["clash", "mihomo", "stash"] {
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let yaml = body.strip_prefix("# stash\n").unwrap_or(&body);
            let parsed: serde_yaml::Value = serde_yaml::from_str(yaml)
                .unwrap_or_else(|error| panic!("{id} 不是合法 YAML：{error}\n{body}"));
            let groups = parsed["proxy-groups"].as_sequence().unwrap();
            let names: Vec<&str> = groups
                .iter()
                .filter_map(|group| group["name"].as_str())
                .collect();
            assert_eq!(names, vec!["节点选择", "故障转移", "负载均衡"], "{id}");

            assert_eq!(groups[0]["type"].as_str(), Some("select"), "{id}");
            assert_eq!(
                yaml_strings(&groups[0]["proxies"]),
                vec!["香港-1", "日本-1", "DIRECT"],
                "{id}"
            );

            assert_eq!(groups[1]["type"].as_str(), Some("fallback"), "{id}");
            assert_eq!(groups[1]["interval"].as_i64(), Some(60), "{id}");
            assert_eq!(yaml_strings(&groups[1]["proxies"]), vec!["香港-1"], "{id}");

            assert_eq!(groups[2]["type"].as_str(), Some("load-balance"), "{id}");
            assert_eq!(groups[2]["strategy"].as_str(), Some("round-robin"), "{id}");
            assert_eq!(groups[2]["interval"].as_i64(), Some(120), "{id}");
            assert_eq!(yaml_strings(&groups[2]["proxies"]), vec!["日本-1"], "{id}");

            assert_eq!(
                yaml_strings(&parsed["rules"]),
                vec!["GEOIP,CN,DIRECT", "MATCH,节点选择"],
                "{id} 的规则必须指向模板里真实存在的组"
            );
        }
    }

    /// Surge / surge-full：`select` / `fallback` / `load-balance` 的 INI 语法。
    #[test]
    fn new_group_kinds_render_in_surge_and_surge_full() {
        let nodes = template_nodes();
        let plan = plan_groups(&new_kind_groups(), &nodes);
        let rules = vec!["GEOIP,CN,DIRECT".to_string(), "MATCH,PROXY".to_string()];
        let ctx = template_ctx(&plan, &nodes, &rules);

        let surge = SurgeExporter.render(&ctx).unwrap();
        let group_section = surge
            .split_once("[Proxy Group]\n")
            .and_then(|(_, rest)| rest.split_once("\n[Rule]"))
            .map(|(groups, _)| groups)
            .unwrap_or_else(|| panic!("缺少 [Proxy Group]：{surge}"));
        let group_lines: Vec<&str> = group_section
            .lines()
            .filter(|line| !line.trim().is_empty())
            .collect();
        assert_eq!(
            group_lines,
            vec![
                "节点选择 = select, 香港-1, 日本-1, DIRECT",
                "故障转移 = fallback, 香港-1, url=http://www.gstatic.com/generate_204, interval=60",
                "负载均衡 = load-balance, 日本-1, url=http://www.gstatic.com/generate_204, interval=120",
            ],
            "{surge}"
        );
        assert_eq!(surge.lines().last(), Some("FINAL,节点选择"));
        assert!(surge.contains("GEOIP,CN,DIRECT"), "{surge}");

        let full = SurgeFullExporter.render(&ctx).unwrap();
        assert!(full.starts_with("[General]\n"), "{full}");
        assert_eq!(
            full.strip_prefix(SURGE_GENERAL_SECTION).unwrap(),
            surge,
            "surge-full 的正文必须与 surge 逐字节一致"
        );
    }

    /// sing-box：selector / urltest / fallback；load-balance 用 urltest 近似。
    #[test]
    fn new_group_kinds_render_in_singbox_and_singbox_full() {
        let nodes = template_nodes();
        let plan = plan_groups(&new_kind_groups(), &nodes);
        let rules = vec!["GEOIP,CN,DIRECT".to_string(), "MATCH,PROXY".to_string()];
        let ctx = template_ctx(&plan, &nodes, &rules);

        for id in ["singbox", "singbox-full"] {
            let body = find_exporter(id).unwrap().render(&ctx).unwrap();
            let parsed: Value = serde_json::from_str(&body)
                .unwrap_or_else(|error| panic!("{id} 不是合法 JSON：{error}\n{body}"));
            let outbounds = parsed["outbounds"].as_array().unwrap();
            let by_tag = |tag: &str| {
                outbounds
                    .iter()
                    .find(|outbound| outbound["tag"].as_str() == Some(tag))
                    .unwrap_or_else(|| panic!("{id} 缺少出站 {tag}：{body}"))
            };
            assert_eq!(by_tag("节点选择")["type"], "selector", "{id}");
            assert_eq!(
                by_tag("节点选择")["outbounds"].as_array().map(Vec::len),
                Some(3),
                "{id}"
            );
            assert_eq!(by_tag("故障转移")["type"], "fallback", "{id}");
            assert_eq!(by_tag("故障转移")["outbounds"][0], "香港-1", "{id}");
            assert_eq!(by_tag("故障转移")["interval"], "60s", "{id}");
            // sing-box 没有 load-balance：近似成 urltest。
            assert_eq!(by_tag("负载均衡")["type"], "urltest", "{id}");
            assert_eq!(by_tag("负载均衡")["outbounds"][0], "日本-1", "{id}");
            assert_eq!(by_tag("负载均衡")["interval"], "120s", "{id}");
            // 兜底 selector 指向第一个 select 组，规则也指向它。
            assert_eq!(by_tag("selector")["default"], "节点选择", "{id}");
            assert_eq!(parsed["route"]["final"], "节点选择", "{id}");
            // 片段与完整配置都面向 sing-box 1.12+：GEOIP 规则改写成 rule_set 引用
            // （不是写成非法的 legacy geoip 字段），但仍然保留 direct 规则。
            assert!(
                parsed["route"]["rules"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|rule| rule.get("geoip").is_none()),
                "{id} 不应输出 legacy geoip 规则：{body}"
            );
            assert!(
                parsed["route"]["rules"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|rule| rule["rule_set"] == json!(["geoip-cn"])
                        && rule["outbound"] == "direct"),
                "{id} 的默认 GEOIP 规则丢失：{body}"
            );
            if id == "singbox-full" {
                assert_singbox_references_resolve(&parsed);
            }
        }

        // 近似行为本身要能在计划里看到 warning（预览接口返回的就是它）。
        let filtered = plan_for_format(&plan, "singbox");
        assert!(
            filtered
                .warnings
                .iter()
                .any(|warning| warning.contains("urltest")),
            "{:?}",
            filtered.warnings
        );
    }

    /// Surge 无法表达 `load-balance + consistent-hashing`：跳过该组，回落内置分组。
    #[test]
    fn surge_skips_consistent_hashing_and_falls_back_to_builtin_groups() {
        let nodes = template_nodes();
        let groups = vec![SubscriptionGroup {
            name: "一致哈希".into(),
            kind: GroupKind::LoadBalance,
            filters: vec![GroupFilter::default()],
            include_auto: false,
            interval: None,
            strategy: Some(LoadBalanceStrategy::ConsistentHashing),
        }];
        let plan = plan_groups(&groups, &nodes);
        let rules = vec!["MATCH,PROXY".to_string()];
        let ctx = template_ctx(&plan, &nodes, &rules);
        let body = SurgeExporter.render(&ctx).unwrap();

        assert!(
            !body.contains("一致哈希"),
            "无法表达的组不能出现在配置里：{body}"
        );
        assert!(
            body.contains("PROXY = select,"),
            "唯一组被跳过时必须回落内置分组：{body}"
        );
        assert_eq!(body.lines().last(), Some("FINAL,PROXY"), "{body}");

        // warning 由 plan_for_format 生成，预览接口原样返回。
        let filtered = plan_for_format(&plan, "surge");
        assert!(filtered.is_empty());
        assert!(
            filtered
                .warnings
                .iter()
                .any(|warning| warning.contains("一致哈希")
                    && warning.contains("load-balance")
                    && warning.contains("surge")),
            "{:?}",
            filtered.warnings
        );
        assert!(
            filtered
                .warnings
                .iter()
                .any(|warning| warning.contains("回落到内置分组")),
            "{:?}",
            filtered.warnings
        );
    }

    /// 组顺序 = 输出顺序：交换声明顺序后，三种 YAML/INI/JSON 输出同步改变。
    #[test]
    fn group_order_follows_the_template_order_after_reordering() {
        let nodes = template_nodes();
        let mut groups = new_kind_groups();
        groups.swap(0, 1);
        let plan = plan_groups(&groups, &nodes);
        let rules = vec!["MATCH,节点选择".to_string()];
        let ctx = template_ctx(&plan, &nodes, &rules);

        let clash: serde_yaml::Value =
            serde_yaml::from_str(&ClashExporter.render(&ctx).unwrap()).unwrap();
        let clash_names: Vec<&str> = clash["proxy-groups"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|group| group["name"].as_str())
            .collect();
        assert_eq!(clash_names, vec!["故障转移", "节点选择", "负载均衡"]);

        let surge = SurgeExporter.render(&ctx).unwrap();
        let surge_names: Vec<&str> = surge
            .split_once("[Proxy Group]\n")
            .and_then(|(_, rest)| rest.split_once("\n[Rule]"))
            .map(|(groups, _)| groups)
            .unwrap()
            .lines()
            .filter(|line| line.contains(" = "))
            .map(|line| line.split_once(" = ").unwrap().0)
            .collect();
        assert_eq!(surge_names, vec!["故障转移", "节点选择", "负载均衡"]);

        let singbox: Value = serde_json::from_str(&SingboxExporter.render(&ctx).unwrap()).unwrap();
        let tags: Vec<&str> = singbox["outbounds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|outbound| outbound["tag"].as_str())
            .collect();
        let positions: Vec<usize> = ["故障转移", "节点选择", "负载均衡"]
            .iter()
            .map(|name| {
                tags.iter()
                    .position(|tag| tag == name)
                    .unwrap_or_else(|| panic!("缺少出站 {name}：{tags:?}"))
            })
            .collect();
        assert!(
            positions.windows(2).all(|pair| pair[0] < pair[1]),
            "sing-box 组顺序必须与模板一致：{positions:?}"
        );
    }

    // -----------------------------------------------------------------------
    // 第三轮：surfboard / loon / egern 接入模板
    // -----------------------------------------------------------------------

    /// 第三轮模板：`select`（include_auto）+ `fallback` + 一致性哈希 `load-balance`。
    ///
    /// 三种新格式对 `consistent-hashing` 都表达不了，所以每个格式的测试都会看到
    /// 「跳过 + warning」，同时 `select` 的自动组成员必须仍然指向存在的组。
    fn round_three_groups(strategy: LoadBalanceStrategy) -> Vec<SubscriptionGroup> {
        vec![
            SubscriptionGroup {
                name: "节点选择".into(),
                kind: GroupKind::Select,
                filters: vec![GroupFilter::default()],
                include_auto: true,
                interval: None,
                strategy: None,
            },
            SubscriptionGroup {
                name: "故障转移".into(),
                kind: GroupKind::Fallback,
                filters: vec![GroupFilter {
                    regions: vec!["HK".into()],
                    ..Default::default()
                }],
                include_auto: false,
                interval: Some(60),
                strategy: None,
            },
            SubscriptionGroup {
                name: "负载均衡".into(),
                kind: GroupKind::LoadBalance,
                filters: vec![GroupFilter::default()],
                include_auto: false,
                interval: Some(90),
                strategy: Some(strategy),
            },
        ]
    }

    fn ini_group_lines(body: &str) -> Vec<&str> {
        body.split_once("[Proxy Group]\n")
            .and_then(|(_, rest)| rest.split_once("\n[Rule]"))
            .map(|(groups, _)| {
                groups
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .collect()
            })
            .unwrap_or_else(|| panic!("缺少 [Proxy Group]：{body}"))
    }

    /// Surfboard：`select` / `fallback` 写成 Surfboard 的 INI 语法；
    /// `load-balance` 只有随机分配，属于「无法表达」→ 跳过 + warning。
    #[test]
    fn surfboard_wires_templates_and_skips_load_balance() {
        let nodes = template_nodes();
        let plan = plan_groups(&round_three_groups(LoadBalanceStrategy::RoundRobin), &nodes);
        let rules = vec!["GEOIP,CN,DIRECT".to_string(), "MATCH,PROXY".to_string()];
        let ctx = template_ctx(&plan, &nodes, &rules);
        let body = SurfboardExporter.render(&ctx).unwrap();

        assert_eq!(
            ini_group_lines(&body),
            vec![
                "节点选择 = select, 故障转移, 香港-1, 日本-1, DIRECT",
                "故障转移 = fallback, 香港-1, url=http://www.gstatic.com/generate_204, interval=60",
            ],
            "{body}"
        );
        assert!(
            !body.contains("load-balance"),
            "Surfboard 表达不了 load-balance，不能输出该组：{body}"
        );
        assert_eq!(body.lines().last(), Some("FINAL,节点选择"), "{body}");

        let filtered = plan_for_format(&plan, "surfboard");
        assert!(
            filtered.warnings.iter().any(|warning| {
                warning.contains("负载均衡")
                    && warning.contains("load-balance")
                    && warning.contains("surfboard")
            }),
            "{:?}",
            filtered.warnings
        );
    }

    /// Loon：轮询 `load-balance` 用 `algorithm=Round-Robin` 精确表达；
    /// 一致性哈希没有对应算法 → 跳过，且 `select` 的自动组成员同步移除。
    #[test]
    fn loon_wires_templates_with_explicit_round_robin() {
        let nodes = template_nodes();
        let plan = plan_groups(&round_three_groups(LoadBalanceStrategy::RoundRobin), &nodes);
        let rules = vec!["MATCH,PROXY".to_string()];
        let ctx = template_ctx(&plan, &nodes, &rules);
        let body = LoonExporter.render(&ctx).unwrap();

        assert_eq!(
            ini_group_lines(&body),
            vec![
                "节点选择 = select, 故障转移, 香港-1, 日本-1, DIRECT",
                "故障转移 = fallback, 香港-1, url=http://www.gstatic.com/generate_204, interval=60",
                "负载均衡 = load-balance, 香港-1, 日本-1, url=http://www.gstatic.com/generate_204, interval=90, algorithm=Round-Robin",
            ],
            "{body}"
        );
        assert_eq!(body.lines().last(), Some("FINAL,节点选择"), "{body}");

        // 一致性哈希：组被跳过；select 之前把「负载均衡」当自动组，必须一起移除。
        let hash_plan = plan_groups(
            &round_three_groups(LoadBalanceStrategy::ConsistentHashing),
            &nodes,
        );
        let ctx = template_ctx(&hash_plan, &nodes, &rules);
        let body = LoonExporter.render(&ctx).unwrap();
        assert!(!body.contains("负载均衡"), "{body}");
        assert!(
            ini_group_lines(&body)[0]
                .contains("节点选择 = select, 故障转移, 香港-1, 日本-1, DIRECT"),
            "自动组被跳过时不能留下悬空引用：{body}"
        );
        let filtered = plan_for_format(&hash_plan, "loon");
        assert!(
            filtered.warnings.iter().any(|warning| {
                warning.contains("负载均衡") && warning.contains("load-balance")
            }),
            "{:?}",
            filtered.warnings
        );
    }

    /// Egern：Surge 兼容 profile，分组能力与 Surge 相同（一致性哈希跳过）。
    #[test]
    fn egern_wires_templates_with_surge_compatible_groups() {
        let nodes = template_nodes();
        let plan = plan_groups(
            &round_three_groups(LoadBalanceStrategy::ConsistentHashing),
            &nodes,
        );
        let rules = vec!["MATCH,PROXY".to_string()];
        let ctx = template_ctx(&plan, &nodes, &rules);

        let egern = EgernExporter.render(&ctx).unwrap();
        let surge = SurgeExporter.render(&ctx).unwrap();
        assert_eq!(
            egern.strip_prefix(EGERN_HEADER).unwrap(),
            surge,
            "Egern 复用 Surge 正文，分组表达不能漂移"
        );
        assert!(egern.contains("故障转移 = fallback"), "{egern}");
        assert!(
            !egern.contains("负载均衡"),
            "一致性哈希在 Egern/Surge 里必须跳过：{egern}"
        );
        assert_eq!(egern.lines().last(), Some("FINAL,节点选择"), "{egern}");
    }

    /// QX / Shadowrocket / V2Ray 仍不接模板：有模板与无模板的输出逐字节一致。
    #[test]
    fn formats_without_template_support_stay_byte_identical() {
        let nodes = template_nodes();
        let plan = plan_groups(&round_three_groups(LoadBalanceStrategy::RoundRobin), &nodes);
        let rules = vec!["MATCH,PROXY".to_string()];
        let legacy = sub_context(&nodes, &rules);
        let planned = template_ctx(&plan, &nodes, &rules);
        for id in ["qx", "shadowrocket", "v2ray", "uri"] {
            let exporter = find_exporter(id).unwrap();
            assert_eq!(
                exporter.render(&legacy).unwrap(),
                exporter.render(&planned).unwrap(),
                "{id} 本轮不支持模板分组，输出必须保持原样"
            );
        }
    }
}
