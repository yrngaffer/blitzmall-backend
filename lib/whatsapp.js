// WhatsApp order receipts & status updates (Meta Cloud API) + an inbound
// webhook so shoppers can message the shop. Like push and SMS, this is
// CONFIG-GUARDED: it does nothing until WHATSAPP_TOKEN + WHATSAPP_PHONE_ID are
// set, so it ships dark and is switched on only once the shop has a Meta
// WhatsApp Business account. On the dev server (DEV_SERVER=1) or with
// WHATSAPP_MOCK=1, messages are written to the `whatsapp_outbox` collection
// instead of being sent — so the whole flow is testable with no live account.
//
// Meta's 24-hour rule: a business may send free-form text only to someone who
// messaged it in the last 24 hours. Everyone else must get a pre-approved
// *template*. So each message is sent as:
//   • free-form text (the full receipt, emoji and all) when the customer wrote
//     to the shop on WhatsApp in the last 24 h (we log inbound messages), or
//   • the approved template named in WHATSAPP_TEMPLATE_RECEIPT /
//     WHATSAPP_TEMPLATE_STATUS when one is set, or
//   • free-form text as a last resort — Meta then refuses it (error 131047)
//     and the failure is recorded in the outbox and shown in HQ.
// docs/WHATSAPP-TEMPLATES.md has the exact template wording to submit to Meta.
//
// Emoji: messages go to Meta as JSON (UTF-8), so emoji arrive intact. Text is
// NFC-normalised and cut on whole characters (never through the middle of an
// emoji, which would leave a broken "�" at the end).
const crypto = require('crypto');
const { col } = require('./db');
const { getSetting } = require('./settings');
const { toIntlPhone } = require('./sms');

const TOKEN = () => process.env.WHATSAPP_TOKEN || '';
const PHONE_ID = () => process.env.WHATSAPP_PHONE_ID || '';
const APP_SECRET = () => process.env.WHATSAPP_APP_SECRET || '';
const VERIFY_TOKEN = () => process.env.WHATSAPP_VERIFY_TOKEN || '';
// Meta retires each Graph API version about two years after release.
const GRAPH_VERSION = () => (process.env.WHATSAPP_GRAPH_VERSION || 'v23.0').replace(/^(?!v)/, 'v');
const TEMPLATE_LANG = () => process.env.WHATSAPP_TEMPLATE_LANG || 'en';
const TEMPLATES = {
  receipt: () => process.env.WHATSAPP_TEMPLATE_RECEIPT || '',
  status: () => process.env.WHATSAPP_TEMPLATE_STATUS || ''
};
// Dev server and explicit mock both record to the outbox instead of calling Meta.
const isMock = () => process.env.WHATSAPP_MOCK === '1' || process.env.DEV_SERVER === '1';
const configured = () => !!(TOKEN() && PHONE_ID());
const whatsappEnabled = () => isMock() || configured();

const MAX_TEXT = 4096;      // Meta's limit for a text message body
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

// Meta wants the number as digits with the country code (no "+").
const waTo = (phone) => toIntlPhone(phone).replace(/[^0-9]/g, '');

// Cut to at most `max` characters without splitting an emoji / surrogate pair.
function clipText(text, max = MAX_TEXT) {
  const chars = Array.from(String(text == null ? '' : text).normalize('NFC'));
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, max - 1).join('').replace(/[\s‍️]+$/u, '') + '…';
}

// Template parameters may not contain new lines, tabs or more than four spaces
// in a row (Meta rejects the whole message).
const templateParam = (v, max = 900) => clipText(String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' · ').replace(/ {4,}/g, '   ').trim() || '-', max);

async function logOutbox(doc) {
  try { if (col.whatsapp_outbox) await col.whatsapp_outbox.insertOne({ ...doc, createdAt: new Date() }); } catch (e) {}
}

