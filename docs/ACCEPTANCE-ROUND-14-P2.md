# 第十四轮剩余 P2：规则模板可表达性、改密提示、管理员转发校验、命令 Bot 入口 / Round 14 remaining P2: rule-template expressibility, password-change copy, admin-forward validation, command-bot UI

> 本轮只改 `crates/domain`、`crates/master`、`web/src` 与文档；不改 protocol /
> agent / scripts，不提交、不发版，也没有新增迁移。
>
> This round only changes `crates/domain`, `crates/master`, `web/src` and docs.
> It does not touch protocol / agent / scripts, commit or release, and adds no
> migration.

| # | 项 / Item | 状态 / Status |
|---|---|---|
| 12 | 规则模板静默丢弃客户端表达不了的规则 / rule templates silently drop client-incompatible rules | 已修 / Fixed |
| 15 | 改密码静默吊销自己的 API Token / password change silently revokes own API tokens | 已修 / Fixed |
| 17 | 管理员转发的端口范围与自连校验 / admin forward port policy and self-loop checks | 已修 / Fixed |
| 19 | 管理员 Telegram 命令 Bot 没有界面入口 / no UI entry for the admin Telegram command bot | 已修 / Fixed |

## 12. 规则模板可表达性 / Rule-template expressibility

**根因 / Root cause.** 规则模板是全局的（不按目标客户端分别存储）；保存只校验
语法、策略名与 `MATCH` 结尾，没有校验规则类型是否能在各订阅客户端表达。
mihomo / sing-box / INI 渲染器遇到不支持的规则类型会 `filter_map` / `skip` 掉，
于是 `GEOSITE` / `DST-PORT` 保存返回 200，但 mihomo 只剩 `MATCH`、sing-box-full
`route.rules` 为空。默认模板的 `GEOIP,CN,DIRECT` 在 sing-box 1.12+ 也因 legacy
`geoip` 字段被移除而被跳过。另：非 IP 规则上的 `no-resolve` 会被 INI 渲染器整条
丢弃，同样是静默漏洞。

**改动 / Fix.**

- `subscribe::rule_dropped_by_targets(rule)` 给出会丢弃这条规则的导出器 id，与
  渲染器共用同一份能力交集：`DOMAIN` / `DOMAIN-SUFFIX` / `DOMAIN-KEYWORD` /
  `IP-CIDR` / `IP-CIDR6` / `GEOIP` / `MATCH`，`no-resolve` 只允许写在 IP 规则上。
  Clash / Stash 对类型不过滤；`GEOSITE`、`DST-PORT` 等会列出 mihomo /
  singbox / singbox-full / surge / egern / surfboard / loon / qx 等目标。
- `POST/PATCH /api/v1/rule-templates` 在策略校验后新增 400
  `rule_template.rule_unsupported_by_target`（params：`index`、`rule`、`targets`），
  错误原文中英双语；`web/src/i18n/{zh-CN,en}.ts` 同样加入可翻译的 code 文案。
  读取 / 渲染旧模板不改（`GET` 仍返回旧规则；只有再次保存规则才 400）。
- `singbox-full` 的 `GEOIP` 不再被跳过：写成 `route.rules[].rule_set` 的
  `geoip-<cc>` 引用，并在 `route.rule_set` 里声明官方 sing-geoip 的远程
  `.srs`（`type: remote` / `format: binary`）；默认模板在 singbox-full 至少有
  `GEOIP,CN,DIRECT → geoip-cn → direct` 规则，`MATCH` 仍是 `route.final`。
  `?target=singbox` 片段继续保留旧客户端的 legacy `geoip` 语义。
- 规则模板对话框的提示区说明「模板对所有订阅客户端通用」与可接受的类型；保存
  失败沿用既有 root error + toast 展示后端双语错误。

**测试 / Tests.**

- `crates/domain/src/subscribe.rs::tests::dropped_rule_clients_match_the_rendering_intersection`；
  `singbox_full_without_nodes_is_still_runnable` / `singbox_full_json_has_log_dns_inbounds_outbounds_route` /
  `new_group_kinds_render_in_singbox_and_singbox_full` 断言默认模板的 rule_set 与
  `geoip-cn` 引用存在。
