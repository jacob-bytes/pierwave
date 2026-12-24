# 内嵌前端（embed-web / Embedded web）

`pierwave-master` 可以通过 Cargo feature `embed-web` 把 `web/dist` 在编译期嵌入二进制。
不启用该 feature 时行为完全不变：静态资源仍由 `PIERWAVE_WEB_DIR`（默认 `web/dist`）
指向的文件系统目录提供，构建也不要求 `web/dist` 存在。

> **English.** `pierwave-master` can embed `web/dist` into the binary at compile time via the
> Cargo feature `embed-web`. Without the feature nothing changes: static assets are still
> served from the `PIERWAVE_WEB_DIR` directory on disk (default `web/dist`), and the build
> does not require `web/dist` to exist.

## 构建 / Building

```bash
make web-build
cargo build --release -p pierwave-master --features embed-web
```

`make web-build` 会先跑 Vite 构建，再执行 `scripts/precompress-web.mjs` 生成 `.gz` 变体。
启用 feature 时 `build.rs` 要求 dist 目录存在 `index.html`，缺目录 / 缺入口会以清晰的
错误终止构建。默认读取 `<CARGO_MANIFEST_DIR>/../../web/dist`；也可以用构建时环境变量
`PIERWAVE_EMBED_WEB_DIR` 指向另一个 dist 目录（相对路径按构建进程的工作目录解析）。

- 构建期看到的是文件系统里的 `web/dist`；运行期不再读它。
- 嵌入表按相对路径排序，ETag 由内容长度 + FNV-1a 计算，同一份 dist 的输出可复现。
- 如果某文件旁边存在 `<file>.gz`，只嵌入 gzip 字节（`raw = None`）；`.gz` 文件本身不
  是独立 URL。没有 `.gz` 的文件（小文本、字体、图片等）嵌入原始字节。
- 若 `.gz` 的修改时间早于源文件（可能是旧产物），构建直接失败并提示重新
  `make web-build`，不会静默发送旧压缩内容。
- `build.rs` 对 `build.rs`、`PIERWAVE_EMBED_WEB_DIR`、dist 根目录及其所有子目录/文件
  发出 `rerun-if-changed`；重新构建前端后再次 `cargo build` 会自动重新嵌入。

