# 架构边界实现计划 / Architecture boundary implementation plan

设计稿见 [ARCHITECTURE-BOUNDARIES.md](ARCHITECTURE-BOUNDARIES.md)。
本文件只描述实施顺序、每步的交付物与验收；不改变设计结论。

The design proposal is in [ARCHITECTURE-BOUNDARIES.md](ARCHITECTURE-BOUNDARIES.md).
This file tracks implementation order, deliverables and acceptance only.

状态 / Status: **进行中 / in progress**
基线 / Baseline: master 0.19.21 / proto-v0.7.0 / agent 0.19.13

---

## 阶段 1：升级回滚语义 / Phase 1: upgrade rollback semantics

目标：默认升级不因回滚恢复数据库而丢快照后的写入；破坏性迁移必须显式维护模式。

Goal: compatible upgrades keep the database on rollback; breaking migrations require
an explicit maintenance mode.

### 1.1 schema 兼容契约 / Schema compatibility contract

- [x] 在 `crates/domain` 增加 `SCHEMA_BREAKING_WITH_PREVIOUS`（默认 `false`）及注释，
  约定：新增破坏性迁移时必须同时把它改为 `true`，并在发布说明中标注。
- [x] `pierwave-master --schema-compat` 输出 `compatible` 或 `breaking` 后退出；
  旧版本不认识该参数时，安装器不得把它当成成功。
- [x] 单元测试/探测测试：默认 compatible、CLI 输出、退出码。
- [x] 文档：迁移兼容规则（只增不改、旧二进制可读新 schema）。

交付物：schema 标记 + CLI + 测试 + 文档。

### 1.2 安装器回滚路径 / Installer rollback paths

- [x] `install.sh` 增加 `--maintenance` 与 `--restore-db`。
- [x] 升级/覆盖已有安装前用新二进制 `--schema-compat` 判断（临时目录、临时 DB、0 地址、
  短超时；全新安装不做探测）：
  - `compatible`：默认路径；
  - `breaking` 且无 `--maintenance`：拒绝升级，提示先安排维护窗口；
  - 无法判断：按 breaking 处理（fail safe）。
- [x] 兼容升级失败：恢复二进制/前端/unit/Agent 分发，**保留数据库**；
  快照仅作为 `--restore-db` 的灾难恢复；不丢快照后的写入。
- [x] 破坏性升级（维护模式）：先停服务再停写快照；失败时默认**不自动恢复数据库**，
  保留 migrated.db、快照与日志，要求操作者用 `--restore-db` 显式确认数据丢失；
  只有在 `--restore-db` 时才恢复数据库并重启旧二进制。
- [x] systemd 提交点说明：提交点前可取消，提交点后不并发发第二个 restart，健康检查失败
  才自动回滚。
- [x] 版本化二进制 `releases/<version>` + `current` 符号链接；首次从旧普通文件迁移、
  失败回滚切回旧 current/旧二进制（提交点语义不变）。
- [x] `scripts/test-install.sh` 覆盖：兼容成功/失败保留库、breaking 拒绝、维护模式
  + restore-db、旧快照清理，以及 schema 未知输出 / 旧二进制超时探测。
  已有安装上的 `install` 同样先探测：目标为 breaking 时必须 `--maintenance`，失败回滚
  遵循同一套兼容保留 / 破坏性显式恢复规则；全新安装不探测。

交付物：安装器行为、测试、DEPLOY/RELEASE 文档。

### 1.3 验证 / Verification

- [x] 兼容升级：旧二进制 + 新 schema 启动 smoke（安装器 fixture/stub 覆盖；真实旧二进制 smoke 仍待 CI）；
- [x] 破坏性升级：无写入维护窗口可恢复，有写入时要求显式确认；
- [x] 升级成功/失败日志、回滚结果一致。

---

## 阶段 2：realm per-rule worker / Phase 2: realm per-rule workers

### 2.1 模式开关与 worker 抽象