- `routes::rule_templates::tests::rule_kinds_dropped_by_any_target_are_rejected_not_saved_silently`
  （`GEOSITE`、`DST-PORT`、非 IP `no-resolve` 创建与 PATCH 均 400，带规则序号 /
  targets / 中英原文；支持规则仍 200）；
  `legacy_templates_with_dropped_kinds_still_read_and_render_unchanged`（旧模板可读，
  只改说明 200，重新保存规则 400）。
- `web/src/components/ruleTemplateTargets.test.mjs` 覆盖中英错误码（index / rule /
  targets 占位符）、支持范围提示与表单错误展示入口。

**仍存边界 / Remaining.** 校验按「所有客户端都能表达」拒绝；不提供按目标客户端
分别存储规则模板。GEOIP 的 singbox-full 表达需要客户端在运行时下载官方
sing-geoip `.srs`（此前版本跳过 GEOIP、无网络依赖）；本轮未复跑真实客户端矩阵，
仅由领域单测覆盖输出形状。

## 15. 改密码吊销 API Token 的提示 / Password-change token revocation copy

**根因 / Root cause.** `repo::users::set_password` 在同一事务里
`revoke_all_for_owner_in` 吊销该用户的全部 API Token（管理员还会吊销无属主旧
Token），但对话框只说明「其它设备下线 / 当前会话保持」，没有告知 API Token 失效。

**改动 / Fix.** 只改前端文案，不改后端行为：对话框说明、成功 toast 标题与描述
（中英）都明确「其它设备下线、当前设备保持登录、API Token 全部失效、需要重新
签发」。`ChangePasswordDialog.tsx` 的注释同步。

**测试 / Tests.** `web/src/components/changePassword.test.mjs` 新增
`the dialog and success toast spell out that API tokens are revoked`，断言中英
`desc` / `success` / `successDesc` 均提到 API Token 失效 / 重新签发，且仍说明
其它设备下线与当前会话保留。

**仍存 / Remaining.** 无（选择保留现有「改密即吊销 Token」的安全语义，不展示
token 数量）。

## 17. 管理员转发的端口范围与自连校验 / Admin-forward port policy and self-loop

**根因 / Root cause.** 管理员 `POST/PATCH /api/v1/forwards` 只做 1–65535 与保留
端口校验，没有使用服务器的 `port_start` / `port_end` / `port_allow`；自连只按
通配监听 + `127.0.0.1` / `localhost` / `::1` 判断，且 PATCH 只有带 `listen_port`
才检查，单改 `target_host` / `target_port` 能绕过。管理员目标也不比对本服务器的
`address` / `internal_address` / 网卡 IP / 解析 IP。

**改动 / Fix.**

- 创建时调用 `PortPolicy::from_server(&server).ensure_allowed(...)`，错误码
  `forward.port_not_allowed`（params `port` / `server`）。更新时只在
  `listen_port` 实际变化才按当前范围校验；范围收紧后只改目标 / 名字 / 启用状态
  保留旧端口不被误伤（与节点 P2 已修语义一致）。成员转发继续由端口分配器只在
  允许集合内取端口。
- `forwards::host_key` 规范化主机比较（trim、IPv6 方括号、域名大小写 / 尾点、
  IPv4-mapped）；`forwards::ensure_not_self_loop_with_locals` 在旧有
  `ensure_not_self_loop` 之外比对本机地址，仍返回稳定 `forward.self_loop`
  （params `port`）。`is_loopback_host` 也覆盖 `127.0.0.0/8` 与 mapped IPv6。
- 新 helper `ensure_admin_forward_not_self_loop` 收集服务器 `address` /
  `internal_address` / 上报网卡地址 / `address` 域名解析结果；目标为域名且端口
  相同才解析目标（复用 `target_guard` 缓存，失败不阻止管理员保存）。PATCH 在
  `listen_port` / `target_host` / `target_port` 任一变化时都重新检查，覆盖「先建
  合法规则、再把目标改成自己」。

