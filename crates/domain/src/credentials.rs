//! 订阅凭据派生：不建表，按 `(user, node)` 确定性生成子账户。
//!
//! 设计见 `docs/SUBSCRIBE.md` §2：
//!
//! ```text
//! sub_uuid  = UUIDv4(HMAC-SHA256(master_secret, "v1/{user_id}/{node_id}")[..16])
//! ss_key    = base64(HMAC-SHA256(master_secret, "ss2022/{user_id}/{node_id}"))
//! email     = "{user_id}@{node_tag}"   ← 只用于 Xray 的 stats 分桶
//! ```
//!
//! * master secret 存 `settings(key = hmac_secret_v1)`，首次调用时随机生成；
//! * `v1/` 前缀是轮换锚点：换 secret 只要写 `hmac_secret_v2`，老订阅自然失效；
//! * Shadowsocks 2022 的每用户密钥走**独立前缀** `ss2022/`：它和 vless 的 UUID
//!   是两套凭据，不能共用同一段密钥材料（否则泄漏一个等于泄漏另一个）；
//! * 派生是纯函数，同一对 `(user, node)` 在任何一次重启后都得到同一个凭据。
//! * 每个用户还有订阅凭据世代 `users.subscription_credential_version`（迁移
//!   0098）。世代 0 保持上面历史派生**逐字节不变**（旧库升级后已下发的
//!   client 不会因为升级而失效）；用户重置订阅链接时世代 +1，派生域变成
//!   `v1/g{version}/{user_id}/{node_id}`（SS2022 同理），该用户所有节点的
//!   UUID / 密码同时轮换，其他用户与其他世代互不影响。

use hmac::{Hmac, Mac};
use sha2::Sha256;
use sqlx::SqlitePool;

use crate::repo;
use crate::secret_box::{self, SecretKey};

/// settings 表里 master secret 的键名；版本号写在键里，便于整体轮换。
pub const MASTER_SECRET_KEY: &str = "hmac_secret_v1";

/// 订阅凭据世代：0 = 历史派生（升级兼容）；重置订阅链接后单调递增。
///
/// 与 `users.subscription_credential_version` 同一个整数；负数 / 脏值按 0
/// 处理（历史数据没有该列时也走 0），不会 panic。
pub fn credential_context(domain: &str, user_id: &str, node_id: &str, version: i64) -> String {
    if version <= 0 {
        format!("{domain}/{user_id}/{node_id}")
    } else {
        format!("{domain}/g{version}/{user_id}/{node_id}")
    }
}

/// 32 字节随机 secret。用两个 UUIDv4 拼出来，不额外引入 rand。
const SECRET_LEN: usize = 32;

