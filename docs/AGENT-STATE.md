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
| `xray-applied.json` | `version`、`config_sha256`、`fingerprint`、受管文件路径与内容哈希 | 判断「配置没变，不要重启 xray」 |
| `desired-state.json` | `version`、`forwards`（含隧道参数）、`nodes` | 主控不可达时先恢复本地转发 / 隧道 / DNAT 和限速 |

| File | Contents | Purpose |
|---|---|---|
| `xray-applied.json` | `version`, `config_sha256`, `fingerprint`, managed-file paths + content hashes | Skip needless xray restarts |
| `desired-state.json` | `version`, `forwards` (including tunnel specs), `nodes` | Restore local forwards / tunnels / DNAT and node limits while the master is unreachable |

`fingerprint` 覆盖 xray 配置与全部受管文件（按路径排序后计算，模式也参与）。
启动时先校验磁盘上的 xray 配置与受管文件哈希；被手工改过或删掉时整份缓存失效，
下一次期望态会重新收敛，避免把坏状态永久当成「已经应用」。
缓存损坏、目录只读等情况只 `warn`，不影响 Agent 启动。

The `fingerprint` covers the xray config plus every managed file (sorted by path,
mode included). At startup the live config and files are hashed again; a manual
edit or deletion invalidates the cache so the next desired state is reapplied.
Corrupt caches or a read-only directory only log a warning and never block startup.

## 何时重启 xray / When xray restarts

收到期望态后，只有下列任一条件成立才重启：

1. 期望态版本比已应用版本新；
2. xray 配置 + 受管文件的指纹与缓存不同；
3. 磁盘上的 xray 配置哈希与缓存记录的 `config_sha256` 不同（手工改动）；
4. 没有可用缓存（首次启动 / 缓存损坏）。

版本相同且指纹一致时只重新对齐转发、隧道、DNAT 与 tc 规则，**不 restart xray**，
已有连接保持不断。进程重启后从 `xray-applied.json` 恢复版本与指纹，因此 Agent
自身重启也不会无条件重启 xray。

After a desired state arrives, xray restarts only if one of these holds: the version
is newer; the config + managed-file fingerprint changed; the live config hash no
longer matches the cached one; or no usable cache exists. When version and
fingerprint match, forwards / tunnels / DNAT / tc are re-aligned without restarting
xray, so existing connections stay alive. The version and fingerprint are loaded
from `xray-applied.json` on process start.

## 重启后的健康检查与回滚 / Health check and rollback

`restart_command` 的退出码只说明 systemd（或其它服务管理器）接受了动作，不代表
xray 真的可用。重启成功后用 `stats_query_command`（默认
`xray api statsquery --server=127.0.0.1:10085`）做健康检查，最多 5 次、间隔
300ms；命令为空时跳过并 `warn`。

A zero exit status from `restart_command` only means the service manager accepted
the request. After a successful restart the Agent probes `stats_query_command`
(default `xray api statsquery --server=127.0.0.1:10085`) up to 5 times at 300ms
intervals. An empty command skips the probe with a warning.

健康检查失败（或 restart 本身失败）时：

1. 把线上配置恢复成上一版（没有上一版则删除新写入的文件）；
2. 用恢复后的配置**再 restart 一次**；
3. 再跑一次健康检查；
4. `ApplyResult` 返回 `ok = false`，错误信息分别列出「原始失败 / 文件回滚 /
   回滚后重启 / 回滚后健康检查」的结果。

On a failed health check (or failed restart) the Agent restores the previous config
(or removes the new file when there was none), restarts again, re-runs the health
check, and reports `ok = false` with each step's outcome. A runtime failure is never
reported as success.

## 离线启动恢复 / Offline startup restore

进程启动时先读 `desired-state.json`，在主控连接建立之前就把上次收敛成功的
native / realm / tunnel / nftables 转发与节点限速恢复；随后照常连接主控，用新
期望态做多退少补的收敛。主控不可达时端口不会因为 Agent 重启而全断。

On startup the Agent loads `desired-state.json` and restores the last applied
native / realm / tunnel / nftables forwards and node limits **before** connecting to
the master. It then converges to the new desired state as usual. Ports therefore
survive an Agent restart while the master is unreachable.

## 隧道拨号重试 / Tunnel dial retries

TLS 隧道的 proof 是 `HMAC(hop_secret, hop_id || 秒级时间戳)`，同一秒的第二次
拨号会被服务端 replay cache 拒绝。客户端把「重放」识别为可重试错误：先等到
下一个整秒，再叠加 0–1 秒随机抖动后重拨，最多 3 次；其它握手错误不重试。
协议不变（加 nonce 需要另开协议版本）。

