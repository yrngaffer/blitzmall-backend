// Time-based reminders, run by lib/scheduler.js: orders nobody has picked up,
// vouchers about to lapse, delivery slots coming up and M-Pesa payments whose
// callback never arrived. Every function takes `now` (tests pass a fixed one),
// claims a marker on each order/voucher/request with an atomic update before
// it pushes — so a reminder goes out once, however many ticks or server
// instances run — and never throws.
const { col } = require('./db');
const { inShopHours, sendPushToOwners, sendPushToPhone, sendPushToStaff } = require('./notifications');
const { verifyMpesaRequest } = require('./mpesa');
const { dateKey } = require('./deliverySlots');
const { offerText, usesLeft } = require('./deals');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const pad = (n) => String(n).padStart(2, '0');
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const kes = (n) => `KES ${Math.round((Number(n) || 0) * 100) / 100}`;
const shortId = (id) => String(id).slice(-6);
const timeOf = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; };
// A slot's HH:MM on a given shop day.
const atTime = (day, hhmm) => {
  const [h, m] = String(hhmm || '00:00').split(':').map(x => parseInt(x, 10) || 0);
  const d = new Date(day); d.setHours(h, m, 0, 0); return d;
};
// "Did this conditional update win?" — modifiedCount on MongoDB, matchedCount
// on the offline mock (it reports both as 1 for a hit).
const won = (r) => !!(r && (r.modifiedCount || 0) > 0);
// Claims a one-time marker field on a document: true only for the caller
// that set it.
// `still` re-checks the order's state in the same atomic claim, so an order
// packed or cancelled a moment ago never gets a reminder.
const claimMarker = async (coll, _id, field, value, still = {}) =>
  won(await coll.updateOne({ _id, ...still, [field]: { $exists: false } }, { $set: { [field]: value } }));
const STILL_PENDING = { status: 'pending' };
const STILL_OPEN = { status: { $in: ['pending', 'packed'] } };
const awaitingMpesa = (o) => o.paymentMethod === 'mpesa' && !['paid', 'partial'].includes(o.paymentStatus);

// ===== PENDING ORDERS =====
// An order still "pending" 10 minutes after it came in nudges every staff
// device with the orders permission; at 30 minutes the owner hears about it
// too. Only during shop hours (an order placed overnight is flagged when the
// shop opens). Left out: orders booked for a LATER day's delivery slot (the
// slot reminders cover those) and M-Pesa orders still waiting for the
// customer to pay (nothing for staff to do yet).
async function escalatePendingOrders(now = new Date()) {
  try {
    if (!col.orders || !inShopHours(now)) return { staff: 0, owner: 0 };
    const t = now.getTime();
    const today = dateKey(now);
    const list = await col.orders.find({
      status: 'pending',
      createdAt: { $lte: new Date(t - 10 * MIN), $gte: new Date(t - 12 * HOUR) }
    }).toArray();
    let staff = 0, owner = 0;
    for (const o of list) {
      try {
        // A slot order (today or later) is waiting for its slot, not forgotten:
        // remindDeliverySlots alerts staff an hour before it starts.
        if (o.deliverySlot && o.deliverySlot.date && String(o.deliverySlot.date) >= today
            && /^\d{1,2}:\d{2}$/.test(String(o.deliverySlot.start || ''))) continue;
        if (awaitingMpesa(o)) continue;
        const created = timeOf(o.createdAt);
        if (created === null) continue;
        const mins = Math.floor((t - created) / MIN);
        const body = `Order #${shortId(o._id)} (${kes(o.totalPrice)}) has been pending for ${mins} min`;
        const tag = 'order-' + String(o._id);
        if (!o.staffRemindedAt) {
          if (await claimMarker(col.orders, o._id, 'staffRemindedAt', now, STILL_PENDING)) {
            await sendPushToStaff('⏰ Order still waiting', body, { tab: 'orders' }, { perm: 'orders', tag });
            staff++;
          }
          continue; // the owner level waits for a later tick
        }
        if (mins >= 30 && !o.ownerRemindedAt && await claimMarker(col.orders, o._id, 'ownerRemindedAt', now, STILL_PENDING)) {
          await sendPushToOwners('⏰ Order still waiting', body, { tab: 'orders' }, { tag });
          owner++;
        }
      } catch (e) { console.error('Pending-order reminder failed:', e.message); }
    }
    return { staff, owner };
  } catch (e) { console.error('escalatePendingOrders failed:', e.message); return { staff: 0, owner: 0 }; }
}

// ===== VOUCHERS =====
// A personal voucher (spin wheel, scratch card, points) the customer hasn't
// used yet, expiring within 24 hours: one reminder per voucher. expiresAt is
// a Date on newer vouchers and an ISO string on older ones, so the window is
// checked here rather than in the query.
async function remindExpiringVouchers(now = new Date()) {
  let sent = 0;
  try {
    if (!col.coupons) return { sent };
    const t = now.getTime();
    const list = await col.coupons.find({ active: true, reminderSentAt: { $exists: false } }).toArray();
    for (const c of list) {
      try {
        const owner = c.ownerPhone ? String(c.ownerPhone) : '';
        if (!owner) continue;
        if (Array.isArray(c.usedBy) && c.usedBy.map(String).includes(owner)) continue;
        if (!usesLeft(c)) continue;
        const exp = timeOf(c.expiresAt);
        if (exp === null || exp <= t || exp > t + 24 * HOUR) continue;
        if (!(await claimMarker(col.coupons, c._id, 'reminderSentAt', now))) continue;
        const expires = new Date(exp);
        const when = `${clock(expires)} ${dateKey(expires) === dateKey(now) ? 'today' : 'tomorrow'}`;
        await sendPushToPhone(owner, '🎟️ Your voucher expires soon', `${c.code}: ${offerText(c)} — use it before ${when}`, { screen: 'rewards' });
        sent++;
      } catch (e) { console.error('Voucher reminder failed:', e.message); }
    }
  } catch (e) { console.error('remindExpiringVouchers failed:', e.message); }
  return { sent };
}

