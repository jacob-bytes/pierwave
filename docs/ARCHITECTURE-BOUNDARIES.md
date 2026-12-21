# 架构边界设计 / Architecture boundary designs

状态 / Status: **第 1 节 per-rule worker 已实现并成为默认（legacy 可显式回退）/ Section 1 per-rule workers implemented and now the default (legacy remains an explicit fallback)；第 2–4 节为设计稿 / sections 2–4 remain design proposals**
基线 / Baseline: master 0.19.21 / proto-v0.7.0（协议 37）/ agent 0.19.13

本文只讨论仍存在的架构边界，不把这些边界伪装成普通 bug。每一项都给出：
当前行为、目标模型、兼容/迁移方案、明确不做的事和验收条件。

This document covers the remaining architectural boundaries only. Each item lists the
current behavior, target model, compatibility/migration plan, explicit non-goals and
acceptance criteria.

---

## 1. Realm 进程模型 / Realm process model

### 当前 / Current

默认 `realm_process_mode = "per_rule"`：`RealmSupervisor` 为每个
`DesiredForward.id` 运行一个独立 `realm` worker 和一份独立配置；增删改只影响对应
worker，单个 worker 失败不连带其它规则。

`legacy` 仍可显式配置作为回退：每台主机只运行 **一个** `realm` 子进程，配置文件
由该主机上所有 realm 规则一起渲染；任意规则的增删改都会改变配置哈希并触发
`stop` + `start`，该主机上所有 realm 连接一起断开，一个规则导致进程崩溃/启动
失败会连带影响其它规则。

By default (`realm_process_mode = "per_rule"`) the supervisor runs one independent
`realm` worker and one dedicated config per `DesiredForward.id`: a rule change only
touches its own worker, and one failing worker does not affect other rules. Explicit
`legacy` remains as a rollback: it runs **one** realm process per host with one config
rendered from all realm rules, so any rule change restarts it, disconnecting every
realm connection.

无论哪种模式，nftables 计数器仍按端口/规则 comment 归属；`0.0.0.0`/`::` 的规则
同端口无关进程的流量可能记到规则所有者头上（近似值，见下节）。

### 目标 / Target

把 “realm 规则” 变成最小生命周期单位：**每个 `DesiredForward.id` 一个 realm worker /
one realm worker per `DesiredForward.id`**；该模型现已默认启用。

```
RealmSupervisor
  workers: HashMap<rule_id, RealmWorker>
    config: <state_dir>/realm/<rule-id>.toml
    process: child realm
    status / probe / traffic
  apply(rules):
    diff(old_ids, new_ids)
      unchanged  -> keep process running
      removed    -> stop worker + cleanup config
      added      -> start worker
      changed    -> restart only that worker
```

- worker 配置只包含本规则；`render_config` 从“全部规则”改为“一组规则”，
  worker 传入单元素切片即可，复用现有字段/证书/白名单逻辑。
- 状态合并：`RealmStatusHandle` 汇总各 worker 的 `listening/error/probe/traffic`；
  单个 worker 失败只写自己的状态。
- 探测：每 worker 保留自己的 probe（现有 `sync_probe` 逻辑按规则 id 隔离），或由一个
  全局 probe 任务按规则拆分；推荐前者，避免一个探针循环阻塞全部状态。
- 进程数量上限：配置 `realm_max_workers`（默认 32，0 按 1 处理）；超过上限时
  拒绝新增 realm 规则并给出明确错误，不静默退化。名额只计运行中/首次启动的
  worker：启动失败/退避中的 worker 保留规则、状态与退避但不占名额；名额占满时
  其到期重试延后，等名额释放后再拉起。
- 启动/重试：worker 独立 backoff（5s → 30s → 300s）；重启一个 worker 不影响其它
  worker；撤销时先停所有 worker 再删配置。

### 计费与端口归属 / Accounting and port attribution

第一阶段 / Phase 1（随 per-rule worker 一起做）：

- 规则优先带显式 `listen_host`；nft 规则使用 `--orig-dst <listen_ip>` + 按规则 id
  的 comment（规则 id 已用于归属）；
- `0.0.0.0` / `::` 的规则仍然只能按端口计数；文档明确这是近似值；
- 端口唯一性仍由主控保证。

第二阶段 / Phase 2（需要精确计费时）：

