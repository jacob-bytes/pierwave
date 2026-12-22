# 第十六轮剩余 P3 修复 / Remaining Round 16 P3 fixes

> 本轮只改 `crates/master`、`crates/domain`、`web/src` 与 `docs`；不改
> `crates/agent` / `crates/proto` / `scripts`，不提交、不发版、不改版本号。
> 迁移未新增，历史迁移未修改。
>
> This round only changes `crates/master`, `crates/domain`, `web/src` and
> `docs`; `crates/agent` / `crates/proto` / `scripts` are untouched. No commit,
> release or version bump. No new migration; historical migrations unchanged.

| # | 项 / Item | 状态 / Status |
|---|---|---|
| 1 | 转发流量用尽要等 5 分钟对账 | 已修 / Fixed |
| 2 | 启用已存在链重建并重排端口 | 已修 / Fixed |
| 3 | 保留期不含转发日表 | 已修 / Fixed |
| 4 | 备份失败等满间隔、WebDAV 允许 http | 已修 / Fixed |
| 5 | 隐藏服务器后详情页继续用缓存 | 已修 / Fixed |
| 6 | 「较本月日均」按访问者本地日历 | 已修 / Fixed |
| 7 | 「P95」实为小时均值分位 | 文案已明确 / Label fixed |
| 8 | 英文 offlineGroupTooltip 丢 `{n}` | 已修 / Fixed |
| 9 | 写操作后 statsOverview 未失效 | 已修 / Fixed |
| 10 | 密码 256 字节上限仅后端校验 | 已修 / Fixed |
| 11 | 主循环阻塞 / realm 残留 / DNS pin 重建 | 只读确认仍存 / Read-only, still open |

## 1. 转发流量用尽即时收敛 / Immediate forward-quota convergence

**根因.** 转发 / 转发链采样只累加 `users.used_bytes` / `user_packages.used_bytes`；
资格变化要等 5 分钟 `enforcement::reconcile_once` 对比 `suppressed_rules` 才会
标记服务器，额度用尽后最长要等 5 分钟 + 30s 去抖才断流。

**修复.** `forward_traffic::run_round` / `chain_traffic::run_round` 在采样前记录
owner 资格、采样后只返回「本轮有计费用量且从可用变为不可用」的用户
（`SampleReport.exhausted_users`，去重排序）。`scheduler::run_forward_traffic_round`
拿到名单后立即调用 `enforcement::mark_forward_quota_exhausted`，经既有 30s
去抖 worker / `desired::publish` 走同一套断流与 `suppressed_rules` 记录，不再
等 5 分钟对账。正常未超额、已无资格的管理员不会返回；重复采样同一计数
（无新字节）不会重复触发。

**测试.** `scheduler::tests::exhausted_forward_quota_converges_on_the_next_sample_round`：
100 字节未超额不标脏；累计 1100 ≥ 1000 后同轮标脏、20ms 去抖后下发不含该
成员转发的期望态并写入 `suppressed_rules`；同一计数再采样不重复返回。

**仍存 / Remaining.** 采样本身仍按 60s tick；检测延迟上限为一个采样周期 +
30s 去抖（原来是 5 分钟 + 30s）。到期没有事件源的情形仍由 5 分钟对账兜底。

## 2. 重新启用链保留端口 / Re-enable keeps existing chain ports

**根因.** `disabled_groups_json` 快照只存拓扑不存端口；启用时
`rebuild_groups_from_topology` 对入口成员重新 `allocate_user_port_excluding`，
中间成员由 `resolve_groups` 重新分配，端口会被重排。

**修复.** 停用快照的 `ChainTopologyMember` 增加 `listen_port`（旧快照缺字段
反序列化为 `None`，向后兼容）。启用时按快照原样恢复每个成员的端口：仍
可用则保留；仅当旧快照没有端口、或该端口在停用期间被节点/转发/其它链占用
/ 端口策略不再允许时，才只为这个成员退回分配（不会整条链重排）。管理员
启用被用户停用的链共用同一函数。

**测试.** `routes::chain_templates::tests::user_disable_admin_enable_then_user_disable_enable_keeps_topology`
新增启用前后全成员 `listen_port` 一致断言；既有
`user_chain_disable_releases_port_and_enable_reallocates` 继续验证端口被占用
时的回退分配、端口释放与两条链下发。

