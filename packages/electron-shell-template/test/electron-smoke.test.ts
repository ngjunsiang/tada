/**
 * Real-Electron smoke test for the shell template (Slice A gate): launches
 * the system Electron binary under Playwright's _electron driver and
 * verifies the §12.3 security posture, the app:// smoke origin, the preload
 * bridge surface, the destroy()-don't-hide lifecycle, and the §4.1
 * major-mismatch refusal (exit code 2) against the REAL binary.
 *
 * Requires a display: run under `xvfb-run -a npm run test -w
 * packages/electron-shell-template`. Skips gracefully when the Electron
 * binary or a display is unavailable (e.g. bare unit-test runs).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as nodePath from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { _electron } from 'playwright-core'

const TEMPLATE_DIST = nodePath.resolve(import.meta.dirname, '../dist')
const ELECTRON_BIN = process.env.ELECTRON_BIN ?? '/usr/lib/electron41/electron'
const SMOKE_TIMEOUT_MS = 120_000

const SMOKE_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>smoke shell</title></head>
<body>smoke shell template</body>
<script>
  window.__smoke = {
    secure: window.isSecureContext === true,
    origin: location.origin,
    protocolLabel: location.protocol,
    bridge: typeof window.memogardenAppkit === 'object' ? 'object' : String(typeof window.memogardenAppkit),
    requireType: typeof window.require,
    processType: typeof window.process,
    platform: window.memogardenAppkit ? window.memogardenAppkit.platform : null,
    hasAppkitSurface: !!window.memogardenAppkit &&
      typeof window.memogardenAppkit.appkit.getStatus === 'function' &&
      typeof window.memogardenAppkit.appkit.drainNow === 'function' &&
      typeof window.memogardenAppkit.appkit.enrollStart === 'function' &&
      typeof window.memogardenAppkit.appkit.enrollClaim === 'function' &&
      typeof window.memogardenAppkit.appkit.confirmInstanceId === 'function' &&
      typeof window.memogardenAppkit.app.invoke === 'function' &&
      typeof window.memogardenAppkit.app.on === 'function'
  }
</script>
</html>
`

function smokeAvailable(t: import('node:test').TestContext): boolean {
  if (!fs.existsSync(ELECTRON_BIN)) {
    t.skip(`system Electron binary not found at ${ELECTRON_BIN} (set ELECTRON_BIN)`)
    return false
  }
  if (!fs.existsSync(nodePath.join(TEMPLATE_DIST, 'shell.js'))) {
    t.skip('template not built — run npm run build in packages/electron-shell-template first')
    return false
  }
  if (!process.env.DISPLAY) {
    t.skip('no DISPLAY — run under xvfb-run -a')
    return false
  }
  return true
}

interface SmokeScaffold {
  root: string
  webDir: string
  mainPath: string
  dispose: () => void
}

function makeSmokeScaffold(slug: string): SmokeScaffold {
  const root = fs.mkdtempSync(nodePath.join(tmpdir(), `shell-smoke-${slug}-`))
  const webDir = nodePath.join(root, 'web')
  fs.mkdirSync(webDir)
  fs.writeFileSync(nodePath.join(webDir, 'index.html'), SMOKE_PAGE, 'utf8')
  const mainPath = nodePath.join(root, `smoke-main-${slug}.mjs`)
  // NOTE: Electron ESM entry points must NOT top-level-await the boot —
  // Electron emits 'ready' only after the main module finishes evaluating,
  // so `await bootElectronShell(...)` (or any TLA on app.whenReady())
  // deadlocks. Chain with .then() instead (documented in the template README).
  const main = `import { app, BrowserWindow, Menu, ipcMain, protocol, shell } from 'electron'
import { bootElectronShell, closeAndDestroyWindow } from ${JSON.stringify(
    pathToFileURL(nodePath.join(TEMPLATE_DIST, 'index.js')).href,
  )}

const runtime = { app, BrowserWindow, protocol, Menu, ipcMain, shell, electronVersion: process.versions.electron }
bootElectronShell(runtime, {
  slug: ${JSON.stringify(slug)},
  distDir: ${JSON.stringify(webDir)},
  preloadPath: ${JSON.stringify(nodePath.join(TEMPLATE_DIST, 'preload.cjs'))},
  electronMajorRange: '>=41 <43',
  title: ${JSON.stringify(`${slug} shell`)},
  devTools: false,
}).then((result) => {
  globalThis.__smokeWindow = result.window
  globalThis.__smokeCloseAndReport = () => {
    closeAndDestroyWindow(result.window)
    return result.window.isDestroyed()
  }
  ipcMain.handle('app:ping', () => 'pong')
  console.log('smoke-main: booted')
}).catch((err) => {
  console.error('smoke-main: boot failed', err)
  app.exit(1)
})
`
  fs.writeFileSync(mainPath, main, 'utf8')
  return {
    root,
    webDir,
    mainPath,
    dispose: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

test('smoke: app:// origin, secure context, sandboxed renderer, preload bridge, destroy lifecycle', { timeout: SMOKE_TIMEOUT_MS }, async (t) => {
  if (!smokeAvailable(t)) return
  const scaffold = makeSmokeScaffold('smoke')
  try {
    const electronApp = await _electron.launch({
      executablePath: ELECTRON_BIN,
      args: [scaffold.mainPath],
      timeout: 60_000,
    })
    try {
      // The main sets its globals after the boot resolves (post-loadURL);
      // wait for that readiness flag before driving the window.
      let ready = false
      for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
        try {
          ready = await electronApp.evaluate(() =>
            typeof (globalThis as Record<string, unknown>)['__smokeWindow'] !== 'undefined',
          )
        } catch {
          /* app still attaching — retry */
        }
        if (!ready) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assert.ok(ready, 'smoke main never became ready')
      const win = await electronApp.firstWindow()

      const smoke = await win.evaluate(() => (window as Record<string, unknown>)['__smoke'])
      assert.equal((smoke as { secure: boolean }).secure, true, 'app:// origin is a secure context')
      assert.equal((smoke as { origin: string }).origin, 'app://smoke')
      assert.equal((smoke as { protocolLabel: string }).protocolLabel, 'app:')
      assert.equal((smoke as { bridge: string }).bridge, 'object', 'window.memogardenAppkit exists')
      assert.equal((smoke as { requireType: string }).requireType, 'undefined', 'window.require unavailable')
      assert.equal((smoke as { processType: string }).processType, 'undefined', 'window.process unavailable')
      assert.equal((smoke as { hasAppkitSurface: boolean }).hasAppkitSurface, true, 'full appkit+app surface exposed')

      const platform = (smoke as { platform: { runtime: string; slug: string; origin: string; electronVersion: string } }).platform
      assert.equal(platform.runtime, 'electron')
      assert.equal(platform.slug, 'smoke')
      assert.equal(platform.origin, 'app://smoke')
      assert.match(platform.electronVersion, /^\d+\./)

      // app:* invoke is allowlisted on the MAIN side: registered channel works,
      // unregistered channel fails closed.
      const pong = await win.evaluate(() =>
        (
          window as unknown as {
            memogardenAppkit: { app: { invoke: (name: string) => Promise<string> } }
          }
        ).memogardenAppkit.app.invoke('ping'),
      )
      assert.equal(pong, 'pong')
      const refused = await win.evaluate(() =>
        (
          window as unknown as {
            memogardenAppkit: { app: { invoke: (name: string) => Promise<string> } }
          }
        ).memogardenAppkit.app
          .invoke('no.such.handler')
          .then(
            () => 'resolved',
            () => 'rejected',
          ),
      )
      assert.equal(refused, 'rejected', 'unregistered app:* channel rejects (main-side allowlist)')

      // destroy()-don't-hide against the REAL window: alive → destroyed.
      const alive = await electronApp.evaluate(() =>
        (globalThis as Record<string, { isDestroyed(): boolean }>)['__smokeWindow'].isDestroyed(),
      )
      assert.equal(alive, false)
      const destroyed = await electronApp.evaluate(() =>
        (globalThis as Record<string, () => boolean>)['__smokeCloseAndReport'](),
      )
      assert.equal(destroyed, true, 'closeAndDestroyWindow → isDestroyed() === true')

      // window-all-closed → app.quit() fires on its own; wait for exit.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 10_000)
        electronApp.once('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    } finally {
      await electronApp.close().catch(() => {})
    }
  } finally {
    scaffold.dispose()
  }
})

