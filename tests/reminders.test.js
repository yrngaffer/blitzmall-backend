// Time-based pushes: the DB-claimed scheduler, pending-order / voucher /
// delivery-slot reminders, deal announcements and the new order triggers.
// Every check passes an explicit `now` (a fixed day in 2031, so nothing else
// in the shared test database falls inside the windows), and asserts on the
// notification feed, which is written for every push even without FCM.
const request = require('supertest');

// Configure env BEFORE importing the server so connectDb() targets a
// dedicated test database (never the real shop DB).
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { getOwnerToken } = require('./helpers');
const { col } = require('../lib/db');
const { runDueJobs } = require('../lib/scheduler');
const { escalatePendingOrders, remindExpiringVouchers, remindDeliverySlots } = require('../lib/reminders');
const { announceCoupon, announceFlashSale, scanDeals } = require('../lib/deals');
const { cancelOrderAndRestore, updateOrderStatus } = require('../lib/orders');
const { dailyReportTick } = require('../lib/dailyReport');
const { getSetting } = require('../lib/settings');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let T; // 2031-03-10 10:00 shop time — set after the server pinned TZ
const at = (ms) => new Date(T.getTime() + ms);
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

let seq = 0;
const uniq = (p) => `${p}_${Date.now()}_${++seq}`;
const freshPhone = () => '07' + String(Date.now() + (++seq) * 7919 + Math.floor(Math.random() * 1e6)).slice(-8);
const short = (id) => String(id).slice(-6);

const feed = async (filter) => col.notifications_feed.find(filter).toArray();
const adminFeed = async (needle) => (await feed({ audience: 'admin' })).filter(e => String(e.body).includes(needle));
const allFeed = async (needle) => (await feed({ audience: 'all' })).filter(e => String(e.body).includes(needle));
const phoneFeed = async (phone) => feed({ audience: 'customer', phone });
// Order-status pushes are fire-and-forget: wait (briefly) for the event to land.
async function eventually(read, ok, ms = 3000) {
  const end = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < end) { await new Promise(r => setTimeout(r, 50)); v = await read(); }
  return v;
}

const created = { products: [], orders: [], coupons: [] };
async function addOrder(fields) {
  const doc = {
    customerId: freshPhone(), customerName: 'Reminder Test', items: [], itemsTotal: 450, totalPrice: 450,
    walletApplied: 0, amountPaid: 0, paymentMethod: 'delivery', paymentStatus: 'pending', status: 'pending',
    deliveryLocation: 'Mall Area', deliveryFee: 0, discount: 0, createdAt: at(-15 * MIN), ...fields
  };
  const r = await col.orders.insertOne(doc);
  created.orders.push(r.insertedId);
  return { ...doc, _id: r.insertedId };
}
async function addProduct(fields) {
  const doc = { name: uniq('RemTest'), price: 100, buyingPrice: 60, stock: 10, category: 'Test', createdAt: new Date(), ...fields };
  const r = await col.products.insertOne(doc);
  created.products.push(r.insertedId);
  return { ...doc, _id: r.insertedId };
}
const SHARED_SETTINGS = ['job:pendingOrders', 'job:morningDigest', 'job:deals', 'deals:clearance', 'deals:count'];
let savedReportMarker = null;

beforeAll(async () => {
  await connectDb();
  await getOwnerToken(request, app); // the shared test DB needs its owner account
  T = new Date(2031, 2, 10, 10, 0, 0);
  savedReportMarker = await col.shop_settings.findOne({ _id: 'dailyReport_lastSent' });
});

beforeEach(async () => {
  await col.shop_settings.deleteMany({ _id: { $in: SHARED_SETTINGS } });
});

afterAll(async () => {
  try {
    await col.shop_settings.deleteMany({ _id: { $in: SHARED_SETTINGS } });
    for (const id of created.products) await col.products.deleteOne({ _id: id });
    for (const id of created.orders) await col.orders.deleteOne({ _id: id });
    for (const id of created.coupons) await col.coupons.deleteOne({ _id: id });
  } finally {
    if (client) await client.close();
  }
});

