/**
 * @memogarden/electron-shell-template — spec §12.3 scaffold.
 * App-agnostic: ZERO app-package imports — copy per app, wire the real
 * `electron` module in, keep secrets in the keyring (never in source).
 */
export * from './electron-types.js';
export * from './electron-major.js';
export * from './memory-levers.js';
export * from './protocol.js';
export * from './menu.js';
export * from './shell.js';
