// Restock suggestions: what will run out before a new delivery could arrive,
// grouped by supplier. Used by the Suppliers tab and by the morning auto-draft.
// Stock already on an open purchase order counts, so the same goods aren't
// suggested again while an order is on its way.
const { ObjectId } = require('mongodb');
const { col } = require('./db');
const { generatePredictions } = require('./reports');
const { LOW_STOCK_THRESHOLD, sendPushToOwners } = require('./notifications');
const { getSetting, saveSetting } = require('./settings');
const { round2, sumMoney, mulMoney } = require('./money');

const OPEN_PO = ['draft', 'sent'];
const oid = (id) => (ObjectId.isValid(id) ? new ObjectId(String(id)) : null);

async function autoRestockSettings() {
  const s = (await getSetting('autoRestock')) || {};
  const cover = parseInt(s.coverDays, 10);
  return { enabled: s.enabled === true, coverDays: cover >= 3 && cover <= 60 ? cover : 14 };
}
async function saveAutoRestockSettings({ enabled, coverDays }) {
  const cover = parseInt(coverDays, 10);
  if (!(cover >= 3 && cover <= 60)) throw new Error('Cover must be 3 to 60 days');
  return saveSetting('autoRestock', { enabled: enabled === true, coverDays: cover });
}

const unwrap = (r) => (r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r);
async function nextNumber(key) {
  const r = unwrap(await col.counters.findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' }));
  return r.seq;
}

// Builds and saves a draft PO. items: [{ productId, qty, unitCost? }].
// Returns the PO, or null when no line is usable.
async function createPurchaseOrder({ supplierId, supplierName, items: raw = [], note, by, auto = false }) {
  const supplier = supplierId ? await col.suppliers.findOne({ _id: oid(supplierId) }) : null;
  const ids = raw.map(i => oid(i && i.productId)).filter(Boolean);
  const products = ids.length ? await col.products.find({ _id: { $in: ids } }).toArray() : [];
  const byId = new Map(products.map(p => [String(p._id), p]));
  const items = [];
  for (const i of raw.slice(0, 200)) {
    const p = byId.get(String(i && i.productId));
    const qty = round2(parseFloat(i && i.qty));
    if (!p || !(qty > 0)) continue;
    const unitCost = round2(i.unitCost !== undefined ? i.unitCost : p.buyingPrice);
    items.push({ productId: String(p._id), name: p.name, unit: p.unit || 'pcs', qty, unitCost, receivedQty: 0 });
  }
  if (!items.length) return null;
  const po = {
    poNumber: await nextNumber('purchase_order'),
    supplierId: supplier ? String(supplier._id) : null,
    supplierName: supplier ? supplier.name : (String(supplierName || '').slice(0, 80) || 'Unspecified'),
    supplierPhone: supplier ? supplier.phone : '',
    items, total: sumMoney(items, i => mulMoney(i.unitCost, i.qty)),
    note: String(note || '').slice(0, 500),
    status: 'draft', createdBy: by, createdAt: new Date(),
    ...(auto ? { autoDrafted: true } : {})
  };
  const r = await col.purchase_orders.insertOne(po);
  return { ...po, _id: r.insertedId };
}

// qty already ordered and not yet received, per product
function onOrderByProduct(pos) {
  const out = {};
  for (const po of pos) {
    if (!OPEN_PO.includes(po.status)) continue;
    for (const i of po.items || []) out[i.productId] = (out[i.productId] || 0) + (Number(i.qty) || 0);
  }
  return out;
}

async function buildRestockSuggestions({ coverDays = 14, now = new Date() } = {}) {
  const since = new Date(now.getTime() - 30 * 86400000);
  const [sales, orders, products, suppliers, openPos] = await Promise.all([
    col.sales.find({ createdAt: { $gte: since } }).toArray(),
    col.orders.find({ createdAt: { $gte: since } }).toArray(),
    col.products.find().toArray(),
    col.suppliers.find().toArray(),
    col.purchase_orders.find({ status: { $in: OPEN_PO } }).toArray()
  ]);
  const longestLead = Math.max(0, ...suppliers.map(s => Number(s.leadTimeDays) || 0));
  const pred = generatePredictions(sales.filter(s => !s.refunded), orders.filter(o => o.status !== 'cancelled'), products, {},
    { withinDays: Math.max(14, coverDays + longestLead) });
  const salesByName = Object.fromEntries(pred.restock.map(r => [r.name, r]));
  const supplierById = Object.fromEntries(suppliers.map(s => [String(s._id), s]));
  const onOrder = onOrderByProduct(openPos);

  const groups = {};
  for (const p of products) {
    if (typeof p.stock !== 'number') continue;
    const supplier = p.supplierId ? supplierById[p.supplierId] : null;
    const lead = supplier ? Number(supplier.leadTimeDays) || 0 : 0;
    const days = coverDays + lead; // must last until the order arrives, then cover days on top
    const selling = salesByName[p.name];
    const rate = selling && selling.daysLeft <= Math.max(14, days) ? selling.dailyRate : 0;
    const coming = onOrder[String(p._id)] || 0;
    const have = Math.max(0, p.stock) + coming;
    // no recent sales to go by: use the product's own re-order level
    const lowAt = typeof p.reorderLevel === 'number' && p.reorderLevel >= 0 ? p.reorderLevel : LOW_STOCK_THRESHOLD;
    const runsOut = rate > 0 ? have / rate <= days : have <= lowAt;
    if (!runsOut) continue;
    const target = rate > 0 ? Math.ceil(rate * days) : Math.max(lowAt * 2, 1);
    const qty = Math.max(1, Math.ceil(target - have));
    const key = supplier ? String(supplier._id) : 'none';
    if (!groups[key]) {
      groups[key] = { supplierId: supplier ? key : null, supplierName: supplier ? supplier.name : 'No supplier set', leadTimeDays: lead, items: [] };
    }
    groups[key].items.push({
      productId: String(p._id), name: p.name, unit: p.unit || 'pcs', stock: p.stock, onOrder: coming,
      dailyRate: rate, suggestedQty: qty, unitCost: round2(p.buyingPrice)
    });
  }
  const list = Object.values(groups).map(g => ({ ...g, estimatedCost: sumMoney(g.items, i => mulMoney(i.unitCost, i.suggestedQty)) }));
  list.sort((a, b) => (a.supplierId ? 0 : 1) - (b.supplierId ? 0 : 1));
  return { coverDays, suppliers: list };
}

// Morning job (when switched on): turn each supplier's suggestions into a
// draft purchase order and tell the owner. Products with no supplier are left
// for the owner to sort out by hand.
async function autoDraftPurchaseOrders(now = new Date()) {
  const settings = await autoRestockSettings();
  if (!settings.enabled) return [];
  const { suppliers } = await buildRestockSuggestions({ coverDays: settings.coverDays, now });
  const made = [];
  for (const g of suppliers) {
    if (!g.supplierId || !g.items.length) continue;
    const items = g.items.map(i => ({ productId: i.productId, qty: i.suggestedQty, unitCost: i.unitCost }));
    const po = await createPurchaseOrder({ supplierId: g.supplierId, items, note: 'Drafted automatically from sales', by: 'Auto restock', auto: true });
    if (po) made.push(po);
  }
  if (made.length) {
    const total = sumMoney(made, p => p.total);
    sendPushToOwners(`🧾 ${made.length} draft order${made.length === 1 ? '' : 's'} ready`,
      `${made.map(p => p.supplierName).join(', ')}: KES ${total.toLocaleString('en-KE')}. Check the quantities and send.`,
      { tab: 'suppliers' });
  }
  return made;
}

module.exports = { autoRestockSettings, saveAutoRestockSettings, createPurchaseOrder, onOrderByProduct, buildRestockSuggestions, autoDraftPurchaseOrders };
