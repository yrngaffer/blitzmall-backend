// F2 debt/chei repayment: a customer paying down what the shop recorded they
// owe — from wallet or by M-Pesa — with partial payments, and never touching
// anyone else's balance.
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';
process.env.MPESA_MOCK_ENABLED = 'true'; // 3-second M-Pesa simulator

const { app, connectDb, client, _test } = require('../server');
const { getOwnerToken, customerToken, bearer } = require('./helpers');

let phoneSeq = 0;
const freshPhone = () => { phoneSeq += 1; return '07' + String((Date.now() + phoneSeq * 7919 + Math.floor(Math.random() * 1e8)) % 1e8).padStart(8, '0'); };
const waitFor = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 250)); }
  return fn();
};

let ownerToken;
const auth = () => bearer(ownerToken);

// Record a debt against a phone (as the shop does at the till).
const addDebt = async (phone, amount, name = 'Debtor') => {
  const r = await request(app).post('/api/admin/credit').set(auth()).send({ customerName: name, phone, amount });
  expect(r.body.success).toBe(true);
  return r.body.creditId;
};
// Give a phone wallet cash directly on its loyalty card.
const setWallet = async (phone, walletBalance) => {
  await _test.mockDb().collection('loyalty').updateOne(
    { phone }, { $set: { phone, walletBalance, points: 0, tier: 'Bronze', updatedAt: new Date() } }, { upsert: true }
  );
};
const outstanding = async (token) => (await request(app).get('/api/customer/credit/history').set(bearer(token))).body.outstanding;

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { delete process.env.MPESA_MOCK_ENABLED; if (client) await client.close(); });

describe('Debt repayment from wallet', () => {
  it('pays part of a debt, then clears it, debiting the wallet each time', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await addDebt(phone, 500);
    await setWallet(phone, 1000);
    expect(await outstanding(token)).toBe(500);

    const p1 = await request(app).post('/api/customer/credit/pay-wallet').set(bearer(token)).send({ amount: 200 });
    expect(p1.body.success).toBe(true);
    expect(p1.body.paid).toBe(200);
    expect(p1.body.outstanding).toBe(300);
    expect(p1.body.walletBalance).toBe(800);

    const p2 = await request(app).post('/api/customer/credit/pay-wallet').set(bearer(token)).send({ amount: 300 });
    expect(p2.body.outstanding).toBe(0);
    expect(p2.body.walletBalance).toBe(500);
    expect(await outstanding(token)).toBe(0);
  });

  it('caps the payment at what is owed — never overpays', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await addDebt(phone, 100);
    await setWallet(phone, 1000);
    const r = await request(app).post('/api/customer/credit/pay-wallet').set(bearer(token)).send({ amount: 999 });
    expect(r.body.paid).toBe(100);
    expect(r.body.walletBalance).toBe(900); // only KES 100 taken
    expect(r.body.outstanding).toBe(0);
  });

  it('rejects when the wallet has too little cash', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await addDebt(phone, 500);
    await setWallet(phone, 50);
    const r = await request(app).post('/api/customer/credit/pay-wallet').set(bearer(token)).send({ amount: 500 });
    expect(r.statusCode).toBe(400);
    expect(await outstanding(token)).toBe(500); // untouched
  });

  it('rejects when there is no outstanding balance', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await setWallet(phone, 1000);
    const r = await request(app).post('/api/customer/credit/pay-wallet').set(bearer(token)).send({ amount: 100 });
    expect(r.statusCode).toBe(400);
  });

  it('only ever pays the signed-in customer\'s own debt', async () => {
    const mine = freshPhone(), theirs = freshPhone();
    const myToken = await customerToken(request, app, mine);
    const theirToken = await customerToken(request, app, theirs);
    await addDebt(mine, 300);
    await addDebt(theirs, 400);
    await setWallet(mine, 1000);
    const r = await request(app).post('/api/customer/credit/pay-wallet').set(bearer(myToken)).send({ amount: 1000 });
    expect(r.body.paid).toBe(300); // capped to my own debt, not mine+theirs
    // The other customer's debt is untouched.
    expect(await outstanding(theirToken)).toBe(400);
  });

  it('requires a signed-in customer', async () => {
    const r = await request(app).post('/api/customer/credit/pay-wallet').send({ amount: 100 });
    expect(r.statusCode).toBe(401);
  });
});

describe('Overdue-debt reminders', () => {
  it('reminds a phone that owes money once, then throttles it', async () => {
    const phone = freshPhone();
    await addDebt(phone, 250);
    const first = await _test.remindOverdueDebts();
    expect(first).toBeGreaterThanOrEqual(1);
    const row = await _test.mockDb().collection('credit').findOne({ phone, paid: { $ne: true } });
    expect(row.lastRemindedAt).toBeTruthy();
    // A second immediate sweep must NOT re-remind this phone.
    const before = row.lastRemindedAt;
    await _test.remindOverdueDebts();
    const again = await _test.mockDb().collection('credit').findOne({ phone });
    expect(new Date(again.lastRemindedAt).getTime()).toBe(new Date(before).getTime());
  });
});

describe('Debt repayment by M-Pesa (simulated)', () => {
  it('reduces the balance only after the payment confirms', async () => {
    const phone = freshPhone();
    const token = await customerToken(request, app, phone);
    await addDebt(phone, 400);
    const r = await request(app).post('/api/customer/credit/pay-mpesa').set(bearer(token)).send({ amount: 400, phone: '0712345678' });
    expect(r.body.success).toBe(true);
    expect(await outstanding(token)).toBe(400); // not yet — waiting on M-Pesa
    expect(await waitFor(async () => (await outstanding(token)) === 0)).toBe(true);
  });
});
