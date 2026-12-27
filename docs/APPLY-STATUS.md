# 受管文件应用结果 / Managed file apply result

Agent 落受管文件（证书、私钥、配置）走两阶段提交：先写全部 `.new` 临时文件，
全部成功后再逐个 `rename` 提交。**提交阶段**失败时，失败点之前的文件已经
对线上生效——这是「部分成功」，不能当成整体失败。

Agent 的 `ApplyResult.error` 只能回传字符串，因此用稳定的文本契约表达：

```text
[agent.apply_files.partial] 受管文件部分生效（partial success），阶段: 提交 rename / commit；已生效 2/3: /etc/pierwave/xray/server.crt, /etc/pierwave/xray/server.key；其余文件未生效、临时文件已清理；失败原因: …
```

主控在落库前解析这段文本（`pierwave_domain::apply`），其它错误（`write_failed`、
`commit_failed`、网络错误、任意异常文案）**不解析、不改写**，原文照旧展示。

English: the Agent applies managed files with a two-phase commit. When the commit
phase fails after some files were already renamed into place, that is a *partial
success*, not a total failure. `ApplyResult.error` is only a string, so the Agent
uses the stable marker above. The master parses it into structured fields before
persisting; every other error is kept verbatim and displayed as-is.

## Xray 失败详情 / Xray failure details

`ApplyResult.error` 不改字段、不改协议：xray 校验 / 启动 / 健康检查失败时，
Agent 把 xray 的 stdout/stderr（去 ANSI，单条上限 2KB，保留开头与末尾）和最近
unit 日志（`xray_log_command`，默认 `journalctl -u xray -n 30 --no-pager -o cat`；
只取末 30 行、脱敏 UUID / 长十六进制 / Bearer / PEM 私钥、截断到 1KB）拼进这条
字符串，xray 失败时整条 error 上限 4KB。主控不解析这段文本（部分成功的
`[agent.apply_files.partial]` 标记除外），原样落库到 `apply_error` 并原样返回给
调用方；成功时 `error` 为 `null`。详见
[`AGENT-STATE.md`](AGENT-STATE.md) 的「失败详情」。

English: `ApplyResult.error` keeps its field and the protocol version. On an
xray validation / start / health-check failure the Agent puts the command's
ANSI-stripped stdout/stderr (capped at 2KB, head + tail kept) and the recent unit
log (`xray_log_command`, default `journalctl -u xray -n 30 --no-pager -o cat`;
last 30 lines, UUID / long-hex / Bearer / PEM redacted, capped at 1KB) into that
same string; on xray failures the total error is capped at 4KB. The master parses none of it
(except the `[agent.apply_files.partial]` marker) and stores/returns it verbatim;
a successful apply reports `error: null`. See "Failure details" in
[`AGENT-STATE.md`](AGENT-STATE.md).

## 落库 / Storage

迁移 `0060_server_apply_status.sql`（只追加）给 `servers` 加五列：

| 列 | 含义 |
|---|---|
| `apply_status` | `ok` / `partial` / `failed`；NULL = 从未上报 |
| `apply_error` | `ApplyResult.error` 原文；成功为 NULL |
| `apply_version` | Agent 上报的配置版本 |
| `apply_at` | 主控收到结果的时间（Unix 秒） |
| `apply_partial_json` | 仅 partial：`{"stage","effective","total"}`；否则 NULL |

每次收到 `ApplyResult` 整体覆盖上一条：这里展示的是「最近一次结果」，不是历史。
English: migration 0060 appends five columns to `servers`. Each report overwrites
the previous one; this is current state, not history.

## API 形状 / API shape

服务器对象（`GET /api/v1/servers`、创建/修改响应里的 `server`）新增：

```jsonc
{
  "apply_status": "partial",          // ok | partial | failed | null
  "apply_error": "…原文…",             // 非 partial 错误直接展示这段
  "apply_version": 7,
  "apply_at": 1760000000,
  "apply_partial": {                  // 仅 partial，否则 null
    "stage": "提交 rename / commit",
    "effective": ["/etc/pierwave/xray/server.crt", "/etc/pierwave/xray/server.key"],
    "effective_count": 2,             // 派生值，永远等于 effective.length
    "total": 3
  }
}
```

English: each server object exposes `apply_status`, `apply_error`,
`apply_version`, `apply_at` and `apply_partial` (`null` unless partial).

## 展示 / Display

服务器详情或配置版本旁边：

- `partial`：**部分应用（2/3 个文件已生效）**，可展开 `apply_partial.effective`
  查看具体路径；同时保留 `apply_error` 的失败原因。
- `failed`：直接显示 `apply_error` 原文，不加工。
- `ok` / NULL：不显示应用错误块。

English: for `partial`, show **Partially applied (2 of 3 files in effect)** with the
effective paths expandable; for `failed`, show `apply_error` verbatim; for `ok` or
NULL, show nothing.

## 测试 / Tests

- `pierwave-domain`：标记解析（正常、缺字段、路径为空）、非 partial 不误判、
  计数与路径一致性、落库字符串往返。
- `pierwave-master`：`ApplyResult` → 落库 → 列表 API 返回结构化字段；
  非 partial 错误原文返回且 `apply_partial` 为 `null`；成功清空上一条错误。
- `crates/agent`：xray 校验失败 stderr、健康检查失败的探测输出与最近日志详情
  进入 `ApplyResult.error`；2KB/4KB 截断、日志末 30 行与脱敏；成功无 error。

## 保存即下发与失败返回（第七轮）/ Save-triggers-apply and failure responses (round 7)

节点、自定义出站、路由规则的写入都立即标记服务器脏并进入合并队列
（`PIERWAVE_WRITE_APPLY_DEBOUNCE_MS`，默认 2500ms）：同一服务器的连续写入在一个窗口
内只渲染/下发一次；手动「应用配置」立即执行并消费窗口内待处理批次。写接口响应：
`{ ..., applied, apply_pending, config_version, warnings, apply_status }`，失败时
`params.apply_error` 带出原样 `ApplyResult.error`。Agent 回报 `failed` / `partial` 时
接口返回 502 `apply.failed`（不是只「保存成功」）；渲染失败返回真实错误码（如
`server.nic_address_unavailable`）；没有 Agent ACK（离线 / 超时）时返回 200 +
`applied=false, apply_pending=true`。失败批次最多自动重试 1 次并保留断流对账的脏标记。
所属服务器 `apply_status` 为 `failed` / `partial` 时，能被错误文本点名的节点在列表带
`node.apply_failed` 问题标记（第十轮起只标出错节点，见下文）。订阅只摘除被错误
点名的节点，同服务器其它节点继续发布；错误无法归因到任何节点时整台服务器保守
不发布（安全优先；不可能证明哪个节点健康）。`NULL` / `ok` 的节点保持可见。
失败 apply 的后台自愈只对确定性失败（端口占用 / `port_preflight`）生效，
首次立即重试后按 60s → 2m → 5m → 15m → 30m 退避，达到上限（6 次）停止；
健康检查 / xray 校验 / 网络等一般失败不自动重发；成功或新配置版本会重置
退避（见第十六轮）。

English: node, custom outbound and routing-rule writes mark the server dirty and enter
a coalescing queue (`PIERWAVE_WRITE_APPLY_DEBOUNCE_MS`, default 2500ms): writes to
one server inside a window render/dispatch once; manual "Apply config" executes
immediately and consumes any pending batch. Write responses include
`{ ..., applied, apply_pending, config_version, warnings, apply_status }` and on
failure `params.apply_error` carries the raw `ApplyResult.error`. When the Agent
reports `failed` / `partial` the API returns 502 `apply.failed` (not a plain "saved");
render failures return their real code (e.g. `server.nic_address_unavailable`).
Without an Agent ACK (offline / timeout) it returns 200 with `applied=false,
apply_pending=true`. Failed batches retry once and keep the enforcement
dirty flag. When a server's `apply_status` is `failed` / `partial`, nodes named by
the error text get a `node.apply_failed` problem in the list (round 10 narrows this
to the failing node, see below). Subscriptions remove only those named nodes and
keep the rest of the server; an error that cannot be attributed to a specific
node conservatively withholds the whole server (there is no proof which node is
healthy). `NULL` / `ok` nodes stay visible. Failed-apply background self-heal
only retries deterministic failures (port in use / `port_preflight`), with a
first immediate retry then 60s → 2m → 5m → 15m → 30m backoff and a 6-attempt
cap; health-check / xray-validation / network failures are not retried; success
or a new config version resets the backoff (see round 16).
(round 14).

## 写路径补充：forward / chain 合并、连接池与 realm 重启边界（第七轮后续） / Write-path follow-ups: forward / chain coalescing, connection pool and realm restart limits

`forward` / `chain` 的写路径也接入同一个 `write_apply` 合并队列（默认 2.5 秒
窗口）：同一服务器的连续写入只渲染、下发一次，响应同样带
`applied / apply_pending / config_version / warnings / apply_status`。链的旧成员
服务器和受影响的服务器一起入队，再一起等待确认；失败语义与节点一致（502
`apply.failed` + 自动重试最多 1 次）。因此连续编辑 realm 规则时的合并窗口是
2.5 秒；断流对账自身有 30 秒去抖。绑卡 / 解绑 / 续费 / 订单履约 / 兑换 /
账号或套餐实例资格变更已改为 `write_apply_all_servers` 立即下发（见第八轮）；
到期没有事件源，仍由 5 分钟对账 + 30 秒去抖兜底。

**realm 重启边界**：Agent 的 `RealmSupervisor` 是「每台主机唯一一个 realm
进程」，读取一份由全部 realm 规则渲染出的配置；任何规则集合的内容哈希变化都会
原子重写配置并 `restart()`（先停旧进程再拉起），没有按规则增删或热重载的
入口。按规则/组拆分进程需要同时改 Agent（进程模型）与期望态协议，本轮不承接；
剩余影响是任一 realm 规则变化都会断开该主机上所有 realm 连接的短暂中断，且
单进程是故障域。缓解：同一窗口的编辑合并成一次 apply、断流/对账去抖、模板批量
建链只产生一次写路径；未来若 Agent 增加按组拆分或热重载，主控的期望态无需再
改。测试覆盖 forward 写路径在窗口内多次写入只产生一次 `Desired`（含 realm
引擎）、链写路径同理（见 `crates/master/src/routes/forwards.rs` /
`chains.rs` 的 coalesce 测试）。

**阶段 2 更新**：Agent 默认 `realm_process_mode = "per_rule"`（显式 `legacy` 可回退，
不改主控/协议），每条 `DesiredForward.id` 一个独立 worker/配置/探针/退避；
上面的「一次 realm 规则变化断开全部连接」限制仅在单条规则变化时消失（只重启
该 rule），`legacy` 行为保持不变。灰度与回滚见 `DEPLOY.md` 与
`ARCHITECTURE-BOUNDARIES.md`。

**连接池**：写事务（`BEGIN IMMEDIATE`）在持有连接期间还会向连接池做端口/资格
校验。连接池上限是 8，原先 8 个并发建链请求各占一条写事务连接后再要第二条，
会把池耗尽并一起等到 busy/acquire 超时（约 10 秒）。现在 `AppState.write_tx_gate`
限制同时持有写事务的连接数为 2，其余请求在信号量上排队；6 条连接留给事务内的
校验与正常读。`crates/master/src/routes/chains.rs` 的 8 并发建链测试在 6 秒内
全部成功（旧行为会卡约 10 秒），并发链端口测试仍保持。

**端口唯一 DB 索引**：节点此前只有应用层「查冲突 + 插入」，并发创建同端口节点
可能落下重复行。迁移 `0093_nodes_server_port_unique.sql` 先归档历史重复行
（优先保留 `enabled = 1`，其次保留最早插入的行，整行归档到
`_migration_0093_node_port_duplicates`），再建唯一索引
`idx_nodes_server_port (server_id, port)`；索引覆盖停用节点（停用节点仍占端口）。
写路径把唯一约束冲突翻回 400 `node.port_conflict`（不再是 500）。迁移测试见
`crates/domain/tests/node_port_unique_migration.rs`。

