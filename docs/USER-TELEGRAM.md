# 用户 Telegram Bot（续费提醒 + 安全通知）

面向用户的独立 Telegram Bot，与管理员告警 Bot、管理员命令 Bot **完全分离**：
它只处理用户自己的 chat，不提供任何管理命令，也不会读取全局业务数据。

English version follows the Chinese sections at the bottom.

## 迁移与数据模型

迁移 `0077_user_telegram.sql`（只追加，不改 0001–0076）：

| 表 | 作用 | 关键约束 |
|---|---|---|
| `user_telegram_bindings` | 用户 ↔ chat 绑定 | `user_id` 主键（每人一个 chat）；`chat_id` 唯一；`locale` 默认 `zh-CN` |
| `telegram_bind_codes` | 一次性绑定码 | `code` 主键；10 分钟；`locale` 可空（空 = 按 Telegram 用户语言） |
| `notification_outbox` | 待发送通知 | `dedupe_key` 唯一；`status ∈ pending/sent/failed`；`attempts`、`next_attempt_at` |
| `user_notification_prefs` | 每类通知开关 | 主键 `(user_id, kind)`；没有行时用默认值 |

`telegram_bind_codes` 比最初设计多一列可空 `locale`：面板生成绑定码时可以显式
指定中/英文，`/start` 消费时写进 binding。为空则用 Telegram 的 `language_code`
推断，再回落 `zh-CN`。

## 设置项（管理端可读写）

| key | 默认 | 说明 |
|---|---|---|
| `user_bot_token` | 空 | **secret**，与其它秘密一样加密落库；GET 只返回 `user_bot_has_token`，留空保存 = 保持不变 |
| `user_bot_username` | 空 | 不带 `@`；用于拼 `https://t.me/<name>?start=<code>`；空时由 worker 调 `getMe` 并缓存 |
| `user_bot_enabled` | `false` | 长轮询与 outbox 投递的总开关；还要求 token 非空 |

`PATCH /api/v1/settings` 接受这三个键；`user_bot_token` 与管理员
`telegram_bot_token` 各自独立，互不影响。

## 用户 API（全部需要登录，只操作会话用户）

```
GET    /api/v1/me/telegram
  -> { bound, username, chat_masked, prefs: { renewal, login_new_ip, enforcement, leak } }

POST   /api/v1/me/telegram/bind-code   { locale? }
  -> { code, deep_link, expires_at }   // 10 分钟、单次

DELETE /api/v1/me/telegram
  -> { ok, bound: false, removed }

PATCH  /api/v1/me/telegram/prefs       { kind, enabled }
  -> { ok, prefs }
```

* `chat_masked` 形如 `-10***90`；接口永不回显 chat id 明文。
* 未配置 bot token / 用户名获取失败时 `bind-code` 返回 503（不会给一个打不开的链接）。
* `locale` 只接受 `zh-CN` / `en`（以及 `zh-*` / `en-*` 前缀），其它值 400。

## Bot 行为

### 长轮询

`user_bot_enabled && user_bot_token` 时 supervisor 拉起 `getUpdates`
（`timeout=30`）；配置变化时中止旧任务再起新的。offset 只放进程内存，重启后
可能重复处理最后一条命令（通知类 Bot 可接受）。

* `/start <code>`：原子消费 code → 绑定 chat（覆盖该用户旧 chat；同一 chat
  被换绑时旧账号自动失效）→ 按 binding.locale 回执。
* `/stop`：解绑当前 chat 并回执。
* 其它消息：**静默忽略**，不读库、不回复。

### outbox

每 15 秒取一批 `status = pending && next_attempt_at <= now`：

* 成功 → `sent` + `sent_at`；
* 失败 → `attempts + 1`，`next_attempt_at = now + 30s × 2^(attempts-1)`（上限 6 小时），
  **最多 12 次**后 `failed`；按 `backoff_secs` 累加，总重试窗口约 **14.5 小时**
  （30s→60s→…→6h，累计 52 290 秒）。旧的 5 次 / ~7.5 分钟策略已废弃；
* Telegram **JSON 响应**明确 `error_code = 400/403`（chat 不存在 / 被拉黑）→ 解绑该用户并 `failed`；curl 超时 / 网络错误 / 5xx 一律重试，不按 stderr 子串猜状态；
* 未绑定、未知 kind、payload 损坏 → `failed`；
* 用户关闭了该类偏好 → 不发送，按已处理置 `sent`（入队仍然发生，见下）。

投递是**异步 outbox**：worker 只更新 `notification_outbox` 自己的行，不写流量/
计费表，也不在流量上报的 `BEGIN IMMEDIATE` 事务里。无论是入队失败、发送失败还是
重试耗尽，都不会回滚或否决已经提交的计费事务；失败只记日志并保留在 outbox 里。

