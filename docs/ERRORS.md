# 错误码（后端 → 前端词典）

后端 `AppError` 在响应里返回 `{ error, code, params }`；前端按 `code` 查 `errors.*` 词典，
查不到就回落到 `error` 原文（保证未翻译的错误不会显示成键名）。

新增错误时必须同时更新本表与 `web/src/i18n/{zh-CN,en}.ts` 的 `errors.*`。

前端模板里的每个 `{name}` 占位符都必须由后端 `params` 同名提供，否则该语言
只能回落到 `error` 原文。本轮统一扫描后只改后端补齐 params（`server` 与
`servers`、`template_name`、`target`、`supported`、`name` 等），未改任何 web
模板。历史成员规则的违规目标在启动时被停用，详见 `docs/USER-FORWARDS.md`。

Every `{name}` placeholder in a frontend template must be supplied by a
same-named backend `params` entry; otherwise that locale falls back to the raw
`error`. A scan during this round fixed only the backend params (e.g. `server`
alongside `servers`, `template_name`, `target`, `supported`, `name`); no web
template was changed. Legacy member rules with forbidden targets are disabled at
startup, see `docs/USER-FORWARDS.md`.

备份类两个错误码分工固定：**数据库超过大小上限统一用 `backup.export_too_large`
（400，带 `db_bytes` / `max_bytes`）**，导出 `GET /backup` 与异地备份
`POST /backup/remote/run` 共用；**`backup.remote_upload_failed`（502）只表示
真正的传输、认证或磁盘错误**，不能用来表示超限。导出前可用磁盘预检不足
返回 400 `backup.disk_space_insufficient`（带 `available_bytes` /
`required_bytes`）；快照后复查实际大小超限仍返回 `backup.export_too_large`。

Backup errors have a fixed split: **an oversized database always uses
`backup.export_too_large` (400, with `db_bytes` / `max_bytes`)**, for both
`GET /backup` and `POST /backup/remote/run`; **`backup.remote_upload_failed`
(502) means a real transport, authentication or disk failure only** and must not
be used for the size limit. The pre-export free-space check returns 400
`backup.disk_space_insufficient` (`available_bytes` / `required_bytes`); the
post-snapshot actual-size re-check still returns `backup.export_too_large`.

恢复上传默认不覆盖已有 pending：`POST /api/v1/backup/restore` 在
`<db>.restore-pending` 已存在时必须带 `?overwrite=true`，否则返回 409
`backup.restore_pending_exists`（已有 pending 不被改动）。恢复响应与
`GET /api/v1/backup/info` 的 `pending` 携带 `sha256` / `archive_sha256`
（旧 pending 无 sidecar 时为 `null`）；`force` 与 `overwrite` 是两个独立参数。

Restore uploads do not overwrite an existing pending file by default:
`POST /api/v1/backup/restore` requires `?overwrite=true` when
`<db>.restore-pending` already exists, otherwise it returns 409
`backup.restore_pending_exists` and leaves the existing pending file untouched.
The restore response and `pending` in `GET /api/v1/backup/info` carry `sha256`
/ `archive_sha256` (`null` for legacy pending without a sidecar); `force` and
`overwrite` are independent flags.

`forward.target_host_forbidden` / `forward.target_host_unresolvable` 只用于
**成员自助**的转发 / 链写入（管理员管理端接口不经过该校验）。直填 IP 时拒绝
loopback（127/8、::1、::ffff:127/8）、unspecified（0.0.0.0、::）、link-local
（169.254/16、含云元数据 169.254.169.254）与 multicast；RFC1918 / ULA 字面量
仍是既有内网转发用法，保持放行。主机名必须**当前**解析成功（3 秒超时）：
解析失败 / 超时返回 400 `forward.target_host_unresolvable`，不再「未知即放行」；
解析结果任一地址命中禁止范围或私有 / 共享网段（RFC1918、fc00::/7、100.64/10）
返回 400 `forward.target_host_forbidden`。`params.host` 是用户提交的原始目标
地址（已 trim），不泄露解析结果。期望态下发前会按 5 分钟缓存复查成员规则
目标，命中 loopback / link-local / 元数据 / multicast / 私网，或解析失败时
临时剔除（fail-closed；规则保留在库里，解析恢复后下一次 apply 自动回归）。
剩余 TOCTOU 窗口见 `docs/USER-FORWARDS.md`。

`forward.target_host_forbidden` / `forward.target_host_unresolvable` apply only
to **member self-service** forward / chain writes; administrator endpoints bypass
them. Literal IPs are rejected for loopback (127/8, ::1, ::ffff:127/8),
unspecified (0.0.0.0, ::), link-local (169.254/16, including cloud metadata
169.254.169.254) and multicast; RFC1918 / ULA literals remain allowed as the
existing intra-network forwarding use case. A hostname must resolve **now**
(3-second timeout): failures/timeouts are rejected with 400
`forward.target_host_unresolvable` instead of being let through. Any resolved
address inside the forbidden ranges or a private/shared range (RFC1918,
fc00::/7, 100.64/10) is rejected with 400 `forward.target_host_forbidden`.
`params.host` is the trimmed user-supplied host, never a resolved address.
Before dispatching desired state, member targets are re-checked through a
5-minute cache; loopback / link-local / metadata / multicast / private hits or
a resolution failure skip the rule for this render (fail closed) while the
database row stays; it comes back automatically once resolution is safe again.
See `docs/USER-FORWARDS.md` for the remaining TOCTOU window.

`auth.csrf_rejected`（403）只用于**携带会话 Cookie**的写请求：`Origin` 与请求
Host（含 `X-Forwarded-Host` / `X-Forwarded-Proto`）不同源，或没有 `Origin`
但 `Sec-Fetch-Site: cross-site`。**只有不带会话 Cookie 的纯 Bearer** 才跳过
校验；带 Cookie 时同时附带任意 / 无效的 `Authorization` 也不能绕过。GET/HEAD
以及无 Origin / Sec-Fetch-Site 的 CLI 请求不会触发它。`auth.csrf_rejected`
(403) applies only to mutating requests **carrying the session Cookie**: a
mismatched `Origin` versus the request Host (including `X-Forwarded-Host` /
`X-Forwarded-Proto`), or no `Origin` together with `Sec-Fetch-Site: cross-site`.
Only a pure Bearer request without the Cookie skips the check; a Cookie plus any
arbitrary / invalid `Authorization` is still rejected. Safe methods and
header-less CLI requests are never rejected by it.

`user.password_too_short` 同时用于用户密码与 **初始管理员密码**
（`PIERWAVE_ADMIN_PASSWORD`）：最小 8 个字符，太短时启动失败且不会创建
admin。`user.password_too_short` also covers the **bootstrap admin password**
(`PIERWAVE_ADMIN_PASSWORD`): the minimum is 8 characters, and a shorter value
makes startup fail before the admin is created.

| code | 中文兜底 | params |
|---|---|---|
| `auth.unauthorized` | 未登录 | — |
| `auth.invalid_credentials` | 用户名或密码错误 | — |
| `auth.wrong_password` | 旧密码错误 | — |
| `auth.forbidden` | 权限不足 | — |
| `auth.account_disabled` | 账号已被禁用 | — |
| `auth.csrf_rejected` | 跨站请求被拒绝：请求来源校验未通过，请从本站页面重新操作 | — |
| `auth.username_too_long` | 用户名最多 {max_bytes} 字节 | max_bytes |
| `auth.password_too_long` | 密码最多 {max_bytes} 字节 | max_bytes |
| `auth.too_many_attempts` | 尝试过于频繁，请 {minutes} 分钟后再试 | minutes |
| `common.resource_not_found` | 资源不存在 | — |
| `api.not_found` | 接口不存在 / API endpoint not found（未注册的 `/api/...`，返回 404 JSON，不落 SPA） | — |
| `common.enum_invalid` | 不支持的{field}：{value} | field, value |
| `query.limit_invalid` | limit 必须是整数 | max（部分接口同时给 min） |
| `query.limit_out_of_range` | limit 必须在 1-{max} 之间 | min, max |
| `query.offset_invalid` | offset 必须是非负整数 / offset must be a non-negative integer | min |
| `query.offset_out_of_range` | offset 必须大于等于 0 / offset must be greater than or equal to 0 | min |
| `query.cursor_invalid` | before 游标无效 | — |
| `event.cleanup_days_invalid` | 清理天数必须在 {min}-{max} 天之间，或选择全部 | max, min |
| `request.no_update_fields` | 至少需要提供一个可更新字段 | — |
| `request.invalid_json` | 请求体不是合法的 JSON，或某个字段类型不匹配（例如整数 / 数字字段不能传空串；清空请发 null） / Request body is not valid JSON, or a field has the wrong type | detail |
| `request.invalid_query` | 查询参数不合法：某个参数的类型或取值不对 / Invalid query parameters: a parameter has the wrong type or value | detail |
| `request.busy` | 数据库繁忙，请稍后重试（并发写入未能在等待时间内完成） | — |
| `settings.backup_webdav_url_invalid` | WebDAV 地址不合法 | — |
| `settings.backup_webdav_username_invalid` | WebDAV 用户名不合法 | — |
| `settings.backup_webdav_password_invalid` | WebDAV 密码不合法 | — |
| `settings.backup_webdav_url_required` | 启用异地备份前必须填写 WebDAV 地址 | — |
| `settings.backup_webdav_password_required` | 启用异地备份前必须填写 WebDAV 密码 | — |
| `settings.secret_decrypt_failed` | 已保存的秘密设置无法用当前主密钥解密（PATCH 设置、后台任务、手动异地备份；GET 改为 200 + `secret_errors.keys`） | keys |
| `settings.secret_overwrite` | 启用依赖秘密的功能前必须重填无法解密的秘密（如 WebDAV 密码） | keys |
| `user.not_found` | 用户不存在 | — |
| `user.username_length_invalid` | 用户名长度必须在 {min}-{max} 个字符之间 | max, min |
| `user.password_too_short` | 密码至少 {min} 位 | min |
| `user.username_taken` | 用户名已存在 | — |
| `user.cannot_demote_self` | 不能把自己降级为普通用户 | — |
| `user.cannot_disable_self` | 不能禁用自己的账号 | — |
| `user.cannot_delete_self` | 不能删除自己 | — |
| `user_package.not_found` | 套餐实例不存在 | — |
| `server.not_found` | 服务器不存在 | — |
| `server.in_use_by_chain` | 服务器「{server_name}」仍被链「{chains}」引用，请先修改或删除这些链 | chains, server_name |
| `server.in_use_by_chain_template` | 服务器「{server_name}」仍被链模板「{templates}」引用，请先修改或删除这些模板 | templates, server_name |
| `server.in_use_by_chain_snapshot` | 服务器「{server_name}」仍被已停用链的拓扑快照引用（链「{chains}」），请先启用或删除这些链 | chains, server_name |
| `server.name_address_required` | 名称和地址不能为空 | — |
| `server.name_required` | 服务器名称不能为空 | — |
| `server.address_required` | 服务器地址不能为空 | — |
| `server.name_too_long` | 服务器名称最多 {max} 个字符 | max |
| `server.group_name_too_long` | 分组名称最多 {max} 个字符 | max |
| `server.group_name_invalid` | 分组名称包含非法字符 | value |
| `server.xray_mode_unsupported` | 目前只支持外置 Xray（external） | — |
| `server.port_range_invalid` | 端口范围不合法：起止必须同时填写、在 1-65535 之间，且起始不大于结束 | — |
| `server.port_allow_invalid` | 额外允许的端口必须是 1-65535 的整数 | — |
| `server.nic_name_not_found` | 网卡「{nic}」不在服务器最近上报的网卡列表中 | nic, interfaces |
| `server.nic_address_unavailable` | 无法按网卡下发该服务器（未上报 / 网卡不存在 / 没有可用地址） | — |
| `agent.upgrade.version_unavailable` | 无法获取最新版本，请显式指定 version | — |
| `agent.upgrade.version_invalid` | 版本号格式不合法：{version} | version |
| `agent.upgrade.disabled` | 该服务器未开启 Agent 自升级，请先开启 | — |
| `agent.upgrade.arch_unsupported` | 不支持的 CPU 架构：{arch} | arch |
| `agent.upgrade.current_unknown` | 服务器尚未上报 Agent 版本，无法判断升级方向 | — |
| `agent.upgrade.not_newer` | 目标版本 {target} 必须比当前版本 {current} 新 | current, target |
| `agent.upgrade.in_progress` | 该服务器已有进行中的升级（{current} → {target}） | current, target |
| `upgrade_batch.not_found` | 批次不存在 | — |
| `upgrade_batch.too_many_servers` | 一个批次最多 {max} 台服务器（当前 {count} 台） | count, max |
| `upgrade_batch.empty_server_id` | server_ids 里不能有空值 | — |
| `upgrade_batch.no_servers` | server_ids 不能为空 | — |
| `upgrade_batch.servers_not_found` | 以下服务器不存在：{server_ids} | server_ids |
| `upgrade_batch.servers_disabled` | 以下服务器未开启 Agent 自升级：{servers} | servers |
| `upgrade_batch.server_busy` | 以下服务器已在进行中的批次里：{servers} | servers |
| `upgrade_batch.not_running` | 批次已结束（{status}），无法取消 | status |
| `upgrade_batch.https_required` | 批量升级的 Agent 下载地址必须是 https://（当前 {base}）；请配置 agent_base_url 为 https:// 或通过 HTTPS 访问主控后重试 / Batch upgrades require an https:// agent download URL (got {base}); set agent_base_url to an https:// URL in Settings, or access the controller over HTTPS and retry | base |

批量创建时按与单台升级相同的策略解析 Agent base，并把请求头（`X-Forwarded-Proto: https`）
推导出的 HTTPS 地址固化到 `agent_base_url` 供后台 runner 复用；没有可信 HTTPS base 时
创建阶段直接返回 400 `upgrade_batch.https_required`，不会创建注定失败的批次。