The TLS tunnel proof is `HMAC(hop_secret, hop_id || second timestamp)`, so a
second dial within the same second is rejected by the replay cache. The client
treats "replay" as retryable: it waits for the next whole second, adds 0–1s of
jitter, and dials again, up to 3 times. Other handshake errors are not retried.
The wire protocol is unchanged (a nonce needs a separate protocol version).

## 流量上报 / Traffic reports

采样得到的增量先暂存为一份带 `seq` 的未确认报告；`ws.send` 成功后才提交基线
（ack）。发送失败时报告保留，重连后重试同一个 `seq`；主控按
`(server_id, boot_id, seq)` 幂等去重。未确认期间不再采样，避免把新快照混进
同一个 `seq` 被去重键静默丢弃。新进程的第一次成功采样仍只建立基线、不报历史
累计值。

Sampled deltas become an unacknowledged report with a `seq`. The baseline advances
only after `ws.send` succeeds. A failed send keeps the report and retries the same
`seq` after reconnecting; the master deduplicates by `(server_id, boot_id, seq)`.
No new sampling happens while a report is unacknowledged, so a newer snapshot can
never be merged into an already-recorded `seq`. The first successful sample of a new
process still only establishes the baseline.

## 测试 / Tests

- `state`：指纹稳定性/敏感性、缓存往返、磁盘漂移检测、损坏缓存回退、0600/0700。
- `traffic`：pending/ack、失败重试同 `seq`、失败查询不覆盖基线、首轮只建基线。
- `tunnel::tests`：同秒重试成功、重试上限、重试等待跨秒、原有重放拒绝仍保留。
- `main::tests`：配置未变不重启、进程重启后仍不重启、配置/受管文件变化必重启、
  健康检查失败回滚并重启、离线缓存恢复监听、无缓存不建监听。

- `state`: fingerprint stability/sensitivity, cache round-trip, drift detection,
  corrupt-cache fallback, 0600/0700 permissions.
- `traffic`: pending/ack, same-`seq` retry after failure, failed queries never move
  the baseline, first sample only establishes the baseline.
- `tunnel::tests`: same-second retry succeeds, retry cap, cross-second delay, and
  the original replay rejection still holds when retries are exhausted.
- `main::tests`: unchanged config skips restart, process restart still skips it,
  config/managed-file changes restart, health-check failure rolls back and restarts,
  cached rules restore listeners offline, no cache means no listeners.

## 仍存风险 / Residual risks

- TLS 隧道的 proof 仍然一秒只能产生一个；同一秒内的大量重连会按秒排队
  （非零抖动不能改变同一秒的 proof），彻底解决需要 nonce + 协议升版。
- 健康检查依赖 `stats_query_command` 指向的 API；API 未启用且命令留空时无法
  验证 xray 是否可用，只能跳过并打日志。
- `desired-state.json` 里的隧道 `hop_secret` 与转发目标按 0600 保存；能读该文件
  的本机用户仍可看到这些参数。
- 流量 pending 报告只在内存里：Agent 进程重启后按「首次采样只建基线」处理，
  上次确认之后、重启之前的增量不会补报（与既有计费口径一致）。
- 缓存完好但 xray 在 Agent 停机期间已经崩溃时，启动阶段不会主动重启它
  （避免误判打断健康连接）；要等下一次配置/版本变化或人工重启。
- tc 安全阀在断线 30 秒后仍会删除限速规则（原有设计），离线恢复只保证转发 /
  隧道 / DNAT 端口不断。

- The TLS tunnel proof still yields one usable dial per second; a burst of reconnects
  queues up by second (jitter cannot change the proof within a second). A real fix
  needs a nonce and a protocol version bump.
- The health check depends on the API behind `stats_query_command`; when the API is
  disabled and the command is empty, the Agent can only skip it with a warning.
- `desired-state.json` stores tunnel `hop_secret` values and forward targets at 0600;
  local users able to read that file can still see them.
- Pending traffic reports live in memory only: after an Agent process restart the
  first sample just establishes the baseline, so deltas collected but not yet
  acknowledged before the restart are not re-reported (same billing semantics as
  before).
- If the cache is intact but xray crashed while the Agent was down, startup does
  not proactively restart it (to avoid interrupting healthy connections on a false
  positive); it waits for the next config/version change or an operator restart.
- The tc safety valve still removes limits 30s after contact is lost (pre-existing
  design); offline restore only guarantees forwards / tunnels / DNAT stay up.
