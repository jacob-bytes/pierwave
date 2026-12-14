# i18n 拆包验收截图 / i18n split acceptance screenshots

## 中文

`web/scripts/verify-i18n-split.mjs` 用 Playwright 验证：首访只下载当前 locale 的
词典 chunk，另一份语言不进入首屏请求，也不在 `index.html` 里 modulepreload。
报告在同目录 `report.json`（25 项全部通过；含公开 `/status` 页英文首访读数）。

```bash
cd web
npm run build
node scripts/verify-i18n-split.mjs
```

本次读数（`.gz` 为构建脚本产物字节）：

| 项目 | 修复前（HEAD） | 修复后 |
|---|---|---|
| 中文词典 | `i18n-DUk1mEyP.js` 224,192 B / **72,008 B gz**，被 `index.html` preload | `i18n-zh-uC4OnDcr.js` 205,275 B / **64,249 B gz**，不 preload |
| 英文词典 | `i18n-en-B_Px4zbi.js` 218,307 B / 61,241 B gz | `i18n-en-BN9x70Ab.js` 218,307 B / 61,241 B gz，不 preload |
| 中文首访请求的语言包 | 仅中文 72,008 B | 仅中文 64,249 B |
| 英文首访请求的语言包 | 中文 72,008 B + 英文 61,241 B = 133,249 B | 仅英文 61,241 B |
| 英文首访再切到中文 | 不需要额外请求 | 按需下载 `i18n-zh` 1 次 |
| 中文首访再切到英文 | 按需下载 `i18n-en` 1 次 | 按需下载 `i18n-en` 1 次 |
| 公开 `/status` 页英文首访 | 请求中文 72,008 B + 英文 61,241 B | 只请求英文 61,241 B |

`report.json` 使用 `gzip -9` 测得的字节数（zh 63,443 B、en 61,181 B），与构建
脚本写出的 `.gz` 文件（64,249 B / 61,241 B）口径略有差异。另有不含文案的
i18n 运行时代码块 `i18n-NvGISDXe.js`（19,186 B / 7,076 B gz）仍随入口加载，
它不包含任何一面语言的文案。

## English

`web/scripts/verify-i18n-split.mjs` uses Playwright to verify that the first visit
downloads only the current locale's dictionary chunk; the other language is neither
requested on first paint nor module-preloaded from `index.html`. Results are in
`report.json` (25/25 passing; includes the public `/status` English-first-visit reading).

```bash
cd web
npm run build
node scripts/verify-i18n-split.mjs
```

Readings (`.gz` = precompressed build artifact bytes):

| Item | Before (HEAD) | After |
|---|---|---|
| Chinese dictionary | `i18n-DUk1mEyP.js` 224,192 B / **72,008 B gz**, preloaded by `index.html` | `i18n-zh-uC4OnDcr.js` 205,275 B / **64,249 B gz**, not preloaded |
| English dictionary | `i18n-en-B_Px4zbi.js` 218,307 B / 61,241 B gz | `i18n-en-BN9x70Ab.js` 218,307 B / 61,241 B gz, not preloaded |
| Chinese first visit | Chinese only, 72,008 B | Chinese only, 64,249 B |
| English first visit | Chinese 72,008 B + English 61,241 B = 133,249 B | English only, 61,241 B |
| English first visit → Chinese | already loaded | lazy-loads `i18n-zh` once |
| Chinese first visit → English | lazy-loads `i18n-en` once | lazy-loads `i18n-en` once |
| Public `/status` English first visit | Chinese 72,008 B + English 61,241 B | English only, 61,241 B |

`report.json` records `gzip -9` sizes (zh 63,443 B, en 61,181 B), slightly different
from the precompressed `.gz` artifacts (64,249 B / 61,241 B). A tiny copy-free i18n
runtime chunk `i18n-NvGISDXe.js` (19,186 B / 7,076 B gz) still ships with the entry;
it contains no translated copy.