English: forward and chain writes now enter the same `write_apply` queue (default
2.5s window); responses carry `applied / apply_pending / config_version /
warnings / apply_status`, failures use the same 502 + retry semantics, and chain
writes enqueue all affected servers before awaiting. Consecutive realm edits
therefore coalesce within 2.5s; enforcement reconcile adds its own 30s debounce.
Binding / unbinding / renewal / order fulfillment / redemption / account or
package-instance eligibility changes now call `write_apply_all_servers`
immediately (round 8); expiry has no event source and still relies on the
5-minute reconcile plus its 30s debounce.

**Realm restart limit**: the Agent's `RealmSupervisor` runs one realm process per
host with one config rendered from all realm rules; any change to the rule set
changes the config hash and triggers `restart()` (stop old, then start new). There
is no per-rule add/remove or hot-reload path. Splitting by rule/group would need
Agent process-model and protocol changes, which are out of scope for this round.
Residual impact: editing any realm rule briefly disconnects all realm connections
on that host, and that single process is a failure domain. Mitigations: edits
inside the coalescing window become one apply; enforcement reconcile is debounced;
template/batch creation is one write path. Forward/chain coalescing tests
(including a realm-engine forward) and the chain coalescing test cover this.

**Phase 2 update**: the Agent now defaults to
`realm_process_mode = "per_rule"` (explicit `legacy` remains as rollback, no
master/protocol change): one worker/config/probe/backoff per
`DesiredForward.id`. With it enabled, the all-connections reset above is now per
rule (only the changed rule restarts); `legacy` behavior is unchanged. See
`DEPLOY.md` and `ARCHITECTURE-BOUNDARIES.md` for rollout and rollback.

**阶段 3 更新（协议 38）**：`AgentHello` 新增可选 `instance_id`（持久化
`state_dir/instance-id` UUID）与 `boot_id`（每次进程启动新随机 UUID），
`ApplyResult` / 期望态形状不变，旧 Agent 缺字段仍能首连/在旧连接过期后接管，
但**默认不能再顶替仍然活跃的当前连接**（即使同 hostname；返回 1008
`AgentRejectReason::LegacyTakeoverBlocked`）。紧急兼容可显式设置
`PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1` 恢复旧的 hostname-only 顶替。
发布顺序为 **master → proto 38 → agent**（先让主控兼容缺字段 Hello，再发布
协议 crate，最后升级 Agent）；回滚先 Agent。冲突矩阵与 legacy 语义见
`ARCHITECTURE-BOUNDARIES.md` §3 与 `DEPLOY.md`。

English: **Phase 3 update (protocol 38)**: `AgentHello` adds optional
`instance_id` (persistent `state_dir/instance-id` UUID) and `boot_id` (fresh
random UUID per process start); `ApplyResult` and desired-state shapes are
unchanged. Legacy Agents missing the fields can still make a first connection
or take over once the current connection is stale, but by default can no longer
replace an active current connection (even on the same hostname): the master
closes the new connection with 1008 (`AgentRejectReason::LegacyTakeoverBlocked`).
Emergency compatibility is the explicit
`PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1` environment fallback that restores the
old hostname-only takeover. Roll out in the order **master → proto 38 → agent**
(master first for legacy Hello compatibility, then the protocol crate, then
Agents); roll back Agents first. See section 3 of `ARCHITECTURE-BOUNDARIES.md`
and `DEPLOY.md`.

**Connection pool**: `AppState.write_tx_gate` limits concurrent `BEGIN IMMEDIATE`
transactions to 2; queued requests wait on the semaphore without holding a pool
connection, leaving 6 connections for in-transaction validation and normal reads.
The 8-concurrent-chain-create route test completes within 6 seconds instead of
blocking for ~10s.

**Unique port index**: migration `0093_nodes_server_port_unique.sql` archives
historical duplicate node rows (prefers `enabled = 1`, then earliest row, into
`_migration_0093_node_port_duplicates`) and creates
`idx_nodes_server_port (server_id, port)` covering disabled rows too. Write paths
translate the unique violation back to 400 `node.port_conflict`; covered by
`crates/domain/tests/node_port_unique_migration.rs`.

**同一 token 的两个 Agent**：真实连接带 `hello.hostname` 登记。当前连接仍新鲜
（最近心跳未超过 45 秒）且来自另一台主机时，主控用 Close code 1008
「another agent instance is already connected with this token」拒绝第二个实例，
不顶替、不踢掉当前连接，因此不会互相顶替成循环。同主机重连 / 重启仍按原语义
顶替；旧连接超过 45 秒没有心跳（疑似半开）时允许新主机接管，避免 token 被死
连接永久占住。两实例跑在同一台主机时仍由 Agent 自身的 ReplacementBackoff
（5s 起指数退避，最长 300s）兜底；其根本区分需要 Agent 进程实例标识，本轮未改
Agent。回归用例：`duplicate_agent_from_another_host_is_rejected_without_kicking_current`、
`same_host_reconnect_still_replaces_the_old_connection`。

English: real connections register with `hello.hostname`. While the current
connection is fresh (a heartbeat within 45s) and comes from another host, the
master rejects the second instance with close code 1008 ("another agent instance
is already connected with this token") without replacing or kicking the current
connection, so the two cannot ping-pong. Same-host reconnect/restart still
replaces as before; after 45s without heartbeat (likely half-open) a new host may
take over so a dead socket cannot hold the token forever. Two instances on the
same host still rely on the Agent's own ReplacementBackoff (5s exponential,
capped at 300s); distinguishing them would need an Agent process-instance
identity, which is out of scope this round. Regression tests:
`duplicate_agent_from_another_host_is_rejected_without_kicking_current`,
`same_host_reconnect_still_replaces_the_old_connection`.

## 回滚前早期失败上报（第八轮）/ Early ApplyResult before rollback (round 8)

xray 健康检查失败后还要回滚旧配置并再重启 + 再健康检查，默认多等十几秒；主控
写路径的 `ApplyResult` 等待窗口默认 30 秒（可用 `PIERWAVE_APPLY_ACK_TIMEOUT_MS`
覆盖），等回滚完成才报失败曾会被判成
「等待确认 / pending」。现在 Agent 在**开始回滚前**先发一条失败的
`ApplyResult`（同 `version`、`ok=false`），发送完成后才回滚，回滚结束后再发
最终失败（带「原始失败 / 文件回滚 / 回滚后重启 / 回滚后健康检查」）。成功
仍只有一条 `ok=true`、`error=null`。

时序 / Timing:

1. 校验失败 / 重启失败 / 健康检查失败 → Agent 组装早期失败（不带尚未执行的
   回滚结论）；
2. **先**通过当前 WebSocket 发送早期 `ApplyResult`（`error` 以
   `[agent.apply.early]` 开头，带 `阶段 / stage: ...` 与 stderr / 探测输出详情），
   并 `await` 发送完成；
3. 然后才恢复旧配置 → 再重启 → 再健康检查（以及 `xray_log_command` 最近日志
   采集，独立 10s 超时）；
4. 再发最终 `ApplyResult`（同 `version`、`ok=false`，带完整回滚说明）。

早期失败复用 `ApplyResult.error` 字符串：不新增字段、不升 `PROTOCOL_VERSION`。
失败后的回滚、缓存（失败不写 `xray-applied.json`）与同版本重试语义都不变。

主控需要配合（本 lane 不改 master）：

- `apply_and_confirm` 收到第一条匹配 `version` 的失败事件就应返回
  `applied=false` / `apply_error=...`，不必等 `ok`（当前实现已如此）；
- 同一 `(server_id, version)` 的后续最终失败是补充信息：建议按同版本更新 /
  忽略重复处理，不重复触发通知或自动重试计数；旧版本的迟到结果不要覆盖更新
  版本的状态（按 `apply_version` 守卫）；
- 可用 `[agent.apply.early]` 前缀区分回滚前失败与最终结果。

