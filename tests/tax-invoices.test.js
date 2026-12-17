// Tax is declared on what the customer really paid for the goods: after
// vouchers and combo deals, in the right KRA category, and a credit note takes
// back exactly what its invoice declared.
const request = require('supertest');
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { getOwnerToken, customerToken, bearer, REAUTH } = require('./helpers');
const { col } = require('../lib/db');
const { invoiceOrder, toVscuPayload } = require('../lib/etims');
const { idFilter } = require('../lib/util');

let seq = 0;
const freshPhone = () => '07' + String(Date.now() + (seq += 61) * 7919 + Math.floor(Math.random() * 1e8)).slice(-8);
const uniq = (s) => `${s}${Date.now()}${(seq += 1)}`;
let ownerToken = null;
const owner = () => bearer(ownerToken);
const post = (url, body, auth = owner()) => request(app).post(url).set(auth).send(body);
const taxSettings = (body) => request(app).put('/api/admin/tax/settings').set(owner()).send(body);
const cents = (list, pick) => Math.round(list.reduce((s, x) => s + pick(x) * 100, 0)) / 100;

const makeProduct = async (price, taxCategory = 'B') => String((await post('/api/admin/products',
  { name: uniq('TAX-Item '), price, buyingPrice: 1, stock: 500, image: [], taxCategory })).body.productId);
const makeCoupon = async (type, value) => {
  const code = uniq('TAX');
  expect((await post('/api/admin/coupons', { code, type, value })).body.success).toBe(true);
  return code;
};
const deliver = async (items, over = {}, phone = freshPhone()) => {
  const placed = await post('/api/orders', { customerName: 'Tax', items, paymentMethod: 'delivery', ...over }, bearer(await customerToken(request, app, phone)));
  expect(placed.body.success).toBe(true);
  await request(app).put('/api/admin/orders/' + placed.body.orderId).set(owner()).send({ status: 'delivered' });
  return { ...placed.body, id: String(placed.body.orderId) };
};
const invoice = async (sourceId, type = 'invoice') => {
  for (let i = 0; i < 40; i++) {
    const inv = await col.tax_invoices.findOne({ sourceId: String(sourceId), type });
    if (inv) return JSON.parse(JSON.stringify(inv));
    await new Promise(r => setTimeout(r, 50));
  }
  return null;
};

beforeAll(async () => {
  await connectDb();
  ownerToken = await getOwnerToken(request, app);
  await taxSettings({ enabled: true, kraPin: 'P051234567X', defaultCategory: 'B', pricesIncludeVat: true });
});
afterAll(async () => {
  await taxSettings({ enabled: false, pricesIncludeVat: true });
  if (client) await client.close();
});

