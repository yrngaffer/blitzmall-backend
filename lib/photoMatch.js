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
  bags: ['count', 1], pads: ['count', 1], count: ['count', 1], pack: ['count', 1], packs: ['count', 1], tabs: ['count', 1], tablets: ['count', 1]
};
const unitNames = Object.keys(UNITS).sort((a, b) => b.length - a.length).join('|');
const SIZE_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${unitNames})(?![a-z0-9])`, 'g');

const tidy = (s) => String(s || '').toLowerCase()
  .replace(/(\w)['’`](?=\w)/g, '$1')
  .replace(/&amp;/g, '&')
  .replace(/½/g, ' 1/2 ')
  .replace(/\b(\d+)s\b/g, '$1 pcs')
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
  'tissue', 'tissues', 'toilet', 'paper', 'margarine', 'beverage', 'beverages', 'snack', 'snacks', 'biscuit', 'biscuits', 'food', 'cream', 'lotion',
  'lotions', 'body', 'skin', 'hair', 'jelly', 'petroleum', 'baby', 'diaper', 'diapers', 'nappies', 'pads', 'pad', 'sanitary', 'wipes', 'serviettes',
  'napkins', 'spice', 'spices', 'seasoning', 'cubes', 'cube', 'sauce', 'paste', 'toothpaste', 'toothbrush', 'shampoo', 'perfume', 'polish', 'shoe',
  'spaghetti', 'pasta', 'noodles', 'crisps', 'chips', 'sweets', 'yoghurt', 'yogurt', 'butter', 'battery', 'batteries', 'bags', 'size',
  'small', 'medium', 'large', 'maxi', 'mini', 'jumbo', 'white', 'brown', 'classic', 'pure', 'bathing', 'liquid', 'handwash', 'insecticide', 'spray']);

// Flavours and scents. Never the brand, and never to be guessed: a name with no
// flavour in it can't tell the orange bottle from the mango one.
const FLAVOURS = new Set(['orange', 'mango', 'pineapple', 'strawberry', 'tangerine', 'lemon', 'lime', 'blackcurrant', 'apple', 'passion',
  'tropical', 'grape', 'guava', 'berry', 'raspberry', 'cherry', 'peach', 'pear', 'banana', 'coconut', 'cocopine', 'colada', 'mangocolada', 'exotic', 'treat', 'melon',
  'watermelon', 'vanilla', 'chocolate', 'caramel', 'ginger', 'masala', 'cinnamon', 'mint', 'garlic', 'chilli', 'beef', 'chicken',
  'tomato', 'lavender', 'rose', 'aloe', 'charcoal', 'herbal', 'mixed', 'multivitamin', 'multi', 'fizto',
  'apricot', 'plum', 'cranberry', 'blueberry', 'litchi', 'hibiscus', 'jasmine', 'moringa', 'neem', 'almond', 'avocado', 'cucumber',
  'peppermint', 'spearmint', 'hazelnut', 'honey', 'sandalwood', 'cardamom', 'pilau', 'paprika', 'turmeric', 'garam', 'onion', 'bbq', 'barbecue']);