English: after a failed xray health check the Agent still has to restore the
previous config, restart again and re-check health — by default well over ten
seconds more; the master write path now waits 30s by default for an
`ApplyResult` (previous 8s default; override with
`PIERWAVE_APPLY_ACK_TIMEOUT_MS`), so reporting only after rollback used to end as
"waiting for confirmation / pending". The
Agent now sends a failed `ApplyResult` (same `version`, `ok=false`) **before
starting rollback**, awaits that send, rolls back, and then sends the final
failure (with "original failure / file rollback / restart after rollback /
health check after rollback"). Success is still exactly one `ok=true` with
`error=null`.

Timing: on validation / restart / health-check failure the Agent first builds an
early failure without rollback conclusions that have not run yet; it **first**
sends the early `ApplyResult` over the current WebSocket (`error` starts with
`[agent.apply.early]`, includes `阶段 / stage: ...` and stderr / probe output
detail) and awaits completion; only then does it restore the old config, restart
again, re-check health (and collect recent logs via `xray_log_command`, which has
its own 10s timeout); finally it sends the final `ApplyResult` (same `version`,
`ok=false`, full rollback details).

The early failure reuses the `ApplyResult.error` string: no new field and no
`PROTOCOL_VERSION` bump. Rollback, caches (a failed apply still does not write
`xray-applied.json`) and same-version retry semantics are unchanged.

Master cooperation (this lane does not modify master): `apply_and_confirm`
should return on the first failed event for the matching `version`
(`applied=false` / `apply_error=...`) without waiting for `ok` (it already does);
a later final failure for the same `(server_id, version)` is supplementary and
should be treated as a same-version update / ignored duplicate for notifications
and automatic retry counters; a late result for an old version must not overwrite
a newer version's state (guard by `apply_version`); the
`[agent.apply.early]` prefix distinguishes the pre-rollback failure from the
final result.


## 第八轮：确认等待与会员资格写路径立即下发 / Round 8: ACK waiting and immediate membership applies

### 确认超时 / ACK timeout

- `DEFAULT_APPLY_ACK_TIMEOUT` 从 8 秒提高到 **30 秒**，覆盖 Agent 首次
  拉取 / 安装的最坏 9–11 秒与端口失败约 14 秒；仍可用
  `PIERWAVE_APPLY_ACK_TIMEOUT_MS` 覆盖（上限 120000ms）。
- 等待只认匹配 `(server_id, version)` 的 `ApplyResult`：`ok` → `applied=true`；
  `failed` / `partial` → 非 2xx `apply.failed` 带原始 `apply_error`；没有在线
  Agent 或超时 → 200 + `applied=false, apply_pending=true`（不是成功）。
- 节点页在 `apply_pending` 后用响应里的 `config_version` 持续轮询服务器列表
  （1.5 秒间隔）：`apply_version >= version` 且状态 `ok` → 成功 toast；
  `failed` / `partial` → 红色 `ApplyStatusSection` 显示原始错误；30 秒仍无结论
  → 明确的超时警示。提示文案如实说明「若 Agent 回报失败，最多自动重试 1 次」，
  等待超时本身不伪造重试。
- 节点行 `node.apply_failed` 不再复用「节点配置有问题，已跳过」：独立
  destructive 徽标，`params` 带 `node_name` / `server_name` / 原始 `error`。
- 测试：暂停时钟下 10 秒才回的成功 ACK 在 30 秒上限内确认（旧 8 秒上限会
  误报 pending）；默认常量 ≥ 14 秒；前端纯逻辑覆盖版本比较与超时边界。

English: `DEFAULT_APPLY_ACK_TIMEOUT` is now **30s** (env
`PIERWAVE_APPLY_ACK_TIMEOUT_MS`, capped at 120000ms), covering the Agent's
worst first-apply 9–11s and ~14s port-failure path. A delayed success ACK at
10s is confirmed rather than reported pending; a matching `failed` / `partial`
result still returns 502 `apply.failed` with the raw error. After
`apply_pending`, the node page polls the server list using the response's
`config_version` until `apply_version >= version` with `ok` / `failed` /
`partial`, or shows an explicit timeout after 30s. Failure renders the red
`ApplyStatusSection` with the raw error; the copy states the real retry limit
(up to 1 time), and a wait timeout is not misrepresented as a retry. Node rows
use a distinct destructive `node.apply_failed` badge (with node/server names and
raw error) instead of the generic skipped-node wording.

### 会员资格写路径立即下发 / Immediate apply for membership writes

套餐实例绑定 / 解绑 / 修改（额度、到期、状态、重置日）、批量续费、订单履约、
兑换码兑换、用户删除、用户状态 / 额度 / 角色变更以及批量停用超额用户，都会在
数据库写入后调用 `routes::desired::write_apply_all_servers`，把所有带期望态的
服务器立即入队并返回与节点写接口相同的 `applied / apply_pending /
config_version / warnings / apply_status / apply_error` 字段。保存完成即更新
`desired_snapshots`，订阅与服务器期望态在同一请求内一致，不再等 30 秒断流
去抖（旧行为会出现订阅已有节点、服务器却回 `invalid request user id` 的窗口）。
失败仍进入 `write_apply` 的最多 1 次自动重试并保留 dirty 标记；立即下发也会按
同一快照差集补写 `enforcement_events`（绑定恢复、解绑移除）。事件先写
`pending` 并记录 `config_version`，只有 Agent 回报匹配版本的 `ApplyResult.ok`
才转为 `applied` 并发送告警/Telegram；失败保持 `pending`，由 5 分钟对账重发
当前期望态重试；默认查询/UI（`GET /api/v1/enforcement/events` 不带 `status`）
只返回已生效事件，管理端可用 `?status=pending` 查看待确认事件（含
`config_version`/创建时间）及四态 `counts`，`superseded` / `expired` 也可查。
后台每小时把超过 7 天或服务器已删除的 pending 标为 `expired`（近期 pending
仍可确认；旧 Agent 长期 `version=0` 也会最终过期），并写系统审计
`enforcement_events.expire_stale`。管理员名下规则 /
管理员账号的管理员豁免保持不变，管理员不受普通成员的资格过滤影响。

English: package-instance bind / unbind / update (quota, expiry, status, reset
day), batch renewal, order fulfillment, redeem-code redemption, user deletion,
user status / quota / role changes and bulk over-quota disabling now call
`write_apply_all_servers` after the DB write. All servers with a desired state
are enqueued immediately and the response carries the same `applied /
apply_pending / config_version / warnings / apply_status / apply_error` fields
as node writes. `desired_snapshots`, the subscription and the server desired
state therefore become consistent in the same request instead of waiting for
the 30s enforcement debounce (which could leave a subscription with nodes while
the server answered `invalid request user id`). Failures keep the same up-to-3
automatic retries and dirty flag; immediate applies also record
`enforcement_events` from the same snapshot diff. Admin-owned rules and the
enforcement events are inserted as `pending` with the published `config_version`
and only become `applied` (visible, with alerts/Telegram) after the matching
`ApplyResult.ok`; failures stay pending and the 5-minute reconcile republishes
the current desired state to retry. Default admin queries
(`GET /api/v1/enforcement/events` without `status`) still return only applied
events; admins can inspect `?status=pending` (with `config_version` and creation
time) plus the four-state `counts`, and `superseded` / `expired` too. An hourly
background sweep marks pending rows older than 7 days or whose server was
deleted as `expired` (recent pending stays confirmable, and legacy Agents stuck
at `version=0` eventually expire too), with system audit
`enforcement_events.expire_stale`. Admin-owned rules and the
admin-account exemption are unchanged, so administrators are not affected by
member eligibility filtering. Tests cover bind / unbind / instance update /
renew / fulfillment / failure retry plus the existing admin-exemption and
enforcement-event regressions.

## 第九轮：同版本失败去重、统一等待 hook 与后台设置缓存 / Round 9: per-version failure dedupe, shared wait hook and cached background settings

### 同版本早期 / 最终失败去重 / Dedupe early and final failures for the same version

主控按 `(server_id, version)` 归并 `ApplyResult`（`pierwave_domain::apply::decide_apply_report`），
并在一个 `BEGIN IMMEDIATE` 事务里先读旧状态再决定写入：

- 首次结果或更大的 `version`：整体覆盖，照常广播 `apply_events`；
- 同一版本早期失败（`[agent.apply.early]`）之后到达的最终失败：只把库里
  `apply_status / apply_error / apply_at / apply_partial_json` 更新为更完整的最终
  详情，**不广播事件**，因此写请求已经在早期失败时返回 502，不会重复审计 / 通知，
  也不会多计一次自动重试；
- 同版本重复 / 更短的最终失败：忽略；已 `ok` 的同一版本不会被迟到的失败改回
  `failed`；旧版本的迟到结果不覆盖新版本；
- 没有早期失败、只有一条最终失败时，行为与旧版一致（落库 + 广播一次）。

English: the master folds `ApplyResult` by `(server_id, version)`
(`pierwave_domain::apply::decide_apply_report`) inside a `BEGIN IMMEDIATE`
transaction that reads the previous state before writing. A first result or a
higher `version` overwrites as before and broadcasts on `apply_events`. A final
failure arriving after the same version's early failure (`[agent.apply.early]`)
only enriches `apply_status / apply_error / apply_at / apply_partial_json` in
the database and does **not** broadcast: the write request already returned
502 on the early failure, so it cannot double-audit/notify or add another
automatic retry. Duplicate or shorter final failures are ignored; an already-`ok`
version cannot be downgraded by a late failure and late results from older
versions never overwrite newer ones. A final-only failure (no early report)
keeps the old behavior: persist and broadcast once.

### 写响应 `apply_targets` 与统一前端等待 / `apply_targets` and the shared frontend watcher

所有带 apply 字段的写响应新增 `apply_targets: [{ server_id, config_version,
apply_status, apply_error }]`（多服务器写路径每台一项，版本可以不同；
`config_version` / `applied` / `apply_pending` 等既有字段不变）。前端只有一份
`useApplyPendingWatcher` + `ApplyPendingNotice`（`web/src/lib/useApplyPendingWatcher.ts`
与 `web/src/components/servers/ApplyPendingWatcher.tsx`）：所有写路径 mutation 在
返回 `applied=false / apply_pending=true` 时上报目标版本，AppShell 中的
provider 每 1.5s 轮询服务器列表，逐台核对 `apply_version >= version`：
全部 `ok` 才弹成功 toast；任一 `failed` / `partial` 立刻变为 destructive 红框并
**原样展示 `apply_error`**；30 秒仍无结论显示明确超时提示；写请求本身 502
`apply.failed` 时也把 `params.apply_error` 放进同一个红框。节点、用户、套餐
绑定/修改/解绑/批量续费、批量停用超额用户、转发（管理员与自助）、链
（管理员与自助）、出站、路由规则（含重排）、订单履约、兑换码、手动应用配置
都会接入该等待；节点页旧的页面级轮询已移除。普通用户没有服务器列表权限，
provider 不替他们请求 `/api/v1/servers`（仍能展示 502 的原始错误，等待超时
提示照常）。

English: every apply-bearing write response now adds `apply_targets:
[{ server_id, config_version, apply_status, apply_error }]` (one entry per
server for multi-server writes; per-server versions may differ; existing
`config_version` / `applied` / `apply_pending` fields are unchanged). The
frontend has a single `useApplyPendingWatcher` + `ApplyPendingNotice`
(`web/src/lib/useApplyPendingWatcher.ts` and
`web/src/components/servers/ApplyPendingWatcher.tsx`). Every applicable
mutation reports its target versions when it returns `applied=false /
apply_pending=true`; the provider mounted in AppShell polls the server list
every 1.5s and checks each target's `apply_version >= version`. All targets
`ok` triggers the success toast; any `failed` / `partial` immediately shows a
destructive red box with the raw `apply_error`; 30s without a conclusion shows
the explicit timeout notice; a 502 `apply.failed` from the write itself also
puts `params.apply_error` into that same red box. Nodes, users, package
bind/update/unbind/batch renew, bulk over-quota disable, forwards (admin and
self-service), chains (admin and self-service), outbounds, routing rules
(including reorder), order fulfillment, redeem codes and manual apply all use
it; the old page-level polling in Nodes is removed. Ordinary users cannot list
servers, so the provider does not call `/api/v1/servers` for them (they still
see raw 502 apply errors and the timeout notice).

### 后台设置读取走缓存 / Background settings reads use the shared cache

后台任务（告警、更新检测、Telegram / 用户 Bot、异地备份、调度器、主控国家
探测）统一通过 `state.settings.get_or_load` / `get_or_load_for_background` 读
同一份批量设置快照；后台依赖某个秘密时仍拿到同一契约的 `SecretError`（只含
键名、不含值），需要部分可读设置时的降级改走缓存快照。后台写入
`master_country_detected` / 汇率 / 用户 Bot 用户名后立即 `invalidate`，下一次
请求立刻看到新值。测试覆盖 TTL 内多轮后台检查只构建一次设置快照，以及缓存
路径保留 `SecretError` 键名与非泄密语义。

English: background jobs (alerts, update checks, Telegram / user bot, off-site
backup, scheduler, master-country probe) all read the same batched settings
snapshot through `state.settings.get_or_load` / `get_or_load_for_background`.
Jobs that depend on a particular secret still receive the same `SecretError`
contract (key names only, never values); partial-settings fallbacks also use
the cached snapshot. Background writes to `master_country_detected`, FX rates
and the user-bot username invalidate the cache immediately so the next request
sees the new value. Tests cover one snapshot build across multiple background
ticks and that the cached path preserves `SecretError` keys without leaking
values.

## 第九轮：入站端口预检 / Round 9: inbound port preflight

Agent 在写任何受管文件 / xray 配置、重启 xray **之前**先预检新配置 inbounds 的
`listen` / `port` / `settings.network`（TCP 与 UDP，含 API 入站 10085）。当前
`xray_config_path` 上旧配置已有的同 `(port, transport)` 跳过（地址变化如
`127.0.0.1` ↔ `0.0.0.0`、IPv6 也不误报）；其余端口按实际地址尝试 bind 并立即
释放。bind 失败立即返回带端口与 `address in use`、稳定标记
`[agent.apply.port_preflight]` 的错误，不写配置、不重启、不回滚（旧节点持续可用），
仍走现有早期 + 最终 `ApplyResult`，不写已应用缓存。主控按 `port_preflight` 标记
判定确定性失败、不自动重试。在真正备份 / 替换并重启 xray 之前（临时配置已写、
校验通过），再用此刻磁盘上尚未被覆盖的旧配置与同一份新配置做第二次相同预检；
仍发现占用就删除本次暂存的临时配置，不备份、不替换、不重启、不回滚，线上配置
与旧节点保持原样，错误仍带 `port_preflight` 标记。**剩余竞态**：第二次预检把
窗口收窄到探测 socket 释放与 xray 真正 bind 之间的极小时间差，竞态仍未消除；
该情况继续走原有的校验 / 重启 / 健康检查失败回滚路径。预检时机、解析规则、
跳过规则与竞态边界详见
[`AGENT-STATE.md`](AGENT-STATE.md) 的「入站端口预检（第九轮）」。

English: before writing any managed file or xray config, or restarting xray, the
Agent preflights the new config's inbound `listen` / `port` / `settings.network`
(TCP and UDP, including the API inbound on 10085). Listeners whose
`(port, transport)` already exists in the old config at `xray_config_path` are
skipped (address changes such as `127.0.0.1` ↔ `0.0.0.0` or IPv6 are not
misreported); other ports are bound on their actual address and released
immediately. A failed bind returns an error with the port, `address in use` and
the stable `[agent.apply.port_preflight]` marker without writing config,
restarting or rolling back (old nodes keep working), still via the existing
early + final `ApplyResult` and without an applied-config cache write. The
master treats `port_preflight` as deterministic and does not auto-retry. Just
before taking a backup / replacing the config and restarting xray (temp config
written, validation passed), the same preflight runs a second time using the
old config still on disk (not overwritten yet) and the same new config; if it
still finds the port taken, the staged temp config is deleted and no backup,
replacement, restart or rollback happens — the live config and old nodes stay
untouched and the error keeps the `port_preflight` marker. **Residual race**:
the second preflight narrows the window to the tiny gap between releasing the
probe socket and xray's real bind, but the race still exists; that case follows
the existing validate / restart / health-check rollback path. See "Inbound port
preflight (round 9)" in
[`AGENT-STATE.md`](AGENT-STATE.md) for timing, parsing, skip rules and the race
boundary.

## 第九轮：会员写路径失败不再 502 / 并发 apply / API 与前端错误处理（round 9）

**会员写路径不再因 apply 失败返回 502。** 绑定 / 解绑 / 改到期（含状态）/
批量续期 / 兑换码 / 订单履约 / 用户变更等写库成功后的下发使用 lenient 语义：
即使 Agent 回报失败也返回 200 + `applied=false` + `apply_failures`（逐台
`server_id` / `server_name` / `config_version` / `apply_status` / 原样
`apply_error`），连接/确认仍待定则 `apply_pending=true`；全部服务器确认成功时
`applied=true` 且 `apply_failures=[]`。兑换码、订单履约因此不会因前端把 502
当失败而重试导致重复消费。失败队列照旧保留 dirty 标记与自动重试，但
`port_preflight` / `address in use` 这类端口预检确定性失败不再自动重试
（最多重试 1 次的规则只适用于其它瞬时失败）。管理员界面用
`apply_failures` 展示逐台失败列表红框；会员端兑换只显示「已开通」，不显示
服务器级细节（细节留在服务器列表 / 管理员侧）。

**并发下发。** `write_apply` 队列到期的一批服务器改为并发处理（上限 4 台，
`MAX_CONCURRENT_APPLIES`），逐台 await 导致的「两台坏节点串行 2 × (2.5s +
30s)」不再发生；每台仍各自保留版本、状态、错误与重试计数。所有响应仍按
`apply_targets` 逐台给出目标版本。

**前端超时与 502。** 普通请求 15s；写请求（可能等待 2.5s 合并窗口 + 30s
ApplyResult）改为 45s，避免未确认被显示成「保存失败」。写请求收到 502
`apply.failed` 时：全局红框原样展示 `apply_error` 并立即刷新列表，涉及写操作的
对话框关闭（保存已成功，不能诱导重复创建）；单台服务器 toggle / 手动应用等
不再额外弹「操作失败」的误导 toast。会员写路径的 200 + `applied=false` 也用
同一红框（仅在管理员侧渲染）列出失败服务器。

**API 404 与查询参数错误信封。** 未注册的 `/api` / `/api/...` 一律返回 404
JSON `{ code: "api.not_found", error: 双语 }`，不再落入 SPA 的 index.html
（SPA fallback 只对非 API 路径生效）。axum `Query<T>` 类型错误（如
`/api/v1/redeem-codes?unused=1`）由全局中间件改写为 400 JSON
`{ code: "request.invalid_query", params.detail }`，文案中英双语；其它 400
原样透传。

**总览「异常服务器」口径。** 服务器列表的「服务异常」= Agent 在线但
`xray_running = false`；总览 `/api/v1/overview/server-health` 的
`summary.abnormal_servers` 现在把这类服务器与采样异常取并集（同一台不重复
计数，筛选范围仍生效），普通与 `summary_only` 两条路径一致。总览在线卡在
无离线但存在服务异常时显示「服务异常 N」而不是「全部在线」。

**API Token 列表。** 已吊销 token 行不再渲染「吊销」按钮。

**管理员改自己密码的会话策略**见 [`SESSIONS.md`](SESSIONS.md) 的「改密码后的
会话策略（第九轮）」：吊销其它会话、保留当前 Cookie 会话；重置他人密码 /
停用仍全失效。

**后续 agent lane 已修复：** Agent 心跳上报 `xray_running`、
`require_process_running` 与看门狗健康回退都改用配置项 `xray_unit`（默认
`xray`，空值回落 `xray`）；自定义 unit 时还需同步设置 `restart_command` /
`xray_stop_command`，见 [`AGENT-STATE.md`](AGENT-STATE.md) 的
「xray systemd unit 名」。

English: Member entitlement write paths (bind / unbind / expiry / batch renew /
redeem / order fulfillment / user changes) no longer return 502 when apply fails
after the database write. They return HTTP 200 with `applied=false` plus
`apply_failures` (per-server `server_id`, `server_name`, `config_version`,
`apply_status`, raw `apply_error`), or `apply_pending=true` when confirmation is
still pending; when every server confirms, `applied=true` and `apply_failures=[]`.
This stops clients from retrying a 502 and double-consuming a redeem code or
order. The retry queue and dirty marking remain, but deterministic port preflight
failures (`port_preflight` / `address in use`) skip the automatic retry (the
up-to-3 retry budget only applies to other transient failures). Admins see the
per-server failure list / red box from `apply_failures`; members only see
"activated" on redemption, not server-level details.

Due servers in the `write_apply` queue are now processed concurrently (cap 4,
`MAX_CONCURRENT_APPLIES`) instead of serially awaiting one after another; each
keeps its own version, status, error and retry count, and responses still list
per-server `apply_targets`.

Frontend: ordinary requests keep the 15s timeout; write requests use 45s so the
2.5s coalescing window plus 30s ApplyResult wait is not misreported as "save
failed". On a 502 `apply.failed`, the global red box shows the raw `apply_error`
and invalidates queries immediately; the affected dialog closes because the save
already succeeded (no duplicate creation), and toggles / manual apply no longer
show a misleading "operation failed" toast.

Unknown `/api` / `/api/...` paths return 404 JSON (`api.not_found`, bilingual)
instead of the SPA index.html (SPA fallback only applies to non-API paths).
Axum `Query<T>` type errors (e.g. `?unused=1`) are rewritten by a global
middleware to 400 JSON (`request.invalid_query` with `params.detail`, bilingual);
other 400 responses pass through unchanged.

The overview `summary.abnormal_servers` now unions sampled anomalies with the
server-list "service abnormal" rule (agent online but `xray_running = false`)
without double-counting, in both the regular and `summary_only` paths, and stays
scoped by the filter. The overview online card shows "service errors N" instead
of "all online" when only service errors exist. Revoked API token rows no longer
render the revoke button. See `SESSIONS.md` for the self password-change session
policy (revoke others, keep the current cookie session; resetting someone else or
disabling still revokes all).

Fixed by the follow-up agent lane: the Agent heartbeat's `xray_running`,
`require_process_running` and the watchdog health fallback now follow the
`xray_unit` config key (default `xray`, empty falls back to `xray`); a custom
unit also requires `restart_command` / `xray_stop_command` to be updated. See
"xray systemd unit name" in [`AGENT-STATE.md`](AGENT-STATE.md).

## 第十轮：逐台独立调度、失败节点归因与管理员可读错误 / Round 10: per-server scheduling, failed-node attribution and readable admin errors

### 写批次不再等整批屏障 / No whole-batch barrier

`write_apply` 的 worker 只负责「到期取出 + 为每台服务器 spawn 一个独立任务」，
**不再 await 整批结果**。每个独立任务先取得一个全局信号量许可
（`MAX_CONCURRENT_APPLIES = 4`），然后自己完成渲染、下发、等待匹配版本的
`ApplyResult`、ACK 超时与失败重试；任务结束再把本轮结论交给所有等待的写请求。
因此一台慢 / 超时（默认 30s）服务器不会再挡住之后到期的健康服务器：健康写入
在它自己的去抖窗口后即可下发并确认，慢服务器仍按自己的超时变成 pending。

同一台服务器有 in-flight 标记：上一批还在等 ACK / 超时时，新写入只排队，
上一批结束（成功、失败或超时）后才取下下一版本，避免同一服务器并发下发两份
配置或重复任务。失败批次的重试仍按服务器自己的 `attempts` 计数（最多
`MAX_RETRIES = 1`，`port_preflight` / `address in use` 确定性失败不重试），
且只有在没有新写入排队时才会把失败批次重新排入重试。手动「应用配置」的
`flush_now` 遇到该服务器正在 in-flight 时不会抢跑（返回 `None`，调用方走原
路径）。

多服务器写响应按请求里的服务器顺序汇总：`apply_targets` 每台服务器一项，
`applied=false` + lenient 路径的 `apply_failures` 同一台服务器也恰好一项，
`server_id` / `config_version` / `apply_status` / `apply_error` 与对应
`apply_targets` 一致；成功服务器仍在 `apply_targets` 里，不会被漏掉。
失败只分发一次给同一合并窗口的所有等待者，重试不会额外产生告警 / 审计
（队列本身不写审计；同版本早期 / 最终失败去重仍由第九轮的
`decide_apply_report` 保证）。测试：一台 800ms 超时服务器不阻塞之后到期的
健康服务器（旧整批实现会等满 800ms）、并发上限、同一服务器在飞期间排队
不重复下发、合并等待者只收到一个失败结果且只自动重试一次、多服务器
lenient 响应的 per-server 一致性与版本。

English: the `write_apply` worker now only takes due servers and **spawns one
independent task per server**; it never awaits a whole batch. Each task first
acquires a global semaphore permit (`MAX_CONCURRENT_APPLIES = 4`), then renders,
publishes, waits for the matching `ApplyResult`, handles its own ACK timeout
and retries, and finally hands the result to all waiting write requests. A slow
or timed-out (30s default) server can no longer block a healthy server that
becomes due later: the healthy write is dispatched and confirmed after its own
debounce window while the slow server still turns pending on its own timeout.

An in-flight marker per server means a new write queues instead of starting a
second apply while the previous batch waits for ACK / timeout; after the
previous batch ends (ok, failure or timeout) the next version is taken. Failed
batches keep their own `attempts` retry budget (up to `MAX_RETRIES = 1`;
deterministic `port_preflight` / `address in use` failures do not retry), and
are re-queued only when no newer write is already pending. Manual "Apply
config" `flush_now` does not race an in-flight server (returns `None` and the
caller uses its normal path).

