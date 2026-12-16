// Repeat orders: the customer picks items, days and an hour and we place a
// normal order for them (through placeOrder). They get a reminder about 12h
// before so they can skip, and the plan pauses after 3 failed runs.
const { ObjectId } = require('mongodb');
const { col } = require('./db');
const { isExpired } = require('./expiry');
const { placeOrder } = require('./orders');
const { sendPushToPhone } = require('./notifications');

const EARLIEST_HOUR = 6;
const LATEST_HOUR = 20;
const MAX_PLANS = 10;
const MAX_FAILURES = 3;
// server was asleep and missed the run by more than this -> skip it
const LATE_LIMIT_MS = 3 * 3600 * 1000;
const REMIND_BEFORE_MS = 12 * 3600 * 1000;
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const cleanDays = (days) => [...new Set((Array.isArray(days) ? days : []).map(d => parseInt(d, 10)).filter(d => d >= 0 && d <= 6))].sort();
const cleanHour = (h) => Math.max(EARLIEST_HOUR, Math.min(LATEST_HOUR, parseInt(h, 10) || 8));

// next run after `from`, shop time
function nextRunAt(days, hour, from = new Date()) {
  const d = cleanDays(days);
  if (!d.length) return null;
  const h = cleanHour(hour);
  for (let i = 0; i <= 7; i++) {
    const c = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, h, 0, 0, 0);
    if (c > from && d.includes(c.getDay())) return c;
  }
  return null;
}

const describe = (plan) => {
  const days = cleanDays(plan.days);
  const when = days.length === 7 ? 'every day' : days.length === 5 && !days.includes(0) && !days.includes(6) ? 'weekdays' : days.map(d => DAY_NAMES[d]).join(', ');
  return `${when} at ${String(cleanHour(plan.hour)).padStart(2, '0')}:00`;
};

// names the goods on a plan that are past their date, for the reminder
async function expiredNote(items) {
  const ids = (items || []).map(i => String(i._id || i.id || '')).filter(id => ObjectId.isValid(id));
  const products = ids.length ? await col.products.find({ _id: { $in: ids.map(id => new ObjectId(id)) } }).toArray() : [];
  const names = products.filter(p => isExpired(p)).map(p => String(p.name || '').trim());
  return names.length ? `Past the expiry date: ${names.join(', ')}. ` : '';
}

// runs every minute from the scheduler. nextRunAt / remindedFor are claimed
// with conditional updates so an order is never placed twice
async function repeatOrdersTick(now = new Date()) {
  const out = { placed: 0, failed: 0, skipped: 0, reminded: 0 };
  if (!col.repeat_orders) return out;
  let due;
  try { due = await col.repeat_orders.find({ active: true, nextRunAt: { $lte: new Date(now.getTime() + REMIND_BEFORE_MS) } }).toArray(); }
  catch (e) { console.error('repeat orders: load failed', e.message); return out; }
  for (const raw of due) {
    const plan = { ...raw };
    const runAt = new Date(plan.nextRunAt);
    try {
      // reminder
      if (runAt > now) {
        if (plan.remindedFor && new Date(plan.remindedFor).getTime() === runAt.getTime()) continue;
        const c = await col.repeat_orders.updateOne({ _id: plan._id, nextRunAt: plan.nextRunAt }, { $set: { remindedFor: runAt } });
        if (!c.matchedCount) continue;
        const when = runAt.toLocaleString('en-KE', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
        sendPushToPhone(plan.phone, '🔁 Repeat order coming up',
          `"${plan.name}" will be ordered ${when}. ${await expiredNote(plan.items)}Open the app to skip it or change it.`,
          { screen: 'repeat-orders' });
        out.reminded++;
        continue;
      }
      const next = nextRunAt(plan.days, plan.hour, now);
      const claim = await col.repeat_orders.updateOne({ _id: plan._id, nextRunAt: plan.nextRunAt, active: true }, { $set: { nextRunAt: next, lastRunAt: now } });
      if (!claim.matchedCount) continue;
      if (now.getTime() - runAt.getTime() > LATE_LIMIT_MS) {
        await col.repeat_orders.updateOne({ _id: plan._id }, { $set: { lastResult: { ok: false, skipped: true, error: 'Missed its time — skipped', at: now } } });
        out.skipped++;
        continue;
      }
      const cust = await col.customers.findOne({ phone: plan.phone });
      // plans left over from accounts deleted before their plans were deleted too
      if (!cust) {
        await col.repeat_orders.updateOne({ _id: plan._id }, { $set: { active: false, lastResult: { ok: false, skipped: true, error: 'Account deleted', at: now } } });
        out.skipped++;
        continue;
      }
      if (cust.blocked) throw Object.assign(new Error('Account blocked'), { fatal: true });
      const r = await placeOrder({
        phone: plan.phone, customerName: cust.name || plan.customerName || '',
        items: plan.items, paymentMethod: 'delivery', useWallet: !!plan.useWallet,
        deliveryLocation: plan.deliveryLocation, deliveryArea: plan.deliveryArea, via: 'repeat'
      });
      if (r.status === 200) {
        const lastResult = { ok: true, orderId: String(r.body.orderId), total: r.body.totalPrice, at: now };
        await col.repeat_orders.updateOne({ _id: plan._id }, { $set: { failures: 0, lastResult }, $inc: { runs: 1 } });
        await col.orders.updateOne({ _id: r.body.orderId }, { $set: { repeatOrderId: String(plan._id), repeatOrderName: plan.name } });
        out.placed++;
      } else {
        throw new Error((r.body && r.body.error) || 'Order failed');
      }
    } catch (e) {
      out.failed++;
      const failures = (plan.failures || 0) + 1;
      const pause = e.fatal || failures >= MAX_FAILURES;
      const lastResult = { ok: false, error: String(e.message).slice(0, 200), at: now };
      await col.repeat_orders.updateOne({ _id: plan._id }, { $set: { failures, active: !pause, lastResult } }).catch(() => {});
      sendPushToPhone(plan.phone, pause ? '⏸️ Repeat order paused' : '⚠️ Repeat order not placed',
        `"${plan.name}": ${String(e.message).slice(0, 120)}${pause ? ' — we paused it. Open the app to fix it and turn it back on.' : ''}`,
        { screen: 'repeat-orders' });
    }
  }
  return out;
}

module.exports = { EARLIEST_HOUR, LATEST_HOUR, MAX_PLANS, MAX_FAILURES, cleanDays, cleanHour, nextRunAt, describe, repeatOrdersTick };
