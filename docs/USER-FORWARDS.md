# 用户自助转发 / User self-service port forwarding

> 第一期（0044）只做配额与白名单；第二期（0045）把 `count_traffic` 接上：
> 开启计费的转发，其流量会从 Agent 心跳采样后计入创建者的套餐用量。
> Phase 1 (0044) added quotas and the server whitelist; phase 2 (0045) wires up
> `count_traffic`: traffic on billing-enabled rules is sampled from Agent
> heartbeats and added to the owner's package usage.

## 规则 / Rules

- 条数 = 生效中套餐的 `forward_limit` **最大值**（多套餐不累加；无套餐 / 全部为 0 = 0）。
- 保存套餐时：`forward_limit > 0` 必须同时给出至少一台授权服务器，否则 400
  `package.forward_servers_required`。历史数据（升级前已有的空白名单）不强制迁移，
  但下一次修改转发字段时会被要求补齐；`/me/summary` 会带上原因码。
- 目标服务器必须出现在「生效中且 `forward_limit > 0`」的套餐
  `package_forward_servers` 并集里，否则 403 `me.forward_server_not_allowed`。
- 监听端口由服务器端口策略自动分配（区间 ∪ 额外端口；未限制时用 20000-29999 池）；
  请求里的 `listen_port` 会被忽略，用户不能指定端口。
- 协议缺省 `tcp`，允许 `tcp` / `both`；`udp` 仍要求目标服务器 Agent 协议版本 ≥ 16。
- 目标地址做 SSRF 防护：成员自助接口对直填 IP 拒绝 loopback（127/8、::1、
  ::ffff:127/8）、unspecified（0.0.0.0、::）、link-local（169.254/16、含云元数据
  169.254.169.254）与 multicast；RFC1918 / ULA 字面量仍允许（既有内网转发）。
  主机名必须当前解析成功（3 秒超时）：失败/超时 400
  `forward.target_host_unresolvable`，不再放行；任一解析结果命中禁止范围或
  私有/共享网段（RFC1918、fc00::/7、100.64/10）400 `forward.target_host_forbidden`。
  管理员管理端接口不受影响。
- **自连校验（与管理员转发同一份地址推断）**：目标命中服务器
  `address` / `internal_address` / 上报网卡 IP / `address` 域名解析 IP / 回环 /
  IPv4-mapped 写法，且与**自动分配后**的监听端口相同 → 400 `forward.self_loop`
  （`params.port`）。成员创建、成员重新启用旧规则，以及管理员真正修改目标 /
  端口时会检查；停用不校验自连（历史自连行可以停用）。同机不同端口、其它主机
  同端口仍是合法目标。回环字面量仍会先被上面更严格的 SSRF 规则以
  `forward.target_host_forbidden` 拒绝。
- 用户只能看 / 停用 / 删除自己的转发；管理员用原有
  `/api/v1/servers/{id}/forwards` 接口管理全部规则。
- **计费开关**：成员自助创建转发时 `count_traffic` 只能省略或显式开启，传
  `false` 返回 400 `me.forward_count_traffic_required`；更新时也不能把计费关闭，
  0.20.3 期间遗留的成员启用转发若 `count_traffic = 0`，启动时由
  `startup::restore_legacy_member_billing` 走正常开计费路径（重置基线）重新开启，
  并逐条写 `forward.restore_legacy_billing` 系统审计；管理员/无属主/停用规则不动。
  只可以打开历史遗留的不计费规则。管理员通过管理端接口可以自由切换。迁移
  `0091` 会把非管理员拥有的历史成员转发补开计费并写待对齐基线（管理员创建/
  拥有的规则保持原值，见下）。
- 越权访问别人的规则返回 404 `me.forward_not_found`（不返回 403，避免枚举 id）。
- 用户端只显示当前会话本人可用的资源地址：转发列表的 `entry_address`，以及
  `/me/summary.nodes[]` 的 `address` / `port`（与订阅生成同一口径）。不会出现
  其它服务器、未授权节点或节点配置；空地址 / 非法端口显示 `—`。

- The quota is the **maximum** `forward_limit` among active packages (no stacking;
  no package = 0).
- Saving a package rejects `forward_limit > 0` with an empty server whitelist (400
  `package.forward_servers_required`). Legacy rows are not migrated automatically;
  the next PATCH that touches a forwarding field must supply a server, and
  `/me/summary` exposes a reason code in the meantime.
- The target server must be in the union of `package_forward_servers`
  of active packages with `forward_limit > 0`; otherwise 403.
- Listen ports are allocated by the server port policy (allowed range ∪ extra ports;
  the legacy 20000-29999 pool when unrestricted). Any client-supplied `listen_port`
  is ignored.
- `protocol` defaults to `tcp`; `tcp` / `both` are allowed, `udp` still requires the
  server agent to speak wire protocol ≥ 16.
- Targets are SSRF-guarded on member self-service endpoints: literal IPs are
  rejected for loopback (127/8, ::1, ::ffff:127/8), unspecified (0.0.0.0, ::),
  link-local (169.254/16, including metadata 169.254.169.254) and multicast;
  RFC1918 / ULA literals stay allowed for the existing intra-network forwarding
  use case. A hostname must resolve now (3-second timeout): failures/timeouts
  return 400 `forward.target_host_unresolvable` instead of being allowed; any
  resolved address inside the forbidden ranges or a private/shared range
  (RFC1918, fc00::/7, 100.64/10) returns 400 `forward.target_host_forbidden`.
  Administrator endpoints are unaffected.
- **Self-loop check (same address inference as admin forwards)**: a target that
  matches the server's `address` / `internal_address` / reported NIC IPs / resolved
  `address` hostname / loopback / IPv4-mapped spelling and equals the **allocated**
  listen port returns 400 `forward.self_loop` (`params.port`). Member create and
  administrator target/port changes check this; member enable/disable or billing
  toggles no longer re-check a legacy self-loop row (such a row can be disabled).
  The same host on a different port and a different host on the same port remain
  valid targets. Loopback literals are still rejected earlier by the stricter SSRF
  rule with `forward.target_host_forbidden`.
