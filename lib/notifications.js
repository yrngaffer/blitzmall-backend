// Push notifications (FCM), the PC feed and staff stock alerts.
const { ObjectId } = require('mongodb');
const { col } = require('./db');
const expiry = require('./expiry');
const { daysLeft: expiryDaysLeft, expiryDayKey, expiryStage, stageLabel } = expiry;

// ===== PUSH NOTIFICATIONS (Firebase Cloud Messaging) =====
// Fully config-guarded: everything here no-ops gracefully until the owner adds
// FCM_SERVICE_ACCOUNT_JSON (a Firebase service-account key, pasted as JSON) to
// the server env. The Android app, PC app and website register their device
// tokens with /api/notifications/register; the server sends through the FCM
// HTTP v1 API via firebase-admin.
let fcmApp = null;
let fcmProjectId = null;
let fcmWarned = false;
// Accept the service-account key in the common pasted forms: raw multi-line
// JSON, single-line JSON, JSON wrapped in quotes, or base64-encoded JSON
// (Render/env managers can mangle multi-line values — base64 sidesteps that).
function parseServiceAccount(rawInput) {
  if (!rawInput) return null;
  let text = String(rawInput).trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  try { return JSON.parse(text); } catch (e) { /* fall through */ }
  if (/^[A-Za-z0-9+/=\s]+$/.test(text)) {
    try { return JSON.parse(Buffer.from(text.replace(/\s+/g, ''), 'base64').toString('utf8')); } catch (e) { /* fall through */ }
  }
  return null;
}
function getFcmApp() {
  if (fcmApp) return fcmApp;
  try {
    const parsed = parseServiceAccount(process.env.FCM_SERVICE_ACCOUNT_JSON);
    if (!parsed) return null; // no key configured yet — stay silent
    if (!parsed.client_email || !parsed.private_key) {
      if (!fcmWarned) { console.error('FCM init failed: FCM_SERVICE_ACCOUNT_JSON is set but not a valid Firebase service-account key (missing client_email/private_key)'); fcmWarned = true; }
      return null;
    }
    const { initializeApp, cert } = require('firebase-admin/app');
    fcmApp = initializeApp({ credential: cert(parsed) }, 'blitzmall');
    fcmProjectId = parsed.project_id || null;
    return fcmApp;
  } catch (e) {
    if (!fcmWarned) { console.error('FCM init failed:', e.message); fcmWarned = true; }
    return null;
  }
}
const fcmConfigured = () => !!getFcmApp();
const fcmProject = () => (getFcmApp(), fcmProjectId);

// Old app builds registered placeholder "MOCK_..." tokens when the real push
// plugin failed. FCM can never deliver to them, so they are never sent to and
// are cleaned out whenever we come across them.
const isRealToken = (t) => !!t && typeof t === 'string' && !/^MOCK_/.test(t) && t.length > 20;
// FCM error codes meaning "this token will never work again" — the app was
// uninstalled, the user signed out of the browser, or it was never valid.
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token'
]);
// "Sender ID mismatch": the token was issued for ANOTHER Firebase project, or
// our own server key is wrong. It only proves the TOKEN is dead when the same
// batch delivered to someone (so the key works); with no success at all the
// key itself is suspect and every token is kept.
const CREDENTIAL_MISMATCH = 'messaging/mismatched-credential';
const isDeadTokenError = (err, serverKeyUnproven) => {
  if (!err) return false;
  if (DEAD_TOKEN_CODES.has(err.code)) return true;
  if (err.code === 'messaging/invalid-argument') return /registration token/i.test(String(err.message || ''));
  if (err.code === CREDENTIAL_MISMATCH) return !serverKeyUnproven;
  return false;
};
const PUSH_LINK = (process.env.PUBLIC_APP_URL || 'https://blitzmall-backend.onrender.com').replace(/\/+$/, '');

// Last delivery outcome of THIS server instance (in memory), shown by
// GET /api/notifications/status so a silent FCM failure becomes visible.
const pushState = { lastSendOkAt: null, lastSendError: null };
const lastSendState = () => ({ lastSendOkAt: pushState.lastSendOkAt, lastSendError: pushState.lastSendError });

// The same Kenyan number as it may have been stored: as typed (digits only),
// 07..., 2547... and the bare 9-digit form.
function phoneKeys(phone) {
  const digits = String(phone === null || phone === undefined ? '' : phone).replace(/[^0-9]/g, '');
  if (!digits) return [];
  if (digits.length < 9) return [digits];
  const last9 = digits.slice(-9);
  return [...new Set([digits, '0' + last9, '254' + last9, last9])];
}

