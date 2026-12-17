// HQ: supplier bills, receiving goods, restock settings, shelf labels,
// clock-in / timesheets and the Z-report.
// api = { API_URL, authGet, authPost, authPut, authDelete }, same as AdminExtras
import React, { useCallback, useEffect, useState } from 'react';
import { Modal, useAsk } from './AdminMore';
import { printHtml, escapeHtml, code128Svg } from './printing';
import { waLink } from './whatsapp';

const money = (n) => 'KES ' + (Math.round((n || 0) * 100) / 100).toLocaleString('en-KE');
const day = (d) => (d ? new Date(d).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short' }) : '');
const time = (d) => (d ? new Date(d).toLocaleTimeString('en-KE', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }) : '');
const json = async (r) => r.json().catch(() => ({}));
const decimal = (v) => v === '' || /^\d*\.?\d*$/.test(v);
const hm = (mins) => `${Math.floor((mins || 0) / 60)}h ${String((mins || 0) % 60).padStart(2, '0')}m`;
const pad = (n) => String(n).padStart(2, '0');
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const row = { display: 'flex', justifyContent: 'space-between', gap: 12 };

// ===== RECEIVE GOODS (replaces the old prompt-per-line flow) =====
export function ReceiveModal({ api, po, supplier, onClose, onDone }) {
  const [lines, setLines] = useState(() => po.items.map(i => ({ ...i, got: String(i.qty), cost: String(i.unitCost) })));
  const [payment, setPayment] = useState('credit');
  const [method, setMethod] = useState('cash');
  const [dueDays, setDueDays] = useState(String(supplier && supplier.paymentTermsDays !== undefined ? supplier.paymentTermsDays : 30));
  const [invoiceRef, setInvoiceRef] = useState('');
  const [busy, setBusy] = useState(false);
  const total = lines.reduce((t, l) => t + (parseFloat(l.got) || 0) * (parseFloat(l.cost) || 0), 0);
  const setLine = (idx, key, v) => { if (decimal(v)) setLines(ls => ls.map((l, i) => (i === idx ? { ...l, [key]: v } : l))); };

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    const items = lines.map(l => ({ productId: l.productId, receivedQty: parseFloat(l.got) || 0, unitCost: parseFloat(l.cost) || 0 }));
    const d = await json(await api.authPost(`${api.API_URL}/admin/purchase-orders/${po._id}/receive`, { items, payment, method, dueDays, invoiceRef }));
    setBusy(false);
    if (!d.success) { alert(d.error || 'Failed'); return; }
    onDone(d);
  };

  return (
    <Modal title={`Receive PO #${po.poNumber} · ${po.supplierName}`} onClose={onClose} wide>
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <table className="ax-table" style={{ width: '100%', fontSize: '.85rem' }}>
          <thead><tr style={{ textAlign: 'left' }}><th>Item</th><th>Ordered</th><th>Arrived</th><th>Cost each</th></tr></thead>
          <tbody>
            {lines.map((l, idx) => (
              <tr key={l.productId}>
                <td>{l.name}</td>
                <td>{l.qty}{l.unit && l.unit !== 'pcs' ? ' ' + l.unit : ''}</td>
                <td><input inputMode="decimal" style={{ width: 70 }} value={l.got} onChange={e => setLine(idx, 'got', e.target.value)} aria-label={`${l.name} arrived`} /></td>
                <td><input inputMode="decimal" style={{ width: 80 }} value={l.cost} onChange={e => setLine(idx, 'cost', e.target.value)} aria-label={`${l.name} cost`} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        <div style={row}><span>Delivery total</span><b>{money(total)}</b></div>

        <fieldset style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 10 }}>
          <legend>Payment</legend>
          {[['paid', 'Paid now'], ['credit', 'On credit (pay later)'], ['none', 'Don\'t record (already paid / free)']].map(([v, label]) => (
            <label key={v} style={{ display: 'block', margin: '4px 0' }}>
              <input type="radio" name="payment" value={v} checked={payment === v} onChange={() => setPayment(v)} /> {label}
            </label>
          ))}
          {payment === 'paid' && (
            <label style={{ display: 'block', marginTop: 6 }}>Paid by{' '}
              <select value={method} onChange={e => setMethod(e.target.value)}><option value="cash">Cash</option><option value="mpesa">M-Pesa</option><option value="bank">Bank</option></select>
            </label>
          )}
          {payment === 'credit' && (
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>Due in <input inputMode="numeric" style={{ width: 50 }} value={dueDays} onChange={e => { if (/^\d*$/.test(e.target.value)) setDueDays(e.target.value); }} /> days</label>
              <input placeholder="Invoice / delivery note no." value={invoiceRef} onChange={e => setInvoiceRef(e.target.value)} />
            </div>
          )}
        </fieldset>

        <div className="ax-actions">
          <button type="submit" className="blitz-admin-btn ax-green" disabled={busy}>{busy ? 'Saving…' : '📦 Add to stock'}</button>
          <button type="button" className="pos-void" onClick={onClose}>cancel</button>
        </div>
      </form>
    </Modal>
  );
}

