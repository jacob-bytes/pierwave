# 登录设备与登录审计 / Sign-in devices and login audit

本文档说明「登录设备（会话）」与「登录审计 / 异常提醒 / 登录历史」三份能力，
对应迁移 `0057_sessions_login_audit.sql`、`0071_login_events.sql` 与
`0074_login_events_is_new_device.sql`。中文在前，English follows.

## 1. 数据模型 / Data model

迁移 0057 只追加：

```sql
ALTER TABLE sessions ADD COLUMN ip TEXT;
ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER;
UPDATE sessions SET last_seen_at = created_at WHERE last_seen_at IS NULL;

CREATE TABLE login_ips (
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip            TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, ip)
);

UPDATE settings SET value = rtrim(value, ',') || ',login_failed'
WHERE key = 'alert_events' AND trim(value) <> ''
  AND instr(',' || value || ',', ',login_failed,') = 0;
UPDATE settings SET value = rtrim(value, ',') || ',login_new_ip'
WHERE key = 'alert_events' AND trim(value) <> ''
  AND instr(',' || value || ',', ',login_new_ip,') = 0;
```

`user_agent` 在 `0001_init.sql` 就已经存在，本次不重复添加。

`login_ips` 记录「某用户成功登录过的 IP」，用于 `login_new_ip` 去重；老会话的
`ip` 为 `NULL`，列表显示「IP 未知」。

### 1.1 登录历史明细（迁移 0071）/ Sign-in history (migration 0071)

迁移 0071 再追加一张明细表，登录成功时写一条：

```sql
CREATE TABLE login_events (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip         TEXT,
    user_agent TEXT,
    browser    TEXT NOT NULL,
    os         TEXT NOT NULL,
    is_new_ip  INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_login_events_user_time
    ON login_events(user_id, created_at DESC);
```

- `is_new_ip` 直接取 `login_ips::record` 的返回值（该用户第一次从这个 IP 登录），
  不从历史行反推：保留期只有 200 条，裁剪后反推会误判；
- `browser` / `os` 由后端 `pierwave_domain::user_agent` 解析（Chrome / Safari /
  Firefox / Edge / curl / other，macOS / Windows / Linux / iOS / Android / other），
  不引入 ua-parser 一类重依赖；解析失败一律 `other`；
- 每用户只保留最近 **200** 条，写入路径上裁剪，不需要后台任务；
- 写日志失败只 `tracing::warn!`，**不阻断登录**。

English: migration 0071 adds `login_events`, one row per successful sign-in.
`is_new_ip` is copied from `login_ips::record` instead of being re-derived from
history (the 200-row retention would make re-derivation wrong after pruning).
`browser` / `os` are parsed by `pierwave_domain::user_agent` (Chrome / Safari /
Firefox / Edge / curl / other and macOS / Windows / Linux / iOS / Android / other)
with no heavy UA-parser dependency; unknown values fall back to `other`. Each
user keeps the latest 200 rows, pruned on write. A failed write only logs a
warning and never blocks sign-in.

### 1.2 新设备标记（迁移 0074）/ New-device flag (migration 0074)

迁移 0074 只给 `login_events` 追加一列：

```sql
ALTER TABLE login_events ADD COLUMN is_new_device INTEGER NOT NULL DEFAULT 0;
```

- 登录成功写历史时判定：该用户此前是否出现过相同的**登录环境**。登录环境键
  由 `user_agent::device_key(ua)` 生成：`user_agent::parse(ua)` 的 browser +
  os 类型都识别得出（均不是 `other`）时只按类型比较，例如
  `browser-os:Chrome|macOS`；因此 Chrome 122 → Chrome 123 的版本升级不再算
  新设备，Safari/macOS 与 Chrome/macOS 仍是两种环境，Chrome/macOS 与
  Chrome/Windows 也是；
- browser 或 os 任一为 `other` 时回退到**归一化后的完整 UA**（折叠 ASCII
  大小写与空白：首尾、连续空白）；首次出现 → `1`，之后 → `0`。空 UA / 仅
  空白 / `NULL` 永远为 `0`，避免所有没有 UA 的登录都被标成新设备；
