// Till returns. Returned goods go back on the shelf, the refund goes out as
// cash / M-Pesa / wallet and the sale's total and profit are reduced.
// originalTotal stays on the sale and every return is logged in sale_returns.
const { storedLineTotal } = require('./units');
const { round2 } = require('./wallet');
const { col } = require('./db');
const { tierFromPoints } = require('./loyalty');

const REFUND_METHODS = ['cash', 'mpesa', 'wallet'];
// staff can do returns up to 14 days old, older ones need the owner
const RETURN_WINDOW_DAYS = 14;

// requested = [{ index, qty }]. The refund comes from what was actually paid
// for the line, so deals and loose items come out right.
function planReturn(sale, requested) {
  const items = Array.isArray(sale && sale.items) ? sale.items : [];
  if (!Array.isArray(requested) || !requested.length) return { error: 'Pick at least one item to return' };
  const want = new Map();
  for (const r of requested) {
    const index = parseInt(r && r.index, 10);
    const qty = round2(Math.abs(parseFloat(r && r.qty)));
    if (!Number.isInteger(index) || !items[index]) return { error: 'One of the returned items is not on this sale' };
    if (!(qty > 0)) continue;
    want.set(index, round2((want.get(index) || 0) + qty));
  }
  if (!want.size) return { error: 'Enter how many of each item came back' };
  const lines = [];
  for (const [index, qty] of want) {
    const it = items[index];
    const sold = Math.abs(Number(it.qty || it.quantity) || 0);
    const already = Math.abs(Number(it.returnedQty) || 0);
    const left = round2(sold - already);
    if (qty > left + 1e-9) {
      return { error: left > 0 ? `Only ${left} × ${it.name} can still be returned from this sale` : `${it.name} was already returned` };
    }
    const lineTotal = storedLineTotal(it);
    const share = sold > 0 ? qty / sold : 0;
    const refund = round2(lineTotal * share);
    const cost = round2((Number(it.buyingPrice) || 0) * qty);
    lines.push({ index, productId: it.productId || null, name: it.name, unit: it.unit || 'pcs', qty, refund, profit: round2(refund - cost) });
  }
  const refund = round2(lines.reduce((s, l) => s + l.refund, 0));
  const profit = round2(lines.reduce((s, l) => s + l.profit, 0));
  const itemsAfter = items.map((it, i) => (want.has(i) ? { ...it, returnedQty: round2((Number(it.returnedQty) || 0) + want.get(i)) } : it));
  const fullyReturned = itemsAfter.every(it => round2(Math.abs(Number(it.qty || it.quantity) || 0) - (Number(it.returnedQty) || 0)) <= 0);
  return { lines, refund, profit, fullyReturned, itemsAfter };
}

// take back the same share of the points the sale earned
const pointsToReverse = (sale, refund) => {
  const earned = Math.floor(Number(sale && sale.pointsAwarded) || 0);
  const base = Number(sale && (sale.originalTotal ?? sale.total)) || 0;
  if (!(earned > 0) || !(base > 0)) return 0;
  return Math.min(earned, Math.floor(earned * (refund / base) + 1e-9));
};

// wallet refunds need a loyalty card, open one if they don't have it
async function ensureCard(phone) {
  if (await col.loyalty.findOne({ phone })) return;
  try {
    const now = new Date();
    await col.loyalty.insertOne({
      phone, customerName: '', points: 0, totalSpent: 0, walletBalance: 0,
      tier: tierFromPoints(0), createdAt: now, updatedAt: now
    });
  } catch (e) { /* already created */ }
}

module.exports = { REFUND_METHODS, RETURN_WINDOW_DAYS, planReturn, pointsToReverse, ensureCard };
