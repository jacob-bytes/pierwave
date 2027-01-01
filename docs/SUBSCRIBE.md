# 订阅层设计（P2 的第一块）

订阅是这套系统对外的唯一出口，也是唯一「用户能直接看到你后台建模质量」的地方。
所以先定抽象，再写渲染器：**加第三种客户端格式时，不应该动前两种的一行代码。**

## 1. 三层结构

```
节点数据 (nodes + inbounds)         ← 事实：协议/传输/安全层/端口
        ↓ 解析 + 凭据注入
SubNode 视图模型                    ← 与客户端无关的中间层
        ↓ Exporter trait
Clash YAML / URI 列表 / Surge / ... ← 每种格式一个实现
```

中间的 `SubNode` 是关键。它不允许出现 `ws-opts`、`servername` 这种客户端字段，
只表达「这个节点是什么」：协议、地址、端口、传输、安全、以及一组**已命名**的参数
（`uuid` / `password` / `sni` / `path` / `host` / `flow` / `service_name` …）。
各协议的差异装进 `params: BTreeMap<String, String>`，渲染器只认视图。

### 1.1 对外端口（NAT）/ Public-facing port

订阅里的端口是 `nodes.public_port ?? nodes.port`，不是 Agent 的监听端口：
NAT 机器上两者往往不同（内网 443 → 公网 40001）。所有导出器都必须走
`SubNode::effective_port()`；`public_port = NULL` 时输出与旧版逐字节一致，
有 golden 测试锁定（`crates/domain/testdata/subscribe_golden_public_port_null.txt`）。
Agent 侧只认 `nodes.port`，下发配置不受影响。

> The subscription port is `nodes.public_port ?? nodes.port`, not the Agent's listen port.
> On NAT hosts these differ (internal 443 → public 40001). Every exporter must use
> `SubNode::effective_port()`; with `public_port = NULL` the output is byte-identical to the
> legacy output, locked by a golden test. The Agent still listens on `nodes.port` only.

### 1.2 节点变更与下发一致 / Node changes and apply consistency

订阅直接按数据库当前节点渲染，所以节点写入必须立即推进服务器的期望态：新建、编辑、
启停、删除成功后都先标记脏再立即 apply，成功时 `config_version` 立刻 +1 并广播给
Agent。这样不会出现「订阅里已经有新端口/新节点，但服务器仍在按旧版本监听」。立即
apply 失败不回滚已保存的数据，脏标记留给后台对账重试；手动「应用配置」也仍可重复
下发。历史不支持组合 / 缺 TLS 证书等会被 apply 跳过的节点，订阅同样过滤，口径见 §7.5。

> Subscriptions render the current database rows, so node writes must advance the server's
> desired state immediately: creating, editing, enabling, disabling and deleting all mark
> the server dirty and apply right away; on success `config_version` bumps and the new
> state is broadcast to the Agent. This prevents subscriptions from showing a new port or
> node while the server still listens on the old version. A failed immediate apply does not
> roll back the saved data; the dirty flag is retried by the background reconciler, and the
> manual Apply config action remains available. Nodes skipped by apply (legacy combinations,
> missing TLS certificates, etc.) are filtered from subscriptions too; see §7.5.

## 2. 凭据：每个 (user, node) 一个子账户

妙妙屋的做法是「相同节点会创建独立子账户，流量、连接数和到期时间分别计算」。
我们不建表，用确定性派生：

```
secret_v1 = HMAC-SHA256(master_secret, "v1/{user_id}/{node_id}")
uuid      = 前 16 字节，按 RFC 4122 写成 UUIDv4 形式
```

- 稳定：同一对 (user, node) 永远得到同一个 UUID，重启/重装不变。
- 无需存储：省一张表，也省「先建节点还是先建用户」的顺序问题。
- 可归因：Xray 的 `email` 直接写成 `{user_id}@{node_tag}`，流量统计按 email 聚合就能落到人和节点。
- **轮换代价明确**：`master_secret` 换版本 → 所有订阅同时失效。所以 secret 存 `settings` 表并带 `v1` 前缀，
  迁移时写 `v2`，老订阅自然失效，不需要额外的兼容分支。
- **轮换会连带 SS2022**：同一份 master secret 也派生 SS2022 的每用户密钥，所以换 `hmac_secret_v1`
  会让 vless/vmess 的 UUID、trojan 密码、SS2022 的每用户密钥**同时全部失效**。已下发的 Agent
  配置里还是旧凭据，两边会一直错位；正确顺序是：轮换 secret → 重新 apply（下发新 client）→
  用户重新拉订阅。客户端还在用缓存订阅时表现为「密码错误」，不会自动恢复。

> Rotating `hmac_secret_v1` invalidates **every** derived credential: vless/vmess UUIDs,
> trojan passwords, and SS2022 per-user keys alike. The Agent keeps serving the previously
> applied clients until the next apply, so the order is: rotate the secret, re-apply the server
> config, then have users refresh their subscription. A client that still holds a cached
> subscription just sees "wrong password"; nothing recovers automatically.

### 2.1 每用户凭据世代与重置订阅 / Per-user credential generation and link reset

短码轮换只让旧链接 404，节点上已下发的 client（UUID / trojan 密码 / SS2022
每用户密钥）仍然连通。迁移 `0098_subscription_credential_version.sql` 给
`users` 增加 `subscription_credential_version INTEGER NOT NULL DEFAULT 0`：

- 世代 0 的派生与历史实现逐字节一致：UUID 仍是
  `HMAC(master_secret, "v1/{user_id}/{node_id}")`，SS2022 仍是
  `HMAC(master_secret, "ss2022/{user_id}/{node_id}")`。升级不改变任何未重置
  用户的凭据，也不需要重写旧数据。
- 世代 `n > 0` 的派生域是 `v1/g{n}/{user_id}/{node_id}`（SS2022 同理
  `ss2022/g{n}/...`），同一用户的 UUID 与 SS2022 密钥一起变化；不同用户、
  不同节点之间仍然隔离，不重置时稳定。
- `POST /api/v1/me/subscription/reset` 在**同一条 UPDATE** 里轮换短码并把
  `subscription_credential_version + 1`（唯一索引冲突重试时旧行未改，不会
  重复递增）。订阅渲染（`SubNode::from_node_with_version`）与期望态 / Xray
  client（`Grant::limited_with_credential_version` + `EligiblePair.credential_version`）
  使用同一个世代，因此重置后旧 UUID 既不在新订阅里、也不再被 desired 下发。
  重置只对**该用户实际有资格的服务器**重新下发（`eligible_pairs_for_user`
  非空），只 bump 这些服务器的配置版本，不再把全站所有服务器的 xray 一起
  重启。生产默认进入 **30 秒重置合并窗口**（`PIERWAVE_RESET_APPLY_DEBOUNCE_MS`
  可调）：窗口内多个会员重置同一服务器时，只按最新凭据版本向写队列提交一个
  批次，避免 N 个会员各自触发一次 xray 重启；测试（窗口 0）仍同步走
  `write_apply_servers_lenient`。失败留在日志里由队列重试 / 失败 apply 自愈
  兜底，响应与审计形状不变。
- **冷却**：复用 `users.short_code_updated_at`，同一用户两次成功重置至少间隔
  **60 秒**（`subscription_credential_version = 0` 的首个历史用户总是允许）。
  最近一次成功重置在 60 秒内时返回 `429` +
  `code=subscription.reset_too_frequent`、`params.retry_after_secs` 与
  `Retry-After` 头；冷却期内不轮换短码 / 凭据，也不触发 apply。前端确认框
  明说会短暂重连、已导入的节点会失效、每 60 秒只能重置一次。
- **失败态订阅与实际运行凭据一致**（迁移 `0101_server_applied_credentials.sql`）：
  发布时把该版本的「用户 → 凭据世代 + 节点集合」写入
  `desired_credential_plans`；Agent 回报对应版本 `ok` 后才复制到
  `applied_credential_plans`。服务器处于 `failed` / `partial` / 待确认（
  `apply_status != ok` 或 `apply_version != config_version`）时，订阅按最后
  一次成功应用的快照渲染：重置后如果下发失败，订阅仍展示实际在跑的旧 UUID /
  旧节点集合，新 UUID 只在应用成功后出现；自愈收敛后自动切换。没有快照的
  旧数据继续走原有的失败态节点过滤。

**EN.** Rotating the short code only makes the old URL 404; the client UUID /
trojan password / SS2022 per-user key already installed on the nodes stays valid.
Migration `0098_subscription_credential_version.sql` adds
`users.subscription_credential_version INTEGER NOT NULL DEFAULT 0`:

- generation 0 keeps the historical derivation byte-for-byte (UUID
  `HMAC(master_secret, "v1/{user_id}/{node_id}")`, SS2022
  `HMAC(master_secret, "ss2022/{user_id}/{node_id}")`), so upgrading never
  invalidates an existing user's clients and needs no data rewrite;
- generation `n > 0` derives from `v1/g{n}/{user_id}/{node_id}` (and
  `ss2022/g{n}/...` for SS2022). The user's UUID and SS2022 keys rotate
  together, while different users / nodes stay isolated and the value is stable
  until the next reset;
- `POST /api/v1/me/subscription/reset` bumps the generation in the **same
  UPDATE** that rotates the short code (a unique-index retry never increments
  twice). Subscription rendering (`SubNode::from_node_with_version`) and
  desired-state / Xray clients (`Grant::limited_with_credential_version` plus
  `EligiblePair.credential_version`) use the same generation, so the old UUID
  disappears from both the new subscription and the next desired state. The
  reset only republishes servers where the user actually has eligible pairs
  (non-empty `eligible_pairs_for_user`), bumping only those servers instead of
  restarting every server's xray. By default it enters a **30-second reset
  coalescing window** (override with `PIERWAVE_RESET_APPLY_DEBOUNCE_MS`):
  multiple members resetting the same server in that window submit one batch
  using the latest credential generation, avoiding one xray restart per reset.
  Tests (window 0) still call `write_apply_servers_lenient` synchronously.
  Failures are logged and left to the queue retry / failed apply self-heal,
  while the response and audit shape stay unchanged.
- **Cooldown**: reuses `users.short_code_updated_at`; two successful resets for
  the same user must be at least **60 seconds** apart (the first historical
  reset with `subscription_credential_version = 0` is always allowed). Inside
  the cooldown the API returns `429` + `code=subscription.reset_too_frequent`,
  `params.retry_after_secs` and a `Retry-After` header; the short code /
  credential version do not rotate and no apply is triggered. The frontend
  confirmation dialog states the brief reconnect, that imported nodes stop
  working, and the 60-second limit.
- **Failed-state subscriptions match the running credentials** (migration
  `0101_server_applied_credentials.sql`): on publish the version's
  "user → credential version + node set" map is stored in
  `desired_credential_plans`; only an Agent `ok` for that version copies it to
  `applied_credential_plans`. While a server is `failed` / `partial` / pending
  (`apply_status != ok` or `apply_version != config_version`) subscriptions
  render from the last applied snapshot: after a reset whose apply failed they
  keep showing the old UUID / old node set that is actually running, and the new
  UUID appears only after a successful apply; self-heal converges and flips it
  automatically. Old data without a snapshot keeps the previous failed-node
  filtering.

> 为什么不存表：存表意味着每次加节点要给所有用户插 N 行（拼车场景下是 O(用户×节点)），
> 而且节点删除要级联清理。派生法在扩容时是 O(1)。

## 3. Exporter trait

```rust
pub struct SubContext<'a> {
    pub nodes: &'a [SubNode],
    pub user_label: &'a str,
    pub traffic: Option<TrafficInfo>,   // 已用/额度/到期，写进 Subscription-Userinfo 头
}

pub trait Exporter: Send + Sync {
    fn id(&self) -> &'static str;              // "clash" | "uri" | "surge" | ...
    fn content_type(&self) -> &'static str;
    fn render(&self, ctx: &SubContext) -> anyhow::Result<String>;
}
```

注册表用 `&'static [&'static dyn Exporter]`，新增格式 = 加一个文件 + 一行注册，不动既有实现。

## 4. 端点与内容协商

```
GET /api/v1/sub/{short_code}                 # 默认 clash
GET /api/v1/sub/{short_code}?target=uri
GET /api/v1/sub/{short_code}?target=singbox
```

