const request = require('supertest');

// Attacks on sign-in, wallets, points, combos and stock. Each one worked, or
// could have, before the December 2026 security pass.
process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

jest.mock('../lib/notifications', () => {
  const real = jest.requireActual('../lib/notifications');
  return { ...real, sendPushToOwners: jest.fn(real.sendPushToOwners) };
});

const { app, connectDb, client, _test } = require('../server');
const { getOwnerToken, customerToken, bearer, REAUTH, OWNER_PASSWORD } = require('./helpers');
const { col } = require('../lib/db');
const { encryptSecret } = require('../lib/mfa');
const { sendPushToOwners } = require('../lib/notifications');
const { cancelOrderAndRestore } = require('../lib/orders');
const { applyBundles } = require('../lib/bundles');
const { idFilter } = require('../lib/util');

let seq = 0;
const freshPhone = () => '07' + String(Date.now() + (seq += 61) * 7919 + Math.floor(Math.random() * 1e8)).slice(-8);
const uniq = (s) => `${s}${Date.now()}${(seq += 1)}`;
const MIN = 60 * 1000;
const STAFF_PW = 'staffpass99';

let ownerToken = null;
const owner = () => bearer(ownerToken);
const send = (method, url, body, auth = {}) => request(app)[method](url).set(auth).send(body);
const post = (url, body, auth) => send('post', url, body, auth);
const enroll = (phone, over = {}) => post('/api/auth/enroll', { phone, name: 'Shopper', pin: '2846', securityQuestion: 'What was your first phone?', securityAnswer: 'nokia', ...over });
const login = (phone, pin) => post('/api/auth/login', { phone, pin });
const staffLogin = (username, password = STAFF_PW) => post('/api/admin/login', { username, password });
const count = (list, code) => list.filter(r => r.statusCode === code).length;

const makeStaff = async (role, permissions) => {
  const username = uniq(`lock_${role}_`);
  const c = await post('/api/admin/users', { username, password: STAFF_PW, name: `Lock ${role}`, role, permissions, ...REAUTH }, owner());
  expect(c.body.success).toBe(true);
  const l = await staffLogin(username);
  return { username, userId: String(c.body.userId), auth: bearer(l.body.token) };
};
const makeProduct = async (price, stock = 500) => {
  const r = await post('/api/admin/products', { image: [], buyingPrice: 1, stock, price, name: uniq('LOCK-Item ') }, owner());
  return String(r.body.productId);
};
const order = async (phone, productId, quantity = 1) => post('/api/orders',
  { customerName: 'Shopper', items: [{ _id: productId, quantity }], paymentMethod: 'delivery' }, bearer(await customerToken(request, app, phone)));
const ownerAlerts = () => sendPushToOwners.mock.calls.map(c => `${c[0]} ${c[1]}`).join('\n');

beforeAll(async () => { await connectDb(); ownerToken = await getOwnerToken(request, app); });
beforeEach(() => sendPushToOwners.mockClear());
afterAll(async () => { if (client) await client.close(); });