describe('Scheduler (lib/scheduler.js)', () => {
  it('claims an interval job once per interval, however often the timer fires', async () => {
    const only = ['pendingOrders']; // every 2 minutes
    expect((await runDueJobs({ now: T, source: 'test', only })).ran).toEqual(['pendingOrders']);
    expect((await runDueJobs({ now: T, source: 'test', only })).ran).toEqual([]); // a 2nd instance, same tick
    expect((await runDueJobs({ now: at(MIN), source: 'test', only })).ran).toEqual([]);
    expect((await runDueJobs({ now: at(2 * MIN), source: 'test', only })).ran).toEqual(['pendingOrders']);
    const doc = await col.shop_settings.findOne({ _id: 'job:pendingOrders' });
    expect(new Date(doc.lastRunAt).getTime()).toBe(at(2 * MIN).getTime());
    expect(doc.by).toBe('test');
  });

  it('runs a daily job once per shop day, after its time', async () => {
    const only = ['morningDigest']; // 07:30
    const day = new Date(2031, 2, 10);
    const tAt = (h, m) => { const d = new Date(day); d.setHours(h, m, 0, 0); return d; };
    expect((await runDueJobs({ now: tAt(7, 0), only })).ran).toEqual([]);
    expect((await runDueJobs({ now: tAt(7, 31), only })).ran).toEqual(['morningDigest']);
    expect((await runDueJobs({ now: tAt(9, 0), only })).ran).toEqual([]);
    const next = (h, m) => { const d = tAt(h, m); d.setDate(d.getDate() + 1); return d; };
    expect((await runDueJobs({ now: next(7, 45), only })).ran).toEqual(['morningDigest']);
  });

  it('skips a job outside its hours window without using up the claim', async () => {
    const only = ['deals']; // 08:00–20:00
    const early = new Date(2031, 2, 10, 7, 0, 0);
    expect((await runDueJobs({ now: early, only })).ran).toEqual([]);
    expect(await col.shop_settings.findOne({ _id: 'job:deals' })).toBeNull();
    expect((await runDueJobs({ now: T, only })).ran).toEqual(['deals']);
  });
});

describe('Pending-order escalation', () => {
  it('nudges staff once per order still pending after 10 minutes, then the owner at 30', async () => {
    const order = await addOrder({ createdAt: at(-15 * MIN) });
    const mpesaUnpaid = await addOrder({ paymentMethod: 'mpesa', paymentStatus: 'pending' });
    const laterSlot = await addOrder({ deliverySlot: { date: dayKey(at(DAY)), id: 'morning', label: 'Tomorrow 9am – 12pm', start: '09:00', end: '12:00' } });
    const tooNew = await addOrder({ createdAt: at(-5 * MIN) });

    await escalatePendingOrders(T);
    await escalatePendingOrders(at(2 * MIN)); // next tick: no repeat
    const hits = await adminFeed(`#${short(order._id)}`);
    expect(hits.length).toBe(1);
    expect(hits[0].title).toMatch(/still waiting/i);
    expect(hits[0].tab).toBe('orders');
    for (const o of [mpesaUnpaid, laterSlot, tooNew]) expect((await adminFeed(`#${short(o._id)}`)).length).toBe(0);

    await escalatePendingOrders(at(20 * MIN)); // 35 min old: owner level (owners only, no feed)
    const after = await col.orders.findOne({ _id: order._id });
    expect(after.staffRemindedAt).toBeTruthy();
    expect(after.ownerRemindedAt).toBeTruthy();
    expect((await adminFeed(`#${short(order._id)}`)).length).toBe(1);
  });

  it('stays quiet outside shop hours', async () => {
    const night = new Date(2031, 2, 10, 23, 0, 0);
    const order = await addOrder({ createdAt: new Date(night.getTime() - 20 * MIN) });
    const r = await escalatePendingOrders(night);
    expect(r.staff).toBe(0);
    expect((await col.orders.findOne({ _id: order._id })).staffRemindedAt).toBeUndefined();
  });
});

describe('Voucher reminders', () => {
  it('reminds the owner of an unused personal voucher once, within 24h of expiry', async () => {
    const phone = freshPhone();
    const code = uniq('VREM').toUpperCase();
    const soon = await col.coupons.insertOne({ code, type: 'fixed', value: 50, minPurchase: 0, maxUses: 1, usedCount: 0, usedBy: [], ownerPhone: phone, active: true, expiresAt: at(5 * HOUR).toISOString(), createdAt: new Date() });
    const later = await col.coupons.insertOne({ code: code + 'L', type: 'percent', value: 10, maxUses: 1, usedCount: 0, usedBy: [], ownerPhone: phone, active: true, expiresAt: at(30 * HOUR), createdAt: new Date() });
    const used = await col.coupons.insertOne({ code: code + 'U', type: 'fixed', value: 20, maxUses: 1, usedCount: 1, usedBy: [phone], ownerPhone: phone, active: true, expiresAt: at(3 * HOUR), createdAt: new Date() });
    created.coupons.push(soon.insertedId, later.insertedId, used.insertedId);

    await remindExpiringVouchers(T);
    await remindExpiringVouchers(at(HOUR));
    const mine = (await phoneFeed(phone)).filter(e => /voucher expires soon/i.test(e.title));
    expect(mine.length).toBe(1);
    expect(mine[0].body).toContain(code + ':');
    expect(mine[0].body).toMatch(/KES 50 off/);
    expect(mine[0].screen).toBe('rewards');
  });
});

