# Agent 持久状态与收敛 / Agent persistent state and convergence

本文记录 Agent 侧与「重启后不丢状态」有关的本地状态文件、xray 健康检查、
隧道拨号重试与流量上报的提交语义。所有文件都在 `state_dir` 下，目录 0700、
文件 0600；不缓存 Agent token，也不把 xray 配置里的用户凭据、私钥内容重复落盘。

This page documents the Agent-local state files, the xray health check, tunnel dial
retries, and traffic-report commit semantics. Everything lives under `state_dir`
with a 0700 directory and 0600 files. The agent token is never cached, and xray
user credentials / private key contents are not duplicated on disk.

## 状态文件 / State files

| 文件 / File | 内容 / Contents | 用途 / Purpose |
|---|---|---|
| `xray-applied.json` | `version`、`config_sha256`、`fingerprint`、受管文件路径与内容哈希、`server_id`、`token_fingerprint`、`restart_pending` | 判断「配置没变且进程健康，不要重启 xray」；记录待重启状态 |
| `managed-files.json` | `files`（Agent 曾经受管写入的路径 + 内容哈希）、`server_id`、`token_fingerprint` | 仅用于安全清理已从期望态移除的旧证书/私钥；旧状态目录从 `xray-applied.json.files` 迁移，身份不匹配则丢弃 |
| `desired-state.json` | `version`、`forwards`（含隧道参数）、`nodes`、`server_id`、`token_fingerprint` | 主控不可达时先恢复本地转发 / 隧道 / DNAT 和限速；身份不匹配则丢弃 |
| `traffic-state.json` | `boot_id`、`seq`、pending 报告（`deltas`、`reset`、对应快照）、冻结队列、已确认基线、token 指纹、`server_id` | 进程重启 / 升级后重发未确认流量并延续基线；ack 后清理 pending |
| `instance-id` | 持久化的 Agent 实例 UUID（协议 38，与 token 无关） | `AgentHello.instance_id`，用于同主机双 Agent 冲突判定；重启沿用 |
| `upgrade-ok` / `upgrade-pending` / `upgrade-failed` | 升级成功确认 / 升级进行中的目标版本 / 已替换后回滚或未确认的失败目标（`version` + `failed_at`） | 看门狗确认与回滚识别；仅回滚失败目标在冷却期内不再自动重装，进程重启后仍有效；均位于 `upgrade_state_dir`（默认即 `/var/lib/pierwave-agent`） |

| File | Contents | Purpose |
|---|---|---|
| `xray-applied.json` | `version`, `config_sha256`, `fingerprint`, managed-file paths + content hashes, `server_id`, `token_fingerprint`, `restart_pending` | Skip needless xray restarts when the config and process are healthy; remember a pending restart |
| `managed-files.json` | `files` (paths Agent has managed-written + content hashes), `server_id`, `token_fingerprint` | Safely remove stale certificates/private keys no longer in the desired state; legacy state dirs migrate from `xray-applied.json.files`, identity mismatches are discarded |
| `desired-state.json` | `version`, `forwards` (including tunnel specs), `nodes`, `server_id`, `token_fingerprint` | Restore local forwards / tunnels / DNAT and node limits while the master is unreachable; discard on identity mismatch |
| `traffic-state.json` | `boot_id`, `seq`, pending report (`deltas`, `reset`, snapshot), frozen queue, acknowledged baseline, token fingerprint, `server_id` | Replay unacknowledged traffic and continue the baseline after a process restart / upgrade; the pending entry is cleared on ack |
| `instance-id` | persistent Agent instance UUID (protocol 38, independent of the token) | `AgentHello.instance_id` for same-host dual-Agent conflict detection; reused across restarts |
| `upgrade-ok` / `upgrade-pending` / `upgrade-failed` | confirmed success / in-flight target version / failed target rolled back or unconfirmed after replacement (`version` + `failed_at`) | Watchdog confirmation and rollback detection; only a recorded rollback target suppresses reinstalling the same version during its cooldown, also after a process restart; all live in `upgrade_state_dir` (default `/var/lib/pierwave-agent`) |

`fingerprint` 覆盖 xray 配置与全部受管文件（按路径排序后计算，模式也参与）。
启动时先校验磁盘上的 xray 配置与受管文件哈希；被手工改过或删掉时整份缓存失效，
下一次期望态会重新收敛，避免把坏状态永久当成「已经应用」。
缓存损坏、目录只读等情况只 `warn`，不影响 Agent 启动。

**受管文件清理 / Managed-file cleanup.** `managed-files.json` 是跨版本的历史
清单：只有「清单里记录过 + 内容哈希仍一致 + 不是符号链接 + 普通文件 + 父目录
真实路径仍在允许根目录内 + 不在最新 Desired files 里」的旧路径才会被删除。
当前期望文件、外部文件、被用户替换过内容的文件、符号链接与越界路径都拒绝删除；
删除失败保留清单，等下一次成功 apply 重试。清理只在整轮 apply 成功（xray 校验、
重启/健康检查通过且不是 `restart_pending` 状态）后执行，apply 失败、回滚或
`restart_command` 为空时旧文件一律保留；旧清单缺失时从
`xray-applied.json.files` 迁移，token/server 不匹配则忽略，绝不据此删文件。

**Managed-file cleanup.** `managed-files.json` is a cross-version historical
manifest. A stale path is deleted only when it was recorded there, its content
hash still matches, it is a regular file (not a symlink), its parent resolves
inside an allowed root, and it is absent from the latest desired files. Current
desired files, unrelated external files, files replaced by the user, symlinks and
out-of-root paths are never deleted. Deletion failures keep the record for the next
successful apply. Cleanup runs only after the whole apply succeeds (xray validation
and restart/health checks passed, and not `restart_pending`); failed applies,
rollbacks and an empty `restart_command` keep old files untouched. A missing
manifest migrates from `xray-applied.json.files`; token/server mismatches discard
it and never delete anything.

两份缓存都记录 `server_id`（来自注册 Ack）与 `token_fingerprint`（token 的
SHA-256，**不存明文**）。加载时 token 指纹不匹配、或旧版本缓存没有身份字段，
整份缓存直接丢弃；同 token 但 Ack 返回的 `server_id` 不同，也会丢弃缓存并
清掉离线恢复的旧转发。禁止把上一个 token/服务器的转发规则带到新部署。

The `fingerprint` covers the xray config plus every managed file (sorted by path,
mode included). At startup the live config and files are hashed again; a manual
edit or deletion invalidates the cache so the next desired state is reapplied.
Corrupt caches or a read-only directory only log a warning and never block startup.

Both caches record `server_id` (from the registration ack) and `token_fingerprint`
(a SHA-256 of the token, never the plaintext). A cache with a different token
fingerprint, or a legacy cache without identity fields, is discarded at load. If
the token matches but the ack reports a different `server_id`, the cache is
discarded and offline-restored forwards are stopped. Forwarding rules from a
previous token / server are never carried into a new deployment.

`instance-id`（协议 38）是另一个持久文件：首次启动生成随机 UUID，文件 0600、目录
0700，重启沿用，与 token 无关。空文件或非法 UUID 会先备份为
`instance-id.corrupt-<unix_secs>[-N]` 再重建；读写失败记 error 并回退到进程级
随机实例身份（不阻断 Agent 启动）。Hello 的 `boot_id` 是当前进程的随机 UUID，
每次启动变化；`traffic-state.json` 里的 `boot_id` 仍是跨重启不变的流量幂等
身份，语义不变。

English: `instance-id` (protocol 38) is a separate persistent file, created with a
random UUID on first start (0600 file, 0700 directory), reused across restarts and
independent of the token. Empty files or invalid UUIDs are backed up as
`instance-id.corrupt-<unix_secs>[-N]` and regenerated; read/write failures log an
error and fall back to a per-process random instance id without blocking Agent
startup. `AgentHello.boot_id` is a fresh per-process random UUID on every start,
while `boot_id` in `traffic-state.json` remains the persistent traffic idempotency
identity.

## realm 进程模型与 worker 配置 / Realm process mode and worker configs

Agent 本地配置 `realm_process_mode` 默认是 `per_rule`：每条期望态 realm 规则
（按 `DesiredForward.id`）有独立的 worker 进程、配置、探针和退避。未提供或
空值按默认 `per_rule`；拼错等非法值会 `warn` 后回落 `per_rule`；显式
`realm_process_mode = "legacy"` 仍保留为回退（一份合并配置 + 一个进程），其
行为、`<state_dir>/realm.toml` 路径与按 rule id 的状态合并都不变；清理范围
见下文（只删 Agent 生成的文件）。
`realm_max_workers` 默认 32，0 按 1 处理。名额只计「占用中」的 worker：进程
活着（正在运行/首次启动）或刚准入、尚未尝试首次启动的 worker。启动失败或
退避中的 worker 仍留在 `workers` 里，保留规则、状态与 5s → 30s → 300s 退避并
继续参与重试，但不再占名额；`realm_max_workers=1` 时它不会阻止新规则准入。
名额被运行中/首次启动的 worker 占满时，失败 worker 到期的重试会延后（状态
不丢、绝不越限），等名额释放后再拉起。超限的新增规则写显式
`realm_max_workers=N` 错误状态，不静默退化；正常满载（名额都被运行中的
worker 占用）仍拒绝新规则。调低上限不会杀掉已在运行的 worker，只约束后续
准入与退避重试。

`per_rule` 的配置落在 `<state_dir>/realm/<sanitized-rule-id>-<fnv64>.toml`
（0600；rule id 的 `/`、`.`、空白等字节转成 `%XX` 再拼哈希，不能逃出该目录）。
期望态移除规则时先停 worker 再删该配置；`apply(&[])`/撤销/缺二进制时停掉
worker 并清掉 Agent 生成的 `<state_dir>/realm/*.toml`；Drop 与 SIGTERM 退出
路径同样同步 kill 记录的 worker PID 并清配置。`legacy` 仍只用
`<state_dir>/realm.toml`。**识别归属**：只有首行是
`# generated by pierwave-agent; do not edit（主控下发为准）` 的配置文件才属于
Agent；用户放在同目录/同路径的其它 `.toml`、未知文件与没有该生成头的文件
一律保留。legacy 在期望态清空、realm 未安装、render 校验失败或 transport
被拒绝时，停止进程的同时删除 Agent 生成的 `realm.toml`；`legacy → per_rule`
热切换、Drop 与 SIGTERM 退出路径也删除旧 legacy 文件（per_rule 启动时同样
清掉遗留的旧 legacy 文件）。删除失败只 `warn`，不影响 stop、状态上报或热
切换完成。

热切换：Agent 运行期每 5 秒（`WORKER_RETRY_TICK`）轮询主配置文件（连接时的
主循环 tick、断线重连退避期间也轮询），按内容哈希去重后只热应用
`realm_process_mode` 与 `realm_max_workers`。其它字段变化被忽略并 `warn` 一次
提示需重启 Agent；配置文件读不了或 TOML 解析失败时保留当前进程模型与上限，
并 `warn` 一次（同一内容/错误不重复刷屏），文件修好后按新内容生效。模式切换
按当前 `rules` 收敛：`legacy → per_rule` 先停旧单进程并等它释放端口，再按规则
建 workers（同时删掉旧的 Agent 生成 `realm.toml`）；`per_rule → legacy` 先停全部 worker、清
`<state_dir>/realm/*.toml`，再合并当前规则写 `<state_dir>/realm.toml` 起单个
进程。切换期间只重建 realm 连接，native / nftables / tunnel、心跳与流量上报
不受影响；不涉及数据库/协议。只改 worker 上限会立即重新评估此前被上限拒绝
的规则（额度允许时补上），不重启未变化的 worker。单个 worker 的失败、探针和
流量仍按 rule id 合并进状态，顺序与 legacy 一致。

English: the Agent-local `realm_process_mode` option defaults to `per_rule`
(one independent worker/config/probe/backoff per `DesiredForward.id`). Missing or
empty values mean `per_rule`; invalid values warn and fall back to `per_rule`;
explicit `legacy` remains a rollback with the unchanged merged
`<state_dir>/realm.toml` path and rule-id status merging; cleanup scope is
described below and only removes Agent-generated files.
`realm_max_workers` defaults to 32 (0 is treated as 1). A slot is held only by an
occupying worker: one whose process is alive (running / first start) or one just
admitted and not yet first-started. A worker that failed to start or is backing
off stays in `workers` with its rule, status and 5s → 30s → 300s backoff and
keeps retrying, but no longer holds a slot; with `realm_max_workers=1` it does
not block a new rule. When running/first-starting workers fill the limit, a due
retry of a failed worker is deferred (state preserved, never over the limit)
until a slot frees up. An over-limit new rule gets an explicit
`realm_max_workers=N` error status instead of silently falling back; normal
saturation (all slots held by live workers) still rejects new rules. Lowering the
limit does not kill already-running workers; it only gates future admissions and
backoff retries. Per-rule configs are
`<state_dir>/realm/<sanitized-rule-id>-<fnv64>.toml` (0600, `%XX`-encoded rule id
plus hash, unable to escape the directory); removing a rule stops its worker then
deletes its config, and empty-apply/revocation/missing-binary stops workers and
clears Agent-generated `<state_dir>/realm/*.toml`. Drop and SIGTERM paths also
kill recorded worker PIDs and remove configs. **Ownership:** only files whose
first line is `# generated by pierwave-agent; do not edit（主控下发为准）` belong
to the Agent; other `.toml` files in the same directory, unknown files and files
without that header are kept. On an empty desired state, a missing realm binary,
invalid rendered config or rejected transport, legacy mode stops the process and
also deletes the Agent-generated `realm.toml`; the `legacy → per_rule` hot
switch, Drop and SIGTERM paths remove the old legacy file too (per-rule startup
also cleans up a leftover legacy file). A delete failure only warns and never
blocks stop, status reporting or the hot switch.

Hot reload: while the Agent runs it polls the main config file every 5 seconds
(`WORKER_RETRY_TICK`, including during reconnect backoff), deduplicates by content
hash and hot-applies only `realm_process_mode` and `realm_max_workers`. Changes to
other fields are ignored with a one-time warning that an Agent restart is needed.
If the file is unreadable or TOML parsing fails, the current process mode and
limit are kept and a warning is logged once for the same content/error until the
file changes. A mode switch converges from the current `rules`: `legacy →
per_rule` stops the old single process (waiting for its port to be released) then
creates workers for the rules (also deleting the old Agent-generated `realm.toml`); `per_rule → legacy` stops every worker, clears
`<state_dir>/realm/*.toml`, merges the current rules into
`<state_dir>/realm.toml` and starts one process. Only realm connections are
rebuilt; native / nftables / tunnel, heartbeats and traffic reporting are
unaffected, with no database or protocol change. Changing only the limit
immediately re-evaluates previously rejected rules (admitting them when budget
allows) without restarting unchanged workers.

## 何时重启 xray / When xray restarts

收到期望态后，只有下列任一条件成立才重启：

1. 期望态版本比已应用版本新；
2. xray 配置 + 受管文件的指纹与缓存不同；
3. 磁盘上的 xray 配置哈希与缓存记录的 `config_sha256` 不同（手工改动）；
4. 没有可用缓存（首次启动 / 缓存损坏）；
5. 配置指纹一致，但 `stats_query_command` 健康检查失败（进程挂了 / API 不可达）；
6. 缓存记录了 `restart_pending`（上次因 `restart_command` 为空只写了配置）。

版本相同且指纹一致时，先做一次轻量健康检查；健康才只重新对齐转发、隧道、
DNAT 与 tc 规则，**不 restart xray**，已有连接保持不断。健康检查失败只把本轮
降级为「重新应用 + 重启」，**不会改配置指纹、也不会被当成配置变更**，日志会
明确写出原因。进程重启后从 `xray-applied.json` 恢复版本与指纹，因此 Agent
自身重启也不会无条件重启 xray。

After a desired state arrives, xray restarts if any of these holds: the version is
newer; the config + managed-file fingerprint changed; the live config hash no
longer matches the cached one; no usable cache exists; the fingerprint matches but
the `stats_query_command` health check fails (process gone / API unreachable); or
the cache carries `restart_pending` (the previous apply wrote the config with an
empty `restart_command`).

When version and fingerprint match, the Agent first runs a lightweight health
check. Only a healthy process skips the restart and re-aligns forwards / tunnels /
DNAT / tc, so existing connections stay alive. A failed health check only downgrades
this round to "reapply + restart"; it never changes the config fingerprint and is
not treated as a config change. The log states the reason explicitly. The version
and fingerprint are loaded from `xray-applied.json` on process start.

## xray systemd unit 名 / xray systemd unit name

`xray_unit`（默认 `xray`，空值 / 纯空白回落 `xray`）决定心跳的 `xray_running`、
`stats_query_command` 为空时 `require_process_running` 与看门狗健康回退执行的
`systemctl is-active <unit>`，以及 stop / restart 流程相关的单元判断。
`restart_command` 与 `xray_stop_command` 是完整命令行（默认分别是
`systemctl restart xray` / `systemctl stop xray`），**不会**自动跟随
`xray_unit`：自定义 unit（例如 `xray@node`）时必须同时把这两个命令改成对应
unit，否则心跳看的是新 unit，真正重启 / 停服仍会操作默认 `xray`。默认
`xray_log_command` 也是 `journalctl -u xray ...`，需要采集自定义 unit 日志时
一并修改。默认配置下所有行为与之前完全一致。

`xray_unit` (default `xray`; an empty or whitespace-only value falls back to
`xray`) controls the heartbeat `xray_running` field, the
`systemctl is-active <unit>` fallback used by `require_process_running` and the
watchdog when `stats_query_command` is empty, and the unit checks in the
stop / restart flows. `restart_command` and `xray_stop_command` are complete
command lines (defaults `systemctl restart xray` / `systemctl stop xray`) and do
**not** follow `xray_unit` automatically: a custom unit (for example
`xray@node`) also requires those two commands to target the same unit, otherwise
the heartbeat checks the new unit while the actual restart / stop still acts on
the default `xray`. The default `xray_log_command` also uses `journalctl -u xray
...`; change it as well if you need logs from a custom unit. Defaults keep the
previous behavior unchanged.

## 重启后的健康检查、超时与回滚 / Health check, timeouts and rollback

`restart_command` 的退出码只说明 systemd（或其它服务管理器）接受了动作，不代表
xray 真的可用。重启成功后用 `stats_query_command`（默认
`xray api statsquery --server=127.0.0.1:10085`）做健康检查。

健康检查预算可配，默认不是旧的「总共 1.2s」：

| 配置项 / Key | 默认 / Default | 含义 / Meaning |
|---|---|---|
| `restart_timeout_secs` | `60` | 重启命令（以及配置校验命令）的硬超时；超时杀进程并按失败回滚 / hard timeout for restart + config validation |
| `health_check_attempts` | `5` | 最多尝试次数 / maximum attempts |
| `health_check_interval_ms` | `300` | 两次尝试之间的间隔 / delay between attempts |
| `health_check_timeout_ms` | `2000` | **单次**健康检查命令的超时 / timeout for one probe |
| `health_check_startup_grace_ms` | `5000` | StartupGrace 下端口不可达时的**最小总宽限窗口**；0 = 关闭最小窗口、只按 attempts × interval / minimum total startup-grace window for an unreachable port; 0 disables it |

