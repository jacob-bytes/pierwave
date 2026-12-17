//! 真实 Xray 矩阵验证辅助程序（只被 `scripts/verify-xray.sh` 调用）。
//!
//! 这个模块编进 `pierwave-master`，通过 `pierwave-master verify-xray <子命令>`
//! 暴露；因此 bootstrap 只需要下载脚本 + 一个 master 二进制，不再需要源码树、
//! cargo 或单独的 example 构建。`crates/domain/examples/verify_xray_matrix.rs`
//! 仍保留为同一份实现的轻量入口（旧命令继续可用）。
//!
//! 子命令：
//!   combos
//!       按 `xray::combination_supported` 打印当前支持的
//!       `protocol transport security`（每行一个）。
//!   case --out-dir DIR --protocol P --transport T --security S ...
//!       用真实的 `xray::build_config_checked_with_certs` 生成服务端配置；
//!       用真实的 `subscribe` 渲染 `uri` / `v2ray` 两种订阅；
//!       再从这两份**渲染后的订阅文本**解析出 Xray 客户端配置。
//!   client-case --out-dir DIR --client-port N (其余参数同 case)
//!       生成同一份服务端配置，并用真实的 `mihomo` / `singbox-full`
//!       导出器写出订阅；只把订阅里的本地入站端口改成 N，供真实客户端实跑。
//!
//! 除了 `build_case` 内的测试专用适配（node inbound 绑定 127.0.0.1、覆盖
//! api 端口、`--allow-local-target` 时移除生成器内置的私网拦截规则），
//! 服务端 inbound 的每个字段都来自领域层生成器，没有手写的 inbound。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use pierwave_domain::credentials;
use pierwave_domain::models::Node;
use pierwave_domain::subscribe::{self, SubContext, SubNode};
use pierwave_domain::xray::{self, Grant, NodeCertificate, ServerPlan};
use serde_json::{json, Map, Value};

const USAGE: &str = "\
用法 / usage（<helper> 可替换为 `pierwave-master verify-xray`）:
  <helper> combos
  <helper> case --out-dir DIR --protocol P --transport T --security S \\
      --server-port N --socks-port N --api-port N \\
      [--server-address 127.0.0.1] [--user-id verify] [--secret ...] \\
      [--listen 127.0.0.1] [--allow-local-target] \\
      [--tls-cert PATH --tls-key PATH] \\
      [--reality-private-key KEY --reality-dest HOST:PORT --reality-sni NAME \\
       --reality-short-id HEX [--reality-fingerprint chrome]]

`case` 写出 server.json / subscription.uri / subscription.v2ray /
client-uri.json / client-v2ray.json，任何一步失败都以非零退出。

`client-case` 写出 server.json / subscription.uri / subscription.mihomo /
subscription.singbox-full / client-mihomo.yaml / client-singbox-full.json /
clients.json。后两份可运行配置只改了本地 mixed 入站端口（其余内容逐字段来自真实
订阅渲染器）。";

/// `pierwave-master verify-xray ...` 与 example 共用的参数入口（不含程序名/子命令前缀）。
pub fn run_cli(args: &[String]) -> Result<(), String> {
    match args.first().map(String::as_str) {
        Some("combos") => {
            if args.len() != 1 {
                return Err("combos 不接受参数 / accepts no arguments".into());
            }
            for (protocol, transport, security) in supported_combinations() {
                println!("{protocol} {transport} {security}");
            }
            Ok(())
        }
        Some("case") => cmd_case(&args[1..]),
        Some("client-case") => cmd_client_case(&args[1..]),
        Some("--help") | Some("-h") | None => {
            println!("{USAGE}");
            Ok(())
        }
        Some(other) => Err(format!("未知子命令 / unknown subcommand: {other}")),
    }
}

fn supported_combinations() -> Vec<(&'static str, &'static str, &'static str)> {
    let mut combinations = Vec::new();
    for protocol in xray::NODE_PROTOCOLS {
        for transport in xray::NODE_TRANSPORTS {
            for security in xray::NODE_SECURITIES {
                if xray::combination_supported(protocol, transport, security) {
                    combinations.push((*protocol, *transport, *security));
                }
            }
        }
    }
    combinations
}

struct Options {
    values: BTreeMap<String, String>,
    flags: BTreeSet<String>,
}

impl Options {
    fn parse(args: &[String]) -> Result<Self, String> {
        let mut options = Self {
            values: BTreeMap::new(),
            flags: BTreeSet::new(),
        };
        let mut index = 0;
        while index < args.len() {
            let raw = &args[index];
            let name = raw
                .strip_prefix("--")
                .ok_or_else(|| format!("参数必须以 -- 开头 / option must start with --: {raw}"))?;
            if name == "allow-local-target" {
                options.flags.insert(name.to_string());
                index += 1;
                continue;
            }
            let value = args
                .get(index + 1)
                .ok_or_else(|| format!("--{name} 缺少值 / missing value"))?;
            if value.starts_with("--") {
                return Err(format!("--{name} 缺少值 / missing value"));
            }
            if options
                .values
                .insert(name.to_string(), value.clone())
                .is_some()
            {
                return Err(format!("参数 --{name} 重复 / duplicated"));
            }
            index += 2;
        }
        Ok(options)
    }

    fn required(&self, name: &str) -> Result<&str, String> {
        self.values
            .get(name)
            .map(String::as_str)
            .ok_or_else(|| format!("缺少必需参数 --{name} / missing required option"))
    }

    fn optional(&self, name: &str) -> Option<&str> {
        self.values
            .get(name)
            .map(String::as_str)
            .filter(|value| !value.trim().is_empty())
    }

    fn port(&self, name: &str) -> Result<u16, String> {
        let raw = self.required(name)?;
        let port: u16 = raw
            .parse()
            .map_err(|_| format!("--{name} 不是合法端口 / invalid port: {raw}"))?;
        if port == 0 {
            return Err(format!("--{name} 不能为 0 / must not be 0"));
        }
        Ok(port)
    }

    fn flag(&self, name: &str) -> bool {
        self.flags.contains(name)
    }

