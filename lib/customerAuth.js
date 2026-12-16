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

const PIN_RE = /^\d{4,6}$/;           // 4–6 digit PIN, M-Pesa style
const PIN_MAX_ATTEMPTS = 5;           // wrong tries before the account locks
const PIN_LOCK_MS = 15 * 60 * 1000;   // 15-minute lock after too many wrong tries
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

// Locks the account once its tries are used up. Safe to call twice.
const lockIfSpent = (cust) => col.customers.updateOne(
  { _id: cust._id, failedPinAttempts: { $gte: PIN_MAX_ATTEMPTS } },
  { $set: { lockedUntil: new Date(Date.now() + PIN_LOCK_MS), failedPinAttempts: 0 } }
);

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
  if (!taken) {
    await lockIfSpent(cust); // also covers a restart between the last try and its lock
    return refuse(lockMsLeft(await col.customers.findOne({ _id: cust._id })));
  }
  const attempts = taken.failedPinAttempts;
  const last = attempts >= PIN_MAX_ATTEMPTS;
  if (last) await lockIfSpent(cust);
  if (await verifySecret(plain, hash)) { await clearAttempts(cust); return { ok: true }; }
  return { ok: false, refused: false, locked: last, attemptsLeft: Math.max(0, PIN_MAX_ATTEMPTS - attempts), retryAfterSec: last ? Math.ceil(PIN_LOCK_MS / 1000) : 0 };
}
const lockedMessage = (r) => `Too many wrong tries. Try again in ${Math.ceil(r.retryAfterSec / 60)} min.`;
const triesLeftText = (r) => `${r.attemptsLeft} ${r.attemptsLeft === 1 ? 'try' : 'tries'} left.`;

// Clear the counter + any lock after a correct PIN/answer.
async function clearAttempts(cust) {
  try { await col.customers.updateOne({ _id: cust._id }, { $set: { failedPinAttempts: 0 }, $unset: { lockedUntil: '' } }); } catch (e) { /* non-fatal */ }
}

module.exports = {
  PIN_MAX_ATTEMPTS, PIN_LOCK_MS,
  isValidPin, isWeakPin, WEAK_PIN_ERROR, normalizeAnswer, hashSecret, verifySecret,
  lockMsLeft, checkSecret, lockedMessage, triesLeftText
};
