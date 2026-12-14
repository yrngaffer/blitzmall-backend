// Customer screens: repeat orders and lipa mdogo mdogo.
// ctx.api = { API_URL, custFetch }
import React, { useCallback, useEffect, useState } from 'react';
import { ScreenHeader, SettingsGroup, SettingsRow, Toggle, PillButton, ConfirmSheet } from '../components/SettingsKit';
import { t } from '../i18n';

const money = (n) => 'KES ' + (Math.round((n || 0) * 100) / 100).toLocaleString('en-KE');
const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HOURS = Array.from({ length: 15 }, (_, i) => 6 + i); // 6am to 8pm
const nice = (d) => (d ? new Date(d).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const lastRunText = (r) => {
  if (!r) return null;
  if (!r.ok) return `⚠️ ${r.error}`;
  if (r.skipped) return `${t('Last one skipped')} · ${nice(r.at)}`;
  return `${t('Last order')} ${money(r.total)} · ${nice(r.at)}`;
};
const shortDate = (d) => (d ? new Date(d).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short' }) : '');

async function call(api, path, options = {}) {
  const r = await api.custFetch(`${api.API_URL}${path}`, { headers: { 'Content-Type': 'application/json' }, ...options });
  const d = await r.json().catch(() => ({}));
  if (!r.ok && !d.error) d.error = t('Something went wrong');
  return d;
}

// ---------- REPEAT ORDERS ----------
function RepeatForm({ ctx, initial, onSaved, onCancel }) {
  const { api, cart, savedBaskets, showToast } = ctx;
  const [name, setName] = useState(initial?.name || '');
  const [items, setItems] = useState(initial?.items || cart.map(i => ({ _id: i._id || i.id, name: i.name, quantity: i.quantity })));
  const [days, setDays] = useState(initial?.days || [1, 2, 3, 4, 5]);
  const [hour, setHour] = useState(initial?.hour || 8);
  const [useWallet, setUseWallet] = useState(initial ? !!initial.useWallet : true);
  const [location, setLocation] = useState(initial?.deliveryLocation || '');
  const [busy, setBusy] = useState(false);
  const toggleDay = (d) => setDays(ds => ds.includes(d) ? ds.filter(x => x !== d) : [...ds, d].sort());
  const save = async () => {
    if (!items.length) { showToast(t('Add some products first — fill your cart or pick a saved basket')); return; }
    if (!days.length) { showToast(t('Pick at least one day')); return; }
    setBusy(true);
    const body = { name: name.trim() || t('My repeat order'), items, days, hour, useWallet, ...(location.trim() ? { deliveryLocation: location.trim() } : {}) };
    const d = initial
      ? await call(api, `/customer/repeat-orders/${initial._id}`, { method: 'PUT', body: JSON.stringify(body) })
      : await call(api, '/customer/repeat-orders', { method: 'POST', body: JSON.stringify(body) });
    setBusy(false);
    if (!d.success) { showToast(d.error || t('Could not save')); return; }
    showToast(`🔁 ${t('Saved')} — ${t('next order')} ${nice(d.repeatOrder.nextRunAt)}`);
    onSaved();
  };
  return (
    <>
      <SettingsGroup title={t('What to order')} footer={t('Prices are checked each time — you always pay the shelf price on the day.')}>
        {items.length === 0 && <SettingsRow icon="🛒" label={t('Your cart is empty')} sub={t('Fill your cart first, or load a saved basket below')} />}
        {items.map((it, i) => (
          <SettingsRow key={it._id} icon="📦" label={it.name} value={`× ${it.quantity}`} right={<button type="button" className="ui-header-back" aria-label={t('Remove')} onClick={() => setItems(xs => xs.filter((_, j) => j !== i))}>✕</button>} />
        ))}
        {!initial && cart.length > 0 && items.length === 0 && <SettingsRow icon="🛒" label={t('Use my cart')} onClick={() => setItems(cart.map(i => ({ _id: i._id || i.id, name: i.name, quantity: i.quantity })))} chevron />}
        {(savedBaskets || []).map(b => (
          <SettingsRow key={b._id} icon="📋" label={`${t('Use saved basket')}: ${b.basketName}`} onClick={() => { setItems(b.items.map(i => ({ _id: i._id, name: i.name, quantity: i.quantity }))); if (!name) setName(b.basketName); }} chevron />
        ))}
      </SettingsGroup>
      <SettingsGroup title={t('When')}>
        <div style={{ padding: 12 }}>
          <input className="field" placeholder={t('Name, e.g. Breakfast')} value={name} onChange={e => setName(e.target.value)} maxLength={40} style={{ width: '100%', marginBottom: 10 }} />
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="group" aria-label={t('Days')}>
            {DAY_LABELS.map((l, d) => (
              <button key={d} type="button" aria-pressed={days.includes(d)} onClick={() => toggleDay(d)} className={days.includes(d) ? 'btn-neon' : 'btn-ghost'} style={{ padding: '6px 10px', fontSize: '.78rem', minWidth: 44 }}>{t(l)}</button>
            ))}
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>{t('Deliver around')}
            <select className="field" value={hour} onChange={e => setHour(parseInt(e.target.value, 10))}>
              {HOURS.map(h => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
            </select>
          </label>
        </div>
      </SettingsGroup>
      <SettingsGroup title={t('Delivery & payment')}>
        <div style={{ padding: 12 }}>
          <input className="field" placeholder={t('Where to deliver (leave empty to use your last address)')} value={location} onChange={e => setLocation(e.target.value)} style={{ width: '100%' }} />
        </div>
        <SettingsRow icon="👛" label={t('Pay from my wallet first')} sub={t('Anything the wallet does not cover is paid on delivery')} right={<Toggle checked={useWallet} onChange={setUseWallet} label={t('Pay from my wallet first')} />} />
      </SettingsGroup>
      <div style={{ display: 'flex', gap: 10, padding: '0 16px 20px' }}>
        <PillButton onClick={save} disabled={busy}>{busy ? t('Saving…') : t('Save repeat order')}</PillButton>
        <PillButton kind="ghost" onClick={onCancel}>{t('Cancel')}</PillButton>
      </div>
    </>
  );
}

export function RepeatOrdersScreen({ ctx }) {
  const { api, goBack, showToast } = ctx;
  const [plans, setPlans] = useState(null);
  const [editing, setEditing] = useState(null); // null | 'new' | plan
  const [confirmDelete, setConfirmDelete] = useState(null);
  const load = useCallback(async () => { const d = await call(api, '/customer/repeat-orders'); setPlans(Array.isArray(d) ? d : []); }, [api]);
  useEffect(() => { load(); }, [load]);
  const toggle = async (p) => {
    const d = await call(api, `/customer/repeat-orders/${p._id}`, { method: 'PUT', body: JSON.stringify({ active: !p.active }) });
    if (!d.success) { showToast(d.error || t('Could not save')); return; }
    load();
  };
  const skip = async (p) => {
    const d = await call(api, `/customer/repeat-orders/${p._id}/skip`, { method: 'POST', body: '{}' });
    showToast(d.success ? `⏭️ ${t('Skipped')} — ${t('next order')} ${nice(d.nextRunAt)}` : (d.error || t('Could not skip')));
    load();
  };
  const remove = async () => {
    const p = confirmDelete; setConfirmDelete(null);
    await call(api, `/customer/repeat-orders/${p._id}`, { method: 'DELETE' });
    load();
  };
  return (
    <>
      <ScreenHeader title={t('Repeat orders')} onBack={editing ? () => setEditing(null) : goBack} subtitle={t('Your regular shopping, delivered on schedule')} />
      <div className="ui-page">
        {editing ? (
          <RepeatForm ctx={ctx} initial={editing === 'new' ? null : editing} onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
        ) : (
          <>
            {plans === null ? <p className="muted" style={{ padding: 16 }}>{t('Loading…')}</p> : plans.length === 0 ? (
              <SettingsGroup footer={t('e.g. milk and bread every weekday morning, or the big shop every Saturday. We remind you the evening before so you can skip.')}>
                <SettingsRow icon="🔁" label={t('No repeat orders yet')} sub={t('Set one up from your cart or a saved basket')} />
              </SettingsGroup>
            ) : plans.map(p => (
              <SettingsGroup key={p._id} title={p.name} footer={lastRunText(p.lastResult)}>
                <SettingsRow icon="📅" label={p.schedule} sub={p.active ? `${t('Next')}: ${nice(p.nextRunAt)}` : t('Paused')} right={<Toggle checked={!!p.active} onChange={() => toggle(p)} label={t('On')} />} />
                <SettingsRow icon="📦" label={(p.items || []).map(i => `${i.quantity} × ${i.name}`).join(', ')} sub={`${p.deliveryLocation || ''}${p.useWallet ? ' · ' + t('wallet first') : ''}`} />
                <div style={{ display: 'flex', gap: 8, padding: 10, flexWrap: 'wrap' }}>
                  {p.active && <PillButton kind="ghost" onClick={() => skip(p)}>⏭️ {t('Skip next')}</PillButton>}
                  <PillButton kind="ghost" onClick={() => setEditing(p)}>✏️ {t('Edit')}</PillButton>
                  <PillButton kind="ghost" onClick={() => setConfirmDelete(p)}>🗑️ {t('Delete')}</PillButton>
                </div>
              </SettingsGroup>
            ))}
            <div style={{ padding: '0 16px 20px' }}><PillButton onClick={() => setEditing('new')}>＋ {t('New repeat order')}</PillButton></div>
          </>
        )}
      </div>
      <ConfirmSheet open={!!confirmDelete} title={t('Delete this repeat order?')} message={confirmDelete ? confirmDelete.name : ''} confirmLabel={t('Delete')} danger onConfirm={remove} onCancel={() => setConfirmDelete(null)} />
    </>
  );
}

// ---------- LIPA MDOGO MDOGO ----------
export function LayawayScreen({ ctx }) {
  const { api, goBack, showToast, custAccount, refreshWallet, openWallet } = ctx;
  const [plans, setPlans] = useState(null);
  const [paying, setPaying] = useState(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { const d = await call(api, '/customer/layaways'); setPlans(Array.isArray(d) ? d : []); }, [api]);
  useEffect(() => { load(); }, [load]);
  const wallet = Number(custAccount?.walletBalance) || 0;
  const pay = async () => {
    const amt = parseFloat(amount);
    if (!(amt > 0)) { showToast(t('Enter an amount')); return; }
    setBusy(true);
    const d = await call(api, `/customer/layaways/${paying._id}/pay-wallet`, { method: 'POST', body: JSON.stringify({ amount: amt }) });
    setBusy(false);
    if (!d.success) { showToast(d.error || t('Payment failed')); return; }
    showToast(d.status === 'paid' ? `🎉 ${t('Fully paid! Collect your goods at the shop.')}` : `✅ ${t('Paid')} ${money(amt)} — ${money(d.balance)} ${t('left')}`);
    setPaying(null); setAmount('');
    if (refreshWallet) refreshWallet();
    load();
  };
  const label = { active: t('Paying'), paid: t('Ready to collect'), collected: t('Collected'), cancelled: t('Cancelled') };
  return (
    <>
      <ScreenHeader title={t('Lipa mdogo mdogo')} onBack={goBack} subtitle={t('Goods set aside while you pay bit by bit')} />
      <div className="ui-page">
        {plans === null ? <p className="muted" style={{ padding: 16 }}>{t('Loading…')}</p> : plans.length === 0 ? (
          <SettingsGroup footer={t('Ask at the counter to start one: pay a deposit, we keep the goods for you, and you pay the rest when you can — cash, M-Pesa or from this app.')}>
            <SettingsRow icon="🧺" label={t('No lipa mdogo mdogo yet')} />
          </SettingsGroup>
        ) : plans.map(p => {
          const pct = p.total ? Math.min(100, Math.round((p.paid / p.total) * 100)) : 0;
          const overdue = p.status === 'active' && p.dueDate && new Date(p.dueDate) < new Date();
          return (
            <SettingsGroup key={p._id} title={`#${p.number} · ${label[p.status] || p.status}`}>
              <SettingsRow icon="📦" label={(p.items || []).map(i => `${i.qty} × ${i.name}`).join(', ')} />
              <div style={{ padding: '8px 14px' }}>
                <div style={{ background: 'var(--bg-2)', borderRadius: 6, height: 10 }} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                  <div style={{ width: pct + '%', height: '100%', borderRadius: 6, background: overdue ? 'var(--red)' : 'var(--green)' }} />
                </div>
                <p className="muted" style={{ fontSize: '.8rem', margin: '6px 0 0' }}>
                  {money(p.paid)} {t('of')} {money(p.total)} {t('paid')}
                  {p.status === 'active' && <> · <b>{money(p.balance)} {t('left')}</b> · {overdue ? `⚠️ ${t('was due')} ${shortDate(p.dueDate)}` : `${t('due')} ${shortDate(p.dueDate)}`}</>}
                </p>
              </div>
              {p.status === 'active' && (paying && paying._id === p._id ? (
                <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <p className="muted" style={{ margin: 0, fontSize: '.8rem' }}>{t('Wallet cash')}: {money(wallet)}</p>
                  <input
                    className="field" inputMode="decimal"
                    placeholder={`${t('Amount')} (${t('up to')} ${money(Math.min(wallet, p.balance))})`}
                    value={amount}
                    onChange={e => { const v = e.target.value; if (v === '' || /^\d*\.?\d*$/.test(v)) setAmount(v); }}
                  />
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <PillButton onClick={pay} disabled={busy}>{busy ? t('Paying…') : t('Pay from wallet')}</PillButton>
                    <PillButton kind="ghost" onClick={() => setAmount(String(Math.min(wallet, p.balance)))}>{t('Max')}</PillButton>
                    <PillButton kind="ghost" onClick={() => { setPaying(null); setAmount(''); }}>{t('Cancel')}</PillButton>
                  </div>
                  {wallet < p.balance && openWallet && <button type="button" className="btn-ghost" style={{ fontSize: '.78rem' }} onClick={openWallet}>➕ {t('Top up your wallet with M-Pesa')}</button>}
                </div>
              ) : (
                <div style={{ padding: 10 }}><PillButton onClick={() => { setPaying(p); setAmount(''); }}>👛 {t('Pay from wallet')}</PillButton></div>
              ))}
              {p.status === 'paid' && <SettingsRow icon="🎉" label={t('Fully paid! Collect your goods at the shop.')} />}
            </SettingsGroup>
          );
        })}
      </div>
    </>
  );
}
