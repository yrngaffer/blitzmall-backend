// Data Protection Act rights (download / delete my data), the retention purge
// and the closed-loop wallet ceiling.
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';
process.env.MPESA_MOCK_ENABLED = 'true';

const { app, connectDb, client } = require('../server');
const { col } = require('../lib/db');
const { getOwnerToken, customerToken, bearer, REAUTH } = require('./helpers');
const { purgeOldPersonalData, pseudonym } = require('../lib/privacy');

let seq = 0;
const freshPhone = () => { seq += 1; return '07' + String((Date.now() + seq * 7919 + Math.floor(Math.random() * 1e8)) % 1e8).padStart(8, '0'); };
const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1e5)}`;
let owner;
const auth = () => bearer(owner);
const addProduct = async () => String((await request(app).post('/api/admin/products').set(auth()).send({ name: uniq('Priv item'), category: 'P', price: 120, buyingPrice: 50, stock: 50, image: [] })).body.productId);

beforeAll(async () => { await connectDb(); owner = await getOwnerToken(request, app); });
afterAll(async () => { if (client) await client.close(); });

describe('Download my data', () => {
  it('returns everything about the customer, without secrets or cost prices', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone, 'Data Person');
    const pid = await addProduct();
    await request(app).post('/api/orders').set(bearer(token)).send({ customerId: phone, customerName: 'Data Person', items: [{ _id: pid, quantity: 1 }], paymentMethod: 'delivery' });
    const r = await request(app).get('/api/customer/my-data').set(bearer(token));
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/attachment/);
    expect(r.body.profile.phone).toBe(phone);
    expect(r.body.profile.pinHash).toBeUndefined();
    expect(r.body.profile.securityAnswerHash).toBeUndefined();
    expect(r.body.orders.length).toBe(1);
    expect(r.body.orders[0].items[0].buyingPrice).toBeUndefined();
  });

  it('needs a signed-in customer', async () => {
    expect((await request(app).get('/api/customer/my-data')).statusCode).toBe(401);
  });
});

describe('Delete my account', () => {
  it('is blocked while there is wallet cash, a debt or an open order', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await col.loyalty.updateOne({ phone }, { $set: { walletBalance: 75 } }, { upsert: true });
    await request(app).post('/api/admin/credit').set(auth()).send({ customerName: 'Owes', phone, amount: 200 });
    const pid = await addProduct();
    await request(app).post('/api/orders').set(bearer(token)).send({ customerId: phone, customerName: 'X', items: [{ _id: pid, quantity: 1 }], paymentMethod: 'delivery' });
    const check = await request(app).get('/api/customer/delete-account').set(bearer(token));
    expect(check.body.blockers.length).toBe(3);
    const r = await request(app).post('/api/customer/delete-account').set(bearer(token)).send({ pin: '1234' });
    expect(r.statusCode).toBe(409);
    expect(await col.customers.findOne({ phone })).toBeTruthy();
  });

  it('needs the right PIN, then erases the person and keeps anonymous records', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone, 'Gone Soon');
    const pid = await addProduct();
    const placed = await request(app).post('/api/orders').set(bearer(token)).send({ customerId: phone, customerName: 'Gone Soon', items: [{ _id: pid, quantity: 1 }], paymentMethod: 'delivery', deliveryLocation: 'Plot 7, Matunda' });
    await request(app).put('/api/admin/orders/' + placed.body.orderId).set(auth()).send({ status: 'delivered' });
    await request(app).post('/api/admin/sales').set(auth()).send({ items: [{ productId: pid, name: 'x', price: 120, qty: 1 }], paymentMethod: 'cash', amountGiven: 200, customerPhone: phone });
    if (col.ai_chats) await col.ai_chats.insertOne({ phone, text: 'hello', createdAt: new Date() });

    const wrong = await request(app).post('/api/customer/delete-account').set(bearer(token)).send({ pin: '9999' });
    expect(wrong.statusCode).toBe(401);

    const ok = await request(app).post('/api/customer/delete-account').set(bearer(token)).send({ pin: '1234' });
    expect(ok.body.success).toBe(true);
    expect(await col.customers.findOne({ phone })).toBeNull();
    expect(await col.loyalty.findOne({ phone })).toBeNull();
    if (col.ai_chats) expect(await col.ai_chats.countDocuments({ phone })).toBe(0);
    // The old session no longer works.
    expect((await request(app).get('/api/customer/my-data').set(bearer(token))).statusCode).toBe(401);
    // Tax/accounting records stay, without the person.
    const alias = pseudonym(phone);
    const order = await col.orders.findOne({ customerId: alias });
    expect(order).toBeTruthy();
    expect(order.customerName).toBe('Deleted customer');
    expect(order.deliveryLocation).toBe('');
    expect(await col.orders.countDocuments({ customerId: phone })).toBe(0);
    expect(await col.sales.countDocuments({ customerPhone: phone })).toBe(0);
    expect(await col.sales.countDocuments({ customerPhone: alias })).toBe(1);
  });

  it('lets the owner erase on request, with step-up re-auth', async () => {
    const phone = freshPhone();
    await customerToken(request, app, phone);
    const noReauth = await request(app).post(`/api/admin/customers/${phone}/erase`).set(auth()).send({});
    expect(noReauth.statusCode).toBeGreaterThanOrEqual(400);
    const r = await request(app).post(`/api/admin/customers/${phone}/erase`).set(auth()).send({ ...REAUTH });
    expect(r.body.success).toBe(true);
    expect(await col.customers.findOne({ phone })).toBeNull();
  });
});

describe('Retention purge', () => {
  it('removes personal logs past their retention period and keeps recent ones', async () => {
    if (!col.ai_chats) return;
    const phone = freshPhone();
    await col.ai_chats.insertOne({ phone, text: 'old', createdAt: new Date(Date.now() - 400 * 86400000) });
    await col.ai_chats.insertOne({ phone, text: 'new', createdAt: new Date() });
    await purgeOldPersonalData();
    const left = await col.ai_chats.find({ phone }).toArray();
    expect(left.map(x => x.text)).toEqual(['new']);
  });
});

describe('Wallet ceiling (closed-loop store credit)', () => {
  it('refuses a top-up that would take the wallet over the limit', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await col.loyalty.updateOne({ phone }, { $set: { walletBalance: 19990 } }, { upsert: true });
    const r = await request(app).post('/api/wallet/topup').set(bearer(token)).send({ amount: 100 });
    expect(r.statusCode).toBe(400);
    expect(r.body.room).toBe(10);
    expect(r.body.error).toMatch(/up to KES 10/);
  });

  it('allows a top-up that fits', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await col.loyalty.updateOne({ phone }, { $set: { walletBalance: 100 } }, { upsert: true });
    const r = await request(app).post('/api/wallet/topup').set(bearer(token)).send({ amount: 100 });
    expect(r.body.success).toBe(true);
  });
});
