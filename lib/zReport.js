// Z-report: end-of-day (or end-of-shift) summary of the till. Takings by
// payment method, returns, voids, lay-by money, the drawer count, expenses,
// online orders and the best sellers. Built from what is in the database at
// the time, so it can be printed again later and come out the same.
const { col } = require('./db');
const { round2, sumMoney, addMoney, subMoney } = require('./money');

const pad = (n) => String(n).padStart(2, '0');
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const inRange = (d, from, to) => d && new Date(d) >= from && new Date(d) < to;
const taken = (s) => s.originalTotal || s.totalPrice || s.total || 0;

function dayRange(dateStr) {
  const from = dateStr ? new Date(`${dateStr}T00:00:00`) : new Date();
  if (!dateStr) from.setHours(0, 0, 0, 0);
  const to = new Date(from); to.setDate(from.getDate() + 1);
  return { from, to };
}

// takings per payment method (a split sale counts its cash and M-Pesa parts)
function byMethod(sales) {
  const m = { cash: 0, mpesa: 0, airtel: 0, card: 0, credit: 0 };
  for (const s of sales) {
    if (s.paymentMethod === 'split') {
      m.cash = addMoney(m.cash, parseFloat(s.cashPart) || 0);
      m.mpesa = addMoney(m.mpesa, parseFloat(s.mpesaPart) || 0);
    } else if (m[s.paymentMethod] !== undefined) {
      m[s.paymentMethod] = addMoney(m[s.paymentMethod], taken(s));
    }
  }
  return m;
}

function topItems(sales, n = 5) {
  const units = {};
  for (const s of sales) for (const it of s.items || []) {
    const left = (Number(it.qty) || 0) - (Number(it.returnedQty) || 0);
    if (left > 0) units[it.name] = round2((units[it.name] || 0) + left);
  }
  return Object.entries(units).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, qty]) => ({ name, qty }));
}

const shiftRow = (sh) => ({
  _id: sh._id, cashierName: sh.cashierName, startTime: sh.startTime, endTime: sh.endTime || null, status: sh.status,
  startingCash: sh.startingCash, expectedCash: sh.expectedCash ?? null, closingCash: sh.closingCash ?? null,
  difference: sh.difference ?? null, cashRefunds: sh.cashRefunds || 0, layawayCashIn: sh.layawayCashIn || 0, layawayCashOut: sh.layawayCashOut || 0
});

