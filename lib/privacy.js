// Customer data rights under Kenya's Data Protection Act, 2019 (ODPC):
//  • access   — a customer can download everything the shop holds about them;
//  • erasure  — a customer can delete their account. Personal details are
//               removed; sales, orders and tax records the shop must keep (KRA
//               eTIMS, accounts) stay, but no longer name or number the person;
//  • retention — chat logs and message copies are not kept for ever
//               (purgeOldPersonalData, run nightly by lib/scheduler.js).
const crypto = require('crypto');
const { col } = require('./db');
const { round2, sumMoney } = require('./money');
const { rowOutstanding } = require('./credit');
const { JWT_SECRET } = require('./config');
const { phoneForms } = require('./util');

// Days each kind of personal log is kept before the nightly purge removes it.
const RETENTION_DAYS = {
  ai_chats: 365,             // assistant conversations
  notifications_feed: 180,   // in-app notification copies
  whatsapp_inbox: 365,       // messages customers sent the shop
  whatsapp_outbox: 365,      // receipts/updates the shop sent
  site_visits: 90            // visitors to the RedMan website (device, IP, rough place)
};

// A stable stand-in for a deleted customer's phone, so their old sales and
// orders still group together in reports without identifying anyone.
const pseudonym = (phone) => 'deleted-' + crypto.createHmac('sha256', String(JWT_SECRET || 'blitz')).update(String(phone)).digest('hex').slice(0, 12);

const strip = (doc, keys) => { if (!doc) return doc; const out = { ...doc }; for (const k of keys) delete out[k]; return out; };
const list = (c, filter, sort = { createdAt: -1 }, limit = 5000) => (c ? c.find(filter).sort(sort).limit(limit).toArray() : Promise.resolve([]));

// WhatsApp and M-Pesa know a customer only by their 254… number. When another
// account is saved under the same number written another way, nobody can tell
// whose those records are, so neither account may read or delete them.
async function intlNumbers(p) {
  const forms = phoneForms(p);
  const others = await col.customers.find({ phone: { $in: forms } }).toArray();
  if (others.some(c => c.phone !== p)) return [];
  return [...new Set([p, ...forms, ...forms.map(f => '+' + f)])];
}

// Everything held about one customer, for the "Download my data" button.
// Secrets (PIN / security-answer hashes) and the shop's cost prices are left out.
async function exportCustomerData(phone) {
  const p = String(phone);
  const [numbers, account] = await Promise.all([intlNumbers(p), col.customers.findOne({ phone: p })]);
  // Messages from before the account existed may be someone else's: nobody proves
  // by SMS that a number is theirs. The shop can still show those to their writer.
  const since = account && account.createdAt ? { createdAt: { $gte: new Date(account.createdAt) } } : {};
  const [customer, loyalty, orders, sales, credit, wallet, redemptions, coupons, baskets, reviews, chats, devices, feed, waIn, waOut, payments] = await Promise.all([
    account,
    col.loyalty.findOne({ phone: p }),
    list(col.orders, { customerId: p }),
    list(col.sales, { customerPhone: p }),
    list(col.credit, { phone: p }),
    list(col.wallet_transactions, { phone: p }),
    list(col.redemptions, { customerId: p }, { redeemedAt: -1 }),
    list(col.coupons, { ownerPhone: p }),
    list(col.saved_baskets, { customerId: p }),
    list(col.product_reviews, { phone: p }),
    list(col.ai_chats, { phone: p }),
    list(col.notification_tokens, { phone: p }),
    list(col.notifications_feed, { phone: p }),
    list(col.whatsapp_inbox, { from: { $in: numbers }, ...since }),
    list(col.whatsapp_outbox, { to: { $in: numbers }, ...since }),
    col.db ? list(col.db.collection('mpesa_requests'), { $or: [{ walletPhone: p }, { debtPhone: p }, { requestedBy: `customer:${p}` }] }) : []
  ]);
  const [layaways, repeatOrders, returns] = await Promise.all([
    list(col.layaways, { phone: p }),
    list(col.repeat_orders, { phone: p }),
    list(col.sale_returns, { customerPhone: p })
  ]);
  const noCost = (o) => ({ ...o, items: (o.items || []).map(it => strip(it, ['buyingPrice', 'priceVerified'])) });
  return {
    exportedAt: new Date(),
    about: 'Everything Blitz Mall holds about this phone number. Ask the shop if anything is wrong.',
    profile: strip(customer, ['pinHash', 'securityAnswerHash', 'failedPinAttempts', 'lockedUntil', 'pinLocks', 'lastPinLockAt', 'tokenVersion']),
    loyalty,
    orders: orders.map(noCost),
    shopPurchases: sales.map(s => ({ _id: s._id, createdAt: s.createdAt, total: s.total, paymentMethod: s.paymentMethod, items: (s.items || []).map(it => ({ name: it.name, qty: it.qty, price: it.price, lineTotal: it.lineTotal })) })),
    shopCredit: credit,
    walletHistory: wallet,
    rewardsRedeemed: redemptions,
    vouchers: coupons,
    savedBaskets: baskets,
    reviews,
    assistantChats: chats,
    devices: devices.map(d => ({ kind: d.kind || d.role, platform: d.platform, createdAt: d.createdAt, updatedAt: d.updatedAt })),
    notifications: feed,
    whatsappReceived: waIn,
    whatsappSent: waOut,
    mpesaPayments: payments.map(r => strip(r, ['saleDraft'])),
    lipaMdogoMdogo: layaways.map(l => ({ ...strip(l, ['profit']), items: (l.items || []).map(it => strip(it, ['buyingPrice', 'priceVerified'])) })),
    repeatOrders,
    returns: returns.map(r => ({ ...strip(r, ['profit', 'saleCashierUserId', 'cashierUserId']), items: (r.items || []).map(it => strip(it, ['profit'])) }))
  };
}

