const request = require('supertest');

// Ways a stranger could get at someone else's money: till payment codes, a
// walk-in's points, PIN guessing, recovery, referral farming and rate limits.
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { getOwnerToken, customerToken, bearer, REAUTH } = require('./helpers');
const { col } = require('../lib/db');
const { c2bSecret, recordTillPayment } = require('../lib/mpesa');
const { isWeakPin } = require('../lib/customerAuth');
const { WHEEL_SECTORS, SCRATCH_OUTCOMES, LOYALTY_SETTINGS_DEFAULTS, REFERRAL_MIN_ORDER, outcomeWeights } = require('../lib/loyalty');
const { creditReferralFirstOrder } = require('../lib/customers');
const { trustProxy } = require('../lib/proxies');

let seq = 0;
const freshPhone = () => '07' + String(Date.now() + (seq += 61) * 7919 + Math.floor(Math.random() * 1e8)).slice(-8);
const freshCode = () => ('TK' + Date.now().toString(36) + Math.random().toString(36).slice(2)).toUpperCase().slice(0, 10);
const MIN = 60 * 1000;

let ownerToken = null;
const owner = () => bearer(ownerToken);
const post = (url, body, auth = {}) => request(app).post(url).set(auth).send(body);
const enroll = (phone, over = {}) => post('/api/auth/enroll', { phone, name: 'Shopper', pin: '2846', securityQuestion: 'What was your first phone?', securityAnswer: 'nokia', ...over });
const login = (phone, pin) => post('/api/auth/login', { phone, pin });
const adminFeed = async (since) => (await request(app).get(`/api/notifications/feed?admin=1&since=${encodeURIComponent(since)}`)).body;
const until = async (check) => { for (let i = 0; i < 40; i++) { const v = await check(); if (v) return v; await new Promise(r => setTimeout(r, 25)); } return null; };

const createProduct = async (price) => {
  const r = await post('/api/admin/products', { image: [], buyingPrice: 0, stock: 50, price, name: 'SAFE-Item ' + Date.now() + '-' + (seq += 1) }, owner());
  return r.body.productId;
};
const placeOrder = async (phone, price) => {
  const pid = await createProduct(price);
  const r = await post('/api/orders', { customerName: 'Shopper', items: [{ _id: pid, quantity: 1 }], paymentMethod: 'mpesa' }, bearer(await customerToken(request, app, phone)));
  expect(r.body.success).toBe(true);
  return r.body;
};
const pay = async (amount, over = {}) => {
  const code = freshCode();
  await recordTillPayment({ TransID: code, TransAmount: String(amount), FirstName: 'JANE', MSISDN: 'hashed', BusinessShortCode: '1' });
  if (over.receivedAt) await col.db.collection('mpesa_c2b').updateOne({ _id: code }, { $set: { receivedAt: over.receivedAt } });
  return code;
};
const claim = async (phone, orderId, code) => post('/api/mpesa/claim-code', { orderId, code }, bearer(await customerToken(request, app, phone)));

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
afterAll(async () => { if (client) await client.close(); });

