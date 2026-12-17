// F5 owner insights: repeat-customer rate, peak hours/days, profit by product.
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';
process.env.MPESA_MOCK_ENABLED = 'true';

const { app, connectDb, client } = require('../server');
const { buildDailyReport } = require('../lib/dailyReport');
const { getOwnerToken, customerToken, bearer, REAUTH } = require('./helpers');

let phoneSeq = 0;
const freshPhone = () => { phoneSeq += 1; return '07' + String((Date.now() + phoneSeq * 7919 + Math.floor(Math.random() * 1e8)) % 1e8).padStart(8, '0'); };
const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}`;

let ownerToken;
const auth = () => bearer(ownerToken);
const addProduct = async (name, price) => {
  const r = await request(app).post('/api/admin/products').set(auth()).send({ name: uniq(name), category: 'I', price, buyingPrice: Math.round(price * 0.5), stock: 100, image: [] });
  return String(r.body.productId);
};

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { delete process.env.MPESA_MOCK_ENABLED; if (client) await client.close(); });

describe('Owner insights', () => {
  it('computes repeat rate, hours and profit-by-product', async () => {
    const a = await addProduct('InsA', 200);
    const b = await addProduct('InsB', 300);
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    // Two distinct orders from one phone (distinct baskets dodge the dup guard).
    await request(app).post('/api/orders').set(bearer(token)).send({ customerId: phone, customerName: 'Repeat', items: [{ _id: a, name: 'InsA', quantity: 1 }], paymentMethod: 'delivery' });
    await request(app).post('/api/orders').set(bearer(token)).send({ customerId: phone, customerName: 'Repeat', items: [{ _id: b, name: 'InsB', quantity: 2 }], paymentMethod: 'delivery' });

    const r = await request(app).get('/api/admin/insights?days=30').set(auth());
    expect(r.statusCode).toBe(200);
    // Our phone placed two orders → it counts as a repeat buyer. (Rates are
    // shared-DB dependent, so assert the count, not an exact percentage.)
    expect(r.body.buyers).toBeGreaterThanOrEqual(1);
    expect(r.body.repeatBuyers).toBeGreaterThanOrEqual(1);
    expect(typeof r.body.repeatRate).toBe('number');
    expect(Array.isArray(r.body.hours)).toBe(true);
    expect(r.body.hours.length).toBe(24);
    expect(r.body.hours.reduce((s, h) => s + h.count, 0)).toBeGreaterThan(0);
    expect(r.body.dow.length).toBe(7);
    // Profit-by-product is computed and ranked with positive top earners.
    expect(Array.isArray(r.body.topProfit)).toBe(true);
    expect(r.body.topProfit.length).toBeGreaterThan(0);
    expect(r.body.topProfit.every(p => typeof p.profit === 'number' && typeof p.name === 'string')).toBe(true);
    expect(r.body.topProfit[0].profit).toBeGreaterThanOrEqual(0);
  });

  it('leaves returned goods out of the profit list and the top items', async () => {
    const name = uniq('InsBack');
    const p = await request(app).post('/api/admin/products').set(auth()).send({ name, category: 'I', price: 5000, buyingPrice: 1000, stock: 5000, image: [] });
    const items = [{ productId: String(p.body.productId), name, qty: 900, price: 5000 }];
    const sale = await request(app).post('/api/admin/sales').set(auth()).send({ items, paymentMethod: 'cash', amountGiven: 4500000 });
    const giveBack = (qty) => request(app).post(`/api/admin/sales/${sale.body.saleId}/returns`).set(auth()).send({ items: [{ index: 0, qty }], refundMethod: 'cash', reason: 'wrong item' });
    const line = async () => (await request(app).get('/api/admin/insights').set(auth())).body.topProfit.find(x => x.name === name);

    await giveBack(300);
    expect(await line()).toMatchObject({ qty: 600, revenue: 3000000, profit: 2400000 });
    expect((await buildDailyReport()).topItems.find(x => x.name === name).qty).toBe(600);
    await giveBack(600);
    expect(await line()).toBeUndefined();
    expect((await buildDailyReport()).topItems.some(x => x.name === name)).toBe(false);
  });

  it('refuses staff without the records/expenses permission', async () => {
    const username = 'ins_cashier_' + Date.now();
    await request(app).post('/api/admin/users').set(auth()).send({ username, password: 'staffpass123', name: 'Cashier', role: 'cashier', permissions: ['sales'], ...REAUTH });
    const login = await request(app).post('/api/admin/login').send({ username, password: 'staffpass123' });
    const r = await request(app).get('/api/admin/insights').set(bearer(login.body.token));
    expect(r.statusCode).toBe(403);
  });
});