// { date } for a whole day, or { shift } (a shift doc) for one cashier's shift.
// branchId limits a day report to one branch.
async function buildZReport({ date, shift, branchId, withProfit = false }) {
  const scope = shift ? 'shift' : 'day';
  const { from, to } = shift
    ? { from: new Date(shift.startTime), to: shift.endTime ? new Date(shift.endTime) : new Date() }
    : dayRange(date);
  const range = { $gte: from, $lt: to };
  const branch = branchId ? { branchId } : {};
  const cashier = shift ? String(shift.cashierId) : null;

  const [allSales, voids, returns, plans, shifts, expenses, orders] = await Promise.all([
    col.sales.find({ createdAt: range, ...branch, ...(cashier ? { cashierUserId: shift.cashierId } : {}) }).toArray(),
    col.voided_sales.find({ voidedAt: range }).toArray(),
    col.sale_returns.find({ createdAt: range, ...branch, ...(cashier ? { cashierUserId: cashier } : {}) }).toArray(),
    col.layaways.find({ updatedAt: { $gte: from } }).toArray(),
    shift ? Promise.resolve([shift]) : col.shifts.find({ startTime: { $lt: to }, $or: [{ endTime: { $gte: from } }, { status: 'open' }], ...branch }).toArray(),
    shift ? Promise.resolve([]) : col.expenses.find({ createdAt: range, ...branch }).toArray(),
    shift ? Promise.resolve([]) : col.orders.find({ createdAt: range }).toArray()
  ]);

  // lay-by collections were paid for earlier, so they're listed, not counted as takings
  const live = allSales.filter(s => !s.refunded);
  const tillSales = live.filter(s => s.paymentMethod !== 'layaway');
  const collected = live.filter(s => s.paymentMethod === 'layaway' && s.channel === 'layaway' && s.layawayNumber);
  const methods = byMethod(tillSales);
  const gross = sumMoney(tillSales, taken);
  const refundsByMethod = { cash: 0, mpesa: 0, wallet: 0 };
  for (const r of returns) refundsByMethod[r.refundMethod] = addMoney(refundsByMethod[r.refundMethod] || 0, r.refund || 0);
  const refunds = sumMoney(returns, r => r.refund);

  const myVoids = voids.filter(v => v.sale && (!cashier || String(v.sale.cashierUserId) === cashier) && (!branchId || v.sale.branchId === branchId));

  const layIn = { cash: 0, mpesa: 0, wallet: 0 };
  let layOut = 0;
  for (const p of plans) {
    for (const pay of p.payments || []) {
      if (!inRange(pay.at, from, to)) continue;
      if (cashier && String(pay.byUserId) !== cashier) continue;
      layIn[pay.method] = addMoney(layIn[pay.method] || 0, pay.amount || 0);
    }
    const rf = p.refund;
    if (rf && inRange(rf.at, from, to) && (!cashier || String(rf.byUserId) === cashier)) layOut = addMoney(layOut, rf.amount || 0);
  }

  const liveOrders = orders.filter(o => o.status !== 'cancelled');
  const times = tillSales.map(s => new Date(s.createdAt).getTime()).sort((a, b) => a - b);

  const report = {
    scope, date: dateKey(from), from, to,
    cashier: shift ? shift.cashierName : null,
    sales: { count: tillSales.length, gross, refunds, net: subMoney(gross, refunds), methods, refundsByMethod },
    discounts: sumMoney(tillSales, s => s.discount || 0),
    voids: { count: myVoids.length, value: sumMoney(myVoids, v => v.sale.total) },
    layaway: { in: layIn, totalIn: sumMoney(Object.values(layIn), x => x), refunded: layOut, collected: collected.length, collectedValue: sumMoney(collected, s => s.total) },
    shifts: shifts.map(shiftRow),
    expenses: { count: expenses.length, total: sumMoney(expenses, e => e.amount) },
    orders: { count: liveOrders.length, value: sumMoney(liveOrders, o => o.totalPrice), cancelled: orders.length - liveOrders.length },
    topItems: topItems(tillSales),
    firstSale: times.length ? new Date(times[0]) : null,
    lastSale: times.length ? new Date(times[times.length - 1]) : null,
    generatedAt: new Date()
  };
  if (withProfit) report.profit = sumMoney(tillSales, s => s.profit);
  return report;
}

const kes = (n) => 'KES ' + (Math.round((n || 0) * 100) / 100).toLocaleString('en-KE');

// plain text for WhatsApp / SMS
function zReportText(r, shopName = 'Blitz Mall') {
  const m = r.sales.methods;
  const lines = [
    `${shopName} Z-report ${r.scope === 'shift' ? `(${r.cashier}'s shift) ` : ''}${r.date}`,
    `Sales: ${r.sales.count} · gross ${kes(r.sales.gross)}`,
    `Cash ${kes(m.cash)} · M-Pesa ${kes(m.mpesa)}${m.airtel ? ` · Airtel ${kes(m.airtel)}` : ''}${m.card ? ` · Card ${kes(m.card)}` : ''}${m.credit ? ` · On account ${kes(m.credit)}` : ''}`
  ];
  if (r.sales.refunds) lines.push(`Returns: ${kes(r.sales.refunds)} · net ${kes(r.sales.net)}`);
  if (r.voids.count) lines.push(`Voids: ${r.voids.count} (${kes(r.voids.value)})`);
  if (r.layaway.totalIn || r.layaway.refunded) lines.push(`Lipa mdogo: in ${kes(r.layaway.totalIn)}${r.layaway.refunded ? `, refunded ${kes(r.layaway.refunded)}` : ''}`);
  for (const s of r.shifts) {
    if (s.status !== 'closed') { lines.push(`${s.cashierName}: shift still open`); continue; }
    const diff = s.difference || 0;
    lines.push(`${s.cashierName}: expected ${kes(s.expectedCash)}, counted ${kes(s.closingCash)}${diff ? ` (${diff > 0 ? 'over' : 'short'} ${kes(Math.abs(diff))})` : ', exact'}`);
  }
  if (r.scope === 'day') {
    if (r.expenses.count) lines.push(`Expenses: ${kes(r.expenses.total)} (${r.expenses.count})`);
    if (r.orders.count) lines.push(`Online orders: ${r.orders.count} (${kes(r.orders.value)})`);
  }
  if (r.profit !== undefined) lines.push(`Profit: ${kes(r.profit)}`);
  if (r.topItems.length) lines.push('Top: ' + r.topItems.map(t => `${t.name} ×${t.qty}`).join(', '));
  return lines.join('\n');
}

module.exports = { buildZReport, zReportText, byMethod, dayRange };