- 优先 `?target=`，其次 UA 嗅探（`clash|mihomo|stash|surge|sing-box|shadowrocket`），最后回落到 clash。
- 响应头必带 `Subscription-Userinfo: upload=..; download=..; total=..; expire=..`（客户端会显示流量条）。
- `upload` / `download` / `total` / `expire` 全部取**当前生效中的套餐实例**（`status = active`
  且未过期），与订阅节点资格同一口径：
  - used = 生效实例的 `used_bytes` 之和（拆不出上下行，沿用旧行为记到 `download`，
    `upload` 恒为 0）。**不能用 `users.used_bytes` 这类终身累计值**，否则旧卡用尽、
    新卡生效时新卡会一上线就显示 100%；
  - `total` = 实例额度合计（与用户列表的 `package_quota_bytes` 同一合计口径：多张卡累加，
    任一张不限量则合计不限量），再与账户级 `users.quota_bytes` 总闸取较小值；
  - `expire` = 同一批实例里最晚的 `expires_at`；
- 没有生效套餐时明确返回 `total=0`、used=0，并省略 `expire`——账户级额度不会冒充
  套餐额度，客户端不会误显示「不限量」。
- 账户级 `users.quota_bytes` 是覆盖所有卡的**硬闸**（与授权 SQL 同一判定：
  `users.used_bytes >= users.quota_bytes` 即全站 0 节点）。闸已用满时，即使
  刚绑的新卡自身 `used_bytes = 0`、额度 100G，流量头也不能显示新卡还有额度：
  used 改用账户聚合的 `users.used_bytes`，total 用 `users.quota_bytes`（订阅头
  与 summary 同一口径）。闸未用满时仍按生效实例聚合，保留「旧卡用尽、新卡
  重新计」的历史口径。

`GET /api/v1/me/summary` 的 `usage.used_bytes` / `usage.remaining_bytes` 与本节的
订阅头同一口径：闸未满时只聚合当前 `status = active` 的实例，额度用
`clamped_total(aggregate_quota(active), users.quota_bytes)`；账户闸用满时
`usage.status = "exhausted"`、`remaining_bytes = 0`，`usage.used_bytes` /
`usage.quota_bytes` 与 `package.traffic_limit` 取账户聚合口径
（`users.used_bytes` / `users.quota_bytes`）。`usage.quota_bytes` 是新增字段，
与 `package.traffic_limit` 同值（多张生效卡累加，不再是主套餐 / 最新卡的
单卡额度），前端与旧客户端都按它展示 used/quota。没有生效实例但仍有历史套餐时
used/quota 聚合全部历史实例、`remaining_bytes = 0`（exhausted）；完全没有套餐时
`remaining_bytes = null`、`usage.quota_bytes = null`。summary 的 `user.used_bytes`
仍是账号累计值，`user.quota_exceeded` 使用 `users.used_bytes >= users.quota_bytes`
的账户总闸判定（与授权一致）。
- 内容不允许缓存：`Cache-Control: no-store`。
- `short_code` 不是密钥，但泄漏等于送人流量，所以支持一键重置短码。

- The response always carries `Subscription-Userinfo: upload=..; download=..; total=..; expire=..`.
- `upload`, `download`, `total` and `expire` all come from **currently active package
  instances** (`status = active` and not expired), the same set that grants subscription nodes:
  - used is the sum of those instances' `used_bytes` (directions cannot be split, so it is
    counted as `download` as before; `upload` stays 0). **Never use the lifetime
    `users.used_bytes`**, otherwise a newly activated card shows 100% immediately after the
    old one is exhausted;
  - `total` is the sum of instance quotas (same aggregation as the user list's
    `package_quota_bytes`: multiple cards add up, any unlimited card makes the total
    unlimited), clamped by the account-level `users.quota_bytes` gate;
  - `expire` is the latest `expires_at` among the same instances;
  - with no active package the header explicitly returns `total=0` and used 0 and omits
    `expire`; the account quota never masquerades as a package quota.
  - the account-level `users.quota_bytes` is a **hard gate over all cards** (the
    same `users.used_bytes >= users.quota_bytes` condition as authorization). Once
    it is exhausted, a newly bound 100G card with its own `used_bytes = 0` still
    cannot be used, so the header switches to account-level figures: used =
    `users.used_bytes`, total = `users.quota_bytes`. While the gate is not exhausted,
    the active-instance aggregation above still applies.

`GET /api/v1/me/summary`'s `usage.used_bytes` / `usage.remaining_bytes` use the
same aggregation. While the account gate is not exhausted: only currently
`status = active` instances, with
`clamped_total(aggregate_quota(active), users.quota_bytes)`. When the account gate
is exhausted: `usage.status = "exhausted"`, `remaining_bytes = 0`, and
`usage.used_bytes` / `usage.quota_bytes` / `package.traffic_limit` use the
account-level `users.used_bytes` / `users.quota_bytes`. `usage.quota_bytes` is a
new field equal to `package.traffic_limit` (the aggregate of active cards, no
longer the primary/newest card's own quota), used by the UI for used/quota. With
no active instance but historical packages, used/quota aggregate all historical
instances and `remaining_bytes = 0` (exhausted); with no package at all both
`remaining_bytes` and `usage.quota_bytes` are `null`. `user.used_bytes` stays the
account lifetime value and `user.quota_exceeded` mirrors the same
`users.used_bytes >= users.quota_bytes` gate as authorization.
- Responses must not be cached: `Cache-Control: no-store`.
- `short_code` is not a secret key, but leaking it gives away traffic; resetting it
  invalidates the old link immediately.

### 4.0 短码与限流 / Short code and rate limiting

短码格式不变：**10 位小写十六进制 = 40 bit**（`Uuid::new_v4` 前 10 位），
重置时重新生成。40 bit 无法在可接受时间内被穷举，但公网扫描器仍可能拿
常见短码碰运气，因此入口按客户端 IP **独立限流**：

| 项 | 值 |
|---|---|
| 覆盖接口 | `GET /api/v1/sub/{short_code}`（含未知短码 / 禁用用户） |
| 维度 | 客户端 IP（复用 `ClientAddr`：XFF 信任边界 + IPv4-mapped 归一 + IPv6 `/64` 聚合） |
| 默认阈值 | 每 IP **每分钟 60 次**（`PIERWAVE_SUB_RATE_LIMIT_PER_MIN` 可调） |
| 超限响应 | `429`，`code = subscribe.rate_limited`，`params.retry_after_secs`，响应头 `Retry-After`（秒，`1..=60`） |
| 计数方式 | 固定 60 秒窗口、进程内计数、无锁定状态；主控重启清零 |

- 与公开状态页（`public_status.rate_limited`）**使用独立的计数器**：两份额度
  互不消耗，公开页被刷不会把同一出口 IP 的订阅客户端打成 429，反之亦然。
- 限流在 handler 之前执行：被 429 的请求不查短码（未知短码也返回 429 而不是
  404，无法据此枚举）、不写 `subscription_fetches` 拉取记录，响应体也不回显
  短码；访问日志里的路径由统一的 `redact_uri` 脱敏成 `/api/v1/sub/<redacted>`。
- 错误码与双语兜底见 [ERRORS.md](ERRORS.md)。

The short code format is unchanged: **10 lowercase hex characters = 40 bit**
(the first 10 characters of `Uuid::new_v4`), regenerated on reset. 40 bit cannot
be brute-forced in any practical window, but public scanners still try common
codes, so the endpoint is IP-rate-limited on its **own bucket**:

| Item | Value |
|---|---|
| Routes | `GET /api/v1/sub/{short_code}` (including unknown codes / disabled users) |
| Dimension | Client IP (same `ClientAddr`: XFF trust boundary, IPv4-mapped normalization, IPv6 `/64` aggregation) |
| Default | **60 requests per IP per minute** (`PIERWAVE_SUB_RATE_LIMIT_PER_MIN`) |
| Over limit | `429` with `code = subscribe.rate_limited`, `params.retry_after_secs` and a `Retry-After` header (seconds, `1..=60`) |
| State | Fixed 60-second window, in-process, no lockout; cleared on master restart |

- It is **independent** from the public status page (`public_status.rate_limited`):
  exhausting one bucket never consumes the other, so a hammered status page cannot
  break subscription clients behind the same egress IP and vice versa.
- The limit runs before the handler: a 429 never looks the short code up (an
  unknown code also gets 429 instead of 404, so it cannot be used to enumerate),
  never writes a `subscription_fetches` row, and never echoes the code. Request
  logs redact the path to `/api/v1/sub/<redacted>` through the shared `redact_uri`.

## 4.1 节点计数 / Node counts

`GET /api/v1/me/summary` 的 `nodes` 必须与订阅真实输出同一套过滤：缺 REALITY
公钥、缺 SS 密码、服务器地址未上报的节点不会出现在订阅里，也不会计入 `nodes`；
它们只计入新增的 `nodes_unavailable`。因此
`nodes.len() + nodes_unavailable` 是范围内 enabled 节点的总数，而 `nodes.len()`
与 `?target=uri` 输出的行数一致。

`nodes` in `GET /api/v1/me/summary` uses the exact same filter as subscription
rendering. Nodes missing a REALITY public key, an SS password, or a reported server
address are skipped by the subscription and are not counted in `nodes`; they only
count in the new `nodes_unavailable` field. So
`nodes.len() + nodes_unavailable` is the number of enabled nodes in scope, and
`nodes.len()` equals the number of lines rendered by `?target=uri`.

### 4.2 节点地址与端口 / Node address and port

`/me/summary` 的 `nodes[]` 每项在 `id` / `name` / `tag` / `protocol` /
`server_name` 之外，还返回当前用户**实际可连接**的 `address` 与 `port`：

- `address` 取订阅导出器使用的同一个连接主机：`servers.address` 去首尾空白后
  原样返回。填域名就是域名，填 IP 就是 IP，**不做反查、不做替换**；
- `port` 取订阅导出器使用的同一个端口：合法的 `public_port`（> 0）优先，否则
  用节点监听端口 `port`。NAT 机器上两者不同，页面必须显示用户真正能连的端口；
- 两个值直接来自订阅模型 `SubNode` 的 `server` / `effective_port()`，与
  `?target=uri` 等所有导出器逐行一致，不会出现「订阅里一个地址、页面另一个地址」；
- **隐私边界**：只返回当前会话用户本人、且在其生效套餐范围内可渲染的节点；不返回
  其它服务器、未授权节点、节点配置或服务器 token。`nodes_unavailable` 只给数量；
- **旧数据兜底**：地址为空时返回 `address: ""`，端口非法时返回 `port: 0`，绝不
  编造，也不回退到内网地址 / SNI；前端对空值显示 `—`。按 §4.1 的过滤规则，这类
  节点本来就进不了 `nodes[]`（只计入 `nodes_unavailable`），此兜底是防御性约定。

**EN.** Every `nodes[]` item in `/me/summary` also carries the connectable
`address` and `port`:

- `address` is the same host the subscription exporters use: `servers.address`
  trimmed, returned verbatim. A domain stays a domain, an IP stays an IP — no
  reverse lookup and no substitution;
- `port` is the same port the exporters use: a valid `public_port` (> 0) wins,
  otherwise the node's listening `port`. On NAT hosts these differ, so the page
  must show the port users can actually reach;
- both values come straight from the subscription model (`SubNode::server` and
  `SubNode::effective_port()`), so they match `?target=uri` and every other
  exporter line by line;
- **privacy boundary**: only the session user's own renderable nodes inside their
  active package scope are returned. Other servers, unauthorized nodes, node
  configs and server tokens are never exposed; `nodes_unavailable` is a count only;
- **legacy fallback**: an empty address renders as `address: ""`, an invalid port
  as `port: 0`; nothing is fabricated and neither the internal address nor the SNI
  is used as a substitute. The frontend shows `—` for those values. Under §4.1
  such nodes are already excluded from `nodes[]` (counted only in
  `nodes_unavailable`), so this is a defensive contract.

## 5. 本轮先做两个渲染器

| id | 目标 | 说明 |
|---|---|---|
| `clash` | mihomo / Stash / Clash Verge | `proxies:` + `proxy-groups:`（select + url-test）+ 最小 `rules:` |
| `uri` | Shadowrocket / v2rayN / 通用 | 每行 `vless://` `vmess://` `trojan://` `ss://` |

Surge / sing-box 等第二轮补——它们的差异主要在配置文件骨架，不在节点表达，等 `SubNode` 被两种格式验证过再加更稳。

### 5.1 已注册的客户端格式

后端注册表（`subscribe::exporter_ids()`）当前包含：

| id | 目标客户端 | 形态 |
|---|---|---|
| `clash` | mihomo / Clash Verge | YAML：`proxies` + `proxy-groups` + `rules` |
| `mihomo` | mihomo / Clash Meta | **完整** YAML：`ipv6` + `dns` + `proxies` + `proxy-groups` + `rules`，可直接导入 |
| `stash` | Stash | Clash 兼容 YAML，首行加 `# stash` |
| `surge` | Surge | INI：`[Proxy]` / `[Proxy Group]` / `[Rule]` |
| `egern` | Egern（iOS） | **Surge 兼容** INI：复用 Surge 生成器，文件头加 Egern 标识 |
| `surfboard` | Surfboard | INI，Surge 的 Android 变体 |
| `loon` | Loon | INI，WS 使用 `obfs-*` 字段 |
| `qx` | Quantumult X | INI：`[server_local]` / `[policy]` / `[filter_local]` |
| `singbox` | sing-box | JSON 片段：`outbounds` + `route.rules` + `route.rule_set`（无 DNS / 入站；sing-box 1.12+ 可加载） |
| `uri` | 通用 / v2rayN | 每行一条 `vless://` / `vmess://` / `trojan://` / `ss://` |
| `shadowrocket` | Shadowrocket | base64 的 URI 列表 |
| `v2ray` | V2RayN / NG | base64 的 URI 列表（与 `shadowrocket` 同族） |
| `singbox-full` | sing-box | **完整** JSON：`log` + `dns` + `inbounds`(mixed) + `outbounds` + `route`，可直接 `sing-box run -c` |
| `surge-full` | Surge | **完整** profile：`[General]` + `[Proxy]` + `[Proxy Group]` + `[Rule]` |

> **关于 `egern` 的假设（Assumption）**
>
> Egern 是 iOS 客户端，官方支持导入 Surge 配置。我们无法访问它的完整规范文档，
> 因此 `egern` **复用 Surge 导出器的内容生成逻辑**（同一个内部函数，不是复制一份），
> 输出 Surge 兼容 profile，并在文件头加 Egern 标识注释：
> `#!MANAGED-CONFIG` 是 Surge 家族的 managed-config 标记（`?target=surge` 目前不带
> 文件头，保持升级前的逐字节输出），后面两行中英双语说明「按 Surge 兼容格式输出」。
> `Content-Type` 与 Surge 一致，为 `text/plain; charset=utf-8`。
>
> **这不是「完整支持 Egern」**：若 Egern 后续要求专有字段（专有传输、专有规则语法等），
> 需要单独适配，届时再补独立渲染器。
>
> Egern is an iOS client that officially supports importing Surge profiles. We do
> not have access to its complete specification, so `egern` **reuses the Surge
> exporter's content generation logic** (one shared internal function, not a
> copy) and emits a Surge-compatible profile with an Egern marker comment in the
> header. `#!MANAGED-CONFIG` is the Surge-family managed-config marker
> (`?target=surge` currently emits no header, preserving its previous
> byte-for-byte body), followed by two bilingual note lines stating that the
> output is Surge-compatible. The `Content-Type` matches Surge:
> `text/plain; charset=utf-8`.
>
> **This is not "full Egern support"**: if Egern later requires proprietary
> fields (custom transports, rule syntax, …), a dedicated adapter will be
> needed.

