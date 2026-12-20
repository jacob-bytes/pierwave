# 第十四轮验收修复：订阅凭据轮换、坏节点隔离与自愈、额度口径 / Round 14 acceptance fixes: credential rotation, failed-node isolation and self-heal, quota consistency

> 本轮只改 `crates/domain`、`crates/master`、`web/src` 与文档；不改 protocol /
> agent / scripts，不提交、不发版。新增迁移只有
> `0098_subscription_credential_version.sql`（纯追加列、默认 0）。
>
> This round only changes `crates/domain`, `crates/master`, `web/src` and docs;
> it does not touch protocol / agent / scripts and does not commit or release.
> The only new migration is `0098_subscription_credential_version.sql` (an
> additive column with default 0).

| # | 项 / Item | 状态 / Status |
|---|---|---|
| 1 | 重置订阅链接必须轮换节点凭据 / reset link must rotate node credentials | 已修 / Fixed |
| 2 | 坏节点不能让整台服务器从订阅消失并可自愈 / failed node must not hide the server and must self-heal | 已修 / Fixed |
| 3 | 账户总额度用尽时门户状态 / 额度口径一致 / account quota exhausted portal state and quota | 已修 / Fixed |

## 1. 重置订阅链接轮换节点凭据 / Rotating node credentials on subscription reset

**根因 / Root cause.** `me::reset_subscription` 只轮换 `users.short_code`；
节点 UUID 由 `credentials::sub_uuid(secret, user_id, node_id)` 确定性派生，没有
用户维度以外的轮换锚点。旧链接立即 404，但旧节点行上的 UUID / trojan 密码 /
SS2022 每用户密钥仍然有效，用旧订阅缓存的客户端还能继续通过节点鉴权。只有全局
`hmac_secret_v1` 轮换能换掉所有用户，无法按用户重置。

`me::reset_subscription` only rotated `users.short_code`. Node credentials were
derived from `(master_secret, user_id, node_id)` with no per-user rotation anchor,
so the old link 404'd while the old client UUID / trojan password / SS2022 keys
still worked. Only the global `hmac_secret_v1` rotation could replace them.

**修复 / Fix.**

- 迁移 `0098_subscription_credential_version.sql`：
  `users.subscription_credential_version INTEGER NOT NULL DEFAULT 0`。
  只追加、默认 0，旧库升级不需要回填或改写历史行。
- `credentials::sub_uuid_versioned` / `ss2022_user_key_len_versioned` 把世代
  纳入派生域：`version <= 0` 与历史实现**逐字节相同**
  （`v1/{user}/{node}` / `ss2022/{user}/{node}`），`version > 0` 使用
  `v1/g{version}/{user}/{node}` / `ss2022/g{version}/{user}/{node}`。同一用户
  的全部节点 UUID 与 SS2022 密钥一起轮换；不同用户 / 不同节点之间仍隔离，不
  重置时派生稳定。`Xray::Grant::with_credential_version` /
  `limited_with_credential_version` 与 `SubNode::from_node_with_version`
  是生产路径；旧的 `Grant::new` / `SubNode::from_node` 保留为世代 0 兼容入口。
- `repo::users::reset_short_code` 在**同一条 UPDATE** 中轮换短码并把
  `subscription_credential_version + 1`（唯一索引冲突重试时该行未改，不会重复
  递增）；`me::reset_subscription` 保持原有响应 `{url, updated_at}` 与审计
  `user.reset_subscription`，并触发一次 `desired::write_apply_all_servers`
  立即下发新凭据（失败只记日志，由既有队列重试 / 失败 apply 自愈兜底）。
- `EligiblePair.credential_version` 随授权 SQL 带出，`desired::render` 统一用
  `Grant::limited_with_credential_version`；订阅渲染由
  `users::subscription_credential_version` 读取同一列。套餐预览没有真实用户，
  仍用占位 user（世代 0），不会与真实用户凭据冲突。
- 所有 `sub_uuid` / SS2022 调用点已核查：`credentials.rs`（纯函数）、
  `xray.rs`（desired client 生成）、`subscribe.rs`（订阅渲染）、
  `master/routes/subscribe.rs`（SS 渲染）、`master/routes/desired.rs`（Grant）、
  `master/routes/nodes.rs` 与 `verify_xray.rs`（测试 / 离线校验的世代 0），
  没有遗漏的独立派生路径。

**测试 / Tests.**

