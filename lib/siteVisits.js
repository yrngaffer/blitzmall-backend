// Visitor log for the RedMan website (redmanstores.github.io). The site sends
// every page opened and button pressed here, and only the owner can read it.
const crypto = require('crypto');
const net = require('net');
const { col } = require('./db');
const { RETENTION_DAYS } = require('./privacy');

const SITE = /^https:\/\/(redmanstores\.github\.io|(www\.)?redmanstores\.com)$/;
const SAME_VISIT_MS = 30 * 60 * 1000; // quiet for longer than this = a new visit
const MAX_STEPS = 80;
const MAX_NEW_A_DAY = 3000; // stops a script from filling the database

const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

const BOT = /bot\b|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|curl|wget|python|^$/i;
const BROWSERS = [
  ['Facebook', /FBA[NV]\/?/], ['Instagram', /Instagram ([\d.]+)/], ['Opera Mini', /Opera Mini\/([\d.]+)/],
  ['Opera', /(?:OPR|OPiOS)\/([\d.]+)/], ['Edge', /Edg(?:A|iOS)?\/([\d.]+)/], ['Samsung Internet', /SamsungBrowser\/([\d.]+)/],
  ['UC Browser', /UCBrowser\/([\d.]+)/], ['Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/], ['Chrome', /(?:Chrome|CriOS)\/([\d.]+)/], ['Safari', /Version\/([\d.]+).*Safari/]
];

// ua = the browser's own description. hint = what the page could ask the browser
// for (model, os version), because Chrome on Android now hides both in the ua.
function readDevice(ua, hint = {}) {
  const u = String(ua || '');
  if (BOT.test(u)) return { bot: true };
  const osv = /^[\d.]{1,20}$/.test(hint.os || '') ? String(hint.os) : '';
  const major = parseInt(osv, 10) || 0;
  let kind = 'Computer', model = '', os = 'Unknown';
  let m;
  if (/iPhone|iPod/.test(u)) {
    m = /OS (\d+)[_.](\d+)/.exec(u);
    kind = 'Phone'; model = 'iPhone'; os = m ? `iOS ${m[1]}.${m[2]}` : 'iOS';
  } else if (/iPad/.test(u) || (/Macintosh/.test(u) && Number(hint.touch) > 1)) {
    m = /OS (\d+)[_.](\d+) like/.exec(u); // an iPad often says it is a Mac
    kind = 'Tablet'; model = 'iPad'; os = m ? `iPadOS ${m[1]}.${m[2]}` : 'iPadOS';
  } else if (/Android/.test(u)) {
    m = /Android ([\d.]+);(?: [a-z]{2}[-_][a-zA-Z]{2};)? ([^;)]+?)(?: Build[^)]*)?[;)]/.exec(u);
    const hidden = !m || m[2] === 'K';
    kind = /Mobile/.test(u) ? 'Phone' : 'Tablet';
    model = text(hint.model, 60) || (hidden ? '' : text(m[2], 60));
    os = major ? `Android ${major}` : hidden ? 'Android' : `Android ${m[1]}`;
  } else if (/Windows/.test(u)) {
    os = major >= 13 ? 'Windows 11' : major ? 'Windows 10' : /NT 10/.test(u) ? 'Windows 10 or 11' : 'Windows (old)';
  } else if (/Macintosh/.test(u)) os = 'macOS';
  else if (/CrOS/.test(u)) os = 'ChromeOS';
  else if (/Linux/.test(u)) os = 'Linux';
  let browser = 'Other';
  for (const [name, re] of BROWSERS) {
    const hit = re.exec(u);
    if (hit) { browser = hit[1] ? `${name} ${hit[1].split('.')[0]}` : name; break; }
  }
  return { kind, model, os, browser };
}

// The last part of the address is left out before asking for the place. The
// answer is the same, and the lookup service never sees a full address.
function shortIp(ip) {
  if (net.isIP(ip) === 4) {
    if (/^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(ip)) return '';
    return ip.replace(/\d+$/, '0');
  }
  if (net.isIP(ip) === 6 && /^[23]/.test(ip)) return ip.split('::')[0].split(':').slice(0, 3).join(':') + '::';
  return '';
}

