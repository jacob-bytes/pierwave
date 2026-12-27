//! 单跳转发规则的纯逻辑校验（协议模式见 [`crate::protocol`]）。
//!
//! 这里只做「不查库」的字段校验；端口是否与节点/其它转发冲突依赖服务器上的
//! 现有数据，放在 master 的 `routes::forwards` 里查仓储后判断。
//!
//! 保留端口写死：API 入站固定监听 10085，SSH 默认 22。两者都不能被转发占用，
//! 否则 Agent 一旦监听成功就会顶掉主控或远程登录。

use std::collections::BTreeSet;

use serde_json::json;

use crate::error::DomainError;

/// 转发监听端口的合法范围。
pub const PORT_MIN: i64 = 1;
pub const PORT_MAX: i64 = 65535;

/// 目标地址最大字符数。
pub const TARGET_HOST_MAX_CHARS: usize = 255;

/// 规则名最大字符数（列表/审计里展示用）。
pub const NAME_MAX_CHARS: usize = 64;

/// 不允许被转发监听的端口：`10085` = API 入站，`22` = SSHD。
pub const RESERVED_PORTS: &[i64] = &[22, 10085];

/// 独立单跳转发下发时的 id 前缀。
///
/// 存储层主键仍是裸 UUID；下发前加前缀是为了和链推导出的
/// `chain-<chain_id>-<seq>` 在同一个 `DesiredState.forwards` 列表里不会撞 id。
pub const DESIRED_ID_PREFIX: &str = "fwd-";

/// 独立单跳转发在期望态里的稳定 id：`fwd-<uuid>`。
pub fn desired_id(forward_id: &str) -> String {
    format!("{DESIRED_ID_PREFIX}{forward_id}")
}

/// API 入站的固定端口；与 `xray::build_config` 里的 api inbound 保持一致。
pub const API_PORT: i64 = 10085;

/// SSHD 默认端口。
pub const SSHD_PORT: i64 = 22;

pub fn is_reserved_port(port: i64) -> bool {
    RESERVED_PORTS.contains(&port)
}

fn validate_port(port: i64, code: &'static str, label: &str) -> Result<(), DomainError> {
    if (PORT_MIN..=PORT_MAX).contains(&port) {
        Ok(())
    } else {
        Err(DomainError::with_params(
            code,
            json!({ "min": PORT_MIN, "max": PORT_MAX }),
            format!("{label}必须在 {PORT_MIN}-{PORT_MAX} 之间（当前 {port}）"),
        ))
    }
}

/// 监听端口范围校验（1..=65535）。
pub fn validate_listen_port(port: i64) -> Result<(), DomainError> {
    validate_port(port, "forward.listen_port_invalid", "监听端口")
}

/// 目标端口范围校验（1..=65535）。
pub fn validate_target_port(port: i64) -> Result<(), DomainError> {
    validate_port(port, "forward.target_port_invalid", "目标端口")
}

/// 黑名单端口：API（10085）与 SSHD（22）。
pub fn ensure_port_not_reserved(port: i64) -> Result<(), DomainError> {
    if is_reserved_port(port) {
        return Err(DomainError::with_params(
            "forward.port_reserved",
            json!({ "port": port }),
            format!("端口 {port} 是保留端口（API {API_PORT} / SSH {SSHD_PORT}），不能用于转发"),
        ));
    }
    Ok(())
}

/// 目标地址：去首尾空白后不能为空、不能包含空白或控制字符，且不超过 255 个字符。
///
/// 目标地址会被写进 Agent 的 realm / TOML 配置，内部换行、制表符或其它
/// 空白/控制字符可能破坏配置结构或注入额外字段，因此一律拒绝；首尾空白
/// 仍按既有行为 trim 掉。
pub fn normalize_target_host(raw: &str) -> Result<String, DomainError> {
    let host = raw.trim();
    if host.is_empty() {
        return Err(DomainError::new(
            "forward.target_host_required",
            "目标地址不能为空",
        ));
    }
    if host.chars().count() > TARGET_HOST_MAX_CHARS {
        return Err(DomainError::with_params(
            "forward.target_host_too_long",
            json!({ "max": TARGET_HOST_MAX_CHARS }),
            format!("目标地址最多 {TARGET_HOST_MAX_CHARS} 个字符"),
        ));
    }
    if host
        .chars()
        .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(DomainError::new(
            "forward.target_host_invalid",
            "目标地址不能包含空白或控制字符 / Target host must not contain whitespace or control characters",
        ));
    }
    Ok(host.to_string())
}

