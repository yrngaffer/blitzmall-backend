// Real OS-level push notifications (the kind other apps send), shared by the
// customer app and the admin/staff app.
//
// Android app: Capacitor push plugin → FCM token. Pushes that arrive while the
// app is open are still shown as a system banner on APK build 12+ (capacitor
// config sets PushNotifications.presentationOptions), and tapping one opens the
// app. Older APKs get no banner while open — the in-app feed poller covers them.
// Browser / PWA: Firebase JS SDK + the ONE service worker at '/' (/sw.js, which
// also carries the Firebase messaging code) → FCM web token.
//
// ONE phone = ONE token, used by BOTH the customer side and the staff side. The
// server keeps a customer registration and a staff registration for the same
// token side by side, so each side registers (and unregisters) only its own
// kind with sendRegistration / sendUnregister below.
//
// getPushToken() returns a real token, or null with a reason — never a fake
// token, so the server only stores tokens FCM can actually deliver to.
import { Capacitor, registerPlugin } from '@capacitor/core';

export const isNativeApp = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
export const pushPlatform = () => (isNativeApp() ? 'android' : (/electron/i.test(navigator.userAgent || '') ? 'pc' : 'web'));

// APK builds (android versionCode): 12+ shows banners while the app is open,
// 13+ ships the DeviceAlerts plugin (notification / battery / auto-start
// settings shortcuts).
export const MIN_BANNER_BUILD = 12;
export const DEVICE_ALERTS_BUILD = 13;
// Re-send a registration that already succeeded at most this often.
export const REREGISTER_AFTER_MS = 12 * 60 * 60 * 1000;

// Importance 4 = HIGH: heads-up banner + the phone's default notification
// sound (leave `sound` unset — the plugin treats it as a res/raw file name).
const CHANNEL = { id: 'blitzmall_alerts', name: 'BlitzMall Alerts', description: 'Orders, payments and offers', importance: 4, visibility: 1, vibration: true };

const TOKEN_KEY = 'blitz_push_token';
const regKey = (kind) => 'blitz_push_reg_' + (kind === 'staff' ? 'staff' : 'customer');
const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
const lsDel = (k) => { try { localStorage.removeItem(k); } catch (e) {} };

let webApp = null;
let webSwReg = null;
let webListenerAdded = false;
let initStarted = false;
const tapHandlers = new Set();
const receivedHandlers = new Set();
const tokenHandlers = new Set();
let pendingTap = null; // a tap that arrived before anyone subscribed (cold start)
let lastTapKey = '';
let lastTapAt = 0;

// Has the user already been asked (and said yes)? Lets callers refresh the
// token silently on launch without ever popping a permission prompt.
export async function pushPermission() {
  try {
    if (isNativeApp()) {
      const { PushNotifications } = await import('@capacitor/push-notifications');
      const p = await PushNotifications.checkPermissions();
      return p.receive === 'granted' ? 'granted' : p.receive === 'denied' ? 'denied' : 'prompt';
    }
    if (!('Notification' in window)) return 'unsupported';
    return Notification.permission === 'default' ? 'prompt' : Notification.permission;
  } catch (e) { return 'unsupported'; }
}

// ---- taps ----
const tapKey = (d) => (d.screen || '') + '|' + (d.tab || '');
function fireTap(data) {
  const d = (data && typeof data === 'object') ? data : {};
  // On the web one tap can reach us twice (the ?screen= link the SDK opened +
  // its 'notification-clicked' message a moment later) — handle it once.
  // (Native taps arrive exactly once, so two real taps on two "order" pushes
  // in a row must both work there.)
  const key = tapKey(d);
  const now = Date.now();
  if (!isNativeApp() && key !== '|' && key === lastTapKey && now - lastTapAt < 10000) return;
  lastTapKey = key; lastTapAt = now;
  if (!tapHandlers.size) { pendingTap = d; return; }
  pendingTap = null;
  tapHandlers.forEach(fn => { try { fn(d); } catch (e) {} });
}

