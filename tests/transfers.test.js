const request = require('supertest');

// Set env BEFORE requiring the server (see auth.test.js for details).
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { getOwnerToken, bearer } = require('./helpers');

let token;
beforeAll(async () => {
  await connectDb();
  token = await getOwnerToken(request, app);
});
afterAll(async () => { if (client) await client.close(); });

const newProduct = async (stock) => {
  const name = 'Transfer Test ' + Date.now() + Math.random().toString(36).slice(2, 6);
  const r = await request(app).post('/api/admin/products').set(bearer(token))
    .send({ name, category: 'Other', price: 40, buyingPrice: 20, stock, barcode: 'TT' + Date.now() + Math.floor(Math.random() * 1000) });
  expect(r.statusCode).toBeLessThan(300);
  const list = await request(app).get('/api/admin/products').set(bearer(token));
  return list.body.find(p => p.name === name);
};
const newBranch = async () => {
  const name = 'Transfer Branch ' + Date.now();
  await request(app).post('/api/admin/branches').set(bearer(token)).send({ name, location: 'Test' });
  const list = await request(app).get('/api/admin/branches').set(bearer(token));
  return list.body.find(b => b.name === name);
};

// Every product in a single-shop setup has no branchId, so the main shop must
// be usable as a transfer source/destination ("main"), and a transfer may
// never push the source's stock below zero.
describe('Stock transfers', () => {
  it('moves stock from the main shop to a branch', async () => {
    const product = await newProduct(10);
    const branch = await newBranch();
    const created = await request(app).post('/api/admin/transfers').set(bearer(token))
      .send({ fromBranchId: 'main', toBranchId: String(branch._id), items: [{ productId: String(product._id), qty: 4 }] });
    expect(created.body.success).toBe(true);
    expect(created.body.transferId).toBeTruthy();
    const listed = (await request(app).get('/api/admin/transfers').set(bearer(token))).body;
    expect(listed.find(t => String(t._id) === String(created.body.transferId)).items[0].name).toBe(product.name);
    const done = await request(app).post(`/api/admin/transfers/${created.body.transferId}/complete`).set(bearer(token));
    expect(done.body.success).toBe(true);
    const list = (await request(app).get('/api/admin/products').set(bearer(token))).body;
    expect(list.find(p => String(p._id) === String(product._id)).stock).toBe(6);
    const copy = list.find(p => p.name === product.name && String(p.branchId) === String(branch._id));
    expect(copy && copy.stock).toBe(4);
  });

  it('shows the moved stock in the shop straight away (no stale 5-minute cache)', async () => {
    const product = await newProduct(9);
    const branch = await newBranch();
    const before = (await request(app).get('/api/products')).body.find(p => String(p._id) === String(product._id));
    expect(before.stock).toBe(9); // this also primes the shop's product cache
    const created = await request(app).post('/api/admin/transfers').set(bearer(token))
      .send({ fromBranchId: 'main', toBranchId: String(branch._id), items: [{ productId: String(product._id), qty: 2 }] });
    await request(app).post(`/api/admin/transfers/${created.body.transferId}/complete`).set(bearer(token));
    const after = (await request(app).get('/api/products')).body.find(p => String(p._id) === String(product._id));
    expect(after.stock).toBe(7);
  });

  it('refuses a transfer to the same place', async () => {
    const product = await newProduct(5);
    const r = await request(app).post('/api/admin/transfers').set(bearer(token))
      .send({ fromBranchId: 'main', toBranchId: 'main', items: [{ productId: String(product._id), qty: 1 }] });
    expect(r.statusCode).toBe(400);
  });

  it('refuses to complete a transfer the source has no stock for, and moves nothing', async () => {
    const product = await newProduct(3);
    const branch = await newBranch();
    const created = await request(app).post('/api/admin/transfers').set(bearer(token))
      .send({ fromBranchId: 'main', toBranchId: String(branch._id), items: [{ productId: String(product._id), qty: 50 }] });
    const done = await request(app).post(`/api/admin/transfers/${created.body.transferId}/complete`).set(bearer(token));
    expect(done.statusCode).toBe(400);
    expect(done.body.error).toMatch(/Not enough stock/);
    const list = (await request(app).get('/api/admin/products').set(bearer(token))).body;
    expect(list.find(p => String(p._id) === String(product._id)).stock).toBe(3);
    const transfers = (await request(app).get('/api/admin/transfers').set(bearer(token))).body;
    expect(transfers.find(t => String(t._id) === String(created.body.transferId)).status).toBe('pending');
  });
});