describe('Invoices for online orders', () => {
  it('a voucher lowers the sale and the VAT', async () => {
    const o = await deliver([{ _id: await makeProduct(1160), quantity: 1 }], { couponCode: await makeCoupon('fixed', 232) });
    expect(o.totalPrice).toBe(928);
    expect(await invoice(o.id)).toMatchObject({ gross: 928, totalTaxable: 800, totalTax: 128 });
  });

  it('so does a combo deal, and only on the goods in the combo', async () => {
    const [a, b, other] = [await makeProduct(1000, 'B'), await makeProduct(1000, 'B'), await makeProduct(1000, 'A')];
    await post('/api/admin/bundles', { name: uniq('Tax combo '), items: [{ productId: a, qty: 1 }, { productId: b, qty: 1 }], priceType: 'fixed', value: 1160 });
    const o = await deliver([{ _id: a, quantity: 1 }, { _id: b, quantity: 1 }, { _id: other, quantity: 1 }]);
    expect(o.totalPrice).toBe(2160);
    const inv = await invoice(o.id);
    expect(inv).toMatchObject({ gross: 2160, totalTax: 160 });
    expect(inv.byCategory.B).toMatchObject({ taxable: 1000, tax: 160 });
    expect(inv.byCategory.A).toMatchObject({ taxable: 1000, tax: 0 });
  });

  it('both together, with prices that do not divide evenly, add up to the cent', async () => {
    const [a, b, c] = [await makeProduct(99.99, 'B'), await makeProduct(33.33, 'E'), await makeProduct(47.5, 'A')];
    await post('/api/admin/bundles', { name: uniq('Odd combo '), items: [{ productId: a, qty: 2 }, { productId: c, qty: 1 }], priceType: 'percent', value: 13 });
    const o = await deliver([{ _id: a, quantity: 3 }, { _id: b, quantity: 7 }, { _id: c, quantity: 1 }], { couponCode: await makeCoupon('percent', 7) });
    expect(o.discount).toBeGreaterThan(0);
    expect(o.bundleSavings).toBeGreaterThan(0);
    const inv = await invoice(o.id);
    expect(inv.gross).toBe(cents([o.itemsTotal, -o.discount, -o.bundleSavings], x => x));
    expect(cents(inv.lines, l => l.total)).toBe(inv.gross);
    expect(cents(inv.lines, l => l.taxable + l.tax)).toBe(inv.gross);
    expect(inv.lines.every(l => l.total >= 0)).toBe(true);
  });

  it('wallet cash is a way of paying, not a discount', async () => {
    const phone = freshPhone();
    await customerToken(request, app, phone);
    await col.loyalty.updateOne({ phone }, { $set: { phone, points: 0, walletBalance: 500 } }, { upsert: true });
    const o = await deliver([{ _id: await makeProduct(1160), quantity: 1 }], { useWallet: true }, phone);
    expect(o.walletApplied).toBe(500);
    expect(await invoice(o.id)).toMatchObject({ gross: 1160, totalTax: 160 });
  });

  it('a combo order from before its goods were saved on it still adds up', async () => {
    const [a, b] = [await makeProduct(300, 'B'), await makeProduct(100, 'A')];
    const inv = await invoiceOrder({
      _id: uniq('old-order-'), items: [{ _id: a, name: 'A', price: 300, quantity: 1 }, { _id: b, name: 'B', price: 100, quantity: 1 }],
      discount: 0, bundleSavings: 100, bundlesApplied: [{ name: 'Old', sets: 1, savings: 100 }], paymentMethod: 'delivery', customerId: freshPhone()
    });
    expect(inv.gross).toBe(300);
    expect(inv.lines.map(l => l.total)).toEqual([225, 75]);
  });

  it('an order with no discount is invoiced as before', async () => {
    const o = await deliver([{ _id: await makeProduct(116), quantity: 2 }]);
    expect(await invoice(o.id)).toMatchObject({ gross: 232, totalTaxable: 200, totalTax: 32 });
  });

  it('what goes to KRA shows the discount and adds up', async () => {
    const o = await deliver([{ _id: await makeProduct(1160), quantity: 1 }], { couponCode: await makeCoupon('fixed', 232) });
    const sent = toVscuPayload(await invoice(o.id));
    expect(sent).toMatchObject({ totAmt: 928, totTaxblAmt: 800, totTaxAmt: 128, taxblAmtB: 800, taxAmtB: 128 });
    expect(sent.itemList[0]).toMatchObject({ prc: 1160, splyAmt: 1160, dcAmt: 232, dcRt: 20, totAmt: 928, taxblAmt: 800, taxAmt: 128 });
  });

  it('cancelling a discounted order takes back exactly what was declared', async () => {
    const o = await deliver([{ _id: await makeProduct(1160), quantity: 1 }], { couponCode: await makeCoupon('fixed', 232) });
    const inv = await invoice(o.id);
    await request(app).put('/api/admin/orders/' + o.id).set(owner()).send({ status: 'cancelled' });
    expect(await invoice(o.id, 'credit_note')).toMatchObject({ gross: inv.gross, totalTax: inv.totalTax, originalInvoiceNo: inv.invoiceNo, sign: -1 });
  });
});

