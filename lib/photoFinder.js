// Product photo finder for the Add stock form.
// 1. look the barcode up, which also tells the flavour the name left out
// 2. search Kenyan shops and Bing for the name, with DuckDuckGo as backup
// 3. keep only photos whose title or shop page names this product (photoMatch)
// 4. open the best ones to be sure they are real, big enough pictures
// Runs inside the PC app, and on the server for the browser version.
const dns = require('dns').promises;
const net = require('net');
const { SHOPS, carrefourByBarcode, foodplusByBarcode, foodplusSearchByBarcode, isRealBarcode } = require('./kenyanShops');
const { compareSize, completeName, hostOf, judge, kindOf, nameAgrees, otherFlavour, parseProduct, shopSpelling, withoutSize, wordsOf } = require('./photoMatch');

const BROWSER = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-KE,en;q=0.9'
};
const MAX_RESULTS = 8;
const MAX_CHECKED = 12;
// Slow sites get this long once there is a sure photo, or none with four.
const LAST_CALL_MS = 3000;
const MOST_MS = 15000; // all searching stops here, however slow the connection
const ENOUGH = 4;
const MIN_SIDE = 200;
const HEAD_BYTES = 64 * 1024;
const PAUSE_MS = 3000;

// Answers kept for a while, so the same search is not repeated.
const KEEP_MS = 6 * 60 * 60 * 1000;
const cache = new Map();
function remember(key, list, ms) {
  if (cache.size >= 500) cache.delete(cache.keys().next().value);
  cache.set(key, { list, until: Date.now() + ms });
}

// Stock-photo sites (watermarks) and social sites (links that stop working).
const BAD_HOSTS = /(^|\.)(alamy|shutterstock|istockphoto|gettyimages|dreamstime|123rf|depositphotos|freepik|vecteezy|pinimg|pinterest|facebook|fbsbx|instagram|cdninstagram|tiktok|tiktokcdn|ytimg|youtube|twimg|licdn|blogspot|barcode-list|barcodelookup|upcitemdb|go-upc|ean-search)\.[a-z.]+$|^storage\.googleapis\.com$/;
// The "no photo yet" picture of a shop.
const NO_PHOTO = /placeholder|no[-_]?image|no[-_]?photo|coming[-_]?soon/i;

const getText = async (url, headers = BROWSER, ms = 8000) => {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
};

const unescapeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// ---- sources: each gives [{ url, title, page, rank }] ----

async function searchBing(query) {
  const url = `https://www.bing.com/images/search?q=${encodeURIComponent(query)}&cc=KE&setlang=en&adlt=strict`;
  const html = await getText(url).catch(() => getText(url));
  const found = [];
  for (const m of html.matchAll(/ m="(\{[^"]+\})"/g)) {
    try {
      const d = JSON.parse(unescapeHtml(m[1]));
      if (d.murl) found.push({ url: d.murl, title: d.t || '', page: d.purl || '', rank: found.length });
    } catch (e) { /* not a result tile */ }
  }
  return found;
}

async function searchDuckDuckGo(query) {
  const q = encodeURIComponent(query);
  const html = await getText(`https://duckduckgo.com/?q=${q}&iax=images&ia=images`);
  const token = html.match(/vqd=["']?([\d-]+)/);
  if (!token) return [];
  const text = await getText(`https://duckduckgo.com/i.js?q=${q}&vqd=${token[1]}&o=json&l=wt-wt&f=,,,&p=1`, { ...BROWSER, Referer: 'https://duckduckgo.com/' });
  return (JSON.parse(text).results || [])
    .filter(r => r.image)
    .map((r, i) => ({ url: r.image, title: r.title || '', page: r.url || '', rank: i }));
}

// Open Facts photos belong to one barcode, so there is no guessing by name. The
// public takes them, often blurry or of the back, so staff have to look first.
async function lookUpBarcode(barcode) {
  if (!/^\d{8,14}$/.test(barcode)) return [];
  const bases = ['https://world.openfoodfacts.org', 'https://world.openbeautyfacts.org', 'https://world.openproductsfacts.org'];
  const all = await Promise.all(bases.map(async (base) => {
    try {
      const url = `${base}/api/v2/product/${barcode}.json?fields=product_name,brands,quantity,image_front_url`;
      const { product: p } = JSON.parse(await getText(url, { 'User-Agent': 'BlitzMall/1.0' }, 6000));
      if (!p || !p.image_front_url) return [];
      return [{ url: p.image_front_url, title: [p.brands, p.product_name, p.quantity].filter(Boolean).join(' '), page: base, rank: 0, barcode: true, amateur: true }];
    } catch (e) {
      return e.message === 'HTTP 404' ? [] : null; // 404 is "don't know that one"
    }
  }));
  if (!all.some(Boolean)) throw new Error('no answer');
  return all.filter(Boolean).flat();
}

// ---- checking the picture itself ----

const isPrivateAddress = (ip) => {
  if (net.isIPv6(ip)) return !/^[23]/.test(ip); // only global unicast addresses
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
};

// Search results decide these addresses, so never let one point back inside.
async function isPublicUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || (u.port && u.port !== '443') || net.isIP(u.hostname.replace(/[[\]]/g, ''))) return false;
  const addresses = await dns.lookup(u.hostname, { all: true });
  return addresses.length > 0 && addresses.every(a => !isPrivateAddress(a.address));
}

