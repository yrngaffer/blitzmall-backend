// HQ: returns, lipa mdogo mdogo, cost watch, staff performance, repeat orders.
// api = { API_URL, authGet, authPost, authPut, authDelete }, same as AdminExtras
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { dayText } from './expiry';

const money = (n) => 'KES ' + (Math.round((n || 0) * 100) / 100).toLocaleString('en-KE');
const when = (d) => (d ? new Date(d).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' }) : '');
const day = (d) => (d ? new Date(d).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short' }) : '');
const json = async (r) => r.json().catch(() => ({}));
const receiptNo = (id) => String(id || '').slice(-6).toUpperCase();
const linkBtn = { background: 'none', border: 'none', color: 'var(--orange)', textDecoration: 'underline', cursor: 'pointer', padding: 0 };
const decimal = (setter) => (e) => { const v = e.target.value; if (v === '' || /^\d*\.?\d*$/.test(v)) setter(v); };

// Esc closes the top pop-up only
const openModals = [];
function closeTopModal(e) {
  if (e.key !== 'Escape' || !openModals.length) return;
  e.preventDefault();
  e.stopPropagation();
  openModals[openModals.length - 1].current();
}

export function Modal({ title, onClose, children, wide }) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    openModals.push(closeRef);
    if (openModals.length === 1) window.addEventListener('keydown', closeTopModal, true);
    return () => {
      const i = openModals.indexOf(closeRef);
      if (i >= 0) openModals.splice(i, 1);
      if (!openModals.length) window.removeEventListener('keydown', closeTopModal, true);
    };
  }, []);
  return (
    <div className="blitz-admin-modal-overlay" onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000, padding: 16 }}>
      <div
        className="blitz-admin-modal-card"
        onClick={e => e.stopPropagation()}
        style={{ background: 'var(--card)', border: '1px solid var(--line)', padding: 22, borderRadius: 16,
          width: '100%', maxWidth: wide ? 640 : 460, maxHeight: '90vh', overflowY: 'auto' }}
      >
        <div className="blitz-admin-row-between" style={{ marginBottom: 12 }}>
          <h3 style={{ margin: 0 }}>{title}</h3>
          <button type="button" className="pos-void" onClick={onClose}>close</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// Till warning for goods past their date. Enter never sells: barcode scanners
// send Enter after every scan, so the next scan could approve it by accident.
export function ExpiredItemModal({ product, onSell, onCancel }) {
  const sellRef = useRef(onSell);
  sellRef.current = onSell;
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'F10') return;
      e.preventDefault();
      sellRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <Modal title="⚠️ This item has expired" onClose={onCancel}>
      <p><b>{product.name}</b> expired on {dayText(product.expiryDate)}.</p>
      <p className="blitz-admin-muted">If you sell it anyway, the sale is marked so the owner can see it.</p>
      <div className="expired-actions">
        <button type="button" autoFocus className="blitz-admin-btn small" onClick={onCancel}>Don't sell</button>
        <button type="button" className="expired-sell" onClick={onSell}>Sell anyway (F10)</button>
      </div>
    </Modal>
  );
}