默认窗口取决于 stats API 端口是否可达（都可在 `config.toml` 调整）：

- 端口不可达且健康命令能解析出 `--server`：启动宽限下每次只做 300ms TCP
  探测、不运行命令，按 `health_check_attempts` / `health_check_interval_ms`
  重试；attempts 用完后如果还没到 `health_check_startup_grace_ms`（默认
  5000ms），仍每 `health_check_interval_ms` 重试 TCP 探测，到窗口结束才最终
  失败（`unreachable`，`attempts` 为实际尝试次数）。有效窗口是
  `max(attempts × interval, startup_grace)`：默认 5 次 / 300ms 时本机连接被
  拒绝约 **5s** 失败（旧命令路径约 10s），不再是上一轮的约 1.2–2.7s。
  窗口内端口一旦打开就改走原命令的 attempts / timeout 检查。慢机可调大
  `health_check_startup_grace_ms`（默认 5000ms，至少 5s 的慢启动不会再被
  2–3s 误判回滚），或调大 `health_check_attempts` /
  `health_check_interval_ms`。`health_check_startup_grace_ms = 0` 表示关闭
  最小窗口、只按 attempts × interval 失败（旧行为）；每次探测仍只等 300ms。
- 端口可达但原命令本身慢 / 卡住：每次命令仍受 `health_check_timeout_ms`
  （默认 2000ms）约束，总窗口约 `5×2s + 4×300ms ≈ 11.2s`；需要更久时调大
  `health_check_timeout_ms` 或 `health_check_attempts`。任何一次命令超时都按
  失败处理，不会无限阻塞心跳。

`stats_query_command` 为空时跳过探测并 `warn`。

健康失败有稳定分类：`connection refused`（进程 / API 端口没在监听）、
`unreachable`（Agent 自己的 TCP 探测失败，或探针输出里的 `failed to dial`）、
`timeout`（单次探针超时）与 `other`，最终错误都会写出 `分类 / kind`。

**恢复探测（看门狗 / 配置未变时的启动恢复探测）** 在运行健康命令前，会先从命令
里解析 stats API 地址（`--server=<host:port>` 或 `--server <host:port>`，支持
`[::1]:10085` 与裸 IPv6 字面量），由 Agent 自己做一次 **300ms** 的 TCP connect：
拒绝或超时立即按 `unreachable` 快速失败（`attempts=1`，不执行原命令），端口能
连上才继续运行原健康命令。真实的 Xray 26.11 在端口没人监听时要约 3s 才输出
`failed to dial 127.0.0.1:10085`（不含 connection refused），超过单次 2s 探针
超时；现在不会等它。命令里解析不到 `--server` 地址（包括
`PIERWAVE_HEALTH_CHECK_COMMAND` 覆盖成 `true` 等无该参数的命令）或主机名解析
失败时不做 TCP 探测，保留原命令路径，但输出里的 `failed to dial` 同样归为
`unreachable`，恢复模式一样立即失败。**启动宽限（重启 / 应用之后的健康检查）
也先做同样的 300ms TCP 探测**：端口不可达时不执行原命令；attempts /
interval 用完后仍继续探测到 `health_check_startup_grace_ms`（默认 5000ms）
结束才失败（`unreachable`、`attempts` 为实际次数）。端口可达才运行原命令，
`connection refused` / `failed to dial` / `timeout` 等失败仍按原 attempts /
timeout 重试，不再叠加最小窗口。**Recovery（看门狗 / 配置未变时的恢复探测）
不受这个窗口影响**，仍 attempts=1 快速失败。这样刚启动还没监听 API 的 xray
至少有 5s 宽限，默认 refused 失败约 5s（仍快于旧命令路径的约 10s）。

**看门狗**与**配置未变时的恢复探测**（心跳/重连发现已应用但进程不可用）遇到
`connection refused` 或 `unreachable` 时只探一次就立即进入重启 / 重新应用，
不再等满 `health_check_attempts`（默认省掉后续约 8.8s）；`timeout` 与其它失败
仍按 `health_check_attempts` 重试。

A zero exit status from `restart_command` only means the service manager accepted
the request. After a successful restart the Agent probes `stats_query_command`
(default `xray api statsquery --server=127.0.0.1:10085`).

The health-check budget is configurable and is no longer the old 1.2s total:

| Key | Default | Meaning |
|---|---|---|
| `restart_timeout_secs` | `60` | Hard timeout for the restart command (and config validation); a timeout kills the child and rolls back |
| `health_check_attempts` | `5` | Maximum attempts |
| `health_check_interval_ms` | `300` | Delay between attempts |
| `health_check_timeout_ms` | `2000` | Timeout for one probe |
| `health_check_startup_grace_ms` | `5000` | **Minimum total startup-grace window** for an unreachable stats port under StartupGrace; 0 disables it and uses only attempts × interval |

The default window depends on whether the stats API port is reachable (both
settings live in `config.toml`):

- Unreachable port with a parseable `--server`: during startup grace each attempt
  only does the 300ms TCP probe and skips the command, retrying
  `health_check_attempts` times with `health_check_interval_ms` between attempts.
  Once attempts are exhausted, an unreachable port is still re-probed every
  `health_check_interval_ms` until `health_check_startup_grace_ms` (default
  5000ms) ends (final kind `unreachable`, `attempts` is the real count). The
  effective window is `max(attempts × interval, startup_grace)`: with defaults
  5 attempts / 300ms a local connection refused fails at about **5s** (the old
  command path took about 10s), not the ~1.2–2.7s of the previous round. As soon
  as the port opens inside the window, the original command's attempts / timeout
  checks apply. On slow hosts raise `health_check_startup_grace_ms` (a 2–3s Xray
  start is no longer misjudged), or `health_check_attempts` /
  `health_check_interval_ms`. `health_check_startup_grace_ms = 0` disables the
  minimum window (attempts × interval only), and each probe still waits at most
  300ms.
- Reachable port but a slow / stuck command: each command still has
  `health_check_timeout_ms` (default 2000ms), so the total window is about
  `5×2s + 4×300ms ≈ 11.2s`; increase `health_check_timeout_ms` or
  `health_check_attempts` if needed. Any timeout counts as a failure and never
  blocks the heartbeat indefinitely.

An empty `stats_query_command` skips the probe with a warning.

Health failures carry a stable classification: `connection refused` (no process / API
listener), `unreachable` (the Agent's own TCP probe failed, or the probe
output says `failed to dial`), `timeout` or `other`; the final error includes
`分类 / kind`.

**Recovery probes (watchdog and the unchanged-config recovery probe)** first parse
the stats API address from the health command (`--server=<host:port>` or
`--server <host:port>`; bracketed and bare IPv6 literals are supported) and run
their own **300ms** TCP connect before the health command. A refused or timed-out
connect fails immediately as `unreachable` with `attempts=1` and does not run the
original command; only a reachable port proceeds to the command. Real Xray 26.11
takes about 3s to print `failed to dial 127.0.0.1:10085` (without
`connection refused`) when nothing listens, past the 2s single-probe timeout; that
wait is gone. When no `--server` can be parsed (including when
`PIERWAVE_HEALTH_CHECK_COMMAND` overrides it with something like `true` that has
no such argument) or a hostname does not resolve, no TCP probe is done: the
original command path stays, but `failed to dial` in its output is still
`unreachable` and recovery still fails immediately. **The startup grace check
after a restart / apply also does the same 300ms TCP probe**: an unreachable port
skips the command; after attempts / interval are exhausted it keeps probing until
`health_check_startup_grace_ms` (default 5000ms) ends (final kind `unreachable`,
`attempts` the real attempt count). Only a reachable port runs the command, whose
`connection refused` / `failed to dial` / `timeout` failures still retry for all
attempts within the original command timeout budget — the minimum window is not
added on top. **Recovery (watchdog / unchanged-config probe) ignores this
window** and still fails fast with attempts=1. A just-started xray now has at
least a 5s grace window, and the default refused window is about 5s (still
faster than the old ~10s command path).

The **watchdog** and the **recovery probe when the applied config is unchanged**
(a heartbeat / reconnect finds the applied process unavailable) fail on the first
`connection refused` / `unreachable` attempt and immediately restart / reapply,
instead of waiting through all `health_check_attempts` (about 8.8s by default);
`timeout` and other failures still retry up to `health_check_attempts`.

健康检查失败（或 restart 本身失败 / 超时）时：

1. 把线上配置恢复成上一版（没有上一版则删除新写入的文件）；
2. 用恢复后的配置**再 restart 一次**（同样受 `restart_timeout_secs` 约束）；
3. 再跑一次健康检查；
4. `ApplyResult` 返回 `ok = false`，错误信息分别列出「原始失败 / 文件回滚 /
   回滚后重启 / 回滚后健康检查」的结果。

On a failed health check (or a failed / timed-out restart) the Agent restores the
previous config (or removes the new file when there was none), restarts again under
the same `restart_timeout_secs`, re-runs the health check, and reports `ok = false`
with each step's outcome. A runtime failure is never reported as success.

### 失败详情：xray stderr 与最近日志 / Failure details: xray stderr and recent log

`ApplyResult.error` 一直复用现有字符串字段：本次不新增协议字段、不升
`PROTOCOL_VERSION`。具体原因直接写进这条字符串，主控原样落库 / 返回 / 展示：

- **校验**：`xray_test_command` 的 stdout / stderr 合并、去 ANSI 后带在「校验
  失败」里，例如端口绑定失败、证书解析失败、`invalid config`。单条命令输出上限
  2KB；超长时保留开头和末尾并标注「已截断」。
- **启动 / 健康检查**：`restart_command`、`stats_query_command` 的 stdout /
  stderr 同样带上。若仅看这些仍无法定位根因（`systemctl restart xray` 往往只有
  一句 job failed），Agent 再执行 `xray_log_command`，把 xray unit 日志末尾附在
  失败原因后面。
- **采集边界**：日志只取末尾 30 行；UUID、≥32 位连续十六进制串、`Bearer` token
  与 PEM 私钥块会脱敏，单段日志截断到 1KB；xray 失败路径上整条
  `ApplyResult.error` 上限 4KB（保留开头与结尾，中间截断）。采集命令有 10s
  独立超时；命令留空、不存在、失败或无输出时静默跳过，不覆盖原始失败原因，
  也不影响现有回滚、已应用缓存与主控重试语义。
- **成功路径**：不执行日志采集，`ApplyResult.error` 为 `null`。

| 配置项 / Key | 默认 / Default | 含义 / Meaning |
|---|---|---|
| `xray_log_command` | `journalctl -u xray -n 30 --no-pager -o cat` | 失败时采集最近 xray 日志的命令；留空 = 关闭 / command that collects recent xray logs on failure; empty disables it |

English: `ApplyResult.error` reuses the existing string field; there is no new
protocol field and no `PROTOCOL_VERSION` bump. On validation failure the
`xray_test_command` stdout/stderr is merged, ANSI-stripped, capped at 2KB and
included in the error (retaining head and tail when truncated), so port bind
failures, certificate parse errors and `invalid config` reach the master and UI.
`restart_command` / `stats_query_command` output is included the same way. When
that is still not enough, the Agent runs `xray_log_command` (default
`journalctl -u xray -n 30 --no-pager -o cat`) and appends the log tail after the
failure reason. Only the last 30 lines are used; UUIDs, runs of 32+ hex digits,
`Bearer` tokens and PEM private-key blocks are redacted, the log is capped at
1KB, and on xray failures the whole `ApplyResult.error` is capped at 4KB (head +
tail kept, middle dropped). Log capture has its own 10s timeout and is silently
skipped when the command is empty, missing, fails or produces no output; it
never masks the original error or changes rollback, the applied-config cache or
master retries. A successful apply does not run log capture and reports a
`null` error.

### 失败回滚前先上报（第八轮）/ Early ApplyResult before rollback (round 8)

健康检查失败后还要「恢复旧配置 → 再重启 → 再健康检查」，默认会再拖十几秒；
主控写路径等待 `ApplyResult` 的窗口默认 30 秒（旧默认 8 秒，可用
`PIERWAVE_APPLY_ACK_TIMEOUT_MS` 覆盖），旧阈值下等回滚完成才报失败
会被判成「等待确认 / pending」。因此 xray 应用失败时 Agent 会先在**开始回滚前**
发一条失败 `ApplyResult`（同 `version`、`ok=false`），`await` 发送完成后才执行
回滚；回滚结束后仍照常发原来的最终结果（同 `version`、`ok=false`，带「原始失败 /
文件回滚 / 回滚后重启 / 回滚后健康检查」）。

- **触发点**：`apply_xray_attempt` 判定失败时（校验 / 写临时配置 / 备份 / 替换 /
  重启 / 健康检查 / 未重启进程健康检查），以及真正调用 `rollback_xray` 之前。
  校验等无需回滚的失败同样先发早期结果，随后紧跟最终结果。
- **早期 error 格式**：稳定前缀 `[agent.apply.early]` + 双语阶段（例如
  `阶段 / stage: 健康检查 / health-check`）+ 原始失败详情（xray stderr / 探测
  命令输出）。**不带**尚未执行的回滚结论；日志采集（`xray_log_command`，独立
  10s 超时）也放在回滚阶段，不阻塞早期上报。
- **成功路径不变**：只发一条 `ok=true`、`error=null`，绝不产生早期失败；同版本
  重放（指纹一致且健康）也只回一条 `ok`。
- **失败后语义不变**：回滚仍会执行，失败仍不写 `xray-applied.json`，同一版本
  再次下发仍会重新走完整 apply；回滚完成仍发最终失败结果。
- **协议不变**：仍只复用 `ApplyResult.error` 字符串，不加字段、不升
  `PROTOCOL_VERSION`。一次失败的收敛可能对应同 `version` 的两条 `ApplyResult`
  （先早期失败、后最终失败），成功仍是一条 `ok`。

主控配合点（本 lane 不改 master）：

- `apply_and_confirm` 收到第一条匹配 `version` 的失败事件就应立即返回
  `applied=false` / `apply_error=...`，不要等 `ok`（当前实现已如此）。
- 同一 `(server_id, version)` 的后续最终失败事件是同一次收敛的补充（更完整的
  回滚说明）：建议按「同版本更新 / 忽略重复」处理，不要重复触发通知、重试或
  写循环；旧版本的迟到结果不要覆盖更新版本的状态（按 `apply_version` 守卫）。
- 可用 `[agent.apply.early]` 前缀区分「回滚前失败」与最终结果。

