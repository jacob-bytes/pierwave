-- 迁移 0077：面向用户的 Telegram Bot（续费提醒 + 安全通知）。
--
-- 与管理员告警 Bot / 管理员命令 Bot 完全分离：这里只服务「用户自己的 chat」，
-- 用户通过面板生成一次性绑定码，再在独立 bot 里发 `/start <code>` 完成绑定。
--
-- 1. `user_telegram_bindings`：每个用户最多一个 chat（`user_id` 主键），
--    `chat_id` 唯一，避免同一个 chat 同时绑到两个账号；重复绑定会覆盖旧 chat。
--    `locale` 决定发消息用中文还是英文（默认 `zh-CN`）。
--
-- 2. `telegram_bind_codes`：10 分钟、单次使用。`code` 是随机高熵字符串，
--    消费时用 `DELETE ... RETURNING` 原子删除，重复提交同一 code 只会成功一次。
--    `locale` 为 NULL 表示「按 Telegram 用户的语言自动选择」，非 NULL 表示
--    面板请求时显式指定（PATCH/POST 的 locale 参数）。
--
-- 3. `notification_outbox`：所有用户通知先落库再异步发送。
--    - `dedupe_key` 唯一：续费按 `user:instance:threshold`、登录按事件 id、
--      断流按事件 id、泄露按 `user:business-date` 去重；
--    - `status` 只允许 pending | sent | failed；
--    - `attempts` / `next_attempt_at` 实现指数退避，最多 5 次；
--    - `sent_at` 只在成功时写入。
--
-- 4. `user_notification_prefs`：未落行时按 kind 的默认值解析——
--    renewal / login_new_ip / enforcement 默认开启，leak 默认关闭。
--
-- 迁移只追加，不改 0001–0076 的任何历史结构。
--
-- English: migration 0077 adds the user-facing Telegram bot. Each user has at
-- most one bound chat (`user_id` PK, `chat_id` UNIQUE). Bind codes are 10-minute
-- single-use random strings consumed atomically with `DELETE ... RETURNING`; a
-- NULL `locale` means "derive from the Telegram user's language". User
-- notifications go through `notification_outbox` with a UNIQUE `dedupe_key`
-- and exponential retries (maximum 5 attempts). `user_notification_prefs`
-- stores per-kind opt-outs; missing rows use the defaults
-- (renewal/login_new_ip/enforcement on, leak off). This migration is
-- append-only and changes no historical table.
CREATE TABLE user_telegram_bindings (
    user_id   TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    chat_id   TEXT NOT NULL,
    username  TEXT,
    locale    TEXT NOT NULL DEFAULT 'zh-CN',
    bound_at  INTEGER NOT NULL
);

-- 同一个 chat 只能绑定一个账号；重复绑定由仓储层先删旧行再写入。
CREATE UNIQUE INDEX idx_user_telegram_bindings_chat
    ON user_telegram_bindings(chat_id);

CREATE TABLE telegram_bind_codes (
    code       TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    locale     TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE INDEX idx_telegram_bind_codes_user
    ON telegram_bind_codes(user_id);

CREATE TABLE notification_outbox (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL,
    payload_json    TEXT NOT NULL,
    dedupe_key      TEXT NOT NULL UNIQUE,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'sent', 'failed')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    created_at      INTEGER NOT NULL,
    sent_at         INTEGER
);

-- outbox worker 每 15 秒按「到期的 pending」取一批，索引直接覆盖该查询。
CREATE INDEX idx_notification_outbox_due
    ON notification_outbox(status, next_attempt_at);

CREATE TABLE user_notification_prefs (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind    TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (user_id, kind)
);