describe('One phone number written another way', () => {
  const forms = (phone) => ['254' + phone.slice(1), '+254' + phone.slice(1), phone.slice(1), '0254' + phone.slice(1)];

  it('cannot open a second account on a number that already has one', async () => {
    const phone = freshPhone();
    expect((await enroll(phone)).body.success).toBe(true);
    for (const form of forms(phone)) {
      const stranger = await enroll(form, { pin: '7391' });
      expect(stranger.statusCode).toBe(409);
      expect(stranger.body.token).toBeUndefined();
      expect((await post('/api/auth/check', { phone: form })).body).toMatchObject({ hasPin: true });
    }
    expect(await col.customers.countDocuments({ phone: { $in: [phone, ...forms(phone)] } })).toBe(1);
  });

  it('signs the real customer in to their own account, whichever way they type it', async () => {
    const phone = freshPhone();
    await enroll(phone);
    for (const form of forms(phone)) {
      const r = await login(form, '2846');
      expect(r.body).toMatchObject({ success: true, customerId: phone });
    }
    expect((await post('/api/auth/recover', { phone: '254' + phone.slice(1) })).body.success).toBe(true);
    const reset = await post('/api/auth/reset', { phone: '254' + phone.slice(1), securityAnswer: 'nokia', newPin: '5193' });
    expect(reset.body).toMatchObject({ success: true, customerId: phone });
  });

  it('two old accounts on one number each keep signing in, and neither can read or wipe the other\'s messages', async () => {
    const phone = freshPhone();
    const intl = '254' + phone.slice(1);
    const other = phone.slice(1);
    await enroll(phone);
    const mine = await col.customers.findOne({ phone });
    const { _id, ...copy } = mine;
    await col.customers.insertOne({ ...copy, phone: other }); // from before this check existed
    await col.whatsapp_inbox.insertOne({ from: intl, text: 'SECRET-MESSAGE', createdAt: new Date() });
    await col.whatsapp_outbox.insertOne({ to: intl, text: 'SECRET-RECEIPT', createdAt: new Date() });
    await col.db.collection('mpesa_requests').insertOne({ checkoutRequestId: uniq('LOCKPAY'), phone: intl, requestedBy: 'customer:' + phone, amount: 10, status: 'confirmed', createdAt: new Date() });

    const strangerLogin = await login(other, '2846');
    expect(strangerLogin.body.customerId).toBe(other);
    const data = await request(app).get('/api/customer/my-data').set(bearer(strangerLogin.body.token));
    expect(JSON.stringify(data.body)).not.toMatch(/SECRET/);
    expect((await post('/api/customer/delete-account', { pin: '2846' }, bearer(strangerLogin.body.token))).body.success).toBe(true);
    expect(await col.whatsapp_inbox.countDocuments({ from: intl })).toBe(1);
    expect(await col.whatsapp_outbox.countDocuments({ to: intl })).toBe(1);
    expect(await col.db.collection('mpesa_requests').countDocuments({ phone: intl })).toBe(1);

    // Once only one account is left, the messages are plainly theirs again.
    const l = await login(phone, '2846');
    expect(JSON.stringify((await request(app).get('/api/customer/my-data').set(bearer(l.body.token))).body)).toMatch(/SECRET-MESSAGE/);
  });
});

describe('What a number left behind at the shop', () => {
  it('writing the number another way does not get round the owner, or lose the customer their points', async () => {
    const phone = freshPhone();
    const intl = '254' + phone.slice(1);
    await post('/api/admin/loyalty/manual-points', { phone, points: 40, reason: 'till card' }, owner());
    expect((await enroll(intl)).body.needsOwner).toBe(true);
    await post(`/api/admin/customers/${phone}/allow-signup`, REAUTH, owner());
    expect((await enroll(intl)).body).toMatchObject({ success: true, customerId: phone });
    const plain = freshPhone(); // a number the shop has never seen is saved as 07…
    expect((await enroll('+254' + plain.slice(1))).body.customerId).toBe(plain);
  });

  it('messages sent to the shop before the account was opened are not in its download', async () => {
    const phone = freshPhone();
    await col.whatsapp_inbox.insertOne({ from: '254' + phone.slice(1), text: 'EARLIER-MESSAGE', createdAt: new Date(Date.now() - 60 * MIN) });
    const { token } = (await enroll(phone)).body;
    const data = await request(app).get('/api/customer/my-data').set(bearer(token));
    expect(data.statusCode).toBe(200);
    expect(JSON.stringify(data.body)).not.toMatch(/EARLIER-MESSAGE/);
  });


  it('old orders (with a home address) are not handed to whoever signs up next', async () => {
    const phone = freshPhone();
    expect((await order(phone, await makeProduct(100))).body.success).toBe(true);
    await post(`/api/admin/customers/${phone}/delete`, REAUTH, owner());
    const stranger = await enroll(phone);
    expect(stranger.statusCode).toBe(409);
    expect(stranger.body.needsOwner).toBe(true);
    expect((await post(`/api/admin/customers/${phone}/allow-signup`, REAUTH, owner())).body.success).toBe(true);
    expect((await enroll(phone)).body.success).toBe(true);
  });

  it('a debt or a till receipt under the number is private too', async () => {
    const debtor = freshPhone();
    await post('/api/admin/credit', { customerName: 'Debtor', phone: debtor, amount: 500 }, owner());
    expect((await enroll(debtor)).body.needsOwner).toBe(true);
    const buyer = freshPhone();
    await post('/api/admin/sales', { items: [{ productId: await makeProduct(50), qty: 1, price: 50 }], paymentMethod: 'cash', amountGiven: 50, customerPhone: buyer }, owner());
    expect((await enroll(buyer)).body.needsOwner).toBe(true);
  });
});