// ---- categories ----
// The category staff pick says what kind of product it is.
//   when: the category (or the name, if the category says nothing) means this
//   in:   wide categories that cover it, see AREAS
//   is:   words on a shop page that say it is this kind
//   also: words that fit, but could be about something else too
const AREAS = {
  food: /\b(foods?|foodstuffs?|grocery|groceries|provisions|pantry|chakula)\b/,
  cooking: /\b(cooking|kitchen)\b/,
  care: /\b(toiletries|cosmetics?|beauty|personal|hygiene|bathroom)\b/,
  home: /\b(households?|home|cleaning|hygiene|usafi)\b/
};
const KINDS = [
  { when: /\b(drinks?|sodas?|juices?|energy|beverages?|vinywaji)\b/, in: ['food'],
    is: ['drink', 'drinks', 'soda', 'sodas', 'juice', 'juices', 'beverage', 'beverages', 'cordial', 'nectar', 'squash', 'energy', 'cocoa', 'malt', 'drinking'], also: ['pet', 'water'] },
  { when: /\b(water|maji)\b/, in: ['food'], is: ['water'] },
  { when: /\b(beers?|wines?|spirits?|alcohol|liquor)\b/, is: ['beer', 'lager', 'wine', 'whisky', 'whiskey', 'vodka', 'gin', 'rum', 'brandy', 'cider', 'stout'] },
  { when: /^(?!.*\b(hair|body|baby|skin|beard|essential|motor|engine|nywele|ngozi)\b).*\b(oils?|mafuta)\b/, in: ['food', 'cooking'],
    is: ['oil', 'oils'], also: ['cooking', 'frying', 'vegetable'] },
  { when: /\b(fats?|shortening|ghee)\b/, in: ['food', 'cooking'], is: ['fat', 'fats', 'shortening', 'ghee'], also: ['cooking', 'frying', 'vegetable'] },
  { when: /\b(margarines?|spreads?|jams?|(?<!peanut )butter|honey)\b/, in: ['food'],
    is: ['margarine', 'spread', 'spreads', 'jam', 'marmalade', 'honey', 'butter'], also: ['fat'] },
  { when: /\b(peanut butter|spreads?)\b/, in: ['food'], is: ['peanut'] },
  { when: /\b(milk|dairy|yoghurts?|yogurts?|maziwa)\b/, in: ['food'],
    is: ['milk', 'yoghurt', 'yogurt', 'lala', 'mala', 'uht', 'butter', 'ghee', 'cheese'], also: ['dairy', 'cream'] },
  { when: /\b(flours?|unga|maize|wheat)\b/, in: ['food', 'cooking'], is: ['flour', 'unga', 'maize', 'wheat', 'meal', 'ugali', 'atta'], also: ['baking'] },
  { when: /\b(tea|coffee|beverages?|chai|kahawa)\b/, in: ['food'], is: ['tea', 'coffee', 'majani', 'chai'] },
  { when: /\b(sugar|sukari|sweeteners?)\b/, in: ['food', 'cooking'], is: ['sugar', 'sweetener'] },
  { when: /\b(salt|chumvi)\b/, in: ['food', 'cooking'], is: ['salt'] },
  { when: /\b(rice|mchele)\b/, in: ['food', 'cooking'], is: ['rice'], also: ['basmati', 'pishori'] },
  { when: /\b(bread|bakery|cakes?|mkate)\b/, in: ['food'], is: ['bread', 'loaf', 'toast', 'buns', 'bun', 'cake', 'cakes', 'scones'] },
  { when: /\b(snacks?|biscuits?|sweets?|crisps|chocolates?|confectionery|gum|candy)\b/, in: ['food'],
    is: ['snack', 'snacks', 'biscuit', 'biscuits', 'cookies', 'crisps', 'chips', 'sweets', 'candy', 'wafer', 'wafers', 'chocolate', 'gum', 'digestive', 'digestives', 'crackers', 'popcorn', 'peanuts', 'nuts', 'dairy'] },
  { when: /\b(cereals?|breakfast|grains?|nafaka)\b/, in: ['food'],
    is: ['cereal', 'cereals', 'flakes', 'cornflakes', 'oats', 'porridge', 'muesli', 'weetabix', 'beans', 'lentils', 'ndengu', 'rice'], also: ['biscuits', 'maize', 'wheat'] },
  { when: /\b(pasta|spaghetti|noodles)\b/, in: ['food', 'cooking'], is: ['pasta', 'spaghetti', 'noodles', 'macaroni', 'vermicelli'] },
  { when: /\b(spices?|seasonings?|masala|viungo)\b/, in: ['food', 'cooking'],
    is: ['spice', 'spices', 'seasoning', 'masala', 'cubes', 'cube', 'pepper', 'curry', 'herbs', 'mchuzi'], also: ['mix', 'powder', 'ground'] },
  { when: /\b(sauces?|ketchup|pastes?|vinegar)\b/, in: ['food', 'cooking'], is: ['sauce', 'ketchup', 'paste', 'puree', 'mayonnaise', 'vinegar'] },

  { when: /\b(baby|babies|infants?|kids|watoto)\b/,
    is: ['baby', 'babies', 'infant', 'infants', 'toddler', 'newborn', 'kids', 'children', 'diaper', 'diapers', 'nappies', 'formula', 'cerelac'], also: ['pants', 'wipes', 'milk', 'cereal'] },
  { when: /\b(diapers?|nappies|pampers|nepi)\b/, is: ['diaper', 'diapers', 'nappy', 'nappies', 'pants'] },
  { when: /\b(sanitary|sanitaries|pads?)\b/, in: ['care'], is: ['pads', 'pad', 'sanitary'], also: ['towels', 'maxi'] },
  { when: /\b(panty ?liners?|liners|tampons?)\b/, in: ['care'], is: ['liners', 'liner', 'pantyliners', 'pantyliner', 'tampons'] },
  { when: /\b(wipes)\b/, in: ['care', 'home'], is: ['wipes'] },
  { when: /\b(tissues?|toilet paper|toilet rolls?)\b/, in: ['care', 'home'], is: ['tissue', 'tissues', 'toilet'], also: ['paper', 'rolls', 'roll'] },
  { when: /\b(serviettes?|napkins?)\b/, in: ['home'], is: ['serviettes', 'serviette', 'napkins', 'napkin'] },
  { when: /\b(soaps?|bath|bathing|sabuni)\b/, in: ['care', 'home'], is: ['soap', 'soaps', 'bathing'], also: ['bar', 'handwash'] },
  { when: /\b(shower|bath|bathing|body ?wash)\b/, in: ['care'], is: ['shower', 'bodywash'] },
  { when: /\b(detergents?|laundry|washing|bleach|soaps?|softeners?|sabuni)\b/, in: ['home'],
    is: ['detergent', 'detergents', 'washing', 'laundry', 'bleach', 'softener'], also: ['powder', 'fabric', 'stain', 'handwash', 'hand'] },
  { when: /\b(cleaning|cleaners?|bleach|disinfectants?|antiseptics?|dish ?washing)\b/, in: ['home'],
    is: ['cleaner', 'cleaners', 'disinfectant', 'antiseptic', 'bleach', 'scouring', 'dishwashing', 'dishwash', 'dish', 'toilet', 'steelwool', 'detergent'], also: ['cleaning', 'powder', 'liquid', 'washing'] },
  { when: /\b(jelly|jellies|petroleum)\b/, in: ['care'], is: ['jelly', 'petroleum', 'pjelly', 'blueseal'], also: ['seal'] },
  { when: /\b(lotions?|skin|skincare|body|creams?|moisturi[sz]ers?|ngozi)\b/, in: ['care'],
    is: ['lotion', 'lotions', 'jelly', 'moisturizer', 'glycerine', 'glycerin', 'petroleum'], also: ['cream', 'creme', 'moisturizing', 'moisturising', 'vaseline', 'skin', 'body', 'butter', 'milk', 'serum', 'oil'] },
  { when: /\b(hair|shampoos?|salon|nywele)\b/, in: ['care'],
    is: ['hair', 'shampoo', 'conditioner', 'relaxer', 'scalp', 'braids', 'braid', 'pomade'], also: ['wax', 'gel', 'food', 'oil', 'treatment'] },
  { when: /\b(deodorants?|perfumes?|fragrances?|roll ?ons?|body spray)\b/, in: ['care'],
    is: ['deodorant', 'antiperspirant', 'perfume', 'cologne', 'rollon', 'parfum', 'toilette'], also: ['spray', 'body', 'mist', 'roll'] },
  { when: /\b(tooth ?pastes?|dental|oral|dawa ya meno)\b/, in: ['care'], is: ['toothpaste'], also: ['tooth', 'paste', 'teeth', 'gel'] },
  { when: /\b(tooth ?brush(es)?|dental|oral)\b/, in: ['care'], is: ['toothbrush', 'toothbrushes'], also: ['brush'] },
  { when: /\b(mouth ?wash|dental|oral)\b/, in: ['care'], is: ['mouthwash'] },
  { when: /\b(shav(ing|ers?)|razors?)\b/, in: ['care'], is: ['razor', 'razors', 'shaver', 'shavers', 'shaving', 'shave', 'blade', 'blades'] },
  { when: /\b(insecticides?|mosquito|pest|insects?)\b/, in: ['home'],
    is: ['insecticide', 'insect', 'insects', 'mosquito', 'mosquitoes', 'repellent', 'cockroach', 'coil', 'coils'], also: ['spray', 'killer'] },
  { when: /\b(shoe|shoes|polish)\b/, in: ['home'], is: ['polish', 'shoe', 'shoes'], also: ['leather', 'wax'] },
  { when: /\b(stationery|stationary|books?|pens?|school)\b/,
    is: ['pen', 'pens', 'pencil', 'pencils', 'exercise', 'book', 'books', 'notebook', 'ruler', 'eraser', 'rubber', 'crayons', 'glue', 'marker', 'markers', 'highlighter', 'stationery'], also: ['ballpoint', 'ink'] },
  { when: /\b(batter(y|ies)|electronics?|electricals?|bulbs?|torch(es)?)\b/,
    is: ['battery', 'batteries', 'bulb', 'bulbs', 'torch', 'charger', 'cable', 'socket', 'iron', 'kettle', 'steamer', 'heater', 'cooker', 'blender', 'lamp', 'fan'], also: ['led'] },
  { when: /\b(medicines?|pharmacy|drugs?|chemist|dawa)\b/, is: ['tablets', 'capsules', 'syrup', 'painkiller', 'ointment', 'balm', 'bandage', 'plaster'] }
];
const EDIBLE = KINDS.filter(k => (k.in || []).includes('food'));
const namesOf = (list) => new Set(list.flatMap(k => k.is));
const EVERY_KIND = namesOf(KINDS);
// "Dove milk and honey" is still a soap, so food words count only against food.
const NOT_FOOD = namesOf(KINDS.filter(k => !EDIBLE.includes(k)));