describe('Credit notes', () => {
  const sell = async (productId, price, qty = 1) => String((await post('/api/admin/sales', { items: [{ productId, qty, price }], paymentMethod: 'cash', amountGiven: price * qty })).body.saleId);
  const voidSale = (id) => request(app).delete('/api/admin/sales/' + id).set(owner()).send(REAUTH);

  it('keep the tax category of the goods', async () => {
    const id = await sell(await makeProduct(500, 'A'), 500);
    const inv = await invoice(id);
    expect(inv).toMatchObject({ gross: 500, totalTax: 0 });
    await voidSale(id);
    const note = await invoice(id, 'credit_note');
    expect(note).toMatchObject({ gross: 500, totalTax: 0 });
    expect(note.byCategory).toEqual(inv.byCategory);
  });

  it('do not add VAT twice when shelf prices leave it out', async () => {
    await taxSettings({ pricesIncludeVat: false });
    try {
      const id = await sell(await makeProduct(100), 100);
      expect(await invoice(id)).toMatchObject({ gross: 116, totalTax: 16 });
      await voidSale(id);
      expect(await invoice(id, 'credit_note')).toMatchObject({ gross: 116, totalTax: 16 });
      const o = await deliver([{ _id: await makeProduct(1000), quantity: 1 }], { couponCode: await makeCoupon('fixed', 200) });
      const inv = await invoice(o.id);
      expect(inv).toMatchObject({ gross: 928, totalTaxable: 800, totalTax: 128 });
      const line = toVscuPayload(inv).itemList[0];
      expect(Math.round((line.splyAmt - line.dcAmt) * 100) / 100).toBe(line.totAmt);
    } finally { await taxSettings({ pricesIncludeVat: true }); }
  });

  const giveBack = (id, items) => post(`/api/admin/sales/${id}/returns`, { items, refundMethod: 'cash', reason: 'changed mind' });
  const notes = async (id, n) => {
    let list = [];
    for (let i = 0; i < 40 && list.length < n; i++) {
      list = await col.tax_invoices.find({ sourceId: id, type: 'credit_note' }).toArray();
      if (list.length < n) await new Promise(r => setTimeout(r, 50));
    }
    return JSON.parse(JSON.stringify(list));
  };

  it('a part-return takes back the tax on those goods only, and all the parts add up to the invoice', async () => {
    const [a, b] = [await makeProduct(99.99, 'B'), await makeProduct(50, 'A')];
    const id = String((await post('/api/admin/sales', { items: [{ productId: a, qty: 3, price: 99.99 }, { productId: b, qty: 2, price: 50 }], paymentMethod: 'cash', amountGiven: 500 })).body.saleId);
    const inv = await invoice(id);
    expect((await giveBack(id, [{ index: 0, qty: 1 }])).body.refund).toBe(99.99);
    const [first] = await notes(id, 1);
    expect(first).toMatchObject({ gross: 99.99, totalTax: 13.79, originalInvoiceNo: inv.invoiceNo, sign: -1 });
    expect(first.lines).toHaveLength(1);
    expect(first.lines[0].qty).toBe(1);

    await giveBack(id, [{ index: 0, qty: 1 }, { index: 1, qty: 1 }]);
    await giveBack(id, [{ index: 0, qty: 1 }, { index: 1, qty: 1 }]);
    const all = await notes(id, 3);
    expect(all).toHaveLength(3);
    expect(cents(all, n => n.gross)).toBe(inv.gross);
    expect(cents(all, n => n.totalTax)).toBe(inv.totalTax);
    expect(cents(all, n => n.totalTaxable)).toBe(inv.totalTaxable);
  });

  it('a sale part-returned before this was fixed is still credited in full at the end', async () => {
    const id = await sell(await makeProduct(116), 116, 3);
    const inv = await invoice(id);
    await giveBack(id, [{ index: 0, qty: 1 }]);
    await notes(id, 1);
    // how the old version left it: one return, no note, no mark
    await col.tax_invoices.deleteOne({ sourceId: id, type: 'credit_note' });
    await col.sales.updateOne(idFilter(id), { $unset: { returnsCredited: '' } });
    await giveBack(id, [{ index: 0, qty: 2 }]);
    const all = await notes(id, 1);
    expect(cents(all, n => n.totalTax)).toBe(inv.totalTax);
  });

  it('no invoice, no credit note', async () => {
    await taxSettings({ enabled: false });
    let id;
    try { id = await sell(await makeProduct(116), 116, 2); } finally { await taxSettings({ enabled: true }); }
    expect((await giveBack(id, [{ index: 0, qty: 1 }])).body.success).toBe(true);
    await new Promise(r => setTimeout(r, 200));
    expect(await col.tax_invoices.countDocuments({ sourceId: id })).toBe(0);
  });
});