文件头的实际形态（`?target=egern`）：

```text
#!MANAGED-CONFIG
# Egern（Surge 兼容）：按 Surge 格式输出；若 Egern 后续要求专有字段，需要单独适配。
# Egern (Surge-compatible): exported as a Surge profile; if Egern later requires proprietary fields, a dedicated adapter is needed.
[Proxy]
```

`?target=surge` 不带以上三行，正文与 `egern` 去掉文件头后逐字节一致（单测覆盖）。

### 5.2 `mihomo`：完整可导入配置 / Complete, directly-importable config

`?target=clash` 一直是「兼容骨架」：顶层只有 `mixed-port` / `allow-lan` / `mode` /
`log-level`，没有 `ipv6`、`dns`，分组是 `PROXY` / `AUTO` / 地区组。`?target=mihomo`
输出的是**完整配置**，客户端可直接导入：

| 顶层 | 内容 |
|---|---|
| `mixed-port` / `allow-lan` / `mode` / `log-level` | `7890` / `false` / `rule` / `info` |
| `ipv6` | `true` |
| `dns` | `fake-ip`，`198.18.0.1/16`，阿里 + Cloudflare DoH |
| `proxies` | 与 `clash` **逐字段相同**（共用 `clash_proxy`，不复制第二份节点表达） |
| `proxy-groups` | `节点选择`（`select`，含 `自动选择` + 每个节点）、`自动选择`（`url-test`，300s） |
| `rules` | 默认 `GEOIP,CN,DIRECT` + `MATCH,节点选择` |

关键约定：

- **节点名同源**：与 `clash` 用同一个 `SubNode::name`，也就是端点 `dedupe_names`
  处理后的名字（跨服务器重名会追加 ` (2)`），组里引用的名字与 `proxies` 里的逐字节一致。
- **无节点也合法**：`proxies: []`；两个组仍存在，但组内 `proxies: []`；规则仍是
  `GEOIP,CN,DIRECT` + `MATCH,节点选择`（组存在，所以引用合法），能直接导入。
- **规则策略映射**：`DIRECT` 保留，`REJECT` / `REJECT-DROP` 映射为 `REJECT`；
  `PROXY`、`AUTO` 以及地区组名统一映射到 `节点选择`（这份配置只有两个组）。
  mihomo 无法安全表达的类型（例如没有 `rule-providers` 的 `RULE-SET`）跳过并告警；
  一条都映射不了时回落到内置两条，`rules:` 段永不为空。
- **转义**：节点名与规则全部走 `yaml_string` 的双引号转义，`:`、`#`、空格、引号、
  反斜杠、逗号、`]` 都不会破坏 YAML（含 flow 序列里的组内成员）。
- **内容协商**：`?target=mihomo`，`Content-Type: text/yaml; charset=utf-8`。
  UA 嗅探保持旧行为（`mihomo` UA 仍选 `clash`），要完整配置需显式带 `?target=mihomo`。
- **客户端能力跳过**：mihomo 1.19 的 xhttp 只有 VLESS 出站实现，trojan 出站固定走 TLS。
  `clash` / `mihomo` / `stash` 导出会跳过 vmess/trojan + xhttp 与 trojan + none 节点并
  记 warn；模板组里对这些节点的引用同步剪掉，被剪空的自动组也移除，不会留下悬空引用。
  VLESS xhttp 写 `network: xhttp` + `xhttp-opts.path`（有 host 时还写 `xhttp-opts.host`）；
  HTTPUpgrade 写成 mihomo 认识的 `network: ws` + `ws-opts.path` +
  `v2ray-http-upgrade: true`（host 在 `ws-opts.headers.Host`）；REALITY 的 `reality-opts`
  带 `support-x25519mlkem768: true`（Xray 26.9.8+ 要求 ClientHello 带 X25519MLKEM768）。

> `?target=clash` has always been a minimal compatible skeleton: `mixed-port`, `allow-lan`,
> `mode`, `log-level`, no `ipv6` / `dns`, with `PROXY` / `AUTO` / region groups.
> `?target=mihomo` emits a **complete** config that can be imported as-is: `ipv6: true`,
> a fake-ip `dns` block, the same `proxies` as `clash` (shared `clash_proxy`, not a second
> implementation), a `节点选择` selector group, a `自动选择` url-test group, and rules that
> map onto those groups.
>
> Node names come from the same `SubNode::name` as `clash`, i.e. after the endpoint's
> `dedupe_names` (` (2)` suffix for duplicates across servers), so group members match the
> `proxies` entries byte for byte. With no nodes the config is still importable: `proxies: []`,
> both groups kept with `proxies: []`, and the same `GEOIP,CN,DIRECT` + `MATCH,节点选择`
> rules. Policies are mapped (`DIRECT` kept, `REJECT*` → `REJECT`, everything else →
> `节点选择`); rule types mihomo cannot express safely are skipped with a warning, falling
> back to the built-in rules if none survive. Every name and rule goes through the
> double-quote escaping helper, so `:`, `#`, spaces, quotes, backslashes, commas and `]`
> cannot break the YAML. `Content-Type` is `text/yaml; charset=utf-8`. UA sniffing keeps its
> previous behaviour (`mihomo` UA → `clash`); request the complete config explicitly with
> `?target=mihomo`.
>
> **Client-capability skips:** mihomo 1.19 implements xhttp only in the VLESS outbound and
> its trojan outbound is always TLS, so `clash` / `mihomo` / `stash` exports skip
> vmess/trojan + xhttp and trojan + none nodes with a warning. References to skipped nodes
> are pruned from template groups and auto groups left empty are removed, so no group
> points at a missing proxy. VLESS xhttp emits `network: xhttp` + `xhttp-opts.path` (plus
> `xhttp-opts.host` when a host is set); HTTPUpgrade uses the mihomo spelling `network: ws`
> + `ws-opts.path` + `v2ray-http-upgrade: true` (host in `ws-opts.headers.Host`);
> REALITY's `reality-opts` includes `support-x25519mlkem768: true` for Xray 26.9.8+.

### 5.3 `singbox-full`：完整可运行配置 / Complete, runnable config

> **Web UI 默认 / Web UI default**：用户订阅页的「sing-box」客户端快捷项现在指向
> `singbox-full`（完整配置）；旧 `singbox` 片段仍保留在格式下拉里，并标为
> 「sing-box（片段）」；片段已改用 sing-box 1.12+ 的 `rule_set` 与 `action: reject`，
> 不再包含已被移除的旧版 `block` 出站；它不含 DNS 与入站，日常使用仍推荐
> 「sing-box（完整配置）」。
> The sing-box client shortcut on the user subscription page now selects
> `singbox-full`; the `singbox` fragment remains selectable, is labelled
> “sing-box (fragment)”; it now uses the sing-box 1.12+ `rule_set` and
> `action: reject` and no longer contains the removed legacy `block` outbound; it
> has no DNS or inbounds, so the complete config is still recommended for daily use.

`?target=singbox` 只输出片段（`log.level` + `outbounds` + `route`）；`?target=singbox-full`
补成可直接 `sing-box run -c` 的完整配置（面向 sing-box 1.12+ 的新配置格式）：

| 顶层 | 内容 |
|---|---|
| `log` | `level: info`，`timestamp: true` |
| `dns` | 两个 `type: https` 的 DoH server：`dns-local` 不带 `detour`（sing-box 1.14 拒绝指向空 `direct` 出站的 detour），`dns-remote` 走 `detour: selector`；`final: dns-remote` |
| `inbounds` | 一条 `mixed`：`127.0.0.1:7890` |
| `outbounds` | 节点出站 + `AUTO`（`urltest`）+ `selector` + `direct` |
| `route` | 规则模板映射出的 `rules`、`final`、`auto_detect_interface: true`、`default_domain_resolver: dns-local` |

关键约定：

- **节点字段同源**：节点出站复用 `singbox_outbound`，分组复用同一份生成逻辑，
  所以 `server` / `server_port` / `uuid` / `password` / `method` / `tls.server_name`
  与 `?target=clash` 的 `proxies` 逐字段一致（解析后比较，单测覆盖）。
- **不用 legacy 特殊出站**：sing-box 1.13 移除了 `block` / `dns` 特殊出站，完整配置
  把 `REJECT` 规则映射成 `action: reject`；`MATCH,REJECT` 不能当 `route.final`，改成
  末尾一条无条件 `reject` 规则，`final` 仍指向真实存在的 `selector`。
- **无节点也合法**：五个顶层小节都在，`selector` 只含 `direct`，`route.final` 指向它，
  DNS `detour` 指向真实存在的出站；不会输出空文件或缺字段的骨架。
- **转义**：节点名与组引用都走 `serde_json`，引号、反斜杠、换行不会破坏 JSON。
- **内容协商**：`?target=singbox-full`，`Content-Type: application/json; charset=utf-8`；
  `sing-box` UA 默认选 `singbox-full` 完整配置；旧片段只在显式带 `?target=singbox` 时提供。
- **IP 规则前自动 resolve**：sing-box 对 IP 类规则（`rule_set` / `ip_cidr`）默认不解析域名。
  完整配置会在第一条 IP 类规则前插入一条 `{"action":"resolve","server":"dns-local"}`，
  否则默认模板的 `GEOIP,CN,DIRECT` 对域名不生效、国内域名会全部走代理。只使用 `dns-local`
  （国内 DoH），因为裸 `resolve` 会走远程 DNS 把国内域名解析到海外 CDN；只有存在 IP 类规则
  时才插入，域名规则仍按原顺序先匹配。
- 兼容性边界：`?target=singbox` 片段与完整配置共用同一套规则映射（GEOIP →
  `rule_set`、REJECT → `action: reject`），不再输出已被移除的 legacy `geoip` /
  `block`；但片段没有 DNS 小节，不能插入 `action: resolve`（会引用不存在的
  `dns-local`），`GEOIP` 规则对域名的匹配取决于客户端自身的 DNS 配置，新版本
  客户端仍推荐 `singbox-full`。