- Agent 在前端做 **byte-counting proxy**：realm worker 监听回环内部端口，Agent 绑
  公网端口，把 TCP/TLS 流原样转发并统计字节；这样计数按规则 socket 归属，不依赖
  端口。代价是多一次用户态转发、增加连接表和内存；UDP/QUIC 要单独设计。
- 该模式默认关闭，通过 Agent 配置 `realm_accounting = "nft" | "proxy"` 选择；
  未验证前不替换默认 nft。

### 兼容/迁移 / Compatibility

- **不需要主控协议变更**：现有 `DesiredForward` 已包含规则 id、listen_host、
  engine、transport、targets 等字段；Agent 本地 `realm_process_mode =
  "legacy" | "per_rule"`，默认 `per_rule`。缺省、空值和非法值都按 `per_rule`
  （非法值另外 `warn`）；显式 `legacy` 仍保留。
- `legacy` 行为与切换前完全一致（显式配置时一份合并配置、一个进程、原清理与
  状态合并语义不变）；`per_rule` 是默认模式。
- 回滚：显式配置 `legacy` 后无需重启 Agent，热切换会停掉 per-rule workers、
  清理配置并把当前规则合并为 `realm.toml`；不改变数据库/协议。
- 验收 / Acceptance:
  - 两条规则时修改 A，只重启 A 的 worker，B 的连接/状态不受影响；
  - A 启动失败不改变 B 的 `listening` 状态；
  - 删除/新增/reconcile 幂等，配置文件和进程清理干净；
  - `legacy` 回归测试全部通过。

### 实现说明 / Implementation notes

- 开关：Agent 配置 `realm_process_mode = "legacy" | "per_rule"`，默认
  `per_rule`；缺省/空值按 `per_rule`，非法值 warn 后也回落 `per_rule`；显式
  `legacy` 保留为回退。`realm_max_workers` 缺省 32（0 按 1 处理）。没有新增
  CLI 参数，也没有主控协议变更。`realm_process_mode` 与 `realm_max_workers`
  由 5 秒一次的配置文件轮询热应用（内容哈希去重；其它字段变化 warn 需重启）；
  配置文件读不了/TOML 非法时保留当前模式与上限并 warn。
- 配置路径：`per_rule` 每 worker 一份
  `<state_dir>/realm/<sanitized-rule-id>-<fnv64>.toml`（权限 0600；rule id 的
  `/`、`.`、空白等字节转成 `%XX`，再拼 64 位哈希避免超长名与碰撞，不可能
  逃出该目录）。`legacy` 仍用 `<state_dir>/realm.toml`，逐字节不变。
- diff：`unchanged` 不触碰进程/状态/探针；`removed` 先停 worker 再删配置与状态；
  `added` 受 `realm_max_workers` 限制，超限拒绝新增并写显式错误状态
  （`realm_max_workers=N`），不静默退化；`changed` 只重写并重启该 rule 的
  worker，渲染/启动/退避失败只影响它自己。重复 apply 幂等。上限只计占用名额
  的 worker（进程活着/首次启动/刚准入未启动）；启动失败/写配置失败后留在独立
  退避中的 worker 保留规则与退避状态但不占名额，名额占满时其到期重试延后。
- 退避：每 worker 独立 5s → 30s → 300s；主循环每 5s 做一次轻量重试 tick，15s
  心跳做完整对账（能力门禁）；worker 稳定存活 60s 后失败计数清零。旧进程崩溃
  后的退出状态仍由监视任务写入，随后按该 worker 自己的退避重试。
- 状态：`RealmStatusHandle` 按 rule id 合并 `listening/error`（bind 探针）、
  `target_ok/target_error/targets`（每 worker 自己的目标探针）和按 rule id
  归属的 nft `traffic_in/traffic_out`；单个 worker 失败只清自己的探针/流量。
- 清理：`apply(&[])`/撤销停掉全部 worker 并清 `<state_dir>/realm/*.toml`；
  Drop 与 SIGTERM 退出路径也会同步 kill 记录的 worker PID 并清配置文件。
- 切换/回滚：改 `realm_process_mode` 后无需重启 Agent，5 秒轮询内热切换：
  先停旧模型进程，再按当前规则重建（切 `legacy` 时合并为 `realm.toml`），
  不涉及数据库/协议；只重建 realm 连接。观察 `journalctl -u pierwave-agent`
  与面板状态。
  每 worker 配置里的 `listen`/`remote` 仍由规则字段渲染，证书 `cert`/`key`
  路径、`remote_transport` 的 SNI 与 `realm_log_level` 保持不变；realm stderr
  仍进 Agent 日志。
