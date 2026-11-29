// 文件用途：前端 Vite 开发与构建配置。根目录是 src/，产物固定输出到仓根 dist/（显式清空旧产物），
// 开发服务只绑回环 127.0.0.1:5173 且端口被占时直接失败，避免和 Tauri 的 devUrl 对不上。

import { defineConfig } from 'vite'

export default defineConfig({
  root: 'src',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2020',
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
})
