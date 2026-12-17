// Goods past their date sell at 10% off, or at whatever the owner sets in HQ.
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { col } = require('../lib/db');
const { productCache } = require('../lib/cache');
const { applyPricingRules } = require('../lib/pricing');
const { todayKey, expiryDayText } = require('../lib/expiry');
const { placeOrder } = require('../lib/orders');
const { addExpiredGoodsSale } = require('../lib/seed');
const { announceFlashSale } = require('../lib/deals');
const { repeatOrdersTick } = require('../lib/repeatOrders');
const { getOwnerToken, bearer, customerToken } = require('./helpers');

const DAY = 24 * 3600 * 1000;
const uniq = (s) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
const inDays = (n) => todayKey(new Date(Date.now() + n * DAY)); // saved the way HQ saves a typed date
const phone = () => '07' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
const RULES = '/api/admin/pricing-rules';
let ownerToken;
const auth = () => bearer(ownerToken);

const add = async (fields = {}) => {
  const name = uniq(fields.name || 'ES-Item');
  const r = await request(app).post('/api/admin/products').set(auth()).send({ price: 200, buyingPrice: 120, stock: 50, image: [], ...fields, name });
  return { id: String(r.body.productId), name };
};
const rule = async (discountPercent, conditionValue, name = uniq('ES rule')) => {
  const r = await request(app).post(RULES).set(auth()).send({ name, type: 'expiry', discountPercent, conditionValue });
  expect(r.body.success).toBe(true);
  return String((await request(app).get(RULES).set(auth())).body.find(x => x.name === name)._id);
};
const shown = async (id) => (await request(app).get('/api/products')).body.find(p => String(p._id) === id);
// pushes are saved in the background, so give them a moment to land
const pushNaming = async (text) => {
  for (let i = 0; i < 60; i++) {
    const hit = (await col.notifications_feed.find().toArray()).find(n => String(n.body || '').includes(text));
    if (hit) return hit;
    await new Promise(r => setTimeout(r, 50));
  }
  return null;
};
const order = (id, quantity = 1) => placeOrder({ phone: phone(), customerName: 'ES', items: [{ _id: id, quantity }], paymentMethod: 'delivery' });

const clearRules = async () => {
  const mine = (await col.pricing_rules.find().toArray()).filter(r => r.type === 'expiry' || String(r.name).startsWith('ES '));
  for (const r of mine) await col.pricing_rules.deleteOne({ _id: r._id });
  productCache.del('all_products');
};
beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); await clearRules(); });
afterEach(clearRules);
afterAll(async () => { if (client) await client.close(); });

it('starts with 10% off expired goods, once', async () => {
  await col.shop_settings.deleteOne({ _id: 'expiredGoodsSale_added' });
  expect(await addExpiredGoodsSale()).toBe(true);
  productCache.del('all_products');
  const past = await add({ expiryDate: inDays(-1) });
  const near = await add({ expiryDate: inDays(0) }); // last day, still in date
  expect(await shown(past.id)).toMatchObject({ price: 180, originalPrice: 200, flashSaleDiscount: 10 });
  expect((await shown(near.id)).price).toBe(200);
  expect((await order(past.id, 2)).body.totalPrice).toBe(360);

  // deleted in HQ: it stays away after a restart
  await clearRules();
  expect(await addExpiredGoodsSale()).toBe(false);
  expect((await shown(past.id)).price).toBe(200);
});

it('nothing is discounted without a rule', async () => {
  const past = await shown((await add({ expiryDate: inDays(-5) })).id);
  const near = await shown((await add({ expiryDate: inDays(2) })).id);
  for (const p of [past, near]) {
    expect(p.price).toBe(200);
    expect(p.isFlashSale).toBe(false);
  }
});

it('expired goods go on flash sale at the chosen percentage and can be ordered', async () => {
  const past = await add({ expiryDate: inDays(-5) });
  const near = await add({ expiryDate: inDays(3) });
  const undated = await add();
  await rule(35, 0);

  const p = await shown(past.id);
  expect(p.price).toBe(130);
  expect(p.originalPrice).toBe(200);
  expect(p.isFlashSale).toBe(true);
  expect(p.flashSaleDiscount).toBe(35);
  expect(p.flashSaleExpires).toBeNull(); // no countdown: the sale doesn't end by itself
  expect((await shown(near.id)).price).toBe(200);
  expect((await shown(undated.id)).price).toBe(200);

  const r = await order(past.id, 2);
  expect(r.status).toBe(200);
  expect(r.body.totalPrice).toBe(260);
});

it('follows a change of percentage and stops when switched off', async () => {
  const { id } = await add({ expiryDate: inDays(-1) });
  const ruleId = await rule(50, 0);
  expect((await shown(id)).price).toBe(100);
  await request(app).put(`${RULES}/${ruleId}`).set(auth()).send({ discountPercent: 15 });
  expect((await shown(id)).price).toBe(170);
  await request(app).put(`${RULES}/${ruleId}`).set(auth()).send({ active: false });
  expect((await shown(id)).price).toBe(200);
});

it('never adds two discounts together', async () => {
  await rule(10, 7);
  await rule(30, 0);
  await col.pricing_rules.insertOne({ name: 'ES happy', type: 'happy_hour', discountPercent: 20, startHour: '00:00', endHour: '23:59', active: true });
  const sale = { flashSale: true, flashSaleDiscount: 5, flashSaleExpires: new Date(Date.now() + DAY) };
  const prices = (await applyPricingRules([
    { price: 200, expiryDate: inDays(7) },
    { price: 200, expiryDate: inDays(0) },
    { price: 200, expiryDate: inDays(-3) },
    { price: 200, expiryDate: inDays(-3), ...sale }, // a sale started on the item itself comes first
    { price: 200, expiryDate: inDays(8) }            // only the happy hour
  ])).map(p => p.price);
  expect(prices).toEqual([180, 140, 140, 190, 160]);
});