// What must be settled before an account can be deleted (money both ways, and
// orders still being handled). Returns a list of human-readable reasons.
async function deletionBlockers(phone) {
  const p = String(phone);
  const [loyalty, credit, openOrders] = await Promise.all([
    col.loyalty.findOne({ phone: p }),
    col.credit.find({ phone: p, paid: { $ne: true } }).toArray(),
    col.orders.countDocuments({ customerId: p, status: { $in: ['pending', 'packed', 'on_the_way'] } })
  ]);
  const reasons = [];
  const wallet = round2((loyalty && loyalty.walletBalance) || 0);
  if (wallet > 0) reasons.push(`You still have KES ${wallet} in your wallet — spend it first (wallet cash can't be paid out).`);
  const owed = sumMoney(credit, rowOutstanding);
  if (owed > 0) reasons.push(`You still owe the shop KES ${owed} — please clear it first.`);
  if (openOrders > 0) reasons.push(`You have ${openOrders} order${openOrders === 1 ? '' : 's'} still being handled — wait until ${openOrders === 1 ? 'it is' : 'they are'} delivered or cancelled.`);
  // open lay-by: money paid in and goods set aside
  const openLayaways = col.layaways ? await col.layaways.countDocuments({ phone: p, status: { $in: ['active', 'paid'] } }) : 0;
  if (openLayaways > 0) reasons.push(`You have goods set aside on lipa mdogo mdogo — collect ${openLayaways === 1 ? 'them' : 'all of them'} or ask the shop to cancel first.`);
  return reasons;
}