// Called when the user taps a notification: receives the push's data object
// (e.g. { screen: 'orders' } or { tab: 'orders', audience: 'staff' }). A tap
// that opened the app before anyone listened (killed app) is replayed to the
// first subscriber. Returns an unsubscribe function.
export function onPushTap(fn) {
  tapHandlers.add(fn);
  if (pendingTap) {
    const d = pendingTap;
    pendingTap = null;
    Promise.resolve().then(() => {
      if (tapHandlers.has(fn)) { try { fn(d); } catch (e) {} }
      else if (tapHandlers.size) tapHandlers.forEach(h => { try { h(d); } catch (e) {} });
      else if (!pendingTap) pendingTap = d; // unsubscribed already (StrictMode remount) — keep it
    });
  }
  return () => { tapHandlers.delete(fn); };
}

// A push arrived while the app is open: fn({ title, body, data }).
export function onPushReceived(fn) {
  receivedHandlers.add(fn);
  return () => { receivedHandlers.delete(fn); };
}
const fireReceived = (msg) => receivedHandlers.forEach(fn => { try { fn(msg); } catch (e) {} });

// FCM can rotate the token at any time: fn(newToken, previousToken).
export function onPushTokenChange(fn) {
  tokenHandlers.add(fn);
  return () => { tokenHandlers.delete(fn); };
}

export const lastPushToken = () => lsGet(TOKEN_KEY) || null;

// Save the token; tell subscribers when it is a different one.
function rememberToken(token) {
  if (!token) return;
  const prev = lastPushToken();
  if (prev === token) return;
  lsSet(TOKEN_KEY, token);
  Promise.resolve().then(() => tokenHandlers.forEach(fn => { try { fn(token, prev); } catch (e) {} }));
}

// ---- startup (index.js) — never asks for permission ----
export function initPush() {
  if (initStarted) return;
  initStarted = true;
  if (isNativeApp()) initNative();
  else initWeb();
}

async function initNative() {
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    const listen = (name, cb) => { try { Promise.resolve(PushNotifications.addListener(name, cb)).catch(() => {}); } catch (e) {} };
    // Taps on a killed app are kept by the plugin until this listener exists.
    listen('pushNotificationActionPerformed', (a) => fireTap(a && a.notification && a.notification.data));
    // Persistent: also catches FCM rotating the token while the app runs.
    listen('registration', (r) => rememberToken(r && r.value));
    listen('pushNotificationReceived', (n) => fireReceived({ title: (n && n.title) || '', body: (n && n.body) || '', data: (n && n.data) || {} }));
  } catch (e) {}
}

function initWeb() {
  try {
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', onSwMessage);
  } catch (e) {}
  // A tap that had to open a new tab arrives as /?screen=… (or ?tab=…).
  try {
    const q = new URLSearchParams(window.location.search || '');
    const screen = q.get('screen');
    const tab = q.get('tab');
    const ok = (v) => !!v && /^[a-z_-]{1,24}$/i.test(v);
    if (ok(screen) || ok(tab)) {
      fireTap({ ...(ok(screen) ? { screen } : {}), ...(ok(tab) ? { tab } : {}) });
      q.delete('screen'); q.delete('tab');
      const rest = q.toString();
      // Drop the param so a reload doesn't replay the tap.
      window.history.replaceState(window.history.state, '', window.location.pathname + (rest ? '?' + rest : '') + window.location.hash);
    }
  } catch (e) {}
}

function onSwMessage(e) {
  const m = (e && e.data) || {};
  if (m.type === 'blitz-push-tap') { fireTap(m.data); return; }
  // The Firebase SDK's own notifications (tab was in the background).
  if (m.messageType === 'notification-clicked') { fireTap(m.data); return; }
  if (m.firebaseMessaging && m.firebaseMessaging.type === 'notification-clicked') {
    fireTap(m.firebaseMessaging.payload && m.firebaseMessaging.payload.data);
    return;
  }
  // A push while a page is visible goes to the page. Normally the SDK's
  // onMessage (webToken) handles it; this covers a page that hasn't loaded the
  // SDK yet this session.
  if (m.messageType === 'push-received' && !webListenerAdded) showForegroundWebPush(m);
}