/// 读取 master secret；不存在时生成并写入，之后所有调用复用同一份。
///
/// 并发首启时以先写入者为准（`INSERT ... ON CONFLICT DO NOTHING` + 回读），
/// 否则同一实例上会出现两批互相不认的订阅。
pub async fn master_secret(pool: &SqlitePool, key: &SecretKey) -> anyhow::Result<String> {
    if let Some(existing) = repo::settings::get(pool, MASTER_SECRET_KEY).await? {
        // 迁移 0058 之后这里是 `enc:v1:` 密文；更早的库仍是明文，读取侧兼容。
        return secret_box::reveal_setting(key, &existing);
    }

    let mut secret = [0u8; SECRET_LEN];
    secret[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    secret[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    // 新生成的 master secret 直接以密文落库；并发首启时先写入者胜出。
    let sealed = secret_box::encrypt_setting(key, &hex::encode(secret));
    let stored = repo::settings::get_or_init(pool, MASTER_SECRET_KEY, &sealed).await?;
    secret_box::reveal_setting(key, &stored)
}

/// 只读检查主密钥是否可用：`hmac_secret_v1` 已存在时必须能用当前主密钥解开。
///
/// 不生成、不写库（就绪探针不能有副作用）；返回 `Ok(false)` 表示新库尚未
/// 生成 master secret（正常，不算故障），返回 `Err` 表示密文无法解密 /
/// 数据库读取失败。错误里只可能出现键名，不包含任何密钥材料。
pub async fn master_secret_readable(pool: &SqlitePool, key: &SecretKey) -> anyhow::Result<bool> {
    match repo::settings::get(pool, MASTER_SECRET_KEY).await? {
        Some(existing) => {
            secret_box::reveal_setting(key, &existing)?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// 某个用户在某节点上的子账户 UUID（稳定、可归因）。
pub fn sub_uuid(secret: &str, user_id: &str, node_id: &str) -> String {
    sub_uuid_versioned(secret, user_id, node_id, 0)
}

/// 同 [`sub_uuid`]，但把用户的订阅凭据世代纳入派生域。
///
/// `version <= 0` 与历史 [`sub_uuid`] 完全一致；`version > 0` 是重置订阅后
/// 的新凭据（同一用户的所有节点一起变化，不同用户 / 节点仍互相隔离）。
pub fn sub_uuid_versioned(secret: &str, user_id: &str, node_id: &str, version: i64) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC 接受任意长度密钥，不会失败");
    mac.update(credential_context("v1", user_id, node_id, version).as_bytes());
    let digest = mac.finalize().into_bytes();

    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);

    // RFC 4122：version = 4，variant = RFC 4122（最高两位 10）。
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    uuid::Uuid::from_bytes(bytes).to_string()
}

/// Xray 流量统计用的 email，按 `{user_id}@{node_tag}` 聚合就能落到人和节点。
///
/// 注意：`traffic_daily.subject` **不是**这个 email。落库时 subject 直接写
/// `user_id`（见 `repo::stats::traffic_trend_for_subject`，那里是精确相等比较），
/// 所以对 `traffic_daily` 做查询或补数据时要用纯 user_id，别带 `@tag`。
pub fn sub_email(user_id: &str, node_tag: &str) -> String {
    format!("{user_id}@{node_tag}")
}

/// SS2022 每用户密钥：**长度必须与方法匹配**的标准 base64 编码密钥。
///
/// SS2022 的 user 密码必须是「和 `openssl rand -base64 <len>` 等价」的密钥：
/// Xray 会对每个 user 的 `password` 做 base64 解码，再按方法的
/// `KeySaltLength`（AES-128 = 16，AES-256 / ChaCha20 = 32）校验；
/// 长度不匹配时 Xray **拒绝加载整份配置**，不是只让这个用户连不上。
/// 所以这里按方法截断 HMAC-SHA256 摘要，而不是固定输出 32 字节。
///
/// 32 字节档保持历史实现（完整摘要），已有用户的凭据不会因为本次修复而变化；
/// 16 字节档是新行为（旧实现给 128 位方法也发 32 字节，配置必然加载失败）。
///
/// **派生域**是 `ss2022/{user_id}/{node_id}`，和 [`sub_uuid`] 的 `v1/` 明确分开：
/// 两套凭据由同一份 master secret 派生，但绝不能互相泄露等价关系。
pub fn ss2022_user_key_len(secret: &str, user_id: &str, node_id: &str, key_len: usize) -> String {
    ss2022_user_key_len_versioned(secret, user_id, node_id, key_len, 0)
}

/// 同 [`ss2022_user_key_len`]，但把用户的订阅凭据世代纳入派生域。
///
/// UUID 与 SS2022 密码必须一起轮换：只换 UUID 会让旧 SS 密码继续可用。
pub fn ss2022_user_key_len_versioned(
    secret: &str,
    user_id: &str,
    node_id: &str,
    key_len: usize,
    version: i64,
) -> String {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;

    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC 接受任意长度密钥，不会失败");
    mac.update(credential_context("ss2022", user_id, node_id, version).as_bytes());
    let digest = mac.finalize().into_bytes();
    // 只允许 16 / 32 两个合法长度；异常输入截到摘要长度，绝不 panic。
    let key_len = key_len.clamp(1, digest.len());
    STANDARD.encode(&digest[..key_len])
}

/// 隧道每跳的 HMAC 密钥：`HMAC-SHA256(master_secret, "tunnel/{chain_id}/{seq}")`。
///
/// 输出原样 32 字节；调用方（主控）负责 base64 后放进 [`pierwave_proto::TunnelSpec`]。
/// `seq` 是 Listener 所在组的序号（2 跳链固定为 1），这样同一台服务器上的
/// 不同链路拿到不同密钥。该函数是纯函数，重启/重放派生结果稳定。
pub fn tunnel_hop_secret(secret: &str, chain_id: &str, seq: i64) -> [u8; 32] {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC 接受任意长度密钥，不会失败");
    mac.update(format!("tunnel/{chain_id}/{seq}").as_bytes());
    let digest = mac.finalize().into_bytes();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest);
    key
}

/// 隧道每跳密钥的 base64 形式（44 字符，含 padding），可直接放进
/// `TunnelSpec.hop_secret`。主控不需要自己引入 base64 依赖。
pub fn tunnel_hop_secret_b64(secret: &str, chain_id: &str, seq: i64) -> String {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    STANDARD.encode(tunnel_hop_secret(secret, chain_id, seq))
}

/// 32 字节档的 SS2022 每用户密钥（AES-256 / ChaCha20）。
pub fn ss2022_user_key(secret: &str, user_id: &str, node_id: &str) -> String {
    ss2022_user_key_len(secret, user_id, node_id, 32)
}

/// 客户端实际填写的 Shadowsocks 密码。
///
/// * SS2022 多用户：客户端密码 = `ServerPassword:UserPassword`（服务端密钥在前，
///   每个用户的密钥在后）；
/// * 旧 AEAD 多用户：inbound 的 `password` 被忽略，用户密码就是客户端密码。
///
/// `server_key` 只在 SS2022 下传入；空串/纯空白按「没有服务端密钥」处理，
/// 避免拼出 `:user` 这种客户端一定连不上的形态。
pub fn ss_client_password(server_key: Option<&str>, user_password: &str) -> String {
    match server_key.map(str::trim).filter(|key| !key.is_empty()) {
        Some(server_key) => format!("{server_key}:{user_password}"),
        None => user_password.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn same_pair_is_stable() {
        let first = sub_uuid(SECRET, "user-1", "node-1");
        let second = sub_uuid(SECRET, "user-1", "node-1");

        assert_eq!(first, second);
    }

    #[test]
    fn different_node_or_user_changes_the_uuid() {
        let base = sub_uuid(SECRET, "user-1", "node-1");

        assert_ne!(base, sub_uuid(SECRET, "user-1", "node-2"));
        assert_ne!(base, sub_uuid(SECRET, "user-2", "node-1"));
        assert_ne!(base, sub_uuid("another-secret", "user-1", "node-1"));
    }

    #[test]
    fn version_zero_keeps_the_historical_derivation_and_positive_versions_rotate() {
        let legacy = sub_uuid(SECRET, "user-1", "node-1");
        // 旧库 / 未重置用户必须继续拿到同一个 UUID（升级不能踢掉已下发 client）。
        assert_eq!(sub_uuid_versioned(SECRET, "user-1", "node-1", 0), legacy);
        assert_eq!(sub_uuid_versioned(SECRET, "user-1", "node-1", -3), legacy);

        let v1 = sub_uuid_versioned(SECRET, "user-1", "node-1", 1);
        let v2 = sub_uuid_versioned(SECRET, "user-1", "node-1", 2);
        assert_ne!(v1, legacy, "重置后旧 UUID 必须失效");
        assert_ne!(v2, v1, "每次重置都要再换一代");
        // 稳定：同一世代重复派生不变。
        assert_eq!(sub_uuid_versioned(SECRET, "user-1", "node-1", 1), v1);
        // 隔离：不同用户 / 不同节点在同一世代仍然不同。
        assert_ne!(v1, sub_uuid_versioned(SECRET, "user-2", "node-1", 1));
        assert_ne!(v1, sub_uuid_versioned(SECRET, "user-1", "node-2", 1));
    }

    #[test]
    fn uuid_is_rfc4122_version_4() {
        let raw = sub_uuid(SECRET, "user-1", "node-1");

        assert_eq!(raw.len(), 36);
        let parsed = uuid::Uuid::parse_str(&raw).expect("输出必须是合法 UUID");
        assert_eq!(parsed.get_version_num(), 4);
        assert_eq!(parsed.get_variant(), uuid::Variant::RFC4122);

        let bytes = raw.as_bytes();
        assert_eq!(bytes[8], b'-');
        assert_eq!(bytes[13], b'-');
        assert_eq!(bytes[18], b'-');
        assert_eq!(bytes[23], b'-');
        assert_eq!(bytes[14], b'4');
        assert!(matches!(bytes[19], b'8' | b'9' | b'a' | b'b'));
    }

    #[test]
    fn tunnel_hop_secret_is_stable_and_domain_separated() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;

        let first = tunnel_hop_secret(SECRET, "chain-1", 1);
        assert_eq!(first, tunnel_hop_secret(SECRET, "chain-1", 1));
        assert_eq!(
            STANDARD.encode(first).len(),
            44,
            "32 字节 base64 固定 44 字符"
        );
        assert_ne!(first, tunnel_hop_secret(SECRET, "chain-1", 2));
        assert_ne!(first, tunnel_hop_secret(SECRET, "chain-2", 1));
        assert_ne!(first, tunnel_hop_secret("another-secret", "chain-1", 1));

        // 与订阅凭据的派生域必须分开。
        assert_ne!(
            STANDARD.encode(first),
            ss2022_user_key(SECRET, "chain-1", "1"),
            "隧道密钥不能复用订阅凭据的派生域"
        );
    }

    #[test]
    fn email_is_user_at_node_tag() {
        assert_eq!(sub_email("user-1", "hk-01"), "user-1@hk-01");
    }

    /// 测试内复算 HMAC，用来证明 `ss2022/` 与 `v1/` 是两个不同的派生域。
    fn hmac_b64(prefix: &str, secret: &str, user_id: &str, node_id: &str) -> String {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{prefix}{user_id}/{node_id}").as_bytes());
        STANDARD.encode(mac.finalize().into_bytes())
    }

    #[test]
    fn ss2022_user_key_is_stable_and_32_bytes_of_base64() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;

        let first = ss2022_user_key(SECRET, "user-1", "node-1");
        assert_eq!(first, ss2022_user_key(SECRET, "user-1", "node-1"));

        let raw = STANDARD
            .decode(&first)
            .expect("2022 密钥必须是标准 base64（含 padding）");
        assert_eq!(raw.len(), 32, "SS2022 每用户密钥固定 32 字节");
        // `openssl rand -base64 32` 的输出是 44 字符（含一个 `=`）。
        assert_eq!(first.len(), 44);
        assert!(first.ends_with('='));
    }

    #[test]
    fn ss2022_user_key_length_follows_the_method() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;

        let key16 = ss2022_user_key_len(SECRET, "user-1", "node-1", 16);
        assert_eq!(STANDARD.decode(&key16).unwrap().len(), 16);
        // 16 字节档必须是完整摘要的前 16 字节，这样两档是同一个派生域。
        assert_eq!(
            key16,
            STANDARD.encode(
                &STANDARD
                    .decode(ss2022_user_key(SECRET, "user-1", "node-1"))
                    .unwrap()[..16]
            )
        );

        // 32 字节档保持历史输出，不能被截断逻辑改掉。
        assert_eq!(
            ss2022_user_key_len(SECRET, "user-1", "node-1", 32),
            ss2022_user_key(SECRET, "user-1", "node-1")
        );
    }

    #[test]
    fn ss2022_user_key_differs_by_user_node_and_secret() {
        let base = ss2022_user_key(SECRET, "user-1", "node-1");

        assert_ne!(base, ss2022_user_key(SECRET, "user-1", "node-2"));
        assert_ne!(base, ss2022_user_key(SECRET, "user-2", "node-1"));
        assert_ne!(base, ss2022_user_key("another-secret", "user-1", "node-1"));
    }

    #[test]
    fn ss2022_key_rotates_with_the_credential_generation() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;

        let legacy = ss2022_user_key_len(SECRET, "user-1", "node-1", 32);
        assert_eq!(
            ss2022_user_key_len_versioned(SECRET, "user-1", "node-1", 32, 0),
            legacy
        );
        let v1 = ss2022_user_key_len_versioned(SECRET, "user-1", "node-1", 32, 1);
        assert_ne!(v1, legacy, "只换 UUID 不够：旧 SS2022 密码也必须失效");
        assert_eq!(STANDARD.decode(&v1).unwrap().len(), 32);
        let v1_128 = ss2022_user_key_len_versioned(SECRET, "user-1", "node-1", 16, 1);
        assert_eq!(STANDARD.decode(&v1_128).unwrap().len(), 16);
        assert_ne!(v1_128, ss2022_user_key_len(SECRET, "user-1", "node-1", 16));
        assert_ne!(
            v1,
            ss2022_user_key_len_versioned(SECRET, "user-2", "node-1", 32, 1)
        );
        assert_ne!(
            v1,
            ss2022_user_key_len_versioned(SECRET, "user-1", "node-2", 32, 1)
        );
    }

    #[test]
    fn ss2022_user_key_uses_its_own_prefix_not_the_uuid_one() {
        let key = ss2022_user_key(SECRET, "user-1", "node-1");

        assert_eq!(key, hmac_b64("ss2022/", SECRET, "user-1", "node-1"));
        assert_ne!(
            key,
            hmac_b64("v1/", SECRET, "user-1", "node-1"),
            "SS2022 密钥不能复用 vless 的派生域"
        );
        // UUID 是前 16 字节的另一种编码，两者不可能相等。
        assert_ne!(key, sub_uuid(SECRET, "user-1", "node-1"));
    }

    #[test]
    fn ss_client_password_joins_server_and_user_for_2022() {
        assert_eq!(
            ss_client_password(Some("SERVER_KEY="), "USER_KEY="),
            "SERVER_KEY=:USER_KEY="
        );
    }

    #[test]
    fn ss_client_password_falls_back_to_user_password_for_legacy_aead() {
        assert_eq!(ss_client_password(None, "user-password"), "user-password");
        // 空 server key 等同于「旧 AEAD 没有服务端密钥」，不能拼出 `:user`。
        assert_eq!(
            ss_client_password(Some(""), "user-password"),
            "user-password"
        );
        assert_eq!(
            ss_client_password(Some("   "), "user-password"),
            "user-password"
        );
    }
}
