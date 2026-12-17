// M-Pesa STK push, Safaricom verification and payment settlement.
const { ObjectId } = require('mongodb');
const { productCache } = require('./cache');
const { col } = require('./db');
const { earnPoints } = require('./loyalty');
const { notifyPaymentConfirmed, scheduleAlertSweep, sendPushToStaff } = require('./notifications');
const crypto = require('crypto');
const { paymentStatusFor, saleTotals } = require('./orders');
const { invoiceSale } = require('./etims');
const { sendPushToPhone } = require('./notifications');
const { moveWallet, recordWalletTx } = require('./wallet');
const { round2 } = require('./money');
const { withTxn, sessionOpts } = require('./txn');

// ===== M-PESA STK PUSH =====
const MPESA_ENV = process.env.MPESA_ENV || 'sandbox';
const MPESA_BASE = MPESA_ENV === 'sandbox' ? 'https://sandbox.safaricom.co.ke' : 'https://api.safaricom.co.ke';
const MPESA_CONSUMER_KEY = process.env.MPESA_CONSUMER_KEY || '';
const MPESA_CONSUMER_SECRET = process.env.MPESA_CONSUMER_SECRET || '';
const MPESA_SHORTCODE = process.env.MPESA_SHORTCODE || '';
const MPESA_PASSKEY = process.env.MPESA_PASSKEY || '';
// A Buy Goods till: money lands in MPESA_TILL_NUMBER, while MPESA_SHORTCODE is
// the till's store (head office) number that Daraja issued the passkey for.
// Unset = PayBill, where the shortcode receives the money itself.
const MPESA_TILL_NUMBER = (process.env.MPESA_TILL_NUMBER || '').trim();
const getMpesaCallbackUrl = () => process.env.CALLBACK_URL || 'https://your-deployed-url.com/api/mpesa/callback'; // ⚠️ SET CALLBACK_URL env var!
// Shared secret on Safaricom's callback URL, so random POSTs to the callback
// are dropped before they touch the database. MPESA_CALLBACK_SECRET wins; a
// ?secret= already in CALLBACK_URL is honoured; otherwise one is derived from
// JWT_SECRET, so it works with no extra setting.
const mpesaCallbackSecret = () => {
  if (process.env.MPESA_CALLBACK_SECRET) return process.env.MPESA_CALLBACK_SECRET;
  try { const s = new URL(getMpesaCallbackUrl()).searchParams.get('secret'); if (s) return s; } catch (e) { /* bad URL — warned at boot */ }
  return crypto.createHmac('sha256', process.env.JWT_SECRET || '').update('blitzmall-mpesa-callback').digest('hex').slice(0, 32);
};
// The URL handed to Safaricom with each STK push, secret included.
const stkCallbackUrl = () => {
  try {
    const u = new URL(getMpesaCallbackUrl());
    u.searchParams.set('secret', mpesaCallbackSecret());
    return u.toString();
  } catch (e) { return getMpesaCallbackUrl(); }
};
// The mock auto-confirms every payment with no money moving — in production
// that would let anyone top up a wallet or "pay" for an order for free, so it
// is refused there no matter what MPESA_MOCK_ENABLED says.
const mpesaMock = () => process.env.MPESA_MOCK_ENABLED === 'true' && process.env.NODE_ENV !== 'production';
// Safaricom's practice system confirms payments with no money moving, so on the
// live server it is refused like the mock.
const sandboxOnLive = () => process.env.NODE_ENV === 'production' && MPESA_ENV === 'sandbox';
const SIMULATED_RESULT_TEXT = '🧪 Simulated payment (test server) — no prompt was sent and no money moved.';