// Web pages can't use `new Notification()` on mobile Chrome (illegal
// constructor) — draw through the service worker registration instead.
export function showWebNotification(title, body, data = {}) {
  const opts = { body: body || '', icon: '/logo192.png', badge: '/favicon.ico', data: data || {} };
  if (data && data.tag) opts.tag = data.tag;
  const viaCtor = () => { try { new Notification(title || 'BlitzMall', opts); } catch (e) {} };
  try {
    if (!('serviceWorker' in navigator)) { viaCtor(); return; }
    // getRegistration (not .ready, which never settles without a worker — e.g.
    // the PC app) so a page with no worker still falls back to the constructor.
    const reg = webSwReg ? Promise.resolve(webSwReg) : navigator.serviceWorker.getRegistration();
    reg.then(r => {
      if (!r) throw new Error('no service worker');
      return r.showNotification(title || 'BlitzMall', opts);
    }).catch(viaCtor);
  } catch (e) { viaCtor(); }
}

function showForegroundWebPush(payload) {
  const n = (payload && payload.notification) || {};
  const data = (payload && payload.data) || {};
  const title = n.title || data.title || 'BlitzMall';
  const body = n.body || data.body || '';
  showWebNotification(title, body, data);
  fireReceived({ title, body, data });
}

// ---- tokens ----
async function nativeToken({ prompt }) {
  initPush();
  const { PushNotifications } = await import('@capacitor/push-notifications');
  let prompted = false;
  let perm = await PushNotifications.checkPermissions();
  if (perm.receive !== 'granted') {
    if (!prompt || perm.receive === 'denied') return { token: null, reason: perm.receive === 'denied' ? 'denied' : 'not_asked', prompted };
    prompted = true;
    perm = await PushNotifications.requestPermissions();
    if (perm.receive !== 'granted') return { token: null, reason: 'denied', prompted };
  }
  // Create the channel BEFORE registering so the very first push already lands
  // in it (heads-up banner + sound), not in Android's silent default channel.
  try { await PushNotifications.createChannel(CHANNEL); } catch (e) {}
  const token = await new Promise(resolve => {
    const subs = [];
    let done = false;
    const finish = (t) => {
      if (done) return; done = true;
      subs.forEach(s => Promise.resolve(s).then(h => h && h.remove && h.remove()).catch(() => {}));
      resolve(t);
    };
    subs.push(PushNotifications.addListener('registration', (r) => finish(r && r.value)));
    subs.push(PushNotifications.addListener('registrationError', () => finish(null)));
    // Slow phones on a weak network can take a while to reach Google.
    setTimeout(() => finish(null), 45000);
    PushNotifications.register().catch(() => finish(null));
  });
  if (!token) return { token: null, reason: 'error', prompted };
  rememberToken(token);
  return { token, reason: 'ok', prompted };
}

async function webSwRegistration() {
  if (webSwReg) return webSwReg;
  // Same URL + scope as index.js, so this returns the existing worker (and
  // keeps the existing push subscription) instead of installing a second one.
  await navigator.serviceWorker.register('/sw.js');
  webSwReg = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise((_, reject) => setTimeout(() => reject(new Error('service worker not ready')), 20000))
  ]);
  return webSwReg;
}

async function webToken({ prompt }) {
  initPush();
  let prompted = false;
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return { token: null, reason: 'unsupported', prompted };
  // Service workers (and so web push) need an http(s) page — the PC app loads
  // from file:// and gets its alerts from its own feed poller instead.
  try { if (!/^https?:$/.test(window.location.protocol)) return { token: null, reason: 'unsupported', prompted }; } catch (e) {}
  if (Notification.permission === 'denied') return { token: null, reason: 'denied', prompted };
  if (Notification.permission !== 'granted') {
    if (!prompt) return { token: null, reason: 'not_asked', prompted };
    prompted = true;
    const p = await Notification.requestPermission();
    if (p !== 'granted') return { token: null, reason: 'denied', prompted };
  }
  const cfg = window.BLITZ_FIREBASE_CONFIG;
  if (!cfg || !cfg.apiKey || !cfg.vapidKey) return { token: null, reason: 'not_configured', prompted };
  const { initializeApp, getApps } = await import('firebase/app');
  const { getMessaging, getToken, onMessage, isSupported } = await import('firebase/messaging');
  if (isSupported && !(await isSupported())) return { token: null, reason: 'unsupported', prompted };
  if (!webApp) {
    webApp = getApps().find(a => a.name === 'blitzmallWeb') || initializeApp({ apiKey: cfg.apiKey, authDomain: cfg.authDomain, projectId: cfg.projectId, messagingSenderId: cfg.messagingSenderId, appId: cfg.appId }, 'blitzmallWeb');
  }
  const messaging = getMessaging(webApp);
  const reg = await webSwRegistration();
  const token = await getToken(messaging, { vapidKey: cfg.vapidKey, serviceWorkerRegistration: reg });
  if (!webListenerAdded) {
    webListenerAdded = true;
    // Tab is open and focused: FCM hands the message to the page instead of
    // the service worker, so show the system notification ourselves.
    onMessage(messaging, (payload) => showForegroundWebPush(payload));
  }
  if (!token) return { token: null, reason: 'error', prompted };
  rememberToken(token);
  return { token, reason: 'ok', prompted };
}