// "Toiletries" covers many kinds, "Lotion" only one. The closest one wins.
function kindsIn(text, wide) {
  const clean = tidy(text);
  const close = KINDS.filter(k => k.when.test(clean));
  if (close.length || !wide) return close;
  return KINDS.filter(k => (k.in || []).some(area => AREAS[area].test(clean)));
}

// What the words of a page say about the category: 'right', 'wrong' when they
// name some other kind of product, or 'unsaid'.
function kindOf(product, title, rest = []) {
  if (!product.kinds.size) return 'unsaid';
  if (title.some(w => product.is.has(w))) return 'right';
  if (title.some(w => product.others.has(w))) return 'wrong';
  return [...title, ...rest].some(w => product.kinds.has(w)) ? 'right' : 'unsaid';
}

// Typed words that decide what the thing is. A photo is only sure when its page
// says the same, so "Royco cubes" never gets the black pepper and "Movit hair
// food" never gets the gel. Other words shops use for the same thing follow it.
const SAME_THING = {
  oil: [], lotion: ['moisturizer', 'moisturizing', 'moisturising'], jelly: [], cream: ['creme'], soap: [], shampoo: [], food: [], polish: [], wipes: [],
  tea: [], coffee: [], milk: ['uht', 'lala', 'mala'], butter: [], sugar: [], salt: [], rice: [], bread: ['loaf', 'toast'], sauce: ['ketchup'], paste: ['puree'],
  flour: ['meal', 'unga', 'ugali', 'atta'], unga: ['flour', 'meal', 'ugali'], margarine: ['spread'], juice: ['drink', 'drinks', 'nectar'],
  yoghurt: ['yogurt'], yogurt: ['yoghurt'], powder: ['detergent', 'washing', 'handwash', 'cleaner'], detergent: ['powder', 'washing', 'handwash'],
  cubes: ['cube'], cube: ['cubes'], noodles: [], spaghetti: ['pasta'], crisps: ['chips'], chips: ['crisps'],
  biscuits: ['biscuit', 'cookies', 'digestive', 'digestives'], biscuit: ['biscuits', 'cookies', 'digestive'],
  toothpaste: ['tooth', 'paste', 'gel'], toothbrush: ['toothbrushes', 'tooth'], battery: ['batteries'], batteries: ['battery'],
  diapers: ['diaper', 'nappies', 'pants'], diaper: ['diapers', 'nappies', 'pants'], pads: ['pad', 'towels', 'sanitary', 'liners'],
  tissue: ['toilet', 'paper', 'rolls', 'towel', 'towels', 'tissues'], tissues: ['tissue', 'toilet', 'paper', 'rolls'], serviettes: ['napkins'], napkins: ['serviettes']
};
const sameThing = (product, words) => product.words.every(w => !SAME_THING[w] || wordScore(w, words) || SAME_THING[w].some(s => words.includes(s)));

