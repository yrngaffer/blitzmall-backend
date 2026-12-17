// Cross-product bundles / combo deals. The owner defines them in HQ; shoppers
// see the active ones on the Offers screen; the discount is applied by the
// server at checkout (lib/bundles.js, called from lib/orders.js placeOrder).
const { ObjectId } = require('mongodb');
const { col } = require('../lib/db');
const { authenticate, requirePermission, auditLog } = require('../lib/auth');
const { round2 } = require('../lib/money');
const { productCache } = require('../lib/cache');
const { MAX_BUNDLE_OFF, staffBonusCap } = require('../lib/bundles');
const { sendPushToOwners } = require('../lib/notifications');
const { linkPhotos } = require('../lib/photos');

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
    ? Math.max(0, round2(b.value))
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
async function describe(req, bundles) {
  const ids = [...new Set(bundles.flatMap(b => (b.items || []).map(i => i.productId)))].filter(id => ObjectId.isValid(id));
  const products = ids.length ? await col.products.find({ _id: { $in: ids.map(id => new ObjectId(id)) } }).toArray() : [];
  const byId = new Map(linkPhotos(req, products).map(p => [String(p._id), p]));
  return bundles.map(b => {
    const items = (b.items || []).map(i => { const p = byId.get(i.productId); return { ...i, name: p ? p.name : 'Item', price: p ? round2(p.price) : 0, image: p ? (Array.isArray(p.image) ? p.image[0] : p.image) : null }; });
    const normal = round2(items.reduce((s, i) => s + i.price * i.qty, 0));
    const asked = b.priceType === 'fixed' ? Math.min(b.value, normal) : round2(normal * (1 - b.value / 100));
    const price = b._id ? Math.max(asked, round2(normal * (1 - MAX_BUNDLE_OFF))) : asked; // what checkout charges
    return { ...b, items, normalPrice: normal, bundlePrice: round2(price), savings: round2(Math.max(0, normal - price)) };
  });
}

// A combo may not give the goods away, and only the owner may put a big points
// bonus on one. Sets b.bonusByOwner. Returns { status, error } or null.
async function bundleProblem(req, b, before) {
  const [d] = await describe(req, [b]);
  if (d.normalPrice > 0 && d.bundlePrice < round2(d.normalPrice * (1 - MAX_BUNDLE_OFF))) {
    return { status: 400, error: `A combo can be at most 90% off. These goods cost KES ${d.normalPrice}, so the lowest price is KES ${round2(d.normalPrice * (1 - MAX_BUNDLE_OFF))}.` };
  }
  const same = (k) => JSON.stringify(b[k]) === JSON.stringify(before[k]);
  // Staff may still switch the owner's own combo on and off.
  b.bonusByOwner = req.user.role === 'owner' ||
    !!(before && before.bonusByOwner !== false && ['items', 'priceType', 'value', 'bonusPoints'].every(same));
  const cap = staffBonusCap(d.bundlePrice);
  if (!b.bonusByOwner && b.bonusPoints > cap) {
    return { status: 403, error: `Only the owner can give more than ${cap} bonus points on this combo.` };
  }
  return null;
}
const tellOwner = (req, b, what) => req.user.role !== 'owner' &&
  sendPushToOwners('🧺 Combo deal ' + what, `${req.user.username}: ${b.name}, ${b.priceType === 'fixed' ? `KES ${b.value}` : `${b.value}% off`}${b.bonusPoints ? ` + ${b.bonusPoints} points` : ''}`);

module.exports = function register(app) {
  const guard = [authenticate, requirePermission('inventory', 'bundles')];

  // Shoppers: only active, unexpired bundles, described for display.
  app.get('/api/bundles', async (req, res) => {
    try {
      const now = new Date();
      const list = (await col.bundles.find({ active: { $ne: false } }).toArray())
        .filter(b => !b.expiresAt || new Date(b.expiresAt) >= now);
      res.json(await describe(req, list));
    } catch (e) { res.status(500).json({ error: 'Failed to load bundles' }); }
  });

  // HQ: all bundles (incl. inactive/expired) for management.
  app.get('/api/admin/bundles', ...guard, async (req, res) => {
    try { res.json(await describe(req, await col.bundles.find().sort({ createdAt: -1 }).toArray())); }
    catch (e) { res.status(500).json({ error: 'Failed to load bundles' }); }
  });

  app.post('/api/admin/bundles', ...guard, async (req, res) => {
    const b = cleanBundle(req.body);
    if (!b.name) return res.status(400).json({ error: 'Give the bundle a name' });
    if (b.items.length < 2) return res.status(400).json({ error: 'A bundle needs at least two products' });
    try {
      const problem = await bundleProblem(req, b);
      if (problem) return res.status(problem.status).json({ error: problem.error });
      const r = await col.bundles.insertOne({ ...b, createdBy: who(req), createdAt: new Date() });
      tellOwner(req, b, 'added');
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
      const before = await col.bundles.findOne({ _id: id });
      if (!before) return res.status(404).json({ error: 'Bundle not found' });
      const problem = await bundleProblem(req, b, before);
      if (problem) return res.status(problem.status).json({ error: problem.error });
      const r = await col.bundles.updateOne({ _id: id }, { $set: { ...b, updatedAt: new Date() } });
      if (!r.matchedCount) return res.status(404).json({ error: 'Bundle not found' });
      auditLog(req, 'bundle_updated', `${b.name}: ${b.priceType} ${b.value}${b.bonusPoints ? ` +${b.bonusPoints}pts` : ''}${b.active ? '' : ' (off)'}`);
      tellOwner(req, b, 'changed');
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
