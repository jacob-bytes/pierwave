# 备份加密与设置项秘密加密 / Backup & Secret Encryption

本项目用**同一把主密钥 + AES-256-GCM**保护两样东西：

1. 导出的数据库备份（默认 `pierwave-backup-<ts>.db.gz.enc`）；
2. `settings` 表里的秘密值（`enc:v1:` 前缀）。

This project protects two things with **one master key and AES-256-GCM**:

1. database backups (default `pierwave-backup-<ts>.db.gz.enc`);
2. secret values in the `settings` table (prefixed with `enc:v1:`).

## 1. 主密钥来源 / Master key sources

优先级 / Priority:

1. 环境变量 `PIERWAVE_SECRET_KEY`：base64 编码的 32 字节密钥。
   Environment variable `PIERWAVE_SECRET_KEY`, a base64-encoded 32-byte key.
2. 数据库同目录的 `secret.key`（默认 `data/secret.key`）。
   `secret.key` next to the database file (default `data/secret.key`).

密钥文件不存在时自动生成，权限固定 `0600`，并在日志里 `warn`：

> 已生成主密钥文件，请备份该文件；丢失后已加密的备份与设置无法解密 /
> Generated the master key file. Back it up: losing it makes encrypted backups
> and settings unrecoverable

生成是原子的：先写 `secret.key.tmp`（0600）并 `fsync`，再 `rename` 到
`secret.key`，最后 `fsync` 父目录。并发首启时用 `create_new` 竞争 `.tmp`，
输的一方读取已落位的密钥，因此不会出现两把密钥或 0 字节文件。

Generation is atomic: write `secret.key.tmp` (0600) and `fsync`, `rename` it to
`secret.key`, then `fsync` the parent directory. Concurrent first starts race on
the `.tmp` file with `create_new`; the loser reads the key that won, so there is
never a second key or a zero-byte file.

如果 `secret.key` 已存在但无法解析（0 字节、半截 base64、被截断），启动会
失败并打印可操作指引：**服务不会静默重建它**——重建会让已有密文全部报废。
请从备份恢复 `secret.key`，确认旧密钥无用后再删除文件重新配置。

If an existing `secret.key` cannot be parsed (zero bytes, a truncated base64
line, a cut-off file), startup fails with actionable guidance and **does not
silently regenerate it** — regeneration would make every existing ciphertext
unreadable. Restore `secret.key` from backup, and only delete it (to
reconfigure) when the old key is truly expendable.

```bash
# 可选：用环境变量提供密钥（多实例/容器部署时必须所有实例一致）
# Optional: provide the key via env (all instances must share it)
openssl rand -base64 32        # 生成 / generate
PIERWAVE_SECRET_KEY='<base64-32-bytes>' ./pierwave-master
```

> **丢失主密钥的后果 / Consequence of losing the master key**
>
> 已加密的备份无法解密，`settings` 里的 Telegram Token、WebDAV 密码、
> Webhook 地址与订阅派生 secret 也无法还原；这些配置只能重新填写，
> 旧备份只能作废。请把 `secret.key` 与数据库备份**分开备份**。
>
> Encrypted backups become unreadable, and the Telegram token, WebDAV password,
> webhook URL and subscription derivation secret stored in `settings` cannot be
> recovered; they must be re-entered and old encrypted backups are useless.
> Back up `secret.key` **separately** from the database backups.

环境变量存在但格式非法（不是 base64、不是 32 字节）时**启动失败**，不会静默
回落到文件密钥——换一把密钥会让已有密文全部解不开。

If the variable exists but is malformed (not base64 or not 32 bytes), startup
fails instead of silently falling back to the file key: switching keys would
make all existing ciphertext unreadable.

**环境变量与文件同时存在 / Both env and file present：** 环境变量优先。若两把
密钥不同，启动会 `warn` 说明「文件已被忽略」，并只记录两把密钥的**指纹**
（SHA-256 前 4 字节，8 位十六进制）；密钥本身与 base64 片段不会进日志。若两把
密钥相同则不告警。文件存在但无法解析时同样会 `warn`（文件被忽略），不会因此
阻止启动。

**Both sources present:** the environment variable wins. If the two keys differ,
startup logs a `warn` saying the file is ignored and prints only **fingerprints**
(the first 4 bytes of SHA-256, 8 hex chars); neither key nor any base64 fragment
is logged. Identical keys produce no warning. An unparsable file also logs a
`warn` and is ignored rather than blocking startup.

内存库（`sqlite::memory:`）没有可持久化的位置，使用进程内随机密钥；测试与临时
实例不会写入 `data/secret.key`。

In-memory databases (`sqlite::memory:`) use a per-process random key and never
write `data/secret.key`.

数据库 URL 按 sqlx 的解析规则处理：`sqlite:data/x.db`（单冒号）、
`sqlite://data/x.db`、百分号编码与绝对路径都会落到同一个真实文件，
`secret.key` 与权限收紧跟着该文件走。空文件名或非 `sqlite:` scheme 会在启动
时报错，不会被当成内存库（否则会随机生成密钥并把备份误报成“内存库不支持”）。

Database URLs are parsed by sqlx: `sqlite:data/x.db` (single colon),
`sqlite://data/x.db`, percent-encoded and absolute paths all resolve to the same
real file, and `secret.key` plus file-permission hardening follow that file. An
empty filename or a non-`sqlite:` scheme is a startup error rather than an
in-memory database (which would generate a random key and make backups fail as
"in-memory unsupported").

## 2. 备份格式 / Backup format

```text
MAGIC(4) = "PWSB" | VERSION(1) = 0x01 | NONCE(12) | CIPHERTEXT(+16-byte GCM tag)
```

- `seal` 每次生成新的 12 字节随机 nonce；`open` 校验 MAGIC/VERSION、解密并
  验证 GCM tag，任意一字节被篡改都会失败。
- 加密的是**整份 gzip 产物**：`VACUUM INTO` → gzip → AES-256-GCM；
  下载与异地 WebDAV 上传共用同一份文件。
- 恢复按内容判断：`PWSB` 信封 → 解密后再 gunzip；gzip 魔数 → 旧明文备份；
  都不是 → 裸 SQLite `.db`。旧 `.db.gz` 与 `.db` 继续可用。
