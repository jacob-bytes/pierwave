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
`applied=false, apply_pending=true`。失败批次最多自动重试 3 次并保留断流对账的脏标记。
所属服务器 `apply_status` 为 `failed` / `partial` 的节点在列表带 `node.apply_failed`
问题标记、在订阅里被跳过；`NULL` / `ok` 的节点保持可见。

English: node, custom outbound and routing-rule writes mark the server dirty and enter
a coalescing queue (`PIERWAVE_WRITE_APPLY_DEBOUNCE_MS`, default 2500ms): writes to
one server inside a window render/dispatch once; manual "Apply config" executes
immediately and consumes any pending batch. Write responses include
`{ ..., applied, apply_pending, config_version, warnings, apply_status }` and on
failure `params.apply_error` carries the raw `ApplyResult.error`. When the Agent
reports `failed` / `partial` the API returns 502 `apply.failed` (not a plain "saved");
render failures return their real code (e.g. `server.nic_address_unavailable`).
Without an Agent ACK (offline / timeout) it returns 200 with `applied=false,
apply_pending=true`. Failed batches retry up to 3 times and keep the enforcement
dirty flag. Nodes on a server whose `apply_status` is `failed` / `partial` get a
`node.apply_failed` problem in the list and are skipped in subscriptions; `NULL` /
`ok` nodes stay visible.

## 写路径补充：forward / chain 合并、连接池与 realm 重启边界（第七轮后续） / Write-path follow-ups: forward / chain coalescing, connection pool and realm restart limits

`forward` / `chain` 的写路径也接入同一个 `write_apply` 合并队列（默认 2.5 秒
窗口）：同一服务器的连续写入只渲染、下发一次，响应同样带
`applied / apply_pending / config_version / warnings / apply_status`。链的旧成员
服务器和受影响的服务器一起入队，再一起等待确认；失败语义与节点一致（502
`apply.failed` + 自动重试最多 3 次）。因此连续编辑 realm 规则时的合并窗口是
2.5 秒；断流对账自身有 30 秒去抖，续费/到期后的恢复最多再等 5 分钟对账。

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
therefore coalesce within 2.5s; enforcement reconcile adds its own 30s debounce
and runs at most every 5 minutes for expiry/renewal.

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