    fn reject_unknown(&self, allowed: &[&str]) -> Result<(), String> {
        for key in self.values.keys().chain(self.flags.iter()) {
            if !allowed.contains(&key.as_str()) {
                return Err(format!("未知参数 / unknown option: --{key}"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct CaseSpec {
    protocol: String,
    transport: String,
    security: String,
    server_address: String,
    server_port: u16,
    socks_port: u16,
    api_port: u16,
    user_id: String,
    secret: String,
    listen: String,
    allow_local_target: bool,
    tls_cert: Option<String>,
    tls_key: Option<String>,
    tls_pin: Option<String>,
    reality_private_key: Option<String>,
    reality_dest: Option<String>,
    reality_sni: Option<String>,
    reality_short_id: Option<String>,
    reality_fingerprint: String,
}

#[derive(Debug, Clone)]
struct CaseFiles {
    server: Value,
    subscription_uri: String,
    subscription_v2ray: String,
    subscription_mihomo: String,
    subscription_singbox_full: String,
    client_uri: Value,
    client_v2ray: Value,
    /// `mihomo` 导出器是否写出了该节点（`proxies` 里能按名字找到）。
    mihomo_has_node: bool,
    /// `singbox-full` 导出器是否写出了该节点（不支持时导出器会跳过它）。
    singbox_has_node: bool,
}

fn canonical_protocol(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "ss" => "shadowsocks".into(),
        other => other.into(),
    }
}

fn build_case(spec: &CaseSpec) -> Result<CaseFiles, String> {
    let protocol = canonical_protocol(&spec.protocol);
    let transport = spec.transport.trim().to_ascii_lowercase();
    let security = spec.security.trim().to_ascii_lowercase();
    if !xray::combination_supported(&protocol, &transport, &security) {
        return Err(format!(
            "组合不在 xray 支持矩阵内 / unsupported combination: {protocol} + {transport} + {security}"
        ));
    }
    if spec.server_address.trim().is_empty() || spec.listen.trim().is_empty() {
        return Err("server-address / listen 不能为空".into());
    }
    if spec.server_port == 0 || spec.socks_port == 0 || spec.api_port == 0 {
        return Err("端口不能为 0".into());
    }
    if protocol == "shadowsocks" && (transport != "tcp" || security != "none") {
        return Err("shadowsocks 只支持 tcp + none".into());
    }

    let node_id = format!("verify-{protocol}-{transport}-{security}");
    let node_name = format!("{protocol}-{transport}-{security}");

    let settings = match protocol.as_str() {
        "vless" => json!({"clients": [], "decryption": "none"}),
        "vmess" | "trojan" => json!({"clients": []}),
        "shadowsocks" => json!({
            "method": "2022-blake3-aes-256-gcm",
            // 服务器主密钥与用户密钥都走领域层真实的 SS2022 派生路径。
            "password": credentials::ss2022_user_key_len(
                &spec.secret,
                "__server__",
                &node_id,
                32
            ),
            "network": "tcp,udp"
        }),
        other => return Err(format!("未覆盖的协议 / unsupported protocol: {other}")),
    };

    let mut stream = Map::new();
    stream.insert("network".into(), json!(transport));
    stream.insert("security".into(), json!(security));
    match transport.as_str() {
        "ws" => {
            stream.insert("wsSettings".into(), json!({"path": "/pw-verify-ws"}));
        }
        "grpc" => {
            stream.insert(
                "grpcSettings".into(),
                json!({"serviceName": "pw-verify-grpc"}),
            );
        }
        "httpupgrade" => {
            stream.insert(
                "httpupgradeSettings".into(),
                json!({"path": "/pw-verify-httpupgrade"}),
            );
        }
        "xhttp" => {
            stream.insert("xhttpSettings".into(), json!({"path": "/pw-verify-xhttp"}));
        }
        "tcp" => {}
        other => return Err(format!("未覆盖的传输层 / unsupported transport: {other}")),
    }
    match security.as_str() {
        "none" => {}
        "tls" => {
            // 与前端骨架一致；allowInsecure 只供订阅导出客户端参数，服务端生成器
            // 会把它从 tlsSettings 里清掉。
            stream.insert(
                "tlsSettings".into(),
                json!({"serverName": "localhost", "allowInsecure": true}),
            );
        }
        "reality" => {
            let private_key = spec
                .reality_private_key
                .clone()
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "--security reality 需要 --reality-private-key".to_string())?;
            let dest = spec
                .reality_dest
                .clone()
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "--security reality 需要 --reality-dest".to_string())?;
            let sni = spec
                .reality_sni
                .clone()
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "--security reality 需要 --reality-sni".to_string())?;
            let short_id = spec
                .reality_short_id
                .clone()
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "--security reality 需要 --reality-short-id".to_string())?;
            stream.insert(
                "realitySettings".into(),
                json!({
                    "dest": dest,
                    "serverNames": [sni],
                    "privateKey": private_key,
                    "shortIds": [short_id],
                    "fingerprint": spec.reality_fingerprint,
                }),
            );
        }
        other => return Err(format!("未覆盖的安全层 / unsupported security: {other}")),
    }

    let node = Node {
        id: node_id.clone(),
        server_id: "verify-xray".into(),
        tag: node_id.clone(),
        name: node_name,
        protocol: protocol.clone(),
        transport: transport.clone(),
        security: security.clone(),
        port: i64::from(spec.server_port),
        public_port: None,
        config_json: json!({"settings": settings, "streamSettings": stream}).to_string(),
        enabled: 1,
        created_at: 0,
        // tls 节点绑定证书；生成器会写入 NodeCertificate 的路径。
        cert_id: (security == "tls").then(|| "verify-tls-cert".to_string()),
        bandwidth_kbps: None,
        tags: "[]".into(),
        region: None,
    };

    let certs = if security == "tls" {
        let cert_path = spec
            .tls_cert
            .clone()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "--security tls 需要 --tls-cert".to_string())?;
        let key_path = spec
            .tls_key
            .clone()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "--security tls 需要 --tls-key".to_string())?;
        vec![NodeCertificate {
            node_id: node.id.clone(),
            cert_path,
            key_path,
        }]
    } else {
        Vec::new()
    };

    let grant = Grant::new(&spec.secret, &spec.user_id, &node.id);
    let plan = ServerPlan {
        server_name: "verify-xray",
        nodes: std::slice::from_ref(&node),
        grants: std::slice::from_ref(&grant),
        certs: &certs,
        outbounds: &[],
        rules: &[],
        listen_address: None,
    };
    let (mut server, warnings) = xray::build_config_checked_with_certs(&plan);
    if !warnings.is_empty() {
        return Err(format!(
            "生成器跳过了节点（{} 条 warning）：{}",
            warnings.len(),
            warnings.join(" | ")
        ));
    }

    // 只做测试夹具适配：**不**手写入站结构。node inbound 一律来自生成器。
    {
        let inbounds = server
            .get_mut("inbounds")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| "生成的配置缺少 inbounds 数组".to_string())?;
        if inbounds.len() != 2 {
            return Err(format!(
                "生成的配置应有 1 个节点入站 + 1 个 api 入站，实际 {} 个",
                inbounds.len()
            ));
        }
        let node_index = inbounds
            .iter()
            .position(|inbound| inbound.get("tag").and_then(Value::as_str) == Some(&node.tag))
            .ok_or_else(|| "生成的配置里找不到节点入站".to_string())?;
        {
            let inbound = &inbounds[node_index];
            if inbound.get("protocol").and_then(Value::as_str) != Some(protocol.as_str()) {
                return Err("生成器写出的节点 protocol 与请求不一致".into());
            }
            if inbound.get("port").and_then(Value::as_u64) != Some(u64::from(spec.server_port)) {
                return Err("生成器写出的节点 port 与请求不一致".into());
            }
            let generated_stream = &inbound["streamSettings"];
            if generated_stream.get("network").and_then(Value::as_str) != Some(transport.as_str()) {
                return Err("生成器写出的节点 network 与请求不一致".into());
            }
            if generated_stream.get("security").and_then(Value::as_str) != Some(security.as_str()) {
                return Err("生成器写出的节点 security 与请求不一致".into());
            }
            match security.as_str() {
                "tls" => {
                    let certificate = generated_stream
                        .get("tlsSettings")
                        .and_then(|settings| settings.get("certificates"))
                        .and_then(Value::as_array)
                        .and_then(|certificates| certificates.first())
                        .ok_or_else(|| "生成器没给 tls 节点写入绑定的证书文件路径".to_string())?;
                    if certificate.get("certificateFile").and_then(Value::as_str)
                        != Some(spec.tls_cert.as_deref().unwrap_or_default())
                        || certificate.get("keyFile").and_then(Value::as_str)
                            != Some(spec.tls_key.as_deref().unwrap_or_default())
                    {
                        return Err("生成器写出的 TLS 证书路径与绑定证书不一致".into());
                    }
                }
                "reality" => {
                    let reality = generated_stream
                        .get("realitySettings")
                        .ok_or_else(|| "生成器没有写 realitySettings".to_string())?;
                    if reality.get("privateKey").and_then(Value::as_str)
                        != spec.reality_private_key.as_deref()
                    {
                        return Err("生成器写出的 reality privateKey 与请求不一致".into());
                    }
                    let serv_names = reality
                        .get("serverNames")
                        .and_then(Value::as_array)
                        .ok_or_else(|| "realitySettings 缺少 serverNames".to_string())?;
                    if !serv_names
                        .iter()
                        .any(|name| name.as_str() == spec.reality_sni.as_deref())
                    {
                        return Err("realitySettings.serverNames 与请求不一致".into());
                    }
                    let short_ids = reality
                        .get("shortIds")
                        .and_then(Value::as_array)
                        .ok_or_else(|| "realitySettings 缺少 shortIds".to_string())?;
                    if !short_ids
                        .iter()
                        .any(|id| id.as_str() == spec.reality_short_id.as_deref())
                    {
                        return Err("realitySettings.shortIds 与请求不一致".into());
                    }
                }
                _ => {}
            }
        }
        inbounds[node_index]["listen"] = json!(spec.listen);
        let api_index = inbounds
            .iter()
            .position(|inbound| inbound.get("tag").and_then(Value::as_str) == Some("api"))
            .ok_or_else(|| "生成的配置里找不到 api 入站".to_string())?;
        // 多个矩阵 case 依次启动；生成器默认的 10085 太容易被占用，这里只改端口。
        inbounds[api_index]["port"] = json!(spec.api_port);
    }
    if spec.allow_local_target {
        let rules = server
            .get_mut("routing")
            .and_then(|routing| routing.get_mut("rules"))
            .and_then(Value::as_array_mut)
            .ok_or_else(|| "生成的配置缺少 routing.rules".to_string())?;
        let before = rules.len();
        rules.retain(|rule| {
            !(rule.get("outboundTag").and_then(Value::as_str) == Some("blocked")
                && rule.get("ip").is_some())
        });
        if rules.len() == before {
            return Err("没找到生成器内置的私网拦截规则，无法放行回环测试目标".into());
        }
        // Xray 26 的 freedom 出站还有一层独立的 finalRules 默认拦截私网目标；
        // 测试夹具只放行 direct（base 模式不设 allow-local-target，不受影响）。
        let outbounds = server
            .get_mut("outbounds")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| "生成的配置缺少 outbounds 数组".to_string())?;
        let direct = outbounds
            .iter_mut()
            .find(|outbound| outbound.get("tag").and_then(Value::as_str) == Some("direct"))
            .ok_or_else(|| "生成的配置缺少 direct 出站".to_string())?;
        let settings = direct
            .get_mut("settings")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "生成的 direct 出站缺少 settings".to_string())?;
        settings.insert("finalRules".into(), json!([{"action": "allow"}]));
    }

    let subnode = SubNode::from_node(&node, &spec.server_address, &spec.user_id, &spec.secret)
        .ok_or_else(|| "subscribe::SubNode::from_node 跳过了生成的节点".to_string())?;
    let rules = subscribe::default_rules();
    let context = SubContext {
        nodes: std::slice::from_ref(&subnode),
        user_label: &spec.user_id,
        traffic: None,
        rules: &rules,
        groups: None,
    };
    let uri_exporter = subscribe::find_exporter("uri")
        .ok_or_else(|| "订阅注册表里找不到 uri 导出器".to_string())?;
    let v2ray_exporter = subscribe::find_exporter("v2ray")
        .ok_or_else(|| "订阅注册表里找不到 v2ray 导出器".to_string())?;
    let subscription_uri = uri_exporter
        .render(&context)
        .map_err(|error| format!("uri 订阅渲染失败: {error}"))?;
    let subscription_v2ray = v2ray_exporter
        .render(&context)
        .map_err(|error| format!("v2ray 订阅渲染失败: {error}"))?;
    let mihomo_exporter = subscribe::find_exporter("mihomo")
        .ok_or_else(|| "订阅注册表里找不到 mihomo 导出器".to_string())?;
    let singbox_full_exporter = subscribe::find_exporter("singbox-full")
        .ok_or_else(|| "订阅注册表里找不到 singbox-full 导出器".to_string())?;
    let subscription_mihomo = mihomo_exporter
        .render(&context)
        .map_err(|error| format!("mihomo 订阅渲染失败: {error}"))?;
    let subscription_singbox_full = singbox_full_exporter
        .render(&context)
        .map_err(|error| format!("singbox-full 订阅渲染失败: {error}"))?;

    // 客户端导出器本身就是「支持 / 不支持」的判据：导出器会跳过该客户端
    // 表达不了的节点（mihomo：vmess/trojan xhttp、trojan none；sing-box：xhttp）。
    // 这里按真实渲染结果记录。
    let mihomo_document: serde_yaml::Value = serde_yaml::from_str(&subscription_mihomo)
        .map_err(|error| format!("mihomo 订阅不是合法 YAML: {error}"))?;
    let mihomo_has_node = mihomo_document["proxies"]
        .as_sequence()
        .map(|proxies| {
            proxies
                .iter()
                .any(|proxy| proxy["name"].as_str() == Some(subnode.name.as_str()))
        })
        .unwrap_or(false);
    let singbox_document: Value = serde_json::from_str(&subscription_singbox_full)
        .map_err(|error| format!("singbox-full 订阅不是合法 JSON: {error}"))?;
    let singbox_has_node = singbox_document["outbounds"]
        .as_array()
        .map(|outbounds| {
            outbounds
                .iter()
                .any(|outbound| outbound["tag"].as_str() == Some(subnode.name.as_str()))
        })
        .unwrap_or(false);

    let uri_lines: Vec<&str> = subscription_uri
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if uri_lines.len() != 1 {
        return Err(format!(
            "uri 订阅应恰好有 1 个节点，实际 {} 个",
            uri_lines.len()
        ));
    }
    let decoded = decode_base64_any(subscription_v2ray.trim())
        .ok_or_else(|| "v2ray 订阅不是合法 base64".to_string())?;
    let decoded =
        String::from_utf8(decoded).map_err(|_| "v2ray 订阅解码后不是 UTF-8".to_string())?;
    let v2ray_lines: Vec<&str> = decoded
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if v2ray_lines.len() != 1 {
        return Err(format!(
            "v2ray 订阅解码后应恰好有 1 个节点，实际 {} 个",
            v2ray_lines.len()
        ));
    }
    if decoded.trim_end() != subscription_uri.trim_end() {
        return Err("v2ray 订阅解码后的节点链接与 uri 订阅不一致".into());
    }

    let parsed_uri = parse_link(uri_lines[0])?;
    let parsed_v2ray = parse_link(v2ray_lines[0])?;
    if parsed_uri != parsed_v2ray {
        return Err("两种订阅格式解析出的节点不一致".into());
    }
    if parsed_uri.protocol != link_protocol(&protocol)
        || parsed_uri.transport != transport
        || parsed_uri.security != security
        || parsed_uri.server != spec.server_address
        || parsed_uri.port != spec.server_port
    {
        return Err(format!(
            "订阅链接解析结果与生成节点不一致: protocol={} transport={} security={} server={} port={}",
            parsed_uri.protocol,
            parsed_uri.transport,
            parsed_uri.security,
            parsed_uri.server,
            parsed_uri.port
        ));
    }

    // 两种格式各自从“渲染后的链接文本”独立构造一份客户端配置。
    let client_uri = build_client_config(&parsed_uri, spec.socks_port, spec.tls_pin.as_deref())?;
    let client_v2ray =
        build_client_config(&parsed_v2ray, spec.socks_port, spec.tls_pin.as_deref())?;
    if client_uri != client_v2ray {
        return Err("两种订阅链接生成的客户端配置不一致".into());
    }

    Ok(CaseFiles {
        server,
        subscription_uri,
        subscription_v2ray,
        subscription_mihomo,
        subscription_singbox_full,
        client_uri,
        client_v2ray,
        mihomo_has_node,
        singbox_has_node,
    })
}

