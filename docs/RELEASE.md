# 发布流程

## 谁来决定发版 / Who decides

**版本号与是否发版由项目所有者决定。** 协作者（包括 AI）只负责把代码与测试做完，
不要自行 `git tag` 或触发 Release；需要发版时，先提交「建议版本号 + release 说明草稿」，
得到确认后再打 tag。

> **English.** Version numbers and release timing are decided by the project owner.
> Contributors (including AI) only land code and tests — never run `git tag` or trigger a
> Release on your own. Propose a version number plus a release-note draft first, and tag
> only after confirmation.

## 版本号 / Version numbers

`vMAJOR.MINOR.PATCH`，当前处于 0.x，接口与配置格式仍可能变动。

主控与 Agent **各自独立发版**：主控的 `v*` 打在 `pierwave` 仓库，Agent 的 `v*` 打在
`pierwave-agent` 仓库，两条版本线不要求同号。

> **English.** `vMAJOR.MINOR.PATCH`; the project is still 0.x, so the API and config format
> may change. The master and the agent release independently: master `v*` tags live in the
> `pierwave` repository, agent `v*` tags in `pierwave-agent`, and the two version lines do
> not have to match.

## 发布说明格式（固定）

release 正文**直接取 annotated tag 的消息**，所以格式在打 tag 时就定下来：

```
feat: 一句话说清新增了什么
fix: 一句话说清修了什么
```

规则：

- 只写做了什么，不写实现细节、不做技术复盘；
- 一次发布可以有多行，按 `feat` 在前、`fix` 在后排列；
- **不写任何可能敏感的信息**（部署地址、服务器 IP、用户数据、内部排查过程、安全问题细节）。
  拿不准就先讨论，不要直接写进 tag。

## 发布签名密钥 / Release signing key

发布产物用 Ed25519 签名（`SHA256SUMS-<target>.sig`），安装脚本与 Agent 用**编译期内置的公钥**验签。

**主仓与 Agent 仓共用同一把密钥**，GitHub Secret 同名 `PIERWAVE_RELEASE_SIGNING_KEY`——
两个仓库都要配置，且值必须相同。

密钥**已经轮换过**：旧私钥作废，现在只剩新私钥可用。**内置旧公钥的版本（主控 0.18.x
及更早）无法验证新版本的签名**，安装/升级会失败，只能重新安装新版本，升级脚本救不回来。

| 项 | 位置 |
|---|---|
| 私钥（32 字节，base64） | 两个仓库的 Secret `PIERWAVE_RELEASE_SIGNING_KEY`（同名同值） |
| 公钥（32 字节，base64） | `crates/common/src/release.rs` 的 `DEV_PUBLIC_KEY_B64` 与 `scripts/install.sh` 的 `RELEASE_PUBKEY` |

两处公钥必须一致，私钥绝不能进仓库。没配 Secret 时主仓发布会跳过签名，但**这样发布出来的主控安装/升级会被拒绝**：`scripts/install.sh` 要求清单与 `.sig` 同时存在并用 OpenSSL 3+ 验签，缺签名直接退出，不会退回只校验和。要发版就必须在仓库配置 Secret 并重新发布带签名的产物；Agent 仓没配 Secret 时同样直接失败、拒绝发布无签名产物。

**Agent 一键安装只认签名资产。** 安装脚本从 `/api/agent/install/{target}` 下载，主控会读取
`PIERWAVE_AGENT_DIST` 里的 `SHA256SUMS-<target>` 与 `.sig`，用内置公钥验签、再校验二进制
sha256，全部通过才返回字节（并带 `X-Checksum-Sha256`）。缺少清单/签名、签名不匹配或哈希
不一致时返回 502/403，**不会**退回只校验和或明文下载。详见 [DEPLOY.md](DEPLOY.md) 的
「Agent 一键安装」。安装脚本还要求 `https://`（回环地址除外），非回环 `http://` 会收到
`400 install.https_required`。

> **English.** The two public-key copies must stay identical. Without the Secret the master
> release workflow skips signing, but such a release **cannot be installed or upgraded**:
> `scripts/install.sh` requires both the manifest and its `.sig` and verifies the Ed25519
> signature with OpenSSL 3+, failing closed instead of falling back to checksum-only. A
> release must therefore be produced with the Secret configured so the signed assets exist;
> the agent workflow likewise fails and refuses to publish unsigned artifacts. **Agent
> one-click install accepts signed assets only**: the master reads `SHA256SUMS-<target>` and
> `.sig` from `PIERWAVE_AGENT_DIST`, verifies the manifest with the embedded key, then
> verifies the binary's sha256; only then does `/api/agent/install/{target}` return bytes
> (with `X-Checksum-Sha256`). Missing manifests/signatures, bad signatures and checksum
> mismatches are rejected with 502/403 — there is no checksum-only or plaintext fallback.
> The install script also requires `https://` except on loopback; non-loopback `http://`
> gets `400 install.https_required`.

**轮换步骤**（怀疑私钥泄露时）：

```bash
openssl genpkey -algorithm ed25519 -out priv.pem
# 取私钥种子（PKCS8 DER 尾部 32 字节）与公钥（SPKI DER 尾部 32 字节），各自 base64
```