Multi-server write responses aggregate in request server order:
`apply_targets` has exactly one entry per server and the lenient
`apply_failures` list has exactly one entry per failed server, with the same
`server_id` / `config_version` / `apply_status` / `apply_error` as its target;
successful servers remain in `apply_targets`. A failure is fanned out once to
all waiters of the coalesced window and retries do not add alert / audit
entries (the queue itself records no audit; round 9's `decide_apply_report`
still dedupes same-version early / final results). Tests cover: a slow server
timing out at 800ms not blocking a later-due healthy server (the old barrier
would wait the full 800ms), the concurrency cap, a write queued for an
in-flight server not duplicating / reordering the next version, coalesced
waiters receiving one failure and only one automatic retry, and per-server
consistency plus versions in a multi-server lenient response.

### `node.apply_failed` 只标出错误点名的节点 / Attribute `node.apply_failed` to the named node only

`server.apply_status = failed / partial` 仍然保留在服务器行；但节点列表不再
把整台服务器的所有节点都标 `node.apply_failed`。主控从原始
`ApplyResult.error` 里识别：端口（`端口 20050 已被占用`、`port 443 ...`、
`0.0.0.0:443` / `[::]:443` 这类端点）匹配该服务器的 `nodes.port`；inbound
tag 匹配节点显式 tag（或节点 tag 为空时渲染出的 `{server_name}-{port}-{index}`）；
节点名按完整 token 匹配（至少 2 个字符，不能是更长名称的子串）。优先用端口，
其次 tag，最后节点名；端口被提到但没有任何节点监听它（例如 API 入站 10085）
或无法确定（普通健康检查失败、`EIO`）时**不给任何节点加** `node.apply_failed`，
只保留服务器级失败。错误同时提到多个可识别节点时才会标多个。从第十四轮起，订阅
用同一套归因只摘除被错误点名的节点；未点名的节点继续订阅，无法归因时才保守地
整台服务器不发布（不再无条件按服务器级失败跳过全部节点）。

节点问题的展示文本先用 `pierwave_domain::apply::display_apply_error` 去掉
内部标记、早期报告的协议样板句与 `阶段 / stage: …；原因 / reason: …` 包装，
只保留可读原因；DB 里的 `servers.apply_error` 原文不变。测试（domain 纯函数）覆盖
端口 / tag / 生成 tag / 节点名 / 子串不误伤 / API 10085 / 未知错误；
master 集成测试覆盖两节点服务器只红一个节点，以及未知错误时两个节点都不标、
服务器级 `apply_status=failed` 与原文仍在。

English: `server.apply_status = failed / partial` stays on the server row, but
the node list no longer marks every node of that server with
`node.apply_failed`. The master identifies from the raw `ApplyResult.error`:
ports (`端口 20050 已被占用`, `port 443 ...`, endpoints such as `0.0.0.0:443` /
`[::]:443`) against `nodes.port`; inbound tags against the explicit node tag
(or the rendered `{server_name}-{port}-{index}` when the tag is empty); node
names as whole tokens (at least 2 characters, never a substring of a longer
name). Ports win over tags and tags win over names. If a port is mentioned but
no node listens on it (e.g. the 10085 API inbound), or nothing can be
determined (an ordinary health-check failure, `EIO`), **no** node gets
`node.apply_failed` and only the server-level failure remains. Multiple nodes
are marked only when the error clearly names multiple nodes. Subscriptions
reuse the same attribution to remove only the nodes named by the error; the
server's other nodes stay subscribed, and only an unattributable error withholds
the whole server (round 14 replaces the unconditional round-7 whole-server skip).

