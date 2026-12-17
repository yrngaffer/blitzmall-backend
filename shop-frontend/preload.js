// Preload bridge for the BlitzMall desktop app. The renderer runs with
// contextIsolation enabled and no Node access, so the in-app "Check for
// Updates" button talks to the native auto-updater through this safe bridge:
//   - checkForUpdates()  → ask main to run an update check right now
//   - onStatus(callback) → subscribe to live updater events (checking,
//                          available, downloaded, up-to-date, error)
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('blitzUpdater', {
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  // Guaranteed fallback: reads the raw latest.yml (no GitHub API / no rate
  // limits) and returns { currentVersion, version, downloadUrl }.
  latest: () => ipcRenderer.invoke('updater:latest'),
  // Opens the newest installer in the default browser — always works even if
  // the in-app auto-updater is being throttled or blocked.
  openDownload: (url) => ipcRenderer.invoke('updater:openDownload', url),
  // Apply a downloaded update right now (the "Restart to update" button):
  // quits the app and relaunches the new version immediately.
  install: () => ipcRenderer.invoke('updater:install'),
  onStatus: (callback) => {
    const listener = (_event, status) => {
      try { callback(status); } catch (e) { /* renderer handler error — ignore */ }
    };
    ipcRenderer.on('updater:status', listener);
    return () => ipcRenderer.removeListener('updater:status', listener);
  }
});

// Clicking a shop-alert toast sends 'notif:click' { tab } from main. A click
// that lands before React has subscribed (window still loading) is held and
// handed to the first subscriber, so it is never lost.
const notifClickListeners = new Set();
let pendingNotifClick = null;
ipcRenderer.on('notif:click', (_event, payload) => {
  if (!notifClickListeners.size) { pendingNotifClick = payload; return; }
  for (const cb of [...notifClickListeners]) {
    try { cb(payload); } catch (e) { /* renderer handler error — ignore */ }
  }
});

// Settings → Desktop app: version info, "open when Windows starts" and
// "keep running in the tray when the window is closed".
contextBridge.exposeInMainWorld('blitzDesktop', {
  info: () => ipcRenderer.invoke('app:info'),
  getOpenAtLogin: () => ipcRenderer.invoke('app:getOpenAtLogin'),
  setOpenAtLogin: (on) => ipcRenderer.invoke('app:setOpenAtLogin', !!on),
  getCloseToTray: () => ipcRenderer.invoke('app:getCloseToTray'),
  setCloseToTray: (on) => ipcRenderer.invoke('app:setCloseToTray', !!on),
  // Does Windows let our pop-ups through? 'on', 'off' (every app) or 'app-off'.
  notificationStatus: () => ipcRenderer.invoke('notif:status'),
  openNotificationSettings: () => ipcRenderer.invoke('notif:openSettings'),
  // Add stock: product photos for { name, barcode, category, description,
  // supplier, price, unit }, best first.
  findPhotos: (query) => ipcRenderer.invoke('photos:find', query),
  // Toast clicked → callback({ tab }) ('orders' | 'inventory' | 'deliveries').
  // Returns an unsubscribe function.
  onNotificationClick: (callback) => {
    if (typeof callback !== 'function') return () => {};
    notifClickListeners.add(callback);
    if (pendingNotifClick) {
      const payload = pendingNotifClick;
      pendingNotifClick = null;
      setTimeout(() => { try { callback(payload); } catch (e) { /* ignore */ } }, 0);
    }
    return () => { notifClickListeners.delete(callback); };
  }
});

// Pop-ups that give the keyboard back when they close (see electron.js,
// "Pop-ups"). sendSync blocks the page just like the built-in versions do.
const popupArg = (v) => (v === undefined || v === null ? '' : String(v));
contextBridge.exposeInMainWorld('blitzDialogs', {
  alert: (message) => { ipcRenderer.sendSync('dialog:alert', popupArg(message)); },
  confirm: (message) => ipcRenderer.sendSync('dialog:confirm', popupArg(message)) === true,
  prompt: (message, defaultValue) => {
    const v = ipcRenderer.sendSync('dialog:prompt', popupArg(message), popupArg(defaultValue));
    return v === null || v === undefined ? null : String(v);
  }
});
