// F6 WhatsApp receipts/status (config-guarded, mock-tested) + inbound webhook.
const request = require('supertest');
const crypto = require('crypto');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';
process.env.WHATSAPP_MOCK = '1';              // record to outbox instead of calling Meta
process.env.WHATSAPP_VERIFY_TOKEN = 'verifyme';
process.env.WHATSAPP_APP_SECRET = 'webhook_secret_123';

const { app, connectDb, client, _test } = require('../server');
const { getOwnerToken, customerToken, bearer } = require('./helpers');

let phoneSeq = 0;
const freshPhone = () => { phoneSeq += 1; return '07' + String((Date.now() + phoneSeq * 7919 + Math.floor(Math.random() * 1e8)) % 1e8).padStart(8, '0'); };
const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
const waitFor = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 200)); } return fn(); };

let ownerToken;
const auth = () => bearer(ownerToken);
const outboxFor = async (phone) => (await _test.mockDb().collection('whatsapp_outbox').find({}).toArray()).filter(m => String(m.to).includes(phone.replace(/^0/, '')));
const setWhatsapp = (body) => request(app).put('/api/admin/whatsapp/settings').set(auth()).send(body);
const addProduct = async (name, price) => String((await request(app).post('/api/admin/products').set(auth()).send({ name: uniq(name), category: 'W', price, buyingPrice: 1, stock: 50, image: [] })).body.productId);

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { delete process.env.WHATSAPP_MOCK; delete process.env.WHATSAPP_VERIFY_TOKEN; delete process.env.WHATSAPP_APP_SECRET; if (client) await client.close(); });

describe('WhatsApp receipts (mock outbox)', () => {
  it('writes a receipt to the outbox when enabled', async () => {
    await setWhatsapp({ enabled: true, sendReceipts: true, sendStatus: true });
    const pid = await addProduct('WA Item', 250);
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    const placed = await request(app).post('/api/orders').set(bearer(token)).send({ customerId: phone, customerName: 'WA Buyer', items: [{ _id: pid, name: 'WA Item', quantity: 1 }], paymentMethod: 'delivery' });
    expect(placed.body.success).toBe(true);
    const hit = await waitFor(async () => (await outboxFor(phone)).find(m => m.meta && m.meta.kind === 'order_receipt'));
    expect(hit).toBeTruthy();
    expect(hit.mock).toBe(true);
    expect(hit.text).toMatch(/received your order/i);
    // Every emoji arrives whole (no replacement characters, no cut pairs).
    expect(hit.text).toContain('\u{1F9FE}');
    expect(hit.text).toContain('\u{1F49A}');
    expect(hit.text).not.toMatch(/\uFFFD/);
    expect(hit.text).toMatch(/WA Item/);
    expect(hit.text).toMatch(/TOTAL: KES 250/);
  });

  it('does NOT send when WhatsApp is switched off', async () => {
    await setWhatsapp({ enabled: false });
    const pid = await addProduct('WA Off', 100);
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await request(app).post('/api/orders').set(bearer(token)).send({ customerId: phone, customerName: 'Quiet', items: [{ _id: pid, name: 'WA Off', quantity: 1 }], paymentMethod: 'delivery' });
    await new Promise(r => setTimeout(r, 600));
    expect((await outboxFor(phone)).length).toBe(0);
  });

  it('sends a status update on delivery when enabled', async () => {
    await setWhatsapp({ enabled: true, sendReceipts: false, sendStatus: true });
    const pid = await addProduct('WA Deliver', 150);
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    const placed = await request(app).post('/api/orders').set(bearer(token)).send({ customerId: phone, customerName: 'Del', items: [{ _id: pid, name: 'WA Deliver', quantity: 1 }], paymentMethod: 'delivery' });
    await request(app).put('/api/admin/orders/' + placed.body.orderId).set(auth()).send({ status: 'delivered' });
    const hit = await waitFor(async () => (await outboxFor(phone)).find(m => m.meta && m.meta.kind === 'order_status' && m.meta.status === 'delivered'));
    expect(hit).toBeTruthy();
  });
});

describe('WhatsApp webhook', () => {
  it('completes the Meta verification handshake', async () => {
    const r = await request(app).get('/api/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verifyme', 'hub.challenge': '98765' });
    expect(r.statusCode).toBe(200);
    expect(r.text).toBe('98765');
  });

  it('rejects a wrong verify token', async () => {
    const r = await request(app).get('/api/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': 'x' });
    expect(r.statusCode).toBe(403);
  });

  it('rejects an inbound POST with a bad signature', async () => {
    const payload = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: '254712000000', type: 'text', text: { body: 'hi' } }] } }] }] });
    const r = await request(app).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('x-hub-signature-256', 'sha256=deadbeef').send(payload);
    expect(r.statusCode).toBe(403);
  });

  it('accepts a correctly-signed inbound message and logs it', async () => {
    const payload = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: '254712111222', id: 'wamid.TEST', type: 'text', text: { body: 'Do you have sugar?' } }] } }] }] });
    const sig = 'sha256=' + crypto.createHmac('sha256', 'webhook_secret_123').update(payload).digest('hex');
    const r = await request(app).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('x-hub-signature-256', sig).send(payload);
    expect(r.statusCode).toBe(200);
    const logged = await waitFor(async () => (await _test.mockDb().collection('whatsapp_inbox').find({}).toArray()).find(m => m.waMessageId === 'wamid.TEST'));
    expect(logged).toBeTruthy();
    expect(logged.text).toMatch(/sugar/i);
  });
});

