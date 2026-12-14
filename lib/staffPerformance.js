// Per-cashier numbers for the Staff tab. Just the maths, the route loads
// the sales, voids, returns and shifts.
const { round2 } = require('./wallet');

// when to flag something
const FLAGS = { voidCount: 3, voidSharePct: 2, overrideSharePct: 10, shortTotal: -200, refundSharePct: 3 };

function staffPerformance({ sales = [], voids = [], returns = [], shifts = [], users = [] }) {
  const rows = new Map();
  const nameByUser = new Map(users.map(u => [String(u._id), u.name || u.username]));
  const idByUsername = new Map(users.map(u => [u.username, String(u._id)]));
  const row = (id, name) => {
    const key = id ? String(id) : `name:${name || 'Unknown'}`;
    if (!rows.has(key)) rows.set(key, {
      key, userId: id ? String(id) : null, name: (id && nameByUser.get(String(id))) || name || 'Unknown',
      sales: 0, revenue: 0, profit: 0, items: 0, overrides: 0, overrideDiscount: 0,
      voidsOnTheirSales: 0, voidValue: 0, voidsDone: 0,
      returnsDone: 0, refundsGiven: 0, cashRefunds: 0, returnsOnTheirSales: 0,
      shifts: 0, hours: 0, overShort: 0, shortShifts: 0
    });
    const r = rows.get(key);
    if (name && r.name === 'Unknown') r.name = name;
    return r;
  };

  for (const s of sales) {
    if (s.refunded) continue;
    const r = row(s.cashierUserId, s.staff);
    r.sales++;
    r.revenue += Number(s.total) || 0;
    r.profit += Number(s.profit) || 0;
    for (const it of (s.items || [])) {
      r.items += Math.max(0, (Number(it.qty || it.quantity) || 0) - (Number(it.returnedQty) || 0));
      if (it.priceOverride) {
        r.overrides++;
        r.overrideDiscount += Math.max(0, (Number(it.priceOverride.catalogPrice) || 0) - (Number(it.price) || 0)) * (Number(it.qty) || 0);
      }
    }
  }
  for (const v of voids) {
    const s = v.sale || {};
    const r = row(s.cashierUserId, s.staff);
    r.voidsOnTheirSales++;
    r.voidValue += Number(s.total) || 0;
    const doerId = idByUsername.get(v.voidedBy);
    if (doerId) row(doerId, v.voidedBy).voidsDone++;
  }
  for (const x of returns) {
    const r = row(x.cashierUserId, x.by);
    r.returnsDone++;
    r.refundsGiven += Number(x.refund) || 0;
    if (x.refundMethod === 'cash') r.cashRefunds += Number(x.refund) || 0;
    if (x.saleCashierUserId || x.saleCashier) row(x.saleCashierUserId, x.saleCashier).returnsOnTheirSales++;
  }
  for (const sh of shifts) {
    if (sh.status !== 'closed') continue;
    const r = row(sh.cashierId, sh.cashierName);
    r.shifts++;
    if (sh.startTime && sh.endTime) r.hours += Math.max(0, (new Date(sh.endTime) - new Date(sh.startTime)) / 3600000);
    const d = Number(sh.difference) || 0;
    r.overShort += d;
    if (d < -10) r.shortShifts++;
  }

  const list = [...rows.values()].map(r => {
    const out = { ...r };
    for (const k of ['revenue', 'profit', 'items', 'overrideDiscount', 'voidValue', 'refundsGiven', 'cashRefunds', 'overShort']) out[k] = round2(r[k]);
    out.hours = round2(r.hours);
    out.avgBasket = r.sales ? round2(r.revenue / r.sales) : 0;
    out.salesPerHour = r.hours >= 0.5 ? round2(r.revenue / r.hours) : null;
    out.marginPct = r.revenue > 0 ? round2((r.profit / r.revenue) * 100) : null;
    const flags = [];
    const pctOfRevenue = (v) => (r.revenue > 0 ? (v / r.revenue) * 100 : 0);
    const voids = r.voidsOnTheirSales;
    if (voids >= FLAGS.voidCount || (voids > 0 && pctOfRevenue(r.voidValue) >= FLAGS.voidSharePct)) {
      flags.push(`${voids} void${voids === 1 ? '' : 's'} (KES ${round2(r.voidValue)})`);
    }
    if (r.sales >= 5 && (r.overrides / r.sales) * 100 >= FLAGS.overrideSharePct) {
      flags.push(`${r.overrides} price cut${r.overrides === 1 ? '' : 's'} below shelf (KES ${round2(r.overrideDiscount)} off)`);
    }
    if (r.overShort <= FLAGS.shortTotal) flags.push(`Cash short KES ${Math.abs(round2(r.overShort))} over ${r.shortShifts} shift${r.shortShifts === 1 ? '' : 's'}`);
    if (r.revenue > 0 && pctOfRevenue(r.refundsGiven) >= FLAGS.refundSharePct) {
      flags.push(`Refunds KES ${round2(r.refundsGiven)} (${round2(pctOfRevenue(r.refundsGiven))}% of sales)`);
    }
    out.flags = flags;
    return out;
  }).filter(r => r.sales || r.shifts || r.returnsDone || r.voidsOnTheirSales || r.voidsDone);
  list.sort((a, b) => b.revenue - a.revenue);

  const team = list.reduce((t, r) => ({
    sales: t.sales + r.sales, revenue: round2(t.revenue + r.revenue), profit: round2(t.profit + r.profit),
    voids: t.voids + r.voidsOnTheirSales, refunds: round2(t.refunds + r.refundsGiven), overShort: round2(t.overShort + r.overShort), hours: round2(t.hours + r.hours)
  }), { sales: 0, revenue: 0, profit: 0, voids: 0, refunds: 0, overShort: 0, hours: 0 });
  return { team, staff: list };
}

module.exports = { FLAGS, staffPerformance };