// Local short names and spellings, changed to what shops list them as.
const ALIASES = [
  [/\bafya(?=\s+juice)/g, 'afia'],
  [/\bcoke\b/g, 'coca cola'],
  [/\bcocacola\b/g, 'coca cola'],
  [/\bfreshfri\b/g, 'fresh fri'],
  [/\bbaharifry\b/g, 'bahari fry'],
  [/\bquecher\b/g, 'quencher'],
  [/\bblackcurr[ae]nt\b/g, 'blackcurrant'],
  [/(^|\s)s\/berry\b/g, '$1strawberry'],
  [/\btangawizi\b/g, 'ginger'],
  [/\bx{1,3}l\b/g, 'extra large'],
  [/\bt\/paste\b/g, 'toothpaste'],
  [/\bj&j\b/g, 'johnsons'],
  [/\bblueband\b/g, 'blue band'],
  [/\bpetrolium\b/g, 'petroleum'],
  [/\bserviets?\b/g, 'serviettes'],
  [/\bdel monte\b/g, 'delmonte']
];

// Versions that look alike but are a different product.
const VARIANTS = ['zero', 'diet', 'light', 'lite', 'sugar free', 'sugarless', 'no sugar', 'water',
  'baby', 'kids', 'lactose free', 'fat free', 'low fat', 'skimmed', 'protein', 'choco', 'men', 'brown', 'decaf', 'refill'];
