// Rate limiters (per-IP / per-phone caps for every sensitive endpoint).
const { rateLimit: makeLimiter } = require('express-rate-limit');
const { IS_TEST } = require('./config');
const { cleanPhone } = require('./util');
const { visitorKey } = require('./visitorIp');

// Every limit counts by the visitor's own address unless it sets its own key.
const rateLimit = (options) => makeLimiter({ keyGenerator: visitorKey, ...options });

// Endpoints the global budget skips: they have their own limiters (or are a
// trivial health ping). The PC feed poller, push (re)registration and the
// keep-awake ping would otherwise eat a shop Wi-Fi's shared 200/15min budget
// and start failing real requests from every device behind the same IP.
const GLOBAL_LIMIT_SKIP = new Set([
  '/api/notifications/feed', '/api/notifications/register', '/api/notifications/unregister',
  '/api/notifications/test', '/api/health'
]);

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // Lift the per-IP cap under Jest too (see IS_TEST note above): the whole
  // suite shares one IP and one cached server instance, so the global budget
  // is exhausted mid-suite and later tests get a bare 429 with no body fields.
  // Production: every device in the shop (till, owner's phone, shoppers on the
  // shop Wi-Fi) reaches the server from ONE public IP, and an open HQ screen
  // alone polls ~125 times per 15 min — the old cap of 200 locked the whole
  // shop out with "Too many requests" on a busy day. The sensitive routes keep
  // their own tight limiters below (sign-in, orders, M-Pesa, promos, reviews).
  max: IS_TEST ? 100000 : 1500, // ~100 requests/min per IP
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => GLOBAL_LIMIT_SKIP.has(String(req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '')),
});

// Staff sign-in only. Shoppers have their own counts below, so a busy day on the
// shop Wi-Fi can't lock the till staff out.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: IS_TEST ? 1000 : 20, // Strict limit for auth routes
  standardHeaders: true,
  legacyHeaders: false,
});

// ---- Shopper sign-in ----
// Everyone on the shop Wi-Fi, and many phones on one mobile network, share one
// address. Each step has its own count, and a correct PIN doesn't use up a try.
// Guessing one account's PIN is stopped by that account's own 5-try lock.
const shopperLimiter = (max, more = {}) => rateLimit({
  windowMs: 15 * 60 * 1000,
  max: IS_TEST ? 1000 : max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many tries from this network. Please wait a few minutes, then try again.' },
  ...more
});
const phoneCheckLimiter = shopperLimiter(60); // "does this number have a PIN?", asked before every sign-in
const signInLimiter = shopperLimiter(20, { skipSuccessfulRequests: true });
const signUpLimiter = shopperLimiter(20);
const recoverLimiter = shopperLimiter(20);
// My data and Delete account: signed in already, so counted per shopper.
const accountLimiter = shopperLimiter(20, { keyGenerator: (req) => req.customerPhone || visitorKey(req) });

// ---- Anti-abuse limiters for the money/value endpoints ----
// Spinning/scratching is free money if spammed — one promo attempt per 10
// seconds per IP, and wallet conversions are capped per minute so a scripted
// client can't brute-force the conversion repeatedly.
// Under Jest, the whole suite shares one IP and fires requests in bursts, so
// the per-IP caps are lifted (the per-phone/duplicate logic still applies).
// (IS_TEST is hoisted near the top — see above.)
const promosLimiter = rateLimit({
  windowMs: 10 * 1000, // 10 seconds
  max: IS_TEST ? 1000 : 2, // 2 promo attempts per 10s per IP (one tap + one accidental double-tap)
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many promo attempts. Please wait a moment.' }
});
const walletLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: IS_TEST ? 1000 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many wallet operations. Please try again shortly.' }
});
// Tight per-phone guard on placing orders (the 60s duplicate check below also
// applies; this stops a scripted client from spraying orders from many phones).
const orderLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: IS_TEST ? 1000 : 12, // 12 orders/min — plenty for a real shopper, brutal for a bot
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many orders from this device. Please wait a moment.' },
  // Key by the signed-in shopper's phone (so a school/hotel/office sharing one
  // IP never trips the cap), falling back to IP.
  keyGenerator: (req) => req.customerPhone || visitorKey(req)
});