describe('WhatsApp message building', () => {
  const wa = require('../lib/whatsapp');

  it('never cuts through an emoji when shortening', () => {
    const long = 'a'.repeat(10) + '\u{1F49A}'.repeat(10);
    const out = wa.clipText(long, 15);
    expect(Array.from(out).length).toBeLessThanOrEqual(15);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no lone high surrogate
    expect(out.endsWith('…')).toBe(true);
  });

  it('flattens template parameters the way Meta requires', () => {
    expect(wa.templateParam('Sugar ×2\nMilk ×1\t\tBread      ×3')).toBe('Sugar ×2 · Milk ×1 · Bread   ×3');
    expect(wa.templateParam('')).toBe('-');
  });

  it('formats numbers the way Meta wants them', () => {
    expect(wa.waTo('0712345678')).toBe('254712345678');
    expect(wa.waTo('+254 712 345 678')).toBe('254712345678');
  });

  it('builds a full receipt with items, delivery and total', () => {
    const t = wa.orderReceiptText({ _id: 'abc123def456', customerName: 'Jane Doe', items: [{ name: 'Sugar 1kg', quantity: 2, price: 180 }], deliveryFee: 50, totalPrice: 410 });
    expect(t).toMatch(/Hi Jane/);
    expect(t).toMatch(/Sugar 1kg × 2/);
    expect(t).toMatch(/Delivery: KES 50/);
    expect(t).toMatch(/TOTAL: KES 410/);
    expect(t).toMatch(/#DEF456/);
  });
});

describe('WhatsApp live sending (Meta API faked)', () => {
  const wa = require('../lib/whatsapp');
  const realFetch = global.fetch;
  let calls;
  beforeEach(() => {
    calls = [];
    delete process.env.WHATSAPP_MOCK;
    process.env.WHATSAPP_TOKEN = 'tok'; process.env.WHATSAPP_PHONE_ID = '111';
    global.fetch = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.SENT' + calls.length }] }) }; };
  });
  afterEach(() => {
    global.fetch = realFetch;
    process.env.WHATSAPP_MOCK = '1';
    delete process.env.WHATSAPP_TOKEN; delete process.env.WHATSAPP_PHONE_ID; delete process.env.WHATSAPP_TEMPLATE_RECEIPT;
  });

  it('sends UTF-8 JSON with the emoji intact to a current Graph API version', async () => {
    const r = await wa.sendWhatsApp('0712000001', 'Hi \u{1F9FE} thanks \u{1F49A}', { kind: 'test' });
    expect(r.ok).toBe(true);
    expect(calls[0].url).toMatch(/graph\.facebook\.com\/v2\d\.0\/111\/messages/);
    expect(calls[0].body.to).toBe('254712000001');
    expect(calls[0].body.text.body).toBe('Hi \u{1F9FE} thanks \u{1F49A}');
  });

  it('uses the approved template outside the 24-hour window', async () => {
    process.env.WHATSAPP_TEMPLATE_RECEIPT = 'order_receipt';
    await wa.sendWhatsApp('0712000002', 'full text', { kind: 'order_receipt' }, { kind: 'receipt', params: ['Jane', '#ABC', 'Sugar ×2', 'KES 360'] });
    expect(calls[0].body.type).toBe('template');
    expect(calls[0].body.template.name).toBe('order_receipt');
    expect(calls[0].body.template.components[0].parameters.map(p => p.text)).toEqual(['Jane', '#ABC', 'Sugar ×2', 'KES 360']);
  });

  it('sends the full free-form receipt when the customer wrote in the last 24 hours', async () => {
    process.env.WHATSAPP_TEMPLATE_RECEIPT = 'order_receipt';
    await _test.mockDb().collection('whatsapp_inbox').insertOne({ from: '254712000003', text: 'hi', createdAt: new Date() });
    await wa.sendWhatsApp('0712000003', 'full text \u{1F9FE}', { kind: 'order_receipt' }, { kind: 'receipt', params: ['x'] });
    expect(calls[0].body.type).toBe('text');
    expect(calls[0].body.text.body).toBe('full text \u{1F9FE}');
  });

  it('records Meta delivery reports and failures on the outbox row', async () => {
    await wa.sendWhatsApp('0712000004', 'hello', { kind: 'test' });
    const sentId = 'wamid.SENT1';
    expect(await wa.recordStatusUpdate({ id: sentId, status: 'failed', errors: [{ code: 131047, title: 'Re-engagement message' }] })).toBe(true);
    const row = await _test.mockDb().collection('whatsapp_outbox').findOne({ waMessageId: sentId });
    expect(row.status).toBe('failed');
    expect(row.ok).toBe(false);
    expect(row.error).toMatch(/131047/);
  });

  it('logs Meta errors instead of reporting success', async () => {
    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 131030, message: 'Recipient not in allowed list' } }) });
    const r = await wa.sendWhatsApp('0712000005', 'hello', { kind: 'test' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/131030/);
  });
});