describe('Guessing a staff password', () => {
  it('30 guesses sent at once still only get 5 tries', async () => {
    const s = await makeStaff('cashier', ['sales']);
    const tries = await Promise.all(Array.from({ length: 30 }, (_, i) => staffLogin(s.username, 'wrong-guess-' + i)));
    expect(count(tries, 401)).toBeLessThanOrEqual(5);
    expect(count(tries, 429)).toBeGreaterThanOrEqual(25);
    expect((await staffLogin(s.username)).statusCode).toBe(429);
    expect(ownerAlerts().match(/Account locked/g)).toHaveLength(1);
    await col.users.updateOne({ username: s.username }, { $set: { loginLockedUntil: new Date(Date.now() - 1000) } });
    expect((await staffLogin(s.username)).body.success).toBe(true);
    expect((await col.users.findOne({ username: s.username })).failedLogins || 0).toBe(0);
  });

  it('a signed-in session cannot guess the password faster either', async () => {
    const s = await makeStaff('manager', ['sales']);
    const tries = await Promise.all(Array.from({ length: 30 }, (_, i) => post('/api/admin/me/mfa/setup', { currentPassword: 'wrong-guess-' + i }, s.auth)));
    expect(count(tries, 403)).toBeLessThanOrEqual(5);
    expect(count(tries, 429)).toBeGreaterThanOrEqual(25);
  });

  it('30 two-step codes sent at once still only get 5 tries', async () => {
    const s = await makeStaff('manager', ['sales']);
    await col.users.updateOne({ username: s.username }, { $set: { mfaEnabled: true, mfaSecret: encryptSecret(Buffer.alloc(20, 7)), mfaRecoveryCodes: [] } });
    const { mfaToken } = (await staffLogin(s.username)).body;
    expect(mfaToken).toBeTruthy();
    const tries = await Promise.all(Array.from({ length: 30 }, (_, i) => post('/api/admin/login/mfa', { mfaToken, code: String(100000 + i) })));
    expect(count(tries, 200)).toBe(0);
    expect(count(tries, 401)).toBeLessThanOrEqual(5);
    expect(count(tries, 429)).toBeGreaterThanOrEqual(25);
  });

  it('typing the right password many times never locks anyone out', async () => {
    const s = await makeStaff('cashier', ['sales']);
    for (let i = 0; i < 8; i++) expect((await staffLogin(s.username)).body.success).toBe(true);
    const together = await Promise.all(Array.from({ length: 4 }, () => staffLogin(s.username)));
    expect(count(together, 200)).toBe(4);
  });
});

