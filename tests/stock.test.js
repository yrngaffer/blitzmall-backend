// F1 stock intelligence: per-product re-order level drives both the low-stock
// alert engine and the purchase-order restock suggestions. (Suppliers, PO
// create and PO-receive-increments-stock already have coverage in
// features.test.js — this file guards the re-order-level behaviour.)
process.env.JWT_SECRET = 'test_secret_key';
process.env.MOCK_DB = '1';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const request = require('supertest');
const { app, connectDb, client, _test } = require('../server');
const { getOwnerToken, bearer } = require('./helpers');

let token;
const P = 'stk_' + Date.now() + '_';

beforeAll(async () => { await connectDb(); token = await getOwnerToken(request, app); });
afterAll(async () => { delete process.env.MOCK_DB; if (client) await client.close(); });

async function addProduct(fields) {
  const r = await request(app).post('/api/admin/products').set(bearer(token))
    .send({ category: 'Test', ...fields });
  expect(r.status).toBe(200);
  return r.body.productId;
}

describe('Per-product re-order level', () => {
  it('saves reorderLevel on create and edit, clears on blank', async () => {
    const id = await addProduct({ name: P + 'rl', price: 100, stock: 20, reorderLevel: 8 });
    let p = await _test.mockDb().collection('products').findOne({ name: P + 'rl' });
    expect(p.reorderLevel).toBe(8);

    await request(app).put('/api/admin/products/' + id).set(bearer(token)).send({ reorderLevel: '' });
    p = await _test.mockDb().collection('products').findOne({ name: P + 'rl' });
    expect(p.reorderLevel).toBeNull();

    const bad = await request(app).put('/api/admin/products/' + id).set(bearer(token)).send({ reorderLevel: -3 });
    expect(bad.status).toBe(200);
    p = await _test.mockDb().collection('products').findOne({ name: P + 'rl' });
    expect(p.reorderLevel).toBeNull(); // negative rejected -> cleared
  });

  it('low-stock alert fires at the product\'s own re-order level, not the global one', async () => {
    // Global low threshold is 5. Give this product a level of 10 and stock 9:
    // the old global rule would NOT flag it; the per-product rule must.
    await addProduct({ name: P + 'hi', price: 50, stock: 9, reorderLevel: 10 });
    await _test.notifyStaffAlerts();
    const p = await _test.mockDb().collection('products').findOne({ name: P + 'hi' });
    expect(p.alertedLowAt).toBeTruthy();
  });

  it('a product above its re-order level is not flagged low', async () => {
    await addProduct({ name: P + 'ok', price: 50, stock: 30, reorderLevel: 5 });
    await _test.notifyStaffAlerts();
    const p = await _test.mockDb().collection('products').findOne({ name: P + 'ok' });
    expect(p.alertedLowAt).toBeFalsy();
  });

  it('reorder suggestions include a no-sales-rate item that is at/below its level', async () => {
    await addProduct({ name: P + 'sug', price: 200, stock: 3, reorderLevel: 6, buyingPrice: 120 });
    const r = await request(app).get('/api/admin/purchase-orders/suggest').set(bearer(token));
    expect(r.status).toBe(200);
    const items = r.body.suppliers.flatMap(s => s.items);
    const row = items.find(i => i.name === P + 'sug');
    expect(row).toBeTruthy();
    expect(row.suggestedQty).toBeGreaterThan(0);
  });
});
