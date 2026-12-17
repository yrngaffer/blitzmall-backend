// Nightly closing report: the day's sales, payments, profit, orders, stock
// and anything that needs the owner's attention — pushed to the owner's phone
// (and SMS'd if a number is set) at the time chosen in HQ → Records.
const { col } = require('./db');
const { getSetting } = require('./settings');
const { sendPushToOwners } = require('./notifications');
const { sendSms, smsConfigured } = require('./sms');
const { costMap, keptQty, liveSales, orderProfit, splitExpenses } = require('./reports');

const { round2, sumMoney, toCents, fromCents } = require('./money');
const LOW_STOCK = 5;
const pad = (n) => String(n).padStart(2, '0');
// Calendar date in shop time (the process TZ is pinned to Africa/Nairobi).
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayBounds = (dateStr) => {
  const start = dateStr ? new Date(`${dateStr}T00:00:00`) : new Date();
  if (!dateStr) start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setDate(start.getDate() + 1);
  return { start, end };
};

async function buildDailyReport(dateStr) {
  const { start, end } = dayBounds(dateStr);
  const range = { createdAt: { $gte: start, $lt: end } };
  const [allSales, orders, expenses, products, topUps, invoicesWaiting, refundsDue] = await Promise.all([
    col.sales.find(range).toArray(),
    col.orders.find(range).toArray(),
    col.expenses.find(range).toArray(),
    col.products.find().toArray(),
    col.redemptions.find({ type: 'wallet_topup', redeemedAt: { $gte: start, $lt: end } }).toArray(),
    col.tax_invoices ? col.tax_invoices.countDocuments({ status: { $in: ['pending', 'failed', 'not_connected'] } }) : 0,
    col.orders.find({ refundStatus: 'due' }).toArray()
  ]);
  const sales = liveSales(allSales);
  const live = orders.filter(o => o.status !== 'cancelled');
  const costById = costMap(products);
  // Accumulated in whole cents; converted back to shillings once below.
  let revenue = 0, profit = 0, cash = 0, mpesa = 0, airtel = 0;
  const c = toCents;
  for (const s of sales) {
    revenue += c(s.total); profit += c(s.profit);
    if (s.paymentMethod === 'cash') cash += c(s.total);
    else if (s.paymentMethod === 'mpesa') mpesa += c(s.total);
    else if (s.paymentMethod === 'airtel') airtel += c(s.total);
    else if (s.paymentMethod === 'split') { cash += c(s.cashPart); mpesa += c(s.mpesaPart); }
  }
  for (const o of live) {
    revenue += c(o.totalPrice);
    profit += c(orderProfit(o, costById));
    if (o.paymentMethod === 'mpesa') mpesa += c(o.totalPrice); else cash += c(o.totalPrice);
  }
  [revenue, profit, cash, mpesa, airtel] = [revenue, profit, cash, mpesa, airtel].map(fromCents);
  const { expenses: expenseTotal, stockPaid } = splitExpenses(expenses);
  const units = {};
  for (const s of sales) {
    for (const it of s.items || []) {
      const kept = keptQty(it);
      if (kept > 0) units[it.name] = (units[it.name] || 0) + kept;
    }
  }
  for (const o of live) for (const it of o.items || []) units[it.name] = (units[it.name] || 0) + (it.quantity || 0);
  return {
    date: dateKey(start),
    revenue: round2(revenue), profit: round2(profit), expenses: round2(expenseTotal), stockPaid, net: fromCents(c(profit) - c(expenseTotal)),
    cash: round2(cash), mpesa: round2(mpesa), airtel: round2(airtel), count: sales.length + live.length,
    orderCount: live.length,
    pendingOrders: live.filter(o => o.status === 'pending').length,
    cancelledOrders: orders.length - live.length,
    walletTopUps: round2(topUps.reduce((s, r) => s + (r.rewardValue || 0), 0)),
    refundsDue: refundsDue.length,
    refundsDueAmount: sumMoney(refundsDue, o => o.refundDue),
    outOfStock: products.filter(p => typeof p.stock === 'number' && p.stock <= 0).length,
    lowStock: products.filter(p => typeof p.stock === 'number' && p.stock > 0 && p.stock < LOW_STOCK).length,
    topItems: Object.entries(units).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, qty]) => ({ name, qty: round2(qty) })),
    taxInvoicesWaiting: invoicesWaiting || 0,
    generatedAt: new Date()
  };
}

