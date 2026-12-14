/**
 * Minimal application menu (spec §12.3): File/Quit, basic Edit verbs,
 * View Reload/DevTools only when opted in (dev builds), a one-item
 * Help/About. Deliberately NO bloated Chromium menus.
 *
 * Pure data (role-based, no closures) so the template is trivially
 * testable; Electron resolves the roles.
 */
import type { ElectronMenu, ElectronMenuItem } from './electron-types.js';

export interface MinimalMenuOptions {
  /** Include the View menu (Reload + DevTools) — dev builds only. */
  devTools?: boolean;
}

export function buildMinimalMenuTemplate(
  appName: string,
  opts: MinimalMenuOptions = {},
): ElectronMenuItem[] {
  const template: ElectronMenuItem[] = [
    {
      label: 'File',
      submenu: [{ label: 'Quit', role: 'quit' }],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', role: 'undo' },
        { label: 'Redo', role: 'redo' },
        { type: 'separator' },
        { label: 'Copy', role: 'copy' },
        { label: 'Paste', role: 'paste' },
        { label: 'Select All', role: 'selectAll' },
      ],
    },
  ];
  if (opts.devTools) {
    template.push({
      label: 'View',
      submenu: [
        { label: 'Reload', role: 'reload' },
        { label: 'Toggle Developer Tools', role: 'toggledevtools' },
      ],
    });
  }
  template.push({
    label: 'Help',
    submenu: [{ label: `About ${appName}`, role: 'about' }],
  });
  return template;
}

export function installMinimalMenu(
  menu: ElectronMenu,
  appName: string,
  opts: MinimalMenuOptions = {},
): void {
  menu.setApplicationMenu(menu.buildFromTemplate(buildMinimalMenuTemplate(appName, opts)));
}