// Did this number message the shop on WhatsApp in the last 24 hours?
async function inServiceWindow(to) {
  try {
    if (!col.whatsapp_inbox) return false;
    const last = await col.whatsapp_inbox.find({ from: to }).sort({ createdAt: -1 }).limit(1).toArray();
    return !!(last[0] && Date.now() - new Date(last[0].createdAt).getTime() < SERVICE_WINDOW_MS);
  } catch (e) { return false; }
}

async function postToMeta(payload) {
  const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION()}/${PHONE_ID()}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN()}`, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload)
  });
  let body = {};
  try { body = await r.json(); } catch (e) {}
  const err = body && body.error;
  return {
    ok: r.ok && !err,
    waMessageId: body && body.messages && body.messages[0] ? String(body.messages[0].id || '') : '',
    error: err ? `${err.code || r.status}: ${err.error_data && err.error_data.details ? err.error_data.details : err.message || 'error'}` : (r.ok ? '' : `HTTP ${r.status}`)
  };
}

// Send a WhatsApp message. `text` is the full free-form message; `template`
// ({ kind: 'receipt'|'status', params: [...] }) is what to send instead when
// the customer is outside the 24-hour window and that template is set up.
// Never throws — a messaging failure must not break an order.
// Returns { ok, mock?, via?, skipped?, error? }.
async function sendWhatsApp(phone, text, meta = {}, template = null) {
  const to = waTo(phone);
  if (!to) return { skipped: true, reason: 'no-phone' };
  if (!whatsappEnabled()) return { skipped: true, reason: 'disabled' };
  const body = clipText(text);
  if (isMock() || !configured()) {
    await logOutbox({ to, text: body, meta, mock: true, via: 'text' });
    return { ok: true, mock: true, via: 'text' };
  }
  const templateName = template && TEMPLATES[template.kind] ? TEMPLATES[template.kind]() : '';
  let via = 'text';
  let payload = { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body, preview_url: false } };
  if (templateName && !(await inServiceWindow(to))) {
    via = 'template';
    payload = {
      messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
      template: {
        name: templateName,
        language: { code: TEMPLATE_LANG() },
        components: [{ type: 'body', parameters: (template.params || []).map(p => ({ type: 'text', text: templateParam(p) })) }]
      }
    };
  }
  try {
    const r = await postToMeta(payload);
    await logOutbox({ to, text: body, meta, mock: false, via, template: via === 'template' ? templateName : undefined, ok: r.ok, waMessageId: r.waMessageId || undefined, error: r.error || undefined, status: r.ok ? 'sent' : 'failed' });
    if (!r.ok) console.error(`WhatsApp ${via} to ${to} failed — ${r.error}`);
    return { ok: r.ok, via, error: r.error || undefined };
  } catch (e) {
    console.error('WhatsApp send failed:', e.message);
    await logOutbox({ to, text: body, meta, mock: false, via, ok: false, status: 'failed', error: e.message });
    return { ok: false, via, error: e.message };
  }
}

const kes = (n) => 'KES ' + (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-KE');
const firstName = (order) => String(order.customerName || '').trim().split(/\s+/)[0] || '';
const orderRef = (order) => '#' + String(order._id || '').slice(-6).toUpperCase();
const itemQty = (it) => Number(it.quantity ?? it.qty ?? 1) || 1;
const itemLine = (it) => it.lineTotal != null ? it.lineTotal : (Number(it.price) || 0) * itemQty(it);

// The receipt shoppers get when an order is placed (free-form version).
function orderReceiptText(order) {
  const div = '➖'.repeat(10);
  const items = (order.items || []).slice(0, 25).map(it => `\u{1F538} ${it.name} × ${itemQty(it)}  =  *${kes(itemLine(it))}*`);
  const more = (order.items || []).length - items.length;
  const name = firstName(order);
  const lines = [
    `\u{1F9FE} *BLITZMALL ORDER RECEIPT* \u{1F9FE}`,
    div,
    `\u{1F44B} Hi${name ? ' ' + name : ''}, we've received your order!`,
    `\u{1F194} *Order:* ${orderRef(order)}`,
    `\u{1F4C5} ${new Date(order.createdAt || Date.now()).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })}`,
    div,
    `\u{1F6D2} *YOUR ITEMS*`,
    ...items,
    ...(more > 0 ? [`➕ …and ${more} more item${more === 1 ? '' : 's'}`] : []),
    div,
    ...(order.discount > 0 ? [`\u{1F3F7}️ Savings: -${kes(order.discount)}`] : []),
    ...(order.deliveryFee > 0 ? [`\u{1F6F5} Delivery: ${kes(order.deliveryFee)}`] : []),
    `\u{1F4B0} *TOTAL: ${kes(order.totalPrice)}*`,
    div,
    `\u{1F4E6} We'll message you when it's on the way.`,
    `✨ *Thanks for shopping with Blitz Mall!* ✨ \u{1F49A}`
  ];
  return lines.join('\n');
}

