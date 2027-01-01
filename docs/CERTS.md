# 证书管理（第一步：上传 + 部署，暂不做 ACME）

TLS 节点没有证书就是空壳。这轮先打通「证书进系统 → 推到服务器 → 被 Xray 引用」，
把网络依赖最重的 ACME 留到下一步——否则一个 DNS/端口问题就会把整条链路卡住。

## 1. 数据模型

```sql
CREATE TABLE certificates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  domains TEXT NOT NULL,      -- JSON 数组
  cert_pem TEXT NOT NULL,
  key_pem TEXT NOT NULL,
  not_before INTEGER NOT NULL,
  not_after INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
```

上传时用 `x509-parser` 解析 PEM：拿 SAN 里的域名、有效期；解析失败返回 400 中文错误。
**私钥永不出现在任何 GET 响应里**（列表只回 `has_key`）。

## 2. 节点引用

`nodes` 增加 `cert_id TEXT NULL`（迁移 0006）。约束：

- `security = tls` 的节点必须绑定证书，否则 apply 时该节点进 warnings 并跳过；
- 历史 TLS 节点没绑证书或绑定的证书不存在时：apply 跳过、订阅过滤，节点列表
  常驻「TLS 缺少证书，已跳过」标记（与 apply / 订阅同一判据）；
- `security = reality` 不需要证书；
- 证书不存在 → 400。

## 3. 下发

`desired::render` 时，把被引用证书写成 `ManagedFile`：

```
/usr/local/etc/xray/certs/{cert_id}.pem    (0644)
/usr/local/etc/xray/certs/{cert_id}.key    (0600)
```

同时把节点的 `stream.tlsSettings.certificates` 设成这两个路径（若片段里已显式给了**非空且成对**的证书路径，以片段为准，不强改）。
表单骨架不再生成 `certificates: [{certificateFile: "", keyFile: ""}]` 这类空占位；
即使历史片段里残留了空路径，配置生成也会忽略并移除占位，再写入绑定证书的真实路径。

Agent 侧的 `apply_files` 已经是「写临时文件 → rename」，不需要改协议。

## 4. 过期

列表接口返回 `days_left`。`<= 30` 天在概览告警里计数（`alerts.expiring_certs`），不做自动续期（ACME 那轮再做）。

## 5. 本轮不做

- ACME 签发（HTTP-01 / DNS-01）——下一轮；
- 证书推送到 nginx；
- 证书吊销 / CRL。

## 6. Xray 26 的 TLS 约束 / Xray 26 TLS constraints

**空证书占位不是显式配置。** 旧表单骨架会写
`tlsSettings: { certificates: [{ certificateFile: "", keyFile: "" }] }`。它会被当成
「管理员已显式配置证书」而阻止绑定证书写入，最终 Xray 因空路径启动失败。现在：

- 表单骨架不再生成 `certificates` 空占位；
- `xray.rs` 只把同时带非空 `certificateFile` + `keyFile`（或成对内联 PEM）的条目
  视为显式证书，空路径条目一律忽略并移除；
- 绑定证书仍写入
  `/usr/local/etc/xray/certs/{cert_id}.pem`（0644）与同目录 `.key`（0600）。

**`allowInsecure` 只属于客户端。** Xray 26 会拒绝服务端入站 `tlsSettings` 里的
`allowInsecure`，因此生成下发给 Agent 的配置时会移除该字段；订阅导出器仍从节点片段
读取 `streamSettings.tlsSettings.allowInsecure`，为客户端生成
`allowInsecure=1` / `skip-cert-verify` / `insecure` 参数。管理员在节点 JSON 里保留该
字段即可控制订阅，服务端配置不会带它。

**Xray 26 客户端已移除 `allowInsecure`。** 26.11.9 起，按 URI 生成的 Xray 客户端配置
含 `tlsSettings.allowInsecure` 会在配置期被拒绝（`The feature "allowInsecure" has been
removed and migrated to "pinnedPeerCertSha256"(pcs) and "verifyPeerCertByName"(vcn)`）。
因此自签/私有 CA 的 TLS 节点在 Xray 26 客户端上需要证书 pin（`pinnedPeerCertSha256`）
或直接换公网 CA；mihomo / sing-box 与仍兼容旧字段的客户端可继续使用 `allowInsecure`。
面板仍会输出 `allowInsecure=1`（VMess URI 也带 `allowInsecure`）以兼容这些客户端；
公网 CA 证书不需要跳过校验，不受影响。REALITY 不使用证书跳过字段。

**自签证书的限制。** 自签证书不会被客户端默认信任。除了让客户端跳过校验
（`allowInsecure`，会失去服务端身份认证，等于能被中间人劫持）之外，没有别的
免配置路径：需要在每台客户端手动安装/信任该证书，或改用公网 CA 签发的证书。
面板不提供「自动信任自签证书」的开关；生产环境推荐公网 CA 或 ACME。

### English

**An empty certificate placeholder is not an explicit certificate.** The old form
skeleton wrote `tlsSettings: { certificates: [{ certificateFile: "", keyFile: "" }] }`.
That was treated as an explicit certificate and blocked the bound certificate from being
written, so Xray failed to start with empty paths. Now the form skeleton omits the empty
`certificates` entry, `xray.rs` only treats entries with a non-empty `certificateFile` +
`keyFile` pair (or a paired inline PEM) as explicit, and empty-path entries are ignored and
removed. Bound certificates are still written to `/usr/local/etc/xray/certs/{cert_id}.pem`
(0644) and the sibling `.key` (0600).

