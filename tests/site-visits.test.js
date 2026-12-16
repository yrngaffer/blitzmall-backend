// Visitor log for the RedMan website
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { col } = require('../lib/db');
const { readDevice, shortIp } = require('../lib/siteVisits');
const { purgeOldPersonalData } = require('../lib/privacy');
const { getOwnerToken, customerToken, bearer } = require('./helpers');

const SITE = 'https://redmanstores.github.io';
const TECNO = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0';

const post = (body, { ip = '197.136.10.20', ua = TECNO, origin = SITE } = {}) => {
  const r = request(app).post('/api/site/visit').set('Content-Type', 'text/plain;charset=UTF-8').set('User-Agent', ua).set('CF-Connecting-IP', ip);
  if (origin) r.set('Origin', origin);
  return r.send(typeof body === 'string' ? body : JSON.stringify(body));
};
const wait = (ms) => new Promise(r => setTimeout(r, ms));

// The visitor's address is only read from Cloudflare's header on the live host.
const savedRender = process.env.RENDER;
let owner, realFetch, asked;
beforeAll(async () => {
  process.env.RENDER = 'true';
  await connectDb();
  owner = await getOwnerToken(request, app);
  realFetch = global.fetch;
});
beforeEach(async () => {
  await col.site_visits.deleteMany({});
  asked = [];
  global.fetch = async (url) => {
    asked.push(String(url));
    return { ok: true, json: async () => ({ country: 'Kenya', region: 'Nairobi County', city: 'Nairobi', organization_name: 'Safaricom Limited', accuracy: 100 }) };
  };
});
afterAll(async () => {
  if (savedRender === undefined) delete process.env.RENDER; else process.env.RENDER = savedRender;
  global.fetch = realFetch;
  await col.site_visits.deleteMany({});
  try { await client.close(); } catch (e) {}
});

describe('saving a visit', () => {
  it('keeps the time, device, address and place', async () => {
    expect((await post({ page: '/', screen: '360x800', lang: 'en-KE', model: 'TECNO KG5', os: '12.0.0', ref: 'https://www.google.com/' })).status).toBe(204);
    await wait(50);
    const [v] = await col.site_visits.find({}).toArray();
    expect(v.ip).toBe('197.136.10.20');
    expect(v.device).toEqual({ kind: 'Phone', model: 'TECNO KG5', os: 'Android 12', browser: 'Chrome 140' });
    expect(v.screen).toBe('360x800');
    expect(v.ref).toBe('google.com');
    expect(v.place).toMatchObject({ country: 'Kenya', town: 'Nairobi', network: 'Safaricom Limited', km: 100 });
    expect(Math.abs(Date.now() - new Date(v.createdAt))).toBeLessThan(5000);
    expect(asked).toEqual(['https://get.geojs.io/v1/ip/geo/197.136.10.0.json']); // never the full address
  });

  it('joins pages and presses into one visit, and splits after half an hour', async () => {
    await Promise.all([post({ page: '/', from: 'receipt' }), post({ what: 'whatsapp' }), post({ page: '/cv.html' })]);
    let rows = await col.site_visits.find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].steps).toHaveLength(3);
    await col.site_visits.updateOne({ _id: rows[0]._id }, { $set: { lastAt: new Date(Date.now() - 31 * 60000) } });
    await post({ page: '/' });
    expect(await col.site_visits.countDocuments({})).toBe(2);
    await post({ page: '/' }, { ua: WIN });
    expect(await col.site_visits.countDocuments({})).toBe(3);
  });

  it('refuses other sites, robots and junk', async () => {
    expect((await post({ page: '/' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ page: '/' }, { origin: null })).status).toBe(403);
    expect((await post('not json')).status).toBe(400);
    await post({ page: '/' }, { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
    expect(await col.site_visits.countDocuments({})).toBe(0);
    await post({ page: { $gt: '' }, screen: '<b>', from: '../x', model: 'x'.repeat(500) });
    const [v] = await col.site_visits.find({}).toArray();
    expect(v.screen).toBe('');
    expect(v.from).toBe('');
    expect(v.device.model).toHaveLength(60);
    expect(typeof v.steps[0].page).toBe('string');
  });

  it('is deleted after 90 days', async () => {
    await post({ page: '/' });
    await post({ page: '/' }, { ip: '197.136.10.99' });
    await col.site_visits.updateOne({ ip: '197.136.10.99' }, { $set: { createdAt: new Date(Date.now() - 91 * 86400000) } });
    await purgeOldPersonalData();
    expect((await col.site_visits.find({}).toArray()).map(v => v.ip)).toEqual(['197.136.10.20']);
  });
});