fn link_protocol(protocol: &str) -> &str {
    if protocol == "shadowsocks" {
        "ss"
    } else {
        protocol
    }
}

const CASE_OPTION_NAMES: &[&str] = &[
    "out-dir",
    "protocol",
    "transport",
    "security",
    "server-address",
    "server-port",
    "socks-port",
    "api-port",
    "user-id",
    "secret",
    "listen",
    "tls-cert",
    "tls-key",
    "tls-pin",
    "reality-private-key",
    "reality-dest",
    "reality-sni",
    "reality-short-id",
    "reality-fingerprint",
    "allow-local-target",
];

fn case_spec_from_options(options: &Options) -> Result<CaseSpec, String> {
    Ok(CaseSpec {
        protocol: options.required("protocol")?.to_string(),
        transport: options.required("transport")?.to_string(),
        security: options.required("security")?.to_string(),
        server_address: options
            .optional("server-address")
            .unwrap_or("127.0.0.1")
            .to_string(),
        server_port: options.port("server-port")?,
        socks_port: options.port("socks-port")?,
        api_port: options.port("api-port")?,
        user_id: options.optional("user-id").unwrap_or("verify").to_string(),
        secret: options
            .optional("secret")
            .unwrap_or("pierwave-verify-xray")
            .to_string(),
        listen: options
            .optional("listen")
            .unwrap_or("127.0.0.1")
            .to_string(),
        allow_local_target: options.flag("allow-local-target"),
        tls_cert: options.optional("tls-cert").map(str::to_string),
        tls_key: options.optional("tls-key").map(str::to_string),
        tls_pin: options.optional("tls-pin").map(str::to_string),
        reality_private_key: options.optional("reality-private-key").map(str::to_string),
        reality_dest: options.optional("reality-dest").map(str::to_string),
        reality_sni: options.optional("reality-sni").map(str::to_string),
        reality_short_id: options.optional("reality-short-id").map(str::to_string),
        reality_fingerprint: options
            .optional("reality-fingerprint")
            .unwrap_or("chrome")
            .to_string(),
    })
}