// Order placed → receipt (if the shop has receipts switched on).
async function sendOrderReceipt(order) {
  try {
    if (!order || !order.customerId) return;
    const s = await getSetting('whatsapp');
    if (!s.enabled || !s.sendReceipts) return;
    const summary = (order.items || []).map(it => `${it.name} ×${itemQty(it)}`).join(', ');
    return await sendWhatsApp(order.customerId, orderReceiptText(order),
      { kind: 'order_receipt', orderId: String(order._id || '') },
      { kind: 'receipt', params: [firstName(order) || 'there', orderRef(order), summary, kes(order.totalPrice)] });
  } catch (e) {}
}

const STATUS_TEXT = {
  on_the_way: { emoji: '\u{1F6F5}', line: 'Your BlitzMall order is on the way — it will arrive soon!', short: 'is on the way' },
  delivered: { emoji: '✅', line: 'Your BlitzMall order has been delivered. Thank you for shopping with us! \u{1F49A}', short: 'has been delivered' }
};

// Order status change → a short update on dispatch / delivery.
async function sendOrderStatus(order, status) {
  try {
    if (!order || !order.customerId) return;
    const st = STATUS_TEXT[status];
    if (!st) return;
    const s = await getSetting('whatsapp');
    if (!s.enabled || !s.sendStatus) return;
    const name = firstName(order);
    const msg = `${st.emoji} ${name ? `Hi ${name}! ` : ''}${st.line}\n\u{1F194} Order ${orderRef(order)} · ${kes(order.totalPrice)}`;
    return await sendWhatsApp(order.customerId, msg,
      { kind: 'order_status', status, orderId: String(order._id || '') },
      { kind: 'status', params: [name || 'there', orderRef(order), st.short] });
  } catch (e) {}
}

// Delivery receipts from Meta (sent → delivered → read, or failed) update the
// outbox row, so HQ shows what actually reached the customer.
async function recordStatusUpdate(st) {
  try {
    if (!col.whatsapp_outbox || !st || !st.id) return false;
    const set = { status: String(st.status || '').slice(0, 20), statusAt: new Date() };
    if (st.status === 'failed') {
      const e = (st.errors && st.errors[0]) || {};
      set.ok = false;
      set.error = `${e.code || ''}: ${(e.error_data && e.error_data.details) || e.title || e.message || 'failed'}`.slice(0, 300);
    }
    const r = await col.whatsapp_outbox.updateOne({ waMessageId: String(st.id) }, { $set: set });
    return !!(r && r.matchedCount);
  } catch (e) { return false; }
}

// Verify Meta's X-Hub-Signature-256 over the raw request body. With no app
// secret configured we accept only on the dev/mock server (never in production,
// where an unverified webhook could be spoofed).
function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = APP_SECRET();
  if (!secret) return isMock();
  if (!rawBody || !signatureHeader) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    const a = Buffer.from(expected), b = Buffer.from(String(signatureHeader));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}

module.exports = {
  whatsappEnabled, isMock, configured, sendWhatsApp, sendOrderReceipt, sendOrderStatus, orderReceiptText,
  recordStatusUpdate, verifyWebhookSignature, clipText, templateParam, waTo, VERIFY_TOKEN, APP_SECRET, TEMPLATES
};