English: after a failed health check the Agent still restores the old config,
restarts again and re-checks health — by default that adds well over ten seconds,
while the master write path now waits 30s by default for an `ApplyResult`
(previous 8s default; override with `PIERWAVE_APPLY_ACK_TIMEOUT_MS`);
reporting only after rollback therefore used to end as "waiting for
confirmation / pending". On xray apply failure the Agent now first sends a failed
`ApplyResult` (same `version`, `ok=false`) **before starting rollback**, awaits
that send, and only then rolls back. After rollback it still sends the original
final result (same `version`, `ok=false`, with "original failure / file rollback /
restart after rollback / health check after rollback").

- **Trigger points**: whenever `apply_xray_attempt` determines a failure
  (validate / write-temp / backup / replace / restart / health-check /
  health-check without restart) and immediately before `rollback_xray` runs.
  Validation and other failures that need no rollback also report early, followed
  by the final result.
- **Early error format**: the stable prefix `[agent.apply.early]`, a bilingual
  stage (e.g. `阶段 / stage: 健康检查 / health-check`), and the original failure
  detail (xray stderr / probe command output). It does **not** include rollback
  conclusions that have not run yet. Log collection (`xray_log_command`, which has
  its own 10s timeout) also happens during rollback, so it cannot delay the early
  report.
- **Success path unchanged**: exactly one `ok=true`, `error=null`; never an early
  failure; replaying the same healthy version still returns one `ok`.
- **Failure semantics unchanged**: rollback still runs, a failed apply still does
  not write `xray-applied.json`, replaying the same version still runs a full
  apply, and the final failure result is still sent after rollback.
- **Wire protocol unchanged**: only the existing `ApplyResult.error` string is
  reused; no field is added and `PROTOCOL_VERSION` is not bumped. One failed
  convergence may produce two `ApplyResult`s for the same `version` (early failure
  then final failure); success is still one `ok`.

Master cooperation (this lane does not modify master):

- `apply_and_confirm` should return as soon as it receives the first failed event
  for the matching `version` (`applied=false` / `apply_error=...`), without
  waiting for `ok` (it already does).
- A later final failure for the same `(server_id, version)` is an update to the
  same convergence (with fuller rollback details): treat it as a same-version
  update / ignore the duplicate for notifications, retry counters or write loops,
  and do not let a late result for an old version overwrite a newer version's
  state (guard by `apply_version`).
- The `[agent.apply.early]` prefix distinguishes the pre-rollback failure from the
  final result.

### 入站端口预检（第九轮）/ Inbound port preflight (round 9)

坏节点端口已被外部进程占用时，旧流程仍会写配置 → 重启 xray → 健康检查失败 → 回滚
再重启，每次应用都会把已有节点打断。现在 `apply_state_with_reporter` 一开头
（**写任何受管文件、xray 配置或重启 xray 之前**）先预检 `DesiredState.xray` 的入站
监听端口：

- 解析 `inbounds[].listen`（缺省 / 空 = `0.0.0.0`；支持 IPv4 / IPv6 字面量及
  `[::]` 写法）与 `port`（数字或 `"443"` / `"443,8443"` / `"443-445"` 字符串）；
  `settings.network` 含 `udp` 时另外检查 UDP，缺省只有 TCP。API 入站
  （`tag: "api"`，默认 `127.0.0.1:10085`）也是普通 inbound，同样解析与检查。
- 旧配置从当前 `xray_config_path` 读取（缺失 / 无法解析时视为没有旧端口）。新配置
  与旧配置**同端口、同传输层**的监听跳过：那是当前 xray 自己占着的（旧配置
  `listen` 为 `0.0.0.0`、新配置为 `127.0.0.1`，或 IPv6 地址改变，也按
  `port + transport` 跳过，不能按地址比较，否则必误报）。只对旧配置没有的
  `port + transport` 尝试 `TcpListener::bind` / `UdpSocket::bind`（绑定入站实际的
  `listen` 地址），成功或失败都立即 drop 释放。
- 绑定失败立即返回错误，**不**写临时 / 线上配置、不备份、不重启、不执行
  `apply_files`、不回滚：运行中的 xray 与旧节点不受影响。错误带稳定 ASCII 标记
  `[agent.apply.port_preflight]`、端口、传输层、地址和 `address in use`（其它 bind
  失败也按端口无法绑定提前失败，保留系统错误文本）。
- **第二次预检（收窄 TOCTOU）**：第一次预检之后，`apply_files`、序列化、写
  临时配置和 `xray test` 校验仍可能耗时。在 `apply_xray_attempt` 真正备份 /
  替换 / 重启之前（临时配置已写、校验已通过）用**此刻磁盘上的旧配置**（还没
  被覆盖）与同一份新配置再调用一次 `preflight_path`：旧配置仍占着的同
  `(port, transport)` 一样跳过，不会把当前运行端口误报成冲突。仍发现
  `AddrInUse` 时删除本次暂存的 `*.new.json` 临时配置并立即失败（阶段
  `PortPreflight`），不备份、不替换、不重启、不回滚，线上配置与旧节点保持
  原样；错误仍带 `[agent.apply.port_preflight]` 标记并走现有的早期 + 最终
  `ApplyResult`。正常路径会多过一次预检后照常重启。
- 失败仍走现有 `ApplyResult`：先发 `[agent.apply.early]` 早期失败
  （`阶段 / stage: 端口预检 / port preflight`），再发最终失败，两者都带
  `port_preflight` 标记；不写 `xray-applied.json`，同一版本重发仍会重新预检。
- **竞态剩余**：第二次预检把检查推进到替换 / 重启前，但两次预检都**没有消除**
  竞态——探测 socket 释放到 xray 真正 bind 之间仍存在极小的时间差（TOCTOU），
  端口仍可能在这最后一刻被别的进程抢走；此时预检通过，仍走原来的校验 / 重启 /
  健康检查失败回滚路径，最坏仍会中断一次。预检只覆盖能确定性发现的冲突：旧配置
  不可读或已过期时会被当成没有旧端口（若端口确由运行中的 xray 占用会报占用），
  解析不了的 `listen` 地址告警后跳过，按 `port + transport` 跳过也可能漏掉
  「旧配置只监听旧地址、新地址上另有进程」的冲突。它不能替代 xray 自己的校验与
  健康检查。

主控按错误里的 `port_preflight` 标记（或 `address in use` 文本）判定确定性失败、不自动
重试；协议字段不变。测试覆盖：外部占用新端口时不写配置 / 不重启 / 旧监听仍可连接；
当前同端口（含地址变化与 API 10085）不误报；空闲新端口通过并释放探测绑定；UDP 与
API 端口；第一次预检通过后由测试 hook 在两次预检之间占住端口（第二次预检冲突）
时不备份 / 不替换 / 不重启、清理暂存临时配置且旧配置与旧节点保持可用；正常路径
照常重启；错误含端口与 `address in use`。

English: when a bad node's port is already held by another process, the old flow
still wrote the config, restarted xray, failed health, rolled back and restarted
again — interrupting existing nodes on every apply. `apply_state_with_reporter`
now preflights the inbound listeners of `DesiredState.xray` at the very beginning
(**before writing any managed file or xray config, and before restarting xray**):

- Parse `inbounds[].listen` (missing / empty = `0.0.0.0`; IPv4 / IPv6 literals and
  `[::]` included) and `port` (number or `"443"` / `"443,8443"` / `"443-445"`
  string). `settings.network` containing `udp` additionally checks UDP; the
  default is TCP only. The API inbound (`tag: "api"`, default `127.0.0.1:10085`)
  is an ordinary inbound and is parsed and checked too.
- The old config is read from the current `xray_config_path` (missing or
  unparsable = no old ports). New listeners on the same **port and transport**
  as the old config are skipped: the running xray already holds them (old
  `listen` `0.0.0.0` vs new `127.0.0.1`, or an IPv6 address change, are also
  skipped by `port + transport`; comparing addresses would always false-positive).
  Only `port + transport` pairs not in the old config are probed with
  `TcpListener::bind` / `UdpSocket::bind` on the inbound's actual `listen`
  address, and the socket is dropped immediately on success or failure.
- A failed bind returns an error immediately and does **not** write temp or live
  config, take a backup, restart, run `apply_files` or roll back: the running
  xray and old nodes are untouched. The error carries the stable ASCII marker
  `[agent.apply.port_preflight]`, the port, transport, endpoint and
  `address in use` (other bind failures also fail early as "cannot bind",
  keeping the OS error text).
- **Second preflight (narrows TOCTOU)**: after the first preflight,
  `apply_files`, serialization, writing the temp config and the `xray test`
  validation can still take time. Immediately before `apply_xray_attempt`
  really takes a backup / replaces / restarts xray (temp config written and
  validated), call `preflight_path` again with the **old config currently on
  disk** (not overwritten yet) and the same new config: `(port, transport)`
  pairs still held by the old config are skipped exactly as before, so the
  currently running ports are not reported as conflicts. If `AddrInUse` is
  still found, delete this attempt's staged `*.new.json` temp config and fail
  immediately (stage `PortPreflight`) without a backup, replacement, restart
  or rollback: the live config and old nodes stay untouched, and the error
  keeps the `[agent.apply.port_preflight]` marker and the existing early +
  final `ApplyResult`. The normal path runs the extra preflight and restarts
  as usual.
- Failure uses the existing `ApplyResult`: an `[agent.apply.early]` early failure
  (`阶段 / stage: 端口预检 / port preflight`) followed by the final failure, both
  carrying the `port_preflight` marker; `xray-applied.json` is not written and
  replaying the same version preflights again.
- **Residual race**: the second preflight moves the check up to just before
  replacement / restart, but **neither preflight eliminates** the race — there
  is still a tiny TOCTOU window between dropping the probe socket and xray
  really binding, in which another process can take the port; the preflight
  then passes and the ordinary validate / restart / health-check rollback path
  still runs (at worst one interruption). The preflight only catches
  deterministic conflicts: an unreadable or stale old config looks like "no
  old ports" (if a running xray really holds the port it is reported as in
  use), unparsable `listen` addresses are skipped with a warning, and skipping
  by `port + transport` can miss "old config listens on one address, another
  process holds a different address of the same port". It does not replace
  xray's own validation and health check.

The master treats errors containing `port_preflight` (or `address in use`) as
deterministic and does not auto-retry; the wire protocol is unchanged. Tests
cover: an externally occupied new port writes nothing, restarts nothing and the
old listener stays connectable; a port currently used by xray (including address
changes and API 10085) is not reported; a free new port passes and the probe
binding is released; UDP and API ports; the error carries the port and
`address in use`; with a test hook grabbing the port between the two preflights
(first passes, second conflicts) nothing is backed up / replaced / restarted,
the staged temp config is cleaned up and the old config plus old node stay
usable; the normal path still restarts.

### 预检失败也应用转发（第十四轮）/ Forward changes applied on preflight failure (round 14)

xray 入站端口预检失败时，旧流程在 `apply_state_with_reporter` 里提前返回，
`forwards.apply` 根本不会执行：主控已经删除 / 更新了转发（接口返回 200
`applied=false`），Agent 的旧监听却仍然占着端口，只有手动再应用才会消失。
现在预检失败路径会**先按新的 `DesiredState.forwards` 收敛独立转发引擎**
（native / realm / nftables / tunnel，含删除与更新），并把这次期望态写进本地
`desired` 缓存（离线启动恢复也能恢复转发），然后才返回失败结果。xray 配置、
受管文件、重启与回滚仍不触碰，运行中的旧 xray 节点不受影响。

失败结果仍是 `ok=false`（不谎报全部成功，协议不变），错误文本追加稳定标记
`[agent.apply.forwards_applied]` 与双语说明「转发变更已应用（与 xray 无关，
xray 仍失败）」。`apply_files` 失败仍是整轮直接失败、不改动转发状态（realm
证书路径依赖尚未落盘的受管文件），保持既有语义。测试：旧转发监听建立后，
新 xray 配置因占用端口预检失败，同时期望态删除该转发 → 失败结果带
`port_preflight` 与 `[agent.apply.forwards_applied]`、状态里不再有该转发、旧
监听端口已不可连接，且线上 xray 配置未被改写。

English: when the xray inbound port preflight failed, the old flow returned from
`apply_state_with_reporter` early and never ran `forwards.apply`: the master had
deleted / updated a forward (the write API returned 200 `applied=false`), but the
Agent's old listener still held the port until a manual re-apply. The preflight
failure path now first converges the independent forward engines
(native / realm / nftables / tunnel, including removals and updates) to the new
`DesiredState.forwards`, and caches this desired state locally (so offline
startup restore also brings the forwards back), before returning the failure
result. The xray config, managed files, restart and rollback are still untouched,
so running old xray nodes are unaffected.

The result is still `ok=false` (it must not claim full success; the wire protocol
is unchanged) and the error text appends the stable marker
`[agent.apply.forwards_applied]` plus a bilingual note that forward changes were
applied independently of xray while xray still failed. An `apply_files` failure
still fails the whole round without touching forward state (realm certificate
paths depend on managed files that were not written), preserving the existing
semantics. Test: after an old forward listener is established, a new xray config
fails preflight on an occupied port while the desired state removes that forward
→ the failure carries `port_preflight` and `[agent.apply.forwards_applied]`, the
status no longer contains the forward, the old listen port is closed, and the
live xray config is unchanged.

## 周期看门狗 / Periodic watchdog

只在下发期望态或心跳时检查不足以覆盖「xray 被外部杀掉」：没有新配置就不会
apply，断线时也没有心跳。Agent 进程启动后有一个独立看门狗，默认每 5 秒检查
一次 xray：

| 配置项 / Key | 默认 / Default | 含义 / Meaning |
|---|---|---|
| `xray_watchdog_enabled` | `true` | 是否允许看门狗自动拉起 xray；`false` = 显式关闭 / allow the watchdog to bring xray back; `false` disables it |
| `xray_watchdog_interval_ms` | `5000` | 检查间隔（毫秒）；`0` = 关闭 / check interval in ms; `0` disables |

启动时看门狗**只认本 Agent 自己写下的已应用清单** `state_dir/xray-applied.json`：
它在成功 apply 后以同目录临时文件 + fsync + rename 原子落盘，含
`token_fingerprint`、`server_id`、`version`、xray 配置哈希与全部受管文件哈希。
启动判定必须同时满足：token 指纹与当前 token 一致、`server_id` 非空、`version`
大于 0，且磁盘上的 xray 配置与受管文件哈希仍与清单一致；满足才**直接启用**
看门狗（Agent 进程重启、尤其主控不可达时，xray 被杀后下一个周期会按受管配置
重启，不必等首份期望态）。

**只看 `xray_config_path` 是否存在非空文件不够**：它可能是主机原有的官方 Xray
配置或其它第三方配置，没有 Agent 的 stats API 入站，看门狗会把「健康检查失败」
当成进程故障反复重启用户的 Xray。因此仅有未知/第三方非空配置（缓存缺失、token
不匹配、缺服务器/版本、磁盘哈希漂移或配置为空）时一律不启用，内部开关保持
false，刚纳管、节点还没建、或 apply 失败回滚时也不会去重启 xray；等首次成功
apply 写下清单后才置 true。主控撤销会删除受管配置并清空清单/缓存，重启后判定
仍为 false；重新配对成功后第一次 apply 重写清单，看门狗随 apply 成功恢复启用。
连续不健康 / 重启失败按 `5s → 30s → 5min` 退避，任何一次健康检查通过后重置回
正常周期。

看门狗的前置探测属于恢复探测：先按 `stats_query_command` 的 `--server` 地址做
300ms TCP 探测，拒绝 / 超时或输出 `connection refused` / `failed to dial`
（unreachable）都只尝试一次便立即执行 `restart_command`；`timeout` 或其它失败
仍按 `health_check_attempts` 重试。重启后的复查使用启动宽限（同样先做 300ms
TCP 探测：端口不可达按 attempts / interval 重试满，端口可达才运行原命令）。

检查沿用 `stats_query_command`（为空时退回 `systemctl is-active <xray_unit>`，默认
`xray`）。不健康时
直接执行既有 `restart_command`（受 `restart_timeout_secs` 约束），然后再次健康检查；
不写配置、不改指纹，也不回滚——磁盘上的配置已经是上次成功应用的版本。看门狗与
`apply_state` 共用一把异步锁，不会同时 restart；主控撤销服务器时先关闭看门狗并
等锁，再停 xray、删除受管配置并清空缓存，因此撤销后不会被看门狗重新拉起；
即便随后进程重启，启动判定也因无缓存/无配置而为 false。测试可把间隔调到几十
毫秒并注入假的健康 / 重启脚本。

流量采样（`TrafficSampler`）复用同一 `--server` 解析和 300ms TCP 探测；每次
`statsquery` 还受 `stats_query_timeout_ms`（默认 `2000`，0 按默认处理）超时保护。
端口不可达、探测超时或命令超时都按采样失败跳过本轮：不推进基线、不产生
pending、不丢已有 pending / 冻结快照。

**有意停机**：看门狗只看 xray 是否健康，不区分「崩溃」和运维手动
`systemctl stop xray`。需要维护窗口时显式设置 `xray_watchdog_enabled = false`
（或 `xray_watchdog_interval_ms = 0`）后再停服；否则手动停机也会被视为故障并在
下一个周期被 `restart_command` 拉起。主控撤销/停服走的是内部停用开关（`active`
置 false），不依赖配置关闭。

When checks only run on desired-state delivery or heartbeat, killing xray
externally is never noticed: no new desired state means no apply, and a
disconnected agent has no heartbeat. The Agent process therefore runs an
independent watchdog, checking xray every 5 seconds by default:

| Key | Default | Meaning |
|---|---|---|
| `xray_watchdog_enabled` | `true` | Allow the watchdog to bring xray back; `false` disables it |
| `xray_watchdog_interval_ms` | `5000` | Check interval in ms; `0` disables |

At startup the watchdog trusts **only the Agent-written applied manifest**
`state_dir/xray-applied.json`: after a successful apply it is persisted atomically
via a same-directory temp file + fsync + rename, recording `token_fingerprint`,
`server_id`, `version`, the xray config hash and every managed-file hash. The
watchdog is **enabled immediately** only when the token fingerprint matches the
current token, `server_id` is non-empty, `version` is greater than 0, and the live
xray config plus managed files still match the manifest. With that, after an Agent
process restart (especially while the master is unreachable) a killed xray is
restarted on the next cycle from the managed config on disk, without waiting for
desired state.

**A non-empty file at `xray_config_path` is not enough**: it may be the host's
pre-existing official Xray config or another third-party config without the Agent
stats API inbound, and the watchdog would mistake the failing health check for a
dead process and restart the user's Xray over and over. Therefore an unknown /
third-party non-empty config (missing cache, wrong token, missing server id or
version, drifted disk hash, or empty file) never enables the watchdog: the
in-process switch stays false, so a freshly managed server with no nodes yet, or an
apply that failed and rolled back, never triggers a restart; the first successful
apply writes the manifest and flips it to true. Master revocation deletes the
managed config and clears the manifest/caches, so a later process restart is still
false; after re-pairing, the first successful apply rewrites the manifest and
re-enables the watchdog. Consecutive unhealthy checks / failed restarts back off
`5s → 30s → 5min`; any healthy probe resets the normal interval.

The watchdog's initial probe is a recovery probe: it first does a 300ms TCP probe
of the `--server` address in `stats_query_command`; a refused / timed-out connect
or `connection refused` / `failed to dial` (unreachable) output gives up after one
attempt and runs `restart_command` immediately; `timeout` or other failures still
retry `health_check_attempts` times. The probe after restart uses the startup grace
window (also does the 300ms TCP probe: an unreachable port retries for all
attempts / intervals; a reachable port runs the original command).

The check reuses `stats_query_command` (falling back to
`systemctl is-active <xray_unit>`, default `xray`, when empty). When unhealthy it runs the existing
`restart_command` (bounded by `restart_timeout_secs`) and probes again. It does not
write config, change the fingerprint or roll back: the file on disk is already the
last successfully applied one. The watchdog and `apply_state` share one async lock
so they never restart concurrently; on master revocation the agent disables the
watchdog, waits for the lock, stops xray, removes managed config and clears caches,
so the service is not brought back after revocation and the startup decision stays
false even if the process restarts later. Tests can shorten the interval and inject
fake health / restart scripts.

Traffic sampling (`TrafficSampler`) reuses the same `--server` parsing and 300ms
TCP probe; each `statsquery` is also bounded by `stats_query_timeout_ms` (default
`2000`; `0` means the default). An unreachable port, probe timeout or command
timeout skips the round as a failed sample: the baseline is not advanced, no
pending is created, and existing pending / frozen snapshots are kept.

**Intentional downtime**: the watchdog only asks whether xray is healthy and cannot
distinguish a crash from an operator running `systemctl stop xray`. Set
`xray_watchdog_enabled = false` (or `xray_watchdog_interval_ms = 0`) before a
maintenance stop; otherwise the manual stop is treated as a fault and
`restart_command` brings xray back on the next cycle. Master revocation / stop uses
the internal disable switch (`active` = false) and does not depend on the config
toggle.

## `restart_command` 为空 / Empty restart command

`restart_command` 为空时 Agent 不会拉起 xray。此时：

- 配置仍会写盘并通过校验，但**不会**把「旧进程健康」记成「重启成功」；
- 先用 `stats_query_command` 确认旧进程仍在运行；没有 health 命令时退回
  `systemctl is-active <xray_unit>`（默认 `xray`）。旧进程也不可用则回滚并返回
  `ok = false`；
- 成功时日志明确写「配置已写入、未重启」，`xray-applied.json` 记录
  `restart_pending = true`；
- 下一轮收敛会重新尝试；运维补上 `restart_command`（或重启 Agent）后，
  即使版本/指纹没变也会真正重启一次并清除待重启标记。

When `restart_command` is empty the Agent does not launch xray:

- The config is still written and validated, but the health of the old process is
  **never** recorded as a successful restart.
- The Agent first confirms the old process is alive via `stats_query_command`, or
  falls back to `systemctl is-active <xray_unit>` (default `xray`) when no health
  command is configured.
  If the old process is also unhealthy, the config is rolled back and
  `ok = false` is returned.
- On success the log explicitly says "config written, not restarted", and
  `xray-applied.json` stores `restart_pending = true`.
- The next convergence retries. Once `restart_command` is configured (or the Agent
  restarts), it performs a real restart even when version and fingerprint are
  unchanged, then clears the pending flag.

## Xray 配置校验与路由 / Xray config validation and routing

写入配置前 Agent 会把新内容写进同目录的临时文件再交给 `xray_test_command` 校验。
临时文件名保留最后的 `.json` 扩展名：`config.json` → **`config.new.json`**（而不是
`config.json.new`）。Xray 按最后扩展名判断配置格式，后者会被当成未知格式并报
`Failed to get format`。校验失败只删临时文件，线上配置、备份与回滚路径不受影响；
替换仍用同目录 `rename` 保持原子。

生成的路由配置**不使用 `geoip:private` / `geosite:`**，全部私网/回环/链路本地/
组播/共享地址（含 `100.64.0.0/10`）都写成显式 IPv4/IPv6 CIDR。因此 Agent 不需要
`geoip.dat` / `geosite.dat`，缺少 GeoIP 数据也不会让整份 Xray 配置加载失败。

Before writing xray's config the Agent stages the new bytes in the same directory and
validates that temp file with `xray_test_command`. The temp name keeps the final `.json`
extension: `config.json` → **`config.new.json`** (not `config.json.new`). Xray infers the
format from the last extension, so the old name failed with `Failed to get format`.
A failed validation only removes the temp file; the live config, backup and rollback
paths are unchanged, and the final swap is still an atomic same-directory rename.

The generated routing config **does not use `geoip:private` / `geosite:`**; every
private/loopback/link-local/multicast/shared range (including `100.64.0.0/10`) is an
explicit IPv4/IPv6 CIDR. The Agent therefore needs no `geoip.dat` / `geosite.dat`, and
a missing GeoIP database can never make the whole xray config fail to load.

## 主控撤销与安全态 / Master revocation and safe state

主控删除服务器或重置 token 时，会用可区分的私有 Close code 断开当前 Agent 连接：

