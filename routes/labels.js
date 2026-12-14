// Shelf labels. Each product remembers the price on its last printed label
// (labelPrice), so the shop can print just the labels whose price changed.
const { ObjectId } = require('mongodb');
const { col } = require('../lib/db');
const { authenticate, requirePermission } = require('../lib/auth');

const forLabel = (p) => ({
  _id: p._id, name: p.name, price: p.price, unit: p.unit || 'pcs', barcode: p.barcode || '',
  category: p.category || '', stock: p.stock, labelPrice: p.labelPrice ?? null, labelPrintedAt: p.labelPrintedAt || null,
  pricePerKg: p.pricePerKg, sellMode: p.sellMode, unitSize: p.unitSize
});

module.exports = function register(app) {
  const inv = [authenticate, requirePermission('inventory')];

  // products whose shelf label is out of date (or was never printed)
  app.get('/api/admin/labels/due', ...inv, async (req, res) => {
    try {
      const products = await col.products.find().toArray();
      const due = products
        .filter(p => typeof p.price === 'number' && p.price > 0 && p.labelPrice !== p.price)
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
      res.json({
        changed: due.filter(p => p.labelPrice !== undefined && p.labelPrice !== null).map(forLabel),
        neverPrinted: due.filter(p => p.labelPrice === undefined || p.labelPrice === null).map(forLabel),
        all: products.length
      });
    } catch (e) { res.status(500).json({ error: 'Failed to load labels' }); }
  });

  // called after printing: the shelf now shows today's price
  app.post('/api/admin/labels/printed', ...inv, async (req, res) => {
    const ids = (Array.isArray(req.body.productIds) ? req.body.productIds : []).slice(0, 1000).filter(id => ObjectId.isValid(id));
    if (!ids.length) return res.status(400).json({ error: 'No products' });
    try {
      const products = await col.products.find({ _id: { $in: ids.map(id => new ObjectId(String(id))) } }).toArray();
      const now = new Date();
      for (const p of products) await col.products.updateOne({ _id: p._id }, { $set: { labelPrice: p.price, labelPrintedAt: now } });
      res.json({ success: true, count: products.length });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });
};
