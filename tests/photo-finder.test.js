// Product photo finder: does a photo found online really show the typed item?
const { compareSize, judge, parseProduct, readSizes, shopSpelling, wordScore } = require('../lib/photoMatch');
const { cleanUrl, findProductPhotos, imageSize, isPublicUrl, rankFound } = require('../lib/photoFinder');

const check = (name, category, title, page = '', url = 'https://cdn.example.com/1.jpg') => judge(parseProduct(name, category), { title, page, url, rank: 0 });
const matchOf = (...args) => (check(...args) || { match: null }).match;

describe('sizes', () => {
  it('reads every way staff write a size', () => {
    for (const s of ['2ltrs', '2 Litres', '2L', '2000ml', '2lt']) expect(readSizes(s)).toEqual([{ kind: 'vol', amount: 2000 }]);
    for (const s of ['500gms', '500 g', '0.5kg', '1/2 kg', '½kg']) expect(readSizes(s)).toEqual([{ kind: 'mass', amount: 500 }]);
    expect(readSizes('7up')).toEqual([]);
  });

  it('takes the size from the title before the page address', () => {
    const want = readSizes('1L');
    expect(compareSize(want, ['Salit Oil 1L', 'salit oil 5l'])).toBe('match');
    expect(compareSize(want, ['Salit Oil', 'salit oil 5l'])).toBe('other');
    expect(compareSize(want, ['Salit Oil 1L, 2L, 5L'])).toBe('unknown');
    expect(compareSize(want, ['Salit Oil'])).toBe('unknown');
  });

  it('searches with the spelling shops use', () => {
    expect(shopSpelling('Chipsy  250gms')).toBe('chipsy 250g');
    expect(shopSpelling('Coke 1litres ')).toBe('coca cola 1l');
    expect(shopSpelling('Fresh fri 1500ml')).toBe('fresh fri 1.5l');
  });
});

describe('words', () => {
  it('matches whole words, small slips and split names only', () => {
    expect(wordScore('tea', ['steak'])).toBe(0);
    expect(wordScore('quecher', ['quencher'])).toBe(0.9);
    expect(wordScore('baharifry', ['bahari', 'fry'])).toBe(1);
  });
});

describe('judging a photo', () => {
  const carrefour = 'https://www.carrefour.ke/mafken/en/frying-oil/salit-cooking-oil-2l/p/67121';

  it('is sure only with the right brand and size from a Kenyan shop', () => {
    expect(matchOf('Salit 2ltrs', 'Cooking Oil', 'Buy Salit Vegetable Cooking Oil - 2 Litres', carrefour)).toBe('exact');
    expect(matchOf('Salit 5 litres', 'Cooking Oil', 'Buy Salit Vegetable Cooking Oil - 2 Litres', carrefour)).toBe('size');
    expect(matchOf('Coke 1litres', 'Drinks', 'Coca Cola Soft Drink 1L', 'https://shop.example.in/coke')).toBe('likely');
  });

  it('turns down another brand or another kind of product', () => {
    expect(matchOf('Omo Washing Powder 1kg', 'Cleaning', 'Ariel Washing Powder 1kg', 'https://shop.co.ke/ariel')).toBeNull();
    expect(matchOf('Steam 300ml', 'Drinks', 'Steam iron for clothes, 300ml tank', 'https://www.jumia.co.ke/steam-iron')).toBeNull();
  });

  it('never guesses a flavour or a sugar free version', () => {
    expect(matchOf('Quencher 1 Litres', 'Drinks', 'Quencher Orange Drink 1L', 'https://www.carrefour.ke/p/1')).toBe('likely');
    expect(matchOf('Quencher Orange 1 Litres', 'Drinks', 'Quencher Orange Drink 1L', 'https://www.carrefour.ke/p/1')).toBe('exact');
    expect(matchOf('Fanta Blackcurrent 500ml', 'Drinks', 'Fanta Orange Soda 500ml', 'https://www.carrefour.ke/p/1')).toBeNull();
    expect(matchOf('Coke 500ml', 'Drinks', 'Coca Cola Zero Soda 500ml', 'https://www.carrefour.ke/p/1')).toBe('likely');
  });

  it('puts the plain product above a special version of it', () => {
    const page = 'https://www.carrefour.ke/p/1';
    const plain = check('Weetabix 450g', '', 'Buy Weetabix Cereal 450g Online | Carrefour Kenya', page);
    const special = check('Weetabix 450g', '', 'Buy Weetabix Protein Crunch Cereal 450g Online | Carrefour Kenya', page);
    expect(plain.match).toBe('exact');
    expect(special.match).toBe('likely');
    expect(plain.score).toBeGreaterThan(special.score);
  });

  it('does not call a carton the same as one item', () => {
    expect(matchOf('Chipsy 500g', 'Cooking fat', 'Chipsy Cooking Fat 500g x 24 carton', 'https://shop.co.ke/chipsy')).toBe('likely');
  });
});

describe('ranking', () => {
  const shop = (n, title, page) => ({ url: `https://cdn.shop.co.ke/${n}.jpg`, title, page, rank: n });

  it('puts certain matches first and keeps one photo per shop page', () => {
    const ranked = rankFound(parseProduct('Kimbo 500gms', 'Cooking fat'), '', [
      shop(1, 'Kimbo Cooking Fat 1kg', 'https://shop.co.ke/kimbo-1kg'),
      shop(2, 'Kimbo Cooking Fat 500g', 'https://shop.co.ke/kimbo-500g'),
      shop(3, 'Kimbo Cooking Fat 500g', 'https://shop.co.ke/kimbo-500g'),
      { ...shop(4, 'Kimbo Cooking Fat 500g', ''), url: 'https://c8.alamy.com/kimbo.jpg' }
    ]);
    expect(ranked.map(r => r.match)).toEqual(['exact', 'size']);
  });

  it('ignores a barcode that belongs to another product', () => {
    const photo = { url: 'https://images.openfoodfacts.org/x/front_en.3.400.jpg', title: 'Coca-Cola 500ml', page: '', rank: 0, barcode: true };
    expect(rankFound(parseProduct('Coke 500ml', 'Drinks'), '5449000054227', [photo])[0].match).toBe('exact');
    expect(rankFound(parseProduct('Kimbo 500g', 'Cooking fat'), '5449000054227', [photo])).toEqual([]);
  });
});

describe('opening photos', () => {
  const png = Buffer.alloc(64);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);

  it('reads the picture size from its first bytes', () => {
    expect(imageSize(png)).toEqual({ w: 640, h: 480 });
    expect(imageSize(Buffer.from('<html>not a picture at all, sorry</html>'))).toBeNull();
  });

  it('never opens an address inside the server', async () => {
    for (const url of ['https://127.0.0.1/a.jpg', 'https://[::1]/a.jpg', 'https://localhost/a.jpg', 'http://example.com/a.jpg']) {
      expect(await isPublicUrl(url).catch(() => false)).toBe(false);
    }
  });

  it('asks shops for a larger copy', () => {
    expect(cleanUrl('https://cdn.mafrservices.com/a/1_main.jpg?im=Resize=480?im=Resize=(60,60)')).toBe('https://cdn.mafrservices.com/a/1_main.jpg?im=Resize=800');
  });

  it('gives an empty list when every source is down', async () => {
    const realFetch = global.fetch;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    try {
      expect(await findProductPhotos('Kimbo 500g', '', 'Cooking fat')).toEqual([]);
    } finally {
      global.fetch = realFetch;
      warn.mockRestore();
    }
  });
});