- 历史行也走**同一个键函数**：判定新登录时会对该用户保留中的历史
  `user_agent` 重新算键。旧版本写入的历史行直接参与比较（不会因为旧 UA 串
  不同而漏判，也不会因为旧 `is_new_device` 值而误判）；旧记录自身的
  `is_new_device` 列保持写入时的值，不回填、不改写历史展示。迁移 0074 的
  历史回填仍按当时的 `(user_id, 归一化 user_agent)` 口径生成（组内
  `(created_at, rowid)` 第一行置 `1`，空 UA 不置）；
- 判定只看该用户仍然保留的历史（最近 200 条）。更早的记录被裁掉后，同一种
  登录环境可能再次被判为首见；这与 `is_new_ip` 由 `login_ips` 永久去重的口径
  不同；
- `GET /api/v1/me/login-history` 每项仍返回 `is_new_device: boolean`（字段名
  保持不变以兼容 API 与旧前端）。

**局限 / Limitations**：这只是基于 User-Agent 的「浏览器 + 系统类型」猜测，
**不能真正识别物理设备**，也不是物理设备指纹。同一浏览器 + 系统类型上的多台
机器共享同一个键（第二台不会显示新设备）；同一台机器换浏览器 / 换系统类型、
UA 被隐私模式或扩展改写时会被算作新的登录环境。脚本可以伪造 UA。该标记只用于
登录历史展示与提醒，不参与鉴权、计费或风控；需要强设备识别时应改用密码 /
Passkey / 会话管理等手段。界面标题会说明这是登录环境（浏览器 + 系统类型）的
首次出现，而不是物理设备指纹。

English: migration 0074 only appends `is_new_device` to `login_events`. A
successful sign-in is flagged 1 when the user had not previously used the same
**sign-in environment**, keyed by `user_agent::device_key(ua)`: when
`user_agent::parse(ua)` recognizes both browser and OS type (neither is
`other`), only the type pair is compared (for example
`browser-os:Chrome|macOS`). A Chrome 122 → 123 upgrade is therefore no longer
a new device, while Safari/macOS and Chrome/macOS (and Chrome/macOS and
Chrome/Windows) remain different environments. If either browser or OS is
`other`, the key falls back to the normalized full UA (ASCII case folded;
leading/trailing and repeated whitespace collapsed). Empty/blank/NULL UAs are
always 0 so UA-less sign-ins are never labeled as new devices. Historical rows
are evaluated with the same key function: every retained `user_agent` is
re-keyed when judging a new sign-in, so rows written by older versions
participate directly. Their stored `is_new_device` column values are not
rewritten; the migration-0074 backfill keeps its original
`(user_id, normalized user agent)` semantics (first row per group ordered by
`(created_at, rowid)`, blank UAs 0). The check only sees the retained 200-row
history, so the same environment can be flagged again after its earlier rows
are pruned; unlike `is_new_ip`, which is deduplicated forever by `login_ips`.
`GET /api/v1/me/login-history` still returns `is_new_device: boolean` (the
field name is unchanged for API compatibility).

Limitation: this is a User-Agent heuristic for “browser + OS type”, **not a
physical-device fingerprint**. Multiple machines with the same browser and OS
type share one key (a second machine will not show as new); a new browser or
OS type on the same machine, or a UA rewritten by private mode/an extension,
will be treated as a new sign-in environment. Scripts can spoof the UA. The
flag is for sign-in history display and awareness only — never authentication,
billing or risk control. The UI title explains that this is the first
appearance of a sign-in environment (browser + OS type), not a physical device.

**迁移兼容 / Migration compatibility**：已有非空 `alert_events` 会追加两个新事件
（默认开启）；显式保存过空列表的实例保持为空（管理员明确关闭了全部告警）；
从未保存过事件列表的实例直接读取新的默认值，不需要写库。

## 2. 会话识别 / Current session

- 登录成功后签发随机 token，只把 `SHA-256(token)` 存进 `sessions.token_hash`；
  明文只出现在 `Set-Cookie: pierwave_session=...`。
- `GET /api/v1/sessions` 从 Cookie 取 token、算哈希，与每条会话的
  `token_hash` 比对，命中那条标记 `current: true`。响应永远不返回哈希或明文。
