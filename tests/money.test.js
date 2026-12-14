// F0 money-safety foundation: the central rounding helpers (lib/money.js) and
// the transaction wrapper (lib/txn.js) that quietly falls back to running
// without a session when the deployment can't do transactions (the mock DB in
// CI, a standalone local MongoDB in dev).
process.env.JWT_SECRET = 'test_secret_key';
process.env.MOCK_DB = '1'; // force the offline mock — no real MongoDB needed
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const money = require('../lib/money');
const { withTxn, sessionOpts, _transactionsAvailable } = require('../lib/txn');

beforeAll(async () => { await connectDb(); });
afterAll(async () => { delete process.env.MOCK_DB; if (client) await client.close(); });

describe('lib/money', () => {
  it('round2 rounds to shillings and never returns NaN', () => {
    expect(money.round2(12.344)).toBe(12.34);
    expect(money.round2(12.345)).toBe(12.35);
    expect(money.round2('7.1')).toBe(7.1);
    expect(money.round2(undefined)).toBe(0);
    expect(money.round2(NaN)).toBe(0);
    expect(money.round2('abc')).toBe(0);
  });

  it('cents round-trip is lossless for 2-dp amounts', () => {
    for (const v of [0, 0.01, 12.34, 999.99, 1500]) {
      expect(money.fromCents(money.toCents(v))).toBeCloseTo(v, 2);
    }
  });

  it('sumMoney adds without float drift', () => {
    // 0.1 + 0.2 in plain floats is 0.30000000000000004; sumMoney must give 0.3.
    expect(money.sumMoney([0.1, 0.2])).toBe(0.3);
    expect(money.sumMoney([{ x: 1.1 }, { x: 2.2 }, { x: 3.3 }], (i) => i.x)).toBe(6.6);
    expect(money.sumMoney('not an array')).toBe(0);
  });

  it('clampNonNeg floors at zero', () => {
    expect(money.clampNonNeg(-5)).toBe(0);
    expect(money.clampNonNeg(4.2)).toBe(4.2);
  });
});

describe('lib/txn', () => {
  it('sessionOpts is empty without a session, binds with one', () => {
    expect(sessionOpts(null)).toEqual({});
    expect(sessionOpts(undefined)).toEqual({});
    const fake = {};
    expect(sessionOpts(fake)).toEqual({ session: fake });
  });

  it('reports no transaction support on the offline mock DB', async () => {
    await expect(_transactionsAvailable()).resolves.toBe(false);
  });

  it('withTxn runs the callback and returns its value (mock = no session)', async () => {
    const seen = [];
    const out = await withTxn(async (session) => { seen.push(session); return 42; });
    expect(out).toBe(42);
    // The mock DB cannot do transactions, so the callback runs with no session.
    expect(seen).toEqual([null]);
  });

  it('withTxn propagates a genuine error from the callback', async () => {
    await expect(withTxn(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  });
});
