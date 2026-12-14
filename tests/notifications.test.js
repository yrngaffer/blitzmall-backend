const request = require('supertest');

// Configure env BEFORE importing the server so connectDb() targets a
// dedicated test database (never the real shop DB).
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';
// Never reach the real FCM from tests — every push stays on the in-app feed.
delete process.env.FCM_SERVICE_ACCOUNT_JSON;

const { app, connectDb, client } = require('../server');
const { getOwnerToken, customerToken, bearer, REAUTH } = require('./helpers');
const notif = require('../lib/notifications');
const expiry = require('../lib/expiry');
const { col } = require('../lib/db');
const { notifyStaffAlerts } = notif;

// Unique 10-digit phone per call so a prior test run's data can never
// interfere with a later run.
let seq = 7000;
const freshPhone = () => { seq += 11; return '07' + String(Date.now() + seq * 7919 + Math.floor(Math.random() * 1e8)).slice(-8); };
// A real-looking (non-MOCK_, > 20 chars) FCM token.
const fakeToken = (tag) => `fcm-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}-abcdefghijklmnop`;
// 10:00 shop time on today's date (+ offsetDays): inside shop hours, so the
// expiry alerts are deterministic whatever time of day the suite runs.
const tenAm = (offsetDays = 0, hour = 10) => { const d = new Date(); d.setDate(d.getDate() + offsetDays); d.setHours(hour, 0, 0, 0); return d; };

let ownerToken = null;
const auth = () => ({ Authorization: 'Bearer ' + ownerToken });

// A signed-in staff account → { username, tok }.
let staffSeq = 0;
async function newStaff(role = 'cashier', permissions = ['sales']) {
  staffSeq += 1;
  const username = `notif_${role}_${Date.now()}_${staffSeq}`;
  const created = await request(app).post('/api/admin/users').set(auth())
    .send({ username, password: 'pass12345', name: 'Notif ' + role, role, permissions, ...REAUTH });
  expect(created.body.success).toBe(true);
  const login = await request(app).post('/api/admin/login').send({ username, password: 'pass12345' });
  expect(login.body.token).toBeTruthy();
  return { username, tok: bearer(login.body.token) };
}
async function newCustomer(name = 'Push Tester') {
  const phone = freshPhone();
  return { phone, tok: bearer(await customerToken(request, app, phone, name)) };
}
const reg = (tok, body) => request(app).post('/api/notifications/register').set(tok).send({ platform: 'android', ...body });
const unreg = (tok, body) => request(app).post('/api/notifications/unregister').set(tok).send(body);

// Run the stock sweep against a private products collection so the shared
// test DB's leftovers (earlier runs, other files) can't change which names a
// sweep lists. Only mock calls run inside `fn` (no HTTP), so no timer-driven
// sweep can slip in while the handle is swapped.
async function withIsolatedProducts(fn) {
  const real = col.products;
  const temp = col.db.collection('products_alert_test');
  await temp.deleteMany({});
  col.products = temp;
  try { return await fn(temp); } finally { col.products = real; await temp.deleteMany({}); }
}
const adminEventsSince = async (since) =>
  (await col.notifications_feed.find({ audience: 'admin', createdAt: { $gte: since } }).toArray());

beforeAll(async () => {
  await connectDb();
  ownerToken = await getOwnerToken(request, app);
});

afterAll(async () => {
  if (client) await client.close();
});