async function safaricomRequest(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      signal: controller.signal,
    });

    const text = await response.text();

    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Safaricom returned non-JSON response (${response.status}): ${text.slice(0, 300)}`);
    }

    if (!response.ok) {
      throw new Error(
        data.errorMessage ||
        data.error_description ||
        data.message ||
        `Safaricom HTTP ${response.status}`
      );
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}

// Token cache (valid for ~55 minutes out of 60)
let _mpesaTokenCache = { token: null, expiresAt: 0 };

async function getMpesaToken() {
  if (_mpesaTokenCache.token && Date.now() < _mpesaTokenCache.expiresAt) {
    return _mpesaTokenCache.token;
  }
  const auth = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
  try {
    const data = await safaricomRequest(`${MPESA_BASE}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { 'Authorization': `Basic ${auth}` }
    });
    if (!data.access_token) {
      throw new Error(data.errorMessage || 'No access_token in response');
    }
    _mpesaTokenCache = { token: data.access_token, expiresAt: Date.now() + 55 * 60 * 1000 };
    return data.access_token;
  } catch (e) {
    throw new Error(`M-Pesa token request failed: ${e.message}`);
  }
}

// Daraja expects East Africa Time — the process clock is pinned to
// Africa/Nairobi at the top of this file.
function mpesaTimestamp() {
  const d = new Date();
  return d.getFullYear().toString() + String(d.getMonth()+1).padStart(2,'0') + String(d.getDate()).padStart(2,'0') + String(d.getHours()).padStart(2,'0') + String(d.getMinutes()).padStart(2,'0') + String(d.getSeconds()).padStart(2,'0');
}

function formatPhone(phone) {
  let p = (phone || '').replace(/[^0-9]/g, '');
  if (p.startsWith('0')) p = '254' + p.slice(1);
  if (!p.startsWith('254')) p = '254' + p;
  return p;
}

const mpesaCredentialsReady = () =>
  MPESA_CONSUMER_KEY && !MPESA_CONSUMER_KEY.startsWith('your_') &&
  MPESA_CONSUMER_SECRET && !MPESA_CONSUMER_SECRET.startsWith('your_') &&
  MPESA_SHORTCODE && !MPESA_SHORTCODE.startsWith('your_') &&
  MPESA_PASSKEY && !MPESA_PASSKEY.startsWith('your_');

// ---------------------------------------------------------------------------
// Idempotently record a POS sale from a stored M-Pesa draft once payment is
// confirmed. Safe to call from every confirm point (callback, status query,
// mock) — the atomic `saleCreated` flag guarantees the sale is written AT MOST
// ONCE, even if the cashier's browser disconnects between PIN entry and the
// sale being saved. This is what stops "money taken, no sale recorded". The
// draft was cleaned and priced on the server when the prompt was sent, by an
// authenticated staff member — never accepted raw from an anonymous client.
// ---------------------------------------------------------------------------
async function finalizePosSale(checkoutRequestId) {
  if (!col.db) return;
  let claimed;
  try {
    // Atomic claim: only the FIRST caller flips saleCreated false->true and
    // gets the document back. Any later/racing caller matches nothing -> null.
    claimed = await col.db.collection('mpesa_requests').findOneAndUpdate(
      { checkoutRequestId, status: 'confirmed', 'saleDraft.items.0': { $exists: true }, saleCreated: { $ne: true } },
      { $set: { saleCreated: true } }
    );
  } catch (e) { console.error('finalizePosSale claim error:', e.message); return; }

  // mongodb driver v6+ returns the matched doc directly; older returns {value}.
  const reqDoc = claimed && claimed.value !== undefined ? claimed.value : claimed;
  if (!reqDoc || !reqDoc.saleDraft || !Array.isArray(reqDoc.saleDraft.items) || !reqDoc.saleDraft.items.length) return;

  const draft = reqDoc.saleDraft;
  try {
    const items = draft.items;
    const { total, profit } = saleTotals(items);
    const sale = {
      items, total, profit,
      paymentMethod: 'mpesa', amountGiven: 0, cashPart: 0, mpesaPart: total, change: 0,
      staff: draft.staff || 'Owner',
      cashierUserId: draft.cashierUserId || null,
      customerPhone: draft.customerPhone || '',
      channel: 'pos',
      branchId: draft.branchId || null,
      createdAt: new Date(),
      mpesaCheckoutId: checkoutRequestId,
    };
    const result = await col.sales.insertOne(sale);
    for (const it of items) {
      if (it.productId && ObjectId.isValid(it.productId)) {
        await col.products.updateOne({ _id: new ObjectId(it.productId) }, { $inc: { stock: -Math.abs(it.qty) } });
      }
    }
    productCache.del('all_products');
    scheduleAlertSweep(); // stock just changed — check for out-of-stock / low / expiry alerts
    await col.db.collection('mpesa_requests').updateOne({ checkoutRequestId }, { $set: { saleId: result.insertedId } });
    invoiceSale({ ...sale, _id: result.insertedId });
    if (sale.customerPhone) {
      earnPoints(sale.customerPhone, total)
        .then(pts => pts > 0 && col.sales.updateOne({ _id: result.insertedId }, { $set: { pointsAwarded: pts } }))
        .catch(() => {});
    }
    console.log('🧾 POS SALE auto-recorded from M-Pesa:', checkoutRequestId, '| KES', total, '| by', sale.staff);
  } catch (e) {
    console.error('finalizePosSale create error:', e.message);
    // Creation failed after claiming — release the flag so another confirm
    // point (or the next status poll) can retry instead of losing the sale.
    try { await col.db.collection('mpesa_requests').updateOne({ checkoutRequestId }, { $set: { saleCreated: false } }); } catch (_) {}
  }
}

