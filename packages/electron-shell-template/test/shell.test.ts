import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as fs from 'node:fs'
import * as nodePath from 'node:path'
import { tmpdir } from 'node:os'

import type {
  ElectronApp,
  ElectronIpcMain,
  ElectronMenu,
  ElectronProtocol,
  ElectronRuntime,
  ElectronShell,
  ElectronWindowInstance,
} from '../src/electron-types.js'
import {
  applyMemoryLevers,
  applySessionLevers,
  DEFAULT_MEMORY_LEVERS,
} from '../src/memory-levers.js'
import { buildMinimalMenuTemplate } from '../src/menu.js'
import {
  registerAppScheme,
  resolveStaticAsset,
  installAppProtocolHandler,
} from '../src/protocol.js'
import {
  bootElectronShell,
  createShellWindow,
  closeAndDestroyWindow,
  ElectronMajorMismatchError,
} from '../src/shell.js'

// ---------------------------------------------------------------------------
// Fakes (structural stand-ins for the Electron main-process modules)
// ---------------------------------------------------------------------------

function makeFakeApp(order: string[] = []) {
  const app = {
    switches: [] as Array<{ name: string; value?: string }>,
    hardwareDisabled: 0,
    quitCalls: 0,
    events: new Map<string, Array<(...args: unknown[]) => void>>(),
    commandLine: {
      appendSwitch(name: string, value?: string) {
        app.switches.push({ name, value })
        order.push(`switch:${name}`)
      },
    },
    whenReady() {
      order.push('whenReady')
      return Promise.resolve()
    },
    disableHardwareAcceleration() {
      app.hardwareDisabled += 1
      order.push('disableHardwareAcceleration')
    },
    quit() {
      app.quitCalls += 1
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = app.events.get(event) ?? []
      list.push(listener)
      app.events.set(event, list)
      return undefined
    },
  }
  return app
}

class FakeSession {
  spellcheckerCalls: boolean[] = []
  setSpellCheckerEnabled(enabled: boolean) {
    this.spellcheckerCalls.push(enabled)
  }
}

class FakeWebContents {
  session: FakeSession
  willNavigate: Array<(event: { preventDefault(): void }, url: string) => void> = []
  openHandlers: Array<(details: { url: string }) => { action: 'deny' | 'allow' }> = []
  constructor(session: FakeSession = new FakeSession()) {
    this.session = session
  }
  on(
    event: 'will-navigate',
    listener: (event: { preventDefault(): void }, url: string) => void,
  ) {
    assert.equal(event, 'will-navigate')
    this.willNavigate.push(listener)
    return undefined
  }
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }) {
    this.openHandlers.push(handler)
  }
  fireWillNavigate(url: string): boolean {
    let prevented = false
    for (const listener of this.willNavigate) {
      listener({ preventDefault() { prevented = true } }, url)
    }
    return prevented
  }
  fireWindowOpen(url: string): Array<{ action: 'deny' | 'allow' }> {
    return this.openHandlers.map((handler) => handler({ url }))
  }
}

class FakeWindow {
  static created: FakeWindow[] = []
  static reset() {
    FakeWindow.created = []
  }
  options: unknown
  webContents: FakeWebContents
  loadUrls: string[] = []
  listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  destroyed = false
  hideCalls = 0
  constructor(options: unknown) {
    this.options = options
    this.webContents = new FakeWebContents()
    FakeWindow.created.push(this)
  }
  on(event: string, listener: (...args: unknown[]) => void) {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }
  loadURL(url: string) {
    this.loadUrls.push(url)
    return Promise.resolve()
  }
  destroy() {
    this.destroyed = true
  }
  close() {
    /* default close path; the shell wires window-all-closed → quit */
  }
  isDestroyed() {
    return this.destroyed
  }
  fire(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }
}

