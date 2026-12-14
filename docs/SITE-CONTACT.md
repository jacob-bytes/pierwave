# 对外联系方式与公告 / Public contact & announcement

本文说明设置页里的「对外联系方式 + 公告」字段、保存校验、公告时间戳语义，以及
无需登录的公开读取接口 `GET /api/v1/public/site`。

English: this document covers the contact/announcement settings, their validation,
the announcement timestamp semantics, and the unauthenticated public endpoint
`GET /api/v1/public/site`.

## 设置项 / Settings

所有字段都存放在现有 `settings` 表的 key/value 文本行里，与其它设置一起通过
`GET /api/v1/settings` / `PATCH /api/v1/settings` 读写。设置页保存后立即生效。

All fields live in the existing `settings` key/value table and are read/written
through the same `GET /api/v1/settings` and `PATCH /api/v1/settings` endpoints.
Changes take effect immediately after saving.

| key | 类型 / type | 默认 / default | 校验与规范化 / validation & normalization |
|---|---|---|---|
| `contact_telegram` | string | `""` | 空 = 未填写；否则必须是 `@[A-Za-z0-9_]{5,32}` 或 `https://t.me/<name>`，统一存成 `@name` |
| `contact_email` | string | `""` | 空 = 未填写；基础邮箱格式，最多 254 字符 |
| `contact_url` | string | `""` | 空 = 未填写；必须以 `https://` 开头，主机/端口合法，最多 500 字符；允许路径、查询与片段 |
| `contact_note` | string | `""` | 空 = 未填写；trim 后最多 120 字符 |
| `announcement` | string | `""` | 空 = 没有公告；trim 后最多 2000 字符，允许换行 |
| `announcement_level` | `info` \| `warning` | `info` | 只接受这两个枚举值；空值按 `info` 处理 |
| `announcement_updated_at` | integer (Unix 秒) | `0` | **服务端只读**：只在 `announcement` 内容变化时写入；PATCH 该键返回 `settings.unknown_key` |

English: `contact_telegram` accepts `@name` or `https://t.me/name` and is stored
as `@name`; `contact_email` uses a basic email format capped at 254 characters;
`contact_url` must start with `https://`, have a valid host/port and stay within
500 characters (paths, queries and fragments are allowed); `contact_note` is
trimmed and capped at 120 characters; `announcement` is trimmed, may contain
newlines and is capped at 2000 characters; `announcement_level` is `info` or
`warning` (empty means `info`); `announcement_updated_at` is server-managed and
rejects direct PATCH attempts with `settings.unknown_key`.

### 保存语义 / PATCH semantics

- 可空字段发送 `null`、`""` 或纯空白都表示**清空**，落库为空串；
- 只传需要修改的键；未传的键保持不变；
- `announcement` 正文与库中规范化后的值相同（例如只多了首尾空白）时，
  `announcement_updated_at` **不会**更新；只修改 `announcement_level` 也不会更新；
- 公告从有到无（清空）算内容变化，同样会更新时间戳；
- 同一秒内连续修改时，时间戳仍会严格递增（`+1`），客户端可以放心用
  `updated_at` 判断「是否有新公告」。
- 校验在写库前一次完成：同一请求里任一项非法，整次保存 400，不会半截落库。

English: sending `null`, `""` or whitespace clears a nullable field; omitted keys
stay unchanged. `announcement_updated_at` is only rewritten when the normalized
announcement text actually changes — repeated saves of the same text or a
level-only change keep the previous timestamp, while clearing the announcement
does count as a content change. All fields are validated before any write, so one
invalid value rejects the whole PATCH with `400`.

### 保存事务与审计 / Save transaction & audit

- 一次 `PATCH /api/v1/settings` 先算出实际变化的键：与库里已有值相同的键不重写，
  重复保存同一份请求是幂等的；
- 秘密项的校验与加密在事务前完成；
- 本次所有变化的设置键与 `settings.update` 审计在**同一个事务**里写入；任一写入
  （包括审计）失败都会整体回滚，不会留下半份设置，也不会出现「设置改了但没有审计」；