// One FCM message, shaped so it behaves like a normal app's notification on
// every platform: high priority + sound + the "BlitzMall Alerts" channel on
// Android (so it pops as a heads-up banner and wakes a dozing phone), and an
// icon + tap-to-open link for browsers/PWA. `data` values must be strings.
// opts.ttlSec drops a stale alert instead of delivering it hours late, and
// opts.tag makes a newer alert of the same kind replace the older one in the
// notification tray. title/body are copied into data so the web service
// worker and the in-app (foreground) handlers can draw the notification too.
function buildMessage(title, body, data = {}, opts = {}) {
  const t = String(title || 'BlitzMall');
  const b = String(body || '');
  const strData = {};
  for (const [k, v] of Object.entries(data || {})) if (v != null) strData[k] = String(v);
  // Short copies only: FCM rejects a message over 4 KB, and the full text
  // already travels in the notification block.
  strData.title = t.slice(0, 100);
  strData.body = b.slice(0, 300);
  const { ttlSec, tag } = opts || {};
  const ttl = Number.isFinite(Number(ttlSec)) && Number(ttlSec) > 0 ? Math.round(Number(ttlSec)) : null;
  const tagStr = tag ? String(tag) : null;
  return {
    notification: { title: t, body: b },
    data: strData,
    android: {
      priority: 'high',
      ...(ttl ? { ttl: ttl * 1000 } : {}),
      notification: {
        channelId: 'blitzmall_alerts', sound: 'default', defaultVibrateTimings: true, notificationPriority: 'PRIORITY_HIGH',
        // Monochrome status-bar icon (APK build 13+) tinted orange; older APKs
        // without the resource fall back to the manifest/app icon.
        color: '#ff7a1a', icon: 'ic_stat_blitzmall',
        ...(tagStr ? { tag: tagStr } : {})
      }
    },
    webpush: {
      headers: { Urgency: 'high', ...(ttl ? { TTL: String(ttl) } : {}) },
      notification: { icon: PUSH_LINK + '/logo192.png', badge: PUSH_LINK + '/favicon.ico', ...(tagStr ? { tag: tagStr } : {}) },
      fcmOptions: { link: PUSH_LINK + '/' + (strData.screen ? '?screen=' + encodeURIComponent(strData.screen) : '') }
    }
  };
}

// Send one notification to a list of device tokens.
// → { sent, failed, errors: { [fcm error code]: count } }
async function sendToTokens(tokens, title, body, data = {}, opts = {}) {
  const result = { sent: 0, failed: 0, errors: {} };
  const real = [...new Set((tokens || []).filter(isRealToken))];
  const junk = (tokens || []).filter(t => t && !isRealToken(t));
  if (junk.length) { try { await col.notification_tokens.deleteMany({ token: { $in: junk } }); } catch (e) {} }
  if (!real.length || !getFcmApp()) return result;
  const { getMessaging } = require('firebase-admin/messaging');
  const message = buildMessage(title, body, data, opts);
  // FCM accepts up to 500 messages per batch call.
  for (let i = 0; i < real.length; i += 500) {
    const batch = real.slice(i, i + 500);
    try {
      const res = await getMessaging(fcmApp).sendEach(batch.map(token => ({ ...message, token })));
      result.sent += res.successCount;
      if (res.successCount > 0) pushState.lastSendOkAt = new Date();
      const failures = res.responses
        .map((r, idx) => ({ error: r.success ? null : (r.error || { code: 'unknown' }), token: batch[idx] }))
        .filter(f => f.error);
      result.failed += failures.length;
      // Decide on this batch's successes, not on how uniform its failures are:
      // one unrelated failure must not turn a wrong server key into "every
      // device is dead" and wipe them all.
      const serverKeyUnproven = res.successCount === 0;
      const mismatched = failures.filter(f => f.error.code === CREDENTIAL_MISMATCH).length;
      if (serverKeyUnproven && mismatched) {
        console.error(`🚨 FCM rejected ${mismatched} of ${batch.length} device(s) with ${CREDENTIAL_MISMATCH} and delivered to none: FCM_SERVICE_ACCOUNT_JSON is probably from a different Firebase project than the app. Device tokens kept.`);
      }
      const dead = [];
      for (const f of failures) {
        const code = f.error.code || 'unknown';
        result.errors[code] = (result.errors[code] || 0) + 1;
        if (isDeadTokenError(f.error, serverKeyUnproven)) { dead.push(f.token); continue; }
        // Anything else is worth seeing in the logs (token tail only).
        console.error(`FCM send to …${String(f.token).slice(-6)} failed: ${code}${f.error.message ? ' — ' + f.error.message : ''}`);
        pushState.lastSendError = { code, at: new Date() };
      }
      // Dead token (uninstalled/revoked) — drop it so we never retry it.
      if (dead.length) {
        console.log(`FCM: removing ${dead.length} dead device token(s)`);
        await col.notification_tokens.deleteMany({ token: { $in: dead } });
      }
    } catch (e) {
      const code = (e && e.code) || 'messaging/send-failed';
      result.failed += batch.length;
      result.errors[code] = (result.errors[code] || 0) + batch.length;
      pushState.lastSendError = { code, at: new Date() };
      console.error('FCM send failed:', code, e && e.message);
    }
  }
  return result;
}

