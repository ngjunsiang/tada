/**
 * @memogarden/electron-shell-template — preload factory.
 *
 * Reusable CommonJS helpers for apps that own a thin wrapper preload built
 * on the template (spec §12.3 per-app copy semantics): the same strict name
 * validation and the same allowlisted `appkit:*` invoke table as the
 * canonical `preload.cjs`, exposed through `exposeAppkitBridge` / composed
 * into a custom bridge via `createPreloadBridge`.
 *
 * NOTE: if the wrapper preload runs in a SANDBOXED renderer it must be a
 * single self-contained file (sandboxed `require` resolves Electron
 * built-ins only) — bundle this module into the preload at build time or
 * copy the canonical `preload.cjs` verbatim.
 *
 * Zero secrets: nothing here is authority (§12.3).
 */
'use strict';

var NAME_PATTERN = /^[a-z][a-zA-Z0-9._-]{0,63}$/;
var APP_NAMESPACE = 'app:';
var PLATFORM_INFO_CHANNEL = 'appkit:platform-info';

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

function assertBridgeName(value, label) {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    throw new TypeError(
      'memogardenAppkit: invalid ' + label + ' ' + JSON.stringify(String(value)) +
      ' — must match ' + String(NAME_PATTERN)
    );
  }
  return value;
}

function readPlatformInfo(ipcRenderer) {
  try {
    var info = ipcRenderer.sendSync(PLATFORM_INFO_CHANNEL);
    if (info && typeof info === 'object') return info;
  } catch (err) {
    /* no main handler: nulls */
  }
  return null;
}

function pickString(info, key) {
  return info && typeof info[key] === 'string' && info[key] ? info[key] : null;
}

function readElectronVersion(mainInfo) {
  if (mainInfo && typeof mainInfo.electronVersion === 'string') {
    return mainInfo.electronVersion;
  }
  if (typeof process !== 'undefined' && process.versions && typeof process.versions.electron === 'string') {
    return process.versions.electron;
  }
  return null;
}

/**
 * Build the appkit bridge object (same surface as canonical preload.cjs).
 * `opts.invokeChannels` MAY override/extend the appkit invoke table; keys
 * are method names, values main-side channel strings (appkit:* / app:*).
 */
function createPreloadBridge(ipcRenderer, opts) {
  opts = opts || {};
  var channels = Object.assign({}, APPKIT_INVOKE_CHANNELS, opts.invokeChannels || {});
  var mainInfo = opts.skipPlatformInfo ? null : readPlatformInfo(ipcRenderer);
  return {
    runtime: 'electron',
    platform: {
      runtime: 'electron',
      slug: pickString(mainInfo, 'slug'),
      electronVersion: readElectronVersion(mainInfo),
      origin: pickString(mainInfo, 'origin')
    },
    appkit: {
      getStatus: function () { return ipcRenderer.invoke(channels.getStatus); },
      drainNow: function () { return ipcRenderer.invoke(channels.drainNow); },
      enrollStart: function (o) { return ipcRenderer.invoke(channels.enrollStart, o); },
      enrollPoll: function (id) { return ipcRenderer.invoke(channels.enrollPoll, id); },
      enrollClaim: function (id, token) { return ipcRenderer.invoke(channels.enrollClaim, id, token); },
      getConnection: function () { return ipcRenderer.invoke(channels.getConnection); },
      setConnection: function (o) { return ipcRenderer.invoke(channels.setConnection, o); },
      confirmInstanceId: function (url, instanceId) {
        return ipcRenderer.invoke(channels.confirmInstanceId, url, instanceId);
      }
    },
    app: {
      invoke: function (action, payload) {
        assertBridgeName(action, 'action');
        return ipcRenderer.invoke(APP_NAMESPACE + action, payload);
      },
      on: function (event, handler) {
        assertBridgeName(event, 'event');
        if (typeof handler !== 'function') {
          throw new TypeError('memogardenAppkit: event handler must be a function');
        }
        var listener = function (ipcEvent, payload) { handler(payload); };
        ipcRenderer.on(event, listener);
        return function unsubscribe() {
          try { ipcRenderer.removeListener(event, listener); } catch (err) { /* tearing down */ }
        };
      }
    }
  };
}

/**
 * Full expose: contextBridge.exposeInMainWorld('memogardenAppkit', api).
 * `electronLike` = { contextBridge, ipcRenderer } (the require('electron')).
 */
function exposeAppkitBridge(electronLike, opts) {
  if (!electronLike || !electronLike.contextBridge || !electronLike.ipcRenderer) {
    throw new Error('exposeAppkitBridge: { contextBridge, ipcRenderer } required');
  }
  electronLike.contextBridge.exposeInMainWorld(
    'memogardenAppkit',
    createPreloadBridge(electronLike.ipcRenderer, opts)
  );
}

module.exports = {
  NAME_PATTERN: NAME_PATTERN,
  APP_NAMESPACE: APP_NAMESPACE,
  PLATFORM_INFO_CHANNEL: PLATFORM_INFO_CHANNEL,
  APPKIT_INVOKE_CHANNELS: APPKIT_INVOKE_CHANNELS,
  assertBridgeName: assertBridgeName,
  createPreloadBridge: createPreloadBridge,
  exposeAppkitBridge: exposeAppkitBridge
};
