// Customer accounts and referral codes.
const crypto = require('crypto');
const { col } = require('./db');
const { REFEREE_BONUS_POINTS, REFERRAL_MIN_ORDER, REFERRER_BONUS_POINTS, addLoyaltyPoints } = require('./loyalty');
const { ensureCard } = require('./returns');
const { sendPushToPhone } = require('./notifications');
const { cleanPhone, phoneForms } = require('./util');

// Referral codes are random (BM + 6 chars). They used to be the phone number
// itself, which meant every shared invite leaked the sharer's account key.
// Old phone-number codes still credit the referrer (harmless now that a phone
// number alone no longer opens an account).
const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const genReferralCode = () => 'BM' + Array.from(crypto.randomBytes(6), b => REFERRAL_ALPHABET[b % REFERRAL_ALPHABET.length]).join('');
async function ensureReferralCode(cust) {
  if (!cust) return null;
  if (cust.referralCode) return cust.referralCode;
  for (let i = 0; i < 5; i++) {
    const code = genReferralCode();
    if (await col.customers.findOne({ referralCode: code })) continue;
    await col.customers.updateOne({ phone: cust.phone }, { $set: { referralCode: code } });
    return code;
  }
  return null;
}
async function findReferrer(raw) {
  const text = String(raw || '').trim().toUpperCase();
  if (!text) return null;
  if (/^BM[A-Z0-9]{6}$/.test(text)) return col.customers.findOne({ referralCode: text });
  const digits = cleanPhone(text);
  return digits ? col.customers.findOne({ phone: digits }) : null;
}

// The account a typed number belongs to. One number written another way (+254…
// for 07…) must lead to the account it already has, never to a second one: the
// second could read the first one's messages. An account with a PIN wins, then
// the number exactly as typed. With no account yet it is the way the shop already
// wrote the number (points, orders, a debt), else plain 07….
async function accountPhone(phone) {
  const forms = [phone, ...phoneForms(phone)];
  const found = await col.customers.find({ phone: { $in: forms } }).toArray();
  if (!found.length) {
    const held = (await heldAtShop(forms)).map(d => d.phone || d.customerId || d.customerPhone);
    return held.includes(phone) ? phone : held[0] || phoneForms(phone)[0];
  }
  const exact = (c) => c.phone === phone;
  const real = found.filter(c => c.pinHash || c.securityAnswerHash);
  return (real.find(exact) || real[0] || found.find(exact) || found[0]).phone;
}

// What this number already holds at the shop without an app account: points and
// wallet cash from till sales and returns, goods being paid for bit by bit, and
// old orders (with a home address), debts and receipts. Signing up would hand it
// all over, so the owner has to approve it first.
const SIGNUP_APPROVAL_MS = 60 * 60 * 1000;
const cardHasValue = (c) => (c.points || 0) > 0 || (c.walletBalance || 0) > 0;
const heldAtShop = async (phones) => {
  const at = { $in: phones };
  const [cards, ...held] = await Promise.all([
    col.loyalty.find({ phone: at }).toArray(),
    col.layaways.findOne({ phone: at, status: { $in: ['active', 'paid'] } }),
    col.orders.findOne({ customerId: at }),
    col.credit.findOne({ phone: at }),
    col.sales.findOne({ customerPhone: at })
  ]);
  return [...cards.filter(cardHasValue), ...held.filter(Boolean)];
};
async function shopValue(phone) {
  const [cards, held] = await Promise.all([col.loyalty.find({ phone }).toArray(), heldAtShop([phone])]);
  const until = Math.max(0, ...cards.map(c => (c.signupAllowedUntil ? new Date(c.signupAllowedUntil).getTime() : 0)));
  return {
    hasValue: held.length > 0,
    signupApproved: until > Date.now(),
    signupAllowedUntil: until > Date.now() ? new Date(until) : null
  };
}
async function approveSignup(phone) {
  await ensureCard(phone);
  const until = new Date(Date.now() + SIGNUP_APPROVAL_MS);
  await col.loyalty.updateMany({ phone }, { $set: { signupAllowedUntil: until } });
  return until;
}
const clearSignupApproval = (phone) => col.loyalty.updateMany({ phone }, { $unset: { signupAllowedUntil: '' } });

