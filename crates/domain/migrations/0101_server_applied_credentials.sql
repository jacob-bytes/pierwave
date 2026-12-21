-- 订阅凭据与实际运行配置对齐：记录「最近一次 Agent 确认应用成功」时
-- 每个用户在该服务器上使用的凭据世代和节点集合。
--
-- 重置订阅会立刻 bump users.subscription_credential_version 并发布新配置；
-- 若 Agent 应用失败 / 还没回报，服务器实际仍在跑旧配置（旧 UUID）。订阅不能
-- 发布尚未生效的新 UUID，也不能把仍在运行的旧节点摘掉。主控在发布时把
-- 「该版本的用户凭据世代 + 节点集合」写入 desired_credential_plans；Agent 回报
-- 对应版本 ok 后，才复制到 applied_credential_plans 作为订阅可用的「实际运行」
-- 快照。失败 / 待确认期间订阅按 applied_credential_plans 渲染（旧 UUID），
-- 成功后才切到新凭据。
--
-- 旧安装迁移后这两张表为空：订阅沿用原来的失败态过滤，不影响既有行为。
-- 只追加，不改历史迁移。

CREATE TABLE desired_credential_plans (
    server_id      TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    config_version INTEGER NOT NULL,
    plan           TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    PRIMARY KEY (server_id, config_version)
);

CREATE INDEX idx_desired_credential_plans_server
    ON desired_credential_plans(server_id, config_version DESC);

CREATE TABLE applied_credential_plans (
    server_id      TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
    config_version INTEGER NOT NULL,
    plan           TEXT NOT NULL,
    applied_at     INTEGER NOT NULL
);
