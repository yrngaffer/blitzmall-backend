// Cost watch: keeps every price paid to a supplier (supplier_prices) and every
// change in a product's cost (cost_changes). The owner gets a push when a cost
// rise takes the margin under the floor.
const { col } = require('./db');
const { getSetting, saveSetting } = require('./settings');
const { round2 } = require('./wallet');
const { sendPushToOwners } = require('./notifications');

const DEFAULT_MARGIN_FLOOR = 15; // % of the selling price
const ALERT_RISE_PCT = 5;

async function costWatchSettings() {
  const s = await getSetting('costWatch');
  const floor = Number(s && s.marginFloor);
  return { marginFloor: floor >= 0 && floor < 100 ? floor : DEFAULT_MARGIN_FLOOR };
}
async function saveCostWatchSettings({ marginFloor }) {
  const f = Number(marginFloor);
  if (!(f >= 0 && f < 100)) throw new Error('The margin floor must be between 0 and 99%');
  return saveSetting('costWatch', { marginFloor: round2(f) });
}

// margin as % of the selling price
const marginPct = (price, cost) => (Number(price) > 0 ? round2(((Number(price) - Number(cost)) / Number(price)) * 100) : null);

// price needed for targetPct margin, rounded up (to the next 5 bob above 50)
function priceForMargin(cost, targetPct) {
  const t = Math.min(95, Math.max(0, Number(targetPct) || 0));
  const raw = Number(cost) / (1 - t / 100);
  if (!(raw > 0)) return 0;
  return raw >= 50 ? Math.ceil(raw / 5) * 5 : Math.ceil(raw);
}

// call BEFORE the new cost is saved (product = the old doc)
async function recordCost({ product, newCost, qty = 0, supplierId = null, supplierName = '', source = 'po', ref = null, by = '' }) {
  try {
    const cost = round2(newCost);
    if (!product || !(cost > 0)) return null;
    const productId = String(product._id);
    if (source === 'po') {
      await col.supplier_prices.insertOne({
        productId, name: product.name,
        supplierId: supplierId ? String(supplierId) : null,
        supplierName: supplierName || 'Unspecified',
        unitCost: cost, qty: round2(qty), ref, at: new Date()
      });
    }
    const oldCost = round2(product.buyingPrice);
    if (!(oldCost > 0) || Math.abs(cost - oldCost) < 0.01) return null;
    const price = Number(product.price) || 0;
    const change = {
      productId, name: product.name, oldCost, newCost: cost, change: round2(cost - oldCost),
      changePct: round2(((cost - oldCost) / oldCost) * 100), price,
      marginBefore: marginPct(price, oldCost), marginAfter: marginPct(price, cost),
      supplierId: supplierId ? String(supplierId) : (product.supplierId || null), supplierName: supplierName || '',
      source, ref, by, at: new Date()
    };
    await col.cost_changes.insertOne(change);
    const { marginFloor } = await costWatchSettings();
    if (change.changePct >= ALERT_RISE_PCT && change.marginAfter !== null && change.marginAfter < marginFloor) {
      const suggest = priceForMargin(cost, Math.max(marginFloor, change.marginBefore || 0));
      sendPushToOwners('📈 Cost went up',
        `${product.name}: cost KES ${oldCost} → ${cost} (+${change.changePct}%). Margin now ${change.marginAfter}% — consider KES ${suggest}.`,
        { tab: 'suppliers' });
    }
    return change;
  } catch (e) { console.error('recordCost failed:', e.message); return null; }
}

// data for the Cost watch card
async function costWatchReport({ days = 90 } = {}) {
  const since = new Date(Date.now() - days * 86400000);
  const [{ marginFloor }, changes, products, prices] = await Promise.all([
    costWatchSettings(),
    col.cost_changes.find({ at: { $gte: since } }).sort({ at: -1 }).limit(500).toArray(),
    col.products.find().toArray(),
    col.supplier_prices.find({ at: { $gte: new Date(Date.now() - 365 * 86400000) } }).toArray()
  ]);
  const increases = changes.filter(c => c.change > 0);
  // latest change per product
  const lastChange = new Map();
  for (const c of changes) if (!lastChange.has(c.productId)) lastChange.set(c.productId, c);

  const lowMargin = [];
  for (const p of products) {
    const cost = Number(p.buyingPrice) || 0;
    const price = Number(p.price) || 0;
    if (!(cost > 0) || !(price > 0)) continue;
    const m = marginPct(price, cost);
    if (m >= marginFloor) continue;
    const lc = lastChange.get(String(p._id));
    const target = Math.max(marginFloor, lc && lc.marginBefore > m ? lc.marginBefore : 0);
    lowMargin.push({
      productId: String(p._id), name: p.name, price, cost, margin: m, losing: price < cost,
      suggestedPrice: priceForMargin(cost, target), targetMargin: round2(target),
      lastChange: lc ? { oldCost: lc.oldCost, at: lc.at, changePct: lc.changePct } : null
    });
  }
  lowMargin.sort((a, b) => a.margin - b.margin);

  // latest price from each supplier, to spot a cheaper one
  const latest = new Map(); // productId -> Map(supplierKey -> row)
  for (const r of prices.sort((a, b) => new Date(a.at) - new Date(b.at))) {
    if (!latest.has(r.productId)) latest.set(r.productId, new Map());
    latest.get(r.productId).set(r.supplierId || r.supplierName, r);
  }
  const byId = new Map(products.map(p => [String(p._id), p]));
  const cheaper = [];
  const compare = [];
  for (const [pid, m] of latest) {
    const p = byId.get(pid);
    if (!p) continue;
    const rows = [...m.values()].sort((a, b) => a.unitCost - b.unitCost);
    if (rows.length > 1) compare.push({ productId: pid, name: p.name, suppliers: rows.map(r => ({ supplierName: r.supplierName, unitCost: r.unitCost, at: r.at })) });
    const best = rows[0];
    const cost = Number(p.buyingPrice) || 0;
    if (rows.length > 1 && best && cost > 0 && best.unitCost < cost - 0.01) {
      const saving = round2(cost - best.unitCost);
      cheaper.push({
        productId: pid, name: p.name, currentCost: cost,
        cheapestSupplier: best.supplierName, cheapestCost: best.unitCost,
        saving, savingPct: round2((saving / cost) * 100)
      });
    }
  }
  cheaper.sort((a, b) => b.savingPct - a.savingPct);

  return {
    days, marginFloor,
    summary: {
      increases: increases.length, decreases: changes.length - increases.length,
      avgIncreasePct: increases.length ? round2(increases.reduce((s, c) => s + c.changePct, 0) / increases.length) : 0,
      lowMargin: lowMargin.length, losing: lowMargin.filter(x => x.losing).length
    },
    changes: changes.slice(0, 200), lowMargin: lowMargin.slice(0, 200), cheaper: cheaper.slice(0, 100), compare: compare.slice(0, 100)
  };
}

module.exports = { DEFAULT_MARGIN_FLOOR, ALERT_RISE_PCT, costWatchSettings, saveCostWatchSettings, marginPct, priceForMargin, recordCost, costWatchReport };
