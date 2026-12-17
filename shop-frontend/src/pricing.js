// Basket pricing shown in the app and at the till. MIRRORS src/services/units.js
// on the server (the server's numbers always win at checkout) — keep in step.

const LOOSE_UNITS = ['kg', 'g', 'l', 'ml'];
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// Whole-cent maths, exactly as lib/money.js on the server.
const toCents = (n) => Math.round((Number(n) || 0) * 100);
const fromCents = (c) => Math.round(Number(c) || 0) / 100;
export const mulMoney = (price, qty) => fromCents(Math.round(Number((toCents(price) * (Number(qty) || 0)).toFixed(6))));

export const isLoose = (p) => !!(p && (p.soldLoose || LOOSE_UNITS.includes(p.unit)));
export const qtyStepOf = (p) => (isLoose(p) ? (parseFloat(p.qtyStep) > 0 ? parseFloat(p.qtyStep) : 0.25) : 1);
export const unitLabel = (p) => (p && p.unit && p.unit !== 'pcs' ? p.unit : '');

// "1.5 kg", "3"
export const formatQty = (p, q) => {
  const n = round2(q);
  const u = unitLabel(p);
  return u ? `${n} ${u}` : String(n);
};

export const snapQty = (p, raw) => {
  const step = qtyStepOf(p);
  const n = Math.abs(parseFloat(raw));
  if (!isLoose(p)) return Math.max(1, Math.round(n) || 1);
  return round2(Math.max(step, Math.round((n > 0 ? n : step) / step) * step));
};

// Cheapest price for qty units using any mix of the product's deals.
export function bestLineTotal(unitPrice, qty, deals) {
  const price = Math.max(0, Number(unitPrice) || 0);
  const useful = (Array.isArray(deals) ? deals : []).filter(d => d && d.qty >= 2 && d.price > 0 && d.price < price * d.qty);
  const whole = Math.round(qty);
  if (!useful.length || whole !== qty || whole < 2 || whole > 99) return mulMoney(price, qty);
  const unitC = toCents(price);
  const best = new Array(whole + 1).fill(Infinity);
  best[0] = 0;
  for (let n = 1; n <= whole; n++) {
    best[n] = best[n - 1] + unitC;
    for (const d of useful) if (n >= d.qty) best[n] = Math.min(best[n], best[n - d.qty] + toCents(d.price));
  }
  return fromCents(best[whole]);
}

export const lineTotalFor = (p, qty) => (isLoose(p) ? mulMoney(p.price, qty) : bestLineTotal(p.price, qty, p.bulkDeals));
export const dealSavingsFor = (p, qty) => fromCents(toCents(mulMoney(p.price, qty)) - toCents(lineTotalFor(p, qty)));
export const dealLabels = (p) => (Array.isArray(p && p.bulkDeals) ? p.bulkDeals : []).map(d => `${d.qty} for KES ${d.price}`);

// Cross-product bundle / combo savings preview. MIRRORS lib/bundles.js on the
// server (whose numbers win at checkout) — keep in lockstep. `lines` are cart
// items { _id/id, price, quantity/qty }. Returns { bundleSavings, applied[] }.
const orderBundlesClient = (list) => [...(Array.isArray(list) ? list : [])]
  .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || String(a._id).localeCompare(String(b._id)));

export function applyBundles(lines, bundles, now = new Date()) {
  const avail = new Map();
  const priceOf = new Map();
  for (const l of (Array.isArray(lines) ? lines : [])) {
    const id = String(l.productId || l._id || l.id || '');
    const qty = Math.floor(parseFloat(l.quantity ?? l.qty) || 0); // whole units only
    if (!id || qty <= 0) continue;
    avail.set(id, (avail.get(id) || 0) + qty);
    priceOf.set(id, Math.max(0, parseFloat(l.price) || 0));
  }
  let bundleSavings = 0;
  const applied = [];
  for (const b of orderBundlesClient(bundles)) {
    if (!b || b.active === false) continue;
    if (b.expiresAt && new Date(b.expiresAt) < now) continue;
    const items = (Array.isArray(b.items) ? b.items : []).map(i => ({ productId: String(i.productId || ''), qty: Math.max(1, Math.round(parseFloat(i.qty) || 0)) })).filter(i => i.productId && i.qty > 0);
    if (!items.length) continue;
    let sets = Infinity;
    for (const it of items) sets = Math.min(sets, Math.floor((avail.get(it.productId) || 0) / it.qty));
    if (!(sets > 0) || !Number.isFinite(sets)) continue;
    const perSet = items.reduce((s, it) => s + (priceOf.get(it.productId) || 0) * it.qty, 0);
    if (!(perSet > 0)) continue;
    const savePerSet = Math.min(round2(perSet * 0.9), b.priceType === 'fixed' // never more than 90% off
      ? Math.max(0, round2(perSet - Math.max(0, parseFloat(b.value) || 0)))
      : round2(perSet * Math.max(0, parseFloat(b.value) || 0) / 100));
    if (!(savePerSet > 0)) continue;
    for (const it of items) avail.set(it.productId, (avail.get(it.productId) || 0) - it.qty * sets);
    bundleSavings = round2(bundleSavings + savePerSet * sets);
    applied.push({ name: b.name, sets, savings: round2(savePerSet * sets) });
  }
  return { bundleSavings: Math.max(0, round2(bundleSavings)), applied };
}