- `crates/domain/src/credentials.rs`：
  `version_zero_keeps_the_historical_derivation_and_positive_versions_rotate`、
  `ss2022_key_rotates_with_the_credential_generation`（世代 0 等同历史、+1
  变化、稳定性、用户 / 节点隔离、SS2022 16/32 字节仍合法）。
- `crates/domain/src/xray.rs`：
  `grants_rotate_both_uuid_and_ss_keys_with_the_credential_version`。
- `crates/domain/src/subscribe.rs`：
  `from_node_with_version_rotates_uuid_and_ss2022_password_together`。
- `crates/master/src/routes/me.rs::tests::reset_subscription_rotates_only_own_token_and_audits`：
  重置前旧链接的 UUID 是历史派生；重置后旧链接 404、新订阅 UUID 换新且不含旧
  UUID；`subscription_credential_version` 变为 1；`desired::render` 的 Xray
  clients 不再含旧 UUID、包含新 UUID；另一个用户世代仍为 0 且链接仍可用；审计
  动作与目标不变。

## 2. 坏节点不再拖垮整台服务器，并自动自愈 / Failed node no longer hides its server and self-heals

**根因 / Root cause.** `render_nodes` 用 `list_apply_states` 把任何
`apply_status = failed / partial` 的服务器全部节点过滤掉；而 `node.apply_failed`
问题标记早已能按错误文本定位单个节点。写队列最多重试 1 次且确定性端口冲突直接
跳过；`reconcile_once` 只重发仍 `pending` 的断流事件，不为失败 apply 重新渲染。
冲突进程退出后没人触发 apply，只能管理员手动操作。

`render_nodes` filtered every node from any server whose `apply_status` was
`failed / partial`, while the `node.apply_failed` problem logic already attributed
single nodes. The write queue retries once and skips deterministic port conflicts;
`reconcile_once` only re-sends pending enforcement events and never re-renders a
failed apply. Once the conflicting process exited nothing triggered an apply.

**修复 / Fix.**

- 订阅只摘除 `apply_error` 能明确点名的节点，复用
  `pierwave_domain::apply::node_ids_named_by_apply_error`（端口 → inbound tag →
  节点名，完整 token / 子串保护与节点列表问题完全一致）；同服务器其它节点继续
  订阅。错误无法归因到任何节点时保持保守策略：整台服务器不发布。`NULL` / `ok`
  以及结构性 TLS / 证书过滤不变。失败配置不会整体发布；只在确切单节点失败时
  保留其它节点。
- 新增 `repo::servers::list_apply_failures`；
  `enforcement::retry_failed_applies_once` 对 `apply_status = failed / partial`
  且 `apply_version == config_version`、Agent 在线的服务器调用
  `retry_apply_server`（重新渲染并 `publish` 一个新版本）。已有更新版本在途
  （`config_version` 已 bump、`apply_version` 未追上）时跳过，不重复插队；离线
  服务器不空转，重连补发会触发重新应用。
- `scheduler::spawn_failed_apply_retry` 每 60 秒跑一轮，**不依赖**
  `PIERWAVE_ENFORCE`；`main.rs` 启动它。成功 `ApplyResult.ok` 会把
  `apply_status` 写回 `ok`，订阅的失败节点过滤随之自动恢复。

**测试 / Tests.**

- `crates/master/src/routes/subscribe.rs::tests::failed_apply_only_removes_the_attributed_node`：
  端口 443 失败只摘除 443 节点，8443 节点仍在订阅；改成无法归因的健康检查错误后
  整台服务器保守不发布。
- `crates/master/src/routes/subscribe.rs::tests::failed_apply_self_heals_after_the_conflict_is_gone`：
  初始 apply v1 → 模拟端口冲突 `failed`（订阅仍有健康节点）→
  `retry_failed_applies_once` 广播 v2 → 回报 v2 ok → `apply_status = ok` → 订阅
  恢复两个节点。

**仍存边界 / Remaining limitations.** 节点归因是错误文本启发式：只有端口 /
inbound tag / 节点名能确定时才能保留同服务器其它节点；无法归因时保守隐藏整台
服务器（可能牺牲健康节点可用性）。没有节点级健康探测。自愈固定 60 秒、不退避；
永久性失败且 Agent 在线时每分钟重发一次同一失败版本（只在
`apply_version == config_version` 时），日志可能较密。离线服务器的恢复依赖重连
补发而非 60 秒 tick。

## 3. 账户总额度耗尽时门户状态 / 额度口径一致 / Account quota exhausted portal consistency