| Close code | 含义 / Meaning | Agent 行为 / Agent action |
|---|---|---|
| `4004` | 服务器已删除 / server deleted | 停止 xray、转发、隧道、tc 与 nftables，删除受管 xray 配置，清空缓存，进入安全态 |
| `4005` | token 已重置 / token reset | 同上 / same as above |
| `1001` (`AWAY`) | 同 token 新连接顶替 / replaced by a new connection | 退避后重连，不停服；连续顶替按 5s→300s 升级并输出重复部署诊断 / reconnect with backoff, keep serving; repeated replacements escalate 5s→300s with duplicate-deployment diagnostics |

Agent 也会把主控 `Error` 里的 `invalid token` / `too many auth failures` 当作永久
鉴权拒绝；`temporary auth error`（主控查库失败）和普通网络错误、超时、主控临时故障
仍按指数退避重连，不会被当成删除。

进入安全态前 Agent 会：

1. 执行 `xray_stop_command`（默认 `systemctl stop xray`，受 `restart_timeout_secs`
   约束；留空则跳过）停掉自己管理的 xray；
2. 停掉 native / realm / tunnel / nftables 转发与已建立连接，清理 tc 限速与 nftables 表；
3. 删除 Agent 管理的 xray 配置及其派生文件：配置本体 `xray_config_path`、备份
   `<xray_config_path><backup_suffix>`、当前校验暂存 `config.new.json`，以及旧版本
   可能残留的 `config.json.new`。只按这些精确路径/后缀识别，同目录的运维自建文件、
   受管证书私钥、realm 与 nftables 配置不删；删除失败只 `warn`，不阻断后续停服与
   进入安全态；
4. 删除 `desired-state.json` 与 `xray-applied.json`，避免重启后按旧缓存恢复监听；
5. 保持进程休眠（不退出），避免 systemd `Restart=always` 反复重连；运维重新安装或
   更新 token 后重启 Agent 即可恢复。

**systemd 启用状态边界 / systemd enablement boundary**：Agent **不会**执行
`systemctl disable xray`，也不会改动 unit 的 enable 状态。默认的 `xray_stop_command`
只负责停止当前进程；是否开机自启仍由运维自己的 systemd 配置决定。如果 xray 是
enabled 的，主机重启后 systemd 仍可能尝试启动它，但 Agent 管理的配置已删除，xray
会因无可用配置退出，因此不会对外提供服务。重新配对/重装后，新期望态会重新写出配置，
`restart_command` 再把它拉起。若运维希望彻底禁止开机自启，应自行管理 xray 的
enable 状态（例如由部署脚本显式 `systemctl disable xray`），Agent 不越权修改。

When the master deletes a server or rotates its token it closes the Agent connection with a
distinct private close code. `4004` means the server was deleted and `4005` means the token
was reset; for both the Agent stops xray, forwards, tunnels, tc and nftables, clears the
caches, and parks in a safe state. `1001` (`AWAY`) is only a duplicate-connection
replacement and keeps the reconnect-with-backoff behavior. An `Error` of `invalid token` /
`too many auth failures` is also treated as permanent; `temporary auth error`, network
errors, timeouts and other master outages keep the exponential-backoff reconnect.

Before entering the safe state the Agent runs `xray_stop_command` (default
`systemctl stop xray`, bounded by `restart_timeout_secs`; empty skips it), stops
native / realm / tunnel / nftables forwards and their connections, clears tc limits and
the nftables table, removes the Agent-managed xray config together with its backup
(`<xray_config_path><backup_suffix>`), current validation temp file (`config.new.json`),
and the legacy `config.json.new` temp file, removes `desired-state.json` and
`xray-applied.json`, and stays alive (not exiting) so systemd `Restart=always` cannot
spin on rejected handshakes. Only those exact paths/suffixes are removed: operator-owned
files in the same directory, managed certificates/keys, realm and nftables configs are
untouched. Cleanup failures only log a warning and never block the rest of the stop flow
or the safe state.

**systemd enablement boundary**: the Agent does **not** run `systemctl disable xray` and
does not change the unit's enablement. The default `xray_stop_command` only stops the
current process; whether xray starts at boot remains the operator's systemd decision. If
xray is enabled, a host reboot may still ask systemd to start it, but the Agent-managed
config is gone, so xray exits without a usable config and serves nothing. After re-pairing
or reinstalling, the next desired state rewrites the config and `restart_command` brings
xray back. Operators who want to forbid boot start must manage the enablement themselves
(e.g. `systemctl disable xray` in their deployment script); the Agent does not change it.

## 重复 token 与期望态合并 / Duplicate tokens and desired-state coalescing

### 同 token 两个 Agent / Two Agents sharing one token

主控对同一 token 的第二条连接仍只做「新连接顶替旧连接」：旧连接收到
Close(1001, `agent connection replaced`)，不会被拒绝，也没有协议层去重，两个实例
因此会无限轮换。Agent 侧不改协议、也不能据此停服（顶替也可能来自正常升级/切换），
所以做了两件事：

- **明确诊断**：收到顶替 Close 时，首次打 `warn`「another agent using the same token
  replaced this connection; if this is not a planned switch, stop the duplicate
  agent instance」；连续顶替升级为 `error`「connection was replaced again by
  another agent using the same token; stop the duplicate agent instances」，带
  `replacements` 计数与当前 `delay_secs`。日志可与普通网络断线、撤销区分。
- **指数退避**：连续被顶替按 `5s → 10s → 20s → 40s → 80s → 160s → 300s` 封顶
  退避；其它原因的 AWAY（如补发失败）仍只走原 5s 下限，网络错误走原指数退避。
  连接持续 600 秒以上再被顶替视为正常切换并重新从 5s 计数。退避只降低互踢频率，
  不会让任一方永久停服；要彻底消除互踢，仍需主控侧拒绝第二连接 / 提示用户，或
  运维看到诊断日志后停掉重复实例（见剩余风险）。

### 连发期望态合并 / Desired-state coalescing

**合并放在主控侧做，Agent 不合并 `Desired`。** 主控写路径的去抖队列（同一服务器
在窗口内的多次写入合并成一次 apply，取窗口内最后一次写入后的完整状态再 bump
一次版本）是正确位置；这样「连续 5 个节点 5 次 apply」只会产生一次 `Desired`，
自然只写盘 / 重启 xray 一次，网络与序列化开销也一起省掉。

Agent 侧不在短窗口内丢弃中间版本，原因是 ApplyResult 按 `version` 逐条确认：
主控（尤其“保存即下发”的写路径）会等对应版本的结果，超时只能报 pending。若
Agent 把 v1..v5 合成一次只回 v5，等 v1 的调用方会一直等到超时；若伪报中间的
v1..v4 成功又会让主控的 `apply_version` 与事件流显示不存在的生效状态。因此
Agent 保持「收到一份 Desired 就收敛一份、回一份对应版本的 ApplyResult」，并发
写入的合并应在主控 bump 版本 / 广播之前完成，由主控侧写路径去抖队列负责（本
lane 未改主控）。

唯一例外是 xray 应用失败：同一版本会先收到一条带 `[agent.apply.early]` 的
「回滚前早期失败」，回滚完成后再收到最终失败（见上文「失败回滚前先上报」）；
这仍是**一次收敛只做一次 apply**，不是合并或重复应用。成功路径仍是一条
`ApplyResult`。

The only exception is a failed xray apply: the same version first yields an
early failure marked `[agent.apply.early]` before rollback and then the final
failure after rollback (see "Early ApplyResult before rollback" above). This is
still **one convergence doing one apply**, not coalescing or a repeated apply.
The success path still sends exactly one `ApplyResult`.

## 缓存身份 / Cache identity

`desired-state.json` 与 `xray-applied.json` 都绑定 `server_id` + token 指纹：

- 换 token 后 token 指纹不匹配 → 启动时丢弃缓存，不恢复旧转发；
- 同 token 但注册 Ack 的 `server_id` 不匹配 → 丢弃两份缓存、删除缓存文件，
  并清空已经离线恢复的转发与 tc 规则，等新期望态重新收敛；
- 身份匹配 → 保持原有离线恢复行为；
- 旧版本缓存没有身份字段 → 按不可信处理，丢弃一次（随后会重新收敛并写回
  带身份的新缓存）。

Both `desired-state.json` and `xray-applied.json` are bound to `server_id` plus a
token fingerprint:

- A token change makes the fingerprint mismatch, so startup discards the cache and
  never restores the previous forwards.
- If the token matches but the registration ack reports a different `server_id`,
  both caches are discarded, their files removed, and any offline-restored forwards
  and tc rules cleared until the new desired state converges.
- Matching identity keeps the existing offline-restore behavior.
- Legacy caches without identity fields are treated as untrusted and discarded once;
  the next convergence writes a new cache with identity.

## 离线启动恢复 / Offline startup restore

进程启动时先读 `desired-state.json`，在主控连接建立之前就把上次收敛成功的
native / realm / tunnel / nftables 转发与节点限速恢复；随后照常连接主控，用新
期望态做多退少补的收敛。主控不可达时端口不会因为 Agent 重启而全断。

On startup the Agent loads `desired-state.json` and restores the last applied
native / realm / tunnel / nftables forwards and node limits **before** connecting to
the master. It then converges to the new desired state as usual. Ports therefore
survive an Agent restart while the master is unreachable.

## 转发目标 DNS pin / Forward target DNS pin

协议 36（`TARGET_PIN_PROTOCOL_VERSION = 36`）起，主控在期望态最终定型前把每个
转发目标的 DNS 解析结果固定进下发字段：单目标（`targets` 为空）用
`DesiredForward.resolved_ip`；多目标（`targets` 非空）用每个
`ForwardTarget.resolved_ip`，此时 `DesiredForward.resolved_ip` 为 `null`。
值总是 IP 字面量（主控优先 IPv4，否则第一个 IPv6），解析失败/旧主控时字段
缺省或为 `null`。字段纯增量，旧 Agent 忽略未知键、仍按 `host` 自行解析，行为
不变；主控不对 Agent 版本做门禁。

Agent 侧严格校验 pin：只有 `parse::<IpAddr>()` 成功的 IPv4/IPv6 字面量才生效，
空串、非法值、带方括号或主机名一律按 `None` 回退原 host（不因此新增私网过滤，
私网判定仍在主控）。`Some` 时不再做本地 DNS；`None`（旧主控/解析失败/非法 pin）
保持原有本地解析。各引擎接线：

- native：`resolve_targets` 合成单目标时带上 `spec.resolved_ip`，多目标保留每个
  `ForwardTarget.resolved_ip`；连接、健康探测与失败后复测都用 `connect_host()`。
- realm：生成 `remote` / `extra_remotes` 与目标探测时用 `connect_host()`；
  `remote_transport` 的 SNI 仍来自原域名，证书校验目标不变。
- nftables：DNAT 目标地址用 pin IP；原始 host 只用于日志/报错。
- UDP：上游目标解析用 pin IP（`connect_upstream` / `resolve_target`）。
- tunnel：`DesiredForward.resolved_ip` 按 `target_host:target_port` 语义用于
  Dialer 下一跳 `remote` 拨号（与中间跳 `downstream.remote`）和出口 Listener
  首帧目标连接；`TunnelSpec.remote` / `allowed_targets` 线协议字段保持原域名/
  host 不变（协议 36 时没有新增 pin 字段；协议 37 起补上
  `TunnelSpec.resolved_ip` / `TunnelDownstream.resolved_ip`，见下），白名单仍
  按原域名匹配。Dialer 首帧请求的最终
  链目标继续发原域名，由出口 Listener 用自己那跳的 pin 固定；QUIC UDP 出口
  同样只在原 host:port 匹配时使用 pin。TLS 的 ServerName/SNI 始终由原域名派生，
  不会用 pin IP 改 SNI 或证书校验目标。

健康探测/连接失败日志始终用原 host 报错，不打印 pin。状态回报（`ForwardStatus`
的 id、`targets[].server_id` 等）保持原 host/server_id，不把 pin IP 写回配置、
订阅或本地期望态缓存。旧主控不发送这两个字段（或为 `null`）时，新 Agent 与
升级前一样按原 host 本地解析；旧 Agent 忽略未知键，兼容性不变。

English: since protocol 36 (`TARGET_PIN_PROTOCOL_VERSION = 36`), before finalising
the desired state the master pins each forward target's DNS answer: single-target
rules (`targets` empty) use `DesiredForward.resolved_ip`; multi-target rules use each
`ForwardTarget.resolved_ip` and leave `DesiredForward.resolved_ip` `null`. Values are
always IP literals (the master prefers IPv4, otherwise the first IPv6); a failed
lookup or an old master leaves the field absent/`null`. The master does not gate on
Agent version. The Agent validates pins strictly: only a valid IPv4/IPv6 literal
passes `parse::<IpAddr>()`; an empty string, malformed value, bracketed form or
hostname is treated as `None` and falls back to the original host (no private-range
filtering is added here — that remains the master's job). With `Some`, the Agent does
not resolve DNS locally; with `None` (old master, failed lookup or invalid pin) it
keeps the previous local resolution. Engine wiring:

- native: `resolve_targets` carries `spec.resolved_ip` into the synthesised
  single-target entry and preserves each `ForwardTarget.resolved_ip` for
  multi-target rules; connect, health probe and post-failure re-probe all use
  `connect_host()`.
- realm: generated `remote` / `extra_remotes` and target probes use
  `connect_host()`; the SNI in `remote_transport` still comes from the original
  domain, and the certificate validation target does not change.
- nftables: the DNAT target address is the pinned IP; the original host appears only
  in logs/errors.
- UDP: upstream target resolution uses the pinned IP (`connect_upstream` /
  `resolve_target`).
- tunnel: `DesiredForward.resolved_ip` is interpreted against
  `target_host:target_port` and drives the Dialer's next-hop `remote` dial (also the
  middle-hop `downstream.remote`) and the exit Listener's first-frame target
  connection. The `TunnelSpec.remote` / `allowed_targets` wire fields keep their
  original domain/host (no pin field was added in protocol 36; protocol 37 adds
  `TunnelSpec.resolved_ip` / `TunnelDownstream.resolved_ip`, see below) and
  whitelist matching still uses
  the original domain. The Dialer's first-frame final chain target is still sent as
  the original domain and pinned by the exit Listener's own pin; the QUIC UDP exit
  applies a pin only when the original host:port matches. TLS ServerName/SNI is
  always derived from the original domain — never from the pinned IP — and neither
  SNI nor certificate validation is changed by pinning.

Health-probe and connect-failure logs always report the original host and never the
pin. Status reports (`ForwardStatus` id, `targets[].server_id`, etc.) keep the
original host/server_id; the pinned IP is never written back into configuration,
subscriptions or the cached desired state. A new Agent talking to an old master that
omits these fields (or sends `null`) resolves the original host locally exactly as
before; old Agents ignore the unknown keys, so compatibility is unchanged.

## 隧道 remote DNS pin（协议 37）/ Tunnel remote DNS pin (protocol 37)

协议 37（`TUNNEL_PIN_PROTOCOL_VERSION = 37`）补齐协议 36 的 tunnel 缺口。
`TunnelSpec.resolved_ip: Option<String>` 是 Dialer 的 `remote` 目标 IP；
`TunnelDownstream.resolved_ip: Option<String>` 是中间跳 `downstream.remote`
的目标 IP。均 `#[serde(default, skip_serializing_if = "Option::is_none")]`，
`None` 时省略键。主控在 render 的最终 pin 阶段（`pin_forward_targets`）写入：
Dialer 且 `remote` 非空 → 解析 `remote` 的 `host:port` 写
`TunnelSpec.resolved_ip`；Listener 且 `downstream` 有值 → 解析
`downstream.remote` 写 `TunnelDownstream.resolved_ip`；走
`TargetGuard.resolve` 的 5 分钟缓存，优先 IPv4 否则 IPv6，IP 字面量 canonical，
空/失败留 `None`，绝不编造。`remote` 字符串、`allowed_targets` 白名单与 SNI
都不变。期望态指纹含 forwards，所以解析变化会触发重新下发。旧 Agent 忽略未知
键并继续自行解析；主控不设版本门禁。

**Agent 接入（已实现）**：

- `tunnel/supervisor.rs::build_dialer`（入口 Dialer，`TunnelSpec.remote`）：优先
  `TunnelSpec.resolved_ip`；
- `tunnel/supervisor.rs::build_downstream`（中间跳，`downstream.remote`）：优先
  `TunnelDownstream.resolved_ip`；

两处都先经 `crate::dns_pin::pinned_ip`（`parse::<IpAddr>()`）严格校验：合法 IP
字面量只替换实际拨号的地址（`SocketAddr::new(pin, remote_port)`），不调用本地
DNS；空/空白/非法字面量/`None` 回退原 `remote` host 的本地解析。协议 36 的
`DesiredForward.resolved_ip` + `host:port` 匹配逻辑保持不变，作为专用 pin
缺失/非法时的次选；仍匹配不上才本地解析。`remote` 字符串、`allowed_targets`
白名单匹配、日志、状态回报与 TLS ServerName/SNI 继续用 `remote` 原域名（pin
只替换拨号地址）。QUIC/UDP 的目标 pin 逻辑不受影响。

测试：`resolve_remote` 单测覆盖专用 pin 优先并保留原域名 SNI、IPv6、None/
空/空白/非法字面量回退 `localhost` 本地解析且不越过协议 36 的 pin；集成测试用
`.test` 保留域名 + `127.0.0.1` pin 覆盖入口 Dialer（2 跳）、入口 + 中间
`downstream` pin（3 跳真实往返且各段计数）、以及用 pin IP 不能绕过原域名白名单。

English: protocol 37 (`TUNNEL_PIN_PROTOCOL_VERSION = 37`) closes the protocol 36
tunnel gap. `TunnelSpec.resolved_ip: Option<String>` is the Dialer's `remote`
target IP; `TunnelDownstream.resolved_ip: Option<String>` is the middle hop's
`downstream.remote` target IP. Both are `#[serde(default, skip_serializing_if =
"Option::is_none")]` and omitted when `None`. The master fills them in the final
pin stage of render (`pin_forward_targets`): a non-empty Dialer `remote` is split
into `host:port` and pinned into `TunnelSpec.resolved_ip`; a Listener with
`downstream` pins `downstream.remote` into `TunnelDownstream.resolved_ip`. Lookups
use the 5-minute `TargetGuard.resolve` cache, prefer IPv4 then IPv6, canonicalise
IP literals, and leave `None` on empty/failure — never fabricate an address. The
`remote` string, `allowed_targets` whitelist and SNI do not change. The desired
state fingerprint includes forwards, so resolution changes trigger re-dispatch.
Old Agents ignore the unknown keys and keep resolving; there is no dispatch
version gate. **Agent wiring (implemented)**: `tunnel/supervisor.rs::build_dialer`
(entry Dialer, `TunnelSpec.remote`) prefers `TunnelSpec.resolved_ip`, and
`build_downstream` (middle hop, `downstream.remote`) prefers
`TunnelDownstream.resolved_ip`. Both validate with `crate::dns_pin::pinned_ip`
(`parse::<IpAddr>()`): a valid IP literal replaces only the dial address
(`SocketAddr::new(pin, remote_port)`) and skips local DNS; empty/whitespace,
invalid literals and `None` fall back to resolving the original `remote` host.
The protocol 36 `DesiredForward.resolved_ip` + `host:port` match logic is
unchanged and remains the next fallback before local resolution. The `remote`
string, `allowed_targets` matching, logs, status and TLS ServerName/SNI stay on
the original `remote` domain (the pin only replaces the dial address). QUIC/UDP
target pinning is untouched.

