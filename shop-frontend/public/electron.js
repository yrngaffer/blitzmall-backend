const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell, Tray } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');

// Some internet lines have a broken IPv6 route: the shops on it never answer the
// photo finder, while the same shops on IPv4 answer in under a second.
require('dns').setDefaultResultOrder('ipv4first');

// Set the application name and App User Model ID for proper Windows taskbar grouping and branding
app.name = "BlitzMall";
if (process.platform === 'win32') {
  app.setAppUserModelId("com.blitzmall.app");
}

// ===== Path resolution =====
// This file is BOTH the repo's entry point (package.json "main": "main.js")
// AND the shipped desktop entry point: electron-builder auto-applies its
// create-react-app preset, which rewrites the packaged "main" to
// "build/electron.js" — and react-scripts copies public/electron.js into
// build/electron.js during `npm run build`. So the SAME code must run
// correctly from two different __dirname locations:
//   1) repo root          -> ./build/index.html, ./preload.js
//   2) app.asar/build/    -> ./index.html,       ../preload.js
const runningFromBuild = fs.existsSync(path.join(__dirname, 'index.html'))
  && !fs.existsSync(path.join(__dirname, 'build'));
const APP_ROOT  = runningFromBuild ? path.join(__dirname, '..') : __dirname;
const BUILD_DIR = runningFromBuild ? __dirname : path.join(__dirname, 'build');

const indexHtmlPath = path.join(BUILD_DIR, 'index.html');
const preloadPath = path.join(APP_ROOT, 'preload.js');
const iconPath = fs.existsSync(path.join(BUILD_DIR, 'app-icon.ico'))
  ? path.join(BUILD_DIR, 'app-icon.ico')
  : path.join(APP_ROOT, 'public', 'app-icon.ico');

// ===== Window state (size, position, maximized) remembered between launches =====
const windowStatePath = () => path.join(app.getPath('userData'), 'window-state.json');
function loadWindowState() {
  try { return JSON.parse(fs.readFileSync(windowStatePath(), 'utf8')); } catch (e) { return {}; }
}
function trackWindowState(win) {
  let timer = null;
  const save = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        if (win.isDestroyed()) return;
        const state = { ...(win.isMaximized() ? loadWindowState() : win.getBounds()), maximized: win.isMaximized() };
        fs.writeFileSync(windowStatePath(), JSON.stringify(state));
      } catch (e) { /* never block the app on this */ }
    }, 400);
  };
  ['resize', 'move', 'maximize', 'unmaximize'].forEach(ev => win.on(ev, save));
}

// ===== Desktop preferences (Settings → Desktop app, and the tray menu) =====
const DEFAULT_PREFS = { closeToTray: true };
const prefsPath = () => path.join(app.getPath('userData'), 'desktop-settings.json');
function loadPrefs() {
  try { return { ...DEFAULT_PREFS, ...JSON.parse(fs.readFileSync(prefsPath(), 'utf8')) }; } catch (e) { return { ...DEFAULT_PREFS }; }
}
function savePrefs(patch) {
  const next = { ...loadPrefs(), ...patch };
  try { fs.writeFileSync(prefsPath(), JSON.stringify(next)); } catch (e) { /* never block the app on this */ }
  return next;
}

// A silent update installed while the app sat in the tray relaunches it
// hidden again (this flag file survives the installer), so a background
// update never pops a window up in the cashier's face.
const hiddenRelaunchFlag = () => path.join(app.getPath('userData'), 'relaunch-hidden.flag');
function consumeHiddenRelaunch() {
  try { fs.unlinkSync(hiddenRelaunchFlag()); return true; } catch (e) { return false; }
}

// "Open when Windows starts" launches with --hidden: BlitzMall comes up in
// the tray (alerts flowing) without throwing a window at whoever signs in.
const LOGIN_ARGS = ['--hidden'];
const launchedHidden = process.argv.includes('--hidden');
function isOpenAtLogin() {
  try {
    // Entries written by older builds have no --hidden argument — count both.
    return !!(app.getLoginItemSettings({ args: LOGIN_ARGS }).openAtLogin || app.getLoginItemSettings().openAtLogin);
  } catch (e) { return false; }
}
function setOpenAtLogin(on) {
  try { app.setLoginItemSettings({ openAtLogin: !!on, args: LOGIN_ARGS }); } catch (e) { /* unsupported platform */ }
  return isOpenAtLogin();
}

let mainWindow = null;
let tray = null;
let isQuitting = false;
let updateDownloaded = false;
let trayHintShown = false;
// Assigned once the updater is set up (inside app.whenReady).
let installUpdateNow = () => false;