- Users can only list / toggle / delete their own rules. Administrators keep using
  `/api/v1/servers/{id}/forwards` for every rule.
- Touching someone else's rule returns 404 `me.forward_not_found` (not 403, to avoid
  id enumeration).
- User-facing responses only expose resources the session user may use: the forward
  list's `entry_address` and `address` / `port` in `/me/summary.nodes[]` (the same
  values as subscription generation). Other servers, unauthorized nodes and node
  configs are never returned; empty addresses / invalid ports render as `—`.
- **Billing toggle**: member create may omit `count_traffic` or pass `true`;
  `false` returns 400 `me.forward_count_traffic_required`, and member updates
  cannot turn billing off (they may turn a legacy off rule back on).
  Administrators can toggle it freely through the admin API. Migration `0091`
  backfills legacy member-owned forwards to billing on with a pending baseline;
  admin-created/admin-owned rules keep their stored value (see below).

## 历史数据回填 / Legacy backfill

迁移 `0091_backfill_member_forward_billing.sql` 一次性处理升级前遗留的成员转发：

- 只把 `owner_user_id` 指向**非管理员**账号的旧转发从 `count_traffic = 0`
  回填为 1；管理员创建（无属主）或管理员账号拥有的转发保持原值。语句幂等，
  重复执行不会再次改行。
- 回填同时把 `last_traffic_in/out` 写成待对齐哨兵 `-1`、`last_sampled_at`
  写迁移时刻：下一轮采样只把基线对齐到当前 Agent 计数器，**不补记历史流量**。
- **无属主旧 API Token 不回填**：创建者信息已经丢失，猜一个属主会造成越权；
  它们继续按 [API-TOKENS.md](API-TOKENS.md) 的兼容口径使用。
- 启动时的一次性清理扫描仍启用的成员转发/链目标：字面量 loopback /
  unspecified / link-local / multicast（含云元数据 `169.254.169.254`）直接命中；
  主机名只有在解析成功且命中禁止范围或私有/共享网段时才命中，解析失败/超时
  保留规则。命中的规则被**停用**（`enabled = 0`，不删行、不改端口与证书材料），
  管理员规则（含无属主）完全跳过；重复启动幂等。被停用的规则写系统审计
  `member_rule.disable_legacy_target`。任务在后台运行，失败只记日志，不阻止启动。

English: migration `0091_backfill_member_forward_billing.sql` is a one-time
backfill for legacy member forwards. Only forwards whose `owner_user_id` points to
a **non-admin** account are switched from `count_traffic = 0` to 1; admin-created
(ownerless) and admin-owned rules keep their stored value. The statement is
idempotent. The same update writes the pending sentinel `-1` into
`last_traffic_in/out` and the migration time into `last_sampled_at`, so the next
sample only aligns the baseline to current Agent counters and never bills
historical traffic. **Ownerless legacy API tokens are not backfilled** — their
creator is unknown, so guessing an owner would grant access incorrectly; they
keep following the compatibility rules in [API-TOKENS.md](API-TOKENS.md). A
one-time startup cleanup scans still-enabled member forward/chain targets:
literal loopback / unspecified / link-local / multicast (including metadata
`169.254.169.254`) match directly; hostnames match only when resolution succeeds
and lands in a forbidden or private/shared range (resolution failures leave the
rule alone). Matching rules are **disabled** (`enabled = 0`; rows, ports and
certificate material stay), admin rules (including ownerless ones) are skipped,
the task is idempotent across restarts, and each disabled rule records the system
audit action `member_rule.disable_legacy_target`. The task runs in the background
and only logs failures; it never blocks startup.

## 目标 DNS 复查 / Target DNS re-check

写入时只保证「此刻解析安全」；域名之后仍可能被改成内网地址，所以期望态在
每次真正下发前会再查一遍成员规则的目标：

- 只看**成员**规则（owner 为空 = 管理员创建，或 owner 角色是 admin，完全跳过）；
- 命中 loopback / link-local / 元数据 / multicast → 本次渲染剔除该转发/链，
  warning 写明原因；数据库行与端口分配都保留，链的证书材料也不会被签掉；
- 解析失败 / 超时 → **fail-closed**：本次同样剔除该成员规则（规则仍留在
  数据库里，写进 `suppressed_rules` 并在 warning 说明原因）。绝不能带着
  `resolved_ip=None` 下发成员规则让 Agent 本地重新解析——那会绕开主控的
  DNS pin 与私网复查；IP 字面量由 `TargetGuard` 直接返回、不查 DNS，不受
  影响。解析恢复后下一轮 5 分钟对账自动重新下发，无需重建规则；
- 剔除会写进 `desired_snapshots.suppressed_rules`；现有 5 分钟双向对账发现
  当前剔除集合与快照不同就标记服务器重发，因此**恢复检测粒度是 5 分钟 +
  30 秒去抖**，不新增定时器；
- 解析结果缓存 5 分钟（按主机名，大小写不敏感；失败也缓存，避免每次 apply
  等 3 秒超时），同一份期望态里多个规则指向同一主机名只解析一次；写入路径
  用 `fresh` 查询绕过缓存，但结果会回填缓存。心跳**不解析**目标。