Tests: `resolve_remote` unit tests cover dedicated-pin priority with the original
SNI domain, IPv6, and `None`/empty/whitespace/invalid literals falling back to
local `localhost` resolution without bypassing the protocol 36 pin; integration
tests use a reserved `.test` domain with a `127.0.0.1` pin for the entry Dialer
(2 hops), entry + middle `downstream` pins (a real 3-hop round trip with
per-segment accounting), and a pin IP that must not bypass the original-domain
allowlist.

## nftables conntrack 清理 / nftables conntrack cleanup

`NftablesSupervisor` 每次成功执行 `nft -f` 后维护一份「上次真正生效」的规则快照
（按规则 id 存旧 `listen_port`、`listen_host`、协议、策略与解析后的完整目标
列表）。下一次成功 apply 与新的解析结果对比，只对以下旧规则生成清理计划：
规则被删除、`listen_port` 变化、监听地址/协议/策略或任一解析目标（含多目标
增删、权重、DNS pin 后的 IP）变化。新增规则没有旧快照，重复 apply 相同规则
快照相等，都不调用 conntrack。`nft -f` 失败、能力不可用或目标解析全部失败而
删表时都不会把未真正写入内核的规则记为生效；只有成功后才切换快照（失败的
apply 保留旧快照，下一次成功后再按旧快照清理）。

每条被删除/变化的旧规则按**旧** `listen_port`、**旧**协议和**旧**实际监听地址
生成命令（按 `(协议, 端口, 地址族, orig-dst)` 去重）。实际监听地址取规则自己的
`listen_host`，为空时回退全局 `forward_bind`。具体 IPv4/IPv6 地址直接用该地址；
通配 `0.0.0.0` / `::` 枚举本机网卡地址（`network::collect()`，含回环、去重），
**IPv4 通配只枚举 v4，IPv6 通配只枚举 v6**，每个本机地址按每个旧协议各生成一条：
`conntrack -D -f ipv4|ipv6 -p tcp|udp --dport <旧端口> --orig-dst <本机地址>`。
命令只匹配原始方向的目的端口（入站方向），**不再使用 `--sport`**，因此不会
误删本机源端口等于旧端口的出站连接或其它服务（例如出站 HTTPS、
Docker/WireGuard NAT、Agent→主控 wss）。复用
`run_command_capture_with_timeout`（5 秒超时、`kill_on_drop`、仅在 spawn 阶段
重试）。命令在表重建/删除成功之后执行；`conntrack` 缺失、无权限、非零退出或
超时只 `warn`，不改写 `listening` / `error`，也不阻断后续规则收敛。清空期望态
的 `cleanup()`、撤销/停服时的表删除与退出清理句柄 `NftablesCleanup` 也按共享的
当前生效快照清理；快照被取走后重复调用幂等。只清理被删除/变化旧规则的端口，
不碰其它规则的端口。

无法解析为 IP 的非通配主机名仍**跳过清理并记 `warn`**；本机地址枚举失败（或
该地址族没有可枚举地址）时也**跳过并记 `warn`**，绝不退化成只按端口清理——
那等于恢复到「误伤本机所有同端口流量」的旧行为。纯逻辑 helper
`conntrack_cleanup_plan_with_local_addresses(previous, next, &[IpAddr])` 可注入
固定本机地址单测；生产 wrapper 通过 `network::collect()` 提供实际地址。

边界：依赖 `conntrack` 工具（默认从 PATH 解析，配置 `conntrack_bin` 可覆盖）；
没有它时旧连接无法被 Agent 主动切断，只能自然关闭或等条目过期。清理按
「监听地址 + 端口」过滤，仍可能误删发往同一监听地址/端口、与旧规则无关的连接；
多地址通配规则会为每个本机地址各发一条命令，任一地址枚举遗漏 / 枚举后本机地址
变化 / 枚举与 conntrack 执行之间的竞态，都可能留下未被清理的旧连接（或清到
刚建立的新连接）；枚举失败 / 空地址时不清理，旧连接保留到自然关闭或条目过期。
正常退出走清理句柄，进程被 kill -9 或崩溃时无法保证清理。

English: after every successful `nft -f`, `NftablesSupervisor` keeps a snapshot of
the rules that were **actually active** (rule id plus old `listen_port`,
`listen_host`, protocol, strategy and the full resolved target list). The next
successful apply compares it with the new resolved result and plans cleanup only for
old rules that were removed or whose listen port, listen address, protocol, strategy
or any resolved target (including multi-target add/remove, weights and the IP after
DNS pinning) changed. New rules have no old snapshot, repeated applies of an
identical rule compare equal, so neither invokes conntrack. A failed `nft -f`, an
unavailable capability or deleting the table after all targets failed to resolve
never marks a rule as active; the snapshot is swapped only after success, so a
failed apply keeps the old snapshot for the next successful comparison.

For every removed/changed old rule the Agent generates commands keyed by the **old**
`listen_port`, **old** protocol and **old** effective listen address (deduplicated
by `(protocol, port, address family, orig-dst)`). The effective address uses the
rule's own `listen_host`, falling back to the global `forward_bind` when empty.
A concrete IPv4/IPv6 address is used directly; a wildcard `0.0.0.0` / `::`
enumerates the host's interface addresses (`network::collect()`, loopback
included, deduplicated) — **IPv4 wildcards only enumerate v4, IPv6 wildcards only
v6** — and emits one command per local address per old protocol:
`conntrack -D -f ipv4|ipv6 -p tcp|udp --dport <old port> --orig-dst <local ip>`.
Commands match only the original-direction destination port (inbound) and use
**no `--sport`**, so they cannot delete local outbound connections or other
services whose source port equals the old port (for example outbound HTTPS,
Docker/WireGuard NAT, or the Agent→master wss connection). They reuse
`run_command_capture_with_timeout` (5s timeout, `kill_on_drop`, retry only at the
spawn stage). Commands run after the table rebuild/delete succeeds; missing,
unprivileged, nonzero-exit or timed-out `conntrack` only logs `warn`, never changes
`listening` / `error` and never blocks later convergence. The empty-desired
`cleanup()`, table deletion on revocation/shutdown and the exit cleanup handle
`NftablesCleanup` also clean from the shared active snapshot; taking the snapshot
out makes repeated calls idempotent. Only ports of removed/changed old rules are
cleaned; other rules' ports are never touched.

A non-IP hostname is still **skipped with a `warn`**; a failed local-address
enumeration (or a family with no enumerable address) is also **skipped with a
`warn`** and never falls back to port-only cleanup, which would restore the old
behavior that deletes every same-port flow on the host. The pure helper
`conntrack_cleanup_plan_with_local_addresses(previous, next, &[IpAddr])` takes
injected local addresses for unit tests; the production wrapper supplies the real
addresses from `network::collect()`.

Boundaries: this depends on the `conntrack` tool (resolved from PATH by default,
overridable with `conntrack_bin`). Without it old connections cannot be cut by the
Agent and remain until they close or their entry expires. Cleanup filters by listen
address + port and may still delete unrelated connections to that same address/port.
A wildcard rule issues one command per local address; an address missing from
enumeration, a local-address change after enumeration, or the race between
enumeration and executing conntrack can leave old flows uncleaned (or delete a
just-established new connection). With a failed enumeration / no addresses,
nothing is cleaned and old connections stay until they close or their entry
expires. Normal exit uses the cleanup handle; kill -9 or a crash cannot be
guaranteed to clean up.

## 隧道握手与拨号重试 / Tunnel handshake and dial retries

TLS 隧道握手默认 v2：

```
ClientHello v2: hop_id || timestamp || nonce[16] || proof
proof = HMAC-SHA256(hop_secret, hop_id || timestamp || nonce)
```

`nonce` 每次拨号随机生成（UUID v4 的 16 字节），proof 因 nonce 而唯一，
同一秒的多条连接都能通过服务端重放缓存。服务端同时接受 v1 旧布局
（`proof = HMAC(hop_secret, hop_id || timestamp)`，没有 nonce），并在
`ServerHello.version` 回显协商版本。

升级期兼容：旧客户端（v1）连新服务端照常工作；新客户端（v2）遇到只认 v1
的旧服务端时，收到版本拒绝后**回退一次** v1 重拨。v1 的 proof 仍一秒只能
产生一个，所以客户端保留「重放 → 等过秒界 + 0–1 秒抖动 → 重拨，最多 3
次」的兜底；v2 正常路径不再触发这段等待。QUIC 认证复用同一套消息：服务端
接受 v1/v2，新客户端遇到 v1 服务端同样回退一次（QUIC 不做时间戳重放缓存）。
主控 `PROTOCOL_VERSION` 同步 33 → 34；这是 Agent 侧握手的增量升级，跨端 JSON
没有新字段，旧 Agent 仍可用，不参与下发门禁。

The TLS tunnel handshake defaults to v2: `proof = HMAC-SHA256(hop_secret,
hop_id || timestamp || nonce)`, where the 16-byte `nonce` is random per dial
(UUID v4 bytes). The proof is therefore unique and multiple connections within
one second all pass the server's replay cache. The server still accepts the v1
layout (`proof = HMAC(hop_secret, hop_id || timestamp)`, no nonce) and echoes the
negotiated version in `ServerHello.version`.

During upgrades an old v1 client keeps working against a new server, and a new v2
client that reaches a v1-only server falls back to v1 once after the version
rejection. v1 still produces one proof per second, so the client keeps the
"replay → wait past the second boundary + 0–1s jitter → redial, up to 3 times"
fallback; the v2 path never triggers that wait. QUIC authentication reuses the
same messages: the server accepts v1/v2 and a new client also falls back once
when the peer only speaks v1 (QUIC does not use the timestamp replay cache).
The master `PROTOCOL_VERSION` moves from 33 to 34 with this agent-side handshake
increment; no cross-process JSON fields change, old agents keep working, and it is
not a dispatch gate.

## 流量上报与主控确认 / Traffic reports and master acknowledgement

协议 35 起，采样得到的增量先暂存为一份带 `seq` 的未确认报告；`ws.send` 成功
只代表写进了连接，**不代表主控已落库**。主控在事务提交成功后回
`TrafficAck { boot_id, seq }`；Agent 收到匹配的确认才推进采样基线。

- 注册 Ack 的 `protocol_version >= 35` 才启用确认模式；
- 收到待应用的期望态、可能重启 xray 之前：调用 `freeze` 冻结当前累计计数。
  没有 pending 时直接暂存并**立即** `ws.send` + flush，然后才执行 apply/restart；
  已有 pending 等 ack 时不覆盖它，而是把快照排进 frozen 队列，等 pending
  ack 后按顺序生成后续 `seq`——即使 xray 重启、计数归零，这段增量也不会丢；
  看门狗自愈重启也在执行 `restart_command` 之前调用 `freeze`。外部重启由
  **进程 generation** 识别：每次采样读取 xray 主进程的 systemd `MainPID` +
  `ExecMainStartTimestampMonotonic`（读不到启动时间时退回 `/proc/<pid>/stat`
  的 starttime；跨主机重启用 boot id 区分），并随 pending / frozen 快照写入
  `traffic-state.json`。generation 变化表示 xray 已重启、计数器从 0 开始：
  即使新计数已超过旧基线也对该快照按**整份新值**上报并置 `reset`，不做差分；
  pending 未确认期间重启先保留旧 pending，再按 frozen 队列顺序加上重启前后
  各段，不丢也不重复。generation 读不到（非 systemd 环境）时退回旧的
  「计数器回退 = 重启」判断；旧状态文件没有 generation 字段按未知兼容；
- 已有 `awaiting_ack` 时不覆盖 pending、不重新采样同一个 `seq`；未超过
  `traffic_ack_timeout_ms`（默认 10000ms，0 按默认）前不重复发送，超时后
  仍用同一个 `seq` 重发同一份 pending（主控按 `(server_id, boot_id, seq)`
  幂等去重）。主控一次落库失败不回 Ack 不会让当前连接永久停报，心跳继续；
  冻结队列中的快照在前一份被确认前不占用新 `seq`；
- 发送后保留 pending；未确认期间不重新采样，新快照不能混进同一个 `seq`；
- 只有 `boot_id` 与本地一致、`seq` 与 pending 一致的 `TrafficAck` 才 ack；
  错误或过期的 `seq` 直接忽略，pending 保持不变；匹配 ack 后若冻结队列非空，
  立即生成并发送下一份报告，不等下一个 60s 采样周期；
- 主控落库失败/事务回滚不会发 ack。超时重发只在**同一连接**上重发同一个
  `seq` 的同一份待确认报告；断线、确认写失败或**进程退出/重启**时
  Agent 保留磁盘上的 pending 与冻结队列，重启后用**同一个 `boot_id` / `seq`**
  重发同一份增量；主控按 `(server_id, boot_id, seq)` 幂等去重，不会重复计费；
- **持久化**：`state_dir/traffic-state.json`（0600、原子写）记录 `boot_id`、
  `seq`、`deltas`、`reset`、pending 对应快照、frozen 队列与**已确认基线**
  （`baseline_established` / `last`），并绑定 token 指纹与注册 Ack 的
  `server_id`。启动时先加载它；同一 token/server 下沿用原 `boot_id` / `seq` /
  基线继续采样，不再「新进程首轮只建基线」。`TrafficAck` 提交后 pending 从
  文件移除并写回新基线；换 token、换服务器或主控撤销时丢弃文件。文件损坏、
  版本不认识、语义不一致或身份不匹配时只 `warn` 并降级为「没有基线」：
  重新生成 `boot_id`，下一轮采样只建立基线、不报历史累计值。state_dir 写失败
  只 `warn`，上报继续；
- 主控协议 < 35（旧主控）没有确认消息：保持旧行为，`ws.send` 成功即 ack，
  并记一条 warn；否则 pending 永远无人确认，Agent 会卡死；
- 长时间不 ack 不额外推进、不丢 pending：未超时等确认；超时后按
  `traffic_ack_timeout_ms` 在同一连接重发同一个 `seq`（继续回心跳）；
  断线后仍按现有重连路径重发。只有连接写失败（连接层错误）才返回 Err 结束
  当前连接循环并重连；无 Ack 只是暂态失败，不会关闭连接；
- Agent 自升级退出当前进程前：先 `freeze` 当前计数，再补发 pending 并排空
  冻结队列，在上限 2 秒内等待匹配的 `TrafficAck`。等不到时不再丢失：pending
  与冻结队列已持久化，新进程启动后用同一个 `boot_id` / `seq` 重发（旧主控仍按
  发送成功即 ack 的语义）；
- 主控的 `traffic_reports` 回执只保留 24 小时。正常重连 / 重启后的重发在
  窗口内仍被去重；如果主控其实已提交但 ack 丢失，且 Agent 超过 24 小时才
  重发同一个 `(server_id, boot_id, seq)`，回执已被清理时仍可能重复入账一次。
  这是既有回执保留策略的残余，详见 [METERING.md](METERING.md) 与
  [RETENTION.md](RETENTION.md)。

Since protocol 35 a sampled delta is staged as an unacknowledged report with a
`seq`. A successful `ws.send` only means the frame reached the socket, not that
the master persisted it. The master replies with `TrafficAck { boot_id, seq }`
after the transaction commits, and only a matching ack advances the baseline.

- Acknowledgement mode is enabled only when the registration `Ack` reports
  `protocol_version >= 35`.
- Before applying a desired state that may restart xray, the Agent calls `freeze`
  to snapshot the current counters. With no pending report the snapshot is staged
  and **immediately** sent (`ws.send` + flush) before apply/restart; with a pending
  report awaiting ack it is appended to the frozen queue instead of overwriting
  pending, and after the pending ack the frozen snapshots become later `seq`
  reports in order, so even an xray restart that resets counters does not lose
  that delta.
- The self-healing watchdog also calls `freeze` before running `restart_command`.
  External restarts are detected through the **process generation**: every sample
  reads the xray main process's systemd `MainPID` +
  `ExecMainStartTimestampMonotonic` (falling back to `/proc/<pid>/stat`'s
  starttime when the timestamp is missing; the boot id distinguishes host
  reboots) and stores it with pending / frozen snapshots in
  `traffic-state.json`. A changed generation means xray restarted and counters
  start from 0: that snapshot is reported as the **full new value** with
  `reset` even if it already exceeds the old baseline, never differenced against
  the old process. While pending is unacknowledged the old pending report is
  kept and the frozen queue then adds the pre- and post-restart segments in
  order, with no loss or double counting. When generation is unknown (non-systemd
  environments) the old “counter decreased = restart” rule remains; older state
  files without generation fields load as unknown.
- While `awaiting_ack` is set, pending is neither overwritten nor resampled, and
  the same `seq` is not sent again before `traffic_ack_timeout_ms` (default
  10000ms; 0 uses the default) expires. After the timeout the same `seq` and the
  same pending report are resent (the master deduplicates by `(server_id,
  boot_id, seq)`), so one missing Ack from a failed master commit no longer
  stops reporting on the live connection; heartbeats continue. Frozen snapshots
  take no new `seq` until the previous report is acknowledged.
- A sent report stays pending; no new sample is taken while it is unacknowledged,
  so a newer snapshot can never be merged into the same `seq`.
- Only an ack whose `boot_id` matches the local one and whose `seq` matches the
  pending report advances the baseline. A wrong or stale `seq` is ignored and
  leaves pending untouched. After a matching ack, a non-empty frozen queue is
  immediately turned into the next report and sent without waiting for the next
  60s sampling tick.
- A failed write or rolled-back transaction produces no ack. The timeout resend
  resends the same pending report with the same `seq` on the **same connection**;
  on a disconnect, a failed ack write, or a **process exit / restart**, the Agent keeps the pending
  report and frozen queue on disk and replays the same delta with the **same
  `boot_id` / `seq`** after restart; the master deduplicates by
  `(server_id, boot_id, seq)`, so nothing is billed twice.
- **Persistence**: `state_dir/traffic-state.json` (0600, atomic write) stores
  `boot_id`, `seq`, `deltas`, `reset`, the pending snapshot, the frozen queue and
  the **acknowledged baseline** (`baseline_established` / `last`), bound to the
  token fingerprint and the registration-ack `server_id`. It is loaded at startup:
  with the same token/server the original `boot_id` / `seq` / baseline continue,
  so a new process no longer merely establishes a baseline. A committed
  `TrafficAck` removes pending from the file and persists the new baseline; a
  token change, server change or master revocation discards the file. A corrupt,
  unknown-version, inconsistent or foreign file only logs a warning and degrades
  to “no baseline”: a fresh `boot_id` is generated and the next sample only
  establishes the baseline without reporting historical counters. A state_dir
  write failure only warns; reporting continues.
- An old master (< 35) has no ack message: the Agent keeps the old behavior
  (advance on a successful send) and logs a warning, otherwise pending would
  never clear and sampling would stall.
- A missing ack never advances or drops pending: before the timeout the Agent
  waits; after `traffic_ack_timeout_ms` it resends the same `seq` on the same
  connection (heartbeats keep flowing); after a disconnect it resends on the
  existing reconnect path. Only a connection write failure (a real connection
  error) returns Err and ends the current connection loop; a missing ack is a
  transient failure and never closes the connection.
