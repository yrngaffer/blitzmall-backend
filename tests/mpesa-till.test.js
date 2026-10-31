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