/// 规则名：去首尾空白后不能为空，且不超过 64 个字符。
pub fn normalize_name(raw: &str) -> Result<String, DomainError> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(DomainError::new(
            "forward.name_required",
            "转发名称不能为空",
        ));
    }
    if name.chars().count() > NAME_MAX_CHARS {
        return Err(DomainError::with_params(
            "forward.name_too_long",
            json!({ "max": NAME_MAX_CHARS }),
            format!("转发名称最多 {NAME_MAX_CHARS} 个字符"),
        ));
    }
    Ok(name.to_string())
}

/// 自连放大检查：目标指向「本机 + 与本规则相同的端口」时会形成无限回环。
///
/// `0.0.0.0` 监听意味着本机所有地址都可连，所以把通配地址与回环地址视为同一台机器；
/// 这是字符串级判断（不做 DNS 解析），能挡住最常见的手误，解析型自连由 Agent 侧日志暴露。
pub fn ensure_not_self_loop(
    listen_host: &str,
    listen_port: i64,
    target_host: &str,
    target_port: i64,
) -> Result<(), DomainError> {
    if listen_port != target_port {
        return Ok(());
    }
    let wildcard = matches!(listen_host.trim(), "0.0.0.0" | "[::]" | "::" | "");
    if wildcard && is_loopback_host(target_host) {
        return Err(self_loop_error(listen_port));
    }
    Ok(())
}

/// 自连错误：沿用旧有的稳定错误码与文案，`params.port` 是监听 / 目标同端口。
fn self_loop_error(listen_port: i64) -> DomainError {
    DomainError::with_params(
        "forward.self_loop",
        json!({ "port": listen_port }),
        format!(
            "目标指向本机同一端口 {listen_port}，会形成自连回环；请填写实际落地地址或换一个目标端口"
        ),
    )
}

/// 规范化主机名，供本机地址比较：
/// `trim`、去掉 IPv6 方括号与域名尾点、域名转小写；IP 字面量统一成
/// `IpAddr` 的规范文本（IPv4-mapped IPv6 还原成 IPv4），这样
/// `[2001:db8::1]`、`2001:DB8::1`、`::ffff:1.2.3.4` 与 `1.2.3.4` 都能命中。
pub fn host_key(host: &str) -> String {
    let trimmed = host.trim();
    let bare = trimmed
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(trimmed);
    let bare = bare.trim_end_matches('.');
    match bare.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V6(ipv6)) => match ipv6.to_ipv4_mapped() {
            Some(ipv4) => ipv4.to_string(),
            None => std::net::IpAddr::V6(ipv6).to_string(),
        },
        Ok(ip) => ip.to_string(),
        Err(_) => bare.to_ascii_lowercase(),
    }
}

/// 在 [`ensure_not_self_loop`]（通配监听 + 回环地址）之外，再比对目标是否
/// 命中本服务器自己的地址（`address` / `internal_address` / 网卡 IP 等）。
///
/// 同一端口的「本机目标」同样会形成自连回环，并复用同一个稳定错误码
/// `forward.self_loop`。比较是规范化后的字符串 / IP 比较（不含 DNS 解析）；
/// 主机名解析出来的本机 IP 由调用方加入 `local_hosts`。
pub fn ensure_not_self_loop_with_locals(
    listen_host: &str,
    listen_port: i64,
    target_host: &str,
    target_port: i64,
    local_hosts: &[String],
) -> Result<(), DomainError> {
    ensure_not_self_loop(listen_host, listen_port, target_host, target_port)?;
    if listen_port != target_port {
        return Ok(());
    }
    let target = host_key(target_host);
    if !target.is_empty() && local_hosts.iter().any(|local| host_key(local) == target) {
        return Err(self_loop_error(listen_port));
    }
    Ok(())
}

