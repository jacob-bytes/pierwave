-- 迁移 0090：给 API Token 增加属主用户，用于「账号停用 / 删除 / 改密时吊销其 token」。
--
-- `owner_user_id` 可空：迁移前创建的旧 token 没有记录创建者，保持 NULL 并继续
-- 兼容使用；它们不会因为某个账号改密/停用被误吊销，鉴权时也不会因属主检查
-- 而被拒绝。新 token 由创建路由写入创建者的用户 id。
--
-- English: API tokens get an owning user so tokens are revoked when the account
-- is disabled, deleted or changes its password. The column is nullable because
-- tokens created before this migration have no recorded creator; those legacy
-- ownerless tokens keep working and are never revoked by another account's
-- password/status change. New tokens are bound to the creator by the API.
ALTER TABLE api_tokens ADD COLUMN owner_user_id TEXT;

CREATE INDEX idx_api_tokens_owner_user_id ON api_tokens(owner_user_id);
