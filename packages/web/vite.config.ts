import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'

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

/** M5: stamp every build into `dist/sw.js`. The SW re-installs (and
 *  re-precaches all new hashed /assets/* chunks) only when its BYTE content
 *  changes — but a content-hash-of-sw-only build can produce identical bytes
 *  even when the hashed chunks below it all changed. So each build appends
 *  `\n// build: <hash12>` where hash12 is a short SHA-256 over the emitted
 *  precache-manifest.json (which lists every hashed asset): ANY deploy that
 *  changes the bundle produces a byte-different sw.js, guaranteeing the
 *  install → re-precache cycle runs on clients. Uses the RESOLVED outDir (not
 *  a CWD-relative 'dist'), and runs in `writeBundle` — Vite copies the public
 *  dir (where sw.js lives) BEFORE rollup writes the bundle, so both sw.js and
 *  the manifest are on disk by then. */
function swBuildHashPlugin(): Plugin {
  let outDirPath = 'dist'
  return {
    name: 'tada-sw-build-hash',
    apply: 'build',
    configResolved(config) {
      outDirPath = path.resolve(config.root, config.build.outDir)
    },
    writeBundle() {
      try {
        const manifest = readFileSync(path.join(outDirPath, 'precache-manifest.json'))
        const hash = createHash('sha256').update(manifest).digest('hex').slice(0, 12)
        appendFileSync(path.join(outDirPath, 'sw.js'), `\n// build: ${hash}\n`)
      } catch (err) {
        this.warn(`sw build-hash stamp failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  }
}

// Dev mode proxies the command bridge to `tada serve` (default port); in
// production the built bundle is served by `tada serve` itself — same origin.
export default defineConfig({
  plugins: [react(), precacheManifestPlugin(), swBuildHashPlugin()],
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