// ===== PC notification feed (Electron desktop toasts) =====
// Real web push is unavailable inside Electron (no PushManager), so the desktop
// app polls this small event feed and shows native Windows toasts. Events are
// written alongside every FCM push (and for new orders) so the PC bridge works
// even before FCM service-account credentials are configured. `tab` (staff) and
// `screen` (customer) tell a clicked toast where to open.
async function addFeedEvent({ audience, phone, title, body, tab, screen }) {
  try {
    if (!col.notifications_feed) return;
    const doc = {
      audience, // 'admin' | 'customer' | 'all'
      phone: phone ? String(phone).replace(/[^0-9]/g, '') : null,
      title: String(title || 'BlitzMall'),
      body: String(body || ''),
      createdAt: new Date()
    };
    if (tab) doc.tab = String(tab);
    if (screen) doc.screen = String(screen);
    await col.notifications_feed.insertOne(doc);
    // Keep the feed small — anything older than 3 days is irrelevant to a poller.
    try {
      await col.notifications_feed.deleteMany({ createdAt: { $lt: new Date(Date.now() - 3 * 24 * 3600 * 1000) } });
    } catch (e) {}
  } catch (e) { console.error('addFeedEvent failed:', e.message); }
}

// ===== WHO GETS A PUSH =====
// Device docs in notification_tokens: one per (token, kind). The single APK
// serves both the shop and the HQ, so the same phone token can have a
// CUSTOMER doc ({ token, phone, offers }) and a STAFF doc ({ token, role:
// 'staff', staffUser, staffRole }) at the same time.

// 07..., 2547... and 7... of one number are SEPARATE accounts here (each with
// its own PIN), so a push or feed event must never be matched across them.
// A number typed in another format (a cashier at the till, the M-Pesa payer
// number) is mapped to the one account it can only mean: the exact account if
// it exists, else the single account among its variants. Ambiguous or unknown
// → the digits as given (which no other account can match).
async function resolveCustomerPhone(phone) {
  const digits = String(phone === null || phone === undefined ? '' : phone).replace(/[^0-9]/g, '');
  if (!digits || !col.customers) return digits;
  try {
    if (await col.customers.findOne({ phone: digits }, { projection: { phone: 1 } })) return digits;
    const matches = await col.customers.find({ phone: { $in: phoneKeys(digits) } }, { projection: { phone: 1 } }).toArray();
    const distinct = [...new Set(matches.map(c => String(c.phone)))];
    return distinct.length === 1 ? distinct[0] : digits;
  } catch (e) { return digits; }
}

// Customer devices (legacy docs have no role field) — of one account (its
// exact stored phone), or of everyone; `marketing` leaves out devices that
// switched "Deals & offers" off.
async function customerTokenDocs({ phone, marketing = false } = {}) {
  const q = { role: { $ne: 'staff' } };
  if (phone !== undefined) q.phone = String(phone);
  const docs = await col.notification_tokens.find(q).toArray();
  return marketing ? docs.filter(d => d.offers !== false) : docs;
}

// Staff devices, filtered by the CURRENT account (col.users), never by the
// role saved at registration: a demoted, re-permissioned or deleted user stops
// getting the alerts straight away. Owners and managers get everything; other
// staff get alerts needing `perm` only when they hold that permission.
async function staffTokenDocs({ perm, ownersOnly = false, username } = {}) {
  const docs = await col.notification_tokens.find({ role: 'staff' }).toArray();
  const key = (s) => String(s || '').toLowerCase().trim();
  const wanted = username ? key(username) : null;
  const mine = wanted ? docs.filter(d => key(d.staffUser) === wanted) : docs;
  if (!mine.length || !col.users) return [];
  const users = await col.users.find({}, { projection: { username: 1, role: 1, permissions: 1 } }).toArray();
  const byName = new Map(users.map(u => [key(u.username), u]));
  return mine.filter(d => {
    const u = byName.get(key(d.staffUser));
    if (!u) return false; // account deleted — its phones stop getting shop alerts
    if (ownersOnly) return u.role === 'owner';
    if (wanted) return true;
    if (u.role === 'owner' || u.role === 'manager') return true;
    if (perm) return Array.isArray(u.permissions) && u.permissions.includes(perm);
    return true;
  });
}

