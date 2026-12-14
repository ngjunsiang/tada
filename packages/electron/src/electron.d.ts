/**
 * Ambient module declaration for the `electron` built-in as loaded by the
 * Electron 41 ESM main process (`await import('electron')` — the CJS
 * namespace). Structural and minimal: the app passes the real module into
 * the shell template's `ElectronRuntime` (§12.3), so only the members
 * main.ts touches are declared. No `electron` npm dependency (§12.1).
 */
declare module 'electron' {
  export const app: {
    whenReady(): Promise<void>
    quit(): void
    on(event: string, listener: (...args: unknown[]) => void): unknown
    once(event: string, listener: (...args: unknown[]) => void): unknown
    disableHardwareAcceleration(): void
    commandLine: { appendSwitch(name: string, value?: string): void }
    requestSingleInstanceLock?(): boolean
    setPath?(name: string, value: string): void
  }
  export const BrowserWindow: new (options: Record<string, unknown>) => unknown
  export const ipcMain: {
    handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void
  }
  export const protocol: import('@memogarden/electron-shell-template').ElectronProtocol
  export const Menu: import('@memogarden/electron-shell-template').ElectronMenu
  export const shell: { openExternal(url: string): Promise<void> }
  export const Notification: (new (options: Record<string, unknown>) => unknown) & {
    isSupported(): boolean
  }
  export const safeStorage: import('@memogarden/appkit').SafeStorageLike
}