- 仍存限制：`per_rule` 的 nft 计数仍依赖端口/rule id comment（`0.0.0.0`/`::`
  仍只能按端口近似归属）；除 `realm_process_mode` / `realm_max_workers` 外的
  配置字段仍需重启 Agent；`per_rule` 上限只约束 Agent 侧 worker（启动失败/退避
  的 worker 不占名额，运行中的健康 worker 占名额），主控端口唯一性约束不变；
  单机切换模式时会经历一次全部 realm 连接短暂中断。

English summary: the Agent option `realm_process_mode` defaults to `per_rule`
(missing/empty values mean `per_rule`; invalid values warn and fall back to
`per_rule`), while explicit `legacy` remains the rollback. `per_rule` runs one
worker per `DesiredForward.id` with a 0600 config under
`<state_dir>/realm/<sanitized-id>-<hash>.toml`, diff-based apply (unchanged is
untouched, removed cleans config/state, changed restarts only that worker, added
is capped by `realm_max_workers` default 32 with an explicit rejected status; a
slot is held only by running/first-starting workers, while failed or backing-off
workers keep their rule/status/backoff without holding one and retry once budget
frees up), per-worker probes and nft traffic keyed by rule id, independent
5s/30s/300s backoff (60s stable reset, 5s retry tick + 15s heartbeat), and full
cleanup on empty apply/Drop/SIGTERM. `realm_process_mode` and `realm_max_workers`
are hot-reloaded by a 5s config-file poll without an Agent restart (other fields
warn that a restart is needed; unreadable/invalid TOML keeps the current mode);
a mode switch rebuilds only realm connections, with no database or protocol
change. Remaining: nft attribution is still port/comment based for wildcard
listen hosts, and other config fields still require an Agent restart.

---

## 2. 升级回滚语义与 systemd 提交点 / Rollback semantics and systemd commit point

### 当前 / Current

- 升级前备份数据库；健康检查失败时恢复二进制/前端/unit 和备份数据库；
- 备份数据库之外的写入会丢失；
- `systemctl restart` job 一旦提交给 PID1 就无法撤回；
- 因此“取消升级”只能在 `systemctl restart` 之前成立，之后只能由健康检查触发回滚。

### 关键决定 / Decision

**把 “数据库兼容” 与 “二进制回滚” 分开，不再默认用恢复数据库来做回滚。**

使用两条明确的发布路径：

