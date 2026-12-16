// Customer-facing debt ("chei"): a signed-in shopper can see what they owe the
// shop and pay it down from their BlitzMall wallet or by M-Pesa. Partial
// payments are allowed. The shop records debts at the till (routes/pos.js); this
// is the repayment side. A customer can only ever touch their OWN balance — the
// phone comes from the auth token, never the request body.
const { authenticateCustomer } = require('../lib/auth');
const { col } = require('../lib/db');
const { round2, clampNonNeg } = require('../lib/money');
const { withTxn } = require('../lib/txn');
const { outstandingFor, applyDebtPayment, rowOutstanding } = require('../lib/credit');
const { moveWallet } = require('../lib/wallet');
const { requestStkPush } = require('../lib/mpesa');
const { sendPushToStaff } = require('../lib/notifications');
const { mpesaPhoneLimiter, mpesaPushLimiter } = require('../lib/limiters');
const { cleanPhone } = require('../lib/util');

module.exports = function register(app) {
  // What I owe, and the history of each debt and its repayments.
  app.get('/api/customer/credit/history', authenticateCustomer, async (req, res) => {
    try {
      const phone = req.customerPhone;
      const rows = (await col.credit.find({ phone }).toArray())
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      const outstanding = round2(rows.reduce((s, c) => s + rowOutstanding(c), 0));
      res.json({
        outstanding,
        entries: rows.map(c => ({
          id: String(c._id), amount: round2(c.amount || 0), amountPaid: round2(c.amountPaid || 0),
          outstanding: rowOutstanding(c), paid: !!c.paid || rowOutstanding(c) <= 0,
          note: c.note || '', createdAt: c.createdAt || null,
          lastPaymentAt: c.lastPaymentAt || c.paidAt || null, lastPaymentMethod: c.lastPaymentMethod || null
        }))
      });
    } catch (e) { console.error('credit history failed:', e); res.status(500).json({ error: 'Could not load your balance' }); }
  });

  // Pay down my debt from my wallet cash. All-or-nothing: the wallet debit and
  // the credit-row update land together (a real transaction on Atlas; the
  // atomic wallet/credit guards keep it correct on standalone/mock too).
  app.post('/api/customer/credit/pay-wallet', authenticateCustomer, async (req, res) => {
    const phone = req.customerPhone;
    const requested = clampNonNeg(req.body && req.body.amount);
    if (!(requested > 0)) return res.status(400).json({ error: 'Enter an amount to pay' });
    try {
      const result = await withTxn(async (session) => {
        const outstanding = await outstandingFor(phone, session);
        if (outstanding <= 0) return { none: true };
        const pay = round2(Math.min(requested, outstanding));
        // Atomic debit: only succeeds while the wallet really holds `pay`.
        const balanceAfter = await moveWallet(phone, -pay, { type: 'debt_payment', note: 'Paid shop balance from wallet' }, session);
        if (balanceAfter === null) return { insufficient: true };
        const applied = await applyDebtPayment(phone, pay, { by: 'customer (wallet)', method: 'wallet', session });
        return { ok: true, applied: applied.applied, outstanding: applied.outstanding, walletBalance: balanceAfter };
      });
      if (result.none) return res.status(400).json({ error: 'You have no outstanding balance.' });
      if (result.insufficient) return res.status(400).json({ error: 'Not enough wallet cash. Top up your wallet or pay by M-Pesa.' });
      if (result.applied > 0) sendPushToStaff('💵 Debt paid', `A customer paid KES ${result.applied} off their balance from their wallet.`, { tab: 'credit' });
      res.json({ success: true, paid: result.applied, outstanding: result.outstanding, walletBalance: result.walletBalance });
    } catch (e) { console.error('wallet debt payment failed:', e); res.status(500).json({ error: 'Payment could not be completed' }); }
  });

  // Pay down my debt by M-Pesa: send an STK prompt for the amount (capped to
  // what I owe). The debt is only reduced once Safaricom confirms — see the
  // purpose:'debt' branch in lib/mpesa.js applyMpesaResult. The app polls
  // /api/mpesa/status/:checkoutRequestId like any other payment.
  app.post('/api/customer/credit/pay-mpesa', authenticateCustomer, mpesaPushLimiter, mpesaPhoneLimiter, async (req, res) => {
    const phone = req.customerPhone;
    const requested = clampNonNeg(req.body && req.body.amount);
    if (!(requested > 0)) return res.status(400).json({ error: 'Enter an amount to pay' });
    try {
      const outstanding = await outstandingFor(phone);
      if (outstanding <= 0) return res.status(400).json({ error: 'You have no outstanding balance.' });
      const amount = Math.min(requested, outstanding);
      const recent = await col.db.collection('mpesa_requests').findOne({ purpose: 'debt', debtPhone: phone, status: 'pending', createdAt: { $gte: new Date(Date.now() - 2 * 60 * 1000) } });
      if (recent) return res.status(400).json({ error: 'A payment request is already waiting on your phone. Enter your PIN or wait a moment.' });
      const result = await requestStkPush({
        phone: cleanPhone(req.body.phone) || phone, amount, orderId: null, saleDraft: null,
        purpose: 'debt', debtPhone: phone, requestedBy: `customer:${phone}`
      }, { reference: 'BlitzDebt' });
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      res.json({ success: true, simulated: !!result.simulated, checkoutRequestId: result.checkoutRequestId, amount: result.amount, message: result.message });
    } catch (e) { console.error('mpesa debt payment failed:', e); res.status(500).json({ error: 'Could not start the payment' }); }
  });
};
