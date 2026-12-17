// Tax invoices for KRA eTIMS.
//
// What this does today: when Tax is switched on (Admin → Tax), every till sale
// and every delivered online order gets a sequentially numbered tax invoice
// with a VAT breakdown per tax category, and refunds/voids get a credit note.
// Tax is on what the customer paid for the goods, after vouchers and combo deals
// (wallet cash is a way of paying, so it doesn't lower the sale).
// Invoices wait in a queue (status "pending") until they are accepted by KRA.
//
// What still needs the shop's KRA onboarding: actually transmitting the
// invoices. eTIMS works through a KRA-certified VSCU/OSCU integration that is
// issued to the business (TIN + branch + device serial) during onboarding.
// Once you have it, set ETIMS_VSCU_URL (and ETIMS_VSCU_KEY if your integrator
// uses one) and check `toVscuPayload` against the field spec KRA/your
// integrator gives you — the mapping below follows the published VSCU sales
// fields but must be verified before going live.
const { ObjectId } = require('mongodb');
const { col } = require('./db');
const { getSetting } = require('./settings');
const { round2, toCents, fromCents } = require('./money');
const { storedLineTotal } = require('./units');

// KRA eTIMS tax type codes.
const TAX_CATEGORIES = {
  A: { label: 'Exempt', rate: 0 },
  B: { label: 'VAT 16%', rate: 16 },
  C: { label: 'Zero-rated', rate: 0 },
  D: { label: 'Non-VAT', rate: 0 },
  E: { label: 'VAT 8%', rate: 8 }
};
const vscuUrl = () => process.env.ETIMS_VSCU_URL || '';