- **协议 36（DNS pin）**：期望态最终定型前，主控对所有 `DesiredForward` 的目标
  （单目标 `target_host` 与多目标 `targets[]` 的 `host`）解析 DNS。地址选择稳定
  确定：优先 IPv4，没有 IPv4 时取 IPv6；同族按 IP 字节序取最小，**不依赖
  resolver 返回顺序**。上次真正发布到 `desired_snapshots.pins`（迁移 `0104`，
  host → IP）的 old pin 若仍在本次解析集合中，优先保留它；只有 old pin 不在
  新集合里才选稳定新 IP。`TargetGuard` 的 forbidden / 私网过滤不变，不会固定
  集合外或未通过校验的地址。IP 字面量由 `TargetGuard` 直接返回并 canonical
  写入。单目标写 `DesiredForward.resolved_ip`；`targets` 非空时
  每个 `ForwardTarget.resolved_ip` 各写自己的地址，`DesiredForward.resolved_ip`
  留 `None`。解析失败/空结果留 `None`，由 Agent 回退原 `host` 自行解析，主控
  绝不编造地址。**成员目标**在更早的复查里已 fail-closed：解析失败、命中
  forbidden 或私网/共享网段都会整条剔除（字面量 RFC1918 保留），因此成员转发
  不会以 `resolved_ip=None` 下发；留下 `None` 的只有管理员规则、服务器间跳点
  与隧道地址（不受成员目标限域，保留既有回退语义）。管理员规则不受限，但同样
  尽量固定解析结果。
- pin 字段是纯增量：旧 Agent 的 serde 忽略未知键、继续自行解析；新 Agent 见到
  `Some(ip)` 直接连这个 IP 字面量、不再本地解析，见到 `None` 回退 `host`。主控
  **不做版本门禁**，对所有 Agent 版本都填（旧 Agent 忽略无害）；
  `TARGET_PIN_PROTOCOL_VERSION = 36` 只标记能力。期望态指纹现在覆盖 xray +
  forwards（含 `resolved_ip`）；现有 5 分钟对账会重渲染所有有启用转发/链的
  服务器（包括管理员独占的转发机器），但**只有实际选中的 pin 变化**才改变
  指纹并标记脏 → 既有 30 秒去抖 worker apply，不新增定时器。同一地址集合
  只是 resolver 换了顺序、或集合扩大但 old pin 仍可保留时，指纹不变，不再
  每轮对账标脏 / 重发；pin 真的变化时 xray 内容逐字节未变，Agent 的
  `apply_state` 按 xray 内容指纹跳过 xray 重启，只收敛 forwards，其它未变化
  的转发项保持原配置。
- **协议 37（隧道 DNS pin）**：补齐协议 36 的 tunnel 缺口。
  `TunnelSpec.resolved_ip`（Dialer 的 `remote` 目标）与
  `TunnelDownstream.resolved_ip`（中间跳 `downstream.remote` 目标）由主控在
  最终 pin 阶段写入，口径与转发目标相同（`TargetGuard.resolve` 5 分钟缓存、
  优先 IPv4 否则 IPv6、同族按字节序稳定选择、old pin 仍在解析集合时保留、
  IP 字面量 canonical、空/失败留 `None`，不编造）；
  `remote` 字符串、`allowed_targets` 白名单与 TLS SNI 都不变。字段纯增量：
  `#[serde(default, skip_serializing_if = "Option::is_none")]`，旧 Agent 忽略
  未知键并继续按 `remote` 自行解析；`TUNNEL_PIN_PROTOCOL_VERSION = 37` 只标记
  能力，不设版本门禁；期望态指纹已含 forwards，解析变化触发既有 5 分钟对账
  重新下发。**Agent 已接入**：`build_dialer` 拨入口 `TunnelSpec.remote` 时
  优先 `TunnelSpec.resolved_ip`，`build_downstream` 拨中间跳
  `downstream.remote` 时优先 `TunnelDownstream.resolved_ip`；严格
  `parse::<IpAddr>()` 通过才用，`Some` 直连且不查本地 DNS，`None`/空/非法回退
  原 host 本地解析（协议 36 匹配的 `DesiredForward.resolved_ip` 仍是既有
  回退）。`remote` 字符串、白名单、日志/状态与 TLS SNI 保持原域名；QUIC/UDP
  目标 pin 不受影响。

**剩余 TOCTOU**：主控解析到 Agent 建连之间 DNS 仍可能改变，但新 Agent 使用
`resolved_ip` 后不再自行解析；成员目标解析失败会暂不下发（fail-closed），只有
管理员 / 服务器间跳点 / 隧道地址解析失败时仍会回退 host 本地解析。
协议 36 时 `TunnelSpec.remote` / `allowed_targets` 没有专用 pin 字段（协议 37
起见上，Agent 专用 pin 优先）；Agent 会把 `DesiredForward.resolved_ip` 按
`target_host:target_port` 用于
Dialer 下一跳拨号（含中间跳 downstream）与出口 Listener 的首帧目标连接（含
QUIC UDP 出口），`TunnelSpec.remote` / `allowed_targets` 本身仍保持原域名、
白名单仍按原域名匹配，TLS SNI 仍用原域名。