// Pick the devices, then push. → { sent, failed, devices, errors }
async function deliver(label, pickDocs, title, body, data, opts) {
  try {
    const docs = await pickDocs();
    const tokens = [...new Set(docs.map(d => d.token).filter(Boolean))];
    const devices = tokens.filter(isRealToken).length;
    if (!tokens.length) return { sent: 0, failed: 0, devices: 0, errors: {} };
    if (!fcmConfigured()) return { sent: 0, failed: 0, devices, errors: {}, skipped: 1 };
    return { ...(await sendToTokens(tokens, title, body, data, opts)), devices };
  } catch (e) {
    console.error(`${label} failed:`, e.message);
    return { sent: 0, failed: 0, devices: 0, errors: {} };
  }
}

async function sendPushToPhone(phone, title, body, data = {}, opts = {}) {
  // The PC feed / in-app inbox gets the event regardless of FCM setup
  // (addFeedEvent catches its own errors).
  const account = phone ? await resolveCustomerPhone(phone) : '';
  if (!account) return { sent: 0, failed: 0, devices: 0, skipped: 1 };
  await addFeedEvent({ audience: 'customer', phone: account, title, body, screen: data && data.screen });
  return deliver('sendPushToPhone', () => customerTokenDocs({ phone: account }), title, body, data, opts);
}

// MARKETING broadcast (deals, coupons, owner announcements): customer devices
// only, minus those that turned "Deals & offers" off. Staff alerts never go
// through here.
async function sendPushToAll(title, body, data = {}, opts = {}) {
  await addFeedEvent({ audience: 'all', title, body, screen: data && data.screen });
  return deliver('sendPushToAll', () => customerTokenDocs({ marketing: true }), title, body, data, opts);
}

// Real OS-level push to STAFF devices (owner / manager / cashier / rider)
// signed into the HQ on this phone. opts.perm limits it to staff holding that
// permission (owners and managers always get it). The PC feed toast is written
// too (PII-free, audience admin) unless opts.feed === false, so the shop PC
// alerts even before FCM is configured. Anyone can read that feed, so an alert
// carrying a name, number or M-Pesa code must pass opts.feedBody: the wording
// the feed gets instead of `body`.
async function sendPushToStaff(title, body, data = {}, opts = {}) {
  const { perm, feed = true, feedBody, ttlSec, tag } = opts || {};
  const payload = { ...(data || {}), audience: 'staff' };
  if (feed !== false) await addFeedEvent({ audience: 'admin', title, body: feedBody === undefined ? body : feedBody, tab: payload.tab });
  return deliver('sendPushToStaff', () => staffTokenDocs({ perm }), title, body, payload, { ttlSec, tag });
}

// Push to the OWNER's devices only (closing report, security events, till
// discrepancies — things cashiers don't need). No feed event: the PC feed is
// read without a login.
async function sendPushToOwners(title, body, data = {}, opts = {}) {
  const payload = { ...(data || {}), audience: 'staff' };
  return deliver('sendPushToOwners', () => staffTokenDocs({ ownersOnly: true }), title, body, payload, opts);
}

// Push to ONE staff member's devices only (the "Send test" button, the welcome
// stock digest, a rider's delivery). Deliberately writes NO feed event, so a
// single-device message doesn't toast on every shop PC.
async function sendPushToStaffUser(staffUsername, title, body, data = {}, opts = {}) {
  if (!staffUsername) return { sent: 0, failed: 0, devices: 0, skipped: 1 };
  const payload = { ...(data || {}), audience: 'staff' };
  return deliver('sendPushToStaffUser', () => staffTokenDocs({ username: staffUsername }), title, body, payload, opts);
}

// Is `now` inside the shop's day (HH:MM, process TZ = Nairobi)? Time-based
// reminders stay quiet at night; an overnight window (from > to) also works.
function inShopHours(now = new Date(), from = '07:00', to = '21:00') {
  const d = now instanceof Date ? now : new Date(now);
  if (isNaN(d.getTime())) return false;
  const mins = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
  const cur = d.getHours() * 60 + d.getMinutes();
  const a = mins(from), b = mins(to);
  return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
}

