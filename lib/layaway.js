// Lipa mdogo mdogo (lay-by). Stock is taken off when the plan is opened and
// it only becomes a sale when the customer collects.
// status: active -> paid -> collected, or cancelled
const { col } = require('./db');
const { round2 } = require('./wallet');
const { sendPushToPhone } = require('./notifications');

const MIN_DEPOSIT_PCT = 10; // min deposit, % of total
const DEFAULT_DAYS = 30;
const MAX_DAYS = 90;
const PAY_METHODS = ['cash', 'mpesa', 'wallet'];

const balanceOf = (plan) => round2(Math.max(0, (plan.total || 0) - (plan.paid || 0)));
const minDeposit = (total) => round2(Math.ceil((Number(total) || 0) * MIN_DEPOSIT_PCT) / 100);

// cash refunds and lay-by cash in/out for one cashier (for shift close)
async function shiftCashMovements(cashierUserId, from, to = new Date()) {
  const inWindow = (d) => d && new Date(d) >= new Date(from) && new Date(d) <= new Date(to);
  const id = String(cashierUserId);
  let cashRefunds = 0, layawayCashIn = 0, layawayCashOut = 0;
  try {
    const returns = await col.sale_returns.find({ cashierUserId: id, createdAt: { $gte: new Date(from) } }).toArray();
    for (const r of returns) if (r.refundMethod === 'cash' && inWindow(r.createdAt)) cashRefunds += r.refund || 0;
    const plans = await col.layaways.find({ updatedAt: { $gte: new Date(from) } }).toArray();
    for (const p of plans) {
      for (const pay of (p.payments || [])) if (pay.method === 'cash' && String(pay.byUserId) === id && inWindow(pay.at)) layawayCashIn += pay.amount || 0;
      const rf = p.refund;
      if (rf && rf.method === 'cash' && String(rf.byUserId) === id && inWindow(rf.at)) layawayCashOut += rf.amount || 0;
    }
  } catch (e) { console.error('shiftCashMovements failed:', e.message); }
  return { cashRefunds: round2(cashRefunds), layawayCashIn: round2(layawayCashIn), layawayCashOut: round2(layawayCashOut) };
}

// remind 3 days before, on the due date, then once when overdue.
// remindedStage on the plan stops repeats
function reminderStage(plan, now = new Date()) {
  if (plan.status !== 'active' || !plan.dueDate || !plan.phone) return null;
  const days = (new Date(plan.dueDate).getTime() - now.getTime()) / 86400000;
  if (days < -1) return 'overdue';
  if (days <= 1) return 'due';
  if (days <= 3) return 'soon';
  return null;
}
const STAGE_ORDER = ['soon', 'due', 'overdue'];

async function layawayRemindersTick(now = new Date()) {
  const h = now.getHours();
  if (h < 8 || h >= 20) return 0; // no pushes at night
  let sent = 0;
  try {
    const plans = await col.layaways.find({ status: 'active', dueDate: { $lte: new Date(now.getTime() + 3 * 86400000) } }).toArray();
    for (const p of plans) {
      const stage = reminderStage(p, now);
      if (!stage) continue;
      if (p.remindedStage && STAGE_ORDER.indexOf(p.remindedStage) >= STAGE_ORDER.indexOf(stage)) continue;
      const claim = await col.layaways.updateOne({ _id: p._id, remindedStage: p.remindedStage || { $exists: false } }, { $set: { remindedStage: stage } });
      if (!claim.matchedCount) continue;
      const bal = balanceOf(p);
      const due = new Date(p.dueDate).toLocaleDateString('en-KE', { day: 'numeric', month: 'short' });
      const text = stage === 'overdue'
        ? `Your lipa mdogo mdogo #${p.number} is past its date (${due}). KES ${bal} is left — pay it or talk to the shop so we can keep your goods.`
        : stage === 'due'
          ? `Your lipa mdogo mdogo #${p.number} is due ${due}. KES ${bal} is left to pay.`
          : `Reminder: KES ${bal} is left on your lipa mdogo mdogo #${p.number}, due ${due}.`;
      sendPushToPhone(p.phone, '🧺 Lipa mdogo mdogo', text, { screen: 'layaway' });
      sent++;
    }
  } catch (e) { console.error('layaway reminders failed:', e.message); }
  return sent;
}

module.exports = { MIN_DEPOSIT_PCT, DEFAULT_DAYS, MAX_DAYS, PAY_METHODS, balanceOf, minDeposit, shiftCashMovements, reminderStage, layawayRemindersTick };