// Width and height from the first bytes of a jpeg, png, webp or gif.
function imageSize(b) {
  if (b.length < 30) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b.toString('latin1', 0, 3) === 'GIF') return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
    if (kind === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (b.readUInt16BE(0) === 0xffd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      }
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

// Opens the start of a picture. Gives its size, null when there is no usable
// picture there, or 'blocked' when the site only turned our server away. A
// blocked one often opens fine in a browser, so the app has the last word.
async function openImage(url) {
  let address = url;
  for (let hop = 0; hop < 4; hop++) {
    if (!(await isPublicUrl(address))) return null;
    let r;
    try {
      r = await fetch(address, {
        headers: { ...BROWSER, Accept: 'image/webp,image/*,*/*;q=0.8' },
        redirect: 'manual',
        signal: AbortSignal.timeout(4500)
      });
    } catch (e) {
      return 'blocked';
    }
    const type = r.headers.get('content-type') || '';
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      address = new URL(r.headers.get('location'), address).href;
      if (r.body) r.body.cancel().catch(() => {});
      continue;
    }
    if (!r.ok || !r.body || !/^image\/(jpe?g|png|webp|gif)/i.test(type)) {
      if (r.body) r.body.cancel().catch(() => {});
      return [401, 403, 429, 503].includes(r.status) || (r.ok && /^text\/html/i.test(type)) ? 'blocked' : null;
    }
    // Foodplus sends its logo when the photo is missing. Only real files have an etag.
    if (/(^|\.)foodplus\.co\.ke$/.test(hostOf(address)) && !r.headers.get('etag')) {
      r.body.cancel().catch(() => {});
      return null;
    }
    const parts = [];
    let got = 0;
    for await (const part of r.body) {
      parts.push(part);
      got += part.length;
      // the size is nearly always in the first part, so stop there
      if (got >= HEAD_BYTES || (got >= 4096 && imageSize(Buffer.concat(parts)))) break;
    }
    const head = Buffer.concat(parts);
    const size = imageSize(head);
    return size && { ...size, key: `${size.w}x${size.h}:${head.subarray(0, 4096).toString('base64')}` };
  }
  return null;
}

// Shop links often ask for a shrunken copy. Ask for a clean, larger one.
function cleanUrl(url) {
  return String(url)
    .replace(/^http:/, 'https:')
    .replace(/(mafrservices\.com\/[^?]+)\?.*$/, '$1?im=Resize=800')
    .replace(/(jumia\.is\/unsafe\/fit-in\/)\d+x\d+/, '$1680x680')
    .replace(/(images\.open\w+facts\.org\/.+)\.(?:100|200|400)\.jpg$/, '$1.full.jpg');
}

// ---- the finder ----

// A shop's own search wants every word to match, so when the full name finds
// nothing right, ask again with the category instead of the size ("nivea
// lotion"), then for just the brand, then without the brand in case that is the
// misspelt word ("Britania marie").
async function askShop(search, product, barcode, hasEnough) {
  const typed = shopSpelling(product.name);
  const short = withoutSize(typed);
  const names = [...new Set([typed, `${short} ${product.kindWord}`.trim(), product.brand[0], short.replace(product.brand[0], '').trim()])].filter(n => n && n.length > 2);
  const right = (f) => {
    const verdict = judge(product, f);
    return verdict && verdict.match !== 'size' && !verdict.vague;
  };
  const found = [];
  for (const [i, name] of names.entries()) {
    if (i > 0 && hasEnough()) break;
    try {
      const more = (await search(name, barcode)).map(f => ({ ...f, shop: true }));
      found.push(...more);
      if (more.some(right)) break;
    } catch (e) {
      if (i === 0) throw e;
      break;
    }
  }
  return found;
}

