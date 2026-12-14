// All-or-nothing money writes (MongoDB transactions).
//
// Needs a MongoDB REPLICA SET (transactions don't exist on a standalone server
// or the offline mock), so it only runs when TXN_TEST_URI points at one — e.g.
// a throwaway local `mongod --replSet rs0 --port 27018`:
//   TXN_TEST_URI="mongodb://127.0.0.1:27018/?replicaSet=rs0" npx jest tests/transactions.test.js
// Never point it at the live database. Everywhere else the suite skips it.
const request = require('supertest');

const URI = process.env.TXN_TEST_URI || '';
const run = URI ? describe : describe.skip;

process.env.JWT_SECRET = 'test_secret_key';
if (URI) { process.env.MONGODB_URI = URI; process.env.DB_NAME = 'blitzmall_txn_test'; }
else process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { col } = require('../lib/db');
const { _transactionsAvailable } = require('../lib/txn');
const { getOwnerToken, customerToken, bearer } = require('./helpers');

let seq = 0;
const freshPhone = () => { seq += 1; return '07' + String((Date.now() + seq * 7919 + Math.floor(Math.random() * 1e8)) % 1e8).padStart(8, '0'); };
const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1e5)}`;

let owner;
const auth = () => bearer(owner);
const addProduct = async (price = 100, stock = 10) => String((await request(app).post('/api/admin/products').set(auth())
  .send({ name: uniq('Txn item'), category: 'T', price, buyingPrice: 40, stock, image: [] })).body.productId);
const stockOf = async (id) => (await col.products.findOne({ _id: new (require('mongodb').ObjectId)(id) })).stock;
const walletOf = async (phone) => ((await col.loyalty.findOne({ phone })) || {}).walletBalance || 0;
const giveWallet = (phone, amount) => col.loyalty.updateOne({ phone }, { $set: { walletBalance: amount, points: 0, tier: 'Bronze' } }, { upsert: true });

// Make one collection method fail once, as a crash or lost connection would.
function failOnce(collection, method) {
  const real = collection[method];
  collection[method] = function () { collection[method] = real; return Promise.reject(new Error('simulated crash')); };
  return () => { collection[method] = real; };
}

beforeAll(async () => {
  if (!URI) return;
  await connectDb();
  owner = await getOwnerToken(request, app);
});
afterAll(async () => { if (client) await client.close(); });

run('MongoDB transactions (replica set)', () => {
  it('uses real transactions on a replica set', async () => {
    expect(await _transactionsAvailable()).toBe(true);
  });

  it('an order that fails half-way leaves no stock, wallet cash or order behind', async () => {
    const pid = await addProduct(100, 10);
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await giveWallet(phone, 500);
    // The ledger write comes AFTER the order and stock writes: it failing used
    // to leave the order saved and the wallet debited with no ledger entry.
    const restore = failOnce(col.wallet_transactions, 'insertOne');
    const r = await request(app).post('/api/orders').set(bearer(token))
      .send({ customerId: phone, customerName: 'Txn', items: [{ _id: pid, name: 'x', quantity: 2 }], paymentMethod: 'delivery', useWallet: true });
    restore();
    expect(r.statusCode).toBeGreaterThanOrEqual(500);
    expect(await stockOf(pid)).toBe(10);
    expect(await walletOf(phone)).toBe(500);
    expect(await col.orders.countDocuments({ customerId: phone })).toBe(0);

    // The same order goes through cleanly afterwards.
    const ok = await request(app).post('/api/orders').set(bearer(token))
      .send({ customerId: phone, customerName: 'Txn', items: [{ _id: pid, name: 'x', quantity: 2 }], paymentMethod: 'delivery', useWallet: true });
    expect(ok.body.success).toBe(true);
    expect(await stockOf(pid)).toBe(8);
    expect(await walletOf(phone)).toBe(300);
    expect(await col.wallet_transactions.countDocuments({ phone, type: 'order_payment' })).toBe(1);

    // Cancelling gives everything back, once.
    const c = await request(app).post(`/api/customer-orders/${ok.body.orderId}/cancel`).set(bearer(token)).send({});
    expect(c.statusCode).toBe(200);
    expect(await stockOf(pid)).toBe(10);
    expect(await walletOf(phone)).toBe(500);
  });

  it('a cancel that fails half-way leaves the order open and nothing refunded', async () => {
    const pid = await addProduct(100, 10);
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await giveWallet(phone, 100);
    const ok = await request(app).post('/api/orders').set(bearer(token))
      .send({ customerId: phone, customerName: 'Txn', items: [{ _id: pid, name: 'x', quantity: 1 }], paymentMethod: 'delivery', useWallet: true });
    expect(ok.body.success).toBe(true);
    const restore = failOnce(col.wallet_transactions, 'insertOne'); // the refund's ledger entry
    await request(app).post(`/api/customer-orders/${ok.body.orderId}/cancel`).set(bearer(token)).send({});
    restore();
    const order = await col.orders.findOne({ customerId: phone });
    expect(order.status).not.toBe('cancelled');
    expect(await stockOf(pid)).toBe(9);
    expect(await walletOf(phone)).toBe(0);
  });

  it('a till sale that fails half-way is not recorded and takes no stock', async () => {
    const pid = await addProduct(50, 10);
    const before = await col.sales.countDocuments({});
    const restore = failOnce(col.products, 'updateOne');
    const r = await request(app).post('/api/admin/sales').set(auth()).send({ items: [{ productId: pid, name: 'x', price: 50, qty: 3 }], paymentMethod: 'cash', amountGiven: 200 });
    restore();
    expect(r.statusCode).toBe(500);
    expect(await col.sales.countDocuments({})).toBe(before);
    expect(await stockOf(pid)).toBe(10);
    const ok = await request(app).post('/api/admin/sales').set(auth()).send({ items: [{ productId: pid, name: 'x', price: 50, qty: 3 }], paymentMethod: 'cash', amountGiven: 200 });
    expect(ok.body.success).toBe(true);
    expect(ok.body.change).toBe(50);
    expect(await stockOf(pid)).toBe(7);
  });

  it('a confirmed M-Pesa top-up is credited exactly once, or not at all', async () => {
    const { applyMpesaResult } = require('../lib/mpesa');
    const phone = freshPhone();
    await giveWallet(phone, 0);
    const id = 'TXN-' + Date.now();
    await col.db.collection('mpesa_requests').insertOne({ checkoutRequestId: id, status: 'pending', purpose: 'wallet_topup', walletPhone: phone, phone: '254' + phone.slice(1), amount: 250, createdAt: new Date() });

    const restore = failOnce(col.redemptions, 'insertOne');
    await expect(applyMpesaResult(id, { status: 'confirmed', resultCode: 0, resultDesc: 'ok' })).rejects.toThrow('simulated crash');
    restore();
    expect((await col.db.collection('mpesa_requests').findOne({ checkoutRequestId: id })).status).toBe('pending');
    expect(await walletOf(phone)).toBe(0);

    await applyMpesaResult(id, { status: 'confirmed', resultCode: 0, resultDesc: 'ok' });
    await applyMpesaResult(id, { status: 'confirmed', resultCode: 0, resultDesc: 'ok' }); // a repeat changes nothing
    expect(await walletOf(phone)).toBe(250);
    expect(await col.wallet_transactions.countDocuments({ phone, type: 'topup' })).toBe(1);
  });
});
