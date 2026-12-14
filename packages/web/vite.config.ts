import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WEBAPP_APP_BASE } from './src/lib/base.js'

const CONFIG_DIR = path.dirname(fileURLToPath(import.meta.url))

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

/** Anchor a dist-relative path under `base`. base '/' keeps the exact
 *  root-anchored shapes the legacy build has always emitted (byte-compat);
 *  the webapp base prefixes everything with /apps/tada/. */
function anchored(base: string, rel: string): string {
  const clean = rel.startsWith('/') ? rel : `/${rel}`
  if (base === '/') return clean
  return `${base}${clean.slice(1)}`
}

/** Emit `precache-manifest.json` listing the static shell + every built
 *  chunk/asset (including lazy panels like ItemDetail and TimelineView) so the
 *  service worker precaches the entire app shell on install. Anchored under
 *  the build's base (see `anchored` above). */
function precacheManifestPlugin(base: string): Plugin {
  return {
    name: 'tada-precache-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      const built = Object.keys(bundle)
        .filter((fileName) => !fileName.endsWith('.map') && fileName !== 'index.html')
        .map((fileName) => anchored(base, fileName))
      const assets = [...new Set([...built, ...STATIC_SHELL_ASSETS.map((a) => anchored(base, a))])].sort()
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

/** The companion-webapp runtime swap (slice 5.1b decision 16): the webapp
 *  build keeps this repo's shared public/ icons but serves ITS OWN service
 *  worker and manifest — public/webapp/sw.js is the path-scoped platform
 *  worker (spec §11.2), public/webapp/manifest.webmanifest the
 *  /apps/tada/-anchored PWA identity (no share_target, no capture shortcuts —
 *  the viewer has no write lane). Runs AFTER swBuildHashPlugin (plugin array
 *  order) so the final sw.js is the webapp worker stamped with the same
 *  manifest hash. Also anchors index.html's public-asset refs, which Vite
 *  never rewrites (readly precedent), and refuses a root-anchored shell —
 *  installing that under /apps/tada/ would 404 on every asset. */
function webappRuntimePlugin(): Plugin {
  let outDirPath = 'dist'
  return {
    name: 'tada-webapp-runtime',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      outDirPath = path.resolve(config.root, config.build.outDir)
    },
    transformIndexHtml: {
      // after Vite's own HTML processing (the module script is already
      // base-anchored); only the public-dir refs remain root-anchored
      order: 'post',
      handler(html) {
        return html
          .replaceAll('href="/manifest.webmanifest"', `href="${WEBAPP_APP_BASE}manifest.webmanifest"`)
          .replaceAll('href="/icons/', `href="${WEBAPP_APP_BASE}icons/`)
      },
    },
    writeBundle() {
      const webappDir = path.resolve(CONFIG_DIR, 'public', 'webapp')
      const worker = readFileSync(path.join(webappDir, 'sw.js'), 'utf8')
      const manifest = readFileSync(path.join(webappDir, 'manifest.webmanifest'), 'utf8')
      // the swBuildHashPlugin already stamped the copied legacy worker with
      // this exact hash — reuse it so the worker hash is THE manifest hash
      const legacy = readFileSync(path.join(outDirPath, 'sw.js'), 'utf8')
      const stamped = /\/\/ build: ([0-9a-f]{12})\s*$/.exec(legacy)
      if (!stamped) {
        this.error('webapp runtime swap failed — dist sw.js carries no build hash (plugin order broken?)')
        return
      }
      const anchoredIndex = readFileSync(path.join(outDirPath, 'index.html'), 'utf8')
      if (anchoredIndex.includes('src="/assets/') || anchoredIndex.includes('href="/manifest.webmanifest"')) {
        this.error('dist index.html is root-anchored — the webapp build must anchor every asset under the app base')
        return
      }
      writeFileSync(path.join(outDirPath, 'sw.js'), `${worker.trimEnd()}\n// build: ${stamped[1]}\n`, 'utf8')
      writeFileSync(path.join(outDirPath, 'manifest.webmanifest'), manifest, 'utf8')
      // the shared publicDir copied public/webapp/ into the output verbatim —
      // the swapped files above are the real ones; drop the stray source copy
      rmSync(path.join(outDirPath, 'webapp'), { recursive: true, force: true })
    },
  }
}

export default defineConfig(({ mode }) => {
  // Dual build (slice 5.1b decision 16): the default build is the legacy
  // root-anchored PWA/Electron bundle (dist/); `vite build --mode webapp`
 // produces the platform-served companion (dist-webapp/, base /apps/tada/).
  const isWebapp = mode === 'webapp'
  const appBase = isWebapp ? WEBAPP_APP_BASE : '/'
  const devApi = process.env.TADA_DEV_API
  return {
    base: appBase,
    build: {
      // decision 16: the two build outputs live side by side — dist/ is the
      // electron/PWA runtime bundle, dist-webapp/ the platform companion
      outDir: isWebapp ? 'dist-webapp' : 'dist',
    },
    define: {
      __APP_BASE__: JSON.stringify(appBase),
    },
    plugins: [
      react(),
      precacheManifestPlugin(appBase),
      swBuildHashPlugin(),
      ...(isWebapp ? [webappRuntimePlugin()] : []),
    ],
    server: {
      proxy: {
        // legacy PWA dev: the command bridge to `tada serve` (default port);
        // in production the built bundle is served by `tada serve` itself —
        // same origin. Webapp dev (vite --mode webapp): point TADA_DEV_API at
        // a SCRATCH platform instance (e.g. http://127.0.0.1:17400 — never a
        // production port) to proxy the platform paths /mg and /auth to it;
        // unset means NO platform proxy at all, so a bare webapp dev server
        // can never reach production. changeOrigin stays off deliberately:
        // the platform's same-origin check compares the request Host with
        // the browser's Origin header, so the Host must be preserved.
        ...(isWebapp
          ? devApi
            ? ({ '/mg': devApi, '/auth': devApi } as Record<string, string>)
            : ({} as Record<string, string>)
          : ({
              '/cmd': 'http://127.0.0.1:7427',
              '/health': 'http://127.0.0.1:7427',
              '/events': 'http://127.0.0.1:7427',
            } as Record<string, string>)),
      },
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./test/setup.ts'],
    },
  }
})
