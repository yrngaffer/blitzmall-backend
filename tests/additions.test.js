// returns, lay-by, repeat orders, cost watch, staff performance
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { col } = require('../lib/db');
const { getOwnerToken, customerToken, bearer, REAUTH } = require('./helpers');
const { planReturn, pointsToReverse } = require('../lib/returns');
const { nextRunAt, repeatOrdersTick, describe: describePlan } = require('../lib/repeatOrders');
const { minDeposit, reminderStage } = require('../lib/layaway');
const { priceForMargin, marginPct } = require('../lib/costWatch');
const { staffPerformance } = require('../lib/staffPerformance');

let seq = 0;
const freshPhone = () => { seq += 1; return '07' + String((Date.now() + seq * 7919 + Math.floor(Math.random() * 1e8)) % 1e8).padStart(8, '0'); };
const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
let ownerToken;
const auth = () => bearer(ownerToken);
const product = async (fields = {}) => {
  const r = await request(app).post('/api/admin/products').set(auth()).send({ price: 100, buyingPrice: 70, stock: 50, image: [], ...fields, name: uniq(fields.name || 'AD-Item') });
  expect(r.body.success).toBe(true);
  return String(r.body.productId);
};
const productDoc = async (id) => { const all = await col.products.find({}).toArray(); return all.find(p => String(p._id) === id); };
const staffUser = async (role, permissions) => {
  const username = `ad_${role}_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
  const c = await request(app).post('/api/admin/users').set(auth()).send({ username, password: 'staffpass123', name: 'AD ' + role, role, permissions, ...REAUTH });
  const l = await request(app).post('/api/admin/login').send({ username, password: 'staffpass123' });
  return { userId: String(c.body.userId), token: l.body.token, username };
};
const sell = async (token, items, extra = {}) => {
  const r = await request(app).post('/api/admin/sales').set(bearer(token)).send({ items, paymentMethod: 'cash', amountGiven: 100000, ...extra });
  expect(r.body.success).toBe(true);
  return String(r.body.saleId);
};

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { if (client) await client.close(); });

describe('Returns maths', () => {
  const sale = { total: 400, items: [{ name: 'Soda', qty: 6, price: 60, lineTotal: 300, buyingPrice: 40 }, { name: 'Bread', qty: 2, price: 50, buyingPrice: 40 }] };
  it('refunds a share of the deal price and tracks what is left', () => {
    const p = planReturn(sale, [{ index: 0, qty: 3 }]);
    expect(p.refund).toBe(150);          // half the 300 deal price, not 3*60
    expect(p.profit).toBe(30);           // 150 - 3*40
    expect(p.fullyReturned).toBe(false);
    expect(p.itemsAfter[0].returnedQty).toBe(3);
    const again = planReturn({ ...sale, items: p.itemsAfter }, [{ index: 0, qty: 4 }]);
    expect(again.error).toMatch(/Only 3/);
  });
  it('rejects unknown lines and empty returns', () => {
    expect(planReturn(sale, [{ index: 9, qty: 1 }]).error).toBeTruthy();
    expect(planReturn(sale, [{ index: 0, qty: 0 }]).error).toBeTruthy();
    expect(planReturn(sale, []).error).toBeTruthy();
  });
  it('knows when everything came back, and takes back a share of the points', () => {
    expect(planReturn(sale, [{ index: 0, qty: 6 }, { index: 1, qty: 2 }]).fullyReturned).toBe(true);
    expect(pointsToReverse({ total: 400, pointsAwarded: 4 }, 200)).toBe(2);
    expect(pointsToReverse({ total: 400 }, 200)).toBe(0);
  });
});

describe('Returns at the till', () => {
  it('restocks, refunds to the wallet, lowers the sale and blocks a later void', async () => {
    const pid = await product({ price: 100, buyingPrice: 60, stock: 20 });
    const phone = freshPhone();
    const saleId = await sell(ownerToken, [{ productId: pid, qty: 4, price: 100 }], { customerPhone: phone });
    expect((await productDoc(pid)).stock).toBe(16);

    const r = await request(app).post(`/api/admin/sales/${saleId}/returns`).set(auth()).send({ items: [{ index: 0, qty: 1 }], refundMethod: 'wallet', reason: 'Expired on the shelf' });
    expect(r.body.success).toBe(true);
    expect(r.body.refund).toBe(100);
    expect((await productDoc(pid)).stock).toBe(17);
    const card = await col.loyalty.findOne({ phone });
    expect(card.walletBalance).toBe(100);
    const sale = (await col.sales.find({}).toArray()).find(s => String(s._id) === saleId);
    expect(sale.total).toBe(300);
    expect(sale.originalTotal).toBe(400);
    expect(sale.profit).toBe(120);

    const tooMany = await request(app).post(`/api/admin/sales/${saleId}/returns`).set(auth()).send({ items: [{ index: 0, qty: 4 }], refundMethod: 'cash', reason: 'Changed mind' });
    expect(tooMany.status).toBe(400);
    const v = await request(app).delete(`/api/admin/sales/${saleId}`).set(auth());
    expect(v.status).toBe(400);
  });

  it('damaged goods are not restocked; a reason is required', async () => {
    const pid = await product({ stock: 10 });
    const saleId = await sell(ownerToken, [{ productId: pid, qty: 2, price: 100 }]);
    const noReason = await request(app).post(`/api/admin/sales/${saleId}/returns`).set(auth()).send({ items: [{ index: 0, qty: 1 }], refundMethod: 'cash' });
    expect(noReason.status).toBe(400);
    const r = await request(app).post(`/api/admin/sales/${saleId}/returns`).set(auth()).send({ items: [{ index: 0, qty: 1 }], refundMethod: 'cash', reason: 'Packet torn', restock: false });
    expect(r.body.success).toBe(true);
    expect((await productDoc(pid)).stock).toBe(8);
  });

  it('a cashier needs the returns permission', async () => {
    const pid = await product();
    const c = await staffUser('cashier', ['sales']);
    const saleId = await sell(c.token, [{ productId: pid, qty: 1, price: 100 }]);
    const r = await request(app).post(`/api/admin/sales/${saleId}/returns`).set(bearer(c.token)).send({ items: [{ index: 0, qty: 1 }], refundMethod: 'cash', reason: 'Wrong item' });
    expect(r.status).toBe(403);
  });

  it('the shift count takes cash refunds off the expected cash', async () => {
    const pid = await product({ price: 200 });
    const c = await staffUser('cashier', ['sales', 'returns']);
    await request(app).post('/api/admin/shifts/start').set(bearer(c.token)).send({ startingCash: 1000 });
    const saleId = await sell(c.token, [{ productId: pid, qty: 2, price: 200 }]);
    await request(app).post(`/api/admin/sales/${saleId}/returns`).set(bearer(c.token)).send({ items: [{ index: 0, qty: 1 }], refundMethod: 'cash', reason: 'Wrong size' });
    const end = await request(app).post('/api/admin/shifts/end').set(bearer(c.token)).send({ closingCash: 1200 });
    expect(end.body.summary.cashSales).toBe(400);
    expect(end.body.summary.cashRefunds).toBe(200);
    expect(end.body.summary.expectedCash).toBe(1200);
    expect(end.body.summary.difference).toBe(0);
  });

  it('finds a sale by its receipt number', async () => {
    const pid = await product();
    const saleId = await sell(ownerToken, [{ productId: pid, qty: 1, price: 100 }]);
    const r = await request(app).get('/api/admin/returns/find-sale').set(auth()).query({ q: saleId.slice(-6) });
    expect(r.body.some(s => String(s._id) === saleId)).toBe(true);
  });
});

describe('Lipa mdogo mdogo', () => {
  it('needs a deposit, holds stock, takes instalments and becomes a sale on collection', async () => {
    expect(minDeposit(1000)).toBe(100);
    const pid = await product({ price: 1000, buyingPrice: 700, stock: 5 });
    const phone = freshPhone();
    const token = await customerToken(request, app, phone, 'Wanjiru');
    const items = [{ productId: pid, qty: 1, price: 1000 }];
    const low = await request(app).post('/api/admin/layaways').set(auth()).send({ phone, customerName: 'Wanjiru', items, deposit: 50, method: 'cash' });
    expect(low.status).toBe(400);

    const c = await request(app).post('/api/admin/layaways').set(auth()).send({ phone, customerName: 'Wanjiru', items, deposit: 200, method: 'cash', days: 30 });
    expect(c.body.success).toBe(true);
    const id = String(c.body.layaway._id);
    expect(c.body.layaway.balance).toBe(800);
    expect((await productDoc(pid)).stock).toBe(4);

    const over = await request(app).post(`/api/admin/layaways/${id}/pay`).set(auth()).send({ amount: 900, method: 'cash' });
    expect(over.status).toBe(400);
    const notYet = await request(app).post(`/api/admin/layaways/${id}/collect`).set(auth());
    expect(notYet.status).toBe(400);

    // Customer pays part from the app wallet.
    await col.loyalty.insertOne({ phone, points: 0, walletBalance: 300, createdAt: new Date() });
    const w = await request(app).post(`/api/customer/layaways/${id}/pay-wallet`).set(bearer(token)).send({ amount: 300 });
    expect(w.body.success).toBe(true);
    expect(w.body.balance).toBe(500);
    expect((await col.loyalty.findOne({ phone })).walletBalance).toBe(0);
    const mine = await request(app).get('/api/customer/layaways').set(bearer(token));
    expect(mine.body[0].balance).toBe(500);
    expect(mine.body[0].profit).toBeUndefined();
    expect(mine.body[0].items[0].buyingPrice).toBeUndefined();

    const last = await request(app).post(`/api/admin/layaways/${id}/pay`).set(auth()).send({ amount: 500, method: 'mpesa' });
    expect(last.body.status).toBe('paid');
    const done = await request(app).post(`/api/admin/layaways/${id}/collect`).set(auth());
    expect(done.body.success).toBe(true);
    const sale = (await col.sales.find({}).toArray()).find(s => String(s._id) === String(done.body.saleId));
    expect(sale.total).toBe(1000);
    expect(sale.paymentMethod).toBe('layaway');
    expect((await productDoc(pid)).stock).toBe(4); // not taken twice
  });

  it('cancelling puts the goods back and refunds less the fee', async () => {
    const pid = await product({ price: 500, stock: 3 });
    const phone = freshPhone();
    const c = await request(app).post('/api/admin/layaways').set(auth()).send({ phone, customerName: 'Otieno', items: [{ productId: pid, qty: 2, price: 500 }], deposit: 300, method: 'cash' });
    const id = String(c.body.layaway._id);
    expect((await productDoc(pid)).stock).toBe(1);
    const x = await request(app).post(`/api/admin/layaways/${id}/cancel`).set(auth()).send({ refundMethod: 'wallet', fee: 50, reason: 'Customer changed mind' });
    expect(x.body.refund).toBe(250);
    expect((await productDoc(pid)).stock).toBe(3);
    expect((await col.loyalty.findOne({ phone })).walletBalance).toBe(250);
    const again = await request(app).post(`/api/admin/layaways/${id}/cancel`).set(auth()).send({ refundMethod: 'cash' });
    expect(again.status).toBe(400);
  });

  it('will not hold stock that is not there', async () => {
    const pid = await product({ stock: 1 });
    const r = await request(app).post('/api/admin/layaways').set(auth()).send({ phone: freshPhone(), customerName: 'A', items: [{ productId: pid, qty: 2, price: 100 }], deposit: 100 });
    expect(r.status).toBe(409);
  });

  it('reminds 3 days before, on the day and when overdue', () => {
    const now = new Date('2026-12-10T10:00:00');
    const plan = (days) => ({ status: 'active', phone: '0700', dueDate: new Date(now.getTime() + days * 86400000) });
    expect(reminderStage(plan(10), now)).toBe(null);
    expect(reminderStage(plan(2.5), now)).toBe('soon');
    expect(reminderStage(plan(0.5), now)).toBe('due');
    expect(reminderStage(plan(-3), now)).toBe('overdue');
  });
});

describe('Repeat baskets', () => {
  it('works out the next run in shop time', () => {
    const wed9 = new Date(2026, 11, 16, 9, 0); // Wed 16 Dec 2026, 09:00
    expect(nextRunAt([3], 8, wed9).getDate()).toBe(23);          // next Wednesday
    expect(nextRunAt([3], 10, wed9).getDate()).toBe(16);         // later today
    expect(nextRunAt([4, 6], 7, wed9).getDate()).toBe(17);       // Thursday
    expect(nextRunAt([], 7, wed9)).toBe(null);
    expect(describePlan({ days: [1, 2, 3, 4, 5], hour: 7 })).toBe('weekdays at 07:00');
  });

  it('places the order when due, then moves to the next run; skip and pause work', async () => {
    const pid = await product({ price: 120, stock: 30 });
    const phone = freshPhone();
    const token = await customerToken(request, app, phone, 'Repeat Shopper');
    const c = await request(app).post('/api/customer/repeat-orders').set(bearer(token)).send({ name: 'Breakfast', items: [{ _id: pid, name: 'x', quantity: 2 }], days: [0, 1, 2, 3, 4, 5, 6], hour: 7, deliveryLocation: 'Kapsoya, gate 4', useWallet: false });
    expect(c.body.success).toBe(true);
    const id = String(c.body.repeatOrder._id);

    // Skip once: the next run moves a day on.
    const before = new Date(c.body.repeatOrder.nextRunAt);
    const sk = await request(app).post(`/api/customer/repeat-orders/${id}/skip`).set(bearer(token));
    expect(new Date(sk.body.nextRunAt).getTime() - before.getTime()).toBe(86400000);

    // Make it due a minute ago and run the scheduler.
    const plan = (await col.repeat_orders.find({}).toArray()).find(p => String(p._id) === id);
    await col.repeat_orders.updateOne({ _id: plan._id }, { $set: { nextRunAt: new Date(Date.now() - 60000) } });
    const out = await repeatOrdersTick(new Date());
    expect(out.placed).toBeGreaterThanOrEqual(1);
    const orders = await col.orders.find({ customerId: phone }).toArray();
    expect(orders.length).toBe(1);
    expect(orders[0].via).toBe('repeat');
    expect(orders[0].totalPrice).toBeGreaterThan(0);
    const after = (await col.repeat_orders.find({}).toArray()).find(p => String(p._id) === id);
    expect(new Date(after.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    // Running again does not order twice.
    await repeatOrdersTick(new Date());
    expect((await col.orders.find({ customerId: phone }).toArray()).length).toBe(1);

    // A sold-out product fails three times, then pauses the plan.
    await col.products.updateOne({ _id: (await productDoc(pid))._id }, { $set: { stock: 0 } });
    for (let i = 0; i < 3; i++) {
      await col.repeat_orders.updateOne({ _id: plan._id }, { $set: { nextRunAt: new Date(Date.now() - 60000) } });
      await repeatOrdersTick(new Date());
    }
    const paused = (await col.repeat_orders.find({}).toArray()).find(p => String(p._id) === id);
    expect(paused.active).toBe(false);
    expect(paused.lastResult.ok).toBe(false);
  });

  it('stops when the owner deletes the customer', async () => {
    const pid = await product();
    const phone = freshPhone();
    const token = await customerToken(request, app, phone, 'Leaving Shopper');
    const plan = { name: 'Weekly', items: [{ _id: pid, name: 'x', quantity: 1 }], days: [0, 1, 2, 3, 4, 5, 6], hour: 7, deliveryLocation: 'Kapsoya, gate 4', useWallet: false };
    await request(app).post('/api/customer/repeat-orders').set(bearer(token)).send(plan);
    expect(await col.repeat_orders.countDocuments({ phone })).toBe(1);
    const d = await request(app).post(`/api/admin/customers/${phone}/delete`).set(auth()).send({ ...REAUTH });
    expect(d.body.deleted.repeat_orders).toBe(1);
    expect(await col.repeat_orders.countDocuments({ phone })).toBe(0);
    expect((await col.customer_wipe_archive.find({ wipeId: d.body.wipeId }).toArray()).some(a => a.collection === 'repeat_orders')).toBe(true);

    // a plan left behind by an earlier delete is switched off, not ordered
    await col.repeat_orders.insertOne({ ...plan, phone, active: true, nextRunAt: new Date(Date.now() - 60000), createdAt: new Date() });
    await repeatOrdersTick(new Date());
    expect(await col.orders.countDocuments({ customerId: phone })).toBe(0);
    expect((await col.repeat_orders.findOne({ phone })).active).toBe(false);
  });

  it('skips a run the server slept through', async () => {
    const pid = await product();
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    const c = await request(app).post('/api/customer/repeat-orders').set(bearer(token)).send({ name: 'Late', items: [{ _id: pid, quantity: 1 }], days: [1], hour: 8, deliveryLocation: 'Town' });
    const id = String(c.body.repeatOrder._id);
    const plan = (await col.repeat_orders.find({}).toArray()).find(p => String(p._id) === id);
    await col.repeat_orders.updateOne({ _id: plan._id }, { $set: { nextRunAt: new Date(Date.now() - 5 * 3600000) } });
    const out = await repeatOrdersTick(new Date());
    expect(out.skipped).toBeGreaterThanOrEqual(1);
    expect((await col.orders.find({ customerId: phone }).toArray()).length).toBe(0);
  });

  it('another customer cannot see or change my plan', async () => {
    const pid = await product();
    const a = await customerToken(request, app, freshPhone());
    const b = await customerToken(request, app, freshPhone());
    const c = await request(app).post('/api/customer/repeat-orders').set(bearer(a)).send({ items: [{ _id: pid, quantity: 1 }], days: [2], deliveryLocation: 'Elgon View' });
    const id = String(c.body.repeatOrder._id);
    expect((await request(app).delete(`/api/customer/repeat-orders/${id}`).set(bearer(b))).status).toBe(404);
    expect((await request(app).get('/api/customer/repeat-orders').set(bearer(b))).body.length).toBe(0);
  });
});

describe('Supplier cost watch', () => {
  it('maths: margin and a price that restores it', () => {
    expect(marginPct(100, 80)).toBe(20);
    expect(priceForMargin(90, 20)).toBe(115);   // 112.5 rounds up to 115
    expect(priceForMargin(30, 20)).toBe(38);    // 37.5 rounds up to 38
  });

  it('records what each supplier charged and flags the squeeze on margin', async () => {
    const pid = await product({ price: 100, buyingPrice: 80, stock: 5 });
    const s1 = await request(app).post('/api/admin/suppliers').set(auth()).send({ name: uniq('Cheap Ltd') });
    const s2 = await request(app).post('/api/admin/suppliers').set(auth()).send({ name: uniq('Dear Ltd') });
    const receive = async (supplierId, unitCost) => {
      const po = await request(app).post('/api/admin/purchase-orders').set(auth()).send({ supplierId: String(supplierId), items: [{ productId: pid, qty: 10, unitCost }] });
      const r = await request(app).post(`/api/admin/purchase-orders/${po.body.purchaseOrder._id}/receive`).set(auth()).send({});
      expect(r.body.success).toBe(true);
    };
    await receive(s1.body.supplierId, 82);
    await receive(s2.body.supplierId, 92);
    const rep = await request(app).get('/api/admin/cost-watch').set(auth());
    const change = rep.body.changes.find(c => c.productId === pid && c.newCost === 92);
    expect(change.oldCost).toBe(82);
    expect(change.marginAfter).toBe(8);
    const low = rep.body.lowMargin.find(x => x.productId === pid);
    expect(low.suggestedPrice).toBeGreaterThan(100);
    const cheaper = rep.body.cheaper.find(x => x.productId === pid);
    expect(cheaper.cheapestCost).toBe(82);
  });

  it('only the owner sets the margin floor', async () => {
    const m = await staffUser('manager');
    expect((await request(app).put('/api/admin/cost-watch/settings').set(bearer(m.token)).send({ marginFloor: 5 })).status).toBe(403);
    const ok = await request(app).put('/api/admin/cost-watch/settings').set(auth()).send({ marginFloor: 15 });
    expect(ok.body.settings.marginFloor).toBe(15);
  });
});

describe('Staff performance', () => {
  it('adds up sales, voids, refunds, price cuts and shortages per cashier', () => {
    const users = [{ _id: 'u1', name: 'Amina', username: 'amina' }, { _id: 'u2', name: 'Brian', username: 'brian' }];
    const sales = [
      ...Array.from({ length: 6 }, () => ({ cashierUserId: 'u1', staff: 'Amina', total: 500, profit: 100, items: [{ qty: 1, price: 400, priceOverride: { catalogPrice: 500 } }] })),
      { cashierUserId: 'u2', staff: 'Brian', total: 1000, profit: 300, items: [{ qty: 2, price: 500 }] }
    ];
    const voids = [1, 2, 3].map(() => ({ voidedBy: 'brian', sale: { cashierUserId: 'u1', staff: 'Amina', total: 200 } }));
    const returns = [{ cashierUserId: 'u1', by: 'Amina', refund: 150, refundMethod: 'cash', saleCashierUserId: 'u2' }];
    const shifts = [{ status: 'closed', cashierId: 'u1', cashierName: 'Amina', startTime: new Date('2026-12-10T08:00:00'), endTime: new Date('2026-12-10T16:00:00'), difference: -300 }];
    const r = staffPerformance({ sales, voids, returns, shifts, users });
    const amina = r.staff.find(s => s.userId === 'u1');
    expect(amina.revenue).toBe(3000);
    expect(amina.sales).toBe(6);
    expect(amina.avgBasket).toBe(500);
    expect(amina.salesPerHour).toBe(375);
    expect(amina.overrideDiscount).toBe(600);
    expect(amina.voidsOnTheirSales).toBe(3);
    expect(amina.cashRefunds).toBe(150);
    expect(amina.flags.join(' ')).toMatch(/void/);
    expect(amina.flags.join(' ')).toMatch(/price cut/);
    expect(amina.flags.join(' ')).toMatch(/short KES 300/);
    const brian = r.staff.find(s => s.userId === 'u2');
    expect(brian.voidsDone).toBe(3);
    expect(brian.returnsOnTheirSales).toBe(1);
    expect(brian.flags).toEqual([]);
    expect(r.team.revenue).toBe(4000);
  });

  it('the report route is owner/records only', async () => {
    const c = await staffUser('cashier', ['sales']);
    expect((await request(app).get('/api/admin/staff-performance').set(bearer(c.token))).status).toBe(403);
    const r = await request(app).get('/api/admin/staff-performance').set(auth()).query({ days: 30 });
    expect(Array.isArray(r.body.staff)).toBe(true);
  });
});

describe('Data protection covers the new records', () => {
  const { exportCustomerData, deletionBlockers, deleteCustomerData } = require('../lib/privacy');
  it('exports, blocks erase while goods are set aside, and erases repeat orders', async () => {
    const phone = freshPhone();
    await col.layaways.insertOne({ number: 999001, phone, customerName: 'Wanjiru', status: 'active', total: 500, paid: 100, profit: 80,
      items: [{ name: 'Sufuria', qty: 1, price: 500, buyingPrice: 420 }], payments: [], createdAt: new Date() });
    await col.repeat_orders.insertOne({ phone, name: 'Breakfast', active: true, items: [{ name: 'Milk', qty: 2 }], createdAt: new Date() });
    await col.sale_returns.insertOne({ saleId: 'x', customerPhone: phone, refund: 50, profit: 10, items: [{ name: 'Milk', qty: 1, refund: 50, profit: 10 }], createdAt: new Date() });

    const data = await exportCustomerData(phone);
    expect(data.lipaMdogoMdogo).toHaveLength(1);
    expect(data.lipaMdogoMdogo[0].profit).toBeUndefined();
    expect(data.lipaMdogoMdogo[0].items[0].buyingPrice).toBeUndefined();
    expect(data.repeatOrders).toHaveLength(1);
    expect(data.returns[0].items[0].profit).toBeUndefined();

    expect((await deletionBlockers(phone)).join(' ')).toMatch(/lipa mdogo mdogo/);
    await col.layaways.updateOne({ phone }, { $set: { status: 'collected' } });
    expect(await deletionBlockers(phone)).toEqual([]);

    await deleteCustomerData(phone, { by: 'test' });
    expect(await col.repeat_orders.countDocuments({ phone })).toBe(0);
    expect(await col.layaways.countDocuments({ phone })).toBe(0);
    expect(await col.sale_returns.countDocuments({ customerPhone: phone })).toBe(0);
  });
});