- **sing-box 1.14 合法性**：`route.default_domain_resolver` 指向 `dns-local`。完整配置
  不输出已移除的 legacy `geoip` 字段：`GEOIP,CN,DIRECT` 改写成
  `route.rules[].rule_set: ["geoip-cn"]` + `route.rule_set` 里的远程
  `https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs`
  （`type: remote` / `format: binary`），所以默认模板在完整配置里仍有对应规则，
  `MATCH` 仍落进 `route.final`。这会让用到 GEOIP 的配置在客户端运行时下载一次
  `.srs`；`singbox` 片段同样输出 `route.rule_set` 与 `rule_set` 引用（只是不插
  `resolve`），其它导出格式不变。
  规则模板保存时按「所有订阅客户端都能表达」校验：`GEOSITE`、`DST-PORT`、非 IP
  规则上的 `no-resolve` 等会被某些客户端丢弃的写法直接 400（规则序号 + 目标客户端 +
  中英原因），旧模板仍可读取。节点表达同步修正：
  Shadowsocks outbound 的 `type` 是 `shadowsocks`；vmess+TLS 用显式
  `security: aes-128-gcm`（非 TLS 保留 `auto`）；xhttp 节点在两种 sing-box 导出里跳过。

> `?target=singbox` only emits a fragment (`log.level` + `outbounds` + `route`);
> `?target=singbox-full` completes it into a config that can be run directly with
> `sing-box run -c`, targeting the sing-box 1.12+ config format: `log` (level + timestamp),
> two `type: https` DoH servers (`dns-local` has no `detour`; the rest use
> `detour: selector`), a `mixed` inbound on `127.0.0.1:7890`, node outbounds plus `AUTO`
> (urltest), `selector` and `direct`, and a `route` with the mapped rules, `final`,
> `auto_detect_interface` and `default_domain_resolver: dns-local`.
>
> Node outbounds reuse `singbox_outbound` and the grouping logic is shared, so `server`,
> `server_port`, `uuid`, `password`, `method` and `tls.server_name` match the `proxies` of
> `?target=clash` field by field (verified by parsing both in tests). Legacy special
> outbounds are not emitted — sing-box 1.13 removed `block` / `dns` — so `REJECT` rules
> become `action: reject`, and `MATCH,REJECT` (which cannot be `route.final`) becomes a
> trailing unconditional `reject` rule while `final` keeps pointing at a real `selector`.
> With no nodes all five top-level sections are still present, `selector` contains only
> `direct`, `route.final` points at it and every DNS `detour` refers to an existing outbound
> — never an empty file or a skeleton with missing fields. Names go through `serde_json`,
> so quotes, backslashes and newlines cannot break the JSON. `Content-Type` is
> `application/json; charset=utf-8`. A `sing-box` UA now defaults to `singbox-full`;
> the `singbox` fragment is returned only for an explicit `?target=singbox`.
> Compatibility boundary: the `singbox` fragment now shares the same rule mapping
> (`GEOIP` → `rule_set`, `REJECT` → `action: reject`) and no longer emits the removed
> legacy `geoip` field or `block` outbound; it still lacks DNS, inbounds and
> `default_domain_resolver` (and therefore the `action: resolve` rule), so
> `singbox-full` remains the recommended target for newer clients.
> **Automatic resolve before IP rules:** sing-box does not resolve domains for IP rules
> (`rule_set` / `ip_cidr`) by default. The full config inserts
> `{"action":"resolve","server":"dns-local"}` before the first IP rule, otherwise the
> default `GEOIP,CN,DIRECT` never matches domain requests and domestic domains all go
> through the proxy. It uses `dns-local` (domestic DoH) explicitly — a bare `resolve`
> goes through the remote DNS and resolves domestic domains to overseas CDN IPs. The
> action is added only when an IP rule exists, and domain rules still match first.
>
> **sing-box 1.14 validity:** `route.default_domain_resolver` points at `dns-local`.
> The full config emits no removed legacy `geoip` field: `GEOIP,CN,DIRECT` becomes
> `route.rules[].rule_set: ["geoip-cn"]` plus a remote `route.rule_set` entry
> (`type: remote`, `format: binary`) pointing at the official sing-geoip
> `https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs`, so the
> default template still has a matching rule while `MATCH` remains `route.final`. Configs
> using GEOIP therefore download that `.srs` once at client runtime; the `singbox`
> fragment emits the same `route.rule_set` entries and `rule_set` references (without the
> `resolve` action) and other exports are unchanged. Rule-template saves are validated against **every** subscription client's
> capability: `GEOSITE`, `DST-PORT`, `no-resolve` on non-IP rules and similar values are
> rejected with 400 (rule index + target clients + bilingual reason), while old templates
> remain readable. Node shapes are fixed too: the Shadowsocks outbound `type` is
> `shadowsocks`; vmess+TLS uses an explicit `security: aes-128-gcm` (non-TLS keeps
> `auto`); xhttp nodes are skipped by both sing-box exporters.

### 5.4 `surge-full`：四段齐全的完整 profile / Complete four-section profile

`?target=surge` 是片段（`[Proxy]` / `[Proxy Group]` / `[Rule]`）；`?target=surge-full`
补上 `[General]`，四段齐全，可直接导入：

| 段落 | 内容 |
|---|---|
| `[General]` | `loglevel` / `dns-server` / `skip-proxy` / `bypass-system` / `ipv6` / `test-timeout` / 两条测速 URL |
| `[Proxy]` | 节点行（与 `surge` 逐字节相同） |
| `[Proxy Group]` | `PROXY`（select）+ `AUTO`（url-test）+ 地区组 |
| `[Rule]` | 规则模板映射 + 兜底 `FINAL,PROXY` |

关键约定：

- **正文同源**：`[Proxy]` / `[Proxy Group]` / `[Rule]` 直接复用 `render_ini(IniFlavor::Surge)`，
  去掉 `[General]` 后与 `?target=surge` 逐字节一致（单测覆盖），不存在第二份节点映射。
- **与 clash 字段一致**：解析 `[Proxy]` 行后，`server` / `port` / `username`(uuid) /
  `password` / `sni` / `encrypt-method` 与 clash 的 `proxies` 逐字段一致。
- **无节点也合法**：四段都在，`[Proxy]` 为空，`PROXY = select, DIRECT`，规则仍以
  `FINAL,PROXY` 结尾（策略存在，引用合法）。
- **转义**：节点名走 `ini_name`（`,` → `，`、`=` → `＝`、换行/制表 → 空格），
  组内引用用同一套转义后的名字，节点行不会被逗号或等号截断。
- **内容协商**：`?target=surge-full`，`Content-Type: text/plain; charset=utf-8`。

> `?target=surge` is a fragment (`[Proxy]` / `[Proxy Group]` / `[Rule]`); `?target=surge-full`
> adds `[General]` so all four sections are present and the profile can be imported as-is.
> The other three sections reuse `render_ini(IniFlavor::Surge)`, so stripping `[General]`
> leaves a body byte-identical to `?target=surge` (covered by a unit test) — there is no
> second node mapping. Parsing the `[Proxy]` lines shows `server`, `port`, `username` (uuid),
> `password`, `sni` and `encrypt-method` match clash's `proxies` field by field. With no
> nodes all four sections remain, `[Proxy]` is empty, `PROXY = select, DIRECT`, and the rules
> still end with `FINAL,PROXY` (the policy exists, so the reference is valid). Names go
> through `ini_name` (`,` → `，`, `=` → `＝`, newlines/tabs → spaces) and group members use
> the same escaped names, so a comma or equals sign cannot truncate a proxy line.
> `Content-Type` is `text/plain; charset=utf-8`.

## 6. 分组策略

先把「分组」做成纯函数而不是模板拼接：

- 默认组 `PROXY`（select）：手动选择
- `AUTO`（url-test）：间隔 300s，容差 50ms
- 地区组：从节点名里匹配 `香港|台湾|日本|新加坡|美国|韩国|英国|德国` 等关键词自动归组，
  匹配不到进 `其他`

规则集第一版只做「国内直连 + 其余走 PROXY」，复杂的路由留给后面的「覆写管理」。

### 6.1 订阅模板（迁移 0052）/ Subscription templates (migration 0052)

写死的 `PROXY` / `AUTO` / 按中文名猜地区只覆盖最朴素的场景。模板把「分组」变成
管理员可配置的声明式数据。第一轮只对 `mihomo` 与 `clash` 生效；第二轮（§6.2）把
`stash` / `singbox` / `singbox-full` / `surge` / `surge-full` 也接入，其余导出器保持原样。

> The hard-coded `PROXY` / `AUTO` / name-guessed region groups only cover simple cases.
> Templates turn grouping into declarative admin-managed data. Round one applied **only to
> `mihomo` and `clash`**; round two (§6.2) also wires up `stash`, `singbox`, `singbox-full`,
> `surge` and `surge-full`, while every other exporter stays unchanged.

```
subscription_templates(id, name, groups_json, created_at, updated_at)
users.subscription_template_id / packages.subscription_template_id
nodes.tags (JSON 数组) / nodes.region (单值)
```

`groups_json` 结构与语义：

```jsonc
[
  { "name": "节点选择", "type": "select",
    "filters": [ { "tags": ["香港"], "regions": ["HK"], "protocols": ["vless"] } ],
    "include_auto": true },
  { "name": "自动选择", "type": "url-test", "filters": [ {} ], "interval": 300 }
]
```

- **声明式，不允许脚本**：未知字段在反序列化阶段被拒绝（`deny_unknown_fields`），
  组类型只接受 `select` / `url-test`；校验在写入前完成（组名必填且唯一、每组至少
  一个 filter、filter 值长度上限、`url-test` 的 `interval` 在 10–86400 秒）。
- **AND / OR**：一个 filter 内的 `tags` / `regions` / `protocols` 必须同时命中
  （空数组 = 不限制；空对象 `{}` = 全部节点）；多个 filter 之间是 **OR**，
  按声明顺序拼接后去重。
- **成员顺序**：始终按节点在订阅里的原始顺序（`created_at`），不按 filter 重排。
  `select` 的成员 = 自动选择组（`include_auto` 且模板里存在存活的 url-test 组）
  + 各 filter 命中的节点 + `DIRECT`；`url-test` 的成员 = 命中的节点。
- **空组跳过**：命中 0 个节点的组不会生成（Clash/mihomo 会拒绝 `proxies: []`），
  并在预览接口的 `warnings` 里说明；`select` 即使只命中 `DIRECT` 也算空组。
- **全空回落**：模板存在但所有组都没命中时，回落旧硬编码分组（`PROXY` / `AUTO` /
  地区组），输出与升级前逐字节一致；没有任何模板时同理（golden 覆盖）。
- **规则策略映射**：模板生效时，`rules` 仍来自规则模板，但策略列会映射到
  第一个存活的 `select` 组（没有 select 时映射到第一个组），避免引用不存在的
  `PROXY` / 地区组；`DIRECT` / `REJECT*` 与模板里真实存在的组名保持原样。
- **绑定优先级**：`user.subscription_template_id` > 最近创建的、绑定了模板的生效套餐
  > 无模板。多个生效套餐时取「`subscription_template_id` 非空的最新创建」那一个，
  而不是「最新套餐的绑定列」——新卡没配模板时不应覆盖旧卡上明确配置过的分组。

管理接口（管理员）：

```
GET/POST    /api/v1/subscription-templates
PATCH/DELETE/api/v1/subscription-templates/{id}
POST        /api/v1/subscription-templates/{id}/preview   { "user_id": "..." }
            → { "yaml": "...", "warnings": ["..."] }
```

预览用真实用户的节点与规则模板渲染 `mihomo` 完整配置，返回的就是用户拿到的内容；
`warnings` 同时包含模板告警（空组、`include_auto` 无可用自动组、全空回落）与
「该用户当前没有可用节点」的提示。

