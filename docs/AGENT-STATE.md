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
- `tunnel::tests`：v2 同秒不同 nonce 两条连接都成功、同 nonce 重放被拒、
  v1 旧客户端仍可握手、v2 客户端对 v1 服务端回退一次、v1 跨秒重试与重试上限。
- `tunnel::handshake`：v1/v2 proof 向量、同秒 nonce 唯一性、v2 缺 nonce
  fail-closed、ServerHello 版本回显、未知版本与截断帧拒绝。
- `main::tests`：配置未变不重启、进程重启后仍不重启、配置/受管文件变化必重启、
  健康检查失败回滚并重启、离线缓存恢复监听、无缓存不建监听。

- `state`: fingerprint stability/sensitivity, cache round-trip, drift detection,
  corrupt-cache fallback, 0600/0700 permissions.
- `traffic`: pending/ack, same-`seq` retry after failure, failed queries never move
  the baseline, first sample only establishes the baseline.
- `tunnel::tests`: two same-second v2 connections with distinct nonces both
  succeed, the same nonce is rejected as replay, v1 clients still handshake, a v2
  client falls back once to a v1 server, and the v1 cross-second retry and retry
  cap still hold.
- `tunnel::handshake`: v1/v2 proof vectors, same-second nonce uniqueness, v2
  without a nonce fails closed, ServerHello version echo, unknown versions and
  truncated frames are rejected.
- `main::tests`: unchanged config skips restart, process restart still skips it,
  config/managed-file changes restart, health-check failure rolls back and restarts,
  cached rules restore listeners offline, no cache means no listeners.

## 仍存风险 / Residual risks

- v2 已解决同秒冲突；但升级期遇到只认 v1 的旧服务端时，回退后的 v1 proof
  仍然一秒只能产生一个，同一秒内的大量重连会按秒排队。服务端对 v1 的接受
  没有截止日期，旧 proof 的重放窗口仍由重放缓存 + ±300s 时间戳兜住。
- 新客户端对旧服务端会先发一次 v2、被拒后再回退 v1：多一个 TLS/QUIC 握手
  往返；只在升级期出现，失败不会降级成明文。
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

- v2 fixes the same-second collision; when the peer is a v1-only legacy server, the
  fallback proof still yields one usable dial per second, so a burst of reconnects
  queues up by second. The server accepts v1 with no planned cut-off; the replay
  cache plus the ±300s timestamp window still bound the replay window.
- A new client talking to an old server first offers v2 and falls back to v1 after
  the rejection: one extra TLS/QUIC handshake round trip during the upgrade window
  only. The failure path never downgrades to plaintext.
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
