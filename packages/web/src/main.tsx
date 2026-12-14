import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.js'
import { isWebappMode } from './lib/base.js'
import { isElectronRuntime } from './lib/electron-bridge.js'
import { launchAction } from './lib/launch.js'
import { registerServiceWorker } from './lib/sw-register.js'
import './styles.css'

// §10.70: consume the deep-link launch before the first render so the card is
// in the initial commit — no second-commit pop-in after paint. App's wiring
// effect still registers launchQueue and rewrites the URL (preConsumed).
const initialLaunch = launchAction(window.location.href)

// PWA installability (Firefox requires a live service worker) + offline shell.
// Best-effort: the app is fully functional without it. NEVER in Electron
// (§12.2): the app://tada standard scheme already is a secure context, the
// main process owns offline support, and updates ride the package manager.
// Companion webapp build: the path-scoped platform worker at /apps/tada/sw.js
// (spec §11.2) via the sw-register lane (broader-worker eviction included).
if (import.meta.env.PROD && !isElectronRuntime() && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    if (isWebappMode()) {
      void registerServiceWorker()
      return
    }
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App initialLaunch={initialLaunch} />
  </StrictMode>,
)