// What the barcode is called, from the shops first and then the databases.
function nameFromBarcode(barcode, found) {
  const named = found.filter(f => f.title && (f.barcode || f.title.includes(barcode)))
    .map(f => ({ ...f, title: f.title.replace(/\W*\bbarcode\b.*$/i, '').replace(barcode, '').trim() }))
    .filter(f => /[a-z]{3}/i.test(f.title) && f.title.length < 100);
  const place = (f) => (/\.ke$/.test(hostOf(f.page)) ? 0 : /barcode-list/.test(hostOf(f.page)) ? 1 : 2);
  named.sort((a, b) => place(a) - place(b));
  return named.length ? named[0].title : '';
}

// carrefour.ke/mafken/en/oil/salit-2l/p/67121 and .../en/salit-2l/p/67121 are
// one page, so a product number at the end is enough to tell pages apart.
function pageKey(page) {
  try {
    const { hostname, pathname } = new URL(page);
    const number = pathname.match(/\/p\/(\d+)\/?$/);
    return hostname + (number ? number[1] : pathname);
  } catch (e) {
    return '';
  }
}

// The same photo may also have come from a search that says what it is.
function titleOf(url, found) {
  const same = found.find(f => f.title && cleanUrl(f.url) === cleanUrl(url));
  return same ? same.title : '';
}