> The hard-coded `PROXY` / `AUTO` / name-guessed region groups only cover simple cases.
> Templates turn grouping into declarative admin-managed data, and apply **only to
> `mihomo` and `clash`** — every other exporter is unchanged.
>
> `groups_json` is declarative, never scripted: unknown fields are rejected at
> deserialization (`deny_unknown_fields`), group types are limited to `select` /
> `url-test`, and validation runs before writing (group name required and unique, at
> least one filter per group, per-value length caps, `url-test` interval 10–86400s).
> Conditions inside one filter (`tags` / `regions` / `protocols`) are AND-ed (an empty
> array means "no restriction"; `{}` means all nodes); filters are OR-ed in declaration
> order and de-duplicated. Members always keep the subscription's node order. `select`
> members are the auto group (when `include_auto` is set and a surviving `url-test`
> group exists) plus matched nodes plus `DIRECT`; `url-test` members are the matched
> nodes. A group with zero matching nodes is skipped (Clash/mihomo reject
> `proxies: []`) and reported in the preview's `warnings`; a `select` that only has
> `DIRECT` counts as empty. If a template exists but no group matches, rendering falls
> back to the legacy hard-coded groups — byte-identical to before the feature (golden
> test), exactly like having no template at all. Rules still come from the rule
> template, but when a template is active the policy column is remapped to the first
> surviving `select` group (or the first group when there is no `select`), while
> `DIRECT` / `REJECT*` and real group names are preserved.
>
> Binding priority: `user.subscription_template_id` > the latest created active package
> that actually has a template > no template. With multiple active packages the newest
> one **whose binding is non-null** wins, not simply the newest package's column: a new
> card without a template must not override groups explicitly configured on an older
> card. Admins manage templates through `/api/v1/subscription-templates`, and
> `POST /{id}/preview` renders the `mihomo` config for a real user together with the
> template warnings.

### 6.2 订阅模板第二轮：新组类型、排除条件与多格式 / Round two: new group kinds, exclusions, more formats

#### 6.2.1 `groups_json` 新结构（只增字段）/ New `groups_json` shape (additive only)

```jsonc
[
  {
    "name": "故障转移",
    "type": "fallback",                 // select | url-test | fallback | load-balance
    "filters": [
      {
        "tags": ["香港"],                 // 包含条件之间 AND
        "regions": ["HK"],
        "protocols": ["vless"],
        "name_contains": "HK",           // 大小写不敏感子串；不是正则
        "exclude_tags": ["中转"],         // 排除优先：命中任意一条就出局
        "exclude_regions": ["US"],
        "exclude_protocols": ["ss"]
      }
    ],
    "interval": 60                       // 自动测速类组：url-test / fallback / load-balance
  },
  {
    "name": "负载均衡",
    "type": "load-balance",
    "strategy": "consistent-hashing",    // round-robin（缺省）| consistent-hashing
    "filters": [{}]
  }
]
```

向后兼容：

- 新字段全部带默认值：旧模板（第一轮写入的 `groups_json`）反序列化后
  `exclude_*` 为空、`name_contains` 为 `None`、`strategy` 为 `None`，语义不变；
- `select` 仍会把 `interval` / `strategy` 清空；`load-balance` 未写 `strategy`
  时在落库前显式规范化为 `round-robin`；
- **不需要数据库迁移**：表结构没变，只是 `groups_json` 里多了可选键；
- 校验仍是「声明式、不允许脚本」：未知字段在反序列化阶段被拒绝，
  `type` 只接受四种值，`name_contains` 有 64 字符上限。

> All new fields have defaults. Templates written in round one deserialize with empty
> `exclude_*`, no `name_contains` and no `strategy`, so their behaviour is unchanged.
> `select` still drops `interval` / `strategy`; `load-balance` without `strategy` is
> normalized to `round-robin` before writing. **No database migration is needed**: the
> table is unchanged, only optional keys are added inside `groups_json`. Validation stays
> declarative (no scripts): unknown fields are rejected at deserialization, `type` accepts
> exactly four values, and `name_contains` is capped at 64 characters.

排除语义：同一个 filter 内先看排除条件，命中任意一条 `exclude_*` 就不进该组；
没被排除时才按 `tags` / `regions` / `protocols` / `name_contains` 做 AND。
只有排除条件（例如 `{"exclude_tags":["测试"]}`）仍是合法 filter，表示「全部节点
减去测试标签」。`{}` 依旧表示全部节点。

> Exclusions are evaluated first inside a filter: any matching `exclude_*` drops the node
> from the group. Only then are `tags` / `regions` / `protocols` / `name_contains` AND-ed.
> A filter with exclusions only (e.g. `{"exclude_tags":["test"]}`) is valid and means
> "all nodes except those tagged test". `{}` still means all nodes.

#### 6.2.2 各格式的表达能力 / What each format can express

| 格式 | select | url-test | fallback | load-balance | consistent-hashing |
|---|---|---|---|---|---|
| `clash` / `mihomo` | ✅ | ✅ | ✅ | ✅ `strategy` | ✅ |
| `stash` | ✅ | ✅ | ✅ | ✅ `strategy`（与 Clash 同形） | ✅ |
| `surge` / `surge-full` | ✅ | ✅ | ✅ | ✅ 轮询语法 | ❌ 跳过该组 + warning |
| `singbox` / `singbox-full` | ✅ `selector` | ✅ `urltest` | ✅ `fallback` | ⚠️ 用 `urltest` 近似 + warning | ⚠️ 近似 |

无法表达的组合**跳过该组并 warning**，绝不输出会被客户端整份拒收的配置；如果所有组
都被跳过（或模板本来就没有命中节点），渲染层回落到内置 `PROXY` / `AUTO` / 地区组，
输出与没有模板时逐字节一致。`stash` 直接复用 Clash 生成器（首行 `# stash` 标识），
Stash 与 Clash 的组字段差异（`strategy` 等）目前同形，所以没有第二份 YAML 逻辑。
其它格式（`egern` / `surfboard` / `loon` / `qx` / `uri` / `shadowrocket` / `v2ray`）
本轮不接模板，行为与第一轮一致。

> Combinations a client cannot express are **skipped with a warning** — never emitted as an
> invalid config. If every group is skipped (or no group matches any node), rendering falls
> back to the built-in `PROXY` / `AUTO` / region groups, byte-identical to having no
> template. `stash` reuses the Clash generator (with a leading `# stash` marker); Stash and
> Clash currently share the same group fields (`strategy`, …), so there is no second YAML
> implementation. Other formats (`egern`, `surfboard`, `loon`, `qx`, `uri`, `shadowrocket`,
> `v2ray`) do not consume templates in this round and keep their round-one behaviour.

#### 6.2.3 真实渲染片段 / Real rendered snippets

Clash / mihomo / stash（Templates → `proxy-groups`）：

```yaml
proxy-groups:
  - name: "故障转移"
    type: fallback
    url: "http://www.gstatic.com/generate_204"
    interval: 60
    proxies:
      - "香港-1"
  - name: "负载均衡"
    type: load-balance
    url: "http://www.gstatic.com/generate_204"
    interval: 300
    strategy: consistent-hashing
    proxies:
      - "日本-1"
```

Surge / surge-full（`[Proxy Group]`）：

```text
故障转移 = fallback, 香港-1, url=http://www.gstatic.com/generate_204, interval=60
负载均衡 = load-balance, 日本-1, url=http://www.gstatic.com/generate_204, interval=300
```

surge 会把 `MATCH,PROXY` 映射成 `FINAL,故障转移` 这类指向真实组的兜底规则；
`load-balance + consistent-hashing` 在 Surge 下被跳过，`warnings` 里会看到：

```text
代理组「负载均衡」的类型 load-balance 无法在 surge 中表达，已跳过 / Group "负载均衡" of type load-balance cannot be expressed in surge; skipped
```

sing-box / sing-box-full（`outbounds`，组按模板顺序输出）：

```json
{
  "type": "fallback",
  "tag": "故障转移",
  "outbounds": ["香港-1"],
  "url": "http://www.gstatic.com/generate_204",
  "interval": "60s"
}
```

`load-balance` 在 sing-box 里没有原生类型，输出 `"type": "urltest"`，并附 warning：

```text
代理组「负载均衡」是 load-balance，singbox 没有该组类型，已用 urltest 近似 / Group "负载均衡" is load-balance, which singbox cannot express; approximated with urltest
```

> The snippets above are also covered by unit tests for all four formats (clash / mihomo /
> stash, surge / surge-full, singbox / singbox-full). Surge maps `MATCH,PROXY` to a
> `FINAL,<real group>` fallback; `load-balance + consistent-hashing` is skipped there with
> the warning shown above. sing-box has no native load-balance, so it is emitted as
> `urltest` with the approximation warning.

#### 6.2.4 预览接口 / Preview API

`POST /api/v1/subscription-templates/{id}/preview` 新增可选 `target`（兼容别名
`format`）：

```jsonc
{ "user_id": "...", "target": "sing-box" }
→ { "yaml": "...", "format": "singbox", "warnings": ["..."] }
```

- 缺省仍渲染 `mihomo`（`format: "mihomo"`），`yaml` 字段名保持不变；
- 模糊匹配大小写、空格、下划线：`Mihomo` / `Clash` / `Clash Meta` / `Stash` /
  `sing-box` / `sing box full` / `Surge` / `surge full` 都能解析；
  可切换格式至少覆盖 `mihomo` / `clash` / `stash` / `singbox` / `singbox-full` /
  `surge` / `surge-full`；
- `warnings` 与真实渲染共用 `plan_for_format`：空组、格式无法表达的组
  （跳过）、`load-balance` 被近似、全空回落都会原样返回；
- 不支持模板的格式（`loon` / 未知 id）返回 400
  `subscription_template.preview_format_unsupported`，而不是把 YAML 塞回去；
- **按套餐预览本轮未做**：预览仍然只接受 `user_id`。

> The preview endpoint gains an optional `target` (alias `format`); omitting it still
> renders `mihomo` and keeps the `yaml` key. Format matching is case-, space- and
> underscore-insensitive and covers at least `mihomo`, `clash`, `stash`, `singbox`,
> `singbox-full`, `surge` and `surge-full`. Warnings come from the same `plan_for_format`
> used by real rendering, so skipped groups / approximations / fallbacks match the output.
> Formats without template support (e.g. `loon`, unknown ids) return 400
> `subscription_template.preview_format_unsupported`. **Previewing by package is not
> implemented in this round**: the endpoint still takes `user_id` only.

#### 6.2.5 编辑器 / Editor

- **拖拽排序**：组顺序就是输出顺序；卡片左侧手柄可拖，另提供上移/下移按钮
  （键盘与触屏可用）。后端不做额外排序，`proxy-groups` / `[Proxy Group]` /
  `outbounds` 都保持模板声明顺序。
- **复制模板**：列表里的复制按钮把模板复制成**草稿**（名称为 `<原名>（副本）`，
  自动避让重名），打开新建对话框；保存前不写库，改副本不影响原件。
- **按套餐预览**：第三轮已实现（见 §6.3.4）；选择器里用户与套餐分组展示。
- **预览切格式**：预览对话框里可选上述 7 种格式（第三轮增至 10 种），切换后重新生成。

> Drag-and-drop reorders groups (plus up/down buttons for keyboard and touch); the output
> keeps the template order. Duplicate opens the create dialog prefilled with a fresh draft
> named `<name> (copy)` and a de-duplicated name — nothing is written until saved, and
> editing the copy never touches the original. Previewing by package is implemented in
> round three (§6.3.4); the picker groups users and packages. The preview dialog can switch
> between the seven formats above (ten in round three).

### 6.3 订阅模板第三轮：更多格式、`include_auto` 扩展、按套餐预览与使用计数 / Round three: more formats, wider `include_auto`, package preview and usage counts

#### 6.3.1 新增接入的格式 / Newly template-aware formats

在第二轮的基础上，`surfboard` / `loon` / `egern` 也开始消费订阅模板。它们都复用已有的
INI 渲染器，**没有第二份节点映射**：`surfboard` / `loon` 走 `render_ini`，`egern` 继续
复用 Surge 兼容正文（文件头不变）。

各格式的表达能力（`subscription_template::group_capabilities`）：

| 格式 | select | url-test | fallback | load-balance | consistent-hashing |
|---|---|---|---|---|---|
| `clash` / `mihomo` / `stash` | ✅ | ✅ | ✅ | ✅ `strategy` | ✅ |
| `surge` / `surge-full` | ✅ | ✅ | ✅ | ✅ 轮询 | ❌ 跳过 + warning |
| `egern` | ✅ | ✅ | ✅ | ✅ 轮询（与 Surge 同一份 profile） | ❌ 跳过 + warning |
| `surfboard` | ✅ | ✅ | ✅ | ❌ 只有随机分配，整类跳过 + warning | ❌ 跳过 + warning |
| `loon` | ✅ | ✅ | ✅ | ✅ `algorithm=Round-Robin` | ❌ 跳过 + warning（只有 Random / PCC / Round-Robin） |
| `singbox` / `singbox-full` | ✅ `selector` | ✅ `urltest` | ✅ `fallback` | ⚠️ 用 `urltest` 近似 + warning | ⚠️ 近似 |

无法表达的组合**跳过该组并 warning**，绝不输出会被客户端整份拒收的配置；所有组都被
跳过时，渲染层回落到内置 `PROXY` / `AUTO` / 地区组，输出与没有模板时逐字节一致。