// Shared account creation (referral-aware). A first sign-in only reaches this
// AFTER the OTP was verified, so referral bonuses are only ever awarded to
// phone-verified accounts. Idempotent: if the account already exists (race),
// it just refreshes the name/lastLogin instead of creating a duplicate.
async function createCustomerAccount(name, phoneClean, referralCodeRaw) {
  const existingCust = await col.customers.findOne({ phone: phoneClean });
  if (existingCust) {
    await col.customers.updateOne(
      { phone: phoneClean },
      { $set: { name: (name || existingCust.name || '').trim(), lastLoginAt: new Date(), phoneVerifiedAt: new Date() } }
    );
    return { existing: true, referralBonus: 0 };
  }
  const newCust = {
    phone: phoneClean, name: (name || '').trim(),
    createdAt: new Date(), lastLoginAt: new Date(), phoneVerifiedAt: new Date(),
    orderCount: 0, totalSpent: 0, tokenVersion: 0, referralCode: genReferralCode()
  };
  // Record WHO referred this shopper, but award NO points yet. Sign-in no longer
  // proves phone ownership (SMS OTP was removed), so paying out referral points
  // here would let anyone mint wallet cash by enrolling fake numbers with their
  // own code. The bonus is credited later, once this account completes its first
  // DELIVERED order (creditReferralFirstOrder) — a milestone a fake account can't
  // cheaply fake.
  try {
    const referrer = await findReferrer(referralCodeRaw);
    if (referrer && referrer.phone !== phoneClean && !(Array.isArray(referrer.referrals) && referrer.referrals.includes(phoneClean))) {
      newCust.referredBy = referrer.phone;
    }
  } catch (e) { console.error('Referral lookup failed:', e); }
  await col.customers.insertOne(newCust);
  return { existing: false, referralBonus: 0 };
}

// Credits the referral bonus to BOTH sides once a referred shopper completes a
// real (delivered) order — the farm-proof milestone that replaces the old
// award-at-sign-up. Idempotent: the `referralCredited` flag makes it pay once.
// `orderValue` (what they paid for the goods) must reach REFERRAL_MIN_ORDER, or
// the bonus would be worth more than a token order; a smaller order doesn't use
// the bonus up, so a later bigger one still earns it.
async function creditReferralFirstOrder(phone, orderValue) {
  try {
    if (!(orderValue >= REFERRAL_MIN_ORDER)) return 0;
    const cust = await col.customers.findOne({ phone });
    if (!cust || !cust.referredBy || cust.referralCredited) return 0;
    // Atomic claim so two concurrent deliveries can't double-credit.
    const claim = await col.customers.updateOne(
      { phone, referralCredited: { $ne: true }, referredBy: { $exists: true } },
      { $set: { referralCredited: true } }
    );
    if (!claim.modifiedCount) return 0;
    await addLoyaltyPoints(cust.referredBy, REFERRER_BONUS_POINTS);
    await col.customers.updateOne(
      { phone: cust.referredBy },
      { $addToSet: { referrals: phone }, $inc: { referralCount: 1 } }
    );
    sendPushToPhone(cust.referredBy, '🎁 Referral bonus!', `You earned ${REFERRER_BONUS_POINTS} bonus points — a friend you referred just got their first order of KES ${REFERRAL_MIN_ORDER} or more!`);
    await addLoyaltyPoints(phone, REFEREE_BONUS_POINTS);
    sendPushToPhone(phone, '🎉 Welcome bonus!', `You got ${REFEREE_BONUS_POINTS} bonus points from your referral code!`);
    return REFEREE_BONUS_POINTS;
  } catch (e) { console.error('creditReferralFirstOrder failed:', e); return 0; }
}

module.exports = { REFERRAL_ALPHABET, genReferralCode, ensureReferralCode, findReferrer, accountPhone, shopValue, approveSignup, clearSignupApproval, createCustomerAccount, creditReferralFirstOrder };
