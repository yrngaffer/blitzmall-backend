// Cross-product bundles / combo deals. The owner defines them in HQ; shoppers
// see the active ones on the Offers screen; the discount is applied by the
// server at checkout (lib/bundles.js, called from lib/orders.js placeOrder).
const { ObjectId } = require('mongodb');
const { col } = require('../lib/db');
const { authenticate, requirePermission, auditLog } = require('../lib/auth');
const { round2 } = require('../lib/money');
const { productCache } = require('../lib/cache');

const oid = (id) => (ObjectId.isValid(id) ? new ObjectId(String(id)) : null);
const who = (req) => req.user.name || req.user.username;

// Clean an owner-submitted bundle into a safe, stored shape.
function cleanBundle(b = {}) {
  const items = (Array.isArray(b.items) ? b.items : [])
    .map(i => ({ productId: String(i && i.productId || '').slice(0, 24), qty: Math.max(1, Math.min(99, Math.round(parseFloat(i && i.qty) || 0))) }))
    .filter(i => i.productId && i.qty > 0)
    .slice(0, 20);
  const priceType = b.priceType === 'fixed' ? 'fixed' : 'percent';
  const value = priceType === 'percent'
    ? Math.max(0, Math.min(100, round2(b.value)))
    : Math.max(0, round2(b.value));
  return {
    name: String(b.name || '').trim().slice(0, 80),
    items,
    priceType,
    value,
    bonusPoints: Math.max(0, Math.min(100000, Math.round(parseFloat(b.bonusPoints) || 0))),
    active: b.active !== false,
    expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
    branchId: b.branchId ? String(b.branchId).slice(0, 24) : null
  };
}

// Attach product names/prices so both HQ and the shopper can read a bundle.
async function describe(bundles) {
  const ids = [...new Set(bundles.flatMap(b => (b.items || []).map(i => i.productId)))].filter(id => ObjectId.isValid(id));
  const products = ids.length ? await col.products.find({ _id: { $in: ids.map(id => new ObjectId(id)) } }).toArray() : [];
  const byId = new Map(products.map(p => [String(p._id), p]));
  return bundles.map(b => {
    const items = (b.items || []).map(i => { const p = byId.get(i.productId); return { ...i, name: p ? p.name : 'Item', price: p ? round2(p.price) : 0, image: p ? (Array.isArray(p.image) ? p.image[0] : p.image) : null }; });
    const normal = round2(items.reduce((s, i) => s + i.price * i.qty, 0));
    const price = b.priceType === 'fixed' ? Math.min(b.value, normal) : round2(normal * (1 - b.value / 100));
    return { ...b, items, normalPrice: normal, bundlePrice: round2(price), savings: round2(Math.max(0, normal - price)) };
  });
}

module.exports = function register(app) {
  const guard = [authenticate, requirePermission('inventory', 'bundles')];

  // Shoppers: only active, unexpired bundles, described for display.
  app.get('/api/bundles', async (req, res) => {
    try {
      const now = new Date();
      const list = (await col.bundles.find({ active: { $ne: false } }).toArray())
        .filter(b => !b.expiresAt || new Date(b.expiresAt) >= now);
      res.json(await describe(list));
    } catch (e) { res.status(500).json({ error: 'Failed to load bundles' }); }
  });

  // HQ: all bundles (incl. inactive/expired) for management.
  app.get('/api/admin/bundles', ...guard, async (req, res) => {
    try { res.json(await describe(await col.bundles.find().sort({ createdAt: -1 }).toArray())); }
    catch (e) { res.status(500).json({ error: 'Failed to load bundles' }); }
  });

  app.post('/api/admin/bundles', ...guard, async (req, res) => {
    const b = cleanBundle(req.body);
    if (!b.name) return res.status(400).json({ error: 'Give the bundle a name' });
    if (b.items.length < 2) return res.status(400).json({ error: 'A bundle needs at least two products' });
    try {
      const r = await col.bundles.insertOne({ ...b, createdBy: who(req), createdAt: new Date() });
      auditLog(req, 'bundle_created', `${b.name}: ${b.items.length} items, ${b.priceType} ${b.value}${b.bonusPoints ? ` +${b.bonusPoints}pts` : ''}`);
      productCache.del('all_products');
      res.json({ success: true, bundleId: r.insertedId });
    } catch (e) { res.status(500).json({ error: 'Failed to create bundle' }); }
  });

  app.put('/api/admin/bundles/:id', ...guard, async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid bundle' });
    const b = cleanBundle(req.body);
    if (!b.name) return res.status(400).json({ error: 'Give the bundle a name' });
    if (b.items.length < 2) return res.status(400).json({ error: 'A bundle needs at least two products' });
    try {
      const r = await col.bundles.updateOne({ _id: id }, { $set: { ...b, updatedAt: new Date() } });
      if (!r.matchedCount) return res.status(404).json({ error: 'Bundle not found' });
      auditLog(req, 'bundle_updated', `${b.name}`);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Failed to update bundle' }); }
  });

  app.delete('/api/admin/bundles/:id', ...guard, async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid bundle' });
    try {
      const b = await col.bundles.findOne({ _id: id });
      const r = await col.bundles.deleteOne({ _id: id });
      if (!r.deletedCount) return res.status(404).json({ error: 'Bundle not found' });
      auditLog(req, 'bundle_deleted', `${b ? b.name : req.params.id}`);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Failed to delete bundle' }); }
  });
};