describe('Delivery slot reminders', () => {
  it('tells staff and the customer once before today\'s slot', async () => {
    const label = `Late slot ${Date.now() % 1e6}`; // unique per run: the feed keeps 3 days of events
    const slot = { date: dayKey(T), id: 'late', label: `Today ${label}`, start: '10:45', end: '12:00' };
    const order = await addOrder({ deliverySlot: slot, createdAt: at(-2 * HOUR) });
    await remindDeliverySlots(at(-HOUR)); // 105 min before: too early for both
    expect((await phoneFeed(order.customerId)).length).toBe(0);
    await remindDeliverySlots(T);          // 45 min before: both
    await remindDeliverySlots(at(5 * MIN));
    const cust = (await phoneFeed(order.customerId)).filter(e => /delivery coming up/i.test(e.title));
    expect(cust.length).toBe(1);
    expect(cust[0].body).toContain(`today ${label}`);
    const staff = (await adminFeed(`today ${label}`)).filter(e => /slot starting soon/i.test(e.title));
    expect(staff.length).toBe(1);
    expect(staff[0].body).toMatch(/^1 order for/);
  });
});

describe('Deals (lib/deals.js)', () => {
  it('announces a flash sale exactly once, and never one that is out of stock or over', async () => {
    const p = await addProduct({ flashSale: true, flashSaleDiscount: 20, flashSaleExpires: at(3 * HOUR) });
    expect(await announceFlashSale(p, { now: T })).toBe(true);
    expect(await announceFlashSale(p, { now: at(MIN) })).toBe(false);
    expect(await announceFlashSale(await col.products.findOne({ _id: p._id }), { now: at(MIN) })).toBe(false);
    const hits = await allFeed(p.name);
    expect(hits.length).toBe(1);
    expect(hits[0].title).toMatch(/flash sale/i);
    expect(hits[0].body).toMatch(/20% off for the next 3h/);
    expect(hits[0].screen).toBe('offers');

    const soldOut = await addProduct({ stock: 0, flashSale: true, flashSaleDiscount: 30, flashSaleExpires: at(3 * HOUR) });
    const over = await addProduct({ flashSale: true, flashSaleDiscount: 30, flashSaleExpires: at(-MIN) });
    expect(await announceFlashSale(soldOut, { now: T })).toBe(false);
    expect(await announceFlashSale(over, { now: T })).toBe(false);
  });

  it('announces clearance once per product per day', async () => {
    const expiry = new Date(Date.UTC(T.getFullYear(), T.getMonth(), T.getDate() + 2)); // stored like the HQ does (00:00Z)
    const p = await addProduct({ stock: 4, expiryDate: expiry });
    const empty = await addProduct({ stock: 0, expiryDate: expiry });

    const r = await scanDeals(T);
    expect(r.clearance).toBeGreaterThan(0);
    await scanDeals(at(30 * MIN));
    await scanDeals(at(DAY)); // next day: already announced for this expiry date
    const hits = await allFeed(p.name);
    expect(hits.length).toBe(1);
    expect(hits[0].title).toMatch(/clearance/i);
    expect((await allFeed(empty.name)).length).toBe(0);
  });

  it('does not re-announce a flash sale that was running before this version (already pushed by the old code)', async () => {
    const old = await addProduct({ flashSale: true, flashSaleDiscount: 15, flashSaleExpires: at(5 * HOUR) }); // no start time, no marker
    await scanDeals(T);
    expect((await allFeed(old.name)).length).toBe(0);
    expect((await col.products.findOne({ _id: old._id })).flashAnnouncedFor).toBe(at(5 * HOUR).toISOString()); // marked as announced
  });

  it('caps automatic deal pushes at 4 per day', async () => {
    const ps = [];
    for (let i = 0; i < 6; i++) ps.push(await addProduct({ flashSale: true, flashSaleDiscount: 10 + i, flashSaleExpires: at(6 * HOUR), flashSaleStartedAt: at(-HOUR) }));
    await scanDeals(T);
    let announced = 0;
    for (const p of ps) announced += (await allFeed(p.name)).length;
    expect(announced).toBe(4);
    for (const p of ps) expect((await col.products.findOne({ _id: p._id })).flashAnnouncedFor).toBeTruthy(); // claims kept
  });
});