> `surfboard`, `loon` and `egern` now consume subscription templates too, reusing the
> existing INI renderer — there is no second node mapping (`surfboard` / `loon` go through
> `render_ini`, `egern` keeps reusing the Surge-compatible body and its header). Combinations
> a client cannot express are skipped with a warning and never emitted as an invalid config:
> Surfboard's `load-balance` is random-only, so the whole group kind is skipped; Loon can
> express round-robin (`algorithm=Round-Robin`) but has no consistent-hashing algorithm;
> Egern shares Surge's capability boundary. If every group is skipped, rendering falls back
> to the built-in groups byte-identically to having no template.

#### 6.3.2 `include_auto` 的新语义 / Wider `include_auto`

`select` 组开启 `include_auto` 后，不再只找「第一个存活的 `url-test` 组」，而是按
**`url-test` > `fallback` > `load-balance`** 的优先级取第一个存活的自动组；同一类型内
仍按模板声明顺序取第一个。旧模板只会写 `url-test`，所以行为与第一轮逐字节一致。

「存活」是**按目标格式**判定的：如果模板里的自动组在当前格式里无法表达（例如
Surfboard 里的 `load-balance`），`select` 的成员会重新挑选下一个可表达的自动组；
一个都没有时把该成员移除并 warning，**绝不留下指向不存在组的引用**。

> `include_auto` no longer stops at the first surviving `url-test` group: it picks the
> first surviving auto group in the order **url-test > fallback > load-balance** (declaration
> order within one kind). Templates written in round one only contain `url-test`, so their
> behaviour is byte-identical to before. "Surviving" is evaluated **per target format**:
> when the template's auto group cannot be expressed by that format (e.g. `load-balance`
> in Surfboard), the `select` members are rebuilt with the next expressible auto group; if
> none survives the member is removed with a warning, so no member ever points at a group
> that was not emitted.

#### 6.3.3 渲染片段 / Rendered snippets

Surfboard（`[Proxy Group]`，`load-balance` 被跳过）：

```text
节点选择 = select, 故障转移, 香港-1, 日本-1, DIRECT
故障转移 = fallback, 香港-1, url=http://www.gstatic.com/generate_204, interval=60
```

```text
代理组「负载均衡」的类型 load-balance 无法在 surfboard 中表达，已跳过 / Group "负载均衡" of type load-balance cannot be expressed in surfboard; skipped
```

Loon（轮询显式写 `algorithm=Round-Robin`）：

```text
节点选择 = select, 故障转移, 香港-1, 日本-1, DIRECT
故障转移 = fallback, 香港-1, url=http://www.gstatic.com/generate_204, interval=60
负载均衡 = load-balance, 香港-1, 日本-1, url=http://www.gstatic.com/generate_204, interval=90, algorithm=Round-Robin
```

`load-balance + consistent-hashing` 在 Loon 下被跳过：

```text
代理组「负载均衡」的类型 load-balance 无法在 loon 中表达，已跳过 / Group "负载均衡" of type load-balance cannot be expressed in loon; skipped
```

Egern（Surge 兼容：去掉 `#!MANAGED-CONFIG` 与两行注释后与 `?target=surge` 逐字节一致）：

```text
#!MANAGED-CONFIG
# Egern（Surge 兼容）：按 Surge 格式输出；若 Egern 后续要求专有字段，需要单独适配。
# Egern (Surge-compatible): exported as a Surge profile; if Egern later requires proprietary fields, a dedicated adapter is needed.
[Proxy]
...
[Proxy Group]
节点选择 = select, 故障转移, 香港-1, 日本-1, DIRECT
故障转移 = fallback, 香港-1, url=http://www.gstatic.com/generate_204, interval=60
```

> The snippets above are locked by unit tests, one per new format, each including a group
> that is skipped with a warning. Egern's body (after stripping the managed-config header)
> is byte-identical to `?target=surge`.

#### 6.3.4 按套餐预览 / Preview by package

`POST /api/v1/subscription-templates/{id}/preview` 现在接受 `user_id` **或**
`package_id`，二选一：

```jsonc
{ "package_id": "...", "target": "loon" }
→ { "yaml": "...", "format": "loon", "warnings": ["..."] }
```

- 同时给 `user_id` 与 `package_id` → 400
  `subscription_template.preview_target_conflict`；一个都不给 → 400
  `subscription_template.preview_target_required`；套餐不存在 → 404 `package.not_found`。
- 按套餐预览使用**该套餐的节点范围**（`packages.node_scope` → `package_nodes`；
  未设范围 = 全部 enabled 节点）与**套餐自己的规则模板绑定**
  （`packages.rule_template_id` → 默认模板 → 内置两条）；被预览的分组仍然是路径里的
  模板 `id`，不会被套餐上的订阅模板绑定覆盖。
- 套餐预览没有具体用户，节点凭据是用确定性占位值派生的（`package-preview:{id}`），
  真实用户凭据按 `(user, node)` 派生，永远不同；预览的 `warnings` 会明确提示这一点。

> The preview endpoint now accepts `user_id` **or** `package_id` (exactly one). Passing
> both is a 400 `preview_target_conflict`; passing neither is a 400
> `preview_target_required`; an unknown package is a 404 `package.not_found`. A package
> preview uses that package's node scope (`node_scope` / `package_nodes`; unset = all
> enabled nodes) and its own rule-template binding (`rule_template_id` → default template
> → built-in rules); the groups still come from the template `id` in the path, never from
> the package's subscription-template binding. There is no user, so node credentials are
> deterministic placeholders (`package-preview:{id}`) — real credentials are derived per
> `(user, node)` and always differ; the response warnings state this explicitly.

#### 6.3.5 使用计数与删除确认 / Usage counts and delete confirmation

`GET /api/v1/subscription-templates` 的每一项新增 `usage`：

```jsonc
{ "id": "...", "name": "...", "groups": [], "created_at": 0, "updated_at": 0,
  "usage": { "users": 3, "packages": 1 } }
```

- 计数来自一条聚合 SQL（`repo::subscription_templates::usage_counts`），**不需要数据库迁移**；
  前端列表显示「被 N 个用户 / M 个套餐使用」，未使用时显示「未被使用」。
- 删除确认框在仍被使用时追加一句「删除后会解绑 N 个用户与 M 个套餐，它们的订阅立即
  回落到内置分组」；实际解绑仍由外键 `ON DELETE SET NULL` 完成，后端行为不变。

> Each list item gains `usage` (`users` / `packages`) from a single aggregate query
> (`usage_counts`) — **no migration**. The list shows "used by N users / M packages" (or
> "not in use"), and the delete confirmation adds an explicit unbind sentence when the
> template is still referenced. The actual unbinding is still done by
> `ON DELETE SET NULL`; backend deletion behaviour is unchanged.

#### 6.3.6 仍不支持模板分组的格式 / Formats that still ignore templates

| 格式 | 原因 |
|---|---|
| `qx`（Quantumult X） | `[policy]` 只有 `static` / `url-latency-benchmark`，没有 `fallback` / `load-balance`；混合模板只能静默降级，所以保持原行为。 |
| `uri` | 每行一条 URI，本身没有分组概念。 |
| `shadowrocket` / `v2ray` | base64 的 URI 列表，同样没有分组概念。 |

这些格式**忽略**模板：有模板与无模板的输出逐字节一致（单测覆盖）。预览接口对它们返回
400 `subscription_template.preview_format_unsupported`，不会把 YAML 塞回去。

> `qx` only has `static` / `url-latency-benchmark` and cannot express fallback or
> load-balance, so a mixed template would silently degrade; URI-list formats (`uri`,
> `shadowrocket`, `v2ray`) have no grouping concept at all. These formats ignore templates,
> so their output is byte-identical with or without one (covered by unit tests), and the
> preview endpoint returns 400 `subscription_template.preview_format_unsupported` instead of
> returning the wrong format.

## 7. 闭环：服务端也要有同一份凭据（下一轮）

派生凭据只解决了「发给客户端的那一份」。**服务器 inbound 里必须有匹配的 client，否则用户连不上。**
`build_config()` 现在原样透传 `settings.clients`（通常是空数组），这就是当前最大的断点。

### 7.1 授权模型（MVP）

用户能拿到哪些节点，按套餐实例判定：

```
可见节点 = 该服务器上 enabled=1 的节点
受众     = status='active' 且至少有一个未过期 user_package 的用户
```

没有套餐的用户 → 订阅返回 200 + 空 `proxies`（客户端显示「无节点」，与「是否绑定套餐」的 FAQ 语义一致）。
包级的节点白名单（`packages.node_tags`）留到下一轮，本轮不做。

### 7.2 生成 client

对每个 (用户, 节点) 注入一条 client，`email` 固定为 `{user_id}@{node_tag}`（流量归因靠它）：

| 协议 | 字段 |
|---|---|
| vless | `id` = sub_uuid，`flow` 沿用片段，`email` |
| vmess | `id` = sub_uuid，`alterId` = 0，`email` |
| trojan | `password` = sub_uuid，`email` |
| shadowsocks | 2022：`password` = ss2022_user_key（**长度随方法**：AES-128 16 字节、AES-256 32 字节；user **不带** method）；旧 AEAD：`password` = sub_uuid + 自己的 `method`；`email` |

> **VLESS 的 `flow`**：片段第一条 client 显式写了就沿用；否则按安全层给默认值——
> REALITY / XTLS 固定 `xtls-rprx-vision`（与 `xray::inject_clients` 的服务端规则一致）。
> 该默认值不依赖 `settings.clients` 非空：表单骨架的 `clients: []` 也必须写出 flow，
> 所有订阅格式（uri / v2ray / shadowrocket / clash / mihomo / stash / sing-box / surge）
> 共用同一份 `SubNode.params["flow"]`。
>
> **VLESS `flow`**: use the first client's explicit `flow` when present; otherwise derive it
> from the security layer — REALITY / XTLS defaults to `xtls-rprx-vision` (same rule as
> `xray::inject_clients` on the server side). The default must not depend on
> `settings.clients` being non-empty: a form skeleton with `clients: []` still emits the flow,
> and all subscription formats (uri / v2ray / shadowrocket / clash / mihomo / stash / sing-box /
> surge) share the same `SubNode.params["flow"]`.

> Shadowsocks 的密码形态随方法不同：SS2022 多用户下客户端密码是
> `ServerPassword:UserPassword`（服务端密钥在前），旧 AEAD 多用户下用户密码就是客户端密码。
> 导出器统一走 `SubNode::ss_client_password()`，不允许直接读 `params["password"]`。
>
> SS2022 的每用户密钥长度必须与方法一致：Xray 会按方法的 `KeySaltLength` 校验每个 user 的
> `password`，长度不符会让它**拒绝加载整份配置**（不是只让这个用户连不上）。另外 Xray 的
> SS2022 多用户只支持 `2022-blake3-aes-*`；`2022-blake3-chacha20-poly1305` 只能单用户使用，
> 带授权用户时订阅与下发配置都会跳过该节点并告警。密钥输入接受标准 / URL-safe base64、
> 带不带 padding、多余 `=`，落盘与订阅统一写成标准 base64。
>
> The Shadowsocks client password depends on the method: for SS2022 it is
> `ServerPassword:UserPassword`, while legacy AEAD uses the per-user password as-is.
> Exporters must go through `SubNode::ss_client_password()` instead of reading
> `params["password"]` directly.
>
> The SS2022 per-user key length must match the method (16 bytes for AES-128, 32 bytes for
> AES-256). Xray validates every user key against the method's `KeySaltLength` and refuses to
> load the **entire** config on a mismatch. Xray's SS2022 multi-user mode also only supports
> `2022-blake3-aes-*`; `2022-blake3-chacha20-poly1305` is single-user only, so a node that has
> granted users is skipped (with a warning) in both the rendered config and the subscription.
> Keys accept standard / URL-safe base64 with or without padding and any trailing `=`; both the
> config and the subscription are written in canonical standard base64.

`build_config(server, nodes, users)` 的签名变化会波及 `nodes::apply` 与 agent 侧（不需要改协议，只改配置内容）。

**代价要写在明处**：生成复杂度是 O(用户 × 节点)，200 用户 × 10 节点 = 2000 条 client。
这是这类面板的固有形态（离线算一次，Xray 启动时加载），但 apply 会变慢，后续要做增量与缓存。

### 7.3 REALITY 的 publicKey：用 x25519 反推

现行片段只有 `privateKey`，客户端要 `publicKey`。两种解法里选**反推**：

```
publicKey = base64url_no_pad( X25519(privateKey_bytes, basepoint) )

> 编码必须是 **URL-safe 且无填充**，与 `xray x25519` 的输出一致。标准 base64 的
> `+ / =` 会让 v2rayN / Clash.Meta / sing-box 解析失败——密钥字节是对的，节点却连不上。
```

