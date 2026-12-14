const request = require('supertest');

// Airtel Money till sales used to be saved as cash, which inflated the drawer
// count at shift close. They are their own payment method now.
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { getOwnerToken, bearer } = require('./helpers');

let owner;
let seq = 0;

const createProduct = async (price) => {
  const r = await request(app).post('/api/admin/products').set(owner)
    .send({ image: [], buyingPrice: 0, stock: 50, price, name: 'AIRTEL-Item ' + Date.now() + '-' + (seq += 1) });
  expect(r.body.success).toBe(true);
  return r.body.productId;
};
const sell = async (price, paymentMethod, extra = {}) => {
  const pid = await createProduct(price);
  return request(app).post('/api/admin/sales').set(owner)
    .send({ items: [{ productId: pid, name: 'AIRTEL-Item', price, qty: 1 }], paymentMethod, ...extra });
};

beforeAll(async () => {
  await connectDb();
  owner = bearer(await getOwnerToken(request, app));
});
afterAll(async () => { if (client) await client.close(); });

describe('Airtel Money till sales', () => {
  it('are saved as Airtel and kept out of the cash drawer at shift close', async () => {
    await request(app).post('/api/admin/shifts/end').set(owner).send({ closingCash: 0 }); // close any leftover shift
    expect((await request(app).post('/api/admin/shifts/start').set(owner).send({ startingCash: 1000 })).body.success).toBe(true);

    const airtel = await sell(300, 'airtel');
    expect(airtel.body.success).toBe(true);
    expect((await sell(100, 'cash', { amountGiven: 100 })).body.success).toBe(true);

    const sales = (await request(app).get('/api/admin/sales?limit=5').set(owner)).body;
    expect(sales.find(s => String(s._id) === String(airtel.body.saleId)).paymentMethod).toBe('airtel');

    const end = await request(app).post('/api/admin/shifts/end').set(owner).send({ closingCash: 1100 });
    expect(end.body.summary).toMatchObject({ cashSales: 100, airtelSales: 300, expectedCash: 1100, difference: 0 });
  });

  it('show up as their own total in the sales summary', async () => {
    await sell(250, 'airtel');
    const r = await request(app).get('/api/admin/summary').set(owner);
    expect(r.body.summary.today.airtel).toBeGreaterThanOrEqual(250);
  });
});
