// Expiry-date helpers shared by prices, orders, the staff stock alerts and the
// morning digest.
//
// Expiry dates are compared as shop CALENDAR days, never as raw milliseconds:
// the HQ stores a typed date as new Date('YYYY-MM-DD') = 00:00Z = 03:00 Nairobi
// on the same calendar day, so "expires 2026-10-20" must mean "sell by the end
// of the 20th" — not "expired at 03:00 on the 20th". process.env.TZ is pinned
// to Africa/Nairobi (server.js), so the local date getters give shop dates.

const pad = (n) => String(n).padStart(2, '0');
const localKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

// 'YYYY-MM-DD' of a stored expiry date in shop time, or null when there is no
// usable date. A bare 'YYYY-MM-DD' string is taken literally (no timezone).
function expiryDayKey(expiryDate) {
  if (expiryDate === null || expiryDate === undefined || expiryDate === '') return null;
  if (typeof expiryDate === 'string' && DATE_ONLY.test(expiryDate.trim())) return expiryDate.trim();
  const d = expiryDate instanceof Date ? expiryDate : new Date(expiryDate);
  return isNaN(d.getTime()) ? null : localKey(d);
}

// Today's shop date as 'YYYY-MM-DD'.
const todayKey = (now = new Date()) => localKey(now instanceof Date ? now : new Date(now));

// Whole calendar days from today to the expiry date: 0 = expires today,
// 1 = tomorrow, -1 = expired yesterday. null when there is no valid date.
function daysLeft(expiryDate, now = new Date()) {
  const key = expiryDayKey(expiryDate);
  if (!key) return null;
  const toUtc = (k) => { const m = DATE_ONLY.exec(k); return Date.UTC(+m[1], +m[2] - 1, +m[3]); };
  return Math.round((toUtc(key) - toUtc(todayKey(now))) / 86400000);
}

// Past its date. The expiry day itself still counts as in date.
const isExpired = (product, now = new Date()) => {
  const left = daysLeft(product && product.expiryDate, now);
  return left !== null && left < 0;
};

// '2026-12-18' -> '18 Dec 2026'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const expiryDayText = (expiryDate) => {
  const key = expiryDayKey(expiryDate);
  if (!key) return '';
  const [y, m, d] = key.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
};

// The alert stage for an item, escalating as the date gets closer. The rank
// orders the stages so each one alerts exactly once per expiry date.
const EXPIRY_WINDOW_DAYS = 7;

// In date, with a week or less to go (the expiry day included).
const isExpiringSoon = (product, now = new Date()) => {
  const left = daysLeft(product && product.expiryDate, now);
  return left !== null && left >= 0 && left <= EXPIRY_WINDOW_DAYS;
};

function expiryStage(left) {
  if (left === null || left === undefined || !Number.isFinite(left)) return null;
  if (left < 0) return { stage: 'expired', rank: 5 };
  if (left === 0) return { stage: 'today', rank: 4 };
  if (left === 1) return { stage: 'tomorrow', rank: 3 };
  if (left <= 3) return { stage: '3d', rank: 2 };
  if (left <= EXPIRY_WINDOW_DAYS) return { stage: '7d', rank: 1 };
  return null;
}

// Short human label: 'expired', 'today', 'tomorrow' or 'N days'.
function stageLabel(left) {
  if (left === null || left === undefined || !Number.isFinite(left)) return '';
  if (left < 0) return 'expired';
  if (left === 0) return 'today';
  if (left === 1) return 'tomorrow';
  return `${left} days`;
}

// What shoppers read on goods past their date.
const clearanceText = (expiryDate) => `Clearance · Expiry date ${expiryDayText(expiryDate)}`;

module.exports = { EXPIRY_WINDOW_DAYS, clearanceText, expiryDayKey, todayKey, daysLeft, isExpired, isExpiringSoon, expiryDayText, expiryStage, stageLabel };
