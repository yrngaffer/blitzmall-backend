// Deal announcements to customers' phones: flash sales, coupons the owner
// chose to announce, near-expiry clearance, happy hours, and "last chance"
// reminders before a deal ends. Every announcement is claimed with an atomic
// marker on the product / coupon / rule first, so each deal is pushed once no
// matter how many scheduler ticks, admin taps or server instances see it.
//
// Owner-initiated pushes (flash sale button, coupon create) go out straight
// away. The automatic ones found by scanDeals (lib/scheduler.js, every 5 min
// between 08:00 and 20:00) are capped at DAILY_DEAL_CAP per shop day so
// customers aren't spammed into muting the app.
const { ObjectId } = require('mongodb');
const { col } = require('./db');
const { sendPushToAll } = require('./notifications');
const { daysLeft, expiryDayKey, todayKey } = require('./expiry');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAILY_DEAL_CAP = 4;
const MAX_TTL_SEC = 7 * 24 * 3600; // FCM keeps an undelivered push at most this long here
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const pad = (n) => String(n).padStart(2, '0');
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const atTime = (day, hhmm) => {
  const [h, m] = String(hhmm || '00:00').split(':').map(x => parseInt(x, 10) || 0);
  const d = new Date(day); d.setHours(h, m, 0, 0); return d;
};
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "today" / "tomorrow" / "Sat 21 Oct" relative to now (shop time).
const dayText = (d, now) => {
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  if (dateKey(d) === dateKey(now)) return 'today';
  if (dateKey(d) === dateKey(tomorrow)) return 'tomorrow';
  return `${DOW[d.getDay()]} ${d.getDate()} ${MON[d.getMonth()]}`;
};
// "for the next 3h", "45m", "2h 30m", "5 days".
const durationText = (ms) => {
  const mins = Math.max(1, Math.round(ms / MIN));
  if (mins >= 48 * 60) return `${Math.round(mins / (24 * 60))} days`;
  if (mins >= 60) { const h = Math.floor(mins / 60), m = mins % 60; return m ? `${h}h ${m}m` : `${h}h`; }
  return `${mins}m`;
};
const ttlUntil = (ms) => Math.max(60, Math.min(MAX_TTL_SEC, Math.round(ms / 1000)));
const pct = (v) => Math.round((Number(v) || 0) * 100) / 100;
const timeOf = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; };
// Product/rule ids arrive as ObjectIds from the database, or as hex strings
// from the offline mock; the real driver needs the ObjectId.
const toId = (id) => (typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id) ? new ObjectId(id) : id);
// Did this conditional update (or upsert) win?
const won = (r) => !!(r && ((r.modifiedCount || 0) > 0 || (r.upsertedCount || 0) > 0));
const summarizeNames = (names) => {
  const shown = names.slice(0, 5);
  return names.length > shown.length ? `${shown.join(', ')} (+${names.length - shown.length} more)` : shown.join(', ');
};

// Coupon wording shared with the voucher reminders (lib/reminders.js).
const offerText = (c) => (c.type === 'percent' ? `${pct(c.value)}% off`
  : c.type === 'free_delivery' ? 'Free delivery'
    : `KES ${pct(c.value)} off`);
const usesLeft = (c) => !(Number(c.maxUses) > 0) || (Number(c.usedCount) || 0) < Number(c.maxUses);

// One of today's DAILY_DEAL_CAP automatic deal pushes. Atomic: the counter
// resets on the first claim of a new shop day.
async function takeDealSlot(now = new Date()) {
  const today = todayKey(now);
  try {
    await col.shop_settings.updateOne({ _id: 'deals:count', date: { $ne: today } }, { $set: { date: today, n: 0 } }, { upsert: true });
  } catch (e) { if (!(e && e.code === 11000)) throw e; } // another instance reset it first
  return won(await col.shop_settings.updateOne({ _id: 'deals:count', date: today, n: { $lt: DAILY_DEAL_CAP } }, { $inc: { n: 1 } }));
}

// ===== FLASH SALES =====
// Announces a product's flash sale once per sale (keyed by its end time, so a
// new sale on the same product later is announced again). Only while the sale
// is running, the discount is real and there is stock to sell. `capped` = an
// automatic announcement that counts towards the daily cap.
async function announceFlashSale(product, { now = new Date(), capped = false } = {}) {
  try {
    if (!product || product._id == null || !product.flashSale) return false;
    const expires = timeOf(product.flashSaleExpires);
    if (expires === null || expires <= now.getTime()) return false;
    if (!(Number(product.stock) > 0)) return false;
    const disc = pct(product.flashSaleDiscount);
    if (!(disc > 0)) return false;
    const expiresISO = new Date(expires).toISOString();
    const claim = await col.products.updateOne({ _id: toId(product._id), flashAnnouncedFor: { $ne: expiresISO } }, { $set: { flashAnnouncedFor: expiresISO } });
    if (!won(claim)) return false;
    if (capped && !(await takeDealSlot(now))) return false;
    const left = expires - now.getTime();
    await sendPushToAll('🔥 Flash sale!', `${String(product.name || 'A product').trim()} — ${disc}% off for the next ${durationText(left)}. Hurry!`,
      { screen: 'offers' }, { ttlSec: ttlUntil(left), tag: 'flash-' + String(product._id) });
    return true;
  } catch (e) { console.error('announceFlashSale failed:', e.message); return false; }
}

