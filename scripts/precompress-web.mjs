#!/usr/bin/env node
// 为 Vite 产物生成 `.gz` 预压缩副本（构建期一次性完成，运行期直接发字节）。
//
// 用法：
//   node scripts/precompress-web.mjs [web/dist]
//
// 约定：
// - 只处理文本类资源（HTML / JS / CSS / SVG / JSON / map 等），图片、字体、
//   音视频本身已压缩，再 gzip 只会浪费时间；
// - 输出 `foo.js.gz`（保留完整原扩展名），与 tower-http `ServeDir`
//   `precompressed_gzip()` 的查找规则一致；
// - 同一目录重复运行是幂等的：覆盖旧 `.gz`，Vite 构建已清空 dist；
// - 不修改任何原文件，是否发送 `.gz` 由服务端按 `Accept-Encoding` 协商。

import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import path from "node:path";

const TEXT_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".svg",
  ".json",
  ".map",
  ".txt",
  ".xml",
  ".webmanifest",
]);

const root = path.resolve(process.argv[2] ?? "web/dist");

async function collect(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collect(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

async function main() {
  let info;
  try {
    info = await stat(root);
  } catch {
    console.error(
      `precompress-web: 目录不存在：${root}（先跑 vite build） / dist directory not found`,
    );
    process.exit(1);
  }
  if (!info.isDirectory()) {
    console.error(`precompress-web: 不是目录：${root}`);
    process.exit(1);
  }

  const files = await collect(root);
  let written = 0;
  let sourceBytes = 0;
  let gzipBytes = 0;

  for (const file of files) {
    const name = path.basename(file);
    if (name.endsWith(".gz") || name.endsWith(".br")) continue;
    if (!TEXT_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;

    const source = await readFile(file);
    // 1 字节文件的 gzip 头比正文还大；太小就交给服务端现压。
    if (source.length < 256) continue;

    const compressed = gzipSync(source, { level: 9 });
    await writeFile(`${file}.gz`, compressed);
    written += 1;
    sourceBytes += source.length;
    gzipBytes += compressed.length;
  }

  if (written === 0) {
    console.log(`precompress-web: 没有可压缩文件（${root}）`);
    return;
  }
  const saved = sourceBytes === 0 ? 0 : Math.round((1 - gzipBytes / sourceBytes) * 100);
  console.log(
    `precompress-web: ${written} 个文件 → .gz，` +
      `${sourceBytes} B → ${gzipBytes} B（省 ${saved}%）`,
  );
}

main().catch((error) => {
  console.error(`precompress-web: 失败 / failed: ${error?.stack ?? error}`);
  process.exit(1);
});