describe('Till payment codes', () => {
  it('never reach the feed anyone can read, nor do names or WhatsApp messages', async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const code = freshCode();
    await post(`/api/payments/c2b/${c2bSecret()}/confirm`, { TransID: code, TransAmount: '512', FirstName: 'JANE', BusinessShortCode: '1' });
    const event = await until(async () => (await adminFeed(since)).find(e => e.title.includes('Till payment') && e.body.includes('512')));
    expect(event).toBeTruthy();
    expect(JSON.stringify(await adminFeed(since))).not.toMatch(new RegExp(`${code}|JANE`));
    // The cashier still sees the code after signing in.
    const list = await request(app).get('/api/admin/till-payments').set(owner());
    expect(list.body.payments.find(p => p.code === code)).toMatchObject({ amount: 512, firstName: 'JANE' });
  });

  it('a payment rung up as plain M-Pesa cannot also pay an online order', async () => {
    const phone = freshPhone();
    const order = await placeOrder(phone, 431);
    const code = await pay(order.totalPrice);
    const pid = await createProduct(order.totalPrice);
    const sale = await post('/api/admin/sales', { items: [{ productId: pid, name: 'x', price: order.totalPrice, qty: 1 }], paymentMethod: 'mpesa' }, owner());
    expect(sale.body.success).toBe(true);
    const r = await claim(phone, order.orderId, code);
    expect(r.statusCode).toBe(409);
    expect((await col.db.collection('mpesa_c2b').findOne({ _id: code })).claimed).toBe(false);
    // Staff have seen the M-Pesa message, so they can still put it on the order.
    const staff = await post('/api/mpesa/claim-code', { orderId: order.orderId, code }, owner());
    expect(staff.body).toMatchObject({ success: true, paymentStatus: 'paid' });
  });

  it('nor can it after the goods were returned', async () => {
    for (const [price, qty] of [[734, 1], [858, 2]]) {
      const phone = freshPhone();
      const order = await placeOrder(phone, price);
      const code = await pay(order.totalPrice);
      const half = order.totalPrice / 2;
      const pid = await createProduct(half);
      const sale = await post('/api/admin/sales', { items: [{ productId: pid, name: 'x', price: half, qty: 2 }], paymentMethod: 'mpesa' }, owner());
      const back = await post(`/api/admin/sales/${sale.body.saleId}/returns`, { items: [{ index: 0, qty }], refundMethod: 'cash', reason: 'damaged' }, owner());
      expect(back.body.success).toBe(true);
      expect((await claim(phone, order.orderId, code)).statusCode).toBe(409);
      expect((await col.db.collection('mpesa_c2b').findOne({ _id: code })).claimed).toBe(false);
    }
  });

  it('nor can the M-Pesa part of a split sale, or a lay-by instalment typed in by hand', async () => {
    const phone = freshPhone();
    const order = await placeOrder(phone, 377);
    const split = await pay(order.totalPrice);
    const pid = await createProduct(900);
    const items = [{ productId: pid, name: 'x', price: 900, qty: 1 }];
    const s = await post('/api/admin/sales', { items, paymentMethod: 'split', cashPart: 900 - order.totalPrice, mpesaPart: order.totalPrice }, owner());
    expect(s.body.success).toBe(true);
    expect((await claim(phone, order.orderId, split)).statusCode).toBe(409);

    const phone2 = freshPhone();
    const order2 = await placeOrder(phone2, 283);
    const instalment = await pay(order2.totalPrice);
    const l = await post('/api/admin/layaways', { phone: freshPhone(), customerName: 'Otieno', items, deposit: order2.totalPrice, method: 'mpesa' }, owner());
    expect(l.body.success).toBe(true);
    expect((await claim(phone2, order2.orderId, instalment)).statusCode).toBe(409);
  });

  it('an old payment cannot pay a new order, a recent one can', async () => {
    const phone = freshPhone();
    const order = await placeOrder(phone, 219);
    const old = await pay(order.totalPrice, { receivedAt: new Date(Date.now() - 2 * 60 * MIN) });
    expect((await claim(phone, order.orderId, old)).statusCode).toBe(409);
    const recent = await pay(order.totalPrice, { receivedAt: new Date(Date.now() - 20 * MIN) });
    expect((await claim(phone, order.orderId, recent)).body).toMatchObject({ success: true, paymentStatus: 'paid' });
  });
});

describe('A walk-in shopper\'s points and wallet', () => {
  it('cannot be taken by signing up with their number, until the owner allows it', async () => {
    const phone = freshPhone();
    await col.loyalty.insertOne({ phone, customerName: '', points: 200, walletBalance: 1000, totalSpent: 4000, tier: 'Bronze', createdAt: new Date() });
    const stranger = await enroll(phone);
    expect(stranger.statusCode).toBe(409);
    expect(stranger.body.needsOwner).toBe(true);
    expect(await col.customers.findOne({ phone })).toBeNull();

    const found = await request(app).get('/api/admin/customers?q=' + phone).set(owner());
    expect(found.body.customers).toEqual([expect.objectContaining({ phone, walkIn: true, points: 200, walletBalance: 1000 })]);
    const detail = await request(app).get('/api/admin/customers/' + phone).set(owner());
    expect(detail.body).toMatchObject({ walkIn: true, security: { signupBlocked: true, signupAllowedUntil: null } });

    expect((await post(`/api/admin/customers/${phone}/allow-signup`, {}, owner())).statusCode).toBe(403); // needs the password
    const ok = await post(`/api/admin/customers/${phone}/allow-signup`, REAUTH, owner());
    expect(ok.body.success).toBe(true);
    expect((await enroll(phone)).body.success).toBe(true);
    const card = await col.loyalty.findOne({ phone });
    expect(card).toMatchObject({ points: 200, walletBalance: 1000 });
    expect(card.signupAllowedUntil).toBeUndefined(); // used up
    expect((await post(`/api/admin/customers/${phone}/allow-signup`, REAUTH, owner())).statusCode).toBe(409);
  });

  it('an approval runs out, and a lay-by alone is protected too', async () => {
    const phone = freshPhone();
    const pid = await createProduct(500);
    const l = await post('/api/admin/layaways', { phone, customerName: 'Achieng', items: [{ productId: pid, price: 500, qty: 1 }], deposit: 200, method: 'cash' }, owner());
    expect(l.body.success).toBe(true);
    expect((await enroll(phone)).statusCode).toBe(409);
    await post(`/api/admin/customers/${phone}/allow-signup`, REAUTH, owner());
    await col.loyalty.updateOne({ phone }, { $set: { signupAllowedUntil: new Date(Date.now() - 1000) } });
    expect((await enroll(phone)).statusCode).toBe(409);
  });

  it('a number holding nothing signs up straight away', async () => {
    const phone = freshPhone();
    await col.loyalty.insertOne({ phone, points: 0, walletBalance: 0, createdAt: new Date() });
    expect((await enroll(phone)).body.success).toBe(true);
    expect((await post(`/api/admin/customers/${freshPhone()}/allow-signup`, REAUTH, owner())).statusCode).toBe(404);
  });
});

