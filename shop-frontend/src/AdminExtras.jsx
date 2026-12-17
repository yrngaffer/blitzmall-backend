// Staff-app screens for: selling units & deals (Inventory form), deliveries &
// riders, suppliers & purchase orders, stock-take, tax invoices (eTIMS), the
// nightly closing report and product-review moderation.
// `api` is { API_URL, authGet, authPost, authPut, authDelete } from Admin.jsx.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { enterTo } from './enterKey';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import { waLink } from './whatsapp';
import { ReceiveModal, EditPoModal, SupplierBillsCard, AutoRestockSetting } from './AdminBuying';

const money = (n) => 'KES ' + (Math.round((n || 0) * 100) / 100).toLocaleString('en-KE');
const when = (d) => (d ? new Date(d).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' }) : '');
const json = async (r) => r.json().catch(() => ({}));

// ===== INVENTORY FORM: selling unit, deals, supplier, tax =====
export function ProductSellingFields({ form, setForm, suppliers = [] }) {
  const deals = Array.isArray(form.bulkDeals) ? form.bulkDeals : [];
  const setDeal = (i, k, v) => setForm(s => ({ ...s, bulkDeals: deals.map((d, j) => (j === i ? { ...d, [k]: v } : d)) }));
  return (
    <div className="ax-fields blitz-admin-full">
      <div className="ax-row">
        <label>Sold by
          <select value={form.unit || 'pcs'} onChange={e => { const unit = e.target.value; setForm(s => ({ ...s, unit, soldLoose: ['kg', 'g', 'l', 'ml'].includes(unit) })); }}>
            <option value="pcs">Piece / item</option><option value="pack">Pack</option><option value="bunch">Bunch</option>
            <option value="kg">Kilogram (loose)</option><option value="g">Gram (loose)</option>
            <option value="l">Litre (loose)</option><option value="ml">Millilitre (loose)</option>
          </select>
        </label>
        {form.soldLoose && (
          <label>Sell in steps of
            <input type="number" step="0.05" min="0.05" value={form.qtyStep ?? ''} placeholder="0.25" onChange={e => setForm(s => ({ ...s, qtyStep: e.target.value }))} />
          </label>
        )}
        <label>Re-order at
          <input type="number" min="0" step="1" value={form.reorderLevel ?? ''} placeholder="default" title="Warn and suggest a restock once stock drops to this many. Leave blank for the shop default." onChange={e => setForm(s => ({ ...s, reorderLevel: e.target.value }))} />
        </label>
        <label>Supplier
          <select value={form.supplierId || ''} onChange={e => setForm(s => ({ ...s, supplierId: e.target.value }))}>
            <option value="">— none —</option>
            {suppliers.map(sp => <option key={sp._id} value={sp._id}>{sp.name}</option>)}
          </select>
        </label>
        <label>Tax category
          <select value={form.taxCategory || ''} onChange={e => setForm(s => ({ ...s, taxCategory: e.target.value }))}>
            <option value="">Shop default</option>
            <option value="B">B · VAT 16%</option><option value="E">E · VAT 8%</option>
            <option value="C">C · Zero-rated</option><option value="A">A · Exempt</option><option value="D">D · Non-VAT</option>
          </select>
        </label>
      </div>
      {!form.soldLoose && (
        <div className="ax-deals">
          <span className="blitz-admin-muted">Multi-buy deals (e.g. 6 for KES 300)</span>
          {deals.map((d, i) => (
            <div key={i} className="ax-deal">
              <input type="number" min="2" placeholder="Qty" value={d.qty} onChange={e => setDeal(i, 'qty', e.target.value)} />
              <span>for KES</span>
              <input type="number" min="1" placeholder="Price" value={d.price} onChange={e => setDeal(i, 'price', e.target.value)} />
              <button type="button" className="pos-void" onClick={() => setForm(s => ({ ...s, bulkDeals: deals.filter((_, j) => j !== i) }))}>✕</button>
            </div>
          ))}
          {deals.length < 5 && <button type="button" className="blitz-admin-btn small" onClick={() => setForm(s => ({ ...s, bulkDeals: [...deals, { qty: '', price: '' }] }))}>+ Add deal</button>}
        </div>
      )}
    </div>
  );
}

// ===== WHATSAPP: receipts / status updates + outbox =====
export function WhatsAppCard({ api }) {
  const { API_URL, authGet, authPut } = api;
  const [s, setS] = useState(null);
  const [outbox, setOutbox] = useState([]);
  const [showOut, setShowOut] = useState(false);

  const load = useCallback(async () => {
    try { const r = await authGet(`${API_URL}/admin/whatsapp/settings`); const d = await json(r); if (r.ok) setS(d); } catch (e) {}
  }, [API_URL, authGet]);
  useEffect(() => { load(); }, [load]);
  const loadOutbox = async () => { try { const r = await authGet(`${API_URL}/admin/whatsapp/outbox`); const d = await json(r); setOutbox(Array.isArray(d) ? d : []); } catch (e) {} };

  const save = async (patch) => {
    const next = { ...s, ...patch };
    setS(next);
    try { await authPut(`${API_URL}/admin/whatsapp/settings`, next); } catch (e) {}
  };

  if (!s) return null;
  return (
    <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 14, padding: 14, marginBottom: 16, maxWidth: 640 }}>
      <div className="blitz-admin-row-between"><h3 style={{ margin: 0, fontSize: '.95rem', fontFamily: 'Unbounded, sans-serif', color: '#25D366' }}>💬 WhatsApp updates</h3></div>
      {!s.available && <p className="blitz-admin-muted" style={{ fontSize: '.8rem', marginTop: 6 }}>Not connected yet — set WHATSAPP_TOKEN & WHATSAPP_PHONE_ID on the server to send live. {s.mock ? 'Test server: messages are recorded, not sent.' : ''}</p>}
      {s.available && s.mock && <p className="blitz-admin-muted" style={{ fontSize: '.8rem', marginTop: 6 }}>Test server — messages are recorded in the outbox, not actually sent.</p>}
      {s.liveCredentials && !s.mock && s.templates && (!s.templates.receipt || !s.templates.status) && (
        <p style={{ fontSize: '.8rem', marginTop: 6, color: 'var(--gold)' }}>⚠️ WhatsApp only lets a shop send free text to customers who messaged it in the last 24 hours. Add the approved {!s.templates.receipt ? 'receipt' : ''}{!s.templates.receipt && !s.templates.status ? ' and ' : ''}{!s.templates.status ? 'status' : ''} template so everyone else gets their messages too.</p>
      )}
      <label className="blitz-admin-row-between" style={{ marginTop: 10, cursor: 'pointer' }}><span>Send order receipts & updates on WhatsApp</span>
        <input type="checkbox" checked={!!s.enabled} onChange={e => save({ enabled: e.target.checked })} />
      </label>
      {s.enabled && (
        <>
          <label className="blitz-admin-row-between" style={{ marginTop: 8, cursor: 'pointer' }}><span className="blitz-admin-muted" style={{ fontSize: '.85rem' }}>Receipt when an order is placed</span>
            <input type="checkbox" checked={!!s.sendReceipts} onChange={e => save({ sendReceipts: e.target.checked })} />
          </label>
          <label className="blitz-admin-row-between" style={{ marginTop: 6, cursor: 'pointer' }}><span className="blitz-admin-muted" style={{ fontSize: '.85rem' }}>Update on “on the way” / “delivered”</span>
            <input type="checkbox" checked={!!s.sendStatus} onChange={e => save({ sendStatus: e.target.checked })} />
          </label>
        </>
      )}
      <div style={{ marginTop: 10 }}>
        <button className="blitz-admin-btn small" onClick={() => { const n = !showOut; setShowOut(n); if (n) loadOutbox(); }}>{showOut ? 'Hide' : 'Show'} recent messages</button>
        {showOut && (
          <div className="blitz-admin-list" style={{ marginTop: 8 }}>
            {outbox.length === 0 ? <p className="blitz-admin-empty">Nothing sent yet.</p> : outbox.map((m, i) => (
              <div className="cr-row" key={i}><div className="cr-info"><b>{m.to}</b><span className="blitz-admin-muted" style={{ whiteSpace: 'pre-wrap', fontFamily: 'system-ui, "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif' }}>{m.text}</span><span className="cr-date">{when(m.createdAt)}{m.mock ? ' · recorded (test)' : ` · ${m.status || (m.ok ? 'sent' : 'failed')}`}{m.via === 'template' ? ' · template' : ''}</span>{m.error && <span style={{ color: '#ff6b6b', fontSize: '.75rem' }}>{m.error}</span>}</div></div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ===== INSIGHTS: repeat-customer rate, peak hours, profit by product =====
export function InsightsCard({ api }) {
  const { API_URL, authGet } = api;
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(30);
  const load = useCallback(async () => {
    try { const r = await authGet(`${API_URL}/admin/insights?days=${days}`); const d = await json(r); if (r.ok) setData(d); } catch (e) {}
  }, [API_URL, authGet, days]);
  useEffect(() => { if (open) load(); }, [open, load]);

  const chartTip = { background: 'var(--bg-2)', border: '1px solid var(--line)', borderRadius: 8, color: 'var(--text)', fontSize: 12 };
  const peakHour = data && data.hours ? data.hours.reduce((m, h) => h.count > m.count ? h : m, { hour: 0, count: 0 }) : null;

  return (
    <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 14, padding: 14, marginBottom: 14 }}>
      <div className="blitz-admin-row-between" style={{ cursor: 'pointer' }} onClick={() => setOpen(o => !o)}>
        <h3 style={{ margin: 0, fontSize: '.95rem', fontFamily: 'Unbounded, sans-serif', color: 'var(--gold)' }}>📈 Insights</h3>
        <button className="blitz-admin-btn small" onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <div style={{ marginTop: 10 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap' }}>
            <label className="blitz-admin-muted" style={{ fontSize: '.8rem' }}>Last
              <select value={days} onChange={e => setDays(parseInt(e.target.value, 10))} style={{ marginLeft: 6 }}>
                <option value={7}>7 days</option><option value={30}>30 days</option><option value={90}>90 days</option><option value={365}>1 year</option>
              </select>
            </label>
            <button className="blitz-admin-btn small" onClick={load}>↻ Refresh</button>
          </div>
          {!data ? <p className="blitz-admin-empty">Loading…</p> : (
            <>
              <div className="rec-cards" style={{ marginBottom: 12 }}>
                <div className="rec-card"><span>Repeat customers</span><b>{data.repeatRate}%</b><small>{data.repeatBuyers} of {data.buyers} buyers</small></div>
                {peakHour && <div className="rec-card"><span>Busiest hour</span><b>{String(peakHour.hour).padStart(2, '0')}:00</b><small>{peakHour.count} transactions</small></div>}
              </div>

              <div className="blitz-admin-muted" style={{ fontSize: '.8rem', margin: '4px 0' }}>Busiest hours of the day</div>
              <ResponsiveContainer width="100%" height={160}>
                <BarChart data={data.hours}>
                  <XAxis dataKey="hour" tick={{ fill: 'var(--muted)', fontSize: 10 }} interval={2} />
                  <YAxis tick={{ fill: 'var(--muted)', fontSize: 10 }} width={24} />
                  <Tooltip contentStyle={chartTip} cursor={{ fill: 'rgba(255,255,255,0.04)' }} />
                  <Bar dataKey="count" radius={[3, 3, 0, 0]}>{data.hours.map((h, i) => <Cell key={i} fill={peakHour && h.hour === peakHour.hour ? '#ff7a1a' : '#ffd24a'} />)}</Bar>
                </BarChart>
              </ResponsiveContainer>

              <div className="blitz-admin-muted" style={{ fontSize: '.8rem', margin: '10px 0 4px' }}>Top earners (profit)</div>
              <ResponsiveContainer width="100%" height={Math.max(120, (data.topProfit || []).length * 28)}>
                <BarChart data={data.topProfit} layout="vertical" margin={{ left: 10 }}>
                  <XAxis type="number" tick={{ fill: 'var(--muted)', fontSize: 10 }} />
                  <YAxis type="category" dataKey="name" tick={{ fill: 'var(--muted)', fontSize: 10 }} width={110} />
                  <Tooltip contentStyle={chartTip} cursor={{ fill: 'rgba(255,255,255,0.04)' }} formatter={(v) => money(v)} />
                  <Bar dataKey="profit" fill="#36d399" radius={[0, 3, 3, 0]} />
                </BarChart>
              </ResponsiveContainer>

              <div className="blitz-admin-muted" style={{ fontSize: '.8rem', margin: '10px 0 4px' }}>Slow movers (least sold, still in stock)</div>
              <div className="blitz-admin-list">
                {(data.slowMovers || []).length === 0 ? <p className="blitz-admin-empty">Nothing stale — everything's moving.</p> :
                  data.slowMovers.map((p, i) => (
                    <div className="cr-row" key={i}><div className="cr-info"><b>{p.name}</b><span className="blitz-admin-muted">{p.sold} sold · {p.stock} in stock</span></div></div>
                  ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ===== M-PESA RECONCILIATION: payments vs what they paid for =====
export function MpesaReconcileCard({ api }) {
  const { API_URL, authGet, authPost } = api;
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(14);
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try { const r = await authGet(`${API_URL}/admin/mpesa/reconcile?days=${days}`); const d = await json(r); if (r.ok) setData(d); } catch (e) {}
  }, [API_URL, authGet, days]);
  useEffect(() => { if (open) load(); }, [open, load]);

  const reverify = async (id) => {
    setBusy(id);
    try { await authPost(`${API_URL}/admin/mpesa/reconcile/${id}/verify`, {}); await load(); } catch (e) {}
    setBusy('');
  };

  const s = data && data.summary;
  const issues = data ? data.rows.filter(r => r.issue) : [];
  const pill = (txt, color) => <span style={{ background: color + '22', color, border: `1px solid ${color}`, borderRadius: 6, padding: '1px 7px', fontSize: '.7rem', fontWeight: 700 }}>{txt}</span>;

  return (
    <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 14, padding: 14, marginBottom: 14 }}>
      <div className="blitz-admin-row-between" style={{ cursor: 'pointer' }} onClick={() => setOpen(o => !o)}>
        <h3 style={{ margin: 0, fontSize: '.95rem', fontFamily: 'Unbounded, sans-serif', color: 'var(--gold)' }}>📲 M-Pesa reconciliation</h3>
        <button className="blitz-admin-btn small" onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <div style={{ marginTop: 10 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap' }}>
            <label className="blitz-admin-muted" style={{ fontSize: '.8rem' }}>Last
              <select value={days} onChange={e => setDays(parseInt(e.target.value, 10))} style={{ marginLeft: 6 }}>
                <option value={7}>7 days</option><option value={14}>14 days</option><option value={30}>30 days</option><option value={90}>90 days</option>
              </select>
            </label>
            <button className="blitz-admin-btn small" onClick={load}>↻ Refresh</button>
          </div>
          {!s ? <p className="blitz-admin-empty">Loading…</p> : (
            <>
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: '.85rem', marginBottom: 10 }}>
                <span>✅ {s.confirmed} confirmed ({money(s.confirmedValue)})</span>
                <span>❌ {s.failed} failed</span>
                <span>⏳ {s.pending} pending</span>
                {s.stuck > 0 && pill(`${s.stuck} stuck`, '#ff7a1a')}
                {s.issues > 0 && pill(`${s.issues} to review`, '#ff2d2d')}
              </div>
              {issues.length === 0 ? (
                <p className="blitz-admin-muted" style={{ fontSize: '.82rem' }}>No mismatches or stuck payments. 🎉</p>
              ) : (
                <div className="blitz-admin-list">
                  {issues.map(r => (
                    <div className="cr-row" key={r.checkoutRequestId}>
                      <div className="cr-info">
                        <b>{money(r.amount)} · {r.purpose}</b>
                        <span className="blitz-admin-muted">{r.phone || ''} · {r.issue}{r.orderId ? ` · order paid ${money(r.orderPaid)}/${money(r.orderTotal)}` : ''}</span>
                        <span className="cr-date">{when(r.createdAt)} · {r.resultDesc || r.status}{r.mock ? ' · (test)' : ''}</span>
                      </div>
                      <div className="cr-actions">
                        <button className="cr-paid" disabled={busy === r.checkoutRequestId} onClick={() => reverify(r.checkoutRequestId)}>{busy === r.checkoutRequestId ? '…' : 'Re-verify'}</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ===== BUNDLES: cross-product combo deals =====
export function BundlesTab({ api }) {
  const { API_URL, authGet, authPost, authPut, authDelete } = api;
  const [bundles, setBundles] = useState([]);
  const [products, setProducts] = useState([]);
  const blank = { name: '', items: [{ productId: '', qty: 1 }, { productId: '', qty: 1 }], priceType: 'fixed', value: '', bonusPoints: '', expiresAt: '' };
  const [form, setForm] = useState(blank);
  const [editingId, setEditingId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    try { const r = await authGet(`${API_URL}/admin/bundles`); const d = await json(r); setBundles(Array.isArray(d) ? d : []); } catch (e) { setBundles([]); }
    try { const r = await authGet(`${API_URL}/products`); const d = await json(r); setProducts(Array.isArray(d) ? d : (d.products || [])); } catch (e) {}
  }, [API_URL, authGet]);
  useEffect(() => { load(); }, [load]);

  const pname = (id) => { const p = products.find(x => String(x._id) === String(id)); return p ? p.name : '?'; };
  const setItem = (i, k, v) => setForm(s => ({ ...s, items: s.items.map((it, j) => j === i ? { ...it, [k]: v } : it) }));
  const reset = () => { setForm(blank); setEditingId(null); setErr(''); };

  const save = async (e) => {
    e.preventDefault();
    setErr(''); setBusy(true);
    const body = {
      name: form.name, priceType: form.priceType, value: parseFloat(form.value) || 0,
      bonusPoints: parseInt(form.bonusPoints, 10) || 0, expiresAt: form.expiresAt || null,
      items: form.items.filter(i => i.productId).map(i => ({ productId: i.productId, qty: parseInt(i.qty, 10) || 1 }))
    };
    try {
      const r = editingId ? await authPut(`${API_URL}/admin/bundles/${editingId}`, body) : await authPost(`${API_URL}/admin/bundles`, body);
      const d = await json(r);
      if (r.ok && d.success) { reset(); load(); } else setErr(d.error || 'Could not save bundle');
    } catch (e2) { setErr('Could not save bundle'); }
    setBusy(false);
  };
  const edit = (b) => { setEditingId(b._id); setForm({ name: b.name || '', items: (b.items || []).map(i => ({ productId: i.productId, qty: i.qty })), priceType: b.priceType || 'fixed', value: b.value ?? '', bonusPoints: b.bonusPoints ?? '', expiresAt: b.expiresAt ? new Date(b.expiresAt).toISOString().slice(0, 10) : '' }); window.scrollTo(0, 0); };
  const toggle = async (b) => { await authPut(`${API_URL}/admin/bundles/${b._id}`, { ...b, active: !b.active }); load(); };
  const del = async (b) => { if (!window.confirm(`Delete bundle "${b.name}"?`)) return; await authDelete(`${API_URL}/admin/bundles/${b._id}`); load(); };

  return (
    <div className="blitz-admin-body">
      <h2>🧺 Combo deals</h2>
      <p className="blitz-admin-muted" style={{ fontSize: '.85rem', marginBottom: 12 }}>Bundle different products for a special price (e.g. “Bread + Milk for KES 100”), with optional bonus points. Applied automatically at checkout when a shopper has all the items.</p>

      <form className="cr-form" onSubmit={save} style={{ display: 'grid', gap: 8, marginBottom: 16 }}>
        <input value={form.name} onChange={e => setForm(s => ({ ...s, name: e.target.value }))} placeholder="Bundle name (e.g. Breakfast combo)" required />
        {form.items.map((it, i) => (
          <div key={i} style={{ display: 'flex', gap: 6 }}>
            <select value={it.productId} onChange={e => setItem(i, 'productId', e.target.value)} style={{ flex: 1 }}>
              <option value="">— choose product —</option>
              {products.map(p => <option key={p._id} value={p._id}>{p.name} (KES {p.price})</option>)}
            </select>
            <input type="number" min="1" value={it.qty} onChange={e => setItem(i, 'qty', e.target.value)} style={{ width: 60 }} title="Quantity" />
            {form.items.length > 2 && <button type="button" className="pos-void" onClick={() => setForm(s => ({ ...s, items: s.items.filter((_, j) => j !== i) }))}>✕</button>}
          </div>
        ))}
        <button type="button" className="blitz-admin-btn small" onClick={() => setForm(s => ({ ...s, items: [...s.items, { productId: '', qty: 1 }] }))}>+ Add product</button>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <select value={form.priceType} onChange={e => setForm(s => ({ ...s, priceType: e.target.value }))}>
            <option value="fixed">Fixed set price (KES)</option>
            <option value="percent">% off the set</option>
          </select>
          <input type="number" min="0" value={form.value} onChange={e => setForm(s => ({ ...s, value: e.target.value }))} placeholder={form.priceType === 'fixed' ? 'Set price' : '% off'} required />
          <input type="number" min="0" value={form.bonusPoints} onChange={e => setForm(s => ({ ...s, bonusPoints: e.target.value }))} placeholder="Bonus pts (optional)" />
          <input type="date" value={form.expiresAt} onChange={e => setForm(s => ({ ...s, expiresAt: e.target.value }))} title="Expires (optional)" />
        </div>
        {err && <div style={{ color: 'var(--red)', fontSize: '.82rem' }}>{err}</div>}
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="blitz-admin-btn small" type="submit" disabled={busy}>{editingId ? 'Save changes' : 'Create bundle'}</button>
          {editingId && <button type="button" className="blitz-admin-btn small" onClick={reset}>Cancel</button>}
        </div>
      </form>

      {bundles.length === 0 ? <p className="blitz-admin-empty">No combo deals yet.</p> : (
        <div className="blitz-admin-list">
          {bundles.map(b => (
            <div className="cr-row" key={b._id} style={{ opacity: b.active ? 1 : 0.55 }}>
              <div className="cr-info">
                <b>{b.name} {b.active ? '' : '(off)'}</b>
                <span className="blitz-admin-muted">{(b.items || []).map(i => `${i.qty}× ${i.name || pname(i.productId)}`).join(' + ')}</span>
                <span className="cr-date">{money(b.normalPrice)} → <b style={{ color: 'var(--green)' }}>{money(b.bundlePrice)}</b> · save {money(b.savings)}{b.bonusPoints ? ` · +${b.bonusPoints} pts` : ''}{b.expiresAt ? ` · till ${when(b.expiresAt).split(',')[0]}` : ''}</span>
              </div>
              <div className="cr-actions">
                <button className="cr-paid" onClick={() => toggle(b)}>{b.active ? 'Turn off' : 'Turn on'}</button>
                <button className="cr-paid" onClick={() => edit(b)}>Edit</button>
                <button className="pos-void" onClick={() => del(b)}>delete</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ===== DELIVERIES: rider run sheet, live GPS, assignment, slot settings =====
export function DeliveriesTab({ api, user }) {
  const isRider = user && user.role === 'rider';
  const canManage = user && (user.role === 'owner' || user.role === 'manager' || (user.permissions || []).includes('orders'));
  const [orders, setOrders] = useState([]);
  const [riders, setRiders] = useState([]);
  const [sharing, setSharing] = useState(null); // orderId whose GPS is being shared
  const [gpsNote, setGpsNote] = useState('');
  const watchRef = useRef(null);
  const lastSentRef = useRef(0);

  const load = useCallback(async () => {
    try {
      setOrders(await json(await api.authGet(api.API_URL + '/admin/rider/orders')));
      if (canManage) setRiders(await json(await api.authGet(api.API_URL + '/admin/riders')));
    } catch (e) { /* offline */ }
  }, [api, canManage]);
  useEffect(() => { load(); const id = setInterval(load, 20000); return () => clearInterval(id); }, [load]);
  useEffect(() => () => { if (watchRef.current !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchRef.current); }, []);

  const stopSharing = () => {
    if (watchRef.current !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchRef.current);
    watchRef.current = null; setSharing(null); setGpsNote('');
  };
  const shareGps = (orderId) => {
    if (!navigator.geolocation) { alert('This device cannot share its location.'); return; }
    stopSharing();
    setSharing(orderId); setGpsNote('Finding your location…');
    watchRef.current = navigator.geolocation.watchPosition(async (pos) => {
      if (Date.now() - lastSentRef.current < 15000) return; // every ~15s is plenty
      lastSentRef.current = Date.now();
      const r = await api.authPost(api.API_URL + `/admin/rider/orders/${orderId}/location`, { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy) });
      const d = await json(r);
      setGpsNote(d.success ? `📡 Sharing live location (±${Math.round(pos.coords.accuracy)}m) — keep this screen open` : (d.error || 'Could not send location'));
    }, (err) => setGpsNote('Location error: ' + err.message), { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
  };
  const act = async (orderId, action) => {
    const r = await api.authPost(api.API_URL + `/admin/rider/orders/${orderId}/${action}`, {});
    const d = await json(r);
    if (!d.success) { alert(d.error || 'Failed'); return; }
    if (action === 'start') shareGps(orderId);
    if (action === 'delivered') stopSharing();
    if (action === 'arrived') alert('The customer was told you have arrived.');
    load();
  };
  const assign = async (orderId, riderUserId) => {
    const d = await json(await api.authPut(api.API_URL + `/admin/orders/${orderId}/assign`, { riderUserId: riderUserId || null }));
    if (!d.success) alert(d.error || 'Failed'); load();
  };

  return (
    <div className="blitz-admin-body">
      <h2>🛵 {isRider ? 'My deliveries' : 'Deliveries'}</h2>
      {gpsNote && <div className="ax-gps">{gpsNote} {sharing && <button className="pos-void" onClick={stopSharing}>stop</button>}</div>}
      {orders.length === 0 ? <p className="blitz-admin-empty">{isRider ? 'No deliveries assigned to you right now.' : 'No active deliveries.'}</p> : (
        <div className="blitz-admin-list">
          {orders.map(o => {
            const mine = isRider || (o.rider && user && o.rider.userId === user.userId);
            const map = o.gpsCoords && o.gpsCoords.lat ? `https://www.google.com/maps/dir/?api=1&destination=${o.gpsCoords.lat},${o.gpsCoords.lng}` : null;
            return (
              <div key={o._id} className={`ax-card ${o.status}`}>
                <div className="blitz-admin-row-between">
                  <b>#{String(o._id).slice(-6)} · {o.customerName || 'Customer'}</b>
                  <span className={`ax-badge ${o.status}`}>{o.status.replace('_', ' ')}</span>
                </div>
                {o.deliverySlot && <div className="ax-slot">🕒 {o.deliverySlot.label}</div>}
                <div className="blitz-admin-muted">📍 {o.deliveryLocation || 'No address'}</div>
                <div className="blitz-admin-muted">{o.items.map(i => `${i.name} ×${i.quantity}${i.unit && i.unit !== 'pcs' ? ' ' + i.unit : ''}`).join(', ')}</div>
                <div className="ax-pay">{o.balanceDue > 0 ? <>💵 Collect <b>{money(o.balanceDue)}</b></> : <>✅ Paid</>}</div>
                <div className="ax-actions">
                  {o.customerPhone && <a className="blitz-admin-btn small" href={`tel:${o.customerPhone}`}>📞 Call</a>}
                  {map && <a className="blitz-admin-btn small" href={map} target="_blank" rel="noreferrer">🧭 Directions</a>}
                  {mine && o.status !== 'on_the_way' && <button className="blitz-admin-btn small" onClick={() => act(o._id, 'start')}>▶ Start delivery</button>}
                  {mine && o.status === 'on_the_way' && sharing !== String(o._id) && <button className="blitz-admin-btn small" onClick={() => shareGps(String(o._id))}>📡 Share location</button>}
                  {mine && o.status === 'on_the_way' && <button className="blitz-admin-btn small" onClick={() => act(o._id, 'arrived')}>📍 I'm here</button>}
                  {mine && o.status === 'on_the_way' && <button className="blitz-admin-btn small ax-green" onClick={() => act(o._id, 'delivered')}>✅ Delivered</button>}
                </div>
                {canManage && !isRider && (
                  <div className="ax-assign">
                    Rider:
                    <select value={o.rider ? o.rider.userId : ''} onChange={e => assign(o._id, e.target.value)}>
                      <option value="">— unassigned —</option>
                      {riders.map(r => <option key={r._id} value={r._id}>{r.name}</option>)}
                    </select>
                    {riders.length === 0 && <span className="blitz-admin-muted">Add a login with role "rider" in Staff.</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {canManage && !isRider && <SlotSettings api={api} user={user} />}
    </div>
  );
}

function SlotSettings({ api, user }) {
  const [s, setS] = useState(null);
  const [saved, setSaved] = useState('');
  useEffect(() => { api.authGet(api.API_URL + '/admin/delivery/settings').then(json).then(setS).catch(() => {}); }, [api]);
  if (!s || s.error) return null;
  const canEdit = user && (user.role === 'owner' || user.role === 'manager');
  const setSlot = (i, k, v) => setS(x => ({ ...x, slots: x.slots.map((sl, j) => (j === i ? { ...sl, [k]: v } : sl)) }));
  const save = async () => {
    const d = await json(await api.authPut(api.API_URL + '/admin/delivery/settings', s));
    if (d.success) { setS(d.settings); setSaved('✅ Saved'); setTimeout(() => setSaved(''), 2500); } else alert(d.error || 'Failed');
  };
  return (
    <div className="ax-section" onKeyDown={canEdit ? enterTo(save) : undefined}>
      <h3>🕒 Delivery time slots</h3>
      <label className="ax-check"><input type="checkbox" checked={!!s.slotsEnabled} disabled={!canEdit} onChange={e => setS(x => ({ ...x, slotsEnabled: e.target.checked }))} /> Customers pick a delivery time at checkout</label>
      <div className="ax-row">
        <label>Days ahead<input type="number" min="0" max="7" value={s.daysAhead} disabled={!canEdit} onChange={e => setS(x => ({ ...x, daysAhead: e.target.value }))} /></label>
        <label>Close slot (minutes before)<input type="number" min="0" value={s.cutoffMinutes} disabled={!canEdit} onChange={e => setS(x => ({ ...x, cutoffMinutes: e.target.value }))} /></label>
      </div>
      {s.slots.map((sl, i) => (
        <div key={i} className="ax-slotrow">
          <input value={sl.label} disabled={!canEdit} onChange={e => setSlot(i, 'label', e.target.value)} placeholder="Label" />
          <input type="time" value={sl.start} disabled={!canEdit} onChange={e => setSlot(i, 'start', e.target.value)} />
          <input type="time" value={sl.end} disabled={!canEdit} onChange={e => setSlot(i, 'end', e.target.value)} />
          <input type="number" min="0" value={sl.capacity} disabled={!canEdit} onChange={e => setSlot(i, 'capacity', e.target.value)} title="Orders per slot (0 = no limit)" />
          {canEdit && <button className="pos-void" onClick={() => setS(x => ({ ...x, slots: x.slots.filter((_, j) => j !== i) }))}>✕</button>}
        </div>
      ))}
      {canEdit && (
        <div className="ax-actions">
          <button className="blitz-admin-btn small" onClick={() => setS(x => ({ ...x, slots: [...x.slots, { id: 'slot' + Date.now().toString(36), label: 'New slot', start: '10:00', end: '12:00', capacity: 10 }] }))}>+ Add slot</button>
          <button className="blitz-admin-btn small ax-green" onClick={save}>Save slots</button> {saved}
        </div>
      )}
      <p className="blitz-admin-muted">Capacity is the number of orders per slot (0 = no limit). Slot times are shop time.</p>
    </div>
  );
}

// ===== SUPPLIERS & PURCHASE ORDERS =====
export function SuppliersTab({ api, user, onStockChanged }) {
  const blank = { name: '', phone: '', contactPerson: '', leadTimeDays: '', paymentTermsDays: '' };
  const [suppliers, setSuppliers] = useState([]);
  const [pos, setPos] = useState([]);
  const [suggest, setSuggest] = useState(null);
  const [coverDays, setCoverDays] = useState(14);
  const [form, setForm] = useState(blank);
  const [editing, setEditing] = useState(null);
  const [receiving, setReceiving] = useState(null);
  const [editingPo, setEditingPo] = useState(null);
  const [billsKey, setBillsKey] = useState(0);

  const load = useCallback(async () => {
    const [s, p] = await Promise.all([api.authGet(api.API_URL + '/admin/suppliers').then(json), api.authGet(api.API_URL + '/admin/purchase-orders').then(json)]);
    setSuppliers(Array.isArray(s) ? s : []); setPos(Array.isArray(p) ? p : []);
  }, [api]);
  const loadSuggest = useCallback(async () => {
    setSuggest(await json(await api.authGet(api.API_URL + '/admin/purchase-orders/suggest?coverDays=' + coverDays)));
  }, [api, coverDays]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadSuggest(); }, [loadSuggest]);

  const saveSupplier = async (e) => {
    e.preventDefault();
    const d = await json(editing ? await api.authPut(api.API_URL + '/admin/suppliers/' + editing, form) : await api.authPost(api.API_URL + '/admin/suppliers', form));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    setForm(blank); setEditing(null); load();
  };
  const delSupplier = async (id) => { if (!window.confirm('Delete this supplier? Products keep their stock.')) return; await api.authDelete(api.API_URL + '/admin/suppliers/' + id); load(); };

  const createPo = async (group) => {
    const items = group.items.map(i => ({ productId: i.productId, qty: i.suggestedQty, unitCost: i.unitCost }));
    const d = await json(await api.authPost(api.API_URL + '/admin/purchase-orders', { supplierId: group.supplierId, supplierName: group.supplierName, items }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    load(); loadSuggest();
    setEditingPo(d.purchaseOrder);
  };
  const poText = (po) => `Hello${po.supplierName ? ' ' + po.supplierName : ''}, BlitzMall order #${po.poNumber}:\n` + po.items.map(i => `• ${i.name} — ${i.qty}${i.unit && i.unit !== 'pcs' ? ' ' + i.unit : ''}`).join('\n') + `\nEstimated total ${money(po.total)}. Thank you!`;
  const markSent = async (po) => { await api.authPut(api.API_URL + '/admin/purchase-orders/' + po._id, { status: 'sent' }); load(); };
  const cancelPo = async (po) => { if (!window.confirm('Cancel this purchase order?')) return; await api.authPut(api.API_URL + '/admin/purchase-orders/' + po._id, { status: 'cancelled' }); load(); };
  const received = (d) => {
    setReceiving(null);
    const note = d.payment === 'credit' ? ` Added to what you owe, due ${new Date(d.dueDate).toLocaleDateString('en-KE')}.` : d.payment === 'paid' ? ' Recorded as an expense.' : '';
    alert(`✅ Stock updated, received ${money(d.receivedTotal)}.${note}`);
    load(); loadSuggest(); setBillsKey(k => k + 1); if (onStockChanged) onStockChanged();
  };

  return (
    <div className="blitz-admin-body">
      <h2>🚚 Suppliers & re-orders</h2>
      {receiving && <ReceiveModal api={api} po={receiving} supplier={suppliers.find(s => s._id === receiving.supplierId)} onClose={() => setReceiving(null)} onDone={received} />}
      {editingPo && <EditPoModal api={api} po={editingPo} onClose={() => setEditingPo(null)} onDone={() => { setEditingPo(null); load(); loadSuggest(); }} />}
      <SupplierBillsCard api={api} suppliers={suppliers} refreshKey={billsKey} />
      <AutoRestockSetting api={api} user={user} />
      <div className="ax-section">
        <div className="blitz-admin-row-between">
          <h3>📋 Suggested re-orders</h3>
          <label className="ax-inline">Cover <input type="number" min="3" max="60" value={coverDays} onChange={e => setCoverDays(e.target.value)} /> days</label>
        </div>
        {!suggest ? <p className="blitz-admin-muted">Loading…</p> : !suggest.suppliers || !suggest.suppliers.length ? <p className="blitz-admin-empty">Nothing needs re-ordering for the next {coverDays} days. 🎉</p> : suggest.suppliers.map(g => (
          <div key={g.supplierId || 'none'} className="ax-card">
            <div className="blitz-admin-row-between"><b>{g.supplierName}</b><span>{money(g.estimatedCost)}</span></div>
            {g.leadTimeDays > 0 && <div className="blitz-admin-muted">Takes {g.leadTimeDays} day{g.leadTimeDays === 1 ? '' : 's'} to arrive</div>}
            {g.items.map(i => (
              <div key={i.productId} className="blitz-admin-muted">
                {i.name}: {i.stock} left{i.onOrder ? `, ${i.onOrder} on order` : ''}{i.dailyRate ? ` · sells ${i.dailyRate}/day` : ''} → order <b>{i.suggestedQty}</b>
              </div>
            ))}
            <div className="ax-actions"><button className="blitz-admin-btn small" onClick={() => createPo(g)}>Create purchase order</button></div>
          </div>
        ))}
      </div>

      <div className="ax-section">
        <h3>🧾 Purchase orders</h3>
        {pos.length === 0 ? <p className="blitz-admin-empty">No purchase orders yet.</p> : pos.map(po => (
          <div key={po._id} className={`ax-card po-${po.status}`}>
            <div className="blitz-admin-row-between">
              <b>PO #{po.poNumber} · {po.supplierName}</b>
              <span>{po.autoDrafted && po.status === 'draft' && <span className="blitz-admin-muted">auto </span>}<span className={`ax-badge ${po.status}`}>{po.status}</span></span>
            </div>
            <div className="blitz-admin-muted">{po.items.map(i => `${i.name} ×${po.status === 'received' ? i.receivedQty : i.qty}`).join(', ')}</div>
            <div className="blitz-admin-muted">{when(po.createdAt)} · {money(po.status === 'received' ? po.receivedTotal : po.total)}</div>
            {['draft', 'sent'].includes(po.status) && (
              <div className="ax-actions">
                {po.supplierPhone && <a className="blitz-admin-btn small" href={waLink(po.supplierPhone, poText(po))} target="_blank" rel="noreferrer" onClick={() => markSent(po)}>💬 Send on WhatsApp</a>}
                {po.status === 'draft' && <button className="blitz-admin-btn small" onClick={() => setEditingPo(po)}>Edit</button>}
                {po.status === 'draft' && <button className="blitz-admin-btn small" onClick={() => markSent(po)}>Mark sent</button>}
                <button className="blitz-admin-btn small ax-green" onClick={() => setReceiving(po)}>📦 Receive goods</button>
                <button className="pos-void" onClick={() => cancelPo(po)}>cancel</button>
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="ax-section">
        <h3>🏭 Suppliers</h3>
        <form className="ax-row" onSubmit={saveSupplier}>
          <input placeholder="Supplier name *" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} required />
          <input placeholder="Phone (WhatsApp)" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} />
          <input placeholder="Contact person" value={form.contactPerson} onChange={e => setForm(f => ({ ...f, contactPerson: e.target.value }))} />
          <input type="number" placeholder="Lead time (days)" value={form.leadTimeDays} onChange={e => setForm(f => ({ ...f, leadTimeDays: e.target.value }))} />
          <input type="number" placeholder="Pay within (days)" value={form.paymentTermsDays} onChange={e => setForm(f => ({ ...f, paymentTermsDays: e.target.value }))} />
          <button className="blitz-admin-btn small" type="submit">{editing ? 'Save' : '+ Add supplier'}</button>
          {editing && <button type="button" className="pos-void" onClick={() => { setEditing(null); setForm(blank); }}>cancel</button>}
        </form>
        {suppliers.map(s => (
          <div key={s._id} className="ax-card blitz-admin-row-between">
            <div><b>{s.name}</b><div className="blitz-admin-muted">{[s.contactPerson, s.phone, s.productCount ? `${s.productCount} products` : '', s.leadTimeDays ? `${s.leadTimeDays}d delivery` : '', s.paymentTermsDays !== undefined ? `pay in ${s.paymentTermsDays}d` : ''].filter(Boolean).join(' · ')}</div></div>
            <div className="ax-actions">
              <button className="blitz-admin-btn small" onClick={() => { setEditing(s._id); setForm({ name: s.name, phone: s.phone, contactPerson: s.contactPerson, leadTimeDays: s.leadTimeDays, paymentTermsDays: s.paymentTermsDays ?? '' }); }}>edit</button>
              <button className="pos-void" onClick={() => delSupplier(s._id)}>delete</button>
            </div>
          </div>
        ))}
        <p className="blitz-admin-muted">Link products to a supplier in Inventory → edit product → Supplier.</p>
      </div>
    </div>
  );
}

// ===== STOCK-TAKE =====
export function StockTakeTab({ api, products = [], onApplied }) {
  const [take, setTake] = useState(null);
  const [history, setHistory] = useState([]);
  const [search, setSearch] = useState('');
  const [count, setCount] = useState('');
  const [picked, setPicked] = useState(null);
  const [result, setResult] = useState(null);
  const inputRef = useRef(null);

  const load = useCallback(async () => {
    const list = await json(await api.authGet(api.API_URL + '/admin/stock-takes'));
    const arr = Array.isArray(list) ? list : [];
    setHistory(arr.filter(t => t.status !== 'open'));
    setTake(arr.find(t => t.status === 'open') || null);
  }, [api]);
  useEffect(() => { load(); }, [load]);

  const start = async () => { const d = await json(await api.authPost(api.API_URL + '/admin/stock-takes', {})); if (d.success) { setTake(d.stockTake); setResult(null); } };
  const matches = search.trim() ? products.filter(p => p.name.toLowerCase().includes(search.toLowerCase()) || (p.barcode && p.barcode === search.trim())).slice(0, 6) : [];
  const pick = (p) => { setPicked(p); setSearch(''); setCount(''); setTimeout(() => inputRef.current && inputRef.current.focus(), 50); };
  const saveCount = async (e) => {
    e.preventDefault();
    if (!picked || count === '') return;
    const d = await json(await api.authPut(api.API_URL + `/admin/stock-takes/${take._id}/count`, { productId: picked._id, counted: count }));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    setTake(t => ({ ...t, counts: { ...(t.counts || {}), [picked._id]: { productId: picked._id, name: picked.name, counted: d.counted, expected: d.expected } } }));
    setPicked(null); setCount('');
  };
  const apply = async () => {
    if (!window.confirm('Apply the counts? Stock for every counted product will be corrected.')) return;
    const d = await json(await api.authPost(api.API_URL + `/admin/stock-takes/${take._id}/apply`, {}));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    setResult(d); setTake(null); load(); if (onApplied) onApplied();
  };
  const cancel = async () => { if (!window.confirm('Discard this stock-take?')) return; await api.authPost(api.API_URL + `/admin/stock-takes/${take._id}/cancel`, {}); setTake(null); load(); };
  const counts = take ? Object.values(take.counts || {}) : [];

  return (
    <div className="blitz-admin-body">
      <h2>📋 Stock-take</h2>
      {result && (
        <div className="ax-card ax-result">
          <b>✅ Stock-take applied</b>
          <div>{result.summary.counted} counted · {result.summary.matched} matched · short {result.summary.shortUnits} · over {result.summary.overUnits}</div>
          <div>Net value change: <b className={result.summary.netValue < 0 ? 'ax-red' : ''}>{money(result.summary.netValue)}</b></div>
        </div>
      )}
      {!take ? (
        <div className="ax-section">
          <p className="blitz-admin-muted">Count what is on the shelves; the app works out the difference and fixes the stock numbers. Sales made while you count are kept.</p>
          <button className="blitz-admin-btn" onClick={start}>▶ Start a stock-take</button>
        </div>
      ) : (
        <div className="ax-section">
          <div className="blitz-admin-row-between"><b>Stock-take #{take.number}</b><span className="blitz-admin-muted">started {when(take.startedAt)}</span></div>
          {!picked ? (
            <>
              <input className="blitz-admin-search" autoFocus placeholder="Scan barcode or type product name…" value={search} onChange={e => setSearch(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && matches[0]) { e.preventDefault(); pick(matches[0]); } }} />
              {matches.map(p => <button key={p._id} type="button" className="ax-pick" onClick={() => pick(p)}>{p.name} <span className="blitz-admin-muted">system: {p.stock ?? '—'}{p.unit && p.unit !== 'pcs' ? ' ' + p.unit : ''}</span></button>)}
            </>
          ) : (
            <form className="ax-row" onSubmit={saveCount}>
              <b>{picked.name}</b>
              <input ref={inputRef} type="number" step="0.01" min="0" placeholder="Counted on shelf" value={count} onChange={e => setCount(e.target.value)} />
              <button className="blitz-admin-btn small" type="submit">Save count</button>
              <button type="button" className="pos-void" onClick={() => setPicked(null)}>back</button>
            </form>
          )}
          <div className="ax-counts">
            {counts.length === 0 ? <p className="blitz-admin-empty">No products counted yet.</p> : counts.map(c => {
              const delta = Math.round((c.counted - c.expected) * 100) / 100;
              return <div key={c.productId} className="blitz-admin-row-between"><span>{c.name}</span><span>counted <b>{c.counted}</b> · system {c.expected} · <b className={delta < 0 ? 'ax-red' : delta > 0 ? 'ax-greentext' : ''}>{delta > 0 ? '+' : ''}{delta}</b></span></div>;
            })}
          </div>
          <div className="ax-actions">
            <button className="blitz-admin-btn ax-green" disabled={!counts.length} onClick={apply}>Apply {counts.length} count{counts.length === 1 ? '' : 's'}</button>
            <button className="pos-void" onClick={cancel}>discard</button>
          </div>
        </div>
      )}
      {history.length > 0 && (
        <div className="ax-section">
          <h3>History</h3>
          {history.map(h => (
            <div key={h._id} className="blitz-admin-row-between ax-hist">
              <span>#{h.number} · {when(h.appliedAt || h.startedAt)} · {h.status}</span>
              {h.summary && <span>{h.summary.counted} items · {money(h.summary.netValue)}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ===== TAX (eTIMS) =====
export function TaxTab({ api, user }) {
  const isOwner = user && user.role === 'owner';
  const [data, setData] = useState(null);
  const [settings, setSettings] = useState(null);
  const [summary, setSummary] = useState(null);
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const load = useCallback(async () => {
    const [inv, s] = await Promise.all([api.authGet(api.API_URL + '/admin/tax/invoices').then(json), api.authGet(api.API_URL + '/admin/tax/settings').then(json)]);
    setData(inv); setSettings(s && s.settings ? s : null);
  }, [api]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api.authGet(api.API_URL + '/admin/tax/summary?month=' + month).then(json).then(setSummary).catch(() => {}); }, [api, month]);

  const save = async () => {
    const d = await json(await api.authPut(api.API_URL + '/admin/tax/settings', settings.settings));
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert('✅ Tax settings saved'); load();
  };
  const retry = async () => { const d = await json(await api.authPost(api.API_URL + '/admin/tax/retry', {})); alert(d.success ? `Sent ${d.attempted} invoice(s) to eTIMS.` : d.error); load(); };
  const set = (k, v) => setSettings(s => ({ ...s, settings: { ...s.settings, [k]: v } }));
  const statusLabel = { pending: '⏳ waiting', failed: '⚠️ failed', submitted: '✅ sent to KRA', not_connected: '📦 queued' };

  return (
    <div className="blitz-admin-body">
      <h2>🧾 Tax invoices (KRA eTIMS)</h2>
      {settings && (
        <div className="ax-section" onKeyDown={isOwner ? enterTo(save) : undefined}>
          <label className="ax-check"><input type="checkbox" checked={!!settings.settings.enabled} disabled={!isOwner} onChange={e => set('enabled', e.target.checked)} /> Issue a tax invoice for every sale and delivered order</label>
          <div className="ax-row">
            <label>KRA PIN<input value={settings.settings.kraPin} disabled={!isOwner} placeholder="P051234567X" onChange={e => set('kraPin', e.target.value.toUpperCase())} /></label>
            <label>Business name<input value={settings.settings.businessName} disabled={!isOwner} onChange={e => set('businessName', e.target.value)} /></label>
            <label>Branch ID<input value={settings.settings.branchId} disabled={!isOwner} onChange={e => set('branchId', e.target.value)} /></label>
            <label>Default tax category
              <select value={settings.settings.defaultCategory} disabled={!isOwner} onChange={e => set('defaultCategory', e.target.value)}>
                {Object.entries(settings.categories).map(([k, c]) => <option key={k} value={k}>{k} · {c.label}</option>)}
              </select>
            </label>
          </div>
          <label className="ax-check"><input type="checkbox" checked={!!settings.settings.pricesIncludeVat} disabled={!isOwner} onChange={e => set('pricesIncludeVat', e.target.checked)} /> Shelf prices already include VAT</label>
          {isOwner && <button className="blitz-admin-btn small ax-green" onClick={save}>Save tax settings</button>}
          <div className={`ax-note ${settings.connected ? 'ok' : ''}`}>
            {settings.connected
              ? '✅ Connected to an eTIMS VSCU — invoices are sent to KRA automatically and retried if they fail.'
              : '📦 Not connected to KRA yet. Invoices are numbered and kept here; once KRA onboarding gives you a VSCU/OSCU connection, set ETIMS_VSCU_URL on the server and the queue is sent automatically.'}
          </div>
        </div>
      )}
      {summary && (
        <div className="ax-section">
          <div className="blitz-admin-row-between"><h3>VAT summary</h3><input type="month" value={month} onChange={e => setMonth(e.target.value)} /></div>
          <div>{summary.invoices} documents · sales {money(summary.gross)} · tax <b>{money(summary.tax)}</b></div>
          {Object.entries(summary.byCategory || {}).map(([k, c]) => <div key={k} className="blitz-admin-muted">{k} · {c.label}: taxable {money(c.taxable)} · tax {money(c.tax)}</div>)}
        </div>
      )}
      {data && data.invoices && (
        <div className="ax-section">
          <div className="blitz-admin-row-between">
            <h3>Invoices</h3>
            <span className="blitz-admin-muted">{data.counts.submitted} sent · {data.counts.notConnected + data.counts.pending} queued · {data.counts.failed} failed</span>
          </div>
          {data.connected && (data.counts.failed + data.counts.pending + data.counts.notConnected) > 0 && <button className="blitz-admin-btn small" onClick={retry}>Send queued invoices now</button>}
          {data.invoices.length === 0 ? <p className="blitz-admin-empty">No invoices yet{settings && !settings.settings.enabled ? ' — switch tax invoices on above' : ''}.</p> : data.invoices.map(inv => (
            <div key={inv.invoiceNo} className="blitz-admin-row-between ax-hist">
              <span>{inv.type === 'credit_note' ? '↩️ Credit note' : '🧾 Invoice'} #{inv.invoiceNo}{inv.originalInvoiceNo ? ` (for #${inv.originalInvoiceNo})` : ''} · {inv.source} · {when(inv.createdAt)}</span>
              <span>{money(inv.gross)} · VAT {money(inv.totalTax)} · {statusLabel[inv.status] || inv.status}{inv.lastError ? ` — ${inv.lastError}` : ''}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ===== NIGHTLY CLOSING REPORT (Records tab) =====
export function DailyReportCard({ api, user }) {
  const isOwner = user && user.role === 'owner';
  const canSend = user && (user.role === 'owner' || user.role === 'manager');
  const [date, setDate] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' }));
  const [rep, setRep] = useState(null);
  const [cfg, setCfg] = useState(null);
  const [note, setNote] = useState('');
  useEffect(() => { api.authGet(api.API_URL + '/admin/reports/daily?date=' + date).then(json).then(setRep).catch(() => {}); }, [api, date]);
  useEffect(() => { api.authGet(api.API_URL + '/admin/reports/settings').then(json).then(setCfg).catch(() => {}); }, [api]);
  const send = async () => {
    const d = await json(await api.authPost(api.API_URL + '/admin/reports/daily/send', { date }));
    setNote(d.success ? `Sent — ${d.pushed} phone(s) notified${d.sms ? ' + SMS' : ''}.` : (d.error || 'Failed'));
  };
  const saveCfg = async () => {
    const d = await json(await api.authPut(api.API_URL + '/admin/reports/settings', cfg));
    setNote(d.success ? '✅ Report settings saved' : (d.error || 'Failed'));
  };
  const r = rep && rep.report;
  return (
    <div className="ax-section">
      <div className="blitz-admin-row-between"><h3>📊 Closing report</h3><input type="date" value={date} onChange={e => setDate(e.target.value)} /></div>
      {!r ? <p className="blitz-admin-muted">Loading…</p> : (
        <>
          <div className="ax-kpis">
            <div><small>Sales</small><b>{money(r.revenue)}</b><span>{r.count} txns</span></div>
            <div><small>Cash / M-Pesa</small><b>{money(r.cash)}</b><span>{money(r.mpesa)}{r.airtel > 0 ? ` · Airtel ${money(r.airtel)}` : ''}</span></div>
            <div><small>Profit</small><b>{money(r.profit)}</b><span>net {money(r.net)}</span></div>
            <div><small>Online orders</small><b>{r.orderCount}</b><span>{r.pendingOrders} pending</span></div>
          </div>
          <pre className="ax-report">{rep.text}</pre>
        </>
      )}
      {canSend && <button className="blitz-admin-btn small" onClick={send}>📲 Send this report now</button>}
      {cfg && !cfg.error && (
        <div className="ax-row" onKeyDown={isOwner ? enterTo(saveCfg) : undefined}>
          <label className="ax-check"><input type="checkbox" checked={!!cfg.enabled} disabled={!isOwner} onChange={e => setCfg(c => ({ ...c, enabled: e.target.checked }))} /> Send automatically every night</label>
          <label>at<input type="time" value={cfg.sendAt} disabled={!isOwner} onChange={e => setCfg(c => ({ ...c, sendAt: e.target.value }))} /></label>
          <label>SMS copy to<input value={cfg.smsTo} disabled={!isOwner} placeholder="07…" onChange={e => setCfg(c => ({ ...c, smsTo: e.target.value }))} /></label>
          {isOwner && <button className="blitz-admin-btn small" onClick={saveCfg}>Save</button>}
        </div>
      )}
      {note && <div className="blitz-admin-muted">{note}</div>}
      <p className="blitz-admin-muted">The automatic report goes to the owner's phone (push) and, if set, by SMS.</p>
    </div>
  );
}

// ===== PRODUCT REVIEWS (Reviews tab) =====
export function ProductReviewsAdmin({ api, canModerate }) {
  const [list, setList] = useState([]);
  const load = useCallback(async () => { const d = await json(await api.authGet(api.API_URL + '/admin/product-reviews')); setList(Array.isArray(d) ? d : []); }, [api]);
  useEffect(() => { load(); }, [load]);
  const toggle = async (r) => { await api.authPut(api.API_URL + '/admin/product-reviews/' + r._id, { hidden: !r.hidden }); load(); };
  const del = async (r) => { if (!window.confirm('Delete this product review?')) return; await api.authDelete(api.API_URL + '/admin/product-reviews/' + r._id); load(); };
  return (
    <div className="ax-section">
      <h3>🛍️ Product reviews ({list.length})</h3>
      {list.length === 0 ? <p className="blitz-admin-empty">No product reviews yet.</p> : list.map(r => (
        <div key={r._id} className={`ax-card ${r.hidden ? 'ax-hidden' : ''}`}>
          <div className="blitz-admin-row-between"><b>{r.productName}</b><span>{'★'.repeat(r.rating)}{'☆'.repeat(5 - r.rating)}</span></div>
          {r.comment && <div>{r.comment}</div>}
          <div className="blitz-admin-muted">{r.name} {r.phoneTail} · {when(r.updatedAt || r.createdAt)}{r.hidden ? ' · hidden from shoppers' : ''}</div>
          {canModerate && <div className="ax-actions"><button className="blitz-admin-btn small" onClick={() => toggle(r)}>{r.hidden ? 'Show' : 'Hide'}</button><button className="pos-void" onClick={() => del(r)}>delete</button></div>}
        </div>
      ))}
    </div>
  );
}

// ===== CUSTOMERS DASHBOARD (owner) =====
// Every customer with their money, points and info so the owner can look someone
// up, confirm it's them, and RESET a locked-out account's PIN (never see the PIN).
export function CustomersTab({ api }) {
  const [rows, setRows] = useState([]);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);   // selected phone
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const load = useCallback(async (query = '') => {
    setLoading(true);
    try {
      const d = await json(await api.authGet(api.API_URL + '/admin/customers' + (query ? '?q=' + encodeURIComponent(query) : '')));
      setRows(Array.isArray(d.customers) ? d.customers : []);
    } catch (e) { setRows([]); }
    setLoading(false);
  }, [api]);

  useEffect(() => { load(''); }, [load]);
  // Debounced search as the owner types.
  useEffect(() => {
    const id = setTimeout(() => load(q.trim()), 300);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const openDetail = async (phone) => {
    setSelected(phone); setDetail(null); setDetailLoading(true);
    try { setDetail(await json(await api.authGet(api.API_URL + '/admin/customers/' + encodeURIComponent(phone)))); }
    catch (e) { setDetail(null); }
    setDetailLoading(false);
  };

  // Reset PIN / delete / wipe re-confirm the owner's password (and
  // authenticator code) in a modal before the server will act.
  const resetPin = async (phone, name) => {
    const out = await api.askReauth({
      title: `Reset the PIN for ${name || phone}?`,
      message: "This signs them out and lets them set a NEW PIN the next time they open the app. Their wallet money, points and orders are NOT affected. Only do this after you've confirmed it's really them (ask their security question).",
      confirmLabel: 'Reset PIN',
      run: (creds) => api.authPost(api.API_URL + '/admin/customers/' + encodeURIComponent(phone) + '/reset-pin', creds)
    });
    if (!out) return;
    const d = out.data;
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert('✅ ' + (d.message || 'PIN reset.'));
    openDetail(phone); load(q.trim());
  };

  // A walk-in's points and wallet cash go to whoever signs up with the number,
  // so the owner says when it's really them.
  const allowSignup = async (phone) => {
    const out = await api.askReauth({
      title: `Let ${phone} sign up?`,
      message: 'Whoever creates the account in the next hour gets the points, wallet money and lay-bys held for this number. Only do this when you are sure it is really them, for example while they are at the counter.',
      confirmLabel: 'Allow sign-up',
      run: (creds) => api.authPost(api.API_URL + '/admin/customers/' + encodeURIComponent(phone) + '/allow-signup', creds)
    });
    if (!out) return;
    const d = out.data;
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert('✅ ' + (d.message || 'They can sign up now.'));
    openDetail(phone);
  };

  const makeOwner = async (phone, name) => {
    const out = await api.askReauth({
      title: `Make ${name || phone} YOUR owner account?`,
      message: 'It gets the 👑 Owner label and a one-time 1,000,000-point starter boost (Platinum). Any other account labelled Owner loses the label.',
      confirmLabel: 'Make owner account',
      run: (creds) => api.authPost(api.API_URL + '/admin/customers/' + encodeURIComponent(phone) + '/make-owner', creds)
    });
    if (!out) return;
    const d = out.data;
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert(`👑 Done — ${d.boosted ? '1,000,000 points added. ' : ''}Balance ${Number(d.points).toLocaleString('en-KE')} pts (${d.tier}).`);
    openDetail(phone); load(q.trim());
  };

  const deleteOne = async (phone, name) => {
    const out = await api.askReauth({
      title: `Delete ${name || phone}'s account?`,
      message: 'Their points, wallet, AI chats, baskets and vouchers are removed (a backup copy is kept). Orders stay. If the number has old orders, debts or receipts, it can only sign up again when you allow it here.',
      confirmLabel: 'Delete account',
      run: (creds) => api.authPost(api.API_URL + '/admin/customers/' + encodeURIComponent(phone) + '/delete', creds)
    });
    if (!out) return;
    const d = out.data;
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert('✅ Account deleted.');
    setSelected(null); setDetail(null); load(q.trim());
  };

  // Two-step: preview what would go, then the owner types the phrase to confirm.
  const wipeAll = async () => {
    const p = await json(await api.authPost(api.API_URL + '/admin/customers/wipe', { dryRun: true }));
    if (!p.success) { alert(p.error || 'Failed'); return; }
    const c = p.counts || {};
    // A real modal, not window.prompt (the Electron PC app has no prompt()).
    const out = await api.askReauth({
      title: 'DELETE ALL CUSTOMERS?',
      message: `${c.customers || 0} accounts, their points, wallets (KES ${Number(p.walletMoney || 0).toLocaleString('en-KE')} total), AI chats, baskets and personal vouchers will be removed. ` +
        (p.keptOwnerAccounts ? 'Your 👑 Owner account is kept. ' : '') +
        'Orders, sales, tax invoices and credit debts are kept. A backup copy is saved so this can be undone.',
      typeToConfirm: 'DELETE ALL CUSTOMERS',
      confirmLabel: 'Delete all customers',
      run: ({ typed, ...creds }) => api.authPost(api.API_URL + '/admin/customers/wipe', { confirm: typed, ...creds })
    });
    if (!out) return;
    const d = out.data;
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert(`✅ Deleted ${(d.deleted && d.deleted.customers) || 0} customer accounts. Backup: ${d.wipeId}`);
    setSelected(null); setDetail(null); load(q.trim());
  };

  // Data Protection Act requests made in person or by phone.
  const exportData = async (phone) => {
    try {
      const r = await api.authGet(api.API_URL + '/admin/customers/' + encodeURIComponent(phone) + '/export');
      const d = await json(r);
      if (!r.ok) { alert(d.error || 'Failed'); return; }
      const url = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = `customer-${phone}-data.json`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { alert('Network error'); }
  };
  const eraseData = async (phone, name) => {
    const out = await api.askReauth({
      title: `Erase ${name || phone}'s personal data?`,
      message: 'For a data-protection request. Their account, points, vouchers, chats and messages are deleted for good (no backup copy). Orders and sales stay for tax, but without their name, number or address. Wallet cash, debts and open orders must be settled first.',
      confirmLabel: 'Erase for good',
      run: (creds) => api.authPost(api.API_URL + '/admin/customers/' + encodeURIComponent(phone) + '/erase', creds)
    });
    if (!out) return;
    const d = out.data;
    if (!d.success) { alert(d.error || 'Failed'); return; }
    alert('✅ Personal data erased. Their old orders now show as "Deleted customer".');
    setSelected(null); setDetail(null); load(q.trim());
  };

  const S = detail && detail.security ? detail.security : {};
  return (
    <div className="blitz-admin-body">
      <div className="blitz-admin-row-between">
        <h2>👥 Customers</h2>
        <span className="blitz-admin-muted" style={{ fontSize: '.78rem' }}>Owner · {rows.length} shown</span>
      </div>
      <div className="ax-actions" style={{ marginBottom: 10 }}>
        <button className="pos-void" onClick={wipeAll}>🗑️ Delete all customers</button>
      </div>
      <input
        placeholder="🔍 Search name or phone (walk-ins too)…" value={q} onChange={e => setQ(e.target.value)}
        style={{ width: '100%', maxWidth: 420, marginBottom: 12, padding: '10px 12px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--card)', color: 'var(--text)' }}
      />

      {loading ? <p className="blitz-admin-muted">Loading…</p> : rows.length === 0 ? <p className="blitz-admin-empty">No customers found.</p> : (
        <div className="blitz-admin-list">
          {rows.map(c => (
            <div key={c.phone} className="exp-row" style={{ cursor: 'pointer' }} onClick={() => openDetail(c.phone)}>
              <div>
                <b>{c.name || '(no name)'}</b>
                {c.isOwner && <span className="ax-badge" style={{ marginLeft: 6 }}>👑 Owner</span>}
                {c.locked && <span className="ax-badge cancelled" style={{ marginLeft: 6 }}>locked</span>}
                {!c.hasPin && <span className="blitz-admin-muted" style={{ marginLeft: 6 }}>{c.walkIn ? 'walk-in, no app account' : 'no PIN'}</span>}
                <div className="blitz-admin-muted">{c.phone} · {c.tier} · {c.orderCount} orders</div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div><b>{money(c.walletBalance)}</b></div>
                <div className="blitz-admin-muted">{c.points} pts</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {selected && (
        <div className="ax-section" style={{ marginTop: 16 }}>
          <div className="blitz-admin-row-between">
            <h3>Customer details</h3>
            <button className="pos-void" onClick={() => { setSelected(null); setDetail(null); }}>close</button>
          </div>
          {detailLoading ? <p className="blitz-admin-muted">Loading…</p> : !detail || detail.error ? <p className="blitz-admin-empty">Could not load this customer.</p> : (
            <div className="ax-card">
              <div className="blitz-admin-row-between"><b style={{ fontSize: '1.05rem' }}>{detail.name || '(no name)'}{detail.isOwner && ' 👑 Owner'}</b><span>{detail.phone}</span></div>
              <div className="blitz-admin-muted">Member since {when(detail.createdAt) || '—'} · last seen {when(detail.lastLoginAt) || '—'}</div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, margin: '12px 0' }}>
                <div><span className="blitz-admin-muted">Wallet</span><br /><b>{money(detail.walletBalance)}</b></div>
                <div><span className="blitz-admin-muted">Points</span><br /><b>{detail.points}</b> <span className="blitz-admin-muted">({detail.tier})</span></div>
                <div><span className="blitz-admin-muted">Orders</span><br /><b>{detail.orderCount}</b></div>
                <div><span className="blitz-admin-muted">Spent</span><br /><b>{money(detail.totalSpent)}</b></div>
                {detail.outstandingDebt > 0 && <div><span className="blitz-admin-muted">Owes</span><br /><b style={{ color: '#ff5a5f' }}>{money(detail.outstandingDebt)}</b></div>}
              </div>
              {detail.lastAddress && (detail.lastAddress.location || detail.lastAddress.area) && (
                <div className="blitz-admin-muted">📍 {detail.lastAddress.location} {detail.lastAddress.area}</div>
              )}
              {detail.referralCode && <div className="blitz-admin-muted">Referral code {detail.referralCode} · referred {detail.referralCount}</div>}

              <div className="ax-section">
                <h4>🔐 Account & recovery</h4>
                <div className="blitz-admin-muted">
                  PIN: {S.hasPin ? '✅ set' : '❌ not set'}{S.locked ? ' · 🔒 LOCKED' : ''}{S.failedPinAttempts ? ` · ${S.failedPinAttempts} failed tries` : ''}
                </div>
                <div className="blitz-admin-muted">Security question: {S.securityQuestion || '—'}</div>
                {S.signupBlocked && (
                  <div style={{ margin: '8px 0' }}>
                    <div className="blitz-admin-muted">{S.signupAllowedUntil
                      ? `✅ They can sign up until ${new Date(S.signupAllowedUntil).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' })}.`
                      : 'This number has no PIN yet. Signing up is blocked so a stranger can\'t take what it holds.'}</div>
                    <div className="ax-actions"><button className="blitz-admin-btn small" onClick={() => allowSignup(detail.phone)}>Let them sign up (1 hour)</button></div>
                  </div>
                )}
                {!detail.walkIn && <div className="ax-actions">
                  <button className="blitz-admin-btn small" onClick={() => resetPin(detail.phone, detail.name)}>Reset PIN (recover account)</button>
                  {!detail.isOwner && <button className="blitz-admin-btn small" onClick={() => makeOwner(detail.phone, detail.name)}>👑 Make this my owner account</button>}
                  <button className="pos-void" onClick={() => deleteOne(detail.phone, detail.name)}>🗑️ Delete this customer</button>
                </div>}
                <div className="ax-actions">
                  <button className="blitz-admin-btn small" onClick={() => exportData(detail.phone)}>📄 Download their data</button>
                  {!detail.isOwner && <button className="pos-void" onClick={() => eraseData(detail.phone, detail.name)}>🧹 Erase personal data (data request)</button>}
                </div>
                {!detail.walkIn && <p className="blitz-admin-muted" style={{ fontSize: '.72rem' }}>Resets the PIN only — you never see it. Confirm it's really them first (ask their security question). Money, points and orders stay safe.</p>}
              </div>

              <div className="ax-section">
                <h4>🤖 AI chats ({detail.aiChats ? detail.aiChats.length : 0})</h4>
                {!detail.aiChats || detail.aiChats.length === 0 ? <p className="blitz-admin-muted">No AI conversations yet.</p> : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 320, overflowY: 'auto' }}>
                    {detail.aiChats.map((m, i) => (
                      <div key={i} style={{ borderLeft: '2px solid var(--line)', paddingLeft: 10 }}>
                        <div>🧑 {m.message}</div>
                        <div className="blitz-admin-muted">🤖 {m.response}</div>
                        <div className="blitz-admin-muted" style={{ fontSize: '.65rem' }}>{when(m.createdAt)}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {detail.walletLedger && detail.walletLedger.length > 0 && (
                <div className="ax-section">
                  <h4>💰 Wallet history</h4>
                  {detail.walletLedger.slice(0, 12).map((w, i) => (
                    <div key={i} className="blitz-admin-muted" style={{ fontSize: '.8rem' }}>
                      {when(w.createdAt)} · {w.type} · <b style={{ color: (w.amount || 0) >= 0 ? '#30d158' : '#ff5a5f' }}>{(w.amount || 0) >= 0 ? '+' : ''}{money(w.amount)}</b> → {money(w.balanceAfter)}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