- 密文只多 33 字节头部/标签开销。

- Every `seal` call uses a fresh 12-byte random nonce; `open` validates
  MAGIC/VERSION, decrypts and verifies the GCM tag, so any single-byte change
  fails.
- The whole gzip artifact is encrypted (`VACUUM INTO` → gzip → AES-256-GCM).
  Downloads and WebDAV uploads share the same artifact.
- Restore sniffs the content: a `PWSB` envelope is decrypted and gunzipped; a
  gzip magic means a legacy plaintext backup; otherwise the upload is treated
  as a raw SQLite `.db`. Legacy `.db.gz` / `.db` uploads keep working.
- The envelope overhead is 33 bytes (header + tag).

设置项 `backup_encrypt`（默认 `true`）可以关闭。关闭后导出与异地备份都是
明文 `.db.gz`；设置页会常驻一条显式警告。关闭只影响**新生成**的备份，
不会重新加密或删除已有文件。

The `backup_encrypt` setting (default `true`) can be turned off. Exports and
off-site uploads then use plaintext `.db.gz`, and the settings page shows a
persistent warning. Turning it off only affects newly created backups; it does
not re-encrypt or delete existing files.

### 2.1 WAL 模式裸 `.db` / 手工 `.db.gz` 备份 / WAL-mode raw `.db` and manual `.db.gz`

SQLite 的 WAL 模式记录在数据库文件头里（读写版本字节为 `2`）。用
`sqlite3 pierwave.db ".backup"` 生成的产物，或把已 checkpoint 的主库直接复制
出来，可能**只包含主文件、没有 `-wal` / `-shm` 侧车**，但文件头仍是 WAL 模式。
这类文件作为裸 `.db` 或 gzip 后的 `.db.gz` 上传/手工放入 pending 都是合法的。

校验（`validate`）、秘密扫描、恢复预览与启动 pending 复核现在统一通过
「候选库安全打开」：

1. 没有非空 `-wal` / `-journal` 时，优先用 `immutable=1` 只读直读主文件——
   不创建 `-shm`，不会触发 WAL 库只读打开的 `SQLITE_CANTOPEN`；
2. 存在非空 `-wal` / `-journal`（需要 SQLite 恢复）或 immutable 打开失败时，
   把主库与旁路文件复制到数据库同目录的私有临时文件
   （`.pierwave-restore-open-<uuid>.db`，0600），再以普通可写连接打开副本让
   SQLite 恢复/checkpoint；副本用完即删除，崩溃残留由启动清理按年龄回收。

两种方式都**不会修改上传/候选原文件**，也不会在原文件旁创建 `-wal` / `-shm`。
真正应用恢复时，落位后的主库仍用正常可写连接打开（WAL 正常工作）。`VACUUM
INTO` 导出的快照本来就是 DELETE 模式，不受影响。

SQLite stores WAL mode in the database header (read/write version bytes are
`2`). A backup produced by `sqlite3 pierwave.db ".backup"`, or a copied main
database after checkpointing, can contain **only the main file with no
`-wal` / `-shm` sidecars** while still declaring WAL mode in the header. Such a
file is a valid raw `.db` or gzipped `.db.gz` upload / manually placed pending
database.

Validation, secret scanning, restore preview and the startup re-check of
pending now share one safe candidate opener:

1. when there is no non-empty `-wal` / `-journal`, it reads the main file
   directly with `immutable=1` — no `-shm` is created, avoiding the
   `SQLITE_CANTOPEN` that a plain read-only open hits on WAL databases;
2. when a non-empty `-wal` / `-journal` needs SQLite recovery, or the immutable
   open fails, it copies the main file and sidecars into private temporary
   files next to the database (`.pierwave-restore-open-<uuid>.db`, mode 0600)
   and opens the copy with a normal writable connection so SQLite can
   recover/checkpoint; the copy is deleted afterwards and stale copies are
   removed by startup cleanup by age.

Neither path modifies the uploaded/candidate original or creates `-wal` /
`-shm` beside it. The actually applied database is still opened with a normal
writable connection after the swap (WAL works normally). Snapshots created by
`VACUUM INTO` are DELETE-mode anyway and are unaffected.

## 3. 设置项秘密 / Secret settings

落库格式 / Stored format:

```text
enc:v1:<base64 of the same MAGIC|VERSION|NONCE|CIPHERTEXT envelope>
```

加密的键 / Encrypted keys:

| key | 说明 / Notes |
|---|---|
| `telegram_bot_token` | Telegram Bot Token |
| `backup_webdav_password` | WebDAV 密码 / password |
| `webhook_url` | Webhook 地址（路径里常带 token）/ URL often embeds a token |
| `hmac_secret_v1` | 订阅凭据派生 secret / subscription derivation secret |

- 写入：设置接口先按明文校验，落库前加密；空串保持为空（用于清空
  `webhook_url` 这类可清空项）。
- 读取：`settings::load` 透明解密；API 仍然不回显 Token/密码（留空 = 不改）。
- 兼容：没有 `enc:v1:` 前缀的值按历史明文读取；迁移 0058 会把它们就地加密。
- **幂等**：迁移只处理非空且未加密的值，第二次运行不改写任何行。

- Write: the settings API validates plaintext, then encrypts before writing.
  Empty strings stay empty (used to clear keys such as `webhook_url`).
- Read: `settings::load` decrypts transparently. The API still never echoes the
  token/password (blank PATCH = keep the saved value).
- Compatibility: values without the `enc:v1:` prefix are read as legacy
  plaintext; migration 0058 encrypts them in place.
- **Idempotent**: migration only touches non-empty, unencrypted values; a second
  run rewrites nothing.

主密钥与密文不匹配时，秘密字段按空串处理，但 `GET /api/v1/settings` 仍返回
**200**，响应里带 `secret_errors.keys`（例如
`{"secret_errors":{"keys":["telegram_bot_token"]}}`），让设置页能整体打开并提示
哪些键需要重填；同时服务端写一条 error 日志。`PATCH` 仍可能返回
`settings.secret_overwrite`（见下节）。错误与标记都不包含密钥、密文或明文。