// Erase a customer: delete what only identifies them, and anonymise the records
// the shop must keep. Idempotent. Returns a summary of what changed.
async function deleteCustomerData(phone, { by = 'customer' } = {}) {
  const p = String(phone);
  const alias = pseudonym(p);
  const numbers = await intlNumbers(p);
  const now = new Date();
  const done = {};
  const run = async (name, fn) => { try { const r = await fn(); done[name] = (r && (r.deletedCount ?? r.modifiedCount)) || 0; } catch (e) { done[name] = 'error: ' + e.message; } };

  // Records that exist only for the customer → deleted.
  await run('customers', () => col.customers.deleteMany({ phone: p }));
  await run('loyalty', () => col.loyalty.deleteMany({ phone: p }));
  await run('saved_baskets', () => col.saved_baskets.deleteMany({ customerId: p }));
  await run('notification_tokens', () => col.notification_tokens.deleteMany({ phone: p }));
  await run('notifications_feed', () => col.notifications_feed.deleteMany({ phone: p }));
  await run('ai_chats', () => col.ai_chats ? col.ai_chats.deleteMany({ phone: p }) : null);
  await run('promo_claims', () => col.promo_claims.deleteMany({ phone: p }));
  await run('promo_cooldowns', () => col.promo_cooldowns.deleteMany({ phone: p }));
  await run('coupons_owned', () => col.coupons.deleteMany({ ownerPhone: p }));
  await run('whatsapp_inbox', () => col.whatsapp_inbox ? col.whatsapp_inbox.deleteMany({ from: { $in: numbers } }) : null);
  await run('whatsapp_outbox', () => col.whatsapp_outbox ? col.whatsapp_outbox.deleteMany({ to: { $in: numbers } }) : null);
  await run('repeat_orders', () => col.repeat_orders ? col.repeat_orders.deleteMany({ phone: p }) : null);

  // Records the shop must keep (accounts, tax, stock history) → anonymised.
  await run('orders', () => col.orders.updateMany({ customerId: p }, {
    $set: { customerId: alias, customerName: 'Deleted customer', deliveryLocation: '', anonymisedAt: now },
    $unset: { gpsCoords: '', gpsAccuracy: '', deliveryArea: '', customerNote: '' }
  }));
  await run('sales', () => col.sales.updateMany({ customerPhone: p }, { $set: { customerPhone: alias, anonymisedAt: now } }));
  await run('credit', () => col.credit.updateMany({ phone: p }, { $set: { phone: alias, customerName: 'Deleted customer', anonymisedAt: now } }));
  await run('wallet_transactions', () => col.wallet_transactions.updateMany({ phone: p }, { $set: { phone: alias } }));
  await run('redemptions', () => col.redemptions.updateMany({ customerId: p }, { $set: { customerId: alias } }));
  // Keep the voucher's use count honest, but under the alias.
  await run('coupons_used', async () => {
    await col.coupons.updateMany({ usedBy: p }, { $push: { usedBy: alias } });
    return col.coupons.updateMany({ usedBy: p }, { $pull: { usedBy: p } });
  });
  await run('product_reviews', () => col.product_reviews.updateMany({ phone: p }, { $set: { phone: alias, name: 'Customer' } }));
  await run('layaways', () => col.layaways ? col.layaways.updateMany({ phone: p }, { $set: { phone: alias, customerName: 'Deleted customer', anonymisedAt: now } }) : null);
  await run('sale_returns', () => col.sale_returns ? col.sale_returns.updateMany({ customerPhone: p }, { $set: { customerPhone: alias, anonymisedAt: now } }) : null);
  if (col.db) {
    await run('mpesa_requests', () => col.db.collection('mpesa_requests').updateMany(
      { $or: [{ walletPhone: p }, { debtPhone: p }, { requestedBy: `customer:${p}` }, { phone: { $in: numbers } }] },
      { $set: { phone: alias, walletPhone: alias, debtPhone: alias, requestedBy: 'deleted customer' } }
    ));
  }
  try {
    await col.audit_logs.insertOne({ action: 'customer_data_deleted', details: `Customer ${alias} erased their account (${by})`, user: by, timestamp: now, createdAt: now });
  } catch (e) {}
  return { alias, done };
}

// Nightly: drop personal logs older than their retention period.
async function purgeOldPersonalData(now = new Date()) {
  const out = {};
  for (const [name, days] of Object.entries(RETENTION_DAYS)) {
    if (!col[name]) continue;
    try {
      const r = await col[name].deleteMany({ createdAt: { $lt: new Date(now.getTime() - days * 86400000) } });
      out[name] = (r && r.deletedCount) || 0;
    } catch (e) { out[name] = 'error'; }
  }
  return out;
}

module.exports = { RETENTION_DAYS, pseudonym, exportCustomerData, deletionBlockers, deleteCustomerData, purgeOldPersonalData };