1. 同时更新两个仓库的 Secret `PIERWAVE_RELEASE_SIGNING_KEY`；
2. 把新公钥同步替换代码里那两处常量——Agent 通过 `common-v*` tag 拿公钥，所以要先发新的
   `common-v*` tag 并升 Agent 仓的依赖，否则 Agent 内置的还是旧公钥；
3. 跑 `make check`，提交；
4. **两个仓库都要发新版本**——旧版本内置的是旧公钥，验不了新签名；只发一边会出现一边装不上。

> **English.** Release artifacts are signed with Ed25519 (`SHA256SUMS-<target>.sig`); the
> installer and the agent verify it with a public key compiled into the binary. Both
> repositories use the **same** key: configure a Secret with the same name,
> `PIERWAVE_RELEASE_SIGNING_KEY`, in both, with the same value. The key has been rotated —
> the old private key is dead. Builds that embed the old public key (master 0.18.x and
> earlier) cannot verify signatures from new releases, so install/upgrade fails until they
> are reinstalled from a current release. Keep the two public-key copies identical:
> `DEV_PUBLIC_KEY_B64` in `crates/common/src/release.rs` and `RELEASE_PUBKEY` in
> `scripts/install.sh`; the private key never enters the repository.
> Without the Secret the master workflow skips signing, but such a release **cannot be
> installed or upgraded**: `scripts/install.sh` requires both the manifest and its `.sig` and
> verifies the Ed25519 signature with OpenSSL 3+, failing closed instead of falling back to
> checksum-only verification. A release must therefore be produced with the Secret
> configured so the signed assets exist; the agent workflow likewise fails and refuses to
> publish unsigned artifacts.
> To rotate: update the Secret in both repositories, replace both constants, cut a new
> `common-v*` tag and bump the agent's pinned dependency so the agent picks up the new key,
> run `make check`, then release **both** repositories — only releasing one side leaves the
> other unable to install.

## 升级兼容性与维护窗口 / Upgrade compatibility and maintenance window

`pierwave-master --schema-compat` 输出 `compatible` 或 `breaking`。release workflow 在
`verify` job 用同 tag 构建的主控生成 `schema-compat` 资产；Linux matrix 在打包时把它放进
`dist/`，再一起计算并签名 `SHA256SUMS-<target>`，因此它被签名清单覆盖。安装器在升级/覆盖
已有安装前优先读取该资产：**只有它列在已验签清单中、sha256 匹配且内容为合法值时**才信任。
资产缺失、未列入清单、sha256 不匹配或内容非法时，安装器回退用新下载并验签的二进制探测
（临时目录、临时数据库、`127.0.0.1:0`、约 6 秒短超时）；只有 `compatible` 走默认路径，
`breaking`、未知输出、非 0 退出与超时都按 breaking 处理。目标版本早于 0.20.0
（`--schema-compat` 引入之前）时已知它不支持该参数，直接按 breaking 跳过探测（不再等 6 秒）；
未知输出/超时的探测仍只发生在 Linux systemd 安装路径，没有额外的平台分档。

- 默认兼容升级失败只回滚二进制 / 前端 / Agent 分发 / unit 并保留数据库（包括快照之后的
  写入）。快照仍保留作灾难恢复，日志明确提示只有 `--restore-db` 才恢复（会丢弃快照之后
  的写入，需显式确认）。兼容失败仍会重启旧版本，**不会禁用 unit**。升级成功日志同样说明
  回滚保留数据库、只有 `--restore-db` 才恢复。
- 二进制采用版本目录布局：`/opt/pierwave/releases/<version>/pierwave-master`，`/opt/pierwave/current`
  是指向当前版本目录的符号链接，`/usr/local/bin/pierwave-master` 经 `current` 解析（unit 的
  `ExecStart` 仍是该路径）。升级写入新版本目录后原子切换 `current`；升级前记录旧 `current`
  目标，失败回滚切回旧目录 / 旧链接（首次从旧普通文件迁移时恢复普通文件），不复制覆盖版本
  目录。安装/升级成功后按 `PIERWAVE_RELEASE_KEEP`（默认 5；非数字、0、负数告警回落 5）清理旧
  版本目录，但 `current`、回滚所需的上一版本与当前 `BIN_PATH` 目标始终保留（包括同版本
  `-<sha16>` 目录计入数量）；只清理 `releases/` 直接子目录中的真实目录，跳过符号链接与无法
  解析版本号的目录，清理失败只 warn。`uninstall` 仍移除 `current` 与整个 `releases/`。
  版本字符串会校验（仅字母、数字、`.`、`_`、`-`，禁止 `/`、`..`），非法版本在改动前拒绝。
- 安装/升级互斥：`install` / `upgrade` 在改动前持锁，Linux 且有 `flock` 时使用
  `/opt/pierwave/.install.lock` 上的 `flock`，否则（包括 macOS）退回
  `/opt/pierwave/.install-lock.d` 的原子 `mkdir` 锁（0700，PID 文件 0600）。第二个操作立即
  失败并给出双语提示；正常/失败/信号退出由 trap 释放，PID 已死的 `mkdir` 锁自动清除。