When the master key does not match the ciphertext, secret fields read as empty
strings, but `GET /api/v1/settings` still returns **200** with
`secret_errors.keys` (for example
`{"secret_errors":{"keys":["telegram_bot_token"]}}`). The settings page stays
usable and can show which keys need re-entry; the server also writes an error
log. `PATCH` can still return `settings.secret_overwrite` (see below). Neither the
marker nor any error message contains the key, ciphertext or plaintext.

**后台任务的隔离 / Background task isolation：** 秘密解不开时，只有**依赖该键**
的任务失败，其他任务继续：

- 告警投递：只跳过坏掉的渠道，仍可读的渠道继续发；
- Telegram Bot：只有 `telegram_bot_token` 坏掉才停止长轮询；
- 定时/手动异地备份：只有 `backup_webdav_password` 坏掉才判 Failed，并把可读
  原因写进任务的 `backup_webdav_last_error`；Webhook / Telegram / hmac 坏掉
  时只 `warn`，备份照常执行。

**Background task isolation:** when a secret cannot be decrypted, only tasks
that depend on that key fail; others continue:

- alert delivery skips only the broken channel and keeps sending on readable
  ones;
- the Telegram bot stops only when `telegram_bot_token` is broken;
- scheduled/manual off-site backup fails only when `backup_webdav_password` is
  broken, and writes the readable reason to `backup_webdav_last_error`; a broken
  webhook / Telegram token / hmac secret only logs a `warn` and the backup still
  runs.


### 设置页的逃生路径 / Settings escape hatch

`PATCH /api/v1/settings` 在主密钥不匹配时仍可自救：

1. **只写非秘密键**（如 `panel_name`、`backup_encrypt`）会成功，响应带
   `warning`（秘密仍未修复）；这保证管理员不会被一个坏 Token 锁在门外。
2. **用新值覆盖解不开的秘密键**（`telegram_bot_token`、
   `backup_webdav_password`、`webhook_url`）会成功；新值用当前主密钥加密。
3. 若请求要开启依赖坏秘密的功能（例如开启异地备份但没重填 WebDAV 密码、
   开启 Bot 但没重填 Token），返回 400 `settings.secret_overwrite`，
   提示先重填或先关闭该功能。
4. 内部 `hmac_secret_v1` 无法重填，但有专用逃生入口：
   `POST /api/v1/settings/reset-subscription-secret`（仅管理员）删除该行，
   首次使用订阅/摘要/期望态时重新生成随机 secret；响应 200 并提示
   **所有客户端需重新拉取订阅，旧凭据失效**，审计动作
   `settings.reset_subscription_secret`。

When the master key does not match, `PATCH /api/v1/settings` still allows
recovery:

1. **Writing only non-secret keys** (such as `panel_name` or `backup_encrypt`)
   succeeds with a `warning` (the secrets are still broken), so one bad token
   cannot lock the administrator out.
2. **Overwriting an unreadable secret** (`telegram_bot_token`,
   `backup_webdav_password`, `webhook_url`) succeeds; the new value is encrypted
   with the current master key.
3. Enabling a feature that depends on a broken secret (for example enabling
   off-site backup without re-entering the WebDAV password, or enabling the bot
   without re-entering the token) returns 400 `settings.secret_overwrite`.
4. The internal `hmac_secret_v1` cannot be re-entered, so it has a dedicated
   escape hatch: `POST /api/v1/settings/reset-subscription-secret`
   (administrators only) deletes the row; the next subscription/summary/desired
   read generates a fresh random secret. The 200 response tells the operator
   that **every client must fetch its subscription again, and old credentials
   no longer work**; the audit action is
   `settings.reset_subscription_secret`.

### 已知边界：没有 AAD / Known limitation: no AAD

`settings` 里所有秘密共用同一把主密钥，且 GCM 的 AAD 为空。**能直接写数据库文件
的人**可以把 `telegram_bot_token` 的密文复制到 `hmac_secret_v1`（或任意其它秘密键）
而不破坏 GCM tag：服务端会照常解密，只是把值用在了错误的用途上。这不是「能恢复
明文」——攻击者仍然要拥有数据库写权限——但意味着「按用途隔离」目前只靠应用层，
不靠密码学绑定。彻底修复需要按用途绑定 AAD（例如
`settings:<key>` / `backup`），属于主密钥格式变更，留给后续迁移。

All secrets in `settings` share one master key and use an empty GCM AAD. **Anyone
who can write the database file** can copy the `telegram_bot_token` ciphertext
into `hmac_secret_v1` (or any other secret key) without breaking the GCM tag:
the server decrypts it normally and simply uses the value for the wrong purpose.
This is not plaintext recovery — the attacker still needs database write access —
but it means per-purpose isolation is enforced only by the application, not
cryptographically. A complete fix requires binding AAD per purpose (for example
`settings:<key>` / `backup`), which changes the envelope format and is left for a
later migration.

## 4. 恢复前校验 / Restore preflight

`POST /api/v1/backup/restore` 在把上传文件 rename 成 `<db>.restore-pending`
**之前**会打开候选库，扫描 `settings` 里所有 `enc:v1:` 值并用**当前主密钥**
逐个解密：

- 有解不开的：拒绝恢复，HTTP 400 `backup.key_mismatch`，文案提示「备份来自
  另一把主密钥，请同时提供 secret.key 或设置相同的 PIERWAVE_SECRET_KEY」；
  pending 文件不会落盘。
- 管理员确认要丢弃旧秘密时，请求 `POST /api/v1/backup/restore?force=true`
  （上传体是原始文件字节，`force` 只能放在查询串）可强制恢复；候选库里
  **解不开的 `enc:v1:` 行会被删除**（能解开的与非秘密设置原样保留），响应带
  `warning`。恢复后 Telegram / WebDAV / Webhook 需重新填写；内部
  `hmac_secret_v1` 会在首次使用时重新生成，**所有客户端需重新拉取订阅，旧凭据失效**。

Before renaming the upload to `<db>.restore-pending`, the restore endpoint opens
the candidate database, scans every `enc:v1:` value in `settings`, and decrypts
each one with the **current master key**:

- If any value cannot be decrypted, the restore is rejected with HTTP 400
  `backup.key_mismatch` ("the backup comes from another master key; provide
  secret.key or the same PIERWAVE_SECRET_KEY"). No pending file is written.
- To explicitly discard the old secrets, `POST /api/v1/backup/restore?force=true`
  (the body is the raw file, so `force` must be a query parameter) forces the
  restore and **deletes the unreadable `enc:v1:` rows** in the candidate
  database (readable secrets and all non-secret settings are preserved), then
  returns a `warning`. Telegram / WebDAV / webhook must be re-entered afterwards;
  the internal `hmac_secret_v1` is regenerated on first use, so **every client
  must fetch its subscription again and the old credentials no longer work**.

`Db::migrate()` 也会扫描同样的 `enc:v1:` 值；解不开时按 **error** 级日志记录
键名（不含值），不会静默跳过。 / `Db::migrate()` performs the same scan and
logs an **error** with the key name (never the value) instead of skipping
silently.

### 4.0 待恢复文件身份、并发互斥与覆盖 / Pending identity, concurrency and overwrite

`POST /api/v1/backup/restore` 的上传/校验/预览/落位与 `DELETE
/api/v1/backup/restore` 的取消共用同一把进程内互斥（`AppState.restore_lock`，
guard 随请求/错误/panic 自动释放）：两个管理员并发恢复不同备份时串行执行，
不会出现「A 的响应/审计对应 A，实际 pending 却是 B」。

- **已有 pending 默认拒绝**：返回 **409 `backup.restore_pending_exists`**，
  已有 pending 不被改动。确认覆盖时在查询串加 `?overwrite=true`（上传体是原始
  字节，不能放 JSON）；`force` 与 `overwrite` 是独立参数。响应顶层带
  `overwritten: bool`，审计 `backup.restore.schedule` 记录 `overwritten`、
  `sha256`、`archive_sha256`。覆盖会先清理旧 pending 的 `-wal` / `-shm` /
  `-journal` 与身份记录，再原子替换主文件。
- **身份 sidecar**：落位时在 `<db>.restore-pending` 旁写
  `<db>.restore-pending.meta`（0600，原子写入），内容为：
  `sha256`（待恢复数据库文件的 SHA-256）、`bytes`、`archive_sha256`（上传归档
  解密/解压前的 SHA-256；手工放 pending 时可省略）、`phase`
  （`landed` / `preparing`）。取消或成功应用后会删除该 sidecar 与残留旁路。
- **响应与 `/backup/info`**：恢复响应的 `pending` 和 `/backup/info` 的
  `pending` 都包含 `sha256` 与 `archive_sha256`（旧 pending 没有 sidecar 时
  为 `null`，其余字段不变；前端忽略额外字段即可）。`DELETE` 取消响应额外带
  `sha256`，审计记录 `bytes` / `sha256`。
- **启动应用前校验**：sidecar 存在且 `phase=landed` 时，启动先核对
  `<db>.restore-pending` 的 SHA-256 与 `bytes`；不一致则返回 `Rejected`，
  保留 pending 与旧库，不替换主库。`phase=preparing` 表示上次启动已开始提升
  `config_version`（pending 被合法改写），或 sidecar 缺失（旧版本/手工放置的
  pending）/无法解析，都跳过旧摘要核对并按正常校验流程处理（无法解析会记
  `warn`）。手工放置/替换 `<db>.restore-pending` 时，如旁边残留旧的
  `.restore-pending.meta`，请一并删除，否则会按摘要不一致拒绝。

The upload/validation/preview/landing of `POST /api/v1/backup/restore` and
the cancel operation of `DELETE /api/v1/backup/restore` share one in-process
mutex (`AppState.restore_lock`, whose guard is released on request end, error
or panic). Two administrators restoring different backups are serialized, so a
response/audit for backup A can never coexist with a pending file for backup B.

- **Existing pending is rejected by default** with **409
  `backup.restore_pending_exists`** and the existing pending file is left
  untouched. Append `?overwrite=true` to the query string to replace it (the
  body is the raw file, so this cannot be JSON); `force` and `overwrite` are
  independent. The response carries top-level `overwritten: bool`, and the
  `backup.restore.schedule` audit records `overwritten`, `sha256` and
  `archive_sha256`. Overwriting first removes the old pending's `-wal` /
  `-shm` / `-journal` sidecars and identity record, then atomically replaces
  the main file.
- **Identity sidecar**: landing writes `<db>.restore-pending.meta` (0600,
  written atomically) next to the pending file with `sha256` (SHA-256 of the
  pending database file), `bytes`, `archive_sha256` (SHA-256 of the uploaded
  archive before decryption/decompression; optional for manually placed
  pending files) and `phase` (`landed` / `preparing`). Cancel and successful
  apply remove the sidecar and any leftover sidecars.
- **Response and `/backup/info`**: the restore response's `pending` and
  `/backup/info`'s `pending` both include `sha256` and `archive_sha256`
  (`null` for legacy pending without a sidecar; all other fields are
  unchanged and the frontend can ignore the extra fields). The `DELETE` cancel
  response also carries `sha256`, and its audit records `bytes` / `sha256`.
- **Check before startup apply**: when the sidecar exists with
  `phase=landed`, startup verifies the pending file's SHA-256 and `bytes`;
  a mismatch returns `Rejected`, keeps both the pending file and the old
  database, and does not replace the live database. `phase=preparing` means a
  previous startup already began raising `config_version` (a legitimate
  rewrite of pending), and a missing sidecar (old version / manually placed
  pending) or an unparsable sidecar (logged as a `warn`) all skip the old
  digest check and go through the normal validation flow. When manually
  placing or replacing `<db>.restore-pending`, delete any stale
  `.restore-pending.meta` next to it; otherwise startup rejects the digest
  mismatch.

### 4.1 启动换库前复核 / Re-check immediately before swapping

上传时的校验只代表**上传那一刻**。管理员可能在文件落成 `.restore-pending`
之后更换 `secret.key` / `PIERWAVE_SECRET_KEY`，也可能直接把别的实例的库手工
放成 pending。因此真正换库前（打开连接池之前）还会用**当前主密钥**再扫一遍
候选库的 `enc:v1:` 值：

- 有解不开的：**保留 pending、不替换主库**，主控照常启动；日志 `error` 与
  审计 `backup.restore.apply`（`result=rejected`）都会带上键名与可读原因；
- 扫描失败（文件损坏 / 打不开）：同样拒绝应用，保留现场；
- 只有全部可读时才把旧库改名为 `.pre-restore-*` 并落位 pending。
- **任何启动应用失败都不会让主控退出**：校验/扫描失败、摘要不一致、旧库不可读、
  提升配置版本失败、移动旧库/替换 rename 失败、目录 `fsync` 失败、权限收紧失败
  等预期 I/O 错误都会转成 `RestoreOutcome::Rejected`（写日志；主控启动后可用
  审计库时写 `backup.restore.apply` `result=rejected`），保留 pending 与旧库，
  主控继续用旧库启动。`crates/master/src/main.rs` 对领域层兜底捕获任何意外
  `Err`，同样记为 `Rejected`。
- **旧库损坏 / 0 字节**：读取旧库最大 `config_version` 失败不再阻断恢复；跳过
  旧库读取，按 `max(备份库最大版本, 当前 Unix 秒) + 1` 作为安全高版本下限提升
  备份库里的所有服务器（避免恢复到旧版本后 Agent 版本回退冲突），并把告警写入
  日志与 `backup.restore.apply` 审计的 `warnings` 字段。旧库文件仍原样改名为
  `.pre-restore-*` 保留用于诊断。

The upload-time check only reflects the moment of upload. An operator can rotate
`secret.key` / `PIERWAVE_SECRET_KEY` after the file becomes `.restore-pending`,
or copy another instance's database there by hand. Right before the swap (before
the connection pool opens) the candidate is scanned again with the **current**
master key:

- any unreadable `enc:v1:` value: **keep pending, do not replace the database**,
  and continue starting; both the `error` log and the `backup.restore.apply`
  audit (`result=rejected`) carry the key names and a readable reason;
- scan failure (corrupt/unreadable file): also reject and keep the file in place;
- only when every secret is readable is the old database renamed to
  `.pre-restore-*` and the pending file moved into place.
- **No startup failure can exit the master**: validation/scan failures, digest
  mismatches, an unreadable old database, config-version bump failures,
  move-aside/replace rename failures, directory `fsync` failures and
  permission-tightening failures are all expected I/O outcomes converted to
  `RestoreOutcome::Rejected` (logged, and recorded as `backup.restore.apply`
  `result=rejected` once the audit database is available). Pending and the old
  database are kept and the master starts on the old database.
  `crates/master/src/main.rs` also catches any unexpected `Err` from the
  domain layer and records it as `Rejected`.
- **Corrupt / zero-byte old database**: failing to read the old database's
  maximum `config_version` no longer blocks the restore. The old read is
  skipped and every restored server is raised to
  `max(max version in the backup, current Unix seconds) + 1`, a safe high
  floor that avoids Agent config-version regression. The warning is logged and
  included in the `warnings` field of the `backup.restore.apply` audit. The old
  file is still renamed to `.pre-restore-*` for diagnosis.

### 4.2 导出与异地备份的大小上限 / Export & off-site size limit

导出和异地备份共用 `VACUUM INTO` 快照路径。生成快照**之前**先用
`PRAGMA page_count * page_size`（含 WAL 中已提交的页）检查数据库大小；超过上限
直接返回可读错误 `backup.export_too_large`（400），不会先写一份同样大的临时库。
导出与异地备份（`POST /api/v1/backup/remote/run`）共用这个错误码；只有真正的
传输 / 认证 / 磁盘失败才是 502 `backup.remote_upload_failed`。

- **默认上限 2 GiB**：旧默认 512 MB 会让「200 台服务器 / 约 918 MB」的库
  直接无法导出，2 GiB 覆盖这个量级，同时仍保留 oversized 保护；
- 用 `PIERWAVE_BACKUP_MAX_BYTES`（字节）覆盖；历史变量
  `PIERWAVE_MAX_BACKUP_MB`（正整数，单位 MB）继续可用，字节变量优先；
  非法值（空串 / `0` / 非数字）打 warn 并回落到下一个可用值；
- `GET /api/v1/backup/info` 返回 `too_large: bool`、实际生效的 `max_bytes`
  与 `max_mb`，前端在管理员点击导出前提示，不写死 512 MB。
- **恢复也使用同一个上限**：上传压缩体、解压后的数据库、启动时复核
  `.restore-pending` 三条路径都读 `AppState.max_backup_bytes`；超限统一返回
  `backup.restore_too_large`，`params` 同时带 `max_bytes` / `max_mb`，与
  `/backup/info` 完全一致。领域层的 512 MiB 常量只作为“未传上限”的旧入口
  兜底，不会让“上传 2 GiB 成功、重启复核按 512 MiB 拒绝”。

**磁盘需求**：导出是 `VACUUM INTO` → gzip →（默认）AES-256-GCM 加密的链式
落盘，峰值会同时存在「原库 + 一致性快照 + gzip 产物 + 加密产物」。按最坏
情况预留 **至少 2 倍数据库大小 + 64 MiB** 的空闲磁盘；`VACUUM INTO` 本身需要
一份完整的库副本，剩余空间不足时会在写快照阶段失败，而不是先破坏原库。
导出前会用 `df -Pk` 做**可用磁盘预检**（非 Unix / `df` 不可用时跳过），预计
不足直接返回 400 `backup.disk_space_insufficient`（带 `available_bytes` /
`required_bytes`），不会先写满磁盘再失败。快照前按逻辑大小检查上限；
`VACUUM INTO` 完成后还会**复查实际快照大小**，超限时清理快照并返回
`backup.export_too_large`，绝不继续压缩 / 加密一份超过上限的备份。

**运行时开销**：下载导出改为**流式 `Body`**（64 KiB 一块），不再把整份备份
读进内存；恢复上传的加密信封用 `secret_box::open_owned` 原地解密、导出加密用
`seal_in_place` 原地加密并直接写「头部 + 密文」，去掉整份密文 / 明文的额外
拷贝。导出、异地备份与恢复共用 `AppState.backup_gate` 并发闸门：同一时间只
允许一个大备份或恢复在跑，避免多份快照 + 压缩 + 加密的临时磁盘与内存叠加。
（完整的分块流式 AEAD 仍未实现，见 §7。）