English: a write only proves the target is safe **at that moment**; a hostname can
later be repointed at an internal address, so desired state re-checks every member
rule target before dispatch. Only member rules are screened (no owner =
administrator-created, or an admin owner, is skipped entirely). Loopback /
link-local / metadata / multicast hits are skipped for this render with a warning;
the database row, port allocation and chain certificate material stay. Resolution
failures/timeouts also **fail closed**: the member rule is skipped for this
render (the row stays in the database, is recorded in `suppressed_rules` and the
warning states the reason). A member rule must never be dispatched with
`resolved_ip=None` and let the Agent re-resolve it locally — that would bypass
the master's DNS pin and private-range checks. IP literals are returned directly
by `TargetGuard` without DNS and are unaffected. Once resolution recovers the
next 5-minute reconcile automatically dispatches the rule again; no re-creation
is needed. Skips are recorded in
`desired_snapshots.suppressed_rules`, and the existing 5-minute reconcile re-applies
when the set changes, so recovery latency is 5 minutes + the 30-second debounce,
with no new timer. Results are cached for 5 minutes by host (case-insensitive;
failures are cached too, so an apply never waits 3 seconds repeatedly), and
multiple rules for the same hostname resolve once per render. The write path uses a
`fresh` lookup that bypasses the cache but writes the result back. Heartbeats never
resolve targets. **Protocol 36 (DNS pin)**: before the desired state is finalised the
master resolves every `DesiredForward` target (single `target_host` and each
`targets[].host`) and selects a deterministic address — IPv4 first, otherwise IPv6;
within a family the byte-wise smallest address wins, **independent of the resolver
answer order**. The old pin last published to `desired_snapshots.pins` (migration
`0104`, host → IP) is kept when it is still present in the resolved set; only when
it disappears is a new stable IP selected. `TargetGuard`'s forbidden / private
screening is unchanged, and an address outside the resolved set or failing the
checks is never pinned. IP literals are returned directly by `TargetGuard` and
written in canonical form.
Single-target rules write `DesiredForward.resolved_ip`; when `targets` is non-empty
each `ForwardTarget.resolved_ip` carries its own address and the single-target field
stays `None`. Resolution failures/empty answers leave `None`, so the Agent falls back
to resolving `host` itself — the master never invents an address. **Member targets**
already fail closed in the earlier check: resolution failure or a forbidden /
private shared range suppresses the whole rule (RFC1918 literals stay allowed), so
a member forward is never dispatched with `resolved_ip=None`; only administrator
rules, inter-server hops and tunnel addresses (outside the member-target boundary)
keep the old fallback. Administrators are unrestricted but their targets are pinned
too. The pin fields are purely additive: old Agents ignore the
unknown keys and keep resolving themselves; new Agents connect directly to
`Some(ip)` without local DNS and fall back to `host` on `None`. The master does
**not** gate on the Agent version and fills the fields for every Agent (old ones ignore
them harmlessly); `TARGET_PIN_PROTOCOL_VERSION = 36` only marks the capability. The
desired-state fingerprint now covers xray + forwards (including `resolved_ip`); the
existing 5-minute reconcile re-renders every server with enabled forwards/chains
(including admin-only forward machines), but **only an actual selected-pin change**
changes the fingerprint and marks the server dirty for the existing 30-second
debounce worker, with no new timer. A mere resolver answer reorder, or a set
expansion in which the old pin is still retained, leaves the fingerprint unchanged,
so reconcile no longer marks / re-sends every round. When the pin really changes,
the xray content is byte-for-byte unchanged, so the Agent's `apply_state` skips the
xray restart based on its xray-content fingerprint and only converges forwards;
unrelated forward entries keep their existing configuration.
**Protocol 37 (tunnel DNS pin)** closes the protocol 36 tunnel gap:
`TunnelSpec.resolved_ip` (the Dialer's `remote` target) and
`TunnelDownstream.resolved_ip` (the middle hop's `downstream.remote` target) are
written by the master in the final pin stage with the same rules as forward
targets (`TargetGuard.resolve` 5-minute cache, IPv4 preferred otherwise IPv6,
stable byte-order selection within a family, old pin kept while still resolved,
IP literals canonical, empty/failed lookups stay `None` — never fabricated). The
`remote` string, `allowed_targets` whitelist and TLS SNI do not change. Both are
purely additive (`#[serde(default, skip_serializing_if = "Option::is_none")]`):
old Agents ignore the unknown keys and keep resolving `remote`;
`TUNNEL_PIN_PROTOCOL_VERSION = 37` only marks the capability and there is no
dispatch version gate. The fingerprint already covers forwards, so resolution
changes are picked up by the existing 5-minute reconcile. **Agent wiring
(implemented)**: `build_dialer` prefers `TunnelSpec.resolved_ip` when dialling
the entry `TunnelSpec.remote`, and `build_downstream` prefers
`TunnelDownstream.resolved_ip` for the middle-hop `downstream.remote`. A pin is
used only after a strict `parse::<IpAddr>()`; `Some` connects directly without
local DNS and `None`/empty/invalid values fall back to resolving the original
host (the matching protocol 36 `DesiredForward.resolved_ip` pin remains an
existing fallback). `remote` strings, whitelists, logs/status and TLS SNI keep
the original domain; QUIC/UDP target pinning is unaffected.
**Residual TOCTOU**: DNS can still change between the master's resolution and the
Agent's connection, but a new Agent uses `resolved_ip` and no longer resolves itself;
member targets whose resolution fails are not dispatched (fail closed), and only
administrator / inter-server-hop / tunnel addresses still fall back to local
resolution when their lookup fails. Tunnel
`TunnelSpec.remote` / `allowed_targets` had no dedicated pin fields in protocol 36
(protocol 37 adds them above and the Agent prefers them); the Agent also interprets
`DesiredForward.resolved_ip` against `target_host:target_port` for
the Dialer's next-hop dial (including a middle-hop downstream) and the exit
Listener's first-frame target connection (including the QUIC UDP exit). The
`TunnelSpec.remote` / `allowed_targets` strings stay as the original domain, whitelist
matching still uses the original domain, and TLS SNI still uses the original domain.

## 资格与期望态 / Eligibility and desired state

成员（非管理员）拥有的启用中转发/链，只有 owner **当前仍有资格**时才会进入
Agent 的期望态：

- 账号 `status = 'active'`；
- 至少一张套餐实例可用（原始状态 active、未过期、未用尽）；
- 账户总额度未超出（与订阅/apply 注入用户同一口径）。

不满足时规则**不会删除**，只是本次渲染临时剔除并写一条 warning；续费、加额度、
账号恢复后的下一次 apply 会按同一套渲染自动把它加回。管理员创建（`owner_user_id`
为空）或管理员账号（`role = 'admin'`）拥有的规则永远不受该过滤影响，一个人
失效也不会影响其它 owner 的规则。

过滤是逐规则的 `continue`：单条规则被剔除不会让整份配置失败。资格查询失败时
按「全部成员规则无资格」保守处理（管理员规则照常装配），绝不因为查不到资格就
放行成员规则。

English: enabled forwards/chains owned by members (non-admins) enter the Agent's
desired state only while the owner is still eligible — account `active`, at least
one usable package instance (active, not expired, not exhausted), and the account
total quota not exceeded. Ineligible rules are **not deleted**; they are skipped
for this render with a warning and automatically come back on the next apply after
renewal / quota reset / account recovery. Rules with no owner (created by an
administrator) or owned by an `admin` account are never filtered, and one
ineligible owner never affects another owner's rules. Filtering is per rule: a
skipped rule never fails the whole config. If the eligibility query itself fails,
the render conservatively treats every member rule as ineligible (admin rules are
still emitted).

## 规则被剔除 / 重建时的连接 / Connections when a rule is removed or rebuilt

- **native 引擎**：Agent 为每条规则登记已 accept 的 TCP 连接 task。规则从期望态
  消失（成员资格失效被临时剔除、停用、删除）或规则/目标变化触发重建时，Agent
  中止这些 task 并关闭两端 TCP 流，客户端读到 EOF 或连接重置——不再只是关掉监听、
  让已建立的连接继续转发到旧目标。同一份期望态重复下发、未变化的规则，以及只切换
  UDP 位的就地调整都不会重建监听，已建立连接保持。连接自然结束后登记表自动移除；
  UDP 没有连接状态，健康探测与其它规则的连接不受影响。
- **realm 引擎**：规则删除/变化会让 Agent 停掉并（按需）重启 realm 子进程；进程
  退出会断开它当前持有的全部转发连接，不存在单独保留旧连接的路径。
- **nftables 引擎**：数据面在内核 DNAT，Agent 重建 `inet pierwave` 表。表重建
  成功后，对**之前确实成功生效、本次被删除或修改**的旧规则，按旧 `listen_port`
  与旧协议、旧的实际监听地址，执行
  `conntrack -D -f ipv4|ipv6 -p tcp|udp --dport <旧端口> --orig-dst <监听地址>`，
  立即切断入站方向的旧映射；之后的新连接按新表匹配。地址族由监听地址决定，
  **不再使用 `--sport`**，因此不会误删本机源端口等于旧端口的出站连接（例如
  出站 HTTPS、Docker/WireGuard NAT、Agent→主控 wss）。实际监听地址取规则自己的
  `listen_host`，为空时回退全局 `forward_bind`；监听地址是通配 `0.0.0.0` / `::`
  时枚举本机网卡地址（IPv4 通配只用 v4、IPv6 通配只用 v6，去重）并为每个本机
  地址各执行一条 `--orig-dst <本机地址>` 的清理命令；本机地址枚举失败 / 空地址
  或无法解析成 IP 的主机名时跳过清理并记 warn，绝不退化成只按端口清理，旧连接
  保留到自然关闭或条目过期。多地址逐个清理的边界：地址枚举遗漏、枚举后本机地址
  变化、枚举与 conntrack 执行之间的竞态，都可能留下旧连接或误清刚建立的新连接。
  规则未变化的端口、协议与目标（含多目标任一项、域名解析后的地址、权重）不会
  清理；新增规则和重复下发同一份期望态也不调用 conntrack。清理依赖 PATH 中的
  `conntrack` 工具（配置项 `conntrack_bin` 可覆盖）；未安装、无权限、失败或超时
  只记 warn，不影响规则进入 listening，但此时旧连接仍会保留到自然关闭或
  conntrack 条目过期——这是明确的剩余边界。清理按**监听地址 + 旧端口**过滤，
  不碰其它规则/其它端口；它依赖主控的端口唯一校验，同一监听地址/端口上与旧规则
  无关的连接也可能被一并删除。正常退出时退出清理句柄也会按当前生效规则清理；
  异常崩溃不保证清理。

English: for the **native** engine the Agent registers every accepted TCP
connection task per rule. When a rule disappears from the desired state (temporarily
filtered out because member eligibility lapsed, disabled, deleted) or a rule/target
change rebuilds the listener, the Agent aborts those tasks and closes both TCP
streams, so clients see EOF or a reset instead of continuing to be forwarded to the
old target. Re-applying an unchanged rule, and in-place UDP-only toggles, do not
rebuild the listener and keep established connections. Finished connections remove
themselves from the registry; UDP is connectionless, and health probes and other
rules' connections are unaffected.

For the **realm** engine, removing/changing a rule stops and (when needed) restarts
the realm subprocess; exiting the process disconnects all connections it held, so
there is no path that keeps them alive.

For the **nftables** engine the data plane is kernel DNAT and the Agent rebuilds the
`inet pierwave` table. After a successful table rebuild, every old rule that was
previously **actually active** and is now removed or changed triggers cleanup for
its old `listen_port`, old protocols and old effective listen address via
`conntrack -D -f ipv4|ipv6 -p tcp|udp --dport <old port> --orig-dst <listen ip>`,
cutting the old inbound mapping immediately; later new connections match the new
table. The address family follows the listen address, and **no `--sport`** is used,
so local outbound connections whose source port equals the old port are not deleted
(for example outbound HTTPS, Docker/WireGuard NAT, or the Agent→master wss
connection). The effective address uses the rule's own `listen_host`, falling back
to global `forward_bind`; a wildcard `0.0.0.0` / `::` enumerates the host's local
addresses (IPv4 wildcards only v4, IPv6 wildcards only v6, deduplicated) and runs
one `--orig-dst <local address>` cleanup command per local address. A failed local
address enumeration / empty address set, or a non-IP hostname, skips cleanup with
a warning and never falls back to port-only cleanup, leaving old connections until
they close or their entry expires. Multi-address boundaries: an address missed by
enumeration, a local-address change after enumeration, or the race between
enumeration and executing conntrack can leave old flows or delete a newly
established connection.
Unchanged rules (port, protocol, targets including
any multi-target member, resolved address or weight) are left alone, and neither new
rules nor repeated applies of the same desired state invoke conntrack. Cleanup
depends on the `conntrack` tool in PATH (override with `conntrack_bin`). Missing,
unprivileged, failing or timed-out commands only warn and never change the rule's
listening status; in that case old connections remain until they close or their
conntrack entry expires — an explicit remaining boundary. Cleanup filters by
**listen address + old port**, never by other rules or other ports; it relies on the
master's port-uniqueness guarantee, and unrelated connections to the same listen
address/port may be deleted too.
The normal-exit cleanup handle also cleans conntrack for currently active rules; an
abnormal crash cannot be guaranteed to clean anything.

### Agent 侧收敛与失败重试 / Agent-side convergence and retries

- **nftables 解析失败按规则隔离。** `apply_resolved` 逐条解析目标；失败规则只
  上报自己的 `listening=false` + 原因，不进入成功快照，其余规则仍照常写入
  `inet pierwave`。nftables 的整表 `delete table` + 重建是原子事务，无法只替换
  一条规则同时保留其它规则的 counter；因此成功规则集合的语义快照与上次写入内核
  的快照一致时不再下发整表，只刷新状态与 counter（一条坏规则持续失败也不会让
  健康规则每次心跳重建、计数归零）。坏规则恢复或成功规则语义变化时才原子重建
  一次并补齐它；`needs_retry` 让心跳继续重新解析失败规则，恢复后自动重试。
- **native 绑定失败按规则退避重试。** 心跳 `ForwardEngines::reconcile` 现在会
  调用 native 的 `reconcile`：只为退避到期的失败规则重试绑定（5s → 10s → … 封顶
  5min），不重建其它已监听的规则；首次失败 warn，后续重试仅 debug，端口释放后
  到期的下一轮心跳自动恢复。只差 UDP 位的失败走同一套退避并在现有 TCP 监听上
  只补 UDP；期望态变化（同 id 的配置变化）会清除旧退避立即尝试。各引擎对账互相
  独立，一个引擎的失败不会阻塞其它引擎。

English: **per-rule nftables resolver isolation.** `apply_resolved` resolves targets
per rule; a failing rule reports its own `listening=false` + reason and never enters
the successful snapshot, while healthy rules still apply to `inet pierwave`. A whole
`delete table` + rebuild is one atomic nftables transaction and has no stable way to
replace one rule while keeping other rules' counters, so when the semantic snapshot of
successful rules matches the last kernel snapshot the table is not re-sent at all —
only status and counters are refreshed. A persistently broken rule therefore no
longer resets healthy rules' counters every heartbeat. When the broken rule recovers
or a healthy rule's semantics change, the whole table is atomically rebuilt once;
`needs_retry` keeps resolving failed rules on subsequent heartbeats and retries their
recovery automatically. **Per-rule native bind retry with backoff.** The heartbeat
`ForwardEngines::reconcile` now calls the native `reconcile`, which retries binding
only failed rules whose backoff is due (5s → 10s → … capped at 5min) without
rebuilding other listening rules. The first failure logs a warning and later attempts
only debug; once the port is released the next due heartbeat recovers it. UDP-only
failures use the same backoff and only add the UDP socket on top of the existing TCP
listener; a desired-state change for the same id clears the old backoff and retries
immediately. Engine reconciles are independent, so one engine's failure never blocks
another.

### 触发与收敛 / Trigger and convergence

- 流量上报跨过额度边界：`mark_removal_candidates` 立即标记相关服务器（30s 去抖）。
- 续费 / 绑卡 / 解绑 / 改额度 / 改到期 / 停用账号或套餐：会员资格写路径
  调用 `desired::write_apply_all_servers` **立即下发**（失败保留队列重试与
  dirty 标记），不再等 30s 去抖。
- **到期没有事件源**：现有 5 分钟双向对账（`reconcile_once`）同时比较当前剔除
  集合与 `desired_snapshots.suppressed_rules`（迁移 0087），变化即标记服务器。
  检测延迟 ≤ 5 分钟 + 30s 去抖；没有新增定时器，代价是每 5 分钟多两条批量
  查询（成员规则归属 + owner 资格），不按规则/服务器 N+1。
- 触发目标包含**只有成员转发、没有节点**的服务器（`repo::servers::list_ids_with_desired_config`）。
- 快照里只记录被剔除的规则键，不下发、不落库规则正文；`suppressed_rules`
  与 `granted_users` 一起记录上一次真正下发的内容；期望态指纹现已覆盖
  xray + forwards（含 DNS pin 的 `resolved_ip`），只影响 forwards 的变化也会
  换指纹并触发重新 apply。
- `PIERWAVE_ENFORCE=0` 时以上触发/对账全部关闭；过滤本身仍在渲染时生效，
  下一次手动 apply 或 Agent 重连补发会收敛。

English: traffic crossing a quota boundary marks the relevant servers immediately
(30s debounce); renewal, binding, unbinding, quota/expiry edits and
account/package disabling call `desired::write_apply_all_servers` immediately
(failures keep queue retry + dirty flag) instead of waiting for the 30s debounce.
Expiry has no event source, so the existing 5-minute
bidirectional reconcile also compares the current suppressed-rule set with
`desired_snapshots.suppressed_rules` (migration 0087) and marks changed servers —
detection latency ≤ 5 minutes + the 30s debounce, with no new timer and only two
extra batched queries per round (member-rule placements + owner eligibility, no
per-rule/server N+1). The target set includes servers that only host member
forwards and have no nodes. The snapshot stores only suppressed rule keys; it is
compared together with `granted_users`; the desired-state fingerprint now covers
xray + forwards (including the DNS-pinned `resolved_ip`), so forward-only changes
change the fingerprint and re-apply too. With `PIERWAVE_ENFORCE=0` these triggers/reconcile are off,
but render-time filtering still applies and converges on the next manual apply or
Agent reconnect.

## 服务器下拉 / Server picker

`GET /api/v1/me/summary` 顶层返回：
`forward_limit`（条数上限）、`forward_servers`（与创建接口同一份额度快照：多套餐
白名单并集、去重、按名称排序），以及 `forward_servers_reason`。
`forward_servers[]` 每项是 `{ id, name, online }`：`online` 仅在
`servers.status = 'online'` 时为 `true`；`offline`、从未连过、历史脏值一律
`false`，不把未知状态猜成在线。

`forward_servers_reason` 的取值：

| `forward_servers_reason` | 含义 |
|---|---|
| `null` | 有可选服务器。 |
| `package.forward_servers_empty` | 条数 > 0 但过滤后没有一台可用服务器（历史坏数据、或白名单里的服务器都已删除）——前端应提示管理员补授权，而不是只显示空下拉。 |
| `package.forward_limit_zero` | 没有生效套餐，或所有套餐的 `forward_limit = 0`。 |

`GET /api/v1/me/summary` exposes `forward_limit`, `forward_servers` (same allowance
snapshot as creation: union of active package whitelists, de-duplicated, sorted by
name) and `forward_servers_reason`. Each `forward_servers[]` item is
`{ id, name, online }`; `online` is `true` only when `servers.status = 'online'`.
`offline`, never-seen and legacy unknown statuses are `false` — unknown is never
reported as online.

The `forward_servers_reason` values are:

| `forward_servers_reason` | Meaning |
|---|---|
| `null` | At least one server is selectable. |
| `package.forward_servers_empty` | The quota is positive but the filtered list is empty (legacy data, or every whitelisted server was deleted). Show an explanation instead of an empty picker. |
| `package.forward_limit_zero` | No active package, or every active package has `forward_limit = 0`. |

```json
{
  "forward_limit": 2,
  "forward_servers": [
    { "id": "srv-b", "name": "香港-01", "online": true },
    { "id": "srv-a", "name": "日本-02", "online": false }
  ],
  "forward_servers_reason": null
}
```

## 接口 / Endpoints

### 列表 / List

`GET /api/v1/me/forwards`

```json
{
  "items": [
    {
      "id": "fwd-uuid",
      "server_id": "srv-b",
      "server_name": "香港-01",
      "server_address": "203.0.113.7",
      "entry_address": "203.0.113.7:20000",
      "name": "10.0.0.8:443",
      "listen_port": 20000,
      "target_host": "10.0.0.8",
      "target_port": 443,
      "enabled": true,
      "engine": "native",
      "protocol": "tcp",
      "udp": false,
      "count_traffic": true,
      "owner_user_id": "user-uuid",
      "created_at": 1730000000,
      "updated_at": 1730000000
    }
  ],
  "quota": { "limit": 2, "used": 1 },
  "servers": [
    { "id": "srv-b", "name": "香港-01", "online": true }
  ],
  "available_servers": [
    { "id": "srv-b", "name": "香港-01", "online": true }
  ]
}
```

`entry_address` 已经拼好「服务器地址 + 分配端口」，前端直接展示即可。
`servers` / `available_servers` 是允许创建转发的服务器（与
`/me/summary.forward_servers` 同一份额度快照，`servers` 是兼容别名，
两者形状一致），每项同样带 `online`。没有配额时两个数组为空。

`entry_address` is already `server address + allocated port`; render it as-is.
`servers` / `available_servers` are the servers the user may create forwards on
(the same allowance snapshot as `/me/summary.forward_servers`; `servers` is a
compatibility alias and both arrays share the same shape). Every item carries `online`.
Both arrays are empty when the quota is zero.

### 创建 / Create

`POST /api/v1/me/forwards`

```json
{ "server_id": "srv-b", "target_host": "10.0.0.8", "target_port": 443, "protocol": "tcp", "count_traffic": true }
```

成功返回 `{ "forward": { ...同上... }, "quota": { "limit": 2, "used": 2 } }`。
`protocol` 可省略（= `tcp`）；`count_traffic` 可省略（默认 `true`）或显式传
`true`；传 `false` 返回 400 `me.forward_count_traffic_required`。
`listen_port` / `name` / `engine` 不接受。

Returns the same `forward` shape plus `quota`. `protocol` is optional (default `tcp`);
`count_traffic` may be omitted (default `true`) or set to `true`; `false` returns 400
`me.forward_count_traffic_required`. `listen_port` / `name` / `engine` are not accepted.

### 停用 / 启用 / Toggle

`PATCH /api/v1/me/forwards/{id}`

```json
{ "enabled": false, "count_traffic": true }
```

两个字段都可单独提交；不传 = 不改。`count_traffic` 只能用于打开历史遗留的
不计费规则，传 `false` 返回 400 `me.forward_count_traffic_required`；成员不能
自行关闭计费。只能改自己的规则，越权仍是 404 `me.forward_not_found`。管理员
通过管理端接口可以开启或关闭。管理员创建的规则没有 `owner_user_id`，即使置 1
也不计费。

Both fields can be patched independently; omitted = unchanged. A member may only
use `count_traffic = true` to turn a legacy off rule back on; `false` returns 400
`me.forward_count_traffic_required`. Members cannot turn billing off. Only your
own rules can be patched (404 otherwise). Administrators can toggle it through
the admin API. Administrator-created rules have no owner and never bill even
when set to 1.

### 删除 / Delete

`DELETE /api/v1/me/forwards/{id}` → `{ "ok": true }`

## 流量计量（第二期）/ Traffic metering (phase 2)

主控后台每 **60 秒**跑一轮采样（`scheduler::spawn_forward_traffic_sampler`），
只处理满足以下全部条件的规则：

`owner_user_id IS NOT NULL AND count_traffic = 1 AND enabled = 1`。

- 数据源是心跳缓存的 `forward_status.traffic_in/out`（Agent 侧的**累计字节**）；
  `traffic_in` = 客户端 → 目标（上行），`traffic_out` = 目标 → 客户端（下行）。
- Agent 的 native 转发（`tcp` / `udp` / `both`）都产生这份累计字节：UDP 按每个
  成功转发的数据报 payload 分别计入入 / 出方向（发送失败或丢弃的包不计），
  TCP 在数据真正写出时逐块累计，连接被客户端 RST / 超时半途打断也计入已转发
  字节；`both` 的 TCP 与 UDP 共用一组计数器，上报两协议之和，不重复计。
  无流量时为 0。
- `delta = current - last`；`current < last` 视为 Agent 重启 / 规则重建后的
  计数器归零，本轮 `delta = current`，不回退、不记负数，并更新基线。
- 计费口径与 Xray **完全一致且共用同一实现**：`metering::billing_terms` 取
  `(direction, node_ratio)`，`metering::weighted_bytes` 先按方向取数、再乘倍率
  （四舍五入），最后 `metering::waterfall` 累加。
- `delta` 按 UTC+8 自然日写 `forward_traffic_daily(day, forward_id, user_id,
  bytes, weighted)`（迁移 0048）：`bytes` 是**原始**上下行之和（对账用），
  `weighted` 是换算后的计费值（配额用）。升级前的历史行 `weighted` 默认 0、
  不追算。
- `weighted` 累加到创建者的 `users.used_bytes` 与当前生效套餐的
  `user_packages.used_bytes`（按 `created_at` 瀑布分配，与 Xray 流量一致）。
- 没有生效套餐时只记日表（两列都写），不累计到用户/套餐（没有可归属的额度）。
- 差值认领、日表 upsert、套餐累加在**同一个 `BEGIN IMMEDIATE` 事务**里完成；
  `UPDATE ... WHERE last_traffic_in = ? AND last_traffic_out = ?` 做条件更新，
  两轮采样并发也不会把同一份增量计两次。
- 单条规则采样失败只记 warn 并跳过，不影响其它规则、心跳、断流或每日重置。

`forward_traffic_daily` 与 `traffic_daily` **分账存储**：Xray 流量的既有口径
一行都不改；两张日表最终都汇总到 `user_packages.used_bytes`，因此配额判定
（`user_packages.used_bytes >= quota`）不需要改。

Every **60 seconds** the master samples rules that satisfy all of:
`owner_user_id IS NOT NULL AND count_traffic = 1 AND enabled = 1`.

- Source: `forward_status.traffic_in/out` from Agent heartbeats (**cumulative
  bytes**); `traffic_in` is client → target (uplink), `traffic_out` is
  target → client (downlink).
- Every native forward (`tcp` / `udp` / `both`) feeds these counters: UDP adds
  each successfully forwarded datagram's payload to the direction it was sent
  (failed or dropped packets are not counted), TCP adds bytes as they are
  actually written so a connection interrupted mid-stream by a client RST or a
  timeout still keeps the bytes already forwarded, and `both` shares one pair of
  counters across TCP and UDP and reports their sum without double counting.
  With no traffic the value is 0.
- `delta = current - last`. `current < last` means the counter reset (Agent
  restart or rule rebuild); the delta becomes `current` (never negative) and the
  baseline is updated.
- Billing terms are identical to Xray and share the same implementation:
  `metering::billing_terms` selects `(direction, node_ratio)`,
  `metering::weighted_bytes` selects bytes by direction and multiplies the ratio
  (rounding), then `metering::waterfall` allocates.
- The delta is upserted into the current UTC+8 day in
  `forward_traffic_daily(day, forward_id, user_id, bytes, weighted)` (migration
  0048): `bytes` is the raw uplink+downlink sum (reconciliation) and `weighted`
  is the billed value (quota). Historical rows default `weighted` to 0 and are
  not back-filled.
- `weighted` is added to the owner's `users.used_bytes` and the active
  `user_packages.used_bytes` (waterfall by `created_at`, same as Xray traffic).
- Without an active package both daily columns are written but nothing is
  accumulated for the user or package.
- Claiming the delta, the daily upsert and the package update share one
  `BEGIN IMMEDIATE` transaction; the conditional
  `UPDATE ... WHERE last_traffic_in = ? AND last_traffic_out = ?` makes concurrent
  sampling rounds safe.
- A failure on one rule is logged and skipped; heartbeats, enforcement and daily
  resets are unaffected.

`forward_traffic_daily` is stored separately from `traffic_daily`: the existing
Xray accounting is untouched, but both feed into `user_packages.used_bytes`, so
quota checks stay unchanged.
转发链（用户自己的链）的入口流量按同一口径计入链归属用户，另存
`chain_traffic_daily`：只记第 1 跳、按入口成员分别采样，不按跳数重复计费。
详见 [METERING.md](METERING.md) 第 8 节。

Chain entry traffic is metered to the chain owner with the same terms and lives
in `chain_traffic_daily`: only the first hop is sampled, per entry member, so a
multi-hop chain is never billed once per hop. See section 8 of
[METERING.md](METERING.md).

## 审计 / Audit

- `user_forward.create` / `user_forward.delete`
- `target` = 转发 id；detail 只含 `forward_id`、`server_id`、`server_name`、
  `listen_port`、`target_host`、`target_port`、`protocol`，不含用户名或邮箱。
- `target` = forward id; the detail only carries rule facts (no username or email).

## 错误码 / Error codes

见 `docs/ERRORS.md` 的「用户自助转发 / User self-service forwarding」一节：
`me.forward_quota_exceeded`、`me.forward_server_not_allowed`、`me.forward_not_found`，
以及套餐侧的 `package.forward_limit_invalid` / `package.forward_servers_required` /
`package.forward_server_*`。
端口池耗尽复用 `chain.port_pool_exhausted` / `chain.port_allowed_exhausted`。

See the “User self-service forwarding” section in `docs/ERRORS.md` for
`me.forward_quota_exceeded`, `me.forward_server_not_allowed`,
`me.forward_not_found`, and the package-side
`package.forward_limit_invalid` / `package.forward_servers_required` /
`package.forward_server_*`. Port-pool exhaustion reuses
`chain.port_pool_exhausted` / `chain.port_allowed_exhausted`.
