// supplier bills, restock drafts, shelf labels, time clock and the Z-report
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { col } = require('../lib/db');
const { getOwnerToken, bearer, REAUTH } = require('./helpers');
const { buildRestockSuggestions, autoDraftPurchaseOrders, saveAutoRestockSettings } = require('../lib/restock');
const { daysToDue, supplierTotals } = require('../lib/supplierBills');
const { buildDailyReport, reportText } = require('../lib/dailyReport');
const { generateAdminAiResponse } = require('../lib/ai');
const { minutesInRange, summarise, closeForgottenClockOuts } = require('../lib/timeClock');
const { byMethod } = require('../lib/zReport');

const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
let ownerToken;
const auth = () => bearer(ownerToken);
const product = async (fields = {}) => {
  const r = await request(app).post('/api/admin/products').set(auth()).send({ price: 100, buyingPrice: 70, stock: 50, image: [], ...fields, name: uniq(fields.name || 'BY-Item') });
  expect(r.body.success).toBe(true);
  return String(r.body.productId);
};
const supplier = async (fields = {}) => {
  const r = await request(app).post('/api/admin/suppliers').set(auth()).send({ name: uniq('BY Supplier'), ...fields });
  return String(r.body.supplierId);
};
const staffUser = async (role, permissions) => {
  const username = `by_${role}_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
  const c = await request(app).post('/api/admin/users').set(auth()).send({ username, password: 'staffpass123', name: 'BY ' + role, role, permissions, ...REAUTH });
  const l = await request(app).post('/api/admin/login').send({ username, password: 'staffpass123' });
  return { userId: String(c.body.userId), token: l.body.token };
};

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { if (client) await client.close(); });

describe('Supplier bills', () => {
  it('receiving on credit makes a bill due after the supplier terms, paid off in parts', async () => {
    const sid = await supplier({ paymentTermsDays: 14 });
    const pid = await product();
    const po = await request(app).post('/api/admin/purchase-orders').set(auth()).send({ supplierId: sid, items: [{ productId: pid, qty: 10, unitCost: 60 }] });
    const rec = await request(app).post(`/api/admin/purchase-orders/${po.body.purchaseOrder._id}/receive`).set(auth()).send({ payment: 'credit', invoiceRef: 'INV-77' });
    expect(rec.body.success).toBe(true);
    expect(rec.body.billId).toBeTruthy();
    expect(daysToDue({ dueDate: rec.body.dueDate })).toBe(14);

    const list = await request(app).get('/api/admin/supplier-bills').set(auth()).query({ supplierId: sid });
    expect(list.body.bills).toHaveLength(1);
    expect(list.body.suppliers[0].owed).toBe(600);
    const billId = list.body.bills[0]._id;

    expect((await request(app).post(`/api/admin/supplier-bills/${billId}/pay`).set(auth()).send({ amount: 700, method: 'cash' })).status).toBe(400);
    const p1 = await request(app).post(`/api/admin/supplier-bills/${billId}/pay`).set(auth()).send({ amount: 250, method: 'mpesa', ref: 'QWE123' });
    expect(p1.body.balance).toBe(350);
    expect((await request(app).post(`/api/admin/supplier-bills/${billId}/cancel`).set(auth())).status).toBe(400);
    const p2 = await request(app).post(`/api/admin/supplier-bills/${billId}/pay`).set(auth()).send({ method: 'cash' });
    expect(p2.body.status).toBe('paid');

    const expenses = (await col.expenses.find({}).toArray()).filter(e => e.supplierBillId === billId);
    expect(expenses.map(e => e.amount).sort((a, b) => a - b)).toEqual([250, 350]);
    // paying on credit is not an expense at delivery time
    expect((await col.expenses.find({}).toArray()).some(e => e.purchaseOrderId === String(po.body.purchaseOrder._id))).toBe(false);
  });

  it('adds a bill by hand and cancels it when nothing was paid', async () => {
    const sid = await supplier();
    const r = await request(app).post('/api/admin/supplier-bills').set(auth()).send({ supplierId: sid, amount: 1200, days: 0, ref: 'van' });
    expect(r.body.bill.daysToDue).toBe(0);
    expect((await request(app).post(`/api/admin/supplier-bills/${r.body.bill._id}/cancel`).set(auth())).body.success).toBe(true);
  });

  it('old clients that send recordExpense still get an expense', async () => {
    const pid = await product();
    const po = await request(app).post('/api/admin/purchase-orders').set(auth()).send({ supplierName: 'Market', items: [{ productId: pid, qty: 2, unitCost: 40 }] });
    await request(app).post(`/api/admin/purchase-orders/${po.body.purchaseOrder._id}/receive`).set(auth()).send({ recordExpense: true });
    const exp = (await col.expenses.find({}).toArray()).find(e => e.purchaseOrderId === String(po.body.purchaseOrder._id));
    expect(exp.amount).toBe(80);
  });

  // The cost of goods comes off profit when they sell, so paying the supplier
  // must not come off net a second time.
  it('paying for stock shows as money out but never lowers net profit', async () => {
    const today = async () => (await request(app).get('/api/admin/summary').set(auth())).body.summary.today;
    const before = await today();
    const dayBefore = await buildDailyReport();
    const sid = await supplier();
    const pid = await product({ stock: 0 });
    const order = async (payment) => {
      const po = await request(app).post('/api/admin/purchase-orders').set(auth()).send({ supplierId: sid, items: [{ productId: pid, qty: 10, unitCost: 70 }] });
      return (await request(app).post(`/api/admin/purchase-orders/${po.body.purchaseOrder._id}/receive`).set(auth()).send({ payment, method: 'cash' })).body;
    };
    await order('paid'); // 700 on delivery
    const { billId } = await order('credit');
    expect((await request(app).post(`/api/admin/supplier-bills/${billId}/pay`).set(auth()).send({ amount: 300, method: 'mpesa' })).body.success).toBe(true);

    const paid = await today();
    expect(paid.stockPaid - before.stockPaid).toBeCloseTo(1000, 2);
    expect(paid.expenses).toBeCloseTo(before.expenses, 2);
    expect(paid.net).toBeCloseTo(before.net, 2);

    // selling 2 of them takes their cost off once: 2 × (100 − 70)
    expect((await request(app).post('/api/admin/sales').set(auth()).send({ items: [{ productId: pid, name: 'x', price: 100, qty: 2 }], paymentMethod: 'cash', amountGiven: 200 })).body.success).toBe(true);
    expect((await today()).net - before.net).toBeCloseTo(60, 2);

    // rent does come off net
    await request(app).post('/api/admin/expenses').set(auth()).send({ description: 'Rent', amount: 50 });
    const after = await today();
    expect(after.expenses - before.expenses).toBeCloseTo(50, 2);
    expect(after.net - before.net).toBeCloseTo(10, 2);
    expect(after.net).toBeCloseTo(after.profit - after.expenses, 2);

    const day = await buildDailyReport();
    expect(day.stockPaid - dayBefore.stockPaid).toBeCloseTo(1000, 2);
    expect(day.net - dayBefore.net).toBeCloseTo(10, 2);
    expect(reportText(day)).toContain('Paid for stock: KES');

    const money = (n) => 'KES ' + Math.round(n).toLocaleString();
    const said = await generateAdminAiResponse({ type: 'expenses' }, 'expenses', null, 'Test');
    expect(said).toContain('Today: ' + money(after.expenses));
    expect(said).toContain('Paid for stock (not taken off net): ' + money(after.stockPaid) + ' today');
    expect(said).not.toContain('Supplier payment');
  });

  it('totals put overdue suppliers first', () => {
    const now = new Date(2026, 11, 14, 10);
    const rows = supplierTotals([
      { status: 'open', supplierId: 'a', supplierName: 'A', amount: 500, paid: 0, dueDate: new Date(2026, 11, 20) },
      { status: 'open', supplierId: 'b', supplierName: 'B', amount: 100, paid: 0, dueDate: new Date(2026, 11, 10) },
      { status: 'paid', supplierId: 'c', supplierName: 'C', amount: 900, paid: 900 }
    ], now);
    expect(rows.map(r => r.supplierName)).toEqual(['B', 'A']);
    expect(rows[0].overdue).toBe(100);
  });

  it('staff without the Suppliers permission are kept out', async () => {
    const c = await staffUser('cashier', ['sales']);
    expect((await request(app).get('/api/admin/supplier-bills').set(bearer(c.token))).status).toBe(403);
  });
});

describe('Restock', () => {
  it('does not suggest goods already on an open order, and counts lead time', async () => {
    const sid = await supplier({ leadTimeDays: 5 });
    const pid = await product({ stock: 0 });
    await col.products.updateOne({ _id: (await col.products.find({}).toArray()).find(p => String(p._id) === pid)._id }, { $set: { supplierId: sid, reorderLevel: 3 } });
    let s = await buildRestockSuggestions({ coverDays: 7 });
    const group = s.suppliers.find(g => g.supplierId === sid);
    expect(group.leadTimeDays).toBe(5);
    expect(group.items.find(i => i.productId === pid).suggestedQty).toBe(6);

    const po = await request(app).post('/api/admin/purchase-orders').set(auth()).send({ supplierId: sid, items: [{ productId: pid, qty: 6 }] });
    s = await buildRestockSuggestions({ coverDays: 7 });
    expect((s.suppliers.find(g => g.supplierId === sid) || { items: [] }).items.some(i => i.productId === pid)).toBe(false);

    // edit the draft, then it can't be edited once sent
    const id = po.body.purchaseOrder._id;
    const e = await request(app).put(`/api/admin/purchase-orders/${id}/items`).set(auth()).send({ items: [{ productId: pid, qty: 9, unitCost: 65 }] });
    expect(e.body.total).toBe(585);
    await request(app).put(`/api/admin/purchase-orders/${id}`).set(auth()).send({ status: 'sent' });
    expect((await request(app).put(`/api/admin/purchase-orders/${id}/items`).set(auth()).send({ items: [{ productId: pid, qty: 1 }] })).status).toBe(400);
  });

  it('suggests goods that would run out before a slow supplier delivers', async () => {
    const sell = async (sid, stockLeft) => {
      const pid = await product({ stock: 500, supplierId: sid });
      const doc = (await col.products.find({}).toArray()).find(p => String(p._id) === pid);
      // 60 in 30 days = 2 a day
      await request(app).post('/api/admin/sales').set(auth()).send({ items: [{ productId: pid, name: doc.name, qty: 60, price: 100 }], paymentMethod: 'cash', amountGiven: 6000 });
      await col.products.updateOne({ _id: doc._id }, { $set: { stock: stockLeft } });
      return pid;
    };
    const slow = await supplier({ leadTimeDays: 10 });
    const fast = await supplier({ leadTimeDays: 0 });
    const slowItem = await sell(slow, 40);
    const fastItem = await sell(fast, 40);
    const lineFor = (s, pid) => s.suppliers.flatMap(g => g.items).find(i => i.productId === pid);

    const s14 = await buildRestockSuggestions({ coverDays: 14 });
    expect(lineFor(s14, slowItem).suggestedQty).toBe(8); // 24 days x 2, less the 40 in stock
    expect(lineFor(s14, fastItem)).toBeUndefined();      // 20 days of stock is enough here
    const s30 = await buildRestockSuggestions({ coverDays: 30 });
    expect(lineFor(s30, fastItem).suggestedQty).toBe(20);
  });

  it('drafts orders in the morning only when switched on', async () => {
    const sid = await supplier();
    const pid = await product({ stock: 0 });
    await col.products.updateOne({ _id: (await col.products.find({}).toArray()).find(p => String(p._id) === pid)._id }, { $set: { supplierId: sid } });
    await saveAutoRestockSettings({ enabled: false, coverDays: 7 });
    expect(await autoDraftPurchaseOrders()).toEqual([]);
    await saveAutoRestockSettings({ enabled: true, coverDays: 7 });
    const made = await autoDraftPurchaseOrders();
    const mine = made.find(p => p.supplierId === sid);
    expect(mine.autoDrafted).toBe(true);
    expect(mine.items.map(i => i.productId)).toContain(pid);
    // second run the same morning finds it on order already
    expect((await autoDraftPurchaseOrders()).some(p => p.supplierId === sid)).toBe(false);
    await saveAutoRestockSettings({ enabled: false, coverDays: 14 });
  });

  it('only the owner changes the auto-draft setting', async () => {
    const m = await staffUser('manager');
    expect((await request(app).put('/api/admin/restock-settings').set(bearer(m.token)).send({ enabled: true, coverDays: 10 })).status).toBe(403);
    const r = await request(app).put('/api/admin/restock-settings').set(auth()).send({ enabled: false, coverDays: 10 });
    expect(r.body.coverDays).toBe(10);
  });
});

describe('Shelf labels', () => {
  it('lists labels to print until printed, and again when the price changes', async () => {
    const pid = await product({ price: 120 });
    let due = await request(app).get('/api/admin/labels/due').set(auth());
    expect(due.body.neverPrinted.some(p => String(p._id) === pid)).toBe(true);
    await request(app).post('/api/admin/labels/printed').set(auth()).send({ productIds: [pid] });
    due = await request(app).get('/api/admin/labels/due').set(auth());
    expect([...due.body.changed, ...due.body.neverPrinted].some(p => String(p._id) === pid)).toBe(false);
    await request(app).put(`/api/admin/products/${pid}`).set(auth()).send({ price: 135 });
    due = await request(app).get('/api/admin/labels/due').set(auth());
    const row = due.body.changed.find(p => String(p._id) === pid);
    expect(row.labelPrice).toBe(120);
    expect(row.price).toBe(135);
  });
});

describe('Time clock', () => {
  it('clocks in once, clocks out with minutes, and shows only your own hours to a cashier', async () => {
    const c = await staffUser('cashier', ['sales']);
    const a = await request(app).post('/api/admin/clock/in').set(bearer(c.token));
    const b = await request(app).post('/api/admin/clock/in').set(bearer(c.token));
    expect(String(b.body.entry._id)).toBe(String(a.body.entry._id));
    expect((await request(app).get('/api/admin/clock/me').set(bearer(c.token))).body.open).toBeTruthy();
    await col.time_clock.updateOne({ _id: a.body.entry._id }, { $set: { in: new Date(Date.now() - 90 * 60000) } });
    const out = await request(app).post('/api/admin/clock/out').set(bearer(c.token));
    expect(out.body.minutes).toBe(90);
    expect((await request(app).post('/api/admin/clock/out').set(bearer(c.token))).status).toBe(400);

    const mine = await request(app).get('/api/admin/timesheets').set(bearer(c.token));
    expect(mine.body.people).toHaveLength(1);
    expect(mine.body.people[0].hours).toBe(1.5);
    const all = await request(app).get('/api/admin/timesheets').set(auth());
    expect(all.body.people.some(p => p.userId === c.userId)).toBe(true);
  });

  it('flags a forgotten clock-out and lets a manager fix it', async () => {
    const c = await staffUser('cashier', ['sales']);
    const m = await staffUser('manager');
    const a = await request(app).post('/api/admin/clock/in').set(bearer(c.token));
    const start = new Date(Date.now() - 20 * 3600000);
    await col.time_clock.updateOne({ _id: a.body.entry._id }, { $set: { in: start } });
    expect(await closeForgottenClockOuts()).toBeGreaterThanOrEqual(1);
    const e = (await col.time_clock.find({}).toArray()).find(x => String(x._id) === String(a.body.entry._id));
    expect(e.needsFix).toBe(true);
    expect(e.minutes).toBe(0);

    expect((await request(app).put(`/api/admin/timesheets/${e._id}`).set(bearer(c.token)).send({ out: new Date(start.getTime() + 8 * 3600000) })).status).toBe(403);
    const fix = await request(app).put(`/api/admin/timesheets/${e._id}`).set(bearer(m.token)).send({ out: new Date(start.getTime() + 8 * 3600000), note: 'left at 5' });
    expect(fix.body.success).toBe(true);
    const fixed = (await col.time_clock.find({}).toArray()).find(x => String(x._id) === String(e._id));
    expect(fixed.minutes).toBe(480);
    expect(fixed.needsFix).toBe(false);
  });

  it('only counts the part of an entry inside the range', () => {
    const e = { in: new Date(2026, 11, 13, 22), out: new Date(2026, 11, 14, 2) };
    expect(minutesInRange(e, new Date(2026, 11, 14), new Date(2026, 11, 15))).toBe(120);
    const rows = summarise([{ ...e, userId: 'u', name: 'Amina' }], new Date(2026, 11, 13), new Date(2026, 11, 15));
    expect(rows[0].hours).toBe(4);
  });
});

describe('Z-report', () => {
  it('adds up the day by payment method, with returns and lay-by money', async () => {
    expect(byMethod([
      { paymentMethod: 'cash', total: 100 },
      { paymentMethod: 'split', total: 300, cashPart: 100, mpesaPart: 200 },
      { paymentMethod: 'mpesa', total: 50, originalTotal: 80 }
    ])).toEqual({ cash: 200, mpesa: 280, airtel: 0, card: 0, credit: 0 });

    const pid = await product({ price: 200 });
    const before = (await request(app).get('/api/admin/z-report').set(auth())).body;
    await request(app).post('/api/admin/sales').set(auth()).send({ items: [{ productId: pid, qty: 2, price: 200 }], paymentMethod: 'cash', amountGiven: 400 });
    const sale = await request(app).post('/api/admin/sales').set(auth()).send({ items: [{ productId: pid, qty: 1, price: 200 }], paymentMethod: 'mpesa', amountGiven: 200 });
    await request(app).post(`/api/admin/sales/${sale.body.saleId}/returns`).set(auth()).send({ items: [{ index: 0, qty: 1 }], refundMethod: 'cash', reason: 'wrong item' });
    const after = (await request(app).get('/api/admin/z-report').set(auth())).body;
    expect(after.sales.count - before.sales.count).toBe(2);
    expect(after.sales.methods.cash - before.sales.methods.cash).toBeCloseTo(400, 2);
    expect(after.sales.methods.mpesa - before.sales.methods.mpesa).toBeCloseTo(200, 2);
    expect(after.sales.refundsByMethod.cash - before.sales.refundsByMethod.cash).toBeCloseTo(200, 2);
    expect(typeof after.profit).toBe('number');
    expect(after.text).toMatch(/Z-report/);
  });

  it('a cashier gets their own shift report but not the day or anyone else\'s shift', async () => {
    const c = await staffUser('cashier', ['sales']);
    const other = await staffUser('cashier', ['sales']);
    const start = await request(app).post('/api/admin/shifts/start').set(bearer(c.token)).send({ startingCash: 500 });
    const pid = await product({ price: 50 });
    await request(app).post('/api/admin/sales').set(bearer(c.token)).send({ items: [{ productId: pid, qty: 3, price: 50 }], paymentMethod: 'cash', amountGiven: 150 });
    await request(app).post('/api/admin/shifts/end').set(bearer(c.token)).send({ closingCash: 650 });

    const z = await request(app).get('/api/admin/z-report').set(bearer(c.token)).query({ shiftId: String(start.body.shiftId) });
    expect(z.body.scope).toBe('shift');
    expect(z.body.sales.methods.cash).toBe(150);
    expect(z.body.shifts[0].difference).toBe(0);
    expect(z.body.profit).toBeUndefined();
    expect((await request(app).get('/api/admin/z-report').set(bearer(c.token))).status).toBe(403);
    expect((await request(app).get('/api/admin/z-report').set(bearer(other.token)).query({ shiftId: String(start.body.shiftId) })).status).toBe(403);
  });
});