> **English.** `make web-build` runs the Vite build and then
> `scripts/precompress-web.mjs` to produce `.gz` variants. With the feature on, `build.rs`
> requires an `index.html` in the dist directory and fails with a clear error when it is
> missing. It reads `<CARGO_MANIFEST_DIR>/../../web/dist` by default; the build-time
> environment variable `PIERWAVE_EMBED_WEB_DIR` can point at another dist directory (relative
> paths are resolved from the build process's working directory). The build sees the dist
> on disk; runtime never touches it. The embedded table is sorted by relative path and ETags
> are content length + FNV-1a, so the same dist produces reproducible output. When a
> `<file>.gz` sibling exists, only the gzip bytes are embedded (`raw = None`); `.gz` files are
> never standalone URLs. Files without `.gz` (small text, fonts, images) embed raw bytes. If a
> `.gz` file is older than its source, the build fails and asks for `make web-build` again
> instead of silently serving stale compressed content. `build.rs` emits
> `rerun-if-changed` for itself, `PIERWAVE_EMBED_WEB_DIR`, the dist root and every
> subdirectory/file, so a fresh frontend build is re-embedded by the next `cargo build`.

## 运行期选择 / Runtime selection

| 构建 | `PIERWAVE_WEB_DIR` | 静态资源来源 |
|---|---|---|
| 未启用 `embed-web` | 未设置 | 文件系统 `web/dist`（原有行为） |
| 未启用 `embed-web` | 已设置 | 文件系统 `PIERWAVE_WEB_DIR`（原有行为） |
| 启用 `embed-web` | 未设置 | 编译期内嵌表 |
| 启用 `embed-web` | 已设置（包括空值） | 文件系统 `PIERWAVE_WEB_DIR`（显式覆盖始终优先） |

启动日志会说明当前模式：`web = embedded (web/dist compiled in; ...)` 或
`web dir = <path>`。显式 `PIERWAVE_WEB_DIR` 永远走文件系统，可用于开发、替换前端或排障；
systemd 安装器**不再写** `PIERWAVE_WEB_DIR`，所以新装/升级后的 `embed-web` 二进制默认
使用内嵌 SPA。

**安装器版本门槛（0.20.5）：** 对 `>=0.20.5` 的目标版本，`install` / `upgrade` 默认不再
下载、也不要求 `pierwave-web-<tag>.tar.gz`：`fetch_web` 不请求该资产，全新安装不会创建
`/opt/pierwave/web/dist`。从旧版升级时，已有 `/opt/pierwave/web/dist` 的原内容保持不动，
供回滚到未启用 feature 的旧二进制按 `WorkingDirectory=/opt/pierwave` 下的相对路径
`web/dist` 继续使用。新 release 不再发布这个 web tar：release workflow 只把它当作内部
artifact 给 embed 构建（以及 verify）解压 `web/dist`，它不会上传为 GitHub Release 资产，
也不会出现在 `SHA256SUMS-<target>` 里。`<0.20.5` 的旧 release 仍可能有该包，安装器为旧
版本保留原来的验签安装逻辑（缺包且没有可保留的前端时仍然失败），`--web-archive` /
`PIERWAVE_WEB_ARCHIVE` 也只适用于这些仍发布 web 包的旧版本。对 `>=0.20.5` 显式传入
`--web-archive` / `PIERWAVE_WEB_ARCHIVE` 会得到明确的双语错误（新版本内嵌前端、不再发布
web-archive，签名清单里也没有它可供验签），不会静默跳过，也不会安装未验证的内容；要运行期
改用文件系统前端，请显式设置 `PIERWAVE_WEB_DIR`。使用旧版 install.sh（`<=0.20.5`）安装
新 release 时可能仍会去找 web tar 而失败，请使用新 release 自带的 `scripts/install.sh`。
首页健康检查不会跳过：仍要求 `/` 返回包含 `<div id="root">` 的 HTML（内嵌二进制由
编译期 SPA 提供）；失败文案会区分内嵌与旧版文件系统模式。`status` 在无 `web/dist`
且已安装 `>=0.20.5` 时显示 `embedded`，不会把不存在的 `web/dist` 报成错误。
升级时旧的受管 unit 模板（带 `PIERWAVE_WEB_DIR`）会自动刷新为不带该变量的新模板，
自定义/手写 unit 则保留并打印 warning。

> **English.** The startup log states the active mode (`web = embedded ...` or
> `web dir = <path>`). An explicit `PIERWAVE_WEB_DIR` always uses the filesystem and is the
> override for development, custom frontends or debugging. The systemd installer no longer
> writes `PIERWAVE_WEB_DIR`, so newly installed/upgraded `embed-web` binaries serve the
> embedded SPA by default.
>
> **Installer version gate (0.20.5):** for targets `>=0.20.5`, `install` / `upgrade` no
> longer download or require `pierwave-web-<tag>.tar.gz` by default: `fetch_web` makes no
> request for the asset and a fresh install does not create `/opt/pierwave/web/dist`. On an
> upgrade from an older installation the existing `/opt/pierwave/web/dist` keeps its contents
> so a rollback to a feature-off binary can still serve it via the relative `web/dist`
> under `WorkingDirectory=/opt/pierwave`. New releases no longer publish that web tar: the
> release workflow only uses it as an internal artifact for the embed build (and verify),
> never uploads it as a GitHub Release asset and never lists it in `SHA256SUMS-<target>`.
> Releases `<0.20.5` may still ship the bundle, and the installer keeps the original verified
> install path for those old versions (a missing bundle still fails when there is no existing
> frontend to keep); `--web-archive` / `PIERWAVE_WEB_ARCHIVE` only apply to those old releases.
> On `>=0.20.5` an explicit `--web-archive` / `PIERWAVE_WEB_ARCHIVE` is rejected with a clear
> bilingual error (the release embeds the frontend and no longer publishes a web-archive, and
> its signed manifest no longer lists one): it is never silently skipped and unverified
> content is never installed. Use `PIERWAVE_WEB_DIR` for a runtime filesystem frontend
> override. Installing a new release with an old `install.sh` (`<=0.20.5`) may still look for
> the web tar and fail; use the `scripts/install.sh` from the new release. The
> `/` health check is never skipped (HTML containing `<div id="root">` is still required) and
> its failure text distinguishes embedded from legacy filesystem mode; `status` shows
> `embedded` when there is no `web/dist` on an installed `>=0.20.5` and does not report the
> absent directory as an error. Upgrading a managed old-template unit (with
> `PIERWAVE_WEB_DIR`) refreshes it to the template without that variable; custom/hand-written
> units are kept with a warning.

## 响应语义 / Response semantics

内嵌模式复用 `static_cache` 的缓存常量与助手，行为与文件系统模式一致：

- `index.html` 与 SPA fallback：`Cache-Control: no-cache`、强 ETag、
  `If-None-Match` 命中返回 304 空 body（保留 Cache-Control / ETag / Vary，去掉
  Content-Length / Content-Type / body）；HEAD 与 GET 同 headers 但 body 为空；
- 带哈希的 `/assets/*`：`Cache-Control: public, max-age=31536000, immutable`，同样支持
  ETag / 304；非哈希资源不套 immutable；
- gzip 与 identity 是不同表示：ETag 用 `-gz` 后缀区分；存在 `.gz` 时两者都带
  `Vary: Accept-Encoding`；
- 客户端接受 gzip（`gzip;q=0` 视为拒绝）且有 `.gz`：直接用 `Bytes::from_static` 发送
  预压缩字节并带 `Content-Encoding: gzip`，外层 CompressionLayer 看到已有编码后不会再压；
- 不接受 gzip 且该资产是 gzip-only：按需用 flate2 解压一次，结果缓存进每个资产一个
  `OnceLock` 的定长缓存（上限 = 资产数，不随请求增长），之后请求只做引用计数克隆；
  没有 `.gz` 的资产直接用内嵌 raw 字节；此时如客户端接受 gzip，由外层
  CompressionLayer 现压，ETag 同样使用 `-gz` 变体（与文件系统模式一致）；
- 支持 GET / HEAD（HEAD 空 body）；其它方法返回 405 与 `Allow: GET,HEAD`；
- 路径先百分号解码，拒绝 `.`、`..`、NUL 与反斜杠等 traversal；查询串忽略；直接请求
  `.gz`、不存在的 `/assets`（含 `/assets` 本身）一律 404，其它未知路径 SPA fallback 到
  `index.html`；`/api` 仍由原 API 路由与 JSON 404 处理，不进入静态处理；
- 每次响应只查编译期表，不调用 `std::fs`、不做每请求压缩；MIME 与 ETag 已在构建期
  预计算。

> **English.** Embedded mode reuses `static_cache`'s constants and helpers and matches the
> filesystem semantics: `index.html` / SPA fallback is `no-cache` with a strong ETag and
> bodyless 304 on `If-None-Match` (keeping Cache-Control / ETag / Vary, dropping
> Content-Length / Content-Type / body); HEAD has the same headers as GET with an empty body;
> hashed `/assets/*` is immutable with ETag / 304; gzip and identity are distinct
> representations whose ETags are distinguished by a `-gz` suffix, with
> `Vary: Accept-Encoding` whenever a `.gz` exists; accepting gzip serves the precompressed
> bytes directly via `Bytes::from_static` with `Content-Encoding: gzip` (the outer
> CompressionLayer skips already-encoded responses); declining gzip on a gzip-only asset
> inflates once with flate2 and caches the result in a fixed `OnceLock` slot per asset
> (bounded by the number of assets, never by request count); assets without `.gz` use their
> embedded raw bytes and may be compressed on the fly by the outer layer with the matching
> `-gz` ETag. GET / HEAD are supported (HEAD is bodyless); other methods get 405 with
> `Allow: GET,HEAD`. Paths are percent-decoded and `.`, `..`, NUL and backslashes are
> rejected; query strings are ignored; direct `.gz` requests and missing `/assets` paths
> (including `/assets` itself) are 404, while other unknown paths fall back to
> `index.html` via SPA routing; `/api` stays on the API routes / JSON 404. Responses only
> look up the compile-time table: no filesystem calls and no per-request compression; MIME
> and ETags are precomputed at build time.

## 测试 / Testing

```bash
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-master --features embed-web
make web-embed-check   # 先 make web-build，再跑上面的测试
```

feature 关闭时：`cargo check -p pierwave-master` 不要求 `web/dist`，现有静态/路由测试
全部不变。feature 打开时：除合成 `EmbeddedAsset` 的纯函数测试外，还会对真实
`web/dist` 验证 index、hashed JS、gzip/identity 协商、304、SPA fallback、缺失资源 404、
直接 `.gz` 404 与 HEAD；另有测试确认 `AppState::new(db, web_dir)` 在 feature 打开时
仍走文件系统（即显式 `PIERWAVE_WEB_DIR` 优先）。

> **English.** With the feature off, `cargo check -p pierwave-master` needs no `web/dist`
> and all existing static/router tests are unchanged. With it on, synthetic `EmbeddedAsset`
> unit tests plus real `web/dist` integration tests cover the index, a hashed JS bundle,
> gzip/identity negotiation, 304, SPA fallback, missing asset 404, direct `.gz` 404 and HEAD.
> A test also confirms `AppState::new(db, web_dir)` still uses the filesystem with the
> feature on, so an explicit `PIERWAVE_WEB_DIR` takes precedence.

## Release 体积 / Release profile

`[profile.release]` 使用 `lto = "fat"` + `codegen-units = 1`（`strip = true` 不变）。
本机 macOS 实测，开启 `embed-web` 后：

```
thin LTO（旧 profile）：21,475,440 字节（约 20.48 MiB）
fat LTO + codegen-units=1：15,558,112 字节（约 14.84 MiB）
约 -27.5%；release 构建约慢 3 倍（55s → 2m53s）
```

嵌入的 gzip-only 资源表相对不嵌 web 的二进制只多约 1.1 MiB（raw+gz 同时嵌
会多约 4.7 MiB，所以不采用）。新 release 不再发布 `pierwave-web-<tag>.tar.gz`：它只是
workflow 内部 artifact，用于 embed 构建（不会进入 release assets 或签名清单）。旧 release
（`<0.20.5`）仍可能带该包，安装器保留旧版本兼容；`>=0.20.5` 的新安装 / 升级默认不再
下载它，外部前端覆盖请用 `PIERWAVE_WEB_DIR`。新安装器不再写 `PIERWAVE_WEB_DIR`。

> **English.** `[profile.release]` now uses `lto = "fat"` and `codegen-units = 1`
> (with the existing `strip = true`). Measured on macOS with `embed-web`: thin LTO
> produced 21,475,440 bytes (~20.48 MiB), fat LTO + one codegen unit produced
> 15,558,112 bytes (~14.84 MiB), about -27.5%, with release build time growing from
> roughly 55s to 2m53s. The gzip-only embedded table adds only ~1.1 MiB over a binary
> without web assets (embedding raw+gz would add ~4.7 MiB). New releases no longer publish
> `pierwave-web-<tag>.tar.gz`: it is only a workflow-internal artifact for the embed build and
> never enters the release assets or the signed manifest. Old releases (`<0.20.5`) may still
> ship it and the installer keeps that compatibility; `>=0.20.5` install/upgrade no longer
> downloads it by default, and an external frontend override uses `PIERWAVE_WEB_DIR`. The new
> installer no longer sets `PIERWAVE_WEB_DIR`.