describe('reading the list', () => {
  it('is for the owner only', async () => {
    expect((await request(app).get('/api/admin/site-visits')).status).toBe(401);
    const shopper = await customerToken(request, app, '0712009944');
    expect([401, 403]).toContain((await request(app).get('/api/admin/site-visits').set(bearer(shopper))).status);
    const name = 'visits_mgr_' + Date.now();
    await request(app).post('/api/admin/users').set(bearer(owner)).send({ username: name, password: 'secure123', name: 'M', role: 'manager', permissions: ['visitors', 'records'], currentPassword: 'secure123' });
    const m = await request(app).post('/api/admin/login').send({ username: name, password: 'secure123' });
    expect(m.body.token).toBeTruthy();
    expect((await request(app).get('/api/admin/site-visits').set(bearer(m.body.token))).status).toBe(403);
  });

  it('adds up people, devices, pages and presses', async () => {
    await post({ page: '/' }); await post({ page: '/' }); await post({ what: 'whatsapp' });
    await post({ page: '/', from: 'status' }, { ip: '41.90.1.2', ua: WIN });
    await wait(50);
    const r = await request(app).get('/api/admin/site-visits?days=7').set(bearer(owner)).set('CF-Connecting-IP', '41.90.1.2');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ visits: 2, people: 2, today: 2, keepDays: 90 });
    expect(r.body.devices).toEqual(expect.arrayContaining([{ name: 'Phone', count: 1 }, { name: 'Computer', count: 1 }]));
    expect(r.body.pages).toEqual([{ name: '/', count: 2 }]);
    expect(r.body.pressed).toEqual([{ name: 'whatsapp', count: 1 }]);
    expect(r.body.list.find(v => v.ip === '41.90.1.2').you).toBe(true);
    expect(r.body.list.find(v => v.ip !== '41.90.1.2').you).toBe(false);
    expect(r.body.list[0].key).toBeUndefined();
  });

  it('lets the owner delete one visitor and leaves the others', async () => {
    await post({ page: '/' });
    await post({ page: '/' }, { ip: '41.90.1.2' });
    const { body } = await request(app).get('/api/admin/site-visits').set(bearer(owner));
    const id = body.list.find(v => v.ip === '41.90.1.2')._id;
    expect((await request(app).delete('/api/admin/site-visits/' + id)).status).toBe(401);
    expect((await request(app).delete('/api/admin/site-visits/' + id).set(bearer(owner))).body).toMatchObject({ success: true, deleted: 1 });
    expect((await col.site_visits.find({}).toArray()).map(v => v.ip)).toEqual(['197.136.10.20']);
  });
});

describe('working out the device', () => {
  const ios = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
  it.each([
    [ios, {}, { kind: 'Phone', model: 'iPhone', os: 'iOS 17.5', browser: 'Safari 17' }],
    [mac, {}, { kind: 'Computer', model: '', os: 'macOS', browser: 'Safari 17' }],
    [mac, { touch: 5 }, { kind: 'Tablet', model: 'iPad', os: 'iPadOS', browser: 'Safari 17' }],
    [WIN, { os: '15.0.0' }, { kind: 'Computer', model: '', os: 'Windows 11', browser: 'Edge 140' }],
    [WIN, {}, { kind: 'Computer', model: '', os: 'Windows 10 or 11', browser: 'Edge 140' }],
    [TECNO, {}, { kind: 'Phone', model: '', os: 'Android', browser: 'Chrome 140' }],
    ['Mozilla/5.0 (Linux; Android 11; itel A662L) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0 Mobile Safari/537.36', {}, { kind: 'Phone', model: 'itel A662L', os: 'Android 11', browser: 'Chrome 99' }],
    ['Mozilla/5.0 (Linux; U; Android 8.1.0; en-us; Infinix X5516 Build/O11019) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/60 Mobile Safari/537.36 OPR/55.2', {}, { kind: 'Phone', model: 'Infinix X5516', os: 'Android 8.1.0', browser: 'Opera 55' }],
    ['Mozilla/5.0 (Linux; Android 13; SM-T225) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0 Safari/537.36', {}, { kind: 'Tablet', model: 'SM-T225', os: 'Android 13', browser: 'Samsung Internet 23' }]
  ])('%s', (ua, hint, out) => expect(readDevice(ua, hint)).toEqual(out));

  it('shortens addresses and skips private ones', () => {
    expect(shortIp('41.90.17.203')).toBe('41.90.17.0');
    expect(shortIp('2c0f:fe38:2100:abcd::1')).toBe('2c0f:fe38:2100::');
    for (const ip of ['127.0.0.1', '10.1.1.1', '192.168.1.5', '100.64.0.1', '::1', 'fe80::1', '']) expect(shortIp(ip)).toBe('');
  });
});
