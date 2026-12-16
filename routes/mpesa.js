// M-Pesa STK push, Safaricom callbacks and payment status.
const { ObjectId } = require('mongodb');
const { sumMoney } = require('../lib/money');
const { CUSTOMER_AUTH_ERROR, auditLog, authenticate, authenticateCustomer, authorize, customerFromRequest, requirePermission, staffFromRequest } = require('../lib/auth');
const { col } = require('../lib/db');
const { mpesaPushLimiter, mpesaStatusLimiter } = require('../lib/limiters');
const { MPESA_C2B_SHORTCODE, c2bSecret, claimTillPayment, cleanMpesaCode, creditOrderPayment, finalizePosSale, mpesaCallbackSecret, recordTillPayment, registerC2bUrls, releaseTillPayment, requestStkPush, tillClaimProblem, verifyMpesaRequest, verifySoon } = require('../lib/mpesa');
const { notifyPaymentConfirmed, sendPushToOwners, sendPushToPhone } = require('../lib/notifications');
const { cleanPosItems, saleTotals } = require('../lib/orders');
const { cleanPhone, safeEqual } = require('../lib/util');

module.exports = function register(app) {
  // Who may ask Safaricom to prompt a phone for money, and for how much:
  //  - a signed-in customer, for the unpaid balance of THEIR OWN order;
  //  - signed-in staff, for an order, or for a till sale (saleDraft) whose amount
  //    is recomputed from the cleaned basket.
  // The amount is ALWAYS set by the server — a client-supplied amount is ignored,
  // so nobody can mark an order "paid" with a KES 1 payment any more.
  app.post('/api/mpesa/stk-push', mpesaPushLimiter, async (req, res) => {
    const { phone, orderId, saleDraft } = req.body;
    try {
      let staff = await staffFromRequest(req);
      // Riders only collect on orders assigned to them (and never ring up till sales).
      if (staff && staff.role === 'rider' && (saleDraft || !orderId)) return res.status(403).json({ success: false, error: 'Riders can only request payment for their deliveries' });
      const customerPhone = staff ? null : await customerFromRequest(req);
      if (!staff && !customerPhone) return res.status(401).json({ success: false, ...CUSTOMER_AUTH_ERROR });

      let amount = 0;
      let order = null;
      let cleanDraft = null;
      if (orderId) {
        if (!ObjectId.isValid(orderId)) return res.status(400).json({ success: false, error: 'Invalid order' });
        order = await col.orders.findOne({ _id: new ObjectId(orderId) });
        if (!order || (!staff && order.customerId !== customerPhone)) return res.status(404).json({ success: false, error: 'Order not found' });
        if (staff && staff.role === 'rider' && !(order.rider && order.rider.userId === staff.userId)) return res.status(403).json({ success: false, error: 'This delivery is assigned to another rider' });
        if (order.status === 'cancelled') return res.status(400).json({ success: false, error: 'This order was cancelled.' });
        amount = Math.round(((order.totalPrice || 0) - (order.amountPaid || 0)) * 100) / 100;
        if (order.paymentStatus === 'paid' || amount <= 0) {
          return res.status(400).json({ success: false, error: 'This order has already been paid and confirmed!' });
        }
        // One prompt at a time per order.
        const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
        const existingPending = await col.db.collection('mpesa_requests').findOne({ orderId: String(orderId), status: 'pending', createdAt: { $gte: twoMinutesAgo } });
        if (existingPending) {
          return res.status(400).json({ success: false, error: 'A payment request has already been sent to your phone. Please wait a moment.' });
        }
      } else if (saleDraft) {
        if (!staff) return res.status(401).json({ success: false, error: 'Staff sign-in required for till payments' });
        const items = await cleanPosItems(saleDraft.items);
        if (!items) return res.status(400).json({ success: false, error: 'No valid items in sale' });
        amount = saleTotals(items).total;
        cleanDraft = {
          items,
          staff: String(saleDraft.staff || staff.name || 'Owner').slice(0, 60),
          cashierUserId: staff.userId,
          customerPhone: cleanPhone(saleDraft.customerPhone),
          // Only the owner may book a till sale to another branch.
          branchId: staff.role === 'owner' ? (saleDraft.branchId || null) : (staff.branchId || saleDraft.branchId || null)
        };
        const overrides = items.filter(i => i.priceOverride);
        if (overrides.length) {
          req.user = staff;
          auditLog(req, 'sale_price_override', `M-Pesa till sale: ${overrides.map(i => `${i.name} at KES ${i.price} (shelf ${i.priceOverride.catalogPrice})`).join('; ').slice(0, 300)}`);
        }
      } else {
        return res.status(400).json({ success: false, error: 'Nothing to pay for — an order or a till sale is required.' });
      }

      const payPhone = phone || (order && order.customerId) || customerPhone;
      if (!payPhone) return res.status(400).json({ success: false, error: 'Phone required' });
      const result = await requestStkPush({
        phone: payPhone, amount, orderId: orderId ? String(orderId) : null, saleDraft: cleanDraft,
        purpose: cleanDraft ? 'till' : 'order',
        requestedBy: staff ? `staff:${staff.username}` : `customer:${customerPhone}`
      }, { reference: 'Brilliant Shop' });
      if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
      return res.json({ success: true, simulated: !!result.simulated, checkoutRequestId: result.checkoutRequestId, amount: result.amount, message: result.message });
    } catch (err) { console.error('STK Push error:', err); res.status(500).json({ success: false, error: 'Failed to initiate M-Pesa payment' }); }
  });

  // Wallet top-up: load cash into the BlitzMall wallet by M-Pesa. The amount
  // is credited only after Safaricom confirms (see applyMpesaResult). The app
  // polls /api/mpesa/status/:checkoutRequestId like any other payment.
  const TOPUP_MIN = 10, TOPUP_MAX = 20000;
  // The wallet is closed-loop store credit: spendable only at Blitz Mall, never
  // paid out as cash or sent to anyone else. A ceiling on what it may hold keeps
  // it small change, not a bank account (CBK e-money rules).
  const WALLET_MAX = () => Math.max(TOPUP_MIN, parseFloat(process.env.WALLET_MAX_BALANCE) || 20000);
  app.post('/api/wallet/topup', mpesaPushLimiter, authenticateCustomer, async (req, res) => {
    const amount = Math.round(parseFloat(req.body && req.body.amount));
    if (!(amount >= TOPUP_MIN && amount <= TOPUP_MAX)) {
      return res.status(400).json({ success: false, error: `Top up between KES ${TOPUP_MIN} and KES ${TOPUP_MAX.toLocaleString('en-KE')}` });
    }
    try {
      const phone = req.customerPhone;
      const card = await col.loyalty.findOne({ phone });
      const room = Math.floor(WALLET_MAX() - ((card && card.walletBalance) || 0));
      if (amount > room) {
        return res.status(400).json({ success: false, error: room >= TOPUP_MIN
          ? `Your wallet can hold up to KES ${WALLET_MAX().toLocaleString('en-KE')} — you can add up to KES ${room.toLocaleString('en-KE')} now.`
          : `Your wallet is full (KES ${WALLET_MAX().toLocaleString('en-KE')} limit). Spend some before topping up again.`, walletMax: WALLET_MAX(), room: Math.max(0, room) });
      }
      const recent = await col.db.collection('mpesa_requests').findOne({ purpose: 'wallet_topup', walletPhone: phone, status: 'pending', createdAt: { $gte: new Date(Date.now() - 2 * 60 * 1000) } });
      if (recent) return res.status(400).json({ success: false, error: 'A top-up request is already waiting on your phone. Enter your PIN or wait a moment.' });
      const result = await requestStkPush({
        phone: cleanPhone(req.body.phone) || phone, amount, orderId: null, saleDraft: null,
        purpose: 'wallet_topup', walletPhone: phone, requestedBy: `customer:${phone}`
      }, { reference: 'BlitzWallet' });
      if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
      res.json({ success: true, simulated: !!result.simulated, checkoutRequestId: result.checkoutRequestId, amount: result.amount, message: result.message });
    } catch (e) { console.error('Wallet top-up failed:', e); res.status(500).json({ success: false, error: 'Could not start the top-up' }); }
  });

  // Safaricom's callback is treated as a NUDGE, never as proof: anyone on the
  // internet can POST here, so nothing is marked paid (or failed) until
  // Safaricom's own STK-query endpoint confirms the result. With
  // Callbacks without the right ?secret= (see mpesaCallbackSecret) are dropped.
  app.post('/api/mpesa/callback', async (req, res) => {
    const ack = () => res.json({ ResultCode: 0, ResultDesc: 'Success' });
    try {
      if (!safeEqual(req.query.secret, mpesaCallbackSecret())) {
        console.warn('⚠️ M-Pesa callback rejected: bad or missing secret');
        return ack();
      }
      const callback = req.body && req.body.Body && req.body.Body.stkCallback;
      if (!callback || !callback.CheckoutRequestID) return ack();
      const checkoutRequestId = String(callback.CheckoutRequestID);
      console.log('📱 M-Pesa callback (unverified):', checkoutRequestId, callback.ResultCode, callback.ResultDesc);
      const reqDoc = col.db ? await col.db.collection('mpesa_requests').findOne({ checkoutRequestId }) : null;
      if (reqDoc && reqDoc.status === 'pending' && !reqDoc.mock) {
        // Keep Safaricom's receipt details for reconciliation against the M-Pesa
        // statement. They're unverified hints (the STK query below decides the
        // result), but an amount that doesn't match what we asked for is flagged.
        const meta = {};
        for (const it of ((callback.CallbackMetadata && callback.CallbackMetadata.Item) || [])) {
          if (it && ['Amount', 'MpesaReceiptNumber', 'TransactionDate', 'PhoneNumber'].includes(it.Name)) meta[it.Name] = String(it.Value).slice(0, 40);
        }
        const set = { callbackAt: new Date(), callbackResultCode: callback.ResultCode, callbackMeta: meta };
        if (meta.Amount !== undefined && Math.abs(parseFloat(meta.Amount) - (reqDoc.amount || 0)) >= 1) {
          set.amountMismatch = true;
          console.warn('⚠️ M-Pesa callback amount differs from the request:', checkoutRequestId, meta.Amount, 'vs', reqDoc.amount);
          // Owner only (no public feed): worth checking against the M-Pesa statement.
          if (!reqDoc.amountMismatch) {
            sendPushToOwners('⚠️ M-Pesa amount mismatch', `Safaricom reported KES ${parseFloat(meta.Amount)} for a KES ${reqDoc.amount || 0} payment request (…${checkoutRequestId.slice(-6)}). Check the M-Pesa statement.`);
          }
        }
        await col.db.collection('mpesa_requests').updateOne({ checkoutRequestId }, { $set: set });
        verifySoon(checkoutRequestId, [0, 5000, 15000, 45000, 120000]);
      }
      ack();
    } catch (err) { console.error('Callback error:', err); ack(); }
  });

  app.get('/api/mpesa/status/:checkoutRequestId', mpesaStatusLimiter, async (req, res) => {
    try {
      const req_ = await col.db.collection('mpesa_requests').findOne({ checkoutRequestId: String(req.params.checkoutRequestId) });
      if (!req_) return res.status(404).json({ error: 'Not found' });
      if (req_.status === 'pending') {
        try {
          const r = await verifyMpesaRequest(req_.checkoutRequestId);
          return res.json({ status: r.status, resultDesc: r.resultDesc || '', simulated: !!req_.mock });
        } catch (e) {
          console.error('Auto-query Safaricom error:', e.message);
        }
      }
      // Belt-and-braces: if the stored status is already confirmed (a prior
      // confirm point set it), make sure the sale + notification happened — the
      // atomic claims inside make these no-ops if they already did.
      if (req_.status === 'confirmed') { await finalizePosSale(req_.checkoutRequestId); await notifyPaymentConfirmed(req_); }
      res.json({ status: req_.status, resultDesc: req_.resultDesc || '', simulated: !!req_.mock });
    } catch (e) { console.error('API error:', e); res.status(500).json({ error: 'Failed' }); }
  });

  // ===== Till payments made by hand (C2B) =====
  // Safaricom calls these for every payment into the till once the owner has
  // registered them (HQ → Till payments → Connect). Validation accepts all;
  // confirmation stores the payment for a sale or order to claim.
  app.post('/api/payments/c2b/:secret/validate', (req, res) => res.json({ ResultCode: 0, ResultDesc: 'Accepted' }));
  app.post('/api/payments/c2b/:secret/confirm', async (req, res) => {
    const ack = () => res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
    try {
      if (!safeEqual(req.params.secret, c2bSecret())) { console.warn('⚠️ Till payment report rejected: bad secret'); return ack(); }
      const doc = await recordTillPayment(req.body);
      if (doc) console.log('💰 Till payment:', doc._id, 'KES', doc.amount, doc.firstName);
      ack();
    } catch (err) { console.error('Till payment report error:', err); ack(); }
  });

  // Recent till payments for the cashier to match to a sale.
  app.get('/api/admin/till-payments', authenticate, requirePermission('sales'), async (req, res) => {
    try {
      const filter = { receivedAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } };
      if (req.query.all !== '1') filter.claimed = false;
      const rows = await col.db.collection('mpesa_c2b').find(filter).sort({ receivedAt: -1 }).limit(40).toArray();
      res.json({ shortCode: MPESA_C2B_SHORTCODE || null, payments: rows.map(r => ({ code: r._id, amount: r.amount, firstName: r.firstName, receivedAt: r.receivedAt, claimed: !!r.claimed, claimedFor: r.claimedFor || null })) });
    } catch (e) { console.error('Till payments list failed:', e); res.status(500).json({ error: 'Failed to load till payments' }); }
  });

  // Tells Safaricom where to report till payments. Live: once per till.
  app.post('/api/admin/till-payments/register', authenticate, authorize('owner'), async (req, res) => {
    try {
      const r = await registerC2bUrls();
      auditLog(req, 'c2b_registered', `Till payment reports registered for shortcode ${r.shortCode}: ${String(r.message).slice(0, 120)}`);
      res.json({ success: true, ...r });
    } catch (e) { console.error('C2B register failed:', e.message); res.status(400).json({ success: false, error: e.message }); }
  });

  // Local test server only: Safaricom can't reach this PC, so HQ can fake a
  // till payment to try the sale and order flows end to end.
  if (process.env.DEV_SERVER === '1') {
    app.post('/api/dev/till-payment', authenticate, requirePermission('sales'), async (req, res) => {
      const amount = Math.ceil(parseFloat(req.body && req.body.amount));
      if (!(amount >= 1 && amount <= 1000000)) return res.status(400).json({ success: false, error: 'Enter an amount' });
      const code = ('TS' + Date.now().toString(36) + Math.random().toString(36).slice(2)).toUpperCase().slice(0, 10);
      await recordTillPayment({ TransID: code, TransAmount: amount, FirstName: 'TEST', BusinessShortCode: 'LOCAL' });
      res.json({ success: true, code, amount });
    });
  }

  // A customer (or staff) who paid the till by hand puts the M-Pesa code on an
  // order. The code must be one Safaricom reported and not yet used.
  app.post('/api/mpesa/claim-code', mpesaStatusLimiter, async (req, res) => {
    const { orderId, code } = req.body || {};
    try {
      const staff = await staffFromRequest(req);
      const customerPhone = staff ? null : await customerFromRequest(req);
      if (!staff && !customerPhone) return res.status(401).json({ success: false, ...CUSTOMER_AUTH_ERROR });
      if (!orderId || !ObjectId.isValid(orderId)) return res.status(400).json({ success: false, error: 'Invalid order' });
      const order = await col.orders.findOne({ _id: new ObjectId(orderId) });
      if (!order || (!staff && order.customerId !== customerPhone)) return res.status(404).json({ success: false, error: 'Order not found' });
      if (order.status === 'cancelled') return res.status(400).json({ success: false, error: 'This order was cancelled.' });
      if (order.paymentStatus === 'paid') return res.status(400).json({ success: false, error: 'This order is already paid.' });
      if (!staff) {
        const found = await col.db.collection('mpesa_c2b').findOne({ _id: cleanMpesaCode(code), claimed: false });
        const problem = found && await tillClaimProblem(found, order);
        if (problem) {
          console.warn('⚠️ Till payment claim refused:', problem, found._id, 'order', orderId);
          return res.status(409).json({ success: false, error: "We can't match that payment to this order. Please show your M-Pesa message at the shop and they'll sort it out." });
        }
      }
      const by = staff ? `staff:${staff.username}` : `customer:${customerPhone}`;
      const payment = await claimTillPayment(code, { claimedFor: `order:${orderId}`, claimedBy: by });
      if (!payment) return res.status(404).json({ success: false, error: "We haven't received that M-Pesa code on our till, or it was already used. Check the code, or wait a minute and try again." });
      let updated;
      try { updated = await creditOrderPayment(orderId, payment.amount); }
      catch (e) { await releaseTillPayment(payment._id); throw e; }
      sendPushToPhone(order.customerId, '✅ Payment received', `KES ${payment.amount} (${payment._id}) is on your order.`);
      res.json({ success: true, amount: payment.amount, paymentStatus: updated && updated.paymentStatus });
    } catch (e) { console.error('Claim M-Pesa code failed:', e); res.status(500).json({ success: false, error: 'Could not check that code' }); }
  });

  app.post('/api/mpesa/query', authenticate, async (req, res) => {
    const { checkoutRequestId } = req.body;
    if (!checkoutRequestId) return res.status(400).json({ error: 'checkoutRequestId required' });
    try {
      res.json(await verifyMpesaRequest(String(checkoutRequestId)));
    } catch (err) { console.error('M-Pesa query failed:', err.message); res.status(500).json({ error: 'Failed to query status' }); }
  });

  // ===== M-PESA RECONCILIATION (owner / records) =====
  // Every M-Pesa request lined up against what it paid for, so the owner can
  // see confirmed payments, failures, requests stuck "pending", and any amount
  // mismatch — and re-verify a stuck one against Safaricom (idempotent; never
  // fabricates a payment). STK-query is the source of truth (see verifyMpesaRequest).
  const STUCK_AFTER_MS = 5 * 60 * 1000;
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  app.get('/api/admin/mpesa/reconcile', authenticate, requirePermission('records'), async (req, res) => {
    try {
      const sinceDays = Math.max(1, Math.min(90, parseInt(req.query.days, 10) || 14));
      const since = new Date(Date.now() - sinceDays * 86400000);
      const reqs = await col.db.collection('mpesa_requests').find({ createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(500).toArray();

      // Pull the orders these requests point at, to check paid >= due.
      const orderIds = [...new Set(reqs.map(r => r.orderId).filter(id => id && ObjectId.isValid(id)))].map(id => new ObjectId(id));
      const orders = orderIds.length ? await col.orders.find({ _id: { $in: orderIds } }).toArray() : [];
      const orderById = new Map(orders.map(o => [String(o._id), o]));
      const now = Date.now();

      const rows = reqs.map(r => {
        const order = r.orderId ? orderById.get(String(r.orderId)) : null;
        const stuck = r.status === 'pending' && (now - new Date(r.createdAt).getTime() > STUCK_AFTER_MS);
        let issue = null;
        if (r.amountMismatch) issue = 'amount-mismatch';
        else if (stuck) issue = 'stuck';
        else if (r.status === 'confirmed' && r.purpose === 'order' && order && (order.amountPaid || 0) + 0.001 < round2(r.amount)) issue = 'underpaid-order';
        else if (r.status === 'confirmed' && r.purpose === 'order' && !order) issue = 'order-missing';
        return {
          checkoutRequestId: r.checkoutRequestId, createdAt: r.createdAt, completedAt: r.completedAt || null,
          amount: round2(r.amount), status: r.status, purpose: r.purpose || 'order', phone: r.phone || null,
          orderId: r.orderId || null, saleId: r.saleId || null, walletPhone: r.walletPhone || null, debtPhone: r.debtPhone || null,
          resultDesc: r.resultDesc || '', mock: !!r.mock, verified: !!r.verified, amountMismatch: !!r.amountMismatch,
          stuck, issue, orderTotal: order ? round2(order.totalPrice) : null, orderPaid: order ? round2(order.amountPaid || 0) : null,
          orderStatus: order ? order.status : null
        };
      });

      const summary = {
        days: sinceDays, total: rows.length,
        confirmed: rows.filter(r => r.status === 'confirmed').length,
        failed: rows.filter(r => r.status === 'failed').length,
        pending: rows.filter(r => r.status === 'pending').length,
        stuck: rows.filter(r => r.stuck).length,
        issues: rows.filter(r => r.issue).length,
        confirmedValue: sumMoney(rows.filter(r => r.status === 'confirmed'), r => r.amount)
      };
      res.json({ summary, rows });
    } catch (e) { console.error('reconcile failed:', e); res.status(500).json({ error: 'Failed to build reconciliation' }); }
  });

  // Re-ask Safaricom about one request and apply whatever it says. Idempotent:
  // a confirmed/failed request just reports its stored result; a pending one is
  // queried and, if final, applied (order paid / wallet / debt / sale) exactly once.
  app.post('/api/admin/mpesa/reconcile/:id/verify', authenticate, requirePermission('records'), async (req, res) => {
    const id = String(req.params.id || '');
    try {
      const exists = await col.db.collection('mpesa_requests').findOne({ checkoutRequestId: id });
      if (!exists) return res.status(404).json({ error: 'Payment request not found' });
      const r = await verifyMpesaRequest(id);
      auditLog(req, 'mpesa_reverify', `Re-verified ${id} → ${r.status}`);
      res.json({ success: true, status: r.status, resultDesc: r.resultDesc || '' });
    } catch (e) { console.error('reconcile verify failed:', e.message); res.status(500).json({ error: 'Could not re-verify this payment' }); }
  });

};
