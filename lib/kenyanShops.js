// Product photos straight from Kenyan shops' own websites.
// Every search gives [{ url, title, page, rank, price }], the same as the web
// searches in photoFinder.js, which decides what really matches.

const BROWSER = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-KE,en;q=0.9'
};
const MAX_ITEMS = 40;
const FOODPLUS = 'https://foodplus.co.ke';
const FOODPLUS_FILES = `${FOODPLUS}/media/catalog/product`;

// A shop that says "too many requests" is left alone for two minutes.
const REST_MS = 2 * 60 * 1000;
const resting = new Map();

async function openPage(url) {
  const { host } = new URL(url);
  if ((resting.get(host) || 0) > Date.now()) throw new Error('resting after too many requests');
  const ask = () => fetch(url, { headers: BROWSER, signal: AbortSignal.timeout(12000) });
  // a weak connection drops one now and then, so try once more
  const r = await ask().catch((e) => { if (e.name === 'TimeoutError') throw e; return ask(); });
  if (r.status === 429) resting.set(host, Date.now() + REST_MS);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

const plainText = (s) => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (all, code) => String.fromCharCode(parseInt(code, 16)))
  .replace(/&#(\d+);/g, (all, code) => String.fromCharCode(code))
  .replace(/&quot;/g, '"')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ')
  .trim();

// "1,250.00 KSh" to { price: 1250 }, or nothing when the shop gives no price
const withPrice = (text) => {
  const price = parseFloat(String(text || '').replace(/,/g, '').replace(/^\D+/, ''));
  return price > 0 ? { price } : {};
};

// ---- Carrefour Kenya ----

// The page carries its results as JSON text inside a script, quotes escaped.
function readCarrefour(html) {
  const found = [];
  const text = html.replace(/\\"/g, '"').replace(/\\u0026/g, '&');
  for (const part of text.split('"imageUrl":"').slice(1)) {
    const url = part.slice(0, part.indexOf('"'));
    const name = part.match(/"productName":"([^"]+)"/);
    const page = part.match(/"productUrl":"(\/mafken\/[^"]+)"/);
    const price = part.match(/"sellingPrice":([\d.]+)/);
    if (!name || !/^https:\/\/cdn\.mafrservices\.com\//.test(url)) continue;
    found.push({
      url,
      title: plainText(name[1]),
      page: page ? `https://www.carrefour.ke${page[1]}` : 'https://www.carrefour.ke/',
      rank: found.length,
      ...withPrice(price && price[1])
    });
    if (found.length >= MAX_ITEMS) break;
  }
  return found;
}

async function searchCarrefour(query) {
  const html = await openPage(`https://www.carrefour.ke/mafken/en/search?keyword=${encodeURIComponent(query)}`);
  if (html.length < 1000) throw new Error('empty page'); // how it turns some visitors away
  return readCarrefour(html);
}

// ---- Chandarana Foodplus ----

// Foodplus names many photo files after the barcode on the pack, so a file
// called 6161107774073.png is that exact item.
const isBarcodeFile = (url, barcode) => !!barcode && new RegExp(`/${barcode}(_\\d+)?\\.(jpe?g|png|webp)$`).test(url);

function readFoodplus(html, barcode) {
  const found = [];
  const tile = /<a href="([^"]+)" class="product photo product-item-photo"[\s\S]*?product-image-photo"[^>]*?src="([^"]+)"[^>]*?alt="([^"]*)"/g;
  for (const { 0: all, 1: page, 2: src, 3: alt, index } of html.matchAll(tile)) {
    // the full size file instead of the small copy on the results page
    const url = src.replace(/\/cache\/[0-9a-f]+\//, '/');
    let title = plainText(alt);
    if (!title.includes(' ')) {
      // some photos are only called "Front", the page address says what it is
      title = page.split('/').pop().replace('.html', '').replace(/-/g, ' ');
    }
    const after = html.slice(index + all.length).split('product-item-photo"')[0];
    const price = after.match(/data-price-amount="([\d.]+)"[^>]*data-price-type="finalPrice"/);
    found.push({ url, title, page, rank: found.length, barcode: isBarcodeFile(url, barcode), ...withPrice(price && price[1]) });
    if (found.length >= MAX_ITEMS) break;
  }
  return found;
}

async function searchFoodplus(query, barcode) {
  return readFoodplus(await openPage(`${FOODPLUS}/catalogsearch/result/?q=${encodeURIComponent(query)}`), barcode);
}

// ---- E-Mart ----

function readEmart(html) {
  const found = [];
  for (const part of html.split('product-item-container').slice(1)) {
    const src = part.match(/<img data-src="([^"]+)"/);
    const link = part.match(/<h4><a href="([^"?]+)[^"]*">([^<]+)</);
    const price = part.match(/class="(?:price-new|price)">\s*(?:<span class="price-new">)?\s*KES\s*([\d,.]+)/);
    if (!src || !link) continue;
    // the full size file instead of the small copy
    const url = plainText(src[1]).replace('/image/cache/catalog/', '/image/catalog/').replace(/-\d+x\d+(\.\w+)$/, '$1');
    found.push({ url, title: plainText(link[2]), page: link[1].replace(/^http:/, 'https:'), rank: found.length, ...withPrice(price && price[1]) });
    if (found.length >= MAX_ITEMS) break;
  }
  return found;
}