- [x] Agent 配置 `realm_process_mode = legacy | per_rule`（默认 per_rule；
  留空/非法值 warn 并回落 per_rule；显式 `legacy` 可回退）；`realm_max_workers` 默认 32。
- [x] `RealmWorker { rule_id, config_path, process, status, probe }`；
  `RealmSupervisor` 用 `HashMap<rule_id, RealmWorker>`。
- [x] `apply` 做 diff：unchanged 不重启、added 启动、removed 停进程+清配置、
  changed 只重启该规则；配置按单规则渲染。
- [x] 状态/探测按 worker 隔离；worker 独立 backoff（5s → 30s → 300s）；
  进程上限配置 `realm_max_workers`，超限拒绝并写显式错误状态。

### 2.2 兼容与验收

- [x] legacy 行为不变（显式 `legacy` 可回退，旧回归测试全部通过）。
- [x] per_rule：改 A 不重启 B；A 失败不影响 B；新增/删除/reconcile 幂等；
  空规则清理全部 worker 与 `<state_dir>/realm/*.toml`；配置名安全清理。
- [x] 默认已切 `per_rule`；回滚路径、配置路径/端口/证书/日志说明见 `DEPLOY.md` 与
  `ARCHITECTURE-BOUNDARIES.md`。

### 2.3 计费归属（可选阶段）

- [x] 显式 `listen_host` + nft 地址匹配 + rule id comment（已实现并有单测；
  未指定 listen_host 时仍是端口/本机地址近似）。
- [ ] 若需精确归因，实现 Agent 前端 byte-counting proxy（默认关闭，单独验收）。

---

## 阶段 3：同主机双 Agent / Phase 3: dual agents on one host

### 3.1 协议 38

- [x] `AgentHello` 增加可选 `instance_id`、`boot_id`；
  `PROTOCOL_VERSION` 37 → 38（只增不改）。
- [x] Agent 持久化 `instance_id`（`state_dir/instance-id`, 0600），Hello 发送；
- [x] 主控 Hub 保存连接身份；旧 Agent 缺字段仅在无当前连接/旧连接过期时允许接管，默认不再顶替活跃连接（1008）；紧急回退回退开关 `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1`。

实现备注：`AgentHello.boot_id` 是每次进程启动新生成的 UUID；现有
`AgentContext.boot_id` / `TrafficSampler.boot_id()` 是**持久化流量幂等身份**，
继续用于 `TrafficReport.boot_id`，语义不变。`state_dir/instance-id` 损坏/为空
时备份为 `instance-id.corrupt-<unix_secs>[-N]` 后重建（见 `AGENT-STATE.md`）。

### 3.2 冲突处理

- [x] 无连接/过期 → 接受；
- [x] 相同 `(instance_id, boot_id)` → 同实例重连，替换；
- [x] 不同身份且旧连接活着 → Ping 旧连接，2s 有 Pong 则拒绝新连接 1008；
- [x] 旧连接不响应 → 接管；记录谁被拒绝/替换。

### 3.3 发布与验收

- [ ] master 先发 → proto 38 → agent；旧 Agent 兼容窗口；
- [x] 测试：重复活实例被拒、同实例重连替换、死旧连接接管、旧 Agent 回归。
- [x] UI/日志显示 hostname/instance，拒绝原因可读。

---

## 阶段 4：其他边界收口 / Phase 4: related boundaries

- [x] 端口预检：保留两次预检，文档明确无法完全消除 TOCTOU（AGENT-STATE / APPLY-STATUS）。
- [x] 500 server_ids：Web >128 用 POST；legacy GET 需反代放大或明确报错（OVERVIEW-SERVER-FILTER）。
- [x] 每个阶段的发布说明、兼容矩阵、回滚脚本一起更新（RELEASE.md 待发布兼容矩阵）。

---

## 发布节奏 / Release cadence

```
阶段 1–4 已确认一起发布：
  master 0.20.0 + proto-v0.8.0（协议 38）+ agent 0.20.0
  发布顺序：master → proto → agent（三件套）。
```

任何协议变更都必须 master/proto/agent 三件套一起发布；每个阶段保留 legacy 回退。