// prompt=false refreshes silently (only if permission was already granted).
// → { token, reason: 'ok'|'denied'|'not_asked'|'unsupported'|'not_configured'|'error', prompted }
// prompted is true only when a real permission dialog was requested.
export async function getPushToken({ prompt = true } = {}) {
  try {
    return isNativeApp() ? await nativeToken({ prompt }) : await webToken({ prompt });
  } catch (e) {
    console.warn('Push registration failed:', e);
    return { token: null, reason: 'error', prompted: false };
  }
}

// ---- server registration (one record per kind: 'customer' | 'staff') ----
export const registeredToken = (kind) => lsGet(regKey(kind)) || null;
export const registeredAt = (kind) => {
  const n = Number(lsGet(regKey(kind) + '_at'));
  return Number.isFinite(n) && n > 0 ? n : null;
};
export const registeredWho = (kind) => lsGet(regKey(kind) + '_who') || null;
const clearRegistration = (kind) => { lsDel(regKey(kind)); lsDel(regKey(kind) + '_at'); lsDel(regKey(kind) + '_who'); };

// True when this token is already registered for this kind (and, when `who`
// is given, for the same account) within the last 12 h — no need to re-POST.
export function registrationIsFresh(kind, token, { who, maxAgeMs = REREGISTER_AFTER_MS } = {}) {
  if (!token || registeredToken(kind) !== token) return false;
  if (who !== undefined && who !== null && registeredWho(kind) !== String(who)) return false;
  const at = registeredAt(kind);
  return !!at && Date.now() - at < maxAgeMs;
}

const RETRY_DELAYS = [15000, 60000, 5 * 60000];
const regState = { customer: { seq: 0, timer: null, inflight: null }, staff: { seq: 0, timer: null, inflight: null } };
const stateFor = (kind) => regState[kind === 'staff' ? 'staff' : 'customer'];
const safeJson = (v) => { try { return JSON.stringify(v || {}); } catch (e) { return ''; } };
// Worth retrying later: offline, timeouts, rate limits, server errors. Never a
// 4xx like an expired session — that won't fix itself.
const retryable = (status) => status === 0 || status === 408 || status === 429 || status >= 500;

async function postJson(fetcher, url, body) {
  try {
    const res = await (fetcher || fetch)(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    let data = {};
    try { data = (await res.json()) || {}; } catch (e) { data = {}; }
    return { ok: !!(res.ok && data && data.success), status: res.status || 0, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: (e && e.message) || 'Network error' } };
  }
}

async function postRegistration({ fetcher, apiUrl, kind, token, extra, who, seq }) {
  const prev = registeredToken(kind);
  const body = {
    token,
    platform: pushPlatform(),
    ...(prev && prev !== token ? { previousToken: prev } : {}),
    ...(kind === 'staff' ? { role: 'staff' } : {}),
    ...(extra || {})
  };
  const result = await postJson(fetcher, `${apiUrl}/notifications/register`, body);
  // Only the newest call for this kind may record "registered": a request
  // overtaken by an unregister (sign-out) must not mark the device as fresh.
  if (result.ok && (seq === undefined || seq === stateFor(kind).seq)) {
    lsSet(regKey(kind), token);
    lsSet(regKey(kind) + '_at', String(Date.now()));
    if (who !== undefined && who !== null) lsSet(regKey(kind) + '_who', String(who));
  }
  return result;
}