/// 目标地址是否是本机回环（不解析 DNS，只认最常见的几种写法）。
///
/// 自动分配端口时用它决定是否要避开目标端口，避免刚分到的监听端口
/// 立刻被 [`ensure_not_self_loop`] 判成自连。
pub fn is_loopback_host(host: &str) -> bool {
    let lowercase = host.trim().to_ascii_lowercase();
    if matches!(lowercase.as_str(), "localhost" | "localhost.") {
        return true;
    }
    let bare = host
        .trim()
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host.trim());
    match bare.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V6(ipv6)) => ipv6
            .to_ipv4_mapped()
            .map_or_else(|| ipv6.is_loopback(), |ipv4| ipv4.is_loopback()),
        Ok(std::net::IpAddr::V4(ipv4)) => ipv4.is_loopback(),
        Err(_) => false,
    }
}

/// 成员自助目标禁止指向的 IP 范围。
///
/// * loopback：`127.0.0.0/8`、`::1`，以及 IPv4-mapped `::ffff:127.0.0.0/8`；
/// * unspecified：`0.0.0.0`、`::`；
/// * link-local：`169.254.0.0/16`（含云元数据 169.254.169.254）、`fe80::/10`；
/// * multicast：`224.0.0.0/4`、`ff00::/8`；
/// * shared：`100.64.0.0/10`（含阿里云元数据 `100.100.100.200`）；
/// * IPv6 元数据：`fd00:ec2::254`（AWS IMDS IPv6）。
///
/// IPv4-mapped IPv6 先还原成 IPv4 再判断，否则 `::ffff:127.0.0.1` 会绕过。
/// RFC1918（`10/8`、`172.16/12`、`192.168/16`）与普通 ULA（`fc00::/7`）**不在**
/// 禁止范围：成员把流量转发到同内网目标是既有用法；这里只封「本机管理端口 /
/// 云元数据 / 链路本地 / 共享地址（CGNAT）」这类不应由公网成员触达的地址。
/// 已知的 IPv6 元数据地址（如 `fd00:ec2::254`）是 ULA 中的特例，单独拒绝。
pub fn is_forbidden_target_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => is_forbidden_target_v4(ip),
        std::net::IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
            Some(ip) => is_forbidden_target_v4(ip),
            None => {
                ip.is_loopback()
                    || ip.is_unspecified()
                    || ip.is_multicast()
                    // `fe80::/10`：前 10 位固定，第 2 个字节高 2 位为 10。
                    || (ip.segments()[0] & 0xffc0) == 0xfe80
                    // AWS IMDS IPv6；普通 ULA 仍按既有内网转发用法放行。
                    || is_metadata_ipv6(ip)
            }
        },
    }
}

fn is_forbidden_target_v4(ip: std::net::Ipv4Addr) -> bool {
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_link_local()
        || ip.is_multicast()
        || is_shared_address_v4(ip)
}

/// AWS IPv6 元数据地址（`fd00:ec2::254`）。普通 ULA 不能整体禁止，只能点名
/// 已知的元数据端点。
fn is_metadata_ipv6(ip: std::net::Ipv6Addr) -> bool {
    ip == std::net::Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254)
}

/// 共享地址 `100.64.0.0/10`（运营商级 NAT / 部分云元数据）。
fn is_shared_address_v4(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 100 && (64..=127).contains(&octets[1])
}

/// 成员自助目标经**主机名解析**后不允许落到的私有/内部网段。
///
/// 与 [`is_forbidden_target_ip`] 分开：直接填写的 RFC1918 / ULA 地址仍是既有
/// 内网转发用法（显式、可审计），但主机名解析到这些网段等于让 DNS 决定流量
/// 去向，容易被 DNS rebinding 指向内网服务，所以只对「解析结果」加严。
///
/// * RFC1918：`10/8`、`172.16/12`、`192.168/16`；
/// * IPv6 ULA：`fc00::/7`；
/// * 共享地址 `100.64/10`（运营商级 NAT，公网成员不应主动触达）。
///
/// IPv4-mapped IPv6 同样先还原成 IPv4 再判断。
pub fn is_private_target_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => is_private_target_v4(ip),
        std::net::IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
            Some(ip) => is_private_target_v4(ip),
            None => (ip.segments()[0] & 0xfe00) == 0xfc00,
        },
    }
}

fn is_private_target_v4(ip: std::net::Ipv4Addr) -> bool {
    // `is_private` 覆盖 10/8、172.16/12、192.168/16；`is_shared` 已弃用/不稳定，
    // 这里手写 100.64/10（运营商级 NAT，公网成员不应主动触达）。
    ip.is_private() || is_shared_address_v4(ip)
}