Node problem display text is cleaned of internal markers, the early-report
protocol boilerplate and the `阶段 / stage: …；原因 / reason: …` wrapper with
`pierwave_domain::apply::display_apply_error`, keeping only the readable reason;
the stored `servers.apply_error` stays raw. Domain unit tests cover port / tag / generated
tag / node name / no substring false positives / API 10085 / unknown errors;
the master integration test covers a two-node server where only one node goes
red, plus an unknown error marking neither node while the server-level
`apply_status=failed` and the raw error remain.

### 管理员可读错误 / Readable admin errors

管理员界面展示 `apply_error` 前用 `web/src/lib/applyErrorText.ts` 去掉
`[agent.apply.early]`、`[agent.apply.port_preflight]`、`[agent.apply_files.*]`
等内部标记、「xray 应用失败，回滚前提前上报 / xray apply failed
(reported early before rollback)」这类写给协议 / 排障的样板句，以及早期失败
的 `阶段 / stage: …；原因 / reason: …` 包装，只保留可读原因；同时清掉删除
后留下的行首 / 行尾悬空分号与相邻重复 `；;`。端口、“已被占用 / address in
use”、xray 输出以及真实原因里的行内分号原样保留；partial 的普通
`阶段: ...` 字段与没有这些标记的普通错误（包括首尾空白、缩进）原样返回。
domain 的 `display_apply_error` 使用同一规则。它用于服务器 / 节点应用结果面板、
全局等待红框与 toast、会员写路径 `apply_failures` 列表、节点问题 tooltip
和节点表单的 `apply_pending` 提示。管理员 API 的展示字段（`server.apply_error`、
写响应的 `apply_error` / `apply_targets` / `apply_failures` / 502
`params.apply_error`）也在序列化时调用同一清理；**DB 与日志里的 `apply_error`
仍是原文**（排障用），不写回、不截断真实原因。测试：`applyErrorText.test.mjs` 覆盖 early + port
preflight 组合、仅原因段、悬空分号、真实分号保留、partial 普通阶段字段、
受管文件标记、幂等、普通错误不变；`applyProgress.test.mjs` 覆盖等待红框 /
失败列表的展示值与完整协议包装清理。

English: before showing `apply_error`, the admin UI runs
`web/src/lib/applyErrorText.ts`: it removes internal markers such as
`[agent.apply.early]`, `[agent.apply.port_preflight]` and
`[agent.apply_files.*]`, the protocol / diagnostics boilerplate "xray
应用失败，回滚前提前上报 / xray apply failed (reported early before
rollback)", and the early-failure `阶段 / stage: …；原因 / reason: …` wrapper,
keeping only the readable reason; it also clears dangling leading / trailing
semicolons and adjacent repeated `；;`. The port, "address in use", xray output
and semicolons inside the real reason remain by design; a partial result's
plain `阶段: ...` field and plain errors without these markers are returned
verbatim (including leading / trailing whitespace and indentation). The domain
`display_apply_error` follows the same rules. The helper is used by the
server / node apply-status panels, the global wait red box and toasts, the
membership `apply_failures` list, node problem tooltips and the node form's
`apply_pending` toast. The admin API display fields (`server.apply_error`, write
response `apply_error` / `apply_targets` / `apply_failures` / 502
`params.apply_error`) run the same cleanup when serialized; **DB and logs keep
the raw `apply_error`** for troubleshooting and are never rewritten. Tests: `applyErrorText.test.mjs`
covers early + port preflight, reason-only, dangling semicolons, kept real
semicolons, a partial plain stage field, managed-file markers, idempotence and
unchanged plain errors; `applyProgress.test.mjs` covers the displayed wait red
box / failure list and the full protocol wrapper cleanup.

### e2e 与 API 10085 / e2e and API port 10085

e2e 在启动 Agent 前先把 `$WORK/xray/config.json` 预置成「已有 Xray」的旧配置
（`scripts/e2e.sh`，f50 / cb0 修复），其中包含 `tag=api`、
`listen=127.0.0.1`、`port=10085`，因此首次纳管时 10085 是同端口 / 同传输层的
旧监听，端口预检会跳过它，不会把 10085 当成新端口而报占用。如果 e2e 仍打印
`FAIL: Agent 没有落盘 xray 配置` 或 `FAIL: Agent 没有在 60s 内应用新配置`：

1. 检查预置的 `$WORK/xray/config.json` 是否存在、是合法 JSON，并在 Agent 启动前
   就含 `api` 入站 `127.0.0.1:10085`；文件缺失 / 被覆盖 / 无法解析时预检会把
   10085 当作新监听，若本机已有进程占用就返回 `[agent.apply.port_preflight]
   ... 端口 10085 已被占用 / address in use`，Agent 不会写配置。
2. 查占用：`ss -ltnup 'sport = :10085'`，或 macOS 上
   `sudo lsof -nP -iTCP:10085 -sTCP:LISTEN`；停掉占用进程（或恢复旧配置）后
   重跑。e2e 的假 stats 不依赖真实 10085，但配置结构断言要求 api 入站为
   `127.0.0.1:10085`，不要改成别的端口。
3. 看 `$WORK/agent.log` 是否有 `port_preflight` / `端口 10085`，以及
   `$WORK/xray/config.json` 的版本是否推进。

这是排查说明，不改产品代码也不改 e2e 脚本。

English: before starting the Agent, e2e pre-seeds `$WORK/xray/config.json` with
an existing-Xray old config (`scripts/e2e.sh`, f50 / cb0 fix) containing the
`tag=api`, `listen=127.0.0.1`, `port=10085` inbound. On first adoption 10085 is
therefore an old listener on the same port / transport, so the port preflight
skips it instead of treating 10085 as a new port in use. If e2e still prints
`FAIL: Agent 没有落盘 xray 配置` or `FAIL: Agent 没有在 60s 内应用新配置`:

1. Check `$WORK/xray/config.json` exists, is valid JSON and already contains the
   `api` inbound `127.0.0.1:10085` before the Agent starts. If it is missing,
   overwritten or unparsable the preflight treats 10085 as new; when something
   already listens there it returns `[agent.apply.port_preflight] ... 端口 10085
   已被占用 / address in use` and the Agent writes no config.
2. Check the listener with `ss -ltnup 'sport = :10085'` or, on macOS,
   `sudo lsof -nP -iTCP:10085 -sTCP:LISTEN`; stop the holder (or restore the old
   config) and rerun. e2e's fake stats do not need a real 10085 listener, but
   the config-shape assertion requires the api inbound to be
   `127.0.0.1:10085`, so do not switch it to another port.
3. Look for `port_preflight` / `端口 10085` in `$WORK/agent.log` and check that
   `$WORK/xray/config.json` advances to the new version.

This is a troubleshooting note only; neither product code nor the e2e scripts
change.

## 验收修复：恢复探测、通配 conntrack 与统计 API 端口提示 / Acceptance fixes: recovery probe, wildcard conntrack and stats API role hint

> 注：本条里的 StartupGrace 约 1.2s 窗口已被第十四轮的最小总宽限窗口
> （`health_check_startup_grace_ms` 默认 5000ms）取代，见本文件末尾「第十四轮
> Agent 审查修复」。 / Note: the ~1.2s StartupGrace window below is superseded by
> the round-14 minimum total grace window (`health_check_startup_grace_ms`,
> default 5000ms); see "Round 14 Agent review fixes" at the end of this file.

- **恢复快路径与启动宽限快速失败**：看门狗与配置未变时的恢复探测在运行
  `stats_query_command` 前，从 `--server=<host:port>` / `--server <host:port>`
  （支持 IPv6 字面量）解析 stats API 地址，用 Agent 自己的 300ms TCP connect
  探测；拒绝 / 超时立即按 `unreachable` 失败（attempts=1，不运行、也不等待原
  命令）。端口可达才运行原命令。**StartupGrace（重启 / 应用后）也先做同样的
  300ms TCP 探测**：端口不可达时不执行原命令、不立即 break，而是按 attempts /
  interval 重试满（最终 `unreachable`、`attempts` 为实际次数）；端口可达才运行
  原命令，`connection refused` / `failed to dial` / `timeout` 都仍按原 attempts
  重试。默认 5 次 / 300ms 的 refused 窗口约 1.2s（每次探测都等满 300ms 超时则
  上界约 2.7s），慢机启动超过该窗口时在 `config.toml` 调大
  `health_check_attempts`（如 `health_check_attempts = 10`）或
  `health_check_interval_ms`。命令里解析不到 `--server`（包括
  `PIERWAVE_HEALTH_CHECK_COMMAND` 覆盖成 `true` 等无该参数的命令）或主机名
  无法解析时不做 TCP 探测，仍运行原命令，但输出里的 `failed to dial` 也归为
  `unreachable`，恢复模式一样快速失败。现有 connection refused 快速路径保留。
  真实 Xray 26.11 在无监听端口时约 3.05s 后才输出
  `failed to dial 127.0.0.1:10085`，旧路径会在 2s 单次超时后重试 5 次（约
  12.7–20.6s）；现在恢复探测 closed port 一次探测（<1s）即进入重启 / 重新应用，
  启动宽限也不必等 5×2s 的命令超时。
- **通配地址 conntrack 清理**：`nftables::conntrack_cleanup_plan` 对
  `0.0.0.0` / `::` 枚举本机地址（`network::collect()`），IPv4 通配只枚举 v4、
  IPv6 通配只枚举 v6、去重，每个本机地址每个旧协议一条
  `--orig-dst <addr> --dport <旧端口>`（无 `--sport`）；枚举在纯 helper
  `conntrack_cleanup_plan_with_local_addresses(previous, next, &[IpAddr])` 中可注入
  固定地址。非 IP 主机名仍 warn 跳过；枚举失败 / 该族空地址 warn 跳过，不会
  退化成只按端口清理。边界：本机地址枚举失败/遗漏、多地址逐条执行、枚举后
  地址变化、表重建/枚举与 conntrack 执行之间的竞态；仍按「地址 + 旧端口」过滤，
  可能误删同地址/同端口的无关连接；正常退出才保证清理。
- **统计 API 端口占用提示**：端口预检错误按 Xray `inbounds` 的角色给端口加双语
  提示——`tag == "api"` 或 `protocol == "dokodemo-door"` 的端口写出
  `端口 10085（统计 API / stats API）已被占用 / address in use ...`（不依赖
  固定端口号），普通节点端口保持原文 `端口 <port> 已被占用 / address in use`。
  原 `[agent.apply.port_preflight]` 前缀、端口、transport/endpoint 与
  `address in use` 文本不变。

测试：closed port + `check_xray_health_recovery` / watchdog 验证 attempts=1、耗时
<1s 且原 command 不执行；open port 才执行 command；startup grace closed port
不执行原命令（日志不存在）、attempts=5、`Unreachable`、耗时明显小于
5×command_timeout（200ms 单次超时 / 小 interval）；startup grace open port 仍
执行命令（成功按成功、命令超时仍按 `Timeout` 重试 attempts）；无 `--server` 的
自定义命令仍重试 connection refused / failed to dial；connection refused 快速
路径旧测试保留；解析 `--server` 两写法与 IPv6；固定注入地址验证 v4/v6 分族、
去重、port、无 sport、空地址/主机名跳过；api inbound 冲突含统计 API，普通端口
不误标且原前缀/端口/address in use 保留。

