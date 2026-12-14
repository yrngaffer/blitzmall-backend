// Customer credit ("chei" / the shop book): amounts a customer owes, recorded
// at the till (routes/pos.js POST /api/admin/credit). This module makes the
// book two-sided — customers can pay it down (wallet or M-Pesa) and partial
// payments are tracked per row with an `amountPaid` field, so a KES 500 debt
// can be cleared KES 200 at a time.
//
// A credit row: { customerName, phone, amount, amountPaid, note, paid,
//                 branchId, createdAt, paidAt, ... }
// "Settled" = paid === true OR amountPaid >= amount.
const { col } = require('./db');
const { round2, clampNonNeg } = require('./money');
const { sessionOpts } = require('./txn');
const { sendPushToPhone } = require('./notifications');

// What is still owed on one row (never negative).
const rowOutstanding = (c) => (c && c.paid) ? 0 : clampNonNeg((c && c.amount || 0) - (c && c.amountPaid || 0));

// Total a phone still owes across all its credit rows.
async function outstandingFor(phone, session = null) {
  if (!phone) return 0;
  const rows = await col.credit.find({ phone: String(phone) }, sessionOpts(session)).toArray();
  return round2(rows.reduce((s, c) => s + rowOutstanding(c), 0));
}

// Apply a payment of `amount` across a phone's unpaid credit rows, oldest
// first, recording a partial payment on the row it runs out on. Returns the
// amount actually applied (<= outstanding) and the new outstanding balance.
// Each row is updated with a guard on its current amountPaid so a racing
// payment can never apply the same shillings twice.
async function applyDebtPayment(phone, amount, { by = 'customer', method = 'wallet', refId = null, session = null } = {}) {
  const want = clampNonNeg(amount);
  if (!phone || !(want > 0)) return { applied: 0, outstanding: await outstandingFor(phone, session) };

  const rows = (await col.credit.find({ phone: String(phone), paid: { $ne: true } }, sessionOpts(session)).toArray())
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

  let remaining = want;
  let applied = 0;
  for (const row of rows) {
    if (remaining <= 0) break;
    const owed = rowOutstanding(row);
    if (owed <= 0) continue;
    const pay = round2(Math.min(remaining, owed));
    const prevPaid = round2(row.amountPaid || 0);
    const newPaid = round2(prevPaid + pay);
    const settles = newPaid >= round2(row.amount || 0);
    // Guard on the row's current amountPaid so two concurrent payments can't
    // both credit the same row. Legacy rows created before this field existed
    // have no amountPaid at all, so a zero guard must also match "missing".
    const paidGuard = prevPaid === 0
      ? { $or: [{ amountPaid: 0 }, { amountPaid: null }, { amountPaid: { $exists: false } }] }
      : { amountPaid: prevPaid };
    const upd = {
      $set: {
        amountPaid: newPaid,
        lastPaymentAt: new Date(),
        lastPaymentBy: String(by).slice(0, 60),
        lastPaymentMethod: String(method).slice(0, 20),
        ...(refId ? { lastPaymentRef: String(refId).slice(0, 80) } : {}),
        ...(settles ? { paid: true, paidAt: new Date(), paidMarkedBy: String(by).slice(0, 60) } : {})
      }
    };
    const r = await col.credit.updateOne(
      { _id: row._id, paid: { $ne: true }, ...paidGuard },
      upd,
      sessionOpts(session)
    );
    if (r.matchedCount) { applied = round2(applied + pay); remaining = round2(remaining - pay); }
  }
  return { applied, outstanding: await outstandingFor(phone, session) };
}

// Gently remind customers who owe money (and have an account phone) that they
// can pay from the app. One push per phone, at most once every `minHoursBetween`
// (tracked per credit row), so a server restart can't nag anyone twice a day.
// Push is a no-op when FCM isn't configured, so this is always safe to call.
async function remindOverdueDebts({ minHoursBetween = 20 } = {}) {
  if (!col.credit) return 0;
  const rows = await col.credit.find({ paid: { $ne: true } }).toArray();
  const byPhone = new Map();
  for (const c of rows) {
    const owed = rowOutstanding(c);
    if (!c.phone || owed <= 0) continue;
    const g = byPhone.get(c.phone) || { owed: 0, lastRemindedAt: null, ids: [] };
    g.owed = round2(g.owed + owed);
    const lr = c.lastRemindedAt ? new Date(c.lastRemindedAt) : null;
    if (lr && (!g.lastRemindedAt || lr > g.lastRemindedAt)) g.lastRemindedAt = lr;
    g.ids.push(c._id);
    byPhone.set(c.phone, g);
  }
  const cutoff = Date.now() - minHoursBetween * 3600 * 1000;
  let sent = 0;
  for (const [phone, g] of byPhone) {
    if (g.lastRemindedAt && g.lastRemindedAt.getTime() > cutoff) continue;
    sendPushToPhone(phone, '🧾 Friendly reminder', `You have a balance of KES ${g.owed} at the shop. You can pay it from the app — wallet or M-Pesa.`, { screen: 'debt' });
    const now = new Date();
    for (const id of g.ids) await col.credit.updateOne({ _id: id }, { $set: { lastRemindedAt: now } });
    sent++;
  }
  return sent;
}

module.exports = { rowOutstanding, outstandingFor, applyDebtPayment, remindOverdueDebts };