/// 自助转发的生效额度快照（迁移 0044）。
///
/// 由 master 在每次写入前从库里现算，**不做缓存**：管理员改套餐后立即生效。
/// `server_ids` 已升序去重。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ForwardAllowance {
    /// 生效中套餐里最大的 `forward_limit`；无套餐 / 全部为 0 时是 0。
    pub limit: i64,
    /// 允许落地的服务器并集。
    pub server_ids: Vec<String>,
}

impl ForwardAllowance {
    /// `grants` 只应包含**生效中**的套餐：`(forward_limit, 服务器白名单)`。
    ///
    /// 白名单只合并 `forward_limit > 0` 的套餐：不发放条数的套餐不应该
    /// 顺带把服务器放行（否则「限额 0 + 白名单」会让用户能借用别的套餐的额度
    /// 落到一台本不该开放的服务器上）。
    pub fn from_grants(grants: &[(i64, Vec<String>)]) -> Self {
        let limit = grants.iter().map(|(limit, _)| *limit).max().unwrap_or(0);
        let mut server_ids = BTreeSet::new();
        for (grant_limit, servers) in grants {
            if *grant_limit <= 0 {
                continue;
            }
            server_ids.extend(servers.iter().filter(|id| !id.is_empty()).cloned());
        }
        Self {
            limit,
            server_ids: server_ids.into_iter().collect(),
        }
    }

    /// 是否允许在该服务器上创建转发。
    ///
    /// 白名单只有几台服务器，线性比较足够；不依赖「调用方一定按升序构造」，
    /// 避免以后手工构造 `ForwardAllowance` 时静默漏判。
    pub fn allows_server(&self, server_id: &str) -> bool {
        self.server_ids.iter().any(|id| id == server_id)
    }
}

/// 自动给用户创建的转发起一个名字（用户不需要填名称）。
///
/// 取 `目标地址:目标端口`，超出名称上限时按字符截断；名称只用于管理端
/// 列表与审计展示，不参与任何路由判断。
pub fn default_owner_name(target_host: &str, target_port: i64) -> String {
    let suffix = format!(":{target_port}");
    let budget = NAME_MAX_CHARS.saturating_sub(suffix.chars().count());
    let host: String = target_host.trim().chars().take(budget).collect();
    format!("{host}{suffix}")
}

/// 用户视角的入口地址：`服务器地址:自动分配端口`。
///
/// 服务器地址按「主机名 / IPv4 / 未加方括号的 IPv6」处理；IPv6 会补方括号，
/// 保证前端可以直接展示或复制进客户端。
pub fn entry_address(address: &str, port: i64) -> String {
    let address = address.trim();
    let host = if address.starts_with('[') || address.matches(':').count() < 2 {
        address.to_string()
    } else {
        format!("[{address}]")
    };
    format!("{host}:{port}")
}