// ===== EDIT A DRAFT ORDER =====
export function EditPoModal({ api, po, onClose, onDone }) {
  const [lines, setLines] = useState(() => po.items.map(i => ({ ...i, q: String(i.qty), c: String(i.unitCost) })));
  const setLine = (idx, key, v) => { if (decimal(v)) setLines(ls => ls.map((l, i) => (i === idx ? { ...l, [key]: v } : l))); };
  const total = lines.reduce((t, l) => t + (parseFloat(l.q) || 0) * (parseFloat(l.c) || 0), 0);
  const save = async (e) => {
    e.preventDefault();
    const items = lines.map(l => ({ productId: l.productId, qty: parseFloat(l.q) || 0, unitCost: l.c }));
    const d = await json(await api.authPut(`${api.API_URL}/admin/purchase-orders/${po._id}/items`, { items }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    onDone();
  };
  return (
    <Modal title={`Edit PO #${po.poNumber}`} onClose={onClose} wide>
      <form onSubmit={save} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <table className="ax-table" style={{ width: '100%', fontSize: '.85rem' }}>
          <thead><tr style={{ textAlign: 'left' }}><th>Item</th><th>Qty</th><th>Cost each</th></tr></thead>
          <tbody>
            {lines.map((l, idx) => (
              <tr key={l.productId}>
                <td>{l.name}</td>
                <td><input inputMode="decimal" style={{ width: 70 }} value={l.q} onChange={e => setLine(idx, 'q', e.target.value)} aria-label={`${l.name} quantity`} /></td>
                <td><input inputMode="decimal" style={{ width: 80 }} value={l.c} onChange={e => setLine(idx, 'c', e.target.value)} aria-label={`${l.name} cost`} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="blitz-admin-muted" style={{ margin: 0 }}>Set a quantity to 0 to take the item off the order.</p>
        <div style={row}><span>Order total</span><b>{money(total)}</b></div>
        <div className="ax-actions">
          <button type="submit" className="blitz-admin-btn">Save</button>
          <button type="button" className="pos-void" onClick={onClose}>cancel</button>
        </div>
      </form>
    </Modal>
  );
}

// ===== AUTO RESTOCK SWITCH (owner) =====
export function AutoRestockSetting({ api, user }) {
  const [s, setS] = useState(null);
  useEffect(() => { api.authGet(`${api.API_URL}/admin/restock-settings`).then(json).then(setS); }, [api]);
  if (!s || s.error) return null;
  const owner = user && user.role === 'owner';
  const save = async (next) => {
    const d = await json(await api.authPut(`${api.API_URL}/admin/restock-settings`, next));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    setS({ enabled: d.enabled, coverDays: d.coverDays });
  };
  return (
    <div className="ax-card" style={{ ...row, alignItems: 'center', flexWrap: 'wrap' }}>
      <div>
        <b>🌅 Morning draft orders</b>
        <div className="blitz-admin-muted">
          {s.enabled ? `On: at 6:30am, draft orders are made for ${s.coverDays} days of stock (plus each supplier's lead time). Nothing is sent until you check them.` : 'Off: make orders yourself from the suggestions below.'}
        </div>
      </div>
      {owner && (
        <div className="ax-actions">
          {s.enabled && (
            <select value={s.coverDays} onChange={e => save({ enabled: true, coverDays: Number(e.target.value) })} aria-label="Days of stock">
              {[7, 10, 14, 21, 30].map(n => <option key={n} value={n}>{n} days</option>)}
            </select>
          )}
          <button type="button" className={`blitz-admin-btn small${s.enabled ? '' : ' ax-green'}`} onClick={() => save({ enabled: !s.enabled, coverDays: s.coverDays })}>
            {s.enabled ? 'Turn off' : 'Turn on'}
          </button>
        </div>
      )}
    </div>
  );
}

// ===== SUPPLIER BILLS =====
export function SupplierBillsCard({ api, suppliers = [], refreshKey }) {
  const [ask, askSheet] = useAsk();
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(null); // supplier key whose bills are shown
  const load = useCallback(async () => { setData(await json(await api.authGet(`${api.API_URL}/admin/supplier-bills`))); }, [api]);
  useEffect(() => { load(); }, [load, refreshKey]);

  const pay = async (bill) => {
    const a = await ask({
      title: `Pay ${bill.supplierName}`,
      note: `${money(bill.balance)} left on this bill${bill.poNumber ? ` (PO #${bill.poNumber})` : ''}. It also shows in Expenses as money paid for stock.`,
      confirm: 'Record payment',
      fields: [
        { name: 'amount', label: 'Amount (KES)', type: 'number', value: String(bill.balance) },
        { name: 'method', label: 'Paid by', options: [['cash', 'Cash'], ['mpesa', 'M-Pesa'], ['bank', 'Bank']], value: 'cash' },
        { name: 'ref', label: 'M-Pesa / bank ref (optional)' }
      ]
    });
    if (!a) return;
    const d = await json(await api.authPost(`${api.API_URL}/admin/supplier-bills/${bill._id}/pay`, { amount: a.amount, method: a.method, ref: a.ref }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load();
  };
  const addBill = async () => {
    if (!suppliers.length) { alert('Add the supplier first (bottom of this page).'); return; }
    const a = await ask({
      title: 'Add a supplier bill',
      note: 'For goods you took on credit without a purchase order.',
      confirm: 'Add bill',
      fields: [
        { name: 'supplierId', label: 'Supplier', options: suppliers.map(s => [s._id, s.name]), value: suppliers[0]._id },
        { name: 'amount', label: 'Amount owed (KES)', type: 'number' },
        { name: 'days', label: 'Due in (days)', type: 'number', value: '30' },
        { name: 'ref', label: 'Invoice / delivery note no. (optional)' }
      ]
    });
    if (!a) return;
    const d = await json(await api.authPost(`${api.API_URL}/admin/supplier-bills`, a));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load();
  };
  const cancel = async (bill) => {
    if (!window.confirm(`Cancel this ${money(bill.amount)} bill from ${bill.supplierName}?`)) return;
    const d = await json(await api.authPost(`${api.API_URL}/admin/supplier-bills/${bill._id}/cancel`, {}));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load();
  };

  if (!data) return <div className="ax-section"><h3>🧾 You owe</h3><p className="blitz-admin-muted">Loading…</p></div>;
  if (data.error) return null;
  const totals = data.suppliers || [];
  const owed = totals.reduce((t, s) => t + s.owed, 0);
  const overdue = totals.reduce((t, s) => t + s.overdue, 0);
  const keyOf = (s) => s.supplierId || 'none:' + s.supplierName;
  const billsOf = (s) => (data.bills || []).filter(b => (b.supplierId || 'none:' + b.supplierName) === keyOf(s));
  const dueText = (b) => (b.daysToDue === null ? '' : b.daysToDue < 0 ? `${-b.daysToDue} day${b.daysToDue === -1 ? '' : 's'} overdue` : b.daysToDue === 0 ? 'due today' : `due ${day(b.dueDate)}`);

  return (
    <div className="ax-section">
      {askSheet}
      <div className="blitz-admin-row-between">
        <h3>🧾 You owe {money(owed)}</h3>
        <button type="button" className="blitz-admin-btn small" onClick={addBill}>+ Add bill</button>
      </div>
      {overdue > 0 && <p style={{ color: 'var(--red, #e5484d)', margin: '0 0 8px' }}>⚠️ {money(overdue)} is overdue</p>}
      {totals.length === 0 ? <p className="blitz-admin-empty sm">No unpaid supplier bills. Goods received "on credit" show up here.</p> : totals.map(s => (
        <div key={keyOf(s)} className="ax-card">
          <div className="blitz-admin-row-between" style={{ cursor: 'pointer' }} onClick={() => setOpen(open === keyOf(s) ? null : keyOf(s))}>
            <div>
              <b>{s.supplierName}</b>
              <div className="blitz-admin-muted">{s.bills} bill{s.bills === 1 ? '' : 's'}{s.nextDue ? ` · next due ${day(s.nextDue)}` : ''}</div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <b>{money(s.owed)}</b>
              {s.overdue > 0 && <div style={{ color: 'var(--red, #e5484d)', fontSize: '.8rem' }}>{money(s.overdue)} overdue</div>}
            </div>
          </div>
          {open === keyOf(s) && billsOf(s).map(b => (
            <div key={b._id} className="blitz-admin-row-between" style={{ borderTop: '1px solid var(--line)', paddingTop: 6, marginTop: 6 }}>
              <div className="blitz-admin-muted">
                {b.poNumber ? `PO #${b.poNumber}` : 'Bill'}{b.ref ? ` · ${b.ref}` : ''} · {money(b.amount)}{b.paid ? `, paid ${money(b.paid)}` : ''}
                <div style={{ color: b.daysToDue < 0 ? 'var(--red, #e5484d)' : undefined }}>{dueText(b)}</div>
              </div>
              <div className="ax-actions">
                <button type="button" className="blitz-admin-btn small ax-green" onClick={() => pay(b)}>Pay</button>
                {!b.paid && <button type="button" className="pos-void" onClick={() => cancel(b)}>cancel</button>}
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ===== SHELF LABELS (Inventory tab) =====
function labelSheet(products, size) {
  const small = size === 'small';
  const cell = (p) => {
    const unit = p.unit && p.unit !== 'pcs' ? ` / ${escapeHtml(p.unit)}` : '';
    const bc = p.barcode ? code128Svg(p.barcode, { height: small ? 22 : 30 }) : '';
    return `<div class="lbl">
      <div class="nm">${escapeHtml(p.name)}</div>
      <div class="pr">KES ${Number(p.price).toLocaleString('en-KE')}<span class="un">${unit}</span></div>
      ${bc ? `<div class="bcw">${bc}<div class="code">${escapeHtml(p.barcode)}</div></div>` : ''}
      <div class="dt">${new Date().toLocaleDateString('en-KE')}</div>
    </div>`;
  };
  const cols = small ? 4 : 3;
  const h = small ? '25mm' : '34mm';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Shelf labels</title><style>
    @page { size: A4; margin: 8mm; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; }
    .grid { display: grid; grid-template-columns: repeat(${cols}, 1fr); gap: 2mm; }
    .lbl { border: 1px dashed #999; height: ${h}; padding: 1.5mm 2mm; display: flex; flex-direction: column; overflow: hidden; page-break-inside: avoid; }
    .nm { font-size: ${small ? '8pt' : '10pt'}; font-weight: bold; line-height: 1.15; max-height: 2.3em; overflow: hidden; }
    .pr { font-size: ${small ? '14pt' : '20pt'}; font-weight: 900; margin-top: auto; }
    .un { font-size: ${small ? '7pt' : '9pt'}; font-weight: normal; }
    .bcw { text-align: center; }
    .bc { width: 100%; height: ${small ? '6mm' : '8mm'}; display: block; }
    .code { font-size: 6pt; letter-spacing: 1px; }
    .dt { font-size: 5.5pt; color: #555; text-align: right; }
  </style></head><body><div class="grid">${products.map(cell).join('')}</div></body></html>`;
}

export function LabelsCard({ api, products = [], refreshKey }) {
  const [ask, askSheet] = useAsk();
  const [due, setDue] = useState(null);
  const [picked, setPicked] = useState([]);
  const [search, setSearch] = useState('');
  const [size, setSize] = useState('shelf');
  const load = useCallback(async () => { setDue(await json(await api.authGet(`${api.API_URL}/admin/labels/due`))); }, [api]);
  useEffect(() => { load(); }, [load, refreshKey]);

  const print = async (list) => {
    if (!list.length) return;
    await printHtml(labelSheet(list, size));
    const a = await ask({ title: 'Did the labels print?', note: `${list.length} label${list.length === 1 ? '' : 's'}. Say yes and they come off the "needs a new label" list.`, confirm: 'Yes, printed', fields: [] });
    if (!a) return;
    await api.authPost(`${api.API_URL}/admin/labels/printed`, { productIds: list.map(p => p._id) });
    setPicked([]); load();
  };

  const matches = search.trim()
    ? products.filter(p => p.name.toLowerCase().includes(search.toLowerCase()) || (p.barcode && p.barcode === search.trim())).slice(0, 6)
    : [];
  const add = (p) => { setPicked(l => (l.some(x => x._id === p._id) ? l : [...l, p])); setSearch(''); };
  const changed = (due && due.changed) || [];
  const never = (due && due.neverPrinted) || [];

  return (
    <div className="ax-section">
      {askSheet}
      <div className="blitz-admin-row-between">
        <h3>🏷️ Shelf labels</h3>
        <select value={size} onChange={e => setSize(e.target.value)} aria-label="Label size">
          <option value="shelf">Shelf (24 per A4)</option>
          <option value="small">Small (44 per A4)</option>
        </select>
      </div>
      {!due ? <p className="blitz-admin-muted">Loading…</p> : (
        <>
          {changed.length > 0 ? (
            <div className="ax-card">
              <div className="blitz-admin-row-between">
                <b>{changed.length} price{changed.length === 1 ? '' : 's'} changed since the last label</b>
                <button type="button" className="blitz-admin-btn small ax-green" onClick={() => print(changed)}>🖨️ Print these</button>
              </div>
              <div className="blitz-admin-muted">{changed.slice(0, 8).map(p => `${p.name} ${money(p.labelPrice)} → ${money(p.price)}`).join(' · ')}{changed.length > 8 ? ' …' : ''}</div>
            </div>
          ) : <p className="blitz-admin-muted">All printed labels show today's prices. 👍</p>}
          {never.length > 0 && (
            <p className="blitz-admin-muted">
              {never.length} product{never.length === 1 ? ' has' : 's have'} never had a label printed.{' '}
              <button type="button" className="blitz-admin-btn small" onClick={() => print(never)}>Print all {never.length}</button>
            </p>
          )}
        </>
      )}
      <div style={{ marginTop: 8 }}>
        <input style={{ width: '100%' }} placeholder="Add a product: name or scan barcode" value={search} onChange={e => setSearch(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && matches[0]) { e.preventDefault(); add(matches[0]); } }} />
      </div>
      {matches.map(p => (
        <div key={p._id} className="ax-card blitz-admin-row-between" style={{ cursor: 'pointer' }} onClick={() => add(p)}>
          <span>{p.name}</span><span>{money(p.price)}</span>
        </div>
      ))}
      {picked.length > 0 && (
        <div className="ax-card">
          <div className="blitz-admin-muted">{picked.map(p => p.name).join(', ')}</div>
          <div className="ax-actions">
            <button type="button" className="blitz-admin-btn small ax-green" onClick={() => print(picked)}>🖨️ Print {picked.length}</button>
            <button type="button" className="pos-void" onClick={() => setPicked([])}>clear</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ===== CLOCK IN / OUT (HQ header) =====
export function ClockButton({ api }) {
  const [me, setMe] = useState(null);
  const [, tick] = useState(0);
  const load = useCallback(async () => { const d = await json(await api.authGet(`${api.API_URL}/admin/clock/me`)); if (!d.error) setMe(d); }, [api]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 60000); return () => clearInterval(t); }, []);
  if (!me) return null;
  const toggle = async () => {
    if (me.open && !window.confirm('Clock out now?')) return;
    const d = await json(await api.authPost(`${api.API_URL}/admin/clock/${me.open ? 'out' : 'in'}`, {}));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load();
  };
  const since = me.open ? Math.max(0, Math.round((Date.now() - new Date(me.open.in)) / 60000)) : 0;
  return (
    <button type="button" className="blitz-admin-btn small" onClick={toggle} title={me.open ? `Clocked in at ${time(me.open.in)}` : 'Start your work time'}>
      {me.open ? `🟢 ${hm(since)} · Clock out` : '🕒 Clock in'}
    </button>
  );
}

// ===== TIMESHEETS (Staff tab) =====
export function TimesheetCard({ api, user }) {
  const [ask, askSheet] = useAsk();
  const [days, setDays] = useState(7);
  const [data, setData] = useState(null);
  const load = useCallback(async () => { setData(await json(await api.authGet(`${api.API_URL}/admin/timesheets?days=${days}`))); }, [api, days]);
  useEffect(() => { load(); }, [load]);
  const canFix = user && ['owner', 'manager'].includes(user.role);
  // a manager can't change their own hours
  const mayFix = (e) => user && (user.role === 'owner' || (user.role === 'manager' && e.username !== user.username));

  // times are typed as HH:MM on the day the entry started
  const fix = async (e) => {
    const a = await ask({
      title: `Fix ${e.name}'s time`,
      note: `Clocked in ${day(e.in)} at ${time(e.in)}.${e.autoClosed ? ' The clock-out was forgotten.' : ''}`,
      confirm: 'Save',
      fields: [
        { name: 'in', label: 'Clock-in (HH:MM)', value: time(e.in) },
        { name: 'out', label: 'Clock-out (HH:MM)', value: e.autoClosed ? '' : time(e.out), placeholder: '17:30' },
        { name: 'note', label: 'Note (optional)' }
      ]
    });
    if (!a) return;
    const at = (hhmm) => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm).trim());
      if (!m) return null;
      const d = new Date(e.in); d.setHours(Number(m[1]), Number(m[2]), 0, 0);
      return d;
    };
    const inAt = at(a.in), outAt = at(a.out);
    if (!inAt || !outAt) { alert('Type times like 08:00 and 17:30'); return; }
    if (outAt <= inAt) outAt.setDate(outAt.getDate() + 1); // worked past midnight
    const d = await json(await api.authPut(`${api.API_URL}/admin/timesheets/${e._id}`, { in: inAt.toISOString(), out: outAt.toISOString(), note: a.note }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load();
  };

  const toFix = ((data && data.entries) || []).filter(e => e.needsFix);
  return (
    <div className="ax-section">
      {askSheet}
      <div className="blitz-admin-row-between">
        <h3>🕒 Hours worked</h3>
        <select value={days} onChange={e => setDays(e.target.value)} aria-label="Period"><option value={1}>Today</option><option value={7}>7 days</option><option value={14}>14 days</option><option value={31}>31 days</option></select>
      </div>
      {!data ? <p className="blitz-admin-muted">Loading…</p> : data.error ? <p className="blitz-admin-muted">{data.error}</p> : (
        <>
          {(data.people || []).length === 0 ? <p className="blitz-admin-empty sm">Nobody clocked in during this period. Staff use the 🕒 Clock in button at the top.</p> : (
            <table className="ax-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.85rem' }}>
              <thead><tr style={{ textAlign: 'left' }}><th>Name</th><th>Hours</th><th>Days</th><th></th></tr></thead>
              <tbody>
                {data.people.map(p => (
                  <tr key={p.userId} style={{ borderTop: '1px solid var(--line)' }}>
                    <td><b>{p.name}</b>{p.clockedIn ? <span className="blitz-admin-muted"> · in now</span> : null}</td>
                    <td>{p.hours}</td>
                    <td>{p.days}</td>
                    <td style={{ color: 'var(--orange)' }}>{p.needsFix ? `${p.needsFix} to fix` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {toFix.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <b>Forgot to clock out</b>
              {toFix.map(e => (
                <div key={e._id} className="ax-card blitz-admin-row-between">
                  <span>{e.name} · {day(e.in)} from {time(e.in)}</span>
                  {mayFix(e)
                    ? <button type="button" className="blitz-admin-btn small" onClick={() => fix(e)}>Fix</button>
                    : <span className="blitz-admin-muted">ask a manager</span>}
                </div>
              ))}
            </div>
          )}
          {canFix && (data.entries || []).some(e => !e.open) && (
            <details style={{ marginTop: 8 }}>
              <summary className="blitz-admin-muted" style={{ cursor: 'pointer' }}>Change a time</summary>
              {data.entries.filter(e => !e.open).slice(0, 30).map(e => (
                <div key={e._id} className="blitz-admin-row-between" style={{ fontSize: '.85rem', padding: '3px 0' }}>
                  <span>{e.name} · {day(e.in)} {time(e.in)}–{time(e.out)} ({hm(e.minutes)})</span>
                  {mayFix(e) && <button type="button" className="pos-void" onClick={() => fix(e)}>edit</button>}
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </div>
  );
}

// ===== Z-REPORT =====
function zHtml(z) {
  const line = (a, b) => `<tr><td>${escapeHtml(a)}</td><td class="r">${escapeHtml(b)}</td></tr>`;
  const m = z.sales.methods;
  const rows = [
    line('Sales', String(z.sales.count)),
    line('Cash', money(m.cash)), line('M-Pesa', money(m.mpesa)),
    m.airtel ? line('Airtel', money(m.airtel)) : '', m.card ? line('Card', money(m.card)) : '', m.credit ? line('On account', money(m.credit)) : '',
    line('Gross', money(z.sales.gross)),
    z.sales.refunds ? line('Returns', '−' + money(z.sales.refunds)) : '',
    line('Net', money(z.sales.net)),
    z.voids.count ? line(`Voids (${z.voids.count})`, money(z.voids.value)) : '',
    z.layaway.totalIn ? line('Lipa mdogo in', money(z.layaway.totalIn)) : '',
    z.layaway.refunded ? line('Lipa mdogo refunds', '−' + money(z.layaway.refunded)) : '',
    z.scope === 'day' && z.expenses.count ? line(`Expenses (${z.expenses.count})`, money(z.expenses.total)) : '',
    z.scope === 'day' && z.orders.count ? line(`Online orders (${z.orders.count})`, money(z.orders.value)) : '',
    z.profit !== undefined ? line('Profit', money(z.profit)) : ''
  ].join('');
  const shifts = z.shifts.map(s => s.status !== 'closed'
    ? line(s.cashierName, 'still open')
    : line(`${s.cashierName} drawer`, `${money(s.closingCash)} (${s.difference >= 0 ? '+' : '−'}${money(Math.abs(s.difference || 0))})`)).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Z-report ${escapeHtml(z.date)}</title><style>
    @page { size: 80mm auto; margin: 3mm; }
    body { font-family: 'Courier New', monospace; font-size: 11px; width: 72mm; margin: 0; color: #000; }
    h1 { font-size: 14px; text-align: center; margin: 0 0 2px; }
    .c { text-align: center; } table { width: 100%; border-collapse: collapse; } td { padding: 1px 0; } .r { text-align: right; }
    hr { border: 0; border-top: 1px dashed #000; margin: 4px 0; }
  </style></head><body>
    <h1>Z-REPORT</h1>
    <div class="c">${escapeHtml(z.scope === 'shift' ? `${z.cashier}'s shift` : 'Whole day')} · ${escapeHtml(z.date)}</div>
    <div class="c">${escapeHtml(z.firstSale ? `${time(z.firstSale)} to ${time(z.lastSale)}` : 'No sales')}</div>
    <hr><table>${rows}</table>
    ${shifts ? `<hr><table>${shifts}</table>` : ''}
    ${z.topItems.length ? `<hr><div>Top: ${z.topItems.map(t => `${escapeHtml(t.name)} x${t.qty}`).join(', ')}</div>` : ''}
    <hr><div class="c">Printed ${escapeHtml(new Date().toLocaleString('en-KE'))}</div>
  </body></html>`;
}

function ZReportView({ z }) {
  const m = z.sales.methods;
  const line = (label, value, style) => <div style={{ ...row, ...style }}><span>{label}</span><b>{value}</b></div>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: '.9rem' }}>
      {line('Sales', z.sales.count)}
      {line('Cash', money(m.cash))}
      {line('M-Pesa', money(m.mpesa))}
      {m.airtel > 0 && line('Airtel Money', money(m.airtel))}
      {m.card > 0 && line('Card', money(m.card))}
      {m.credit > 0 && line('On account', money(m.credit))}
      {line('Gross', money(z.sales.gross), { borderTop: '1px solid var(--line)', paddingTop: 4 })}
      {z.sales.refunds > 0 && line('Returns', '− ' + money(z.sales.refunds))}
      {line('Net', money(z.sales.net))}
      {z.voids.count > 0 && line(`Voids (${z.voids.count})`, money(z.voids.value))}
      {z.layaway.totalIn > 0 && line('Lipa mdogo paid in', money(z.layaway.totalIn))}
      {z.layaway.refunded > 0 && line('Lipa mdogo refunds', '− ' + money(z.layaway.refunded))}
      {z.scope === 'day' && z.expenses.count > 0 && line(`Expenses (${z.expenses.count})`, money(z.expenses.total))}
      {z.scope === 'day' && z.orders.count > 0 && line(`Online orders (${z.orders.count})`, money(z.orders.value))}
      {z.profit !== undefined && line('Profit', money(z.profit))}
      {z.shifts.map(s => (
        <div key={s._id} style={{ ...row, color: s.difference < 0 ? 'var(--red, #e5484d)' : undefined }}>
          <span>{s.cashierName} drawer</span>
          <b>{s.status !== 'closed' ? 'still open' : `${money(s.closingCash)} (${s.difference >= 0 ? '+' : '−'}${money(Math.abs(s.difference || 0))})`}</b>
        </div>
      ))}
      {z.topItems.length > 0 && <div className="blitz-admin-muted">Top: {z.topItems.map(t => `${t.name} ×${t.qty}`).join(', ')}</div>}
    </div>
  );
}

const zActions = (z) => (
  <div className="ax-actions" style={{ marginTop: 10 }}>
    <button type="button" className="blitz-admin-btn small" onClick={() => printHtml(zHtml(z))}>🖨️ Print</button>
    <a className="blitz-admin-btn small" href={waLink('', z.text)} target="_blank" rel="noreferrer">💬 WhatsApp</a>
  </div>
);

export function ZReportCard({ api }) {
  const [date, setDate] = useState(todayKey());
  const [z, setZ] = useState(null);
  useEffect(() => {
    let alive = true;
    setZ(null);
    api.authGet(`${api.API_URL}/admin/z-report?date=${date}`).then(json).then(d => { if (alive) setZ(d); });
    return () => { alive = false; };
  }, [api, date]);
  return (
    <div className="ax-section">
      <div className="blitz-admin-row-between">
        <h3>🧮 Z-report</h3>
        <input type="date" value={date} max={todayKey()} onChange={e => e.target.value && setDate(e.target.value)} aria-label="Day" />
      </div>
      {!z ? <p className="blitz-admin-muted">Loading…</p> : z.error ? <p className="blitz-admin-muted">{z.error}</p> : (
        <>
          <ZReportView z={z} />
          {zActions(z)}
        </>
      )}
    </div>
  );
}

// button in the shift-close summary
export function ShiftZReportButton({ api, shiftId }) {
  const [z, setZ] = useState(null);
  if (!shiftId) return null;
  const open = async () => {
    const d = await json(await api.authGet(`${api.API_URL}/admin/z-report?shiftId=${shiftId}`));
    if (d.error) { alert(d.error); return; }
    setZ(d);
  };
  return (
    <>
      <button type="button" className="blitz-admin-btn small" style={{ width: '100%', marginBottom: 8 }} onClick={open}>🧮 Shift Z-report (print / WhatsApp)</button>
      {z && (
        <Modal title={`Z-report · ${z.cashier || 'shift'}`} onClose={() => setZ(null)}>
          <ZReportView z={z} />
          {zActions(z)}
        </Modal>
      )}
    </>
  );
}