// ===== STAFF STOCK / EXPIRY ALERTS =====
// The shop owner asked for push notifications when something goes out of
// stock, runs low, or is about to expire. One push per alert TYPE per sweep
// (listing the products involved) keeps it readable. Markers on each product
// are claimed ATOMICALLY (only the sweep whose update matched pushes), so two
// overlapping sweeps or two server instances never double-push:
//   alertedOutAt / alertedLowAt — once per state change; cleared when the
//     state ends (restock), so it alerts again next time it crosses;
//   expiryAlert { stage, rank, forDate } — escalates 7 days → 3 days →
//     tomorrow → today → expired, each stage once per expiry date (lib/expiry.js),
//     only for items actually on the shelf and only during shop hours.
// Note: LOW_STOCK_THRESHOLD (5) is deliberately more proactive than the <2
// threshold the in-dashboard alerts list uses — a push should warn staff well
// before the item actually runs out.
const LOW_STOCK_THRESHOLD = 5; // alert staff when stock falls below this
// A product with its own re-order level (HQ → Inventory) is "low" at or below
// that level; every other product uses the shop-wide threshold above.
const hasReorderLevel = (p) => !!p && typeof p.reorderLevel === 'number' && p.reorderLevel >= 0;
const isLowStock = (p, stock) => stock !== null && stock > 0 &&
  (hasReorderLevel(p) ? stock <= p.reorderLevel : stock < LOW_STOCK_THRESHOLD);
const EXPIRY_ALERT_DAYS = 7;   // alert staff when a product expires within this window
const ALERT_SWEEP_MS = 30 * 60 * 1000; // background re-check every 30 min
const STOCK_ALERT_TTL_SEC = 12 * 3600; // a stock alert older than this is stale — drop it
// In-process throttle: hook-triggered sweeps (orders/sales/product edits) run
// at most once every 30s. Keeps a burst of sales at the till from costing a
// full catalogue scan each. A call that lands inside the window (or while a
// sweep is still scanning) schedules ONE trailing run, so the last stock
// change of a burst is always checked.
const ALERT_SWEEP_MIN_INTERVAL_MS = 30 * 1000;
let lastAlertSweepAt = 0;
let alertSweepBusy = false; // one sweep at a time — stops a slow scan overlapping a new one
let alertSweepTimer = null;
const scheduleAlertSweep = () => {
  const nowMs = Date.now();
  const wait = lastAlertSweepAt + ALERT_SWEEP_MIN_INTERVAL_MS - nowMs;
  if (alertSweepBusy || wait > 0) {
    if (!alertSweepTimer) {
      alertSweepTimer = setTimeout(() => { alertSweepTimer = null; scheduleAlertSweep(); }, Math.max(wait, 1000));
      if (alertSweepTimer.unref) alertSweepTimer.unref();
    }
    return;
  }
  lastAlertSweepAt = nowMs;
  alertSweepBusy = true;
  notifyStaffAlerts().catch(() => {}).finally(() => { alertSweepBusy = false; });
};

const summarizeAlertProducts = (products) => {
  const names = products.slice(0, 5).map(p => String(p.name || 'Product').trim()).filter(Boolean);
  const extra = products.length - names.length;
  return extra > 0 ? `${names.join(', ')} (+${extra} more)` : names.join(', ');
};

// Stock as a number — loose items (sugar by the kg) are fractional, so 0.75 is
// in stock. null when the product doesn't track stock.
const numericStock = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
};

// Claim / release a once-per-state marker atomically. True when THIS call
// claimed it (so only one sweep ever pushes for the same state change).
async function claimMarker(_id, field, at) {
  const r = await col.products.updateOne({ _id, [field]: null }, { $set: { [field]: at } });
  return !!r && r.modifiedCount === 1;
}
const releaseMarker = (_id, field) => col.products.updateOne({ _id, [field]: { $ne: null } }, { $set: { [field]: null } });

// A push that reached nobody because FCM itself hiccuped (not a wrong key, not
// dead tokens, not "FCM switched off") hands its claimed markers back so the
// next sweep tries again — at most MAX_ALERT_RETRIES times per product, and
// without re-writing the PC feed (the shop PC already toasted it).
const MAX_ALERT_RETRIES = 3;
const alertRetries = new Map(); // `${type}:${productId}` → failed sends so far
const TRANSIENT_FCM = /internal-error|server-unavailable|unavailable|send-failed|network|timeout|quota-exceeded/;
const transientFailure = (r) => !!r && !r.skipped && r.sent === 0 && r.failed > 0 &&
  Object.keys(r.errors || {}).every(code => TRANSIENT_FCM.test(code));