describe('Changing a staff password', () => {
  it('wrong current passwords lock the account', async () => {
    const s = await makeStaff('cashier', ['sales']);
    let last;
    for (let i = 0; i < 6; i++) last = await post('/api/admin/me/password', { currentPassword: 'nope' + i, newPassword: 'brandnew123' }, s.auth);
    expect(last.statusCode).toBe(429);
    expect((await staffLogin(s.username)).statusCode).toBe(429);
  });

  it('asks for the authenticator code when two-step sign-in is on', async () => {
    const s = await makeStaff('manager', ['sales']);
    await col.users.updateOne({ username: s.username }, { $set: { mfaEnabled: true, mfaSecret: encryptSecret(Buffer.alloc(20, 9)), mfaRecoveryCodes: [] } });
    const r = await post('/api/admin/me/password', { currentPassword: STAFF_PW, newPassword: 'brandnew123' }, s.auth);
    expect(r.statusCode).toBe(403);
    expect(r.body).toMatchObject({ reauthRequired: true, mfaRequired: true });
  });

  it('still works with the right password', async () => {
    const s = await makeStaff('cashier', ['sales']);
    const r = await post('/api/admin/me/password', { currentPassword: STAFF_PW, newPassword: 'brandnew123' }, s.auth);
    expect(r.body.success).toBe(true);
    expect((await staffLogin(s.username, 'brandnew123')).body.success).toBe(true);
  });
});

describe('Guessing a customer PIN for days', () => {
  it('each lock is longer than the last, and the customer is told', async () => {
    const phone = freshPhone();
    await enroll(phone);
    const waits = [];
    for (let round = 0; round < 5; round++) {
      let r;
      for (let i = 0; i < 5; i++) r = await login(phone, String(3001 + round * 5 + i));
      expect(r.statusCode).toBe(429);
      waits.push(r.body.retryAfterSec / 60);
      await col.customers.updateOne({ phone }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
    }
    expect(waits).toEqual([15, 60, 240, 1440, 1440]);
    const told = await col.notifications_feed.find({ phone }).toArray();
    expect(told.some(n => /wrong PIN|PIN tries/i.test(n.title + n.body))).toBe(true);
    expect((await login(phone, '2846')).body.success).toBe(true); // the owner of the PIN gets back in
    let again;
    for (let i = 0; i < 5; i++) again = await login(phone, String(4001 + i));
    expect(again.body.retryAfterSec / 60).toBe(15); // and the count starts over
  });
});

describe('Requests from strangers', () => {
  it('a big upload is refused before it is read', async () => {
    const junk = '{"name":' + 'x'.repeat(2 * 1024 * 1024);
    const r = await request(app).post('/api/admin/products').set('Content-Type', 'application/json').send(junk);
    expect(r.statusCode).toBe(401);
    const staff = await request(app).post('/api/admin/products').set(owner()).set('Content-Type', 'application/json').send(junk);
    expect(staff.statusCode).toBe(400); // a signed-in staff member's upload is still read
  });

  it('database operators are stripped however deep they are hidden', () => {
    const { stripUnsafeKeys } = require('../lib/util');
    const deep = (n, leaf) => (n ? { a: deep(n - 1, leaf) } : leaf);
    for (const depth of [1, 6, 7, 40, 3000]) {
      const text = JSON.stringify(stripUnsafeKeys(deep(depth, { $where: 1, 'a.b': 2, ok: 3 })));
      expect(text).toMatch(/"ok":3/);
      expect(text).not.toMatch(/\$where|a\.b/);
    }
    const listed = stripUnsafeKeys({ list: [{ $gt: 1, keep: [{ $ne: 1, v: 2 }] }] });
    expect(listed).toEqual({ list: [{ keep: [{ v: 2 }] }] });
    expect(Object.keys(stripUnsafeKeys(JSON.parse('{"__proto__":{"role":"owner"},"x":1}')))).toEqual(['x']);
  });

  it('one shopper cannot empty the shelves with orders they never pay for', async () => {
    const phone = freshPhone();
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await order(phone, await makeProduct(100 + i))).statusCode);
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(codes.slice(5)).toEqual([429, 429]);
    // Once the shop has dealt with one, there is room again.
    const one = await col.orders.findOne({ customerId: phone, status: 'pending' });
    await send('put', `/api/admin/orders/${one._id}`, { status: 'delivered' }, owner());
    expect((await order(phone, await makeProduct(300))).statusCode).toBe(200);
  });
});