理由：面板不该要求管理员手填一对数学上绑定的密钥；手填错了要等用户连不上才发现。
片段里若已显式给了 `publicKey`（导入的配置），以显式值为准。

表单新建 REALITY 节点时会自动生成 32 字节的 `privateKey`（URL-safe 无填充 base64，
与 `xray x25519` 同格式）；后端创建 / 更新节点时同样校验 `privateKey` 必须存在且能
解析成 32 字节，空私钥不会落库（`node.reality_private_key_required` /
`node.reality_private_key_invalid`）。同时按 Xray 26 的入站必填项校验：
`realitySettings.dest`（兼容旧写法 `target`）必须是非空字符串（如
`www.apple.com:443`，`node.reality_dest_required`）；`serverNames`（兼容
`serverName`）必须非空（`node.reality_server_names_required`）；`shortIds` 必须是
非空数组，每项为长度不超过 16 的偶数位十六进制字符串（允许空字符串表示不校验
shortId；`node.reality_short_ids_required` / `node.reality_short_id_invalid`）。
缺字段的旧节点会被 `xray::node_issue` 标为问题并在 apply / 订阅中跳过，避免把
不可加载的入站写进整份 Xray 配置。公钥始终由服务端反推，不写进入站片段。

The node form generates a 32-byte `privateKey` when REALITY is selected (URL-safe
unpadded base64, same format as `xray x25519`). Node create/update endpoints also require a
non-empty `privateKey` that decodes to 32 bytes, so an empty key never reaches the database
(`node.reality_private_key_required` / `node.reality_private_key_invalid`). They also enforce
the Xray 26 inbound requirements: `realitySettings.dest` (legacy alias `target`) must be a
non-empty string such as `www.apple.com:443` (`node.reality_dest_required`); `serverNames`
(legacy alias `serverName`) must be non-empty (`node.reality_server_names_required`); and
`shortIds` must be a non-empty array of even-length hex strings of at most 16 characters
(an empty string entry means no shortId check; `node.reality_short_ids_required` /
`node.reality_short_id_invalid`). Legacy nodes missing these fields are flagged by
`xray::node_issue` and skipped by apply / subscriptions so one bad inbound cannot make the
whole Xray config fail to load. The public key is always derived by the server and is never
stored in the inbound fragment.

依赖 `x25519-dalek`，用 RFC 7748 §6.1 的官方测试向量做单测：
`a = 77076d0a...2c2a` → `pub = 8520f009...4e6a`。

### 7.4 顺带修掉

- `?target=singbox|surge` 目前静默回落成 clash，等于把 YAML 塞给 sing-box 用户 → 改成 400 + 支持列表。
- 节点名跨服务器重名已在端点做 `(2)` 后缀，要求**按 server_id 排序生成**，保证每次订阅顺序稳定，否则客户端每次刷新都重命名节点。

### 7.5 协议组合与 allowInsecure / Protocol matrix and allowInsecure

订阅只导出 `crates/domain/src/xray.rs` 支持矩阵内的节点（矩阵见
`docs/ERRORS.md`）。历史遗留的 http/h2/quic/kcp 传输、SOCKS/HTTP 协议、SS 非 tcp、
trojan+REALITY 节点会被跳过并记 warn，不会生成一条客户端必然连不上的链接。
另外，TLS 节点没有可用证书（未绑定 `cert_id` 且片段里也没有显式证书，或绑定的
证书已不存在）也会和 apply 一样被跳过，节点列表会显示「TLS 缺少证书，已跳过」。
`httpupgrade` / `xhttp` 的 `path` / `host` 会从片段里读出并写进 URI 与支持该传输的
导出器。在此之上，导出器还会按客户端能力跳过必然失败的节点：`clash` / `mihomo` /
`stash` 跳过 vmess/trojan + xhttp 与 trojan + none，`singbox` / `singbox-full` 跳过
xhttp（详见 §5.2 / §5.3）。URI / Surge 等其它格式仍按各自的表达能力处理，不受这条
客户端限制影响；被跳过的节点会记 warn。

`allowInsecure` 只存在于节点片段里供订阅使用：导出器把它变成 URI 的
`allowInsecure=1`、Clash 的 `skip-cert-verify: true` / sing-box 的 `insecure: true`。
服务端下发给 Agent 的 Xray 配置会移除该字段（Xray 26 拒绝入站 `tlsSettings.allowInsecure`），
所以不会出现「订阅开了、服务器起不来」。自签证书的限制见 `docs/CERTS.md`。

Subscriptions export only nodes inside the supported matrix in
`crates/domain/src/xray.rs` (see `docs/ERRORS.md`). Legacy http/h2/quic/kcp
transports, SOCKS/HTTP protocols, non-tcp Shadowsocks and trojan+REALITY nodes are
skipped with a warning instead of producing an unusable link. `httpupgrade` and
`xhttp` read `path`/`host` from the fragment and carry them into the URI and the
exporters that support the transport. Exporters additionally skip combinations a client
cannot make work: `clash` / `mihomo` / `stash` skip vmess/trojan + xhttp and trojan +
none, while `singbox` / `singbox-full` skip xhttp (see §5.2 / §5.3). URI / Surge and
other formats keep their own capability rules; every skipped node is logged as a warning.

TLS nodes without a usable certificate (no bound `cert_id` and no explicit
certificate in the fragment, or a bound certificate that no longer exists) are
skipped too, matching apply; the node list shows "TLS certificate missing,
skipped".

`allowInsecure` stays in the node fragment for subscriptions: exporters turn it
into `allowInsecure=1` in URIs, `skip-cert-verify: true` in Clash and
`insecure: true` in sing-box. The desired Xray config sent to the Agent strips
that field (Xray 26 rejects `tlsSettings.allowInsecure` on inbound), so the
server config and the subscription never disagree. See `docs/CERTS.md` for the
self-signed certificate limits.

## 8. 订阅拉取日志（迁移 0070 / 0072）/ Subscription fetch log (migrations 0070 / 0072)

订阅入口过去是「拉完就走」：管理员无法回答某个用户最近一次拉取是什么时候、
从哪个 IP、用的什么客户端。迁移 0070 只追加一张日志表，迁移 0072 再追加
`is_new_client` 列，把「是否首次使用该客户端」固化到写入时：

```sql
CREATE TABLE subscription_fetches (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    short_code TEXT NOT NULL,
    ip         TEXT,
    user_agent TEXT,
    client     TEXT NOT NULL,   -- clash / singbox / v2rayn / shadowrocket / browser / other
    target     TEXT NOT NULL,   -- 本次真正渲染的导出器 id
    fetched_at INTEGER NOT NULL,
    is_new_client INTEGER NOT NULL DEFAULT 0  -- 迁移 0072：写入时定值
);
CREATE INDEX idx_subscription_fetches_user_time
    ON subscription_fetches(user_id, fetched_at DESC);
-- 迁移 0072：按 (user_id, client, ip) 查找最近一条，供 60 秒去重使用。
CREATE INDEX idx_subscription_fetches_user_client_ip_time
    ON subscription_fetches(user_id, client, ip, fetched_at DESC);
```

写入规则：

- **只有成功渲染才写一条**；短码不存在 / 禁用（404）、`?target=` 不支持或渲染
  失败（400/500）一律不记，避免把失败尝试伪装成「最近一次拉取」；
- `client` 由 UA 归类（`pierwave_domain::user_agent`）：`clash`（含 mihomo /
  stash）、`singbox`、`v2rayn`（含 v2rayNG）、`shadowrocket`、`browser`、
  `other`；`target` 是 `?target=` 或 UA 嗅探后真正使用的导出器 id，两者独立；
- IP 走与登录相同的 XFF 信任规则与 IPv4-mapped 规范化，存完整地址；
- 同一 `(user_id, client, ip)` 在 **60 秒（含）** 内再次拉取时，只更新最近一行的
  `fetched_at` / `target` / `user_agent`，**不新增行**；第 61 秒起新增一行。
  不同 IP、不同 client 仍各记一条；因此 `last_fetched_at` 反映最近一次真实拉取，
  列表也不会被分钟级轮询灌满；
- `is_new_client` 在插入时按「该 client 在该用户此前是否出现过」定值并落库，
  去重更新路径不改写它（该 client 必然已经出现过）；历史行的首次标记由 0072
  按 `(fetched_at, rowid)` 的首行回填；
- 每用户保留最近 **200** 条，写入路径上裁剪；裁剪不会让剩余行的徽章重新变成
  「首次」——列表直接读列，不再按当前历史反推；
- 写日志失败只 `tracing::warn!`，不影响订阅响应本身。

用户端接口：

```
GET /api/v1/me/subscription/fetches?limit=50
```

```json
{
  "last_fetched_at": 1700000000,
  "items": [
    {
      "id": "0190f0c2-7f7a-7b3c-9d1e-2a4b6c8d0e1f",
      "fetched_at": 1700000000,
      "ip": "1.2.3.4",
      "client": "clash",
      "target": "clash",
      "is_new_client": true
    }
  ]
}
```

- 只返回会话用户自己的记录，按 `fetched_at` 倒序；`last_fetched_at` 是全量历史里
  最近一次（不只是这一页），没有记录时为 `null`；
- `limit` 缺省 50；非整数或不在 `1..=100` 内一律 **400**（不再静默 clamp），
  错误码为 `query.limit_invalid` / `query.limit_out_of_range`，params 带
  `min` / `max`；
- `is_new_client`：该 `client` 在该用户历史里是否首次出现。写入时定值，同一
  client 只有最早写入的那条为 `true`；保留期 200 条裁剪后徽章不漂移。若这次
  拉取命中了 60 秒去重窗口，行上的 `fetched_at` 会更新为最近时间，但徽章仍
  代表该 client 的首次出现。

首次出现某个客户端时，复用现有 Telegram / Webhook 通道发一条
`subscription_new_client` 告警（`alert_events` 白名单，默认开启，迁移 0070 会给
已保存的非空列表追加该事件；显式空列表保持为空）。

> English: migration 0070 adds an append-only `subscription_fetches` table and
> migration 0072 adds its `is_new_client` column so the "first time this client
> was seen" flag is fixed at write time. A row is written **only after the
> subscription renders successfully**; 404 (unknown or disabled short code) and
> unsupported/rendering failures are never logged. `client` is the UA-derived
> class (`clash` including mihomo/stash, `singbox`, `v2rayn` including v2rayNG,
> `shadowrocket`, `browser`, `other`) while `target` is the exporter id that
> actually rendered; the two are independent. The client IP follows the same XFF
> trust rules and IPv4-mapped normalization as sign-in and is stored unabridged.
> A repeat fetch from the same `(user_id, client, ip)` within **60 seconds
> (inclusive)** updates the most recent row's `fetched_at` / `target` /
> `user_agent` instead of inserting; the 61st second inserts a new row.
> Different IPs or clients still get their own row, so `last_fetched_at` reflects
> the latest real fetch and the list cannot be flooded by minute-level polling.
> `is_new_client` is fixed on insert from whether that client was seen before (a
> deduplicated update never rewrites it), and migration 0072 backfills the first
> `(fetched_at, rowid)` row per client. Each user keeps the latest 200 rows,
> pruned on write; pruning no longer makes the remaining badges flip back to
> "new" because the list reads the stored column. A failed log write only logs a
> warning and never affects the response.
>
> `GET /api/v1/me/subscription/fetches?limit=50` returns only the session user's
> own rows, newest first, with `last_fetched_at` being the overall latest fetch
> (`null` when empty). `limit` defaults to 50; non-integers and values outside
> `1..=100` return 400 (no silent clamping) with `query.limit_invalid` /
> `query.limit_out_of_range` and `min` / `max` params. `is_new_client` is true
> only on the first stored row for that client and no longer changes after
> pruning; a row updated inside the 60-second dedupe window carries the latest
> fetch time but keeps the badge of that client's first appearance. The first
> occurrence of a client reuses the existing Telegram/Webhook channels through
> the `subscription_new_client` alert event (an `alert_events` entry, on by
> default; migration 0070 appends it to a non-empty stored list, while an
> explicitly empty list stays empty).

## 9. 订阅泄露启发式 / Subscription leak heuristic

第 8 节的 `subscription_fetches` 只回答「谁在什么时候拉过」。这一节在它上面做一层
**只读、只提醒**的判断：同一条订阅链接是不是被多人共用、或被脚本/爬虫抓取。

接口：

```
GET /api/v1/me/security/subscription-alert
```

```json
{
  "suspected": true,
  "level": "warning",
  "reasons": ["multiple_ips", "crawler_ua"],
  "window_seconds": 600,
  "distinct_ips": 4,
  "fetch_count": 12,
  "last_fetched_at": 1700000000
}
```