async function nextInvoiceNo() {
  const r = await col.counters.findOneAndUpdate({ _id: 'tax_invoice' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  const doc = r && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r;
  return doc.seq;
}

// Shares whole cents out in proportion to the weights. Always adds up exactly,
// and no share is bigger than its weight.
function shareOut(cents, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const amount = Math.min(cents, sum);
  if (!(amount > 0)) return weights.map(() => 0);
  const exact = weights.map(w => amount * w / sum);
  const out = exact.map(Math.floor);
  let left = amount - out.reduce((a, b) => a + b, 0);
  const byFraction = exact.map((x, i) => i).sort((a, b) => (exact[b] - out[b]) - (exact[a] - out[a]));
  for (const i of byFraction) if (left > 0) { out[i] += 1; left -= 1; }
  return out;
}

// The discount on each line of an online order. It matters which goods get it:
// a combo of VAT goods must not lower the sale of exempt goods in the basket. A
// combo counts against its own goods, a voucher against everything.
function orderLineDiscounts(order) {
  const lines = order.items || [];
  const left = lines.map(l => toCents(storedLineTotal(l)));
  const off = lines.map(() => 0);
  const take = (shares) => shares.forEach((c, i) => { off[i] += c; left[i] -= c; });
  const combos = (order.bundlesApplied || []).filter(b => b && b.savings > 0 && Array.isArray(b.items));
  shareOut(toCents(order.bundleSavings), combos.map(b => toCents(b.savings))).forEach((saved, n) => {
    const units = new Map(combos[n].items.map(x => [String(x.productId), x.qty * combos[n].sets]));
    take(shareOut(saved, lines.map((l, i) => Math.min(left[i], toCents((Number(l.price) || 0) * (units.get(String(l._id || l.productId)) || 0))))));
  });
  // The voucher, and combos on older orders that didn't save which goods were in them.
  take(shareOut(toCents(order.discount) + toCents(order.bundleSavings) - off.reduce((a, b) => a + b, 0), [...left]));
  return off.map(fromCents);
}

// Split each line into taxable amount + tax for its category. Shelf prices
// in Kenya include VAT, so by default tax is carved out of the price.
function taxLines(items, productsById, settings) {
  return items.map(it => {
    const p = productsById.get(String(it.productId || it._id || it.id)) || {};
    const cat = TAX_CATEGORIES[p.taxCategory] ? p.taxCategory : (TAX_CATEGORIES[settings.defaultCategory] ? settings.defaultCategory : 'B');
    const rate = TAX_CATEGORIES[cat].rate;
    const qty = Number(it.qty ?? it.quantity) || 0;
    const off = Math.max(0, Number(it.discount) || 0);
    const total = round2(Math.max(0, (typeof it.lineTotal === 'number' ? it.lineTotal : (Number(it.price) || 0) * qty) - off));
    const taxable = settings.pricesIncludeVat ? round2(total / (1 + rate / 100)) : total;
    const tax = settings.pricesIncludeVat ? round2(total - taxable) : round2(total * rate / 100);
    return { name: String(it.name || 'Item').slice(0, 120), qty, unitPrice: round2(it.price), total: round2(settings.pricesIncludeVat ? total : total + tax), taxCategory: cat, taxRate: rate, taxable, tax,
      ...(off > 0 ? { discount: round2(settings.pricesIncludeVat ? off : off * (1 + rate / 100)) } : {}) };
  });
}

function totalsByCategory(lines) {
  const t = { gross: 0, totalTaxable: 0, totalTax: 0, byCategory: {} };
  for (const l of lines) {
    const c = t.byCategory[l.taxCategory] || (t.byCategory[l.taxCategory] = { taxable: 0, tax: 0, rate: l.taxRate });
    c.taxable = round2(c.taxable + l.taxable); c.tax = round2(c.tax + l.tax);
    t.gross = round2(t.gross + l.total); t.totalTaxable = round2(t.totalTaxable + l.taxable); t.totalTax = round2(t.totalTax + l.tax);
  }
  return t;
}

// Issue (once) the invoice or credit note for a sale/order. Safe to call
// repeatedly — an existing document for the same source+type is returned. A sale
// can have several credit notes, one per return (returnId). A credit note passes
// `lines` taken from its invoice, so it never works the tax out again.
async function issueInvoice({ source, sourceId, items, lines: givenLines, paymentMethod, customerPhone, type = 'invoice', originalInvoiceNo = null, returnId = null }) {
  const settings = await getSetting('tax');
  if (!settings.enabled || !col.tax_invoices) return null;
  const existing = await col.tax_invoices.findOne({ source, sourceId: String(sourceId), type, ...(returnId ? { returnId: String(returnId) } : {}) });
  if (existing) return existing;
  const ids = (items || []).map(i => i.productId || i._id || i.id).filter(id => id && ObjectId.isValid(id)).map(id => new ObjectId(String(id)));
  const products = ids.length ? await col.products.find({ _id: { $in: ids } }).toArray() : [];
  const productsById = new Map(products.map(p => [String(p._id), p]));
  const lines = givenLines || taxLines(items || [], productsById, settings);
  const sign = type === 'credit_note' ? -1 : 1;
  const totals = totalsByCategory(lines);
  const doc = {
    invoiceNo: await nextInvoiceNo(),
    type, source, sourceId: String(sourceId), originalInvoiceNo, ...(returnId ? { returnId: String(returnId) } : {}),
    kraPin: settings.kraPin || '', branchId: settings.branchId || '00', businessName: settings.businessName || '',
    customerPhone: customerPhone || '', paymentMethod: paymentMethod || 'cash',
    lines, sign, ...totals,
    status: vscuUrl() ? 'pending' : 'not_connected',
    attempts: 0, lastError: null, createdAt: new Date()
  };
  await col.tax_invoices.insertOne(doc);
  if (vscuUrl()) submitInvoice(doc).catch(() => {});
  return doc;
}

// Credit note for a refunded/voided sale or a cancelled order that already
// had an invoice.
async function issueCreditNote(source, sourceId) {
  if (!col.tax_invoices) return null;
  const original = await col.tax_invoices.findOne({ source, sourceId: String(sourceId), type: 'invoice' });
  if (!original) return null;
  return issueInvoice({
    source, sourceId, type: 'credit_note', originalInvoiceNo: original.invoiceNo, lines: original.lines,
    paymentMethod: original.paymentMethod, customerPhone: original.customerPhone
  });
}

// Credit note for goods handed back at the till. `returned` says, per line of the
// sale, how many had come back before this return and how many have now:
// [{ index, before, after }]. Each note is the difference between the two, so all
// the notes of a sale add up to its invoice exactly once everything is back.
async function issueReturnNote(saleId, returnId, returned) {
  if (!col.tax_invoices) return null;
  const original = await col.tax_invoices.findOne({ source: 'sale', sourceId: String(saleId), type: 'invoice' });
  if (!original) return null;
  const lines = [];
  for (const { index, before, after } of returned) {
    const l = original.lines[index];
    if (!l || !(l.qty > 0) || !(after > before)) continue;
    const part = (amount) => round2(round2((amount || 0) * Math.min(1, after / l.qty)) - round2((amount || 0) * before / l.qty));
    const total = part(l.total), tax = part(l.tax);
    lines.push({ ...l, qty: round2(after - before), total, tax, taxable: round2(total - tax), ...(l.discount ? { discount: part(l.discount) } : {}) });
  }
  if (!lines.length) return null;
  return issueInvoice({
    source: 'sale', sourceId: saleId, returnId, type: 'credit_note', originalInvoiceNo: original.invoiceNo, lines,
    paymentMethod: original.paymentMethod, customerPhone: original.customerPhone
  });
}

const PAYMENT_CODES = { cash: '01', credit: '02', card: '05', mpesa: '06', airtel: '06', split: '07' };
const ymdhms = (d) => new Date(d).toISOString().replace(/[-:T]/g, '').slice(0, 14);

// VSCU sales payload. VERIFY against the spec you receive at onboarding.
function toVscuPayload(inv) {
  const cat = (c, k) => (inv.byCategory[c] ? inv.byCategory[c][k] : 0);
  return {
    tin: inv.kraPin, bhfId: inv.branchId,
    invcNo: inv.invoiceNo, orgInvcNo: inv.originalInvoiceNo || 0,
    salesTyCd: 'N', rcptTyCd: inv.type === 'credit_note' ? 'R' : 'S',
    pmtTyCd: PAYMENT_CODES[inv.paymentMethod] || '01', salesSttsCd: '02',
    cfmDt: ymdhms(inv.createdAt), salesDt: ymdhms(inv.createdAt).slice(0, 8),
    totItemCnt: inv.lines.length,
    taxblAmtA: cat('A', 'taxable'), taxblAmtB: cat('B', 'taxable'), taxblAmtC: cat('C', 'taxable'), taxblAmtD: cat('D', 'taxable'), taxblAmtE: cat('E', 'taxable'),
    taxRtA: 0, taxRtB: 16, taxRtC: 0, taxRtD: 0, taxRtE: 8,
    taxAmtA: cat('A', 'tax'), taxAmtB: cat('B', 'tax'), taxAmtC: cat('C', 'tax'), taxAmtD: cat('D', 'tax'), taxAmtE: cat('E', 'tax'),
    totTaxblAmt: inv.totalTaxable, totTaxAmt: inv.totalTax, totAmt: inv.gross,
    custTin: '', custNm: inv.customerPhone || '',
    itemList: inv.lines.map((l, i) => ({
      itemSeq: i + 1, itemNm: l.name, qty: l.qty, prc: l.unitPrice, splyAmt: round2(l.total + (l.discount || 0)),
      dcRt: l.discount ? round2(100 * l.discount / (l.total + l.discount)) : 0, dcAmt: l.discount || 0, taxTyCd: l.taxCategory, taxblAmt: l.taxable, taxAmt: l.tax, totAmt: l.total
    }))
  };
}

async function submitInvoice(inv) {
  if (!vscuUrl()) return inv;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.ETIMS_VSCU_KEY) headers['x-api-key'] = process.env.ETIMS_VSCU_KEY;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch(vscuUrl(), { method: 'POST', headers, body: JSON.stringify(toVscuPayload(inv)), signal: ctrl.signal }).finally(() => clearTimeout(t));
    const data = await res.json().catch(() => ({}));
    const ok = res.ok && (data.resultCd === '000' || data.resultCd === 0 || data.success === true);
    await col.tax_invoices.updateOne({ invoiceNo: inv.invoiceNo }, {
      $set: ok
        ? { status: 'submitted', submittedAt: new Date(), kraReceipt: data.data || data, lastError: null }
        : { status: 'failed', lastError: String(data.resultMsg || data.error || `HTTP ${res.status}`).slice(0, 300) },
      $inc: { attempts: 1 }
    });
  } catch (e) {
    await col.tax_invoices.updateOne({ invoiceNo: inv.invoiceNo }, { $set: { status: 'failed', lastError: e.message.slice(0, 300) }, $inc: { attempts: 1 } });
  }
  return col.tax_invoices.findOne({ invoiceNo: inv.invoiceNo });
}

