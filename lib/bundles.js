// Cross-product bundles / combo deals — e.g. "bread + milk + eggs for KES 250"
// or "any 2 sodas, 10% off". This is the basket-level cousin of the per-product
// multi-buy deals in lib/units.js (which only discount many of the SAME item).
//
// A bundle: { _id, name, items:[{productId, qty}], priceType:'fixed'|'percent',
//             value, bonusPoints, active, expiresAt, branchId }
//   - fixed:   `value` is the set price; savings = normal component price − value
//   - percent: `value`% off the components' normal price
//
// The server is the sole authority on bundle pricing; the client mirror
// (shop-frontend/src/pricing.js applyBundles) must stay in lockstep with this.
const { round2, clampNonNeg } = require('./money');

// The most a combo can take off, whatever was saved or however the products'
// prices move afterwards. Same cap as flash sales: goods are never given away.
const MAX_BUNDLE_OFF = 0.9;
// Bonus points are wallet cash (5 = KES 1). On a combo the owner didn't make they
// are worth at most a tenth of what the customer pays for the set.
const staffBonusCap = (setPrice) => Math.floor(Math.max(0, setPrice) * 0.1 * 5);

const bundleItems = (b) => (Array.isArray(b && b.items) ? b.items : [])
  .map(i => ({ productId: String(i && i.productId || ''), qty: Math.max(1, Math.round(parseFloat(i && i.qty) || 0)) }))
  .filter(i => i.productId && i.qty > 0);

// Deterministic order so the server and client always allocate overlapping
// bundles the same way (a unit is consumed by the first bundle that claims it).
const orderBundles = (list) => [...(Array.isArray(list) ? list : [])]
  .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || String(a._id).localeCompare(String(b._id)));

// Apply active bundles to a basket. `lines` are { productId, quantity, price }
// (price = the per-unit catalogue price). Returns the total savings, bonus
// points earned, and a per-bundle breakdown. Quantities are consumed greedily
// so one unit never counts toward two bundles.
function applyBundles(lines, bundles, { now = new Date() } = {}) {
  const avail = new Map();
  const priceOf = new Map();
  for (const l of (Array.isArray(lines) ? lines : [])) {
    const id = String(l.productId || l._id || l.id || '');
    if (!id) continue;
    const qty = Math.floor(parseFloat(l.quantity ?? l.qty) || 0); // bundles apply to whole units only
    if (qty <= 0) continue;
    avail.set(id, (avail.get(id) || 0) + qty);
    priceOf.set(id, Math.max(0, parseFloat(l.price) || 0));
  }

  let bundleSavings = 0;
  let bundleBonusPoints = 0;
  const applied = [];

  for (const b of orderBundles(bundles)) {
    if (!b || b.active === false) continue;
    if (b.expiresAt && new Date(b.expiresAt) < now) continue;
    const items = bundleItems(b);
    if (!items.length) continue;

    // How many whole sets the basket can make from what's still available.
    let sets = Infinity;
    for (const it of items) sets = Math.min(sets, Math.floor((avail.get(it.productId) || 0) / it.qty));
    if (!(sets > 0) || !Number.isFinite(sets)) continue;

    // Normal price of one set, from the basket's own unit prices.
    const perSet = items.reduce((s, it) => s + (priceOf.get(it.productId) || 0) * it.qty, 0);
    if (!(perSet > 0)) continue;

    let savePerSet;
    if (b.priceType === 'fixed') savePerSet = clampNonNeg(perSet - Math.max(0, parseFloat(b.value) || 0));
    else savePerSet = round2(perSet * Math.max(0, parseFloat(b.value) || 0) / 100);
    savePerSet = Math.min(savePerSet, round2(perSet * MAX_BUNDLE_OFF));
    const bonusPerSet = Math.min(parseFloat(b.bonusPoints) || 0, b.bonusByOwner === false ? staffBonusCap(perSet - savePerSet) : Infinity);
    if (!(savePerSet > 0) && !(bonusPerSet > 0)) continue;

    // Consume the units this bundle used so another bundle can't reuse them.
    for (const it of items) avail.set(it.productId, (avail.get(it.productId) || 0) - it.qty * sets);

    const savings = round2(savePerSet * sets);
    const bonus = Math.max(0, Math.round(bonusPerSet * sets));
    bundleSavings = round2(bundleSavings + savings);
    bundleBonusPoints += bonus;
    applied.push({ bundleId: String(b._id || ''), name: String(b.name || 'Bundle').slice(0, 80), sets, savings, bonusPoints: bonus, items });
  }

  return { bundleSavings: clampNonNeg(bundleSavings), bundleBonusPoints, applied };
}

module.exports = { MAX_BUNDLE_OFF, staffBonusCap, applyBundles, bundleItems };