describe('PINs', () => {
  it('easy ones are recognised', () => {
    for (const p of ['0000', '111111', '1234', '4321', '012345', '987654', '1212', '121212', '123123', '2580']) expect([p, isWeakPin(p)]).toEqual([p, true]);
    for (const p of ['2846', '1357', '1122', '907214', '1991', '24680']) expect([p, isWeakPin(p, '0712345678')]).toEqual([p, false]);
    expect(isWeakPin('5678', '0712345678')).toBe(true);
    expect(isWeakPin('3917', '0700003917')).toBe(true);
  });

  it('cannot be created, reset or changed to an easy one', async () => {
    const phone = freshPhone();
    expect((await enroll(phone, { pin: '0000' })).body.weakPin).toBe(true);
    expect((await enroll(phone, { pin: phone.slice(-4) })).body.weakPin).toBe(true);
    const { body } = await enroll(phone);
    expect(body.success).toBe(true);
    expect((await post('/api/auth/reset', { phone, securityAnswer: 'nokia', newPin: '1234' })).body.weakPin).toBe(true);
    expect((await post('/api/auth/change-pin', { currentPin: '2846', newPin: '1111' }, bearer(body.token))).body.weakPin).toBe(true);
    expect((await login(phone, '2846')).statusCode).toBe(200);
  });

  it('a customer who already has an easy PIN still signs in', async () => {
    const phone = freshPhone();
    await enroll(phone);
    const { hashSecret } = require('../lib/customerAuth');
    await col.customers.updateOne({ phone }, { $set: { pinHash: await hashSecret('0000') } });
    expect((await login(phone, '0000')).statusCode).toBe(200);
  });

  const guesses = Array.from({ length: 30 }, (_, i) => String(3001 + i * 7));
  const tally = (rs) => rs.reduce((t, r) => ({ ...t, [r.statusCode]: (t[r.statusCode] || 0) + 1 }), {});

  it('30 guesses sent at once still only get 5 tries', async () => {
    const phone = freshPhone();
    await enroll(phone);
    const t = tally(await Promise.all(guesses.map(pin => login(phone, pin))));
    expect(t[200]).toBeUndefined();
    expect(t[401]).toBe(4);          // four wrong, the fifth locks
    expect(t[429]).toBe(26);
    expect((await login(phone, '2846')).statusCode).toBe(429);
    // The lock runs out and the tries start again.
    await col.customers.updateOne({ phone }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
    expect((await login(phone, '3001')).body.attemptsLeft).toBe(4);
    expect((await login(phone, '2846')).statusCode).toBe(200);
    expect((await login(phone, '3001')).body.attemptsLeft).toBe(4); // a right PIN gives the tries back
  });

  it('the same goes for recovery answers and for changing the PIN', async () => {
    const phone = freshPhone();
    await enroll(phone);
    const answers = await Promise.all(guesses.map(a => post('/api/auth/reset', { phone, securityAnswer: 'x' + a, newPin: '5193' })));
    expect(tally(answers)).toEqual({ 401: 4, 429: 26 });

    const phone2 = freshPhone();
    const { body } = await enroll(phone2);
    const changes = await Promise.all(guesses.map(currentPin => post('/api/auth/change-pin', { currentPin, newPin: '5193' }, bearer(body.token))));
    expect(tally(changes)).toEqual({ 401: 4, 429: 26 });
    expect((await login(phone2, '2846')).statusCode).toBe(429);
  });

  it('a used-up count without a lock (server restarted mid-try) locks instead of sticking', async () => {
    const phone = freshPhone();
    await enroll(phone);
    await col.customers.updateOne({ phone }, { $set: { failedPinAttempts: 5 } });
    expect((await login(phone, '2846')).statusCode).toBe(429);
    const c = await col.customers.findOne({ phone });
    expect(new Date(c.lockedUntil).getTime()).toBeGreaterThan(Date.now());
    expect(c.failedPinAttempts).toBe(0);
  });

  it('a reset alerts the customer', async () => {
    const phone = freshPhone();
    await enroll(phone);
    expect((await post('/api/auth/reset', { phone, securityAnswer: 'nokia', newPin: '5193' })).body.success).toBe(true);
    const alert = await until(() => col.notifications_feed.findOne({ audience: 'customer', phone, title: '🔐 Your PIN was reset' }));
    expect(alert).toBeTruthy();
  });
});

describe('Wheel and scratch odds', () => {
  it('each TRY AGAIN slice keeps its own weight, so the wheel adds up to 100', () => {
    const sum = (l) => l.reduce((s, o) => s + o.weight, 0);
    const saved = WHEEL_SECTORS.map(o => ({ prize: o.prize, weight: o.weight }));
    const wheel = outcomeWeights(WHEEL_SECTORS, saved);
    expect(wheel.filter(o => o.prize === 'again').map(o => o.weight)).toEqual([45, 20]);
    expect(sum(wheel)).toBeCloseTo(100);
    expect(sum(outcomeWeights(SCRATCH_OUTCOMES, SCRATCH_OUTCOMES))).toBeCloseTo(100);
    expect(outcomeWeights(WHEEL_SECTORS, [])).toEqual(WHEEL_SECTORS);
    saved[1].weight = 5; // the owner edits the second slice only
    expect(outcomeWeights(WHEEL_SECTORS, saved).slice(0, 2).map(o => o.weight)).toEqual([45, 5]);
    expect(LOYALTY_SETTINGS_DEFAULTS.jackpotEnabled).toBe(true);
  });
});

describe('Referral bonus', () => {
  it('needs a real order, and a small one does not use it up', async () => {
    const referrer = freshPhone(), friend = freshPhone();
    const { body } = await enroll(referrer);
    await enroll(friend, { referralCode: body.referralCode });
    const deliver = async (price) => {
      const pid = await createProduct(price);
      const o = await post('/api/orders', { customerName: 'Friend', items: [{ _id: pid, quantity: 1 }], paymentMethod: 'cash' }, bearer((await login(friend, '2846')).body.token));
      const r = await request(app).put('/api/admin/orders/' + o.body.orderId).set(owner()).send({ status: 'delivered' });
      expect(r.body.success).toBe(true);
    };
    const points = async (phone) => ((await col.loyalty.findOne({ phone })) || {}).points || 0;
    await deliver(10);
    await new Promise(r => setTimeout(r, 150));
    expect(await points(referrer)).toBe(0);
    expect((await col.customers.findOne({ phone: friend })).referralCredited).toBeUndefined();
    await deliver(REFERRAL_MIN_ORDER);
    await until(async () => (await points(referrer)) > 0);
    expect(await points(referrer)).toBe(100);
    expect(await creditReferralFirstOrder(friend, 5000)).toBe(0); // once only
    expect(await points(referrer)).toBe(100);
  });
});

describe('Whose address the limits count', () => {
  const ip = (forwarded, socket = '10.0.0.7') => {
    const req = Object.create(app.request, { app: { value: app }, headers: { value: { 'x-forwarded-for': forwarded } }, socket: { value: { remoteAddress: socket } }, connection: { value: { remoteAddress: socket } } });
    return req.ip;
  };
  it('is the visitor, behind Cloudflare and Render, however many proxies there are', () => {
    expect(app.get('trust proxy fn')).toBe(trustProxy);
    expect(ip('41.90.64.10, 172.68.1.9')).toBe('41.90.64.10');
    expect(ip('41.90.64.10, 104.23.5.5, 10.201.3.4')).toBe('41.90.64.10');
    expect(ip('2c0f:fe38:2100::9, 162.158.4.4')).toBe('2c0f:fe38:2100::9');
    expect(ip('41.90.64.10')).toBe('41.90.64.10');
  });
  it('is never one the visitor made up', () => {
    expect(ip('1.2.3.4, 41.90.64.10, 172.68.1.9')).toBe('41.90.64.10');
    expect(ip('1.2.3.4, 172.68.9.9, 41.90.64.10, 172.68.1.9')).toBe('41.90.64.10');
    expect(ip('1.2.3.4, 41.90.64.10')).toBe('41.90.64.10'); // straight to Render, past Cloudflare
  });
});