// Scan the catalogue and alert staff (real OS push + PC feed) about products
// that are out of stock, running low, expired or expiring soon. Run by the
// scheduler every 30 min and after every stock change (orders, sales, product
// edits). Returns the product names alerted per type (tests, logs).
async function notifyStaffAlerts(now = new Date()) {
  const result = { out: [], low: [], expired: [], expiring: [] };
  try {
    if (!col.products) return result;
    const at = now instanceof Date ? now : new Date(now);
    const shopOpen = inShopHours(at);
    const products = await col.products.find({}, {
      projection: { name: 1, stock: 1, reorderLevel: 1, expiryDate: 1, alertedOutAt: 1, alertedLowAt: 1, expiryAlert: 1 }
    }).toArray();
    const out = [], low = [], expired = [], expiring = [];

    for (const p of products) {
      const id = p._id;
      const stock = numericStock(p.stock);
      const isOut = stock !== null && stock <= 0;
      const isLow = isLowStock(p, stock);

      if (isOut && !p.alertedOutAt) { if (await claimMarker(id, 'alertedOutAt', at)) out.push(p); }
      else if (!isOut && p.alertedOutAt) { await releaseMarker(id, 'alertedOutAt'); alertRetries.delete('out:' + id); }

      if (isLow && !p.alertedLowAt) { if (await claimMarker(id, 'alertedLowAt', at)) low.push(p); }
      else if (!isLow && p.alertedLowAt) { await releaseMarker(id, 'alertedLowAt'); alertRetries.delete('low:' + id); }

      // Expiry: only items on the shelf matter. Sold out / no date / far off →
      // clear the stage so a restock or a new batch alerts again.
      const left = stock !== null && stock > 0 ? expiryDaysLeft(p.expiryDate, at) : null;
      const st = expiryStage(left);
      if (!st) {
        if (p.expiryAlert) await col.products.updateOne({ _id: id, expiryAlert: { $ne: null } }, { $set: { expiryAlert: null } });
        continue;
      }
      if (!shopOpen) continue; // no 3 a.m. expiry pushes — the next daytime sweep sends it
      const forDate = expiryDayKey(p.expiryDate);
      const cur = p.expiryAlert;
      if (cur && cur.forDate === forDate && (Number(cur.rank) || 0) >= st.rank) continue; // already told staff
      const r = await col.products.updateOne(
        { _id: id, $or: [{ 'expiryAlert.forDate': { $ne: forDate } }, { 'expiryAlert.rank': { $lt: st.rank } }] },
        { $set: { expiryAlert: { stage: st.stage, rank: st.rank, forDate, at } } }
      );
      if (!r || r.modifiedCount !== 1) continue;
      (st.stage === 'expired' ? expired : expiring).push({ _id: id, name: p.name, left, prev: cur || null });
    }

    // No notification tag here: each push names only the products that just
    // changed state, so a later alert must not replace an earlier one in the
    // phone's tray (the morning digest is the full snapshot).
    const data = { tab: 'inventory' };
    const sends = [];
    const send = (type, items, title, body, release) => {
      const retry = items.some(x => alertRetries.has(type + ':' + x._id));
      sends.push(sendPushToStaff(title, body, data, { perm: 'inventory', ttlSec: STOCK_ALERT_TTL_SEC, ...(retry ? { feed: false } : {}) })
        .then(async (r) => {
          if (!transientFailure(r)) { items.forEach(x => alertRetries.delete(type + ':' + x._id)); return; }
          for (const x of items) {
            const k = type + ':' + x._id;
            const n = (alertRetries.get(k) || 0) + 1;
            if (n > MAX_ALERT_RETRIES) { alertRetries.delete(k); continue; }
            alertRetries.set(k, n);
            try { await release(x); } catch (e) {}
          }
        }));
    };
    const unsetExpiry = (x) => col.products.updateOne({ _id: x._id }, { $set: { expiryAlert: x.prev } });
    if (out.length) send('out', out, '🚨 Out of stock', `${summarizeAlertProducts(out)} ${out.length === 1 ? 'is' : 'are'} out of stock`, (x) => releaseMarker(x._id, 'alertedOutAt'));
    if (low.length) send('low', low, '⚠️ Low stock', `${summarizeAlertProducts(low)} ${low.length === 1 ? 'is' : 'are'} running low — time to re-order`, (x) => releaseMarker(x._id, 'alertedLowAt'));
    if (expired.length) {
      expired.sort((a, b) => b.left - a.left); // most recently expired first
      send('expired', expired, '❌ Expired — remove from shelf', `${summarizeAlertProducts(expired)} ${expired.length === 1 ? 'is' : 'are'} past the expiry date`, unsetExpiry);
    }
    if (expiring.length) {
      expiring.sort((a, b) => a.left - b.left); // soonest first
      const labelled = expiring.map(x => ({ name: `${String(x.name || 'Product').trim()} (${stageLabel(x.left)})` }));
      send('expiring', expiring, '⏰ Expiring soon', summarizeAlertProducts(labelled), unsetExpiry);
    }
    await Promise.all(sends);

    result.out = out.map(p => p.name);
    result.low = low.map(p => p.name);
    result.expired = expired.map(x => x.name);
    result.expiring = expiring.map(x => x.name);
  } catch (e) { console.error('notifyStaffAlerts failed:', e.message); }
  return result;
}