describe('Customer test push endpoint', () => {
  it('sends a test push to a known customer and lands in their feed', async () => {
    const phone = freshPhone();
    // A customer record exists as soon as they place an order.
    const prod = await request(app)
      .post('/api/admin/products')
      .set(auth())
      .send({ name: 'Notif Test Milk', price: 100, buyingPrice: 60, stock: 20, image: [] });
    expect(prod.body.success).toBe(true);

    const tok = bearer(await customerToken(request, app, phone, 'Push Tester'));
    await request(app).post('/api/orders').set(tok).send({
      customerId: phone,
      customerName: 'Push Tester',
      items: [{ _id: prod.body.productId, name: 'Notif Test Milk', quantity: 1 }]
    });

    const since = new Date(Date.now() - 1000).toISOString(); // 1s back: never miss same-ms writes
    const r = await request(app)
      .post('/api/notifications/test')
      .set(tok)
      .send({ platform: 'web' });
    expect(r.statusCode).toBe(200);
    expect(r.body.success).toBe(true);

    // The test push also wrote a customer feed event the PC app can poll.
    const feed = await request(app).get(`/api/notifications/feed?phone=${phone}&since=${encodeURIComponent(since)}`).set(tok);
    expect(feed.statusCode).toBe(200);
    const hit = (feed.body || []).find(e => e && /test notification/i.test(String(e.title)));
    expect(hit).toBeTruthy();
  });

  it('refuses a test push without a customer session (a phone number is not enough)', async () => {
    const r = await request(app)
      .post('/api/notifications/test')
      .send({ phone: '07000000000' });
    expect(r.statusCode).toBe(401);
  });

  it('reports devices / sent / thisDevice and a readable message', async () => {
    const c = await newCustomer();
    // No device yet.
    let r = await request(app).post('/api/notifications/test').set(c.tok).send({});
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ success: true, sent: 0, failed: 0, devices: 0, thisDevice: null });
    expect(r.body.message).toMatch(/no device is registered/i);

    const T = fakeToken('test-ep');
    await reg(c.tok, { token: T });
    r = await request(app).post('/api/notifications/test').set(c.tok).send({ token: T });
    expect(r.body).toMatchObject({ success: true, sent: 0, devices: 1, thisDevice: true });
    // FCM isn't configured in tests, so nothing can be delivered — and it says so.
    expect(r.body.message).toMatch(/couldn't reach your device/i);

    r = await request(app).post('/api/notifications/test').set(c.tok).send({ token: fakeToken('not-mine') });
    expect(r.body.thisDevice).toBe(false);
  });
});

describe('Staff test push endpoint', () => {
  it('sends a test push to a signed-in staff account and refuses anonymous callers', async () => {
    const uname = 'notiftest_staff_' + Date.now();
    const created = await request(app)
      .post('/api/admin/users')
      .set(auth())
      .send({ username: uname, password: 'pass12345', name: 'Notif Staff', role: 'cashier', permissions: ['sales'], ...REAUTH });
    expect(created.body.success).toBe(true);

    const login = await request(app).post('/api/admin/login').send({ username: uname, password: 'pass12345' });
    const good = await request(app)
      .post('/api/notifications/test')
      .set(bearer(login.body.token))
      .send({ role: 'staff' });
    expect(good.statusCode).toBe(200);
    expect(good.body.success).toBe(true);
    expect(good.body).toMatchObject({ sent: 0, devices: 0, thisDevice: null });

    // A username alone no longer identifies a staff device.
    const bad = await request(app)
      .post('/api/notifications/test')
      .send({ role: 'staff', staffUsername: uname });
    expect(bad.statusCode).toBe(401);
  });
});

