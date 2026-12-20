-- 迁移 0095：兑换码不再随生成者账号删除而被级联删除。
--
-- 0076 的 `redeem_codes.created_by` 是 `NOT NULL REFERENCES users(id)
-- ON DELETE CASCADE`，删除一个管理员会把其生成的全部兑换码（包括已使用
-- 的记录与仍可兑换的未用码）一起删掉。这里重建表，把该列改为可空并设置
-- `ON DELETE SET NULL`：保留兑换码与兑换记录，只在生成者被删除后失去归属。
-- 仅重建 `redeem_codes`（没有其它表引用它），列名与其余约束保持不变。
--
-- English: redeem codes must survive deletion of the administrator who created
-- them. Migration 0076 declared `created_by` as `NOT NULL ... ON DELETE
-- CASCADE`. Rebuild the table with a nullable `created_by` and `ON DELETE SET
-- NULL` so both used records and still-redeemable unused codes are preserved;
-- only their creator attribution becomes NULL.

CREATE TABLE redeem_codes_new (
    code        TEXT PRIMARY KEY,
    package_id  TEXT NOT NULL,
    created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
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