const variantsIn = (text) => VARIANTS.filter(v => new RegExp(`\\b${v}\\b`).test(tidy(text)));
// Typed words that the photo's own title has to say too.
const MUST_SAY = ['white', 'brown', 'refill'];

// Diapers and pads come in numbered or named sizes. Two different ones are two
// different products.
const FITS = ['newborn', 'small', 'medium', 'large', 'maxi', 'junior', 'extralarge', 'extralong'];
function readFit(text) {
  const clean = applyAliases(text).replace(/\bextra (large|long)\b/g, 'extra$1');
  const number = clean.match(/\b(?:size|s)[\s-]*(\d)\b/);
  return { number: number && number[1], names: FITS.filter(f => new RegExp(`\\b${f}\\b`).test(clean)) };
}
function otherFit(wanted, text) {
  const said = readFit(text);
  if (wanted.number && said.number) return wanted.number !== said.number;
  return wanted.names.length > 0 && said.names.length > 0 && !wanted.names.some(n => said.names.includes(n));
}
const MULTIPACK = /\b(carton|crate|bale|(?:twin|triple|value|family) pack|case of|pack of|box of|combo|bundle|assorted)\b|\b\d+\s*(?:x|\*)\s*\d|\bx\s*\d+\b|\*\s*\d+\s*pcs?\b|\bget \d+ free\b|\d\s*[a-z]*\s*\+\s*[a-z0-9]/;

// "90g 3s" is three bars sold together. Tea bags and tablets come in bigger numbers.
const SOLD_BY_COUNT = ['tissue', 'diaper', 'pads', 'tea'];
function soldTogether(product, text) {
  if (!SOLD_BY_COUNT.some(k => product.kinds.has(k)) && /\b\d+ ?(pack|pk)\b/.test(tidy(text))) return true;
  const sizes = readSizes(text);
  return sizes.some(s => s.kind !== 'count') && sizes.some(s => s.kind === 'count' && s.amount > 1 && s.amount <= 6);
}

// Two words that name one thing: "body wash" is neither a body lotion nor a soap.
const JOINED = /\b(body|mouth|hand|dish|face) (wash)\b|\b(tooth) (paste|brush)\b|\b(roll) (on)\b|\b(shower) (?:gel|cream)\b/g;
const joinWords = (text) => text.replace(JOINED, (all, ...parts) => parts.slice(0, 7).filter(Boolean).join(''));