// Moves a payment request from pending to its FINAL state exactly once and
// applies the side effects: the order's paid amount, the till sale, and the
// notifications. Only ever called with a result that came from Safaricom's
// own STK query (or the development mock) — never straight from a callback.
async function applyMpesaResult(checkoutRequestId, { status, resultCode, resultDesc }) {
  const coll = col.db.collection('mpesa_requests');
  // The pending → final flip and the money it moves (order paid amount, wallet
  // top-up, debt repayment) are ONE transaction on Atlas: a crash in between
  // can't mark a payment confirmed without crediting it, or credit it twice.
  // Messages to the customer and staff go out only after it is saved.
  const after = [];
  const outcome = await withTxn(async (session) => {
    after.length = 0; // a retried transaction starts clean
    const so = sessionOpts(session);
    const flip = await coll.updateOne(
      { checkoutRequestId, status: 'pending' },
      { $set: { status, resultCode, resultDesc, completedAt: new Date(), verified: true } },
      so
    );
    const reqDoc = await coll.findOne({ checkoutRequestId }, so);
    if (!reqDoc) return { reqDoc: null, flipped: false };
    const confirmedNow = flip.matchedCount && status === 'confirmed';
    if (confirmedNow && reqDoc.orderId && ObjectId.isValid(reqDoc.orderId)) {
      const o = await creditOrderPayment(reqDoc.orderId, reqDoc.amount || 0, { session, notify: false });
      if (o && o.status === 'cancelled') after.push(() => sendPushToStaff('↩️ Refund due', `A cancelled order was paid KES ${reqDoc.amount || 0} by M-Pesa — refund the customer.`, { tab: 'orders' }, { perm: 'orders' }));
    }
    if (confirmedNow && reqDoc.purpose === 'wallet_topup' && reqDoc.walletPhone) {
      const amount = await creditWalletTopUp(reqDoc, { session, notify: false });
      after.push(() => sendPushToPhone(reqDoc.walletPhone, '💰 Wallet topped up', 'KES ' + amount + ' from M-Pesa is now in your BlitzMall wallet.'));
    }
    if (confirmedNow && reqDoc.purpose === 'debt' && reqDoc.debtPhone) {
      const { applyDebtPayment } = require('./credit');
      const r = await applyDebtPayment(reqDoc.debtPhone, reqDoc.amount || 0, { by: 'customer (M-Pesa)', method: 'mpesa', refId: reqDoc.checkoutRequestId, session });
      after.push(() => {
        sendPushToPhone(reqDoc.debtPhone, '✅ Payment received', `KES ${r.applied} paid off your shop balance.${r.outstanding > 0 ? ' Remaining: KES ' + r.outstanding + '.' : " You're all cleared!"}`);
        sendPushToStaff('💵 Debt paid', `A customer paid KES ${r.applied} off their balance by M-Pesa.`, { tab: 'credit' });
      });
    }
    return { reqDoc, flipped: !!flip.matchedCount };
  });
  const { reqDoc } = outcome;
  if (!reqDoc) return null;
  const flip = { matchedCount: outcome.flipped ? 1 : 0 };
  for (const fn of after) { try { fn(); } catch (e) { console.error('Payment message failed:', e.message); } }
  if (reqDoc.status === 'confirmed') {
    await finalizePosSale(checkoutRequestId);
    await notifyPaymentConfirmed(reqDoc);
  }
  if (flip.matchedCount && status === 'failed') await notifyPaymentFailed(reqDoc);
  return reqDoc;
}