// ===== Pop-ups: alert(), confirm(), prompt() =====
// Chromium's own alert()/confirm() inside Electron on Windows hand the window
// back WITHOUT keyboard focus: the text cursor freezes and typing does nothing
// until the window is clicked away and back. prompt() isn't supported at all
// (debt payments, stock deliveries and the test-till box use it). The page's
// versions are swapped (preload.js → src/index.js) for these: they block the
// page exactly like the originals (ipcRenderer.sendSync), and give the keyboard
// back to the page when they close.
const dialogOwner = (evt) => {
  const w = BrowserWindow.fromWebContents(evt.sender);
  return w && !w.isDestroyed() ? w : (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
};
const giveKeyboardBack = (win) => {
  if (!win || win.isDestroyed()) return;
  setImmediate(() => {
    try { if (!win.isDestroyed()) { win.focus(); win.webContents.focus(); } } catch (e) { /* closing */ }
  });
};
const popupText = (v) => (v === undefined || v === null ? '' : String(v)).slice(0, 4000);

// showMessageBoxSync (not the async version): a true modal box. Windows
// disables the window behind it and, when it closes, hands the keyboard back
// to that same window. The async box runs on its own thread, and on close
// Windows gave the keyboard to whatever app was in front before.
const messageBox = (win, opts) => {
  try { return win ? dialog.showMessageBoxSync(win, opts) : dialog.showMessageBoxSync(opts); } catch (e) { return -1; }
};

ipcMain.on('dialog:alert', (evt, message) => {
  const win = dialogOwner(evt);
  messageBox(win, { type: 'none', title: 'Blitz Mall', message: popupText(message), buttons: ['OK'], defaultId: 0, noLink: true });
  evt.returnValue = true;
  giveKeyboardBack(win);
});

ipcMain.on('dialog:confirm', (evt, message) => {
  const win = dialogOwner(evt);
  const r = messageBox(win, { type: 'question', title: 'Blitz Mall', message: popupText(message), buttons: ['OK', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true });
  evt.returnValue = r === 0;
  giveKeyboardBack(win);
});

// Windows has no native "type an answer" box, so prompt() opens a small modal
// window. It reports back through its title (no preload or Node access needed).
const PROMPT_TITLE = 'blitz-prompt-result:';
ipcMain.on('dialog:prompt', (evt, message, defaultValue) => {
  const parent = dialogOwner(evt);
  let child = null;
  let done = false;
  const finish = (value) => {
    if (done) return;
    done = true;
    evt.returnValue = value;
    // Re-enable and focus the window behind first, while BlitzMall still has
    // the foreground, so Windows doesn't pass the keyboard to another app.
    try { if (parent && !parent.isDestroyed()) { parent.setEnabled(true); parent.focus(); } } catch (e) { /* closing */ }
    try { if (child && !child.isDestroyed()) child.destroy(); } catch (e) { /* gone */ }
    giveKeyboardBack(parent);
  };
  try {
    child = new BrowserWindow({
      parent: parent || undefined, modal: !!parent, show: false,
      width: 460, height: 240, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      title: 'Blitz Mall', icon: iconPath, backgroundColor: '#16161a', autoHideMenuBar: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
    });
    child.setMenuBarVisibility(false);
    const data = JSON.stringify({ m: popupText(message), d: popupText(defaultValue).slice(0, 500), t: PROMPT_TITLE }).replace(/</g, '\\u003c');
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Blitz Mall</title><style>
      *{box-sizing:border-box}body{margin:0;padding:18px 20px;font:14px/1.4 "Segoe UI",system-ui,sans-serif;background:#16161a;color:#f2f2f2}
      #m{white-space:pre-wrap;max-height:92px;overflow:auto;margin-bottom:12px}
      input{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #444;background:#0d0d10;color:#fff;font-size:15px;outline:none}
      input:focus{border-color:#ff8a1f}.b{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
      button{padding:8px 18px;border-radius:8px;border:1px solid #444;background:#24242a;color:#eee;font-size:14px;cursor:pointer}
      #ok{background:linear-gradient(90deg,#ffb020,#ff4d2e);border:none;color:#111;font-weight:600}
      </style></head><body><div id="m"></div><input id="v" autofocus><div class="b"><button id="no">Cancel</button><button id="ok">OK</button></div>
      <script>const D=${data};const v=document.getElementById('v');document.getElementById('m').textContent=D.m;v.value=D.d;v.focus();v.select();
      const send=(ok)=>{document.title=D.t+JSON.stringify({ok:ok,v:v.value});};
      document.getElementById('ok').onclick=()=>send(true);document.getElementById('no').onclick=()=>send(false);
      document.addEventListener('keydown',(e)=>{if(e.key==='Enter'){e.preventDefault();send(true);}else if(e.key==='Escape'){e.preventDefault();send(false);}});</script></body></html>`;
    child.webContents.on('page-title-updated', (e, title) => {
      if (!String(title).startsWith(PROMPT_TITLE)) return;
      e.preventDefault();
      let r = null;
      try { r = JSON.parse(String(title).slice(PROMPT_TITLE.length)); } catch (err) { r = null; }
      finish(r && r.ok ? String(r.v) : null);
    });
    // No links or navigation out of the box.
    child.webContents.on('will-navigate', (e) => e.preventDefault());
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.on('closed', () => finish(null));
    child.once('ready-to-show', () => { child.show(); child.webContents.focus(); });
    child.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => finish(null));
  } catch (e) {
    finish(null);
  }
});

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Right-click menu: Electron ships none, so without this there is no
// copy / paste / spelling fix anywhere in the app.
function attachContextMenu(win) {
  win.webContents.on('context-menu', (_event, params) => {
    const template = [];
    const flags = params.editFlags || {};
    if (params.misspelledWord) {
      for (const word of (params.dictionarySuggestions || []).slice(0, 5)) {
        template.push({ label: word, click: () => win.webContents.replaceMisspelling(word) });
      }
      if (!template.length) template.push({ label: 'No spelling suggestions', enabled: false });
      template.push({ label: 'Add to dictionary', click: () => win.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord) });
      template.push({ type: 'separator' });
    }
    if (params.isEditable) {
      template.push(
        { label: 'Undo', role: 'undo', enabled: !!flags.canUndo },
        { label: 'Redo', role: 'redo', enabled: !!flags.canRedo },
        { type: 'separator' },
        { label: 'Cut', role: 'cut', enabled: !!flags.canCut },
        { label: 'Copy', role: 'copy', enabled: !!flags.canCopy },
        { label: 'Paste', role: 'paste', enabled: !!flags.canPaste },
        { type: 'separator' },
        { label: 'Select all', role: 'selectAll' }
      );
    } else if (params.selectionText && params.selectionText.trim()) {
      template.push({ label: 'Copy', role: 'copy' });
    }
    if (params.linkURL && /^(https?:|mailto:|tel:)/i.test(params.linkURL)) {
      if (template.length) template.push({ type: 'separator' });
      template.push(
        { label: 'Open link in browser', click: () => shell.openExternal(params.linkURL).catch(() => {}) },
        { label: 'Copy link', click: () => clipboard.writeText(params.linkURL) }
      );
    }
    if (params.mediaType === 'image' && params.srcURL) {
      if (template.length) template.push({ type: 'separator' });
      template.push({ label: 'Copy image', click: () => win.webContents.copyImageAt(params.x, params.y) });
    }
    if (template.length) Menu.buildFromTemplate(template).popup({ window: win });
  });
}

function createWindow({ hidden = false } = {}) {
  const saved = loadWindowState();
  const win = new BrowserWindow({
    width: saved.width || 1280,
    height: saved.height || 800,
    ...(Number.isFinite(saved.x) && Number.isFinite(saved.y) ? { x: saved.x, y: saved.y } : {}),
    minWidth: 1024,
    minHeight: 720,
    title: "Blitz Mall HQ v" + app.getVersion(),
    icon: iconPath,
    show: false,
    backgroundColor: '#0a0a0c',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Safe bridge for the in-app "Check for Updates" button (Settings →
      // App Updates) — exposes only the auto-updater, nothing else.
      preload: preloadPath,
      // Checking spelling on every key press slows typing on shop PCs, and
      // till boxes hold product names, codes and numbers anyway.
      spellcheck: false
    }
  });

  win.setMenuBarVisibility(false);
  mainWindow = win;
  // maximize() also SHOWS a hidden window, so a tray start (--hidden or a
  // hidden update relaunch) maximizes only once the window is first shown.
  if (saved.maximized) { if (hidden) win.once('show', () => win.maximize()); else win.maximize(); }
  trackWindowState(win);
  attachContextMenu(win);

  // Closing the window keeps BlitzMall running in the system tray (unless
  // turned off in Settings), so new-order and stock alerts keep arriving.
  win.on('close', (event) => {
    if (isQuitting || !tray || !loadPrefs().closeToTray) return;
    event.preventDefault();
    win.hide();
    // A downloaded update applies now, quietly, while nobody is looking.
    if (updateDownloaded) { installUpdateNow({ hidden: true }); return; }
    if (!trayHintShown) {
      trayHintShown = true;
      showNativeToast('BlitzMall is still running', 'Alerts keep coming in. Right-click the tray icon and choose Quit to close it completely.', { silent: true });
    }
  });
  win.on('focus', () => { try { win.flashFrame(false); } catch (e) {} });
  // Windows logging off / shutting down: let the window close for real.
  win.on('query-session-end', () => { isQuitting = true; });
  win.on('session-end', () => { isQuitting = true; });

  // Links meant for the outside world (WhatsApp, maps, phone, GitHub
  // downloads) open in the user's real browser/app — never inside the shop window.
  const isExternal = (url) => /^(https?:|mailto:|tel:)/i.test(url) && !url.startsWith('file:');
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternal(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isExternal(url)) { event.preventDefault(); shell.openExternal(url).catch(() => {}); }
  });

  // Branded loading splash while React boots up
  win.webContents.on('did-start-loading', () => {
    win.webContents.insertCSS(`
      #electron-splash {
        position: fixed; inset: 0; z-index: 99999;
        background: radial-gradient(circle at 50% 40%, #1a1206 0%, #0a0a0c 60%);
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        font-family: 'Segoe UI', system-ui, sans-serif;
        transition: opacity 0.5s ease;
      }
      #electron-splash .logo-glow {
        width: 260px; height: 260px; border-radius: 50%;
        background: radial-gradient(circle, rgba(255,122,26,.3), transparent 70%);
        position: absolute; filter: blur(40px);
        animation: splashPulse 2.4s ease-in-out infinite;
      }
      #electron-splash img {
        width: 120px; height: 120px; position: relative;
        filter: drop-shadow(0 0 30px rgba(255,170,0,.5));
        animation: splashFloat 2.8s ease-in-out infinite;
      }
      #electron-splash h1 {
        margin-top: 18px; font-weight: 800; font-size: 2.2rem;
        letter-spacing: 2px; position: relative;
        background: linear-gradient(135deg, #ff7a1a 0%, #ffb800 50%, #ff7a1a 100%);
        -webkit-background-clip: text; background-clip: text; color: transparent;
      }
      #electron-splash h1 span { font-weight: 400; }
      #electron-splash p {
        color: #666; margin-top: 6px; font-size: 0.85rem;
        letter-spacing: 1px; position: relative;
      }
      #electron-splash .loader {
        margin-top: 32px; width: 44px; height: 44px;
        border: 3px solid rgba(255,170,0,.15); border-top-color: #ffaa00;
        border-radius: 50%; position: relative;
        animation: splashSpin 0.8s linear infinite;
      }
      @keyframes splashPulse { 0%,100%{transform:scale(1);opacity:.7} 50%{transform:scale(1.15);opacity:1} }
      @keyframes splashFloat { 0%,100%{transform:translateY(0)} 50%{transform:translateY(-10px)} }
      @keyframes splashSpin { to{transform:rotate(360deg)} }
    `);
  });

  win.webContents.on('dom-ready', () => {
    win.webContents.executeJavaScript(`
      if (!document.getElementById('electron-splash')) {
        const splash = document.createElement('div');
        splash.id = 'electron-splash';
        splash.innerHTML = \`
          <div class="logo-glow"></div>
          <img src="./app-icon.png" alt="BlitzMall" />
          <h1>BLITZ<span>MALL</span></h1>
          <p>Loading your store...</p>
          <div class="loader"></div>
        \`;
        document.body.prepend(splash);
      }
    `);
  });

  win.webContents.on('did-finish-load', () => {
    setTimeout(() => {
      win.webContents.executeJavaScript(`
        const splash = document.getElementById('electron-splash');
        if (splash) {
          splash.style.opacity = '0';
          setTimeout(() => splash.remove(), 500);
        }
      `);
    }, 800);
  });

  win.once('ready-to-show', () => {
    if (!hidden) win.show();
  });

  win.loadFile(indexHtmlPath).catch((err) => {
    console.error("Failed to load index.html. Make sure the React app is built first.", err);
  });
}

// One running copy only: launching the app again just brings the open window
// to the front (two copies would double every notification and sale prompt).
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // A second copy started by Windows sign-in (--hidden) stays quiet; one
  // started by the user brings the window up.
  app.on('second-instance', (_event, argv) => {
    if (!(Array.isArray(argv) && argv.includes('--hidden'))) showMainWindow();
  });
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return; // a second copy — it is quitting
  // Always consume the relaunch flag, even when --hidden already says so.
  const relaunchedHidden = consumeHiddenRelaunch();
  const startHidden = launchedHidden || relaunchedHidden;
  createWindow({ hidden: startHidden });

  // First run: open with Windows, straight into the tray, so a PC restart
  // never quietly stops new-order and stock alerts. Packaged app only (a dev
  // run would register electron.exe). A PC upgrading from an older build keeps
  // its owner's choice: an entry that is on moves to the tray start, one that
  // was switched off stays off. The flag stays set, so later changes in
  // Settings or the tray menu are respected.
  if (app.isPackaged && !loadPrefs().loginItemDefaulted) {
    const ranBefore = [windowStatePath(), notifStatePath()].some(f => { try { return fs.existsSync(f); } catch (e) { return false; } });
    if (!ranBefore || isOpenAtLogin()) setOpenAtLogin(true);
    savePrefs({ loginItemDefaulted: true });
  }

  // Harden the auto-updater. Two gotchas fixed here:
  //  1) checkForUpdatesAndNotify() fails silently on network errors or GitHub
  //     API rate-limit 403s (which burn the hourly quota), so we ALWAYS
  //     re-schedule the next check — success or failure — instead of only
  //     retrying on error. Previously a successful "no update" check meant the
  //     app never looked again until a full restart, which is exactly why the
  //     PC app sat on an old build while newer releases were already live.
  //  2) Log the current version + every updater event so a stuck install can
  //     be diagnosed from the log file.
  console.log('[updater] BlitzMall desktop version:', app.getVersion());
  const CHECK_INTERVAL_MS = 10 * 60 * 1000; // re-check every 10 min

  // ===== FULLY HANDS-OFF UPDATES =====
  // Updates download SILENTLY in the background and apply AUTOMATICALLY when
  // the user quits the app — no dialog to miss, no manual installer to run,
  // ever. (autoInstallOnAppQuit is what makes closing the app apply the new
  // version; autoDownload starts the background download the moment an update
  // is found.)
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  // Update feed: our own server's /api/pc-update, which 302-redirects each file
  // to the newest GitHub release asset (a plain file download, so no
  // api.github.com rate limits). Going through the server means the releases
  // repo can move — new GitHub account, rename — by changing PC_RELEASES_REPO
  // on Render, without stranding installed PCs on a hardcoded GitHub URL.
  // GITHUB_DL_FEED is the direct fallback if the server can't be reached.
  const GITHUB_REPO = 'yrngaffer/blitzmall-backend';
  const GITHUB_DL_FEED = `https://github.com/${GITHUB_REPO}/releases/latest/download`;
  const UPDATE_FEED = 'https://blitzmall-backend.onrender.com/api/pc-update';
  try {
    autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_FEED });
    console.log('[updater] feed switched to server release-download URL (no API rate limits)');
  } catch (e) {
    console.error('[updater] setFeedURL failed (will keep packaged app-update.yml):', e && e.message);
  }

  // Stream updater events to the renderer so the in-app "Check for Updates"
  // button (Settings → App Updates) shows real status instead of a silent
  // background check that gives the user no feedback. Every event is ALSO
  // appended to a log file so a stuck install can be diagnosed afterwards:
  //   %APPDATA%\BlitzMall\logs\updater.log
  const updaterLogPath = () => path.join(app.getPath('userData'), 'logs', 'updater.log');
  const logUpdater = (line) => {
    try {
      const fs = require('fs');
      const p = updaterLogPath();
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.appendFileSync(p, `${new Date().toISOString()} ${line}\n`);
    } catch (e) { /* logging must never break the updater */ }
  };
  logUpdater(`app start, installed version v${app.getVersion()}, feed=${UPDATE_FEED}`);
  const broadcastUpdaterStatus = (status) => {
    logUpdater(`event: ${status.status}${status.newVersion ? ' (new ' + status.newVersion + ')' : ''}${status.message ? ' — ' + status.message : ''}`);
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('updater:status', { ...status, version: app.getVersion() });
    }
  };
  autoUpdater.on('error', (err) => { console.error('[updater] Auto-updater error:', err && err.message); broadcastUpdaterStatus({ status: 'error', message: err && err.message }); });
  autoUpdater.on('checking-for-update', () => broadcastUpdaterStatus({ status: 'checking' }));
  autoUpdater.on('update-available', (info) => { console.log('[updater] Update found:', info && info.version); broadcastUpdaterStatus({ status: 'available', newVersion: info && info.version }); });
  autoUpdater.on('update-not-available', () => { console.log('[updater] Already up to date'); broadcastUpdaterStatus({ status: 'up-to-date' }); });
  autoUpdater.on('download-progress', (p) => {
    if (p && (p.percent % 25 < 2)) console.log('[updater] Download progress:', Math.round(p.percent) + '%');
  });
  autoUpdater.on('update-downloaded', (info) => {
    updateDownloaded = true;
    broadcastUpdaterStatus({ status: 'downloaded', newVersion: info && info.version });
    // Window tucked away in the tray? Nobody is mid-sale — apply it right now.
    if (tray && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      setTimeout(() => installUpdateNow({ hidden: true }), 5000);
      return;
    }
    // Non-intrusive toast: the update applies on quit regardless (see
    // autoInstallOnAppQuit above), so no modal blocks the user's work.
    try {
      const { Notification } = require('electron');
      if (Notification.isSupported()) {
        new Notification({
          title: 'BlitzMall update ready',
          body: `v${info.version} downloaded — the app will restart itself to finish updating.`,
          silent: true
        }).show();
      }
    } catch (e) {}
  });

  // Belt-and-suspenders update source: read the raw `latest.yml` release asset
  // (a plain file download — NO api.github.com rate limits and no JSON API at
  // all), so we ALWAYS know the newest published version even if the
  // electron-updater check fails. Tries our server's feed first, then GitHub
  // directly, so a sleeping/unreachable server never hides a new version.
  const fetchLatestFrom = async (feed) => {
    // Hard 10s timeout so a stalled network can never hang the IPC call.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch(`${feed}/latest.yml`, { redirect: 'follow', headers: { Accept: 'text/plain' }, signal: ctrl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const txt = await r.text();
      const ver = (txt.match(/^version:\s*(\S+)/m) || [])[1];
      const file = (txt.match(/^path:\s*(\S+)/m) || [])[1];
      if (!ver || !file) throw new Error('unparseable latest.yml');
      return {
        version: ver,
        fileName: file,
        downloadUrl: `${feed}/${encodeURIComponent(file)}`
      };
    } finally {
      clearTimeout(timer);
    }
  };
  const fetchLatestReleaseInfo = async () => {
    let lastErr;
    for (const feed of [UPDATE_FEED, GITHUB_DL_FEED]) {
      try {
        return await fetchLatestFrom(feed);
      } catch (e) {
        lastErr = e;
      }
    }
    return { error: (lastErr && lastErr.message) || 'failed' };
  };

  const checkForUpdates = () => {
    autoUpdater
      .checkForUpdatesAndNotify()
      .then(() => console.log('[updater] Update check finished (next in 10 min)'))
      .catch((err) => {
        console.error('[updater] Update check failed:', err && err.message);
        // Surface the failure in the UI too — never fail silently.
        broadcastUpdaterStatus({ status: 'error', message: (err && err.message) || 'update check failed' });
      })
      .finally(() => setTimeout(checkForUpdates, CHECK_INTERVAL_MS));
  };
  // Give the window a moment to boot before hitting the update server
  setTimeout(checkForUpdates, 10 * 1000);

  // In-app "Check for Updates" — invoked from Settings → App Updates. Runs the
  // same updater; events flow back through broadcastUpdaterStatus().
  let manualCheckInFlight = false;
  ipcMain.handle('updater:check', async () => {
    if (manualCheckInFlight) return { version: app.getVersion(), status: 'checking' };
    manualCheckInFlight = true;
    try {
      await autoUpdater.checkForUpdates();
    } catch (e) {
      console.error('[updater] manual check failed:', e && e.message);
      broadcastUpdaterStatus({ status: 'error', message: e && e.message });
    } finally {
      manualCheckInFlight = false;
    }
    return { version: app.getVersion() };
  });

  // Raw latest.yml lookup — guaranteed path that never depends on the GitHub
  // API or electron-updater: returns the newest published version + a direct
  // installer download URL for the "Download new version" fallback button.
  ipcMain.handle('updater:latest', async () => {
    const info = await fetchLatestReleaseInfo();
    return { currentVersion: app.getVersion(), ...info };
  });

  // Open the newest installer in the default browser (guaranteed download).
  // Defense-in-depth: only ever open our own update feed / GitHub release URLs.
  ipcMain.handle('updater:openDownload', async (_evt, url) => {
    const githubHost = `https://github.com/${GITHUB_REPO}`;
    const ours = typeof url === 'string' &&
      (url.startsWith(`${UPDATE_FEED}/`) || url.startsWith(`${githubHost}/`));
    const target = ours
      ? url
      : `${githubHost}/releases/latest`;
    await shell.openExternal(target);
    return { ok: true };
  });

  // Apply a downloaded update right now (the "Restart to update" button).
  // Apply the downloaded update NOW: silent install + force relaunch, so the
  // app swaps itself to the new build without the user running anything.
  // ===== Settings bridge (preload: window.blitzDesktop) =====
  ipcMain.handle('app:info', async () => ({
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron
  }));
  ipcMain.handle('app:getOpenAtLogin', async () => isOpenAtLogin());
  ipcMain.handle('app:setOpenAtLogin', async (_evt, on) => {
    savePrefs({ loginItemDefaulted: true });
    const now = setOpenAtLogin(on);
    refreshTrayMenu();
    return now;
  });
  ipcMain.handle('app:getCloseToTray', async () => !!loadPrefs().closeToTray);
  ipcMain.handle('app:setCloseToTray', async (_evt, on) => {
    const prefs = savePrefs({ closeToTray: !!on });
    refreshTrayMenu();
    return !!prefs.closeToTray;
  });

  ipcMain.handle('notif:status', () => popupStatus());
  ipcMain.handle('notif:openSettings', async () => {
    try { await shell.openExternal('ms-settings:notifications'); return true; } catch (e) { return false; }
  });

  // ===== Product photo finder (Add stock) =====
  // Searches from this PC. Shops and search sites often turn servers away, but
  // answer a normal shop connection. If anything fails the app asks the server.
  const finderDir = [path.join(APP_ROOT, 'photo-finder'), path.join(APP_ROOT, '..', 'lib')]
    .find(dir => fs.existsSync(path.join(dir, 'photoFinder.js')));
  ipcMain.handle('photos:find', async (_evt, query) => {
    try {
      return await require(path.join(finderDir, 'photoFinder.js')).findProductPhotos(query || {});
    } catch (e) {
      console.warn('Photo search on this PC failed:', e.message);
      return [];
    }
  });

  // ===== System tray =====
  function refreshTrayMenu() {
    if (!tray) return;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open BlitzMall', click: showMainWindow },
      { label: 'Check for updates', click: () => { showMainWindow(); autoUpdater.checkForUpdates().catch(() => {}); } },
      { type: 'separator' },
      { label: 'Keep running when closed', type: 'checkbox', checked: !!loadPrefs().closeToTray,
        click: (item) => { savePrefs({ closeToTray: item.checked }); } },
      { label: 'Open when Windows starts', type: 'checkbox', checked: isOpenAtLogin(),
        click: (item) => { savePrefs({ loginItemDefaulted: true }); setOpenAtLogin(item.checked); } },
      { type: 'separator' },
      { label: 'Quit BlitzMall', click: () => { isQuitting = true; app.quit(); } }
    ]));
  }
  try {
    tray = new Tray(iconPath);
    tray.setToolTip('BlitzMall HQ');
    tray.on('click', showMainWindow);
    tray.on('double-click', showMainWindow);
    refreshTrayMenu();
  } catch (e) {
    tray = null; // no tray on this desktop — closing the window simply quits
    console.error('[tray] unavailable:', e && e.message);
  }
  // Started hidden but there is no tray to reopen it from: show the window.
  if (startHidden && !tray) showMainWindow();

  installUpdateNow = ({ hidden = false } = {}) => {
    try {
      logUpdater(`applying update: quitAndInstall(silent, relaunch)${hidden ? ' — relaunching to tray' : ''}`);
      if (hidden) { try { fs.writeFileSync(hiddenRelaunchFlag(), '1'); } catch (e) {} }
      isQuitting = true;
      autoUpdater.quitAndInstall(true, true);
      return true;
    } catch (e) {
      isQuitting = false;
      if (hidden) consumeHiddenRelaunch();
      console.error('[updater] quitAndInstall failed:', e && e.message);
      logUpdater('quitAndInstall failed: ' + (e && e.message));
      return false;
    }
  };
  ipcMain.handle('updater:install', async () => ({ ok: installUpdateNow() }));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Real quits (tray → Quit, Windows shutdown, the updater) must not be turned