// The stock summary sent every morning (and once to a staff phone that has
// just been set up, so items that were ALREADY expired or out of stock reach
// it straight away). → { title, body, items, expired, soon, outCount, lowCount } | null
async function buildStockDigest(now = new Date(), { title = '🌅 Morning stock check' } = {}) {
  if (!col.products) return null;
  const at = now instanceof Date ? now : new Date(now);
  const products = await col.products.find({}, { projection: { name: 1, stock: 1, reorderLevel: 1, expiryDate: 1 } }).toArray();
  const expired = [], soon = [];
  let outCount = 0, lowCount = 0;
  for (const p of products) {
    const stock = numericStock(p.stock);
    if (stock === null) continue;
    if (stock <= 0) { outCount++; continue; }
    if (isLowStock(p, stock)) lowCount++;
    const left = expiryDaysLeft(p.expiryDate, at);
    if (left === null) continue;
    if (left < 0) expired.push({ name: p.name, left });
    else if (left <= 1) soon.push({ name: p.name, left });
  }
  expired.sort((a, b) => b.left - a.left);
  soon.sort((a, b) => a.left - b.left);
  const names = (list, max = 3) => {
    const shown = list.slice(0, max).map(x => String(x.name || 'Product').trim());
    return list.length > max ? `${shown.join(', ')} (+${list.length - max})` : shown.join(', ');
  };
  const parts = [];
  if (expired.length) parts.push(`❌ Expired on shelf: ${names(expired)}`);
  if (soon.length) parts.push(`⏰ Expires today/tomorrow: ${names(soon)}`);
  if (outCount) parts.push(`🚨 ${outCount} out of stock`);
  if (lowCount) parts.push(`⚠️ ${lowCount} low`);
  if (!parts.length) return null;
  return {
    title, body: parts.join(' · '),
    items: expired.length + soon.length + outCount + lowCount,
    expired: expired.map(x => x.name), soon: soon.map(x => x.name), outCount, lowCount
  };
}

// 07:30 stock check for staff with the inventory permission (run by the
// scheduler). Nothing to report → no push.
async function sendMorningDigest(now = new Date()) {
  try {
    const digest = await buildStockDigest(now);
    if (!digest) return { sent: 0, items: 0 };
    const r = await sendPushToStaff(digest.title, digest.body, { tab: 'inventory' }, { perm: 'inventory', ttlSec: STOCK_ALERT_TTL_SEC, tag: 'morning-digest' });
    return { sent: (r && r.sent) || 0, items: digest.items };
  } catch (e) {
    console.error('sendMorningDigest failed:', e.message);
    return { sent: 0, items: 0 };
  }
}

// A staff member's FIRST phone just registered: send that user (only) the
// current stock digest, at most once per user per 12 h. Only for staff who
// look after stock (owner, manager or the inventory permission). → true if sent.
const WELCOME_DIGEST_MS = 12 * 3600 * 1000;
async function sendWelcomeDigest(username, now = new Date()) {
  try {
    if (!username || !col.users || !col.shop_settings) return false;
    const uname = String(username).toLowerCase().trim();
    const users = await col.users.find({}, { projection: { username: 1, role: 1, permissions: 1 } }).toArray();
    const user = users.find(u => String(u.username || '').toLowerCase().trim() === uname);
    if (!user) return false;
    const looksAfterStock = user.role === 'owner' || user.role === 'manager' || (Array.isArray(user.permissions) && user.permissions.includes('inventory'));
    if (!looksAfterStock) return false;
    const at = now instanceof Date ? now : new Date(now);
    const digest = await buildStockDigest(at, { title: '📋 Stock check' });
    if (!digest) return false;
    let claimed = null;
    try {
      const r = await col.shop_settings.findOneAndUpdate(
        { _id: 'welcomeDigest:' + uname, $or: [{ at: { $lt: new Date(at.getTime() - WELCOME_DIGEST_MS) } }, { at: { $exists: false } }] },
        { $set: { at } },
        { upsert: true, returnDocument: 'after' }
      );
      claimed = r && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r;
    } catch (e) {
      if (e && e.code === 11000) return false; // sent within the last 12 h
      throw e;
    }
    if (!claimed) return false;
    await sendPushToStaffUser(user.username, digest.title, digest.body, { tab: 'inventory' }, { ttlSec: STOCK_ALERT_TTL_SEC, tag: 'morning-digest' });
    return true;
  } catch (e) {
    console.error('sendWelcomeDigest failed:', e.message);
    return false;
  }
}