// Adds a confirmed M-Pesa payment to an order and works out its payment status.
async function creditOrderPayment(orderId, amount, { session = null, notify = true } = {}) {
  const oid = new ObjectId(orderId);
  const so = sessionOpts(session);
  await col.orders.updateOne({ _id: oid }, { $inc: { amountPaid: round2(amount) }, $set: { paymentMethod: 'mpesa', lastPaymentAt: new Date() } }, so);
  const order = await col.orders.findOne({ _id: oid }, so);
  if (!order) return null;
  const paymentStatus = paymentStatusFor(order.amountPaid || 0, order.totalPrice || 0);
  const set = { paymentStatus };
  // Paid after the customer had already cancelled → the money is owed back.
  if (order.status === 'cancelled') { set.refundDue = order.amountPaid || 0; set.refundStatus = 'due'; }
  await col.orders.updateOne({ _id: oid }, { $set: set }, so);
  if (notify && order.status === 'cancelled') sendPushToStaff('↩️ Refund due', `A cancelled order was paid KES ${amount} by M-Pesa — refund the customer.`, { tab: 'orders' }, { perm: 'orders' });
  return { ...order, ...set };
}

// The customer's prompt was cancelled, timed out or declined: tell them, so
// an order doesn't just sit unpaid. Till sales need nothing — the cashier is
// watching the prompt. Runs once (only on the pending → failed flip).
async function notifyPaymentFailed(reqDoc) {
  try {
    const purpose = reqDoc.purpose || (reqDoc.orderId ? 'order' : reqDoc.saleDraft ? 'till' : '');
    // "❌ Payment Cancelled by Customer" → "Payment Cancelled by Customer"
    const why = String(reqDoc.resultDesc || '').replace(/^[^\p{L}\p{N}]+/u, '').trim() || 'The M-Pesa payment did not go through';
    if (purpose === 'order' && reqDoc.orderId && ObjectId.isValid(reqDoc.orderId)) {
      const order = await col.orders.findOne({ _id: new ObjectId(reqDoc.orderId) });
      if (!order || !order.customerId || order.status === 'cancelled' || order.paymentStatus === 'paid') return;
      sendPushToPhone(order.customerId, '⚠️ Payment not completed', `${why}. Your order is saved — open it to pay again.`, { screen: 'orders' });
    } else if (purpose === 'wallet_topup' && reqDoc.walletPhone) {
      sendPushToPhone(reqDoc.walletPhone, '⚠️ Top-up not completed', `${why}. Nothing was added to your wallet — you can try again.`);
    }
  } catch (e) { console.error('notifyPaymentFailed failed:', e.message); }
}

