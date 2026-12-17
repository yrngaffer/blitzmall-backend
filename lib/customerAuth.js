// Customer PIN + security-answer credentials and a per-account lockout.
//
// A customer's PIN and recovery answer are the keys to their wallet money, so
// they are slow-hashed with bcrypt (NEVER the fast OTP HMAC in sms.js) and
// stored only as a hash — nobody, not even the shop owner, can read them back;
// recovery is "reset", not "reveal". The wrong-guess lockout lives ON the
// customer document so it survives a server restart (an in-memory counter, like
// the old OTP store, would reset on every redeploy and be trivially bypassed).
const bcrypt = require('bcryptjs');
const { col } = require('./db');
const { sendPushToPhone } = require('./notifications');

const PIN_RE = /^\d{4,6}$/;           // 4–6 digit PIN, M-Pesa style
const PIN_MAX_ATTEMPTS = 5;           // wrong tries before the account locks
// How long each lock lasts. A 4-digit PIN falls in days if every lock is 15
// minutes (480 guesses a day), so a lock that follows another one is longer. A
// right PIN, or a week without a lock, starts over.
const PIN_LOCKS_MIN = [15, 60, 4 * 60, 24 * 60];
const PIN_LOCK_MS = PIN_LOCKS_MIN[0] * 60 * 1000;
const LOCKS_FORGOTTEN_MS = 7 * 24 * 60 * 60 * 1000;
const BCRYPT_COST = 10;               // same work factor staff passwords use (routes/staff.js)

const isValidPin = (pin) => PIN_RE.test(String(pin || ''));

// PINs a stranger tries first. Only checked when a PIN is CREATED, so anyone
// who already has one still signs in. The app has the same rules
// (shop-frontend/src/pinRules.js) — keep the two in step.
const WEAK_PIN_ERROR = 'That PIN is too easy to guess. Avoid repeats like 0000, runs like 1234, or the end of your phone number.';
const isWeakPin = (pin, phone = '') => {
  const p = String(pin || '');
  const steps = [...p].slice(1).map((d, i) => Number(d) - Number(p[i]));
  if ([0, 1, -1].some(step => steps.every(s => s === step))) return true; // 0000, 1234, 4321
  if (/^(\d\d)\1+$/.test(p) || /^(\d{3})\1$/.test(p)) return true;       // 1212, 123123
  if (p === '2580' || p === '0852') return true;                         // straight down or up the keypad
  return String(phone || '').replace(/\D/g, '').endsWith(p);
};

// Security answers compare case/space-insensitively, so "Nairobi" === " nairobi ".
const normalizeAnswer = (a) => String(a || '').trim().toLowerCase().replace(/\s+/g, ' ');

const hashSecret = (plain) => bcrypt.hash(String(plain), BCRYPT_COST);
const verifySecret = async (plain, hash) => {
  if (!hash) return false;
  try { return await bcrypt.compare(String(plain), hash); } catch (e) { return false; }
};

// Milliseconds remaining on an active lock (0 when not locked).
const lockMsLeft = (cust) => {
  const until = cust && cust.lockedUntil ? new Date(cust.lockedUntil).getTime() : 0;
  return until > Date.now() ? until - Date.now() : 0;
};

const waitText = (ms) => {
  const min = Math.max(1, Math.ceil(ms / 60000));
  if (min <= 60) return min === 60 ? '1 hour' : `${min} min`;
  return `${Math.ceil(min / 60)} hours`;
};

// Locks the account once its tries are used up and tells the customer. Safe to
// call twice. Returns the milliseconds left on the lock.
async function lockIfSpent(cust) {
  const now = Date.now();
  const doc = { ...((await col.customers.findOne({ _id: cust._id })) || {}) };
  const recent = doc.lastPinLockAt && now - new Date(doc.lastPinLockAt).getTime() < LOCKS_FORGOTTEN_MS;
  const locks = recent ? doc.pinLocks || 0 : 0;
  const ms = PIN_LOCKS_MIN[Math.min(locks, PIN_LOCKS_MIN.length - 1)] * 60 * 1000;
  const r = await col.customers.updateOne(
    { _id: cust._id, failedPinAttempts: { $gte: PIN_MAX_ATTEMPTS } },
    { $set: { lockedUntil: new Date(now + ms), failedPinAttempts: 0, pinLocks: locks + 1, lastPinLockAt: new Date(now) } }
  );
  if (!r.matchedCount) return lockMsLeft(doc);
  sendPushToPhone(cust.phone, '🔒 Wrong PIN tries on your account',
    `Someone got your PIN or security answer wrong ${PIN_MAX_ATTEMPTS} times, so signing in is locked for ${waitText(ms)}. If it wasn't you, your money is still safe. If it keeps happening, tell the shop.`);
  return ms;
}

// Checks a PIN or recovery answer. The try is taken BEFORE the slow hash check,
// in one atomic step, so any number of guesses sent together still only get
// five. A right answer gives the tries back.
//   { ok: true }
//   { ok: false, refused, locked, attemptsLeft, retryAfterSec }
// refused = the account was already locked and nothing was checked.
async function checkSecret(cust, plain, hash) {
  const refuse = (ms) => ({ ok: false, refused: true, locked: true, attemptsLeft: 0, retryAfterSec: Math.ceil((ms || PIN_LOCK_MS) / 1000) });
  const lockLeft = lockMsLeft(cust);
  if (lockLeft > 0) return refuse(lockLeft);
  const now = new Date();
  const triesLeft = [{ failedPinAttempts: null }, { failedPinAttempts: { $lt: PIN_MAX_ATTEMPTS } }];
  const notLocked = [{ lockedUntil: null }, { lockedUntil: { $lte: now } }];
  const r = await col.customers.findOneAndUpdate(
    { _id: cust._id, $or: triesLeft.flatMap(a => notLocked.map(b => ({ ...a, ...b }))) },
    { $inc: { failedPinAttempts: 1 } },
    { returnDocument: 'after' }
  );
  const taken = r && r.value !== undefined ? r.value : r;
  if (!taken) return refuse(await lockIfSpent(cust)); // also covers a restart between the last try and its lock
  const attempts = taken.failedPinAttempts;
  if (await verifySecret(plain, hash)) { await clearAttempts(cust); return { ok: true }; }
  const last = attempts >= PIN_MAX_ATTEMPTS;
  const lockMs = last ? (await lockIfSpent(cust)) || PIN_LOCK_MS : 0;
  return { ok: false, refused: false, locked: last, attemptsLeft: Math.max(0, PIN_MAX_ATTEMPTS - attempts), retryAfterSec: Math.ceil(lockMs / 1000) };
}
const lockedMessage = (r) => `Too many wrong tries. Try again in ${waitText(r.retryAfterSec * 1000)}.`;
const triesLeftText = (r) => `${r.attemptsLeft} ${r.attemptsLeft === 1 ? 'try' : 'tries'} left.`;

// Clear the counter + any lock after a correct PIN/answer.
async function clearAttempts(cust) {
  try { await col.customers.updateOne({ _id: cust._id }, { $set: { failedPinAttempts: 0 }, $unset: { lockedUntil: '', pinLocks: '', lastPinLockAt: '' } }); } catch (e) { /* non-fatal */ }
}

module.exports = {
  PIN_MAX_ATTEMPTS, PIN_LOCK_MS,
  isValidPin, isWeakPin, WEAK_PIN_ERROR, normalizeAnswer, hashSecret, verifySecret,
  lockMsLeft, checkSecret, lockedMessage, triesLeftText
};
