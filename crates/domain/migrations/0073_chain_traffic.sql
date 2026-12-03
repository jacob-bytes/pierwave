-- 转发链入口流量计入用户套餐（迁移 0073）。
--
-- 普通转发有自己的 `forward_traffic_daily`（0045 / 0048 / 0051）。转发链在
-- Agent 侧是**合成的 forward 规则**（`chain-<chain_id>-<seq>[-<server_id>]`），
-- 只出现在 `forward_status` 里，没有 `forwards` 行，因此旧采样器一行都不会
-- 记。本迁移补两张表：
--
-- * `chain_traffic_daily`：按 (UTC+8 自然日, 链) 累计的入口流量。
--   `bytes` 记原始上下行之和（对账），`weighted` 记套餐口径（参与配额），
--   与 `forward_traffic_daily` 的语义完全一致。两条采样线**分账存储**：
--   普通转发写 `forward_traffic_daily`，链写这张表，互不覆盖；最终都汇总到
--   `users.used_bytes` / `user_packages.used_bytes`。
-- * `chain_traffic_baseline`：入口**成员**级采样基线。
--
-- 为什么基线不是 chains 上的三列：一条链的入口组可以有多台成员服务器
-- （多入口 / 多路径），每台 Agent 有独立的累计计数器。把三列放在 `chains`
-- 上只能存一个聚合值，任一成员被移出 / 计数器归零都会让聚合基线跳变，
-- 把剩余成员的累计值整段误记。按 `(chain_id, server_id)` 存与
-- `forwards.last_traffic_*` 等价，且天然支持多入口。
--
-- 历史数据不回归：基线表默认没有行。采样器第一次看到某条链的入口成员时
-- 只对齐当前计数、不补记，因此升级前的链流量不会被回填。
--
-- 迁移只追加：不改 0001–0072。
CREATE TABLE chain_traffic_daily (
    day      TEXT NOT NULL,              -- UTC+8 自然日
    chain_id TEXT NOT NULL,
    user_id  TEXT NOT NULL,              -- 链归属用户；管理员链（owner = NULL）不采样
    bytes    INTEGER NOT NULL DEFAULT 0, -- 原始上下行之和（对账）
    weighted INTEGER NOT NULL DEFAULT 0, -- 方向 × 节点倍率后的值（配额）
    PRIMARY KEY (day, chain_id)
);

-- 用户维度对账：主键前缀是 day，按用户回看需要单独索引。
CREATE INDEX idx_chain_traffic_daily_user ON chain_traffic_daily(user_id, day);

CREATE TABLE chain_traffic_baseline (
    chain_id         TEXT NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
    server_id        TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    last_traffic_in  INTEGER NOT NULL DEFAULT 0,
    last_traffic_out INTEGER NOT NULL DEFAULT 0,
    last_sampled_at  INTEGER NOT NULL DEFAULT 0, -- 0 = 从未采样
    PRIMARY KEY (chain_id, server_id)
);

-- 服务器删除时按 server_id 级联清理；补一个索引避免全表扫描。
CREATE INDEX idx_chain_traffic_baseline_server ON chain_traffic_baseline(server_id);

-- English: relay-chain entry traffic counts toward the owner's package
-- (migration 0073). A chain is delivered to Agents as synthetic forward rules
-- (`chain-<chain_id>-<seq>[-<server_id>]`) that only exist in `forward_status`,
-- so the forward sampler never saw them. `chain_traffic_daily` stores per-day,
-- per-chain entry bytes (`bytes` = raw uplink+downlink for reconciliation,
-- `weighted` = billed value) and is kept separate from
-- `forward_traffic_daily`; both still roll up into `users.used_bytes` /
-- `user_packages.used_bytes`.
--
-- `chain_traffic_baseline` is keyed by `(chain_id, server_id)` instead of
-- three columns on `chains`: an entry group may have several member servers,
-- each with its own cumulative counter. A single aggregate baseline would jump
-- whenever one member is removed or its counter resets, mis-attributing the
-- remaining members' whole counters. The table is the per-member equivalent of
-- `forwards.last_traffic_*`.
--
-- No historical data is back-filled: the baseline table starts empty and the
-- sampler's first sighting only aligns to the current counters. Migration is
-- append-only; 0001–0072 are unchanged.
