// Supplier bills (what the shop owes). Logic in lib/supplierBills.js.
const { ObjectId } = require('mongodb');
const { col } = require('../lib/db');
const { authenticate, requirePermission, auditLog } = require('../lib/auth');
const { round2, addMoney } = require('../lib/money');
const { PAY_METHODS, DEFAULT_TERMS_DAYS, billBalance, dueDateFrom, daysToDue, createBill, supplierTotals } = require('../lib/supplierBills');

const oid = (id) => (ObjectId.isValid(id) ? new ObjectId(String(id)) : null);
const who = (req) => req.user.name || req.user.username;
const withDays = (b, now) => ({ ...b, balance: billBalance(b), daysToDue: daysToDue(b, now) });

module.exports = function register(app) {
  const sup = [authenticate, requirePermission('suppliers')];

  app.get('/api/admin/supplier-bills', ...sup, async (req, res) => {
    try {
      const now = new Date();
      const filter = {};
      if (req.query.supplierId) filter.supplierId = String(req.query.supplierId);
      if (req.query.status !== 'all') filter.status = 'open';
      const bills = await col.supplier_bills.find(filter).sort({ dueDate: 1 }).limit(500).toArray();
      const open = req.query.status === 'all' ? bills.filter(b => b.status === 'open') : bills;
      res.json({ bills: bills.map(b => withDays(b, now)), suppliers: supplierTotals(open, now) });
    } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to load supplier bills' }); }
  });

  // a bill without a purchase order, e.g. a van delivery paid later
  app.post('/api/admin/supplier-bills', ...sup, async (req, res) => {
    const amount = round2(parseFloat(req.body.amount));
    if (!(amount > 0 && amount <= 10000000)) return res.status(400).json({ error: 'Enter the bill amount' });
    try {
      const supplier = req.body.supplierId ? await col.suppliers.findOne({ _id: oid(req.body.supplierId) }) : null;
      const name = supplier ? supplier.name : String(req.body.supplierName || '').trim().slice(0, 80);
      if (!name) return res.status(400).json({ error: 'Pick the supplier' });
      const days = req.body.days !== undefined ? req.body.days : (supplier && supplier.paymentTermsDays) || DEFAULT_TERMS_DAYS;
      const bill = await createBill({
        supplierId: supplier ? supplier._id : null, supplierName: name, amount,
        dueDate: dueDateFrom(days), ref: req.body.ref, note: req.body.note,
        by: who(req), branchId: req.user.branchId
      });
      auditLog(req, 'supplier_bill_added', `Bill from ${name} — KES ${amount}${bill.ref ? ' (' + bill.ref + ')' : ''}`);
      res.json({ success: true, bill: withDays(bill, new Date()) });
    } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to add the bill' }); }
  });

  app.post('/api/admin/supplier-bills/:id/pay', ...sup, async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid bill' });
    const method = PAY_METHODS.includes(req.body.method) ? req.body.method : null;
    if (!method) return res.status(400).json({ error: 'Choose cash, M-Pesa or bank' });
    try {
      const bill = await col.supplier_bills.findOne({ _id: id });
      if (!bill || bill.status !== 'open') return res.status(400).json({ error: 'This bill is already settled or cancelled' });
      const left = billBalance(bill);
      const amount = req.body.amount === undefined || req.body.amount === '' ? left : round2(parseFloat(req.body.amount));
      if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount paid' });
      if (amount > left + 0.001) return res.status(400).json({ error: `Only KES ${left} is left on this bill` });

      const paid = addMoney(bill.paid || 0, amount);
      const payment = { amount, method, ref: String(req.body.ref || '').slice(0, 40), by: who(req), byUserId: String(req.user.userId), at: new Date() };
      const set = { paid, updatedAt: new Date() };
      if (paid >= bill.amount - 0.001) { set.status = 'paid'; set.paidAt = new Date(); }
      // matches on the old `paid` so two clicks can't record the same payment twice
      const r = await col.supplier_bills.updateOne({ _id: id, status: 'open', paid: bill.paid || 0 }, { $set: set, $push: { payments: payment } });
      if (!r.matchedCount) return res.status(409).json({ error: 'Someone just paid on this bill, reload and try again' });

      if (req.body.recordExpense !== false) {
        await col.expenses.insertOne({
          description: `Supplier payment: ${bill.supplierName}${bill.poNumber ? ' PO #' + bill.poNumber : ''}${bill.ref ? ' (' + bill.ref + ')' : ''}`,
          amount, method, supplierBillId: String(bill._id), createdBy: who(req),
          branchId: req.user.branchId || bill.branchId || null, createdAt: new Date()
        });
      }
      auditLog(req, 'supplier_bill_paid', `Paid ${bill.supplierName} KES ${amount} by ${method}, KES ${Math.max(0, round2(bill.amount - paid))} left`);
      res.json({ success: true, paid, balance: Math.max(0, round2(bill.amount - paid)), status: set.status || 'open' });
    } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to record the payment' }); }
  });

  // only a bill with nothing paid on it can be cancelled (entered by mistake)
  app.post('/api/admin/supplier-bills/:id/cancel', ...sup, async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid bill' });
    if (!['owner', 'manager'].includes(req.user.role)) return res.status(403).json({ error: 'Only the owner or a manager can cancel a bill' });
    try {
      const r = await col.supplier_bills.updateOne({ _id: id, status: 'open', paid: 0 }, { $set: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: who(req) } });
      if (!r.matchedCount) return res.status(400).json({ error: 'A bill with payments on it can\'t be cancelled' });
      auditLog(req, 'supplier_bill_cancelled', `Supplier bill ${req.params.id} cancelled`);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });
};