async function searchEmart(query) {
  return readEmart(await openPage(`https://e-mart.co.ke/index.php?route=product/search&search=${encodeURIComponent(query)}`));
}

// ---- shops built with WooCommerce or Shopify, which answer in JSON ----

// Given in the smallest coin, with how many digits of it are cents.
const wooPrice = (p) => (p && p.price ? withPrice(p.price / 10 ** (p.currency_minor_unit || 0)) : {});

function readWoo(text) {
  const list = JSON.parse(text);
  return (Array.isArray(list) ? list : [])
    .filter(p => p.images && p.images[0] && p.images[0].src)
    .map((p, i) => ({ url: p.images[0].src, title: plainText(p.name), page: p.permalink || '', rank: i, ...wooPrice(p.prices) }));
}

const SAVANIS = 'https://savanisbookcentre.co.ke';
const WOO_LIST = '/wp-json/wc/store/v1/products?_fields=name,permalink,images,prices&per_page=20';
const wooShop = (site) => async (query) => readWoo(await openPage(`${site}${WOO_LIST}&search=${encodeURIComponent(query)}`));

function readShopify(text, site) {
  const { resources } = JSON.parse(text);
  const list = (resources && resources.results && resources.results.products) || [];
  return list
    .filter(p => p.image)
    .map((p, i) => ({ url: p.image, title: plainText(p.title), page: site + String(p.url || '').split('?')[0], rank: i, ...withPrice(p.price) }));
}

const shopifyShop = (site) => async (query) => readShopify(
  await openPage(`${site}/search/suggest.json?q=${encodeURIComponent(query)}&resources[type]=product&resources[limit]=10`), site
);

// ---- barcodes ----

// The last digit of a barcode is worked out from the others, so a mistyped one
// nearly always fails this.
function isRealBarcode(code) {
  if (!/^(\d{8}|\d{12,14})$/.test(code)) return false;
  const digits = code.split('').map(Number).reverse();
  const sum = digits.reduce((total, d, i) => total + d * (i % 2 ? 3 : 1), 0);
  return sum % 10 === 0;
}

// Asks for the photo file by its barcode. For one they don't have, Foodplus
// sends a grey png picture, so only a jpeg counts as an answer.
async function foodplusByBarcode(barcode) {
  if (!isRealBarcode(barcode)) return [];
  const url = `${FOODPLUS_FILES}/${barcode[0]}/${barcode[1]}/${barcode}.jpg`;
  const r = await fetch(url, { method: 'HEAD', headers: BROWSER, signal: AbortSignal.timeout(8000) });
  if (!r.ok || !/^image\/jpe?g/i.test(r.headers.get('content-type') || '')) return [];
  return [{ url, title: '', page: `${FOODPLUS}/`, rank: 0, barcode: true }];
}

// Searching a shop for a barcode gives that one item, so a longer list means
// the shop did not know it and answered with something else.
const onlyOne = (found) => (found.length > 2 ? [] : found.map(f => ({ ...f, barcode: true })));
const carrefourByBarcode = async (barcode) => onlyOne(await searchCarrefour(barcode));
const foodplusSearchByBarcode = async (barcode) => onlyOne(await searchFoodplus(barcode, barcode));
// A book and stationery shop that files everything under its barcode.
const savanisByBarcode = async (barcode) => onlyOne(readWoo(await openPage(`${SAVANIS}${WOO_LIST}&sku=${encodeURIComponent(barcode)}`)));

// Every shop that can be searched by name: supermarkets and wholesalers, a
// pharmacy for the lotions, pads, baby and beauty goods, and a book shop.
const SHOPS = {
  Carrefour: searchCarrefour,
  Foodplus: searchFoodplus,
  'E-Mart': searchEmart,
  Greenspoon: wooShop('https://greenspoon.co.ke'),
  Bidco: shopifyShop('https://shop.bidcoafrica.com'),
  DICII: wooShop('https://diciistores.co.ke'),
  'One Stop': wooShop('https://onestopwholesalers.co.ke'),
  'U-Shop': shopifyShop('https://www.ushop.co.ke'),
  Raisons: wooShop('https://raisons.co.ke'),
  'Portal Pharmacy': shopifyShop('https://portalpharmacy.ke'),
  Savanis: wooShop(SAVANIS)
};

module.exports = {
  SHOPS, carrefourByBarcode, foodplusByBarcode, foodplusSearchByBarcode, savanisByBarcode, isRealBarcode,
  readCarrefour, readEmart, readFoodplus, readShopify, readWoo
};
