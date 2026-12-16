const express = require('express');
const request = require('supertest');

// Rate limits and the audit log must use the visitor's own address, not the
// address of the host's machines in between.
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client, _test } = require('../server');
const { getOwnerToken, bearer } = require('./helpers');
const { visitorIp, visitorKey } = require('../lib/visitorIp');

const savedRender = process.env.RENDER;
const onRender = () => { process.env.RENDER = 'true'; };
const onShopWifi = () => { delete process.env.RENDER; };

// What the live server sees: the visitor in cf-connecting-ip, and a list ending
// with whichever Cloudflare machine carried the request this time.
let hop = 0;
const viaCloudflare = (ip) => {
  hop += 1;
  return { 'cf-connecting-ip': ip, 'x-forwarded-for': `${ip}, 172.68.${hop % 250}.7` };
};
let n = 0;
const freshIp = () => { n += 1; return `41.90.${Math.floor(n / 250)}.${(n % 250) + 1}`; };

// The real limiters with their real numbers (the suite normally lifts them).
const realLimiters = () => {
  const worker = process.env.JEST_WORKER_ID;
  let limiters;
  delete process.env.JEST_WORKER_ID;
  try { jest.isolateModules(() => { limiters = require('../lib/limiters'); }); }
  finally { process.env.JEST_WORKER_ID = worker; }
  return limiters;
};
const appWith = (limiter, status = 200) => {
  const a = express();
  a.set('trust proxy', app.get('trust proxy'));
  a.get('/', limiter, (req, res) => res.status(status).json({ ok: status === 200 }));
  return a;
};
const hit = (a, headers = {}) => request(a).get('/').set(headers);
const left = (r) => Number(r.headers['ratelimit-remaining']);

const auditEntry = async (action, text) => {
  const rows = await _test.mockDb().collection('audit_logs').find({ action }).toArray();
  return rows.find(a => a.details.includes(text));
};
const failedSignIn = async (headers) => {
  const username = `nobody_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const r = await request(app).post('/api/admin/login').set(headers).send({ username, password: 'wrong-password' });
  expect(r.statusCode).toBe(401);
  return auditEntry('login_failed', username);
};

let ownerToken;
beforeAll(async () => {
  await connectDb();
  ownerToken = await getOwnerToken(request, app);
});
afterEach(onShopWifi);
afterAll(async () => {
  if (savedRender !== undefined) process.env.RENDER = savedRender;
  if (client) await client.close();
});

describe('On the live host', () => {
  beforeEach(onRender);

  it.each(Object.keys(realLimiters()))('%s counts each visitor once, whichever machine carried them', async (name) => {
    const a = appWith(realLimiters()[name], 401); // shopper sign-in only counts wrong tries
    const one = freshIp(), two = freshIp();
    const first = left(await hit(a, viaCloudflare(one)));
    expect(left(await hit(a, viaCloudflare(one)))).toBe(first - 1);
    expect(left(await hit(a, viaCloudflare(two)))).toBe(first);
    expect(left(await hit(a, viaCloudflare(one)))).toBe(Math.max(0, first - 2));
  });

  it('the whole API shares one count per visitor', async () => {
    const one = freshIp(), two = freshIp();
    const ask = async (ip) => left(await request(app).get('/api/none-such').set(viaCloudflare(ip)));
    const first = await ask(one);
    expect(await ask(one)).toBe(first - 1);
    expect(await ask(two)).toBe(first);
    expect(await ask(one)).toBe(first - 2);
  });

  it('one visitor is stopped at the sign-in limit and the next one is not', async () => {
    const a = appWith(realLimiters().authLimiter);
    const one = freshIp();
    for (let i = 0; i < 20; i++) expect((await hit(a, viaCloudflare(one))).statusCode).toBe(200);
    expect((await hit(a, viaCloudflare(one))).statusCode).toBe(429);
    expect((await hit(a, viaCloudflare(freshIp()))).statusCode).toBe(200);
  });

  it('the audit log keeps the real address', async () => {
    const ip = freshIp();
    expect((await failedSignIn(viaCloudflare(ip))).ip).toBe(ip);
  });

  it('a price change on an M-Pesa till sale keeps the address and who did it', async () => {
    const ip = freshIp();
    const name = `VIP-Item ${Date.now()}`;
    const made = await request(app).post('/api/admin/products').set(bearer(ownerToken)).send({ name, price: 300, buyingPrice: 200, stock: 5, image: [] });
    // Not a real phone number, so no payment is ever asked for.
    await request(app).post('/api/mpesa/stk-push').set({ ...bearer(ownerToken), ...viaCloudflare(ip) })
      .send({ phone: '12', saleDraft: { items: [{ productId: made.body.productId, name, price: 250, qty: 1 }] } });
    const entry = await auditEntry('sale_price_override', name);
    expect(entry.ip).toBe(ip);
    expect(entry.byRole).toBe('owner');
  });

  it('falls back to req.ip when the header is missing or not an address', () => {
    expect(visitorIp({ headers: {}, ip: '172.68.1.7' })).toBe('172.68.1.7');
    expect(visitorIp({ headers: { 'cf-connecting-ip': 'hello' }, ip: '172.68.1.7' })).toBe('172.68.1.7');
    expect(visitorIp({ headers: { 'cf-connecting-ip': '41.90.1.1, 41.90.1.2' }, ip: '172.68.1.7' })).toBe('172.68.1.7');
  });

  it('counts one IPv6 home as one visitor', () => {
    const key = (ip) => visitorKey({ headers: { 'cf-connecting-ip': ip } });
    expect(key('2c0f:fe38:2100:aa01::1')).toBe(key('2c0f:fe38:2100:aa02::9'));
    expect(key('2c0f:fe38:2100:aa01::1')).not.toBe(key('2c0f:fe38:2200:aa01::1'));
  });
});

describe('Straight to the server (shop Wi-Fi, dev PC)', () => {
  beforeEach(onShopWifi);

  it('made-up headers do not dodge the sign-in limit', async () => {
    const a = appWith(realLimiters().authLimiter);
    for (let i = 0; i < 20; i++) expect((await hit(a, viaCloudflare(freshIp()))).statusCode).toBe(200);
    expect((await hit(a, viaCloudflare(freshIp()))).statusCode).toBe(429);
    expect((await hit(a, { 'x-forwarded-for': freshIp() })).statusCode).toBe(429);
    expect((await hit(a)).statusCode).toBe(429);
  });

  it('made-up headers do not reach the audit log', async () => {
    const entry = await failedSignIn(viaCloudflare(freshIp()));
    expect(['127.0.0.1', '::1']).toContain(entry.ip);
  });

  it('two devices on the Wi-Fi are counted apart', () => {
    const key = (remoteAddress) => visitorKey({ headers: {}, socket: { remoteAddress } });
    expect(key('::ffff:192.168.1.20')).toBe('192.168.1.20');
    expect(key('::ffff:192.168.1.20')).not.toBe(key('::ffff:192.168.1.21'));
  });
});
