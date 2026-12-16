// Many people behind one address (shop Wi-Fi, a mobile network) with the real
// limits switched on. The rest of the suite runs with them lifted.
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

jest.mock('../lib/limiters', () => {
  const worker = process.env.JEST_WORKER_ID;
  let real;
  delete process.env.JEST_WORKER_ID;
  try { jest.isolateModules(() => { real = jest.requireActual('../lib/limiters'); }); }
  finally { process.env.JEST_WORKER_ID = worker; }
  return real;
});

const { app, connectDb, client, _test } = require('../server');
const { hashSecret } = require('../lib/customerAuth');
const { signCustomerToken } = require('../lib/auth');
const { getOwnerToken, bearer, OWNER_PASSWORD } = require('./helpers');

const PIN = '2846';
const run = String(Date.now()).slice(-4);
const savedRender = process.env.RENDER;

// Each test gets an address of its own, so they don't use up each other's counts.
let place = 0;
const newPlace = () => { place += 1; return { 'cf-connecting-ip': `41.90.7.${place}` }; };

let made = 0;
let pinHash;
const shoppers = async (count) => {
  const phones = Array.from({ length: count }, () => { made += 1; return `0799${run}${String(made).padStart(3, '0')}`.slice(0, 11); });
  await _test.mockDb().collection('customers').insertMany(phones.map(phone => ({ phone, name: 'Wi-Fi Shopper', pinHash, tokenVersion: 0, createdAt: new Date() })));
  return phones;
};
const signIn = (wifi, phone, pin = PIN) => request(app).post('/api/auth/login').set(wifi).send({ phone, pin });
const session = (phone) => bearer(signCustomerToken(phone, 0));

let staffName;
beforeAll(async () => {
  await connectDb();
  await getOwnerToken(request, app);
  staffName = (await _test.mockDb().collection('users').findOne({ role: 'owner' })).username;
  pinHash = await hashSecret(PIN);
  process.env.RENDER = 'true';
});
afterAll(async () => {
  if (savedRender === undefined) delete process.env.RENDER; else process.env.RENDER = savedRender;
  if (client) await client.close();
});

describe('Signing in on the shop Wi-Fi', () => {
  it('40 shoppers can sign in one after the other', async () => {
    const wifi = newPlace();
    for (const phone of await shoppers(40)) {
      expect((await request(app).post('/api/auth/check').set(wifi).send({ phone })).body.hasPin).toBe(true);
      expect((await signIn(wifi, phone)).statusCode).toBe(200);
    }
  }, 60000);

  it('trying PINs on many numbers is stopped after 20 wrong ones, and staff can still sign in', async () => {
    const wifi = newPlace();
    const phones = await shoppers(21);
    for (const phone of phones.slice(0, 20)) expect((await signIn(wifi, phone, '9317')).statusCode).toBe(401);
    const refused = await signIn(wifi, phones[20], '9317');
    expect(refused.statusCode).toBe(429);
    expect(refused.body.error).toMatch(/Too many tries from this network/);
    expect((await signIn(newPlace(), phones[20])).statusCode).toBe(200);
    const staff = await request(app).post('/api/admin/login').set(wifi).send({ username: staffName, password: OWNER_PASSWORD });
    expect(staff.statusCode).toBe(200);
  }, 60000);

  it('signing in correctly in between does not win back wrong tries', async () => {
    const wifi = newPlace();
    const [mine, ...others] = await shoppers(21);
    for (const phone of others) {
      await signIn(wifi, phone, '9317');
      await signIn(wifi, mine);
    }
    expect((await signIn(wifi, mine)).statusCode).toBe(429);
  }, 60000);

  it('asking about number after number is stopped', async () => {
    const wifi = newPlace();
    const ask = () => request(app).post('/api/auth/check').set(wifi).send({ phone: '0799000000' });
    for (let i = 0; i < 60; i++) expect((await ask()).statusCode).toBe(200);
    expect((await ask()).statusCode).toBe(429);
  }, 30000);

  it('staff sign-in keeps its own limit', async () => {
    const wifi = newPlace();
    const guess = () => request(app).post('/api/admin/login').set(wifi).send({ username: 'nobody_here', password: 'wrong-password' });
    for (let i = 0; i < 20; i++) expect((await guess()).statusCode).toBe(401);
    expect((await guess()).statusCode).toBe(429);
  }, 60000);

  it('my data is counted per shopper', async () => {
    const wifi = newPlace();
    const [one, two] = await shoppers(2);
    const ask = (phone) => request(app).get('/api/customer/my-data').set({ ...wifi, ...session(phone) });
    for (let i = 0; i < 20; i++) expect((await ask(one)).statusCode).toBe(200);
    expect((await ask(one)).statusCode).toBe(429);
    expect((await ask(two)).statusCode).toBe(200);
  }, 30000);
});

describe('Paying on the shop Wi-Fi', () => {
  const topUp = (wifi, phone, to) => request(app).post('/api/wallet/topup').set({ ...wifi, ...session(phone) }).send({ amount: 50, phone: to || phone });

  it('six people can wait for their payments at the same time', async () => {
    const wifi = newPlace();
    const ask = (id) => request(app).get(`/api/mpesa/status/${id}`).set(wifi);
    for (let second = 0; second < 30; second++) {
      for (let p = 0; p < 6; p++) expect((await ask(`none-${p}`)).statusCode).toBe(404);
    }
    for (let i = 0; i < 30; i++) await ask('none-0');
    expect((await ask('none-0')).statusCode).toBe(429);
    expect((await ask('none-1')).statusCode).toBe(404);
  }, 60000);

  it('ten shoppers can ask for a prompt in the same minute, one shopper only six times', async () => {
    const wifi = newPlace();
    const phones = await shoppers(10);
    for (const phone of phones) expect((await topUp(wifi, phone)).statusCode).not.toBe(429);
    for (let i = 0; i < 5; i++) expect((await topUp(wifi, phones[0])).statusCode).not.toBe(429);
    expect((await topUp(wifi, phones[0])).statusCode).toBe(429);
    expect((await topUp(wifi, phones[1])).statusCode).not.toBe(429);
  }, 30000);

  it('one phone cannot be flooded with prompts from many accounts and addresses', async () => {
    const victim = `0788${run}001`.slice(0, 10);
    const phones = await shoppers(7);
    for (const phone of phones.slice(0, 6)) expect((await topUp(newPlace(), phone, victim)).statusCode).not.toBe(429);
    expect((await topUp(newPlace(), phones[6], victim)).statusCode).toBe(429);
    expect((await topUp(newPlace(), phones[6], '254' + victim.slice(1))).statusCode).toBe(429);
  }, 30000);

  it('someone who is not signed in is stopped by address', async () => {
    const wifi = newPlace();
    const ask = (i) => request(app).post('/api/mpesa/stk-push').set(wifi).send({ phone: `07880000${10 + i}` });
    for (let i = 0; i < 6; i++) expect((await ask(i)).statusCode).toBe(401);
    expect((await ask(7)).statusCode).toBe(429);
  });

  it('M-Pesa codes typed by hand are counted per shopper', async () => {
    const wifi = newPlace();
    const [one, two] = await shoppers(2);
    const claim = (phone) => request(app).post('/api/mpesa/claim-code').set({ ...wifi, ...session(phone) }).send({ orderId: '0123456789abcdef01234567', code: 'SAB12CD34E' });
    for (let i = 0; i < 10; i++) expect((await claim(one)).statusCode).toBe(404);
    expect((await claim(one)).statusCode).toBe(429);
    expect((await claim(two)).statusCode).toBe(404);
  });
});