function makeFakeProtocol(order: string[] = []) {
  return {
    order,
    privileged: [] as Array<{ scheme: string; privileges: Record<string, boolean> }>,
    handlers: new Map<string, (request: { url: string }) => Response | Promise<Response>>(),
    registerSchemesAsPrivileged(schemes: Array<{ scheme: string; privileges: Record<string, boolean> }>) {
      this.privileged.push(...schemes)
      order.push('registerScheme')
    },
    handle(scheme: string, handler: (request: { url: string }) => Response | Promise<Response>) {
      this.handlers.set(scheme, handler)
    },
  }
}

function makeFakeMenu() {
  return {
    templates: [] as unknown[][],
    setWith: [] as unknown[],
    buildFromTemplate(template: unknown[]) {
      this.templates.push(template)
      return { template }
    },
    setApplicationMenu(menu: unknown) {
      this.setWith.push(menu)
    },
  }
}

function makeFakeShell() {
  return {
    openExternalCalls: [] as string[],
    openExternal(url: string) {
      this.openExternalCalls.push(url)
      return Promise.resolve()
    },
  }
}

function makeFakeIpcMain() {
  return {
    handlers: new Map<string, unknown>(),
    onCalls: [] as Array<{ channel: string; listener: unknown }>,
    handle(channel: string, handler: unknown) {
      this.handlers.set(channel, handler)
    },
    on(channel: string, listener: unknown) {
      this.onCalls.push({ channel, listener })
    },
  }
}

function makeFakeRuntime(opts: { electronVersion?: string; order?: string[] } = {}): {
  runtime: ElectronRuntime
  app: ReturnType<typeof makeFakeApp>
  protocol: ReturnType<typeof makeFakeProtocol>
  menu: ReturnType<typeof makeFakeMenu>
  shell: ReturnType<typeof makeFakeShell>
  ipcMain: ReturnType<typeof makeFakeIpcMain>
} {
  FakeWindow.reset()
  const app = makeFakeApp(opts.order)
  const protocol = makeFakeProtocol(opts.order)
  const menu = makeFakeMenu()
  const shell = makeFakeShell()
  const ipcMain = makeFakeIpcMain()
  const runtime = {
    app: app as unknown as ElectronApp,
    BrowserWindow: FakeWindow as unknown as ElectronRuntime['BrowserWindow'],
    protocol: protocol as unknown as ElectronProtocol,
    Menu: menu as unknown as ElectronMenu,
    shell: shell as unknown as ElectronShell,
    ipcMain: ipcMain as unknown as ElectronIpcMain,
    electronVersion: opts.electronVersion,
  }
  return { runtime, app, protocol, menu, shell, ipcMain }
}

function captureStderr() {
  const chunks: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  return {
    text: () => chunks.join(''),
    restore() {
      process.stderr.write = original
    },
  }
}

const PRELOAD = '/template/dist/preload.cjs'

// ---------------------------------------------------------------------------
// Memory levers (Appendix A)
// ---------------------------------------------------------------------------

test('applyMemoryLevers: Appendix-A switches + hardware accel disabled by default', () => {
  const app = makeFakeApp()
  applyMemoryLevers(app as unknown as ElectronApp)
  assert.deepEqual(app.switches, [
    {
      name: 'js-flags',
      value: `--max-old-space-size=${DEFAULT_MEMORY_LEVERS.maxOldSpaceSizeMb} --max-semi-space-size=${DEFAULT_MEMORY_LEVERS.maxSemiSpaceSizeMb}`,
    },
    { name: 'disable-features', value: DEFAULT_MEMORY_LEVERS.disabledFeatures },
  ])
  assert.equal(app.switches[0]?.value, '--max-old-space-size=192 --max-semi-space-size=4')
  assert.equal(app.switches[1]?.value, 'BFCache,Translate,Autofill,MediaRouter')
  assert.equal(app.hardwareDisabled, 1)
})

test('applyMemoryLevers: configurable heap caps override the defaults', () => {
  const app = makeFakeApp()
  applyMemoryLevers(app as unknown as ElectronApp, {
    maxOldSpaceSizeMb: 256,
    maxSemiSpaceSizeMb: 8,
    disabledFeatures: 'BFCache',
  })
  assert.equal(app.switches[0]?.value, '--max-old-space-size=256 --max-semi-space-size=8')
  assert.equal(app.switches[1]?.value, 'BFCache')
})

