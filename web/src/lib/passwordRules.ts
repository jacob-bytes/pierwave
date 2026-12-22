/**
 * 密码长度上限的纯逻辑：与后端 `crates/domain/src/password.rs` 的
 * `MAX_BYTES = 256` 保持一致，按 UTF-8 字节数而不是 JavaScript 字符串长度
 * （中文字符占 3 字节、emoji 占 4 字节）。
 */

export const PASSWORD_MAX_BYTES = 256;

/** 字符串的 UTF-8 字节数（浏览器 / Node 都内置 TextEncoder）。 */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** 是否未超过后端的 256 字节上限。 */
export function passwordWithinMaxBytes(value: string): boolean {
  return utf8ByteLength(value) <= PASSWORD_MAX_BYTES;
}
