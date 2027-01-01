//! REALITY 密钥推导：入站片段只存 `privateKey`，客户端要的是 `publicKey`。
//!
//! 两者在数学上绑定，面板让管理员手填一对密钥只会制造「用户连不上才发现」的故障，
//! 所以这里用 X25519 反推（见 `docs/SUBSCRIBE.md` §7.3）：
//!
//! ```text
//! publicKey = base64url_no_pad( X25519(privateKey_bytes, basepoint) )
//! ```
//!
//! 编码必须是 **URL-safe 且无填充**：这是 Xray `x25519` 的输出格式，客户端（v2rayN /
//! Clash.Meta / sing-box）按这个格式解析。用标准 base64 会带上 `+ / =`，反推出的密钥
//! 字节完全正确、但客户端解析失败，表现为「REALITY 节点连不上」。
//!
//! 片段里若显式给出了 `publicKey`（导入的配置），由调用方优先使用显式值。

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use serde_json::{Map, Value};
use x25519_dalek::{x25519, X25519_BASEPOINT_BYTES};

/// REALITY 服务端 `realitySettings` 的校验问题。
///
/// API 写入校验（`crates/master/src/routes/nodes.rs`）与 Xray 配置生成 / 订阅跳过
/// （`crates/domain/src/xray.rs::node_issue`）共用这一份判定，避免出现「API 放过、
/// 下发时才被 Xray 拒绝」的缺口。错误码与文案由调用方映射（API 需要中英双语，
/// 节点问题列表沿用简短中文）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RealitySettingsIssue {
    PrivateKeyRequired,
    PrivateKeyInvalid,
    DestRequired,
    ServerNamesRequired,
    ShortIdsRequired,
    ShortIdInvalid,
}

impl RealitySettingsIssue {
    pub fn code(self) -> &'static str {
        match self {
            Self::PrivateKeyRequired => "node.reality_private_key_required",
            Self::PrivateKeyInvalid => "node.reality_private_key_invalid",
            Self::DestRequired => "node.reality_dest_required",
            Self::ServerNamesRequired => "node.reality_server_names_required",
            Self::ShortIdsRequired => "node.reality_short_ids_required",
            Self::ShortIdInvalid => "node.reality_short_id_invalid",
        }
    }
}

