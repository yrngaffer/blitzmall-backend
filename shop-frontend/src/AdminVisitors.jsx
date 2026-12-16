// Who visits the RedMan website (redmanstores.github.io). Owner only.
import React, { useState, useEffect, useCallback } from 'react';

const TZ = { timeZone: 'Africa/Nairobi' };
const date = (d) => new Date(d).toLocaleDateString('en-KE', { ...TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const time = (d) => new Date(d).toLocaleTimeString('en-KE', { ...TZ, hour: '2-digit', minute: '2-digit', second: '2-digit' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const PAGES = { '/': 'Home page', '/blitzmall.html': 'BlitzMall story', '/cv.html': 'CV', '/review.html': 'Review page', '/privacy.html': 'Privacy page', '/games/': 'Games', '/games/matatu.html': 'Game: Last Matatu', '/games/tuner.html': 'Aim Tuner' };
const pageName = (p) => PAGES[p] || (/^\/designs\/([^/]+)\//.test(p) ? `Template: ${p.split('/')[2]}` : p);
const PRESSED = { whatsapp: 'WhatsApp', call: 'Call', text: 'Text message', email: 'Email', 'form-message': 'Sent the message form', 'form-d-form': 'Sent the describe form', 'form-review': 'Sent a review' };
const pressName = (p) => PRESSED[p] || p.replace(/^pick-/, 'Picked template: ').replace(/^download-/, 'Downloaded ');

const deviceName = (d = {}) => [d.model || d.kind, d.os].filter(Boolean).join(', ');
const placeName = (p) => (p ? [p.town, p.country].filter(Boolean).join(', ') || 'Place unknown' : 'Place unknown');

function TopList({ title, rows, name = (x) => x }) {
  if (!rows || rows.length === 0) return null;
  return (
    <div className="ax-card">
      <b>{title}</b>
      {rows.map(r => (
        <div key={r.name} className="blitz-admin-row-between" style={{ fontSize: '.85rem', gap: 12, margin: '4px 0 0' }}>
          <span style={{ overflowWrap: 'anywhere' }}>{name(r.name)}</span><b>{r.count}</b>
        </div>
      ))}
    </div>
  );
}

function Visit({ v, onDelete }) {
  const d = v.device || {};
  const facts = [
    ['Device', [d.kind, d.model].filter(Boolean).join(': ')],
    ['System', d.os], ['Browser', d.browser], ['Screen', v.screen], ['Language', v.language],
    ['IP address', v.ip],
    ['Place (rough)', v.place ? [v.place.town, v.place.region, v.place.country].filter(Boolean).join(', ') + (v.place.km ? `, within about ${v.place.km} km` : '') : ''],
    ['Network', v.place && v.place.network],
    ['Came from', v.from || v.ref || 'Typed or shared link']
  ].filter(([, value]) => value);
  return (
    <details className="ax-card" style={{ display: 'block' }}>
      <summary style={{ cursor: 'pointer', minHeight: 44, lineHeight: 1.5 }}>
        <b>{date(v.createdAt)}, {time(v.createdAt)}</b>{v.you && <span className="ax-badge" style={{ marginLeft: 8 }}>Your connection</span>}<br />
        <span style={{ overflowWrap: 'anywhere' }}>{deviceName(d)}</span><br />
        <span className="blitz-admin-muted" style={{ overflowWrap: 'anywhere' }}>{placeName(v.place)} · {v.ip || 'no address'} · {plural((v.steps || []).length, 'step')}</span>
      </summary>
      <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 14px', margin: '10px 0', fontSize: '.85rem' }}>
        {facts.map(([k, value]) => (
          <React.Fragment key={k}><dt className="blitz-admin-muted">{k}</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{value}</dd></React.Fragment>
        ))}
      </dl>
      <b style={{ fontSize: '.85rem' }}>What they did</b>
      <ol style={{ margin: '4px 0 10px', paddingLeft: 20, fontSize: '.85rem' }}>
        {(v.steps || []).map((s, i) => <li key={i}>{time(s.at)} {s.did ? `pressed ${pressName(s.did)}` : `opened ${pageName(s.page)}`}</li>)}
      </ol>
      <button type="button" className="pos-void" onClick={() => onDelete(v)}>Delete this visitor</button>
    </details>
  );
}

export function VisitorsTab({ api }) {
  const [days, setDays] = useState(7);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setError('');
    try {
      const r = await api.authGet(`${api.API_URL}/admin/site-visits?days=${days}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      setData(d);
    } catch (e) { setError(e.message || 'Could not load the visitors. Check the internet and try again.'); }
  }, [api, days]);
  useEffect(() => { load(); }, [load]);

  const remove = async (v) => {
    if (!window.confirm(`Delete everything kept about this visitor (${deviceName(v.device)}, ${v.ip})? This cannot be undone.`)) return;
    const r = await api.authDelete(`${api.API_URL}/admin/site-visits/${v._id}`);
    if (!r.ok) { alert('Could not delete it. Try again.'); return; }
    load();
  };

  return (
    <div className="blitz-admin-body">
      <div className="ax-section">
        <div className="blitz-admin-row-between" style={{ gap: 10, flexWrap: 'wrap' }}>
          <h3>🌐 Website visitors</h3>
          <div className="ax-actions">
            <select value={days} onChange={e => setDays(Number(e.target.value))} aria-label="Period">
              <option value={1}>Today</option><option value={7}>7 days</option><option value={30}>30 days</option><option value={90}>90 days</option>
            </select>
            <button type="button" className="blitz-admin-btn small" onClick={load}>Refresh</button>
          </div>
        </div>
        {error && <p className="ax-note">{error}</p>}
        {!data ? !error && <p className="blitz-admin-muted">Loading…</p> : (
          <>
            <div className="ax-kpis">
              <div><small>Visits</small><b>{data.visits}</b></div>
              <div><small>Different visitors</small><b>{data.people}</b></div>
              <div><small>Visits today</small><b>{data.today}</b></div>
              <div><small>Pressed WhatsApp</small><b>{(data.pressed.find(p => p.name === 'whatsapp') || {}).count || 0}</b></div>
            </div>
            {data.visits === 0 ? <p className="blitz-admin-empty sm">Nobody visited in this period.</p> : (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: 8, alignItems: 'start' }}>
                  <TopList title="Devices" rows={data.devices} />
                  <TopList title="Pages opened" rows={data.pages} name={pageName} />
                  <TopList title="Buttons pressed" rows={data.pressed} name={pressName} />
                  <TopList title="Came from" rows={data.sources} />
                  <TopList title="Countries" rows={data.countries} />
                </div>
                <h3>Every visit</h3>
                <p className="blitz-admin-muted" style={{ fontSize: '.8rem', margin: 0 }}>
                  The place comes from the IP address. The country is usually right, the town often is not, because phone bundles can show Nairobi from anywhere. Visits are deleted after {data.keepDays} days.
                </p>
                <div>{data.list.map(v => <Visit key={v._id} v={v} onDelete={remove} />)}</div>
                {data.visits > data.list.length && <p className="blitz-admin-muted">Showing the newest {data.list.length} of {data.visits}.</p>}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