关闭服务器的 `allow_agent_upgrade` 会在同一事务里清空 `agent_target_version` 并把
pending 升级标为 `cancelled`（`cancelled` 也计入升级终态，批量 running item 会同步为
cancelled）。显式取消接口：`POST /api/v1/servers/{id}/upgrade/cancel`（管理员）——
无 pending 时幂等返回 `{ "cancelled": false }`；有 pending 时清目标并标 cancelled，
返回 `{ "cancelled": true }`，并写 `agent.upgrade.cancel` 审计。
| `node.not_found` | 节点不存在 | — |
| `node.name_required` | 节点名称不能为空 | — |
| `node.name_too_long` | 节点名称最多 {max} 个字符 | max |
| `node.port_invalid` | 端口必须在 {min}-{max} 之间 | max, min |
| `node.port_not_allowed` | 端口 {port} 不在服务器「{server}」允许的范围内 | port, server |
| `node.public_port_invalid` | 对外端口必须在 {min}-{max} 之间 | max, min |
| `node.public_port_conflict` | 对外端口 {public_port} 已被服务器「{server_name}」上的节点「{node_name}」占用 | address, node_id, node_name, node_tag, public_port, server_id, server_name |
| `node.tag_too_long` | tag 不能超过 {max} 个字符 | max |
| `node.tag_invalid` | 节点 tag 不能包含 @：流量统计用 @ 分隔用户与节点 / Node tags cannot contain @: the traffic stats email uses @ to separate the user from the node | tag |
| `node.tag_conflict` | 该服务器下已存在相同的 tag | — |
| `node.config_invalid` | config 必须是 JSON 对象 | — |
| `node.combo_unsupported` | 不支持的节点组合：{protocol} + {transport} + {security} / Unsupported node combination: {protocol} + {transport} + {security} | protocol, security, transport |
| `node.ss_method_invalid` | 不支持的 Shadowsocks 加密方法：{method} | allowed, method |
| `node.ss_key_invalid` | Shadowsocks 密钥不合法：{method} | actual_bytes, expected_bytes, method, min_chars |
| `node.ss_network_invalid` | 不支持的 Shadowsocks 网络类型：{network} | allowed, network |
| `node.cert_required` | TLS 节点必须绑定证书 | — |
| `node.cert_tls_only` | 只有 TLS 节点才能绑定证书 | — |
| `node.cert_not_found` | 绑定的证书不存在 | — |
| `node.cert_id_invalid` | 证书 id 不合法 | — |
| `node.reality_private_key_required` | REALITY 节点必须填写 privateKey / REALITY nodes require a non-empty privateKey | — |
| `node.reality_private_key_invalid` | REALITY 私钥无法解析，必须是 32 字节的 base64 密钥 / REALITY privateKey is invalid: it must decode to 32 bytes of base64 | — |
| `forward.not_found` | 转发规则不存在 | — |
| `forward.name_required` | 转发名称不能为空 | — |
| `forward.name_too_long` | 转发名称最多 {max} 个字符 | max |
| `forward.listen_port_invalid` | 监听端口必须在 {min}-{max} 之间 | max, min |
| `forward.target_port_invalid` | 目标端口必须在 {min}-{max} 之间 | max, min |
| `forward.target_host_required` | 目标地址不能为空 | — |
| `forward.target_host_too_long` | 目标地址最多 {max} 个字符 | max |
| `forward.target_host_forbidden` | 目标地址 {host} 指向本机 / 内网 / 链路本地 / 元数据 / 组播地址，成员自助转发与链不允许 / target address {host} points to a loopback, private, link-local, metadata or multicast address; member-created forwards and chains must use a remote target | host |
| `forward.target_host_unresolvable` | 目标地址 {host} 解析失败或超时，无法确认它不指向内网；请检查域名或稍后重试 / target address {host} could not be resolved (DNS failure or timeout); member-created forwards and chains must resolve to a remote target | host |
| `forward.port_reserved` | 端口 {port} 是保留端口（API 10085 / SSH 22），不能用于转发 | port |
| `forward.port_not_allowed` | 端口 {port} 不在服务器「{server}」允许的范围内 | port, server |
| `forward.port_conflict_node` | 监听端口 {port} 与节点「{node}」的端口冲突 | node, port |
| `forward.port_conflict_forward` | 监听端口 {port} 已被转发规则「{name}」占用 | name, port |
| `certificate.not_found` | 证书不存在 | — |
| `certificate.name_required` | 证书名称不能为空 | — |
| `certificate.name_too_long` | 证书名称最多 {max} 个字符 | max |
| `certificate.invalid` | 证书或私钥无法解析，或两者不匹配（旧版通用码，保留给旧前端兜底） | — |
| `certificate.bad_cert_pem` | 证书 PEM 无法解析，请上传有效的 X.509 证书 | — |
| `certificate.bad_key_pem` | 私钥 PEM 无法解析，请上传 PEM 格式的私钥 | — |
| `certificate.key_encrypted` | 不支持加密的私钥，请上传未加密的私钥 | — |
| `certificate.key_mismatch` | 证书与私钥不匹配 | — |
| `certificate.in_use` | 该证书被 {nodes} 个节点、{chains} 条链引用，无法删除 | references, nodes, chains |
| `package.not_found` | 套餐不存在 | — |
| `package.name_required` | 套餐名称不能为空 | — |
| `package.quota_negative` | 额度不能为负数 / Quota cannot be negative | — |
| `package.quota_zero_invalid` | 额度请留空表示不限，或填写大于 0 的数值 / Leave quota empty for unlimited, or enter a value greater than 0 | min |
| `package.period_days_invalid` | 周期天数必须在 {min}-{max} 之间 | max, min |
| `package.reset_day_invalid` | 重置日必须在 {min}-{max} 之间 | max, min |
| `package.node_ratio_invalid` | 节点倍率必须大于 0 且不超过 {max} | max |
| `package.node_scope_invalid` | 节点 id 不能为空 | — |
| `package.node_not_found` | 节点不存在：{node_ids} | node_ids |
| `package.in_use` | 该套餐还有 {references} 个有效实例在用，无法删除（过期、停用或用尽的实例不算） | references |
| `package.open_orders` | 该套餐还有 {count} 个未完成订单（待支付或已支付未开通），请先取消或开通后再删除 | count |
| `package.open_redeem_codes` | 该套餐还有 {count} 个未使用的兑换码，请先作废后再删除模板 | count |
| `package_instance.batch_renew_days_invalid` | 续期天数必须在 {min}-{max} 天之间 | max, min |
| `redeem_code.used` | 该兑换码已被使用，不能作废 | — |
| `redeem_code.not_found` | 兑换码不存在 | — |
| `rule_template.not_found` | 规则模板不存在 | — |
| `rule_template.reference_not_found` | 引用的规则模板不存在 | — |
| `rule_template.name_required` | 规则模板名称不能为空 | — |
| `rule_template.name_taken` | 规则模板名称已存在 | — |
| `rule_template.rules_empty` | 规则不能为空，至少需要一条以 MATCH 开头的兜底规则 | — |
| `rule_template.rule_empty` | 第 {index} 条规则不能为空 | index |
| `rule_template.rule_too_long` | 第 {index} 条规则超过 {max} 个字符 | index, max |
| `rule_template.last_rule_must_be_match` | 最后一条规则必须以大写 MATCH 开头 | — |
| `rule_template.default_undeletable` | 默认规则模板不能删除，请先把其它模板设为默认 | — |
| `rule_template.default_required` | 至少需要保留一个默认规则模板 | — |
| `subscribe.not_found` | 订阅不存在 | — |
| `subscribe.format_unsupported` | 不支持的订阅格式：{target} | target |
| `subscribe.rate_limited` | 订阅请求过于频繁，请稍后再试 | Too many subscription requests, please retry later | retry_after_secs（同时写 `Retry-After` 头 / also sent as `Retry-After`） |
| `subscription.reset_too_frequent` | 订阅链接每 60 秒只能重置一次，请 {retry_after_secs} 秒后再试 | Subscription links can be reset once every 60 seconds; retry in {retry_after_secs} seconds | retry_after_secs（同时写 `Retry-After` 头 / also sent as `Retry-After`） |
| `outbound.not_found` | 出站不存在 | — |
| `outbound.tag_conflict` | 该服务器下已存在相同的出站 tag | — |
| `outbound.in_use` | 该出站被 {references} 条路由规则引用，无法修改 | references |
| `outbound.tag_invalid` | 出站 tag 不合法：{tag} | tag |
| `outbound.tag_reserved` | tag「{tag}」是保留字，请换一个 | tag |
| `outbound.protocol_invalid` | 不支持的出站协议：{protocol} | protocol |
| `outbound.config_invalid` | config 必须是 JSON 对象 | — |
| `routing_rule.not_found` | 路由规则不存在 | — |
| `routing_rule.outbound_tag_required` | outbound_tag 不能为空 | — |
| `routing_rule.outbound_not_found` | 出站 tag「{tag}」不存在 | tag |
| `routing_rule.inbound_not_found` | 入站节点 tag「{tag}」不存在 | tag |
| `routing_rule.match_required` | 路由规则至少要填写入站、域名、IP 中的一项 | — |
| `routing_rule.reorder_empty` | items 不能为空 | — |
| `routing_rule.reorder_duplicate_id` | 重复的路由规则 id：{id} | id |
| `routing_rule.reorder_invalid_id` | 路由规则 id 不能为空 | — |
| `routing_rule.reorder_invalid_sort_order` | sort_order 必须是非负整数 | id |
| `backup.restore_no_pending` | 没有待恢复的备份 | — |
| `backup.restore_pending_exists` | 已有一个待恢复的备份尚未应用；如确认覆盖请加 `?overwrite=true`（409，已有 pending 不被改动） | — |
| `backup.in_memory_unsupported` | 当前数据库是内存库，不支持备份与恢复 | — |
| `backup.key_mismatch` | 备份来自另一把主密钥，请提供原 secret.key 或设置相同的 PIERWAVE_SECRET_KEY（或 `?force=true` 显式覆盖） | keys |
| `backup.restore_bad_header` | 备份文件不是有效的 SQLite 数据库 | — |
| `backup.restore_corrupt` | 备份数据库完整性校验未通过（文件可能被截断或损坏） | detail |
| `backup.restore_missing_tables` | 备份缺少必需的表（settings / servers / users / _sqlx_migrations） | — |
| `backup.restore_migration_too_new` | 备份的迁移版本 {version} 高于当前程序支持的 {supported} | supported, version |
| `backup.restore_too_large` | 备份文件超过上限（与导出 / `/backup/info` 共用 `max_bytes`） | max_bytes, max_mb |
| `backup.export_too_large` | 当前数据库超过导出/异地备份上限（400）；请清理数据或调大 PIERWAVE_MAX_BACKUP_MB | db_bytes, max_bytes, max_mb |
| `backup.disk_space_insufficient` | 备份目录可用磁盘空间不足（400）；导出前用 `df -Pk` 预检，需约 2 倍库大小 + 64 MiB | available_bytes, required_bytes |
| `backup.restore_invalid` | 备份文件校验失败 | — |
| `backup.restore_bad_gzip` | gzip 解压失败 | — |
| `backup.restore_read_failed` | 读取上传内容失败 | — |
| `backup.restore_sync_failed` | 恢复文件落位后同步父目录失败（500）；本次恢复未生效 | path |
| `backup.remote_busy` | 已有备份正在上传，请稍后重试 | — |
| `backup.remote_not_configured` | 尚未配置 WebDAV 地址或密码 | — |
| `backup.remote_upload_failed` | 异地备份传输/认证/磁盘写入失败（502）：{detail} | detail |
| `release.key_length_invalid` | 密钥长度必须是 32 字节 | actual, expected |
| `release.public_key_invalid` | 公钥格式不合法 | — |
| `release.signature_length_invalid` | 签名长度不合法 | actual, expected |
| `release.signature_invalid` | 清单签名校验失败：产物可能被篡改，或公钥不匹配 | — |
| `release.asset_missing` | 清单里没有 {asset} | asset |
| `release.checksum_mismatch` | {asset} 的 sha256 不匹配：期望 {expected}，实际 {actual} | actual, asset, expected |
| `install.token_required` | 缺少 token 参数 | — |
| `install.token_not_found` | token 无效 | — |
| `install.filename_invalid` | 非法的文件名 | — |
| `install.file_not_found` | 文件不存在 | — |
| `install.release_not_found` | 发布版本不存在 | — |
| `install.release_unavailable` | 主控回源失败且本地没有缓存：{file}（{version}） | file, version |
| `install.release_too_large` | 回源产物超过出站响应体上限 | max_mib |
| `install.https_required` | 安装脚本必须通过 HTTPS 提供（回环地址除外），当前地址是 {base} / The install script must be served over HTTPS (loopback excepted); current base is {base} | base |
| `install.target_not_found` | 不支持的安装目标 {target} / Unsupported install target {target} | target（缺 target 的裸路径返回空串） |
| `install.dist_unavailable` | 主控未配置 PIERWAVE_AGENT_DIST，无法提供经过验签的 Agent 安装包 / PIERWAVE_AGENT_DIST is not configured, so no signed agent installer can be served | — |
| `install.signature_missing` | 主控缺少签名资产 {file}，拒绝下发 Agent 安装包 / The master is missing signed asset {file} and refuses to serve the agent installer | file |
| `install.binary_missing` | 主控缺少 Agent 二进制 {file}，拒绝下发 / The agent binary {file} is missing from the master's distribution directory | file |
| `install.binary_too_large` | Agent 安装包超过出站响应体上限 | max_mib |
| `install.signature_invalid` | Agent 安装包清单验签失败（目标 {target}），拒绝下发 / Signature verification failed for the agent manifest ({target}); refusing to serve it | target |
| `install.checksum_missing` | 签名清单里没有 {asset}，拒绝下发 Agent 安装包 / The signed manifest does not list {asset}; refusing to serve the installer | asset |
| `install.checksum_mismatch` | Agent 安装包 sha256 与签名清单不匹配（{asset}），拒绝下发 / The agent binary sha256 does not match the signed manifest ({asset}); refusing to serve it | asset |

面板生成的 Agent install/upgrade 脚本（`/api/agent/install.sh`）在下载后若响应带
`X-Checksum-Sha256` 头，会在本机再次校验 sha256；不匹配（或本机缺少
`sha256sum` / `shasum` / `openssl`）时拒绝覆盖现有二进制。覆盖前现有二进制备份到
`/usr/local/bin/pierwave-agent.bak`；`systemctl restart` 或 `is-active` 失败时自动恢复
旧二进制并重启旧版本，脚本以非 0 退出。`upgrade` 只允许 `https://`；仅回环地址
（`127.0.0.1` / `localhost` / `[::1]`）允许明文 `http://`，非回环 `http://` 在下载前
直接失败（中英提示）。安装的 systemd unit 在 `[Service]` 段设置 `LimitNOFILE=65535`
（与 Agent 自升级迁移模板一致）。

> The panel-generated Agent install/upgrade script verifies `X-Checksum-Sha256` locally
> when the response carries it (refusing to overwrite on mismatch or when no
> `sha256sum` / `shasum` / `openssl` is available). The previous binary is backed up to
> `/usr/local/bin/pierwave-agent.bak` before replacement; a failed `systemctl restart` or
> `is-active` restores and restarts the old version and exits non-zero. `upgrade` accepts
> only `https://`, with plaintext `http://` limited to loopback (`127.0.0.1` / `localhost` /
> `[::1]`); non-loopback `http://` fails before downloading. The installed systemd unit
> sets `LimitNOFILE=65535` inside `[Service]`.
| `stats.days_invalid` | days 必须在 {min}-{max} 之间 | max, min |
| `stats.top_invalid` | top 必须在 {min}-{max} 之间 | max, min |
| `settings.body_not_object` | 请求体必须是 JSON 对象 | — |
| `settings.unknown_key` | 未知的设置项：{key} | key |
| `settings.panel_name_invalid` | 面板名称必须是字符串 | — |
| `settings.panel_name_length_invalid` | 面板名称长度必须在 {min}-{max} 个字符之间 | max, min |
| `settings.int_out_of_range` | {label}需在 {min}-{max} 之间的整数 | label, max, min |
| `settings.base_url_type_invalid` | 对外地址必须是字符串 | — |
| `settings.base_url_scheme_invalid` | 对外地址必须以 http:// 或 https:// 开头 | — |
| `settings.base_url_host_missing` | 对外地址缺少有效主机名 | — |
| `settings.base_url_whitespace_invalid` | 对外地址不能包含空白或控制字符 | — |
| `settings.base_url_path_invalid` | 对外地址不能包含路径、查询或片段 | — |
| `settings.base_url_userinfo_invalid` | 对外地址不能包含用户名或密码 | — |
| `settings.base_url_port_invalid` | 端口必须是 1-65535 的整数 | — |
| `settings.base_url_too_long` | 对外地址最多 512 个字符 | — |
| `settings.contact_telegram_invalid` | Telegram 联系方式必须是 `@name`（5–32 位字母、数字、下划线）或 `https://t.me/name` | — |
| `settings.contact_email_invalid` | 邮箱格式不合法（最多 254 字符） | — |
| `settings.contact_url_invalid` | 联系方式链接必须以 `https://` 开头、主机/端口合法且最多 500 字符 | — |
| `settings.contact_note_invalid` | 联系备注最多 120 个字符 | — |
| `settings.announcement_invalid` | 公告最多 2000 个字符 | — |
| `settings.announcement_level_invalid` | 公告等级只能是 `info` 或 `warning` | — |
| `forward.self_loop` | 目标指向本机同一端口 {port}，会形成自连回环 | port |
| `forward.engine_invalid` | 转发引擎「{engine}」无效，只支持 native / realm / nftables | allowed, engine |
| `forward.nftables_unavailable` | 服务器「{server_name}」没有可用的 nftables（需要安装 nft 并以 root 运行） | available, server_id, server_name |
| `chain.nftables_unavailable` | 以下服务器的 nftables 不可用（需要安装 nft 并以 root 运行）：{servers} | servers |
| `chain.nftables_strategy_unsupported` | nftables 多目标不支持「{strategy}」选路：{reason} | count, reason, seq, strategy |
| `chain.nftables_multi_target_requires_agent_upgrade` | nftables 多目标选路需要每台服务器的 Agent 协议版本 ≥ {required}，请先升级：{server} | required, server, servers |
| `chain.not_found` | 链不存在 | — |
| `chain.latency_hours_invalid` | hours 必须是 1-168 之间的整数（默认 24） | min, max |
| `chain.name_required` | 链名称不能为空 | — |
| `chain.name_too_long` | 链名称最多 {max} 个字符 | max |
| `chain.hop_count_invalid` | 链必须包含 {min}-{max} 跳（当前 {count} 跳） | count, max, min |
| `chain.duplicate_server` | 同一台服务器（{server_id}）不能在一跳链里出现两次 | server_id |
| `chain.port_conflict_hop` | 监听端口 {port} 已被服务器「{server_name}」上的链「{name}」第 {seq} 跳占用 | chain_id, name, port, seq, server_name |
| `chain.port_not_allowed` | 端口 {port} 不在服务器「{server}」允许的范围内 | port, server |
| `chain.port_allowed_exhausted` | 服务器「{server}」允许的端口都已占用；请先释放端口，或为该跳手动填写允许范围内的端口 | server, server_id |
| `chain.internal_address_missing` | 服务器「{server}」还没有填写内网地址，无法使用内网地址转发 | server |
| `chain.group_empty` | 某一跳没有成员服务器，整条链未下发 | — |
| `chain.groups_missing` | 链已启用但没有任何成员组，整条链未下发 | — |
| `chain.enabled_without_groups` | 链没有成员组，也没有可恢复的停用快照，无法启用 | chain_id |
| `chain.proxy_protocol_requires_single_hop` | PROXY protocol v2 只能在单跳链上开启 | hops |
| `me.chain_groups_missing` | 链的拓扑信息已丢失，请删除后重新创建 | chain_id |

`package.quota_zero_invalid` 是新错误码（本轮只改 `crates/` 与 `docs/`，未加
`web/src/i18n` 词典条目），前端会按本文件开头的约定回落到响应里的双语文案
`error`；`package.quota_negative` 仍用于负数。`users.quota_bytes` 与
`packages.quota_bytes` 的创建 / 更新接口都拒绝 0 与负数，只有套餐实例的
`quota_override = 0` 保留「显式不限」。

`package.quota_zero_invalid` is a new code (this lane only changed `crates/` and
`docs/`, so no `web/src/i18n` entry was added yet); the UI falls back to the
bilingual `error` message as described at the top of this file.
`package.quota_negative` still covers negative values. Create and update
endpoints reject 0 and negative values for `users.quota_bytes` and
`packages.quota_bytes`; only the package-instance `quota_override = 0` keeps the
explicit-unlimited meaning.

## 概览查询参数（中英对照）/ Overview query parameters

概览页的只读接口在参数非法时统一返回 400 与稳定错误码；`params` 里的
`min` / `max` / `step` / `default` / `allowed` 直接用于前端提示，不需要解析文案。

The read-only overview endpoints return a stable 400 code for invalid
parameters. `params.min` / `max` / `step` / `default` / `allowed` drive the UI
messages; clients do not need to parse the text.

| code | 中文 | English | params |
|---|---|---|---|
| `query.chain_health_hours_invalid` | hours 必须是 1-168 的整数（默认 24） | hours must be an integer between 1 and 168 (default 24) | min, max, default |
| `query.chain_health_bucket_invalid` | bucket 必须是 300-86400 之间 300 的倍数，且能整除 hours*3600（默认 900） | bucket must be a multiple of 300 between 300 and 86400 that divides hours*3600 (default 900) | min, max, step, default |
| `query.chain_templates_hours_invalid` | hours 只能是 24 或 168（默认 24） | hours must be 24 or 168 (default 24) | allowed, default |
| `query.server_health_summary_only_invalid` | summary_only 只接受 true / false / 1 / 0 | summary_only accepts only true / false / 1 / 0 | value, allowed |
| `query.server_ids_invalid` | server_ids 里有一项不是合法 UUID：{value} | server_ids contains an invalid UUID: {value} | value |
| `query.server_ids_too_many` | server_ids 一次最多 {max} 个（当前 {count} 个） | At most {max} server_ids per request (got {count}) | max, count |
| `query.server_ids_too_many_get` | GET 查询最多 {limit} 个 server_ids（当前 {actual} 个），请改用 POST JSON body | GET supports at most {limit} server_ids (got {actual}); use POST with a JSON body | limit, actual |
| `query.event_status_invalid` | status 只能是 applied / pending / superseded / expired | status must be one of applied / pending / superseded / expired | allowed |

`query.chain_health_*` 来自 `/api/v1/overview/chain-health`（口径见
[CHAIN-HEALTH.md](CHAIN-HEALTH.md)）；`query.chain_templates_hours_invalid` 来自
`/api/v1/overview/chain-templates/{id}` 的详情（口径见
[CHAIN-TEMPLATE-INSIGHT.md](CHAIN-TEMPLATE-INSIGHT.md)）。这三个 `errors.*` 词条
由 Web lane 补；未补齐时前端回落到后端返回的双语文案。`/overview/server-health`
的 `query.server_health_*` 见 [FX-AND-SERVER-HEALTH.md](FX-AND-SERVER-HEALTH.md)。

The `query.chain_health_*` codes come from `/api/v1/overview/chain-health` and
`query.chain_templates_hours_invalid` from the chain-template detail endpoint.
Their `errors.*` entries are owned by the Web lane; until they land the UI falls
back to the bilingual backend message. The `query.server_health_*` codes used by
`/overview/server-health` are documented in
[FX-AND-SERVER-HEALTH.md](FX-AND-SERVER-HEALTH.md).

## 断流/恢复事件的确认状态 / Enforcement event statuses

`GET /api/v1/enforcement/events?status=<status>&limit=<1..=200>`（管理员）：
`status` 缺省为 `applied`（旧行为：只返回已确认事件）。`pending` 返回等 Agent
确认的事件，字段含 `server_id` / `server_name` / `user_id` / `username` /
`kind` / `reason` / `config_version` / `created_at` / `status` / `applied_at`，
**不会混进**默认的已确认列表。响应还带 `status` 与 `counts`
（`applied` / `pending` / `superseded` / `expired` 四个计数）。非法 `status`
返回 400 `query.event_status_invalid`（`params.allowed`）。

后台每小时执行待确认事件清理：`created_at` 超过 7 天（604800 秒）或所属
服务器已被删除的 `pending` 标为 `expired`（并写 `applied_at`）；近期且服务器
仍在的 pending 保持可确认，Agent 匹配版本的 `ApplyResult.ok` 仍会把它转为
`applied`。旧 Agent 永远上报 `version=0` 时也会在 7 天后过期。条件 UPDATE
幂等，不删除历史；有清理时写系统审计 `enforcement_events.expire_stale`
（detail 仅 `expired` 数量与 `stale_secs`，不含用户名）。

