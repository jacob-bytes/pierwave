-- 迁移 0097：恢复 `redeem_codes.created_by NOT NULL REFERENCES users(id)`。
--
-- 0095 曾把 `created_by` 改为可空 `ON DELETE SET NULL`，以便删除生成者时
-- 保留兑换码。但那会让旧二进制（`RedeemCode.created_by: String`）读到 NULL，
-- 迫使升级走维护窗口。这里改回 0076 的 schema（NOT NULL + ON DELETE
-- CASCADE）：删除用户时由应用在**同一事务**把该用户创建的兑换码转给当前
-- 操作管理员，再删除用户，因此不会级联丢码。0095 已经留下的 NULL 归属按
-- `active 管理员 → 管理员 → 任意用户` 的顺序回填；极端情况下没有任何账号
-- 但仍有 NULL 兑换码时，创建一个禁用的系统保留管理员承接归属。
--
-- English: restore the original 0076 schema (`created_by NOT NULL REFERENCES
-- users(id) ON DELETE CASCADE`). Deleting a creator now reassigns that user's
-- redeem codes to the acting administrator inside the same transaction, so no
-- code is lost and old binaries can read the schema again (`RedeemCode.created_by:
-- String`). Any NULLs left by 0095 are backfilled to an existing active admin
-- (then any admin, then any user; a disabled system keeper is created only when
-- no account exists at all).

UPDATE redeem_codes
SET created_by = COALESCE(
    (SELECT id FROM users WHERE role = 'admin' AND status = 'active'
      ORDER BY created_at ASC, rowid ASC LIMIT 1),
    (SELECT id FROM users WHERE role = 'admin'
      ORDER BY created_at ASC, rowid ASC LIMIT 1),
    (SELECT id FROM users ORDER BY created_at ASC, rowid ASC LIMIT 1)
)
WHERE created_by IS NULL;

INSERT INTO users
    (id, username, password_hash, role, status, short_code, quota_bytes,
     created_at, updated_at)
SELECT '00000000-0000-0000-0000-000000000001',
       'system-redeem-keeper',
       '!disabled!',
       'admin',
       'disabled',
       '5f3759df00',
       NULL,
       CAST(strftime('%s', 'now') AS INTEGER),
       CAST(strftime('%s', 'now') AS INTEGER)
WHERE EXISTS (SELECT 1 FROM redeem_codes WHERE created_by IS NULL)
  AND NOT EXISTS (SELECT 1 FROM users);

UPDATE redeem_codes
SET created_by = '00000000-0000-0000-0000-000000000001'
WHERE created_by IS NULL;

CREATE TABLE redeem_codes_new (
    code        TEXT PRIMARY KEY,
    package_id  TEXT NOT NULL,
    created_by  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER,
    used_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
    used_at     INTEGER,
    CHECK (length(code) BETWEEN 16 AND 24),
    CHECK (code = upper(code))
);

INSERT INTO redeem_codes_new
    (code, package_id, created_by, created_at, expires_at, used_by, used_at)
SELECT code, package_id, created_by, created_at, expires_at, used_by, used_at
FROM redeem_codes;

DROP TABLE redeem_codes;
ALTER TABLE redeem_codes_new RENAME TO redeem_codes;

CREATE INDEX idx_redeem_codes_package_used ON redeem_codes(package_id, used_at);