- Before self-upgrade exits the current process it calls `freeze`, resends pending,
  drains the frozen queue and waits up to 2 seconds in total for the matching
  `TrafficAck`. Reaching the deadline no longer loses data: pending and the frozen
  queue are persisted, and the new process replays the same `boot_id` / `seq`
  (an old master still advances on send).
- The master keeps `traffic_reports` receipts for only 24 hours. Resends after a
  normal reconnect or restart inside that window are still deduplicated; if the
  master actually committed the report but the ack was lost, and the Agent takes
  more than 24 hours to replay the same `(server_id, boot_id, seq)`, the pruned
  receipt may bill it once more. That is the residual of the existing receipt
  retention policy; see [METERING.md](METERING.md) and
  [RETENTION.md](RETENTION.md).

## Ping 探测回包与健康心跳 / Ping probe reply and health heartbeat

主控为同主机双 Agent 冲突探测向旧连接发送 `MasterMessage::Ping` 时，Agent 立即
回一条 `AgentMessage::Heartbeat`：`seq = 0` 只表示「探测回包」，所有健康字段
来自与每 15 秒正常心跳相同的 `sample_heartbeat` 当前采样——uptime、CPU、连接数、
进程数、负载 / 内存 / 磁盘、xray / nginx 运行状态、realm（含 transport）/
nftables / tunnel 能力、arch / OS / virt、网卡、流量计数与转发状态，以及
`protocol_version` / `agent_version`。不再发送全零或缺少能力字段的兜底 JSON：
新主控忽略 `seq = 0` 探测心跳的健康落库（仍计入连接活动计数，冲突探测照常
工作）；旧主控 0.20.0 会把这份真实快照落库，不会把已有健康数据清零。Ping 回包
固定 `seq = 0`，不推进也不重置正常心跳序列：正常心跳仍每 15 秒从 `seq = 1` 起
递增。

English: When the master sends `MasterMessage::Ping` to the old connection for
same-host dual-Agent conflict probing, the Agent immediately replies with an
`AgentMessage::Heartbeat`: `seq = 0` only marks it as a probe reply, while every
health field comes from the same current `sample_heartbeat` sampling used by the
15-second heartbeat — uptime, CPU, connection / process counts, load / memory /
disk, xray / nginx status, realm (including transport) / nftables / tunnel
capabilities, arch / OS / virt, interfaces, traffic counters, forwards, plus
`protocol_version` / `agent_version`. The old all-zero fallback JSON with missing
capability fields is gone: the new master ignores `seq = 0` probe heartbeats for
health persistence (they still count as connection activity, so conflict probing
keeps working); an old 0.20.0 master persists this real snapshot instead of
clearing existing health data. The Ping reply is always `seq = 0` and neither
advances nor resets the normal heartbeat sequence: normal heartbeats still start at
`seq = 1` and increase every 15 seconds.

心跳里会同步跑子进程的主机探测（`read_disk` 的 `df -kP /` 与两次
`unit_active` 的 `systemctl is-active`，后者每次保留 2s 超时）通过
`tokio::task::spawn_blocking` 移出 async worker；慢 `systemctl` 不再阻塞同
runtime 上的其它 async task / 心跳调度。探测失败时仍按 `(0, 0)` 与「未运行」
上报，正常值与调用顺序（磁盘 → xray unit → nginx unit）不变。

English: blocking subprocess host probes in the heartbeat (`df -kP /` in
`read_disk` and the two `unit_active` calls to `systemctl is-active`, each still
bounded by the 2s timeout) are moved off the async worker with
`tokio::task::spawn_blocking`; a slow `systemctl` no longer blocks other async
tasks / heartbeat scheduling on the same runtime. Probe failures still report
`(0, 0)` and “not running”, while normal values and probe order (disk → xray
unit → nginx unit) stay unchanged.

## 自升级重试、unit 与 config 迁移 / Self-upgrade retries, unit and config migration

`should_upgrade(plan_version, current_version)` 走 `pierwave_common::release::is_newer`：
去掉可选 `v` 前缀后按 `.`/`-`/`+` 切段做**数字**比较（`0.10.0 > 0.9.9`），缺的
段按 0，非数字段也按 0。因此同一版本或更旧版本下发都是幂等 `Noop`（不下载），
只有严格更新的版本才会升级。

升级不再只在配置成功后才尝试，也不再在主循环内等待一次升级尝试：

- 配置应用 / 校验失败（包括 `apply_files` 与 xray apply 失败）时同样登记升级；
  旧 Agent 不认识新配置时只有升级能解开死结。
- 期望态路径只调用 `observe_desired` 登记目标版本并唤醒后台任务；下载 / 校验 /
  替换全部在独立后台任务（`tokio::spawn`）里执行。慢下载或卡住的下载不会阻塞
  心跳、流量上报与其它主控消息。
- 尚未替换二进制的普通升级失败（下载 / 验签 / sha256 校验 / 暂存 / 替换前检查点
  等）**只**进进程内 `UpgradeRetry`：首次 30 秒、连续失败 5 分钟退避，不写
  `upgrade-failed`、不进入 30 分钟持久冷却；目标仍在时按退避继续重试同一版本。
- 只有**已替换后回滚 / 未确认**才持久化：看门狗 helper 脚本回滚旧二进制后留下
  `upgrade-pending`（目标版本）；旧版本重启时 `startup_check` 看到当前版本仍比
  pending 目标旧，即判定上次安装失败 / 被回滚，清掉 pending 并原子写入
  `<upgrade_state_dir>/upgrade-failed`（JSON `{version, failed_at}`，临时文件 +
  fsync + rename，0600）。`--rollback-check` 与 `confirm_upgrade` 路径也同步写 /
  清该记录；`UpgradeControl` 在启动时从 `upgrade_state_dir` 加载记录，因此
  systemd 重启或主机重启后仍会阻止重装同一坏版本。持久失败记录对应的同一目标
  版本在 **30 分钟**持久冷却窗口
  （`FAILED_TARGET_COOLDOWN_SECS = 1800`，大于主控默认 900 秒 target 超时）内
  不再自动下载 / 安装；窗口内的期望态重放不下载、不推进冷却。冷却到期后允许
  再试一次，失败则重新计时——不会永久拒绝升级。
- 失败记录在以下情况立即清除：主控下发空 target（`agent_upgrade` 缺失，例如
  900 秒超时清 target 后）或目标不新于当前版本；目标版本变化；升级成功 / Noop；
  `upgrade-ok` 确认成功。因此 900 秒后主控清 target 再重新设置同一版本时允许
  重试。持久失败冷却优先于进程内 30 秒 / 5 分钟退避（只对已落盘的回滚失败目标
  生效，未替换的瞬时失败不会被误施加 30 分钟冷却）。失败标记写盘失败只 warn，
  不阻断启动或主流程。升级尝试由一把异步锁串行化，同一目标版本不会并发下载；
  成功后同一版本不再重复。
- `ApplyResult` 只反映配置收敛结果，不再回传升级错误；升级失败只进日志并在后台
  按上述冷却策略重试。升级成功时后台任务通知主循环，主循环先 `freeze` 当前流量、补发
  pending 并排空冻结队列（协议 35+ 等确认，总上限 2 秒）、清理自己的 qdisc 后
  退出，由 systemd 拉起新版本重新收敛。
- 撤销 / 停服 / 退出会让调度器停止：不再开始新尝试，正在等待网络下载的尝试会被
  取消（此时尚未落盘）；校验通过后的暂存、备份、注册看门狗与替换前检查点仍
  读取共享 `stop` 标志，命中就清理暂存、取消看门狗，必要时还原旧二进制。
- **提交点**：`rename` 成功把新二进制换上即视为已提交（
  `UpgradeContext.committed` / `UpgradeControl.committed` 置位）。从这一刻起
  停止信号不能再取消替换或把旧二进制换回去：自升级 `systemctl restart` 会停掉
  当前 service 并向本进程发 SIGTERM，信号处理仍置 stop 让调度器退出，但
  upgrade 状态机看到 committed 后忽略它，不再回滚、也不杀重启命令（restart
  只受 `restart_timeout_secs` 约束）；pending、backup 与看门狗保留给新进程。
  新进程连上主控并收到 Ack 后还要稳定运行一个确认窗口（`upgrade_confirm_stable_secs`，
  默认 60s）才 `confirm_upgrade` 写 `upgrade-ok` 并停看门狗；若新版本在窗口内崩溃，
  仍由看门狗超时回滚。升级 worker 在 committed 之后也不会因 stop 取消正在进行的 attempt。
  提交前收到 stop 仍清理暂存、取消看门狗并停在替换前（不会替换）。
- 残留窗口：最后一次提交前检查与 rename 之间仍有极小竞态；`systemctl` 已交给
  PID1 的 restart job 不能撤回。后台任务不阻止进程退出，主循环也不 join 它。
- 没有 `agent_upgrade` 计划时行为与之前一致。

自升级只替换二进制，新版本启动时会做一次幂等的安装模板迁移：

- **systemd unit**（默认 `/etc/systemd/system/pierwave-agent.service`，可用配置项
  `unit_path` 改路径）：内容与当前默认模板或已知旧默认模板完全一致时才刷新成当前模板，并执行
  `systemctl daemon-reload`；出现任何手改（环境变量、`LimitNOFILE`、自定义路径
  等）都保留原文件，只打印 warning 提示人工对比当前安装脚本生成的 unit。
- **config.toml**（`-c` 指定的文件）：只追加当前版本新增、而本机缺失的字段；
  已有字段、值与注释原样保留。配置不是合法 TOML 时不做任何修改。

无法安全自动迁移时 Agent 不会覆盖文件，只在启动日志（`journalctl -u pierwave-agent`）
给出中英文提示；需要按当前安装脚本模板手工合并保留自定义项。模板常量维护在
`crates/agent/src/install_migrate.rs`：主控安装脚本模板变化时同步更新当前模板与
旧默认模板列表。

`should_upgrade(plan_version, current_version)` delegates to
`pierwave_common::release::is_newer`: it strips an optional `v` prefix and compares
numeric segments split at `.`, `-` and `+` (`0.10.0 > 0.9.9`), padding missing
segments with 0 and treating non-numeric segments as 0. A same-or-older target is an
idempotent `Noop` with no download; only a strictly newer version upgrades.

Upgrade attempts are no longer gated on a successful config apply, and the main
loop no longer awaits an attempt:

- A failed config apply / validation (both `apply_files` and xray apply) still
  registers the upgrade; an old Agent that cannot parse the new config would
  otherwise be stuck forever.
- The desired-state path only calls `observe_desired` to record the target version
  and wake the background task; download / verification / replacement all run in a
  detached `tokio::spawn` task. A slow or stuck download blocks neither heartbeats,
  traffic reports nor other master messages.
- Ordinary upgrade failures before the binary is replaced (download / signature /
  sha256 verification / staging / pre-replace checkpoints, etc.) only feed the
  in-memory `UpgradeRetry`: 30 seconds first, then 5 minutes after consecutive
  failures. They do **not** write `upgrade-failed` and do not enter the 30 minute
  persistent cooldown; while the target stays current the Agent retries the same
  version at that backoff.