## 3. 保留期清理包含转发日表 / Retention covers forward daily tables

**根因.** `repo::retention::STAGES` 只删 `traffic_daily` / `traffic_node_daily` /
`traffic_daily_rollup`，`forward_traffic_daily` 与 `chain_traffic_daily` 永远保留。

**修复.** 两个日表按同一 `TRAFFIC_DAILY_RETENTION_DAYS = 730` 截止日、同一
分块删除口径加入保留期阶段与 `RetentionReport` 计数（`forward_traffic_daily`
/ `chain_traffic_daily`），并加入调度日志；`docs/RETENTION.md` 中英文同步。

**测试.** `repo::retention::tests::retention_keeps_the_boundary_and_deletes_only_expired_rows`
新增两表过期删除 / 截止日保留 / 未过期保留断言与清理计数断言；幂等第二轮
仍为 0。

## 4. 备份失败退避与 WebDAV 仅 https / Backup retry backoff and https-only WebDAV

**根因.** `remote_backup::is_due` 只看 `last_attempt_at` 是否满完整间隔；失败
也要等满 24 小时。`normalize_webdav_url` 同时接受 http，内网/回环可明文上传
备份（含凭据）。

**修复.** 新增持久化 `consecutive_failures`（成功清零），失败后按
`60s → 300s → 900s → 3600s → 21600s` 退避重试，等待不超过用户设置间隔；
成功写入 `record_success` 重置计数。旧数据只有 `last_failure_at` 时按 1 次
失败处理，升级后立即 1m 重试。`normalize_webdav_url` 只接受 `https://`
（无回环例外，与 Webhook 一致）；`client_for` 再做一次防御性复核。前后端
校验文案与测试同步；测试假 WebDAV 服务器改为本地 rustls https（curl 用
测试 CA 校验，不关闭证书验证）。

**测试.** `remote_backup` 单元测试覆盖 1m/5m/15m/1h/6h 已到/未到边界、间隔
封顶与成功重置；`failure_count_is_persisted_and_success_resets_it` 验证持久
计数与成功清零；`remote_backup::tests` 验证 http / 回环 http 被拒；
`routes::settings::tests::backup_webdav_settings_validate_inputs_and_enable_preconditions`
验证保存 http 失败；前端 `remoteBackup.test.mjs` 断言 http 返回 `scheme`。

**仍存 / Remaining.** 上传内部原有的短重试（3 次）保持不变；失败计数在
settings 表，手动清理该键会退回「按整周期」的保守行为。

## 5. 隐藏服务器后详情页立即不可用 / Hidden server leaves open detail page

**根因.** `publicStatusFailureKind` 在 `hasData` 为真时不看业务 code，React
Query 刷新失败仍保留旧 `data`，已打开的详情页继续显示被隐藏（或关闭公开页）
的服务器。

**修复.** `public_status.not_found` / `public_status.disabled` 优先于缓存
数据判定；`usePublicStatusDetail` 遇到这两个终态时停止查询
（`enabled` / `refetchInterval` / 可见性补拉全部停）并
`setQueryData(..., undefined)` 清掉详情缓存；页面在失败态下不再读取旧
`detail.data`，直接显示「不可用 / not found」面板。

**测试.** `statusDetailRequest.test.mjs` 新增 hasData + not_found/disabled
优先级与查询层清缓存/停止查询断言；既有客户端请求兜底测试保持。

## 6. 「较本月日均」统一 UTC+8 / Same-month average uses UTC+8 days

**根因.** `trafficMonthDailyDelta` 用 `new Date(...).getDate()` 取访问者本地
日历日，而 `traffic_today` / `traffic_month` 的日界是 UTC+8 业务日。

**修复.** 天数改用 `(generated_at + 8h)` 的 UTC 日期；不读浏览器本地时区。

**测试.** `trafficDelta.test.mjs` 用多个时区（洛杉矶、纽约、UTC、上海、
Kiritimati）跑同一时刻，断言都得到同一个 UTC+8 天数；并验证 UTC 15:59 / 16:00
的日界切换。

## 7. 延迟「P95」口径 / Latency percentile label