/// 校验 REALITY 服务端 `realitySettings`（Xray 26 入站必填项）。
///
/// * `privateKey`：非空且可解析为 32 字节；
/// * `dest`（兼容旧写法 `target`）：非空字符串，例如 `www.apple.com:443`；
/// * `serverNames`（兼容 `serverName`）：非空字符串数组，每项非空；
/// * `shortIds`：非空数组，每项为长度不超过 16 的偶数位十六进制字符串（允许
///   空字符串，表示不校验 shortId）。
pub fn server_settings_issue(reality: &Map<String, Value>) -> Option<RealitySettingsIssue> {
    match reality.get("privateKey").and_then(Value::as_str) {
        Some(key) if key.trim().is_empty() => {
            return Some(RealitySettingsIssue::PrivateKeyRequired)
        }
        Some(key) if public_key_from_private(key).is_some() => {}
        Some(_) => return Some(RealitySettingsIssue::PrivateKeyInvalid),
        None => return Some(RealitySettingsIssue::PrivateKeyRequired),
    }

    let dest = ["dest", "target"]
        .iter()
        .filter_map(|key| reality.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .find(|value| !value.is_empty());
    if dest.is_none() {
        return Some(RealitySettingsIssue::DestRequired);
    }

    let names_ok = reality
        .get("serverNames")
        .and_then(Value::as_array)
        .is_some_and(|names| {
            !names.is_empty()
                && names
                    .iter()
                    .all(|name| name.as_str().is_some_and(|name| !name.trim().is_empty()))
        })
        || reality
            .get("serverName")
            .and_then(Value::as_str)
            .is_some_and(|name| !name.trim().is_empty());
    if !names_ok {
        return Some(RealitySettingsIssue::ServerNamesRequired);
    }

    let Some(short_ids) = reality.get("shortIds").and_then(Value::as_array) else {
        return Some(RealitySettingsIssue::ShortIdsRequired);
    };
    if short_ids.is_empty() {
        return Some(RealitySettingsIssue::ShortIdsRequired);
    }
    for short_id in short_ids {
        let Some(short_id) = short_id.as_str() else {
            return Some(RealitySettingsIssue::ShortIdInvalid);
        };
        let short_id = short_id.trim();
        // 空字符串是合法的「不校验 shortId」写法；其它值必须是 ≤16 字符的
        // 偶数位十六进制（Xray 服务端要求）。
        if short_id.is_empty() {
            continue;
        }
        if short_id.len() > 16
            || short_id.len() % 2 != 0
            || !short_id
                .chars()
                .all(|character| character.is_ascii_hexdigit())
        {
            return Some(RealitySettingsIssue::ShortIdInvalid);
        }
    }
    None
}

/// 从 base64 的 REALITY 私钥推出 base64url（无填充）公钥，与 `xray x25519` 输出一致。
///
/// 私钥常见两种编码：Xray 自己生成的是 URL-safe 无填充（43 字符），
/// 手工导入的可能是标准 base64。这里都接受；长度不是 32 字节或解码失败返回 `None`，
/// 由调用方记 warn 并跳过该节点（订阅是公开端点，不能 panic）。
pub fn public_key_from_private(private_key: &str) -> Option<String> {
    let private = decode_private_key(private_key)?;
    let public = x25519(private, X25519_BASEPOINT_BYTES);
    Some(URL_SAFE_NO_PAD.encode(public))
}

fn decode_private_key(raw: &str) -> Option<[u8; 32]> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let bytes = STANDARD
        .decode(raw)
        .ok()
        .or_else(|| STANDARD_NO_PAD.decode(raw).ok())
        .or_else(|| URL_SAFE.decode(raw).ok())
        .or_else(|| URL_SAFE_NO_PAD.decode(raw).ok())?;
    bytes.try_into().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 7748 §6.1 官方向量。
    const RFC7748_PRIVATE_HEX: &str =
        "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
    const RFC7748_PUBLIC_HEX: &str =
        "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a";

    #[test]
    fn derives_rfc7748_public_key() {
        let private_bytes = hex::decode(RFC7748_PRIVATE_HEX).unwrap();
        let private_b64 = STANDARD.encode(&private_bytes);

        let public_b64 = public_key_from_private(&private_b64).expect("RFC 向量必须能推导");
        let public_bytes = URL_SAFE_NO_PAD.decode(&public_b64).unwrap();

        assert_eq!(hex::encode(public_bytes), RFC7748_PUBLIC_HEX);
        // 编码必须和 `xray x25519` 一致：URL-safe、无填充
        assert!(
            !public_b64.contains(['+', '/', '=']),
            "输出了标准 base64：{public_b64}"
        );
    }

    #[test]
    fn accepts_url_safe_unpadded_private_key() {
        let private_bytes = hex::decode(RFC7748_PRIVATE_HEX).unwrap();
        let private_b64 = URL_SAFE_NO_PAD.encode(&private_bytes);

        let public_b64 =
            public_key_from_private(&private_b64).expect("Xray 私钥是 URL-safe 无填充");
        let public_bytes = URL_SAFE_NO_PAD.decode(&public_b64).unwrap();

        assert_eq!(hex::encode(public_bytes), RFC7748_PUBLIC_HEX);
    }

    #[test]
    fn invalid_private_key_returns_none_instead_of_panicking() {
        assert!(public_key_from_private("").is_none());
        assert!(public_key_from_private("not base64!!!").is_none());
        // 合法 base64 但长度不是 32 字节。
        assert!(public_key_from_private(&STANDARD.encode([0u8; 16])).is_none());
    }

    fn reality_settings(overrides: Value) -> Map<String, Value> {
        let mut base = serde_json::json!({
            "dest": "www.apple.com:443",
            "serverNames": ["www.apple.com"],
            "privateKey": URL_SAFE_NO_PAD.encode([7u8; 32]),
            "shortIds": ["abcd1234", ""],
        });
        for (key, value) in overrides.as_object().unwrap() {
            base[key] = value.clone();
        }
        base.as_object().unwrap().clone()
    }

    #[test]
    fn server_settings_accepts_xray_reality_shape() {
        assert_eq!(
            server_settings_issue(&reality_settings(serde_json::json!({}))),
            None
        );
        // 旧写法 `target` / `serverName` 同样接受。
        let legacy = serde_json::json!({
            "dest": null,
            "target": "www.apple.com:443",
            "serverNames": null,
            "serverName": "www.apple.com",
        });
        assert_eq!(server_settings_issue(&reality_settings(legacy)), None);
    }

    #[test]
    fn server_settings_requires_dest_server_names_and_short_ids() {
        let missing_dest = serde_json::json!({"dest": null});
        assert_eq!(
            server_settings_issue(&reality_settings(missing_dest)),
            Some(RealitySettingsIssue::DestRequired)
        );
        let blank_dest = serde_json::json!({"dest": "   "});
        assert_eq!(
            server_settings_issue(&reality_settings(blank_dest)),
            Some(RealitySettingsIssue::DestRequired)
        );
        let missing_names = serde_json::json!({"serverNames": []});
        assert_eq!(
            server_settings_issue(&reality_settings(missing_names)),
            Some(RealitySettingsIssue::ServerNamesRequired)
        );
        let blank_name = serde_json::json!({"serverNames": [" "]});
        assert_eq!(
            server_settings_issue(&reality_settings(blank_name)),
            Some(RealitySettingsIssue::ServerNamesRequired)
        );
        let missing_short_ids = serde_json::json!({"shortIds": null});
        assert_eq!(
            server_settings_issue(&reality_settings(missing_short_ids)),
            Some(RealitySettingsIssue::ShortIdsRequired)
        );
        let empty_short_ids = serde_json::json!({"shortIds": []});
        assert_eq!(
            server_settings_issue(&reality_settings(empty_short_ids)),
            Some(RealitySettingsIssue::ShortIdsRequired)
        );
    }

    #[test]
    fn server_settings_rejects_invalid_short_ids_and_keys() {
        for bad in ["abc", "zz", "0123456789abcdef00"] {
            let payload = serde_json::json!({"shortIds": [bad]});
            assert_eq!(
                server_settings_issue(&reality_settings(payload)),
                Some(RealitySettingsIssue::ShortIdInvalid),
                "{bad}"
            );
        }
        let non_string = serde_json::json!({"shortIds": [12]});
        assert_eq!(
            server_settings_issue(&reality_settings(non_string)),
            Some(RealitySettingsIssue::ShortIdInvalid)
        );
        let missing_key = serde_json::json!({"privateKey": null});
        assert_eq!(
            server_settings_issue(&reality_settings(missing_key)),
            Some(RealitySettingsIssue::PrivateKeyRequired)
        );
        let invalid_key = serde_json::json!({"privateKey": "not-a-key"});
        assert_eq!(
            server_settings_issue(&reality_settings(invalid_key)),
            Some(RealitySettingsIssue::PrivateKeyInvalid)
        );
    }
}