- 破坏性升级必须 `--maintenance`，否则在改动前拒绝。维护模式先停服务再做停写数据库快照；
  失败默认停服并执行 `systemctl disable pierwave-master`（否则机器重启会用已还原的旧二进制
  启动在迁移后的新库上）、不恢复数据库、保留 `migrated.db` / 快照 / 日志并提示
  `--restore-db` 与恢复方式；日志明确说明 unit 已禁用、重启不会自动启动，以及恢复命令
  `systemctl enable`。只有 `--restore-db` 才恢复快照、重新 `systemctl enable pierwave-master`
  并重启旧二进制；覆盖安装的 breaking 失败同样处理。
- 若本次迁移会删除/改名/改变旧列语义（旧二进制无法读新 schema），发布时在
  `crates/domain/src/lib.rs` 把 `SCHEMA_BREAKING_WITH_PREVIOUS` 改为 `true`，并在发布
  说明/运维通知里提醒这是 breaking 升级：先安排维护窗口，使用
  `install.sh upgrade --maintenance`；失败时安装器会停服并 `systemctl disable` unit。确认要
  丢弃快照后的写入才加 `--restore-db`（该路径会重新 enable unit 并重启旧版本）。
  没有破坏性迁移时保持 `false`，迁移仍遵循“只追加、旧二进制可读新 schema”的兼容规则。
- `systemctl restart` 是 systemd 提交点：提交点前可取消并完整回滚，提交点后不并发发第二个
  restart，等当前 job 结束，再由健康检查决定是否回滚；只有回滚流程会再次启动旧版本。

> **English.** `pierwave-master --schema-compat` prints `compatible` or `breaking`. The release
> workflow's `verify` job generates a `schema-compat` asset from the master built at the same
> tag; the Linux matrix puts it in `dist/` before computing and signing
> `SHA256SUMS-<target>`, so the signed manifest covers it. Before an upgrade or reinstall over
> an existing installation, `install.sh` prefers that asset and trusts it **only** when it is
> listed in the verified manifest, its sha256 matches and its content is valid. A missing,
> unlisted, mismatched or malformed asset falls back to probing the freshly downloaded,
> signature-verified binary in a temporary directory with a temporary database, a
> `127.0.0.1:0` address and a short (~6 s) timeout. Only `compatible` uses the default path;
> `breaking`, unknown output, a nonzero exit and timeout are all treated as breaking (fail
> safe). A target older than 0.20.0 (before the flag existed) is known not to support it and is
> treated as breaking without probing (no six-second wait). The probe only exists on the Linux
> systemd install path; there is no additional platform timeout tier.
> A failed compatible upgrade rolls back the binary, frontend, Agent distribution and unit
> but **keeps the database**, including writes made after the snapshot, and restarts the
> previous version without disabling the unit. The snapshot remains
> for disaster recovery and the log states that only `--restore-db` restores it (discarding
> writes after the snapshot, with explicit confirmation). The success log also states that
> rollback keeps the database and only `--restore-db` restores the snapshot. Binaries use a
> versioned layout: `/opt/pierwave/releases/<version>/pierwave-master`, with
> `/opt/pierwave/current` symlinking to the active version directory and
> `/usr/local/bin/pierwave-master` resolving through `current` (the unit `ExecStart` stays on
> that path). An upgrade writes the new version directory and then atomically switches
> `current`; it records the previous `current` target first, and a failed upgrade rolls back by
> switching `current` back to the old directory / link (restoring a plain file after the first
> legacy migration) without overwriting version directories. After a successful install or
> upgrade, old release directories are pruned with `PIERWAVE_RELEASE_KEEP` (default 5;
> non-numeric, zero or negative values warn and fall back to 5); `current`, the rollback
> target and the active `BIN_PATH` target are always kept, and same-version `-<sha16>`
> directories count toward the limit. Only real direct subdirectories are considered;
> symlinks and names without a parsable version are left untouched, and pruning failures only
> warn. `uninstall` still removes `current` and `releases/`. `install` / `upgrade` hold an
> installer mutex (`flock` on `/opt/pierwave/.install.lock` on Linux when available, or an
> atomic `mkdir` lock at `/opt/pierwave/.install-lock.d`, 0700 with a 0600 PID file,
> otherwise, including macOS). A second operation fails fast with a bilingual message; the exit trap
> releases the lock, and a `mkdir` lock whose PID is gone is removed automatically. Version
> strings are validated (letters, digits, `.`, `_`, `-` only; no `/`, `..`) and invalid
> versions are refused before any change. A breaking
> upgrade requires `--maintenance` and is refused before any change without it. Maintenance
> mode stops the service before the stopped-writes database snapshot; a failure keeps the
> service stopped, disables the unit (`systemctl disable pierwave-master`, so a reboot cannot
> autostart the restored old binary against the migrated database), does not restore the
> database, keeps `migrated.db` / snapshot / logs and points to `--restore-db` and the recovery
> steps; the log states that the unit is disabled, that reboot will not start it automatically,
> and that `systemctl enable` brings it back. Only `--restore-db` restores the snapshot,
> re-enables the unit (`systemctl enable pierwave-master`) and restarts the old binary; the same
> applies to a failed breaking reinstall. When a release contains a destructive migration that
> an old binary cannot read, set
> `SCHEMA_BREAKING_WITH_PREVIOUS = true` in `crates/domain/src/lib.rs` and call out the
> breaking upgrade in the release notes / operator notice: schedule a maintenance window and
> use `install.sh upgrade --maintenance`; on failure the installer stops the service and
> `systemctl disable`s the unit. Only add `--restore-db` after confirming that writes after the
> snapshot may be discarded; that path re-enables the unit and restarts the old version. Keep it
> `false` otherwise and append migrations only.
> `systemctl restart` is the systemd commit point: before it a failure can be cancelled and
> fully rolled back; after it no second restart is issued concurrently — the installer waits
> for the current job and lets the health check decide; only the rollback path starts the old
> version again.

