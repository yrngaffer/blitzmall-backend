// Repeat orders: customer endpoints + HQ list of upcoming runs
const { ObjectId } = require('mongodb');
const { authenticate, authenticateCustomer, requirePermission } = require('../lib/auth');
const { col } = require('../lib/db');
const { idFilter } = require('../lib/util');
const { MAX_PLANS, cleanDays, cleanHour, nextRunAt, describe } = require('../lib/repeatOrders');

// prices get looked up again when the order is placed
function cleanItems(items) {
  if (!Array.isArray(items)) return null;
  const out = items.filter(i => i && typeof i === 'object' && ObjectId.isValid(String(i._id || i.id || '')))
    .slice(0, 60)
    .map(i => ({ _id: String(i._id || i.id), name: String(i.name || '').slice(0, 120), quantity: Math.max(0.01, Math.min(99, parseFloat(i.quantity) || 1)) }));
  return out.length ? out : null;
}

function cleanPlan(body, existing = {}) {
  const p = {};
  if (body.name !== undefined || !existing.name) p.name = String(body.name || 'My repeat order').trim().slice(0, 40) || 'My repeat order';
  if (body.items !== undefined) { p.items = cleanItems(body.items); if (!p.items) return { error: 'Add at least one product' }; }
  if (body.days !== undefined) { p.days = cleanDays(body.days); if (!p.days.length) return { error: 'Pick at least one day' }; }
  if (body.hour !== undefined) p.hour = cleanHour(body.hour);
  if (body.useWallet !== undefined) p.useWallet = !!body.useWallet;
  if (body.deliveryLocation !== undefined) {
    p.deliveryLocation = String(body.deliveryLocation || '').trim().slice(0, 300);
    if (p.deliveryLocation.length < 3) return { error: 'Enter where to deliver' };
  }
  if (body.deliveryArea !== undefined) p.deliveryArea = String(body.deliveryArea || '').slice(0, 60);
  if (body.active !== undefined) p.active = !!body.active;
  return { plan: p };
}

const view = (p) => ({ ...p, schedule: describe(p) });

module.exports = function register(app) {
  app.get('/api/customer/repeat-orders', authenticateCustomer, async (req, res) => {
    try { res.json((await col.repeat_orders.find({ phone: req.customerPhone }).sort({ createdAt: 1 }).toArray()).map(view)); }
    catch (e) { res.status(500).json({ error: 'Failed to load repeat orders' }); }
  });

  app.post('/api/customer/repeat-orders', authenticateCustomer, async (req, res) => {
    const { plan, error } = cleanPlan({ hour: 8, useWallet: true, ...req.body });
    if (error) return res.status(400).json({ error });
    if (!plan.items) return res.status(400).json({ error: 'Add at least one product' });
    if (!plan.days) return res.status(400).json({ error: 'Pick at least one day' });
    try {
      if (!plan.deliveryLocation) {
        // default to the last order's address
        const last = await col.orders.find({ customerId: req.customerPhone }).sort({ createdAt: -1 }).limit(1).toArray();
        plan.deliveryLocation = (last[0] && last[0].deliveryLocation) || '';
        if (!plan.deliveryArea && last[0]) plan.deliveryArea = last[0].deliveryArea || '';
        if (plan.deliveryLocation.length < 3) return res.status(400).json({ error: 'Enter where to deliver' });
      }
      const count = await col.repeat_orders.countDocuments({ phone: req.customerPhone });
      if (count >= MAX_PLANS) return res.status(400).json({ error: `You can have up to ${MAX_PLANS} repeat orders` });
      const doc = { ...plan, phone: req.customerPhone, active: true, failures: 0, runs: 0, nextRunAt: nextRunAt(plan.days, plan.hour), createdAt: new Date() };
      const r = await col.repeat_orders.insertOne(doc);
      res.json({ success: true, repeatOrder: view({ ...doc, _id: r.insertedId }) });
    } catch (e) { console.error('Create repeat order failed:', e); res.status(500).json({ error: 'Failed to save' }); }
  });

  app.put('/api/customer/repeat-orders/:id', authenticateCustomer, async (req, res) => {
    try {
      const existing = await col.repeat_orders.findOne({ ...idFilter(req.params.id), phone: req.customerPhone });
      if (!existing) return res.status(404).json({ error: 'Repeat order not found' });
      const { plan, error } = cleanPlan(req.body, existing);
      if (error) return res.status(400).json({ error });
      const merged = { ...existing, ...plan };
      // timing changed or switched back on, work out the next run again
      if (plan.days || plan.hour !== undefined || (plan.active && !existing.active)) {
        plan.nextRunAt = nextRunAt(merged.days, merged.hour);
        plan.remindedFor = null;
      }
      if (plan.active) plan.failures = 0;
      await col.repeat_orders.updateOne({ _id: existing._id }, { $set: { ...plan, updatedAt: new Date() } });
      res.json({ success: true, repeatOrder: view({ ...merged, ...plan }) });
    } catch (e) { res.status(500).json({ error: 'Failed to save' }); }
  });

  // skip just the next one
  app.post('/api/customer/repeat-orders/:id/skip', authenticateCustomer, async (req, res) => {
    try {
      const p = await col.repeat_orders.findOne({ ...idFilter(req.params.id), phone: req.customerPhone, active: true });
      if (!p || !p.nextRunAt) return res.status(404).json({ error: 'Nothing to skip' });
      const next = nextRunAt(p.days, p.hour, new Date(p.nextRunAt));
      const lastResult = { ok: true, skipped: true, error: 'Skipped by you', at: new Date() };
      const r = await col.repeat_orders.updateOne(
        { _id: p._id, nextRunAt: p.nextRunAt },
        { $set: { nextRunAt: next, remindedFor: null, lastResult } }
      );
      if (!r.matchedCount) return res.status(409).json({ error: 'It is being placed right now — try again in a minute' });
      res.json({ success: true, nextRunAt: next });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });

  app.delete('/api/customer/repeat-orders/:id', authenticateCustomer, async (req, res) => {
    try {
      const r = await col.repeat_orders.deleteOne({ ...idFilter(req.params.id), phone: req.customerPhone });
      if (!r.deletedCount) return res.status(404).json({ error: 'Repeat order not found' });
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });

  // HQ: repeat orders due in the next few days
  app.get('/api/admin/repeat-orders/upcoming', authenticate, requirePermission('orders'), async (req, res) => {
    try {
      const days = Math.max(1, Math.min(7, parseInt(req.query.days, 10) || 2));
      const list = await col.repeat_orders.find({ active: true, nextRunAt: { $lte: new Date(Date.now() + days * 86400000) } }).sort({ nextRunAt: 1 }).toArray();
      const units = {};
      for (const p of list) for (const it of (p.items || [])) units[it.name] = (units[it.name] || 0) + (it.quantity || 0);
      const plans = list.map(p => ({ _id: p._id, name: p.name, phone: p.phone, nextRunAt: p.nextRunAt, schedule: describe(p), items: p.items }));
      res.json({ days, count: list.length, plans, units });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });
};
