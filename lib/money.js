// One place for money arithmetic. Amounts are stored as KES to 2 decimal
// places (shillings; cents exist but are rarely used here). Every module that
// touches money rounds the SAME way through round2() so a stray float never
// leaks a fraction of a cent into a stored total. Accumulation helpers round
// once at the end, not on every add, to avoid compounding rounding error.
//
// Every calculation (line totals, sums, differences) runs in whole cents and
// is rounded once, so no float drift can leak into a stored figure. Storage
// stays in shillings with at most 2 decimals — the live database and every app
// keep reading the same numbers, with no migration of existing records.

// Round a value to 2 d.p. (shillings). Non-numbers become 0, never NaN.
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Integer cents of a shilling amount (e.g. 12.34 -> 1234). Safe for summing.
const toCents = (n) => Math.round((Number(n) || 0) * 100);
// Back to shillings (e.g. 1234 -> 12.34).
const fromCents = (c) => (Math.round(Number(c) || 0)) / 100;

// Never let a stored money field go negative (a wallet, a debt, a total).
const clampNonNeg = (n) => Math.max(0, round2(n));

// Sum money values with no float drift: add in integer cents, round once.
// `pick` extracts the amount from each element (defaults to the element).
function sumMoney(list, pick = (x) => x) {
  if (!Array.isArray(list)) return 0;
  let cents = 0;
  for (const item of list) cents += toCents(pick(item));
  return fromCents(cents);
}

// price × quantity in cents, rounded half-up once (33.30 × 0.25 kg = 8.33,
// where plain floats give 8.32). Quantities may be fractional (loose items).
const mulMoney = (price, qty) => {
  const c = toCents(price) * (Number(qty) || 0);
  return fromCents(Math.round(Number(c.toFixed(6))));
};

// a + b + … and a − b without float drift.
const addMoney = (...vals) => fromCents(vals.reduce((c, v) => c + toCents(v), 0));
const subMoney = (a, b) => fromCents(toCents(a) - toCents(b));

module.exports = { round2, toCents, fromCents, clampNonNeg, sumMoney, mulMoney, addMoney, subMoney };
