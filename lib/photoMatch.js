// Decides whether a photo found online is really the product the staff typed.
// Pure functions only, no network, so every rule here is covered by tests.

// ---- sizes ----
// Each unit becomes [kind, how many ml / g / pieces], so "2ltrs", "2 Litres"
// and "2000ml" all compare as the same size.
const UNITS = {
  ml: ['vol', 1], mls: ['vol', 1], cl: ['vol', 10],
  l: ['vol', 1000], lt: ['vol', 1000], lts: ['vol', 1000], ltr: ['vol', 1000], ltrs: ['vol', 1000],
  litre: ['vol', 1000], litres: ['vol', 1000], liter: ['vol', 1000], liters: ['vol', 1000],
  g: ['mass', 1], gm: ['mass', 1], gms: ['mass', 1], gr: ['mass', 1], grm: ['mass', 1], grms: ['mass', 1],
  gram: ['mass', 1], grams: ['mass', 1],
  kg: ['mass', 1000], kgs: ['mass', 1000], kilo: ['mass', 1000], kilos: ['mass', 1000],
  pcs: ['count', 1], pc: ['count', 1], pieces: ['count', 1], sheets: ['count', 1], rolls: ['count', 1],
  bags: ['count', 1], pads: ['count', 1], tabs: ['count', 1], tablets: ['count', 1]
};
const unitNames = Object.keys(UNITS).sort((a, b) => b.length - a.length).join('|');
const SIZE_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${unitNames})(?![a-z0-9])`, 'g');

const tidy = (s) => String(s || '').toLowerCase()
  .replace(/&amp;/g, '&')
  .replace(/½/g, ' 1/2 ')
  .replace(/(\d),(\d{1,2})(?=\s*(?:l|lt|ltr|litre|liter|kg)s?\b)/g, '$1.$2')
  .replace(/\b1\/2\s*(?=(?:l|lt|ltr|litre|liter|kg|kilo)s?\b)/g, '0.5 ')
  .replace(/\b1\/4\s*(?=(?:l|lt|ltr|litre|liter|kg|kilo)s?\b)/g, '0.25 ');

function readSizes(text) {
  const sizes = [];
  for (const m of tidy(text).matchAll(SIZE_RE)) {
    const [kind, factor] = UNITS[m[2]];
    const amount = parseFloat(m[1]) * factor;
    if (amount > 0 && !sizes.some(s => s.kind === kind && s.amount === amount)) sizes.push({ kind, amount });
  }
  return sizes;
}

const sameSize = (a, b) => a.kind === b.kind && Math.abs(a.amount - b.amount) <= Math.max(a.amount, b.amount) * 0.01;

// ---- words ----
const SKIP = new Set(['the', 'and', 'for', 'with', 'of', 'a', 'an', 'in', 'per', 'pack', 'packet', 'pkt', 'bottle', 'tin', 'jar', 'sachet', 'new', 'original']);

// Words that say what kind of thing it is. They help a little, but "oil"
// matching never makes a photo right on its own: the brand has to match.
const GENERIC = new Set(['oil', 'cooking', 'fat', 'vegetable', 'juice', 'drink', 'drinks', 'soda', 'water', 'energy', 'milk', 'fresh',
  'flour', 'maize', 'wheat', 'unga', 'tea', 'coffee', 'sugar', 'salt', 'rice', 'bread', 'soap', 'bar', 'washing', 'powder', 'detergent',
  'tissue', 'toilet', 'paper', 'margarine', 'beverage', 'beverages', 'snack', 'snacks', 'biscuit', 'biscuits', 'food', 'cream', 'lotion']);

// Flavours and scents. Never the brand, and never to be guessed: a name with no
// flavour in it can't tell the orange bottle from the mango one.
const FLAVOURS = new Set(['orange', 'mango', 'pineapple', 'strawberry', 'tangerine', 'lemon', 'lime', 'blackcurrant', 'apple', 'passion',
  'tropical', 'grape', 'guava', 'berry', 'raspberry', 'cherry', 'peach', 'pear', 'banana', 'coconut', 'cocopine', 'colada', 'melon',
  'watermelon', 'vanilla', 'chocolate', 'caramel', 'ginger', 'masala', 'cinnamon', 'mint', 'garlic', 'chilli', 'beef', 'chicken',
  'tomato', 'lavender', 'rose', 'aloe', 'charcoal', 'herbal', 'mixed', 'multivitamin', 'multi', 'fizto']);

// Words a shop page uses for each kind of product, looked up by words in the
// category or the name. Tells Steam the drink from a steam iron.
const KINDS = [
  [['drink', 'drinks', 'soda', 'juice', 'beverage', 'beverages', 'energy'], ['drink', 'drinks', 'soda', 'juice', 'juices', 'beverage', 'beverages', 'energy', 'cordial']],
  [['water'], ['water']],
  [['oil', 'fat', 'cooking'], ['oil', 'oils', 'fat', 'fats', 'cooking', 'frying', 'vegetable', 'margarine']],
  [['milk', 'dairy', 'yoghurt', 'yogurt'], ['milk', 'dairy', 'yoghurt', 'yogurt', 'lala', 'mala', 'uht']],
  [['flour', 'unga', 'maize', 'wheat'], ['flour', 'unga', 'maize', 'wheat', 'meal']],
  [['tea', 'coffee'], ['tea', 'coffee', 'majani', 'chai']],
  [['soap', 'detergent', 'washing', 'cleaning', 'laundry', 'household'], ['soap', 'detergent', 'washing', 'cleaning', 'cleaner', 'laundry', 'powder', 'bleach', 'dishwashing']],
  [['snack', 'snacks', 'biscuit', 'biscuits', 'sweets'], ['snack', 'snacks', 'biscuit', 'biscuits', 'cookies', 'crisps', 'chips', 'sweets', 'candy', 'wafer']],
  [['tissue', 'toilet'], ['tissue', 'toilet', 'paper', 'serviettes']]
];

// Local short names and spellings, changed to what shops list them as.
const ALIASES = [
  [/\bafya(?=\s+juice)/g, 'afia'],
  [/\bcoke\b/g, 'coca cola'],
  [/\bcocacola\b/g, 'coca cola'],
  [/\bfreshfri\b/g, 'fresh fri'],
  [/\bcolgate t\/paste\b/g, 'colgate toothpaste']
];

// Versions that look alike but are a different product.
const VARIANTS = ['zero', 'diet', 'light', 'lite', 'sugar free', 'sugarless', 'no sugar', 'water',
  'baby', 'kids', 'lactose free', 'fat free', 'low fat', 'skimmed', 'protein', 'choco'];
const MULTIPACK = /\b(carton|crate|bale|twin pack|value pack|case of|pack of|box of|combo|bundle|assorted)\b|\b\d+\s*(?:x|\*)\s*\d|\bx\s*\d+\b|\*\s*\d+\s*pcs?\b/;

function wordsOf(text) {
  return applyAliases(text).replace(SIZE_RE, ' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}

const applyAliases = (text) => ALIASES.reduce((s, [from, to]) => s.replace(from, to), tidy(text).replace(/\s+/g, ' ').trim());

function withinEdits(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length] <= max;
}

// The name the way shops write it, for searching: "Chipsy 250gms" finds far
// less than "chipsy 250g".
function shopSpelling(name) {
  return applyAliases(name).replace(SIZE_RE, (all, n, unit) => {
    const [kind, factor] = UNITS[unit];
    if (kind === 'count') return all;
    const amount = parseFloat(n) * factor;
    const big = amount >= 1000;
    return `${big ? amount / 1000 : amount}${kind === 'vol' ? (big ? 'l' : 'ml') : (big ? 'kg' : 'g')}`;
  });
}

// How well one typed word appears in the found text: 1 whole word, 0.9 small
// spelling slip ("quecher"), 0 not there. Never a piece of another word, which
// is how "tea" used to match "steak".
function wordScore(word, words) {
  if (words.includes(word)) return 1;
  const single = word.replace(/s$/, '');
  if (word.length > 3 && words.some(w => w.replace(/s$/, '') === single)) return 1;
  for (let i = 0; i < words.length - 1; i++) {
    if (words[i] + words[i + 1] === word) return 1;
  }
  if (word.length >= 6 && words.some(w => w[0] === word[0] && w.length >= 5 && withinEdits(word, w, 1))) return 0.9;
  return 0;
}

const isFlavour = (word) => FLAVOURS.has(word) || (word.length >= 8 && [...FLAVOURS].some(f => withinEdits(word, f, 1)));

function parseProduct(name, category) {
  const words = [...new Set(wordsOf(name).filter(w => !SKIP.has(w) && (w.length > 1 || /\d/.test(w))))];
  const brand = words.filter(w => !GENERIC.has(w) && !isFlavour(w));
  const about = [...words, ...wordsOf(category)];
  return {
    name: String(name || '').trim(),
    words,
    brand: brand.length ? brand : words,
    flavours: words.filter(isFlavour),
    sizes: readSizes(name),
    multipack: MULTIPACK.test(tidy(name)),
    variants: VARIANTS.filter(v => tidy(name).includes(v)),
    kinds: new Set(KINDS.filter(([keys]) => keys.some(k => about.includes(k))).flatMap(([, says]) => says))
  };
}

// The last part of a shop page or file address usually spells the product out:
// carrefour.ke/mafken/en/frying-oil/salit-cooking-oil-2l/p/67121
function addressText(url) {
  try {
    let path = decodeURIComponent(new URL(url).pathname);
    path = path.replace(/\.(jpe?g|png|webp|avif|html?|php)$/i, '');
    return path.split('/').filter(p => /[a-z]{3}/i.test(p)).slice(-2).join(' ')
      .replace(/(\d)[-_](\d)(?=(?:l|ltr|litres?|kg)\b)/gi, '$1.$2')
      .replace(/[-_+]+/g, ' ');
  } catch (e) {
    return '';
  }
}

const hostOf = (url) => {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
};
const KENYAN_SHOP = /\.ke$|(^|\.)(ke\.jumia\.is|kilimall\.com|naivas\.online|bidcoafrica\.com|mybigorder\.com|mybidhaa\.com)$/;

// size: match / other / unknown, taken from the title first, then the page
// address, then the file name, stopping at the first one that states a size.
function compareSize(wanted, texts) {
  if (!wanted.length) return 'none';
  for (const text of texts) {
    const found = readSizes(text).filter(s => wanted.some(w => w.kind === s.kind));
    if (!found.length) continue;
    const hit = wanted.some(w => found.some(f => sameSize(w, f)));
    if (!hit) return 'other';
    // "1L, 2L, 5L" is one picture for a whole range, so not proof of the size
    return found.length > wanted.length + 1 ? 'unknown' : 'match';
  }
  return 'unknown';
}

const share = (wanted, words) => wanted.reduce((sum, w) => sum + wordScore(w, words), 0) / (wanted.length || 1);

// Enough to trust a barcode match: the typed brand is somewhere in the name.
const nameAgrees = (product, title) => share(product.brand, wordsOf(title)) >= 0.5;

// Words shops wrap around every product name.
const FILLER = new Set(['buy', 'online', 'price', 'prices', 'best', 'kenya', 'nairobi', 'sale', 'carrefour', 'jumia', 'naivas', 'shop', 'shopping', 'supermarket', 'at', 'store', 'retail', 'now']);

// "Weetabix Protein Crunch" says more than "Weetabix" did, so plain titles win.
function extraWords(product, title) {
  return title.filter(w => !FILLER.has(w) && !GENERIC.has(w) && !SKIP.has(w) && !product.kinds.has(w) && !wordScore(w, product.words)).length;
}

// Returns null when the photo is not this product. Otherwise a score, and
// match: 'exact' (safe to pick automatically), 'likely' (staff should look)
// or 'size' (right product, wrong size).
function judge(product, found) {
  const pageText = addressText(found.page);
  const fileText = addressText(found.url);
  const said = [...wordsOf(found.title), ...wordsOf(pageText)];
  const words = [...said, ...wordsOf(fileText)];
  if (!product.words.length || !words.length) return null;

  const brandPart = share(product.brand, words);
  if (brandPart < 0.6) return null;
  const allPart = share(product.words, words);

  const size = compareSize(product.sizes, [found.title, pageText, fileText]);
  const kenyan = KENYAN_SHOP.test(hostOf(found.page || found.url)) || said.includes('kenya');
  const rightKind = words.some(w => product.kinds.has(w));

  // One ordinary word ("Steam", "Pika") can be anything on the internet, so it
  // needs something else that says this is the shop product.
  const oneWord = product.brand.length < 2;
  if (oneWord && !rightKind && (product.kinds.size || (size !== 'match' && !kenyan))) return null;

  const otherFlavour = words.some(w => FLAVOURS.has(w) && !product.flavours.some(f => wordScore(f, [w])));
  const hasFlavour = product.flavours.every(f => wordScore(f, words) > 0);
  if (product.flavours.length && !hasFlavour && otherFlavour) return null;

  const text = tidy(`${found.title} ${pageText}`);
  const wrongVariant = VARIANTS.some(v => new RegExp(`\\b${v}\\b`).test(text) && !product.variants.includes(v))
    || product.variants.some(v => !text.includes(v));
  const wrongPack = !product.multipack && MULTIPACK.test(text);

  let score = brandPart * 10 + allPart * 4;
  if (size === 'match') score += 5;
  if (size === 'other') score -= 6;
  if (kenyan) score += 3;
  if (rightKind) score += 1;
  if (otherFlavour || !hasFlavour) score -= 2;
  if (wrongVariant) score -= 4;
  if (wrongPack) score -= 3;
  score -= Math.min(2, extraWords(product, wordsOf(found.title)) * 0.4);
  score += Math.max(0, 2 - (found.rank || 0) * 0.1);

  // The same brand often looks different abroad, so only a photo from a
  // Kenyan shop is sure.
  const sure = kenyan && share(product.brand, said) >= 0.9
    && (rightKind || !product.kinds.size)
    && (size === 'match' || size === 'none')
    && hasFlavour && !otherFlavour && !wrongVariant && !wrongPack;
  let match = sure ? 'exact' : 'likely';
  if (size === 'other') match = 'size';
  // neither the size nor a local shop backs this one up
  const weak = size !== 'match' && !kenyan;
  return { score, match, weak };
}

module.exports = { compareSize, readSizes, shopSpelling, wordsOf, wordScore, parseProduct, addressText, hostOf, nameAgrees, judge };