fn cmd_case(args: &[String]) -> Result<(), String> {
    let options = Options::parse(args)?;
    options.reject_unknown(CASE_OPTION_NAMES)?;
    let spec = case_spec_from_options(&options)?;
    let out_dir = Path::new(options.required("out-dir")?);
    let files = build_case(&spec)?;
    fs::create_dir_all(out_dir)
        .map_err(|error| format!("创建输出目录失败 {}: {error}", out_dir.display()))?;

    write_json(&out_dir.join("server.json"), &files.server)?;
    fs::write(out_dir.join("subscription.uri"), &files.subscription_uri)
        .map_err(|error| format!("写 subscription.uri 失败: {error}"))?;
    fs::write(
        out_dir.join("subscription.v2ray"),
        format!("{}\n", files.subscription_v2ray.trim()),
    )
    .map_err(|error| format!("写 subscription.v2ray 失败: {error}"))?;
    write_json(&out_dir.join("client-uri.json"), &files.client_uri)?;
    write_json(&out_dir.join("client-v2ray.json"), &files.client_v2ray)?;
    Ok(())
}

/// 测试夹具适配：把订阅里的本地 mixed 入站端口换成空闲端口。
///
/// mihomo 订阅的 `mixed-port` 固定是 7890。除了这一行，订阅内容原样写盘。
fn adapt_mihomo_port(subscription: &str, port: u16) -> Result<String, String> {
    let original = "mixed-port: 7890\n";
    let replacement = format!("mixed-port: {port}\n");
    if subscription.matches(original).count() != 1 {
        return Err(format!(
            "mihomo 订阅里应恰好有一行 {original:?}，无法只替换本地入站端口"
        ));
    }
    Ok(subscription.replacen(original, &replacement, 1))
}

/// 测试夹具适配：把 singbox-full 订阅的 mixed 入站 `listen_port` 换成空闲端口。
///
/// 除 `listen_port` 外，订阅 JSON 的字段原样保留。
fn adapt_singbox_port(subscription: &str, port: u16) -> Result<String, String> {
    let mut document: Value = serde_json::from_str(subscription)
        .map_err(|error| format!("singbox-full 订阅不是合法 JSON: {error}"))?;
    let inbounds = document
        .get_mut("inbounds")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "singbox-full 订阅缺少 inbounds 数组".to_string())?;
    if inbounds.len() != 1 || inbounds[0].get("type").and_then(Value::as_str) != Some("mixed") {
        return Err("singbox-full 订阅应恰好有 1 个 mixed 入站".into());
    }
    inbounds[0]["listen_port"] = json!(port);
    let mut text = serde_json::to_string_pretty(&document)
        .map_err(|error| format!("序列化 singbox-full 配置失败: {error}"))?;
    text.push('\n');
    Ok(text)
}