// small form modal used instead of window.prompt
// ask({ title, note, fields, confirm }) -> { name: value } or null
function AskSheet({ req, onDone }) {
  const [vals, setVals] = useState(() => Object.fromEntries(req.fields.map(f => [f.name, f.value ?? ''])));
  const submit = (e) => { e.preventDefault(); onDone(vals); };
  return (
    <Modal title={req.title} onClose={() => onDone(null)}>
      {req.note && <p className="blitz-admin-muted" style={{ marginTop: 0 }}>{req.note}</p>}
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {req.fields.map((f, i) => (
          <label key={f.name} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>{f.label}</span>
            {f.options
              ? <select autoFocus={i === 0} value={vals[f.name]} onChange={e => setVals(v => ({ ...v, [f.name]: e.target.value }))}>{f.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              : <input autoFocus={i === 0} inputMode={f.type === 'number' ? 'decimal' : undefined} value={vals[f.name]} placeholder={f.placeholder || ''}
                  onChange={e => { const v = e.target.value; if (f.type !== 'number' || v === '' || /^\d*\.?\d*$/.test(v)) setVals(x => ({ ...x, [f.name]: v })); }} />}
          </label>
        ))}
        <div className="ax-actions">
          <button type="submit" className="blitz-admin-btn">{req.confirm || 'OK'}</button>
          <button type="button" className="pos-void" onClick={() => onDone(null)}>cancel</button>
        </div>
      </form>
    </Modal>
  );
}
export function useAsk() {
  const [req, setReq] = useState(null);
  const ask = useCallback((opts) => new Promise(resolve => setReq({ ...opts, resolve })), []);
  const sheet = req ? <AskSheet key={req.title} req={req} onDone={(out) => { req.resolve(out); setReq(null); }} /> : null;
  return [ask, sheet];
}

// ===== RETURNS & REFUNDS =====
// return form for one sale
export function ReturnSaleModal({ api, sale, onClose, onDone }) {
  const [qty, setQty] = useState({});
  const [method, setMethod] = useState(sale.paymentMethod === 'mpesa' ? 'mpesa' : 'cash');
  const [reason, setReason] = useState('');
  const [restock, setRestock] = useState(true);
  const [phone, setPhone] = useState(sale.customerPhone || '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const lines = (sale.items || []).map((it, index) => {
    const sold = Math.abs(Number(it.qty || it.quantity) || 0);
    const left = Math.round((sold - (Number(it.returnedQty) || 0)) * 100) / 100;
    const lineTotal = typeof it.lineTotal === 'number' ? it.lineTotal : (Number(it.price) || 0) * sold;
    return { ...it, index, sold, left, each: sold ? lineTotal / sold : 0 };
  });
  const refund = Math.round(lines.reduce((s, l) => s + (parseFloat(qty[l.index]) || 0) * l.each, 0) * 100) / 100;
  const submit = async (e) => {
    if (e) e.preventDefault();
    if (busy || !(refund > 0)) return;
    const items = lines.filter(l => parseFloat(qty[l.index]) > 0).map(l => ({ index: l.index, qty: parseFloat(qty[l.index]) }));
    if (!items.length) { setMsg('Enter how many of each item came back.'); return; }
    setBusy(true); setMsg('');
    const d = await json(await api.authPost(`${api.API_URL}/admin/sales/${sale._id}/returns`, { items, refundMethod: method, reason, restock, phone }));
    setBusy(false);
    if (!d.success) { setMsg(d.error || 'Return failed'); return; }
    alert(`↩️ Return recorded. ${d.message}`);
    if (onDone) onDone(d);
    onClose();
  };
  return (
    <Modal title={`↩️ Return — receipt ${receiptNo(sale._id)}`} onClose={onClose}>
      <form onSubmit={submit}>
      <p className="blitz-admin-muted" style={{ marginTop: 0 }}>{when(sale.createdAt)} · {money(sale.originalTotal ?? sale.total)} · {sale.paymentMethod} · {sale.staff || ''}</p>
      {lines.map(l => (
        <div key={l.index} className="ax-card blitz-admin-row-between" style={{ opacity: l.left > 0 ? 1 : 0.5 }}>
          <div><b>{l.name}</b><div className="blitz-admin-muted">sold {l.sold}{l.returnedQty ? `, ${l.returnedQty} back already` : ''} · {money(l.each)} each</div></div>
          {l.left > 0
            ? <input
                aria-label={`How many ${l.name} came back`}
                autoFocus={l.index === lines.find(x => x.left > 0)?.index}
                type="text" inputMode="decimal" placeholder={`0–${l.left}`}
                value={qty[l.index] || ''}
                onChange={decimal(v => setQty(q => ({ ...q, [l.index]: v })))}
                style={{ width: 80, textAlign: 'center' }}
              />
            : <span className="blitz-admin-muted">returned</span>}
        </div>
      ))}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
        <div>
          <b>Refund {money(refund)} as</b>
          <div className="ax-actions" role="radiogroup">
            {[['cash', '💵 Cash'], ['mpesa', '📱 M-Pesa (send by hand)'], ['wallet', '👛 Wallet']].map(([v, label]) => (
              <button key={v} type="button" role="radio" aria-checked={method === v} className={`blitz-admin-btn small${method === v ? ' ax-green' : ''}`} onClick={() => setMethod(v)}>{label}</button>
            ))}
          </div>
        </div>
        {method === 'wallet' && !sale.customerPhone && <input placeholder="Customer's phone number" inputMode="tel" value={phone} onChange={e => setPhone(e.target.value)} />}
        <input placeholder="Why did it come back? (e.g. expired, wrong size)" value={reason} onChange={e => setReason(e.target.value)} />
        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" checked={restock} onChange={e => setRestock(e.target.checked)} /> Put the goods back on the shelf (untick if damaged)</label>
        {msg && <div className="stk-fail">{msg}</div>}
        <button type="submit" className="blitz-admin-btn" disabled={busy || !(refund > 0)}>{busy ? 'Saving…' : `Refund ${money(refund)}`}</button>
      </div>
      </form>
    </Modal>
  );
}

