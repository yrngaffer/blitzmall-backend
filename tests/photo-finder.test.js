// Product photo finder: does a photo found online really show the typed item?
const { compareSize, completeName, judge, parseProduct, readSizes, shopSpelling, wordScore } = require('../lib/photoMatch');
const { cleanUrl, findProductPhotos, imageSize, isPublicUrl, rankFound } = require('../lib/photoFinder');
const { foodplusByBarcode, isRealBarcode, readCarrefour, readEmart, readFoodplus, readShopify, readWoo } = require('../lib/kenyanShops');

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

  it('keeps juices, energy drinks and unnamed flavours apart', () => {
    const page = 'https://foodplus.co.ke/item.html';
    expect(matchOf('Afya juice 300ml', 'Drinks', 'AFIA 300ML ENERGY DRINK CLASSIC', page)).toBe('likely');
    expect(matchOf('Quencher 2 litres', 'Drinks', 'Excel Quencher Cordial Mangocolada Drink 2L', page)).toBe('likely');
    expect(matchOf('Fanta Blackcurrent 500ml', 'Drinks', 'FANTA BLACKCURRANT PET 500ML', page)).toBe('exact');
  });

  it('tells the goods of one brand apart', () => {
    const page = 'https://foodplus.co.ke/item.html';
    expect(matchOf('Royco cubes', 'Spices', 'Royco Black Pepper Ground Spice 50g', page)).toBe('likely');
    expect(matchOf('Movit hair food 150g', 'Hair', 'MOVIT STYLING HAIR GEL 150G', page)).toBe('likely');
    expect(matchOf('Movit hair food 150g', 'Hair', 'MOVIT HAIR FOOD 150G', page)).toBe('exact');
    expect(matchOf('Nan 1 400g', 'Baby', 'Nan Optipro 3 Growing Up Milk 400g, 1-3 Years', page)).toBe('likely');
    expect(matchOf('Nan 1 400g', 'Baby', 'NESTLE 400G NAN 1 OPTIPRO INFANT FORMULA', page)).toBe('exact');
    expect(matchOf('Toilex tissue', 'Tissue', 'Elegance Toilet Tissue Wipes', page)).toBe(null);
    expect(matchOf('Daawat rice 1kg', 'Rice', 'DAAWAT 1KG BROWN RICE', page)).toBe('likely');
    expect(matchOf('Jogoo maize flour 2kg', 'Flour', 'JOGOO 2KG MAIZE MEAL', page)).toBe('exact');
  });

  it('reads diaper and pad sizes', () => {
    const page = 'https://greenspoon.co.ke/product/x/';
    expect(matchOf('Softcare diapers medium', 'Diapers', 'Softcare Premium Diapers - Medium | 63 Pieces', page)).toBe('exact');
    expect(matchOf('Softcare diapers medium', 'Diapers', 'Softcare Low Count Diapers - XL | 7 Pieces', page)).toBe('likely');
    expect(matchOf('Huggies dry comfort size 3', 'Diapers', 'Huggies Dry Comfort Diapers Size 4, 56 Count', page)).toBe('likely');
    expect(matchOf('Always ultra pads 8s', 'Pads', 'Always Ultra Thin Long Pads 8pcs', page)).toBe('exact');
  });

  it('lets the category decide what kind of product it is', () => {
    const page = 'https://www.carrefour.ke/mafken/en/p/1';
    const lotion = 'Nivea Nourishing Body Lotion 400ml';
    const shower = 'Nivea Creme Soft Shower Gel 400ml';
    expect(matchOf('Nivea 400ml', 'Lotion', lotion, page)).toBe('exact');
    expect(matchOf('Nivea 400ml', 'Lotion', shower, page)).not.toBe('exact');
    expect(matchOf('Nivea 400ml', 'Shower gel', shower, page)).toBe('exact');
    expect(matchOf('Nivea 400ml', 'Shower gel', lotion, page)).not.toBe('exact');
    expect(matchOf('Softcare', 'Pads', 'Softcare Maxi Sanitary Pads', page)).toBe('exact');
    expect(matchOf('Softcare', 'Pads', 'Softcare Premium Diapers Medium', page)).not.toBe('exact');
    expect(matchOf('Kiwi', 'Shoe polish', 'Bols Kiwi 750ml', page)).not.toBe('exact');
    expect(matchOf('Kimbo 1kg', 'Cooking fat', 'Kimbo Vegetable Cooking Oil 1kg', page)).not.toBe('exact');
    expect(matchOf('Prestige 400g', 'Peanut butter', 'Prestige Margarine 1kg', page)).toBe(null);
    expect(matchOf('Vaseline 250ml', 'Jelly', 'Vaseline Cream Cocoa Glow 250ml', page)).not.toBe('exact');
    expect(matchOf('Vaseline 250ml', 'Jelly', 'VASELINE 250ML BLUESEAL ORIGINAL PJELLY', page)).toBe('exact');
    expect(matchOf('Dove', 'Soap', 'Dove Glowing Ritual Body Wash', page)).not.toBe('exact');
  });

  it('understands wide, unknown and wrong categories', () => {
    const page = 'https://www.carrefour.ke/mafken/en/p/1';
    expect(matchOf('Nivea 400ml', 'Toiletries', 'Nivea Nourishing Body Lotion 400ml', page)).toBe('exact');
    expect(matchOf('Colgate 100ml', 'Cosmetics', 'Colgate Herbal Toothpaste 100ml', page)).not.toBe(null);
    expect(matchOf('Nivea 400ml', 'Toiletries', 'Nivea Toy Car 400ml', page)).not.toBe('exact');
    // a typed word counts, also when it is kept under another category
    expect(matchOf('Brookside milk 500ml', 'Drinks', 'BROOKSIDE 500ML FRESH MILK', page)).toBe('exact');
    expect(matchOf('Kimbo cooking fat 1kg', 'Other', 'Kimbo Vegetable Cooking Fat 1kg', page)).toBe('exact');
    expect(matchOf('Keringet 500ml', 'Water', 'KERINGET 500ML MINERAL WATER', page)).toBe('exact');
    expect(matchOf('Johnsons 200ml', 'Baby', "Johnson's Baby Oil 200ml", page)).toBe('exact');
    expect(matchOf('Johnsons 200ml', 'Baby', 'Johnsons Puppy and Kitten Shampoo 200ml', page)).not.toBe('exact');
  });

  it('shows another kind of product only when there is nothing else', () => {
    const at = (n, title) => ({ url: `https://cdn.example.com/${n}.jpg`, title, page: `https://www.carrefour.ke/mafken/en/p/${n}`, rank: n });
    const lotion = at(1, 'Nivea Body Lotion 400ml');
    const shampoo = at(2, 'Nivea Shampoo 400ml');
    expect(rankFound(parseProduct('Nivea 400ml', 'Lotion'), '', [shampoo, lotion]).map(r => r.title)).toEqual([lotion.title]);
    expect(rankFound(parseProduct('Nivea 400ml', 'Lotion'), '', [{ ...shampoo, shop: true }]).map(r => r.match)).toEqual(['likely']);
  });

  it('never picks a blurry public photo, or a steamer for a drink', () => {
    const blurry = { url: 'https://images.openfoodfacts.org/1.jpg', title: 'Coca-Cola 350ml', page: 'https://world.openfoodfacts.org', rank: 0, barcode: true, amateur: true };
    expect(rankFound(parseProduct('Coke 350ml', 'Drinks'), '5449000000996', [blurry]).map(r => r.match)).toEqual(['likely']);
    const abroad = { url: 'https://example.com.pk/1.jpg', title: 'Coca Cola 350ml 42117131', page: 'https://example.com.pk/coke', rank: 0 };
    expect(rankFound(parseProduct('Coke 350ml', 'Drinks'), '42117131', [abroad]).map(r => r.match)).toEqual(['likely']);
    const drink = { url: 'https://foodplus.co.ke/1.jpg', title: 'STEAM 400ML ENERGY DRINK', page: 'https://foodplus.co.ke/steam.html', rank: 0, shop: true };
    const steamer = { url: 'https://whizz.co.ke/2.jpg', title: 'Steam Steamer for Clothes, 300ml Water Tank', page: 'https://whizz.co.ke/steamer', rank: 0 };
    expect(rankFound(parseProduct('Steam 300ml', 'Drinks'), '', [steamer, drink]).map(r => r.title)).toEqual([drink.title]);
  });

  it('never picks the banner on the front page of a website', () => {
    expect(matchOf('Ketepa', 'Tea', 'Ketepa Kenya Tea Pride 100 Tea Bags', 'https://www.amazon.de/ketepa/dp/1')).not.toBe('exact');
    expect(matchOf('Ketepa', 'Tea', 'Ketepa - Kenya Tea Packers', 'https://ketepa.com/')).not.toBe('exact');
  });

  it('keeps packs of several away from a single one', () => {
    const page = 'https://foodplus.co.ke/item.html';
    expect(matchOf('Dettol soap 90g', 'Soap', 'DETTOL 90G 3S ORIGINAL SOAP', page)).toBe('likely');
    expect(matchOf('Sunlight powder 1kg', 'Detergent', 'SUNLIGHT 1KG+400G POWDER', page)).toBe('likely');
    expect(matchOf('TCB relaxer', 'Hair', 'TCB Relaxer 425g + TCB Hair Food 250ml', page)).toBe('likely');
    expect(matchOf('Colgate toothbrush', 'Toothbrush', 'COLGATE ZIGZAG 6 PACK TOOTHBRUSH', page)).toBe('likely');
    expect(matchOf('Toilex tissue', 'Tissue', 'Toilex White Toilet Rolls 10 Pack', page)).toBe('exact');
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

  it('puts shop photos above news stories about the brand', () => {
    const ranked = rankFound(parseProduct('Steam 300ml', 'Drinks'), '', [
      shop(1, 'STEAM Energy Drink Campaign Rewards Kenyan Shoppers', 'https://news.co.ke/steam-campaign'),
      shop(2, 'STEAM 400ML ENERGY DRINK', 'https://foodplus.co.ke/steam-400ml.html'),
      shop(3, 'STEAM 300ML ENERGY DRINK', 'https://foodplus.co.ke/steam-300ml.html')
    ]);
    expect(ranked.map(r => r.url.slice(-5))).toEqual(['3.jpg', '2.jpg', '1.jpg']);
  });

  it('never picks a photo whose barcode belongs to another product', () => {
    const photo = { url: 'https://images.openfoodfacts.org/x/front_en.3.400.jpg', title: 'Coca-Cola 500ml', page: '', rank: 0, barcode: true };
    expect(rankFound(parseProduct('Coke 500ml', 'Drinks'), '5449000054227', [photo])[0].match).toBe('exact');
    expect(rankFound(parseProduct('Kimbo 500g', 'Cooking fat'), '5449000054227', [photo]).map(r => r.match)).toEqual(['likely']);
    const kimbo = shop(1, 'Kimbo Cooking Fat 500g', 'https://www.carrefour.ke/p/1');
    expect(rankFound(parseProduct('Kimbo 500g', 'Cooking fat'), '5449000054227', [photo, kimbo]).map(r => r.title)).toEqual(['Kimbo Cooking Fat 500g']);
  });
});