// ===== DELIVERY SLOTS =====
// Slot orders are stored with deliverySlot { date: 'YYYY-MM-DD', id, label,
// start: 'HH:MM', end: 'HH:MM' } (lib/deliverySlots.js). The label was written
// relative to the day the order was placed ("Tomorrow 9am – 12pm"), so it is
// re-worded for the slot's own day.
const slotText = (slot) => {
  const m = String(slot.label || '').match(/^(today|tomorrow)\s+(.+)$/i);
  if (m) return 'today ' + m[2];
  if (slot.start && slot.end) return `today ${slot.start}–${slot.end}`;
  return String(slot.label || 'today');
};

// Staff: up to an hour before a slot starts (and until 30 minutes into it),
// one push per slot listing how many of its orders haven't left the shop.
// Customer: up to 90 minutes before their slot, a heads-up that it's coming.
async function remindDeliverySlots(now = new Date()) {
  const out = { staff: 0, customer: 0 };
  try {
    if (!col.orders) return out;
    const t = now.getTime();
    const list = await col.orders.find({ 'deliverySlot.date': dateKey(now), status: { $in: ['pending', 'packed'] } }).toArray();
    const groups = new Map();
    for (const o of list) {
      try {
        const slot = o.deliverySlot || {};
        if (!/^\d{1,2}:\d{2}$/.test(String(slot.start || ''))) continue;
        const start = atTime(now, slot.start).getTime();
        const end = /^\d{1,2}:\d{2}$/.test(String(slot.end || '')) ? atTime(now, slot.end).getTime() : start + 30 * MIN;
        const until = start - t;
        if (until <= 60 * MIN && until > -30 * MIN && !o.slotStaffRemindedAt
            && await claimMarker(col.orders, o._id, 'slotStaffRemindedAt', now, STILL_OPEN)) {
          const key = `${slot.date}|${slot.id || slot.start}`;
          const g = groups.get(key) || { slot, n: 0 };
          g.n++;
          groups.set(key, g);
        }
        if (until <= 90 * MIN && t < end && o.customerId && !['delivered', 'cancelled'].includes(o.status) && !o.slotCustomerRemindedAt
            && await claimMarker(col.orders, o._id, 'slotCustomerRemindedAt', now, STILL_OPEN)) {
          if (awaitingMpesa(o)) await sendPushToPhone(o.customerId, '🕓 Pay to confirm your delivery', `Your order for ${slotText(slot)} is still waiting for M-Pesa payment.`, { screen: 'orders' });
          else await sendPushToPhone(o.customerId, '🕓 Delivery coming up', `Your order is booked for ${slotText(slot)}.`, { screen: 'orders' });
          out.customer++;
        }
      } catch (e) { console.error('Slot reminder failed:', e.message); }
    }
    for (const [key, g] of groups) {
      await sendPushToStaff('🕓 Slot starting soon', `${g.n} order${g.n === 1 ? '' : 's'} for ${slotText(g.slot)} not dispatched yet`,
        { tab: 'orders' }, { perm: 'orders', tag: 'slot-' + key.replace(/[^\w-]/g, '-') });
      out.staff++;
    }
  } catch (e) { console.error('remindDeliverySlots failed:', e.message); }
  return out;
}

// ===== M-PESA RECONCILE =====
// Safaricom's callback can be lost (or arrive while the server sleeps). Any
// payment request still pending 90s–60min after it was sent is checked with
// Safaricom's own status query (at most every 2 minutes per request, 5 per
// run). verifyMpesaRequest applies the result exactly once.
async function reconcilePendingMpesa(now = new Date()) {
  let checked = 0;
  try {
    if (!col.db) return { checked };
    const coll = col.db.collection('mpesa_requests');
    const t = now.getTime();
    const list = await coll.find({ status: 'pending', createdAt: { $gte: new Date(t - 60 * MIN), $lte: new Date(t - 90 * 1000) } })
      .sort({ createdAt: 1 }).limit(50).toArray();
    const due = list.filter(r => {
      if (r.mock || !r.checkoutRequestId) return false;
      const last = timeOf(r.lastQueryAt);
      return last === null || last < t - 2 * MIN;
    }).slice(0, 5);
    for (const r of due) {
      try {
        const claim = await coll.updateOne(
          { _id: r._id, status: 'pending', $or: [{ lastQueryAt: { $exists: false } }, { lastQueryAt: { $lt: new Date(t - 2 * MIN) } }] },
          { $set: { lastQueryAt: now } }
        );
        if (!won(claim)) continue;
        checked++;
        await verifyMpesaRequest(r.checkoutRequestId);
      } catch (e) { console.error('M-Pesa reconcile failed for', r.checkoutRequestId, e.message); }
    }
  } catch (e) { console.error('reconcilePendingMpesa failed:', e.message); }
  return { checked };
}

module.exports = { escalatePendingOrders, remindExpiringVouchers, remindDeliverySlots, reconcilePendingMpesa, slotText };
