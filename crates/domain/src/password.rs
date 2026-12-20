use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;

use crate::error::DomainError;

/// 密码最小长度（按字符数，不是字节）。与用户密码校验保持一致。
pub const MIN_LENGTH: usize = 8;

/// 密码最大长度（按 UTF-8 字节数）。登录与所有设置密码入口共用这一上限，
/// 避免「写入时允许、登录时却被 400 拒绝」导致账号锁死。
pub const MAX_BYTES: usize = 256;

/// 校验密码长度；`user.password_too_short` 是稳定错误码。
///
/// 初始管理员密码与用户密码共用同一条规则：bootstrap 时如果
/// `PIERWAVE_ADMIN_PASSWORD` 太短，必须在创建 admin 之前失败，不能留下一个
/// 弱口令管理员。
pub fn validate_length(plain: &str) -> Result<(), DomainError> {
    if plain.chars().count() < MIN_LENGTH {
        return Err(DomainError::with_params(
            "user.password_too_short",
            serde_json::json!({ "min": MIN_LENGTH }),
            format!("密码至少 {MIN_LENGTH} 位 / password must be at least {MIN_LENGTH} characters"),
        ));
    }
    Ok(())
}

/// 校验密码上限（UTF-8 字节数）；`auth.password_too_long` 与登录接口共用。
pub fn validate_max_bytes(plain: &str) -> Result<(), DomainError> {
    if plain.len() > MAX_BYTES {
        return Err(DomainError::with_params(
            "auth.password_too_long",
            serde_json::json!({ "max_bytes": MAX_BYTES }),
            format!("密码最多 {MAX_BYTES} 字节 / Password must be at most {MAX_BYTES} bytes"),
        ));
    }
    Ok(())
}

/// 启动时校验初始管理员密码；返回的错误链里能取到 [`DomainError`]。
pub fn validate_bootstrap(plain: &str) -> anyhow::Result<()> {
    validate_length(plain).map_err(anyhow::Error::new)?;
    validate_max_bytes(plain).map_err(anyhow::Error::new)
}

pub fn hash(plain: &str) -> anyhow::Result<String> {
    // 16 字节随机盐，省掉 rand_core/getrandom 依赖
    let salt = SaltString::encode_b64(uuid::Uuid::new_v4().as_bytes())
        .map_err(|e| anyhow::anyhow!("salt: {e}"))?;
    Ok(Argon2::default()
        .hash_password(plain.as_bytes(), &salt)
        .map_err(|e| anyhow::anyhow!("hash password: {e}"))?
        .to_string())
}

pub fn verify(plain: &str, hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(hash) else {
        return false;
    };
    Argon2::default()
        .verify_password(plain.as_bytes(), &parsed)
        .is_ok()
}

/// 32 字节十六进制，够长且无需额外依赖。
pub fn random_password() -> String {
    let mut out = String::with_capacity(32);
    for _ in 0..2 {
        out.push_str(&uuid::Uuid::new_v4().simple().to_string());
    }
    out.truncate(24);
    out
}

pub fn sha256_hex(input: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(input.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_and_verify() {
        let h = hash("s3cret").unwrap();
        assert!(verify("s3cret", &h));
        assert!(!verify("wrong", &h));
        assert!(!verify("s3cret", "not-a-hash"));
    }

    #[test]
    fn token_hash_is_stable() {
        assert_eq!(sha256_hex("abc").len(), 64);
        assert_eq!(sha256_hex("abc"), sha256_hex("abc"));
    }

    #[test]
    fn minimum_length_counts_characters_not_bytes() {
        // 7 个中文字符是 21 字节，但不能按字节数通过；8 个字符才是边界。
        assert!(validate_length("密码只有七个字").is_err());
        assert!(validate_length("密码只有八个字符").is_ok());
        assert!(validate_length("12345678").is_ok());
        assert!(validate_length("1234567").is_err());
    }

    #[test]
    fn maximum_length_counts_utf8_bytes() {
        // 256 个 ASCII 字节可写入；257 字节拒绝。
        assert!(validate_max_bytes(&"a".repeat(256)).is_ok());
        let error = validate_max_bytes(&"a".repeat(257)).unwrap_err();
        assert_eq!(error.code, "auth.password_too_long");
        assert_eq!(error.params_option().unwrap()["max_bytes"], 256);

        // UTF-8 按字节而不是字符：85 个 3 字节汉字 = 255 字节通过，
        // 86 个 = 258 字节拒绝；字符数都远大于最小 8。
        assert!(validate_max_bytes(&"密".repeat(85)).is_ok());
        assert!(validate_max_bytes(&"密".repeat(86)).is_err());
    }
}
