// Lipa mdogo mdogo routes, staff and customer (logic in lib/layaway.js)
const { ObjectId } = require('mongodb');
const { authenticate, authenticateCustomer, authorize, requirePermission, auditLog, branchFilter } = require('../lib/auth');
const { col } = require('../lib/db');
const { productCache } = require('../lib/cache');
const { earnPoints } = require('../lib/loyalty');
const { scheduleAlertSweep, sendPushToPhone, sendPushToStaff } = require('../lib/notifications');
const { cleanPosItems, saleTotals } = require('../lib/orders');
const { invoiceSale } = require('../lib/etims');
const { claimTillPayment, releaseTillPayment } = require('../lib/mpesa');
const { cleanPhone, idFilter } = require('../lib/util');
const { moveWallet, round2 } = require('../lib/wallet');
const { ensureCard } = require('../lib/returns');
const { MIN_DEPOSIT_PCT, DEFAULT_DAYS, MAX_DAYS, PAY_METHODS, balanceOf, minDeposit } = require('../lib/layaway');

const unwrap = (r) => (r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r);
const who = (req) => (req.user ? (req.user.name || req.user.username) : 'customer');
// no cost prices or profit for the customer
const publicPlan = ({ profit, ...p }) => ({ ...p, items: (p.items || []).map(({ buyingPrice, priceOverride, ...i }) => i), balance: balanceOf(p) });