// into "hide to tray" by the window's close handler.
app.on('before-quit', () => { isQuitting = true; });

// ===== Native notification bridge =====
// Electron cannot do web push (no PushManager API), so the desktop app polls a
// small event feed on the backend and shows native Windows toasts for shop
// events (new orders, admin broadcasts). Polling — not a WebSocket — because
// the Render server sleeps when idle; polling wakes it and survives sleep.
const NOTIF_FEED_URL = 'https://blitzmall-backend.onrender.com/api/notifications/feed';
const NOTIF_OVERLAP_MS = 60 * 1000; // re-read the last minute: an event saved a moment late is still caught
const NOTIF_IDS_KEPT = 300;         // ids remembered so the overlap never toasts anything twice
const NOTIF_PAGE = 100;             // the feed returns at most this many events per poll
let notifStateLoaded = false;
let notifSince = null;   // newest event time seen (server clock), saved in notif-feed.json
let notifIds = [];       // ids already toasted, oldest first (saved in notif-feed.json)
let shownNotifIds = new Set();
let notifPrimed = true;  // false on a fresh install: the first poll only marks what is there as seen
let notifOverlap = true; // re-read the last minute on each poll (see NOTIF_OVERLAP_MS)
let notifLastPageFull = false; // the last poll returned a full page: page straight on, no overlap
let notifLegacyCutoff = null;  // upgrade from the ids-less state file: events up to here were already toasted
let notifLoadCursor = null;    // fresh install: events after this time are new and get toasted
let notifCatchUp = true; // the first poll after start-up (or a long gap) collapses the backlog
let notifLastOkAt = 0;
let notifPolling = false;
// Electron drops a toast's click handler if the Notification object is
// garbage-collected, so the newest few are kept referenced.
const liveToasts = [];