**根因.** `series_24h.latency_ms` 是 24 个整点桶的均值，`latencyPercentile`
算的是这些小时均值的分位，却只标「p50 / p95」，易被读成逐次探测样本分位。

**修复.** 中英文案明确为「小时均值 p50 / p95」/「Hourly avg p50 / p95」，
口径与展示一致；不虚构样本分位。

**测试.** `latencyChart.test.mjs` 断言双语标签包含「小时均值 / hourly avg」。

## 8. 英文 offlineGroupTooltip 占位符 / English tooltip placeholder

**根因.** `en.ts` 的 `offlineGroupTooltip` 缺少 `{n}`，调用点传了 `n` 但英文
文案不显示服务器数量，与中文不一致。

**修复.** 英文补回 `{n}`：`Fully offline for the whole window ({n} total): {names}`。

**测试.** `overviewKpiAlignment.test.mjs` 断言中英 `offlineGroupTooltip` 同时
含 `{n}` 与 `{names}`。

## 9. 写操作后 statsOverview 失效 / statsOverview invalidation after writes

**根因.** 概览 KPI / 告警计数缓存 `["stats","overview"]` 只在少量 mutation 里
手动失效；增删服务器、转发、链、路由重排、apply 等成功后仍是旧数字。

**修复.** `queries.ts` 新增 `invalidateStatsOverview(queryClient)`；`main.tsx`
的全局 `MutationCache.onSuccess` 对所有成功 mutation 统一调用（查全，不靠
每个 mutation 记得）；各 `invalidate*Views` helper、`useApplyServer` 与
`useReorderRoutingRules` 另做显式失效。

**测试.** `statsOverviewInvalidation.test.mjs` 断言全局 MutationCache 成功回调
调用 helper（使用 `queryKeys.statsOverview`）、apply 与 reorder 显式失效。

## 10. 密码 256 字节前端校验 / UTF-8 byte cap in the frontend

**根因.** 前端只校验 `length < 8`，`length` 是 UTF-16 码元；中英文密码在
backend 按 UTF-8 字节（`MAX_BYTES = 256`）拒绝，表单要提交后才报错。

**修复.** 新增 `passwordRules.ts`（`PASSWORD_MAX_BYTES = 256`、
`utf8ByteLength`、`passwordWithinMaxBytes`）；用户新建/编辑、重置密码、改密码
三个 schema 都按 UTF-8 字节校验 ≤ 256，新增中英文案
`validation.passwordMax` / `passwordMaxOptional` / `newPasswordMax`。

**测试.** `passwordRules.test.mjs` 覆盖中文/emoji 字节与 255 / 256 / 257
边界；断言三个 schema 均使用字节校验且中英文案齐全。

## 11. 只读复核未复核项 / Read-only findings

- **Agent 主循环同步阻塞子进程（仍存 / still present）**：`sample_current_heartbeat`
  在心跳主循环（`heartbeat.tick()`）里同步执行 `read_disk()`（`std::process::Command
  df`）和两次 `unit_active()`（`systemctl is-active`，每次最多 2s 的同步
  `run_program_bounded`）；会阻塞 tokio 当前 worker。修复需改 `crates/agent`
  （本轮禁止），故仅确认。
- **realm 配置残留（仍存 / still present）**：legacy `apply_inner` 在规则为空 /
  realm 未安装 / transport 被拒时只 `stop`，不删除 `state_dir/realm.toml`；
  per-rule 模式切回/移除会清 `<state_dir>/realm/*.toml`，legacy 文件不在清理
  范围。修复需改 `crates/agent`，本轮仅确认。
- **DNS pin 轮换重建（仍存，按现状 / still present）**：`recheck_forward_pins`
  用 5 分钟缓存重解析目标，`resolved_ip` 变化 → `snapshot.fingerprint` 变化 →
  标记服务器脏 → `desired::publish` bump `config_version` 并重发整份期望态
  （含 xray）。若要局部更新需协议/Agent 改动，超出本轮并风险高，故保留并
  明确记录。

## 验证 / Verification

- `make check`：通过 / passed（fmt-check、clippy、Rust tests、web build、
  web tests 2617 项、web-acceptance）
- `./scripts/e2e.sh`：通过 / passed
- `make test-install`：通过 / passed
