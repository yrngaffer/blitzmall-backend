// Device push registration, the notification feed and owner broadcasts.
const { bearerToken, verifyJwt, CUSTOMER_AUTH_ERROR, auditLog, authenticate, authorize, customerFromRequest, staffFromRequest } = require('../lib/auth');
const { col } = require('../lib/db');
const { feedLimiter, notifRegisterLimiter } = require('../lib/limiters');
const { fcmConfigured, fcmProject, lastSendState, sendPushToAll, sendPushToPhone, sendPushToStaffUser, sendWelcomeDigest } = require('../lib/notifications');
const { samePhone } = require('../lib/util');

// FCM tokens are ~160 characters; anything huge is junk (or abuse).
const MAX_TOKEN_LENGTH = 4096;
const cleanToken = (t) => (t === null || t === undefined || t === '' ? '' : String(t).trim());
const cleanPlatform = (p) => String(p || 'android').replace(/[^a-z0-9_-]/gi, '').slice(0, 20) || 'android';

module.exports = function register(app) {
  // Polled by the Electron PC app (admin=1) — returns events newer than `since`.
  // The admin feed is deliberately PII-free (the desktop shell polls it without
  // a session). A customer's own feed (order totals, prizes, vouchers) needs
  // their signed-in session. The response stays a plain JSON array (shipped
  // PC builds and old app bundles check Array.isArray); the server's clock is
  // in the X-Server-Time header so a poller with a wrong PC clock can still
  // pick a correct `since`.
  app.get('/api/notifications/feed', feedLimiter, async (req, res) => {
    try {
      let since = null;
      if (req.query.since) { const d = new Date(String(req.query.since)); if (!isNaN(d.getTime())) since = d; }
      const wantAdmin = req.query.admin === '1';
      let phone = null;
      if (!wantAdmin) {
        phone = await customerFromRequest(req);
        if (!phone) return res.status(401).json(CUSTOMER_AUTH_ERROR);
        if (req.query.phone && !samePhone(req.query.phone, phone)) return res.status(403).json({ error: 'Not your account' });
      }
      const q = { createdAt: { $gt: since || new Date(Date.now() - 7 * 24 * 3600 * 1000) } };
      if (wantAdmin) q.audience = { $in: ['admin', 'all'] };
      // Exactly this account's phone: 07… and 2547… of one number are separate
      // accounts, and one must never read the other's order/wallet events.
      else q.$or = [{ phone }, { audience: 'all' }];
      const items = await col.notifications_feed.find(q).sort({ createdAt: 1 }).limit(100).toArray();
      res.set('X-Server-Time', new Date().toISOString());
      res.append('Access-Control-Expose-Headers', 'X-Server-Time');
      res.json(items.map(d => ({
        id: String(d._id), title: d.title, body: d.body,
        audience: d.audience, phone: d.phone || null, createdAt: d.createdAt,
        tab: d.tab || null, screen: d.screen || null
      })));
    } catch (e) {
      console.error('notifications/feed error:', e);
      res.status(500).json({ error: 'Failed to load feed' });
    }
  });

  // Identity for the device-token routes: staff register with their staff
  // session (those tokens receive order/payment/stock pushes), customers with
  // their customer session. The username/phone in the body is no longer trusted
  // — anyone who knew the owner's username could otherwise subscribe their own
  // phone to staff alerts, or switch the owner's alerts off.
  async function pushIdentity(req) {
    if (req.body && req.body.role === 'staff') {
      const staff = await staffFromRequest(req);
      return staff ? { kind: 'staff', staff } : null;
    }
    const phone = await customerFromRequest(req);
    return phone ? { kind: 'customer', phone } : null;
  }
  const authError = (req) => (req.body && req.body.role === 'staff' ? { error: 'Staff sign-in required' } : CUSTOMER_AUTH_ERROR);

  // Token docs: ONE per (token, kind). The same phone runs the shop app and the
  // HQ, so its token may have a customer doc AND a staff doc — registering one
  // kind never removes the other (it used to, which silently switched the
  // owner's order/stock alerts off every time the shop side re-registered).
  const staffFilter = (who) => ({ role: 'staff', staffUser: who.staff.username });
  // Always the caller's exact stored phone — never another account's number
  // written in a different format.
  const customerFilter = (who) => ({ phone: who.phone, role: { $ne: 'staff' } });
  // The HQ session(s) that registered a staff device: the issue times of the
  // caller's staff JWTs (renewed every 12 h, so the last few are kept). A
  // token-less logout from an older app removes only the device that THIS
  // session registered — never the user's other phones.
  const sessionIat = (req) => { const d = verifyJwt(bearerToken(req)); return d && Number.isFinite(d.iat) ? d.iat : null; };
  const countDevices = (who) => col.notification_tokens.countDocuments(who.kind === 'staff' ? staffFilter(who) : customerFilter(who));

  // Register (or refresh) this device for the caller's identity.
  // Body: { token, platform, role?: 'staff', previousToken?, offers?: boolean }.
  // previousToken = the token this device had before FCM rotated it. The app
  // re-sends register with offers true/false to change "Deals & offers".
  app.post('/api/notifications/register', notifRegisterLimiter, async (req, res) => {
    const body = req.body || {};
    const token = cleanToken(body.token);
    if (!token) return res.status(400).json({ error: 'Token required' });
    if (token.length > MAX_TOKEN_LENGTH) return res.status(400).json({ error: 'Invalid token' });
    // Placeholder tokens from old app builds can never receive a push — accept
    // the call (the in-app feed still works) but don't store them.
    if (/^MOCK_/.test(token)) return res.json({ success: true, stored: false });
    const prev = cleanToken(body.previousToken).slice(0, MAX_TOKEN_LENGTH);
    const platform = cleanPlatform(body.platform);
    try {
      const who = await pushIdentity(req);
      if (!who) return res.status(401).json(authError(req));
      if (who.kind === 'staff') {
        const staffUser = who.staff.username;
        const hadDevices = await col.notification_tokens.countDocuments({ role: 'staff', staffUser });
        const old = await col.notification_tokens.findOne({ token, role: 'staff', staffUser });
        const iat = sessionIat(req);
        const sessionIats = [...((old && Array.isArray(old.sessionIats)) ? old.sessionIats : []), ...(iat !== null ? [iat] : [])]
          .filter((v, i, a) => a.indexOf(v) === i).slice(-5);
        await col.notification_tokens.deleteMany({ token, role: 'staff' }); // this phone now belongs to this staff account
        if (prev && prev !== token) await col.notification_tokens.deleteMany({ token: prev, role: 'staff', staffUser });
        await col.notification_tokens.insertOne({
          token, role: 'staff', staffUser, staffRole: who.staff.role, platform, sessionIats, updatedAt: new Date()
        });
        const devices = await countDevices(who);
        res.json({ success: true, stored: true, kind: 'staff', devices });
        // First phone for this staff member: send the current stock digest so
        // items that were already expired / out of stock reach it right away.
        // Fire-and-forget — never delays the response.
        if (!hadDevices) sendWelcomeDigest(staffUser).catch(() => {});
        return;
      }
      // Customer: keep the "Deals & offers" choice unless the app sends a new one.
      let offers;
      if (typeof body.offers === 'boolean') offers = body.offers;
      else {
        const lookFor = prev && prev !== token ? [token, prev] : [token];
        const existing = await col.notification_tokens.find({ token: { $in: lookFor }, ...customerFilter(who) }).toArray();
        const mine = existing.find(d => d.token === token) || existing[0];
        offers = !(mine && mine.offers === false);
      }
      await col.notification_tokens.deleteMany({ token, role: { $ne: 'staff' } }); // one shopper account per phone
      if (prev && prev !== token) await col.notification_tokens.deleteMany({ token: prev, ...customerFilter(who) });
      await col.notification_tokens.insertOne({ token, phone: who.phone, platform, offers, updatedAt: new Date() });
      const devices = await countDevices(who);
      res.json({ success: true, stored: true, kind: 'customer', offers, devices });
    } catch (e) {
      console.error('notifications/register error:', e);
      res.status(500).json({ error: 'Failed to register notification token' });
    }
  });

  // Forget a device (customer turns notifications off or signs out, staff logs
  // out). Body: { role?, token?, all?: boolean }.
  //   staff:    token → only that device; no token → only the device this
  //             very HQ session registered (older apps log out without a token),
  //             or all of them with all: true. A token-less PC logout (the PC
  //             never registers) must never switch off the owner's phone;
  //   customer: token → only that device; no token → all of that phone's
  //             devices (the old app's "turn off" meant that).
  // Never touches the other kind's doc for the same token.
  app.post('/api/notifications/unregister', notifRegisterLimiter, async (req, res) => {
    try {
      const body = req.body || {};
      const who = await pushIdentity(req);
      if (!who) return res.status(401).json(authError(req));
      const token = cleanToken(body.token).slice(0, MAX_TOKEN_LENGTH);
      let filter = null;
      if (who.kind === 'staff') {
        if (token) filter = { token, ...staffFilter(who) };
        else if (body.all === true) filter = staffFilter(who);
        else { const iat = sessionIat(req); if (iat !== null) filter = { ...staffFilter(who), sessionIats: { $in: [iat] } }; }
      } else {
        filter = token ? { token, ...customerFilter(who) } : customerFilter(who);
      }
      if (!filter) return res.json({ success: true, removed: 0 });
      const r = await col.notification_tokens.deleteMany(filter);
      res.json({ success: true, removed: (r && r.deletedCount) || 0 });
    } catch (e) {
      console.error('notifications/unregister error:', e);
      res.status(500).json({ error: 'Failed to unregister' });
    }
  });

  // Is THIS device (token) registered for the caller's identity? Lets Settings
  // show the real state instead of guessing. Body: { token, role? }.
  app.post('/api/notifications/check', feedLimiter, async (req, res) => {
    try {
      const who = await pushIdentity(req);
      if (!who) return res.status(401).json(authError(req));
      const token = cleanToken(req.body && req.body.token).slice(0, MAX_TOKEN_LENGTH);
      const devices = await countDevices(who);
      if (!token) return res.json({ registered: false, devices });
      const doc = await col.notification_tokens.findOne({ token, ...(who.kind === 'staff' ? staffFilter(who) : customerFilter(who)) });
      if (who.kind === 'staff') return res.json({ registered: !!doc, devices });
      res.json({ registered: !!doc, ...(doc ? { offers: doc.offers !== false } : {}), devices });
    } catch (e) {
      console.error('notifications/check error:', e);
      res.status(500).json({ error: 'Failed to check this device' });
    }
  });

  // Send a test push to THIS account's devices — the in-app "Send test
  // notification" buttons call this so the owner can verify push works on any
  // phone, PC or browser instantly. The reply says what really happened
  // (sent / devices / FCM's error) instead of a blind ✅. Customer tests also
  // write a feed event (audience customer) so the desktop app's feed poller
  // confirms it too. Body: { role?, token? } — token = this device, to report
  // whether it is registered at all (thisDevice).
  app.post('/api/notifications/test', notifRegisterLimiter, async (req, res) => {
    try {
      const who = await pushIdentity(req);
      if (!who) return res.status(401).json(authError(req));
      const title = '🔔 Test notification';
      const text = 'Push notifications are working on this device!';
      const result = who.kind === 'staff'
        ? await sendPushToStaffUser(who.staff.username, title, text)
        : await sendPushToPhone(who.phone, title, text, { screen: 'home' });
      const sent = result.sent || 0, failed = result.failed || 0, devices = result.devices || 0;
      const token = cleanToken(req.body && req.body.token).slice(0, MAX_TOKEN_LENGTH);
      let thisDevice = null;
      if (token) {
        const doc = await col.notification_tokens.findOne({ token, ...(who.kind === 'staff' ? staffFilter(who) : customerFilter(who)) });
        thisDevice = !!doc;
      }
      let message;
      if (sent > 0) message = `Sent to ${sent} device(s)`;
      else if (devices === 0) message = 'No device is registered for alerts on this account yet';
      else if (!fcmConfigured()) message = "Couldn't reach your device(s) — push is not switched on at the server (FCM key missing)";
      else {
        const codes = Object.entries(result.errors || {}).sort((a, b) => b[1] - a[1]);
        message = `Couldn't reach your device(s) — FCM said: ${codes.length ? codes[0][0] : 'unknown error'}`;
      }
      res.json({ success: true, sent, failed, devices, thisDevice, message, ...(who.kind === 'customer' ? { inApp: true } : {}) });
    } catch (e) {
      console.error('notifications/test error:', e);
      res.status(500).json({ error: 'Failed to send test push' });
    }
  });

  // Public status — lets the app and admin panel self-diagnose push setup.
  // Real device push only fires when FCM_SERVICE_ACCOUNT_JSON is set in the
  // server env; the in-app feed (polled toasts) works without it. Counts and
  // error codes only — no tokens, phones or usernames.
  app.get('/api/notifications/status', async (req, res) => {
    let registeredTokens = 0, staffDevices = 0, customerDevices = 0;
    try {
      registeredTokens = (await col.notification_tokens.distinct('token')).length;
      staffDevices = await col.notification_tokens.countDocuments({ role: 'staff' });
      customerDevices = await col.notification_tokens.countDocuments({ role: { $ne: 'staff' } });
    } catch (e) {}
    const { lastSendOkAt, lastSendError } = lastSendState();
    res.json({
      serverFcmConfigured: fcmConfigured(),
      fcmProjectId: fcmProject() || null,
      registeredTokens, staffDevices, customerDevices,
      lastSendOkAt: lastSendOkAt || null,
      lastSendError: lastSendError ? { code: lastSendError.code, at: lastSendError.at } : null
    });
  });

  // Owner sends a push to one customer (phone) or to every registered device.
  // ALWAYS delivers to the in-app notification feed (PC toasts + app inbox) so
  // the Notify tab works out of the box; real OS-level device push fires too
  // once FCM_SERVICE_ACCOUNT_JSON is configured on the server.
  app.post('/api/admin/notifications/send', authenticate, authorize('owner'), async (req, res) => {
    const { phone } = req.body;
    // Kept well under FCM's 4 KB message limit (a longer push is rejected for
    // every device at once).
    const title = String(req.body.title || '').trim().slice(0, 100);
    const body = String(req.body.body || '').trim().slice(0, 1000);
    if (!title || !body) return res.status(400).json({ error: 'Title and message required' });
    try {
      const cleanPhone = phone ? String(phone).replace(/[^0-9]/g, '') : '';
      // sendPushToPhone / sendPushToAll write the feed event first and only then
      // attempt real FCM delivery — so in-app delivery happens regardless of
      // whether the service account is configured.
      const result = cleanPhone
        ? await sendPushToPhone(cleanPhone, title, body, { screen: 'home' })
        : await sendPushToAll(title, body, { screen: 'home' });
      const configured = fcmConfigured();
      auditLog(req, 'notification_sent', `Sent "${String(title).slice(0, 60)}" ${cleanPhone ? 'to ' + cleanPhone : 'to everyone'}`);
      res.json({
        success: true,
        ...result,
        inApp: true,
        serverFcmConfigured: configured,
        message: configured
          ? `✅ Delivered in-app ${result.sent ? `+ pushed to ${result.sent} device(s)` : '(no devices registered yet)'}.`
          : `✅ Delivered to the in-app feed${result.sent ? ` + ${result.sent} device(s)` : ''}. Real device push is OFF — add FCM_SERVICE_ACCOUNT_JSON to the server to switch it on.`
      });
    } catch (e) {
      console.error('notifications/send error:', e);
      res.status(500).json({ error: 'Failed to send notification' });
    }
  });

};
