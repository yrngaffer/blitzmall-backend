// WhatsApp: the Meta webhook (verification + inbound messages) and the HQ
// settings/outbox. Outgoing receipts/status live in lib/whatsapp.js and are
// fired from the order flow. Inbound messages are treated as DATA only — they
// are logged and surfaced to staff, never executed as commands.
const { authenticate, authorize, auditLog } = require('../lib/auth');
const { col } = require('../lib/db');
const { getSetting, saveSetting, DEFAULTS } = require('../lib/settings');
const { safeEqual } = require('../lib/util');
const { sendPushToStaff } = require('../lib/notifications');
const { verifyWebhookSignature, VERIFY_TOKEN, whatsappEnabled, isMock, configured, recordStatusUpdate, TEMPLATES } = require('../lib/whatsapp');

module.exports = function register(app) {
  // Meta webhook verification handshake (GET with hub.* query params).
  app.get('/api/whatsapp/webhook', (req, res) => {
    // Meta's handshake uses dotted query params (hub.mode, hub.verify_token,
    // hub.challenge). The global NoSQL-key sanitizer strips dotted keys from
    // req.query, so read them straight from the raw URL instead.
    const qs = new URLSearchParams(req.originalUrl.split('?')[1] || '');
    const mode = qs.get('hub.mode');
    const token = qs.get('hub.verify_token');
    const challenge = qs.get('hub.challenge');
    if (mode === 'subscribe' && VERIFY_TOKEN() && safeEqual(token, VERIFY_TOKEN())) return res.status(200).send(String(challenge || ''));
    return res.sendStatus(403);
  });

  // Inbound messages from Meta. The signature is checked against the raw body;
  // we always 200 a verified call (so Meta doesn't retry), logging each message
  // and nudging staff. Nothing in the message is ever acted on automatically.
  app.post('/api/whatsapp/webhook', async (req, res) => {
    if (!verifyWebhookSignature(req.rawBody, req.headers['x-hub-signature-256'])) {
      console.warn('⚠️ WhatsApp webhook rejected: bad signature');
      return res.sendStatus(403);
    }
    try {
      const entries = (req.body && req.body.entry) || [];
      for (const e of entries) {
        for (const ch of (e.changes || [])) {
          const value = ch.value || {};
          // Delivery receipts for messages we sent (sent / delivered / read / failed).
          for (const st of (value.statuses || [])) await recordStatusUpdate(st);
          for (const m of (value.messages || [])) {
            const from = String(m.from || '').replace(/[^0-9]/g, '').slice(0, 20);
            const text = m.text && m.text.body ? String(m.text.body).slice(0, 1000) : `[${m.type || 'message'}]`;
            try { if (col.whatsapp_inbox) await col.whatsapp_inbox.insertOne({ from, text, type: m.type || 'text', waMessageId: String(m.id || ''), createdAt: new Date() }); } catch (e2) {}
            sendPushToStaff('💬 WhatsApp message', `${from}: ${text.slice(0, 80)}`, { tab: 'orders' }, { feedBody: 'A customer sent the shop a message.' });
          }
        }
      }
    } catch (e) { console.error('WhatsApp webhook parse error:', e.message); }
    res.sendStatus(200);
  });

  // HQ: read/update WhatsApp settings + see the outbox (owner/manager).
  const mgr = [authenticate, authorize('owner', 'manager')];

  app.get('/api/admin/whatsapp/settings', ...mgr, async (req, res) => {
    try {
      const value = await getSetting('whatsapp');
      res.json({ ...value, available: whatsappEnabled(), mock: isMock(), liveCredentials: configured(), templates: { receipt: !!TEMPLATES.receipt(), status: !!TEMPLATES.status() } });
    } catch (e) { res.status(500).json({ error: 'Failed to load settings' }); }
  });

  app.put('/api/admin/whatsapp/settings', ...mgr, async (req, res) => {
    try {
      const b = req.body || {};
      const value = {
        enabled: !!b.enabled,
        sendReceipts: b.sendReceipts === undefined ? DEFAULTS.whatsapp.sendReceipts : !!b.sendReceipts,
        sendStatus: b.sendStatus === undefined ? DEFAULTS.whatsapp.sendStatus : !!b.sendStatus
      };
      await saveSetting('whatsapp', value);
      auditLog(req, 'whatsapp_settings', `enabled=${value.enabled} receipts=${value.sendReceipts} status=${value.sendStatus}`);
      res.json({ success: true, ...value });
    } catch (e) { res.status(500).json({ error: 'Failed to save settings' }); }
  });

  app.get('/api/admin/whatsapp/outbox', ...mgr, async (req, res) => {
    try {
      const rows = col.whatsapp_outbox ? await col.whatsapp_outbox.find().sort({ createdAt: -1 }).limit(50).toArray() : [];
      res.json(rows);
    } catch (e) { res.status(500).json({ error: 'Failed to load outbox' }); }
  });
};
