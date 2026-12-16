// Prices the shop shows and charges: cents, sales and the normal price behind them.
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client, _test } = require('../server');
const { getOwnerToken, bearer, REAUTH } = require('./helpers');

let seq = 0;
const freshPhone = () => { seq += 1; return '07' + String((Date.now() + seq * 7919) % 1e8).padStart(8, '0'); };
let ownerToken;
const auth = () => bearer(ownerToken);
const addProduct = async (fields) => {
  const r = await request(app).post('/api/admin/products').set(auth()).send({ buyingPrice: 0.1, stock: 5000, image: [], name: `Price ${Date.now()}${seq++}`, ...fields });
  return String(r.body.productId);
};
const inHq = async (id) => (await request(app).get('/api/admin/products').set(auth())).body.find(p => String(p._id) === id);
const flashSale = (id, pct) => request(app).post(`/api/admin/products/${id}/flash-sale`).set(auth()).send({ flashSale: true, flashSaleDiscount: pct, durationHours: 24 });
const order = (id, quantity) => _test.placeOrder({ phone: freshPhone(), customerName: 'T', items: [{ _id: id, quantity }], paymentMethod: 'delivery', deliveryLocation: 'Kapsoya, gate 4' });

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { if (client) await client.close(); });

describe('Shop prices', () => {
  it('charges cents as they were typed', async () => {
    const gram = await addProduct({ price: 0.4, unit: 'g', soldLoose: true, qtyStep: 50 });
    const sweet = await addProduct({ price: 12.5 });
    expect((await inHq(gram)).price).toBe(0.4);
    expect((await order(gram, 500)).body.itemsTotal).toBe(200);
    expect((await order(sweet, 4)).body.itemsTotal).toBe(50);
  });

  it('keeps sale prices in whole shillings unless the normal price has cents', async () => {
    const bread = await addProduct({ price: 65 });
    const sweet = await addProduct({ price: 12.5 });
    const gum = await addProduct({ price: 1 });
    await flashSale(bread, 10);
    await flashSale(sweet, 10);
    await flashSale(gum, 60);
    expect((await inHq(bread)).price).toBe(59);
    expect((await inHq(sweet)).price).toBe(11.25);
    expect((await inHq(gum)).price).toBe(0.4);
  });

  it('sends HQ the normal price next to the sale price', async () => {
    const id = await addProduct({ price: 200 });
    await flashSale(id, 30);
    expect(await inHq(id)).toMatchObject({ price: 140, originalPrice: 200 });
  });
});

describe('Combos permission', () => {
  it('is saved for staff and opens the combos list', async () => {
    const username = 'combo_' + Date.now();
    await request(app).post('/api/admin/users').set(auth()).send({ username, password: 'staffpass123', name: 'Combo', role: 'cashier', permissions: ['sales', 'bundles'], ...REAUTH });
    const login = await request(app).post('/api/admin/login').send({ username, password: 'staffpass123' });
    expect(login.body.user.permissions).toContain('bundles');
    expect((await request(app).get('/api/admin/bundles').set(bearer(login.body.token))).status).toBe(200);
  });
});
