import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Dev mode proxies the command bridge to `tada serve` (default port); in
// production the built bundle is served by `tada serve` itself — same origin.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/cmd': 'http://127.0.0.1:7427',
      '/health': 'http://127.0.0.1:7427',
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./test/setup.ts'],
  },
})