English: the export / off-site backup limit now defaults to **2 GiB** (the old
512 MB default rejected a ~918 MB database with 200 servers). Override it with
`PIERWAVE_BACKUP_MAX_BYTES` (bytes); the historical
`PIERWAVE_MAX_BACKUP_MB` (positive integer, megabytes) still works and the
bytes variable wins when both are set. Invalid values fall through with a
warning. `GET /api/v1/backup/info` returns `too_large: bool` plus the effective
`max_bytes` / `max_mb`, so the UI can warn before the administrator clicks
export instead of hard-coding 512 MB.

Restore uses the same limit: the upload stream, the decompressed database and
the startup re-check of `.restore-pending` all read
`AppState.max_backup_bytes`. Oversized restores return
`backup.restore_too_large` with `max_bytes` / `max_mb` matching
`/backup/info`. The 512 MiB constant in the domain layer is only a fallback for
legacy callers that pass no limit, so a 2 GiB upload can no longer be rejected
by the startup check.

Disk requirement: export writes `VACUUM INTO` → gzip → (by default)
AES-256-GCM, so at peak it holds the original database, the consistent
snapshot, the gzip artifact and the encrypted artifact. Reserve **at least
2× the database size plus 64 MiB** in free disk space. `VACUUM INTO` needs a
full copy of the database; if space runs out it fails while writing the
snapshot, before touching the original. Export pre-checks free space with
`df -Pk` (skipped on non-Unix or when `df` is unavailable): an expected
shortfall returns 400 `backup.disk_space_insufficient` with
`available_bytes` / `required_bytes` instead of filling the disk first. The
logical size is checked before the snapshot; after `VACUUM INTO` the **actual
snapshot size** is re-checked, and an oversized snapshot is removed with
`backup.export_too_large` rather than compressed / encrypted further.

Runtime footprint: export download streams the file through a `Body` in 64 KiB
chunks instead of reading the whole archive into memory; encrypted restore
decrypts in place via `secret_box::open_owned`, and export encrypts in place via
`seal_in_place` writing header + ciphertext directly, removing whole-archive
copies. Export, off-site backup and restore share `AppState.backup_gate`, so
only one large backup / restore runs at a time and temporary disk / memory do
not stack. (Chunked streaming AEAD is still not implemented; see §7.)

### 4.3 `.pre-restore-*` 回滚副本保留 / Pre-restore retention

每次成功恢复都会把旧库改名为 `<db>.pre-restore-<timestamp>`（含 `-wal` /
`-shm`）。这些文件是**完整的旧业务库**，可能包含证书私钥、用户密码哈希与已
加密设置，只用于短期回滚：

- 主控启动时自动删除修改时间超过 **7 天**的 `.pre-restore-*`（主文件与
  旁路文件一起删）；未过期的副本保留；
- 删除失败只记 `warn`，不影响启动；
- 需要立即释放空间或确认不再回滚时，可以手动删除：

```bash
# 先停止主控，再删除；文件名以实际库名为准
ls -l data/pierwave.db.pre-restore-*
rm -f data/pierwave.db.pre-restore-*
```

Every successful restore renames the old database to
`<db>.pre-restore-<timestamp>` (including `-wal` / `-shm`). These are **full old
business databases** and may contain certificate private keys, password hashes
and encrypted settings, so they are kept only for short-term rollback:

- startup deletes `.pre-restore-*` files older than **7 days** (main file and
  sidecars together); newer copies are kept;
- deletion failures only log a `warn` and never block startup;
- to free space immediately or when rollback is no longer needed, delete them
  manually (stop the master first):

```bash
ls -l data/pierwave.db.pre-restore-*
rm -f data/pierwave.db.pre-restore-*
```

### 4.4 恢复落盘的持久性 / Durability of the restore rename

恢复路径上有两次关键 `rename`：上传文件落位成 `<db>.restore-pending`，以及
启动时把 pending 换成正式库。`rename` 只保证「同一时刻看到一个名字」，**不保证
目录项在崩溃/断电后仍然存在**，所以两次之后都会 `fsync` 父目录
（`fs_security::sync_dir`）：

- 落位后同步失败：删除刚落位的 pending、再尝试同步目录，接口返回
  **500 `backup.restore_sync_failed`**，文案包含目录路径与 IO 原因；不会出现
  「接口报失败、重启却真的恢复了」。
- 换库后同步失败：把候选库改回 pending、旧库搬回原位，返回可读的
  `Rejected` 原因，主控继续用旧库启动；pending 保留供人工处理。
- 成功路径：每次关键 `rename` 之后恰好一次目录 `fsync`（测试用注入计数器断言）。

There are two critical `rename`s on the restore path: the upload becomes
`<db>.restore-pending`, and startup swaps pending into the live database.
`rename` only guarantees which name is visible at a given moment; it does **not**
guarantee the directory entry survives a crash or power loss. Both renames are
therefore followed by a parent-directory `fsync` (`fs_security::sync_dir`):

- landing sync failure: the just-landed pending file is removed and the
  directory is synced again; the endpoint returns **500
  `backup.restore_sync_failed`** with the path and IO reason. The endpoint never
  reports failure while the restore would actually be applied after a restart.
- swap sync failure: the candidate is moved back to pending and the old database
  is restored; startup returns a readable `Rejected` reason and continues with
  the old database. The pending file is kept for manual inspection.
- success path: exactly one directory `fsync` after each critical `rename`
  (tests inject a counter to assert this).

### 4.5 恢复后的设置回退摘要 / Settings rollback summary

恢复旧库会**整体替换** `settings` 与 `servers`。成功响应当中除 `warning` 外还
返回 `settings_diff`，只列**值不同**的键：

```json
{
  "restart_required": true,
  "settings_diff": [
    {"key": "backup_encrypt", "before": false, "after": true},
    {"key": "public_status_enabled", "before": 1, "after": 0},
    {"key": "public_billing_visible", "before": 1, "after": 0},
    {"key": "public_status_servers", "before": "公开 2 台 / 2 public", "after": "公开 1 台 / 1 public"},
    {"key": "telegram_bot_enabled", "before": false, "after": true},
    {"key": "backup_webdav_enabled", "before": false, "after": true},
    {"key": "telegram_bot_token", "before": null, "after": null, "secret": true}
  ],
  "servers_needing_token_refresh": {"count": 1, "names": ["hk-1"]},
  "servers_removed_by_restore": {
    "count": 1,
    "items": [{"id": "srv-id", "name": "created-after-backup", "reason": "not_in_backup"}]
  }
}
```

