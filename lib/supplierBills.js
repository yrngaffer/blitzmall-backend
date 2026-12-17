// Supplier bills: goods taken on credit and what is still owed to each supplier.
// A bill comes from receiving a purchase order "on credit" or is added by hand
// (a delivery without a PO). Payments go on the bill and, by default, also into
// expenses so the money out shows in the daily report. It is kept apart from
// running costs there (reports.js splitExpenses) and never lowers net profit.
const { col } = require('./db');
const { round2, subMoney, addMoney, sumMoney } = require('./money');
const { sendPushToOwners } = require('./notifications');

const PAY_METHODS = ['cash', 'mpesa', 'bank'];
const DEFAULT_TERMS_DAYS = 30;

const billBalance = (bill) => Math.max(0, subMoney(bill.amount || 0, bill.paid || 0));
const isOpen = (bill) => bill.status === 'open' && billBalance(bill) > 0;

function dueDateFrom(days, from = new Date()) {
  const d = new Date(from);
  d.setDate(d.getDate() + Math.max(0, Math.min(180, parseInt(days, 10) || 0)));
  d.setHours(23, 59, 0, 0);
  return d;
}

// whole days until due, negative when overdue
function daysToDue(bill, now = new Date()) {
  if (!bill.dueDate) return null;
  const a = new Date(now); a.setHours(0, 0, 0, 0);
  const b = new Date(bill.dueDate); b.setHours(0, 0, 0, 0);
  return Math.round((b - a) / 86400000);
}

async function createBill({ supplierId, supplierName, amount, dueDate, ref, note, purchaseOrderId, poNumber, by, branchId }) {
  const bill = {
    supplierId: supplierId ? String(supplierId) : null,
    supplierName: supplierName || 'Unspecified',
    amount: round2(amount), paid: 0, payments: [],
    dueDate, ref: String(ref || '').slice(0, 60), note: String(note || '').slice(0, 300),
    purchaseOrderId: purchaseOrderId || null, poNumber: poNumber || null,
    status: 'open', createdBy: by, branchId: branchId || null, createdAt: new Date()
  };
  const r = await col.supplier_bills.insertOne(bill);
  return { ...bill, _id: r.insertedId };
}

// per-supplier totals for the "You owe" card
function supplierTotals(bills, now = new Date()) {
  const by = new Map();
  for (const b of bills) {
    if (!isOpen(b)) continue;
    const key = b.supplierId || 'none:' + b.supplierName;
    const row = by.get(key) || { supplierId: b.supplierId, supplierName: b.supplierName, owed: 0, overdue: 0, bills: 0, nextDue: null };
    const bal = billBalance(b);
    row.owed = addMoney(row.owed, bal);
    row.bills += 1;
    const d = daysToDue(b, now);
    if (d !== null && d < 0) row.overdue = addMoney(row.overdue, bal);
    if (b.dueDate && (!row.nextDue || new Date(b.dueDate) < new Date(row.nextDue))) row.nextDue = b.dueDate;
    by.set(key, row);
  }
  return [...by.values()].sort((a, b) => b.overdue - a.overdue || b.owed - a.owed);
}

// Morning push to the owner: bills due today and overdue ones.
async function remindSupplierBills(now = new Date()) {
  const open = await col.supplier_bills.find({ status: 'open' }).toArray();
  const due = open.filter(b => isOpen(b) && daysToDue(b, now) !== null && daysToDue(b, now) <= 0);
  if (!due.length) return 0;
  const total = sumMoney(due, billBalance);
  const overdue = due.filter(b => daysToDue(b, now) < 0).length;
  const names = [...new Set(due.map(b => b.supplierName))].slice(0, 3).join(', ');
  let text = `KES ${total.toLocaleString('en-KE')} to ${names}`;
  if (overdue) text += ` (${overdue} overdue)`;
  sendPushToOwners(`🧾 ${due.length} supplier bill${due.length === 1 ? '' : 's'} due`, text, { tab: 'suppliers' });
  return due.length;
}

module.exports = { PAY_METHODS, DEFAULT_TERMS_DAYS, billBalance, isOpen, dueDateFrom, daysToDue, createBill, supplierTotals, remindSupplierBills };