1. **兼容升级 / Rolling-compatible upgrade**
   - schema 只做向后兼容的增量（新列 nullable/default、新表；不删除/不改名/不改变
     旧列含义）；
   - 目标：**上一版二进制可以运行在新 schema 上**（N-1 binary on N schema）；
   - 回滚只恢复二进制/前端/unit/**不恢复数据库**，因此不丢快照后的写入；
   - 数据库快照仍保留，作为灾难恢复（需要操作者显式 `--restore-db`），不自动恢复。
   - CI 要增加兼容性检查：用 N-1 的迁移后 schema，启动当前/上一版二进制做最小 smoke。

2. **破坏性升级 / Breaking upgrade**
   - 迁移会删除/改名/改变旧语义，旧二进制无法在新 schema 上启动；
   - 必须显式进入维护模式（`--maintenance` 或 release 元数据 `schema_breaking`）：
     停服务 → 确认无写入 → 备份 → 迁移 → 启动新版本；
   - 成功前若有任何写入，失败时默认 **不自动恢复数据库**；保留 `migrated.db`，
     停止并让操作者选择“保留新库 + 修复新版本”或“带数据丢失确认的恢复”；
   - 只有显式 `--restore-db` / 交互确认才恢复快照，并在日志/审计/UI 写明丢失窗口。

### systemd 提交点 / Commit point

- 安装器把升级拆成阶段：
  1. 校验/落盘新二进制和前端到版本化目录；
  2. 备份/检查（兼容路径做快照但不用于自动恢复）；
  3. `systemctl restart`（**提交点 / commit point**）；
  4. 健康检查 + 自动回滚。
- 提交点之前的取消/失败可以完全回到旧版本；提交点之后的“取消”不再取消 job，
  只能等待 job 结束，再由健康检查决定是否启动旧版本。安装器不得在 job 未完成时
  并发发第二个 restart，应等待/记录 job 状态。
- 二进制路径使用 `current` 符号链接（或版本化目录 + unit 固定指向 current）：
  回滚只需切回旧版本；仍由 systemd restart 加载。此设计不假装能撤回 systemd job，
  而是把“可取消窗口”和“自动回滚窗口”写清楚。
- 蓝绿双服务/端口切换是可选的长期方案（新版本在独立端口起、健康后再切流），
  但它需要入口代理/端口接管，**不在本轮范围**。

### 验收 / Acceptance

- 兼容升级健康失败：用旧二进制 + 新数据库启动成功，post-snapshot 写入保留；
- 破坏性升级：无写入窗口可自动恢复；有写入时不会静默丢数据，必须显式确认；
- 提交点前取消不产生 restart job；提交点后不并发发第二个 job；
- 日志/审计能区分:二进制回滚、数据库恢复、迁移后库保留。

---

## 3. 同主机双 Agent / Two agents on one host

### 当前 / Current

- 主控只按 `server_id + token` 管理连接，同一 token 新连接默认顶替旧连接；
- 不同主机已能拒绝第二个实例（1008），但**同一主机**的 name/hostname 相同，
  无法区分“合法重连”和“重复实例”，只能靠 Agent 5s→300s 退避；
- 旧 Agent 没有实例身份字段。

### 目标 / Target

引入 **Agent 实例身份**，协议 38（只增不改）：

```
AgentHello {
  ...existing fields...
  instance_id: Option<String>,  // 持久化 UUID，首次启动生成，state_dir/instance-id (0600)
  boot_id: Option<String>,      // 当前进程 UUID，每次启动新随机；不复用持久化流量 boot_id
}
```

- `instance_id` 持久化：同一安装重启后保持不变；复制 state_dir 会复制它（视为同实例，
  见冲突处理）。
- `boot_id` 每次进程启动变化，是**新的**进程级随机 UUID，用于区分“同一实例的
  进程重连”和“另一个进程”。
- **重要更正**：现有 `AgentContext.boot_id` / `TrafficSampler.boot_id()`（以及
  `TrafficReport.boot_id` / `traffic-state.json` 里的 `boot_id`）是**持久化的
  流量幂等身份**，跨进程重启/升级保持不变（用于 `(server_id, boot_id, seq)`
  去重和未确认报告重放）。它**不是** Hello 的进程级 `boot_id`，两者不得混用，
  现有流量字段和语义保持不变。
- 主控连接身份扩展为 `(server_id, instance_id, boot_id)`；在 `AgentHub` 保存当前连接。

### 冲突处理 / Conflict resolution

新 Hello 到达时：

1. 没有当前连接 / 当前连接已过期（心跳 >45s）→ 接受，替换过期连接。
2. 当前连接存在且 `(instance_id, boot_id)` 相同 → 这是同一进程的重连，接受替换。
3. 当前连接存在且身份不同 →
   - 对旧连接发一次 Ping 并等待最多 2s；旧连接收到任何 AgentMessage（Ping 会让
     Agent 立即发心跳）都会更新该连接的活动计数；
   - 旧连接有活动（仍响应）→ **拒绝**新连接 1008，reason `another agent instance is
     already connected with this token`；不踢旧连接；
   - 旧连接不响应（半开/已死）→ 接受新连接并替换。
   - 主机名不同 → 沿用现有立即拒绝，不进入 Ping 探测。
4. 当前连接活跃且**新 Hello 缺身份**（旧 Agent）→ 默认直接拒绝 1008
   （`LegacyTakeoverBlocked`，同 hostname 也不能顶替），只有当前连接过期/
   断开时才允许接管；不同 hostname 仍报 `OtherHost`。设置
   `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1` 才恢复旧的 hostname-only 顶替
   （同 hostname 允许替换、不同 hostname 立即拒绝，默认关闭）。新 Hello 身份
   完整但当前连接是旧 legacy 时保留原行为（同 hostname 替换）。

实现备注：活动计数按“当前登记连接的 sender”校验，被顶替的旧连接继续上报不会
覆盖新连接；拒绝/替换日志带 server、hostname、instance 与 boot_id。

**探测回包与 token 复核 / Probe replies and token re-check**：`seq = 0` 的心跳
是 Agent 对 Ping 的探测回包，健康字段来自与正常心跳相同的当前真实采样（uptime /
CPU / 内存 / 磁盘 / nftables / tunnel / realm 等全部字段），不再是全零兜底；
主控只把它计入连接活动、不把它当健康快照落库（旧主控会落库真实值而不是清零），
正常心跳 `seq >= 1` 仍按原逻辑更新全部健康数据，序号不因探测回包倒退。
冲突探测结束后、登记身份 / 标在线 / 下发 Ack 之前，主控重新读取服务器行并比较
token 哈希：探测等待期间 token 已被轮换或服务器行已被删除时，关闭握手
（POLICY，不 Ack、不登记），新 token 可正常连接；未轮换则原路径成功。

English: A `seq = 0` heartbeat is the Agent's reply to a conflict-probe Ping,
carrying the same real current sampling as a normal heartbeat (uptime / CPU /
memory / disk / nftables / tunnel / realm and all other fields) instead of an
all-zero fallback. The master counts it only as connection activity and never
persists it as a health snapshot (an old master persists the real values instead
of clearing them); normal `seq >= 1` heartbeats keep updating health as before,
and the sequence never goes backwards because of a probe reply. After the conflict probe and
before identity registration / marking online / sending the Ack, the master
re-reads the server row and compares the token hash. If the token was rotated or
the server was deleted during the probe wait, the handshake is rejected with
POLICY (no Ack, no registration); the new token can still connect normally.
Without rotation the original path succeeds.

这样覆盖两个场景：

- 同一 state_dir 的合法重启：旧 socket 已死/不回应，新 boot_id 接管；
- 同一主机重复安装（不同 state_dir 或不同 unit，不同 instance_id）：旧连接活着，
  新连接被拒绝；若旧连接真的死了，才允许接管。
- 复制 state_dir 得到同 instance_id 的重复进程：boot_id 不同，仍由 Ping 探测旧连接，
  旧活则拒绝。

### 协议/发布 / Protocol and rollout

- `PROTOCOL_VERSION` 回归兼容：新增可选字段为协议 38；
- master 先发（能处理缺失字段），Agent 后发（开始发送字段）；
- 旧 Agent 兼容路径保留（无连接/旧连接过期时可连接），但活跃连接上默认不再
  允许 hostname-only 顶替；紧急兼容开关 `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1`
  默认关闭；
- 验收：重复活实例被拒且不踢旧连接；同实例重连环替换；死旧连接可接管；不同主机
  仍拒绝；旧 Agent 回归通过。

---

## 4. 关联边界 / Related boundaries

### 端口预检 TOCTOU / Port preflight TOCTOU

- 预检是用户态 bind 探测，释放 socket 到 Xray 真正 bind 之间永远存在竞态；
- 当前用“应用前 + 替换/重启前”两次探测收窄窗口，冲突时失败但不重启；
- 彻底消除需要 Xray 支持 socket activation/fd 交接，或 Agent 独占监听后再转发；
  两者都不在当前范围。保留“最终由 Xray 校验/健康检查回滚兜底”。

### 500 个 server_ids 的 GET / Oversized GET

- Web 超过 128 个 id 已使用 POST JSON；
- 服务端 GET（legacy 或 compact）现在按解码去重后数量上限 **128**：超过返回
  400 `query.server_ids_too_many_get`（`params.limit` / `actual`，双语提示
  POST），与 Web 的 `SERVER_IDS_GET_LIMIT` 一致；POST JSON body 仍支持 500；
- 128 个 legacy UUID 的 GET 约 4.8 KB，在 nginx 默认 8 KB 请求行内，不再依赖
  反代放大；若旧客户端仍发超限 GET，反代可能先回 414，主控收到时返回明确 400；
  不做“把 500 个随机 UUID 压进 8KB GET”。

---

## 5. 发布顺序建议 / Suggested rollout order

```
1. 回滚语义：先定义 schema 兼容契约 + 破坏性升级维护模式（不改协议）
2. realm：Agent 加 per_rule 模式，灰度后成默认（不改协议）
3. 双 Agent：协议 38，master → proto → agent（需要新 agent）
4. 端口预检/GET 策略：文档与配置级收口
```

每一步都保留 legacy 行为直到验收通过；任何协议变更都必须 master/proto/agent
三件套一起发。