**根因 / Root cause.** 授权 SQL 用账户总闸 `users.used_bytes >= users.quota_bytes`
判断全站失去资格；`/me/summary` 却用「当前 active 实例 used_bytes 之和」去和
`users.quota_bytes` 比较。旧卡用满、再绑一张新 100G 卡时：授权 0 节点，但
active 新卡 used=0 → status=active、remaining=1.3MB。`package.traffic_limit`
取「最新 active 单卡额度」，前端 `used_bytes / traffic_limit` 用多卡已用对比
该单卡限额；`overQuota` 又在前端用 used >= limit 自行比较，仍有可用节点时也会
显示「已超出套餐额度，节点将暂停使用」。门店当前套餐条也只看第一张卡。

Authorization compares the account gate `users.used_bytes >= users.quota_bytes`,
but `/me/summary` compared the sum of active-instance `used_bytes` against
`users.quota_bytes`. With an exhausted old card plus a new 100G card,
authorization returned zero nodes while summary showed active / 1.3MB remaining.
`package.traffic_limit` was the newest active card's own quota, the frontend
compared multi-card used bytes to that single-card limit, and `overQuota` was
recomputed in the frontend even when nodes were still available. The store
current-package bar also only showed the first card.

**修复 / Fix.**

- summary 统一按授权口径计算：
  - `account_exceeded = users.quota_bytes is_some && users.used_bytes >= users.quota_bytes`
    （与 `authorization::eligible_pairs` 同一判定）。命中时
    `usage.status = "exhausted"`、`remaining_bytes = 0`，
    `usage.used_bytes / usage.quota_bytes / package.traffic_limit` 使用
    `users.used_bytes / users.quota_bytes` 的账户聚合口径；`user.quota_exceeded`
    也是这个账户判定，`user.used_bytes` 保留账号累计值。
  - 总闸未满时仍用当前 active 实例：`used_bytes = Σ active.used_bytes`，
    额度 = `clamped_total(aggregate_quota(active), users.quota_bytes)`（多卡累加、
    任一不限量即不限）；新增 `usage.quota_bytes` 与 `package.traffic_limit` 同值。
    全部实例已用尽 / 过期时 used/quota 聚合全部历史实例、`remaining_bytes = 0`；
    没有套餐时 `remaining_bytes` 与 `usage.quota_bytes` 仍为 `null`。
  - 订阅 `Subscription-Userinfo` 同一口径：账户总闸命中时也用账户 used / total，
    不再让 0 节点用户看到「新卡还剩 100G」。
  - 前端概览、套餐卡（环 / 百分比 / 已用 / 限额）、续费提醒与门店当前套餐条统一
    读 `usage.quota_bytes`（缺失时兼容回退 `package.traffic_limit`）；`overQuota`
    改由后端 `usage.status === "exhausted"` 决定，不再在 active 时误报。提示
    文案改为泛化的「可用额度已用尽，节点已暂停使用 / Your available quota is
    used up; nodes are paused」与「可用额度已用尽，节点暂时不可用 / Your available
    quota is used up; nodes are unavailable」，同时覆盖账户总额度与套餐额度。

**测试 / Tests.**

- `routes::me::tests::summary_account_quota_gate_overrides_an_active_new_card`：
  旧卡用满 + 新卡 100G + 总限额 1.3MB → `exhausted` / remaining 0 /
  usage.used=1300000 / usage.quota=1300000 / `package.traffic_limit`=1300000 /
  `user.quota_exceeded=true` / nodes=0；订阅 URI 无节点、Userinfo
  `download=1300000; total=1300000`。
- `summary_multiple_active_cards_aggregate_used_and_quota`：无总限额两张 active
  卡 → active、used=300、quota=3000、remaining=2700（不是最新卡 2000）。
- `summary_all_cards_exhausted_aggregates_used_and_quota`：全部耗尽 →
  exhausted / remaining 0 / used=quota=3000。
- 既有 `summary_usage_uses_active_instances_not_lifetime_history` 保留（旧卡用尽 +
  新卡在无账户总闸时仍按新卡口径 active）；`summary_reports_all_four_states_and_handles_no_package`
  继续覆盖 disabled / expired / exhausted / none 与无套餐 `remaining=null`。
- `web/src/components/meOverview.test.mjs` 与新增断言覆盖前端使用
  `usage.quota_bytes` 并要求 `overQuota` 只在 `usage.status === "exhausted"` 时显示。
