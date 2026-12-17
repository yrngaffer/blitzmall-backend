const request = require('supertest');

// Payments keyed into the till by hand (Safaricom C2B reports): only reports
// carrying the secret are kept, and each M-Pesa code pays for one thing once.
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { getOwnerToken, customerToken, bearer } = require('./helpers');
const { c2bSecret } = require('../lib/mpesa');
const { col } = require('../lib/db');

let seq = 0;
const freshPhone = () => '07' + String(Date.now() + (seq += 53) * 7919 + Math.floor(Math.random() * 1e8)).slice(-8);
const freshCode = () => ('TL' + Date.now().toString(36) + Math.random().toString(36).slice(2)).toUpperCase().slice(0, 10);

let ownerToken = null;
const owner = () => bearer(ownerToken);

const report = (code, amount, secret = c2bSecret()) =>
  request(app).post(`/api/payments/c2b/${secret}/confirm`).send({
    TransactionType: 'Buy Goods', TransID: code, TransTime: '20261210120000', TransAmount: String(amount),
    BusinessShortCode: '7654321', BillRefNumber: '', MSISDN: 'hashed', FirstName: 'JANE',
  });

const createProduct = async (price) => {
  const r = await request(app).post('/api/admin/products').set(owner())
    .send({ image: [], buyingPrice: 0, stock: 50, price, name: 'TILL-Item ' + Date.now() + '-' + (seq += 1) });
  expect(r.body.success).toBe(true);
  return r.body.productId;
};
const saleItems = (pid, price) => [{ productId: pid, name: 'TILL-Item', price, qty: 1 }];

beforeAll(async () => {
  await connectDb();
  ownerToken = await getOwnerToken(request, app);
});
afterAll(async () => { if (client) await client.close(); });

describe('Till payment reports from Safaricom', () => {
  it('a report without the secret is acknowledged but not stored', async () => {
    const code = freshCode();
    const r = await report(code, 100, 'wrong-secret');
    expect(r.body.ResultCode).toBe(0);
    expect(await col.db.collection('mpesa_c2b').findOne({ _id: code })).toBeNull();
  });

  it('a repeated report is stored once and listed for the cashier', async () => {
    const code = freshCode();
    await report(code, 150);
    await report(code, 150);
    expect(await col.db.collection('mpesa_c2b').countDocuments({ _id: code })).toBe(1);
    const list = await request(app).get('/api/admin/till-payments').set(owner());
    expect(list.body.payments.find(p => p.code === code)).toMatchObject({ amount: 150, firstName: 'JANE', claimed: false });
  });
});

describe('Ringing up a sale against a till payment', () => {
  it('records an M-Pesa sale with the code, and the code cannot be used again', async () => {
    const pid = await createProduct(200);
    const code = freshCode();
    await report(code, 250);
    const r = await request(app).post('/api/admin/sales').set(owner()).send({ items: saleItems(pid, 200), paymentMethod: 'cash', tillCode: code });
    expect(r.body.success).toBe(true);
    expect(r.body.change).toBe(50);
    const sale = await col.sales.findOne({ mpesaReceipt: code });
    expect(sale).toMatchObject({ paymentMethod: 'mpesa', mpesaPart: 250 });
    const again = await request(app).post('/api/admin/sales').set(owner()).send({ items: saleItems(pid, 200), paymentMethod: 'cash', tillCode: code });
    expect(again.statusCode).toBe(409);
  });

  it('takes the change given out of the cash the drawer should hold', async () => {
    const shift = (step, body) => request(app).post('/api/admin/shifts/' + step).set(owner()).send(body);
    await shift('end', { closingCash: 0 }); // one left open by another test
    expect((await shift('start', { startingCash: 1000 })).body.success).toBe(true);
    const pid = await createProduct(450);
    const code = freshCode();
    await report(code, 500);
    const sale = await request(app).post('/api/admin/sales').set(owner()).send({ items: saleItems(pid, 450), paymentMethod: 'mpesa', tillCode: code });
    expect(sale.body.change).toBe(50);
    const end = await shift('end', { closingCash: 950 });
    expect(end.body.summary).toMatchObject({ mpesaSales: 450, mpesaChange: 50, expectedCash: 950, difference: 0 });
  });

  it('refuses a payment smaller than the sale and leaves it unused', async () => {
    const pid = await createProduct(300);
    const code = freshCode();
    await report(code, 100);
    const r = await request(app).post('/api/admin/sales').set(owner()).send({ items: saleItems(pid, 300), paymentMethod: 'mpesa', tillCode: code });
    expect(r.statusCode).toBe(400);
    expect((await col.db.collection('mpesa_c2b').findOne({ _id: code })).claimed).toBe(false);
  });
});

describe('A customer putting a till payment on their order', () => {
  const placeOrder = async (phone, pid) => {
    const r = await request(app).post('/api/orders').set(bearer(await customerToken(request, app, phone)))
      .send({ customerName: 'Shopper', items: [{ _id: pid, quantity: 1 }], paymentMethod: 'mpesa' });
    expect(r.body.success).toBe(true);
    return r.body;
  };

  it('pays the order with a reported code, once', async () => {
    const phone = freshPhone();
    const pid = await createProduct(120);
    const order = await placeOrder(phone, pid);
    const code = freshCode();
    await report(code, order.totalPrice);
    const auth = bearer(await customerToken(request, app, phone));
    const r = await request(app).post('/api/mpesa/claim-code').set(auth).send({ orderId: order.orderId, code: code.toLowerCase() });
    expect(r.body).toMatchObject({ success: true, paymentStatus: 'paid' });
    const again = await request(app).post('/api/mpesa/claim-code').set(auth).send({ orderId: order.orderId, code });
    expect(again.body.success).toBe(false);
  });

  it('rejects an unknown code and another customer\'s order', async () => {
    const phone = freshPhone();
    const pid = await createProduct(90);
    const order = await placeOrder(phone, pid);
    const auth = bearer(await customerToken(request, app, phone));
    const unknown = await request(app).post('/api/mpesa/claim-code').set(auth).send({ orderId: order.orderId, code: freshCode() });
    expect(unknown.statusCode).toBe(404);

    const code = freshCode();
    await report(code, order.totalPrice);
    const stranger = bearer(await customerToken(request, app, freshPhone()));
    const r = await request(app).post('/api/mpesa/claim-code').set(stranger).send({ orderId: order.orderId, code });
    expect(r.statusCode).toBe(404);
    expect((await col.db.collection('mpesa_c2b').findOne({ _id: code })).claimed).toBe(false);
  });
});
