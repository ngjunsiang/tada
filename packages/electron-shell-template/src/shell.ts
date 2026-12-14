/**
 * The shell boot orchestrator (spec §12.3 + Appendix A). Order matters and
 * is normative:
 *   1. electron_major gate BEFORE any window (§4.1; refuse = exit code 2)
 *   2. Appendix-A memory levers BEFORE app.whenReady()
 *   3. app://<slug> privileged scheme registered BEFORE app.whenReady()
 *   4. BrowserWindow with HARD-PINNED security webPreferences (a caller
 *      cannot weaken them — they are not part of any config surface)
 *   5. session levers (spellchecker off) on the window's session
 *   6. destroy()-don't-hide lifecycle across platforms
 *   7. navigation locked to the app origin; external links via shell.openExternal
 *   8. minimal menu; loads app://<slug>/
 *
 * ZERO embedded secrets (§12.3): an Electron app's authority is its api key
 * in the OS keyring, nothing else.
 */
import {
  validateElectronMajor,
  readManifestElectronMajor,
  type ElectronMajorVerdict,
} from './electron-major.js';
import type {
  ElectronRuntime,
  ElectronWindowInstance,
  ElectronIpcMain,
} from './electron-types.js';
import { applyMemoryLevers, applySessionLevers, type MemoryLeverOptions } from './memory-levers.js';
import {
  registerAppScheme,
  installAppProtocolHandler,
} from './protocol.js';
import { installMinimalMenu } from './menu.js';

const DEFAULT_SCHEME = 'app';

export interface ShellWindowConfig {
  slug: string;
  /** Absolute path to the built web bundle (served at app://<slug>/). */
  distDir: string;
  /** Absolute path to the sandboxed CommonJS preload (dist/preload.cjs). */
  preloadPath: string;
  title?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  /** View menu (Reload + DevTools) — dev builds only; default false. */
  devTools?: boolean;
  /** Show the window immediately; default true. */
  show?: boolean;
  scheme?: string;
  /** Memory-lever overrides (Appendix A); see MemoryLeverOptions. */
  memoryLevers?: MemoryLeverOptions;
}

export interface ShellBootConfig extends ShellWindowConfig {
  /**
   * The declared electron_major range expression (e.g. ">=41 <43").
   * Either this or `manifestPath` MUST be provided; neither → config error.
   */
  electronMajorRange?: string;
  /** Alternative to electronMajorRange: read it from memogarden.app.yaml. */
  manifestPath?: string;
  /** Called with the refusal verdict before exit(2) (telemetry hook, tests). */
  onMajorMismatch?: (verdict: ElectronMajorVerdict & { ok: false }) => void;
  /** Injectable exit for tests; defaults to process.exit. */
  exit?: (code: number) => void;
}

export interface ShellBootResult {
  window: ElectronWindowInstance;
  verdict: ElectronMajorVerdict & { ok: true };
  origin: string;
}

/** Thrown after exit(2) is invoked (unreachable in production with real exit). */
export class ElectronMajorMismatchError extends Error {
  readonly verdict: ElectronMajorVerdict & { ok: false };
  constructor(verdict: ElectronMajorVerdict & { ok: false }) {
    super(verdict.message);
    this.name = 'ElectronMajorMismatchError';
    this.verdict = verdict;
  }
}

function isAppOriginUrl(url: string, origin: string): boolean {
  return url === origin || url.startsWith(origin + '/');
}

const EXTERNAL_URL_RE = /^https?:\/\//i;

/** The one channel the sandboxed preload sendSync's for platform info. */
export const PLATFORM_INFO_CHANNEL = 'appkit:platform-info';

export interface AppkitPlatformInfo {
  runtime: 'electron';
  slug: string;
  electronVersion: string | null;
  origin: string;
}

/**
 * Backing for `window.memogardenAppkit.platform` (the preload sendSync's
 * this once at bridge setup). Registered by bootElectronShell before any
 * window exists; contains no secrets.
 */
export function registerPlatformInfoIpc(
  ipcMain: ElectronIpcMain,
  info: AppkitPlatformInfo,
): void {
  ipcMain.on(PLATFORM_INFO_CHANNEL, (event) => {
    event.returnValue = {
      runtime: info.runtime,
      slug: info.slug,
      electronVersion: info.electronVersion,
      origin: info.origin,
    };
  });
}

/**
 * Create the shell window with hard-pinned security webPreferences and the
 * destroy()-don't-hide lifecycle. Does NOT validate electron_major and does
 * NOT register the scheme — that is bootElectronShell's job (ordering gate).
 */