const notifStatePath = () => path.join(app.getPath('userData'), 'notif-feed.json');
function loadNotifState() {
  let st = null;
  try { st = JSON.parse(fs.readFileSync(notifStatePath(), 'utf8')); } catch (e) { st = null; }
  const since = st && typeof st.since === 'string' && !isNaN(Date.parse(st.since)) ? st.since : null;
  notifIds = st && Array.isArray(st.ids) ? st.ids.filter(k => typeof k === 'string').slice(-NOTIF_IDS_KEPT) : [];
  shownNotifIds = new Set(notifIds);
  if (since) {
    notifSince = since;
    // An older build saved only the cursor, so what it toasted isn't in `ids`:
    // anything up to that cursor is remembered as seen, never toasted again.
    if (!Array.isArray(st.ids)) notifLegacyCutoff = Date.parse(since);
  } else {
    // Fresh install: start from now and toast nothing that came before.
    notifSince = new Date().toISOString();
    notifLoadCursor = Date.parse(notifSince);
    notifPrimed = false;
  }
}
function saveNotifState() {
  try { fs.writeFileSync(notifStatePath(), JSON.stringify({ since: notifSince, ids: notifIds })); } catch (e) {}
}
function rememberNotifId(key) {
  if (shownNotifIds.has(key)) return;
  shownNotifIds.add(key);
  notifIds.push(key);
  if (notifIds.length > NOTIF_IDS_KEPT) {
    for (const old of notifIds.splice(0, notifIds.length - NOTIF_IDS_KEPT)) shownNotifIds.delete(old);
  }
}

