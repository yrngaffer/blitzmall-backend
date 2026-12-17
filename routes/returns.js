// Till returns (logic is in lib/returns.js)
const { ObjectId } = require('mongodb');
const { authenticate, requirePermission, auditLog, branchFilter } = require('../lib/auth');
const { col } = require('../lib/db');
const { productCache } = require('../lib/cache');
const { reversePoints } = require('../lib/loyalty');
const { scheduleAlertSweep, sendPushToOwners, sendPushToPhone } = require('../lib/notifications');
const { creditNoteForReturn } = require('../lib/etims');
const { cleanPhone, idFilter } = require('../lib/util');
const { moveWallet, round2 } = require('../lib/wallet');
const { REFUND_METHODS, RETURN_WINDOW_DAYS, planReturn, pointsToReverse, ensureCard } = require('../lib/returns');

const shortId = (id) => String(id).slice(-6);

module.exports = function register(app) {
  // search by receipt no. (last 6 of the id), full id or phone
  app.get('/api/admin/returns/find-sale', authenticate, requirePermission('returns'), async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 4) return res.status(400).json({ error: 'Type the receipt number or the customer\'s phone' });
    try {
      const filter = branchFilter(req);
      if (ObjectId.isValid(q) && q.length === 24) {
        const s = await col.sales.findOne({ ...idFilter(q), ...filter });
        return res.json(s ? [s] : []);
      }
      const since = new Date(Date.now() - 90 * 86400000);
      const recent = await col.sales.find({ ...filter, createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(3000).toArray();
      const digits = q.replace(/[^0-9]/g, '');
      const needle = q.toLowerCase();
      const hits = recent.filter(s => String(s._id).toLowerCase().endsWith(needle) ||
        (digits.length >= 6 && s.customerPhone && String(s.customerPhone).endsWith(digits.slice(-9))));
      res.json(hits.slice(0, 20));
    } catch (e) { console.error('find-sale failed:', e); res.status(500).json({ error: 'Search failed' }); }
  });

  // body: { items: [{ index, qty }], refundMethod, reason, restock, phone }
  app.post('/api/admin/sales/:saleId/returns', authenticate, requirePermission('returns'), async (req, res) => {
    const refundMethod = REFUND_METHODS.includes(req.body.refundMethod) ? req.body.refundMethod : null;
    if (!refundMethod) return res.status(400).json({ error: 'Choose how the money goes back: cash, M-Pesa or wallet' });
    const reason = String(req.body.reason || '').trim().slice(0, 200);
    if (reason.length < 3) return res.status(400).json({ error: 'Say why the goods came back' });
    const restock = req.body.restock !== false;
    try {
      const found = await col.sales.findOne({ ...idFilter(req.params.saleId), ...branchFilter(req) });
      if (!found) return res.status(404).json({ error: 'Sale not found' });
      const sale = JSON.parse(JSON.stringify(found)); // copy, the mock db returns the live doc
      if (sale.refunded) return res.status(400).json({ error: 'This sale was already refunded in full' });
      if (sale.paymentMethod === 'credit') return res.status(400).json({ error: 'This sale was on credit — reduce the customer\'s debt in the Credit tab instead' });
      const ageDays = (Date.now() - new Date(sale.createdAt).getTime()) / 86400000;
      if (req.user.role !== 'owner' && ageDays > RETURN_WINDOW_DAYS) {
        return res.status(403).json({ error: `Only the owner can take back goods sold more than ${RETURN_WINDOW_DAYS} days ago` });
      }
      const plan = planReturn(sale, req.body.items);
      if (plan.error) return res.status(400).json({ error: plan.error });
      if (!(plan.refund > 0) && refundMethod !== 'cash') return res.status(400).json({ error: 'Nothing to refund on those items' });

      const phone = cleanPhone(sale.customerPhone || req.body.phone);
      if (refundMethod === 'wallet') {
        if (!/^\d{9,13}$/.test(phone)) return res.status(400).json({ error: 'Enter the customer\'s phone number to refund to their wallet' });
        await ensureCard(phone);
      }

      // returnSeq check stops two tills refunding the same sale at once
      const seq = Number(sale.returnSeq) || 0;
      const originalTotal = sale.originalTotal ?? sale.total;
      const originalProfit = sale.originalProfit ?? sale.profit;
      const claim = await col.sales.updateOne(
        { ...idFilter(req.params.saleId), returnSeq: seq ? seq : { $exists: false } },
        { $set: {
          returnSeq: seq + 1, items: plan.itemsAfter,
          originalTotal, originalProfit,
          total: round2(Math.max(0, (sale.total || 0) - plan.refund)),
          profit: round2((sale.profit || 0) - plan.profit),
          returnedTotal: round2((sale.returnedTotal || 0) + plan.refund),
          fullyReturned: plan.fullyReturned, returnsCredited: true, lastReturnAt: new Date()
        } }
      );
      if (!claim.matchedCount) return res.status(409).json({ error: 'Someone else just returned goods from this sale — reload and try again' });

      const doc = {
        saleId: String(sale._id), receipt: shortId(sale._id), items: plan.lines, refund: plan.refund, profit: plan.profit,
        refundMethod, reason, restocked: restock, customerPhone: phone || null,
        saleCashier: sale.staff || null, saleCashierUserId: sale.cashierUserId || null,
        by: req.user.name || req.user.username, cashierUserId: req.user.userId, cashierUsername: req.user.username,
        branchId: sale.branchId || req.user.branchId || null, createdAt: new Date(),
        ...(refundMethod === 'mpesa' ? { mpesaStatus: 'send_by_hand' } : {})
      };
      const r = await col.sale_returns.insertOne(doc);

      if (refundMethod === 'wallet' && plan.refund > 0) {
        const after = await moveWallet(phone, plan.refund, { type: 'sale_refund', refId: r.insertedId, note: `Refund for goods returned from receipt ${doc.receipt}` });
        if (after === null) console.error('Wallet refund failed for return', r.insertedId);
        else sendPushToPhone(phone, '↩️ Refund in your wallet',
          `KES ${plan.refund} for the goods you returned is now in your BlitzMall wallet.`, { screen: 'profile' });
      }
      if (restock) {
        for (const l of plan.lines) {
          if (!l.productId || !ObjectId.isValid(l.productId)) continue;
          await col.products.updateOne({ _id: new ObjectId(l.productId) }, { $inc: { stock: l.qty } });
        }
        productCache.del('all_products');
        scheduleAlertSweep();
      }
      if (sale.customerPhone) {
        const pts = pointsToReverse(sale, plan.refund);
        if (pts > 0) await reversePoints(sale.customerPhone, plan.refund, pts);
      }
      // Takes the tax on these goods back. Part-returns made before each return got
      // its own credit note (no returnsCredited mark) are covered by this one too.
      const credited = seq === 0 || sale.returnsCredited === true;
      const back = (it) => Number(it.returnedQty) || 0;
      creditNoteForReturn(sale._id, r.insertedId, plan.itemsAfter.map((it, index) => ({ index, before: credited ? back(sale.items[index]) : 0, after: back(it) })));
      const what = plan.lines.map(l => `${l.qty} × ${l.name}`).join(', ').slice(0, 200);
      auditLog(req, 'sale_return', `Receipt ${doc.receipt}: returned ${what} — KES ${plan.refund} by ${refundMethod}${restock ? '' : ' (not restocked)'}. Reason: ${reason}`);
      // Like a void: the owner hears about every refund they didn't give themselves.
      if (req.user.role !== 'owner') sendPushToOwners('↩️ Goods returned', `KES ${plan.refund} given back by ${req.user.username} (${refundMethod === 'wallet' ? `wallet of ${phone}` : refundMethod}), receipt ${doc.receipt}`);
      let message = `KES ${plan.refund} added to the customer's wallet.`;
      if (refundMethod === 'mpesa') message = `Send KES ${plan.refund} back to the customer on M-Pesa.`;
      if (refundMethod === 'cash') message = `Give the customer KES ${plan.refund} from the drawer.`;
      res.json({ success: true, returnId: r.insertedId, refund: plan.refund, refundMethod, fullyReturned: plan.fullyReturned, message });
    } catch (e) { console.error('Sale return failed:', e); res.status(500).json({ error: 'Failed to record the return' }); }
  });

  app.get('/api/admin/returns', authenticate, requirePermission('returns', 'records'), async (req, res) => {
    try {
      const days = Math.max(1, Math.min(366, parseInt(req.query.days, 10) || 30));
      const since = new Date(Date.now() - days * 86400000);
      const list = await col.sale_returns.find({ ...branchFilter(req), createdAt: { $gte: since } })
        .sort({ createdAt: -1 }).limit(500).toArray();
      res.json({ days, total: round2(list.reduce((s, x) => s + (x.refund || 0), 0)), count: list.length, returns: list });
    } catch (e) { res.status(500).json({ error: 'Failed to load returns' }); }
  });

  // mark an M-Pesa refund as sent
  app.put('/api/admin/returns/:id/mpesa-sent', authenticate, requirePermission('returns'), async (req, res) => {
    try {
      const code = String(req.body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      const r = await col.sale_returns.updateOne({ ...idFilter(req.params.id), refundMethod: 'mpesa', mpesaStatus: 'send_by_hand' },
        { $set: { mpesaStatus: 'sent', mpesaCode: code || null, mpesaSentBy: req.user.username, mpesaSentAt: new Date() } });
      if (!r.matchedCount) return res.status(404).json({ error: 'Not found or already marked sent' });
      auditLog(req, 'return_mpesa_sent', `Return ${req.params.id} refunded on M-Pesa${code ? ' ' + code : ''}`);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });
};