发送与轮询都走系统 `curl`；token 只出现在 stdin 的 `--config -` 里，不进 argv，
错误信息中的 token 会被替换成 `<redacted>`。

## 事件入队点

| 事件 | 触发位置 | dedupe_key |
|---|---|---|
| 续费提醒 | `scheduler::run_user_renewal_scan`，每日扫描 7 天内到期的启用实例 | `renewal:<user>:<instance>:<7\|3\|1>` |
| 新 IP 登录 | `routes/auth.rs` 登录成功且 `login_ips::record` 返回 true | `login:<login_event_id>` |
| 断流 / 恢复 | `enforcement::confirm_applied` 在 Agent 回报匹配版本 `ApplyResult.ok`、事件由 `pending` 转 `applied` 后 | `enforcement:<user>:<removed\|restored>:<YYYY-MM-DD>`；已有反方向通知时追加 `:after:<最近一条反方向通知 id>`（恢复后再断流重新通知，同段多服务器仍聚合） |
| 泄露预警 | `routes/subscribe.rs::get` 成功写入拉取记录后按该用户评估达到 `warning`；`routes/me.rs::subscription_alert` 的 GET 仍会同样评估入队；`scheduler::run_leak_alert_scan` 每 15 分钟扫描「已绑定且开启 leak 偏好」的候选用户（每批 100、单轮 ≤1000 用户、每用户最近 24h ≤200 行） | `leak:<user>:<YYYY-MM-DD>` |

* 续费阈值：剩余天数向上取整，1 → 1 天桶，2–3 → 3 天桶，4–7 → 7 天桶；
  同一实例同一桶只发一次（dedupe），因此每日扫描错过一天也不会跨桶漏发。
* 断流 / 恢复去重按「用户 + 方向 + business day + 代次」：同一段断流里多台服务器
  聚合为一条；恢复之后再次断流、以及再次恢复都会得到新的 `:after:<id>` key 并
  重新通知。没有任何反方向通知时保持旧 key 形状，升级前旧队列行照旧去重与渲染。
* 入队只要求「已绑定 chat」；偏好不参与入队判断。`leak` 默认关闭时事件仍会
  入队（按天去重），outbox worker 在读偏好后跳过并置 `sent`。未绑定用户没有
  投递目标，`enqueue` 是 no-op。
* 入队 / 发送失败都只 `tracing::warn!`，不会影响登录、断流、续费扫描等主流程。
* 消息正文不含订阅 URL、密码、完整 IP；IP 打码最后一段，chat id 打码中段。

## 安全边界

* 绑定码 32 位随机十六进制（128 bit），10 分钟、单次；消费是
  `DELETE ... RETURNING`，并发提交同一 code 最多成功一次。
* 用户 API 没有 `user_id` 参数，只认 `CurrentUser`。
* 管理端设置只暴露 `user_bot_has_token` 与 bot 用户名；没有任何接口返回用户
  chat id 明文。用户自己的 `GET /me/telegram` 也只返回 `chat_masked`。
* `user_bot_token` 已加入 `secret_box::SECRET_SETTING_KEYS`，与备份密码、管理员
  Token 同一套加密与「解不开的秘密」逃生路径。

## 测试

* 领域层：code 生成 / 过期判定 / 深链、IP 与 chat 打码、7/3/1 阈值、去重键、
  zh/en 模板（续费 / 登录 / 断流 / 泄露 / bot 回执）。
* 仓储层：code 单次与过期、重复绑定覆盖、chat 换绑、解绑、偏好默认值、
  outbox 去重 / due / retry / sent / failed。
* master：带 fake transport 的 `/start`、`/stop`、忽略其它消息、轮询 worker；
  outbox 成功、指数退避到第 12 次失败、403 解绑、偏好关闭时只入队不发送；
  续费扫描 7/3/1 边界；登录新 IP、断流事件、泄露预警入队；设置项脱敏；
  泄露周期扫描（可疑用户入队一次、无偏好/未绑定跳过、重复扫描/拉取后检查幂等）。

## 取舍

* offset 不落库：重启可能重复处理一条 `/start`，但 code 已消费，重复只会得到
  「无效」回执；不会重复绑定或重复发送。
* outbox 没有抢占锁：主控单实例部署；若将来多实例，需要加 `claimed_at` 或
  数据库层面的 claim。