// ===== COUPONS =====
// Broadcasts a coupon to every customer — ONLY when the owner/manager ticked
// "Announce to customers" (coupon.announce === true). Personal vouchers, and
// any code nobody asked to announce, are never broadcast. Once per coupon.
async function announceCoupon(coupon, { now = new Date() } = {}) {
  try {
    if (!coupon || coupon._id == null || coupon.announce !== true) return false;
    if (coupon.ownerPhone || coupon.active !== true || !usesLeft(coupon)) return false;
    const exp = coupon.expiresAt ? timeOf(coupon.expiresAt) : null;
    if (coupon.expiresAt && (exp === null || exp <= now.getTime())) return false;
    const claim = await col.coupons.updateOne({ _id: toId(coupon._id), announcedAt: { $exists: false } }, { $set: { announcedAt: now } });
    if (!won(claim)) return false;
    const min = Number(coupon.minPurchase) > 0 ? ` on orders of KES ${pct(coupon.minPurchase)}+` : '';
    const until = exp !== null ? ` — until ${dayText(new Date(exp), now)}` : '';
    await sendPushToAll(`🎟️ New coupon: ${coupon.code}`, `${offerText(coupon)}${min}${until}. Use code ${coupon.code} at checkout.`,
      { screen: 'offers' }, { ttlSec: exp !== null ? ttlUntil(exp - now.getTime()) : MAX_TTL_SEC, tag: 'coupon-' + String(coupon._id) });
    return true;
  } catch (e) { console.error('announceCoupon failed:', e.message); return false; }
}

// ===== HAPPY HOURS =====
// Open the same way lib/pricing.js applies it: start <= HH:MM <= end, today.
const happyHourOpen = (rule, now = new Date()) => !!rule && rule.type === 'happy_hour' && rule.active === true
  && HHMM.test(String(rule.startHour || '')) && HHMM.test(String(rule.endHour || ''))
  && clock(now) >= rule.startHour && clock(now) <= rule.endHour;

// Announces a happy hour once per shop day. `startWindowOnly` (the scheduler)
// only announces within 15 minutes of its start; the owner turning a rule on
// mid-window announces it straight away.
async function announceHappyHour(rule, { now = new Date(), capped = false, startWindowOnly = false } = {}) {
  try {
    if (!happyHourOpen(rule, now)) return false;
    const start = atTime(now, rule.startHour).getTime();
    if (startWindowOnly && !(now.getTime() >= start && now.getTime() < start + 15 * MIN)) return false;
    const disc = pct(rule.discountPercent);
    if (!(disc > 0)) return false;
    const today = todayKey(now);
    const claim = await col.pricing_rules.updateOne({ _id: toId(rule._id), announcedDay: { $ne: today } }, { $set: { announcedDay: today } });
    if (!won(claim)) return false;
    if (capped && !(await takeDealSlot(now))) return false;
    const end = atTime(now, rule.endHour).getTime() + MIN; // pricing includes the end minute
    await sendPushToAll('⏰ Happy hour is on!', `${String(rule.name || 'Happy hour').trim()}: ${disc}% off until ${rule.endHour}`,
      { screen: 'offers' }, { ttlSec: ttlUntil(end - now.getTime()), tag: 'happy-' + String(rule._id) });
    return true;
  } catch (e) { console.error('announceHappyHour failed:', e.message); return false; }
}