fn cmd_client_case(args: &[String]) -> Result<(), String> {
    let options = Options::parse(args)?;
    let mut allowed: Vec<&str> = CASE_OPTION_NAMES.to_vec();
    allowed.push("mihomo-port");
    allowed.push("singbox-port");
    options.reject_unknown(&allowed)?;
    let mihomo_port = options.port("mihomo-port")?;
    let singbox_port = options.port("singbox-port")?;
    if mihomo_port == singbox_port {
        return Err("--mihomo-port 与 --singbox-port 不能相同".into());
    }
    let spec = case_spec_from_options(&options)?;
    let out_dir = Path::new(options.required("out-dir")?);
    let files = build_case(&spec)?;
    fs::create_dir_all(out_dir)
        .map_err(|error| format!("创建输出目录失败 {}: {error}", out_dir.display()))?;

    write_json(&out_dir.join("server.json"), &files.server)?;
    fs::write(out_dir.join("subscription.uri"), &files.subscription_uri)
        .map_err(|error| format!("写 subscription.uri 失败: {error}"))?;
    fs::write(
        out_dir.join("subscription.mihomo"),
        &files.subscription_mihomo,
    )
    .map_err(|error| format!("写 subscription.mihomo 失败: {error}"))?;
    fs::write(
        out_dir.join("subscription.singbox-full"),
        &files.subscription_singbox_full,
    )
    .map_err(|error| format!("写 subscription.singbox-full 失败: {error}"))?;
    fs::write(
        out_dir.join("client-mihomo.yaml"),
        adapt_mihomo_port(&files.subscription_mihomo, mihomo_port)?,
    )
    .map_err(|error| format!("写 client-mihomo.yaml 失败: {error}"))?;
    fs::write(
        out_dir.join("client-singbox-full.json"),
        adapt_singbox_port(&files.subscription_singbox_full, singbox_port)?,
    )
    .map_err(|error| format!("写 client-singbox-full.json 失败: {error}"))?;
    write_json(
        &out_dir.join("clients.json"),
        &json!({
            "protocol": spec.protocol,
            "transport": spec.transport,
            "security": spec.security,
            "mihomo": {
                "exporter": "mihomo",
                "exported": files.mihomo_has_node,
                "clientPort": mihomo_port,
            },
            "singbox": {
                "exporter": "singbox-full",
                "exported": files.singbox_has_node,
                "clientPort": singbox_port,
            },
        }),
    )?;
    Ok(())
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|error| format!("序列化 {} 失败: {error}", path.display()))?;
    fs::write(path, format!("{text}\n"))
        .map_err(|error| format!("写 {} 失败: {error}", path.display()))
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct ParsedLink {
    protocol: String,
    server: String,
    port: u16,
    uuid: Option<String>,
    password: Option<String>,
    method: Option<String>,
    alter_id: u32,
    transport: String,
    security: String,
    sni: Option<String>,
    fingerprint: Option<String>,
    public_key: Option<String>,
    short_id: Option<String>,
    flow: Option<String>,
    alpn: Vec<String>,
    allow_insecure: bool,
    path: Option<String>,
    host: Option<String>,
    service_name: Option<String>,
}

fn decode_base64_any(raw: &str) -> Option<Vec<u8>> {
    let cleaned: String = raw.chars().filter(|ch| !ch.is_whitespace()).collect();
    STANDARD
        .decode(&cleaned)
        .ok()
        .or_else(|| STANDARD_NO_PAD.decode(&cleaned).ok())
        .or_else(|| URL_SAFE.decode(&cleaned).ok())
        .or_else(|| URL_SAFE_NO_PAD.decode(&cleaned).ok())
}

fn percent_decode(raw: &str) -> Result<String, String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hi = bytes
                .get(index + 1)
                .and_then(|byte| (*byte as char).to_digit(16))
                .ok_or_else(|| format!("非法百分号编码 / invalid escape in {raw}"))?;
            let lo = bytes
                .get(index + 2)
                .and_then(|byte| (*byte as char).to_digit(16))
                .ok_or_else(|| format!("非法百分号编码 / invalid escape in {raw}"))?;
            out.push((hi * 16 + lo) as u8);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "百分号解码后不是 UTF-8".to_string())
}

fn split_query(rest: &str) -> (&str, &str) {
    let rest = rest.split_once('#').map(|(head, _)| head).unwrap_or(rest);
    match rest.split_once('?') {
        Some((head, query)) => (head, query),
        None => (rest, ""),
    }
}

fn parse_query(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let mut query = BTreeMap::new();
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_decode(key)?;
        let value = percent_decode(value)?;
        query.insert(key, value);
    }
    Ok(query)
}