// Register this device's token on the server for one kind. fetcher(url, init)
// adds that side's auth header. Returns { ok, status, data }. On a failure that
// may clear up by itself, retries in the background after 15 s, 60 s and 5 min
// (one retry chain per kind; a newer call or an unregister cancels it).
// Optional `who` (customer phone / staff username) is remembered so callers can
// tell when the signed-in account changed (registrationIsFresh).
export function sendRegistration({ fetcher, apiUrl, kind = 'customer', token, extra = {}, who } = {}) {
  const k = kind === 'staff' ? 'staff' : 'customer';
  if (!token || !apiUrl) return Promise.resolve({ ok: false, status: 0, data: { error: !token ? 'no_token' : 'no_api' } });
  const st = stateFor(k);
  const key = token + '|' + safeJson(extra) + '|' + (who === undefined || who === null ? '' : String(who));
  // The same registration is already on its way — share it.
  if (st.inflight && st.inflight.key === key) return st.inflight.promise;
  st.seq += 1;
  const seq = st.seq;
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  const args = { fetcher, apiUrl, kind: k, token, extra, who, seq };
  // One at a time per kind, so two quick calls can't race on the server.
  const before = st.inflight ? st.inflight.promise.catch(() => {}) : Promise.resolve();
  const promise = before.then(() => postRegistration(args)).then(result => {
    if (st.inflight && st.inflight.promise === promise) st.inflight = null;
    if (!result.ok && seq === st.seq && retryable(result.status)) scheduleRetry(k, seq, args, 0);
    return result;
  });
  st.inflight = { key, promise };
  return promise;
}

function scheduleRetry(kind, seq, args, attempt) {
  const st = stateFor(kind);
  if (attempt >= RETRY_DELAYS.length || seq !== st.seq) return;
  st.timer = setTimeout(async () => {
    st.timer = null;
    if (seq !== st.seq) return;
    // Tracked like any registration, so a sign-out waits for it to land first.
    const p = postRegistration(args);
    st.inflight = { key: 'retry', promise: p };
    const result = await p;
    if (st.inflight && st.inflight.promise === p) st.inflight = null;
    if (!result.ok && seq === st.seq && retryable(result.status)) scheduleRetry(kind, seq, args, attempt + 1);
  }, RETRY_DELAYS[attempt]);
}

// Remove THIS device's registration for one kind (never the account's other
// devices, never the other kind). Skipped when there is no token (e.g. PC).
export function sendUnregister({ fetcher, apiUrl, kind = 'customer', token } = {}) {
  const k = kind === 'staff' ? 'staff' : 'customer';
  const st = stateFor(k);
  st.seq += 1; // cancels any pending retry
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  const pending = st.inflight ? st.inflight.promise.catch(() => {}) : Promise.resolve();
  st.inflight = null;
  clearRegistration(k);
  if (!token || !apiUrl) return Promise.resolve({ ok: true, status: 0, data: { success: true, removed: 0 }, skipped: true });
  // Let a registration already on its way land first, so this removes it; a
  // registration started after this one waits for it in turn (st.inflight).
  const p = pending.then(() => postJson(fetcher, `${apiUrl}/notifications/unregister`, { token, ...(k === 'staff' ? { role: 'staff' } : {}) }));
  st.inflight = { key: 'unregister', promise: p };
  p.then(() => { if (st.inflight && st.inflight.promise === p) st.inflight = null; }, () => {});
  return p;
}

// ---- APK build + phone settings ----
let buildPromise = null;
// The installed APK's versionCode (null on web / PC / unknown). Cached.
export function nativeBuild() {
  if (!isNativeApp()) return Promise.resolve(null);
  // APKs before versionCode 11 have no native App plugin, so their build
  // can't be read — report 0 ("old, unknown") so they still get the update banner.
  try { if (Capacitor.isPluginAvailable && !Capacitor.isPluginAvailable('App')) return Promise.resolve(0); } catch (e) {}
  if (!buildPromise) {
    buildPromise = import('@capacitor/app')
      .then(({ App }) => App.getInfo())
      .then(info => { const n = parseInt(info && info.build, 10); return Number.isFinite(n) ? n : null; })
      .catch(() => null);
  }
  return buildPromise;
}

let deviceAlertsPlugin = null;
function deviceAlerts() {
  try {
    if (!isNativeApp() || !Capacitor.isPluginAvailable || !Capacitor.isPluginAvailable('DeviceAlerts')) return null;
    if (!deviceAlertsPlugin) deviceAlertsPlugin = registerPlugin('DeviceAlerts');
    return deviceAlertsPlugin;
  } catch (e) { return null; }
}