export function createShellWindow(
  electron: ElectronRuntime,
  config: ShellWindowConfig,
): ElectronWindowInstance {
  const scheme = config.scheme ?? DEFAULT_SCHEME;
  const origin = `${scheme}://${config.slug}`;

  // Hard-pinned (§12.3): the caller-facing config has NO webPreferences
  // surface — these cannot be weakened by configuration.
  const webPreferences = Object.freeze({
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    preload: config.preloadPath,
  });

  const win = new electron.BrowserWindow({
    width: config.width ?? 1280,
    height: config.height ?? 800,
    minWidth: config.minWidth,
    minHeight: config.minHeight,
    title: config.title ?? config.slug,
    show: config.show ?? true,
    webPreferences,
  });

  applySessionLevers(win.webContents.session);

  // destroy()-don't-hide (Appendix A): no hide-and-keep-alive anywhere —
  // we never register a 'close' preventDefault and never call win.hide().
  // The window dies on close; quitting happens when the last one is gone,
  // on EVERY platform (no darwin keep-alive exception).
  win.on('closed', () => {
    // Reference dropped by the boot owner; Blink/DOM state dies with the
    // renderer instead of lingering in a hidden window.
  });
  electron.app.on('window-all-closed', () => {
    electron.app.quit();
  });

  // Lock navigation to the app origin. Anything else (including any
  // http(s) URL) never loads inside the Electron window.
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAppOriginUrl(url, origin)) {
      event.preventDefault();
    }
  });
  // New windows (target=_blank, window.open) are denied. External
  // http(s) links open in the user's browser via shell.openExternal —
  // never untrusted origins inside the shell. Non-http(s) schemes are
  // dropped entirely.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (EXTERNAL_URL_RE.test(url)) {
      void electron.shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  installMinimalMenu(electron.Menu, config.title ?? config.slug, {
    devTools: config.devTools,
  });

  return win;
}

/**
 * Full boot: major gate → memory levers → privileged scheme → ready →
 * protocol handler + platform-info IPC → window → load app://<slug>/.
 * Resolves with the window so the app can register its own IPC handlers
 * (appkit:* / app:* channels) alongside.
 */
export async function bootElectronShell(
  electron: ElectronRuntime,
  config: ShellBootConfig,
): Promise<ShellBootResult> {
  // 1. electron_major gate — BEFORE creating any window (§4.1).
  let range = config.electronMajorRange;
  if (range === undefined && config.manifestPath) {
    range = (await readManifestElectronMajor(config.manifestPath)).electronMajor;
  }
  if (typeof range !== 'string' || !range.trim()) {
    throw new Error(
      'bootElectronShell: provide electronMajorRange or manifestPath in the shell config (§4.1)',
    );
  }
  const verdict = validateElectronMajor(electron.electronVersion, range);
  if (!verdict.ok) {
    process.stderr.write(`[${config.slug}] refusing to start: ${verdict.message}\n`);
    config.onMajorMismatch?.(verdict);
    const exit = config.exit ?? ((code: number) => process.exit(code));
    exit(2);
    // Unreachable in production (process.exit); tests inject a fake exit.
    throw new ElectronMajorMismatchError(verdict);
  }

  // 2–3. Appendix-A memory levers + privileged scheme BEFORE whenReady (§12.2).
  // If the host app already applied them synchronously before its own async
  // pre-window setup (e.g. LocalStore.open), app.isReady() may already be true.
  const scheme = config.scheme ?? DEFAULT_SCHEME;
  const appWithReady = electron.app as unknown as { isReady?: () => boolean };
  const alreadyReady = typeof appWithReady.isReady === 'function' && appWithReady.isReady();
  if (!alreadyReady) {
    const memoryLevers: MemoryLeverOptions = {
      ...(config.memoryLevers ?? {}),
    };
    applyMemoryLevers(electron.app, memoryLevers);
    registerAppScheme(electron.protocol, scheme);
  }

  await electron.app.whenReady();

  installAppProtocolHandler(electron.protocol, {
    distDir: config.distDir,
    slug: config.slug,
    scheme,
  });

  const origin = `${scheme}://${config.slug}`;
  registerPlatformInfoIpc(electron.ipcMain, {
    runtime: 'electron',
    slug: config.slug,
    electronVersion: electron.electronVersion ?? null,
    origin,
  });

  // 4–8: window with pinned prefs, session levers, lifecycle, guards, menu.
  const window = createShellWindow(electron, config);
  await window.loadURL(origin + '/');

  return { window, verdict, origin };
}

/**
 * Unambiguous close helper (Appendix A): destroy, never hide. After this
 * returns, `win.isDestroyed() === true`.
 */
export function closeAndDestroyWindow(win: ElectronWindowInstance): void {
  if (!win.isDestroyed()) {
    win.destroy();
  }
}
