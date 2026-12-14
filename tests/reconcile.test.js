// F4 M-Pesa reconciliation dashboard: the owner can see every payment request
// against what it paid, spot stuck/mismatched ones, and re-verify (idempotent).
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';
process.env.MPESA_MOCK_ENABLED = 'true';

const { app, connectDb, client, _test } = require('../server');
const { getOwnerToken, customerToken, bearer, REAUTH } = require('./helpers');

let phoneSeq = 0;
const freshPhone = () => { phoneSeq += 1; return '07' + String((Date.now() + phoneSeq * 7919 + Math.floor(Math.random() * 1e8)) % 1e8).padStart(8, '0'); };
const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
const waitFor = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 250)); } return fn(); };

let ownerToken;
const auth = () => bearer(ownerToken);

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { delete process.env.MPESA_MOCK_ENABLED; if (client) await client.close(); });

describe('M-Pesa reconciliation', () => {
  it('lists a confirmed payment and its order, and re-verify is idempotent', async () => {
    const pr = await request(app).post('/api/admin/products').set(auth()).send({ name: uniq('Recon Item'), category: 'R', price: 300, buyingPrice: 150, stock: 20, image: [] });
    const productId = pr.body.productId;
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    const placed = await request(app).post('/api/orders').set(bearer(token)).send({
      customerId: phone, customerName: 'Recon', items: [{ _id: productId, name: 'Recon Item', quantity: 1 }], paymentMethod: 'mpesa'
    });
    const orderId = placed.body.orderId;
    const stk = await request(app).post('/api/mpesa/stk-push').set(bearer(token)).send({ orderId });
    const checkoutId = stk.body.checkoutRequestId;
    expect(checkoutId).toBeTruthy();
    // Wait for the simulated confirmation.
    await waitFor(async () => (await request(app).get('/api/mpesa/status/' + checkoutId)).body.status === 'confirmed');

    const recon = await request(app).get('/api/admin/mpesa/reconcile?days=1').set(auth());
    expect(recon.statusCode).toBe(200);
    expect(recon.body.summary.confirmed).toBeGreaterThanOrEqual(1);
    const row = recon.body.rows.find(r => r.checkoutRequestId === checkoutId);
    expect(row).toBeTruthy();
    expect(row.status).toBe('confirmed');
    expect(row.orderId).toBe(String(orderId));

    const paidBefore = (await _test.mockDb().collection('orders').findOne({ _id: require('mongodb').ObjectId.createFromHexString(String(orderId)) })).amountPaid;
    const rv = await request(app).post('/api/admin/mpesa/reconcile/' + checkoutId + '/verify').set(auth());
    expect(rv.body.success).toBe(true);
    expect(rv.body.status).toBe('confirmed');
    const paidAfter = (await _test.mockDb().collection('orders').findOne({ _id: require('mongodb').ObjectId.createFromHexString(String(orderId)) })).amountPaid;
    expect(paidAfter).toBe(paidBefore); // idempotent — no double credit
  });

  it('flags a long-pending request as stuck', async () => {
    const checkoutId = 'STUCK-' + Date.now();
    await _test.mockDb().collection('mpesa_requests').insertOne({
      checkoutRequestId: checkoutId, phone: '0712000000', amount: 500, status: 'pending', purpose: 'order',
      orderId: null, mock: true, createdAt: new Date(Date.now() - 20 * 60 * 1000) // 20 min ago
    });
    const recon = await request(app).get('/api/admin/mpesa/reconcile?days=1').set(auth());
    const row = recon.body.rows.find(r => r.checkoutRequestId === checkoutId);
    expect(row).toBeTruthy();
    expect(row.stuck).toBe(true);
    expect(row.issue).toBe('stuck');
  });

  it('is refused to staff without the records permission', async () => {
    const username = 'recon_cashier_' + Date.now();
    await request(app).post('/api/admin/users').set(auth()).send({ username, password: 'staffpass123', name: 'Cashier', role: 'cashier', permissions: ['sales'], ...REAUTH });
    const login = await request(app).post('/api/admin/login').send({ username, password: 'staffpass123' });
    const r = await request(app).get('/api/admin/mpesa/reconcile').set(bearer(login.body.token));
    expect(r.statusCode).toBe(403);
  });
});