describe('Staff stock / expiry alert engine', () => {
  it('pushes an out-of-stock alert to the admin feed when a product hits 0', async () => {
    const name = 'NotifOut_' + Date.now();
    // Capture `since` BEFORE creating the product: the product hook fires the
    // alert sweep fire-and-forget, and the direct call below is a no-op once
    // that sweep has set the marker — so the event can be written at any point
    // after `since` (by the hook sweep or by us) and still be found.
    const since = new Date(Date.now() - 1000).toISOString();
    const prod = await request(app)
      .post('/api/admin/products')
      .set(auth())
      .send({ name, price: 100, buyingPrice: 60, stock: 0, image: [] });
    expect(prod.body.success).toBe(true);

    await notifyStaffAlerts(tenAm()); // deterministic — the fire-and-forget hook may already have fired too

    const feed = await request(app).get(`/api/notifications/feed?admin=1&since=${encodeURIComponent(since)}`);
    expect(feed.statusCode).toBe(200);
    // Still a plain array (shipped PC builds check Array.isArray), now with the
    // tab a clicked toast opens and the server's clock in a header.
    expect(Array.isArray(feed.body)).toBe(true);
    expect(isNaN(Date.parse(feed.headers['x-server-time']))).toBe(false);
    const hit = (feed.body || []).find(e => /out of stock/i.test(String(e.title)) && String(e.body).includes(name));
    expect(hit).toBeTruthy();
    expect(hit.tab).toBe('inventory');
    expect(hit).toHaveProperty('screen');
  });

  it('pushes an expiring-soon alert to the admin feed for a product expiring within the window', async () => {
    const name = 'NotifExp_' + Date.now();
    const now = tenAm();
    const in3Days = new Date(now.getTime() + 3 * 24 * 3600 * 1000).toISOString();
    const since = new Date(Date.now() - 1000).toISOString(); // before creation — see out-of-stock test
    const prod = await request(app)
      .post('/api/admin/products')
      .set(auth())
      .send({ name, price: 100, buyingPrice: 60, stock: 20, expiryDate: in3Days, image: [] });
    expect(prod.body.success).toBe(true);

    await notifyStaffAlerts(now);

    const feed = await request(app).get(`/api/notifications/feed?admin=1&since=${encodeURIComponent(since)}`);
    expect(feed.statusCode).toBe(200);
    const hit = (feed.body || []).find(e => /expiring soon/i.test(String(e.title)) && String(e.body).includes(name));
    expect(hit).toBeTruthy();
  });

  it('escalates expiry alerts 7 days → 3 days → tomorrow → expired, each exactly once', async () => {
    const t0 = new Date(Date.now() - 1000);
    const name = 'NotifStage_' + Date.now();
    const mine = async () => (await adminEventsSince(t0)).filter(e => String(e.body).includes(name));
    await withIsolatedProducts(async (products) => {
      // Stored the way the HQ saves a typed date: new Date('YYYY-MM-DD').
      await products.insertOne({ name, price: 50, stock: 12, expiryDate: new Date(expiry.todayKey(tenAm(7))) });

      let r = await notifyStaffAlerts(tenAm(0)); // 7 days left
      expect(r.expiring).toEqual([name]);
      let ev = await mine();
      expect(ev).toHaveLength(1);
      expect(ev[0].title).toMatch(/expiring soon/i);
      expect(ev[0].body).toContain(`${name} (7 days)`);
      expect(ev[0].tab).toBe('inventory');

      expect((await notifyStaffAlerts(tenAm(0))).expiring).toEqual([]); // same stage: silent
      expect((await notifyStaffAlerts(tenAm(2))).expiring).toEqual([]); // 5 days: still the 7-day stage

      r = await notifyStaffAlerts(tenAm(4)); // 3 days left
      expect(r.expiring).toEqual([name]);
      expect((await notifyStaffAlerts(tenAm(5))).expiring).toEqual([]); // 2 days: still the 3-day stage

      r = await notifyStaffAlerts(tenAm(6)); // tomorrow
      expect(r.expiring).toEqual([name]);
      expect((await notifyStaffAlerts(tenAm(6))).expiring).toEqual([]);

      // Expired overnight: no 3 a.m. push — it waits for shop hours.
      r = await notifyStaffAlerts(tenAm(8, 3));
      expect(r.expired).toEqual([]);
      r = await notifyStaffAlerts(tenAm(8));
      expect(r.expired).toEqual([name]);
      expect((await notifyStaffAlerts(tenAm(9))).expired).toEqual([]); // once only

      ev = await mine();
      expect(ev.map(e => e.title)).toEqual([
        expect.stringMatching(/expiring soon/i), expect.stringMatching(/expiring soon/i),
        expect.stringMatching(/expiring soon/i), expect.stringMatching(/expired/i)
      ]);
      expect(ev[1].body).toContain(`${name} (3 days)`);
      expect(ev[2].body).toContain(`${name} (tomorrow)`);
      expect(ev[3].title).toMatch(/remove from shelf/i);
    });
  });

  it('skips expiry alerts for sold-out items and alerts again after a restock', async () => {
    const name = 'NotifSoldOut_' + Date.now();
    await withIsolatedProducts(async (products) => {
      const { insertedId } = await products.insertOne({ name, price: 50, stock: 0, expiryDate: new Date(expiry.todayKey(tenAm(-1))) });
      let r = await notifyStaffAlerts(tenAm(0));
      expect(r.out).toEqual([name]);
      expect(r.expired).toEqual([]);
      expect((await products.findOne({ _id: insertedId })).expiryAlert || null).toBeNull();

      await products.updateOne({ _id: insertedId }, { $set: { stock: 6 } });
      r = await notifyStaffAlerts(tenAm(0));
      expect(r.expired).toEqual([name]); // back on the shelf — and it's expired
      const p = await products.findOne({ _id: insertedId });
      expect(p.alertedOutAt).toBeNull(); // restock ended the out-of-stock state
      expect(p.expiryAlert).toMatchObject({ stage: 'expired', rank: 5 });
    });
  });

  it('treats loose stock 0.75 as in stock (low, not out)', async () => {
    const name = 'NotifLoose_' + Date.now();
    await withIsolatedProducts(async (products) => {
      const { insertedId } = await products.insertOne({ name, price: 120, stock: 0.75 });
      const r = await notifyStaffAlerts(tenAm(0));
      expect(r.out).toEqual([]);
      expect(r.low).toEqual([name]);
      const p = await products.findOne({ _id: insertedId });
      expect(p.alertedOutAt || null).toBeNull();
      expect(p.alertedLowAt).toBeTruthy();
      // Markers are claimed once: a second sweep stays quiet.
      expect((await notifyStaffAlerts(tenAm(0))).low).toEqual([]);
    });
  });

  it('morning digest lists expired in-stock items, today/tomorrow, out and low counts', async () => {
    const t0 = new Date(Date.now() - 1000);
    const stamp = Date.now();
    await withIsolatedProducts(async (products) => {
      // Nothing to report → no push at all.
      expect(await notif.buildStockDigest(tenAm(0))).toBeNull();
      expect(await notif.sendMorningDigest(tenAm(0))).toEqual({ sent: 0, items: 0 });

      await products.insertMany([
        { name: `DigestOld_${stamp}`, stock: 3, expiryDate: new Date(expiry.todayKey(tenAm(-2))) },  // expired, on shelf (and low)
        { name: `DigestGone_${stamp}`, stock: 0, expiryDate: new Date(expiry.todayKey(tenAm(-2))) }, // expired but sold out
        { name: `DigestToday_${stamp}`, stock: 10, expiryDate: new Date(expiry.todayKey(tenAm(0))) },
        { name: `DigestFine_${stamp}`, stock: 40, expiryDate: new Date(expiry.todayKey(tenAm(30))) }
      ]);
      const digest = await notif.buildStockDigest(tenAm(0));
      expect(digest.expired).toEqual([`DigestOld_${stamp}`]);
      expect(digest.soon).toEqual([`DigestToday_${stamp}`]);
      expect(digest).toMatchObject({ outCount: 1, lowCount: 1, items: 4 });

      const r = await notif.sendMorningDigest(tenAm(0));
      expect(r.items).toBe(4);
      const ev = (await adminEventsSince(t0)).find(e => /morning stock check/i.test(e.title) && e.body.includes(`DigestOld_${stamp}`));
      expect(ev).toBeTruthy();
      expect(ev.body).toContain(`Expired on shelf: DigestOld_${stamp}`);
      expect(ev.body).toContain(`Expires today/tomorrow: DigestToday_${stamp}`);
      expect(ev.body).toContain('1 out of stock');
      expect(ev.body).not.toContain(`DigestGone_${stamp}`);
      expect(ev.tab).toBe('inventory');
    });
  });

  it('sends the welcome stock digest once per 12h, only to staff who look after stock', async () => {
    const keeper = await newStaff('cashier', ['sales', 'inventory']);
    const till = await newStaff('cashier', ['sales']);
    await withIsolatedProducts(async (products) => {
      await products.insertOne({ name: 'WelcomeOut_' + Date.now(), stock: 0 });
      expect(await notif.sendWelcomeDigest(till.username, tenAm(0))).toBe(false);
      expect(await notif.sendWelcomeDigest(keeper.username, tenAm(0))).toBe(true);
      expect(await notif.sendWelcomeDigest(keeper.username, tenAm(0, 15))).toBe(false); // 5h later
      expect(await notif.sendWelcomeDigest(keeper.username, tenAm(1))).toBe(true);      // next day
    });
  });
});