describe('Points and coupons handed out by staff', () => {
  const balance = async (phone) => ((await col.loyalty.findOne({ phone })) || {}).points || 0;

  it('a manager has a daily total, across every way of giving points', async () => {
    const m = await makeStaff('manager', ['loyalty', 'sales']);
    const phone = freshPhone();
    for (let i = 0; i < 3; i++) await post('/api/admin/loyalty/manual-points', { phone, points: 1000, reason: 'test' }, m.auth);
    for (let i = 0; i < 4; i++) await post('/api/admin/loyalty/add-points', { phone, points: 1000 }, m.auth);
    for (let i = 0; i < 4; i++) await post('/api/admin/ai/chat', { message: `add 1000 points to ${phone}` }, m.auth);
    expect(await balance(phone)).toBe(5000);
    expect(ownerAlerts()).toMatch(/points/i);
    const refused = await post('/api/admin/loyalty/manual-points', { phone, points: 10, reason: 'one more' }, m.auth);
    expect(refused.statusCode).toBe(403);
    expect((await post('/api/admin/loyalty/manual-points', { phone, points: -500, reason: 'take back' }, m.auth)).body.success).toBe(true);
  });

  it('all of a day\'s points asked for at once still stop at the total', async () => {
    const m = await makeStaff('manager', ['loyalty']);
    const phone = freshPhone();
    await post('/api/admin/loyalty/manual-points', { phone, points: 1, reason: 'card' }, owner());
    await Promise.all(Array.from({ length: 20 }, () => post('/api/admin/loyalty/manual-points', { phone, points: 1000, reason: 'race' }, m.auth)));
    expect(await balance(phone)).toBe(5001);
  });

  it('a stolen owner session needs the password for a big amount', async () => {
    const phone = freshPhone();
    const big = { phone, points: 250000, reason: 'big' };
    const r = await post('/api/admin/loyalty/manual-points', big, owner());
    expect(r.statusCode).toBe(403);
    expect(r.body.reauthRequired).toBe(true);
    expect((await post('/api/admin/loyalty/add-points', big, owner())).statusCode).toBe(403);
    await post('/api/admin/ai/chat', { message: `add 9000 points to ${phone}` }, owner());
    expect(await balance(phone)).toBe(0);
    expect((await post('/api/admin/loyalty/manual-points', { ...big, ...REAUTH }, owner())).body).toMatchObject({ success: true, points: 250000 });
  });

  it('the assistant keeps the limits of the coupon screen, and the owner hears about a manager\'s coupon', async () => {
    const m = await makeStaff('manager', ['loyalty']);
    const code = uniq('BIG').slice(0, 20);
    await post('/api/admin/ai/chat', { message: `create coupon ${code} 1000000 kes` }, owner());
    expect(await col.coupons.findOne({ code })).toBeNull();
    const huge = await post('/api/admin/coupons', { code: uniq('MGR'), type: 'fixed', value: 50000 }, m.auth);
    expect(huge.statusCode).toBe(403);
    await post('/api/admin/ai/chat', { message: `create coupon ${code} 5000 kes` }, m.auth);
    expect(await col.coupons.findOne({ code })).toBeNull();
    const ok = await post('/api/admin/coupons', { code: uniq('MGR'), type: 'fixed', value: 100 }, m.auth);
    expect(ok.body.success).toBe(true);
    expect(ownerAlerts()).toMatch(/coupon/i);
    expect((await post('/api/admin/coupons', { code: uniq('OWN'), type: 'fixed', value: 50000 }, owner())).body.success).toBe(true);
  });

  it('a refund through the assistant alerts the owner like one at the till', async () => {
    const m = await makeStaff('manager', ['records', 'sales']);
    const sale = await post('/api/admin/sales', { items: [{ productId: await makeProduct(700), qty: 1, price: 700 }], paymentMethod: 'cash', amountGiven: 700 }, owner());
    await post('/api/admin/ai/chat', { message: `refund sale #${String(sale.body.saleId)}` }, m.auth);
    expect((await col.sales.findOne(idFilter(sale.body.saleId))).refunded).toBe(true);
    expect(ownerAlerts()).toMatch(/700/);
  });

  it('a return at the till alerts the owner, with where the money went', async () => {
    const c = await makeStaff('cashier', ['sales', 'returns']);
    const phone = freshPhone();
    const sale = await post('/api/admin/sales', { items: [{ productId: await makeProduct(640), qty: 1, price: 640 }], paymentMethod: 'cash', amountGiven: 640 }, c.auth);
    const r = await post(`/api/admin/sales/${sale.body.saleId}/returns`, { items: [{ index: 0, qty: 1 }], refundMethod: 'wallet', reason: 'changed mind', phone }, c.auth);
    expect(r.body.success).toBe(true);
    expect(ownerAlerts()).toMatch(/640/);
    expect(ownerAlerts()).toContain(phone);
  });
});

