import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: {
      // 开发时把 API 与 Agent 通道都转给本地 master
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      output: {
        // zod 只被后台表单页 / 修改密码对话框用；单独切块让公开状态页与
        // 登录页完全下载不到它。react-hook-form / @hookform 不手动切块：
        // 它们跟着 lazy AppShell / 表单页走，避免把入口共享的 React 一起
        // 拖进一个公开页会 preload 的块。
        manualChunks: (id) => {
          if (id.includes("node_modules/zod")) return "zod";
          // 中英词典都只在当前语言首访 / 切换语言时才 import()：不把任何
          // 一份塞进入口或 modulepreload；固定块名方便下载缓存与验收脚本
          // 按块监控（`index.html` 里不应出现 /assets/i18n-(zh|en)-*）。
          if (id.includes("/src/i18n/zh-CN.ts")) return "i18n-zh";
          if (id.includes("/src/i18n/en.ts")) return "i18n-en";
          return undefined;
        },
      },
    },
  },
});