- 事务提交成功后才清设置缓存与公开页缓存；失败回滚时缓存仍与旧库一致。
- 审计 `detail` 只记录变化了的键名（`{"keys": [...]}`），不包含任何设置值。

English: a `PATCH /api/v1/settings` first computes the actual diff; keys whose
value already matches the database are not rewritten, so saving the same request
twice is idempotent. Secret validation and encryption happen before the
transaction. Every changed setting key and the `settings.update` audit entry are
written in the same transaction; any failure (including the audit write) rolls
the whole save back, leaving no half-written settings and no change without an
audit record. The settings and public-page caches are invalidated only after the
commit succeeds, so a failed save leaves them consistent with the old database.
The audit `detail` contains only changed key names (`{"keys": [...]}`), never
setting values.

### 错误码 / Error codes

| code | 触发 / trigger |
|---|---|
| `settings.contact_telegram_invalid` | Telegram 不是 `@name` / `https://t.me/name`，用户名不是 5–32 位字母、数字、下划线，或类型不是字符串/null |
| `settings.contact_email_invalid` | 邮箱格式不合法或超过 254 字符 |
| `settings.contact_url_invalid` | 不是 `https://`、主机/端口不合法、含空白或凭据、超过 500 字符 |
| `settings.contact_note_invalid` | 备注超过 120 字符或类型错误 |
| `settings.announcement_invalid` | 公告超过 2000 字符或类型错误 |
| `settings.announcement_level_invalid` | 等级不是 `info` / `warning` |

错误响应形如 `{ "error": "<中英双语兜底文案>", "code": "settings.contact_email_invalid", "params": null }`，
前端按 `code` 翻译，不直接展示兜底文案。

English: every failure returns a stable, translatable `code` plus a bilingual
fallback `error` string. Clients should translate by `code` rather than render
the fallback text.

## 公开端点 / Public endpoint

`GET /api/v1/public/site` 无需登录（不读 Cookie、不需要 Bearer），只返回联系
方式与公告。响应**只有** `contact` / `announcement` 两个顶层字段，不会返回
token、WebDAV 密码、告警配置或任何其它设置。

English: `GET /api/v1/public/site` requires no authentication and returns only
contact information and the announcement. The response has exactly two top-level
fields, `contact` and `announcement`; no tokens, passwords, alert settings or
other settings are exposed.

```jsonc
// 未配置任何联系方式、没有公告 / nothing configured
{
  "contact": {
    "telegram": null,
    "email": null,
    "url": null,
    "note": null
  },
  "announcement": null
}

// 已配置 / configured
{
  "contact": {
    "telegram": "@pierwave_contact",
    "email": "ops@example.com",
    "url": "https://example.com/contact",
    "note": "工作日 9:00-18:00 在线"
  },
  "announcement": {
    "text": "维护通知：今晚 23:00 升级",
    "level": "warning",
    "updated_at": 1700000000
  }
}
```

字段说明 / fields:

- `contact.telegram` / `contact.email` / `contact.url` / `contact.note`：未填写
  时为 `null`（不是空串）；已填写时是设置页保存的规范化值。
- `announcement`：公告正文为空时整个对象为 `null`；否则是
  `{ text, level, updated_at }`，`level` 取 `info` / `warning`。
- `updated_at`：公告正文最近一次变化时的服务端 Unix 秒；从未写过公告为 `0`
  （此时 `announcement` 已经是 `null`，客户端无需展示）。

English: empty contact fields are `null`, not empty strings. The whole
`announcement` object is `null` when the text is empty; otherwise it carries
`text`, `level` (`info` / `warning`) and the server-side `updated_at` Unix
timestamp (last content change). Unknown/never-written timestamps are `0`.

### 生效与缓存 / Freshness

公开端点每次请求都重新读取 `settings` 表，**没有**进程内缓存：管理员在设置页
保存后，下一次请求即可看到新值。读取走的是公开专用路径，不读取也不解密任何
秘密设置。

English: the endpoint reads `settings` on every request and keeps no in-process
cache, so a save is visible to the very next request. It uses a public-only read
path that never reads or decrypts secret settings.
