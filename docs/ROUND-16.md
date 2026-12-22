# 第 16 轮缺陷修复 / Round 16 fixes

本文记录第 15 轮修复缺陷与第 16 轮 master / domain / web P2 的根因、修复与回归测试。
English follows each section.

## A1 订阅重置冷却 / Subscription reset cooldown

`users.short_code_updated_at` is Unix **seconds** (like every other timestamp), but the
old `reset_short_code` compared it with `RESET_SHORT_CODE_COOLDOWN_SECS * 1000`, making the
cooldown ~16.7 hours. The cutoff is now `now - SECS` and the remaining wait is
`updated_at + SECS - now`, so `retry_after_secs` is ~60 → 1. Tests use `SECS-1` and `SECS`
and verify reset is allowed again 61 s later. / 旧实现把秒时间戳与毫秒冷却比较，实际冷却
约 16.7 小时；现已统一为秒并补 `SECS-1`/`SECS` 边界测试。

## A2 Legacy http:// Webhook / 旧 http:// Webhook

The settings loader used to fall back to the default empty string when a stored Webhook
failed the https-only validator, silently losing the address after upgrade. It now keeps
the stored value, sets `webhook_url_invalid`, and `GET /api/v1/settings` additionally
returns `webhook_needs_https` and a masked `webhook_url_masked` (`scheme://host/***`) while
`webhook_has_url` remains true. Invalid Webhooks are excluded from alert delivery; the
settings card shows an inline warning and asks for an https URL. Saving a valid https URL
clears the flag; empty stays empty; decrypt failures still use `secret_errors`. / 旧 loader
把不合法 Webhook 回落空串；现在保留原值并标记 invalid、回传打码值，真实告警暂停，设置页
内联警告，改存 https 或清空后恢复正常，解密失败路径不变。

## A3 Unknown-username bucket / 未知用户名桶

Once the per-IP unknown-username bucket was full, unknown usernames returned 429 while a
known user with a wrong password returned 401, allowing username enumeration. Exhausted
unknown requests now return the same generic 401 `InvalidCredentials` (without running
the dummy hash, writing audit or sending alerts); known users keep their existing throttling
semantics. / 桶满后未知用户名改为通用 401，不跑 dummy hash、不审计、不告警；已知用户
仍按原限流语义。

## B1 Pending enforcement retry / 待确认断流重发

`retry_pending_events` now shares `AppState.failed_apply_retry`: first retry immediately,
then 60s → 2m → 5m → 15m → 30m, capped; events stay `pending` and are still cleaned up
after 7 days. Success clears the gate; a new config version resets it. / 待确认事件重发
复用失败 apply 自愈的退避闸门，不再每 5 分钟重启；事件仍 pending 并按 7 天清理。

## B2 Package / user preview vs applied credentials / 套餐预览与 applied 凭据

`render_nodes` now takes an `honor_applied_credentials` flag. Real subscriptions and
`/me/summary` keep using the last Agent-confirmed credential snapshot; admin template
previews (including `package-preview:{id}`) are hypothetical and bypass that snapshot,
so a pending server no longer renders 0 nodes. / 真实订阅仍按实际运行快照展示旧凭据；
管理员预览是假设用户，不再被 applied grant 表过滤。

## B3 Per-server public billing visibility / 按服务器公开费用

The PATCH emptiness check omitted `public_billing_visible`, so a single-field PATCH was
rejected with 400. It is now accepted, audited, and invalidates the public cache. The
server editor gained the switch; the global card copy no longer says per-node setting is
unsupported. / PATCH 补上该字段；服务器编辑页新增开关，设置卡文案更新。

## B4 Rule templates: control characters / 规则模板控制字符

Rules now reject all control characters (including `\t`) plus Unicode line/paragraph
separators U+2028 / U+2029 with the bilingual `rule_template.rule_control` error. / 规则
新增控制字符与 U+2028/U+2029 拒绝，返回双语错误。

## B4b Re-enabling a legacy self-loop / 历史自连重新启用

Disabling a legacy self-loop forward is still allowed, but an explicit `enabled: true`
re-validates the final target/port against the server (admin and member endpoints) and
returns `forward.self_loop` when it still points to itself. Changing the target to a valid
value and then enabling succeeds. / 停用旧自连仍放行；重新启用按最终目标/端口复验并
400，改目标合法后可以启用。

## C1 Account quota reset / 账户总额度重置

`users.used_bytes` is the lifetime account gate; expired/exhausted package usage could
keep a user blocked forever after buying a new card. Admin can now call
`POST /api/v1/users/{id}/reset-account-usage` (Users → row menu → Reset account usage):
the account used baseline is aligned to the currently usable (`active`) packages, old
expired/exhausted history no longer counts, the change is audited and triggers normal
apply convergence. Admin `package_used_bytes` / `package_quota_bytes` now use the same
active-first basis as `/me/summary`, falling back to all history only when no active card
exists. / 管理端可以把账户累计用量对齐到当前可用套餐并触发收敛；admin 列表的套餐
流量也改为 active 优先口径，与 `/me/summary` 一致。

## C2 Chain availability alert hysteresis / 链路可用率告警迟滞

`observe_degradation` now ignores a window with fewer than `min_failures` (default 3)
failed probes (a single failed probe cannot start the alert countdown), and after alerting
requires a consecutive healthy streak (default 3, `PIERWAVE_CHAIN_DEGRADED_RECOVERY_STREAK`)
before re-arming. State includes `consecutive_healthy`, migrated by append-only
`0103_chain_degradation_hysteresis.sql`, so an existing alerted row survives upgrade.
`PIERWAVE_CHAIN_DEGRADED_MIN_FAILURES` is also configurable. / 单次失败不告警；连续
N 次确认才发，告警后连续 M 次成功才恢复；状态落库并追加迁移，升级保持。

## C3 Partial-hour outages on the public detail page / 公开详情部分小时中断

The public detail summary used to count only hours with `online_ratio === 0`. Now any
bucket with `online_ratio < 1` (a failed probe) counts as an outage hour; the precise
`outage_minutes_24h` value still takes precedence for duration. / 详情页部分小时有失败
探测也计为中断；精确分钟仍以后端字段优先。

## C4 Per-user aggregated enforcement notifications / 断流通知按用户聚合

Enforcement Telegram notifications now use
`enforcement:<user_id>:<event_kind>:<business_date>` as the dedupe key and merge
`server_names` / reasons into the existing pending outbox row, so N servers produce one
message per user per business day per direction (removed / restored each separate).
Legacy rows with a single `server_name` and the old dedupe key keep rendering unchanged. /
同用户同业务日同方向的断流/恢复聚合为一条，含服务器数量与名称；旧队列行兼容。

## C5 Multi-card billing boundary / 多卡计费边界

`metering::allocate_billing` splits one report across package instances using each
instance's own direction and node ratio; overflow after all cards are full uses the last
filled card's terms, and the old 1× both fallback applies when no fillable card exists.
Forward and chain traffic samplers and the Xray traffic path use this same function. The
forward traffic sampler still converges exhausted users through the regular 5-minute
reconcile rather than an immediate dirty mark (remaining work). / 一次上报跨卡边界按每张卡
各自方向/倍率拆分，溢出沿用最后一张被扣满卡的条款；无卡时仍 1 倍双向兜底。转发流量
用尽后立即触发收敛仍走 5 分钟对账（遗留）。