// Wallet top-up: the confirmed amount goes into the customer's BlitzMall wallet.
async function creditWalletTopUp(reqDoc, { session = null, notify = true } = {}) {
  const amount = round2(reqDoc.amount || 0);
  const phone = reqDoc.walletPhone;
  const so = sessionOpts(session);
  // Through the wallet ledger, so reconciliation can explain every shilling.
  const ledger = { type: 'topup', refId: reqDoc.checkoutRequestId, note: 'M-Pesa wallet top-up' };
  const balanceAfter = await moveWallet(phone, amount, ledger, session);
  if (balanceAfter === null) {
    // First wallet cash for this number: open a loyalty card holding it.
    await col.loyalty.insertOne({ phone, customerName: '', totalSpent: 0, points: 0, tier: 'Bronze', walletBalance: amount, createdAt: new Date(), updatedAt: new Date() }, so);
    await recordWalletTx({ phone, amount, balanceAfter: amount, ...ledger }, session);
  }
  await col.redemptions.insertOne({ customerId: phone, rewardName: 'M-Pesa wallet top-up KES ' + amount, pointsSpent: 0, rewardValue: amount, type: 'wallet_topup', mpesaCheckoutId: reqDoc.checkoutRequestId, redeemedAt: new Date() }, so);
  if (notify) sendPushToPhone(phone, '💰 Wallet topped up', 'KES ' + amount + ' from M-Pesa is now in your BlitzMall wallet.');
  return amount;
}

