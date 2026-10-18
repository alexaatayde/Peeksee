import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App';
import { startSyncEngine } from './lib/offline/sync';
import { registerApplyUpdate } from './lib/pwa';
import { initConnectivity } from './stores/connectivity';
import './styles/index.css';

// PWA update flow: the service worker pre-caches the app shell (cache-first)
// and API GETs fall back to the last good response (network-first). When a
// new version is ready, the app prompts the operator to reload.
if (import.meta.env.PROD) {
  registerApplyUpdate(
    registerSW({
      immediate: false,
      onNeedRefresh() {
        window.dispatchEvent(new CustomEvent('peeksee:update-ready'));
      },
      onOfflineReady() {
        /* shell is cached — the app keeps working offline */
      },
    }),
  );
}

initConnectivity();
startSyncEngine();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);