English: `GET /api/v1/enforcement/events?status=...` (admin) defaults to
`applied` (the old behaviour). `status=pending` returns events awaiting Agent
confirmation with `server/user/kind/reason/config_version/created_at/status`,
never mixed into the confirmed list; responses also include per-status `counts`
(`applied` / `pending` / `superseded` / `expired`). Invalid status returns 400
`query.event_status_invalid`. An hourly background sweep marks pending rows
older than 7 days (604800 seconds) or whose server row is gone as `expired`
(and sets `applied_at`). Recent pending rows for existing servers remain
confirmable and still become `applied` on a matching `ApplyResult.ok`; legacy
Agents stuck at `version=0` also expire after 7 days. The conditional UPDATE is
idempotent and keeps history; it writes system audit
`enforcement_events.expire_stale` with only the expired count and `stale_secs`
(no usernames).

## 请求体 JSON / Request body parsing

所有 `Json<T>` 路由共享一层全局映射：axum 的 `Json` 提取器拒绝统一返回标准错误信封，
HTTP 状态保持原始语义——字段类型不匹配 **422**、JSON 语法错误/空 body **400**、
缺少或错误的 `Content-Type` **415**（此前都是裸 `text/plain`）：

```json
{
  "error": "请求体不是合法的 JSON，或某个字段类型不匹配（例如整数 / 数字字段不能传空串；清空请发 null） / Request body is not valid JSON, or a field has the wrong type (e.g. an integer field cannot receive an empty string; send null to clear it)",
  "code": "request.invalid_json",
  "params": { "detail": "Failed to deserialize the JSON body into the target type: price_cents: ..." }
}
```

- `params.detail` 是底层反序列化错误原文（英文技术信息），只用于排查，不需要翻译；
- 这层映射是**所有端点通用**的，不只 servers；只改写正文确实是 `Json` 提取器拒绝的
  `text/plain` 响应，业务自己返回的 400/415/422、query 提取失败（`request.invalid_query`）
  以及已是 JSON 的响应都原样透传；
- 典型例子：`price_cents: ""` 不是整数。清空价格请发 `price_cents: null`（并且与
  `currency` 一起清空，见费用与到期一节）。

> Every `Json<T>` route shares one global mapping: rejections from axum's `Json` extractor
> now return the standard error envelope while keeping the original HTTP status — **422** for
> field type mismatches, **400** for JSON syntax errors / empty bodies, and **415** for a
> missing or wrong `Content-Type` (all previously plain-text). `params.detail` is the raw
> deserializer message (technical, English) for debugging only. The mapping applies to
> **all** endpoints, not just servers; it only rewrites plain-text responses that really come
> from the `Json` extractor, so app-returned 400/415/422 responses, query rejections
> (`request.invalid_query`) and existing JSON responses pass through unchanged. Typical case:
> `price_cents: ""` is not an integer — send `price_cents: null` to clear it (together with
> `currency`, see below).

## API Token / API tokens

read scope 只允许**非敏感 REST GET**；写操作、敏感 GET 与 `/mcp` 都会被拒绝。
`/mcp` 的错误是 JSON-RPC 形状，稳定应用码放在 `error.data.code`，其余接口放在响应体的 `code`。

A read-scoped token may only issue **non-sensitive REST GETs**; writes, sensitive GETs
and `/mcp` are rejected. `/mcp` errors use the JSON-RPC shape and carry the stable app
code in `error.data.code`; every other endpoint puts it in the response `code`.

| code | 中文 | English | params |
|---|---|---|---|
| `api_token.invalid` | API Token 无效、已过期或已吊销 | Invalid, expired or revoked API token | — |
| `api_token.read_only` | 只读 API Token 不能执行写操作 | A read-only API token cannot perform writes | — |
| `api_token.sensitive_endpoint` | 该接口包含敏感数据，read scope 不可访问 | This endpoint contains sensitive data and is not available to read-scoped tokens | — |
| `api_token.admin_scope_required` | 该操作需要 admin scope 的 API Token | This operation requires an admin-scoped API token | — |
| `api_token.mcp_requires_admin` | MCP 需要 admin scope 的 API Token；read scope 只能访问 REST 的非敏感 GET | MCP requires an admin-scoped API token; read scope can only access non-sensitive REST GETs | — |
| `api_token.rate_limited` | API Token 请求过于频繁，请稍后再试 | API token rate limit exceeded | — |
| `api_token.scope_invalid` | scope 只能是 {allowed} | Scope must be one of: {allowed} | allowed |
| `api_token.name_invalid` | 名称需在 1-{max} 个字符之间 | Name must be 1-{max} characters | max |
| `api_token.expires_at_invalid` | 过期时间必须晚于当前时间 | Expires at must be in the future | now |
| `api_token.not_found` | API Token 不存在 | API token not found | — |