const places = new Map();
async function findPlace(ip) {
  const part = shortIp(ip);
  if (!part) return null;
  if (places.has(part)) return places.get(part);
  try {
    const r = await fetch(`https://get.geojs.io/v1/ip/geo/${encodeURIComponent(part)}.json`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const d = await r.json();
    const place = { country: text(d.country, 60), region: text(d.region, 60), town: text(d.city, 60), network: text(d.organization_name, 80), km: Number(d.accuracy) || null };
    if (places.size > 1000) places.clear();
    places.set(part, place);
    return place;
  } catch (e) { return null; }
}

const refHost = (ref) => {
  try { const u = new URL(String(ref)); return SITE.test(u.origin) ? '' : text(u.host.replace(/^www\./, ''), 80); } catch (e) { return ''; }
};

let newToday = { day: '', count: 0 };
async function saveVisit({ ip, ua, body, now = new Date() }) {
  const b = body && typeof body === 'object' ? body : {};
  const device = readDevice(ua, b);
  if (device.bot) return null;
  const did = text(b.what, 60);
  const step = did ? { at: now, did } : { at: now, page: text(b.page, 120) || '/' };
  const screen = /^\d{2,5}x\d{2,5}$/.test(b.screen) ? b.screen : '';
  const key = crypto.createHash('sha256').update([ip, ua, device.model, screen].join('|')).digest('hex').slice(0, 24);

  const [open] = await col.site_visits.find({ key, lastAt: { $gte: new Date(now - SAME_VISIT_MS) } }).sort({ lastAt: -1 }).limit(1).toArray();
  if (open) {
    await col.site_visits.updateOne({ _id: open._id }, { $set: { lastAt: now, steps: [...(open.steps || []), step].slice(-MAX_STEPS) } });
    return open._id;
  }

  const day = now.toDateString();
  if (newToday.day !== day) newToday = { day, count: 0 };
  if (++newToday.count > MAX_NEW_A_DAY) return null;
  const r = await col.site_visits.insertOne({
    key, ip, device, screen,
    language: text(b.lang, 20), ref: refHost(b.ref), from: /^[a-z0-9-]{1,30}$/.test(b.from || '') ? b.from : '',
    place: null, steps: [step], createdAt: now, lastAt: now
  });
  findPlace(ip)
    .then(place => place && col.site_visits.updateOne({ _id: r.insertedId }, { $set: { place } }))
    .catch(e => console.warn('Visitor place not saved:', e.message));
  return r.insertedId;
}

// One at a time: a page and a click that arrive together must join one visit.
let line = Promise.resolve();
const recordVisit = (visit) => {
  const mine = line.then(() => saveVisit(visit));
  line = mine.catch(() => {});
  return mine;
};

const top = (map, n) => [...map].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, n);
async function visitReport({ days = 7, now = new Date(), viewerIp = '' } = {}) {
  const from = new Date(now); from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - (days - 1));
  const rows = await col.site_visits.find({ createdAt: { $gte: from } }).sort({ createdAt: -1 }).limit(20000).toArray();
  const count = { device: new Map(), country: new Map(), page: new Map(), did: new Map(), source: new Map() };
  const add = (map, k) => k && map.set(k, (map.get(k) || 0) + 1);
  for (const v of rows) {
    const d = v.device || {};
    add(count.device, d.kind);
    add(count.country, v.place && v.place.country);
    add(count.source, v.from || v.ref || 'Typed or shared link');
    // once per visitor, however many times they opened or pressed it
    for (const p of new Set((v.steps || []).map(s => s.page))) add(count.page, p);
    for (const p of new Set((v.steps || []).map(s => s.did))) add(count.did, p);
  }
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  return {
    days, keepDays: RETENTION_DAYS.site_visits,
    visits: rows.length,
    people: new Set(rows.map(v => v.key)).size,
    today: rows.filter(v => new Date(v.createdAt) >= midnight).length,
    devices: top(count.device, 5), countries: top(count.country, 8), pages: top(count.page, 10), pressed: top(count.did, 10), sources: top(count.source, 8),
    list: rows.slice(0, 300).map(({ key, ...v }) => ({ ...v, you: !!viewerIp && v.ip === viewerIp }))
  };
}

module.exports = { SITE, readDevice, shortIp, findPlace, recordVisit, visitReport };