// Returns button on the Sell tab: search older sales + this week's returns
export function ReturnsButton({ api, onChanged }) {
  const [ask, askSheet] = useAsk();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState(null);
  const [recent, setRecent] = useState([]);
  const [target, setTarget] = useState(null);
  const [msg, setMsg] = useState('');
  const loadRecent = useCallback(async () => {
    const d = await json(await api.authGet(`${api.API_URL}/admin/returns?days=7`));
    setRecent(Array.isArray(d.returns) ? d.returns : []);
  }, [api]);
  useEffect(() => { if (open) loadRecent(); }, [open, loadRecent]);
  const search = async (e) => {
    e.preventDefault(); setMsg('');
    const r = await api.authGet(`${api.API_URL}/admin/returns/find-sale?q=${encodeURIComponent(q.trim())}`);
    const d = await json(r);
    if (!r.ok) { setMsg(d.error || 'Search failed'); setHits([]); return; }
    setHits(Array.isArray(d) ? d : []);
  };
  const markSent = async (x) => {
    const a = await ask({ title: `M-Pesa refund of ${money(x.refund)} sent`, fields: [{ name: 'code', label: 'M-Pesa code of the refund you sent (optional)' }], confirm: 'Mark sent' });
    if (!a) return;
    await api.authPut(`${api.API_URL}/admin/returns/${x._id}/mpesa-sent`, { code: a.code });
    loadRecent();
  };
  return (
    <>
      <button type="button" className="blitz-admin-btn small" onClick={() => setOpen(true)}>↩️ Returns</button>
      {open && !target && (
        <Modal title="↩️ Returns & refunds" onClose={() => setOpen(false)} wide>
          <form className="ax-row" onSubmit={search}>
            <input autoFocus placeholder="Receipt number (last 6) or customer phone" value={q} onChange={e => setQ(e.target.value)} />
            <button className="blitz-admin-btn small" type="submit">Find sale</button>
          </form>
          {msg && <div className="stk-fail">{msg}</div>}
          {hits && (hits.length === 0 ? <p className="blitz-admin-empty sm">No sale found in the last 90 days.</p> : hits.map(s => (
            <div key={s._id} className="ax-card blitz-admin-row-between">
              <div><b>{receiptNo(s._id)} · {money(s.total)}</b>{s.returnedTotal ? <span className="blitz-admin-muted"> ({money(s.returnedTotal)} returned)</span> : null}
                <div className="blitz-admin-muted">{when(s.createdAt)} · {s.paymentMethod} · {(s.items || []).map(i => i.name).join(', ').slice(0, 80)}</div></div>
              <button type="button" className="blitz-admin-btn small" disabled={s.fullyReturned || s.refunded} onClick={() => setTarget(s)}>{s.fullyReturned || s.refunded ? 'Returned' : 'Return'}</button>
            </div>
          )))}
          <h4 style={{ marginBottom: 6 }}>Last 7 days</h4>
          {recent.length === 0 ? <p className="blitz-admin-empty sm">No returns this week.</p> : recent.map(x => (
            <div key={x._id} className="ax-card blitz-admin-row-between">
              <div><b>{money(x.refund)}</b> · {x.refundMethod} · receipt {String(x.receipt || '').toUpperCase()}
                <div className="blitz-admin-muted">{when(x.createdAt)} · {x.by} · {x.items.map(i => `${i.qty} × ${i.name}`).join(', ')} · “{x.reason}”{x.restocked ? '' : ' · not restocked'}</div></div>
              {x.refundMethod === 'mpesa' && (x.mpesaStatus === 'sent'
                ? <span className="ax-badge received">sent {x.mpesaCode || ''}</span>
                : <button type="button" className="blitz-admin-btn small" onClick={() => markSent(x)}>Mark M-Pesa sent</button>)}
            </div>
          ))}
        </Modal>
      )}
      {askSheet}
      {target && <ReturnSaleModal api={api} sale={target} onClose={() => { setTarget(null); setHits(null); }} onDone={() => { loadRecent(); if (onChanged) onChanged(); }} />}
    </>
  );
}

