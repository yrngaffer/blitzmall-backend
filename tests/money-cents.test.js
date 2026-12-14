// Whole-cent money maths (lib/money.js) and the line prices built on it.
const { mulMoney, addMoney, subMoney, sumMoney } = require('../lib/money');
const { priceLine, bestLineTotal, storedLineTotal } = require('../lib/units');
const { orderProfit } = require('../lib/reports');

describe('lib/money', () => {
  it('multiplies price × quantity in cents, rounding half-up once', () => {
    expect(mulMoney(33.30, 0.25)).toBe(8.33);   // plain floats give 8.32
    expect(mulMoney(1.15, 3)).toBe(3.45);
    expect(mulMoney(0.1, 3)).toBe(0.3);
    expect(mulMoney(199.99, 7)).toBe(1399.93);
  });

  it('adds and subtracts without float drift', () => {
    expect(addMoney(0.1, 0.2)).toBe(0.3);
    expect(subMoney(0.3, 0.1)).toBe(0.2);
    expect(sumMoney([0.1, 0.2, 0.3, 0.4])).toBe(1);
    expect(sumMoney(Array(1000).fill(0.01))).toBe(10);
  });
});

describe('line prices', () => {
  it('prices loose items in cents', () => {
    expect(priceLine({ unit: 'kg', soldLoose: true }, 33.30, 0.25)).toEqual({ lineTotal: 8.33, dealSavings: 0 });
  });

  it('picks the cheapest mix of multi-buy deals', () => {
    const deals = [{ qty: 3, price: 100 }, { qty: 2, price: 70 }];
    expect(bestLineTotal(40, 5, deals)).toBe(170);
    expect(bestLineTotal(40, 7, deals)).toBe(240);
    expect(priceLine({ bulkDeals: deals }, 40, 5)).toEqual({ lineTotal: 170, dealSavings: 30 });
  });

  it('reads stored lines with or without a saved total', () => {
    expect(storedLineTotal({ lineTotal: 99.5 })).toBe(99.5);
    expect(storedLineTotal({ price: 33.3, quantity: 0.25 })).toBe(8.33);
  });
});

describe('order profit', () => {
  it('subtracts cost, voucher discount and combo savings', () => {
    const o = { items: [{ price: 100, quantity: 2, lineTotal: 200, buyingPrice: 60 }], discount: 10, bundleSavings: 15 };
    expect(orderProfit(o, new Map())).toBe(55);
  });

  it('falls back to the catalogue cost for older lines', () => {
    const o = { items: [{ _id: 'p1', price: 50, quantity: 3 }] };
    expect(orderProfit(o, new Map([['p1', 30]]))).toBe(60);
  });
});