async function nextNumber() {
  const r = unwrap(await col.counters.findOneAndUpdate({ _id: 'layaway' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' }));
  return r.seq;
}

// take the stock off, roll back if anything is short
async function holdStock(items) {
  const held = [];
  for (const it of items) {
    if (!it.productId || !ObjectId.isValid(it.productId)) continue;
    const p = await col.products.findOne({ _id: new ObjectId(it.productId) });
    if (!p || typeof p.stock !== 'number') continue; // untracked stock
    const r = await col.products.updateOne({ _id: p._id, stock: { $gte: it.qty } }, { $inc: { stock: -it.qty } });
    if (!r.matchedCount) { await releaseStock(held); return { error: `Only ${Math.max(0, p.stock)} × ${p.name} left in stock` }; }
    held.push(it);
  }
  return { held };
}
async function releaseStock(items) {
  for (const it of items) {
    if (!it.productId || !ObjectId.isValid(it.productId)) continue;
    await col.products.updateOne({ _id: new ObjectId(it.productId) }, { $inc: { stock: Math.abs(it.qty) } });
  }
  productCache.del('all_products');
}

// wallet: debit it. mpesa with a till code: claim that payment.
// cash needs nothing here
async function takeMoney({ phone, amount, method, tillCode, balance, planRef, claimedBy }) {
  if (method === 'mpesa' && tillCode) {
    const tp = await claimTillPayment(tillCode, { claimedFor: `layaway:${planRef}`, claimedBy });
    if (!tp) return { error: 'That till payment was not found or is already used.' };
    if (tp.amount > balance + 0.001) {
      await releaseTillPayment(tp._id);
      return { error: `That payment is KES ${tp.amount}, more than the KES ${balance} left on this plan.` };
    }
    return { amount: round2(tp.amount), ref: tp._id, undo: () => releaseTillPayment(tp._id) };
  }
  if (!(amount > 0)) return { error: 'Enter the amount paid' };
  if (amount > balance + 0.001) return { error: `Only KES ${balance} is left to pay` };
  if (method === 'wallet') {
    const after = await moveWallet(phone, -amount, { type: 'layaway_payment', refId: planRef, note: 'Lipa mdogo mdogo instalment' });
    if (after === null) return { error: 'Not enough cash in the wallet' };
    return { amount, ref: null, undo: () => moveWallet(phone, amount, { type: 'layaway_refund', refId: planRef, note: 'Instalment not applied — returned' }) };
  }
  return { amount, ref: method === 'mpesa' ? 'manual' : null, undo: async () => {} };
}

// matches on the old `paid` so the same payment can't go in twice
async function applyPayment(plan, payment) {
  const paid = round2((plan.paid || 0) + payment.amount);
  const status = paid + 0.001 >= plan.total ? 'paid' : 'active';
  const r = await col.layaways.updateOne(
    { _id: plan._id, status: 'active', paid: plan.paid || 0 },
    { $set: { paid, status, updatedAt: new Date(), ...(status === 'paid' ? { paidInFullAt: new Date() } : {}) }, $push: { payments: payment } }
  );
  if (!r.matchedCount) return null;
  return { ...plan, paid, status };
}

function paidPush(plan) {
  if (!plan.phone) return;
  if (plan.status === 'paid') {
    sendPushToPhone(plan.phone, '🎉 Fully paid!', `Your lipa mdogo mdogo #${plan.number} is fully paid. Come collect your goods at BlitzMall.`, { screen: 'layaway' });
  } else {
    sendPushToPhone(plan.phone, '🧺 Payment received', `Thanks! Lipa mdogo mdogo #${plan.number}: KES ${plan.paid} paid, KES ${balanceOf(plan)} left.`, { screen: 'layaway' });
  }
}

async function payPlan(plan, { amount, method, tillCode, byUserId, by }) {
  const bal = balanceOf(plan);
  const money = await takeMoney({ phone: plan.phone, amount: round2(parseFloat(amount)), method, tillCode, balance: bal, planRef: String(plan._id), claimedBy: by });
  if (money.error) return { status: 400, body: { error: money.error } };
  const payment = { amount: money.amount, method, ref: money.ref, by, byUserId: byUserId ? String(byUserId) : null, at: new Date() };
  const after = await applyPayment(plan, payment);
  if (!after) { await money.undo(); return { status: 409, body: { error: 'This plan just changed — reload it and try again' } }; }
  paidPush(after);
  if (after.status === 'paid') {
    sendPushToStaff('🧺 Lay-by fully paid', `Lipa mdogo mdogo #${after.number} is fully paid — set the goods out for collection.`, { tab: 'layaway' });
  }
  return { status: 200, body: { success: true, paid: after.paid, balance: balanceOf(after), status: after.status } };
}

module.exports = function register(app) {
  const staff = [authenticate, requirePermission('layaway')];

  app.get('/api/admin/layaways', ...staff, async (req, res) => {
    try {
      const filter = branchFilter(req);
      if (['active', 'paid', 'collected', 'cancelled'].includes(req.query.status)) filter.status = req.query.status;
      else if (req.query.status !== 'all') filter.status = { $in: ['active', 'paid'] };
      const list = await col.layaways.find(filter).sort({ createdAt: -1 }).limit(300).toArray();
      const now = Date.now();
      res.json(list.map(p => ({ ...p, balance: balanceOf(p), overdue: p.status === 'active' && p.dueDate && new Date(p.dueDate).getTime() < now })));
    } catch (e) { res.status(500).json({ error: 'Failed to load lay-bys' }); }
  });

  // body: { phone, customerName, items, deposit, method, tillCode, days }
  app.post('/api/admin/layaways', ...staff, async (req, res) => {
    const phone = cleanPhone(req.body.phone);
    if (!/^\d{9,13}$/.test(phone)) return res.status(400).json({ error: 'Enter the customer\'s phone number' });
    const customerName = String(req.body.customerName || '').trim().slice(0, 80);
    if (!customerName) return res.status(400).json({ error: 'Enter the customer\'s name' });
    const method = PAY_METHODS.includes(req.body.method) ? req.body.method : 'cash';
    const days = Math.max(1, Math.min(MAX_DAYS, parseInt(req.body.days, 10) || DEFAULT_DAYS));
    try {
      const items = await cleanPosItems(req.body.items);
      if (!items) return res.status(400).json({ error: 'Add the goods the customer is paying for' });
      const { total, profit } = saleTotals(items);
      if (!(total > 0)) return res.status(400).json({ error: 'The total must be more than zero' });
      const need = minDeposit(total);
      const deposit = round2(parseFloat(req.body.deposit));
      if (!req.body.tillCode && !(deposit + 0.001 >= need)) {
        return res.status(400).json({ error: `The deposit must be at least KES ${need} (${MIN_DEPOSIT_PCT}% of KES ${total})` });
      }
      if (method === 'wallet') await ensureCard(phone);

      const hold = await holdStock(items);
      if (hold.error) return res.status(409).json({ error: hold.error });
      const _id = new ObjectId();
      const money = await takeMoney({
        phone, amount: deposit, method, tillCode: req.body.tillCode, balance: total,
        planRef: String(_id), claimedBy: `staff:${req.user.username}`
      });
      if (money.error) { await releaseStock(hold.held); return res.status(400).json({ error: money.error }); }
      if (money.amount + 0.001 < need) {
        await money.undo();
        await releaseStock(hold.held);
        return res.status(400).json({ error: `The deposit must be at least KES ${need}` });
      }
      const now = new Date();
      const plan = {
        _id, number: await nextNumber(), phone, customerName, items, total, profit,
        paid: money.amount, status: money.amount + 0.001 >= total ? 'paid' : 'active',
        payments: [{ amount: money.amount, method, ref: money.ref, by: who(req), byUserId: String(req.user.userId), at: now, deposit: true }],
        dueDate: new Date(now.getTime() + days * 86400000), days,
        createdBy: who(req), cashierUserId: String(req.user.userId), branchId: req.user.branchId || null,
        note: String(req.body.note || '').slice(0, 200), createdAt: now, updatedAt: now
      };
      try { await col.layaways.insertOne(plan); }
      catch (e) { await money.undo(); await releaseStock(hold.held); throw e; }
      scheduleAlertSweep();
      auditLog(req, 'layaway_created', `Lay-by #${plan.number} for ${customerName}: KES ${total}, deposit KES ${money.amount} (${method}), due in ${days} days`);
      const dueText = plan.dueDate.toLocaleDateString('en-KE', { day: 'numeric', month: 'short' });
      sendPushToPhone(phone, '🧺 Lipa mdogo mdogo started',
        `Goods worth KES ${total} are set aside for you. Paid KES ${plan.paid}, KES ${balanceOf(plan)} left by ${dueText}. Pay from the app wallet or at the till.`,
        { screen: 'layaway' });
      res.json({ success: true, layaway: { ...plan, balance: balanceOf(plan) } });
    } catch (e) { console.error('Create lay-by failed:', e); res.status(500).json({ error: 'Failed to start the lay-by' }); }
  });

  app.post('/api/admin/layaways/:id/pay', ...staff, async (req, res) => {
    try {
      const plan = await col.layaways.findOne({ ...idFilter(req.params.id), ...branchFilter(req) });
      if (!plan) return res.status(404).json({ error: 'Lay-by not found' });
      if (plan.status !== 'active') return res.status(400).json({ error: plan.status === 'paid' ? 'This lay-by is already fully paid' : 'This lay-by is closed' });
      const method = PAY_METHODS.includes(req.body.method) ? req.body.method : 'cash';
      const r = await payPlan({ ...plan }, { amount: req.body.amount, method, tillCode: req.body.tillCode, byUserId: req.user.userId, by: who(req) });
      if (r.status === 200) auditLog(req, 'layaway_payment', `Lay-by #${plan.number}: KES ${r.body.paid - (plan.paid || 0)} by ${method}, KES ${r.body.balance} left`);
      res.status(r.status).json(r.body);
    } catch (e) { console.error('Lay-by payment failed:', e); res.status(500).json({ error: 'Failed to record the payment' }); }
  });

  // fully paid: hand over the goods and record the sale
  app.post('/api/admin/layaways/:id/collect', ...staff, async (req, res) => {
    try {
      const plan = unwrap(await col.layaways.findOneAndUpdate(
        { ...idFilter(req.params.id), ...branchFilter(req), status: 'paid' },
        { $set: { status: 'collected', collectedAt: new Date(), collectedBy: who(req), updatedAt: new Date() } }
      ));
      if (!plan) return res.status(400).json({ error: 'Only a fully paid lay-by can be collected' });
      const p = JSON.parse(JSON.stringify(plan));
      const sale = {
        items: p.items, total: p.total, profit: p.profit, paymentMethod: 'layaway', amountGiven: p.total, cashPart: 0, mpesaPart: 0, change: 0,
        staff: who(req), cashierUserId: req.user.userId, cashierUsername: req.user.username,
        customerPhone: p.phone, channel: 'layaway', layawayId: String(p._id), layawayNumber: p.number,
        branchId: p.branchId || null, createdAt: new Date()
      };
      const r = await col.sales.insertOne(sale);
      await col.layaways.updateOne({ _id: plan._id }, { $set: { saleId: String(r.insertedId) } });
      invoiceSale({ ...sale, _id: r.insertedId });
      earnPoints(p.phone, p.total).then(pts => pts > 0 && col.sales.updateOne({ _id: r.insertedId }, { $set: { pointsAwarded: pts } })).catch(() => {});
      auditLog(req, 'layaway_collected', `Lay-by #${p.number} collected — sale ${r.insertedId}, KES ${p.total}`);
      sendPushToPhone(p.phone, '✅ Enjoy your goods!', `Lipa mdogo mdogo #${p.number} is complete. Thank you for shopping at BlitzMall.`, { screen: 'layaway' });
      res.json({ success: true, saleId: r.insertedId });
    } catch (e) { console.error('Lay-by collect failed:', e); res.status(500).json({ error: 'Failed to complete the lay-by' }); }
  });

  // cancel (owner/manager): stock goes back, money is refunded minus any fee,
  // the fee is saved as a small sale
  app.post('/api/admin/layaways/:id/cancel', authenticate, authorize('owner', 'manager'), async (req, res) => {
    const refundMethod = ['cash', 'mpesa', 'wallet'].includes(req.body.refundMethod) ? req.body.refundMethod : 'cash';
    try {
      const current = await col.layaways.findOne({ ...idFilter(req.params.id), ...branchFilter(req) });
      if (!current) return res.status(404).json({ error: 'Lay-by not found' });
      const fee = round2(Math.max(0, Math.min(parseFloat(req.body.fee) || 0, current.paid || 0)));
      const refund = round2((current.paid || 0) - fee);
      const plan = unwrap(await col.layaways.findOneAndUpdate(
        { _id: current._id, status: { $in: ['active', 'paid'] }, paid: current.paid || 0 },
        { $set: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: who(req), updatedAt: new Date(),
          refund: {
            amount: refund, fee, method: refundMethod, by: who(req), byUserId: String(req.user.userId), at: new Date(),
            ...(refundMethod === 'mpesa' ? { mpesaStatus: 'send_by_hand' } : {})
          },
          cancelReason: String(req.body.reason || '').slice(0, 200) } }
      ));
      if (!plan) return res.status(400).json({ error: 'This lay-by is already closed, or just changed — reload it' });
      const p = JSON.parse(JSON.stringify(plan));
      await releaseStock(p.items || []);
      scheduleAlertSweep();
      if (refund > 0 && refundMethod === 'wallet') {
        await ensureCard(p.phone);
        await moveWallet(p.phone, refund, { type: 'layaway_refund', refId: String(p._id), note: `Lipa mdogo mdogo #${p.number} cancelled` });
      }
      if (fee > 0) {
        await col.sales.insertOne({
          items: [{ productId: null, name: `Lay-by #${p.number} cancellation fee`, price: fee, qty: 1, buyingPrice: 0, unit: 'pcs', lineTotal: fee }],
          total: fee, profit: fee, paymentMethod: 'layaway', channel: 'layaway', layawayId: String(p._id),
          staff: who(req), cashierUserId: req.user.userId, cashierUsername: req.user.username,
          customerPhone: p.phone, branchId: p.branchId || null, createdAt: new Date()
        });
      }
      auditLog(req, 'layaway_cancelled', `Lay-by #${p.number} cancelled — refund KES ${refund} (${refundMethod}), fee kept KES ${fee}`);
      let cancelText = `Lay-by #${p.number} was cancelled.`;
      if (refund > 0) cancelText += ` KES ${refund} ${refundMethod === 'wallet' ? 'is back in your wallet' : 'will be refunded to you'}.`;
      sendPushToPhone(p.phone, '🧺 Lipa mdogo mdogo cancelled', cancelText, { screen: 'layaway' });
      res.json({ success: true, refund, fee, refundMethod });
    } catch (e) { console.error('Lay-by cancel failed:', e); res.status(500).json({ error: 'Failed to cancel the lay-by' }); }
  });

  // change the due date
  app.put('/api/admin/layaways/:id/due-date', authenticate, authorize('owner', 'manager'), async (req, res) => {
    const days = Math.max(1, Math.min(MAX_DAYS, parseInt(req.body.extraDays, 10) || 0));
    try {
      const plan = await col.layaways.findOne({ ...idFilter(req.params.id), ...branchFilter(req), status: 'active' });
      if (!plan) return res.status(404).json({ error: 'Open lay-by not found' });
      const base = Math.max(Date.now(), new Date(plan.dueDate).getTime());
      const dueDate = new Date(base + days * 86400000);
      await col.layaways.updateOne({ _id: plan._id }, { $set: { dueDate, updatedAt: new Date() }, $unset: { remindedStage: '' } });
      auditLog(req, 'layaway_extended', `Lay-by #${plan.number} due date moved to ${dueDate.toISOString().slice(0, 10)}`);
      res.json({ success: true, dueDate });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });

  // ===== CUSTOMER =====
  app.get('/api/customer/layaways', authenticateCustomer, async (req, res) => {
    try {
      const list = await col.layaways.find({ phone: req.customerPhone }).sort({ createdAt: -1 }).limit(50).toArray();
      res.json(list.map(publicPlan));
    } catch (e) { res.status(500).json({ error: 'Failed to load your lay-bys' }); }
  });

  app.post('/api/customer/layaways/:id/pay-wallet', authenticateCustomer, async (req, res) => {
    try {
      const plan = await col.layaways.findOne({ ...idFilter(req.params.id), phone: req.customerPhone });
      if (!plan) return res.status(404).json({ error: 'Lay-by not found' });
      if (plan.status !== 'active') return res.status(400).json({ error: 'This lay-by is not open for payments' });
      const r = await payPlan({ ...plan }, { amount: req.body.amount, method: 'wallet', byUserId: null, by: 'customer (app wallet)' });
      res.status(r.status).json(r.body);
    } catch (e) { console.error('Customer lay-by payment failed:', e); res.status(500).json({ error: 'Payment failed' }); }
  });
};

module.exports.payPlan = payPlan;