- `before` = 当前生效值，`after` = 恢复后将生效的值；没有差异时
  `settings_diff` 是空数组。
- 秘密键（`telegram_bot_token` / `backup_webdav_password` / `webhook_url`）只出
  键名，`before` / `after` 恒为 `null`，并带 `secret: true`；响应里不会出现明文
  或密文。
- 公开状态页白名单不是 `settings` 表中的键：只比较数量，用「公开 N 台 / N
  public」展示，不返回服务器 id 列表。
- 概览缓存 TTL 来自进程环境变量 `PIERWAVE_OVERVIEW_CACHE_SECS`，不在数据库里，
  恢复不会改变它，因此不进入 `settings_diff`。
- `servers_removed_by_restore` 列出**当前库有、备份里没有**的服务器：恢复后会
  消失，对应 Agent 下次注册会因 token 不存在被拒并停掉 Xray。`items[]` 带 `id`
  / `name` / 稳定原因码 `reason`（目前只有 `not_in_backup`），前端 `RestorePreviewNotice`
  以 destructive 折叠区块展示（中英双语）；旧后端缺该字段按 0 台处理。

A restore **replaces all of `settings` and `servers`**. Besides `warning`, a
successful response returns `settings_diff`, listing only keys whose values
differ:

- `before` is the currently effective value, `after` is the value that takes
  effect after the restore; with no differences `settings_diff` is an empty
  array.
- Secret keys (`telegram_bot_token` / `backup_webdav_password` / `webhook_url`)
  expose only the key name with `before` / `after` set to `null` and
  `secret: true`; neither plaintext nor ciphertext appears in the response.
- The public-status whitelist is not a `settings` row: only the count is
  compared and rendered as "公开 N 台 / N public". Server ids are never returned.
- The overview cache TTL comes from the process environment variable
  `PIERWAVE_OVERVIEW_CACHE_SECS`, not the database, so a restore does not change
  it and it is not part of `settings_diff`.
- `servers_removed_by_restore` lists servers present in the current database but
  absent from the backup: they disappear after restore and their Agents will fail
  registration with an invalid token and stop Xray. `items[]` carries `id` /
  `name` / the stable `reason` code (`not_in_backup` today); the frontend
  `RestorePreviewNotice` shows it in a destructive collapsible section with
  bilingual copy. Old backends without the field are treated as zero servers.

### 4.6 恢复后的配置版本 / Config versions after restore

`servers` 表没有 `applied_version` 列：Agent 已应用的版本就是最近一次成功下发
的 `config_version`（主控先推送、再 bump）。恢复旧库后该值可能**变小**，而
Agent 只接受更大的版本，长连接不会重新 apply。

因此恢复应用时（打开连接池之前）会把**所有**服务器的 `config_version` 统一
提升到：

```text
max(恢复前主库的最大版本, 备份库的最大版本) + 1
```

取两者最大值而不是只看备份库：现场 Agent 可能已经应用过恢复前主库的更高版本，
只用「备份库最大值 + 1」仍可能不大于它。统一提升后：

- 每台恢复后的服务器版本都严格大于恢复前的任何版本；
- Agent 重启后重连，握手 Ack 与紧接着补发的 `DesiredState` 都带新版本，
  会重新收敛一次（日志 `config_version` 与审计 `backup.restore.apply` 的
  `config_version` / `servers_bumped` 可核对）。
- 若旧库损坏 / 0 字节 / 打不开，无法得知现场 Agent 已应用到哪一版：此时下限
  额外取当前 Unix 秒，即 `max(备份库最大版本, 当前 Unix 秒) + 1`，并在日志与
  审计 `warnings` 里记录旧库不可读告警；旧库仍被移为 `.pre-restore-*` 保留。

The `servers` table has no `applied_version` column: the version an Agent has
applied is the `config_version` of the last successful push (the master pushes,
then bumps). Restoring an older database can lower that value, and Agents only
accept **larger** versions, so a long-lived connection would not re-apply.

When the restore is applied (before the pool opens) every server's
`config_version` is therefore set to:

```text
max(max version in the pre-restore database, max version in the backup) + 1
```

Taking the max of both — not just the backup — matters because the live Agent may
already have applied a higher version from the pre-restore database. After the
bump every restored server's version is strictly greater than any pre-restore
version, and a reconnecting Agent receives it in the handshake Ack and the
immediately resent `DesiredState`, so it converges again. The audit entry
`backup.restore.apply` records `config_version` / `servers_bumped`.

If the old database is corrupt, zero-byte or otherwise unreadable, its current
versions are unknown: the floor also includes the current Unix seconds, i.e.
`max(max version in the backup, current Unix seconds) + 1`, and a warning is
logged and included in the audit's `warnings` field. The old file is still
kept as `.pre-restore-*` for diagnosis.

### 4.7 恢复后的 Agent token / Agent tokens after restore

`servers.token_hash` 也会跟着备份回退。恢复预览会把「当前库里的 `token_hash`」
视为现场 Agent 正在使用的 token（重置 token 会主动断开旧连接），与候选库逐台
比较；不一致的服务器列在响应的：

```json
"servers_needing_token_refresh": {"count": 1, "names": ["hk-1"]}
```

只包含**数量与名称**，不包含 `token_hash`、token 明文或服务器 id。处理方式二选一：

1. 用旧 token 重新安装/重配该服务器的 Agent（备份里保存的是旧 token 的哈希）；
2. 在主控里重置该服务器的 token，然后用新 token 重新安装。

即使服务器当前离线也会被列出：它的 Agent 下次启动时同样会因 token 不匹配而
无法注册。

`servers.token_hash` rolls back with the backup as well. The restore preview
treats the current database's `token_hash` as the token the on-site Agent is
using (resetting a token actively disconnects the old connection) and compares it
with the candidate database per server. Mismatches are reported as:

```json
"servers_needing_token_refresh": {"count": 1, "names": ["hk-1"]}
```

Only the **count and names** are included — never the `token_hash`, the token
plaintext, or server ids. Remedy either by:

1. re-installing/reconfiguring that server's Agent with the old token (the backup
   holds the old token's hash), or
2. resetting the server's token in the master and re-installing with the new one.

Offline servers are listed too: their Agent will fail to register for the same
reason on its next start.