* 泄露预警不再只在用户打开门户时入队：订阅入口每次成功写入拉取记录后，按
  该用户立即评估同一启发式（仅对已绑定 Telegram 的用户扫描最近 24 小时记录，
  未绑定直接 no-op；同一自然日由 `leak:<user>:<YYYY-MM-DD>` 去重；评估失败只
  warn，不影响订阅响应）。现在另有独立的后台周期扫描
  `scheduler::spawn_leak_alert_scan`，每 15 分钟扫「已绑定且开启 leak 偏好」的
  候选用户，评估最近 24h 拉取（每用户 ≤200 行）并按同一 daily dedupe 入队；
  候选 keyset 分页、每批 100、单轮 ≤1000 用户，超限下一轮从游标继续，失败只
  warn。它与拉取后检查、`GET /me/security/...` 共用
  `evaluate_and_enqueue_leak_alert`，任一先入队后其它路径不会重复通知，不进入
  订阅拉取请求路径。测试直接调用 `run_leak_alert_scan`，不依赖真实 sleep。

---

## English summary

Migration `0077_user_telegram.sql` adds four append-only tables:
`user_telegram_bindings` (one chat per user, unique chat id, locale),
`telegram_bind_codes` (10-minute single-use random codes plus an optional
locale), `notification_outbox` (unique `dedupe_key`, pending/sent/failed,
attempts and `next_attempt_at`) and `user_notification_prefs` (per-kind
opt-outs; missing rows use defaults: renewal/login_new_ip/enforcement on,
leak off). Enqueueing only requires a bound chat: events are recorded even when
the preference is off, and the outbox worker skips them (marking the row `sent`)
instead of sending.

Admin settings: `user_bot_token` (secret, never echoed; blank PATCH keeps the
saved value), `user_bot_username` (stored without `@`; fetched with `getMe` and
cached when empty) and `user_bot_enabled` (default false).

User API (session user only, no user id parameters):
`GET /api/v1/me/telegram` returns bound/username/`chat_masked`/prefs;
`POST /api/v1/me/telegram/bind-code` returns a 10-minute single-use code and a
`https://t.me/<bot>?start=<code>` deep link; `DELETE /api/v1/me/telegram`
unbinds; `PATCH /api/v1/me/telegram/prefs` flips one kind. Chat ids are always
masked in responses.

The poll worker long-polls `getUpdates` when the feature is enabled, handles
only `/start <code>` and `/stop`, and silently ignores everything else. The
outbox worker runs every 15 seconds: success → `sent`; failure → attempts+1 with
exponential backoff (30s, 60s, 120s, … capped at 6h, **maximum 12 attempts**,
a total retry window of ~14.5 hours); only a JSON `error_code` of 400/403 (chat missing or blocked) unbinds and marks the row failed. Curl timeouts, network errors and 5xx responses are retried; status is never inferred from stderr substrings.
Delivery is asynchronous: the worker only updates its own `notification_outbox`
row, never the traffic/billing tables and never inside the traffic report's
`BEGIN IMMEDIATE` transaction, so an enqueue/send/retry failure can never roll
back or veto committed billing. Messages are rendered in the binding's locale
(zh-CN or en) and never include subscription URLs, passwords, full IPs or chat
ids. Enqueue points are the daily renewal scan (7/3/1-day buckets), successful
new-IP logins, enforcement events (only after the Agent confirms the matching
desired version with `ApplyResult.ok`; failed applies stay pending and are
retried by the enforcement reconcile) and subscription-leak warnings. Enforcement
dedupe is per user + direction + business day and also carries a generation
suffix derived from the latest opposite-direction outbox row, so a second
outage after a restore notifies again while servers in the same outage still
aggregate; legacy keys without the suffix remain valid. Leak
warnings are evaluated immediately after the subscriber fetch route writes a
fetch record (for bound users only; unbound users are a no-op) as well as on the
existing `GET /me/security/subscription-alert`; both share one implementation
and the per-day `leak:<user>:<YYYY-MM-DD>` dedupe key, and evaluation failures
only log a warning without affecting the subscription response. A periodic
background scan (`scheduler::spawn_leak_alert_scan`) runs every 15 minutes over
users that are bound and have explicitly enabled the `leak` preference,
evaluating the last 24h (at most 200 rows per user) through the same helper and
daily dedupe so it never double-notifies. It is bounded by 100-user keyset
batches / 1000 users per round, logs counts and per-user failures as warnings,
and never enters the subscription fetch request path. Tests call
`run_leak_alert_scan(state, now)` directly without real sleeps.
All enqueue/delivery failures are logged and never affect the main flow. Tests
cover code lifecycle, binding overwrite/unbind, outbox dedupe/backoff/403,
renewal boundaries, login/enforcement/leak enqueue, API isolation and bilingual
templates; the worker is tested with an injectable fake transport and never
touches the network.