// Retry queue (every few minutes once a VSCU is configured).
async function submitPendingInvoices(limit = 20) {
  if (!vscuUrl() || !col.tax_invoices) return 0;
  const queue = await col.tax_invoices.find({ status: { $in: ['pending', 'failed', 'not_connected'] }, attempts: { $lt: 10 } }).sort({ invoiceNo: 1 }).limit(limit).toArray();
  for (const inv of queue) await submitInvoice(inv);
  return queue.length;
}

// Fire-and-forget wrappers used by the sale/order hooks.
const invoiceSale = (sale) => issueInvoice({ source: 'sale', sourceId: sale._id, items: sale.items, paymentMethod: sale.paymentMethod, customerPhone: sale.customerPhone })
  .catch(e => console.error('Tax invoice (sale) failed:', e.message));
const withDiscounts = (order) => { const off = orderLineDiscounts(order); return (order.items || []).map((it, i) => ({ ...it, discount: off[i] })); };
const invoiceOrder = async (order) => issueInvoice({ source: 'order', sourceId: order._id, items: withDiscounts(order), paymentMethod: order.paymentMethod, customerPhone: order.customerId })
  .catch(e => console.error('Tax invoice (order) failed:', e.message));
const creditNoteFor = (source, id) => issueCreditNote(source, id).catch(e => console.error('Credit note failed:', e.message));
const creditNoteForReturn = (saleId, returnId, returned) => issueReturnNote(saleId, returnId, returned).catch(e => console.error('Credit note (return) failed:', e.message));

module.exports = { TAX_CATEGORIES, taxLines, totalsByCategory, issueInvoice, issueCreditNote, toVscuPayload, submitInvoice, submitPendingInvoices, invoiceSale, invoiceOrder, creditNoteFor, creditNoteForReturn, vscuUrl };
