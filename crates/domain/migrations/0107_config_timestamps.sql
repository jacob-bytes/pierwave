-- 迁移 0107：配置更新时间（用于 /me/summary 的 nodes[].updated_at 与
-- subscription.content_updated_at）。
--
-- 背景：前端 `web/src/lib/meSubscription.ts` 已经读取
-- `subscription.content_updated_at` 与 `nodes[].updated_at`，但节点 / 服务器 /
-- 套餐表此前没有 updated_at，订阅页只能永远显示短码重置时间。本迁移为这些
-- 配置表追加 updated_at，并记录一个全局配置代次时间戳（`config_revision`）：
--
-- * `nodes.updated_at` / `servers.updated_at` / `packages.updated_at` /
--   `user_packages.updated_at`：行级最后修改时间，写路径在 UPDATE/INSERT 时
--   刷新；历史行回填为 `created_at`（不伪造历史修改时间）。
-- * `users.config_updated_at`：用户侧配置（模板绑定 / 凭据 / 额度等）的最后
--   修改时间。**不复用 `users.updated_at`**：流量累计与登录都会刷新
--   `users.updated_at`，拿来当配置更新时间会让订阅页每次上报流量都显示「刚刚
--   更新」。
-- * `config_revision(updated_at)`：单行全局代次，任何配置写路径（含删除）都
--   推进它；删除配置行后行级 updated_at 消失，仍能通过它感知「配置变过」。
--
-- 只追加，不改 0001–0106。所有列为 `NOT NULL DEFAULT 0`，旧数据先回填。
--
-- English: migration 0107 adds configuration-updated timestamps used by
-- `/me/summary`. `nodes` / `servers` / `packages` / `user_packages` gain an
-- `updated_at` column (back-filled from `created_at`), users gain a dedicated
-- `config_updated_at` (kept separate from `users.updated_at`, which traffic
-- accumulation refreshes), and the single-row `config_revision` table records
-- the latest configuration write including deletions. Append-only.

ALTER TABLE nodes ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE nodes SET updated_at = created_at WHERE updated_at = 0;

ALTER TABLE servers ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE servers SET updated_at = created_at WHERE updated_at = 0;

ALTER TABLE packages ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE packages SET updated_at = created_at WHERE updated_at = 0;

ALTER TABLE user_packages ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE user_packages SET updated_at = created_at WHERE updated_at = 0;

ALTER TABLE users ADD COLUMN config_updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE users SET config_updated_at = MAX(updated_at, short_code_updated_at)
WHERE config_updated_at = 0;

CREATE TABLE config_revision (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO config_revision (id, updated_at) VALUES (1, 0);