API Token 的 `owner_user_id` 为空表示迁移 0090 之前的无属主旧 token；新 token
绑定创建者。属主被停用 / 删除 / 改密时其名下的 token 会被吊销，鉴权时还会校验
属主存在且 `status = active`，失败返回 `401 api_token.invalid`。管理员改密、
停用、删除或降级时，全部无属主旧 token（read 与 admin）会在同一事务内吊销；
使用它们的监控等集成需重新签发并绑定账号。详见
[API-TOKENS.md](./API-TOKENS.md#属主与自动吊销)。

An empty `owner_user_id` marks a legacy ownerless token created before migration
0090; new tokens are bound to their creator. Disabling / deleting / changing the
password of an owner revokes their tokens, and authentication also verifies that
the owner exists and is `active`, failing with `401 api_token.invalid`. Changing
an administrator's password, disabling, deleting or demoting an administrator
revokes every ownerless legacy token (read and admin) in the same transaction;
integrations such as monitoring must reissue the tokens bound to an account. See
[API-TOKENS.md](./API-TOKENS.md#ownership-and-automatic-revocation).

`api_token.mcp_requires_admin` 只出现在 `POST /mcp` 的 JSON-RPC error 里（HTTP 403，
`error.code = -32003`，`error.data.code = "api_token.mcp_requires_admin"`）；客户端要按
应用码判断，而不是解析双语 message。详见 [MCP.md](./MCP.md#http-接入streamable-http)
与 [API-TOKENS.md](./API-TOKENS.md)。

`api_token.mcp_requires_admin` only appears in the JSON-RPC error from `POST /mcp`
(HTTP 403, `error.code = -32003`, `error.data.code = "api_token.mcp_requires_admin"`).
Clients must branch on the app code, not parse the bilingual message. See
[MCP.md](./MCP.md#http-access-streamable-http) and [API-TOKENS.md](./API-TOKENS.md).

## 公开状态页限流 / Public status rate limiting

`GET /api/v1/public/status`、`GET /api/v1/public/status/{id}` 与
`GET /api/v1/public/ws` 的 Upgrade 按客户端 IP 限流，默认每 IP 每分钟 60 次
（`PIERWAVE_PUBLIC_RATE_LIMIT_PER_MIN` 可调），共用同一个桶。WS 只在 Upgrade
时计 1 次，长连接本身不按秒计数。阈值、`Retry-After` 语义与单飞重建见
[PUBLIC-STATUS.md](./PUBLIC-STATUS.md#限流与单飞--rate-limiting-and-single-flight)。

`GET /api/v1/sub/{short_code}` 使用**独立的** IP 桶挡短码枚举：默认同样每分钟
60 次（`PIERWAVE_SUB_RATE_LIMIT_PER_MIN` 可调），超限 429
`subscribe.rate_limited`；被限流的请求不查短码、不写拉取记录、不回显短码。
两份额度互不消耗，见
[SUBSCRIBE.md](./SUBSCRIBE.md#40-短码与限流--short-code-and-rate-limiting)。

`GET /api/v1/sub/{short_code}` uses its **own** per-IP bucket for short-code
enumeration (60 per minute by default; `PIERWAVE_SUB_RATE_LIMIT_PER_MIN`).
Exceeding it returns 429 `subscribe.rate_limited`; a limited request never looks
up the code, writes no fetch row and never echoes the code. The public-status
budget is independent — see
[SUBSCRIBE.md](./SUBSCRIBE.md#40-短码与限流--short-code-and-rate-limiting).

| code | 中文 | English | params |
|---|---|---|---|
| `public_status.rate_limited` | 公开状态页请求过于频繁，请稍后再试 | Too many requests to the public status page, please retry later | retry_after_secs（同时写 `Retry-After` 头 / also sent as `Retry-After`） |
| `public_status.overloaded` | 公开状态页正在重建快照，请稍后重试 | The public status snapshot is being rebuilt, please retry shortly | retry_after_secs |
| `public_ws.too_many_connections` | 公开实时速率连接数已达全局上限，请稍后再试 | Too many public rate WebSocket connections, please retry later | max（全局上限，默认 128 / global cap） |
| `public_ws.too_many_connections_per_ip` | 该 IP 的公开实时速率连接数已达上限，请稍后再试 | Too many public rate WebSocket connections from this IP, please retry later | max（单 IP 上限，默认 8 / per-IP cap） |

`429` 的 `Retry-After` 与 `params.retry_after_secs` 一致（`1..=60`）；
`public_status.overloaded` 的 `503` 给 `params.retry_after_secs = 1` 且不带
`Retry-After` 头。两个 `public_ws.*` 是 `GET /api/v1/public/ws` 在 WebSocket
Upgrade 之前返回的 `503`（不会建立连接），只带 `params.max`，区分全局与单 IP
两级上限。
这几个 code 目前**没有** `errors.*` 前端词典条目（本轮只改 `crates/master` 与
`docs/`），前端会按 `ERRORS.md` 开头的约定回落到响应里的双语文案 `error`。

Both public endpoints and the WebSocket Upgrade at `/api/v1/public/ws` share one
per-IP bucket (60 requests per minute by default, configurable via
`PIERWAVE_PUBLIC_RATE_LIMIT_PER_MIN`); only the Upgrade counts, not the
long-lived socket. See
[PUBLIC-STATUS.md](./PUBLIC-STATUS.md#限流与单飞--rate-limiting-and-single-flight) for the
`Retry-After` semantics and single-flight rebuild. The `429` header and
`params.retry_after_secs` agree (`1..=60`); the `public_status.overloaded`
`503` carries `params.retry_after_secs = 1` and no `Retry-After` header. The two
`public_ws.*` codes are the `503` responses returned by
`GET /api/v1/public/ws` before the WebSocket upgrade (no connection is
established); they carry only `params.max` and distinguish the global cap
(128 by default) from the per-IP cap (8 by default). None of these
codes has an `errors.*` frontend dictionary entry yet (this lane only touches
`crates/master` and `docs/`), so the UI falls back to the bilingual `error`
message as described at the top of this file.

## 转发链端口自动分配（中英对照）/ Automatic chain port allocation

中间组（seq ≥ 1）可以省略监听端口：主控为每台服务器挑最小空闲端口，保存时落成
具体值；入口组（seq 0）仍然必须显式填写。服务器**没有**配置允许端口集合时沿用
固定池 `20000..=29999`；配置了集合（见下节）时只在集合内挑，耗尽直接 400。
已占用集合 = 该服务器上的 `forwards.listen_port`、`nodes.port`、其它链的成员端口。

Intermediate groups (seq ≥ 1) may omit their listen port: the master picks the
lowest free port for each server and persists the concrete value on save. The
entry group (seq 0) must still provide one. Servers **without** a port policy keep
the fixed `20000..=29999` pool; with a policy, allocation only picks ports inside
the allowed set and exhausts with a hard 400. Occupied = `forwards.listen_port`,
`nodes.port`, and members of other chains on the same server.

| code | 中文 | English | params |
|---|---|---|---|
| `chain.entry_port_required` | 入口组（第 1 组）必须填写监听端口 | The entry group (group 1) must provide a listen port | — |
| `chain.public_port_invalid` | 对外端口必须在 {min}-{max} 之间 | Public port must be between {min} and {max} | max, min |
| `chain.port_pool_exhausted` | 服务器（{server_id}）的自动分配端口池 {pool_start}-{pool_end} 已耗尽；请先释放端口，或为这一跳手动填写端口 | The automatic port pool {pool_start}-{pool_end} on server {server_id} is exhausted; free a port or provide one manually | pool_end, pool_start, server_id |
| `chain.port_allowed_exhausted` | 服务器「{server}」允许的端口都已占用；请先释放端口，或为该跳手动填写允许范围内的端口 | Every port allowed on server "{server}" is in use; free one or provide an allowed port manually | server, server_id |

池范围常量在 `crates/domain/src/chains.rs`（`PORT_POOL_START` / `PORT_POOL_END`）；
同一台服务器按「最小空闲」选择，池耗尽直接 400，不会换范围或随机挑端口。
The pool bounds live in `crates/domain/src/chains.rs`; allocation is "lowest free"
per server, and exhaustion is a hard 400 — never a silent range switch or random pick.

## 显式入口端口与从模板建链（中英对照）/ Explicit entry ports and template-created chains

`POST /api/v1/me/chains` 与 `POST /api/v1/chains`（`template_id` 形态）都接受可选
`entry_port`：它只覆盖**第一跳**的对外监听端口，中间跳仍自动分配；多成员入口组里
只作用于被选中的入口成员。手工 `POST /api/v1/chains`（没有 `template_id`）带
`entry_port` 是 **400** `chain.entry_port_requires_template`——手工链请把端口写在
入口成员自己的 `listen_port` 上。端口必须是 1–65535，且受入口服务器的端口策略约束
（策略为空 = 不限制）；与同服务器上已有链 / 节点 / 转发冲突时 **409**，链不会创建
（写事务回滚，不会悄悄换端口）。`POST /api/v1/chains` 的 `groups` / `hops` 与
`template_id` 互斥；模板不存在是 **404** `chain_template.not_found`，已停用是
**400** `chain_template.disabled`。除 `chain.entry_port_taken`（409）外其余都是 400。

Both endpoints accept an optional `entry_port` that overrides the first hop's public
listen port only; middle hops are still allocated automatically, and in a multi-member
entry group it applies to the selected entry member only. It must be `1..=65535` and
inside the entry server's port policy (an empty policy means unrestricted); a conflict
with an existing chain, node or forward on the same server is **409** and the chain is
not created (the write transaction rolls back — the port is never silently changed).
`groups`/`hops` and `template_id` are mutually exclusive on `POST /api/v1/chains`; a
missing template is **404** `chain_template.not_found` and a disabled one is **400**
`chain_template.disabled`. Everything except `chain.entry_port_taken` (409) is a 400.

| code | 中文 | English | params |
|---|---|---|---|
| `chain.entry_port_taken` | 入口端口 {port} 已被服务器「{server_name}」上的链 / 节点 / 转发占用，请换一个端口 | Entry port {port} is already used by a chain / node / forward on server "{server_name}"; choose another port | holder, holder_id, holder_name, port, seq, server_id, server_name |
| `chain.entry_port_out_of_range` | 入口端口必须在 {min}-{max} 之间（当前 {port}） | The entry port must be between {min} and {max} (got {port}) | max, min, port |
| `chain.entry_port_requires_template` | entry_port 只能和 template_id 一起使用；手工建链请把端口写在入口成员上 | entry_port is only valid together with template_id; for manual chains set listen_port on the entry member | entry_port |
| `chain.template_conflict` | 从模板创建时不能再提供 {conflicts}：groups / hops 与 template_id 互斥，engine / protocol / transport / tunnel_security 直接沿用模板 | Creating from a template cannot also pass {conflicts}: groups/hops are mutually exclusive with template_id, and engine/protocol/transport/tunnel_security come from the template | conflicts, template_id |
| `chain_template.disabled` | 链模板「{template_name}」已停用，不能用于建链 | Chain template "{template_name}" is disabled and cannot be used to create a chain | template_id, template_name |

`chain.entry_port_requires_template` 是新码：`web/src/i18n/{zh-CN,en}.ts` 的
`errors.*` 词条由 Web lane 按上表补；在补齐之前前端回落到后端返回的双语文案。
The new `chain.entry_port_requires_template` code still needs its `errors.*`
entry in `web/src/i18n/{zh-CN,en}.ts` (owned by the Web lane); until then the UI
falls back to the backend's bilingual message.

`chain.entry_port_taken` 的 `holder` 取值 `chain` / `node` / `forward`，配合
`holder_id` / `holder_name` 说明是谁占用；`chain_template.disabled` 用于管理端
`POST /api/v1/chains`（用户端停用模板仍是 403 `me.chain_template_not_allowed`，
避免暴露别人的模板是否存在）。没有新增 `chain.template_unsupported`：`template_id`
是新字段，旧客户端不会发；旧主控忽略它后返回既有的 `chain.hop_count_invalid`，
前端已能据此降级。

The `holder` value is `chain` / `node` / `forward` (with `holder_id` / `holder_name`
saying which one). `chain_template.disabled` is for the admin
`POST /api/v1/chains`; on the user endpoint a disabled template stays 403
`me.chain_template_not_allowed`. No `chain.template_unsupported` code was added:
`template_id` is a new field that old clients never send, and an old master that
ignores it already returns `chain.hop_count_invalid`, which the UI uses to fall back.

## 节点协议 × 传输 × 安全层矩阵 / Node protocol × transport × security matrix

节点写入（创建 / 修改）与配置生成共用 `crates/domain/src/xray.rs` 的白名单，
表单 `web/src/lib/protocols.ts` 使用同一份矩阵：

| 协议 | 支持的传输 | 支持的安全层 |
|---|---|---|
| `vless` | tcp / ws / grpc / httpupgrade / xhttp | tcp：none / tls / reality；其余：none / tls |
| `vmess` | tcp / ws / grpc / httpupgrade / xhttp | none / tls |
| `trojan` | tcp / ws / grpc / httpupgrade / xhttp | tcp：none / tls；其余：tls |
| `shadowsocks` | tcp | none |

共 28 个组合。Xray 26 已移除的 `http` / `h2` / `quic` 传输、依赖已删除
header/seed 的 mKCP、SOCKS/HTTP 入站协议、SS 的非 tcp 传输以及 trojan+REALITY
都被拒绝（`node.combo_unsupported`）；`protocol` 不在白名单时仍返回
`common.enum_invalid`。片段里的 `streamSettings.network/security` 也会被校验，
防止旧 API 用 `transport: tcp` + 片段 `network: http` 绕过。历史遗留的不支持
组合在组合不变时允许改名、停用或修改其它字段，但不能重新启用；也可以把
`protocol` / `transport` / `security` PATCH 成受支持组合（PATCH 现在接受这三个
字段）。下发、订阅与节点列表的「已跳过」标记共用同一套判据：节点列表 / 全局
节点列表每项带 `problems: [{ code, params?, message }]`（如
`node.combo_unsupported`、`node.cert_required`），前端据此常驻显示「不支持该组合，
已跳过」/「TLS 缺少证书，已跳过」，不再只在 apply 时 toast。旧 TLS 节点没有可用
证书（未绑定 `cert_id` 且片段里也没有显式证书）时，apply 会跳过，订阅同样过滤，
与列表标记一致。

### English

Node writes (create/update) and config generation share the whitelist in
`crates/domain/src/xray.rs`; the form in `web/src/lib/protocols.ts` uses the same
matrix (28 combinations: vless tcp none/tls/reality and other transports none/tls;
vmess all five transports none/tls; trojan tcp none/tls and other transports tls;
shadowsocks tcp+none). Transports removed by Xray 26 (`http`/`h2`/`quic`), mKCP
(whose skeleton relies on removed header/seed fields), the SOCKS/HTTP inbound
protocols, non-tcp Shadowsocks and trojan+REALITY are rejected with
`node.combo_unsupported`. A protocol outside the whitelist still returns
`common.enum_invalid`. The fragment's `streamSettings.network/security` is checked
too, so an old API cannot set `transport: tcp` while the fragment says
`network: http`. Legacy unsupported rows may be renamed, disabled or edited while
their combination stays unchanged, but not re-enabled; `protocol` / `transport` /
`security` may be PATCHed to a supported combination (PATCH accepts those three
fields). Desired-state generation, subscriptions and the node list's skipped
markers share one problem check: node list and global list items include
`problems: [{ code, params?, message }]` (for example `node.combo_unsupported` and
`node.cert_required`), and the UI renders persistent "Unsupported combination,
skipped" / "TLS certificate missing, skipped" badges instead of a one-off toast on
apply. A legacy TLS node without a usable certificate (no bound `cert_id` and no
explicit certificate in the fragment) is skipped by apply and filtered out of
subscriptions too, consistent with the list marker.

## Shadowsocks 节点校验（中英对照）

新增的三个 SS 错误码需要同时提供英文文案。`web/src/i18n/{zh-CN,en}.ts` 的 `errors.*`
由 Web lane 同步补齐；在补齐之前，英文界面会回落到后端返回的中文兜底。

The three Shadowsocks codes below are bilingual. The `errors.*` entries in
`web/src/i18n/{zh-CN,en}.ts` are owned by the Web lane; until they land, the English UI
falls back to the Chinese message returned by the backend.

| code | 中文 | English | params |
|---|---|---|---|
| `node.ss_method_invalid` | 不支持的 Shadowsocks 加密方法：{method}（可选：{allowed}） | Unsupported Shadowsocks method: {method} (allowed: {allowed}) | allowed, method |
| `node.ss_key_invalid` | Shadowsocks 密钥不合法：{method} 要求 {expected_bytes} 字节的 base64 密钥（实际 {actual_bytes} 字节）；旧 AEAD 密码至少 {min_chars} 个字符 | Invalid Shadowsocks key for {method}: a {expected_bytes}-byte base64 key is required (got {actual_bytes} bytes); legacy AEAD passwords need at least {min_chars} characters | actual_bytes, expected_bytes, method, min_chars（按分支出现 / per branch） |
| `node.ss_network_invalid` | 不支持的 Shadowsocks 网络类型：{network}（可选：tcp / udp / tcp,udp） | Unsupported Shadowsocks network: {network} (allowed: tcp / udp / tcp,udp) | allowed, network |

规则（代码见 `crates/domain/src/xray.rs`）：

| method | 密钥要求 / Key requirement | 失败码 / Error code |
|---|---|---|
| `2022-blake3-aes-128-gcm` | base64，解码后 16 字节 / base64, 16 bytes | `node.ss_key_invalid` |
| `2022-blake3-aes-256-gcm` | base64，解码后 32 字节 / base64, 32 bytes | `node.ss_key_invalid` |
| `2022-blake3-chacha20-poly1305` | base64，解码后 32 字节 / base64, 32 bytes | `node.ss_key_invalid` |
| `aes-256-gcm` / `aes-128-gcm` / `chacha20-poly1305` / `xchacha20-poly1305` | 至少 8 个字符 / at least 8 characters | `node.ss_key_invalid` |
| 其它 / anything else | 不在白名单 / not in the whitelist | `node.ss_method_invalid` |

`settings.network` 只允许 `tcp` / `udp` / `tcp,udp`（缺省 = `tcp`），否则
`node.ss_network_invalid`。SS2022 多用户：inbound 写 `method`，每个 user 只写
base64 密钥、**不带** `method`；旧 AEAD 多用户：每个 user 带自己的 `method`。

### SS2022 的两个硬约束

- **每用户密钥长度必须随方法**：AES-128 是 16 字节，AES-256 / ChaCha20 是 32 字节。
  Xray 会按方法的 `KeySaltLength` 校验每个 user 的 `password`，长度不符会**拒绝加载
  整份配置**（不是只让这个用户连不上）。面板派生时会按方法截断，不需要管理员关心。
- **多用户只支持 AES**：Xray 的 SS2022 多用户实现只支持 `2022-blake3-aes-*`；
  `2022-blake3-chacha20-poly1305` 一旦带 `clients` 会让整份配置加载失败。因此该方法的节点
  在有授权用户时会被跳过（apply 返回 warning、订阅里也不出现），改用 AES 方法即可。
- 密钥输入接受标准 / URL-safe base64、带不带 padding、多余 `=`；落盘配置与订阅统一写成
  标准 base64，避免「校验通过、客户端却连不上」。

> **Two hard constraints for SS2022.** (1) The per-user key length must match the method:
> 16 bytes for AES-128, 32 bytes for AES-256 / ChaCha20. Xray validates every user key against
> the method's `KeySaltLength` and refuses to load the whole config on a mismatch. (2) Xray's
> SS2022 multi-user mode only supports `2022-blake3-aes-*`. A `2022-blake3-chacha20-poly1305`
> node that has granted users is skipped (apply warning, absent from the subscription); use an
> AES method instead. Keys may be standard or URL-safe base64, with or without padding and any
> trailing `=`; the config and the subscription are always written in canonical standard base64.

### 跳间 TLS（P15.3）/ Hop-to-hop TLS

链的加密模式只有 `none`（默认明文）与 `tls`（realm 单向 TLS）。以下错误全部是
**fail closed**：保存时拒绝，或下发时整条链跳过——绝不回退明文。

| code | 中文 | English | params |
|---|---|---|---|
| `chain.transport_invalid` | 链的加密模式「{transport}」无效，只支持 none / tls | Invalid chain transport "{transport}"; expected none / tls | allowed, transport |
| `chain.tls_requires_realm` | 只有 realm 引擎的链才能启用跳间加密 | Hop-to-hop TLS requires the realm engine | — |
| `chain.tls_requires_two_hops` | 至少两跳的链才有跳间链路 | Hop-to-hop TLS needs at least two groups | — |
| `chain.tls_udp_unsupported` | 加密链不支持 UDP，请关闭该链的 UDP | Encrypted chains do not support UDP; disable UDP on this chain | — |
| `chain.tls_group_cert_required` | 第 {seq} 组缺少证书 | Group {seq} has no certificate | seq |
| `chain.tls_group_cert_forbidden` | 入口组不需要证书：入口监听始终是明文 | The entry group must not have a certificate; its listener stays plaintext | — |
| `chain.tls_cert_not_found` | 第 {seq} 组引用的证书不存在 | The certificate referenced by group {seq} does not exist | cert_id, seq |
| `chain.tls_cert_invalid` | 证书「{name}」或它的私钥无法解析 / 私钥已加密 | Certificate "{name}" or its private key cannot be parsed, or the key is encrypted | name |
| `chain.tls_cert_key_mismatch` | 证书「{name}」与私钥不匹配 | Certificate "{name}" does not match its private key | name |
| `chain.tls_cert_expired` | 证书「{name}」已过期（到期时间 {not_after}） | Certificate "{name}" expired at {not_after} | name, not_after |
| `chain.tls_cert_no_dns_san` | 证书「{name}」没有 DNS SAN，不能用于跳间 TLS | Certificate "{name}" has no DNS SAN and cannot be used for hop TLS | name |
| `chain.tls_cert_wildcard_only` | 证书「{name}」只有通配符 SAN，不能直接作为 SNI，请改用具体域名 | Certificate "{name}" only has wildcard SANs; a concrete hostname is required as SNI | domains, name |
| `chain.tls_cert_domain_invalid` | 域名「{domain}」不在证书「{name}」的 SAN 中 | Domain "{domain}" is not covered by certificate "{name}" | domain, name |
| `chain.tls_sni_invalid` | SNI「{sni}」不是合法的 DNS 域名（不能是 IP） | SNI "{sni}" is not a valid DNS name (IP literals are rejected) | sni |
| `chain.tls_transport_invalid` | 证书路径「{value}」不合法（只允许字母、数字与 / . _ -） | Invalid certificate path "{value}" (allowed: letters, digits and / . _ -) | value |
| `chain.tls_realm_unsupported` | 以下服务器的 realm 未启用 transport（需要升级 Agent / 换官方 realm）：{servers} | These servers run a realm without the transport feature (upgrade the agent or use the official realm): {servers} | servers |

**下发时**：`chain.tls_realm_unsupported` / 证书类失败会让整条链不进 forwards，
apply 结果的 `warnings` 里出现「链『X』未下发：…」，链视图的 `blocked_code` /
`blocked_reason` 同步展示。Agent 侧最后一道门禁：如果期望态里出现 transport，
但本机 `realm --version` 不含 `[transport]`，Agent **拒绝渲染并报错**
（状态文案「realm 不支持跳间加密」），不会写出明文配置。

> The master removes the whole chain from `forwards` and surfaces the reason in apply
> `warnings` plus `blocked_code`/`blocked_reason`; the agent refuses to render a config at all
> when its own `realm --version` lacks `[transport]`. In both cases there is no plaintext fallback.

前端 i18n 键（`errors.chain.*`）需由前端 lane 按上表补齐；本轮后端只保证
`code`/`params` 稳定与中文兜底。 / Frontend i18n keys (`errors.chain.*`) are added by the web
lane; this backend change guarantees stable `code`/`params` plus the Chinese fallback.

### 隧道安全模式（P16）/ Tunnel security mode

`engine = tunnel` 的链额外有一个安全模式：`tls`（默认，主控自有 CA 签发证书）或
`noise`（Noise/PSK，无证书，只共享 `hop_secret`）。该字段只对 tunnel 引擎有意义，
与 realm 的 `transport`（`none` / `tls`）是两个独立维度。

| code | 中文 | English | params |
|---|---|---|---|
| `chain.tunnel_security_invalid` | 隧道安全模式「{tunnel_security}」无效，只支持 tls / noise | Invalid tunnel security "{tunnel_security}"; expected tls / noise | allowed, tunnel_security |

写路径（POST/PATCH）严格校验，非法值返回 400 且不落库；读路径遇到未知值回落 `tls`，
与迁移 0038 的默认值一致。Noise 模式下发时 `TunnelSpec.security = noise`，三个证书路径
为空串，`DesiredState.files` 里没有该链的证书文件。

> A tunnel chain has its own security mode: `tls` (default, master-owned CA) or `noise`
> (Noise/PSK, no certificates, only a shared `hop_secret`). It is independent of realm's
> `transport`. Invalid values are rejected with 400 on write and fall back to `tls` on read;
> Noise dispatches an empty certificate-path set and no tunnel files.

### 隧道 UDP 中继（P16.3 / P16.5）/ Tunnel UDP relay

`engine = tunnel` 且链的 `protocol = both` 时，两端在同一个端口号上起 QUIC
datagram 中继（`TunnelSpec.udp = true`）。QUIC 固定走 TLS 1.3，两种安全模式的
证书来源不同。**`protocol = udp`（仅 UDP）的 tunnel 链一律拒绝**：Agent 的 tunnel
端点始终监听 TCP，仅 UDP 无法按配置生效（否则会悄悄多开一个 TCP 端口）。需要
UDP 中继请用 `both`（至少包含 TCP），或改用其他引擎：

* `tls`：主控 CA 签发的属证书，客户端用显式 CA 校验；
* `noise`（协议 25 起）：两端由 `hop_secret` 确定性派生同一张 ed25519 自签
  证书，客户端固定其 SHA-256 指纹（无 CA、无额外材料交换、无 insecure 开关）。

协议门禁（保存 / 更新与下发 / 视图 blocked 共用同一套判定）：Noise 安全封装
要求全成员 Agent 协议版本 ≥ 20；任何含 UDP 的 tunnel 链（`both`）要求全成员
≥ 21（旧 Agent 会忽略 `TunnelSpec.udp`，用户以为 UDP 已中继实际只有 TCP）；
Noise + UDP 继续要求 ≥ 25（旧 Agent 会拒绝该组合并让端点启动失败）。绝不悄悄
关掉 UDP、降级成 TLS 或明文。
`chain.tunnel_udp_requires_tls` 是历史错误码（§8.5 之前用于拒绝 noise + udp），
现在不再产生，保留在此仅供旧日志/旧前端识别。

| code | 中文 | English | params |
|---|---|---|---|
| `chain.tunnel_udp_not_supported` | tunnel 引擎的链至少包含 TCP，不支持仅 UDP；请把链协议改为 tcp 或 both，或改用其他引擎 | tunnel chains always include TCP and cannot be UDP-only; use protocol tcp or both, or choose another engine | engine, protocol, supported |
| `chain.tunnel_security_requires_agent_upgrade` | tunnel 的 Noise 安全模式需要每台服务器的 Agent 协议版本 ≥ {required}：{server} | tunnel Noise security requires agent protocol >= {required} on every server: {server} | protocol, required, server, servers, tunnel_security |
| `chain.tunnel_udp_requires_agent_upgrade` | tunnel 的 UDP 中继需要每台服务器的 Agent 协议版本 ≥ {required}：{server} | tunnel UDP relay requires agent protocol >= {required} on every server: {server} | protocol, required, server, servers |
| `chain.tunnel_noise_udp_requires_upgrade` | Noise 模式的 UDP 中继需要每台服务器的 Agent 协议版本 ≥ {required}（旧 Agent 无法在 QUIC 上完成 PSK 认证）：{server} | The Noise-mode UDP relay requires agent protocol >= {required} (older agents cannot authenticate over QUIC): {server} | server, servers, required, protocol, tunnel_security |

`POST/PATCH /api/v1/chains` 返回 400 + 该 code；已存在的链如果被手工改成
noise + udp 且成员版本过旧，下发时整链跳过并给出同一个 `blocked_code`。

> With `engine = tunnel` and `protocol = both`, both hops run a QUIC datagram
> relay on the same port number (`TunnelSpec.udp = true`). `protocol = udp`
> (UDP-only) tunnel chains are rejected because the Agent's tunnel endpoint
> always listens on TCP; use `both` (which includes TCP) or another engine.
> Protocol gates are shared by save/update and dispatch/view blocking: Noise
> security requires every member agent to be protocol >= 20, any tunnel chain
> with UDP (`both`) requires >= 21, and Noise + UDP requires >= 25. QUIC always
> uses TLS 1.3; `tls` chains use the master-owned CA, while `noise` chains
> (protocol 25+) derive a self-signed ed25519 certificate from `hop_secret` on
> both ends and pin its SHA-256 fingerprint — no CA, no extra material, and no
> insecure switch. Noise + UDP requires every member agent to be protocol >= 25;
> the write and dispatch paths both enforce it instead of silently dropping UDP
> or downgrading to TLS/plaintext. `chain.tunnel_udp_requires_tls` is a retired
> code (used before §8.5); it is kept here only so old logs/frontends can still
> recognise it.

### 组选路策略（加权 / 最少连接）/ Group routing strategy

链的每个组有一个 `strategy`：`round_robin`（默认）、`failover`、`lowest_latency`、
`ip_hashed`、`weighted`、`least_conn`。后两个从**线协议 27** 开始支持；成员权重
在 `chain_group_members.weight`（1–100，缺省 1，历史行由迁移 0026 的默认值给出）。

`weighted` 是**平滑加权随机**：按权重把健康成员展开成一个权重块并洗牌，块内每个
成员出现的次数严格等于权重。短期不会连续压到同一台，长期比例收敛到权重占比，
但**不是逐次严格比例**。`least_conn` 选当前活跃连接数最少的成员，平局按轮询；
连接计数由 Agent 的 RAII 守卫维护（建立 +1，关闭 / 超时 / 错误 -1）。

| code | 中文 | English | params |
|---|---|---|---|
| `chain.strategy_invalid` | 选路策略「{strategy}」无效，只支持 {allowed} | Invalid routing strategy "{strategy}"; expected {allowed} | allowed, strategy |
| `chain.weight_invalid` | 第 {seq} 组的成员权重必须在 {min}-{max} 之间（当前 {weight}） | Member weight in group {seq} must be between {min} and {max} (got {weight}) | max, min, seq, weight |
| `chain.strategy_requires_agent_upgrade` | 加权 / 最少连接选路需要每台服务器的 Agent 协议版本 ≥ {required}（旧 Agent 不认识新策略，会导致整份期望态解析失败）：{server} | Weighted / least-connection routing requires agent protocol >= {required} on every server (older agents cannot parse the new strategy and would fail the whole desired state): {server} | required, server, servers |

行为 / Behaviour:

| 场景 / Case | 结果 / Result |
|---|---|
| `strategy = weighted` 且成员 `weight` 不在 1–100 | `chain.weight_invalid` |
| `strategy = weighted / least_conn` 且链上任意成员 Agent 协议未知或 < 27 | 保存 400 `chain.strategy_requires_agent_upgrade`；历史链在下发时整链跳过并标 blocked |
| 单成员组使用 `weighted / least_conn` | 通过校验；推导时归一成默认策略（没有选路空间，行为等价），不要求升级 |
| 入口组（seq 0）使用新策略 | 入口组策略永不下发，不要求升级 |
| 旧 Agent（协议 < 27） | 不认识新枚举变体：**绝不**降级成轮询，整条链拒绝保存 / 不下载 |
| 新字段 `ForwardTarget.weight` 发给旧 Agent | 未知字段被 serde 忽略，不影响其它策略的解析（有协议单测） |

Weighted is a **smooth weighted random** schedule: each weight window contains exactly
`weight` slots per member after shuffling, so short windows do not hammer a single
member and the long-run ratio converges to the weights — it is **not** a strict
per-request ratio. Least-connections counts active connections with an RAII guard
(+1 when a connection is accepted, -1 on close / timeout / error). Both strategies
require every member agent to speak protocol 27+; the write and dispatch paths both
fail closed instead of silently downgrading to round robin.

### 空拓扑、停用与启用 / Empty topology, disable and enable

组可以被删掉（用户停用会删组以释放端口），所以「`enabled = true` 但没有组」是真实可能
出现的状态。主控对它的规则是 fail closed：

| 状态 / State | 结果 / Result |
|---|---|
| `enabled = true` 且 0 组 | 列表 / 概览 `blocked_code = chain.groups_missing`；下发整链跳过并写 warning |
| `enabled = false` 且 0 组 | **不算 blocked**（不参与下发，谈不上失败）；列表 `blocked_code = null` |
| 某一跳 0 成员 | `chain.group_empty`，同样整链 blocked（历史 / 级联删除后可能出现） |
| 用户停用一条有组的链 | 组形态写入 `chains.disabled_groups_json`；**只有 groups 非空时才写**，绝不用空快照覆盖好快照 |
| 用户启用 / 管理员启用 | 按快照重建组与端口（管理员 `PATCH enabled` 遇到 0 组时复用同一重建逻辑） |
| 启用成功 | 清空 `disabled_groups_json`，避免陈旧快照在下次启用时复活 |
| 启用时既无组也无快照 | 400 `chain.enabled_without_groups`；用户自助路径是 400 `me.chain_groups_missing` |

An empty chain (`enabled = true`, zero groups) is **blocked**, not silently accepted:
the list/overview expose `blocked_code = chain.groups_missing`, and the desired-state
renderer skips the whole chain with a warning. A **disabled** zero-group chain is not
blocked (it is simply not part of dispatch). Disabling snapshots the group topology only
when groups are non-empty, so an empty state never overwrites a good snapshot; enabling
(user or admin) rebuilds groups and reallocates ports from that snapshot and then clears
it. Enabling with neither groups nor a snapshot returns `chain.enabled_without_groups`.
A hop with zero members remains `chain.group_empty`.

### 转发协议模式（P15.4）/ Forward protocol mode

转发与链的 `protocol` 只有 `tcp`（默认）/ `udp` / `both` 三种取值。写路径严格校验，
读路径对历史脏数据回落 `tcp`（不会凭空多开 UDP 端口）。旧的 `udp` 布尔位只作为
迁移 `0034` 的来源，以及旧客户端/旧 Agent 的兼容镜像。

| code | 中文 | English | params |
|---|---|---|---|
| `forward.protocol_invalid` | 转发协议「{protocol}」无效，只支持 tcp / udp / both | Invalid forward protocol "{protocol}"; expected tcp / udp / both | allowed, protocol |
| `chain.protocol_invalid` | 链的转发协议「{protocol}」无效，只支持 tcp / udp / both | Invalid chain protocol "{protocol}"; expected tcp / udp / both | allowed, protocol |
| `forward.protocol_udp_requires_native` | realm 引擎不支持仅 UDP：`protocol=tcp` 只转发 TCP，`protocol=both` 同时转发 TCP 与 UDP；仅 UDP 请改用 native 或 nftables 引擎 | The realm engine does not support UDP-only: `protocol=tcp` forwards TCP only, `protocol=both` forwards TCP and UDP; use native or nftables for UDP-only | engine, feature, protocol |
| `chain.protocol_udp_with_tls` | 加密链只走 TCP，不能选择仅 UDP | Encrypted chains are TCP-only; UDP-only is not supported | protocol, transport |
| `forward.protocol_requires_agent_upgrade` | 服务器「{server}」的 Agent 版本过旧（协议版本 {version}，需要 ≥ {required}），仅 UDP 转发需要先升级 Agent | Server "{server}" runs an agent that is too old for UDP-only forwarding (protocol {version}, requires >= {required}); upgrade the agent first | protocol, required, server, version |
| `chain.protocol_requires_agent_upgrade` | 以下服务器的 Agent 版本过旧（需要协议版本 ≥ {required}），无法使用仅 UDP 链：{server} | The following servers run agents too old for a UDP-only chain (protocol >= {required} required): {server} | protocol, required, server, servers |
| `forward.proxy_protocol_requires_agent_upgrade` | 服务器「{server}」的 Agent 版本过低（{version}），无法透传 PROXY protocol v2；请先升级到协议 {required} 及以上 | Agent on "{server}" is too old (version {version}) for PROXY protocol v2; upgrade it to protocol {required} or newer | required, server, version |
| `chain.proxy_protocol_requires_agent_upgrade` | 最后一跳的 Agent 版本过低，无法透传 PROXY protocol v2：{server}；请先升级到协议 {required} 及以上 | The final hop runs an Agent too old for PROXY protocol v2: {server}; upgrade them to protocol {required} or newer | required, server, servers |
| `forward.proxy_protocol_requires_tcp` | PROXY protocol v2 只对 TCP 生效，不能和 UDP 同时开启 | PROXY protocol v2 only works over TCP and cannot be combined with UDP | protocol, proxy_protocol |
| `chain.proxy_protocol_requires_tcp` | PROXY protocol v2 只对 TCP 生效，整条链不能使用 UDP | PROXY protocol v2 only works over TCP; the whole chain cannot use UDP | protocol, proxy_protocol |
| `forward.proxy_protocol_requires_native` | PROXY protocol v2 只能在 native 引擎下开启（realm / nftables / tunnel 无法注入首包） | PROXY protocol v2 requires the native engine (realm / nftables / tunnel cannot inject the header) | engine |
| `chain.proxy_protocol_requires_native` | PROXY protocol v2 只能在 native 引擎的链上开启（realm / nftables / tunnel 无法注入首包） | PROXY protocol v2 requires a native-engine chain (realm / nftables / tunnel cannot inject the header) | engine |

行为矩阵（写路径）/ Behaviour matrix (write path):

| 场景 / Case | 结果 / Result |
|---|---|
| `protocol` 不在白名单 | `forward.protocol_invalid` / `chain.protocol_invalid` |
| `protocol = udp` 且 `engine = realm` | `forward.protocol_udp_requires_native`（转发与链共用） |
| `protocol = udp` 且链 `transport = tls` | `chain.protocol_udp_with_tls` |
| `protocol = both` 且链 `transport = tls` | `chain.tls_udp_unsupported`（UDP 不走 transport） |
| `protocol = udp` 且成员 Agent 协议未知（NULL）或 < 16 | `forward.protocol_requires_agent_upgrade` / `chain.protocol_requires_agent_upgrade` |
| `protocol = tcp / both` 且旧 Agent | 照常保存与下发（旧 Agent 能正确理解） |
| 只传旧字段 `udp = true` | 归一化为 `protocol = both`（旧客户端兼容） |
| 只传旧字段 `udp = false` | 归一化为 `protocol = tcp` |

#### 仅 UDP 的旧 Agent 门禁 / UDP-only agent gate

`protocol = udp` 从协议 16（v0.8.0）开始支持。旧 Agent 会忽略该字段，按旧的
`udp` 镜像位只监听 TCP——面板看起来规则已下发，实际一条监听都没有。因此主控
在两条路径上 fail closed：

1. **保存**：`POST/PATCH` 的最终协议是 `udp` 时，目标服务器（链为每一跳）的
   `servers.protocol_version` 必须 `>= 16`；未知（NULL，旧 Agent / 从未连过）
   与 15 一律 400，`params` 带 `server` 与 `required`（16）。
2. **下发**：已保存的历史 `udp` 规则遇到旧 Agent 时**不下发**并给 warning，
   转发列表给出 `blocked_code` / `blocked_reason`，链列表同样显示 blocked；
   绝不降级成 TCP，等 Agent 升级后自动恢复。

`tcp` / `both` 不受影响。心跳把 Agent 编译期的协议版本写入
`servers.protocol_version`；旧 Agent 缺省 `0` 不会覆盖已经上报过的值。
迁移 `0043_server_protocol_version.sql` 只追加列，历史行保持 NULL。

> `protocol = udp` has been supported since protocol 16 (v0.8.0). Old agents
> ignore the field and only listen on TCP via the legacy `udp` mirror bit, so
> the panel looks configured while nothing is listening. The master fails
> closed on both paths: saving UDP-only requires the target server (every hop
> for chains) to report `protocol_version >= 16`, and historical UDP-only rules
> are skipped (with a warning / `blocked_reason`) instead of being degraded to
> TCP. `tcp` / `both` are unaffected; a legacy heartbeat with `0` never
> overwrites a previously reported version.

#### PROXY protocol v2 门禁 / PROXY protocol v2 gate

`proxy_protocol = true` 让 Agent 在连上目标后、转发首字节前写一个 PROXY v2 头，
落地因此能看到真实来源 IP。它**只能由用户显式开启**：目标服务不认这个头时会
把它当垃圾数据，连接直接失败。四条硬约束（单跳要求只作用于链；转发天然单跳）：

1. **单跳链**：链的 `groups.len()` 必须为 1，否则 400
   `chain.proxy_protocol_requires_single_hop`。多跳链里只有最后一跳写头，而它连的是
   上一跳——落地看到的是**上一跳地址**，不是客户端地址，和「真实来源」的承诺不符；
   历史多跳 + 开关的链在下发时整链 blocked，绝不静默下发。
2. **仅 TCP**：`protocol = udp / both` 直接 400（UDP 数据报没有「首包前」）；
3. **仅 native 引擎**：realm / nftables / tunnel 不在用户态持有到目标的连接；
4. **Agent 协议 ≥ 28**：旧 Agent 会**静默忽略**该字段（serde 未知键），
   所以保存与下发两条路径都 fail closed；历史配置遇到旧 Agent 时列表 blocked，
   绝不把开关降级成 false。

链的开关只作用于**唯一一跳**（单跳链；真正连链目标的那一跳）。
迁移 `0056_proxy_protocol.sql` 只追加 `forwards.proxy_protocol` /
`chains.proxy_protocol` 两列，历史行默认 0。

> `proxy_protocol = true` makes the agent write one PROXY protocol v2 header
> after connecting to the target and before the first payload byte, so the
> landing server sees the real client address. It is strictly opt-in: a target
> that does not understand the header treats it as garbage. The master rejects
> multi-hop chains (`chain.proxy_protocol_requires_single_hop`; a multi-hop
> landing only sees the previous hop, not the client), UDP (`udp` / `both`),
> non-native engines, and agents older than protocol 28 (old agents silently
> ignore the unknown field). Historical multi-hop chains with the flag on are
> blocked at dispatch and never delivered silently. Migration
> `0056_proxy_protocol.sql` only appends two columns, defaulting historical rows
> to 0.

迁移 `0034_forward_protocol.sql`：`udp = 1 → both`，`udp = 0 → tcp`；`udp` 列保留，
但读写行为只认 `protocol`。Agent 侧：native 按所选协议绑定（仅 UDP 时完全不绑 TCP）；
nftables 只为所选协议生成 DNAT 规则；realm 的 `both` 写 `use_udp = true`，`tcp` 写
`use_udp = false` 并给端点加 `network = { use_udp = false }`。

### nftables 多目标选路 / nftables multi-target routing

nftables 引擎的同一入口端口可以按策略把新连接分配到多个目标（协议 29 起）：

| 策略 / Strategy | 支持 / Supported | 生成规则 / Generated rule | 拒绝理由 / Reason |
|---|---|---|---|
| `round_robin` | ✅ | `numgen inc mod N vmap { 0 : goto t0, 1 : goto t1 }`；目标链 `meta l4proto tcp\|udp dnat …` | — |
| `weighted` | ✅ | `numgen random mod Σweight vmap { 0-2 : goto t0, 3-9 : goto t1 }`；目标链同上 | — |
| `ip_hashed` | ✅ | `jhash ip saddr mod N vmap { 0 : goto t0, … }`（IPv6 用 `jhash ip6 saddr`）；目标链同上 | — |
| `failover` | ❌ | — | 需要健康探测与故障回切，内核 DNAT 没有该原语 / needs health probes and fail-back; kernel DNAT has none |
| `lowest_latency` | ❌ | — | 需要逐目标延迟探测，内核拿不到该信号 / needs per-target latency probes, invisible to kernel DNAT |
| `least_conn` | ❌ | — | 需要每目标连接计数，内核没有连接计数原语 / needs per-target connection counters; the kernel has none |

- **vmap 值只写 `goto 目标链`，不再把 `dnat` 放进 vmap**：nft 1.1.x（Debian 13 的
  1.1.3 已实测）拒绝 `vmap { 0 : dnat … }`（`syntax error, unexpected dnat`），
  而 `goto` 在 1.0.6 与 1.1.3 都可用；目标链里再用 `meta l4proto tcp|udp dnat …`
  完成 DNAT（DNAT 端口映射需要传输层匹配）。这样也不必用 `meta mark set` 选路，
  不会污染用户自己的策略路由 mark。旧 Agent（仍生成 vmap 内 dnat）在 1.1.3 上会
  探针失败并保持 `nftables_available=false`，需升级 Agent 后重新应用。
- 目标池仍写在**一张独立的匿名 vmap** 里（nft 不支持 `numgen` 整数键的命名 map），
  随 `inet pierwave` 表原子重建；selector 规则只做端口匹配，按地址族拆成
  `meta nfproto ipv4` / `ipv6`，避免 v6 客户端被 DNAT 到 v4 目标。
- **counter 挂在 selector 规则上**（按 (监听端口, 协议) 聚合；`counter` 在选路前），
  目标链不重复计数。`nft -j list table` 计数解析只统计同时带 `dport` 匹配与转发动作
  （直接 `dnat`，或 `vmap` 里的 `goto`）的规则；目标链里的 dnat 规则没有 dport 匹配，
  自然不会被重复计入。解析同时兼容**旧表**（`vmap` 值里直接是 dnat verdict 的旧
  Agent 规则）与**新表**（vmap goto 目标链），升级过程中旧表仍能被正确读取。
- 域名目标在 apply 时解析（与单目标一致）；任一目标解析失败会让整条规则失败，绝不静默
  少发一个目标。重复地址去重后只保留一个 vmap 键。
- TCP / UDP 可以同端口混用：每条规则只生成所选协议的 vmap 行与对应协议的目标链
  （目标链内用 `meta l4proto tcp|udp` 区分）。
- 旧 Agent（协议 < 29）只认单目标：保存时返回
  `chain.nftables_multi_target_requires_agent_upgrade`，下发时整链 blocked，
  **绝不降级成单目标**（降级会让部分流量永远落到已删除/未升级的目标）。
- 能力探测：`nft list tables` 成功后还要用 `nft -c -f -` 跑一段
  `numgen`/`vmap goto`/`jhash` + 目标链探针；探针失败时规则状态里是
  “`nft -c` 语法探测失败”的可读错误，而不是进程崩溃。
- **DNAT 目标地址**：nftables 引擎不要用 `127.0.0.1` 作为转发目标——受
  `route_localnet=0` 限制，回环目标可能无法送达；请使用该机的非回环地址（内网/公网 IP）。

> The nftables engine can distribute new connections from one entry port across several
> targets (protocol 29). `round_robin`, `weighted` and `ip_hashed` are generated as a vmap
> (`numgen inc` / `numgen random` with weight ranges / `jhash ip saddr`, IPv6 uses
> `jhash ip6 saddr`) whose values are `goto target-chain`; the target chain then performs
> `meta l4proto tcp|udp dnat …`. nft 1.1.x (1.1.3 tested) rejects `dnat` inside vmap values,
> while `goto` works on both 1.0.6 and 1.1.3 and avoids `meta mark` pollution. Old agents that
> still emit vmap-with-dnat fail the probe on 1.1.3 and keep `nftables_available=false` until
> upgraded and reapplied.
> The `counter` lives on the selector rule (aggregated per listen port + protocol); target
> chains do not double count. `nft -j list table` parsing counts only rules that carry both a
> `dport` match and a forwarding action (direct `dnat`, or `goto` inside the vmap); target-chain
> dnat rules have no dport match and are ignored, and the parser accepts both legacy tables
> (dnat verdicts directly in the vmap) and new target-chain tables.
> `failover`, `lowest_latency` and `least_conn` are rejected with
> `chain.nftables_strategy_unsupported` because kernel DNAT has no health probes or
> connection counters. The target pool lives in a dedicated anonymous vmap; multi-target rules
> are split into `meta nfproto ipv4` / `ipv6` rules. Domains resolve at apply time, duplicate
> addresses are deduplicated, and any resolution failure fails the whole rule rather than
> silently dropping a target. Older agents (protocol < 29) are blocked at save and delivery
> with `chain.nftables_multi_target_requires_agent_upgrade`; the master never downgrades to a
> single target. Availability additionally requires an `nft -c` probe over
> `numgen`/`vmap goto`/`jhash` and target chains; a failed probe is reported as a readable rule
> error. Do not use `127.0.0.1` as an nftables DNAT target (`route_localnet=0` would block
> it); use a non-loopback address of the host.

### 链路延迟历史与每跳流量 / Chain latency history and per-hop traffic

`GET /api/v1/chains/{id}/latency?hours=24` 只返回 **跳与跳之间** 的成功探测：

| 字段 / Field | 含义 / Meaning |
|---|---|
| `ts` | 5 分钟桶的起点（Unix 秒）/ start of the 5-minute bucket (Unix seconds) |
| `seq` | **被探测的跳**（目标成员所在组的 seq）；入口组没有上一跳，不会有点 / the probed hop; the entry group has no previous hop |
| `server_id` | 被探测的成员；该桶有多个成员时，取中位数样本所属的成员 / the probed member; for a multi-member bucket, the member whose sample is the median |
| `latency_ms` | 该桶所有成员样本的中位数（偶数个取较低的中位数）/ median of all member samples in the bucket (lower median on ties) |

- `hours` 缺省 24，范围 1..168，非法值返回 400 `chain.latency_hours_invalid`；空数据返回
  `{"points":[]}`（不是 404/500）。
- 最后一跳 → 链目标的 RTT 不属于服务器间链路，不进入历史；它仍通过成员的
  `target_latency_ms` 实时展示。
- 样本保留 7 天；写入时顺带删除更早的行。同一 `(forward_id, target_server_id)` 30 秒内
  重复心跳只更新一行，因此一行/目标/30 秒是上限。
- 成员新增 `last_seen_at`（ISO8601 UTC 字符串，来自 `servers.last_seen_at`，从未心跳为
  `null`）与 `traffic_in` / `traffic_out`（累计字节）。**`null` 表示没有数据源，绝不等于 0**。

> The endpoint returns only successful hop-to-hop probes, bucketed into 5 minutes and aggregated
> with the median across members of the same hop. `hours` defaults to 24 and accepts 1..168;
> invalid values return 400 `chain.latency_hours_invalid`; no data returns `{"points":[]}`.
> The last-hop → chain-target RTT is not a server-to-server link and stays out of history (it is
> still exposed as `target_latency_ms`). Samples are retained for 7 days and purged on write; a
> repeat heartbeat within 30 seconds updates the existing row for the same
> `(forward_id, target_server_id)`. Members expose `last_seen_at` (ISO8601 UTC, null when the
> server has never checked in) and cumulative `traffic_in`/`traffic_out`; `null` means "no data
> source", never 0.

流量数据源 / Traffic data sources:

| 引擎 / Engine | `traffic_in` | `traffic_out` | 说明 / Notes |
|---|---|---|---|
| native | ✅ 累计字节 | ✅ 累计字节 | `copy_bidirectional` 双向计数；UDP-only 为 `null`；`both` 规则只统计 TCP 一半，UDP 数据报不计入 / counted in the TCP accept path; UDP-only is null; for `both` only the TCP half is counted |
| nftables | ✅ DNAT counter | `null` | 内核 counter 只看客户端 → 目标方向；表重建后从 0 重新累计 / kernel counters only see the DNAT direction and reset when the table is rebuilt |
| tunnel | ✅ 累计字节（TCP/UDP payload） | ✅ 累计字节（TCP/UDP payload） | 每个端点独立计数：入口 Dialer 计客户端侧，出口/中间跳 Listener 计目标侧（或下一跳）搬运；TCP 走 `copy_bidirectional` 字节流，UDP/QUIC 中继只计成功转发的 payload 字节（不含 QUIC/UDP/隧道封装，被拒/发送失败不计），两者方向一致并累加；多跳链路各规则只统计自己那一段，主控链计费只采样入口 forward id，不会重复计费 / per-endpoint counters: the entry Dialer counts the client side, the exit/middle Listener counts the target (or next-hop) side; TCP uses the `copy_bidirectional` byte stream and the UDP/QUIC relay counts only successfully forwarded payload bytes (no QUIC/UDP/tunnel headers; rejected or failed sends are not counted), in the same direction and summed with TCP; each multi-hop rule counts only its own segment, and chain billing samples only the entry forward id, so nothing is double billed |
| realm | ✅ nftables counter（需 root + nft） | ✅ nftables counter（需 root + nft） | Agent 用 generation 表（表名含规则哈希，规则带 rule id 哈希 comment）按规则身份统计 input（客户端→realm）/ output（realm→客户端）；表变化时先读旧 counters 结转，再原子创建新表并删除旧表，不重复追加、不翻倍，累计值在重建/重启后继续；没有 nft 或从未读到计数时为 `null`，绝不编造；计的是 IP 层字节（含协议头、重传）/ the Agent uses a generation table (rules hash in the table name, rule-id hash comments on rules) to count input (client→realm) and output (realm→client) by rule identity; before rebuilding it reads old counters and carries them over, then atomically creates the new table and deletes old ones without double-appending or doubling counters, so totals survive rebuilds and restarts; `null` when nft is unavailable or no counter was ever read, never fabricated; counts IP-layer bytes (headers, retransmits) |

> `tunnel` 的计数按端点累加，连接/目标断开后累计值保留到下一次心跳采样；`traffic_in` = 客户端 → 目标（上行），`traffic_out` = 目标 → 客户端（下行）。TCP 走 `copy_bidirectional` 的字节流；UDP/QUIC 中继只累计成功转发的 UDP payload 字节（`uplink`/`downlink`），在 `ForwardStatus` 里与 TCP 同方向相加，不再只留在独立的 `datagrams_in/out` 计数里。每跳只汇总本端的一份，多跳不重复计费。
>
> `tunnel` counters accumulate per endpoint and survive connection / target disconnects until the next heartbeat sample; `traffic_in` is client → target (uplink) and `traffic_out` is target → client (downlink). TCP uses the `copy_bidirectional` byte stream; the UDP/QUIC relay counts only successfully forwarded UDP payload bytes (`uplink`/`downlink`) and adds them in the same direction to TCP in `ForwardStatus`, instead of hiding them only in the separate `datagrams_in/out` counters. Each hop reports only its own side, so multi-hop chains are not double billed.

> realm 未安装时状态文案是「realm 未安装」，并且 `target_ok = false`（不是 `null`）：主控只有收到连续的 `Some(false)` 才累计 `forward_status.target_fail_count` 并判链路降级；写成 `null` 会被当成「未知」，界面会误显示为未降级。没有数据面（未安装 / 配置非法 / 启动失败 / 缺 transport）时 Agent 一律上报 `target_ok = Some(false)`，同时清空旧的目标探针与流量缓存。
>
> When realm is not installed the status says "realm 未安装" and `target_ok = false` (not `null`): the master only increments `forward_status.target_fail_count` and degrades a chain on consecutive `Some(false)`. A `null` would mean "unknown" and the UI would show it as not degraded. Whenever there is no data plane (not installed / invalid config / failed start / missing transport) the Agent reports `target_ok = Some(false)` and clears stale probe and traffic caches.

### 服务器分组 / Server groups

`servers.group_name` 是纯展示字段（迁移 `0039`），不参与鉴权或期望态下发。
写路径规则：先去首尾空白；空串 → `NULL`（未分组）；最长 32 个字符；拒绝换行、
制表符等控制字符。`PATCH /api/v1/servers/{id}` 不传该字段表示「不改」，
传空串表示「清空」。

> `servers.group_name` is presentation-only (migration `0039`) and never affects auth or
> desired-state dispatch. The write path trims surrounding whitespace, turns an empty string into
> `NULL` (ungrouped), limits names to 32 characters, and rejects control characters such as
> newlines and tabs. Omitting the field on `PATCH /api/v1/servers/{id}` means "leave unchanged";
> an empty string means "clear".

公开状态页的 `groups` 中具名分组按名称升序，未分组（`name: null`）固定最后；
`uptime_24h` 是组内各服务器 24h 可用率的算术平均，组内没有采样时为 `null`。

> On the public status page, named groups in `groups` are sorted by name and ungrouped servers (`name: null`) come last.
> `uptime_24h` is the arithmetic mean of the member servers' 24h uptimes; it is `null` when the
> group has no samples, never `0`.

### 服务器费用与到期（迁移 0061 / 0067）/ Server cost and expiry (migration 0061 / 0067)

写路径（创建与 PATCH `/api/v1/servers`）对费用与计费周期逐项校验，均为 400；错误文案中英双语，
`params` 至少带 `field` 与允许范围，前端词典可以直接插值：

| code | 中文 | English | params |
|---|---|---|---|
| `server.paid_until_invalid` | 到期日不合法：{value} 必须是在 {min} 到 {max} 之间真实存在的 YYYY-MM-DD 日期，或留空 | Invalid paid-until date: {value} must be a real YYYY-MM-DD date between {min} and {max}, or leave it empty | field, format, max, min, value |
| `server.price_cents_invalid` | 价格（分）不合法：{value} 超出 0-999999999，或留空 | Invalid price in cents: {value} is outside 0-999999999 (~10 million yuan), or leave it empty | field, max, min, value |
| `server.currency_invalid` | 币种不合法：{value} 必须是 3 位大写字母（例如 CNY / USD / EUR），或留空 | Invalid currency: {value} must be a 3-letter uppercase code (e.g. CNY / USD / EUR), or leave it empty | field, length, pattern, value |
| `server.billing_cycle_count_invalid` | 计费周期数量不合法：{value} 必须在 {min}-{max} 之间（1 个月到 1200 个月，即 100 年），或留空 | Invalid billing cycle count: {value} must be between {min} and {max} (1 month to 1200 months, i.e. 100 years), or leave it empty | field, max, min, value |
| `server.billing_cycle_unit_invalid` | 计费周期单位不合法：{value} 只能是 month / year / once，或留空 | Invalid billing cycle unit: {value} must be month, year or once, or leave it empty | allowed, field, value |
| `server.billing_cycle_once_count_invalid` | 一次性计费的周期数量必须是 1：当前为 {value} | A one-time billing cycle must use count 1: got {value} | allowed, field, unit, value |
| `server.billing_cycle_pair_incomplete` | 计费周期的数量与单位必须同时填写或同时留空：缺少 {missing} | Billing cycle count and unit must be provided together or both left empty: missing {missing} | field, missing, present |
| `server.billing_cycle_invalid` | 旧字段计费周期不合法：{value} 只能是 monthly / yearly / once，或留空 | Invalid legacy billing cycle: {value} must be monthly, yearly or once, or leave it empty | allowed, field, value |
| `server.billing_pair_incomplete` | 价格与币种必须同时填写或同时留空：缺少 {missing} | Price and currency must be provided together or both left empty: missing {missing} | missing |

规则 / Rules:

- `price_cents` 必须是 `0..=999_999_999` 的整数；`0` 是合法价格（免费），与 `null`（未填写）不同 /
  an integer within `0..=999_999_999`; `0` is a valid price, distinct from `null` (unfilled);
- `price_cents` 只接受**整数或 `null`**；空串 `""` 请改发 `null`（类型错误返回 422
  `request.invalid_json`，见上文）/ only an **integer or `null`**; send `null` instead of `""`
  (type errors return 422 `request.invalid_json`, see above);
- `currency` 恰好 3 位 ASCII 大写字母；小写不接受（与 `country_code` 一致）/ exactly three
  uppercase ASCII letters; lowercase is rejected, consistent with `country_code`;
- **`price_cents` 与 `currency` 必须成对**：同时有值或同时为空，否则 400
  `server.billing_pair_incomplete`，`params.missing` 指明缺哪个 / **`price_cents` and
  `currency` must be provided together** (both set or both empty), otherwise 400
  `server.billing_pair_incomplete` with `params.missing`;
- **`billing_cycle_count` 与 `billing_cycle_unit` 必须成对**：同时有值或同时为空，否则 400
  `server.billing_cycle_pair_incomplete`。数量是 `1..=1200` 的整数，单位是
  `month` / `year` / `once`；`unit = "once"` 时数量必须是 `1`（`2 + once` 返回 400
  `server.billing_cycle_once_count_invalid`，不做静默归一）/ count and unit must be
  provided together (both set or both empty), otherwise 400
  `server.billing_cycle_pair_incomplete`. Count is `1..=1200`, unit is
  `month` / `year` / `once`, and `once` requires count `1` (rejected, not silently
  normalized);
- 旧字段 `billing_cycle` 仍接受 `monthly` / `yearly` / `once` 作为**兼容输入**（映射成
  1 个对应单位）；新字段同时出现时以新字段为准。响应里的 `billing_cycle` 是派生值，
  3 个月 / 2 年这类新周期为 `null` / the legacy `billing_cycle` field is still accepted
  as a compatibility input (mapped to one unit); new fields take precedence. In responses
  `billing_cycle` is derived, so new cycles such as 3 months or 2 years are `null`;
- `paid_until` 必须是 `YYYY-MM-DD` 且日期真实存在，年份在 `1970-01-01`..=`2100-12-31`
  之间（`0000-01-01` / `9999-12-31` / `2026-02-30` 拒绝）/ a real calendar date in
  `YYYY-MM-DD` between `1970-01-01` and `2100-12-31` (`0000-01-01`, `9999-12-31` and
  `2026-02-30` are rejected);
- 到期日与计费周期可以独立填写；PATCH 不传 = 不改，`null` / 空串 = 清空；计费周期里
  任意一个字段显式传 `null` 会把数量与单位一起清空 / `paid_until` and the billing cycle
  may be set independently; omitting a field on PATCH leaves it unchanged,
  `null`/empty clears it, and an explicit `null` on either cycle field clears the pair;
- PATCH **只写本次携带的列**：合并后的快照只用于校验，不会拿整份快照覆盖所有列，所以并发部分
  更新不会互相抹掉，存量脏列也不会被无关 PATCH 清成 `NULL`。计费周期的三列（数量 / 单位 /
  派生旧列）作为一组写入 / PATCH **writes only the columns it carried**; the merged
  snapshot is for validation only, so concurrent partial updates do not overwrite each
  other and untouched legacy dirty columns are not nulled as a side effect. The cycle's
  three columns (count / unit / derived legacy value) are written as one group;
- 存量非法值在编辑时按「未填写」参与合并，避免一列脏数据卡住其它列 / legacy invalid values
  are merged as "unfilled" so one dirty column cannot block editing another;
- 读路径始终容错：值域非法按 `null` 处理；新列缺失 / 非法时回退旧列 `billing_cycle`
  按 1 个对应单位展示；列类型被写坏（如 TEXT 进 INTEGER 列）由迁移 `0062` 一次性修复 /
  reads stay tolerant: out-of-domain values read as `null`; when the new pair is missing
  or invalid the read path falls back to the legacy `billing_cycle` as one unit; wrong
  column storage classes are repaired once by migration `0062`.

**公开提示 / Public visibility：探针页 `/status` 无需登录；填写后价格与到期对所有人可见，
不想公开就不要填。The probe page `/status` is public; filled-in prices and expiry dates are
visible to everyone — leave them empty if you do not want that.**

## REALITY 私钥校验 / REALITY private key validation

节点创建与更新都在写入前校验 `privateKey`：必须是能解析成 32 字节的 base64 密钥；
缺失、空串或非法值直接 400，不会落库。`errors.node.reality_private_key_required` /
`errors.node.reality_private_key_invalid` 已同时加入 `web/src/i18n/zh-CN.ts` 与
`web/src/i18n/en.ts`。

Node create/update both validate `privateKey` before writing: it must be a base64 key that
decodes to 32 bytes. A missing, empty, or malformed value is rejected with 400 and never
reaches the database. Both `errors.node.reality_private_key_required` and
`errors.node.reality_private_key_invalid` exist in `web/src/i18n/zh-CN.ts` and
`web/src/i18n/en.ts`.

## 对外端口（NAT）/ Public-facing port (NAT)

`nodes.public_port` 与 `chain_groups.public_port` 都**只影响展示与订阅**，不改变监听：
Agent 仍然只按 `nodes.port` / `chain_group_members.listen_port` 监听。列为 `NULL` 时
行为与引入该字段前完全一致（订阅逐字节不变、链入口显示监听端口）。

| code | 中文 | English | params |
|---|---|---|---|
| `node.public_port_invalid` | 对外端口必须在 {min}-{max} 之间 | Public port must be between {min} and {max} | max, min |
| `node.public_port_conflict` | 对外端口 {public_port} 已被服务器「{server_name}」上的节点「{node_name}」占用 | Public port {public_port} is already used by node "{node_name}" on server "{server_name}" | address, node_id, node_name, node_tag, public_port, server_id, server_name |
| `chain.public_port_invalid` | 对外端口必须在 {min}-{max} 之间 | Public port must be between {min} and {max} | max, min |

- 取值必须在 `1..=65535`，否则 400 `node.public_port_invalid` / `chain.public_port_invalid`；
- 同一 `servers.address` 上，两个节点不能拥有相同的**显式** `public_port`，否则 400
  `node.public_port_conflict`，`params.server_name` 是冲突节点所属服务器名；
- `NULL` 表示「与本机监听端口相同」，属于各自主机的端口空间，本轮不与其它节点的
  显式对外端口比较；
- `chain_groups.public_port` 只对入口组（`seq = 0`）有意义，其它组传了也会被忽略。

> `nodes.public_port` and `chain_groups.public_port` are **presentation/subscription only**;
> the Agent keeps listening on `nodes.port` / `chain_group_members.listen_port`. A `NULL`
> column preserves the exact old behaviour (byte-identical subscriptions and the entry port
> shown as before). Values must be `1..=65535` (`node.public_port_invalid` /
> `chain.public_port_invalid`). On the same `servers.address`, two nodes may not share the
> same **explicit** `public_port` (`node.public_port_conflict`; `params.server_name` names the
> conflicting server). `NULL` means "same as this host's listen port" and is not compared
> across hosts. Only the entry group (`seq = 0`) uses `chain_groups.public_port`.

## 服务器允许端口与内网地址（迁移 0041）/ Allowed ports and internal address (migration 0041)

`servers` 新增三列描述允许端口集合：`port_start` / `port_end`（闭区间）与
`port_allow_json`（区间之外额外允许的端口，JSON 数组文本，默认 `'[]'`）。
允许集合 = `[port_start, port_end] ∪ port_allow`；三者都为空 = **不限制**，与
迁移前完全一致。`servers.internal_address` 是跳间寻址可用的内网地址，`NULL` = 未填写。

Migration `0041` adds three columns describing the allowed-port set: `port_start` /
`port_end` (inclusive range) and `port_allow_json` (extra ports outside the range, a
JSON array, default `'[]'`). Allowed = `[port_start, port_end] ∪ port_allow`; all
empty means **unrestricted**, exactly as before. `servers.internal_address` is the
optional private address used for hop-to-hop addressing (`NULL` = not configured).

写路径 / Write path:

- `port_start` / `port_end` 必须**同时**填写或同时留空；值在 `1..=65535`；`start > end`
  一律 400 `server.port_range_invalid`；
- `port_allow` 的每一项必须在 `1..=65535`，否则 400 `server.port_allow_invalid`；
  服务端保存前会去重升序，响应里以数组 `port_allow` 返回；
- `PATCH /api/v1/servers/{id}` 对四个字段都是三态：缺省 = 不改、`null` = 清空、
  值 = 覆盖；`internal_address` 去首尾空白，空串按清空处理；
- 端口策略只约束**写路径**。收紧策略不会自动改写已有节点/链；只有下次重新选择端口
  （节点改端口、链手填或自动分配端口）时才会被新策略拦下。

- `port_start` / `port_end` must be provided **together** or omitted together, be within
  `1..=65535`, and `start > end` is 400 `server.port_range_invalid`.
- Every `port_allow` entry must be within `1..=65535` (400 `server.port_allow_invalid`);
  entries are deduped and sorted on save and returned as the `port_allow` array.
- On `PATCH /api/v1/servers/{id}` all four fields are tri-state: omitted = unchanged,
  `null` = clear, value = replace. `internal_address` is trimmed and an empty string clears it.
- The policy only constrains the **write path**. Tightening it never rewrites existing
  nodes/chains; they are rejected the next time a port is selected again (node port
  change, manual chain port, or automatic chain allocation).

四处执行点 / Four enforcement points:

1. 节点创建/修改：`nodes.port` 必须在允许集合内，否则 400 `node.port_not_allowed`
   （参数 `port`、`server`）；越界端口仍优先报旧码 `node.port_invalid`。
2. 链的自动端口分配：从该服务器的允许集合里挑最小空闲端口；集合耗尽 400
   `chain.port_allowed_exhausted`；未配置集合时仍是 `20000..=29999`（`chain.port_pool_exhausted`）。
3. 链的手填端口（入口与中间跳）：不在允许集合内 400 `chain.port_not_allowed`。
4. 管理员独立转发：创建或实际更改 `listen_port` 时不在允许集合内 400
   `forward.port_not_allowed`；端口未变时只改目标 / 名字不会被收紧后的范围误伤。
   成员自助转发继续由端口分配器只在允许集合里挑端口。

1. Node create/update: `nodes.port` must be allowed (`node.port_not_allowed`, params
   `port` / `server`); out-of-range values keep the older `node.port_invalid` code.
2. Automatic chain allocation: picks the lowest free port from the server's allowed set
   and fails with `chain.port_allowed_exhausted`; without a policy the legacy
   `20000..=29999` pool and `chain.port_pool_exhausted` are unchanged.
3. Manually entered chain ports (entry and intermediate hops): `chain.port_not_allowed`.
4. Admin standalone forwards: creating one or actually changing `listen_port` outside the
   allowed set returns 400 `forward.port_not_allowed`; leaving the port unchanged while
   editing the target or name is not blocked by a tightened range. Member forwards keep
   choosing ports only from the allowed set through the allocator.

| code | 中文 | English | params |
|---|---|---|---|
| `server.port_range_invalid` | 端口范围不合法：起止必须同时填写、在 1-65535 之间，且起始不大于结束 | Invalid port range: start and end must be provided together, both within 1-65535, and start must not exceed end | end, max, min, start |
| `server.port_allow_invalid` | 额外允许的端口必须是 1-65535 的整数 | Additional allowed ports must be integers between 1 and 65535 | max, min, port |
| `node.port_not_allowed` | 端口 {port} 不在服务器「{server}」允许的范围内 | Port {port} is not allowed on server "{server}" | port, server |
| `chain.port_not_allowed` | 端口 {port} 不在服务器「{server}」允许的范围内 | Port {port} is not allowed on server "{server}" | port, server |
| `forward.port_not_allowed` | 端口 {port} 不在服务器「{server}」允许的范围内 | Port {port} is not allowed on server "{server}" | port, server |
| `chain.port_allowed_exhausted` | 服务器「{server}」允许的端口都已占用；请先释放端口，或为该跳手动填写允许范围内的端口 | Every port allowed on server "{server}" is in use; free one or provide an allowed port manually | server, server_id |
| `chain.internal_address_missing` | 服务器「{server}」还没有填写内网地址，无法使用内网地址转发 | Server "{server}" has no internal address, so internal-address forwarding cannot be used | server |

### 跳间内网地址 / Hop-to-hop internal address

`chain_groups.use_internal_address INTEGER NOT NULL DEFAULT 0` 是**每组一个开关**
（迁移 0041）。语义：**该组被上一跳寻址时，使用该组成员的
`servers.internal_address` 替代公网 `address`**。因此校验对象是该组自己的成员：
任一成员没有内网地址 → 保存链 400 `chain.internal_address_missing`（参数
`server` / `server_id` / `seq`），不会静默回退公网。入口组（`seq = 0`）没有上一跳，
开关保存后不产生任何地址变化（前端可以禁用该开关）。默认 `false` 时下发结果与
升级前逐字节一致。

`chain_groups.use_internal_address INTEGER NOT NULL DEFAULT 0` is a **per-group**
switch (migration `0041`). Semantics: when the previous hop addresses this group, the
group members' `servers.internal_address` replaces their public `address`. Validation
therefore covers the group's own members: if any member has no internal address the
chain save fails with 400 `chain.internal_address_missing` (params `server` /
`server_id` / `seq`) instead of silently falling back to the public address. The entry
group (`seq = 0`) has no previous hop, so its switch has no routing effect after save
(the UI may disable it). With the default `false` the dispatched state is byte-identical
to before this change.

推导示例 / Derived target example (2 hops, group `seq = 1` has the switch on and its
member server has `internal_address = 10.9.0.2`):

```json
{
  "id": "chain-<chain_id>-0",
  "listen_port": 5101,
  "target_host": "10.9.0.2",
  "target_port": 5102,
  "targets": []
}
```

多成员组会把 `targets` 里每个成员的 `host` 都换成各自的内网地址 / For multi-member
groups every entry in `targets` uses that member's own internal address.

下发时的兜底 / Dispatch guard: if the internal address disappears later (manual DB
edit / cleared server field), the chain is treated as **blocked** (`blocked_reason` /
`chain.internal_address_missing`) and the desired state skips the whole chain — it is
never rendered with the public address.

## 网卡绑定（迁移 0042）/ NIC pinning (migration 0042)

`servers.nic_name TEXT NULL` 限定服务器从某块网卡出入流量（`NULL` = 不限制，旧行为）。
`servers.interfaces_json TEXT NOT NULL DEFAULT '[]'` 保存 Agent 最近一次心跳上报的
网卡列表（JSON 数组，地址不带 CIDR）。

Migration `0042` adds `servers.nic_name` (NULL = unrestricted, the old behaviour) and
`servers.interfaces_json` (the most recent agent-reported NIC list, a JSON array with
bare IPs, no CIDR).

写路径 / Write path:

- 创建与 `PATCH /api/v1/servers/{id}` 都接受 `nic_name`；`null` / 空串 = 不限制；
- 服务器最近上报过网卡列表（包括上报为空列表）→ `nic_name` 必须命中，否则 400
  `server.nic_name_not_found`（参数 `nic`、`interfaces`）；上报为空表示「当前没有
  可用网卡」，任何选择都不成立；
- 从未上报（新服务器 / 离线 / 旧 Agent）→ **允许保存**，响应里带
  `nic_unverified: true`，提示前端「网卡尚未验证」；
- 响应里的 `nic_unverified` 表示「该服务器**从未**上报过网卡」，与是否选择网卡无关：
  - 从未上报 → `interfaces: []`、`nic_unverified: true`（前端提示「尚未上报网卡」）；
  - 上报过但没有网卡 → `interfaces: []`、`nic_unverified: false`（前端显示无可用网卡）；
  - 上报过且有网卡 → `interfaces: [...]`、`nic_unverified: false`。
- 下发时期望态按网卡地址注入：每个节点入站 `listen` 从 `0.0.0.0` 改成网卡地址，
  每个出站写 `streamSettings.sockopt.sendThrough`；链路/隧道/转发的入口监听也
  换成网卡地址。网卡不存在或没有可用地址（只有 `0.0.0.0` / link-local）→
  400 `server.nic_address_unavailable`，**该服务器整台不下发**，绝不回退 `0.0.0.0`。
- `nic_name` 为 `NULL` 时不下发任何新字段，Xray 配置与升级前逐字节一致。
- **网卡变化 / 阻断恢复**：心跳在落库前比较旧 `interfaces_json` 与
  `interfaces_reported_at`；仅当值实际变化且服务器选择了网卡或有启用的节点 /
  转发 / 链成员时，标脏并立即重新渲染下发一次（版本号 +1，成功发出 `Desired`），
  无变化的心跳不重复 bump。`server.nic_address_unavailable` 的失败会以
  `[server.nic_address_unavailable]` 标记落库：后续心跳带来可用网卡时立即恢复；
  周期自愈按退避重试；5 分钟对账也会复查 `nic_name` 服务器（node-only 同样覆盖），
  渲染成功后标脏重发。心跳每次只处理真正变化的网卡列表，避免噪声版本。

- `create` and `PATCH /api/v1/servers/{id}` accept `nic_name`; `null` / empty =
  unrestricted. Once the server has reported interfaces (including an empty list), the
  name must match (400 `server.nic_name_not_found`, params `nic` / `interfaces`); an
  empty report means "no usable NIC", so every selection is rejected.
- `nic_unverified` means the server has **never** reported interfaces, independent of
  whether a NIC is selected: never reported → `interfaces: []` +
  `nic_unverified: true`; reported but empty → `[]` + `false`; reported with NICs →
  `[...]` + `false`.
- Dispatch pins the server to that NIC: every node inbound `listen` changes from
  `0.0.0.0` to the NIC address, every outbound gets
  `streamSettings.sockopt.sendThrough`, and chain/tunnel/forward listeners use the NIC
  address too. A missing NIC or one without a usable address (only `0.0.0.0` /
  link-local) is 400 `server.nic_address_unavailable` and the whole server is **not
  dispatched**; there is no `0.0.0.0` fallback.
- With `nic_name` NULL no new field is emitted: the Xray config is byte-identical
  to before this change (covered by a golden test).
- **NIC change / blocked recovery.** Before persisting a heartbeat the master
  compares the old `interfaces_json` / `interfaces_reported_at`; only when the
  value actually changed and the server selects a NIC or has enabled nodes /
  forwards / chain members does it mark the server dirty and immediately
  re-render/publish once (config version +1, a `Desired` message is sent).
  Unchanged heartbeats never bump the version. `server.nic_address_unavailable`
  failures are stored with a `[server.nic_address_unavailable]` marker so the
  periodic self-heal can retry them with backoff; a later heartbeat with usable
  interfaces, or the 5-minute reconcile (which re-checks `nic_name` servers,
  including node-only ones), marks and republishes the server once rendering
  succeeds.

| code | 中文 | English | params |
|---|---|---|---|
| `server.nic_name_not_found` | 网卡「{nic}」不在服务器最近上报的网卡列表中 | NIC "{nic}" is not in the server's most recently reported interface list | interfaces, nic |
| `server.nic_address_unavailable` | 无法按网卡下发该服务器（未上报 / 网卡不存在 / 没有可用地址，不会回退 0.0.0.0） | The server cannot be dispatched with this NIC (not reported / missing / no usable address; no 0.0.0.0 fallback) | — |

## 概览页批量操作（中英对照）/ Overview batch actions

三个批量操作都要求管理员权限。`batch_renew` 只处理 `status = active` 且
`expires_at <= now` 的实例，新的到期时间从**当前时间**起算；`event.cleanup`
按 `created_at` 删除指定天数以前的记录，`days = null` 表示全部；
`batch-disable-over-quota` 把当前超额的账号 `users.status` 改成 `disabled`。

`batch-disable-over-quota` 的「超额」口径复用断流判定：账户总额度非空且
`used_bytes >= quota_bytes`，或存在一张 `status = active`、未过期、生效额度 > 0
且 `used_bytes >= 额度` 的套餐实例（额度 0 = 不限，已过期实例属于 expired，
不算超额）；**并且该用户名下没有任何可用实例**（按 `package_status_at` 口径：
原始 active、未过期、额度为 0 / 不限或用未达额度）。旧卡用尽但还有一张可用
新卡、或账户额度超限但仍有有效订阅的用户会被保留。只命中 `status <> 'disabled'`
的账号，因此重复 / 并发执行是幂等的，返回实际改动人数。
停用复用现有 `users.status` 语义：`authorization::eligible_pairs` 只注入
`status = 'active'` 的用户，状态落库后沿用同一条期望态渲染 / 下发路径移除节点
凭据（与手动停用用户相同，没有第二套撤销机制）；停用后需要手动重新启用。

All three are admin-only. `batch_renew` only touches instances with
`status = active` and `expires_at <= now`, and the new expiry is based on **now**;
`event.cleanup` deletes records whose `created_at` is older than the given number
of days, and `days = null` means "all"; `batch-disable-over-quota` flips the
`users.status` of currently over-quota accounts to `disabled`.

The over-quota rule reuses the enforcement criterion: the account quota is set and
`used_bytes >= quota_bytes`, or an instance with `status = active`, not expired, a
positive effective quota and `used_bytes >= quota` exists (quota 0 = unlimited;
expired instances are "expired", not "over quota"); **and no usable instance
remains** for that user under `package_status_at` (raw active, not expired,
unlimited or used below its quota). A user with an exhausted old card plus a
usable new card, or an exceeded account quota but a valid subscription, is kept.
Only accounts with `status <> 'disabled'` are matched, so repeated or concurrent
calls are idempotent and the response reports the number actually changed.
Disabling reuses the existing `users.status`
semantics: `authorization::eligible_pairs` only injects `status = 'active'` users,
so after the write the same desired-state render / dispatch path removes node
credentials (identical to disabling a user by hand; there is no second revocation
mechanism). Re-enabling is manual.

| code | 中文 | English | params |
|---|---|---|---|
| `package_instance.batch_renew_days_invalid` | 续期天数必须在 {min}-{max} 天之间 | Renewal days must be between {min} and {max} | max, min |
| `event.cleanup_days_invalid` | 清理天数必须在 {min}-{max} 天之间，或选择全部 | Cleanup days must be between {min} and {max}, or choose all | max, min |

接口 / Endpoints:

- `POST /api/v1/user-packages/batch-renew`，body `{ "days": 1..365 }`，返回 `{ "updated": n }`；
  审计动作 `package_instance.batch_renew`，detail `{ days, updated }`。
- `POST /api/v1/enforcement/events/cleanup`，body `{ "days": 1..3650 | null }`（缺省 = null = 全部），
  返回 `{ "deleted": n }`；审计动作 `event.cleanup`，detail `{ days, deleted }`。
- `GET /api/v1/users/over-quota/count`，返回 `{ "count": n }`：批量停用对话框的预检人数，
  只读，不写审计。
- `POST /api/v1/users/batch-disable-over-quota`，body `{}`，返回 `{ "disabled": n }`
  （没有超额用户时 `200 { "disabled": 0 }`）；审计动作 `user.bulk_disable_over_quota`，
  detail `{ disabled, threshold }`，只有数量与判定阈值，不含用户名 / 用户 id。
- `GET /api/v1/users/over-quota/count` returns `{ "count": n }`: the pre-check count
  for the bulk-disable dialog. Read-only, no audit entry.
- `POST /api/v1/users/batch-disable-over-quota` with body `{}` returns
  `{ "disabled": n }` (`200 { "disabled": 0 }` when nobody is over quota). Audit
  action `user.bulk_disable_over_quota`, detail `{ disabled, threshold }`, which
  only carries the count and the threshold and never usernames or user ids.

## 用户自助转发（迁移 0044）/ User self-service forwarding

用户只能管理 `owner_user_id = 会话用户` 的转发。条数取**生效中套餐**的
`forward_limit` 最大值（无套餐 = 0，多套餐不累加）；目标服务器必须同时出现在
「`forward_limit > 0` 且生效中」的套餐 `package_forward_servers` 并集里。
保存套餐时，`forward_limit > 0` 且白名单为空会被 400
`package.forward_servers_required` 拒绝；历史数据不迁移，只在下一次修改转发字段
时要求补齐（`/me/summary` 用 `forward_servers_reason` 解释空态）。
监听端口由服务器端口策略自动分配，请求里带 `listen_port` 会被忽略。
端口池耗尽时复用链的分配错误码：不限制时是 `chain.port_pool_exhausted`，
有范围/白名单时是 `chain.port_allowed_exhausted`。

Users may only manage forwards whose `owner_user_id` equals the session user.
The quota is the **maximum** `forward_limit` among active packages (no package = 0;
multiple packages do not stack), and the target server must be in the union of the
`package_forward_servers` of active packages with `forward_limit > 0`. Saving a
package with `forward_limit > 0` and an empty whitelist is rejected with 400
`package.forward_servers_required`. Legacy rows are not migrated; the next edit that
touches a forwarding field must supply a server (`/me/summary` explains the empty
state via `forward_servers_reason`). The listen
port is allocated by the server port policy and any client-supplied `listen_port`
is ignored. Port-pool exhaustion reuses the chain allocation codes:
`chain.port_pool_exhausted` without a policy, `chain.port_allowed_exhausted` with one.

| code | 中文 | English | params |
|---|---|---|---|
| `me.forward_quota_exceeded` | 转发规则数量已达套餐上限（{used}/{limit}）；limit = 0 表示当前套餐未开通 | Forward quota reached ({used}/{limit}); limit = 0 means the current package does not allow forwarding | limit, used |
| `me.forward_server_not_allowed` | 当前套餐不允许在服务器「{server_name}」上创建转发 | The current package does not allow forwarding on server "{server_name}" | server_id, server_name |
| `me.forward_not_found` | 转发规则不存在（不存在或不属于当前用户） | Forward not found (missing or not owned by the current user) | — |
| `me.forward_count_traffic_required` | 成员自助转发必须计入套餐流量，不能关闭计费 | Member-created forwards must keep traffic metering enabled | — |
| `package.forward_limit_invalid` | 自助转发条数不能为负数（0 表示不允许） | Forward limit must not be negative (0 means not allowed) | min |
| `package.forward_servers_required` | 自助转发条数为 {forward_limit} 时必须至少授权一台服务器 | A positive forward limit ({forward_limit}) requires at least one authorized server | forward_limit, min_servers |
| `package.forward_server_invalid` | 服务器 id 不能为空 | Server id must not be empty | — |
| `package.forward_server_not_found` | 服务器不存在：{server_ids} | Server not found: {server_ids} | server_ids |

接口 / Endpoints:

- `GET /api/v1/me/summary` 顶层带 `forward_limit`、`forward_servers: [{ id, name }]`
  与 `forward_servers_reason`：服务器列表与创建接口用**同一份额度快照**（生效中且
  `forward_limit > 0` 的套餐白名单并集、去重、按名称排序）。列表为空时原因码是
  `package.forward_servers_empty`（条数 > 0 但没有可用服务器，含历史数据）或
  `package.forward_limit_zero`（无生效套餐 / 条数 0）；有服务器时为 `null`。
  前端据此渲染下拉并解释空态。
- `GET /api/v1/me/summary` exposes `forward_limit`, `forward_servers: [{ id, name }]`
  and `forward_servers_reason`. The list uses the same allowance snapshot as
  creation (union of active packages with `forward_limit > 0`, de-duplicated, sorted
  by name). When empty, the reason is `package.forward_servers_empty` (positive quota
  but no usable server, including legacy rows) or `package.forward_limit_zero` (no
  active package / zero quota); it is `null` when at least one server is available.
  The frontend uses it to render the picker and explain the empty state.
- `GET /api/v1/me/forwards` → `{ items: [...], quota: { limit, used } }`；
  每项在转发字段之外带 `server_name`、`server_address`、`entry_address`（`地址:端口`）。
- `POST /api/v1/me/forwards`，body `{ server_id, target_host, target_port, protocol?, count_traffic? }`：
  `protocol` 缺省 `tcp`，允许 `tcp` / `both`；`udp` 仍受 Agent 能力门禁
  （`forward.protocol_requires_agent_upgrade`）。`count_traffic` 可省略（默认
  `true`）或显式传 `true`；传 `false` 返回 400 `me.forward_count_traffic_required`。
  返回 `{ forward, quota }`。
- `PATCH /api/v1/me/forwards/{id}`，body `{ enabled?, count_traffic? }`；
  成员不能关闭计费（`false` 返回 400 `me.forward_count_traffic_required`），
  只能用 `true` 打开历史遗留的不计费规则。管理员走管理端接口可自由切换。
- `DELETE /api/v1/me/forwards/{id}` → `{ ok: true }`。
- 越权修改/删除别人的规则返回 **404 `me.forward_not_found`**，不返回 403：
  避免用错误码枚举他人规则 id。
- 审计动作 `user_forward.create` / `user_forward.delete`，`target` 是转发 id，
  `detail` 只含 `forward_id`、`server_id`、`server_name`、`listen_port`、
  `target_host`、`target_port`、`protocol`，**不含用户名/邮箱**。

## 链模板与用户自助建链（迁移 0046）/ Chain templates and user self-service chains

管理员先定义链模板（跳 / 引擎 / 加密方式），用户在套餐授权范围内选模板并填写
`target_host` / `target_port`；入口端口默认由服务器端口策略自动分配，也可以在创建时
指定 `entry_port`（只覆盖第一跳，见下节）。
模板组里的服务器必须真实存在；模板**不携带证书**，因此 `transport = tls` 在模板层
直接拒绝（realm 的跳间 TLS 每跳都需要证书，模板无法展开成合法链）。

Administrators define chain templates (hops / engine / security) first; users pick an
authorized template and supply `target_host` / `target_port` (optionally `entry_port`).
By default the entry port is allocated by the server port policy; when supplied it
must be `1..=65535` and inside that policy, and it only overrides the first hop. Every
server referenced by the template must exist. Templates carry **no certificates**, so
`transport = tls` is rejected at the template level (realm hop TLS needs a certificate
on every hop and could never be expanded from a template).

| code | 中文 | English | params |
|---|---|---|---|
| `me.chain_quota_exceeded` | 链路数量已达套餐上限（{used}/{limit}）；limit = 0 表示当前套餐未开通 | Chain quota reached ({used}/{limit}); limit = 0 means the package does not allow chains | limit, used |
| `me.chain_template_not_allowed` | 当前套餐不允许使用链模板「{template_name}」 | The current package does not allow chain template "{template_name}" | template_id, template_name（未授权分支的 template_name 回落为请求里的 id，避免枚举） |
| `me.chain_not_found` | 链路不存在（不存在或不属于当前用户） | Chain not found (missing or not owned by the current user) | — |
| `chain_template.not_found` | 链模板不存在 | Chain template not found | — |
| `chain_template.name_required` | 链模板名称不能为空 | Chain template name is required | — |
| `chain_template.name_too_long` | 链模板名称最多 {max} 个字符 | Chain template name must be at most {max} characters | max |
| `chain_template.groups_invalid` | 链模板的组配置无效 | The chain template groups are invalid | reason |
| `chain_template.server_required` | 第 {seq} 跳的服务器不能为空 | Hop {seq} must include a server | seq |
| `chain_template.server_not_found` | 服务器不存在：{server_ids} | Server not found: {server_ids} | server_ids |
| `chain_template.transport_unsupported` | 链模板不支持跳间加密（模板不携带证书） | Chain templates cannot enable hop TLS (no certificates) | — |
| `chain_template.security_requires_tunnel` | 只有 tunnel 引擎的链模板才能使用 noise 安全模式 | Only tunnel templates can use the noise security mode | engine, security |
| `package.chain_limit_invalid` | 自助建链条数不能为负数（0 表示不允许） | Chain limit must not be negative (0 means not allowed) | min |
| `package.chain_template_invalid` | 链模板 id 不能为空 | Template id must not be empty | — |
| `package.chain_template_not_found` | 链模板不存在：{template_ids} | Chain template not found: {template_ids} | template_ids |

引擎 / 安全模式 / 协议组合复用链既有错误码：`forward.engine_invalid`、
`chain.tunnel_security_invalid`、`chain.transport_invalid`、`chain.protocol_invalid`、
`chain.hop_count_invalid`、`chain.group_member_count_invalid`、`chain.strategy_invalid`、
`chain.duplicate_server`、`chain.duplicate_group_member`、
`chain.nftables_strategy_unsupported`、`chain.tunnel_*`。端口耗尽复用 `chain.port_pool_exhausted` / `chain.port_allowed_exhausted`。

Engine / security / protocol combinations reuse the existing chain codes listed above.
Port exhaustion reuses `chain.port_pool_exhausted` / `chain.port_allowed_exhausted`.

接口 / Endpoints:

- 管理员：`GET/POST /api/v1/chain-templates`、`PATCH/DELETE /api/v1/chain-templates/{id}`；
  审计动作 `chain_template.create` / `chain_template.update` / `chain_template.delete`。
- 用户：`GET /api/v1/me/chain-templates`（启用中 + 生效套餐白名单，带服务器名与
  `quota{limit,used}`）、`GET/POST /api/v1/me/chains`、`DELETE /api/v1/me/chains/{id}`。
- 套餐创建/更新接受 `chain_limit` 与 `chain_template_ids: string[]`（全量替换）。
- `POST /api/v1/me/chains` body `{ template_id, entry_port?, target_host, target_port }`，
  返回 `{ chain, quota }`；越权访问别人的链一律 **404 `me.chain_not_found`**。
- 管理员 `POST /api/v1/chains` 另接受 `{ template_id, entry_port?, name?,
  target_host, target_port }`（与 `groups` / `hops` 互斥），模板的引擎 / 协议 /
  安全模式直接沿用。
- 审计 `user_chain.create` / `user_chain.delete`，detail 只含链路事实，不含用户名/邮箱。
- 管理员 `GET /api/v1/chains` 仍返回全部链，并新增 `source`（`admin` / `user`）、
  `owner_user_id`、`template_id`，用户链不会被误认为是管理员手建的链。

See `docs/CHAIN-TEMPLATES.md` for the full contract and the creation flow.

## 写路径 apply / 监听端口唯一性 / 规则策略（第七轮）/ Write-path apply, listen-port uniqueness and rule policies (round 7)

| code | 中文 | English | params |
|---|---|---|---|
| `node.port_conflict` | 服务器「{server_name}」的监听端口 {port} 已被节点「{node_name}」（tag {node_tag}，{protocol}）占用 | Listen port {port} on server "{server_name}" is already used by node "{node_name}" (tag {node_tag}, {protocol}) | port, protocol, server_id, server_name, node_id, node_name, node_tag |
| `node.port_reserved` | 端口 {port} 是保留端口（API {api_port} / SSH {sshd_port}），不能用于节点监听 | Port {port} is reserved (API {api_port} / SSH {sshd_port}) and cannot be used for a node listener | port, api_port, sshd_port |
| `node.port_conflict_forward` | 服务器「{server_name}」的监听端口 {port} 已被转发规则「{forward_name}」占用 | Listen port {port} on server "{server_name}" is already used by forward rule "{forward_name}" | port, server_id, server_name, forward_id, forward_name |
| `node.port_conflict_chain` | 服务器「{server_name}」的监听端口 {port} 已被链「{chain_name}」第 {seq} 组占用 | Listen port {port} on server "{server_name}" is already used by group {seq} of chain "{chain_name}" | port, server_id, server_name, chain_id, chain_name, seq |
| `node.apply_failed` | 节点「{node_name}」所在的服务器「{server_name}」配置应用失败：{error} | Server "{server_name}" failed to apply the config for node "{node_name}": {error} | node_id, node_name, server_id, server_name, status, error |
| `apply.failed` | 配置已保存，但应用失败：{apply_error} | Configuration saved but applying it failed: {apply_error} | server_id, server_name, version, status, apply_error |
| `write_tx.closed` | 写事务队列已关闭，请稍后重试 | The write transaction queue is closed; please try again | — |
| `apply.render_failed` | 准备下发的配置失败：{error} | Failed to prepare the configuration to apply: {error} | error |
| `rule_template.rule_invalid` | 第 {index} 条规则语法不合法：{rule}（示例：DOMAIN-SUFFIX,example.com,PROXY 或 MATCH,PROXY） | Rule {index} is not valid syntax: {rule} (examples: DOMAIN-SUFFIX,example.com,PROXY or MATCH,PROXY) | index, rule |
| `rule_template.unknown_policy` | 第 {index} 条规则引用了未知策略「{policy}」：请使用内置策略（PROXY / DIRECT / REJECT 等）或订阅模板里定义的分组名 | Rule {index} uses unknown policy "{policy}": use a built-in policy (PROXY / DIRECT / REJECT, etc.) or a group name defined by a subscription template | index, policy, rule |

### 监听端口唯一性 / Listen-port uniqueness

唯一性口径是**同一服务器上的入站监听端口**（`nodes.port`），与协议 / 传输 / 安全层无关：
两台入站不能监听同一端口，重复创建 / 更新返回 400 `node.port_conflict`（PATCH 排除
节点自身）。Xray API（10085）与 SSH（22）固定保留端口返回 400 `node.port_reserved`。
检查同时覆盖会真实监听该端口的其它类型：其它节点（含停用）、独立转发
规则 `forwards.listen_port`（含停用）与链成员 `chain_group_members.listen_port`。
订阅里的对外端口 `public_port` 是另一个维度：它按服务器公网地址（`servers.address`）
独立校验 `node.public_port_conflict`。客户端（订阅使用方）自身没有「端口」概念；
订阅里看到的端口来自节点 `public_port ?? port`，所以两个节点在订阅里显示同一端口
当且仅当它们的入站端口相同（已拒绝）或显式对外端口冲突（已拒绝）。同一
`(server_id, port)` 的节点唯一性还有 DB 唯一索引兜底（迁移 0093，索引
`idx_nodes_server_port`，覆盖停用节点）；历史重复行先整行归档到
`_migration_0093_node_port_duplicates`（优先保留启用中的行，其次最早插入）再建索引。
并发写入撞索引时同样返回 400 `node.port_conflict`，不会变成 500。

English: uniqueness is judged by the **inbound listen port on the same server**
(`nodes.port`), regardless of protocol / transport / security. Two inbounds cannot
listen on the same port; duplicate create/update returns 400 `node.port_conflict`
(PATCH excludes the node itself). The check also covers every other listener on
that server: other nodes (including disabled), `forwards.listen_port` (including
disabled) and `chain_group_members.listen_port`. The subscription-facing
`public_port` is a separate dimension, validated per `servers.address`
(`node.public_port_conflict`). Subscription clients have no port of their own;
their displayed port is `public_port ?? port`, so two subscription entries can
never advertise the same port on the same host without being rejected. Node
uniqueness also has a DB unique index (migration 0093, `idx_nodes_server_port`,
including disabled rows): historical duplicates are archived whole into
`_migration_0093_node_port_duplicates` (enabled row first, then earliest row)
before the index is created, and a concurrent unique violation is translated to
400 `node.port_conflict` rather than 500.

### 保存即下发与失败语义 / Save-triggers-apply and failure semantics

节点、出站、路由、forward 与 chain 保存后都走同一条「保存即下发」路径：同一服务器在 2.5 秒窗口
（`PIERWAVE_WRITE_APPLY_DEBOUNCE_MS`）内的连续写入合并成一次 apply（chain 的所有受影响服务器一起入队）。手动「应用
配置」立即触发，并会立即消费仍在窗口里的待处理批次。写接口响应新增
`applied`（只有 Agent 回报 `ok` 且版本匹配才为 true）、`apply_pending`、
`config_version`、`warnings`、`apply_status`，失败时可能带 `apply_error`。
**第十二轮起：写入已提交后不再把 apply 失败报成写失败。** Agent 回报 `failed` /
`partial`、渲染失败（`server.nic_address_unavailable` / `apply.render_failed`）、
base 解析失败等一律返回 **200 + `applied=false`**，失败原因在 `apply_error`
（`params.apply_error` 是原样 `ApplyResult.error`，包含 xray 校验 / 启动 /
健康检查的 stderr 与最近日志详情）与 `apply_failures[]` 中；否则调用方会以为
节点没创建 / 没删除而重试（重复创建或再次删除得到 404）。失败批次仍保留脏标记并
自动重试（最多 1 次）；尚无 Agent ACK（离线 / 超时）时返回 200 +
`applied=false, apply_pending=true`，前端显示未确认提示而不是「保存成功」。节点列表
在所属服务器最近一次 `apply_status` 为 `failed` / `partial` 时给出独立的
`node.apply_failed` 问题标记（`params.node_name` / `server_name` / `error`，
前端用 destructive 徽标与「配置有误，已跳过」区分）。尚无 Agent ACK 时的
`apply_pending` 前端会持续轮询服务器列表到该版本成功 / 失败 / 30 秒前端超时；
失败显示红框与原始错误，提示里的自动重试明确为最多 1 次。订阅渲染会跳过
`apply_status` 为 `failed` / `partial` 的服务器上的节点；`apply_status` 为 `NULL`
（从未上报，兼容旧 Agent）或 `ok` 时保留——订阅不会再把「已保存但服务器没监听」
的节点当成正常可连节点。

删除节点时同一事务清理 `inbound_tag` 指向该节点的路由规则（不能留下永远匹配不到
的悬空规则，否则它引用的出站还会因 `outbound.in_use` 无法删除）。删除套餐前在同一
写事务里检查 `user_packages` 引用与 `pending` / `paid` 未完成订单；有未完成订单
返回 400 `package.open_orders`，不能先删套餐再把订单卡在 paid（`fulfill` 只能返回
`order.package_unavailable`，而 paid 订单又不能再取消）。删除服务器还会检查链模板
`groups_json` 与已停用链的 `disabled_groups_json`（`server.in_use_by_chain_template`
/ `server.in_use_by_chain_snapshot`），因为这两处 JSON 引用没有外键保护。

English: node, outbound, routing-rule, forward and chain writes all use the same
save-triggers-apply path (all affected servers of a chain are enqueued together): writes to one server inside a 2.5-second window
(`PIERWAVE_WRITE_APPLY_DEBOUNCE_MS`) coalesce into a single apply. Manual "Apply
config" still triggers immediately and consumes any batch still waiting in the
window. Write responses add `applied` (true only when the Agent reports `ok` for
that version), `apply_pending`, `config_version`, `warnings`, `apply_status`, and
**Since round 12, an apply failure after the database write is committed is
never reported as a write failure.** A failed / partial Agent result, a render
failure (`server.nic_address_unavailable`, `apply.render_failed`) or a base URL
resolution failure all return **200 + `applied=false`**, with `apply_error`
(and `params.apply_error` equal to the raw `ApplyResult.error`, including the
xray validation / start / health-check stderr and recent log details) plus
`apply_failures[]`. Otherwise callers believe the node was not created / deleted
and retry (duplicate create or a 404 second delete). Failed batches keep the
dirty flag and retry automatically (at most once).
Without an Agent ACK (offline / timeout) the API returns 200 with
`applied=false, apply_pending=true`; the UI shows an unconfirmed notice instead of
"Saved". Node rows get a distinct `node.apply_failed` problem (with `params.node_name` /
`server_name` / raw `error`) rendered as a destructive badge, not the generic
"configuration issue, skipped" wording. While the write response is
`apply_pending`, the UI polls the server list until that version succeeds / fails
or a 30-second UI timeout, shows the red error box on failure, and states the
automatic retry limit of 1 explicitly.
Subscription rendering skips nodes on servers whose `apply_status` is `failed` /
`partial`; `NULL` (never reported, for old Agents) and `ok` are kept, so a saved
but not-listening node is never shown as a normal connectable node.

Deleting a node removes routing rules whose `inbound_tag` targets it in the same
transaction; a dangling rule can never match traffic and keeps its outbound
undeletable through `outbound.in_use`. Deleting a package checks both
`user_packages` references and `pending` / `paid` open orders inside the same
write transaction; open orders return 400 `package.open_orders` so an order is
never stranded in `paid` (where `fulfill` returns `order.package_unavailable`
and cancellation is no longer allowed). Deleting a server also checks chain
template `groups_json` and disabled-chain `disabled_groups_json`
(`server.in_use_by_chain_template` / `server.in_use_by_chain_snapshot`), since
those JSON references have no foreign-key protection.

第十轮补充：`node.apply_failed` 只在能从 `ApplyResult.error` 确定对应节点时出现
（端口、inbound tag 或完整节点名）；无法确定（如普通健康检查失败）时不给任何节点
加标记，只保留服务器级 `apply_status=failed` / `apply_error`。管理员界面会去掉
`[agent.apply.early]` / `[agent.apply.port_preflight]` 等内部标记与「回滚前提前上报」
样板句后再展示；管理员 API 的响应字段也在序列化时同样清洗，DB 与日志里的
`apply_error` 仍是原文。详见 [`APPLY-STATUS.md`](APPLY-STATUS.md) 第十轮。

English (round 10): `node.apply_failed` appears only when the
`ApplyResult.error` identifies the node (port, inbound tag or full node name).
When it cannot be determined (e.g. an ordinary health-check failure), no node is
marked and only the server-level `apply_status=failed` / `apply_error` remains.
The admin UI strips internal markers such as `[agent.apply.early]` /
`[agent.apply.port_preflight]` and the "reported early before rollback"
boilerplate before display; admin API response fields run the same cleanup on
serialization, while DB and log `apply_error` stay raw. See round 10 in
[`APPLY-STATUS.md`](APPLY-STATUS.md).

### 规则策略校验 / Rule-policy validation

保存规则模板时逐条用与渲染相同的规则解析器检查语法与目标策略，未知策略返回
400 `rule_template.unknown_policy`（例如没有订阅模板定义「香港」组时的
`MATCH,香港`）。允许的目标策略：内置 `PROXY` / `AUTO` / `DIRECT` / `REJECT*` /
`PASS` / `COMPATIBLE`，以及**任意订阅模板里定义的组名**。地区组（香港 / 日本…）
只有在某个订阅模板定义了该组名时才允许；不再把动态生成、当前不存在的地区组当
「内置」放行。渲染侧未知策略不再静默回落 `FINAL,DIRECT`：能映射到模板兜底组
时映射到该组，否则回落到实际存在的 `PROXY` 组。

English: rule templates are validated on save with the same rule parser used for
rendering; syntax and target policy must be valid, otherwise 400
`rule_template.unknown_policy` (for example `MATCH,香港` when no subscription
template defines a "香港" group). Allowed targets are the built-ins `PROXY` /
`AUTO` / `DIRECT` / `REJECT*` / `PASS` / `COMPATIBLE` plus any group name defined
by a subscription template. Region groups (香港 / 日本, ...) are allowed only when
a subscription template defines them; dynamically generated region groups that do
not currently exist are no longer treated as built-ins. On the render side an
unknown policy no longer silently becomes `FINAL,DIRECT`: it maps to the
template's fallback group when one exists, otherwise to the real `PROXY` group.

## Agent 运行时错误标记（第 6 轮）/ Agent runtime error markers (round 6)

以下标记出现在 `ApplyResult.error` / 服务器 `apply_error` 原文里（数据库与管理员 API 保留原文；
前端 `applyErrorText` 会去掉所有 `[agent.*]` 标记与「回滚前提前上报」样板句后再展示，保留原因
正文）。它们不是 HTTP 错误码。

| 标记 | 含义 | 重试 / 状态影响 |
|---|---|---|
| `[agent.apply.stale]` | 收到的 Desired 版本低于本地已应用版本，拒绝覆盖 / desired version older than applied; refused | 不回退线上配置与已应用缓存；版本保持不变，等主控下发更新版本 |
| `[agent.apply.superseded]` | 排队期间被更新的版本取代，未执行（队列容量 8 溢出时最旧的 pending 被合并）/ queued version superseded by a newer one | 按版本顺序回失败结果；新版本继续执行；in-flight 不受影响 |
| `[agent.apply.early]` | 回滚前提前上报的失败（健康检查/重启失败等）/ early failure before rollback | 最终结果到达后覆盖早期失败；期间服务端保持 pending / 可查询 |
| `[agent.apply.port_preflight]` | 入站端口预检失败，未写配置/未重启 / inbound port preflight failed | 旧配置继续运行，不重启不回滚；原因为端口被占用等 |

相关行为（没有独立 HTTP 错误码）：

- **外部命令超时**：`xray -test` / 重启命令超过 `restart_timeout_secs`（默认 60s）按失败回滚；
  单次健康探针超过 `health_check_timeout_ms`（默认 2000ms）计入 `timeout` 分类并重试/失败；
  超时会对整个子进程组 `SIGKILL`。错误文本含 `command timed out after …ms and was killed`。
  细节见 [AGENT-STATE.md](AGENT-STATE.md) 第 18 轮。
- **受管文件权限漂移**：`chmod` 放宽证书/私钥权限会让已应用缓存失效并触发同一期望态重放，
  启动时只收紧内容哈希仍匹配的受管文件（不碰用户文件、不放宽）。排障时看 Agent 日志
  `已收紧受管文件权限` / `收紧受管文件权限失败`；必要时核对
  `xray-applied.json` 的 `files[].mode`。
- **取消升级**：`POST /api/v1/servers/{id}/upgrade/cancel` 无 pending 返回
  `{"cancelled":false}`（幂等），有 pending 返回 `{"cancelled":true}` 并写审计
  `agent.upgrade.cancel`；只清 `agent_target_version`、不回滚当前版本。批量取消见
  `POST /api/v1/agent-upgrades/batches/{id}/cancel`（已结束批次返回 400
  `upgrade_batch.not_running`）。详见 [DEPLOY.md](DEPLOY.md)。

> **English.** These markers appear in raw `ApplyResult.error` / `apply_error` (DB and admin API
> keep the raw text; the web UI strips all `[agent.*]` markers and the early-report boilerplate
> before displaying the reason, while the admin API response fields run the same cleanup):
> `[agent.apply.stale]` rejects a desired version older than the applied version without rolling
> back; `[agent.apply.superseded]` is the ordered failure for the oldest queued version dropped on
> overflow; `[agent.apply.early]` is an early failure before rollback; `[agent.apply.port_preflight]`
> is an inbound port preflight failure that leaves the old config running. External-command
> timeouts (`restart_timeout_secs`, default 60 s; `health_check_timeout_ms`, default 2000 ms) kill
> the whole process group and report `command timed out after …ms and was killed`; managed-file
> permission drift forces a re-apply and is only tightened at startup when the content hash still
> matches. `POST /api/v1/servers/{id}/upgrade/cancel` is idempotent (`cancelled:false` without a
> pending upgrade) and only clears the target without rolling back the running version; batch
> cancellation is `POST /api/v1/agent-upgrades/batches/{id}/cancel` (finished batches return 400
> `upgrade_batch.not_running`). See [DEPLOY.md](DEPLOY.md) and [AGENT-STATE.md](AGENT-STATE.md).
