// What the STK push asks Safaricom for: a Buy Goods till pays into the till
// number under its store number; with no till set it stays a PayBill.
const BASE_ENV = {
  MPESA_ENV: 'sandbox', MPESA_CONSUMER_KEY: 'ck', MPESA_CONSUMER_SECRET: 'cs',
  MPESA_SHORTCODE: '7654321', MPESA_PASSKEY: 'pk', CALLBACK_URL: 'https://shop.example/api/mpesa/callback',
  MPESA_MOCK_ENABLED: 'false', JWT_SECRET: 'test_secret_key',
};

async function stkBodyWith(extraEnv) {
  const saved = { ...process.env };
  Object.assign(process.env, BASE_ENV, extraEnv);
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    sent.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
    const data = url.includes('/oauth/') ? { access_token: 'tok' } : { ResponseCode: '0', CheckoutRequestID: 'ws_CO_1', MerchantRequestID: 'm1' };
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  try {
    let mpesa, col;
    jest.isolateModules(() => { mpesa = require('../lib/mpesa'); ({ col } = require('../lib/db')); });
    col.db = { collection: () => ({ insertOne: async () => ({}) }) };
    const r = await mpesa.requestStkPush({ phone: '0712345678', amount: 150 });
    expect(r.ok).toBe(true);
    return sent.find(s => s.url.includes('/stkpush/')).body;
  } finally {
    global.fetch = realFetch;
    process.env = saved;
  }
}

describe('M-Pesa STK push target', () => {
  it('a till sends Buy Goods to the till number under the store number', async () => {
    const body = await stkBodyWith({ MPESA_TILL_NUMBER: '5123456' });
    expect(body.TransactionType).toBe('CustomerBuyGoodsOnline');
    expect(body.BusinessShortCode).toBe('7654321');
    expect(body.PartyB).toBe('5123456');
    const password = Buffer.from(body.Password, 'base64').toString();
    expect(password).toBe('7654321pk' + body.Timestamp);
  });

  it('with no till number it stays a PayBill', async () => {
    const body = await stkBodyWith({ MPESA_TILL_NUMBER: '' });
    expect(body.TransactionType).toBe('CustomerPayBillOnline');
    expect(body.PartyB).toBe('7654321');
  });
});

// Registering where Safaricom reports hand-keyed till payments (Daraja "C2B v2").
async function registerWith(extraEnv) {
  const saved = { ...process.env };
  Object.assign(process.env, BASE_ENV, { MPESA_TILL_NUMBER: '5123456' }, extraEnv);
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    sent.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
    const data = url.includes('/oauth/') ? { access_token: 'tok' } : { ResponseCode: '0', ResponseDescription: 'Success' };
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  try {
    let mpesa;
    jest.isolateModules(() => { mpesa = require('../lib/mpesa'); });
    const r = await mpesa.registerC2bUrls();
    return { r, call: sent.find(s => s.url.includes('/registerurl')) };
  } finally {
    global.fetch = realFetch;
    process.env = saved;
  }
}

describe('Till payment reports (C2B) registration', () => {
  it('uses C2B v2 with the store number by default', async () => {
    const { r, call } = await registerWith({});
    expect(call.url).toMatch(/\/mpesa\/c2b\/v2\/registerurl$/);
    expect(call.body.ShortCode).toBe('7654321');
    expect(call.body.ResponseType).toBe('Completed');
    expect(call.body.ConfirmationURL).toMatch(/^https:\/\/shop\.example\/api\/payments\/c2b\/[0-9a-f]{32}\/confirm$/);
    expect(call.body.ConfirmationURL).not.toMatch(/mpesa|safaricom/i);
    expect(r.version).toBe('v2');
  });

  it('can register the till number instead, or the old v1 product', async () => {
    const { call } = await registerWith({ MPESA_C2B_SHORTCODE: '5123456', MPESA_C2B_VERSION: 'v1' });
    expect(call.url).toMatch(/\/mpesa\/c2b\/v1\/registerurl$/);
    expect(call.body.ShortCode).toBe('5123456');
  });
});