- Only a **rollback / unconfirmed install after replacement** is persisted: the
  watchdog helper script rolls the old binary back and leaves `upgrade-pending`
  (the target version). When the old version starts, `startup_check` sees the
  pending target is still newer than the current version, treats it as a failed /
  rolled-back install, clears pending and atomically writes the target into
  `<upgrade_state_dir>/upgrade-failed` (JSON `{version, failed_at}`, temp file +
  fsync + rename, 0600). The `--rollback-check` and `confirm_upgrade` paths also
  write / clear this record. `UpgradeControl` loads it from `upgrade_state_dir` at
  startup, so a systemd restart or host reboot still blocks reinstalling the same
  bad version. The same target version is not downloaded / installed again during
  the **30 minute** persistent cooldown (`FAILED_TARGET_COOLDOWN_SECS = 1800`,
  longer than the master's default 900 second target timeout) that applies to a
  recorded rollback target; desired-state replays inside the window neither
  download nor extend it. After the cooldown expires one retry is allowed and a
  failure restarts the cooldown — upgrades are never rejected permanently.
- The failure record is cleared immediately when the master sends an empty target
  (`agent_upgrade` absent, e.g. after the 900 second timeout clears it) or a target
  not newer than the current version, when the target version changes, and on a
  successful upgrade / Noop / `upgrade-ok` confirmation. Thus setting the same
  version again after the master clears the target allows a retry. The legacy
  in-memory 30 second / 5 minute backoff (`UpgradeRetry`) is still maintained, but
  the persistent failure cooldown takes precedence only for a rollback target that
  was recorded on disk; a transient failure before replacement is never given the
  30 minute cooldown. A failed marker write only warns and never blocks startup or
  the main flow. Attempts are serialized by an async lock, so the same target
  never downloads concurrently; a succeeded version is never downloaded again.
- `ApplyResult` only reports the config convergence result and no longer carries
  upgrade errors; a failed upgrade is logged and retried in the background under
  the cooldown policy above. On
  success the worker notifies the main loop, which calls `freeze`, resends pending
  and drains the frozen queue (waiting up to 2 seconds in total for the
  protocol-35 ack), clears its own qdisc and exits exactly as before so systemd
  starts the new binary.
- Revocation / shutdown / exit stops the scheduler: no new attempt starts and an
  in-flight attempt waiting on the network download is cancelled (nothing has been
  written to disk at that point). After verification, the synchronous stage /
  backup / watchdog-registration / pre-replace checkpoints also read the shared
  `stop` flag: on a stop they clean up staging, cancel the watchdog and, if
  needed, restore the old binary.
- **Commit point**: a successful `rename` of the new binary is the point of no
  return (`UpgradeContext.committed` / `UpgradeControl.committed` is set). From
  then on a stop signal can neither cancel the replacement nor restore the old
  binary: the self-upgrade `systemctl restart` stops the current service and
  sends SIGTERM to this process; the signal handler still sets stop so the
  scheduler exits, but the upgrade state machine sees committed and ignores it
  for rollback, and does not kill the restart command either (the restart is
  bounded only by `restart_timeout_secs`). Pending, backup and the watchdog are
  kept for the new process; `confirm_upgrade` runs only after the new process
  connects and receives the master Ack, and a new version that fails to start
  is still rolled back by the watchdog timeout. The upgrade worker also no
  longer cancels an in-flight attempt on stop once committed. A stop before
  commit still cleans staging, cancels the watchdog and stops before replacing.
- Residual window: a tiny race remains between the last pre-commit check and the
  rename; a `systemctl` restart job already handed to PID1 cannot be withdrawn.
  The background task never blocks process exit and the main loop does not join
  it.
- Without an `agent_upgrade` plan the behavior is unchanged.

Since a self-upgrade replaces only the binary, a new version performs one idempotent
install-template migration at startup:

- **systemd unit** (default `/etc/systemd/system/pierwave-agent.service`, path
  configurable via `unit_path`): refreshed only when it exactly matches the current
  default template or a known legacy
  default, then `systemctl daemon-reload` is run. Any local modification
  (environment variables, `LimitNOFILE`, custom paths, ...) keeps the file intact and
  logs a warning to compare it with the unit generated by the current installer.
- **config.toml** (the file passed via `-c`): only fields newly added by this
  version are appended when absent; existing fields, values and comments are kept.
  An unparsable TOML file is left untouched.

When a safe automatic migration is not possible the Agent never overwrites the
file; it only prints a bilingual warning in the startup log
(`journalctl -u pierwave-agent`) so the operator can merge the current template
manually while keeping local changes. Template constants live in
`crates/agent/src/install_migrate.rs`: update the current template and legacy list
whenever the master installer template changes.

## 测试 / Tests

- `state`：指纹稳定性/敏感性、缓存往返、磁盘漂移检测、损坏缓存回退、0600/0700。
- `traffic`：pending/ack、协议 35 确认前不推进/确认后推进、错误 seq 忽略、
  旧主控发送成功即 ack、重连重发同一个 `seq`、失败查询不覆盖基线、首轮只建基线；
  等 ack 时 `freeze` 只入冻结队列不覆盖 pending、ack 后按顺序生成后续 seq、
  重复快照去重、采样失败不丢冻结队列、无 pending 时 freeze 直接暂存待发。
- `tunnel::tests`：v2 同秒不同 nonce 两条连接都成功、同 nonce 重放被拒、
  v1 旧客户端仍可握手、v2 客户端对 v1 服务端回退一次、v1 跨秒重试与重试上限。
- `tunnel::handshake`：v1/v2 proof 向量、同秒 nonce 唯一性、v2 缺 nonce
  fail-closed、ServerHello 版本回显、未知版本与截断帧拒绝。
- `main::tests`：`xray_unit` 默认 / 自定义 / 空值回落、心跳 `xray_running`
  与 `require_process_running` / 看门狗健康回退按配置的 unit 判断；
  配置未变且健康不重启、配置未变但不健康会重启且不改指纹、
  重启/健康检查命令卡住会超时回滚、健康预算覆盖 1.2s 以上的慢启动、
  健康失败稳定分类（connection refused / unreachable / timeout / other）、恢复
  模式 TCP 探测 closed port 立即失败（attempts=1、不执行命令）、`--server` 两种
  写法与 IPv6 解析、端口可达才跑原命令、`failed to dial` 在恢复模式快速失败、
  看门狗与恢复探测遇 refused / unreachable 只探一次即重启而 timeout 仍重试、
   apply 启动宽限也先做 TCP 探测（closed port 不执行命令，按 attempts / interval
   重试满：attempts=5、Unreachable、耗时远小于 5×command_timeout；open port 才
   运行原命令，命令超时仍按 Timeout 重试）、无 `--server` / refused / failed to
   dial 仍按原路径重试满 attempts、
  `restart_command` 为空会标记待重启并在补上命令后真正重启、换 token/服务器
  不恢复旧转发、离线缓存恢复监听、无缓存不建监听；`wss://` 本地 TLS 握手与
  `ws://` 回环连接；Xray 校验临时文件为 `config.new.json`、校验命令收到 `.json`
  结尾路径；私有 Close code 触发停服并清缓存（网络错误 / 临时故障继续重试）；
  apply 失败仍登记升级；慢下载（阻塞 mock）阻塞期间心跳与流量继续推进；同一
  计划重复下发不并发下载、失败后持久冷却窗口内不重复下载、重启后仍阻止同
  版本、换目标版本恢复、主控清 target 后同版本可重试、成功后同版本不重复；
  Ping 回包是当前真实健康快照（uptime / 磁盘 / 能力字段非零 / 非缺失，旧主控
  落库字段齐全）且 seq=0 不推进正常心跳序列；撤销 / 停服会取消正在阻塞的
  下载且不再开始新尝试；
  接收期望态时冻结的流量立即发送且**先于** apply/restart、等待 ack 时不覆盖
  pending、发送失败保留 pending 并复用同一 seq、连续两次应用不丢增量；
  启动时仅本 Agent 写下的有效清单（token/server/version 与磁盘一致）才启用看门狗
  （xray 被杀会被拉起），第三方非空配置、别的 token / 缺服务器或版本、磁盘漂移、
  全新 Agent 均不启用；首次成功 apply 前看门狗不重启、启用后自愈、退避
  5s/30s/5min 并在健康后重置、真实撤销清清单后不再拉起、重新配对 apply 后恢复；
  同 token 连续顶替按 5s→300s 退避并可区分 AWAY 其它原因；Agent 不做 Desired
  短窗口合并（逐版本 ApplyResult 必须保持一对一，合并由主控写路径队列负责）。
- xray 失败详情：校验命令 stderr 进入 `ApplyResult.error`、健康检查失败带探测
  stderr 与最近 xray 日志、长输出按 2KB/4KB 截断、日志末 30 行与脱敏、成功时
  error 为 `None` 且不执行日志采集。
- `upgrade`：`should_upgrade` 版本数字比较与幂等性；`UpgradeRetry` 首次 30 秒 /
  之后 5 分钟退避、成功或目标变化后的行为；失败目标版本冷却（同版本 / v 前缀 /
  到期 / 换版本）、`upgrade-failed` 0600 原子往返与损坏回退、启动自检与看门狗
  回滚写入失败目标；下载期间置位 stop 后，校验通过也会在落盘前检查点退出，
  不写 pending / 暂存 / 备份；restart 命令卡住会按 `restart_timeout` 超时杀掉；
  重启命令执行中置位 stop 会终止命令、取消看门狗并把旧二进制还原。
- `traffic` 持久化：重启后恢复同一个 `boot_id` / `seq` 重发、ack 清理 pending
  并推进基线且不重复计费、损坏 / 语义不一致 / 换 token 降级为首轮只建基线、
  Ack 绑定换服务器丢弃旧 pending、冻结队列跨进程按序续报。
- `traffic` generation：generation 变化且新计数超过旧基线时按整份新值上报、
  pending 未确认期间重启保留旧 pending 并把重启前后段按顺序入 frozen 队列、
  frozen 快照的 generation 跨进程持久化，配置下发 / 看门狗重启前都先 `freeze`。
- 转发流量：UDP / `both` 按成功转发的数据报 payload 双向累计且不重复、无流量
  为 0、重放期望态不翻倍；TCP 5 次 RST 半途中断覆盖已发送字节、失败建连不误计。
- `nftables` / `realm` 超时：`run_nft_capture` 超时按时返回并杀掉 nft 子进程；
  realm 计数同步超时保留上次 `traffic_in/out`，60s 退避窗口内不再 spawn nft。
- `nftables` conntrack 清理（fake nft + fake conntrack，不依赖 Linux 内核）：
  新增/重复 apply 不调用 conntrack；删除规则只按旧端口清理；端口变化只清理旧
  端口；单目标/多目标目标变化按旧端口去重清理一次；旧 TCP 规则不碰 UDP；
  both→TCP 仍按旧协议清理 UDP；从未成功生效的规则不清理；conntrack 失败/缺失
  不阻断 apply；清空期望态与退出清理句柄按旧端口清理且重复调用幂等；
  参数含 `--orig-dst`、无 `--sport`、IPv4/IPv6 地址族跟随监听地址、通配
  `0.0.0.0` / `::` 按地址族枚举本机地址并去重清理、枚举失败 / 空地址跳过
  （不退化只按端口）、非 IP 主机名跳过、同端口多目标/多规则去重。
- `tunnel::supervisor`：UDP/QUIC 中继的 payload 字节按正确方向计入
  `traffic_in/out`，入口 / 出口端点各计本端，多跳不重复；原有 TCP 计数不变。
- `install_migrate`：旧默认 unit 刷新 / 当前模板保持 / 手改 unit 保留；config
  只补缺失字段、保留已有值与注释、表前插入、非法 TOML 拒绝、重复迁移幂等。

- `state`: fingerprint stability/sensitivity, cache round-trip, drift detection,
  corrupt-cache fallback, 0600/0700 permissions.
- `traffic`: pending/ack, no advance before the protocol-35 ack and advance
  after it, wrong `seq` ignored, old master advances on send, reconnect replays
  the same `seq`, failed queries never move the baseline, first sample only
  establishes the baseline; freezing while awaiting ack queues snapshots without
  overwriting pending, later `seq` reports are produced in order after the ack,
  duplicate snapshots are skipped, a failed sample keeps the frozen queue, and
  freezing with no pending stages a report for immediate send.
- `traffic` generation: a changed generation reports the full new counters even
  above the old baseline, a pending report survives a restart with pre/post
  segments queued in order, frozen-snapshot generations survive a process
  reload, and both desired-state applies and watchdog restarts freeze first.
- Forward traffic: UDP / `both` count successfully forwarded datagram payload
  bytes in both directions exactly once (0 with no traffic, stable across
  desired-state replay); 5 RST-interrupted TCP downloads keep all bytes already
  sent and failed connects count nothing.
- `tunnel::tests`: two same-second v2 connections with distinct nonces both
  succeed, the same nonce is rejected as replay, v1 clients still handshake, a v2
  client falls back once to a v1 server, and the v1 cross-second retry and retry
  cap still hold.
- `tunnel::handshake`: v1/v2 proof vectors, same-second nonce uniqueness, v2
  without a nonce fails closed, ServerHello version echo, unknown versions and
  truncated frames are rejected.
- `main::tests`: `xray_unit` default / custom / empty fallback, heartbeat
  `xray_running`, `require_process_running` and the watchdog health fallback use
  the configured unit; unchanged config with a healthy xray skips the restart; unchanged
  config with an unhealthy xray restarts without changing the fingerprint; stuck
  restart / health commands time out and roll back; the health budget covers a slow
  start beyond 1.2s; health failures are classified stably (connection refused /
  unreachable / timeout / other); a recovery-mode TCP probe of a closed port fails
  immediately (attempts=1, command not executed); both `--server` forms and IPv6 are
  parsed; a reachable port proceeds to the original command; `failed to dial` fails
  fast in recovery; the watchdog and recovery probes restart after a single refused /
  unreachable attempt while timeouts still retry; the apply startup grace also does the
  TCP probe (a closed port skips the command and retries all attempts / intervals with
  attempts=5 and Unreachable, far below 5×command_timeout; an open port runs the
  command and a command timeout still retries as Timeout); commands without
  `--server` and refused / failed to dial output keep the original path and retry for
  all attempts; an empty
  `restart_command` marks a pending restart and retries
  once a command is configured; a token / server change never restores old forwards;
  cached rules restore listeners offline; no cache means no listeners; local `wss://`
  TLS and loopback `ws://` connections; the xray validation temp file is
  `config.new.json` and the validation command receives a `.json` path; private close
  codes stop services and clear caches while network/temporary errors keep retrying;
  a failed apply still registers the upgrade; heartbeats and traffic keep flowing
  while a blocking mock download is stuck; repeated deliveries of the same plan
  never start concurrent downloads, failures are not retried inside the persistent
  cooldown window, the same version stays blocked after a restart, a target change
  recovers, clearing the target allows the same version again, and a succeeded
  target is not repeated; a Ping reply is a current real health snapshot (non-zero
  uptime / disk and all capability fields present in the old master's persisted
  row) with seq=0 that does not advance the normal heartbeat sequence;
  revocation / shutdown cancels a blocked download and starts no new attempt;
  traffic frozen on desired-state
  delivery is sent immediately and **before** apply/restart, awaiting_ack never overwrites
  pending, a failed send keeps pending with the same seq, and two consecutive
  applies lose no delta; the watchdog does not restart before the first successful
  apply and at startup is enabled only by an Agent-written valid manifest
  (token/server/version + disk match, a killed xray is brought back), while a
  third-party non-empty config, a foreign-token / server-less / version-less
  manifest, a drifted disk hash and a fresh Agent all stay off; it self-heals once
  enabled, backs off 5s/30s/5min and resets after a healthy probe, stays off after
  a real revocation (manifest cleared) and resumes after a re-pairing apply;
  repeated same-token replacements back off 5s→300s and are distinguished from
  other AWAY closes; the Agent deliberately does not coalesce desired states in a
  short window (per-version ApplyResult stays one-to-one; the master write-path
  queue owns coalescing).
- xray failure details: validation stderr reaches `ApplyResult.error`, a failed
  health check carries the probe stderr plus the recent xray log, long output is
  capped at 2KB/4KB, only the last 30 log lines are kept and sanitized, and a
  successful apply reports `None` without running log capture.
- `upgrade`: numeric `should_upgrade` comparison and idempotency; `UpgradeRetry`
  first-30s / then-5min backoff and success/target-change behavior; failed-target
  cooldown (same version / optional v prefix / expiry / new version), the
  `upgrade-failed` 0600 atomic round trip and corrupt fallback, and startup checks
  plus watchdog rollbacks recording the failed target; a stop set during download
  is still observed at the pre-write checkpoint after verification, leaving
  binary, pending marker, staging and backup untouched; a hung restart command is
  killed at `restart_timeout`; a stop set while the restart command is running
  after the replacement was committed is ignored (the new binary stays, backup /
  pending remain, and the restart command is not killed).
- `traffic` persistence: restart replays the same `boot_id` / `seq`, ack clears
  pending and advances the baseline without double billing, corrupt /
  inconsistent / foreign-token state degrades to a fresh baseline, ack binding
  discards pending from another server, and the frozen queue survives a restart
  in order. Also: an Ack timeout resends the same `seq` and the same pending
  delta without advancing the baseline, and a real WebSocket connection whose
  master skips the first Ack still answers Ping with a Heartbeat and resends the
  same `boot_id` / `seq`.
- health startup grace: a closed stats port is probed until the minimum
  `health_check_startup_grace_ms` window ends (not merely attempts × interval),
  the original command is not executed meanwhile, a port that opens inside the
  window succeeds on the next probe, and Recovery ignores the window with
  attempts=1; `health_check_startup_grace_ms = 0` keeps the attempts-only
  behavior.
- preflight failure still applies forward removals / updates and appends
  `[agent.apply.forwards_applied]` to the `ok=false` result while the live xray
  config stays untouched.
- `nftables` / `realm` timeouts: `run_nft_capture` returns on time and kills the
  nft child; a realm counter sync timeout keeps the last `traffic_in/out` and
  spawns no nft inside the 60s backoff window.
- `nftables` conntrack cleanup (fake nft + fake conntrack, no Linux kernel
  required): new / repeated applies invoke no conntrack; removing a rule cleans
  only the old port; a port change cleans only the old port; single- and
  multi-target changes clean the old port once after deduplication; an old TCP-only
  rule never touches UDP; both→TCP still cleans the old UDP mapping; rules that
  never became active are not cleaned; missing / failing conntrack does not block
  apply; empty-desired cleanup and the exit cleanup handle clean old ports and are
  idempotent on repeat; arguments include `--orig-dst` and no `--sport`, the address
  family follows the listen address (IPv4/IPv6), wildcard `0.0.0.0` / `::`
  enumerates the local addresses of its own family and cleans each (deduplicated),
  a failed enumeration / empty address set is skipped (never port-only), a non-IP
  hostname is skipped, and same-port multi-target / multi-rule plans are deduplicated.
- `tunnel::supervisor`: UDP/QUIC relay payload bytes feed `traffic_in/out` in
  the right direction, each entry/exit endpoint counts only its own side, and a
  multi-hop chain does not double count; existing TCP accounting is unchanged.
- `install_migrate`: legacy default unit refresh, current template kept, customized
  unit preserved; config only adds missing fields, keeps existing values and
  comments, inserts before tables, rejects invalid TOML, and migration is idempotent.

## 仍存风险 / Residual risks

- nftables 已有连接依赖可选的 `conntrack` 工具清理：未安装、无权限或执行失败只
  warn，旧连接会保留到自然关闭或条目过期。清理按监听地址 + 旧端口过滤，可能
  影响发往同一监听地址/端口的无关连接（依赖主控端口唯一）。通配
  `0.0.0.0` / `::` 现按地址族枚举本机地址逐个清理；本机地址枚举失败 / 空地址 /
  多地址在某次枚举中遗漏、枚举后本机地址变化、以及枚举与 conntrack 执行之间的
  竞态仍可能留下旧连接（或误清新连接）。策略/权重变化也会按目标变化触发清理。
- v2 已解决同秒冲突；但升级期遇到只认 v1 的旧服务端时，回退后的 v1 proof
  仍然一秒只能产生一个，同一秒内的大量重连会按秒排队。服务端对 v1 的接受
  没有截止日期，旧 proof 的重放窗口仍由重放缓存 + ±300s 时间戳兜住。
- 新客户端对旧服务端会先发一次 v2、被拒后再回退 v1：多一个 TLS/QUIC 握手
  往返；只在升级期出现，失败不会降级成明文。
- 健康检查依赖 `stats_query_command` 指向的 API；API 未启用且命令留空时无法
  验证 xray 是否可用，只能跳过并打日志。`restart_command` 为空时若 health 命令
  也为空，只能用 `systemctl is-active <xray_unit>`（默认 `xray`）做进程级确认，
  无法证明新配置已被加载。
- `desired-state.json` 里的隧道 `hop_secret` 与转发目标按 0600 保存；能读该文件
  的本机用户仍可看到这些参数。
- 流量 pending、冻结队列与已确认基线持久化在 `state_dir/traffic-state.json`
  （0600）。同 token/server 重启后用同一个 `boot_id` / `seq` 重发；ack 后清理
  pending 并写回基线；换 token / 服务器丢弃。文件损坏、语义不一致或身份不匹配
  时降级为重新建立基线，这段未确认增量会丢但不会重复计费；state_dir 写失败
  只 warn，进程（尤其升级退出）仍可能丢掉尚未落盘的 pending。若主控已提交但
  ack 丢失，且超过 24 小时回执保留期才重发同一个 `seq`，仍可能按既有回执策略
  重复入账一次。连接断开 / 重连与应用 / 升级退出不再依赖内存：退出前 2 秒
  等待只是尽快拿到 ack，超时也不丢。主控不回 Ack 时同一连接不会永久停报：
  `traffic_ack_timeout_ms` 超时后会重发同一 `seq` 的 pending 并继续心跳。
- 后台升级任务在网络下载 await 点被取消之外，校验通过后的同步阶段会在
  落盘前、暂存后、备份后/替换前、看门狗注册后检查共享 `stop` 标志（命中则
  清理暂存、取消看门狗、必要时还原旧二进制并停在替换前）。**rename 成功即
  提交**：之后即使 stop 置位（自升级 `systemctl restart` 的 SIGTERM）也不
  回滚旧二进制、不清理 pending / backup、不杀重启命令（只受
  `restart_timeout_secs` 约束），worker 也不因 stop 取消正在进行的 attempt。
  剩余窗口：最后一次检查点与 rename 之间的极小竞态；`systemctl` 已提交给
  PID1 的 restart job 无法撤回；新版本若起不来由看门狗超时回滚。
- 同 token 的两个 Agent 仍会互相顶替（主控协议未改，不做拒绝/去重）：Agent 只能
  靠 5s→300s 退避与重复部署诊断降低频率；彻底消除需主控拒绝第二连接并提示，或
  运维停掉重复实例。
- tc 安全阀在断线 30 秒后仍会删除限速规则（原有设计），离线恢复只保证转发 /
  隧道 / DNAT 端口不断。

- nftables established connections rely on the optional `conntrack` tool for cleanup:
  if it is missing, unprivileged or fails, the Agent only warns and old connections
  remain until they close or their entry expires. Cleanup filters by listen address +
  old port and may affect unrelated connections to that address/port (relying on
  unique forward ports). Wildcard `0.0.0.0` / `::` rules now enumerate local
  addresses of their family and clean each; a failed enumeration / empty set, an
  address missed by an enumeration, a local-address change after enumeration, or
  the race between enumeration and executing conntrack can still leave old flows
  (or delete a new one). Strategy/weight changes also trigger cleanup as target
  changes.
- v2 fixes the same-second collision; when the peer is a v1-only legacy server, the
  fallback proof still yields one usable dial per second, so a burst of reconnects
  queues up by second. The server accepts v1 with no planned cut-off; the replay
  cache plus the ±300s timestamp window still bound the replay window.
- A new client talking to an old server first offers v2 and falls back to v1 after
  the rejection: one extra TLS/QUIC handshake round trip during the upgrade window
  only. The failure path never downgrades to plaintext.
- The health check depends on the API behind `stats_query_command`; when the API is
  disabled and the command is empty, the Agent can only skip it with a warning.
  With an empty `restart_command` and no health command, it can only confirm the
  process via `systemctl is-active <xray_unit>` (default `xray`), which cannot
  prove the new config loaded.
- `desired-state.json` stores tunnel `hop_secret` values and forward targets at 0600;
  local users able to read that file can still see them.
- Pending traffic reports, the frozen queue and the acknowledged baseline are
  persisted in `state_dir/traffic-state.json` (0600). After a restart with the
  same token/server the same `boot_id` / `seq` is replayed; ack clears pending and
  writes the new baseline; a token/server change discards the file. A corrupt,
  inconsistent or foreign file degrades to re-establishing the baseline: that
  unacknowledged delta is lost but never double billed; a state_dir write failure
  only warns, so pending may still be lost if it never reached disk (for example
  on an upgrade exit). If the master committed but the ack was lost and the Agent
  replays the same `seq` after the 24-hour receipt retention window, it may be
  billed once more under the existing receipt policy. Disconnects and
  apply/upgrade exits no longer rely on memory: the 2-second wait before exit is
  only a best-effort chance to receive the ack; a timeout loses nothing.
- Besides cancellation at network download await points, the post-verification
  synchronous phase checks the shared `stop` flag before writing to disk, after
  staging, after backup / before replace, and after watchdog registration (a stop
  cleans staging, cancels the watchdog and, if needed, restores the old binary
  before replacing). **A successful `rename` is the commit point**: after that,
  even a stop (the SIGTERM from the self-upgrade `systemctl restart`) does not
  restore the old binary, clean pending / backup, or kill the restart command
  (bounded only by `restart_timeout_secs`), and the worker does not cancel an
  in-flight attempt on stop. Remaining windows: the tiny race between the last
  checkpoint and the rename, and a `systemctl` restart job already submitted to
  PID1 cannot be withdrawn; a new version that fails to start is still rolled
  back by the watchdog timeout.
- Two Agents sharing one token still replace each other (the master protocol is
  unchanged: no rejection or de-duplication). The Agent only lowers the frequency
  with 5s→300s backoff and duplicate-deployment diagnostics; removing the loop needs
  the master to reject the second connection with a hint, or the operator to stop
  the duplicate instance.
- The tc safety valve still removes limits 30s after contact is lost (pre-existing
  design); offline restore only guarantees forwards / tunnels / DNAT stay up.

## 第 17 轮 Agent 读代码项收口 / Round-17 agent code-reading follow-ups

- **WebSocket 保活与读空闲超时**：连接循环按 `ws_ping_interval_ms`（默认
  `30000`，0 按默认）发送空 payload 的标准 WebSocket Ping；`ws_idle_timeout_ms`
  （默认 `90000`，0 按默认；实际值不小于 Ping 间隔的 2 倍）内没有收到任何
  入站帧（Text / Binary / Ping / Pong）就返回错误、由外层按现有退避重连。
  任何入站帧都会刷新读空闲；处理一条消息耗时较长时，处理结束后重新计时，
  不会把「正在应用配置」误判为断线。
  English: the connection loop now sends an empty-payload standard WebSocket Ping
  every `ws_ping_interval_ms` (default `30000`; `0` means default) and treats the
  connection as dead when no inbound frame (Text / Binary / Ping / Pong) arrives
  for `ws_idle_timeout_ms` (default `90000`; `0` means default; effective value is
  at least twice the ping interval). Any inbound frame refreshes the idle timer,
  and the timer is restarted after long message handling so applying config is
  not mistaken for a dead link.
- **升级前核对二进制自报版本**：暂存 `<exe>.new` 后、备份 / rename 之前执行
  新二进制 `--version`，必须退出 0 且输出版本与 `plan.version` 一致（允许
  可选 `v` 前缀）。执行失败、超时、空输出或不匹配都会清理暂存 / pending /
  helper 后拒绝；线上文件不动，也不写持久失败冷却（只走内存退避）。
  English: after staging `<exe>.new` and before backup / rename, the agent runs
  the staged binary with `--version` and requires exit 0 plus output equal to
  `plan.version` (optional leading `v` is accepted). Failure, timeout, empty
  output or mismatch cleans staging / pending / helper and rejects the upgrade;
  the live binary is untouched and no persistent failed-target cooldown is
  written (in-memory retry backoff only).
- **流量采样子进程移出采样锁**：`statsquery` 与 xray generation 探测使用
  `spawn_blocking` 在采样状态锁之外执行；每个采样器有一把 capture gate 串行化
  采样，保持快照顺序和 pending / frozen / seq 的去重语义，状态锁只在读取探针
  与合并结果时短暂持有。
  English: `statsquery` and the xray generation probe now run in `spawn_blocking`
  outside the sampler state mutex. A per-sampler capture gate serializes captures
  so snapshot ordering and the pending / frozen / seq no-duplicate semantics are
  preserved; the state lock is held only briefly to read the probe and merge the
  captured result.
- **tc 安全阀失败可重试**：删除自己的 handle 失败时保留 `applied` 与原始 root
  快照（不提前清掉、不恢复 root），下一次安全阀检查 / cleanup / apply 继续
  重试；只有删除成功后才清 `applied` 并恢复原始根队列。
  English: when deleting the agent's own qdisc handle fails, `applied` and the
  original-root snapshot are retained (not cleared, root not restored) so the
  next safety-valve check / cleanup / apply retries; only a successful delete
  clears `applied` and restores the original root qdisc.
- **配置下发重启核对 xray generation**：apply 路径在 `restart_command` 前后读取
  xray 进程 generation（systemd `MainPID` + 启动时间，读不到时退回 `/proc`
  starttime）；两侧都可观测且完全相同则按重启失败回滚旧配置，不再报
  `applied=true`。平台读不到 generation（例如 macOS 无 systemd）保持旧行为。
  English: the config apply path records the xray process generation (systemd
  `MainPID` + start time, falling back to `/proc` starttime) before and after
  `restart_command`; if both sides are observable and identical the apply is
  treated as a failed restart and rolls back instead of reporting
  `applied=true`. Environments where generation is unavailable (for example
  macOS without systemd) keep the old behavior.

## 第 17 轮后续 / Round-17 follow-up: async apply, traffic chunks and runtime reports

- **期望态应用移出 WS 读循环**：每个连接有一个独占 `ForwardEngines` 的串行
  worker，主循环只读帧 / 回 Ping / 发心跳 / 收 worker 结果。Desired 用容量 8
  的 FIFO：in-flight 不取消、不合并；溢出时跳过最旧的 pending 并先按版本顺序
  回 `ApplyResult { ok:false, error: "[agent.apply.superseded] …" }`，再继续
  后面的版本，保证版本结果有序且 payload 有界。应用慢时 Ping/Pong 仍及时；
  worker 完成早期失败上报并由主循环写 WS 后才继续回滚。连接关闭 / 升级等待
  in-flight 完成并收回 `ForwardEngines`。
  English: each connection owns a serial worker with exclusive `ForwardEngines`;
  the read loop handles Ping, heartbeats and worker results. Desired uses a
  FIFO of capacity 8: in-flight is never cancelled or coalesced; on overflow the
  oldest pending version is skipped with an ordered
  `ApplyResult { ok:false, error: "[agent.apply.superseded] …" }` before newer
  versions run, keeping results ordered and payload bounded. Ping/Pong stays
  responsive during slow applies; the worker waits for the main loop to write an
  early failure report before rolling back. Disconnect / upgrade drains in-flight
  work and returns `ForwardEngines`.
- **流量 generation 双读 + 分块**：采样前后各读一次 xray generation，不一致或
  配置了探针却返回 None 时整轮丢弃且不改基线；大报告按完整 JSON ≤512 KiB 拆成
  多个独立 seq 分块（同一 boot_id），每块独立持久化/确认，全部确认才提交基线；
  `traffic-state.json` v2 逐块保存 ack 状态并兼容 v1。详见 `docs/METERING.md`。
  English: generation is read before and after statsquery; a mismatch or (with a
  configured probe) a `None` discards the round without touching the baseline.
  Oversized reports are split by complete JSON frame (≤512 KiB) into independent
  seq chunks with one boot_id; each is persisted/acked separately and the baseline
  advances only after all are acked. `traffic-state.json` v2 stores per-chunk ack
  state and reads v1; see `docs/METERING.md`.
- **RuntimeReport（协议 39）**：Agent 在心跳 tick / 升级失败通知后发送可选
  `RuntimeReport { upgrade_failure, tc_error }`；旧主控忽略未知 variant。主控把
  `upgrade_failure` 写入匹配 pending 升级的 `agent_upgrades.error`（状态仍为
  pending，同步 running 批量 item 的 error），使面板无需等 900 秒超时；tc 错误
  记录 master warn。没有错误时不发送，重复错误去重。
  English: the Agent sends an optional `RuntimeReport { upgrade_failure,
  tc_error }` on heartbeat ticks / upgrade failure notifications (protocol 39);
  old masters ignore the unknown variant. The master writes a matching
  `upgrade_failure` into the pending `agent_upgrades.error` (status stays
  pending, running batch item error updated too) so the panel sees the cause
  before the 900s timeout; tc errors are logged as master warnings. Nothing is
  sent when there is no error, and repeated errors are deduplicated.
- **服务器列表直达升级失败原因（NEW-5）**：`GET /api/v1/servers` 的每个 item 新增
  `agent_upgrade_error: string | null` 与 `agent_upgrade_phase: string | null`，取自
  该服务器**最新 pending 升级记录**（`phase` 口径与升级历史一致：`waiting_ack` /
  `stabilizing`；`error` 为空串时输出 `null`）。没有 pending 记录（含取消 / 已结束）
  时两者均为 `null`。Agent 失败重试期间记录仍是 pending，面板可直接在「待升级」行
  展示最近错误，不必等待 900 秒超时或逐台打开升级历史；历史接口与原字段不变。
  English: each `GET /api/v1/servers` item now carries
  `agent_upgrade_error: string | null` and `agent_upgrade_phase: string | null`,
  taken from the server's latest **pending** upgrade record (same `phase` values as
  the upgrade history: `waiting_ack` / `stabilizing`; an empty error is emitted as
  `null`). Both are `null` when there is no pending record (including cancelled /
  finished ones). While the Agent is retrying a failed upgrade the record stays
  pending, so the panel can show the latest failure on the "pending upgrade" row
  without waiting for the 900s timeout or opening each history dialog; the history
  endpoint and existing fields are unchanged.