describe('Device registration — one doc per (token, kind)', () => {
  it('keeps BOTH docs when one phone token is registered as customer and as staff', async () => {
    const c = await newCustomer();
    const s = await newStaff();
    const T = fakeToken('shared');
    let r = await reg(c.tok, { token: T });
    expect(r.body).toMatchObject({ success: true, stored: true, kind: 'customer', offers: true, devices: 1 });
    r = await reg(s.tok, { token: T, role: 'staff' });
    expect(r.body).toMatchObject({ success: true, stored: true, kind: 'staff', devices: 1 });
    // The shop side re-registers on every launch — it must not evict the staff doc.
    r = await reg(c.tok, { token: T });
    expect(r.body.kind).toBe('customer');

    expect(await col.notification_tokens.countDocuments({ token: T })).toBe(2);
    const staffDoc = await col.notification_tokens.findOne({ token: T, role: 'staff' });
    expect(staffDoc).toMatchObject({ staffUser: s.username, staffRole: 'cashier' });
    const custDoc = await col.notification_tokens.findOne({ token: T, role: { $ne: 'staff' } });
    expect(notif.phoneKeys(c.phone)).toContain(custDoc.phone);
    expect(custDoc.role).toBeUndefined();
  });

  it('a token-less staff logout removes only the device THIS session registered (never a PC logout, never other phones)', async () => {
    const jwt = require('jsonwebtoken');
    const c = await newCustomer();
    const s = await newStaff();
    // Three separate sign-ins of the same staff member: phone A, phone B, and
    // the shop PC (which never registers a push token).
    const decoded = jwt.decode(s.tok.Authorization.slice(7));
    const session = (ago) => {
      const { exp, iat, ...claims } = decoded;
      return bearer(jwt.sign({ ...claims, iat: iat - ago }, process.env.JWT_SECRET, { algorithm: 'HS256' }));
    };
    const phoneA = s.tok, phoneB = session(60), pc = session(120);
    const T1 = fakeToken('s1'), T2 = fakeToken('s2');
    await reg(c.tok, { token: T1 });
    await reg(phoneA, { token: T1, role: 'staff' });
    await reg(phoneB, { token: T2, role: 'staff' });
    const staffDocs = () => col.notification_tokens.countDocuments({ role: 'staff', staffUser: s.username });
    expect(await staffDocs()).toBe(2);

    let r = await unreg(pc, { role: 'staff' }); // PC logout: no push token, never registered
    expect(r.body).toMatchObject({ success: true, removed: 0 });
    expect(await staffDocs()).toBe(2);

    r = await unreg(phoneA, { role: 'staff' }); // an older app on phone A logs out without its token
    expect(r.body.removed).toBe(1);
    expect(await col.notification_tokens.findOne({ token: T1, role: 'staff' })).toBeNull();
    expect(await col.notification_tokens.findOne({ token: T1, role: { $ne: 'staff' } })).toBeTruthy(); // customer side untouched
    expect(await col.notification_tokens.findOne({ token: T2, role: 'staff' })).toBeTruthy();       // phone B keeps its alerts

    await reg(phoneA, { token: T1, role: 'staff' });
    r = await unreg(phoneB, { role: 'staff', token: T2 }); // a new app logs out with its token
    expect(r.body.removed).toBe(1);
    expect(await col.notification_tokens.findOne({ token: T1, role: 'staff' })).toBeTruthy();

    r = await unreg(phoneA, { role: 'staff', all: true });
    expect(r.body.removed).toBe(1);
    expect(await staffDocs()).toBe(0);
  });

  it('customer unregister never touches the staff doc of the same token', async () => {
    const c = await newCustomer();
    const s = await newStaff();
    const T = fakeToken('cu');
    await reg(c.tok, { token: T });
    await reg(s.tok, { token: T, role: 'staff' });
    const r = await unreg(c.tok, { token: T });
    expect(r.body).toMatchObject({ success: true, removed: 1 });
    expect(await col.notification_tokens.findOne({ token: T, role: 'staff' })).toBeTruthy();
    expect(await col.notification_tokens.findOne({ token: T, role: { $ne: 'staff' } })).toBeNull();
  });

  it('keeps the "Deals & offers" choice and leaves opted-out devices out of marketing pushes', async () => {
    const c = await newCustomer();
    const T = fakeToken('offers');
    let r = await reg(c.tok, { token: T });
    expect(r.body.offers).toBe(true);
    r = await reg(c.tok, { token: T, offers: false });
    expect(r.body.offers).toBe(false);
    r = await reg(c.tok, { token: T }); // a plain re-register keeps the choice
    expect(r.body.offers).toBe(false);

    const marketing = await notif.customerTokenDocs({ marketing: true });
    expect(marketing.some(d => d.token === T)).toBe(false);
    expect(marketing.every(d => d.role !== 'staff')).toBe(true);
    // Order updates still reach the phone.
    expect((await notif.customerTokenDocs({ phone: c.phone })).some(d => d.token === T)).toBe(true);

    r = await reg(c.tok, { token: T, offers: true });
    expect(r.body.offers).toBe(true);
    expect((await notif.customerTokenDocs({ marketing: true })).some(d => d.token === T)).toBe(true);
  });

  it('previousToken removes the rotated token (customer and staff)', async () => {
    const c = await newCustomer();
    const oldT = fakeToken('old'), newT = fakeToken('new');
    await reg(c.tok, { token: oldT, offers: false });
    let r = await reg(c.tok, { token: newT, previousToken: oldT });
    expect(r.body).toMatchObject({ kind: 'customer', offers: false, devices: 1 }); // the choice follows the device
    expect(await col.notification_tokens.findOne({ token: oldT })).toBeNull();
    expect(await col.notification_tokens.findOne({ token: newT })).toBeTruthy();

    const s = await newStaff();
    const sOld = fakeToken('sold'), sNew = fakeToken('snew');
    await reg(s.tok, { token: sOld, role: 'staff' });
    r = await reg(s.tok, { token: sNew, role: 'staff', previousToken: sOld });
    expect(r.body).toMatchObject({ kind: 'staff', devices: 1 });
    expect(await col.notification_tokens.findOne({ token: sOld, role: 'staff' })).toBeNull();
  });

  it('check endpoint says whether THIS device is registered for the caller', async () => {
    const c = await newCustomer();
    const T = fakeToken('check');
    await reg(c.tok, { token: T, offers: false });
    let r = await request(app).post('/api/notifications/check').set(c.tok).send({ token: T });
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({ registered: true, offers: false, devices: 1 });
    r = await request(app).post('/api/notifications/check').set(c.tok).send({ token: fakeToken('other') });
    expect(r.body).toMatchObject({ registered: false, devices: 1 });

    // The same token is NOT registered for staff until the HQ registers it.
    const s = await newStaff();
    r = await request(app).post('/api/notifications/check').set(s.tok).send({ token: T, role: 'staff' });
    expect(r.body).toEqual({ registered: false, devices: 0 });
    await reg(s.tok, { token: T, role: 'staff' });
    r = await request(app).post('/api/notifications/check').set(s.tok).send({ token: T, role: 'staff' });
    expect(r.body).toEqual({ registered: true, devices: 1 });

    r = await request(app).post('/api/notifications/check').send({ token: T });
    expect(r.statusCode).toBe(401);
  });

  it('staff alerts follow the CURRENT account: permission-scoped, deleted users skipped', async () => {
    const keeper = await newStaff('cashier', ['sales', 'inventory']);
    const till = await newStaff('cashier', ['sales']);
    const tKeeper = fakeToken('keeper'), tTill = fakeToken('till'), tGhost = fakeToken('ghost');
    await reg(keeper.tok, { token: tKeeper, role: 'staff' });
    await reg(till.tok, { token: tTill, role: 'staff' });
    await col.notification_tokens.insertOne({ token: tGhost, role: 'staff', staffUser: 'ghost_' + Date.now(), staffRole: 'owner', platform: 'android', updatedAt: new Date() });

    const inv = (await notif.staffTokenDocs({ perm: 'inventory' })).map(d => d.token);
    expect(inv).toContain(tKeeper);
    expect(inv).not.toContain(tTill);
    expect(inv).not.toContain(tGhost);
    const all = (await notif.staffTokenDocs({})).map(d => d.token);
    expect(all).toEqual(expect.arrayContaining([tKeeper, tTill]));
    expect(all).not.toContain(tGhost);
    expect((await notif.staffTokenDocs({ ownersOnly: true })).map(d => d.token)).not.toContain(tKeeper);
    expect((await notif.staffTokenDocs({ username: till.username })).map(d => d.token)).toEqual([tTill]);
    await col.notification_tokens.deleteMany({ token: tGhost });
  });
});