// APK 13+: what the phone itself says about notifications and battery limits.
export async function deviceAlertsStatus() {
  const p = deviceAlerts();
  if (!p) return { available: false };
  try {
    const s = (await p.status()) || {};
    return {
      available: true,
      manufacturer: s.manufacturer || s.brand || '',
      // Muting just the "BlitzMall Alerts" channel silences every push too.
      notificationsEnabled: s.notificationsEnabled !== false && s.channelEnabled !== false,
      channelEnabled: s.channelEnabled === false ? false : (s.channelEnabled === true ? true : null),
      backgroundRestricted: s.backgroundRestricted === true,
      ignoringBatteryOptimizations: !!s.ignoringBatteryOptimizations
    };
  } catch (e) { return { available: false }; }
}

// which: 'notifications' | 'battery' | 'autostart'. True if the phone's
// settings screen was opened by the native plugin.
export async function openDeviceSettings(which) {
  const p = deviceAlerts();
  const method = { notifications: 'openNotificationSettings', battery: 'openBatterySettings', autostart: 'openAutostart' }[which];
  if (!p || !method) return false;
  try {
    const r = await p[method]();
    return !(r && r.opened === false);
  } catch (e) { return false; }
}

// Phone makers that stop apps in the background (and with them, alerts) after
// they're swiped away — and how to stop that. `hint` = a manufacturer name
// (e.g. from deviceAlertsStatus) when known; otherwise the user agent is used.
export function phoneBrandGuide(hint) {
  const s = String(hint || '') + ' ' + ((typeof navigator !== 'undefined' && navigator.userAgent) || '');
  if (/tecno|infinix|\bitel\b|transsion/i.test(s)) {
    return {
      brand: 'Tecno / Infinix / itel',
      steps: [
        'Open Phone Master → Auto-start → turn on BlitzMall.',
        'Settings → Apps → BlitzMall → Battery → choose "No restrictions".',
        'Open recent apps and lock BlitzMall (pull it down or tap the lock) so it isn\'t cleared.'
      ]
    };
  }
  if (/xiaomi|redmi|poco|\bmi \d|\bM20\d{2}[A-Z0-9]+\b|\b2[0-4][01]\d{4,5}[A-Z]{1,3}\b/i.test(s)) {
    return {
      brand: 'Xiaomi / Redmi / POCO',
      steps: [
        'Settings → Apps → Manage apps → BlitzMall → turn on Autostart.',
        'On the same screen tap Battery saver → choose "No restrictions".',
        'Open recent apps, long-press BlitzMall and tap the lock.'
      ]
    };
  }
  if (/samsung|\bSM-[A-Z]\d/i.test(s)) {
    return {
      brand: 'Samsung',
      steps: [
        'Settings → Apps → BlitzMall → Battery → choose "Unrestricted".',
        'Settings → Battery → Background usage limits → make sure BlitzMall is not in "Sleeping apps" or "Deep sleeping apps".'
      ]
    };
  }
  if (/oppo|realme|oneplus|vivo|iqoo|\bCPH\d{4}\b|\bRMX\d{4}\b|\bV2\d{3}[A-Z]?\b/i.test(s)) {
    return {
      brand: 'Oppo / realme / OnePlus / Vivo',
      steps: [
        'Settings → Apps → BlitzMall → turn on Auto launch (or Auto-start).',
        'Settings → Apps → BlitzMall → Battery → turn on "Allow background activity".',
        'Open recent apps and lock BlitzMall so it isn\'t cleared.'
      ]
    };
  }
  if (/huawei|honor|\b[A-Z]{3}-(?:L|LX|AL|TL|NX)\d/i.test(s)) {
    return {
      brand: 'Huawei / Honor',
      steps: [
        'Settings → Battery → App launch → BlitzMall → turn off "Manage automatically".',
        'Then turn on Auto-launch, Secondary launch and Run in background.'
      ]
    };
  }
  return {
    brand: 'Android',
    steps: [
      'Settings → Apps → BlitzMall → Battery → choose "Unrestricted" (or "No restrictions").',
      'Settings → Apps → BlitzMall → Notifications → make sure they are allowed.'
    ]
  };
}
