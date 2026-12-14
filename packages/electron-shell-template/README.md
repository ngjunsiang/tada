# @memogarden/electron-shell-template

MemoGarden Electron shell template — spec §12.3 scaffold (`plan/
client_platform_specification_v0_1.md`). App-agnostic: ZERO `@tada/*`
imports, zero npm dependencies, no downloaded Electron binaries and no
native addons — it runs the **system Electron** (§12.1: Arch major-versioned
package, e.g. `/usr/lib/electron41/electron`; Flatpak Electron BaseApp
elsewhere) and enforces the app's `electron_major` pin at launch.

**Per-app copy semantics (§12.3):** this is a scaffold to COPY into each
app (`templates/electron-shell/` in the proposed `memogarden-appkit` repo
home), not a shared runtime dependency. Copies stay structurally aligned;
app-specific behavior belongs in the app's own main/preload, never here.

## What's inside

| Module | Purpose |
|---|---|
| `src/electron-types.ts` | Minimal structural interfaces (`ElectronRuntime` etc.) so strict TS compiles with zero `electron` installs |
| `src/electron-major.ts` | `electron_major` range gate (§4.1): parse/validate/refuse (exit 2, package-manager guidance), zero-dep `memogarden.app.yaml` reader |
| `src/memory-levers.ts` | Appendix-A levers wired by default: V8 heap caps, `disable-features=BFCache,Translate,Autofill,MediaRouter`, HW-accel off (opt-out `hardwareAcceleration: true`), spellchecker off |
| `src/protocol.ts` | §12.2 `app://<slug>` privileged scheme (standard+secure+fetchAPI+cors), pure static-asset resolver with path-traversal rejection, SPA fallback, MIME whitelist |
| `src/menu.ts` | Minimal menu: File/Quit, basic Edit, View (dev only), Help/About |
| `src/shell.ts` | `bootElectronShell` orchestrator + `createShellWindow` + `closeAndDestroyWindow` |
| `src/preload.cjs` | Canonical sandboxed CommonJS preload: exposes ONLY `window.memogardenAppkit` |
| `src/preload-factory.cjs` | Reusable bridge factory for app-owned wrapper preloads |

## Boot order (normative, enforced by `bootElectronShell`)

1. `electron_major` gate BEFORE any window — mismatch logs to stderr, calls
   `onMajorMismatch`, exits with code **2**; message directs to the package
   manager (`pacman` / Flatpak BaseApp). Range must be provided directly
   (`electronMajorRange`) or via `manifestPath` (read from
   `memogarden.app.yaml`); neither is a config error.
2. Appendix-A memory levers BEFORE `app.whenReady()`.
3. `app://<slug>` privileged scheme registered BEFORE `app.whenReady()`.
4. BrowserWindow with **hard-pinned** webPreferences — `contextIsolation:
   true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`,
   `allowRunningInsecureContent: false`, sandboxed CJS preload. There is no
   config surface to weaken these.
5. Session levers (spellchecker off).
6. **destroy()-don't-hide** lifecycle (Appendix A): no hide-and-keep-alive
   anywhere; `window-all-closed` → `app.quit()` on every platform; use
   `closeAndDestroyWindow(win)` for unambiguous teardown
   (`win.isDestroyed() === true` after).
7. Navigation locked to `app://<slug>/`; `will-navigate` off-origin is
   cancelled; `setWindowOpenHandler` denies all new windows, opening only
   external `http(s)` links via `shell.openExternal`.
8. Minimal menu; loads `app://<slug>/`.

## The preload bridge (`window.memogardenAppkit`)

```
{
  runtime: 'electron',
  platform: { runtime, slug, electronVersion, origin },   // via appkit:platform-info sendSync
  appkit:  { getStatus, drainNow, enrollStart, enrollPoll, enrollClaim,
             getConnection, setConnection, confirmInstanceId },  // allowlisted appkit:* channels
  app:     { invoke(action, payload), on(event, handler) -> unsubscribe }
}
```

- Names validated against `^[a-z][a-zA-Z0-9._-]{0,63}$`; `app.invoke('name')`
  maps to the `app:<name>` channel. **The MAIN side is the allowlist**: a
  channel with no registered `ipcMain.handle` rejects — register exactly the
  app-owned handlers you want reachable (e.g. `ipcMain.handle('app:tada.cmd', …)`).
- Event channels (`app.on`) are plain names (no `app:` prefix) so the two
  namespaces cannot collide; handlers receive only the payload.
- NEVER exposes raw `ipcRenderer`, `require`, `process`, or `Buffer`.
- Sandboxed preloads cannot `require` local files — `preload.cjs` is
  deliberately **single-file and self-contained** (copied to `dist/` by the
  build). `preload-factory.cjs` is for wrapper preloads that bundle it.

## Zero-secret rule (§12.3)

The template MUST NOT embed secrets: an Electron app's authority is its api
key in the OS keyring (via the `@memogarden/appkit` credential adapter),
nothing else. Keep it that way in copies.

## Usage sketch

```ts
import { app, BrowserWindow, Menu, ipcMain, protocol, shell } from 'electron';
import { bootElectronShell } from './shell.js'; // per-app copy

const runtime = {
  app, BrowserWindow, protocol, Menu, ipcMain, shell,
  electronVersion: process.versions.electron,
};

// IMPORTANT (Electron ESM gotcha): do NOT top-level-await the boot.
// Electron emits 'ready' only after the main module finishes evaluating, so
// `await bootElectronShell(...)` (or any top-level await on
// app.whenReady()) deadlocks an ESM entry point. Chain with .then():
bootElectronShell(runtime, {
  slug: 'tada',                       // app-specific
  distDir: new URL('../web/dist/', import.meta.url).pathname,
  preloadPath: new URL('./preload.cjs', import.meta.url).pathname,
  manifestPath: new URL('../../memogarden.app.yaml', import.meta.url).pathname,
  devTools: process.env.NODE_ENV !== 'production',
}).then((result) => {
  // Register app-owned IPC here: ipcMain.handle('app:tada.cmd', handler)
  console.log(`shell booted at ${result.origin} (Electron major ${result.verdict.runningMajor})`);
});
```

## Develop / test

```
npm run build   # tsc → dist/ + copy preload.cjs + preload-factory.cjs
npm run test    # node:test via tsx; electron-smoke needs the system
                # Electron binary + a display (use xvfb-run -a)
```