fn query_value(query: &BTreeMap<String, String>, key: &str) -> Option<String> {
    query
        .get(key)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn parse_host_port(raw: &str) -> Result<(String, u16), String> {
    let (host, port) = if let Some(rest) = raw.strip_prefix('[') {
        let end = rest
            .find(']')
            .ok_or_else(|| format!("非法 IPv6 地址 / invalid host: {raw}"))?;
        let host = &rest[..end];
        let port = rest[end + 1..]
            .strip_prefix(':')
            .ok_or_else(|| format!("缺少端口 / missing port: {raw}"))?;
        (host, port)
    } else {
        raw.rsplit_once(':')
            .ok_or_else(|| format!("缺少端口 / missing port: {raw}"))?
    };
    if host.trim().is_empty() {
        return Err(format!("主机为空 / empty host: {raw}"));
    }
    let port: u16 = port
        .parse()
        .map_err(|_| format!("非法端口 / invalid port: {port}"))?;
    if port == 0 {
        return Err("端口不能为 0 / port must not be 0".into());
    }
    Ok((host.to_string(), port))
}

fn parse_alpn(value: Option<String>) -> Vec<String> {
    value
        .map(|alpn| {
            alpn.split(',')
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_link(line: &str) -> Result<ParsedLink, String> {
    let line = line.trim();
    let (scheme, rest) = line
        .split_once("://")
        .ok_or_else(|| format!("链接缺少 scheme://: {line}"))?;
    match scheme {
        "vless" => parse_vless(rest),
        "vmess" => parse_vmess(rest),
        "trojan" => parse_trojan(rest),
        "ss" => parse_ss(rest),
        other => Err(format!(
            "不支持的订阅链接协议 / unsupported scheme: {other}"
        )),
    }
}

fn parse_vless(rest: &str) -> Result<ParsedLink, String> {
    let (body, query) = split_query(rest);
    let query = parse_query(query)?;
    let (userinfo, hostport) = body
        .rsplit_once('@')
        .ok_or_else(|| "vless 链接缺少 @".to_string())?;
    let uuid = percent_decode(userinfo)?;
    if uuid.is_empty() {
        return Err("vless 链接缺少 uuid".into());
    }
    let (server, port) = parse_host_port(hostport)?;
    Ok(ParsedLink {
        protocol: "vless".into(),
        server,
        port,
        uuid: Some(uuid),
        transport: query_value(&query, "type").unwrap_or_else(|| "tcp".into()),
        security: query_value(&query, "security").unwrap_or_else(|| "none".into()),
        sni: query_value(&query, "sni"),
        fingerprint: query_value(&query, "fp"),
        public_key: query_value(&query, "pbk"),
        short_id: query_value(&query, "sid"),
        flow: query_value(&query, "flow"),
        alpn: parse_alpn(query_value(&query, "alpn")),
        allow_insecure: matches!(
            query_value(&query, "allowInsecure").as_deref(),
            Some("1") | Some("true")
        ),
        path: query_value(&query, "path"),
        host: query_value(&query, "host"),
        service_name: query_value(&query, "serviceName"),
        ..Default::default()
    })
}

fn parse_trojan(rest: &str) -> Result<ParsedLink, String> {
    let (body, query) = split_query(rest);
    let query = parse_query(query)?;
    let (userinfo, hostport) = body
        .rsplit_once('@')
        .ok_or_else(|| "trojan 链接缺少 @".to_string())?;
    let password = percent_decode(userinfo)?;
    if password.is_empty() {
        return Err("trojan 链接缺少 password".into());
    }
    let (server, port) = parse_host_port(hostport)?;
    Ok(ParsedLink {
        protocol: "trojan".into(),
        server,
        port,
        password: Some(password),
        transport: query_value(&query, "type").unwrap_or_else(|| "tcp".into()),
        security: query_value(&query, "security").unwrap_or_else(|| "none".into()),
        sni: query_value(&query, "sni"),
        fingerprint: query_value(&query, "fp"),
        alpn: parse_alpn(query_value(&query, "alpn")),
        allow_insecure: matches!(
            query_value(&query, "allowInsecure").as_deref(),
            Some("1") | Some("true")
        ),
        path: query_value(&query, "path"),
        host: query_value(&query, "host"),
        service_name: query_value(&query, "serviceName"),
        ..Default::default()
    })
}

fn parse_ss(rest: &str) -> Result<ParsedLink, String> {
    let (body, _query) = split_query(rest);
    let (userinfo, hostport) = body
        .rsplit_once('@')
        .ok_or_else(|| "ss 链接缺少 @".to_string())?;
    let raw = percent_decode(userinfo)?;
    let decoded = decode_base64_any(&raw)
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .unwrap_or(raw);
    let (method, password) = decoded
        .split_once(':')
        .ok_or_else(|| "ss userinfo 缺少 method:password".to_string())?;
    if method.is_empty() || password.is_empty() {
        return Err("ss userinfo 不完整".into());
    }
    let (server, port) = parse_host_port(hostport)?;
    Ok(ParsedLink {
        protocol: "ss".into(),
        server,
        port,
        password: Some(password.to_string()),
        method: Some(method.to_string()),
        transport: "tcp".into(),
        security: "none".into(),
        ..Default::default()
    })
}

fn parse_vmess(rest: &str) -> Result<ParsedLink, String> {
    let decoded =
        decode_base64_any(rest.trim()).ok_or_else(|| "vmess 链接不是合法 base64".to_string())?;
    let text = String::from_utf8(decoded).map_err(|_| "vmess 链接不是 UTF-8".to_string())?;
    let payload: Value =
        serde_json::from_str(&text).map_err(|error| format!("vmess 链接 JSON 非法: {error}"))?;
    let object = payload
        .as_object()
        .ok_or_else(|| "vmess 链接 JSON 不是对象".to_string())?;
    let field = |key: &str| -> Option<String> {
        match object.get(key) {
            Some(Value::String(value)) if !value.trim().is_empty() => Some(value.clone()),
            Some(Value::Number(value)) => Some(value.to_string()),
            _ => None,
        }
    };
    let server = field("add").ok_or_else(|| "vmess 链接缺少 add".to_string())?;
    let port_raw = field("port").ok_or_else(|| "vmess 链接缺少 port".to_string())?;
    let port: u16 = port_raw
        .parse()
        .map_err(|_| format!("vmess 端口非法: {port_raw}"))?;
    let uuid = field("id").ok_or_else(|| "vmess 链接缺少 id".to_string())?;
    let alter_id = field("aid")
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(0);
    let transport = field("net").unwrap_or_else(|| "tcp".into());
    let security = match field("tls").as_deref() {
        Some(value) if value.eq_ignore_ascii_case("tls") => "tls".to_string(),
        _ => "none".to_string(),
    };
    let alpn = match object.get("alpn") {
        Some(Value::String(value)) => parse_alpn(Some(value.clone())),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .collect(),
        _ => Vec::new(),
    };
    let path = field("path");
    let service_name = if transport == "grpc" {
        path.clone()
    } else {
        None
    };
    Ok(ParsedLink {
        protocol: "vmess".into(),
        server,
        port,
        uuid: Some(uuid),
        alter_id,
        transport,
        security,
        sni: field("sni"),
        fingerprint: field("fp"),
        alpn,
        path,
        host: field("host"),
        service_name,
        ..Default::default()
    })
}

fn build_client_config(
    link: &ParsedLink,
    socks_port: u16,
    tls_pin: Option<&str>,
) -> Result<Value, String> {
    if !matches!(link.security.as_str(), "none" | "tls" | "reality") {
        return Err(format!("客户端不支持的安全层: {}", link.security));
    }
    let mut stream = Map::new();
    stream.insert("network".into(), json!(link.transport));
    stream.insert("security".into(), json!(link.security));
    match link.transport.as_str() {
        "ws" => {
            let mut ws = Map::new();
            ws.insert(
                "path".into(),
                json!(link.path.clone().unwrap_or_else(|| "/".into())),
            );
            if let Some(host) = &link.host {
                ws.insert("headers".into(), json!({"Host": host}));
            }
            stream.insert("wsSettings".into(), Value::Object(ws));
        }
        "grpc" => {
            stream.insert(
                "grpcSettings".into(),
                json!({"serviceName": link.service_name.clone().unwrap_or_default()}),
            );
        }
        "httpupgrade" => {
            let mut settings = Map::new();
            settings.insert(
                "path".into(),
                json!(link.path.clone().unwrap_or_else(|| "/".into())),
            );
            if let Some(host) = &link.host {
                settings.insert("host".into(), json!(host));
            }
            stream.insert("httpupgradeSettings".into(), Value::Object(settings));
        }
        "xhttp" => {
            let mut settings = Map::new();
            settings.insert(
                "path".into(),
                json!(link.path.clone().unwrap_or_else(|| "/".into())),
            );
            if let Some(host) = &link.host {
                settings.insert("host".into(), json!(host));
            }
            stream.insert("xhttpSettings".into(), Value::Object(settings));
        }
        "tcp" => {}
        other => return Err(format!("客户端不支持的传输层: {other}")),
    }
    match link.security.as_str() {
        "none" => {}
        "tls" => {
            let mut tls = Map::new();
            tls.insert(
                "serverName".into(),
                json!(link.sni.clone().unwrap_or_default()),
            );
            // Xray 26 已移除 allowInsecure；自签测试证书改用证书 SHA-256 pin。
            let pin = tls_pin
                .map(str::trim)
                .filter(|pin| !pin.is_empty())
                .ok_or_else(|| {
                    "TLS 客户端配置需要 --tls-pin（Xray 26 已移除 allowInsecure）".to_string()
                })?;
            tls.insert("pinnedPeerCertSha256".into(), json!(pin));
            if !link.alpn.is_empty() {
                tls.insert("alpn".into(), json!(link.alpn));
            }
            stream.insert("tlsSettings".into(), Value::Object(tls));
        }
        "reality" => {
            let public_key = link
                .public_key
                .clone()
                .ok_or_else(|| "REALITY 链接缺少 pbk".to_string())?;
            let mut reality = Map::new();
            reality.insert(
                "serverName".into(),
                json!(link.sni.clone().unwrap_or_default()),
            );
            // Xray 26 把 REALITY 客户端的公钥字段从 publicKey 改名为 password。
            // 两个都写：26+ 读 password，旧版读 publicKey，互不冲突。
            reality.insert("password".into(), json!(public_key));
            reality.insert("publicKey".into(), json!(link.public_key));
            reality.insert(
                "shortId".into(),
                json!(link.short_id.clone().unwrap_or_default()),
            );
            reality.insert(
                "fingerprint".into(),
                json!(link
                    .fingerprint
                    .clone()
                    .unwrap_or_else(|| "chrome".to_string())),
            );
            stream.insert("realitySettings".into(), Value::Object(reality));
        }
        _ => unreachable!("上面已经校验过 security"),
    }

    let mut outbound = Map::new();
    outbound.insert("tag".into(), json!("proxy"));
    let outbound_protocol = match link.protocol.as_str() {
        "ss" => "shadowsocks",
        other => other,
    };
    outbound.insert("protocol".into(), json!(outbound_protocol));
    let settings = match link.protocol.as_str() {
        "vless" => {
            let mut user = Map::new();
            user.insert(
                "id".into(),
                json!(link.uuid.clone().ok_or("vless 链接缺少 uuid")?),
            );
            user.insert("encryption".into(), json!("none"));
            if let Some(flow) = link.flow.clone().filter(|flow| !flow.is_empty()) {
                user.insert("flow".into(), json!(flow));
            }
            json!({
                "vnext": [{
                    "address": link.server.clone(),
                    "port": link.port,
                    "users": [Value::Object(user)],
                }]
            })
        }
        "vmess" => json!({
            "vnext": [{
                "address": link.server.clone(),
                "port": link.port,
                "users": [{
                    "id": link.uuid.clone().ok_or("vmess 链接缺少 id")?,
                    "alterId": link.alter_id,
                    "security": "auto",
                }],
            }]
        }),
        "trojan" => json!({
            "servers": [{
                "address": link.server.clone(),
                "port": link.port,
                "password": link.password.clone().ok_or("trojan 链接缺少 password")?,
            }]
        }),
        "ss" => json!({
            "servers": [{
                "address": link.server.clone(),
                "port": link.port,
                "method": link.method.clone().ok_or("ss 链接缺少 method")?,
                "password": link.password.clone().ok_or("ss 链接缺少 password")?,
            }]
        }),
        other => return Err(format!("客户端不支持的协议: {other}")),
    };
    outbound.insert("settings".into(), settings);
    outbound.insert("streamSettings".into(), Value::Object(stream));

    Ok(json!({
        "log": {"loglevel": "warning"},
        "inbounds": [{
            "tag": "socks-in",
            "listen": "127.0.0.1",
            "port": socks_port,
            "protocol": "socks",
            "settings": {"udp": false, "auth": "noauth"},
        }],
        "outbounds": [Value::Object(outbound)],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 领域层测试里使用过的合法 X25519 私钥，仅用于 `build_case` 单测。
    const REALITY_PRIVATE_KEY_FOR_TESTS: &str = "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo";

    fn test_spec(protocol: &str, transport: &str, security: &str) -> CaseSpec {
        CaseSpec {
            protocol: protocol.into(),
            transport: transport.into(),
            security: security.into(),
            server_address: "127.0.0.1".into(),
            server_port: 41000,
            socks_port: 41001,
            api_port: 41002,
            user_id: "verify".into(),
            secret: "verify-secret".into(),
            listen: "127.0.0.1".into(),
            allow_local_target: true,
            tls_cert: Some("/tmp/verify-tls.crt".into()),
            tls_key: Some("/tmp/verify-tls.key".into()),
            tls_pin: Some(
                "ba6b2038feb5b6cb1ef04b4fab49a92b253953d84f84d0e554a8ce8db3c9639e".into(),
            ),
            reality_private_key: Some(REALITY_PRIVATE_KEY_FOR_TESTS.into()),
            reality_dest: Some("www.microsoft.com:443".into()),
            reality_sni: Some("www.microsoft.com".into()),
            reality_short_id: Some("0123456789abcdef".into()),
            reality_fingerprint: "chrome".into(),
        }
    }

    #[test]
    fn all_supported_combinations_generate_parseable_subscriptions_and_clients() {
        let combinations = supported_combinations();
        assert_eq!(combinations.len(), 28);

        for (protocol, transport, security) in combinations {
            let case = build_case(&test_spec(protocol, transport, security))
                .unwrap_or_else(|error| panic!("{protocol}+{transport}+{security}: {error}"));

            let inbounds = case.server["inbounds"].as_array().unwrap();
            assert_eq!(inbounds.len(), 2, "node + api");
            let node = &inbounds[0];
            assert_eq!(node["protocol"], protocol);
            assert_eq!(node["streamSettings"]["network"], transport);
            assert_eq!(node["streamSettings"]["security"], security);
            assert_eq!(node["listen"], "127.0.0.1");
            assert_eq!(node["port"], 41000);
            assert_eq!(inbounds[1]["tag"], "api");
            assert_eq!(inbounds[1]["port"], 41002);
            assert!(
                !case.server["routing"]["rules"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|rule| rule["outboundTag"] == "blocked"),
                "{protocol}+{transport}+{security}: --allow-local-target 应移除私网拦截"
            );
            if security == "tls" {
                let certificate = &node["streamSettings"]["tlsSettings"]["certificates"][0];
                assert_eq!(certificate["certificateFile"], "/tmp/verify-tls.crt");
                assert_eq!(certificate["keyFile"], "/tmp/verify-tls.key");
            }
            if security == "reality" {
                assert_eq!(
                    node["streamSettings"]["realitySettings"]["privateKey"],
                    REALITY_PRIVATE_KEY_FOR_TESTS
                );
            }

            assert_eq!(
                case.subscription_uri
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .count(),
                1,
                "{protocol}+{transport}+{security}: uri 订阅节点数"
            );
            let decoded = decode_base64_any(case.subscription_v2ray.trim()).unwrap();
            assert_eq!(
                String::from_utf8(decoded).unwrap().trim_end(),
                case.subscription_uri.trim_end(),
                "{protocol}+{transport}+{security}: v2ray 订阅应解码成 uri 链接"
            );
            assert_eq!(case.client_uri, case.client_v2ray);
            let outbound = &case.client_uri["outbounds"][0];
            let servers = if matches!(protocol, "vless" | "vmess") {
                &outbound["settings"]["vnext"]
            } else {
                &outbound["settings"]["servers"]
            };
            assert_eq!(servers[0]["address"], "127.0.0.1");
            assert_eq!(servers[0]["port"], 41000);
            if security == "tls" {
                let tls = &outbound["streamSettings"]["tlsSettings"];
                assert_eq!(
                    tls["pinnedPeerCertSha256"],
                    "ba6b2038feb5b6cb1ef04b4fab49a92b253953d84f84d0e554a8ce8db3c9639e"
                );
                assert!(
                    tls.get("allowInsecure").is_none(),
                    "Xray 26 已移除 allowInsecure，客户端应改用证书 pin"
                );
            }
            if security == "reality" {
                let reality = &outbound["streamSettings"]["realitySettings"];
                assert_eq!(reality["password"], reality["publicKey"]);
                assert!(
                    reality["password"]
                        .as_str()
                        .is_some_and(|key| !key.is_empty()),
                    "REALITY 客户端必须带订阅 pbk"
                );
            }
            if protocol == "shadowsocks" {
                assert_eq!(outbound["protocol"], "shadowsocks");
            } else {
                assert_eq!(outbound["protocol"], protocol);
            }
            assert_eq!(case.client_uri["inbounds"][0]["port"], 41001);
        }
    }

    #[test]
    fn unsupported_combinations_are_rejected_before_generation() {
        let error = build_case(&test_spec("vless", "ws", "reality")).unwrap_err();
        assert!(
            error.contains("不支持") || error.contains("unsupported"),
            "{error}"
        );
        let error = build_case(&test_spec("shadowsocks", "ws", "none")).unwrap_err();
        assert!(
            error.contains("不支持") || error.contains("unsupported"),
            "{error}"
        );
    }

    #[test]
    fn malformed_links_are_rejected_instead_of_panicking() {
        assert!(parse_link("vless://no-at-sign").is_err());
        assert!(parse_link("vmess://not-base64!!!").is_err());
        assert!(parse_link("trojan://x@127.0.0.1:not-a-port").is_err());
        assert!(parse_link("ss://bad").is_err());
        assert!(parse_link("unknown://x").is_err());
    }

    #[test]
    fn cli_entry_rejects_unknown_subcommands_and_extra_combos_args() {
        let error = run_cli(&["not-a-command".to_string()]).unwrap_err();
        assert!(error.contains("unknown subcommand"), "{error}");
        assert!(run_cli(&["combos".to_string(), "extra".to_string()]).is_err());
        assert!(run_cli(&[]).is_ok(), "空参数应打印用法并成功退出");
    }

    /// 真实 mihomo / singbox-full 导出器对 28 个组合的产物：本地端口适配之外
    /// 内容不得变化；导出器按客户端能力跳过节点是预期行为（记录为 SKIP）。
    #[test]
    fn client_subscriptions_render_and_only_patch_the_local_inbound_port() {
        for (protocol, transport, security) in supported_combinations() {
            let case = build_case(&test_spec(protocol, transport, security))
                .unwrap_or_else(|error| panic!("{protocol}+{transport}+{security}: {error}"));
            let name = format!("{protocol}-{transport}-{security}");

            let mihomo: serde_yaml::Value =
                serde_yaml::from_str(&case.subscription_mihomo).unwrap();
            let proxies = mihomo["proxies"].as_sequence().unwrap();
            let expected_mihomo_node = !(transport == "xhttp" && protocol != "vless"
                || protocol == "trojan" && security == "none");
            if expected_mihomo_node {
                assert_eq!(proxies.len(), 1, "{name}: mihomo proxies");
                assert_eq!(proxies[0]["name"].as_str(), Some(name.as_str()));
            } else {
                assert!(
                    proxies.is_empty(),
                    "{name}: mihomo 应跳过客户端表达不了的节点"
                );
            }
            assert_eq!(mihomo["mixed-port"].as_u64(), Some(7890));
            assert_eq!(
                case.mihomo_has_node, expected_mihomo_node,
                "{name}: mihomo 导出节点与客户端能力不符"
            );

            let singbox: Value = serde_json::from_str(&case.subscription_singbox_full).unwrap();
            assert_eq!(singbox["inbounds"][0]["listen_port"], 7890);
            let expected_singbox_node = transport != "xhttp";
            assert_eq!(
                case.singbox_has_node, expected_singbox_node,
                "{name}: sing-box 只在不支持 xhttp 时跳过节点"
            );

            let mihomo_port = 42001;
            let adapted_mihomo = adapt_mihomo_port(&case.subscription_mihomo, mihomo_port).unwrap();
            assert_eq!(adapted_mihomo.matches("mixed-port: 42001\n").count(), 1);
            assert_eq!(
                adapted_mihomo.replace("mixed-port: 42001\n", "mixed-port: 7890\n"),
                case.subscription_mihomo,
                "{name}: 只允许改 mixed-port"
            );

            let singbox_port = 42002;
            let adapted_singbox =
                adapt_singbox_port(&case.subscription_singbox_full, singbox_port).unwrap();
            let adapted_document: Value = serde_json::from_str(&adapted_singbox).unwrap();
            assert_eq!(adapted_document["inbounds"][0]["listen_port"], 42002);
            assert_eq!(adapted_document["outbounds"], singbox["outbounds"]);
            assert_eq!(adapted_document["route"], singbox["route"]);
        }
    }

    #[test]
    fn client_port_adaptation_rejects_unexpected_subscription_shapes() {
        assert!(adapt_mihomo_port("proxies: []\n", 1234).is_err());
        assert!(adapt_mihomo_port("mixed-port: 7890\nmixed-port: 7890\n", 1234).is_err());
        assert!(adapt_singbox_port("{}", 1234).is_err());
        assert!(adapt_singbox_port(r#"{"inbounds":[]}"#, 1234).is_err());
        assert!(
            adapt_singbox_port(r#"{"inbounds":[{"type":"http","listen_port":7890}]}"#, 1234)
                .is_err()
        );
    }
}
