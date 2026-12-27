//! 兑换码的字面规则：生成、归一化与格式校验。
//!
//! 规则（见 `docs/STORE.md`）：
//!
//! * 只使用 RFC 4648 base32 字母表 `A-Z2-7`，不出现容易混淆的 `0/1/8/9`；
//! * 生成长度为 24 个字符（15 字节 = 120 bit 随机量），落在 16–24 位的
//!   产品约束内；
//! * 数据库里只存大写形式。用户输入先去掉所有空白再转大写，因此
//!   `abcd efgh` 与 `ABCDEFGH` 等价；
//! * 长度不在 16–24 或含字母表外字符时直接判为格式非法，不去查库。
//!
//! 这里不接触数据库，纯函数便于单测；随机源用 `uuid::Uuid::new_v4()`
//! （底层是操作系统 CSPRNG），不额外引入 `rand` 依赖。

use uuid::Uuid;

/// base32 字母表（RFC 4648，去掉填充）。
const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// 生成码的固定长度（字符）。
pub const CODE_LEN: usize = 24;

/// 允许的最小长度（字符）。
pub const MIN_CODE_LEN: usize = 16;

/// 允许的最大长度（字符）。
pub const MAX_CODE_LEN: usize = 24;

/// 生成一个新兑换码：15 字节随机量编码成 24 个大写 base32 字符。
pub fn generate() -> String {
    // UUID v4 是 128 bit 随机；取前 15 字节正好编码成 24 个字符。
    let bytes = Uuid::new_v4();
    encode_base32(&bytes.as_bytes()[..15])
}

/// 归一化用户输入：去掉所有空白（含全角空格），再转 ASCII 大写。
///
/// 返回 `None` 表示格式不合法（长度或字符集），调用方不必再查库。
pub fn normalize(raw: &str) -> Option<String> {
    let compact: String = raw
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .map(|ch| ch.to_ascii_uppercase())
        .collect();
    if compact.len() < MIN_CODE_LEN || compact.len() > MAX_CODE_LEN {
        return None;
    }
    if !compact.bytes().all(|byte| ALPHABET.contains(&byte)) {
        return None;
    }
    Some(compact)
}

/// 脱敏后缀：取归一化后码的末尾 4 位，用于订单 / 审计追溯，不泄露完整码。
///
/// 输入可以带空白或小写；归一化失败（长度/字符集不合法）时按原样去空白后
/// 取末尾 4 个字符，保证审计目标永远有值且永不包含完整明文。
pub fn last4(raw: &str) -> String {
    let normalized =
        normalize(raw).unwrap_or_else(|| raw.chars().filter(|ch| !ch.is_whitespace()).collect());
    let chars: Vec<char> = normalized.chars().collect();
    let start = chars.len().saturating_sub(4);
    chars[start..].iter().collect()
}

/// 稳定指纹：归一化码的 SHA-256 十六进制前 16 位。
///
/// 兑换码本身有 120 bit 随机熵，不可从该指纹反推；它与 `last4` 一起写入审计，
/// 让同尾号的兑换码仍可被区分与追溯，同时不落明文。
pub fn fingerprint(raw: &str) -> String {
    use sha2::{Digest, Sha256};
    let normalized =
        normalize(raw).unwrap_or_else(|| raw.chars().filter(|ch| !ch.is_whitespace()).collect());
    let digest = hex::encode(Sha256::digest(normalized.as_bytes()));
    digest[..16].to_string()
}

/// 15 字节 → 24 字符的 base32（无填充）。
///
/// 120 bit 正好是 5 bit × 24，所以不存在尾部补零问题。
fn encode_base32(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(CODE_LEN);
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            let index = ((buffer >> bits) & 0b1_1111) as usize;
            out.push(char::from(ALPHABET[index]));
        }
    }
    debug_assert_eq!(bits, 0, "15 字节应恰好编码成 24 个 base32 字符");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_codes_are_24_uppercase_base32_chars() {
        for _ in 0..64 {
            let code = generate();
            assert_eq!(code.len(), CODE_LEN);
            assert_eq!(code, code.to_ascii_uppercase());
            assert!(code
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || (b'2'..=b'7').contains(&byte)));
            assert_eq!(normalize(&code).as_deref(), Some(code.as_str()));
        }
    }

    #[test]
    fn generated_codes_do_not_repeat_in_a_small_sample() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..256 {
            assert!(seen.insert(generate()), "24 位随机码不应碰撞");
        }
    }

    #[test]
    fn normalize_strips_whitespace_and_uppercases() {
        assert_eq!(
            normalize(" abcd efgh ijkl mnop ").as_deref(),
            Some("ABCDEFGHIJKLMNOP")
        );
        assert_eq!(
            normalize("abcd\u{3000}efghijklmnop").as_deref(),
            Some("ABCDEFGHIJKLMNOP"),
            "全角空格也要去掉"
        );
        assert_eq!(
            normalize("abcdefgh ijklmnop").as_deref(),
            Some("ABCDEFGHIJKLMNOP")
        );
    }

    #[test]
    fn normalize_rejects_bad_length_or_charset() {
        assert!(normalize("").is_none());
        assert!(normalize("ABCDEFGHIJKLMNO").is_none(), "15 位太短");
        assert!(
            normalize("ABCDEFGHIJKLMNOPQRSTUVWXY").is_none(),
            "25 位太长"
        );
        assert!(normalize("ABCDEFGH0JKLMNOPQ").is_none(), "0 不在字母表");
        assert!(normalize("ABCDEFGH1JKLMNOPQ").is_none(), "1 不在字母表");
        assert!(normalize("ABCDEFGH!JKLMNOPQ").is_none());
    }

    #[test]
    fn encode_base32_round_trip_for_known_bytes() {
        // RFC 4648 的 "foobar" → "MZXW6YTBOI"；这里用 5 字节验证位序。
        assert_eq!(encode_base32(b"fooba"), "MZXW6YTB");
        // 15 个 0x00 应得到 24 个 'A'。
        assert_eq!(encode_base32(&[0u8; 15]), "A".repeat(24));
        // 15 个 0xFF 应得到 24 个 '7'。
        assert_eq!(encode_base32(&[0xFFu8; 15]), "7".repeat(24));
    }

    #[test]
    fn last4_and_fingerprint_are_masked_and_deterministic() {
        let code = generate();
        let masked = last4(&code);
        assert_eq!(masked.len(), 4);
        assert!(code.ends_with(&masked));
        // 小写 / 空白输入与规范化后的码得到相同后缀与指纹。
        let spaced = format!(" {} {} ", &code[..12], &code[12..]).to_ascii_lowercase();
        assert_eq!(last4(&spaced), masked);
        assert_eq!(fingerprint(&spaced), fingerprint(&code));
        // 指纹是 16 位十六进制、稳定且不包含完整码。
        let fp = fingerprint(&code);
        assert_eq!(fp.len(), 16);
        assert!(fp.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert!(!fp.contains(&code));
        assert_ne!(fingerprint(&generate()), fp);
        // 短输入也不会 panic。
        assert_eq!(last4("AB"), "AB");
    }
}