## 待发布兼容矩阵 / Pending compatibility matrix

> 版本号是**建议**，由项目所有者确认。当前 main 含阶段 1–4 的未发布改动。

| 组合 | 行为 |
|---|---|
| 新 master + 旧 Agent（协议 < 38） | Hello 缺 `instance_id/boot_id`：无当前连接或旧连接过期时可连接/接管；默认**不能**顶替仍活跃的连接（1008）；紧急回退 `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1`；无实例身份 UI |
| 新 master + 新 Agent（协议 38） | 持久 `instance_id` + 进程 `boot_id`；同主机重复活实例经 Ping 拒绝，死连接可接管 |
| 旧 master + 新 Agent（协议 38） | 未知 Hello 字段被忽略；可连接但无重复实例保护 |
| 新 Agent（协议 39）+ 旧 master（≤38） | 新增的 `RuntimeReport` 被旧主控当未知 variant 忽略并 warn，不影响连接与既有消息 |
| 新 master + 旧 Agent（≤38） | 旧 Agent 不发 `RuntimeReport`；升级失败仍靠既有超时/状态流程 |
| 新 Web + 旧 master | 身份字段是可选字段，缺失时不显示详情行；升级历史的 `phase` / `confirmed_at` 缺失时回退显示“进行中”；`/ready` 等新接口按需回退；其余页面正常 |
| 新 master + 旧 Agent（0.20.7） | 协议 39 未变；旧 Agent 收到 Ack 仍立即确认并停看门狗，主控仍按 60s 稳定窗口结算；升级稳定窗口需 Agent 0.21.0；新服务端功能按协议能力门禁生效 |
| 新 Agent（0.21.0）+ 旧 master（0.20.7） | 协议 39 未变；Agent 首次 Ack 后等待 `upgrade_confirm_stable_secs`（默认 60s）再确认；旧主控已有 60s 稳定窗口，升级历史无 `phase` 字段时 Web 回退显示进行中；其余兼容 |
| 新 master/Agent + 旧数据库 | `0107_config_timestamps`、`0108_store_round3`、`0109_agent_upgrades_one_pending`、`0110_instance_entitlements_snapshot`、`0111_round6_perf_retention` 只追加列/表/索引并回填默认值或安全清理历史重复 pending；旧二进制可读最终 schema（`--schema-compat` 为 compatible） |
| 新 master + 旧 Web 恢复备份 | 已有 `restore-pending` 时默认返回 409 `backup.restore_pending_exists`（新 Web 弹确认并带 `?overwrite=true`）；旧 Web 需先取消 pending 或改用 API 覆盖；WAL 裸库恢复由 master 侧兼容 |
| systemd 新安装 | 新安装默认 `PIERWAVE_ADDR=127.0.0.1:8787`（不再默认暴露 `0.0.0.0`）；已有安装的 env 不会被静默改写，只打印安全警告，显式 `--bind 127.0.0.1` 才修改；`/api/v1/ready` 作为就绪探针，旧 `/health` 保留为 liveness |
| 兼容升级失败 | 保留数据库，仅回滚二进制/前端/unit；`--restore-db` 才显式丢一次快照后的写入 |
| breaking 升级 | 必须 `--maintenance`；失败默认停服并 `systemctl disable` unit、保留新库/`migrated.db`/快照，`--restore-db` 显式恢复、重新 enable 并重启旧版本 |
| realm per_rule | Agent 本地默认 `realm_process_mode = per_rule`，显式 `legacy` 可回退；不改变主控协议 |

**本次已确认版本组合**：master `0.21.2` + `proto-v0.9.0`（协议 39，未变）+ Agent
`0.21.0`（Agent 无产品代码变化，无需重复发版）。本次包含新服首次上线窗口与
24h/7d/summary 可用率口径统一、资源容量 0 值过滤；Xray 26 订阅兼容（sing-box
完整配置与 GEOIP 解析、VMess `allowInsecure`、Surge/Surfboard REALITY 字段、
VLESS/Trojan 明文限制告警）；英文未知错误码兜底、JSON 400/415/422 统一错误信封、
成员转发审计、CLI 误启动防护与备份临时文件权限；前端窄屏布局、弹窗焦点与可访问性
修复；realm 协议文案与部署/客户端文档同步。协议与数据库 schema 均未变化，旧 Agent
兼容窗口继续保留。发布顺序仍是 master → Agent（proto 无需新 tag）；schema 标记仍为
`compatible`（0.21.0 之后无新增迁移）。

