/**
 * Minimal structural types for the Electron main-process APIs this template
 * touches (spec §12.3). The package compiles with strict TypeScript and ZERO
 * `electron` npm installs (no downloaded binaries, no native addons — §12.1):
 * the consuming app passes its own real `electron` module in as an
 * `ElectronRuntime` and only this structural surface is required of it.
 */

export interface ElectronSchemePrivileges {
  standard: boolean;
  secure: boolean;
  supportFetchAPI: boolean;
  corsEnabled: boolean;
}

export interface ElectronProtocolRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
}

export interface ElectronProtocol {
  /** MUST be called before `app.whenReady()` (§12.2). */
  registerSchemesAsPrivileged(
    schemes: readonly { scheme: string; privileges: ElectronSchemePrivileges }[],
  ): void;
  /** Modern (Electron >= 25) protocol handler registration; after ready. */
  handle(
    scheme: string,
    handler: (request: ElectronProtocolRequest) => Response | Promise<Response>,
  ): void;
}

export interface ElectronApp {
  commandLine: { appendSwitch(name: string, value?: string): void };
  whenReady(): Promise<void>;
  disableHardwareAcceleration(): void;
  quit(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ElectronMenuItem {
  label?: string;
  role?: string;
  type?: 'separator';
  accelerator?: string;
  submenu?: ElectronMenuItem[];
}

export interface ElectronMenu {
  buildFromTemplate(template: ElectronMenuItem[]): unknown;
  setApplicationMenu(menu: unknown): void;
}

export interface ElectronSession {
  setSpellCheckerEnabled?(enabled: boolean): void;
}

export interface ElectronWebPreferences {
  contextIsolation: boolean;
  nodeIntegration: boolean;
  sandbox: boolean;
  webSecurity: boolean;
  allowRunningInsecureContent: boolean;
  preload: string;
}

export interface ElectronBrowserWindowOptions {
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  title?: string;
  show?: boolean;
  webPreferences: ElectronWebPreferences;
}

export interface ElectronWebContents {
  session: ElectronSession;
  on(
    event: 'will-navigate',
    listener: (event: { preventDefault(): void }, url: string) => void,
  ): unknown;
  setWindowOpenHandler(
    handler: (details: { url: string }) => { action: 'deny' | 'allow' },
  ): void;
}

export interface ElectronWindowInstance {
  webContents: ElectronWebContents;
  loadURL(url: string): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  destroy(): void;
  close(): void;
  isDestroyed(): boolean;
}

export interface ElectronBrowserWindow {
  new (options: ElectronBrowserWindowOptions): ElectronWindowInstance;
}

export interface ElectronShell {
  openExternal(url: string): Promise<void> | void;
}

/** IpcMainEvent-shaped listener argument; `returnValue` backs `sendSync`. */
export interface ElectronIpcMainEvent {
  returnValue?: unknown;
  sender?: unknown;
}

export interface ElectronIpcMain {
  handle(
    channel: string,
    handler: (event: ElectronIpcMainEvent, ...args: unknown[]) => unknown,
  ): void;
  on(
    channel: string,
    listener: (event: ElectronIpcMainEvent, ...args: unknown[]) => void,
  ): void;
}

/**
 * The bundle of Electron main-process modules a shell needs. The real app
 * builds this from `import * as electron from 'electron'` plus
 * `process.versions.electron`; tests build it from fakes.
 */
export interface ElectronRuntime {
  app: ElectronApp;
  BrowserWindow: ElectronBrowserWindow;
  protocol: ElectronProtocol;
  Menu: ElectronMenu;
  shell: ElectronShell;
  ipcMain: ElectronIpcMain;
  /** e.g. `process.versions.electron` — "41.10.7". Validated at boot (§4.1). */
  electronVersion?: string;
}