English: **Recovery fast path and startup-grace fast fail**: the watchdog and
unchanged-config recovery probe parse the stats API address from
`--server=<host:port>` / `--server <host:port>` (IPv6 literals supported) before
running `stats_query_command`, then do the Agent's own 300ms TCP connect. A refused
/ timed-out connect fails immediately as `unreachable` with attempts=1 and neither
runs nor waits for the original command; only a reachable port proceeds to the
command. **StartupGrace (after restart / apply) also does the same 300ms TCP
probe**: an unreachable port skips the command and does not break immediately — it
retries for all attempts / intervals (final `unreachable`, `attempts` is the real
count); only a reachable port runs the command, whose `connection refused` /
`failed to dial` / `timeout` still retry for all attempts. With the default 5
attempts / 300ms the refused window is about 1.2s (if every probe uses its full
300ms timeout the bound is about 2.7s); on a slow host increase
`health_check_attempts` (for example `health_check_attempts = 10`) or
`health_check_interval_ms` in `config.toml`. When no `--server` parses (including
`PIERWAVE_HEALTH_CHECK_COMMAND` overriding it with a command like `true` that has
no such argument) or a hostname does not resolve, no TCP probe is done and the
original command still runs — but `failed to dial` in its output also classifies as
`unreachable` and recovery fails fast too. The existing connection-refused fast
path is kept. Real Xray 26.11 takes about 3.05s to print `failed to dial
127.0.0.1:10085` when nothing listens; the old path timed out each 2s probe and
retried 5 times (~12.7–20.6s). Now a closed port fails in one probe (<1s) and goes
straight to restart / reapply, and startup grace no longer waits for 5×2s of
command timeouts.

**Wildcard conntrack cleanup**: for `0.0.0.0` / `::`,
`nftables::conntrack_cleanup_plan` enumerates local addresses via
`network::collect()` — IPv4 wildcards only v4, IPv6 wildcards only v6,
deduplicated — and emits one
`--orig-dst <addr> --dport <old port>` command per local address per old protocol
(no `--sport`). The pure helper
`conntrack_cleanup_plan_with_local_addresses(previous, next, &[IpAddr])` takes
injected addresses for tests. A non-IP hostname is still warned and skipped; a
failed enumeration / empty family address set is warned and skipped too, never
falling back to port-only cleanup. Boundaries: local-address enumeration failures
or omissions, multiple addresses meaning multiple commands, local-address changes
after enumeration, and the race between table rebuild / enumeration and conntrack
execution; cleanup still filters by address + old port and may delete unrelated
connections on the same address/port; only normal exit guarantees cleanup.

**Stats API port hint**: the port preflight error labels the port according to the
Xray `inbounds` role — a port from `tag == "api"` or
`protocol == "dokodemo-door"` reads
`端口 10085（统计 API / stats API）已被占用 / address in use ...` (no fixed port
number), while an ordinary node port keeps the original
`端口 <port> 已被占用 / address in use`. The
`[agent.apply.port_preflight]` prefix, port, transport/endpoint and
`address in use` text are unchanged.

Tests: a closed port plus `check_xray_health_recovery` / the watchdog verify
attempts=1, <1s elapsed and the original command not running; an open port runs
the command; startup grace with a closed port does not run the original command
(no log file), reports attempts=5 and `Unreachable`, and finishes far below
5×command_timeout (200ms command timeout with a small interval); startup grace with
an open port still runs the command (success passes, a command timeout still
retries as `Timeout` for all attempts); for a custom command without `--server`
the original path still retries connection refused / failed to dial; the existing
connection-refused fast-path test is kept; both `--server` forms and IPv6 parse;
injected fixed addresses verify v4/v6 family separation, deduplication, port and
no sport, with empty addresses / hostnames skipped; an api inbound conflict
mentions the stats API while an ordinary port is not mislabeled and the original
prefix / port / address in use remain.

## 第十二轮：写入提交后不再报失败 / Round 12: post-commit apply failures are not write failures

**本节起取代此前各轮「写接口 apply 失败返回 502 / 400」的描述。** 节点、出站、
路由规则、forward、chain 的写入都已经落库：apply 失败不再返回非 2xx，而是
**200 + `applied=false`**，用 `apply_error` / `apply_status` / `apply_failures`
带出原始失败（Agent `failed` / `partial`、`server.nic_address_unavailable`、
`apply.render_failed`、base 解析失败等）。这样不会出现「接口报创建失败但节点
已出现在列表」「接口报删除失败但再删 404」。脏标记与写队列最多 1 次自动重试
保持不变；`pending`（无 Agent / 超时）语义不变。新增 `desired::write_apply_lenient`
（单服务器）与 `write_apply_servers_lenient`，前端节点表单/删除框在
`applied === false` 时展示未确认提示（旧 `isApplySavedFailureError` 分支保留兼容，
新后端不再触发）。

同一轮的中等项修复：

- `repo::nodes::delete` 在同一事务删除 `inbound_tag` 指向该节点的路由规则，不留
  永远不匹配的死规则，出站也不会再被 `outbound.in_use` 卡住。
- 批次 items 因服务器删除级联清空后，`upgrade_batches::active` 仍会扫到
  `status = running` 的批次并收敛为 `cancelled`（空批次不谎报成功）。
- 删除套餐在同一个 `BEGIN IMMEDIATE` 事务里检查 `pending` / `paid` 未完成订单，
  有则 400 `package.open_orders`；取消 pending 后可删。
- `/me/summary` 的用量改为「当前生效实例 used_bytes 之和」并与订阅头共用
  `aggregate_quota` + `clamped_total` 口径，不再拿 `users.used_bytes` 终身累计
  去对比最新卡额度。
- 恢复备份响应增加 `servers_removed_by_restore: { count, items: [{ id, name,
  reason: "not_in_backup" }] }`，前端 `RestorePreviewNotice` 用 destructive 折叠
  区块列出会被移除的服务器（中英 i18n）。
- 批量升级把 `agent.upgrade.not_newer` / `agent.upgrade.current_unknown` 标为
  `skipped`，不触发 `stop_on_failure`。
- 修改 `speed_limit_kbps` 后对所有带期望态的服务器 `mark_all_servers_dirty`，
  纯节点服务器也会重新渲染 Xray client level / `bufferSize`。
- 删除服务器额外检查链模板 `groups_json` 与已停用链的 `disabled_groups_json`
  （409 `server.in_use_by_chain_template` /
  `server.in_use_by_chain_snapshot`）。
- **第 7 项 enforcement 事件提前落库本轮未做**：事件仍在 `publish` 后立即写入、
  Agent apply 失败不会撤回也不会在重试成功后补写；详细根因与后续设计见
  `docs/ACCEPTANCE-ROUND-12.md`。

English: **This section supersedes all earlier statements that write endpoints
return 502 / 400 on apply failure.** Node, outbound, routing-rule, forward and
chain writes are already committed, so apply failure now returns **200 +
`applied=false`** with `apply_error` / `apply_status` / `apply_failures` carrying
the original failure (Agent `failed` / `partial`, `server.nic_address_unavailable`,
`apply.render_failed`, base-resolution failure). Create can no longer "fail" while
the node is listed, and delete can no longer "fail" before a 404 second delete.
The dirty flag and up-to-3 automatic queue retries are unchanged, as is `pending`
(no Agent / timeout). Added single-server `desired::write_apply_lenient` and
switched multi-server writes to `write_apply_servers_lenient`; the node form and
delete dialog show the unconfirmed toast for `applied === false` (the old
`isApplySavedFailureError` branch remains for compatibility but new backends no
longer trigger it).

Other medium items in this round:

- `repo::nodes::delete` removes routing rules whose `inbound_tag` targets the node
  in the same transaction, leaving no never-matching rule and no outbound stuck in
  `outbound.in_use`.
- When a deleted server cascades its batch items to empty,
  `upgrade_batches::active` still visits `status = running` batches and finalizes
  them as `cancelled` (an empty batch must not report success).
- Package deletion checks `pending` / `paid` orders in the same
  `BEGIN IMMEDIATE` transaction and returns 400 `package.open_orders`; cancel the
  pending order and deletion succeeds.
- `/me/summary` usage is the sum of currently active instances' `used_bytes`,
  sharing `aggregate_quota` + `clamped_total` with the subscription header instead
  of comparing lifetime `users.used_bytes` with the newest card's quota.
- The restore response adds `servers_removed_by_restore: { count, items: [{ id,
  name, reason: "not_in_backup" }] }`; `RestorePreviewNotice` renders a destructive
  collapsible section listing the servers that will be removed (bilingual i18n).
- Batch upgrade marks `agent.upgrade.not_newer` / `agent.upgrade.current_unknown`
  as `skipped` without triggering `stop_on_failure`.
- Changing `speed_limit_kbps` calls `mark_all_servers_dirty` for all servers with a
  desired state, so node-only servers re-render their Xray client level /
  `bufferSize`.
- Server deletion additionally checks chain-template `groups_json` and disabled
  chains' `disabled_groups_json` (409 `server.in_use_by_chain_template` /
  `server.in_use_by_chain_snapshot`).
- **Item 7 (enforcement events committed before apply success) is not done this
  round**: events are still written right after `publish`, not retracted on a
  failed Agent apply and not re-emitted after a successful retry. See
  `docs/ACCEPTANCE-ROUND-12.md` for the root cause and proposed follow-up.

## 第十二轮收尾（Agent 侧）：升级失败冷却与 Ping 真实心跳 / Round 12 follow-up (Agent): upgrade failure cooldown and real Ping heartbeat

### 坏版本回滚后重复安装循环（报告 19）/ Reinstall loop after a bad-version rollback (report 19)

**根因**：升级失败或看门狗回滚后，主控 target 仍在（默认 900 秒才超时），而
Agent 的退避状态只在进程内；回滚后 systemd 拉起旧进程，内存状态清零，主控重放
同一目标版本时又立即下载安装同一个坏版本，直到 target 超时。

**修复（第 17 轮后续更正）**：

- 尚未替换二进制的普通升级失败（下载 / 验签 / sha256 校验 / 暂存等）只进入
  进程内 `UpgradeRetry`：首次 30 秒、连续失败 5 分钟退避，**不**写
  `upgrade-failed`，也不进入 30 分钟持久冷却；目标仍在时按退避重试同一版本。
- 只有**已替换后回滚 / 未确认**才持久化：看门狗 helper 回滚后留下
  `upgrade-pending`；旧版本进程重启时 `startup_check` 看到当前
  `AGENT_VERSION` 仍比 pending 目标旧，就判定上次安装失败 / 被回滚，清 pending
  并原子写入 `<upgrade_state_dir>/upgrade-failed`（JSON `{version, failed_at}`；
  临时文件 + fsync + rename，目录 0700、文件 0600）。`--rollback-check` 与
  `confirm_upgrade` 路径也同步写 / 清记录；`UpgradeControl` 启动时加载，因此
  systemd / 主机重启后仍阻止同一坏版本。同一版本在 **30 分钟**冷却窗口
  （`FAILED_TARGET_COOLDOWN_SECS = 1800`，大于 900 秒 target 超时）内不再自动
  下载 / 安装；窗口内期望态重放不下载、不推进冷却。冷却到期后允许再试一次，
  失败则重新计时，不会永久拒绝升级。
- 清除时机：主控下发空 target（`agent_upgrade` 缺失，例如 900 秒超时清 target
  后）或目标不新于当前版本；目标版本变化；升级成功 / Noop；`upgrade-ok` 确认
  成功。900 秒后清 target 再重设同一版本可以重试。进程内 30 秒 / 5 分钟退避
  仍在，但持久冷却只对已落盘的回滚失败目标生效。失败标记写盘失败只 warn，
  不阻断启动。
- **测试**：`failed_target_cooldown_blocks_only_the_same_version_until_expiry`、
  `failed_target_marker_round_trips_privately_and_clears`、
  `startup_check_records_failed_target_after_rollback`、
  `transient_upgrade_failure_retries_after_backoff_without_persisting_failed_target`
  （瞬时失败 30s 可重试、不写标记）、
  `rollback_failed_target_is_persisted_and_blocks_same_version_after_restart`
  （真正回滚后 0600 持久化、重启后仍阻止、换版本恢复）、
  `master_clearing_target_resets_failed_upgrade_cooldown`（空 plan 清记录后同
  版本可重试）、`successful_upgrade_clears_failed_target_marker`（成功清标记）。

English: **Root cause.** After a failed upgrade or watchdog rollback the master's
target stays (default 900s timeout) while backoff state was in-memory; the old
process restarts, forgets the failure, and reinstalls the same bad version on the
next desired-state replay until the target expires.