## 5. 迁移 / Migrations
`crates/domain/migrations/0058_secret_settings.sql`：

- 写入 `backup_encrypt` 的默认值 `1`（`WHERE NOT EXISTS`，重跑不覆盖用户选择）；
- 作为版本锚点：SQL 不能做 AEAD，真正的明文→密文改写由
  `secret_box::encrypt_existing_settings` 在迁移之后执行（只处理非空且无前缀的值）。
- 顺序：`Db::migrate` **先**扫描 `enc:v1:` 是否有当前密钥解不开的行；只要发现
  一个，就跳过本轮明文加密并记 error 日志。否则混合状态（旧密钥密文 + 历史明文）
  会把明文用错误的当前密钥锁死，之后即使恢复原 `secret.key` 也读不回来。

`crates/domain/migrations/0058_secret_settings.sql`:

- inserts the `backup_encrypt` default `1` (`WHERE NOT EXISTS`, so re-running
  never overwrites the operator's choice);
- is the version anchor: SQL cannot do AEAD, so the actual plaintext→ciphertext
  rewrite runs in `secret_box::encrypt_existing_settings` right after
  migrations (only non-empty, unprefixed values).
- Ordering: `Db::migrate` **first** scans for `enc:v1:` rows that the current key
  cannot decrypt. If any is found it skips plaintext encryption for this run and
  logs an error. Otherwise a mixed state (ciphertext from an old key plus legacy
  plaintext) would lock the plaintext in with the wrong current key, and even
  restoring the original `secret.key` would not bring it back.

## 6. 兼容性 / Compatibility

| 场景 / Scenario | 行为 / Behavior |
|---|---|
| 旧 `.db.gz` 明文备份 / legacy plaintext backup | 继续可恢复 / restores normally |
| 裸 `.db` 上传 / raw `.db` upload | 继续可恢复 / restores normally |
| WAL 模式裸 `.db`（无 `-wal`/`-shm`，如 `.backup` 产物） / WAL-mode raw `.db` without sidecars | 校验、秘密扫描、预览与恢复均可用；不改原文件 / validates, scans, previews and restores; originals untouched |
| 已存在 pending 再次恢复 / restore when pending exists | 默认 409 `backup.restore_pending_exists`；`?overwrite=true` 才覆盖 / 409 by default; only `?overwrite=true` replaces it |
| 旧 pending 无 `.meta` sidecar / legacy pending without sidecar | 兼容启动应用，跳过摘要核对 / still applies; digest check is skipped |
| 旧明文设置值 / legacy plaintext settings | 可直接读取；下次迁移加密 / readable; encrypted by migration |
| 未设环境变量 / no env var | 自动生成 `data/secret.key`（0600）/ generated automatically |
| 换机恢复加密备份 / restore on another host | 必须同时带上原 `secret.key` 或用同样的 `PIERWAVE_SECRET_KEY`；否则 400 `backup.key_mismatch` / must carry the same key, otherwise 400 `backup.key_mismatch` |
| 多实例部署 / multiple instances | 所有实例必须共享同一把密钥 / all instances must share one key |

## 7. 未做 / Not implemented

- **主密钥轮换 / key rotation**：没有 `re-encrypt` 命令；换密钥会导致旧密文
  解不开。需要轮换时应同时保留旧密钥并一次性重写备份与 `settings`。
- 旧备份的重新加密 / re-encrypting existing backups。
- 分块流式 AEAD：加密信封仍是整文件单一 AEAD，恢复加密备份时会把 gzip 产物
  整读进内存（仍受配置的备份上限约束）；已去掉多余拷贝，但完整分块流式
  AEAD 尚未实现。

- **Key rotation**: there is no `re-encrypt` command; changing the key makes old
  ciphertext unreadable. Rotation would need the old key kept alongside and a
  one-shot rewrite of backups and `settings`.
- Re-encrypting existing backups.
- Chunked streaming AEAD: the envelope is still a single AEAD over the whole
  file, so restoring an encrypted backup reads the gzip artifact into memory
  (still bounded by the configured backup limit). Extra copies were removed,
  but full chunked streaming AEAD is not implemented yet.

> `scripts/verify-backup.sh` 已覆盖加密与明文两条导出/恢复路径（见
> `docs/QUALITY.md`）；`scripts/verify-upgrade.sh` 覆盖「旧版明文 `.db.gz`
> 在新版本恢复」。 / `scripts/verify-backup.sh` now covers both the encrypted
> and plaintext export/restore paths (see `docs/QUALITY.md`), and
> `scripts/verify-upgrade.sh` covers restoring a pre-encryption `.db.gz` backup
> on the upgraded version.

## 恢复与超时的界面契约 / Restore and timeout UI contract

- 加密备份绑定本机 `data/secret.key`：设置页「当前数据库大小」卡与下载按钮旁
  **常驻**中英双语提示——加密备份只能用同一份 `secret.key` 恢复，主机丢失时
  必须同时备份 `secret.key`（只有备份文件无法解密）。Encrypted backups are bound
  to this host's `data/secret.key`: the settings page shows a persistent bilingual
  notice that the same `secret.key` is required to restore, and that the key must
  be backed up too when the host is lost.
- 恢复确认框逐条列出：用户的密码、API Token、登录会话全部回到备份时的状态
  （备份后改过的密码会变回旧密码，新 Token 可能失效 / 恢复，新会话被注销）。
  The restore confirmation lists the consequences for passwords, API tokens and
  login sessions, not only settings diffs.
- 「立即备份」`POST /api/v1/backup/remote/run` 是同步接口：后端单次 WebDAV 上传
  300s、最多 3 次并带 2s/4s 退避（约 906s ≈ 15 分钟），前端改用
  `BACKUP_REMOTE_RUN_TIMEOUT_MS = 16 * 60_000` 的专用超时，不再套普通写请求的
  45s。Immediate backup uses a dedicated 16-minute frontend timeout covering the
  synchronous backend limit (300s × 3 attempts + backoff).
- 会话有效期调短：`sessions.authenticate_with_ttl` 在每次鉴权时额外要求
  `created_at + 当前 session_ttl_secs > now`，已签发会话在下一次请求就按新 TTL
  失效；调长 TTL 不会延长旧会话的 `expires_at`。见 `docs/SESSIONS.md`。