const money = (n) => 'KES ' + Math.round(n || 0).toLocaleString('en-KE');
function reportText(r) {
  const lines = [
    `BlitzMall closing report ${r.date}`,
    `Sales: ${money(r.revenue)} (${r.count} txns) — cash ${money(r.cash)}, M-Pesa ${money(r.mpesa)}${r.airtel ? `, Airtel ${money(r.airtel)}` : ''}`,
    `Profit ${money(r.profit)} − expenses ${money(r.expenses)} = net ${money(r.net)}`,
    `Online orders: ${r.orderCount}${r.pendingOrders ? `, ${r.pendingOrders} still pending` : ''}`
  ];
  if (r.stockPaid) lines.push(`Paid for stock: ${money(r.stockPaid)} (not taken off net)`);
  if (r.walletTopUps) lines.push(`Wallet top-ups: ${money(r.walletTopUps)}`);
  if (r.topItems.length) lines.push('Top: ' + r.topItems.map(t => `${t.name} ×${t.qty}`).join(', '));
  if (r.outOfStock || r.lowStock) lines.push(`Stock: ${r.outOfStock} out, ${r.lowStock} low`);
  if (r.refundsDue) lines.push(`Refunds due: ${r.refundsDue} (${money(r.refundsDueAmount)})`);
  if (r.taxInvoicesWaiting) lines.push(`Tax invoices not yet sent to KRA: ${r.taxInvoicesWaiting}`);
  return lines.join('\n');
}

async function sendDailyReport(dateStr, { late = false } = {}) {
  const report = await buildDailyReport(dateStr);
  const text = reportText(report);
  const r = await col.daily_reports.updateOne({ _id: report.date }, { $set: { ...report, text } });
  if (!r.matchedCount) await col.daily_reports.insertOne({ _id: report.date, ...report, text });
  const push = await sendPushToOwners(`📊 Closing report ${report.date}${late ? ' (late)' : ''}`, `Sales ${money(report.revenue)} · net ${money(report.net)} · ${report.orderCount} online orders`);
  let sms = false;
  const s = await getSetting('dailyReport');
  if (s.smsTo && smsConfigured()) sms = await sendSms(s.smsTo, text);
  return { report, text, pushed: push.sent || 0, sms };
}

// Atomically moves the "last sent" marker to `date` (filter decides when that
// is allowed). True only for the one caller that moved it.
async function claimReportDate(filter, date, now) {
  let claimed = null;
  try {
    const r = await col.shop_settings.findOneAndUpdate(
      { _id: 'dailyReport_lastSent', ...filter },
      { $set: { date, at: now } },
      { upsert: true, returnDocument: 'after' }
    );
    claimed = r && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r;
  } catch (e) { if (e && e.code === 11000) return false; throw e; }
  return !!claimed && claimed.date === date;
}

// Sending failed after the claim: put the marker back so the next tick retries.
async function releaseReportDate(date, prev) {
  try {
    if (prev && prev.date) await col.shop_settings.updateOne({ _id: 'dailyReport_lastSent', date }, { $set: { date: prev.date, at: prev.at || null } });
    else await col.shop_settings.deleteOne({ _id: 'dailyReport_lastSent', date });
  } catch (e) { console.error('Daily report claim release failed:', e.message); }
}

// Called every minute (lib/scheduler.js): sends today's report once, at the
// owner's chosen time. The claim is atomic, so two server instances never both
// send it. If the server was asleep at last night's send time (free hosting),
// yesterday's report goes out the next morning instead, marked "(late)".
async function dailyReportTick(now = new Date()) {
  try {
    if (!col.shop_settings) return;
    const s = await getSetting('dailyReport');
    if (!s.enabled) return;
    const today = dateKey(now);
    const prev = await col.shop_settings.findOne({ _id: 'dailyReport_lastSent' });
    if (`${pad(now.getHours())}:${pad(now.getMinutes())}` < (s.sendAt || '21:00')) {
      // Catch-up: only when reports were sent before and yesterday's never was.
      const y = new Date(now); y.setDate(now.getDate() - 1);
      const yesterday = dateKey(y);
      if (!prev || !prev.date || !(String(prev.date) < yesterday)) return;
      if (!(await claimReportDate({ date: { $lt: yesterday } }, yesterday, now))) return;
      try { await sendDailyReport(yesterday, { late: true }); }
      catch (e) { await releaseReportDate(yesterday, prev); throw e; }
      console.log('📊 Late closing report sent for', yesterday);
      return;
    }
    if (prev && prev.date === today) return;
    if (!(await claimReportDate({ date: { $ne: today } }, today, now))) return;
    try { await sendDailyReport(today); }
    catch (e) { await releaseReportDate(today, prev); throw e; }
    console.log('📊 Daily closing report sent for', today);
  } catch (e) { console.error('Daily report failed:', e.message); }
}

module.exports = { buildDailyReport, reportText, sendDailyReport, dailyReportTick, dateKey };