**Fix (round-17 follow-up correction).** Ordinary upgrade failures before the
binary is replaced (download / signature / sha256 verification / staging, etc.)
only feed the in-memory `UpgradeRetry` (30 seconds first, then 5 minutes after
consecutive failures) and do **not** write `upgrade-failed` or enter the 30
minute persistent cooldown; the same target retries at that backoff while it
remains current. Only a rollback / unconfirmed install after replacement is
persisted: the watchdog helper leaves `upgrade-pending`; on the old version's
restart `startup_check` sees the pending target is still newer than
`AGENT_VERSION`, treats it as a failed / rolled-back install, clears pending and
atomically writes `<upgrade_state_dir>/upgrade-failed` (JSON `{version,
failed_at}`, temp file + fsync + rename, 0700 dir / 0600 file). The
`--rollback-check` and `confirm_upgrade` paths also write / clear it, and
`UpgradeControl` loads it on startup, so a systemd restart or host reboot still
blocks the same bad version. The same version is not downloaded / installed
during a **30 minute** cooldown (`FAILED_TARGET_COOLDOWN_SECS = 1800`, longer
than the 900s target timeout) that applies to a recorded rollback target; replays
inside the window neither download nor extend it. After expiry one retry is
allowed and a failure restarts the cooldown — upgrades are never rejected
permanently. The record is cleared by an empty target (e.g. the master's 900s
timeout clearing it) or a target not newer than current, a target version
change, upgrade success / Noop, or `upgrade-ok` confirmation; setting the same
version again afterwards allows a retry. The in-memory 30s / 5min backoff
remains, but the persistent cooldown applies only to a recorded rollback target.
A failed marker write only warns. Tests: the agent tests named above (transient
failure retries without a marker, rollback persistence / 0600, restart
suppression, target change recovery, clear-target reset, success clearing the
marker).

### Ping 响应改为真实健康心跳（报告 4）/ Ping replies with a real health heartbeat (report 4)

**根因**：Agent 对 `MasterMessage::Ping` 回的是 `seq=0` 的全零兜底 JSON，缺
`nftables_available` / `tunnel_available` / `realm_available` / CPU / 连接数 /
进程数等字段；新主控忽略 seq=0 后不再落库，但旧主控 0.20.0 仍会把它当健康
快照落库，把已有 uptime / 内存 / 磁盘 / 能力字段清零。

**修复**：Ping 分支改为复用与每 15 秒正常心跳相同的当前采样
（`sample_current_heartbeat` → `sample_heartbeat`），回一份完整真实
`Heartbeat`：uptime、CPU、连接数、进程数、load / 内存 / 磁盘、xray / nginx
状态、realm（含 transport）/ nftables / tunnel 能力、arch / OS / virt、网卡、
流量计数、转发状态、`protocol_version`、`agent_version`。`seq=0` 只作为探测
回包标记：新主控仍忽略其健康落库（保留前序修复），旧主控落库真实值；Ping 仍
计入冲突探测活动计数。Ping 不推进也不重置正常心跳序列，正常心跳仍每 15 秒
从 `seq=1` 起递增。

**测试**：`Ping` 的真实 WebSocket 回包测试断言 uptime ≥ 当前进程已运行秒数、
磁盘容量 / 用量 > 0、能力字段均存在（非 null）、完整旧主控 `LegacyHealthRow`
字段集合可反序列化且值一致；`heartbeat_probe_does_not_advance_or_reset_normal_sequence`
断言正常 seq 1→2→3 且探测恒为 0；同一集成测试同时断言首个正常心跳 `seq=1`。

English: **Root cause.** The Agent answered `MasterMessage::Ping` with an
all-zero `seq=0` fallback JSON missing `nftables_available` / `tunnel_available` /
`realm_available` / CPU / connection / process fields. The new master ignores
seq=0 heartbeats for persistence, but an old 0.20.0 master still stored the
fallback snapshot, clearing existing uptime / memory / disk / capability fields.

**Fix.** The Ping branch now reuses the same current sampling as the 15-second
heartbeat (`sample_current_heartbeat` → `sample_heartbeat`) and returns a complete
real `Heartbeat`: uptime, CPU, connection / process counts, load / memory / disk,
xray / nginx status, realm (including transport) / nftables / tunnel capabilities,
arch / OS / virt, interfaces, traffic counters, forwards, `protocol_version` and
`agent_version`. `seq=0` only marks the probe reply: the new master still ignores
it for health persistence (the earlier fix is kept), while an old master persists
the real values; Ping still counts as conflict-probe activity. Ping neither
advances nor resets the normal heartbeat sequence, which still starts at `seq=1`
every 15 seconds. **Tests:** the real WebSocket Ping-reply test asserts uptime ≥
elapsed process uptime, disk total / used > 0, every capability field present
(non-null), and the complete legacy master `LegacyHealthRow` field set
deserializes with matching values; `heartbeat_probe_does_not_advance_or_reset_normal_sequence`
asserts normal seq 1→2→3 with probe always 0; the same integration test asserts
the first normal heartbeat is `seq=1`.

## 第十四轮 Agent 审查修复 / Round 14 Agent review fixes

**1. 启动宽限最小窗口**：上一轮把端口不可达时的 StartupGrace 缩短到
`attempts × interval`（默认约 1.2–2.7s），慢 VPS 上 Xray 启动 2–3s 会被误判
回滚。新增 `health_check_startup_grace_ms`（默认 `5000`，0 = 关闭最小窗口）：
StartupGrace 下 TCP 探测失败在 attempts 用完后仍按 `health_check_interval_ms`
继续探测，到 `max(attempts × interval, startup_grace)` 的最宽条件满足才失败；
端口一旦打开仍按原命令的 attempts / timeout 检查。Recovery（看门狗 / 配置未变
恢复探测）不受影响，仍 attempts=1 快速失败。默认 closed-port 失败约 5s
（仍快于旧命令路径约 10s）。测试覆盖：closed port 到宽限结束才失败且不执行
命令、端口在宽限内打开成功、Recovery 忽略宽限仍快速失败、旧 attempts 窗口
（grace=0）兼容、配置默认值 / 覆盖。

**2. xray 预检失败不再跳过转发删除 / 更新**：原 `apply_state_with_reporter`
在入站端口预检失败时提前返回，未执行 `forwards.apply`，主控已删除转发（写接口
200 `applied=false`）但旧监听仍占端口。现在预检失败路径先按新的 `forwards`
收敛 native / realm / nftables / tunnel 引擎（含删除、更新）并写入本地
desired 缓存，再返回 `ok=false` 的 `ApplyResult`；错误文本追加稳定标记
`[agent.apply.forwards_applied]` 与双语说明，不谎报全部成功、不改 xray 配置 /
受管文件 / 重启 / 回滚。`apply_files` 失败仍保持原有「整轮失败、不动转发」
语义。测试：建立旧监听后新 xray 配置因占用端口预检失败且期望态删除转发 →
状态清空、旧端口不可连接、错误含两个 marker、线上 xray 配置不变。

**3. 自升级重启被当成撤销而回滚**：升级 `rename` 成功即进入已提交状态
（`UpgradeContext.committed` / `UpgradeControl.committed`）。自升级
`systemctl restart` 停掉当前 service 发出的 SIGTERM 仍会置 stop 让调度器退出，
但 upgrade 状态机在 committed 后忽略 stop：不回滚旧二进制、不清理 pending /
backup、不杀重启命令（只受 `restart_timeout_secs` 约束）；worker 在 committed
后也不再因 stop 取消正在进行的 attempt。提交前的 stop 仍清理暂存、取消看门狗
并停在替换前。新进程 Ack 后 `confirm_upgrade`，起不来仍由看门狗回滚。测试：
替换提交后的 stop 下 `run` 返回 Upgraded、线上保持新二进制、backup / pending
保留、重启命令未被杀；下载阶段 stop 仍取消且不落盘的旧测试保留。

**4. 主控一次落库失败后当前连接永久停报**：协议 35+ Agent 发送 Traffic 后置
`awaiting_ack`，旧实现无超时，主控一次落库失败不 Ack 后该连接后续所有采样都
被 `awaiting_ack` 挡住（心跳仍在，但流量永久停报）。新增
`traffic_ack_timeout_ms`（默认 `10000`，0 按默认）：超时后 warn、保留 pending、
不推进基线，在同一连接重发**同一个 `seq`** 的同一份报告（主控按
`(server_id, boot_id, seq)` 幂等去重）；新增独立重试 tick，收到匹配 Ack 才
推进。只有连接写失败才返回 Err 重连；无 Ack 是暂态失败，不关闭连接、不停止
心跳 / 采样。测试：单元测试超时后重发同一 seq 同一份增量且 pending 不变；
真实 WebSocket 测试主控第一次不回 Ack、发 Ping 仍收到 Heartbeat、超时后收到
同 boot_id / seq 的重发并 Ack。

English: **1. Minimum startup-grace window.** The previous round shortened
StartupGrace with an unreachable port to `attempts × interval` (about
1.2–2.7s by default), so a slow VPS Xray taking 2–3s to start was rolled back
by mistake. New `health_check_startup_grace_ms` (default `5000`, 0 disables the
minimum window): under StartupGrace, failed TCP probes keep retrying every
`health_check_interval_ms` after attempts are exhausted until the widest
condition `max(attempts × interval, startup_grace)` holds; once the port opens
the original command attempts / timeout apply. Recovery (watchdog /
unchanged-config probe) ignores the window and still fails fast with attempts=1.
The default closed-port failure is about 5s (still faster than the old ~10s
command path). Tests: a closed port fails only when the grace window ends and
runs no command; a port opening inside the window succeeds; Recovery ignores
the window and still fails fast; the old attempts window (grace=0) is
compatible; config default / override.

**2. xray preflight failure no longer skips forward removal / update.** The old
`apply_state_with_reporter` returned early on inbound port preflight failure
without running `forwards.apply`, so a forward deleted by the master (write API
200 `applied=false`) kept its old listener. The preflight-failure path now
converges native / realm / nftables / tunnel engines to the new `forwards`
(including removals and updates) and caches the desired state before returning
the `ok=false` `ApplyResult`; the error appends the stable marker
`[agent.apply.forwards_applied]` and a bilingual note. It never claims full
success and does not touch xray config / managed files / restart / rollback.
An `apply_files` failure still keeps the original "whole round fails, forwards
untouched" semantics. Test: an old listener exists, the new xray config fails
preflight on an occupied port and the desired state deletes the forward →
status is cleared, the old port is closed, both markers are in the error, and
the live xray config is unchanged.

**3. Self-upgrade restart was treated as revocation and rolled back.** A
successful `rename` is the commit point (`UpgradeContext.committed` /
`UpgradeControl.committed`). The SIGTERM from the self-upgrade
`systemctl restart` stopping the current service still sets stop for the
scheduler, but the upgrade state machine ignores stop once committed: it does
not restore the old binary, clean pending / backup, or kill the restart command
(bounded only by `restart_timeout_secs`); the worker also no longer cancels an
in-flight attempt on stop once committed. A stop before commit still cleans
staging, cancels the watchdog and stops before replacing. The new process calls
`confirm_upgrade` after Ack; a new version that fails to start is still rolled
back by the watchdog. Tests: with stop after the replacement is committed,
`run` returns Upgraded, the live binary stays new, backup / pending remain, and
the restart command is not killed; the old download-stage stop test (cancel,
nothing written) is kept.

**4. One failed master commit stopped traffic reporting for the whole
connection.** For protocol 35+ the Agent sets `awaiting_ack` after sending a
Traffic report; the old code had no timeout, so one failed master commit (no
Ack) blocked every later sample on that connection (heartbeats continued, but
traffic reports stopped permanently). New `traffic_ack_timeout_ms` (default
`10000`, 0 uses the default): on timeout warn, keep pending, do not advance the
baseline, and resend the **same `seq`** with the same report on the same
connection (the master deduplicates by `(server_id, boot_id, seq)`); a
dedicated retry tick is added and only a matching Ack advances. Only a
connection write failure returns Err and reconnects; a missing Ack is a
transient failure that does not close the connection or stop heartbeats /
sampling. Tests: a unit test verifies the timeout resends the same seq and same
delta while pending is unchanged; a real WebSocket test has the master not Ack
the first Traffic, still receives a Heartbeat reply to Ping, then receives the
resent same boot_id / seq after the timeout and Acks it.

