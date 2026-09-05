import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
    open: true,
    // 同时监听 IPv4 与 IPv6 本地回环：避免只绑 ::1 导致 http://127.0.0.1:5173 连不上
    host: true,
  },
  build: {
    target: 'es2020',
    outDir: 'dist',
  },
});