function wordsOf(text) {
  return joinWords(applyAliases(text).replace(/-/g, ' ')).replace(SIZE_RE, ' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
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

// "kimbo 500g" to "kimbo"
const withoutSize = (name) => tidy(name).replace(SIZE_RE, ' ').replace(/\s+/g, ' ').trim();

// How well one typed word appears in the found text: 1 whole word, 0.9 small
// spelling slip ("quecher"), 0 not there. Never a piece of another word, which
// is how "tea" used to match "steak". An everyday word is no slip either:
// "Toilex" is a brand, not a misspelt "toilet".
function wordScore(word, words) {
  if (words.includes(word)) return 1;
  const single = word.replace(/s$/, '');
  if (word.length > 3 && words.some(w => w.replace(/s$/, '') === single)) return 1;
  for (let i = 0; i < words.length - 1; i++) {
    if (words[i] + words[i + 1] === word) return 1;
  }
  if (word.length >= 6 && words.some(w => w[0] === word[0] && w.length >= 5 && !GENERIC.has(w) && withinEdits(word, w, 1))) return 0.9;
  return 0;
}

const isFlavour = (word) => FLAVOURS.has(word) || (word.length >= 8 && [...FLAVOURS].some(f => withinEdits(word, f, 1)));

const single = (w) => w.replace(/ies$/, 'y').replace(/([^s])s$/, '$1');

function parseProduct(name, category) {
  const words = [...new Set(wordsOf(name).filter(w => !SKIP.has(w) && (w.length > 1 || /\d/.test(w))))];
  const brand = words.filter(w => !GENERIC.has(w) && !isFlavour(w));
  const picked = kindsIn(category, true);
  const groups = picked.length ? picked : kindsIn(name);
  // a typed "milk" is meant, also when it is kept under Drinks
  const typedKinds = words.filter(w => EVERY_KIND.has(w));
  const is = new Set([...namesOf(groups), ...typedKinds]);
  const kinds = new Set(groups.length ? [...is, ...groups.flatMap(k => k.also || [])] : []);
  const edible = groups.some(k => EDIBLE.includes(k));
  const askedFor = wordsOf(category).map(single).filter(w => is.has(w));
  return {
    name: String(name || '').trim(),
    words,
    brand: brand.length ? brand : words,
    flavours: words.filter(isFlavour),
    sizes: readSizes(name),
    multipack: MULTIPACK.test(tidy(name)),
    variants: variantsIn(name),
    allowed: variantsIn(`${name} ${category || ''}`),
    fit: readFit(name),
    kinds,
    is,
    others: new Set([...(edible ? EVERY_KIND : NOT_FOOD)].filter(w => !kinds.has(w))),
    askedFor,
    // "nivea" kept under Lotions is worth searching as "nivea lotion"
    kindWord: typedKinds.length ? '' : askedFor.join(' ')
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
// The front page of a website shows a banner, not a product.
const isFrontPage = (url) => {
  try { return new URL(url).pathname.length < 2; } catch (e) { return false; }
};
const KENYAN_SHOP = /\.ke$|(^|\.)(ke\.jumia\.is|kilimall\.com|naivas\.online|bidcoafrica\.com|mybigorder\.com|mybidhaa\.com)$/;
// Shops of another country: amazon.de sells "Ketepa Kenya Tea" too.
const FOREIGN_SHOP = /\.(?!ke$|co$|me$|io$)[a-z]{2}$/;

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

// "Nan 1" and "Nan 3" are milk for different ages.
const loneNumber = (words) => words.find(w => /^\d$/.test(w));
function otherNumber(product, title) {
  const [wanted, said] = [loneNumber(product.words), loneNumber(wordsOf(title))];
  return !!wanted && !!said && wanted !== said;
}

// The typed name says orange and the other one says mango.
function otherFlavour(product, title) {
  const said = wordsOf(title).filter(isFlavour);
  return product.flavours.length > 0 && said.length > 0 && !product.flavours.some(f => wordScore(f, said));
}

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

  const host = hostOf(found.page || found.url);
  const kenyan = KENYAN_SHOP.test(host) || (said.includes('kenya') && !FOREIGN_SHOP.test(host));
  const titleWords = wordsOf(found.title);
  const size = compareSize(product.sizes, [found.title, pageText, fileText]);
  const kind = kindOf(product, titleWords, words);
  if (kind === 'wrong' && (size === 'other' || size === 'unknown')) return null;
  const rightKind = kind === 'right';

  // the named size is there as well, when one was typed
  const saidFit = readFit(`${found.title} ${pageText}`);
  const rightFit = (!product.fit.number && !product.fit.names.length)
    || (product.fit.number && product.fit.number === saidFit.number) || product.fit.names.some(n => saidFit.names.includes(n));
  // a grocery shop that says exactly this and nothing more needs no other proof
  const plain = found.shop && allPart > 0.95 && extraWords(product, wordsOf(found.title)) === 0;

  // One ordinary word ("Steam", "Pika") can be anything on the internet, so it
  // needs something else that says this is the shop product. The right size in
  // a grocery shop's own search (found.shop) is enough.
  const oneWord = product.brand.length < 2;
  if (oneWord && !rightKind && !(found.shop && size === 'match') && (product.kinds.size || (size !== 'match' && !kenyan))) return null;

  const wrongFlavour = words.some(w => FLAVOURS.has(w) && !product.flavours.some(f => wordScore(f, [w])));
  const hasFlavour = product.flavours.every(f => wordScore(f, words) > 0);
  if (product.flavours.length && !hasFlavour && wrongFlavour) return null;

  const text = tidy(`${found.title} ${pageText}`);
  const wrongVariant = variantsIn(text).some(v => !product.allowed.includes(v))
    || [...product.variants, ...MUST_SAY.filter(w => product.words.includes(w))].some(v => !text.includes(v))
    || otherFit(product.fit, text)
    || otherNumber(product, found.title)
    // Afia sells a juice and an energy drink in the same size
    || (product.words.includes('juice') && words.includes('energy') && !words.includes('juice'));
  const wrongPack = !product.multipack && !product.sizes.some(s => s.kind === 'count')
    && (MULTIPACK.test(text) || soldTogether(product, found.title));

  let score = brandPart * 10 + allPart * 4;
  if (size === 'match') score += 5;
  if (size === 'other') score -= 6;
  if (kenyan) score += 3;
  if (rightKind) score += 1;
  if (kind === 'wrong') score -= 5;
  if (product.askedFor.some(w => wordScore(w, titleWords))) score += 2;
  if (wrongFlavour || !hasFlavour) score -= 2;
  if (wrongVariant) score -= 4;
  if (wrongPack) score -= 3;
  score -= Math.min(2, extraWords(product, wordsOf(found.title)) * 0.4);
  score += Math.max(0, 2 - (found.rank || 0) * 0.1);

  // The same brand often looks different abroad, so only a photo from a
  // Kenyan shop is sure.
  const sure = kenyan && (found.shop || !isFrontPage(found.page)) && share(product.brand, said) >= 0.9
    && kind !== 'wrong' && (rightKind || plain || !product.kinds.size)
    && (size === 'match' || size === 'none')
    && rightFit && sameThing(product, said) && hasFlavour && !wrongFlavour && !wrongVariant && !wrongPack;
  let match = sure ? 'exact' : 'likely';
  if (size === 'other') match = 'size';
  // neither the size nor a local shop backs this one up
  const weak = size !== 'match' && !kenyan;
  // another kind of product than the category, or no size given anywhere: often
  // a news story about the brand, not the pack
  const vague = size === 'unknown' || kind === 'wrong';
  return { score, match, weak, vague, kind };
}

// The name with the flavour and size that the barcode gives, when the typed
// name leaves them out: "Quencher" and 6161104402153 is the pineapple one.
function completeName(name, fromBarcode) {
  if (!name) return fromBarcode;
  const typed = parseProduct(name);
  const known = parseProduct(fromBarcode);
  if (share(typed.brand, wordsOf(fromBarcode)) < 0.5) return name;
  const add = typed.flavours.length ? [] : known.flavours;
  const size = typed.sizes.length ? '' : (applyAliases(fromBarcode).match(new RegExp(SIZE_RE.source)) || [''])[0];
  return [name.trim(), ...add, size].filter(Boolean).join(' ');
}

module.exports = { compareSize, completeName, readSizes, shopSpelling, withoutSize, wordsOf, wordScore, parseProduct, addressText, hostOf, kindOf, nameAgrees, otherFlavour, judge };