## 第十四轮：失败节点隔离与 60 秒 apply 自愈 / Round 14: failed-node isolation and 60-second apply self-heal

**根因 / Root cause.** 订阅渲染按整台服务器的 `apply_status = failed / partial`
跳过全部节点：一个端口被占用的坏节点会让同服务器其它健康节点从所有会员订阅里
一起消失。写队列最多只自动重试 1 次，确定性失败（`port_preflight` / `address in
use`）还会直接跳过；失败后也没有负责「失败原因消失后重新 apply」的定时任务，
只能等管理员手动应用。

Subscriptions skipped every node of a server whose `apply_status` was
`failed / partial`, so one bad node could make a whole server disappear from all
member subscriptions. The write queue retries only once and skips deterministic
failures (port conflicts) altogether; no periodic task re-applied after the
conflict disappeared, leaving recovery to a manual admin apply.

**修复 / Fix.**

- 订阅（`routes/subscribe.rs::render_nodes`）复用
  `apply::node_ids_named_by_apply_error` 的同一套归因（端口 → inbound tag →
  节点名）只摘除被错误文本点名的节点；同服务器其它节点继续发布。错误文本无法
  归因到任何节点（普通健康检查失败、`EIO` 等）时保持保守：整台服务器不发布
  （无法证明哪个节点健康，不能发布不健康节点）。`NULL` / `ok` 与结构性过滤
  （缺 TLS 证书 / 非法节点配置）不变。
- 新增 `repo::servers::list_apply_failures` 与
  `enforcement::retry_failed_applies_once`：对 `apply_status = failed / partial`、
  `apply_version == config_version`（当前失败版本已收敛到 Agent）且 Agent 在线的
  服务器重新渲染并 `publish` 一个新版本。`scheduler::spawn_failed_apply_retry`
  每 60 秒跑一轮，且**不依赖** `PIERWAVE_ENFORCE`；Agent 回报新版本 `ok` 后
  `apply_status` 回 `ok`，订阅端的失败节点过滤随即自动恢复。离线服务器不空转，
  重连补发会让它重新应用；已有更新版本在途时不会插队重复 bump。
- 典型流程：坏节点端口冲突 → 服务端 vN `failed`（订阅只摘除该节点、其它节点
  仍在）→ 占用进程退出 → 60 秒周期任务重新下发 vN+1 → Agent 回报 `ok` → 服务器
  `apply_status = ok`、订阅恢复全部节点。

**测试 / Tests.** `routes::subscribe::tests::failed_apply_only_removes_the_attributed_node`
（点名节点被摘除、同服务器节点保留；未知错误整台保守不发布）、
`routes::subscribe::tests::failed_apply_self_heals_after_the_conflict_is_gone`
（失败 → 周期自愈重新下发新版本 → 回报 ok → apply_status=ok → 订阅恢复）。

**仍存边界 / Remaining limitations.** 归因是文本启发式：只用错误文本里的端口 /
tag / 节点名；无法归因时整台服务器保守隐藏，可能牺牲健康节点的可用性以换取不发布
不健康节点。周期固定 60 秒、不按失败次数退避；长期存在的永久性失败会每分钟重发
一次（仅在线且当前失败版本匹配时），日志会较密。没有节点级健康探测，也没有
「失败隔离白名单」之类的额外机制。

## 手动「应用配置」等待确认 / Manual “Apply config” waits for confirmation

手动 `POST /api/v1/servers/{id}/apply` 不再只返回 `config_version` 就当作成功：

- 无论立即手动下发，还是 `flush_now` 消费合并窗口里的待处理批次，响应都会带
  `applied / apply_pending / apply_status / apply_error / config_version / warnings /
  delivered / apply_targets`（失败时的原始错误清洗口径与保存路径一致）。
- 没有排队批次时也走 `desired::apply_and_confirm`：先订阅 `apply_events` 再发布，
  只认匹配 `(server_id, version)` 的 `ApplyResult`，等待上限沿用
  `apply_ack_timeout`（默认 30s，小于前端 45s 写超时）。Agent 回报 `ok` →
  `applied=true, apply_pending=false, apply_status="ok"`；回报 `failed` / `partial` →
  响应 `applied=false` + 原始 `apply_error`；离线或 ACK 超时 → `applied=false,
  apply_pending=true`，没有在线 Agent 时显式带 `delivered: 0`。
- 前端继续复用唯一一份 `useApplyPendingWatcher` + `ApplyPendingNotice`：离线
  pending 时提示「等待 Agent 确认（Agent 不在线，上线后自动下发）」并持续轮询
  服务器列表，Agent 上线后自动收到已保存的期望态；匹配版本 `ok` 才弹成功 toast，
  `failed` / `partial` 显示原始错误红框。200 响应里已带失败结论
  （`apply_status=failed/partial` + `apply_error`）时立即展示，不必等待下一轮轮询。
- 自动保存仍走原来的去抖写队列与重试逻辑，本次只补齐手动应用的确认语义。

Manual `POST /api/v1/servers/{id}/apply` no longer treats a bare `config_version`
as success. Both the direct path and `flush_now` (consuming a pending debounce
batch) return `applied / apply_pending / apply_status / apply_error /
config_version / warnings / delivered / apply_targets`; failures use the same
raw-error cleaning as the write paths. Without a pending batch the route now uses
`desired::apply_and_confirm` (subscribe before publish, accept only the matching
`(server_id, version)` `ApplyResult`, wait bounded by `apply_ack_timeout` — 30s
default, under the frontend 45s write timeout). `ok` yields `applied=true` with
`apply_status="ok"`; `failed` / `partial` yields `applied=false` with the raw
`apply_error`; offline or ACK timeout yields `applied=false, apply_pending=true`,
with `delivered: 0` when no Agent is online.

The frontend keeps using the single `useApplyPendingWatcher` +
`ApplyPendingNotice`: an offline pending response shows “Waiting for Agent
confirmation (Agent offline; it will apply automatically when online)” and keeps
polling the server list; when the Agent comes back online it receives the saved
desired state. Only a matching `ok` shows the success toast; `failed` / `partial`
shows the raw error in the destructive box. A 200 response that already carries a
failure conclusion (`apply_status=failed/partial` plus `apply_error`) is displayed
immediately instead of waiting for the next poll. Automatic saves keep the
existing debounce queue and retry behaviour; only manual apply's confirmation
semantics changed.

测试 / Tests: `routes::nodes::tests::manual_apply_waits_for_agent_ok_before_reporting_success`、
`routes::nodes::tests::manual_apply_offline_is_pending_not_success`、
`routes::nodes::tests::manual_apply_reports_agent_failure_with_error`；
`web/src/lib/applyProgress.test.mjs`（离线标记 / 内联失败解析）与
`web/src/components/applyPendingDisplay.test.mjs`（离线双语文案与展示）。

## 第 6 轮：期望态顺序、发布串行化与取消升级 / Round 6: desired ordering, publish serialization and upgrade cancel

### `[agent.apply.stale]` / `[agent.apply.superseded]` 与版本单调性

- Agent 侧队列容量 8：in-flight 不取消、不合并；溢出时最旧的 pending 版本被合并，轮到它时
  按版本顺序回 `[agent.apply.superseded]` 失败，新版本继续执行。收到的期望态版本低于本地已
  应用版本时回 `[agent.apply.stale]`，不覆盖线上配置与已应用缓存（见
  [AGENT-STATE.md](AGENT-STATE.md)）。
- 主控按 `apply_version` 单调性落库（`decide_apply_report`）：高于记录的结果覆盖；低于记录的
  迟到结果被忽略（日志 `stale or duplicate apply result ignored`）；同版本成功是终态，迟到
  失败不会把它改回 failed。被合并版本的失败在它成为当前最高版本时可能短暂成为服务器
  `apply_status=failed`，随后更高版本成功会覆盖为 `ok`；等待该版本结果的写请求会收到失败，
  不会把被取代的版本误报成功。
- 这两个标记是稳定的 `[agent.*]` 前缀：DB / 管理员 API 原文保留，前端展示时由
  `display_apply_error` / `applyErrorText` 清洗掉标记与样板句，保留原因正文（见
  [ERRORS.md](ERRORS.md)）。

### 同服务器发布串行化 / Per-server publish serialization

同一服务器的「渲染 → bump `config_version` → 写凭据快照 → 广播期望态」在同一把发布串行锁
（`lock_server_publish`）内完成：并发写路径不会交错 bump 出乱序版本或广播旧期望态；等待 Agent
ACK 不持锁，避免慢 Agent 阻塞其它发布。多服务器写路径各自入同一个 2.5 秒合并队列、并行等待，
并有总等待上限（`apply_batch_wait`，默认 40 秒，可用 `PIERWAVE_APPLY_BATCH_WAIT_MS` 在 1–120 秒内覆盖）；超时未确认的服务器按 `pending` 返回，
后台批次任务继续等待 ACK / 落库 / 重试，前端轮询服务器 `apply_status`。

### 取消升级与 apply 状态

- `POST /api/v1/servers/{id}/upgrade/cancel` 只清 `agent_target_version`、把 pending 升级记录
  标 `cancelled` 并立即重发当前期望态（`config_version` 不变、`apply_status` 不受影响），
  在线 Agent 收到 `agent_upgrade = None` 后停止重试；不会把已升级的 Agent 降级，也不撤销
  已完成的配置/迁移。无 pending 时幂等返回 `{"cancelled":false}`。
- 关闭 `allow_agent_upgrade` 在同一事务里清空目标并把 pending 标 `cancelled`。批量取消只把
  `queued` 项标 `cancelled`，运行中的项继续收敛；批次在最后一个 item 进入终态后变为
  `cancelled`（已结束批次返回 400 `upgrade_batch.not_running`）。详见 [DEPLOY.md](DEPLOY.md)。

### Agent 侧失败归因补充 / Agent-side failure attribution

- **权限漂移**：受管文件的 `chmod` 变化（内容/版本不变）会让 Agent 已应用缓存失效并重放同一
  期望态；这是 Agent 本地收敛，不改变 `config_version`。启动时只收紧内容哈希仍匹配的受管文件，
  失败只 warn；成功/失败都会体现在 Agent 日志与下一次 `ApplyResult` 中。
- **外部命令超时**：`xray -test` / 重启命令超 `restart_timeout_secs`（默认 60s）按失败回滚，
  单次健康探针超 `health_check_timeout_ms`（默认 2000ms）计入 `timeout` 分类；超时会杀掉整个
  子进程组，错误文本含 `command timed out after …ms and was killed`。最终通过 `ApplyResult`
  （可能是 `[agent.apply.early]` 早期失败）进入 `apply_status` / `apply_error`，等待中的写请求
  按既有规则得到失败或 pending；详见 [AGENT-STATE.md](AGENT-STATE.md) 第 18 轮。

> **English.** The Agent queue has capacity 8; in-flight work is never cancelled or coalesced, and
> overflow turns the oldest queued version into an ordered `[agent.apply.superseded]` failure.
> A desired version older than the applied one returns `[agent.apply.stale]` and leaves the live
> config untouched. The master stores results monotonically by `apply_version`: newer versions
> apply, older late results are ignored (`stale or duplicate apply result ignored`), and a
> same-version success is final. A superseded failure may briefly become the server's
> `apply_status=failed` when it is the newest reported version, then a later successful version
> overwrites it as `ok`; a write waiting on the superseded version receives failure, never a false
> success. Both markers are stable `[agent.*]` prefixes kept raw in DB/admin API and stripped only
> for display. Per-server publish serializes render → version bump → credential snapshot →
> broadcast under one lock, while ACK waiting does not hold the lock; multi-server writes share
> the 2.5 s coalescing queue, wait in parallel up to the bounded batch wait, and report unfinished
> servers as `pending`. Cancelling an upgrade only clears the target, marks the pending record
> `cancelled`, and republishes desired state with the same `config_version`; `apply_status` is
> unchanged and an already-upgraded Agent is not rolled back. See [DEPLOY.md](DEPLOY.md) and
> [AGENT-STATE.md](AGENT-STATE.md). Managed-file permission drift forces a local re-apply of the
> same desired state without changing `config_version`; external-command timeouts kill the whole
> process group and surface through `ApplyResult` (possibly as an `[agent.apply.early]` failure)
> into `apply_status` / `apply_error`.