- `last_seen_at` 在鉴权提取器里低频写回：默认 60 秒最多一次。内存时间表 +
  数据库值双重判断，重启/多实例不会对同一条会话重复写；写失败只打日志，
  不影响请求。
- 踢掉当前会话时后端同时下发清 Cookie 的响应，前端立即跳 `/login`。

## 3. API

| Method | Path | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/v1/sessions` | 登录用户 | 自己的全部会话，`current` 标记当前 |
| DELETE | `/api/v1/sessions/{id}` | 登录用户 | 踢自己的；别人的 id 返回 **404** |
| DELETE | `/api/v1/sessions?others=1` | 登录用户 | 保留当前，踢掉其它全部；缺参数 400 |
| GET | `/api/v1/me/logins` | 登录用户 | 自己最近 5 条**成功**登录（IP/UA/时间） |
| GET | `/api/v1/me/login-history` | 登录用户 | 自己的登录明细（`limit=1..=100`，默认 50） |
| GET | `/api/v1/users/{id}/sessions` | 管理员 | 查看某用户的会话 |
| DELETE | `/api/v1/users/{id}/sessions/{session_id}` | 管理员 | 踢掉某用户的一条会话 |

管理员接口与用户端复用同一组 `repo::sessions::*` 函数；路径 user id 与会话归属
不一致时返回 404，避免拿「用户 A 的页面」删除任意 session id。

设备摘要（浏览器 / 系统）由前端 `web/src/lib/sessions.ts` 解析；解析失败显示
截断后的原始 UA，空 UA 显示「未知设备」。登录历史接口不同：`browser` / `os`
由后端解析好直接返回，前端只负责展示。

`GET /api/v1/me/login-history?limit=50` 的响应（只含会话用户自己的记录，最新在前）：

```json
{
  "items": [
    {
      "id": "0190f0c2-7f7a-7b3c-9d1e-2a4b6c8d0e1f",
      "at": 1700000000,
      "ip": "203.0.113.7",
      "user_agent": "Mozilla/5.0 ... Chrome/122.0 Safari/537.36",
      "browser": "Chrome",
      "os": "macOS",
      "is_new_ip": true,
      "is_new_device": true
    }
  ]
}
```

`limit` 缺省 50；非整数或不在 `1..=100` 内一律返回 **400**（不再静默 clamp，
错误码 `query.limit_invalid` / `query.limit_out_of_range`，params 带 `min` /
`max`）；没有记录时返回 `{"items": []}`。与 `/api/v1/me/logins` 并存：后者是审计
表里的「最近 5 条成功登录」，前者是迁移 0071 起可配置条数的完整明细（含浏览器 /
系统 / 新 IP 与 0074 起的新设备标记）。

## 4. 审计 / Audit

写入 `audit_log`，动作：

| action | 触发 | detail |
|---|---|---|
| `auth.login` | 登录成功 | `ip`、`user_agent`、`new_ip` |
| `auth.login_failed` | 登录失败/限流 | `username`、`reason`、`ip` |
| `auth.logout` | 主动登出 | `session_id` |
| `auth.session_kick` | 踢单个设备 | `session_id`、`ip`、`user_agent`、`current`、`other_user` |
| `auth.sessions_kick_others` | 退出其它设备 | `revoked` |

`reason` 分类：`bad_password`、`rate_limited`、`disabled`（内部仍有
`unknown_user`，但未知用户失败不写审计、不发告警）。失败记录包含用户名，
**任何一条都不包含密码**。

**限流审计去重（防审计放大）**：`rate_limited` 是攻击者唯一能无限触发的分支，
旧实现每个 429 都写一行，持续打一个已锁定的 `(username, ip)` 就能按请求速率
写满审计表。现在同一 `(username, 限流 IP 键)` 的 `rate_limited` 审计在
**5 分钟**窗口内只写第一行，后续 429 只在进程内计数、不再落库；窗口到期后的
第一次限流重新写一行。不同用户名 / 不同 IP 键各自独立，多实例部署各自去重
（重启最多多写一行）。IP 键与登录限流一致：IPv6 按 `/64` 聚合，轮换单地址
不能绕过；审计 detail 里的 `ip` 仍是第一个请求的完整地址。

`bad_password` / `disabled` **不参与去重**：它们在进入 Argon2 前已经被
`LoginThrottle` 限次，单个键在一个锁定窗口内最多 `login_max_attempts` 条，
不会被无限放大；同时它们是判断撞库 / 密码喷洒的关键证据，每次失败都必须
留一条。**不存在的用户名（`unknown_user`）仍然不写审计、不触发管理员告警**，
并与存在用户名共用同一套登录失败桶（见上文登录限流说明）：无论桶状态如何，未知
与存在用户的 429 响应与耗时一致，不能用状态码/耗时枚举。去重状态只在进程内
（同登录限流），没有新增表或迁移。

`/api/v1/audit` 与 `/logs?tab=audit` 仍然只对管理员开放；普通用户的「最近登录」
只返回自己的成功登录，不暴露别人的失败尝试。

## 5. 告警 / Alerts

两个事件都加入 `alert_events` 白名单，默认开启，设置页可单独取消：

- `login_failed`：同一用户名在 **10 分钟**内连续失败达到 `login_max_attempts`
  （默认 5，和登录限流共用设置）时触发一次。成功登录或窗口过期后计数清零；
  同一窗口内不再重复触发。计数在进程内，重启最多多发一次，不会漏发。
  渠道层仍按 `alert_cooldown_secs`（默认 600 秒）对 `(login_failed, 用户名)` 去抖。
- `login_new_ip`：某用户第一次从某个 IP 成功登录时触发一次；`login_ips`
  保证同一 `(user, ip)` 只发一次。首次登录也算「从未见过的 IP」，因此会告警。
  IP 为 `unknown` 时不告警也不落库。

两类告警与其它告警事件（含订阅侧的 `subscription_new_client`）共用同一套
Telegram / Webhook 投递、`alert_events` 白名单与冷却；关闭渠道或取消勾选后
不会发送。

## 6. 截图 / Screenshots

- [登录设备列表 / Sign-in devices](images/sessions/01-session-list.png)
- [最近登录 / Recent sign-ins](images/sessions/02-recent-logins.png)
- [踢出确认 / Sign-out confirmation](images/sessions/03-kick-confirm.png)
- [通知事件列表（新增两项）/ Alert events](images/sessions/04-alert-events.png)

## 7. 已知未做 / Not included

- 「记住此设备」：当前没有设备信任列表，新 IP 登录每次都会校验密码。
- TOTP / 二次验证：本代码库目前没有 TOTP，登录失败分类里也不存在「TOTP 未启用」
  这一项；未来接入 2FA 时应在 `reason` 里新增独立分类，而不是复用 `bad_password`。
- 管理员「踢掉某用户其它全部会话」：当前只支持单个会话；用户端的
  `?others=1` 只作用于自己。

## 8. 认证失败按 IP 限流 / Per-IP auth failure throttling

登录一直有「用户名 + IP」两个维度的限流，但 **Bearer / Agent 安装 token 的
认证失败过去没有任何 IP 维度**：攻击者可以换着 token 无限猜。现在补上一张
独立的 `IpThrottle`：

- 计数对象：`Authorization: Bearer pwt_...` 认证失败（无效 / 过期 / 吊销）、
  Agent WebSocket Hello 的 token 校验失败，以及 `/api/agent/install.sh?token=`
  与 `/api/agent/release/...?...&token=`（或 Bearer）的 server token 校验失败；
- 阈值：同一 IP **10 分钟内 20 次**失败 → 该 IP 的**认证尝试**返回 **429**，
  `Retry-After` 给出剩余秒数；锁定窗口与计数窗口一致（10 分钟），到点自动解锁；
- **锁定只约束认证尝试**：带有效 Cookie 会话或有效 Bearer 的请求永不被 429
  （同一 NAT 里有人打坏 Bearer 不会连坐管理员已登录的会话）；无效凭据的请求
  照旧 429。Agent WS 先校验 token，成功即连接，失败才计数 / 拒绝；安装脚本与
  发布中转同样先校验 server token，合法 token 不被锁连坐；
- **共用一张表**：安装脚本 / 发布中转与 API Token、Agent Hello 共用同一个
  `IpThrottle`。分开建表会让攻击者对每个入口重新获得 20 次额度，共用表才真正做到
  「同一来源 IP 的猜凭据预算」；
- 成功认证清零：合法的 Bearer、合法的 Agent Hello、成功登录、安装脚本 / 发布
  中转的合法 server token 都会删掉该 IP 的计数；
- 清零点只覆盖「认证成功」本身，普通 Cookie 请求不清零：否则任何已登录用户都能
  用一次正常请求把 IP 计数刷掉，再去暴力猜 Bearer；
- 不锁公开入口：`/api/v1/health`、`/api/v1/public/status`、
  `/api/v1/public/status/{id}`、`/api/v1/public/ws`、`/api/v1/auth/login` 与
  `/api/v1/sub/{code}` 不参与 IP 锁定（登录自己的限流仍然生效），所以被锁的
  管理员仍可重新登录，登录成功会清掉 IP 计数；
- 内存取舍：计数只在进程内，**重启即清零**（与登录限流一致：单主控部署下没有
  跨进程一致性问题，重启是管理员的自救手段）；
- 灌表保护：表有 4096 条硬上限；淘汰**只从未锁定条目中选**，未锁定条目不足以
  腾出空间时**拒绝新键**（该次失败不记入）并记一次限频 warn，而不是淘汰锁定项；
  锁定条目另有 4096 上限，超出后拒绝新的锁定。灌表因此无法解锁 `admin`。

### X-Forwarded-For 解析 / XFF parsing

IP 来源不再取 XFF 第一段：

1. 直连对端不在可信反代列表 → 不采信 XFF，直接用对端地址；
2. 对端是可信反代 → 解析整条 XFF（支持多条同名头），从**右往左**遍历，
   跳过可信代理，取第一个不可信地址；
3. 整条链都可信 → 取最左（更靠近客户端的一端）；
4. 每段必须能 `IpAddr::parse`，解析失败的段直接忽略；整条都不可用时返回
   `None`，限流退回「按连接对端地址」，而不是拿垃圾字符串当键。

默认只信任回环（`127.0.0.0/8`、`::1/128`）。需要信任其它反代网段时显式设置
`PIERWAVE_TRUSTED_PROXIES`（逗号分隔 IP/CIDR，IPv4/IPv6）；显式列表**替换**
默认值，所以本机反代仍需把 `127.0.0.1` / `::1` 写进去。未设置或解析失败时
回落到只信回环——面板监听 LAN / VPN 时，私网直连不能再伪造 XFF 绕过限流。

规范化：IPv4-mapped IPv6（`::ffff:1.2.3.4`）统一成 IPv4；IPv6 的**限流键**
取 `/64` 前缀（单个地址可轮换，按单地址计数等于无限免费桶），但审计、登录
设备与 `login_ips` 记录完整地址。两者都来自同一份解析结果。

`nginx $proxy_add_x_forwarded_for` 是追加语义，真实地址在最右；客户端自带的
伪造值只能留在左侧，因此取第一段的旧实现可被用来绕过限流、伪造锁定任意 IP，
也会把伪造值写进审计。

被 429 时复用登录限流已有的 `auth.too_many_attempts` 错误码（前端已翻译），响应里带
`retry_after_secs` / `minutes` 参数与 `Retry-After` 响应头。

---

## 9. 登录尝试的原子占用与管理员来源限流 / Atomic reservations & admin source lockout

登录限流不再「先 check、验完密码失败再 record」：`LoginThrottle::reserve` 在
Argon2 **之前**原子占用一次尝试，占用即计数；失败路径不再重复记数，成功登录
`clear` 清零。并发请求在互斥锁内串行化，阈值（默认 5）之后到达的请求直接
`429 + Retry-After`，不会进入 Argon2。失败（`bad_password` 等）每个请求写一条
`auth.login_failed`；限流（`rate_limited`）按上面的 5 分钟窗口去重，20 次 429
只留 1 条审计。

所有用户名（存在、不存在、管理员）共享同一套登录失败桶，不再为未知用户名另开
独立的 unknown-user 桶：普通用户与未知用户都占用 `(用户名, IP)` + 用户名级账号桶 +
（设置开启时）IP 桶；管理员也计入同一套计数，但**账号级桶满时正确密码仍可登录**
（仍受 `(用户名, IP)` 与 IP 桶约束），错误密码和其他用户一样 429。这样无论哪个桶
处于什么状态，未知与存在的用户名都返回一致的状态码与响应体；任何 429 分支都在
返回前统一跑一次 dummy Argon2，不再靠耗时区分。跨 IP 账号级桶只限制普通用户，
管理员正确密码可作为自救入口。

`login_ip_lock_enabled`（设置页「IP 级登录失败锁定」，**默认关闭**）控制是否启用
跨账号 IP 桶：开启时同一 IP 对多个用户名（包含不存在用户名与管理员的错误密码）的
失败累计达到阈值会锁定整个 IP（包括管理员）；关闭时不同账号不再连坐同一个出口 IP，
但各自的 `(用户名, IP)` 与用户名级账号桶仍然生效。未知用户失败 / 超限**不写审计、
不发管理员告警**。Argon2 校验在 `spawn_blocking` 线程池里执行（登录与改密码旧密码
校验一样），不阻塞 tokio worker；未知用户仍校验固定 dummy 哈希，响应耗时与密码错误
接近，防枚举行为不变。
不变。`POST /api/v1/me/password` 的旧密码校验失败另用独立 `(用户名, IP)`
限流器（默认同样 5 次 / 15 分钟）：连续错旧密码触发
`429 auth.too_many_attempts`，成功改密清零，不占用登录失败桶；正确旧密码
在阈值内的正常上下文仍可改密。告警投递失败后会在独立任务里短延迟（500ms）
重试一次，避免渠道瞬时故障把真实告警在冷却期内丢掉。

> **English.** Login throttling now reserves an attempt atomically before Argon2:
> the reservation is the count, a failed password does not count twice, and a
> successful login clears the reservation. Concurrent requests serialize on the
> mutex; requests beyond the threshold (default 5) get `429 + Retry-After` without
> touching Argon2. Every failed credential check (`bad_password` and friends)
> still writes one `auth.login_failed` audit row; `rate_limited` rows are
> deduplicated per `(username, IP key)` for five minutes, so 20 consecutive 429s
> leave exactly one audit row.
>
> Every username (existing, unknown, admin) shares the same login-failure buckets;
> there is no separate unknown-user bucket. Regular and unknown users reserve
> `(username, IP)` + the username-level account bucket + (when enabled) the IP
> bucket. Admins count in the same buckets, but a **correct admin password still
> succeeds when only the username-level account bucket is locked** (still subject
> to pair/IP limits); a wrong admin password gets 429 like everyone else. Thus
> unknown and existing usernames return the same status/body regardless of which
> bucket is locked, and every 429 path verifies a dummy Argon2 hash before
> responding so timing does not reveal existence. Cross-IP account lockout only
> constrains regular users; a correct admin password remains a self-rescue path.
>
> `login_ip_lock_enabled` (Settings → "IP-wide login lockout", **default off**)
> controls the cross-account IP bucket: when on, failures across usernames from one
> IP (including unknown names and admin wrong passwords) accumulate and lock that
> whole IP (admins included); when off, different accounts sharing one egress IP no
> longer lock each other out, while each `(username, IP)` pair and username-level
> account bucket still apply. Unknown-user failures / 429s write **no audit and no
> admin alert**. Argon2 runs on the blocking pool (login and the old-password
> change check), so it does not occupy tokio workers; unknown users still verify
> the fixed dummy hash, keeping the anti-enumeration timing behavior.
> `POST /api/v1/me/password` use a separate `(username, IP)` throttle (also 5
> failures / 15 minutes by default): repeated wrong old passwords return
> `429 auth.too_many_attempts`, a successful change clears it, it never consumes
> the login-failure buckets, and the correct old password still succeeds within
> the threshold. Alert delivery retries once after a short (500ms) delay in its
> own task, so a transient channel failure does not lose a real alert during the
> cooldown.

## English

Migration `0057_sessions_login_audit.sql` appends `ip` and `last_seen_at` to
`sessions` (the `user_agent` column already existed in `0001_init.sql`), creates
`login_ips` for new-IP de-duplication, and appends the `login_failed` /
`login_new_ip` events to any non-empty stored `alert_events` list. An explicitly
empty list stays empty; installations that never saved the list pick the new
events up from the defaults.

The current session is identified by hashing the `pierwave_session` cookie token
and comparing it with `sessions.token_hash`; hashes and plaintext tokens are
never returned. `last_seen_at` is written back at most once per 60 seconds using
an in-memory throttle plus the database value, so restarts and multiple
instances do not cause repeated writes.

Audit actions: `auth.login`, `auth.login_failed`, `auth.logout`,
`auth.session_kick`, `auth.sessions_kick_others`. Failures include the username
and a reason (`bad_password`, `rate_limited`, `disabled`; `unknown_user` is an
internal classification but is no longer audited or alerted) and never the
password. The audit API and panel remain admin-only; regular users
can see their own last five successful sign-ins via `/api/v1/me/logins`.

**Rate-limited audit de-duplication:** `rate_limited` is the only branch an
attacker can trigger without bound, so writing one row per 429 let a steady
stream against one locked `(username, IP)` fill the audit table at request rate.
The same `(username, rate-limit IP key)` now writes the first `rate_limited` row
of a **five-minute** window only; later 429s are counted in process memory and
not persisted, and the first request after the window writes a fresh row.
Different usernames / IP keys are independent, and each process (or instance)
de-duplicates on its own, so a restart can add at most one extra row. The IP key
is the same one login throttling uses (IPv6 aggregated to `/64`), so rotating
addresses inside one `/64` does not bypass it; `detail.ip` still holds the full
address of the first request.

`bad_password` / `disabled` are **not** de-duplicated: they are already bounded
by `LoginThrottle` (at most `login_max_attempts` per key per lockout window) and
are the primary evidence for credential stuffing / password spraying. Every
such failure keeps its own row. **Unknown usernames (`unknown_user`) still write
no audit row and fire no admin alert**, and they share the same login-failure
buckets as existing usernames (see the login-throttle section above): regardless
of bucket state, unknown and existing users return the same 429 response and
timing, so existence cannot be enumerated. The de-duplication state is in-process
(like login throttling); no table or migration is added.

Migration 0071 adds `login_events`; every successful sign-in appends one row and
each user keeps the latest 200. Migration 0074 appends `is_new_device`, set when
the normalized user agent had not appeared for that user before (blank UAs are
never new devices) and backfilled for the first row per normalized UA.
`GET /api/v1/me/login-history?limit=50` returns
`{ "items": [{ "id", "at", "ip", "user_agent", "browser", "os", "is_new_ip", "is_new_device" }] }`
for the session user only, newest first. `limit` defaults to 50; non-integers and
values outside `1..=100` return 400 (no silent clamping) with
`query.limit_invalid` / `query.limit_out_of_range` and `min` / `max` params. The
older `/api/v1/me/logins` endpoint still returns the last five successful
sign-ins from the audit log; the new endpoint returns the full history with
browser/OS and the new-IP / new-device flags parsed server-side.

`login_failed` fires once when the same username reaches `login_max_attempts`
(default 5) consecutive failures within 10 minutes, then respects the channel
cooldown. `login_new_ip` fires once per user/IP pair and is on by default. Both
are toggled through `alert_events` and share the existing Telegram / Webhook
delivery path.

Not included: a "remember this device" trust list, TOTP/2FA (not present in the
codebase), and an admin action to sign out all of another user's sessions.

Per-IP auth failure throttling: failed `Authorization: Bearer pwt_...`
authentication (invalid, expired or revoked), failed Agent WebSocket Hello token
checks, and failed server-token checks on `/api/agent/install.sh?token=` and
`/api/agent/release/...?...&token=` (or Bearer) are counted per client IP. These
entry points share the **same** `IpThrottle` table as REST and `/mcp`: separate
tables would give an attacker a fresh 20-attempt budget per endpoint. Twenty
failures within ten minutes lock that IP: **failed authentication attempts**
return **429** with `Retry-After`, and the lock expires with the ten-minute
window. The lock only constrains authentication attempts: requests carrying a
valid cookie session or a valid Bearer/server token are never 429 (a bad Bearer
from the same NAT cannot lock out an already signed-in admin), while invalid
credentials still return 429. The Agent WebSocket Hello, the install script and
the release relay all validate the token first, so a valid token succeeds even
while the IP is locked; only failures are counted/rejected. A successful Bearer
authentication, a successful Agent Hello, a successful login, or a valid install
/ release server token clears the counter for that IP; ordinary cookie requests
do not, otherwise any signed-in user could reset the counter between guesses.
Public entry points (`/api/v1/health`, `/api/v1/public/status`,
`/api/v1/public/status/{id}`, `/api/v1/public/ws`, `/api/v1/auth/login`,
`/api/v1/sub/{code}`) are not blocked by the IP lock, so a locked-out admin can
still sign in and clear it. The WS Upgrade still counts against the separate
public-read rate limit, which has no lockout state.

XFF parsing: when the direct peer is not a trusted reverse proxy,
`X-Forwarded-For` is ignored. Only a trusted proxy peer is trusted: the whole
chain (including multiple same-name headers) is parsed right-to-left, skipping
trusted proxies, and the first untrusted hop is the client. If the entire chain
is trusted, the leftmost hop is used. Every segment must parse as an `IpAddr`;
unparseable segments are ignored, and an entirely unusable chain yields `None`
so throttling falls back to the connection peer instead of a garbage string.
Loopback (`127.0.0.0/8`, `::1/128`) is trusted by default. Set
`PIERWAVE_TRUSTED_PROXIES` (comma-separated IPs/CIDRs, IPv4 or IPv6) to trust
other proxy networks; the explicit list **replaces** the default, so include
`127.0.0.1` / `::1` for a local proxy. Unset or invalid values fall back to
loopback-only, so a private-network peer can no longer spoof XFF when the panel
listens on a LAN/VPN.
IPv4-mapped IPv6 is normalized to IPv4; audit, session-device and `login_ips`
records keep the full normalized address, while IPv6 throttle keys use the /64
prefix because single addresses inside a /64 can be rotated freely.

The table lives in memory only and is capped at 4096 entries. Eviction only
considers unlocked entries; when there are not enough unlocked entries, new keys
are rejected (the failure is not recorded) with a rate-limited warning instead of
evicting a lock. Locked entries have their own 4096 cap and new locks are refused
past it. Normal eviction of unlocked, least-recently-seen entries still happens,
and a process restart still clears the table — the same trade-off as the
existing login throttle.

## 改密码后的会话策略（第九轮）/ Session policy after a password change (round 9)

会员自助改密 `POST /api/v1/me/password`、以及管理员在用户管理里改**自己**的
密码（`PATCH /api/v1/users/{self}`，带 `password`）：吊销该用户除当前 Cookie
会话以外的全部会话，当前浏览器继续可用（安全上先撤销其它设备，同时不把操作者
自己踢回登录页）。管理员**重置他人**密码或停用账号仍吊销目标用户的全部会话；
通过 API Token 发起的管理员自改密没有当前 Cookie 会话可保留，按全失效处理。

English: member self-service `POST /api/v1/me/password` and an administrator
changing **their own** password via `PATCH /api/v1/users/{self}` revoke every
other session of that user while keeping the current cookie session signed in
(revoke other devices without immediately kicking the operator out). An admin
resetting **another user's** password or disabling an account still revokes all
of the target's sessions. A self password change made through an API Token has
no current cookie session to keep, so all sessions are revoked.

## 会话有效期调短的生效时机 / Shortening the session TTL

`sessions.expires_at` 在签发时按当时 TTL 固定；管理端 `session_ttl_hours` 调短
后，鉴权路径会再用 `created_at + 当前 TTL` 复核（`repo::sessions::authenticate_with_ttl`）。
旧会话在下一次受保护请求就返回 401 / 失效；未超过新期限的会话继续有效。调长
TTL 不延长旧会话（仍受原 `expires_at` 上限）。测试：
`settings::tests::shortening_session_ttl_invalidates_already_issued_sessions_on_next_check`。

The stored `expires_at` is fixed at sign-in, but authentication additionally
enforces `created_at + current session_ttl_secs`. After an administrator shortens
`session_ttl_hours`, existing sessions fail on their next protected request;
extending the TTL does not extend old sessions beyond their stored expiry.