it('tells the customer when goods are past their date', async () => {
  const { id, name } = await add({ name: 'Zedoko', expiryDate: inDays(-4) });
  const text = expiryDayText(inDays(-4));
  await rule(35, 3);
  expect((await shown(id)).flashSaleReason).toBe('Clearance · Expiry date ' + text);
  const near = await add({ expiryDate: inDays(2) });
  const onOffer = await shown(near.id); // close to its date: on offer, no reason given
  expect(onOffer.isFlashSale).toBe(true);
  expect(onOffer.flashSaleReason).toBe('');

  // on the order, for the customer and for packing
  const placed = await order(id);
  expect(placed.body.items[0].expiredOn).toBe(inDays(-4));
  expect((await order(near.id)).body.items[0]).not.toHaveProperty('expiredOn');

  // the shopping assistant
  const chat = await request(app).post('/api/ai/chat').send({ message: `add ${name} to cart` });
  expect(chat.body.response).toContain('Clearance · Expiry date ' + text);

  // the flash sale notification
  const product = (await col.products.find().toArray()).find(x => String(x._id) === id);
  expect(await announceFlashSale({ ...product, flashSale: true, flashSaleDiscount: 20, flashSaleExpires: new Date(Date.now() + DAY) })).toBe(true);
  const note = await pushNaming(`${name} (`);
  expect(note.body).toContain(`(Clearance · Expiry date ${text})`);
});

it('names expired goods in a repeat order reminder', async () => {
  const { id, name } = await add({ expiryDate: inDays(-2) });
  const good = await add();
  const who = phone();
  await customerToken(request, app, who);
  const plan = { name: uniq('ES plan'), phone: who, items: [{ _id: id, name, quantity: 1 }, { _id: good.id, name: good.name, quantity: 1 }], days: [0, 1, 2, 3, 4, 5, 6], hour: 10, active: true, nextRunAt: new Date(Date.now() + 2 * 3600 * 1000) };
  const { insertedId } = await col.repeat_orders.insertOne(plan);
  try {
    await repeatOrdersTick();
    const note = await pushNaming(plan.name);
    expect(note.body).toContain(`Past the expiry date: ${name}.`);
    expect(note.body).not.toContain(good.name);
  } finally { await col.repeat_orders.deleteOne({ _id: insertedId }); }
});

it('HQ gets the normal price next to the sale price', async () => {
  const { id } = await add({ price: 199.5, expiryDate: inDays(-1) });
  await rule(40, 0);
  const p = (await request(app).get('/api/admin/products').set(auth())).body.find(x => String(x._id) === id);
  expect(p.price).toBe(119.7); // priced in cents, so the sale price keeps them
  expect(p.originalPrice).toBe(199.5);
});

it('marks expired goods sold at the till on the sale and in the audit log', async () => {
  const old = await add({ expiryDate: inDays(-1) });
  const good = await add();
  const items = [{ productId: old.id, qty: 1, price: 200 }, { productId: good.id, qty: 1, price: 200 }];
  const r = await request(app).post('/api/admin/sales').set(auth()).send({ items, paymentMethod: 'cash', amountGiven: 400 });
  expect(r.body.success).toBe(true);
  const sale = (await col.sales.find().toArray()).find(s => String(s._id) === String(r.body.saleId));
  expect(sale.items.map(i => !!i.expired)).toEqual([true, false]);
  const logs = (await col.audit_logs.find().toArray()).filter(l => l.action === 'expired_item_sold');
  expect(logs.some(l => JSON.stringify(l).includes(old.name))).toBe(true);
});

it('the shopping assistant never sends the cost price', async () => {
  const { name } = await add({ name: 'Zedoko' });
  const r = await request(app).post('/api/ai/chat').send({ message: `add ${name} to cart` });
  expect(r.body.action.product.name).toBe(name);
  expect(r.body.action.product.price).toBe(200);
  expect(r.body.action.product).not.toHaveProperty('buyingPrice');
});

it('HQ lists goods as expired only once their last day is over', async () => {
  const past = await add({ name: 'ES-Past', expiryDate: inDays(-1) });
  const today = await add({ name: 'ES-Today', expiryDate: inDays(0) });
  const week = await add({ name: 'ES-Week', expiryDate: inDays(7) });
  const later = await add({ name: 'ES-Later', expiryDate: inDays(8) });
  const r = (await request(app).get('/api/admin/summary').set(auth())).body;
  const names = (list) => list.map(p => p.name).filter(n => [past, today, week, later].some(x => x.name === n)).sort();
  expect(names(r.expired)).toEqual([past.name]);
  expect(names(r.expiringSoon)).toEqual([today.name, week.name].sort());

  // the HQ assistant gives the same two lists, however it is asked
  for (const message of ['which goods expire soon', 'what is expiring soon', 'anything expired?', 'what expires today']) {
    const chat = await request(app).post('/api/admin/ai/chat').set(auth()).send({ message });
    const [old, soon] = chat.body.response.split('Expiring Soon');
    expect(old).toContain(past.name);
    expect(old).not.toContain(today.name);
    expect(soon).toContain(today.name);
  }
});