**`allowInsecure` is client-only.** Xray 26 rejects `allowInsecure` inside the server-side
inbound `tlsSettings`, so generated desired state strips it. Subscription exporters still
read the node fragment's `streamSettings.tlsSettings.allowInsecure` and emit
`allowInsecure=1` / `skip-cert-verify` / `insecure` for clients. Admins control the
subscription flag through the node JSON; the server config never carries it.

**Xray 26 clients removed `allowInsecure`.** Since 26.11.9, an Xray client config created
from a URI with `tlsSettings.allowInsecure` is rejected at config load (`The feature
"allowInsecure" has been removed and migrated to "pinnedPeerCertSha256"(pcs) and
"verifyPeerCertByName"(vcn)`). Self-signed / private-CA TLS nodes therefore need a
certificate pin (`pinnedPeerCertSha256`) or a public CA on Xray 26 clients; mihomo,
sing-box and clients that still accept the legacy field can keep using `allowInsecure`.
PierWave still emits `allowInsecure=1` (and now includes `allowInsecure` in VMess URIs) for
those clients; nodes with public CA certificates need no bypass and are unaffected.
REALITY does not use the certificate-bypass fields.

**Self-signed certificate limits.** Clients do not trust self-signed certificates by
default. Either make clients install/trust the certificate manually, or use a publicly
trusted CA. Skipping verification (`allowInsecure`) removes server authentication and is
open to interception. The panel intentionally has no "trust my self-signed cert
automatically" switch; public CAs or ACME are recommended for production.

**Legacy TLS nodes without a usable certificate.** A legacy TLS node with no bound
`cert_id` (and no explicit certificate in the fragment), or whose bound certificate no
longer exists, is skipped by apply, filtered out of subscriptions, and marked as "TLS
certificate missing, skipped" in the node list. All three use the same check.

## 7. 下发的证书 / 私钥清理 / Cleaning up deployed certificates and keys

Agent 的 `apply_files` 仍是「全部写 `.new` 临时文件 → 逐个 rename”；这一步失败
不会触碰线上文件，也不会清理任何旧证书。成功写入的路径会并入 `state_dir` 下的
`managed-files.json`（0600，只含路径与内容哈希，不含证书内容）。旧状态目录没有这份
清单时，从 `xray-applied.json.files` 迁移；token 或 `server_id` 不匹配则整份忽略。

只有整轮 apply 成功（xray 校验、重启、健康检查通过且不在 `restart_pending`）后，
才清理「历史清单里记录、但最新 Desired files 已不再包含」的旧路径。清理前逐项
验证：词法路径必须在允许根目录内（拒绝 `..` / 越界）；目标必须是普通文件、不是
符号链接；父目录真实路径必须在允许根目录内；当前内容哈希必须与清单一致。当前
期望文件、外部文件、被用户改过内容的文件、符号链接与越界路径一律保留（不再追踪
的条目会从清单移除）；权限等暂时性删除失败保留条目，下一次成功 apply 重试。
清理自身失败只记 warn，不把已经成功的 apply 变成失败。

**顺序与回滚。** 文件先落盘、再应用转发与 xray 配置。apply 在 xray 校验失败、
重启失败、健康检查失败并回滚，或 `restart_command` 为空（`restart_pending`）时
都不会清理旧证书/私钥，回滚后的旧配置仍能引用它们；只有后续真正成功的一轮才清理。
`managed-files.json` 记录本轮已写入的文件（包括 xray 最终失败的情况），因此下一次
成功收敛仍能清理那些不再期望的路径。启动时不会扫描目录删除「看起来像证书」的
文件；清理候选只来自这份持久化清单。

### English

Agent `apply_files` still stages every managed file as a `.new` temp file and renames
it only after all writes succeed; a failure in this step touches neither live files
nor any old certificate. Successfully written paths are merged into
`state_dir/managed-files.json` (0600; paths and content hashes only, no certificate
content). A legacy state dir without this manifest migrates from
`xray-applied.json.files`; a token or `server_id` mismatch discards the whole manifest.

Stale paths (recorded in the historical manifest but absent from the latest desired
files) are cleaned only after the whole apply succeeds — xray validation, restart and
health checks passed, and the state is not `restart_pending`. Before deleting, each
candidate is checked: the lexical path must be inside an allowed root (no `..` or
out-of-root paths); the target must be a regular file, not a symlink; the parent's
resolved path must still be inside an allowed root; and the current content hash must
match the manifest. Current desired files, unrelated external files, user-replaced
files, symlinks and out-of-root paths are always kept (those entries stop being
tracked); transient failures such as permissions keep the record for the next
successful apply. Cleanup failures only log a warning and never turn a successful
apply into a failure.

**Ordering and rollback.** Files land first, then forwards and xray apply. When xray
validation, restart or health checks fail and roll back, or when `restart_command` is
empty (`restart_pending`), no old certificate or key is cleaned, so the rolled-back old
config can still reference them. Only a later genuinely successful apply cleans up.
The manifest records files written in that round (even if xray later fails), so the
next successful convergence can still remove paths no longer desired. Startup never
scans directories for "certificate-looking" files: candidates come only from this
persistent manifest.