test('applyMemoryLevers: hardwareAcceleration true opts out of disabling', () => {
  const app = makeFakeApp()
  applyMemoryLevers(app as unknown as ElectronApp, { hardwareAcceleration: true })
  assert.equal(app.hardwareDisabled, 0)
})

test('applySessionLevers: spellchecker disabled when the method exists', () => {
  const session = new FakeSession()
  applySessionLevers(session)
  assert.deepEqual(session.spellcheckerCalls, [false])
})

test('applySessionLevers: tolerates a session without setSpellCheckerEnabled', () => {
  const bare = {} as Parameters<typeof applySessionLevers>[0]
  assert.doesNotThrow(() => applySessionLevers(bare))
  assert.doesNotThrow(() => applySessionLevers(undefined as unknown as Parameters<typeof applySessionLevers>[0]))
})

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

test('buildMinimalMenuTemplate: minimal File/Edit/Help; View only when devTools', () => {
  const minimal = buildMinimalMenuTemplate('tada')
  assert.deepEqual(
    minimal.map((item) => item.label),
    ['File', 'Edit', 'Help'],
  )
  const file = minimal[0]?.submenu ?? []
  assert.deepEqual(file.map((item) => item.role), ['quit'])
  const edit = (minimal[1]?.submenu ?? []).map((item) => item.role)
  assert.deepEqual(edit, ['undo', 'redo', undefined, 'copy', 'paste', 'selectAll'])
  assert.equal((minimal[1]?.submenu ?? [])[2]?.type, 'separator')
  assert.match((minimal[2]?.submenu ?? [])[0]?.label ?? '', /About tada/)

  const dev = buildMinimalMenuTemplate('tada', { devTools: true })
  assert.deepEqual(
    dev.map((item) => item.label),
    ['File', 'Edit', 'View', 'Help'],
  )
  const viewRoles = (dev[2]?.submenu ?? []).map((item) => item.role)
  assert.deepEqual(viewRoles, ['reload', 'toggledevtools'])
})

// ---------------------------------------------------------------------------
// createShellWindow: pinned prefs, lifecycle, navigation guards
// ---------------------------------------------------------------------------

test('createShellWindow: hard-pinned security webPreferences (caller cannot weaken)', () => {
  const { runtime } = makeFakeRuntime()
  const win = createShellWindow(runtime, {
    slug: 'tada',
    distDir: '/web/dist',
    preloadPath: PRELOAD,
  })
  assert.equal(FakeWindow.created.length, 1)
  const options = win.options as {
    webPreferences: Record<string, unknown>
    title?: string
  }
  assert.deepEqual(options.webPreferences, {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    preload: PRELOAD,
  })
  assert.equal(options.title, 'tada')
})

test('createShellWindow: session spellchecker disabled', () => {
  const { runtime } = makeFakeRuntime()
  const win = createShellWindow(runtime, {
    slug: 'tada',
    distDir: '/web/dist',
    preloadPath: PRELOAD,
  })
  const session = win.webContents.session as FakeSession
  assert.deepEqual(session.spellcheckerCalls, [false])
})

test('createShellWindow: installs the minimal menu, no View menu unless devTools', () => {
  const { runtime, menu } = makeFakeRuntime()
  createShellWindow(runtime, { slug: 'tada', distDir: '/web/dist', preloadPath: PRELOAD })
  assert.equal(menu.setWith.length, 1)
  assert.equal(menu.templates.length, 1)
  const labels = (menu.templates[0] as Array<{ label?: string }>).map((item) => item.label)
  assert.deepEqual(labels, ['File', 'Edit', 'Help'])

  const devRuntime = makeFakeRuntime()
  createShellWindow(devRuntime.runtime, {
    slug: 'tada',
    distDir: '/web/dist',
    preloadPath: PRELOAD,
    devTools: true,
  })
  const devLabels = (devRuntime.menu.templates[0] as Array<{ label?: string }>).map(
    (item) => item.label,
  )
  assert.deepEqual(devLabels, ['File', 'Edit', 'View', 'Help'])
})

