/**
 * Appendix A memory levers, wired by default in every shell boot
 * (target ~100–150 MB PSS per app; measure with smem, not RSS).
 */
import type { ElectronApp, ElectronSession } from './electron-types.js';

export const DEFAULT_MEMORY_LEVERS = {
  /** V8 heap caps (Appendix A): --max-old-space-size=192 --max-semi-space-size=4 */
  maxOldSpaceSizeMb: 192,
  maxSemiSpaceSizeMb: 4,
  /** Blink features shells never need (BFCache is pure waste single-window). */
  disabledFeatures: 'BFCache,Translate,Autofill,MediaRouter',
} as const;

export interface MemoryLeverOptions {
  maxOldSpaceSizeMb?: number;
  maxSemiSpaceSizeMb?: number;
  disabledFeatures?: string;
  /**
   * Appendix A disables hardware acceleration by default (~50–100 MB saved).
   * Pass `hardwareAcceleration: true` to keep it on if scroll feel requires.
   */
  hardwareAcceleration?: boolean;
}

/**
 * Apply the process-level levers. MUST run before `app.whenReady()` —
 * command-line switches and hardware-acceleration state only take effect
 * at Chromium startup.
 */
export function applyMemoryLevers(
  app: ElectronApp,
  opts: MemoryLeverOptions = {},
): void {
  const maxOldSpaceSizeMb =
    opts.maxOldSpaceSizeMb ?? DEFAULT_MEMORY_LEVERS.maxOldSpaceSizeMb;
  const maxSemiSpaceSizeMb =
    opts.maxSemiSpaceSizeMb ?? DEFAULT_MEMORY_LEVERS.maxSemiSpaceSizeMb;
  const disabledFeatures =
    opts.disabledFeatures ?? DEFAULT_MEMORY_LEVERS.disabledFeatures;
  app.commandLine.appendSwitch(
    'js-flags',
    `--max-old-space-size=${maxOldSpaceSizeMb} --max-semi-space-size=${maxSemiSpaceSizeMb}`,
  );
  if (disabledFeatures) {
    app.commandLine.appendSwitch('disable-features', disabledFeatures);
  }
  if (opts.hardwareAcceleration !== true) {
    app.disableHardwareAcceleration();
  }
}

/**
 * Per-session levers: the spellchecker downloads dictionaries and burns
 * memory for a shell that never asked for it (Appendix A). Tolerates
 * Electron builds without the method (present since Electron 22).
 */
export function applySessionLevers(session: ElectronSession): void {
  if (session && typeof session.setSpellCheckerEnabled === 'function') {
    session.setSpellCheckerEnabled(false);
  }
}