// One-time notification when an M-Pesa payment is confirmed, depending on what
// was paid for. Atomically claimed per checkout id so the callback, the
// status-query and the mock path can all call it without ever double-pushing.
//   wallet_topup → nothing here (creditWalletTopUp already told the customer);
//   till         → the customer only (the cashier is standing at the till);
//   order        → staff with the orders permission + the customer — or, when
//                  the order was already cancelled, a "refund on the way" note.
async function notifyPaymentConfirmed(reqDoc) {
  try {
    if (!reqDoc || !col.db) return;
    const claimed = await col.db.collection('mpesa_requests').findOneAndUpdate(
      { checkoutRequestId: reqDoc.checkoutRequestId, notifSent: { $ne: true } },
      { $set: { notifSent: true, notifSentAt: new Date() } }
    );
    const doc = claimed && claimed.value !== undefined ? claimed.value : claimed;
    if (!doc) return; // someone else already notified this payment
    const amount = Math.round((doc.amount || 0) * 100) / 100;
    const purpose = doc.purpose || (doc.saleDraft ? 'till' : doc.orderId ? 'order' : doc.walletPhone ? 'wallet_topup' : 'order');
    if (purpose === 'wallet_topup') return;

    let order = null;
    if (doc.orderId && ObjectId.isValid(String(doc.orderId))) {
      order = await col.orders.findOne({ _id: new ObjectId(String(doc.orderId)) });
    }
    const isOrder = purpose !== 'till' && (purpose === 'order' || !!doc.orderId);
    if (isOrder) {
      // Staff alert — PII-free, so the unauthenticated PC feed stays safe.
      const title = doc.orderId ? `💵 Order #${String(doc.orderId).slice(-6)} paid — KES ${amount}` : `💵 Payment received — KES ${amount}`;
      sendPushToStaff(title, 'M-Pesa payment confirmed.', { tab: 'orders' }, { perm: 'orders' });
    }

    // Customer alert — keyed off the order's customerId (the same format their
    // device token was registered under), then the POS sale draft, then the
    // M-Pesa number converted back to the local 07... format.
    let customerPhone = order ? order.customerId : null;
    if (!customerPhone && doc.saleDraft && doc.saleDraft.customerPhone) {
      customerPhone = String(doc.saleDraft.customerPhone).replace(/[^0-9]/g, '');
    }
    if (!customerPhone && doc.phone) {
      const p = String(doc.phone);
      customerPhone = p.startsWith('254') ? '0' + p.slice(3) : p;
    }
    if (!customerPhone) return;
    if (isOrder && order && order.status === 'cancelled') {
      sendPushToPhone(customerPhone, '↩️ Refund on the way', `Your order was cancelled, so BlitzMall will refund KES ${amount}.`, { screen: 'orders' });
    } else {
      sendPushToPhone(customerPhone, '✅ Payment received', `Your M-Pesa payment of KES ${amount} was received. Thank you!`, isOrder ? { screen: 'orders' } : {});
    }
  } catch (e) { console.error('notifyPaymentConfirmed failed:', e.message); }
}

module.exports = {
  fcmApp, fcmProjectId, fcmWarned, parseServiceAccount, getFcmApp, fcmConfigured, fcmProject,
  isRealToken, DEAD_TOKEN_CODES, isDeadTokenError, buildMessage, sendToTokens, lastSendState, phoneKeys,
  addFeedEvent, resolveCustomerPhone, customerTokenDocs, staffTokenDocs,
  sendPushToPhone, sendPushToAll, sendPushToStaff, sendPushToStaffUser, sendPushToOwners, inShopHours,
  LOW_STOCK_THRESHOLD, EXPIRY_ALERT_DAYS, ALERT_SWEEP_MS, ALERT_SWEEP_MIN_INTERVAL_MS, lastAlertSweepAt, alertSweepBusy,
  scheduleAlertSweep, summarizeAlertProducts, notifyStaffAlerts, buildStockDigest, sendMorningDigest, sendWelcomeDigest,
  notifyPaymentConfirmed,
  // Expiry helpers (lib/expiry.js), re-exported for convenience.
  expiryDayKey: expiry.expiryDayKey, todayKey: expiry.todayKey, daysLeft: expiry.daysLeft,
  expiryStage: expiry.expiryStage, stageLabel: expiry.stageLabel
};