### 9.1 判断规则

所有规则都只看**当前会话用户自己**、**最近 24 小时**的 `subscription_fetches`
行；`limit` 不适用，没有分页参数。

- `multiple_ips`：同一个 **10 分钟**窗口内出现 **3 个及以上不同 IP**（`NULL` /
  空白 IP 不计，同一个 IP 重复拉取只算 1 个）。窗口以每条记录为左端点滑动，
  首尾相差 **600 秒（含）** 仍算同一窗口，601 秒起出窗口。
- `crawler_ua`：自动化 UA，按类别采用不同阈值：
  - **通用 HTTP 库 / 命令行工具**（curl、wget、python-requests、python-urllib、
    okhttp、axios、go-http-client、java、winhttp、postman 等）：用户用脚本正常
    拉订阅也会命中，**单独出现不计入**；只有同一 **10 分钟**窗口内出现 **2 个及
    以上不同 IP**（第二个信号）时才计入；
  - **真正的爬虫 / 无头浏览器**（Googlebot / Bingbot 等搜索引擎 bot、
    HeadlessChrome、Scrapy、Puppeteer 等）：正常用户不会用这些 UA 拉订阅，
    **单独出现即计入**。
  两类在响应里都只表现为 `crawler_ua`，不新增原因值。
- `datacenter_ip`：**暂不可用、未实现**。本仓库没有 GeoIP / ASN 数据源，也不
  允许用「私有地址 / 机房网段猜测」硬编码来凑一个原因；`reasons` 永远不会
  返回 `datacenter_ip`。等引入真实的 ASN 库（例如离线 MMDB + 定期更新）后再加，
  届时只新增 reason 值，不改现有字段。

`reasons` 按 `multiple_ips` → `crawler_ua` 的固定顺序输出并去重；每个原因当前
都是 `warning`。`suspected = reasons 非空`；`level` 在任一原因为 `warning` 时是
`warning`，否则是 `info`（目前即「无原因」）。

### 9.2 响应字段

| 字段 | 类型 | 口径 |
|---|---|---|
| `suspected` | bool | `reasons` 是否非空 |
| `level` | string | `warning`（任一 warning 原因）/ `info`（无原因） |
| `reasons` | string[] | `multiple_ips`、`crawler_ua`，固定顺序、已去重 |
| `window_seconds` | int | 固定 `600`，方便前端展示「10 分钟窗口」 |
| `distinct_ips` | int | 24h 内**任意单个 10 分钟窗口**里的最大不同 IP 数（不是 24h 总 IP 数） |
| `fetch_count` | int | 24h 内的拉取**行数**（受 60 秒去重影响，不是请求次数） |
| `last_fetched_at` | int \| null | 24h 内最近一次拉取时间；无记录为 `null` |
| `datacenter_ip` | — | **未实现 / unavailable**：无 GeoIP/ASN 数据源，不返回该原因 |

无记录时返回
`{"suspected":false,"level":"info","reasons":[],"window_seconds":600,"distinct_ips":0,"fetch_count":0,"last_fetched_at":null}`。

### 9.3 已知局限

- 每用户只保留最近 **200** 行（第 8 节），24h 分析实际只看到这 200 行；高频
  拉取的用户可能提前丢失窗口外的旧行。
- NAT / 公司出口 / 机场共用 IP 会把多人折叠成 1 个 IP，可能漏报；反过来，用户
  自己切 VPN、移动网络切换可能被误报成 `multiple_ips`。
- UA 可伪造，`crawler_ua` 只说明「请求自称是脚本」，不能证明一定泄露。
- 通用 HTTP 库（`okhttp/`、`go-http-client`、`java/`、`axios/`、`curl/` 等）的
  `crawler_ua` 需要同一 10 分钟窗口内的第二个不同 IP，单 IP + curl 不再告警；
  但同一 NAT 出口下多人共用一个订阅链接时，脚本拉取仍可能触发。真正的 bot /
  无头浏览器 UA 单独出现就会把级别定为 `warning`，仍可能被伪造。
- `distinct_ips` 取窗口最大值，不表示 24h 内一共只有这么多 IP。

**这个接口不参与鉴权、限流、封禁或订阅响应**：命中只用于提醒，订阅照常返回。

**入队时机（第十四轮剩余低优先级）**：`warning` 不再只在用户打开
`GET /api/v1/me/security/subscription-alert` 时评估入队。订阅入口
`GET /api/v1/sub/{short_code}` 每次成功写入 `subscription_fetches` 后，都会按该
用户立即运行同一个启发式；为避免热路径浪费，只有已绑定 Telegram 的用户才会
扫描最近 24 小时记录（未绑定直接 no-op）。同一自然日仍由
`leak:<user>:<YYYY-MM-DD>` 去重，偏好关闭时照旧入队但 outbox 发送阶段跳过；
评估 / 入队失败只记 warn，不影响订阅响应，也不会把通知发给其它用户。

**后台周期扫描**：`scheduler::spawn_leak_alert_scan` 每 **15 分钟**
（`LEAK_ALERT_SCAN_INTERVAL`，启动后立即一轮）扫描候选用户——**已绑定
Telegram 且显式开启 `leak` 偏好**（`user_notification_prefs` 中 `leak=1`；
默认关闭的偏好/未绑定用户直接跳过，不读其拉取记录）。每个候选用户仍只看
最近 24 小时、每用户最多 200 行（`list_since` 的既有上限），与订阅入口共用
`evaluate_and_enqueue_leak_alert` 和同一个每日 dedupe key，因此两边
谁先入队都只有一条通知，不会重复。为防过载：候选按 `user_id` keyset 分批
（每批 100 个），单轮最多 1000 个用户（`LEAK_ALERT_SCAN_MAX_USERS`），超出时
下一轮从游标继续；单个用户失败只 warn 并继续，轮次结束打日志（有入队为
info，否则 debug；达到上限 warn）。它是独立后台任务，不进入订阅拉取请求
路径，不改订阅响应；测试直接调用 `run_leak_alert_scan(state, now)`，不依赖
真实 sleep。

> English: this section adds a read-only, advisory heuristic on top of the fetch
> log. `GET /api/v1/me/security/subscription-alert` looks only at the session
> user's rows from the last 24 hours (no `limit`, no pagination). It flags
> `multiple_ips` when any sliding 10-minute window (boundary-inclusive: 600s
> apart still counts, 601s does not) contains at least 3 distinct non-NULL IPs,
> and `crawler_ua` for automation UAs, split by class: generic HTTP libraries
> (curl, wget, python-requests, okhttp, axios, go-http-client, java, winhttp,
> postman, ...) only count when the same 10-minute window also contains at least
> two distinct IPs, while real crawlers / headless browsers (search-engine bots,
> HeadlessChrome, Scrapy, Puppeteer, ...) count on their own. Both classes map
> to the single `crawler_ua` reason. `reasons` is ordered and deduplicated
> (`multiple_ips` first), `suspected` is true when `reasons` is non-empty, and
> `level` is `warning` if any reason is warning (currently both are) else
> `info`. `distinct_ips` is the maximum distinct IP count in any single 10-minute
> window, not the 24h total; `fetch_count` counts stored rows (already deduped
> per 60s window), not requests; `last_fetched_at` is the latest fetch in the
> lookback or `null`. An empty history returns all-zero counters, an empty
> `reasons`, `level: "info"` and `last_fetched_at: null`.
>
> **`datacenter_ip` is NOT implemented and currently unavailable**: the repository
> has no GeoIP/ASN data source, and hardcoding guesses from private ranges or
> known IDC blocks is explicitly avoided. `reasons` will never contain
> `datacenter_ip` until a real ASN database is integrated. Known limitations:
> only the latest 200 rows per user are retained, so a very chatty user may lose
> older rows before the 24h window expires; NAT/shared egress can hide multiple
> IPs, while VPN or mobile-network switching can produce a false positive;
> `crawler_ua` only reflects a self-declared UA and cannot prove a leak. Generic
> HTTP library UAs (`okhttp/`, `go-http-client`, `java/`, `axios/`, `curl/`, ...)
> require a second distinct IP in the same 10-minute window, so a single-IP curl
> no longer warns; the same NAT egress sharing one subscription can still
> trigger it. A real bot / headless UA still sets `level: warning` on its own and
> can always be spoofed. This endpoint never feeds authentication, rate limiting,
> bans, or the subscription response itself — it only advises. **Trigger:** the
> same heuristic is also evaluated right after the subscriber fetch route
> (`GET /api/v1/sub/{short_code}`) successfully writes a fetch record, so a
> leak warning no longer requires opening the portal first. Only users with a
> bound Telegram chat are scanned there (unbound users are a no-op); both paths
> share the same implementation and the per-day
> `leak:<user>:<YYYY-MM-DD>` dedupe key. Preference-off users are still
> enqueued and skipped at delivery (existing behaviour). Evaluation failures
> only log a warning and never affect the subscription response.
>
> **Periodic background scan:** `scheduler::spawn_leak_alert_scan` runs every
> **15 minutes** (`LEAK_ALERT_SCAN_INTERVAL`, first round immediately) over
> candidates that are both bound to Telegram and explicitly enabled the `leak`
> preference (`leak=1`; default-off or unbound users are skipped without reading
> their fetch rows). Each candidate is still evaluated over the last 24 hours
> with at most the latest 200 rows per user (`list_since`'s existing cap), using
> the shared `evaluate_and_enqueue_leak_alert` implementation and the same daily
> dedupe key, so fetch-triggered and periodic paths never notify twice. To bound
> load, candidates are paged by `user_id` keyset in batches of 100 with at most
> 1000 users per round (`LEAK_ALERT_SCAN_MAX_USERS`); overflow continues from
> the cursor next round. Per-user failures only warn and continue; the round
> logs its counts (info when something was enqueued, else debug; warn when the
> cap is hit). This is an independent background task and never enters the
> subscription fetch request path or changes its response. Tests call
> `run_leak_alert_scan(state, now)` directly without real sleeps.


## 12. 规则策略校验与未知策略兜底（第七轮）/ Rule-policy validation and unknown-policy fallback (round 7)

规则模板保存时逐条校验目标策略：内置策略（`PROXY` / `AUTO` / `DIRECT` /
`REJECT*` / `PASS` / `COMPATIBLE`）与**订阅模板里定义的组名**之外一律 400
`rule_template.unknown_policy`；语法不合法返回 400 `rule_template.rule_invalid`。
`MATCH,香港` 在没有任何订阅模板定义「香港」组时被拒绝。动态地区组不再算内置策略。
渲染侧未知策略不再静默回落 `FINAL,DIRECT`：有模板兜底组时映射到该组，否则
（无模板 / 旧硬编码分组）回落到真实存在的 `PROXY` 组；已知的 `DIRECT` / `REJECT*`
语义与地区组映射保持不变。最近一次 `apply_status` 为 `failed` / `partial` 时，
订阅只摘除 `apply_error` 点名的节点（与 `node.apply_failed` 共用
`apply::node_ids_named_by_apply_error` 的端口 / inbound tag / 节点名归因），
同服务器其它节点继续发布；错误文本无法归因到具体节点时整台服务器保守不发布
（不能证明哪个节点健康）。`NULL` / `ok` 的服务器不受影响。失败 apply 由
60 秒周期任务重新下发，冲突消失后 `apply_status` 回到 `ok`、订阅自动恢复。

English: rule templates validate target policies on save. Only built-in policies
(`PROXY` / `AUTO` / `DIRECT` / `REJECT*` / `PASS` / `COMPATIBLE`) and group names
defined by a subscription template are accepted; otherwise 400
`rule_template.unknown_policy` (invalid syntax: 400 `rule_template.rule_invalid`).
`MATCH,香港` is rejected unless a subscription template defines a "香港" group.
Dynamic region groups are no longer treated as built-ins. On the render side an
unknown policy no longer silently becomes `FINAL,DIRECT`: it maps to the
template's fallback group when present, otherwise to the real `PROXY` group
(no template / legacy hard-coded groups); known `DIRECT` / `REJECT*` semantics
and region-group mappings are unchanged. When the latest `apply_status` is
`failed` / `partial`, subscriptions remove only the nodes named by `apply_error`
(the same port / inbound-tag / node-name attribution as `node.apply_failed`,
reusing `apply::node_ids_named_by_apply_error`) and keep the server's other
nodes. An error that cannot be attributed to a specific node conservatively
withholds the whole server (there is no proof which node is healthy). `NULL` /
`ok` servers are unaffected. Failed applies are re-sent by a 60-second periodic
task, so once the conflict is gone `apply_status` returns to `ok` and the
subscription recovers automatically.