describe('Device token hygiene', () => {
  const { sendToTokens } = require('../lib/notifications');

  it('does not store placeholder MOCK_ tokens from old app builds', async () => {
    const phone = freshPhone();
    const tok = bearer(await customerToken(request, app, phone, 'Mock Token'));
    const mock = 'MOCK_NATIVE_TOKEN_' + phone + '_' + Date.now();
    const r = await request(app).post('/api/notifications/register').set(tok).send({ token: mock, platform: 'android' });
    expect(r.statusCode).toBe(200);
    expect(r.body.stored).toBe(false);
    expect(await col.notification_tokens.findOne({ token: mock })).toBeNull();
  });

  it('stores a real-looking token and purges placeholder tokens at send time', async () => {
    const phone = freshPhone();
    const tok = bearer(await customerToken(request, app, phone, 'Real Token'));
    const real = 'fcm-real-token-' + Date.now() + '-abcdefghijklmnop';
    const r = await request(app).post('/api/notifications/register').set(tok).send({ token: real, platform: 'android' });
    expect(r.body.success).toBe(true);
    expect(await col.notification_tokens.findOne({ token: real })).toBeTruthy();

    const junk = 'MOCK_WEB_TOKEN_' + phone + '_' + Date.now();
    await col.notification_tokens.insertOne({ phone, token: junk, platform: 'web', updatedAt: new Date() });
    await sendToTokens([junk], 'Hi', 'There');
    expect(await col.notification_tokens.findOne({ token: junk })).toBeNull();
    await col.notification_tokens.deleteMany({ token: real });
  });

  it('classifies dead tokens: only real "gone" errors, never a whole-batch credential failure', () => {
    const { isDeadTokenError } = notif;
    expect(isDeadTokenError({ code: 'messaging/registration-token-not-registered' }, false)).toBe(true);
    expect(isDeadTokenError({ code: 'messaging/invalid-registration-token' }, false)).toBe(true);
    expect(isDeadTokenError({ code: 'messaging/invalid-argument', message: 'The registration token is not a valid FCM registration token' }, false)).toBe(true);
    expect(isDeadTokenError({ code: 'messaging/invalid-argument', message: 'Invalid TTL' }, false)).toBe(false);
    expect(isDeadTokenError({ code: 'messaging/mismatched-credential' }, false)).toBe(true);
    expect(isDeadTokenError({ code: 'messaging/mismatched-credential' }, true)).toBe(false);
    expect(isDeadTokenError({ code: 'messaging/internal-error' }, false)).toBe(false);
  });
});