// ===== THE SCAN (scheduler, every 5 minutes, 08:00–20:00) =====
async function scanDeals(now = new Date()) {
  const out = { flash: 0, ending: 0, clearance: 0, happyHour: 0, coupons: 0 };
  const t = now.getTime();

  // (1) Flash sales not yet announced (e.g. set by the AI assistant), and
  // (2) "last chance" in a sale's final 2 hours — only for sales that ran at
  // least 3 hours (when the start time is known), so a short sale doesn't get
  // two pushes back to back.
  try {
    const flash = await col.products.find({ flashSale: true }).toArray();
    for (const p of flash) {
      const expires = timeOf(p.flashSaleExpires);
      if (expires === null || expires <= t) continue;
      const expiresISO = new Date(expires).toISOString();
      if (p.flashAnnouncedFor !== expiresISO) {
        // A sale started before this version (no start time, no marker) was
        // already pushed by the old code — mark it, don't announce it again.
        if (!p.flashAnnouncedFor && !p.flashSaleStartedAt) {
          await col.products.updateOne({ _id: p._id, flashAnnouncedFor: { $exists: false } }, { $set: { flashAnnouncedFor: expiresISO } });
          continue;
        }
        if (await announceFlashSale(p, { now, capped: true })) out.flash++;
        continue;
      }
      if (expires - t > 2 * HOUR || p.flashEndAnnouncedFor === expiresISO) continue;
      if (!(Number(p.stock) > 0) || !(pct(p.flashSaleDiscount) > 0)) continue;
      const started = timeOf(p.flashSaleStartedAt);
      if (started !== null && expires - started < 3 * HOUR) continue;
      try {
        const claim = await col.products.updateOne({ _id: toId(p._id), flashEndAnnouncedFor: { $ne: expiresISO } }, { $set: { flashEndAnnouncedFor: expiresISO } });
        if (!won(claim) || !(await takeDealSlot(now))) continue;
        await sendPushToAll('⏳ Last chance', `${String(p.name || 'A product').trim()} ${pct(p.flashSaleDiscount)}% off ends at ${clock(new Date(expires))}`,
          { screen: 'offers' }, { ttlSec: ttlUntil(expires - t), tag: 'flash-' + String(p._id) });
        out.ending++;
      } catch (e) { console.error('Flash-sale ending push failed:', e.message); }
    }
  } catch (e) { console.error('scanDeals flash sales failed:', e.message); }

  // (3) Clearance: goods within 7 days of expiry are 50% off automatically
  // (lib/pricing.js). One push per shop day at most, naming the items not yet
  // announced for their current expiry date.
  try {
    const dated = await col.products.find({ expiryDate: { $exists: true } }).toArray();
    const fresh = dated
      .map(p => ({ p, left: p.expiryDate ? daysLeft(p.expiryDate, now) : null }))
      .filter(({ p, left }) => left !== null && left >= 0 && left <= 7 && Number(p.stock) > 0
        && p.clearanceAnnouncedFor !== expiryDayKey(p.expiryDate))
      .sort((a, b) => a.left - b.left);
    if (fresh.length) {
      let day = null;
      try {
        day = await col.shop_settings.updateOne({ _id: 'deals:clearance', date: { $ne: todayKey(now) } }, { $set: { date: todayKey(now), at: now } }, { upsert: true });
      } catch (e) { if (!(e && e.code === 11000)) throw e; } // already announced today
      if (won(day)) {
        const names = [];
        for (const { p } of fresh) {
          const key = expiryDayKey(p.expiryDate);
          const claim = await col.products.updateOne({ _id: toId(p._id), clearanceAnnouncedFor: { $ne: key } }, { $set: { clearanceAnnouncedFor: key } });
          if (won(claim)) names.push(String(p.name || 'Product').trim());
        }
        if (names.length && await takeDealSlot(now)) {
          await sendPushToAll('🏷️ Clearance — 50% off', `${summarizeNames(names)} while stocks last`,
            { screen: 'offers' }, { ttlSec: 12 * 3600, tag: 'clearance' });
          out.clearance = names.length;
        }
      }
    }
  } catch (e) { console.error('scanDeals clearance failed:', e.message); }

  // (4) Happy hours starting now.
  try {
    const rules = await col.pricing_rules.find({ active: true, type: 'happy_hour' }).toArray();
    for (const rule of rules) if (await announceHappyHour(rule, { now, capped: true, startWindowOnly: true })) out.happyHour++;
  } catch (e) { console.error('scanDeals happy hours failed:', e.message); }

  // (5) Announced public coupons with uses left, ending within 24 hours.
  try {
    const coupons = await col.coupons.find({ active: true, announce: true, announcedAt: { $exists: true } }).toArray();
    for (const c of coupons) {
      if (c.ownerPhone || c.endingAnnouncedAt || !usesLeft(c)) continue;
      const exp = timeOf(c.expiresAt);
      if (exp === null || exp <= t || exp > t + 24 * HOUR) continue;
      try {
        const claim = await col.coupons.updateOne({ _id: toId(c._id), endingAnnouncedAt: { $exists: false } }, { $set: { endingAnnouncedAt: now } });
        if (!won(claim) || !(await takeDealSlot(now))) continue;
        const end = new Date(exp);
        await sendPushToAll('⏳ Coupon ending', `${c.code} (${offerText(c)}) ends ${dayText(end, now)} at ${clock(end)}`,
          { screen: 'offers' }, { ttlSec: ttlUntil(exp - t), tag: 'coupon-' + String(c._id) });
        out.coupons++;
      } catch (e) { console.error('Coupon ending push failed:', e.message); }
    }
  } catch (e) { console.error('scanDeals coupons failed:', e.message); }

  return out;
}

module.exports = { DAILY_DEAL_CAP, announceFlashSale, announceCoupon, announceHappyHour, happyHourOpen, scanDeals, takeDealSlot, offerText, usesLeft, durationText };