describe('Kenyan shops', () => {
  const tile = (page, src, alt) => `<a href="https://foodplus.co.ke/${page}" class="product photo product-item-photo" tabindex="-1"><span><img class="product-image-photo" src="https://foodplus.co.ke/media/catalog/product/cache/83b7827b/${src}" width="200" alt="${alt}"/></span></a>`;

  it('reads Foodplus results and spots the photo named after the barcode', () => {
    const html = tile('kimbo-2kg-fat.html', '6/1/6161107774073.png', 'KIMBO&#x20;2KG&#x20;FAT&#x0D;&#x0A;') + tile('kimbo-4kg-fat.html', 'c/i/catalogue_4.jpg', 'Front');
    const found = readFoodplus(html, '6161107774073');
    expect(found[0]).toMatchObject({ url: 'https://foodplus.co.ke/media/catalog/product/6/1/6161107774073.png', title: 'KIMBO 2KG FAT', barcode: true });
    expect(found[1]).toMatchObject({ title: 'kimbo 4kg fat', barcode: false });
  });

  it('reads Carrefour results', () => {
    const item = '{"imageUrl":"https://cdn.mafrservices.com/a/34083_main.jpg?im=Resize=(300,300)","productName":"Bidco Kimbo Fat 500g","productUrl":"/mafken/en/fat/kimbo-500g/p/34083"}';
    const found = readCarrefour(`<script>push("${item.replace(/"/g, '\\"')}")</script>`);
    expect(found).toEqual([{ url: 'https://cdn.mafrservices.com/a/34083_main.jpg?im=Resize=(300,300)', title: 'Bidco Kimbo Fat 500g', page: 'https://www.carrefour.ke/mafken/en/fat/kimbo-500g/p/34083', rank: 0 }]);
  });

  it('reads E-Mart, WooCommerce and Shopify results', () => {
    const emart = '<div class="product-item-container"><img data-src="https://e-mart.co.ke/image/cache/catalog/baby/huggies-200x200.png" src="x"/><h4><a href="http://e-mart.co.ke/huggies-size3?search=huggies">Huggies Dry Comfort, Size 3</a></h4></div>';
    expect(readEmart(emart)).toEqual([{ url: 'https://e-mart.co.ke/image/catalog/baby/huggies.png', title: 'Huggies Dry Comfort, Size 3', page: 'https://e-mart.co.ke/huggies-size3', rank: 0 }]);
    const woo = [{ name: 'No photo', images: [] }, { name: 'Royco Mix &#8211; 500g', permalink: 'https://greenspoon.co.ke/product/royco/', images: [{ src: 'https://greenspoon.co.ke/r.jpg' }] }];
    expect(readWoo(JSON.stringify(woo))).toEqual([{ url: 'https://greenspoon.co.ke/r.jpg', title: 'Royco Mix \u2013 500g', page: 'https://greenspoon.co.ke/product/royco/', rank: 0 }]);
    const shopify = { resources: { results: { products: [{ title: 'Nivea Soft 75ml', url: '/products/nivea-soft?_pos=1', image: 'https://cdn.shopify.com/n.jpg' }] } } };
    expect(readShopify(JSON.stringify(shopify), 'https://portalpharmacy.ke')).toEqual([{ url: 'https://cdn.shopify.com/n.jpg', title: 'Nivea Soft 75ml', page: 'https://portalpharmacy.ke/products/nivea-soft', rank: 0 }]);
  });

  it('takes the flavour and size from the barcode when the name leaves them out', () => {
    expect(completeName('Quencher 2 litres', 'Excel Quencher Pineapple Drink 2L')).toBe('Quencher 2 litres pineapple');
    expect(completeName('Afya juice', 'Afia Mango Fruit Drink 500Ml')).toBe('Afya juice mango 500ml');
    expect(completeName('Fanta orange 500ml', 'Fanta Blackcurrant 500ml')).toBe('Fanta orange 500ml');
    expect(completeName('Kimbo 500g', 'Minute Maid Apple 400ml')).toBe('Kimbo 500g');
    expect(completeName('', 'Kimbo Cooking Fat 500g')).toBe('Kimbo Cooking Fat 500g');
  });

  it('never picks the barcode photo when the typed flavour is another one', () => {
    const found = [{ url: 'https://cdn.mafrservices.com/a/1_main.jpg', title: 'Fanta Blackcurrant 500ml', page: 'https://www.carrefour.ke/p/1', rank: 0, barcode: true }];
    expect(rankFound(parseProduct('Fanta orange 500ml', 'Drinks'), '40822938', found)[0].match).toBe('likely');
  });

  it('puts the photo with the right barcode first', () => {
    const photo = { url: 'https://foodplus.co.ke/media/catalog/product/5/4/5449000188342.jpg', title: '', page: 'https://foodplus.co.ke/', rank: 0, barcode: true };
    const other = { url: 'https://cdn.mafrservices.com/a/2_main.jpg', title: 'Minute Maid Mango 400ml', page: 'https://www.carrefour.ke/p/2', rank: 0 };
    const ranked = rankFound(parseProduct('Minute maid 400ml', 'Drinks'), '5449000188342', [other, photo]);
    expect(ranked.map(r => r.match)).toEqual(['exact', 'likely']);
    expect(ranked[0].url).toBe(photo.url);
  });

  it('only offers a barcode photo to check when the shop says it is something else', () => {
    const url = 'https://foodplus.co.ke/media/catalog/product/5/4/5449000188342.jpg';
    const found = [
      { url, title: '', page: 'https://foodplus.co.ke/', rank: 0, barcode: true },
      { url, title: 'MINUTE MAID 400ML APPLE JUICE', page: 'https://foodplus.co.ke/a.html', rank: 0, barcode: true }
    ];
    expect(rankFound(parseProduct('Kimbo 500g', 'Cooking fat'), '5449000188342', found).map(r => r.match)).toEqual(['likely']);
  });

  it('never asks for a mistyped barcode, and ignores the no photo picture', async () => {
    expect(isRealBarcode('6161107774059')).toBe(true);
    expect(isRealBarcode('6161107774058')).toBe(false);
    const realFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({ ok: true, headers: new Map([['content-type', 'image/png']]) });
    try {
      expect(await foodplusByBarcode('6161107774058')).toEqual([]);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(await foodplusByBarcode('6161107774059')).toEqual([]);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = realFetch;
    }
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

  it('says so when every source is down, instead of nothing found', async () => {
    const realFetch = global.fetch;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    try {
      await expect(findProductPhotos('Kimbo 500g', '', 'Cooking fat')).rejects.toThrow('no search site answered');
    } finally {
      global.fetch = realFetch;
      warn.mockRestore();
    }
  });
});