describe('Owner actions that cannot be taken back', () => {
  it('deleting a login, or giving an account the owner\'s million points, needs the password', async () => {
    const s = await makeStaff('cashier', ['sales']);
    expect((await send('delete', `/api/admin/users/${s.userId}`, undefined, owner())).body.reauthRequired).toBe(true);
    expect(await col.users.findOne({ username: s.username })).toBeTruthy();
    expect((await send('delete', `/api/admin/users/${s.userId}`, REAUTH, owner())).body.success).toBe(true);

    const phone = freshPhone();
    await enroll(phone);
    expect((await post(`/api/admin/customers/${phone}/make-owner`, {}, owner())).body.reauthRequired).toBe(true);
    expect(await col.loyalty.findOne({ phone })).toBeNull();
  });
});

describe('Combo deals', () => {
  const combo = async (over) => ({ name: uniq('Combo '), items: [{ productId: await makeProduct(100), qty: 1 }, { productId: await makeProduct(100), qty: 1 }], priceType: 'percent', value: 10, ...over });

  it('cannot give the goods away, at any price the products are moved to later', async () => {
    const s = await makeStaff('staff', ['inventory']);
    expect((await post('/api/admin/bundles', await combo({ value: 100 }), s.auth)).statusCode).toBe(400);
    expect((await post('/api/admin/bundles', await combo({ priceType: 'fixed', value: 0 }), s.auth)).statusCode).toBe(400);
    expect((await post('/api/admin/bundles', await combo({ priceType: 'fixed', value: 150 }), s.auth)).body.success).toBe(true);
    const lines = [{ productId: 'A', quantity: 1, price: 1000 }, { productId: 'B', quantity: 1, price: 1000 }];
    const items = [{ productId: 'A', qty: 1 }, { productId: 'B', qty: 1 }];
    expect(applyBundles(lines, [{ _id: '1', name: 'x', items, priceType: 'fixed', value: 1 }]).bundleSavings).toBe(1800);
    expect(applyBundles(lines, [{ _id: '1', name: 'x', items, priceType: 'percent', value: 100 }]).bundleSavings).toBe(1800);
  });

  it('cannot be used to print points', async () => {
    const s = await makeStaff('staff', ['inventory']);
    const printed = await post('/api/admin/bundles', await combo({ bonusPoints: 100000 }), s.auth);
    expect(printed.statusCode).toBe(403);
    const fair = await post('/api/admin/bundles', await combo({ bonusPoints: 50 }), s.auth);
    expect(fair.body.success).toBe(true);
    expect(ownerAlerts()).toMatch(/combo/i);
    const raised = await send('put', `/api/admin/bundles/${fair.body.bundleId}`, await combo({ bonusPoints: 90000 }), s.auth);
    expect(raised.statusCode).toBe(403);
    expect((await post('/api/admin/bundles', await combo({ bonusPoints: 5000 }), owner())).body.success).toBe(true);
  });
});