> **English.** Confirmed for this release: master 0.21.2, proto-v0.9.0 (protocol 39, unchanged) and Agent 0.21.0 (no Agent product changes, so no new Agent tag). This patch carries the onboarding-window and 24h/7d/summary availability alignment, zero-capacity sample filtering, Xray 26 subscription compatibility (complete sing-box config and GEOIP resolution, VMess `allowInsecure`, Surge/Surfboard REALITY fields, VLESS/Trojan plaintext warnings), English unknown-error fallback, unified JSON 400/415/422 error envelopes, member forward audit, CLI mis-start protection, backup temp-file permissions, narrow-screen/focus/accessibility fixes and realm/deployment/client docs. Protocol and schema are unchanged and the old-Agent compatibility window remains. Release order is still master → Agent (no new proto tag); schema is still `compatible` (no new migrations since 0.21.0). New master + old agent
> can connect when no connection exists or the old one is stale, but by default cannot replace an active
> connection (1008); `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1` restores the emergency hostname-only fallback. New master + new agent (protocol 38) uses a
> persistent instance id and a per-process boot id with a 2s active-connection probe. Old
> master ignores the new Hello fields. `0094_agent_identity` and
> `0096_enforcement_event_confirmation` are additive and nullable/defaulted;
> `0097_redeem_code_creator_not_null` restores `redeem_codes.created_by` to
> `NOT NULL` after 0095 made it nullable (NULLs are backfilled and user deletion
> transfers the creator's codes to the acting administrator in the same
> transaction), so `--schema-compat` is `compatible`. Compatible rollback keeps the database;
> `--restore-db` is the explicit data-loss restore. Breaking upgrades require `--maintenance`;
> a failed breaking upgrade disables the unit and `--restore-db` re-enables it before restarting
> the old version.
> realm per_rule is the Agent-local default with an explicit `legacy` fallback and does not change the master protocol.

## 前端内嵌构建（embed-web）/ Embedded web build

主控可在编译期把 `web/dist` 嵌入二进制（Cargo feature `embed-web`）。发布构建必须先
`make web-build` 生成 `web/dist/index.html` 与 `.gz` 预压缩变体，再用
`cargo build --release -p pierwave-master --features embed-web` 构建；未传该 feature
的二进制行为保持原样（依赖 `PIERWAVE_WEB_DIR` / 默认 `web/dist` 文件系统目录），
未启用 feature 的本地构建不要求 `web/dist` 存在。发布流水线必须显式传入这个 feature
才能得到内嵌产物；未传的构建仍是文件系统模式。

新 release 不再发布 `pierwave-web-<tag>.tar.gz`：release workflow 只把它作为内部 artifact
供 embed 构建（verify / linux 解压到 `web/dist`），不上传为 Release 资产，也不写进
`SHA256SUMS-<target>`。`>=0.20.5` 的新安装 / 升级默认不再下载、也不再要求这个包（全新
安装不创建 `/opt/pierwave/web/dist`，升级时保留已有目录原内容）。`<0.20.5` 旧版本仍可能
有该包，旧安装与旧 `--web-archive` / `PIERWAVE_WEB_ARCHIVE` 仍按那份签名清单验签安装；
对 `>=0.20.5` 显式指定会被明确拒绝（新版本内嵌前端、不再发布 web-archive，签名清单里也
没有它），不会静默跳过或安装未验证内容。外部前端覆盖请用 `PIERWAVE_WEB_DIR`。使用旧版
install.sh（`<=0.20.5`）安装新 release 时可能仍会找 web tar 而失败，请用新 release 自带
的 `scripts/install.sh`。systemd unit 不再写 `PIERWAVE_WEB_DIR`，embed-web 二进制默认
使用内嵌 SPA；旧的受管 unit 模板在升级时刷新，自定义 unit 保留不覆盖。要使用二进制内嵌
的 SPA 时不要设置 `PIERWAVE_WEB_DIR`。运行期 gzip-only：存在 `.gz`
的资产只嵌 gzip 字节，客户端不接受 gzip 时按需解压一次并缓存（identity fallback），
静态缓存头 / ETag / 304 语义与文件系统模式一致；详见
[EMBEDDED-WEB.md](EMBEDDED-WEB.md)。