// Send an STK prompt for a request whose amount and purpose the SERVER has
// already decided (order balance, till basket, wallet top-up) and record it.
// Returns { ok, checkoutRequestId, amount, message } or { ok: false, status, error }.
// The "Account no." a PayBill prompt shows (a Buy Goods till prompt shows only
// the till's registered business name). Daraja's docs say 12 characters, but the sandbox takes 14 ("Brilliant Shop"); capped at 20.
async function requestStkPush(baseDoc, { reference = 'Brilliant Shop' } = {}) {
  const formattedPhone = formatPhone(baseDoc.phone);
  if (!/^254(7|1)\d{8}$/.test(formattedPhone)) return { ok: false, status: 400, error: 'Invalid M-Pesa phone number: ' + formattedPhone };
  const numericAmount = Math.ceil(Number(baseDoc.amount));
  if (!Number.isFinite(numericAmount) || numericAmount < 1) return { ok: false, status: 400, error: 'Invalid M-Pesa amount: ' + baseDoc.amount };
  const doc = { ...baseDoc, phone: formattedPhone, amount: numericAmount, saleCreated: false, status: 'pending', createdAt: new Date() };

  if (mpesaMock()) {
    const mockCheckoutId = 'MOCK-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    await col.db.collection('mpesa_requests').insertOne({ ...doc, checkoutRequestId: mockCheckoutId, merchantRequestId: 'MOCK-REQ-' + crypto.randomBytes(5).toString('hex').toUpperCase(), mock: true });
    // Simulated confirmation after 3 seconds (development only — warned at boot).
    // No prompt reaches the phone; `simulated` lets the apps say so instead of
    // asking the customer for a PIN they never get asked for.
    console.log(`🧪 Simulated M-Pesa: KES ${numericAmount} from ${formattedPhone} will be marked paid in 3 s — no prompt is sent, no money moves.`);
    setTimeout(() => {
      applyMpesaResult(mockCheckoutId, { status: 'confirmed', resultCode: 0, resultDesc: SIMULATED_RESULT_TEXT })
        .catch(e => console.error('Error in mock M-Pesa confirmation:', e));
    }, 3000);
    return { ok: true, simulated: true, checkoutRequestId: mockCheckoutId, amount: numericAmount, message: 'TEST SERVER: M-Pesa is simulated — no prompt is sent to the phone. Marking paid in 3 seconds...' };
  }
  if (!mpesaCredentialsReady()) return { ok: false, status: 400, error: 'M-Pesa API credentials are not configured.' };
  if (sandboxOnLive()) return { ok: false, status: 503, error: 'M-Pesa is still in practice mode on this server, so no payment was asked for. Please pay at the shop.' };
  const callbackUrl = stkCallbackUrl();
  if (process.env.NODE_ENV === 'production' && (!callbackUrl.startsWith('https://') || callbackUrl.includes('localhost') || callbackUrl.includes('127.0.0.1'))) {
    return { ok: false, status: 400, error: 'Invalid production M-Pesa callback URL: ' + getMpesaCallbackUrl() };
  }
  let token;
  try { token = await getMpesaToken(); }
  catch (err) { console.error('M-Pesa authentication failed:', err.message); return { ok: false, status: 500, error: 'M-Pesa authentication failed: ' + err.message }; }
  try {
    const timestamp = mpesaTimestamp();
    const password = Buffer.from(MPESA_SHORTCODE + MPESA_PASSKEY + timestamp).toString('base64');
    const body = {
      BusinessShortCode: MPESA_SHORTCODE, Password: password, Timestamp: timestamp,
      TransactionType: MPESA_TILL_NUMBER ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline', Amount: numericAmount,
      PartyA: formattedPhone, PartyB: MPESA_TILL_NUMBER || MPESA_SHORTCODE, PhoneNumber: formattedPhone,
      CallBackURL: callbackUrl, AccountReference: String(reference).slice(0, 20), TransactionDesc: 'Payment for goods',
    };
    const mpesaData = await safaricomRequest(MPESA_BASE + '/mpesa/stkpush/v1/processrequest', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (mpesaData.ResponseCode === '0') {
      await col.db.collection('mpesa_requests').insertOne({ ...doc, checkoutRequestId: mpesaData.CheckoutRequestID, merchantRequestId: mpesaData.MerchantRequestID });
      return { ok: true, checkoutRequestId: mpesaData.CheckoutRequestID, amount: numericAmount, message: 'M-Pesa prompt sent! Ask customer to enter PIN.' };
    }
    return { ok: false, status: 400, error: mpesaData.errorMessage || mpesaData.ResultDesc || 'M-Pesa request rejected by Safaricom.' };
  } catch (err) {
    console.error('M-Pesa STK Push request failed:', err.message);
    return { ok: false, status: 500, error: 'M-Pesa STK Push request failed: ' + err.message };
  }
}

// ===== TILL PAYMENTS MADE BY HAND (C2B) =====
// Once the till's URLs are registered, Safaricom reports every payment into it,
// including ones a customer keys in themselves (Lipa na M-PESA → Buy Goods).
// Each lands in mpesa_c2b under its M-Pesa code, and a till sale or an order
// can claim it exactly once.
const MPESA_C2B_SHORTCODE = (process.env.MPESA_C2B_SHORTCODE || '').trim() || MPESA_SHORTCODE;
// The Daraja app is mapped to "C2B v2" (customer numbers arrive masked —
// payments are matched by M-Pesa code, so that's fine). MPESA_C2B_VERSION=v1
// only for an app still mapped to the old product.
const MPESA_C2B_VERSION = /^v1$/i.test((process.env.MPESA_C2B_VERSION || '').trim()) ? 'v1' : 'v2';
// Unlike the STK callback, Safaricom's C2B report is the only proof there is,
// so the URL carries a secret and anything without it is dropped.
const c2bSecret = () => crypto.createHmac('sha256', mpesaCallbackSecret()).update('blitzmall-c2b').digest('hex').slice(0, 32);
// Safaricom refuses C2B URLs containing words such as "mpesa" or "safaricom".
function c2bUrls() {
  const base = `${new URL(getMpesaCallbackUrl()).origin}/api/payments/c2b/${c2bSecret()}`;
  return { ConfirmationURL: base + '/confirm', ValidationURL: base + '/validate' };
}

async function registerC2bUrls() {
  if (!mpesaCredentialsReady()) throw new Error('M-Pesa API credentials are not configured.');
  const urls = c2bUrls();
  if (!urls.ConfirmationURL.startsWith('https://') || /localhost|127\.0\.0\.1|example\.com/.test(urls.ConfirmationURL)) {
    throw new Error('CALLBACK_URL must be the live https address of this server.');
  }
  const token = await getMpesaToken();
  const data = await safaricomRequest(`${MPESA_BASE}/mpesa/c2b/${MPESA_C2B_VERSION}/registerurl`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    // Completed: if this server is down, Safaricom still accepts the payment.
    body: JSON.stringify({ ShortCode: MPESA_C2B_SHORTCODE, ResponseType: 'Completed', ...urls }),
  });
  return { shortCode: MPESA_C2B_SHORTCODE, version: MPESA_C2B_VERSION, message: data.ResponseDescription || data.ResponseCode || 'Registered' };
}