test('createShellWindow: blocks off-origin will-navigate', () => {
  const { runtime } = makeFakeRuntime()
  const win = createShellWindow(runtime, { slug: 'tada', distDir: '/web/dist', preloadPath: PRELOAD })
  assert.equal(win.webContents.fireWillNavigate('https://evil.example/phish'), true)
  assert.equal(win.webContents.fireWillNavigate('http://169.254.169.254/'), true)
  assert.equal(win.webContents.fireWillNavigate('file:///etc/passwd'), true)
  assert.equal(win.webContents.fireWillNavigate('app://tada/'), false)
  assert.equal(win.webContents.fireWillNavigate('app://tada/journal/2026-12-14'), false)
})

test('createShellWindow: denies window.open; external http(s) via shell.openExternal only', () => {
  const { runtime, shell } = makeFakeRuntime()
  const win = createShellWindow(runtime, { slug: 'tada', distDir: '/web/dist', preloadPath: PRELOAD })
  const https = win.webContents.fireWindowOpen('https://example.org/article')
  assert.deepEqual(https, [{ action: 'deny' }])
  assert.deepEqual(shell.openExternalCalls, ['https://example.org/article'])

  const http = win.webContents.fireWindowOpen('http://example.org/')
  assert.deepEqual(http, [{ action: 'deny' }])
  assert.deepEqual(shell.openExternalCalls, ['https://example.org/article', 'http://example.org/'])

  shell.openExternalCalls = []
  for (const url of ['app://tada/popup', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<b>x</b>']) {
    assert.deepEqual(win.webContents.fireWindowOpen(url), [{ action: 'deny' }])
  }
  assert.deepEqual(shell.openExternalCalls, [])
})

test('createShellWindow: destroy-dont-hide lifecycle — window-all-closed quits on every platform', () => {
  const { runtime, app } = makeFakeRuntime()
  const win = createShellWindow(runtime, { slug: 'tada', distDir: '/web/dist', preloadPath: PRELOAD })
  // No hide-and-keep-alive: the shell never registers a close-preventer and
  // the window is destroyed on close (fire 'closed' and assert state).
  win.fire('closed')
  assert.equal(app.quitCalls, 0)
  const listeners = app.events.get('window-all-closed') ?? []
  assert.equal(listeners.length, 1)
  for (const listener of listeners) listener()
  assert.equal(app.quitCalls, 1, 'window-all-closed → app.quit() on ALL platforms')
})

test('closeAndDestroyWindow: destroys live windows, skips already-destroyed ones', () => {
  const { runtime } = makeFakeRuntime()
  const win = createShellWindow(runtime, { slug: 'tada', distDir: '/web/dist', preloadPath: PRELOAD })
  assert.equal(win.isDestroyed(), false)
  closeAndDestroyWindow(win)
  assert.equal(win.isDestroyed(), true)
  win.destroyed = true
  closeAndDestroyWindow(win) // must not re-destroy
  assert.equal(win.isDestroyed(), true)
})

// ---------------------------------------------------------------------------
// bootElectronShell: ordering gate + major mismatch refusal
// ---------------------------------------------------------------------------

test('bootElectronShell: gate, memory levers, scheme registration all BEFORE whenReady', async () => {
  const order: string[] = []
  const { runtime, app, protocol } = makeFakeRuntime({ electronVersion: '41.10.7', order })
  const result = await bootElectronShell(runtime, {
    slug: 'tada',
    distDir: '/web/dist',
    preloadPath: PRELOAD,
    electronMajorRange: '>=41 <43',
  })
  assert.equal(result.verdict.ok, true)
  assert.ok(result.verdict.ok && result.verdict.runningMajor === 41)
  assert.equal(result.origin, 'app://tada')
  assert.deepEqual((FakeWindow.created[0] as FakeWindow).loadUrls, ['app://tada/'])

  const whenReadyIdx = order.indexOf('whenReady')
  assert.notEqual(whenReadyIdx, -1)
  for (const marker of ['switch:js-flags', 'switch:disable-features', 'disableHardwareAcceleration', 'registerScheme']) {
    const idx = order.indexOf(marker)
    assert.notEqual(idx, -1, `expected ${marker} in boot order`)
    assert.ok(idx < whenReadyIdx, `${marker} must precede whenReady`)
  }
  assert.deepEqual(protocol.privileged, [
    {
      scheme: 'app',
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
  ])
  assert.ok(protocol.handlers.has('app'), 'protocol handler installed for app scheme')
})

test('bootElectronShell: major mismatch → stderr guidance, onMajorMismatch, exit code 2, NO window', async () => {
  const { runtime } = makeFakeRuntime({ electronVersion: '40.2.1' })
  let exitCode: number | undefined
  let mismatchVerdict: unknown
  const stderr = captureStderr()
  class Escape extends Error {}
  try {
    await bootElectronShell(runtime, {
      slug: 'tada',
      distDir: '/web/dist',
      preloadPath: PRELOAD,
      electronMajorRange: '>=41 <43',
      onMajorMismatch: (verdict) => {
        mismatchVerdict = verdict
      },
      exit: (code) => {
        exitCode = code
        throw new Escape()
      },
    })
    assert.fail('bootElectronShell must not resolve past the major gate on mismatch')
  } catch (err) {
    assert.ok(err instanceof Escape, 'the injected exit sentinel propagates')
  } finally {
    stderr.restore()
  }
  assert.equal(exitCode, 2)
  assert.ok(mismatchVerdict !== undefined)
  assert.match(stderr.text(), /refusing to start/)
  assert.match(stderr.text(), /package manager/)
  assert.match(stderr.text(), /pacman/)
  assert.equal(FakeWindow.created.length, 0, 'no window is created on refusal')
})

test('bootElectronShell: mismatch throws ElectronMajorMismatchError when exit is a no-op', async () => {
  const { runtime } = makeFakeRuntime({ electronVersion: '43.0.0' })
  await assert.rejects(
    () =>
      bootElectronShell(runtime, {
        slug: 'tada',
        distDir: '/web/dist',
        preloadPath: PRELOAD,
        electronMajorRange: '>=41 <43',
        exit: () => {},
      }),
    ElectronMajorMismatchError,
  )
  assert.equal(FakeWindow.created.length, 0)
})

test('bootElectronShell: reads electron_major from the worktree manifest', async () => {
  const manifest = nodePath.resolve(import.meta.dirname, '../../../memogarden.app.yaml')
  const ok = makeFakeRuntime({ electronVersion: '41.10.7' })
  const result = await bootElectronShell(ok.runtime, {
    slug: 'tada',
    distDir: '/web/dist',
    preloadPath: PRELOAD,
    manifestPath: manifest,
  })
  assert.ok(result.verdict.ok && result.verdict.range === '>=41 <43')

  const bad = makeFakeRuntime({ electronVersion: '40.0.0' })
  let exitCode: number | undefined
  class Escape extends Error {}
  await assert.rejects(
    () =>
      bootElectronShell(bad.runtime, {
        slug: 'tada',
        distDir: '/web/dist',
        preloadPath: PRELOAD,
        manifestPath: manifest,
        exit: (code) => {
          exitCode = code
          throw new Escape()
        },
      }),
    Escape,
  )
  assert.equal(exitCode, 2)
})

test('bootElectronShell: missing range config is a config error (fail closed)', async () => {
  const { runtime } = makeFakeRuntime({ electronVersion: '41.10.7' })
  await assert.rejects(
    () =>
      bootElectronShell(runtime, {
        slug: 'tada',
        distDir: '/web/dist',
        preloadPath: PRELOAD,
      }),
    /electronMajorRange or manifestPath/,
  )
  assert.equal(FakeWindow.created.length, 0)
})

// ---------------------------------------------------------------------------
// protocol.ts: privileged scheme + static resolver
// ---------------------------------------------------------------------------

test('registerAppScheme: privileged registration with the exact §12.2 privileges', () => {
  const protocol = makeFakeProtocol()
  registerAppScheme(protocol as unknown as ElectronProtocol)
  assert.deepEqual(protocol.privileged, [
    {
      scheme: 'app',
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
  ])
  registerAppScheme(protocol as unknown as ElectronProtocol, 'memo')
  assert.equal(protocol.privileged[1]?.scheme, 'memo')
})

test('registerAppScheme: throws when registerSchemesAsPrivileged is unavailable', () => {
  assert.throws(
    () => registerAppScheme({ handle() {} } as unknown as ElectronProtocol),
    /registerSchemesAsPrivileged/,
  )
})

test('resolveStaticAsset: root + extension-less SPA fallback to index.html with no-cache', () => {
  for (const url of ['app://tada/', 'app://tada', 'app://tada/journal/2026-12-14', 'app://tada/dir/']) {
    const resolved = resolveStaticAsset('/srv/web', url, 'tada')
    assert.ok(resolved, `${url} resolves`)
    assert.ok(resolved && resolved.filePath === nodePath.resolve('/srv/web/index.html'))
    assert.equal(resolved && resolved.spaFallback, true)
    assert.equal(resolved && resolved.mimeType, 'text/html; charset=utf-8')
    assert.equal(resolved && resolved.cacheControl, 'no-cache')
  }
})

test('resolveStaticAsset: exact MIME map + short cache for hashed assets', () => {
  const cases: Array<[string, string]> = [
    ['/assets/app.js', 'text/javascript; charset=utf-8'],
    ['/assets/app.mjs', 'text/javascript; charset=utf-8'],
    ['/main.cjs', 'text/javascript; charset=utf-8'],
    ['/style.css', 'text/css; charset=utf-8'],
    ['/logo.svg', 'image/svg+xml'],
    ['/icon.png', 'image/png'],
    ['/favicon.ico', 'image/x-icon'],
    ['/manifest.webmanifest', 'application/manifest+json'],
    ['/data.json', 'application/json'],
    ['/sourcemap.map', 'application/json'],
    ['/font.woff2', 'font/woff2'],
    ['/robots.txt', 'text/plain; charset=utf-8'],
  ]
  for (const [path, mime] of cases) {
    const resolved = resolveStaticAsset('/srv/web', `app://tada${path}`, 'tada')
    assert.ok(resolved, `${path} resolves`)
    assert.ok(resolved && resolved.mimeType === mime, `${path} → ${mime}`)
    assert.ok(resolved && resolved.cacheControl === 'public, max-age=3600')
    assert.ok(resolved && resolved.spaFallback === false)
  }
  // query strings are ignored
  const withQuery = resolveStaticAsset('/srv/web', 'app://tada/index.html?v=1234', 'tada')
  assert.ok(withQuery && withQuery.spaFallback === false && withQuery.cacheControl === 'no-cache')
})

test('resolveStaticAsset: accepts host in origin form (app://tada)', () => {
  const resolved = resolveStaticAsset('/srv/web', 'app://tada/', 'app://tada')
  assert.ok(resolved)
})

test('resolveStaticAsset: rejects host mismatch cleanly (404)', () => {
  assert.equal(resolveStaticAsset('/srv/web', 'app://evil.example/index.html', 'tada'), null)
  assert.equal(resolveStaticAsset('/srv/web', 'app://tada.evil.example/index.html', 'tada'), null)
  assert.equal(resolveStaticAsset('/srv/web', 'app://TADAwrong/', 'tada'), null)
})

test('resolveStaticAsset: traversal attempts never escape distDir (fail closed)', () => {
  const distRoot = nodePath.resolve('/srv/web')
  const attacks = [
    'app://tada/%2e%2e/secret.txt',
    'app://tada/assets/%2e%2e%2f%2e%2e/etc/passwd',
    'app://tada/assets/..%2f..%2fetc%2fpasswd',
    'app://tada/../../etc/passwd',
    'app://tada/./../etc/passwd',
    'app://tada/a%00b',
    'app://tada/back%5cslash.txt',
  ]
  for (const url of attacks) {
    const resolved = resolveStaticAsset('/srv/web', url, 'tada')
    if (resolved !== null) {
      // The WHATWG URL parser normalizes dot segments before the resolver
      // runs, so a re-targeted request must still land INSIDE distDir.
      assert.ok(
        resolved.filePath === distRoot ||
          resolved.filePath.startsWith(distRoot + nodePath.sep),
        `${url} must stay inside distDir (got ${resolved.filePath})`,
      )
    }
  }
  // These encodings are outright rejected, never re-targeted:
  assert.equal(resolveStaticAsset('/srv/web', 'app://tada/a%00b', 'tada'), null)
  assert.equal(resolveStaticAsset('/srv/web', 'app://tada/back%5cslash.txt', 'tada'), null)
})

test('resolveStaticAsset: rejects unknown extensions and malformed URLs (fail closed)', () => {
  assert.equal(resolveStaticAsset('/srv/web', 'app://tada/app.wasm', 'tada'), null)
  assert.equal(resolveStaticAsset('/srv/web', 'app://tada/app.exe', 'tada'), null)
  assert.equal(resolveStaticAsset('/srv/web', 'app://tada/shell.sh', 'tada'), null)
  assert.equal(resolveStaticAsset('/srv/web', 'not a url', 'tada'), null)
  assert.equal(resolveStaticAsset('/srv/web', 'app://', 'tada'), null)
})

test('installAppProtocolHandler: serves files read-only, 404s cleanly', async () => {
  const dist = fs.mkdtempSync(nodePath.join(tmpdir(), 'shell-template-dist-'))
  try {
    fs.writeFileSync(nodePath.join(dist, 'index.html'), '<!doctype html><title>t</title>', 'utf8')
    const protocol = makeFakeProtocol()
    installAppProtocolHandler(protocol as unknown as ElectronProtocol, { distDir: dist, slug: 'tada' })
    const handler = protocol.handlers.get('app')
    assert.ok(handler, 'handler registered under the app scheme')

    const ok = await handler({ url: 'app://tada/' })
    assert.equal(ok.status, 200)
    assert.match(ok.headers.get('content-type') ?? '', /text\/html/)
    assert.equal(ok.headers.get('cache-control'), 'no-cache')
    assert.match(await ok.text(), /<!doctype html>/)

    const missing = await handler({ url: 'app://tada/missing.png' })
    assert.equal(missing.status, 404)

    const evil = await handler({ url: 'app://tada/%2e%2e/secret.txt' })
    assert.equal(evil.status, 404)

    const wrongHost = await handler({ url: 'app://other/index.html' })
    assert.equal(wrongHost.status, 404)
  } finally {
    fs.rmSync(dist, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Template hygiene: zero tada naming, single-expose preload
// ---------------------------------------------------------------------------

test('zero @tada imports and zero tada naming across src/', () => {
  const srcDir = nodePath.resolve(import.meta.dirname, '../src')
  const files = fs.readdirSync(srcDir).filter((name) => /\.(ts|js|cjs|mjs)$/.test(name))
  assert.ok(files.length >= 8, `expected the full template source set, got ${files.length}`)
  for (const name of files) {
    const content = fs.readFileSync(nodePath.join(srcDir, name), 'utf8')
    assert.ok(
      !content.includes('@tada/'),
      `${name} must not import @tada/* (extractable template)`,
    )
    assert.ok(
      !content.toLowerCase().includes('tada'),
      `${name} must contain zero tada naming (app-agnostic template)`,
    )
  }
})

test('preload.cjs: single bridge expose, no raw ipcRenderer leakage, single-file', () => {
  const preload = fs.readFileSync(
    nodePath.resolve(import.meta.dirname, '../src/preload.cjs'),
    'utf8',
  )
  assert.equal((preload.match(/exposeInMainWorld/g) ?? []).length, 1)
  assert.match(preload, /exposeInMainWorld\('memogardenAppkit'/)
  // single-file (sandboxed preloads cannot require local files): exactly one
  // require — the 'electron' built-in.
  assert.equal((preload.match(/require\(/g) ?? []).length, 1, 'only require("electron")')
  assert.match(preload, /require\('electron'\)/)
  // never hands out dangerous handles
  assert.doesNotMatch(preload, /exposeInMainWorld\('ipcRenderer/)
})