function rankFound(product, barcode, found) {
  const byUrl = new Map();
  const add = (f, verdict) => {
    const url = cleanUrl(f.url);
    const old = byUrl.get(url);
    if (!old || verdict.score > old.score) {
      byUrl.set(url, { url, title: f.title.slice(0, 140), source: hostOf(f.page || f.url).replace(/^www\./, ''), page: f.barcode ? '' : f.page, ...verdict });
    }
  };
  const strangers = []; // the barcode says this is something else
  for (const f of found) {
    if (!/^https?:\/\//i.test(f.url) || NO_PHOTO.test(f.url) || BAD_HOSTS.test(hostOf(f.url)) || BAD_HOSTS.test(hostOf(f.page))) continue;
    let verdict;
    if (f.barcode || (barcode.length > 7 && `${f.title} ${f.page} ${f.url}`.includes(barcode))) {
      // A mistyped barcode belongs to some other product, so when a name was
      // typed too the two have to agree before it is picked automatically.
      const title = f.title || titleOf(f.url, found);
      if (product.words.length && title && !nameAgrees(product, title)) {
        strangers.push({ ...f, title });
        continue;
      }
      const local = /\.ke$/.test(hostOf(f.page || f.url));
      // short codes, like Coke's, are used worldwide on packs that look different
      const abroad = !local && barcode.length < 12;
      verdict = { score: local ? 30 : 18, match: f.amateur || abroad || compareSize(product.sizes, [title]) === 'other' || otherFlavour(product, title) || kindOf(product, wordsOf(title)) === 'wrong' ? 'likely' : 'exact' };
    } else if (product.words.length) {
      verdict = judge(product, f);
    }
    if (verdict) add(f, verdict);
  }
  // Another kind of product than the category, so only when there is nothing else.
  const results = [...byUrl.values()];
  if (results.some(r => r.kind !== 'wrong')) {
    for (const r of results) if (r.kind === 'wrong') byUrl.delete(r.url);
  }
  // Nothing fits the name, so the name may be misspelt. Let staff see what the
  // barcode says, but never pick it for them.
  if (![...byUrl.values()].some(r => r.match !== 'size')) {
    for (const f of strangers) add(f, { score: 5, match: 'likely' });
  }
  const order = { exact: 0, likely: 1, size: 2 };
  const place = (r) => (r.vague ? 3 : order[r.match]);
  const all = [...byUrl.values()].sort((a, b) => place(a) - place(b) || b.score - a.score);
  const solid = all.filter(r => !r.weak);
  const pages = new Set();
  return (solid.length ? solid : all).filter(({ page }) => {
    // the same shop page turns up several times under slightly different links
    const key = pageKey(page);
    if (!key) return true;
    if (pages.has(key)) return false;
    pages.add(key);
    return true;
  });
}

async function keepWorking(ranked) {
  const checked = await Promise.all(ranked.slice(0, MAX_CHECKED).map(async (r) => {
    try {
      return { ...r, info: await openImage(r.url) };
    } catch (e) {
      return { ...r, info: null };
    }
  }));
  const seen = new Set();
  return checked.filter(({ info }) => {
    if (info === 'blocked') return true;
    if (!info || Math.min(info.w, info.h) < MIN_SIDE || Math.max(info.w, info.h) > 4 * Math.min(info.w, info.h)) return false;
    if (seen.has(info.key)) return false;
    seen.add(info.key);
    return true;
  }).map(({ info, ...r }) => ({ ...r, checked: info !== 'blocked' }));
}

// Best first: [{ url, title, source, match, checked }], match being exact,
// likely or size, and checked false when only a browser can tell if it opens.
// Throws when no site answered, which is not the same as finding nothing.
async function findProductPhotos(name, barcode, category) {
  const code = String(barcode || '').trim().slice(0, 64);
  const kind = String(category || '').trim().slice(0, 60);
  const typedName = String(name || '').trim().slice(0, 120);
  const key = JSON.stringify([typedName.toLowerCase(), code, kind.toLowerCase()]);
  const saved = cache.get(key);
  if (saved && saved.until > Date.now()) return saved.list;

  const found = [];
  let answered = 0;
  let failed = false;
  let product = null;
  let stopWaiting;
  let late = false;
  const enough = new Promise(resolve => { stopWaiting = resolve; });
  setTimeout(() => { late = true; stopWaiting(); }, MOST_MS).unref();
  let sure = 0;
  const countSure = () => {
    if (!product) return;
    const before = sure;
    sure = rankFound(product, code, found).filter(r => r.match === 'exact').length;
    if (sure >= ENOUGH) stopWaiting();
    else if (sure && !before) setTimeout(stopWaiting, LAST_CALL_MS);
  };
  // Starts the searches together. One that fails is logged and left out.
  const search = (jobs) => Promise.all(Object.entries(jobs).map(async ([source, job]) => {
    try {
      found.push(...await job);
      answered++;
      countSure();
    } catch (e) {
      failed = true;
      console.warn(`Photo search: ${source} failed: ${e.message}`);
    }
  }));

  // 1. the barcode. Carrefour can look one up, and it is always that exact item,
  // so once it answers there is no need to wait for the others before step 2.
  let barcodeDone = Promise.resolve();
  if (isRealBarcode(code)) {
    const carrefour = carrefourByBarcode(code);
    barcodeDone = search({
      'Carrefour barcode': carrefour,
      'Foodplus barcode': foodplusSearchByBarcode(code),
      'Foodplus barcode file': foodplusByBarcode(code),
      'Open Facts': lookUpBarcode(code),
      'Bing barcode': searchBing(`"${code}"`)
    });
    const known = new Promise(resolve => carrefour.then(r => r.length && setImmediate(resolve), () => {}));
    await Promise.race([known, barcodeDone, enough]);
  }
  product = parseProduct(completeName(typedName, nameFromBarcode(code, found)), kind);
  const typed = shopSpelling(product.name);

  // 2. the name, in every shop at once
  if (typed) {
    countSure();
    const jobs = { Bing: searchBing(`${typed} Kenya`), 'Bing with category': searchBing(`${typed} ${kind} Kenya`) };
    for (const [shop, ask] of Object.entries(SHOPS)) jobs[shop] = askShop(ask, product, code, () => sure > 0 || late);
    await Promise.race([enough, Promise.all([barcodeDone, search(jobs)])]);
    // DuckDuckGo turns away frequent callers, so it is only asked when needed.
    if (!sure && !late && rankFound(product, code, found).filter(r => r.match !== 'size').length < 3) {
      await Promise.race([enough, search({ DuckDuckGo: searchDuckDuckGo(`${typed} Kenya`) })]);
    }
  }
  const ranked = rankFound(product, code, found);
  const working = await keepWorking(ranked);
  // wrong sizes are only worth showing when there is little else
  const right = working.filter(r => r.match !== 'size' && !r.vague);
  const list = (right.length >= 3 ? right : working).slice(0, MAX_RESULTS)
    .map(({ url, title, source, match, checked }) => ({ url, title, source, match, checked }));
  if (!list.length && (!answered || (late && failed))) throw new Error('no search site answered');
  // a source was down, so look again sooner
  if (list.length) remember(key, list, failed ? 10 * 60 * 1000 : KEEP_MS);
  return list;
}

// For a product saved with no photo: one certain photo, or none. Saves wait in
// line so an Excel import doesn't fire hundreds of searches at once.
let line = Promise.resolve();
function findPhotoLater(name, barcode, category, save) {
  line = line.then(async () => {
    try {
      const best = (await findProductPhotos(name, barcode, category)).find(r => r.match === 'exact' && r.checked);
      if (best) await save([best.url]);
    } catch (e) {
      console.error('Photo search failed:', e.message);
    }
    await new Promise(next => setTimeout(next, PAUSE_MS)); // go easy on the shops
  });
  return line;
}

module.exports = { findProductPhotos, findPhotoLater, rankFound, imageSize, isPublicUrl, cleanUrl };
