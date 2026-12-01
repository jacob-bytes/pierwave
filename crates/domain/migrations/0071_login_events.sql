-- 迁移 0071：登录历史明细。
--
-- `login_ips` 只记录「哪些 IP 登录过」与首次时间，`sessions` 只描述当前仍然
-- 有效的设备，`audit_log` 的 IP/UA 又埋在 JSON 里：三者都无法直接回答
-- 「每次登录用的什么浏览器 / 系统、是不是新 IP」。本迁移只追加一张明细表，
-- 登录成功时写一条，保留最近 200 条 / 用户。
--
-- `is_new_ip` 由 `login_ips::record` 的返回值决定（首次出现的 IP 为 1）；
-- `browser` / `os` 是迁移 0071 起后端解析后的固定值，空 UA 归为 other。
-- 与其它历史迁移一样：不改任何既有表 / 列，升级后旧数据原样可读。
--
-- English: migration 0071 adds the append-only `login_events` history table.
-- One row is written per successful sign-in with the parsed browser/OS and the
-- `is_new_ip` flag returned by `login_ips::record`; each user keeps the latest
-- 200 rows. No existing table or column is changed, so old data stays readable.
CREATE TABLE login_events (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip         TEXT,
    user_agent TEXT,
    browser    TEXT NOT NULL,
    os         TEXT NOT NULL,
    is_new_ip  INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

-- 用户端列表固定按「本人 + 时间倒序」读，索引消除临时排序。
CREATE INDEX idx_login_events_user_time
    ON login_events(user_id, created_at DESC);
