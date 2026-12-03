import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const STATIC_SHELL_ASSETS = [
  '/',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-192.png',
  '/icons/maskable-512.png',
  '/icons/monochrome-192.png',
  '/icons/monochrome-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/shortcut-96.png',
]

/** Emit `dist/precache-manifest.json` listing the static shell + every built
 *  chunk/asset (including lazy panels like ItemDetail and TimelineView) so the
 *  service worker precaches the entire app shell on install. */
function precacheManifestPlugin(): Plugin {
  return {
    name: 'tada-precache-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      const built = Object.keys(bundle)
        .filter((fileName) => !fileName.endsWith('.map') && fileName !== 'index.html')
        .map((fileName) => (fileName.startsWith('/') ? fileName : `/${fileName}`))
      const assets = [...new Set([...STATIC_SHELL_ASSETS, ...built])].sort()
      this.emitFile({
        type: 'asset',
        fileName: 'precache-manifest.json',
        source: `${JSON.stringify({ version: 'v13', assets }, null, 2)}\n`,
      })
    },
  }
}

// Dev mode proxies the command bridge to `tada serve` (default port); in
// production the built bundle is served by `tada serve` itself — same origin.
export default defineConfig({
  plugins: [react(), precacheManifestPlugin()],
  server: {
    proxy: {
      '/cmd': 'http://127.0.0.1:7427',
      '/health': 'http://127.0.0.1:7427',
      '/events': 'http://127.0.0.1:7427',
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./test/setup.ts'],
  },
})