/// 转发流量采样差值（只在这里定义一次，主控落库与单测共用）。
///
/// Agent 上报的是**累计字节**，主控每轮用 `current - last` 求增量：
///
/// * 正常递增：`current - last`；
/// * 计数器重置（Agent 重启 / 规则重建）：`current < last` 时取 `current`，
///   不回退、不记负数——否则一次重启会把套餐用量扣成负数；
/// * 两边都做非负钳制：数据库里的 `last` 理论上是非负的，脏数据也不能让
///   「回退」伪装成一次巨额增量。
pub fn traffic_delta(last: i64, current: i64) -> i64 {
    let last = last.max(0);
    let current = current.max(0);
    if current < last {
        current
    } else {
        current - last
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listen_and_target_ports_are_range_checked() {
        assert!(validate_listen_port(1).is_ok());
        assert!(validate_listen_port(65535).is_ok());
        for bad in [0, -1, 65536] {
            let error = validate_listen_port(bad).unwrap_err();
            assert_eq!(error.code, "forward.listen_port_invalid", "bad={bad}");
            assert!(error.message.contains("1-65535"), "{}", error.message);
        }

        assert!(validate_target_port(443).is_ok());
        for bad in [0, 65536] {
            let error = validate_target_port(bad).unwrap_err();
            assert_eq!(error.code, "forward.target_port_invalid", "bad={bad}");
        }
    }

    #[test]
    fn self_loop_is_rejected() {
        let error = ensure_not_self_loop("0.0.0.0", 8443, "127.0.0.1", 8443).unwrap_err();
        assert_eq!(error.code, "forward.self_loop");
        // 端口不同、目标是外网地址、监听在具体地址上，都不算自连
        assert!(ensure_not_self_loop("0.0.0.0", 8443, "127.0.0.1", 443).is_ok());
        assert!(ensure_not_self_loop("0.0.0.0", 8443, "10.0.0.8", 8443).is_ok());
        assert!(ensure_not_self_loop("10.0.0.2", 8443, "127.0.0.1", 8443).is_ok());
    }

    #[test]
    fn self_loop_detection_matches_server_local_addresses_and_ipv6_spellings() {
        let locals = vec![
            "1.2.3.4".to_string(),
            "10.10.0.2".to_string(),
            "2001:db8::9".to_string(),
            "server.example".to_string(),
        ];
        for target in [
            "1.2.3.4",
            "[::ffff:1.2.3.4]",
            "10.10.0.2",
            "2001:DB8::9",
            "[2001:db8::9]",
            "SERVER.EXAMPLE.",
        ] {
            let error = ensure_not_self_loop_with_locals("0.0.0.0", 8443, target, 8443, &locals)
                .unwrap_err();
            assert_eq!(error.code, "forward.self_loop", "target={target}");
            assert_eq!(error.params, json!({ "port": 8443 }));
        }
        // 端口不同或目标不是这台机器的地址都放行。
        for (target, target_port) in [
            ("1.2.3.4", 443),
            ("203.0.113.9", 8443),
            ("10.0.0.8", 8443),
            ("2001:db8::1", 8443),
            ("other.example", 8443),
        ] {
            assert!(
                ensure_not_self_loop_with_locals("0.0.0.0", 8443, target, target_port, &locals)
                    .is_ok(),
                "target={target}:{target_port}"
            );
        }
        assert_eq!(host_key(" [2001:DB8::1] "), "2001:db8::1");
        assert_eq!(host_key("::ffff:1.2.3.4"), "1.2.3.4");
        assert_eq!(host_key("Example.COM."), "example.com");
    }

    #[test]
    fn api_and_sshd_ports_are_reserved() {
        for port in [22, 10085] {
            let error = ensure_port_not_reserved(port).unwrap_err();
            assert_eq!(error.code, "forward.port_reserved");
            assert_eq!(error.params, json!({ "port": port }));
            assert!(error.message.contains("保留端口"), "{}", error.message);
        }
        assert!(ensure_port_not_reserved(2222).is_ok(), "只黑名单 22 本身");
        assert!(is_reserved_port(API_PORT));
        assert!(is_reserved_port(SSHD_PORT));
    }

    #[test]
    fn target_host_is_trimmed_and_length_checked() {
        assert_eq!(
            normalize_target_host("  10.0.0.8 ").unwrap(),
            "10.0.0.8",
            "首尾空白必须去掉"
        );
        assert_eq!(
            normalize_target_host(&"a".repeat(TARGET_HOST_MAX_CHARS)).unwrap(),
            "a".repeat(TARGET_HOST_MAX_CHARS)
        );

        let empty = normalize_target_host("   ").unwrap_err();
        assert_eq!(empty.code, "forward.target_host_required");

        let too_long = normalize_target_host(&"a".repeat(TARGET_HOST_MAX_CHARS + 1)).unwrap_err();
        assert_eq!(too_long.code, "forward.target_host_too_long");
        assert_eq!(too_long.params, json!({ "max": TARGET_HOST_MAX_CHARS }));
    }

    #[test]
    fn target_host_rejects_inner_whitespace_and_control_characters() {
        // 合法域名 / IPv4 / IPv6（含方括号）仍通过。
        for valid in [
            "example.com",
            "sub.example.com.",
            "10.0.0.8",
            "[2001:db8::1]",
            "2001:db8::1",
        ] {
            assert_eq!(
                normalize_target_host(valid).unwrap(),
                valid,
                "valid={valid}"
            );
        }

        // 内部空白 / 控制字符会破坏 realm TOML，必须拒绝（不能只 trim 掉首尾）。
        for bad in [
            "10.0.0.1\nfoo",
            "10.0.0.1\r\nfoo",
            "exa\tmple.com",
            "foo bar",
            "example.com\u{0000}",
            "example.com\u{00a0}tail",
            "line1\nline2",
        ] {
            let error = normalize_target_host(bad).unwrap_err();
            assert_eq!(
                error.code, "forward.target_host_invalid",
                "bad={bad:?} message={}",
                error.message
            );
            assert!(
                error.message.contains("空白") && error.message.contains("whitespace"),
                "错误信息要中英双语：{}",
                error.message
            );
        }
        // 首尾空白仍按既有行为 trim 掉。
        assert_eq!(
            normalize_target_host("\t example.com \n").unwrap(),
            "example.com"
        );
    }

    #[test]
    fn desired_ids_are_prefixed_and_stable() {
        assert_eq!(desired_id("abc"), "fwd-abc");
        assert!(desired_id("abc").starts_with(DESIRED_ID_PREFIX));
        assert_ne!(
            desired_id("abc"),
            crate::chains::forward_id("abc", 0, "srv-a", 1),
            "独立转发与链推导的 id 前缀必须不同"
        );
    }

    #[test]
    fn name_is_required_and_bounded() {
        assert_eq!(normalize_name(" 香港中转 ").unwrap(), "香港中转");
        assert_eq!(
            normalize_name(&"a".repeat(NAME_MAX_CHARS)).unwrap(),
            "a".repeat(NAME_MAX_CHARS)
        );
        assert_eq!(
            normalize_name("\t ").unwrap_err().code,
            "forward.name_required"
        );
        assert_eq!(
            normalize_name(&"a".repeat(NAME_MAX_CHARS + 1))
                .unwrap_err()
                .code,
            "forward.name_too_long"
        );
    }

    #[test]
    fn allowance_takes_the_max_limit_and_unions_whitelists() {
        // 多套餐取最大值，白名单取并集（升序去重）。
        let allowance = ForwardAllowance::from_grants(&[
            (2, vec!["srv-b".into(), "srv-a".into()]),
            (5, vec!["srv-c".into(), "srv-a".into()]),
            (1, vec!["srv-z".into()]),
        ]);
        assert_eq!(allowance.limit, 5);
        assert_eq!(
            allowance.server_ids,
            vec!["srv-a", "srv-b", "srv-c", "srv-z"]
        );
        assert!(allowance.allows_server("srv-b"));
        assert!(!allowance.allows_server("srv-x"));

        // 没有套餐 / 全部 limit = 0：条数为 0，且没有任何服务器被放行。
        let none = ForwardAllowance::from_grants(&[]);
        assert_eq!(none, ForwardAllowance::default());
        assert!(!none.allows_server("srv-a"));

        let zero = ForwardAllowance::from_grants(&[(0, vec!["srv-a".into()])]);
        assert_eq!(zero.limit, 0);
        assert!(
            zero.server_ids.is_empty(),
            "限额 0 的套餐不能顺带放行服务器"
        );
        assert!(!zero.allows_server("srv-a"));

        // 过滤空 id，避免空串被当成一台服务器。
        let dirty = ForwardAllowance::from_grants(&[(1, vec![String::new(), "srv-a".into()])]);
        assert_eq!(dirty.server_ids, vec!["srv-a"]);
    }

    #[test]
    fn entry_address_brackets_ipv6_and_keeps_hosts_plain() {
        assert_eq!(entry_address("203.0.113.7", 20000), "203.0.113.7:20000");
        assert_eq!(
            entry_address(" hk.example.com ", 8443),
            "hk.example.com:8443"
        );
        assert_eq!(entry_address("2001:db8::1", 20000), "[2001:db8::1]:20000");
        assert_eq!(entry_address("[2001:db8::1]", 20000), "[2001:db8::1]:20000");
    }

    #[test]
    fn default_owner_name_uses_target_and_is_truncated() {
        assert_eq!(default_owner_name(" 10.0.0.8 ", 443), "10.0.0.8:443");
        let long = default_owner_name(&"a".repeat(TARGET_HOST_MAX_CHARS), 443);
        assert_eq!(long.chars().count(), NAME_MAX_CHARS);
        assert!(long.ends_with("443"), "截断后至少保留端口：{long}");
    }

    #[test]
    fn loopback_hosts_are_recognized() {
        for host in [
            "127.0.0.1",
            "127.0.0.2",
            "::ffff:127.0.0.1",
            " localhost ",
            "::1",
            "[::1]",
        ] {
            assert!(is_loopback_host(host), "host={host}");
        }
        for host in ["10.0.0.8", "example.com", "0.0.0.0"] {
            assert!(!is_loopback_host(host), "host={host}");
        }
    }

    #[test]
    fn forbidden_target_ips_cover_v4_v6_and_mapped_addresses() {
        use std::net::IpAddr;

        let forbidden = [
            "127.0.0.1",
            "127.255.255.254",
            "0.0.0.0",
            "169.254.169.254",
            "169.254.0.1",
            "224.0.0.1",
            "239.255.255.250",
            "::1",
            "::",
            "fe80::1",
            "febf:ffff::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            // 共享地址 / 云元数据：字面量也必须拒绝。
            "100.64.0.1",
            "100.64.0.0",
            "100.100.100.200",
            "100.127.255.254",
            "::ffff:100.64.0.1",
            "::ffff:100.100.100.200",
            // AWS IMDS IPv6（普通 ULA 仍放行）。
            "fd00:ec2::254",
            "FD00:EC2::254",
        ];
        for host in forbidden {
            let ip: IpAddr = host.parse().unwrap();
            assert!(is_forbidden_target_ip(ip), "host={host} 必须被拒绝");
        }

        let allowed = [
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "8.8.8.8",
            // 100.128/10 不属于 100.64/10，不能被误伤。
            "100.128.0.1",
            "2001:db8::1",
            "2606:4700:4700::1111",
            "fc00::1",
            "fd12:3456::1",
            // 普通元数据 IPv4 之外、非 fd00:ec2::254 的 ULA 仍放行。
            "fd00:ec2::253",
        ];
        for host in allowed {
            let ip: IpAddr = host.parse().unwrap();
            assert!(!is_forbidden_target_ip(ip), "host={host} 不能被误伤");
        }
    }

    /// 解析结果里的私有/共享地址比「字面量」更严格：主机名不能把成员转发
    /// 悄悄指向内网。字面量仍由调用方按既有行为放行。
    #[test]
    fn private_resolution_targets_are_flagged_but_public_ones_are_not() {
        use std::net::IpAddr;

        let private = [
            "10.0.0.1",
            "10.255.255.254",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.0.1",
            "100.64.0.1",
            "100.127.255.254",
            "fc00::1",
            "fd12:3456::1",
            "::ffff:10.0.0.1",
        ];
        for host in private {
            let ip: IpAddr = host.parse().unwrap();
            assert!(is_private_target_ip(ip), "host={host} 必须判为私有");
        }

        let public = [
            "1.1.1.1",
            "8.8.8.8",
            "172.32.0.1",
            "100.128.0.1",
            "192.169.0.1",
            "2001:db8::1",
            "2606:4700:4700::1111",
        ];
        for host in public {
            let ip: IpAddr = host.parse().unwrap();
            assert!(!is_private_target_ip(ip), "host={host} 不能被误判");
        }
    }

    #[test]
    fn traffic_delta_accumulates_increments() {
        // 首次采样：last = 0、current = 100 → 计 100。
        assert_eq!(traffic_delta(0, 100), 100);
        // 增量采样：last = 100、current = 250 → 计 150。
        assert_eq!(traffic_delta(100, 250), 150);
        // 没有新流量：计 0。
        assert_eq!(traffic_delta(250, 250), 0);
        // 进程刚启动、还没跑流量：计 0。
        assert_eq!(traffic_delta(0, 0), 0);
    }

    #[test]
    fn traffic_delta_treats_counter_reset_as_current() {
        // 计数器重置：last = 250、current = 30 → 计 30（不是 -220）。
        assert_eq!(traffic_delta(250, 30), 30);
        // 恰好归零：本轮计 0，下一轮从新基线开始。
        assert_eq!(traffic_delta(250, 0), 0);
        // 脏的负 last 不能放大增量。
        assert_eq!(traffic_delta(-100, 30), 30);
        // 脏的负 current 按 0 处理，绝不产生负数。
        assert_eq!(traffic_delta(100, -5), 0);
    }
}