describe('The shopper assistant', () => {
  it('never reads out other people\'s vouchers or private codes', async () => {
    const mk = (over) => ({ code: uniq('CODE'), type: 'fixed', value: 10, active: true, usedBy: [], usedCount: 0, maxUses: 0, createdAt: new Date(), ...over });
    const personal = mk({ ownerPhone: freshPhone(), maxUses: 1 });
    const quiet = mk({ announce: false });
    const old = mk({ announce: true, expiresAt: new Date(Date.now() - MIN) });
    const usedUp = mk({ announce: true, maxUses: 1, usedCount: 1 });
    const open = mk({ announce: true });
    for (const c of [personal, quiet, old, usedUp, open]) await col.coupons.insertOne(c);
    const said = (await post('/api/ai/chat', { message: 'any coupon codes?' })).body.response;
    expect(said).toContain(open.code);
    for (const c of [personal, quiet, old, usedUp]) expect(said).not.toContain(c.code);
  });
});

describe('Cancelling after the shop has started', () => {
  it('a late cancel by the customer gives nothing back', async () => {
    const phone = freshPhone();
    const productId = await makeProduct(100, 10);
    const placed = await order(phone, productId, 3);
    await send('put', `/api/admin/orders/${placed.body.orderId}`, { status: 'packed' }, owner());
    const r = await cancelOrderAndRestore(placed.body.orderId, { by: 'customer', byCustomer: true });
    expect(r.ok).toBe(false);
    expect((await col.orders.findOne({ customerId: phone })).status).toBe('packed');
    expect((await request(app).get('/api/admin/products').set(owner())).body.find(p => String(p._id) === productId).stock).toBe(7);
    expect((await send('put', `/api/admin/orders/${placed.body.orderId}`, { status: 'cancelled' }, owner())).body.success).toBe(true);
  });
});

describe('Prize draw', () => {
  it('does not use guessable random numbers', () => {
    const spy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const picks = new Set(Array.from({ length: 300 }, () => _test.pickWeighted(_test.WHEEL_SECTORS, 'Bronze').title));
      expect(picks.size).toBeGreaterThan(1);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});

describe('Practice M-Pesa', () => {
  it('is never accepted as real money on the live server', async () => {
    const saved = { ...process.env };
    const realFetch = global.fetch;
    const calls = [];
    global.fetch = async (url) => { calls.push(url); return { ok: true, status: 200, text: async () => JSON.stringify(url.includes('/oauth/') ? { access_token: 't' } : { ResponseCode: '0', CheckoutRequestID: 'x', MerchantRequestID: 'y' }) }; };
    try {
      const ask = async (env) => {
        Object.assign(process.env, { MPESA_CONSUMER_KEY: 'ck', MPESA_CONSUMER_SECRET: 'cs', MPESA_SHORTCODE: '7654321', MPESA_PASSKEY: 'pk', CALLBACK_URL: 'https://shop.example/api/mpesa/callback', MPESA_MOCK_ENABLED: 'false', ...env });
        let mpesa, db;
        jest.isolateModules(() => { mpesa = require('../lib/mpesa'); db = require('../lib/db'); });
        db.col.db = { collection: () => ({ insertOne: async () => ({}) }) };
        return mpesa.requestStkPush({ phone: '0712345678', amount: 150 });
      };
      expect((await ask({ NODE_ENV: 'production', MPESA_ENV: 'sandbox' })).ok).toBe(false);
      expect(calls).toHaveLength(0);
      expect((await ask({ NODE_ENV: 'production', MPESA_ENV: 'production' })).ok).toBe(true);
      expect((await ask({ NODE_ENV: 'test', MPESA_ENV: 'sandbox' })).ok).toBe(true);
    } finally { global.fetch = realFetch; process.env = saved; }
  });
});