describe('Coupon announcements', () => {
  it('broadcasts a coupon only when the owner chose to announce it, and only once', async () => {
    const base = { minPurchase: 0, maxUses: 0, usedCount: 0, usedBy: [], active: true, expiresAt: at(3 * DAY), createdAt: new Date() };
    const add = async (fields) => {
      const doc = { ...base, code: uniq('ANN').toUpperCase(), type: 'percent', value: 10, ...fields };
      const r = await col.coupons.insertOne(doc);
      created.coupons.push(r.insertedId);
      return { ...doc, _id: r.insertedId };
    };
    const quiet = await add({ announce: false });
    const loud = await add({ announce: true, type: 'fixed', value: 50, minPurchase: 500 });
    const personal = await add({ announce: true, ownerPhone: freshPhone() });
    const expired = await add({ announce: true, expiresAt: at(-HOUR) });

    expect(await announceCoupon(quiet, { now: T })).toBe(false);
    expect(await announceCoupon(loud, { now: T })).toBe(true);
    expect(await announceCoupon(loud, { now: at(MIN) })).toBe(false); // re-activation: never twice
    expect(await announceCoupon(personal, { now: T })).toBe(false);
    expect(await announceCoupon(expired, { now: T })).toBe(false);
    const titles = (await feed({ audience: 'all' })).map(e => e.title);
    for (const c of [quiet, personal, expired]) expect(titles).not.toContain(`🎟️ New coupon: ${c.code}`);
    const hits = (await feed({ audience: 'all' })).filter(e => e.title === `🎟️ New coupon: ${loud.code}`);
    expect(hits.length).toBe(1);
    expect(hits[0].body).toMatch(/^KES 50 off on orders of KES 500\+ — until /);
  });
});

describe('Order triggers (lib/orders.js)', () => {
  it('tells the customer when the order is packed (once), or ready for pickup', async () => {
    const delivery = await addOrder({});
    const r = await updateOrderStatus(String(delivery._id), { status: 'packed' }, 'test');
    expect(r.status).toBe(200);
    await updateOrderStatus(String(delivery._id), { status: 'pending' }, 'test');
    await updateOrderStatus(String(delivery._id), { status: 'packed' }, 'test');
    const packed = (await eventually(() => phoneFeed(delivery.customerId), l => l.some(e => /order packed/i.test(e.title)))).filter(e => /order packed/i.test(e.title));
    expect(packed.length).toBe(1);
    expect(packed[0].screen).toBe('orders');

    const pickup = await addOrder({ deliveryLocation: '' });
    await updateOrderStatus(String(pickup._id), { status: 'packed' }, 'test');
    const ready = (l) => l.some(e => /ready for pickup/i.test(e.title));
    expect(ready(await eventually(() => phoneFeed(pickup.customerId), ready))).toBe(true);
  });

  it('alerts staff when the CUSTOMER cancels, not when staff do', async () => {
    const byCustomer = await addOrder({});
    const byStaff = await addOrder({});
    await cancelOrderAndRestore(String(byCustomer._id), { by: 'customer', byCustomer: true });
    await cancelOrderAndRestore(String(byStaff._id), { by: 'Customer Care' });
    const hits = (await adminFeed(`#${short(byCustomer._id)}`)).filter(e => /order cancelled/i.test(e.title));
    expect(hits.length).toBe(1);
    expect(hits[0].body).toMatch(/cancelled by the customer/);
    expect(hits[0].tab).toBe('orders');
    expect((await adminFeed(`#${short(byStaff._id)}`)).filter(e => /order cancelled/i.test(e.title)).length).toBe(0);
  });
});

describe('Daily report catch-up', () => {
  it('sends yesterday\'s report the next morning when the server slept through it', async () => {
    const s = await getSetting('dailyReport');
    if (!s.enabled) return; // switched off in this DB — nothing to send
    const yesterday = dayKey(at(-DAY));
    await col.shop_settings.deleteMany({ _id: 'dailyReport_lastSent' });
    await col.shop_settings.insertOne({ _id: 'dailyReport_lastSent', date: dayKey(at(-3 * DAY)), at: at(-3 * DAY) });
    try {
      const morning = new Date(2031, 2, 10, 8, 0, 0);
      await dailyReportTick(morning);
      expect((await col.shop_settings.findOne({ _id: 'dailyReport_lastSent' })).date).toBe(yesterday);
      expect(await col.daily_reports.findOne({ _id: yesterday })).toBeTruthy();
      await dailyReportTick(new Date(morning.getTime() + MIN)); // not again
      expect((await col.shop_settings.findOne({ _id: 'dailyReport_lastSent' })).date).toBe(yesterday);
    } finally {
      await col.daily_reports.deleteOne({ _id: yesterday });
      await col.shop_settings.deleteMany({ _id: 'dailyReport_lastSent' });
      if (savedReportMarker) await col.shop_settings.insertOne(savedReportMarker);
    }
  });
});