- **tc 网卡消失**：删除自己的 qdisc 返回 `Cannot find device` / `No such device`
  / ENODEV 时视为 qdisc 已随网卡消失：清除 `applied` 与该接口的原始 root 快照，
  不再每轮重试；网卡恢复后重新快照并应用。其它删除错误仍保留 applied 重试。
  tc `last_error` 在报错时设置，成功 apply/清理/安全阀后清空，并经 RuntimeReport
  上报主控日志。
  English: when deleting our qdisc reports ENODEV (`Cannot find device` / `No such
  device`), the qdisc is treated as gone with the interface: clear `applied` and
  that interface's original-root snapshot instead of retrying forever; after the
  interface returns, snapshot and apply again. Other delete failures retain
  `applied` for retry. `last_error` is set on failure, cleared on successful
  apply/cleanup/safety-valve and reported via RuntimeReport master logs.

## 第 18 轮：运行参数、权限漂移与外部命令超时 / Round 6: runtime limits, permission drift and command timeouts

### 新增配置项 / New config keys

以下字段都是可选键（`#[serde(default)]`）：旧 `config.toml` 不写也能启动，升级后按默认值
生效，不需要迁移；`0` 的语义按字段区分，**不是一律关闭**。

| 键 / Key | 默认 / Default | `0` 语义 | 说明 / Notes |
|---|---|---|---|
| `ws_connect_timeout_ms` | `12000` | 按默认 12s | WebSocket 建连（TCP + TLS + HTTP upgrade）与建连后发送 Hello 各自使用同一超时预算；半开/黑洞链路不会无限等待，超时走外层重连退避 / connect and Hello send each use this budget; timeout returns to reconnect backoff |
| `forward_tcp_max_connections` | `8192` | 按默认 8192 | native TCP 转发全局限额（所有规则合计活跃连接数），与 unit `LimitNOFILE=65535` 配套：65535 给监听/UDP/隧道/进程自身留余量 / global native-TCP active connection cap, paired with `LimitNOFILE=65535` |
| `forward_tcp_max_connections_per_rule` | `2048` | 按默认 2048 | native TCP 单条规则活跃连接上限 / per-rule active connection cap |
| `forward_tcp_idle_timeout_secs` | `600` | 按默认 600（**不是关闭**） | 两个方向在这么长时间内都没有转发出字节即关闭连接，避免半开连接长期占 fd/名额 / close after no bytes in either direction for this long |
| `forward_tcp_max_lifetime_secs` | `0` | **不限制** | 非 0 时即使连接一直有流量，超过该时长也关闭（生命周期硬上限） / `0` = unlimited; positive = hard lifetime cap even with traffic |

`LimitNOFILE=65535` 由默认 systemd unit 设置；Agent 自升级时若 unit 仍是已知默认模板会刷新，
手改过的 unit 保留并提示人工对比。把 `LimitNOFILE` 调低到低于连接上限之和，会导致新连接因
fd 耗尽失败（限额是上限，不是预留）。默认连接上限与 unit 的关系：
`8192` 全局 + 监听/UDP/隧道/日志/进程自身余量 < `65535`。

English: these keys are optional serde defaults, so existing `config.toml` files keep working
after an upgrade without migration. `ws_connect_timeout_ms` (default 12000; `0` = default) bounds
the connect handshake and the Hello send (each uses this budget); `forward_tcp_max_connections` (8192) and
`forward_tcp_max_connections_per_rule` (2048) cap native TCP connections globally/per rule (paired
with the unit's `LimitNOFILE=65535`, which leaves headroom for listeners, UDP, tunnels and the
process itself); `forward_tcp_idle_timeout_secs` (600; `0` = default, **not** disabled) closes
connections with no bytes in either direction; `forward_tcp_max_lifetime_secs` (`0` = unlimited,
positive = hard cap). Lowering `LimitNOFILE` below the connection budgets causes fd exhaustion;
self-upgrade refreshes known default units and leaves hand-edited units intact with a warning.

### 受管文件权限漂移 / Managed-file permission drift

- `fingerprint` 与缓存完整性检查包含受管文件的 **mode**；`applied_files_match_desired_modes`
  逐条比较磁盘实际 mode 与当前期望（旧缓存无 mode 字段时按私钥 0600 / 其它 0644 推断）。即使
  版本与内容哈希都没变，只要权限被 `chmod` 放宽/改掉，`desired_needs_apply` 也为真，重放同一
  期望态把权限修回；启动加载发现漂移时整份已应用缓存判不完整并丢弃，不把坏权限当成已收敛。
- 启动时 `harden_managed_files` 对受管清单里的文件**只收紧不放宽**：仅处理当前 token 清单
  记录、路径在允许根内、普通文件（非符号链接）且内容哈希仍与清单一致的文件；用户替换过内容
  的文件绝不改权限。权限已是期望的更严值（如证书 0600）时保持；失败只 warn，不阻断启动。
- 期望态本身改变文件 mode（同版本）也会触发重新收敛。

English: the applied fingerprint/intact check includes managed-file **modes**, and
`applied_files_match_desired_modes` compares on-disk modes with the desired ones (legacy entries
without a mode fall back to 0600 for private keys and 0644 otherwise). A version-unchanged
`chmod` drift forces a re-apply and, at startup, makes the applied cache count as incomplete so it
is discarded. Startup `harden_managed_files` only **tightens** files recorded in the current-token
manifest that are regular files inside allowed roots with a matching content hash (user-replaced
files are never touched); already-stricter permissions stay, and failures only warn.

### 外部命令超时与进程组清理 / External-command timeouts and process-group cleanup

- 外部命令统一走 `run_program_bounded` / `run_program_wait`：命令行按空白拆分、不经过 shell，
  额外参数用独立 argv 追加；stdin 为 null，stdout/stderr 由独立线程排空，避免管道写满卡死。
- 子进程作为独立进程组 leader 启动；超时或停止时对整个进程组 `SIGKILL`，不会只杀掉
  `sh -c` 而让孙进程继续占用管道/资源；超时/停止路径不 join 读线程（防止继承管道的孙进程把
  超时变成无限等待），返回超时后由调用方按失败处理（重启/校验失败 → 回滚）。
- 明确预算：重启与 `xray -test` 校验 `restart_timeout_secs`（默认 60s，0 按默认 60s）；单次
  健康探测 `health_check_timeout_ms`（默认 2000ms，0 按默认）；启动宽限
  `health_check_startup_grace_ms`；xray 日志采集 10s；`systemctl is-active` 与 `df` 2s；
  看门狗控制命令 10s；暂存二进制 `--version` 核对 10s；nftables 命令 5s（探测 2s）。
- 超时归类为 `timeout`（健康探测）/ 重启失败并回滚，不会无限阻塞收敛线程；`health_check_*`
  的 0 语义与 `forward_tcp_idle_timeout_secs` 不同（见上表）。

English: external commands go through `run_program_bounded` / `run_program_wait` (whitespace split,
no shell, extra argv appended, null stdin, stdout/stderr drained by reader threads). Each child is
its own process-group leader; timeout or stop sends `SIGKILL` to the whole group so grandchildren
cannot keep pipes or resources, and the timeout/stop path does not join reader threads (so an
inherited pipe cannot turn a timeout into an infinite wait). Budgets: `restart_timeout_secs`
(default 60 s; 0 = default) for restart and xray validation, `health_check_timeout_ms` (default
2000 ms; 0 = default) per probe, startup grace, 10 s xray log capture, 2 s for `systemctl
is-active` / `df`, 10 s watchdog control, 10 s staged-binary `--version` check, and 5 s nftables
commands (2 s probes). Timeouts are classified as `timeout` / failed restart and trigger rollback
instead of blocking convergence.

### 旧版本期望态与排队溢出 / Stale and superseded desired states

- `[agent.apply.stale]`：入站期望态版本低于已应用版本（来自本地缓存/已应用清单）时拒绝覆盖，
  回 `ApplyResult { ok:false, error:"[agent.apply.stale] …" }`，已应用缓存与线上配置保持不动；
  旧版本不能绕过版本单调性，也不能借指纹不同把设备回退。
- `[agent.apply.superseded]`：队列溢出时最旧的待执行版本被合并，轮到它时按版本顺序回失败结果
  （详见上一节「期望态应用移出 WS 读循环」）；in-flight 版本不受影响。
- 两者都是最终 `ApplyResult` 错误，主控原样落库/展示；取消升级（
  `POST /api/v1/servers/{id}/upgrade/cancel`）只清 `agent_target_version` 并重发期望态，
  在线 Agent 收到 `agent_upgrade = None` 后停止重试，不回滚当前已运行版本，见
  [DEPLOY.md](DEPLOY.md)。

English: `[agent.apply.stale]` rejects a desired-state version older than the applied version (from
the local cache/manifest) with a failed `ApplyResult`, leaving the applied cache and live config
untouched; an older version can never roll the host back by presenting a different fingerprint.
`[agent.apply.superseded]` is the ordered failure for the oldest queued version dropped on queue
overflow; the in-flight version is unaffected. Both are final `ApplyResult` errors surfaced by the
master. Cancelling an upgrade clears `agent_target_version` and republishes desired state; the
Agent sees `agent_upgrade = None`, stops retrying, and does not roll back the running version (see
[DEPLOY.md](DEPLOY.md)).


## 第 19 轮：升级稳定确认窗口 / Round 7: upgrade confirmation stability window

### 配置项 / Config key

| 键 / Key | 默认 / Default | `0` 语义 | 说明 / Notes |
|---|---|---|---|
| `upgrade_confirm_stable_secs` | `60` | 按默认 60s（**不是关闭**） | 新版本收到首次 Ack 后还要稳定运行这么久才写 `upgrade-ok`、清 pending 并停止回滚看门狗。启用看门狗时自动收窄到 `upgrade_watchdog_secs - 10`（至少 1s），避免看门狗在新版本来得及确认前回滚；收窄时记 WARN / duration before confirmation; clamped to leave a 10s margin before the rollback watchdog when enabled |

### 行为 / Behavior

- 主控 Ack 分支不再立即调用 `confirm_upgrade`：只有 pending 升级目标与当前运行版本一致时，
  才在 `LocalState` 记录本进程首次 Ack 时间；旧版本进程收到 Ack 不会启动确认窗口。
- 独立后台任务从首次 Ack 起等待稳定窗口（跨断线重连不重置；进程重启重新计时），满窗后
  在 blocking 线程调用 `confirm_upgrade`：再次校验 pending 目标与当前版本，写 `upgrade-ok`
  （临时文件 + fsync + rename）、清理 pending 并停看门狗。窗口内进程崩溃时任务随进程消失，
  看门狗按原计划回滚；窗口内没有 Ack 时不会确认。
- 主控侧升级记录仍以 `pending` 展示，但 API 额外返回派生 `phase`：
  `waiting_ack`（已下发等新版本上线）/ `stabilizing`（已收到新版本心跳、稳定窗口未满）/
  `succeeded` / `failed` / `cancelled`；前端历史记录据此显示“稳定观察中”。主控稳定窗口
  `UPGRADE_STABLE_SECS = 60` 与 Agent 默认窗口一致，`succeeded` 仍只在窗口满后写入。

English: on the master Ack the Agent no longer confirms immediately. Only when the pending upgrade
target equals the running version does it record the first-Ack time in process-local state; an
old-version process cannot arm the window. A background task waits the stability window (retained
across reconnects, restarted with the process), then calls `confirm_upgrade` on a blocking thread
to re-check the target, write `upgrade-ok` (temp + fsync + rename), remove the pending marker and
stop the rollback watchdog. If the process crashes inside the window the task disappears and the
watchdog still rolls back; no Ack means no confirmation. The master keeps the record `pending` but
adds a derived `phase` (`waiting_ack` / `stabilizing` / `succeeded` / `failed` / `cancelled`), and
the web upgrade history renders “Stabilizing”. The master's `UPGRADE_STABLE_SECS = 60` matches the
Agent default; `succeeded` is still written only after the window elapses.
`upgrade_confirm_stable_secs = 0` means the default (not disabled); when the watchdog is enabled it
is clamped to `upgrade_watchdog_secs - 10` (minimum 1s) with a WARN so the watchdog cannot fire
before confirmation.