**测试 / Tests.**

- `routes::forwards::tests::admin_forward_honors_server_port_policy_for_create_and_actual_port_changes`：
  `port_allow` 与区间内 200、区间外创建 400；范围收紧后改目标 / 改名字 200；
  改到新范围外 400、改到新范围内 200。
- `routes::forwards::tests::admin_forward_rejects_targets_that_loop_back_to_this_server`：
  `address`、`internal_address`、网卡 IPv4/IPv6、方括号 / IPv4-mapped IPv6、
  `127.0.0.2`、`[::1]`、解析到服务器 IP 的域名，同端口均 400
  `forward.self_loop`；同机不同端口、公网 / 其它内网 / 其它 IPv6、解析到公网的
  域名均 200；只改 `target_host` 或只改 `target_port` 的自连也 400。
- `crates/domain/src/forwards.rs::tests::self_loop_detection_matches_server_local_addresses_and_ipv6_spellings`
  与 `loopback_hosts_are_recognized`；`docs/ERRORS.md` 与中英词典加入
  `forward.port_not_allowed`。

**仍存 / Remaining.** 自连对域名的检测依赖 `target_guard` 缓存解析，解析失败不会
阻止管理员保存（管理员仍可按旧行为填写无法解析的目标）；成员转发的 SSRF 规则与
自动分配未改。

## 19. 管理员 Telegram 命令 Bot 设置入口 / Admin Telegram command-bot settings UI

**根因 / Root cause.** 后端已有 `telegram_bot_enabled` /
`telegram_admin_chat_ids` / `telegram_bot_token` 与命令 Bot 长轮询门禁，但设置页
只暴露 Telegram 告警的 token / chat id，没有命令 Bot 的开关与管理员 chat 列表
入口；两字段只在恢复差异标签中出现。后端 `parse_telegram_admin_chat_ids` 也只
按逗号拆分，不能接受 UI 承诺的换行输入。

**改动 / Fix.**

- `AlertsCard` 的 Telegram 告警组下方新增「管理员命令 Bot」分组：复用同一
  `telegram_bot_token`（不新增第二个 Token 输入），新增 `telegram_admin_chat_ids`
  多行 Textarea 与 `telegram_bot_enabled` Switch；说明复用上方 Token、需要至少
  一个管理员 Chat ID，并提示缺少条件时启用也不会启动。
- `parseTelegramAdminChatIds` 与后端逐条一致：逗号 / 换行（CR/LF）分隔、trim、
  去空项、保持首次出现顺序去重、单项 ≤128 字符且不能有空白 / 控制字符、列表 ≤10
  项、原始输入 ≤512 字符；`alertsSchema` 用 zod superRefine 显示四种中英错误。
  保存时规范化成逗号串，`form.reset` 用 PATCH 返回值回填，刷新保持。
- `AlertSettingsPatch` / `Settings` TS 契约补字段；`buildAlertSettingsPatch` 仅在
  `adminBotSettingsSupported` 时提交两个键，兼容不返回新键的旧后端。
- 后端 `parse_telegram_admin_chat_ids` 同步支持 CR/LF 换行（最小改动）；原有
  逗号路径、去重、上限和读取回退保持。

**测试 / Tests.**

- `crates/master/src/routes/settings.rs::tests::admin_bot_settings_default_off_and_round_trip`
  改用 `"42,\n -100123\r\n42"` 断言规范化为 `"42,-100123"`；
  `invalid_admin_bot_settings_are_rejected_and_read_falls_back` 断言换行解析与
  原有非法输入仍 400。
- `web/src/components/adminTelegramBot.test.mjs`：中英 adminBot / validation 文案、
  Settings 类型与 UI 字段接线、payload 规范化、旧后端降级、逗号 / 换行 / 去重 /
  四种上限错误。

**仍存 / Remaining.** 若旧后端不返回两个新键，整块显示「不支持」并保存时不提交；
不额外显示 token 数量。恢复差异的原有标签保留（现在已有实际设置入口）。