describe('Push helpers', () => {
  it('phoneKeys covers every stored form of a Kenyan number', () => {
    const want = ['0712345678', '254712345678', '712345678'];
    expect(notif.phoneKeys('0712345678').sort()).toEqual([...want].sort());
    expect(notif.phoneKeys('+254 712 345 678').sort()).toEqual([...want].sort());
    expect(notif.phoneKeys('712345678').sort()).toEqual([...want].sort());
    expect(notif.phoneKeys('12345')).toEqual(['12345']);
    expect(notif.phoneKeys('')).toEqual([]);
    expect(notif.phoneKeys(null)).toEqual([]);
  });

  it('buildMessage sets ttl, tag, the status-bar icon and a deep link', () => {
    const m = notif.buildMessage('Hi', 'There', { screen: 'orders', n: 5 }, { ttlSec: 3600, tag: 'order-1' });
    expect(m.notification).toEqual({ title: 'Hi', body: 'There' });
    expect(m.data).toMatchObject({ screen: 'orders', n: '5', title: 'Hi', body: 'There' });
    expect(m.android.ttl).toBe(3600 * 1000);
    expect(m.android.notification).toMatchObject({ tag: 'order-1', color: '#ff7a1a', icon: 'ic_stat_blitzmall', channelId: 'blitzmall_alerts' });
    expect(m.webpush.headers.TTL).toBe('3600');
    expect(m.webpush.notification.tag).toBe('order-1');
    expect(m.webpush.fcmOptions.link).toMatch(/\/\?screen=orders$/);
    const plain = notif.buildMessage('A', 'B');
    expect(plain.android.ttl).toBeUndefined();
    expect(plain.android.notification.icon).toBe('ic_stat_blitzmall');
    expect(plain.webpush.fcmOptions.link).toMatch(/\/$/);
  });

  it('inShopHours compares HH:MM in shop time', () => {
    expect(notif.inShopHours(tenAm(0, 6))).toBe(false);
    expect(notif.inShopHours(tenAm(0, 7))).toBe(true);
    expect(notif.inShopHours(tenAm(0, 20))).toBe(true);
    expect(notif.inShopHours(tenAm(0, 21))).toBe(false);
    expect(notif.inShopHours(tenAm(0, 23), '22:00', '06:00')).toBe(true);
  });

  it('expiry helpers count calendar days and escalate stages', () => {
    const now = tenAm(0);
    expect(expiry.daysLeft(new Date(expiry.todayKey(now)), now)).toBe(0);
    expect(expiry.daysLeft(expiry.todayKey(tenAm(1)), now)).toBe(1);
    expect(expiry.daysLeft(new Date(expiry.todayKey(tenAm(-1))), now)).toBe(-1);
    expect(expiry.daysLeft(null, now)).toBeNull();
    expect(expiry.daysLeft('not a date', now)).toBeNull();
    expect([-1, 0, 1, 2, 3, 7, 8].map(d => (expiry.expiryStage(d) || {}).stage))
      .toEqual(['expired', 'today', 'tomorrow', '3d', '3d', '7d', undefined]);
    expect([-2, 0, 1, 3].map(expiry.stageLabel)).toEqual(['expired', 'today', 'tomorrow', '3 days']);
  });
});

describe('Push status', () => {
  it('reports device counts and the last send result without PII', async () => {
    const r = await request(app).get('/api/notifications/status');
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ serverFcmConfigured: false, fcmProjectId: null, lastSendError: null });
    for (const k of ['registeredTokens', 'staffDevices', 'customerDevices']) expect(typeof r.body[k]).toBe('number');
    expect(r.body).toHaveProperty('lastSendOkAt');
    expect(r.body.registeredTokens).toBeLessThanOrEqual(r.body.staffDevices + r.body.customerDevices);
    expect(JSON.stringify(r.body)).not.toMatch(/fcm-|07\d{8}/);
  });
});