const cleanMpesaCode = (code) => String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

// Stores one C2B confirmation. Returns the new record, or null when it is
// malformed or Safaricom is repeating one already stored.
async function recordTillPayment(body) {
  const code = cleanMpesaCode(body && body.TransID);
  const amount = Math.round(parseFloat(body && body.TransAmount) * 100) / 100;
  if (!/^[A-Z0-9]{8,12}$/.test(code) || !(amount > 0)) return null;
  const doc = {
    _id: code, amount,
    shortCode: String(body.BusinessShortCode || '').slice(0, 12),
    billRef: String(body.BillRefNumber || '').slice(0, 40),
    firstName: String(body.FirstName || '').slice(0, 40),
    msisdn: String(body.MSISDN || '').slice(0, 80),
    transTime: String(body.TransTime || '').slice(0, 14),
    receivedAt: new Date(), claimed: false,
  };
  try { await col.db.collection('mpesa_c2b').insertOne(doc); }
  catch (e) { if (e && e.code === 11000) return null; throw e; }
  // The code is worth the payment until it is used, so it goes only to staff who
  // can ring up sales, never to the open PC feed.
  sendPushToStaff('💰 Till payment', `KES ${amount} from ${doc.firstName || 'a customer'} · ${code}`, {}, { perm: 'sales', feedBody: `KES ${amount} received on the till.` });
  return doc;
}

// Atomically takes an unclaimed till payment. Returns it, or null when the
// code is unknown or already used.
async function claimTillPayment(code, claim, session = null) {
  const r = await col.db.collection('mpesa_c2b').findOneAndUpdate(
    { _id: cleanMpesaCode(code), claimed: false },
    { $set: { claimed: true, claimedAt: new Date(), ...claim } },
    session ? { session } : {}
  );
  return r && r.value !== undefined ? r.value : r;
}

// A customer may put a till payment on their own order only when it can be for
// that order. Returns why not, or null when it is fine. Staff aren't limited.
const CLAIM_BEFORE_ORDER_MS = 60 * 60 * 1000; // paid, then re-placed the order
const SALE_NEAR_PAYMENT_MS = 30 * 60 * 1000;
async function tillClaimProblem(payment, order) {
  const paidAt = new Date(payment.receivedAt).getTime();
  if (paidAt < new Date(order.createdAt).getTime() - CLAIM_BEFORE_ORDER_MS) return 'old';
  // Taken at the counter as M-Pesa without entering the code: that sale or
  // lay-by instalment most likely used this payment already.
  const from = new Date(paidAt - SALE_NEAR_PAYMENT_MS), to = new Date(paidAt + SALE_NEAR_PAYMENT_MS);
  const same = (n) => Math.abs((Number(n) || 0) - payment.amount) < 0.01;
  const sales = await col.sales.find({ createdAt: { $gte: from, $lte: to } }).toArray();
  // originalTotal: a return lowers the sale's total, but the payment was still used
  if (sales.some(s => ['mpesa', 'split'].includes(s.paymentMethod) && !s.mpesaReceipt && !s.mpesaCheckoutId
    && same(s.mpesaPart || (s.paymentMethod === 'mpesa' ? s.originalTotal || s.total : 0)))) return 'till-sale';
  const plans = await col.layaways.find({ updatedAt: { $gte: from } }).toArray();
  if (plans.some(p => (p.payments || []).some(x => x.method === 'mpesa' && x.ref === 'manual' && same(x.amount)
    && new Date(x.at) >= from && new Date(x.at) <= to))) return 'lay-by';
  return null;
}