// A toast click opens HQ on the matching tab: the renderer (preload's
// blitzDesktop.onNotificationClick) switches to it like a phone push tap.
function openFromToast(tab) {
  showMainWindow();
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const send = () => {
    try { if (!win.isDestroyed()) win.webContents.send('notif:click', { tab: String(tab || 'orders') }); } catch (e) {}
  };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
  else send();
}

// Windows can have pop-ups switched off for every app, or just for BlitzMall
// (Settings > System > Notifications). Electron shows them anyway and never
// hears they were dropped, so read both switches from the registry.
const WIN_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion';

function readRegNumber(key, name) {
  return new Promise(resolve => {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    require('child_process').execFile(reg, ['query', key, '/v', name], { windowsHide: true, timeout: 5000 }, (err, out) => {
      const m = err ? null : /REG_DWORD\s+0x([0-9a-f]+)/i.exec(String(out));
      resolve(m ? parseInt(m[1], 16) : null); // null: never set, which means on
    });
  });
}

// 'on', 'off' (every app) or 'app-off' (only BlitzMall).
async function popupStatus() {
  if (process.platform !== 'win32') return 'on';
  if (await readRegNumber(`${WIN_SETTINGS_KEY}\\PushNotifications`, 'ToastEnabled') === 0) return 'off';
  // Same thing set by a company or "debloat" policy.
  for (const hive of ['HKCU', 'HKLM']) {
    const policy = `${hive}\\Software\\Policies\\Microsoft\\Windows\\CurrentVersion\\PushNotifications`;
    if (await readRegNumber(policy, 'NoToastApplicationNotification') === 1) return 'off';
  }
  // BlitzMall's own switch, or its "Show notification banners" tick box.
  const own = `${WIN_SETTINGS_KEY}\\Notifications\\Settings\\com.blitzmall.app`;
  if (await readRegNumber(own, 'Enabled') === 0 || await readRegNumber(own, 'ShowBanner') === 0) return 'app-off';
  return 'on';
}