test('smoke: major-mismatch refusal exits with code 2 against the real Electron binary', { timeout: SMOKE_TIMEOUT_MS }, async (t) => {
  if (!smokeAvailable(t)) return
  const scaffold = makeSmokeScaffold('mismatch')
  // Force an out-of-range "running" version: the gate must refuse before any
  // window exists, write package-manager guidance to stderr, and exit(2).
  const mainPath = nodePath.join(scaffold.root, 'smoke-main-mismatch.mjs')
  fs.writeFileSync(
    mainPath,
    `import { app, BrowserWindow, Menu, ipcMain, protocol, shell } from 'electron'
import { bootElectronShell } from ${JSON.stringify(
      pathToFileURL(nodePath.join(TEMPLATE_DIST, 'index.js')).href,
    )}

// No top-level await (Electron ESM entry gotcha — see the template README):
// the refusal path calls process.exit(2) inside the boot promise chain.
const runtime = { app, BrowserWindow, protocol, Menu, ipcMain, shell, electronVersion: '999.0.0' }
bootElectronShell(runtime, {
  slug: 'mismatch',
  distDir: ${JSON.stringify(scaffold.webDir)},
  preloadPath: ${JSON.stringify(nodePath.join(TEMPLATE_DIST, 'preload.cjs'))},
  electronMajorRange: '>=41 <43',
}).then(() => {
  console.error('smoke-mismatch-main: BOOTED — REFUSAL DID NOT FIRE')
  app.exit(1)
}).catch((err) => {
  console.error('smoke-mismatch-main: refused:', err && err.name)
  app.exit(2)
})
`,
    'utf8',
  )
  try {
    const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
      const child = spawn(ELECTRON_BIN, [mainPath], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderrText = ''
      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += String(chunk)
      })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('mismatch main did not exit within 30s'))
      }, 30_000)
      child.on('exit', (exitCode) => {
        clearTimeout(timer)
        resolve({ code: exitCode ?? -1, stderr: stderrText })
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
    assert.equal(code, 2, 'major-mismatch refusal exits with code 2 (§4.1)')
    assert.match(stderr, /refusing to start/)
    assert.match(stderr, /package manager/)
    assert.doesNotMatch(stderr, /BOOTED — REFUSAL DID NOT FIRE/)
  } finally {
    scaffold.dispose()
  }
})