async function releaseTillPayment(code, session = null) {
  await col.db.collection('mpesa_c2b').updateOne({ _id: cleanMpesaCode(code) }, { $set: { claimed: false }, $unset: { claimedAt: '', claimedFor: '', claimedBy: '' } }, session ? { session } : {});
}

const MPESA_RESULT_TEXT = {
  '0': '✅ Transaction Complete — Payment Received!',
  '1032': '❌ Payment Cancelled by Customer',
  '1': '❌ Insufficient M-Pesa Balance',
  '2001': '❌ Wrong PIN Entered',
  '1037': '⏱️ Payment Timed Out — Customer took too long'
};

// Asks Safaricom for the truth about a payment request. Returns the final
// status ('confirmed' | 'failed') once Safaricom has one, or 'pending'.
async function verifyMpesaRequest(checkoutRequestId) {
  const reqDoc = await col.db.collection('mpesa_requests').findOne({ checkoutRequestId });
  if (!reqDoc) return { status: 'missing' };
  if (reqDoc.status !== 'pending') return { status: reqDoc.status, resultDesc: reqDoc.resultDesc || '' };
  if (reqDoc.mock || mpesaMock() || !mpesaCredentialsReady()) return { status: 'pending', resultDesc: '' };
  const token = await getMpesaToken();
  const timestamp = mpesaTimestamp();
  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`).toString('base64');
  const data = await safaricomRequest(`${MPESA_BASE}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ BusinessShortCode: MPESA_SHORTCODE, Password: password, Timestamp: timestamp, CheckoutRequestID: checkoutRequestId }),
  });
  if (data.ResultCode === undefined) return { status: 'pending', resultDesc: '' };
  const desc = String(data.ResultDesc || '');
  // "Still processing" means Safaricom hasn't finalised — keep waiting.
  if (/still/i.test(desc) && /process/i.test(desc)) return { status: 'pending', resultDesc: '' };
  const rc = String(data.ResultCode);
  const status = rc === '0' ? 'confirmed' : 'failed';
  const resultDesc = MPESA_RESULT_TEXT[rc] || `❌ Payment Declined (Code: ${rc})`;
  await applyMpesaResult(checkoutRequestId, { status, resultCode: data.ResultCode, resultDesc });
  console.log(status === 'confirmed' ? '✅ Payment confirmed via Safaricom query' : `❌ Payment failed: ${resultDesc}`);
  return { status, resultDesc };
}

// Re-check a few times after a callback: Safaricom's query endpoint can lag
// the callback by a few seconds ("still processing").
function verifySoon(checkoutRequestId, delays = [3000, 10000, 30000, 90000]) {
  const [first, ...rest] = delays;
  if (first === undefined) return;
  setTimeout(async () => {
    try {
      const r = await verifyMpesaRequest(checkoutRequestId);
      if (r.status === 'pending') verifySoon(checkoutRequestId, rest);
    } catch (e) {
      console.error('M-Pesa verify retry failed:', e.message);
      verifySoon(checkoutRequestId, rest);
    }
  }, first).unref?.();
}

module.exports = { requestStkPush, creditWalletTopUp, creditOrderPayment, MPESA_C2B_SHORTCODE, MPESA_C2B_VERSION, c2bSecret, c2bUrls, registerC2bUrls, cleanMpesaCode, recordTillPayment, claimTillPayment, tillClaimProblem, releaseTillPayment, MPESA_ENV, MPESA_BASE, MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_TILL_NUMBER, getMpesaCallbackUrl, mpesaCallbackSecret, stkCallbackUrl, mpesaMock, SIMULATED_RESULT_TEXT, safaricomRequest, _mpesaTokenCache, getMpesaToken, mpesaTimestamp, formatPhone, mpesaCredentialsReady, finalizePosSale, applyMpesaResult, notifyPaymentFailed, MPESA_RESULT_TEXT, verifyMpesaRequest, verifySoon };