function showNativeToast(title, body, { silent = false, tab = null } = {}) {
  try {
    const { Notification } = require('electron');
    if (Notification.isSupported()) {
      const n = new Notification({ title: String(title || 'BlitzMall'), body: String(body || ''), silent, icon: iconPath });
      // Clicking a toast opens the app (on the alert's tab when it has one).
      n.on('click', () => { if (tab) openFromToast(tab); else showMainWindow(); });
      n.show();
      liveToasts.push(n);
      if (liveToasts.length > 30) liveToasts.shift();
    }
    // Blink the taskbar button so an alert is not missed behind other windows.
    if (!silent && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isFocused()) {
      mainWindow.flashFrame(true);
    }
  } catch (e) { console.error('[notif] toast failed:', e && e.message); }
}

// "🛒 New Order ×3 · 🚨 Out of stock" — what a collapsed backlog contained.
function summarizeBacklog(items) {
  const counts = new Map();
  for (const it of items) {
    const t = String((it && it.title) || 'BlitzMall');
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const parts = [...counts.entries()].slice(0, 3).map(([t, n]) => (n > 1 ? `${t} ×${n}` : t));
  if (counts.size > 3) parts.push('more');
  return parts.join(' · ') || 'Open BlitzMall to see them.';
}

const pollNotifications = async () => {
  if (notifPolling) return; // a slow (waking) server must not stack polls
  notifPolling = true;
  try {
    if (!notifStateLoaded) { loadNotifState(); notifStateLoaded = true; }
    // Back after a long gap (PC asleep, offline)? Collapse the backlog like after a restart.
    if (notifLastOkAt && Date.now() - notifLastOkAt > 5 * 60 * 1000) notifCatchUp = true;
    // After a full page, read straight on from the cursor: re-reading the
    // overlap could return the same 100 already-seen events forever.
    const back = notifOverlap && !notifLastPageFull ? NOTIF_OVERLAP_MS : 0;
    const from = new Date(Date.parse(notifSince) - back).toISOString();
    const url = `${NOTIF_FEED_URL}?admin=1&since=${encodeURIComponent(from)}`;
    // A stalled request must not hold up every later poll (they are single-flight).
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25 * 1000);
    let r, items;
    try {
      r = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
      if (!r.ok) return;
      items = await r.json();
    } finally { clearTimeout(timer); }
    if (!Array.isArray(items)) return;
    notifLastOkAt = Date.now();
    notifLastPageFull = items.length >= NOTIF_PAGE;
    let newest = '';
    const fresh = [];
    for (const it of items) {
      if (!it) continue;
      const t = Date.parse(it.createdAt);
      const ts = Number.isFinite(t) ? new Date(t).toISOString() : null;
      if (ts && ts > newest) newest = ts;
      if (it.audience === 'customer') continue; // customer pushes belong on phones
      const key = String(it.id || `${it.title}|${it.body}|${it.createdAt}`);
      if (shownNotifIds.has(key)) continue;
      rememberNotifId(key);
      if (notifLegacyCutoff !== null && Number.isFinite(t) && t <= notifLegacyCutoff) continue; // the old build showed it
      fresh.push(it);
    }
    if (notifLegacyCutoff !== null && Date.parse(notifSince) - notifLegacyCutoff > NOTIF_OVERLAP_MS) notifLegacyCutoff = null;
    const prevSince = notifSince;
    if (!notifPrimed) {
      // Fresh install: what is already in the feed happened before this PC was
      // watching — remember it, toast nothing. Take the cursor from the
      // server's clock so a PC clock running fast or slow can't skip events.
      notifPrimed = true;
      const serverNow = Date.parse(r.headers.get('x-server-time') || '');
      const base = Number.isFinite(serverNow) ? new Date(serverNow).toISOString() : notifSince;
      notifSince = newest > base ? newest : base;
      // ...except what arrived after the app started watching (the first polls
      // may have failed while offline): those are real new alerts.
      for (const it of fresh) {
        const t = Date.parse(it.createdAt);
        if (notifLoadCursor !== null && Number.isFinite(t) && t > notifLoadCursor) showNativeToast(it.title, it.body, { tab: it.tab || 'orders' });
      }
      notifLoadCursor = null;
    } else {
      if (newest > notifSince) notifSince = newest;
      if (notifCatchUp && fresh.length > 3) {
        // Many alerts while the app was closed: one summary + the newest one,
        // not a wall of toasts.
        const latest = fresh[fresh.length - 1];
        const tabs = new Set(fresh.map(it => it.tab || 'orders'));
        showNativeToast(`${fresh.length} alerts while BlitzMall was closed`, summarizeBacklog(fresh),
          { tab: tabs.size === 1 ? [...tabs][0] : 'orders' });
        showNativeToast(latest.title, latest.body, { silent: true, tab: latest.tab || 'orders' });
      } else {
        for (const it of fresh) showNativeToast(it.title, it.body, { tab: it.tab || 'orders' });
      }
    }
    // A full page means more backlog is waiting — keep collapsing until caught up.
    notifCatchUp = items.length >= NOTIF_PAGE;
    if (notifSince !== prevSince || fresh.length) saveNotifState();
  } catch (e) { /* server asleep or offline — retry next tick */ } finally {
    notifPolling = false;
  }
};
setTimeout(pollNotifications, 15 * 1000);
setInterval(pollNotifications, 20 * 1000);
console.log('[notif] PC notification bridge active (polls every 20s)');

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
