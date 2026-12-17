// F3 cross-product bundles / combo deals + bundle bonus points.
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';
process.env.MPESA_MOCK_ENABLED = 'true';

const { app, connectDb, client } = require('../server');
const { getOwnerToken, customerToken, bearer } = require('./helpers');
const { applyBundles } = require('../lib/bundles');
const { col } = require('../lib/db');
const { idFilter } = require('../lib/util');

let phoneSeq = 0;
const freshPhone = () => { phoneSeq += 1; return '07' + String((Date.now() + phoneSeq * 7919 + Math.floor(Math.random() * 1e8)) % 1e8).padStart(8, '0'); };
const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}`;

let ownerToken;
const auth = () => bearer(ownerToken);
const addProduct = async (name, price) => {
  const r = await request(app).post('/api/admin/products').set(auth()).send({ name: uniq(name), category: 'Bundle', price, buyingPrice: price * 0.6, stock: 100, image: [] });
  expect(r.body.success).toBe(true);
  return String(r.body.productId);
};
const makeBundle = async (body) => {
  const r = await request(app).post('/api/admin/bundles').set(auth()).send(body);
  return r;
};

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { delete process.env.MPESA_MOCK_ENABLED; if (client) await client.close(); });

describe('applyBundles (pure pricing engine)', () => {
  const lines = [{ productId: 'A', quantity: 2, price: 100 }, { productId: 'B', quantity: 1, price: 50 }];
  it('fixed-price bundle saves the difference from the normal set price', () => {
    const b = [{ _id: '1', name: 'Combo', items: [{ productId: 'A', qty: 1 }, { productId: 'B', qty: 1 }], priceType: 'fixed', value: 120 }];
    const r = applyBundles(lines, b);           // normal set = 150, price 120 -> save 30 for 1 set
    expect(r.bundleSavings).toBe(30);
  });
  it('percent bundle discounts the set', () => {
    const b = [{ _id: '1', name: 'Combo', items: [{ productId: 'A', qty: 1 }, { productId: 'B', qty: 1 }], priceType: 'percent', value: 10 }];
    expect(applyBundles(lines, b).bundleSavings).toBe(15); // 10% of 150
  });
  it('does not count half a kilo as a whole unit', () => {
    const b = [{ _id: '1', name: 'Combo', items: [{ productId: 'S', qty: 1 }, { productId: 'M', qty: 1 }], priceType: 'fixed', value: 200 }];
    const basket = (kg) => [{ productId: 'S', quantity: kg, price: 200 }, { productId: 'M', quantity: 2, price: 60 }];
    expect(applyBundles(basket(0.5), b).bundleSavings).toBe(0);
    expect(applyBundles(basket(1), b).bundleSavings).toBe(60);
    expect(applyBundles(basket(1.75), b).bundleSavings).toBe(60);
  });
  it('counts whole sets only and adds bonus points per set', () => {
    const many = [{ productId: 'A', quantity: 4, price: 100 }, { productId: 'B', quantity: 3, price: 50 }];
    const b = [{ _id: '1', name: 'Combo', items: [{ productId: 'A', qty: 2 }, { productId: 'B', qty: 1 }], priceType: 'percent', value: 10, bonusPoints: 5 }];
    const r = applyBundles(many, b); // sets = min(floor(4/2), floor(3/1)) = 2; set normal = 250; 10% = 25 -> 50
    expect(r.bundleSavings).toBe(50);
    expect(r.bundleBonusPoints).toBe(10);
  });
  it('ignores inactive or expired bundles', () => {
    const b = [
      { _id: '1', name: 'Off', items: [{ productId: 'A', qty: 1 }, { productId: 'B', qty: 1 }], priceType: 'fixed', value: 1, active: false },
      { _id: '2', name: 'Old', items: [{ productId: 'A', qty: 1 }, { productId: 'B', qty: 1 }], priceType: 'fixed', value: 1, expiresAt: '2000-01-01' }
    ];
    expect(applyBundles(lines, b).bundleSavings).toBe(0);
  });
  it('never claims a unit for two bundles', () => {
    const basket = [{ productId: 'A', quantity: 1, price: 100 }, { productId: 'B', quantity: 1, price: 50 }];
    const b = [
      { _id: '1', name: 'AAA', items: [{ productId: 'A', qty: 1 }, { productId: 'B', qty: 1 }], priceType: 'percent', value: 50 },
      { _id: '2', name: 'BBB', items: [{ productId: 'A', qty: 1 }, { productId: 'B', qty: 1 }], priceType: 'percent', value: 50 }
    ];
    // Only one set exists; the first bundle (alphabetical) claims it, the second gets nothing.
    expect(applyBundles(basket, b).bundleSavings).toBe(75);
  });
});

describe('Bundles end-to-end', () => {
  it('rejects a bundle with fewer than two products', async () => {
    const a = await addProduct('Solo', 100);
    const r = await makeBundle({ name: uniq('Bad'), items: [{ productId: a, qty: 1 }], priceType: 'fixed', value: 50 });
    expect(r.statusCode).toBe(400);
  });

  it('applies the discount at checkout and awards bonus points on delivery', async () => {
    const a = await addProduct('Bread', 60);
    const b = await addProduct('Milk', 55);
    const mk = await makeBundle({ name: uniq('Breakfast'), items: [{ productId: a, qty: 1 }, { productId: b, qty: 1 }], priceType: 'fixed', value: 100, bonusPoints: 20 });
    expect(mk.body.success).toBe(true);

    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    const placed = await request(app).post('/api/orders').set(bearer(token)).send({
      customerId: phone, customerName: 'Bundle Buyer',
      items: [{ _id: a, name: 'Bread', quantity: 1 }, { _id: b, name: 'Milk', quantity: 1 }],
      paymentMethod: 'delivery'
    });
    expect(placed.body.success).toBe(true);
    // Normal 115, bundle price 100 -> KES 15 saved.
    expect(placed.body.bundleSavings).toBe(15);
    expect(placed.body.totalPrice).toBe(100);

    // Deliver it -> base points on KES 100 + 20 bundle bonus.
    const orderId = placed.body.orderId;
    const d = await request(app).put('/api/admin/orders/' + orderId).set(auth()).send({ status: 'delivered' });
    expect(d.body.success).toBe(true);
    const acct = await request(app).get('/api/customers/' + phone).set(bearer(token));
    expect(acct.body.loyaltyPoints).toBeGreaterThanOrEqual(20); // at least the bundle bonus
  });

  it('does not discount when only part of the bundle is in the basket', async () => {
    const a = await addProduct('Tea', 80);
    const b = await addProduct('Sugar', 120);
    await makeBundle({ name: uniq('TeaTime'), items: [{ productId: a, qty: 1 }, { productId: b, qty: 1 }], priceType: 'percent', value: 20 });
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    const placed = await request(app).post('/api/orders').set(bearer(token)).send({
      customerId: phone, customerName: 'Partial', items: [{ _id: a, name: 'Tea', quantity: 1 }], paymentMethod: 'delivery'
    });
    expect(placed.body.success).toBe(true);
    expect(placed.body.bundleSavings || 0).toBe(0);
    expect(placed.body.totalPrice).toBe(80);
  });

  it('keeps the combo price when staff confirm the delivery fee', async () => {
    const a = await addProduct('Rice', 1000);
    const b = await addProduct('Oil', 1000);
    await makeBundle({ name: uniq('FeeCombo'), items: [{ productId: a, qty: 1 }, { productId: b, qty: 1 }], priceType: 'fixed', value: 1500 });
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await col.loyalty.updateOne({ phone }, { $set: { phone, points: 0, walletBalance: 200 } }, { upsert: true });
    const placed = await request(app).post('/api/orders').set(bearer(token)).send({
      customerName: 'Fee', items: [{ _id: a, quantity: 1 }, { _id: b, quantity: 1 }], paymentMethod: 'delivery', useWallet: true
    });
    expect(placed.body.totalPrice).toBe(1300); // 2000 goods - 500 combo - 200 wallet
    const order = () => col.orders.findOne(idFilter(placed.body.orderId));
    const setFee = (deliveryFee) => request(app).put('/api/admin/orders/' + placed.body.orderId).set(auth()).send({ deliveryFee });

    await setFee(0);
    expect((await order()).totalPrice).toBe(1300);
    await setFee(150);
    expect((await order()).totalPrice).toBe(1450);
    const told = await col.notifications_feed.find({ phone }).toArray();
    expect(told.some(n => /Final amount due: KES 1450\./.test(n.body))).toBe(true);

    // Paid in full, then the same fee saved again: nothing more is owed.
    await col.orders.updateOne(idFilter(placed.body.orderId), { $set: { amountPaid: 1450, paymentStatus: 'paid' } });
    await setFee(150);
    expect(await order()).toMatchObject({ totalPrice: 1450, paymentStatus: 'paid' });
  });
});