// ---- Rate limiter for public image search endpoint ----
const searchImagesLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // 30 searches per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many image searches. Please wait a moment.', images: [] }
});

// ===== REVIEWS =====
const reviewLimiter = rateLimit({ windowMs: 60 * 1000, max: IS_TEST ? 1000 : 5, standardHeaders: true, legacyHeaders: false });

// ---- M-Pesa ----
// Counted per cashier or shopper, not per address, so people paying at the same
// time on the shop Wi-Fi don't use up each other's tries.
const payer = (req) => {
  if (req.staff) return `staff:${req.staff.userId}`;
  return req.customerPhone ? `customer:${req.customerPhone}` : visitorKey(req);
};
const promptLimiter = (keyGenerator) => rateLimit({
  windowMs: 60 * 1000,
  max: IS_TEST ? 1000 : 6, // a real checkout needs one or two prompts a minute
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many payment requests. Please wait a moment.' },
  keyGenerator
});
const mpesaPushLimiter = promptLimiter(payer);
// One phone can't be flooded with prompts, however many accounts ask for them.
const mpesaPhoneLimiter = promptLimiter((req) => {
  const phone = cleanPhone((req.body && req.body.phone) || req.customerPhone).slice(-9);
  return phone ? `phone:${phone}` : payer(req);
});

// The apps ask every 2s for up to 2 minutes, so each payment has its own count.
const mpesaStatusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: IS_TEST ? 1000 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${visitorKey(req)} ${String(req.params.checkoutRequestId || '').slice(0, 80)}`
});

// Typing an M-Pesa code by hand.
const claimCodeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: IS_TEST ? 1000 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many tries. Please wait a minute, then try the code again.' },
  keyGenerator: payer
});

const aiChatLimiter = rateLimit({ windowMs: 60 * 1000, max: IS_TEST ? 1000 : 30, standardHeaders: true, legacyHeaders: false });

const feedLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60, // one poller every ~20s per device — plenty of headroom
  standardHeaders: true,
  legacyHeaders: false,
});

const notifRegisterLimiter = rateLimit({
  windowMs: 60 * 1000,
  // Lifted under Jest (whole suite shares one IP — see IS_TEST note near the top).
  // 30/min: a shop's Wi-Fi or a carrier NAT puts many phones behind one IP,
  // and every app launch re-registers. Still far too few for token stuffing.
  max: IS_TEST ? 1000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
});

// Voucher checks: enough for a shopper typing a code a few times, too few to
// guess other people's codes.
const couponCheckLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: IS_TEST ? 1000 : 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { valid: false, error: 'Too many voucher checks. Please wait a minute.' }
});

// Product photos: a new phone fetches each one once, and a full shop of phones
// can share one Wi-Fi address.
const photoLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: IS_TEST ? 100000 : 3000,
  standardHeaders: true,
  legacyHeaders: false
});

// Website visitors: a page view plus a few presses.
const siteVisitLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: IS_TEST ? 1000 : 60,
  standardHeaders: true,
  legacyHeaders: false
});

module.exports = {
  globalLimiter, authLimiter, phoneCheckLimiter, signInLimiter, signUpLimiter, recoverLimiter, accountLimiter,
  promosLimiter, walletLimiter, orderLimiter, couponCheckLimiter, reviewLimiter,
  mpesaPushLimiter, mpesaPhoneLimiter, mpesaStatusLimiter, claimCodeLimiter,
  searchImagesLimiter, aiChatLimiter, feedLimiter, notifRegisterLimiter, siteVisitLimiter, photoLimiter
};