// ===== LIPA MDOGO MDOGO (lay-by) =====
export function LayawayTab({ api, products = [], user, onStockChanged }) {
  const [ask, askSheet] = useAsk();
  const [plans, setPlans] = useState([]);
  const [filter, setFilter] = useState('open');
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ phone: '', customerName: '', deposit: '', method: 'cash', days: '30', tillCode: '' });
  const [lines, setLines] = useState([]);
  const [find, setFind] = useState('');
  const [msg, setMsg] = useState('');
  const canManage = user && ['owner', 'manager'].includes(user.role);

  const load = useCallback(async () => {
    const d = await json(await api.authGet(`${api.API_URL}/admin/layaways?status=${filter === 'open' ? '' : filter}`));
    setPlans(Array.isArray(d) ? d : []);
  }, [api, filter]);
  useEffect(() => { load(); }, [load]);

  const matches = useMemo(() => {
    const q = find.trim().toLowerCase();
    if (q.length < 2) return [];
    return products.filter(p => String(p.name || '').toLowerCase().includes(q) || String(p.barcode || '') === q).slice(0, 8);
  }, [find, products]);
  const total = Math.round(lines.reduce((s, l) => s + (parseFloat(l.qty) || 0) * (parseFloat(l.price) || 0), 0) * 100) / 100;
  const minDeposit = Math.ceil(total * 10) / 100;
  const addLine = (p) => { setLines(ls => ls.some(l => l.productId === p._id) ? ls : [...ls, { productId: p._id, name: p.name, qty: '1', price: String(p.price), stock: p.stock }]); setFind(''); };

  const create = async (e) => {
    e.preventDefault(); setMsg('');
    const body = { ...form, items: lines.map(l => ({ productId: l.productId, qty: parseFloat(l.qty) || 0, price: parseFloat(l.price) || 0 })) };
    if (!(form.method === 'mpesa' && form.tillCode)) delete body.tillCode;
    const d = await json(await api.authPost(`${api.API_URL}/admin/layaways`, body));
    if (!d.success) { setMsg(d.error || 'Failed'); return; }
    alert(`🧺 Lay-by #${d.layaway.number} started — ${money(d.layaway.paid)} paid, ${money(d.layaway.balance)} left by ${day(d.layaway.dueDate)}.`);
    setForm({ phone: '', customerName: '', deposit: '', method: 'cash', days: '30', tillCode: '' }); setLines([]); setShowNew(false);
    load(); if (onStockChanged) onStockChanged();
  };
  const pay = async (p) => {
    const a = await ask({ title: `Payment on lay-by #${p.number}`, note: `${money(p.balance)} left to pay.`, confirm: 'Save payment', fields: [
      { name: 'method', label: 'Paid by', options: [['cash', 'Cash'], ['mpesa', 'M-Pesa'], ['wallet', 'App wallet']], value: 'cash' },
      { name: 'amount', label: 'Amount (KES)', type: 'number', value: String(p.balance) },
      { name: 'tillCode', label: 'M-Pesa code from the till SMS (M-Pesa only, optional — its amount is used)', placeholder: 'e.g. SLK4XYZ123' }
    ] });
    if (!a) return;
    const tillCode = a.method === 'mpesa' ? String(a.tillCode || '').trim().toUpperCase() : '';
    const d = await json(await api.authPost(`${api.API_URL}/admin/layaways/${p._id}/pay`, { amount: parseFloat(a.amount) || 0, method: a.method, tillCode }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert(d.status === 'paid' ? '🎉 Fully paid — hand over the goods and tap Collected.' : `✅ Payment saved. ${money(d.balance)} left.`);
    load();
  };
  const collect = async (p) => {
    if (!window.confirm(`Hand over the goods for lay-by #${p.number}? It becomes a sale of ${money(p.total)} today.`)) return;
    const d = await json(await api.authPost(`${api.API_URL}/admin/layaways/${p._id}/collect`, {}));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load();
  };
  const cancel = async (p) => {
    const a = await ask({ title: `Cancel lay-by #${p.number}`, note: `${money(p.paid)} was paid. The goods go back on the shelf.`, confirm: 'Cancel lay-by', fields: [
      { name: 'fee', label: 'Fee the shop keeps (KES, 0 for none)', type: 'number', value: '0' },
      { name: 'refundMethod', label: 'Refund the rest as', options: [['wallet', 'App wallet'], ['cash', 'Cash'], ['mpesa', 'M-Pesa (send by hand)']], value: 'wallet' },
      { name: 'reason', label: 'Reason' }
    ] });
    if (!a) return;
    const d = await json(await api.authPost(`${api.API_URL}/admin/layaways/${p._id}/cancel`, { fee: parseFloat(a.fee) || 0, refundMethod: a.refundMethod, reason: a.reason }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert(`Cancelled. Refund ${money(d.refund)} by ${d.refundMethod}${d.fee ? `, fee kept ${money(d.fee)}` : ''}. Goods are back in stock.`);
    load(); if (onStockChanged) onStockChanged();
  };
  const extend = async (p) => {
    const a = await ask({ title: `More time for lay-by #${p.number}`, note: `Now due ${day(p.dueDate)}.`, confirm: 'Give more time', fields: [{ name: 'days', label: 'Extra days', type: 'number', value: '14' }] });
    if (!a) return;
    const d = await json(await api.authPut(`${api.API_URL}/admin/layaways/${p._id}/due-date`, { extraDays: parseInt(a.days, 10) || 0 }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load();
  };

  const openCount = plans.filter(p => p.status === 'active').length;
  const owed = plans.filter(p => p.status === 'active').reduce((s, p) => s + (p.balance || 0), 0);
  return (
    <div className="blitz-admin-body">
      <div className="blitz-admin-row-between">
        <h2>🧺 Lipa mdogo mdogo</h2>
        <button type="button" className="blitz-admin-btn small" onClick={() => setShowNew(v => !v)}>{showNew ? 'Close' : '+ New lay-by'}</button>
      </div>
      {askSheet}
      <p className="blitz-admin-muted">Goods are set aside (taken off stock) from the first payment. The customer pays in bits — cash, M-Pesa, or their app wallet — and collects when it is fully paid.</p>

      {showNew && (
        <form className="ax-section" onSubmit={create}>
          <h3>New lay-by</h3>
          <div className="ax-row">
            <input required placeholder="Customer name *" value={form.customerName} onChange={e => setForm(f => ({ ...f, customerName: e.target.value }))} />
            <input required placeholder="Phone *" inputMode="tel" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} />
          </div>
          <input placeholder="Search a product to add…" value={find} onChange={e => setFind(e.target.value)} style={{ width: '100%', marginTop: 8 }}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); if (matches[0]) addLine(matches[0]); } }} />
          {matches.map(p => (
            <button type="button" key={p._id} className="ax-card" onClick={() => addLine(p)}
              style={{ display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer' }}>
              {p.name} · {money(p.price)}{typeof p.stock === 'number' ? ` · ${p.stock} in stock` : ''}
            </button>
          ))}
          {lines.map((l, i) => (
            <div key={l.productId} className="ax-card blitz-admin-row-between">
              <b style={{ flex: 1 }}>{l.name}</b>
              <label className="ax-inline">Qty <input style={{ width: 60 }} inputMode="decimal" value={l.qty} onChange={decimal(v => setLines(ls => ls.map((x, j) => j === i ? { ...x, qty: v } : x)))} /></label>
              <label className="ax-inline">KES <input style={{ width: 80 }} inputMode="decimal" value={l.price} onChange={decimal(v => setLines(ls => ls.map((x, j) => j === i ? { ...x, price: v } : x)))} /></label>
              <button type="button" className="pos-void" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}>remove</button>
            </div>
          ))}
          {lines.length > 0 && <p><b>Total {money(total)}</b> · deposit at least {money(minDeposit)}</p>}
          <div className="ax-row">
            <select value={form.method} onChange={e => setForm(f => ({ ...f, method: e.target.value }))}>
              <option value="cash">Deposit in cash</option><option value="mpesa">Deposit by M-Pesa</option><option value="wallet">Deposit from app wallet</option>
            </select>
            {form.method === 'mpesa' && <input placeholder="Till M-Pesa code (optional)" value={form.tillCode} onChange={e => setForm(f => ({ ...f, tillCode: e.target.value.toUpperCase() }))} />}
            {!(form.method === 'mpesa' && form.tillCode) && <input placeholder="Deposit (KES)" inputMode="decimal" value={form.deposit} onChange={decimal(v => setForm(f => ({ ...f, deposit: v })))} />}
            <label className="ax-inline">Pay within <input style={{ width: 56 }} type="number" min="1" max="90" value={form.days} onChange={e => setForm(f => ({ ...f, days: e.target.value }))} /> days</label>
          </div>
          {msg && <div className="stk-fail">{msg}</div>}
          <div className="ax-actions"><button className="blitz-admin-btn" type="submit" disabled={!lines.length}>Start lay-by</button></div>
        </form>
      )}

      <div className="ax-section">
        <div className="blitz-admin-row-between">
          <h3>{openCount} open · {money(owed)} still to come in</h3>
          <select value={filter} onChange={e => setFilter(e.target.value)} aria-label="Show">
            <option value="open">Open</option><option value="collected">Collected</option><option value="cancelled">Cancelled</option><option value="all">All</option>
          </select>
        </div>
        {plans.length === 0 ? <p className="blitz-admin-empty">No lay-bys here.</p> : plans.map(p => {
          const pct = p.total ? Math.min(100, Math.round((p.paid / p.total) * 100)) : 0;
          return (
            <div key={p._id} className="ax-card">
              <div className="blitz-admin-row-between">
                <b>#{p.number} · {p.customerName} · {p.phone}</b>
                <span className={`ax-badge ${p.status === 'paid' ? 'received' : p.status}`}>{p.overdue ? 'overdue' : p.status === 'paid' ? 'ready to collect' : p.status}</span>
              </div>
              <div className="blitz-admin-muted">{(p.items || []).map(i => `${i.qty} × ${i.name}`).join(', ')}</div>
              <div role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}
                style={{ background: 'var(--bg-2)', borderRadius: 6, height: 8, margin: '6px 0' }}>
                <div style={{ width: pct + '%', height: '100%', borderRadius: 6, background: p.overdue ? 'var(--red, #e5484d)' : 'var(--green, #30a46c)' }} />
              </div>
              <div className="blitz-admin-muted">
                {money(p.paid)} of {money(p.total)} paid
                {p.status === 'active' ? ` · ${money(p.balance)} left · due ${day(p.dueDate)}` : ''}
                {p.status === 'collected' ? ` · collected ${day(p.collectedAt)}` : ''}
                {p.status === 'cancelled' && p.refund ? ` · refunded ${money(p.refund.amount)} ${p.refund.method}` : ''}
              </div>
              <div className="ax-actions">
                {p.status === 'active' && <button type="button" className="blitz-admin-btn small" onClick={() => pay(p)}>💵 Take payment</button>}
                {p.status === 'paid' && <button type="button" className="blitz-admin-btn small ax-green" onClick={() => collect(p)}>📦 Collected</button>}
                {canManage && p.status === 'active' && <button type="button" className="blitz-admin-btn small" onClick={() => extend(p)}>More time</button>}
                {canManage && ['active', 'paid'].includes(p.status) && <button type="button" className="pos-void" onClick={() => cancel(p)}>cancel</button>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ===== COST WATCH (Suppliers tab) =====
export function CostWatchCard({ api, user, onPriceChanged }) {
  const [ask, askSheet] = useAsk();
  const [data, setData] = useState(null);
  const [days, setDays] = useState(90);
  const [view, setView] = useState('margin');
  const load = useCallback(async () => { setData(await json(await api.authGet(`${api.API_URL}/admin/cost-watch?days=${days}`))); }, [api, days]);
  useEffect(() => { load(); }, [load]);
  const setFloor = async () => {
    const a = await ask({ title: 'Margin floor', confirm: 'Save', fields: [{ name: 'floor', label: 'Warn me when a product\'s margin falls below (% of the selling price)', type: 'number', value: String(data.marginFloor) }] });
    if (!a) return;
    const d = await json(await api.authPut(`${api.API_URL}/admin/cost-watch/settings`, { marginFloor: parseFloat(a.floor) }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load();
  };
  const applyPrice = async (row) => {
    const a = await ask({
      title: `New price for ${row.name}`,
      note: `Costs ${money(row.cost)} · sells ${money(row.price)} now (${row.margin}% margin). Suggested ${money(row.suggestedPrice)} gives about ${row.targetMargin}%.`,
      confirm: 'Set price',
      fields: [{ name: 'price', label: 'Shelf price (KES)', type: 'number', value: String(row.suggestedPrice) }]
    });
    if (!a) return;
    const price = parseFloat(a.price);
    if (!(price > 0)) return;
    const d = await json(await api.authPut(`${api.API_URL}/admin/products/${row.productId}`, { price }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load(); if (onPriceChanged) onPriceChanged();
  };
  if (!data) return <div className="ax-section"><h3>📈 Cost watch</h3><p className="blitz-admin-muted">Loading…</p></div>;
  if (data.error) return <div className="ax-section"><h3>📈 Cost watch</h3><p className="blitz-admin-muted">{data.error}</p></div>;
  const s = data.summary || {};
  return (
    <div className="ax-section">
      {askSheet}
      <div className="blitz-admin-row-between">
        <h3>📈 Cost watch</h3>
        <select value={days} onChange={e => setDays(e.target.value)} aria-label="Period"><option value={30}>30 days</option><option value={90}>90 days</option><option value={365}>1 year</option></select>
      </div>
      <p className="blitz-admin-muted">
        {s.increases} cost rise{s.increases === 1 ? '' : 's'}{s.increases ? ` (avg +${s.avgIncreasePct}%)` : ''} · {s.lowMargin} product{s.lowMargin === 1 ? '' : 's'} under {data.marginFloor}% margin{s.losing ? ` · ${s.losing} sold at a loss` : ''}
        {user?.role === 'owner' && <> · <button type="button" onClick={setFloor} style={linkBtn}>change {data.marginFloor}% floor</button></>}
      </p>
      <div className="ax-actions" role="tablist">
        {[['margin', `Low margin (${(data.lowMargin || []).length})`], ['changes', `Cost changes (${(data.changes || []).length})`], ['cheaper', `Cheaper supplier (${(data.cheaper || []).length})`]].map(([v, label]) => (
          <button key={v} type="button" role="tab" aria-selected={view === v} className={`blitz-admin-btn small${view === v ? ' ax-green' : ''}`} onClick={() => setView(v)}>{label}</button>
        ))}
      </div>
      {view === 'margin' && ((data.lowMargin || []).length === 0 ? <p className="blitz-admin-empty sm">Every product is above {data.marginFloor}% margin. 👍</p> : data.lowMargin.map(r => (
        <div key={r.productId} className="ax-card blitz-admin-row-between">
          <div><b>{r.name}</b> <span style={{ color: r.losing ? 'var(--red, #e5484d)' : 'var(--orange)' }}>{r.margin}%</span>
            <div className="blitz-admin-muted">sells {money(r.price)} · costs {money(r.cost)}{r.lastChange ? ` · cost was ${money(r.lastChange.oldCost)} until ${day(r.lastChange.at)}` : ''}</div></div>
          <button type="button" className="blitz-admin-btn small" onClick={() => applyPrice(r)}>Set {money(r.suggestedPrice)}</button>
        </div>
      )))}
      {view === 'changes' && ((data.changes || []).length === 0 ? <p className="blitz-admin-empty sm">No cost changes recorded yet — they appear when you receive purchase orders or edit a cost price.</p> : data.changes.map(c => (
        <div key={c._id} className="ax-card blitz-admin-row-between">
          <div><b>{c.name}</b> <span style={{ color: c.change > 0 ? 'var(--red, #e5484d)' : 'var(--green, #30a46c)' }}>{c.change > 0 ? '▲' : '▼'} {Math.abs(c.changePct)}%</span>
            <div className="blitz-admin-muted">
              {money(c.oldCost)} → {money(c.newCost)} · margin {c.marginBefore ?? '–'}% → {c.marginAfter ?? '–'}%
              {' · '}{c.supplierName || (c.source === 'edit' ? 'edited by ' + c.by : '')} {c.ref || ''} · {day(c.at)}
            </div></div>
        </div>
      )))}
      {view === 'cheaper' && ((data.cheaper || []).length === 0 ? <p className="blitz-admin-empty sm">No product is cheaper from another supplier you have bought from.</p> : data.cheaper.map(c => (
        <div key={c.productId} className="ax-card">
          <b>{c.name}</b>
          <div className="blitz-admin-muted">You now pay {money(c.currentCost)} · {c.cheapestSupplier} charged {money(c.cheapestCost)} (save {money(c.saving)}, {c.savingPct}%)</div>
        </div>
      )))}
    </div>
  );
}

// ===== STAFF PERFORMANCE (Staff tab) =====
export function StaffPerformanceCard({ api }) {
  const [days, setDays] = useState(7);
  const [data, setData] = useState(null);
  useEffect(() => { let alive = true; api.authGet(`${api.API_URL}/admin/staff-performance?days=${days}`).then(json).then(d => { if (alive) setData(d); }); return () => { alive = false; }; }, [api, days]);
  const team = data && data.team;
  return (
    <div className="ax-section">
      <div className="blitz-admin-row-between">
        <h3>🏅 Staff performance</h3>
        <select value={days} onChange={e => setDays(e.target.value)} aria-label="Period"><option value={1}>Today</option><option value={7}>7 days</option><option value={30}>30 days</option><option value={90}>90 days</option></select>
      </div>
      {!data ? <p className="blitz-admin-muted">Loading…</p> : data.error ? <p className="blitz-admin-muted">{data.error}</p> : (
        <>
          {team && (
            <p className="blitz-admin-muted">
              Team: {team.sales} sale{team.sales === 1 ? '' : 's'} · {money(team.revenue)} · {team.voids} voids
              {' · '}{money(team.refunds)} refunded · drawer {team.overShort >= 0 ? 'over' : 'short'} {money(Math.abs(team.overShort))}
            </p>
          )}
          {(data.staff || []).length === 0 ? <p className="blitz-admin-empty sm">No till activity in this period.</p> : (
            <div style={{ overflowX: 'auto' }}>
              <table className="ax-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.82rem' }}>
                <thead><tr style={{ textAlign: 'left' }}>
                  <th>Cashier</th><th>Sales</th><th>Revenue</th><th>Avg basket</th><th>Per hour</th><th>Voids</th><th>Price cuts</th><th>Refunds</th><th>Drawer</th>
                </tr></thead>
                <tbody>
                  {data.staff.map(r => (
                    <React.Fragment key={r.key}>
                      <tr style={{ borderTop: '1px solid var(--line)' }}>
                        <td><b>{r.name}</b>{r.shifts ? <div className="blitz-admin-muted">{r.shifts} shift{r.shifts === 1 ? '' : 's'}, {r.hours}h</div> : null}</td>
                        <td>{r.sales}</td>
                        <td>{money(r.revenue)}{r.marginPct !== null ? <div className="blitz-admin-muted">{r.marginPct}% margin</div> : null}</td>
                        <td>{money(r.avgBasket)}</td>
                        <td>{r.salesPerHour === null ? '–' : money(r.salesPerHour)}</td>
                        <td>{r.voidsOnTheirSales}{r.voidValue ? <div className="blitz-admin-muted">{money(r.voidValue)}</div> : null}</td>
                        <td>{r.overrides}{r.overrideDiscount ? <div className="blitz-admin-muted">{money(r.overrideDiscount)} off</div> : null}</td>
                        <td>{r.returnsDone}{r.refundsGiven ? <div className="blitz-admin-muted">{money(r.refundsGiven)}</div> : null}</td>
                        <td style={{ color: r.overShort < 0 ? 'var(--red, #e5484d)' : undefined }}>{r.shifts ? (r.overShort < 0 ? '−' : '+') + money(Math.abs(r.overShort)) : '–'}</td>
                      </tr>
                      {r.flags.length > 0 && <tr><td colSpan={9} style={{ color: 'var(--orange)', paddingBottom: 8 }}>⚠️ {r.flags.join(' · ')}</td></tr>}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="blitz-admin-muted" style={{ fontSize: '.75rem' }}>Voids count against the cashier who rang up the sale. Price cuts are lines sold below the shelf price. Drawer = counted cash minus expected at shift close.</p>
        </>
      )}
    </div>
  );
}

// ===== REPEAT ORDERS GOING OUT (Orders tab) =====
export function RepeatOrdersUpcoming({ api }) {
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { let alive = true; api.authGet(`${api.API_URL}/admin/repeat-orders/upcoming?days=2`).then(json).then(d => { if (alive) setData(d); }); return () => { alive = false; }; }, [api]);
  if (!data || !data.count) return null;
  return (
    <div className="ax-card" style={{ margin: '0 0 12px' }}>
      <div className="blitz-admin-row-between">
        <b>🔁 {data.count} repeat order{data.count === 1 ? '' : 's'} go out in the next 2 days</b>
        <button type="button" className="blitz-admin-btn small" onClick={() => setOpen(o => !o)}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <>
          <div className="blitz-admin-muted">Stock needed: {Object.entries(data.units || {}).map(([n, q]) => `${q} × ${n}`).join(', ')}</div>
          {data.plans.map(p => <div key={p._id} className="blitz-admin-muted">{when(p.nextRunAt)} · “{p.name}” · …{String(p.phone).slice(-3)} · {p.schedule}</div>)}
        </>
      )}
    </div>
  );
}