> **English.** The master can embed `web/dist` at compile time (`embed-web` Cargo feature).
> Release builds must run `make web-build` to produce `web/dist/index.html` and the `.gz`
> precompressed variants, then build with
> `cargo build --release -p pierwave-master --features embed-web`. Builds without the feature
> keep the previous behavior (filesystem `PIERWAVE_WEB_DIR` / default `web/dist`), and
> feature-off builds do not require `web/dist`. The release pipeline must pass the feature
> explicitly to produce an embedded artifact; builds without it remain in filesystem mode.
> New releases no longer publish `pierwave-web-<tag>.tar.gz`: the release workflow only uses it
> as an internal artifact for the embed build (verify / linux extract it to `web/dist`), never
> uploads it as a Release asset and never lists it in `SHA256SUMS-<target>`. `>=0.20.5`
> install/upgrade no longer downloads or requires it by default (fresh installs do not create
> `/opt/pierwave/web/dist`; upgrades preserve an existing tree's contents). Old `<0.20.5`
> releases may still ship it, and old installs / old `--web-archive` / `PIERWAVE_WEB_ARCHIVE`
> are still verified against that manifest. On `>=0.20.5` an explicit value is rejected with a
> clear bilingual error (the frontend is embedded, no web-archive is published and the signed
> manifest no longer lists one) — never silently skipped and never installing unverified
> content. Use `PIERWAVE_WEB_DIR` for an external frontend override. Installing a new release
> with an old `install.sh` (`<=0.20.5`) may still look for the web tar and fail; use the
> `scripts/install.sh` from the new release. The systemd unit no longer sets `PIERWAVE_WEB_DIR`,
> so an `embed-web` binary serves the embedded SPA by default, managed old-template units
> are refreshed on upgrade, and custom units are kept; unset `PIERWAVE_WEB_DIR` to serve the
> compiled-in SPA. Embedded assets with a `.gz` sibling are
> gzip-only; identity requests inflate once on demand and cache the result. Cache headers,
> ETags and 304 semantics match filesystem mode. See [EMBEDDED-WEB.md](EMBEDDED-WEB.md).

## 发布前必须做的真机验证（现在是发布闸门）

打 `v*` tag 只触发 `.github/workflows/release.yml`。`web` job 先构建前端 artifact，
发布闸门 `verify before publish` 依赖它：

1. 校验 ref 必须是 `v*` tag（手动 `workflow_dispatch` 时也要把 ref 选成 tag）；
2. `verify` 依赖 `web`：下载 web artifact 并解压到 `web/dist`，用 `--features embed-web`
   和 `PIERWAVE_EMBED_WEB_DIR` 构建 `pierwave-master`；最小发布冒烟在临时工作目录、
   不设 `PIERWAVE_WEB_DIR` 启动绝对路径二进制，验证 `--version` + 建库 +
   `/api/v1/health` + 默认内嵌 SPA（含 hashed `/assets/*.js` 与 SPA fallback），并另跑
   一次确认显式 `PIERWAVE_WEB_DIR` 仍可覆盖；
3. 跑 `./scripts/verify-xray.sh`——与 `Verify Xray` workflow 完全相同的真实 Xray 全链路。

`linux` matrix 显式 `needs: [verify, web]`。**验证失败时不会构建、签名或发布 linux
release 产物**（内部 web artifact 只在 workflow 内使用），不存在「verify 红了但 release
已经发出去」的并行窗口。`Verify Xray` 自己保留
每周一与手动触发（不再在 tag 上重复并行触发），用于发现「代码没动但上游 Xray 变了」。
realm / nftables 的验证 workflow 仍各自独立，它们验证 Agent 侧的引擎，不参与主控产物的闸门。

手动跑（推荐在发版前自己先跑一次）：

```bash
make verify-xray
```

下面这段是本地手跑的说明，保留作为排查参考。

> **English.** A `v*` tag now triggers only `release.yml`. The `web` job builds the frontend
> artifact first; the `verify before publish` gate depends on it, requires a tag ref,
> extracts its artifact to
> `web/dist`, builds the master with `--features embed-web` and
> `PIERWAVE_EMBED_WEB_DIR`, runs a minimal release smoke in a temporary cwd with
> `PIERWAVE_WEB_DIR` unset (`--version`, database creation, `/api/v1/health`, the embedded
> SPA with a hashed `/assets/*.js` and SPA fallback), and a second smoke proving an explicit
> `PIERWAVE_WEB_DIR` still overrides it. Then it runs the same real-Xray round-trip as
> `scripts/verify-xray.sh`. The `linux` matrix has `needs: [verify, web]`, so no linux
> release artifact is built, signed or published unless verification passes (the internal
> web artifact is only used within the workflow). The standalone `Verify Xray`
> workflow remains for the weekly schedule and manual runs; the realm/nftables workflows stay
> independent because they verify agent-side engines rather than the master artifact.

## realm 引擎的验证（已进 CI）

`.github/workflows/verify-realm.yml` 在 Linux runner 上：下载 realm v2.9.6 官方二进制、
**按 `scripts/realm-checksums.txt` 校验哈希**、用我们生成的配置形状起一个 endpoint、
真实走一遍 TCP 转发。失败时贴出 realm 日志。

它守两件事：

1. 我们生成的 `realm.toml` 被真实二进制接受（字段名、`balance` 语法、endpoint 结构）；
2. 清单里的哈希没写错——写错了这步会红。

升级 realm 版本时同步改三处：`scripts/realm-checksums.txt`、`crates/agent/src/realm.rs` 的注释、
本文件里的版本号。

## 真机验证的判定标准

```bash
# 在一台能访问 GitHub 的 Linux 机器上（不需要 root）
curl -fsSL "https://raw.githubusercontent.com/jacob-bytes/pierwave/main/scripts/verify-xray-bootstrap.sh?$(date +%s)" | bash
```

必须看到 `PASS 真实 Xray 全链路验证通过`。这条检查能抓到单元测试与 e2e 都抓不到的问题——
历史上一共抓到过：

- `streamSettings` 写成 `stream`（Xray 静默忽略传输与 TLS 配置）
- 用户级统计挂在 `policy.system` 而不是 `policy.levels`（计费永远是 0）

## 打 tag 前 / Before tagging

两条轨道各自 bump 自己仓库的 `[workspace.package].version`，**不要**在发 Agent 时顺手改主控的
版本，反之亦然：

```bash
# 主控：在 pierwave 仓库根目录执行
VERSION=0.19.0                 # 占位，换成本次要发布的版本
sed -i '' "s/^version = \"[0-9]*\.[0-9]*\.[0-9]*\"/version = \"${VERSION}\"/" Cargo.toml   # macOS
cargo check --workspace        # 让 Cargo.lock 跟上
```

Agent 仓同理：在 `pierwave-agent` 仓库根目录把它自己的 `[workspace.package].version` 改成
Agent 的版本号，**不要**改主控的 `Cargo.toml`。

主控版本由已认证的 `/api/v1/version` 返回，面板左下角和设置页都读它（匿名
`/api/v1/health` 不再暴露版本）；Agent 版本由心跳上报、服务器列表显示。不 bump
就会看到「发布 v0.19.x、面板显示旧版本」的错位。

`proto-v0.1.0` / `common-v0.2.1` 这类共享 tag 是给 Agent 仓固定依赖用的源码 tag，不触发发布
workflow。改协议或公共工具时先发对应 tag、再升 Agent 仓的依赖，最后才发 Agent。

> **English.** Each track bumps its own `[workspace.package].version`; never bump the
> master version while releasing the agent, or vice versa. The master version is returned by
> the authenticated `/api/v1/version` endpoint (the anonymous `/api/v1/health` no longer
> exposes it) and shown in the sidebar and settings; the agent reports its version in
> heartbeats and it shows up in the server list. Shared tags such as `proto-v0.1.0` and
> `common-v0.2.1` pin source dependencies for the agent repository and do not trigger a
> release workflow: cut them first when the protocol or shared helpers change, bump the
> agent's pinned dependency, then release the agent.

## 打 tag / Tagging

两条轨道互不影响：**主仓 `v*` 只出主控，Agent 仓 `v*` 只出 Agent**。

### 主控（`pierwave` 仓库）

```bash
git tag -a v0.19.0 -m "feat: 面板支持中英文切换与语言记忆
fix: 修复 Linux 构建产物仅有 5KB 的问题"
git push origin v0.19.0
```

推送 tag 会触发主仓的 `.github/workflows/release.yml`：

1. `web` job 先构建并预压缩前端，打成 `pierwave-web-<tag>.tar.gz`（内容为 `dist/`），
   断言 `dist/index.html` 存在且含 `id="root"`、包体尺寸合理；它只是 workflow 内部
   artifact，供 verify 与 linux 解压后做 embed 构建，**不是** release 资产；
2. `verify` job 先跑发布闸门（tag ref 校验 → 下载 web artifact 解压到 `web/dist` → 用
   `--features embed-web` 构建 → 生成并上传 `schema-compat` 资产 → 最小发布冒烟默认
   内嵌 SPA 与显式覆盖各一次 → 真实 Xray 全链路）；
3. 验证通过后，`linux` matrix 在 `cross build` 前把同一个 web artifact 下载到与发布 dist
   分离的目录（`web-artifact/`）并解压，用 `--features embed-web` 和
   `PIERWAVE_EMBED_WEB_DIR` 构建 `x86_64-unknown-linux-musl` 与
   `aarch64-unknown-linux-musl` 的 `pierwave-master`；`dist/` 只放主控二进制与
   `schema-compat`（打包时会断言不存在 `dist/pierwave-web-*`），签名清单只覆盖这两者
   （同一份 `.sig` 覆盖 `SHA256SUMS-<target>`）；
4. **实际执行产物**：x86_64 在临时工作目录、不设 `PIERWAVE_WEB_DIR` 跑 `--version` +
   最小启动 + 健康检查 + 内嵌首页、`/assets/*.js` 与 SPA fallback；aarch64 在 qemu 下只跑
   `--version`，这一步仍是 advisory（`continue-on-error`），aarch64 的完整启动 + health +
   SPA 由 CI 的 `aarch64` job 阻塞覆盖（见 [QUALITY.md](QUALITY.md)）；覆盖范围仅主控
   二进制，不含真机 Agent/Xray；
5. 校验主控产物尺寸（小于 500KB 视为构建失败，直接让 workflow 红掉）；
6. 生成校验清单 `SHA256SUMS-<target>` 并用私钥签名出 `SHA256SUMS-<target>.sig`；
7. 以 tag 消息作为 release 正文，并在后面附上发布资产清单，上传主控二进制、清单、签名与
   （x86_64 job 上传一次的）`schema-compat`；不发布 web tar。

主仓 release 的资产清单：

- `pierwave-master-x86_64-unknown-linux-musl`、`pierwave-master-aarch64-unknown-linux-musl`
- `schema-compat`（`compatible` 或 `breaking`；两个 target 的签名清单都覆盖它）
- `SHA256SUMS-<target>` + `SHA256SUMS-<target>.sig`
  （签名清单只覆盖 `pierwave-master-<target>` 与 `schema-compat`；不含 web tar）

`pierwave-web-<tag>.tar.gz` 不在 release 资产里；它只是 workflow 内部 artifact。旧 release
（`<0.20.5`）仍可能有该包：`scripts/install.sh` 对旧版本保留验签安装（旧 `--web-archive` /
`PIERWAVE_WEB_ARCHIVE` 也只为这些旧版本保留）；`>=0.20.5` 默认使用内嵌 SPA，不请求该资产，
显式指定 `--web-archive` 会明确报错（新版本不再发布 web-archive；外部覆盖用
`PIERWAVE_WEB_DIR`）。使用旧版 install.sh（`<=0.20.5`）安装新 release 时可能仍会找 web tar
而失败，请用新 release 自带的 `scripts/install.sh`。没有 `schema-compat` 的旧发布仍可安装，
回退用二进制 `--schema-compat` 探测；Agent 分发目录从 `jacob-bytes/pierwave-agent` 的
release 单独下载（见 [DEPLOY.md](DEPLOY.md)）。

Rust 版本由仓库根目录的 `rust-toolchain.toml` 固定（当前 `1.98.1`）；CI 用
`rustup toolchain install` 读这个文件，不再依赖会漂移的 `@stable`。升级工具链时先确认
`make check` 全绿，再改文件里的 `channel`。

> **English.** A tag push triggers `release.yml`: the `web` job builds and
> precompresses the SPA into `pierwave-web-<tag>.tar.gz` (containing `dist/`), asserts
> `dist/index.html` has `id="root"` and the archive size is sane; it is only a workflow-internal
> artifact, not a release asset. The `verify` job depends
> on it, extracts it to `web/dist`, builds with `--features embed-web`, and gates the run
> (tag check → generate and upload `schema-compat` → release smoke → real-Xray
> round-trip). The Linux matrix
> downloads/extracts the same artifact into a directory separate from the release dist
> (`web-artifact/`) before its `cross build` (also with the feature and
> `PIERWAVE_EMBED_WEB_DIR`); `dist/` holds only the master binary and `schema-compat` (the
> packaging step asserts no `dist/pierwave-web-*` exists), and each target's
> `SHA256SUMS-<target>` covers only those two. The matrix then executes the musl master artifacts (native x86_64 version,
> startup, health, embedded index, `/assets/*.js` and SPA fallback with `PIERWAVE_WEB_DIR`
> unset; aarch64 `--version`
> under qemu as an advisory probe — full aarch64 startup/health/SPA is covered by the blocking
> CI `aarch64` job, not here), checks their size, signs the checksum manifest (covering binary +
> `schema-compat`)
> and publishes master binaries, manifests, signatures and `schema-compat` with a generated
> asset list (including `schema-compat`) appended to the tag body. The Rust toolchain is pinned in `rust-toolchain.toml`
> (currently `1.98.1`) and CI
> installs that exact channel instead of floating `@stable`; bump the file only after
> `make check` passes on the new version.
> The web tar is not among the release assets. Installers keep the verified web-bundle path
> for old `<0.20.5` releases only (including old `--web-archive` / `PIERWAVE_WEB_ARCHIVE`);
> `>=0.20.5` defaults to the embedded SPA, never requests the bundle, and rejects an explicit
> `--web-archive` with a clear bilingual error (no web-archive is published; use
> `PIERWAVE_WEB_DIR` for an external frontend override). Installing a new release with an old
> `install.sh` (`<=0.20.5`) may still look for the web tar and fail; use the new release's
> `scripts/install.sh`.

### Agent（`pierwave-agent` 仓库）

```bash
# 独立仓库；主仓的 crates/agent 只是过渡期源码，用于 e2e 与验证，不随主控发布
cd ../pierwave-agent
git tag -a v0.19.0 -m "feat: 收敛器支持 xxx
fix: 修复 yyy"
git push origin v0.19.0
```

推送 tag 会触发 Agent 仓的 `.github/workflows/release.yml`，每个 target 产出一套：

- `pierwave-agent-x86_64-unknown-linux-musl`
- `pierwave-agent-aarch64-unknown-linux-musl`
- `SHA256SUMS-<target>`
- `SHA256SUMS-<target>.sig`

流程与主仓一致（尺寸校验、签名、用 tag 消息当正文），但**不产出主控**，只有上面这些 Agent 产物；
未配置 `PIERWAVE_RELEASE_SIGNING_KEY` 时直接失败，不允许发无签名产物。

> 只发 Linux（x86_64 / aarch64）。macOS 不再构建——主控和 agent 都只跑在服务器上。

> **English.** The two release tracks are independent: a `v*` tag in the master repository
> ships only the master, a `v*` tag in the agent repository ships only the agent. The master
> workflow builds `pierwave-master` for `x86_64-unknown-linux-musl` and
> `aarch64-unknown-linux-musl`, checks artifact size (under 500KB fails the build), writes and
> signs `SHA256SUMS-<target>`, and publishes with the annotated tag message as the release
> body. The agent workflow does the same from `pierwave-agent` and publishes
> `pierwave-agent-<target>`, `SHA256SUMS-<target>` and `SHA256SUMS-<target>.sig` per target —
> no master artifacts. It refuses to publish unsigned artifacts when
> `PIERWAVE_RELEASE_SIGNING_KEY` is missing. Linux only; macOS is no longer built.

## 校验 / Verify

发布后确认 assets 尺寸合理（Agent ≈ 7.5–8.8 MB、主控 ≈ 15–17.7 MB；
主控低于 500KB 会被 workflow 判为构建失败），并核对：

```bash
shasum -a 256 -c SHA256SUMS-<target>
```

> **English.** After publishing, sanity-check the asset sizes (agent ≈ 7.5–8.8 MB, master
> ≈ 15–17.7 MB; anything under 500KB is a broken build) and verify the checksum manifest with
> `shasum -a 256 -c SHA256SUMS-<target>`. The `.sig` next to it is checked by the installer
> and the agent against the compiled-in public key.
