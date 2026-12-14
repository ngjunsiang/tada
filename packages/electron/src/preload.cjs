/**
 * @memogarden/electron-shell-template — sandboxed CommonJS preload bridge
 * (spec §12.3). Exposes ONLY `window.memogardenAppkit`: platform info, the
 * allowlisted `appkit:*` invoke table, and a strictly validated generic
 * `app` namespace. NEVER exposes raw `ipcRenderer`, `require`, `process`,
 * or `Buffer` — the only reference to `process` is reading
 * `process.versions.electron` into a plain string.
 *
 * MUST stay a single self-contained CommonJS file: sandboxed preloads get a
 * polyfilled module loader that resolves only Electron built-ins, so
 * relative imports are impossible here. App-agnostic: zero app-specific
 * strings (no app naming at all) — app-owned channels are namespaced
 * `app:<name>` and allowlisted on the
 * MAIN side (a channel with no registered ipcMain.handle simply rejects).
 *
 * Zero secrets (§12.3): nothing in this file is authority; the app's api
 * key lives in the OS keyring behind the appkit:* handlers.
 */
(function () {
  'use strict';

  var electron;
  try {
    electron = require('electron');
  } catch (err) {
    throw new Error('memogardenAppkit preload: the electron built-in failed to load — this preload must run inside an Electron sandboxed renderer');
  }
  var contextBridge = electron.contextBridge;
  var ipcRenderer = electron.ipcRenderer;
  if (!contextBridge || !ipcRenderer) {
    throw new Error('memogardenAppkit preload: contextBridge/ipcRenderer unavailable');
  }

  /** Renderer-facing names must be short, lowercase-start, [a-z0-9._-] only. */
  var NAME_PATTERN = /^[a-z][a-zA-Z0-9._-]{0,63}$/;
  var APP_NAMESPACE = 'app:';

  // Allowlisted appkit invoke table (structured appkit API surface, §5).
  // Main-side handlers for these channels are registered by the app over
  // the @memogarden/appkit SDK; a missing handler rejects cleanly.
  var APPKIT_INVOKE_CHANNELS = {
    getStatus: 'appkit:status',
    drainNow: 'appkit:drain',
    enrollStart: 'appkit:enroll-start',
    enrollPoll: 'appkit:enroll-poll',
    enrollClaim: 'appkit:enroll-claim',
    getConnection: 'appkit:connection:get',
    setConnection: 'appkit:connection:set',
    confirmInstanceId: 'appkit:connection:confirm'
  };

  var PLATFORM_INFO_CHANNEL = 'appkit:platform-info';

  function assertBridgeName(value, label) {
    if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
      throw new TypeError(
        'memogardenAppkit: invalid ' + label + ' ' + JSON.stringify(String(value)) +
        ' — must match ' + String(NAME_PATTERN)
      );
    }
    return value;
  }

  function readPlatformInfo() {
    try {
      var info = ipcRenderer.sendSync(PLATFORM_INFO_CHANNEL);
      if (info && typeof info === 'object') return info;
    } catch (err) {
      // No handler on the main side (custom main not built on the template
      // shell): fall through to nulls — the bridge still works for app:*.
    }
    return null;
  }

  var mainInfo = readPlatformInfo();
  var electronVersion = null;
  if (mainInfo && typeof mainInfo.electronVersion === 'string') {
    electronVersion = mainInfo.electronVersion;
  } else if (typeof process !== 'undefined' && process.versions && typeof process.versions.electron === 'string') {
    electronVersion = process.versions.electron;
  }

  var api = {
    /** Convenience discriminant: 'electron' | 'web' (web apps have no bridge). */
    runtime: 'electron',
    platform: {
      runtime: 'electron',
      slug: (mainInfo && typeof mainInfo.slug === 'string' && mainInfo.slug) || null,
      electronVersion: electronVersion,
      origin: (mainInfo && typeof mainInfo.origin === 'string' && mainInfo.origin) || null
    },
    appkit: {
      getStatus: function () {
        return ipcRenderer.invoke(APPKIT_INVOKE_CHANNELS.getStatus);
      },
      drainNow: function () {
        return ipcRenderer.invoke(APPKIT_INVOKE_CHANNELS.drainNow);
      },
      enrollStart: function (opts) {
        return ipcRenderer.invoke(APPKIT_INVOKE_CHANNELS.enrollStart, opts);
      },
      enrollPoll: function (id) {
        return ipcRenderer.invoke(APPKIT_INVOKE_CHANNELS.enrollPoll, id);
      },
      enrollClaim: function (id, token) {
        return ipcRenderer.invoke(APPKIT_INVOKE_CHANNELS.enrollClaim, id, token);
      },
      getConnection: function () {
        return ipcRenderer.invoke(APPKIT_INVOKE_CHANNELS.getConnection);
      },
      setConnection: function (opts) {
        return ipcRenderer.invoke(APPKIT_INVOKE_CHANNELS.setConnection, opts);
      },
      confirmInstanceId: function (url, instanceId) {
        return ipcRenderer.invoke(APPKIT_INVOKE_CHANNELS.confirmInstanceId, url, instanceId);
      }
    },
    app: {
      /**
       * Invoke an app-owned main handler. `action` is validated against the
       * bridge-name pattern and mapped onto the `app:<name>` channel — the
       * MAIN side is the allowlist: a channel without a registered
       * ipcMain.handle rejects. Structured-clone payloads only (IPC enforces).
       */
      invoke: function (action, payload) {
        assertBridgeName(action, 'action');
        return ipcRenderer.invoke(APP_NAMESPACE + action, payload);
      },
      /**
       * Subscribe to a main-pushed event channel (same strict name pattern;
       * event channels are plain names — invoke channels are `app:`-prefixed,
       * so the two namespaces cannot collide). Returns an unsubscribe fn.
       * The ipcEvent object is stripped: handlers only ever see the payload.
       */
      on: function (event, handler) {
        assertBridgeName(event, 'event');
        if (typeof handler !== 'function') {
          throw new TypeError('memogardenAppkit: event handler must be a function');
        }
        var listener = function (ipcEvent, payload) {
          handler(payload);
        };
        ipcRenderer.on(event, listener);
        return function unsubscribe() {
          try {
            ipcRenderer.removeListener(event, listener);
          } catch (err) {
            /* renderer tearing down; nothing to do */
          }
        };
      }
    }
  };

  contextBridge.exposeInMainWorld('memogardenAppkit', api);
})();
