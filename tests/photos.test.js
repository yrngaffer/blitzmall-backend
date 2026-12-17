// Product photos have their own address; the product lists only link to them.
const request = require('supertest');

process.env.JWT_SECRET = 'test_secret_key';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/blitzmall_test';

const { app, connectDb, client } = require('../server');
const { col } = require('../lib/db');
const { idFilter } = require('../lib/util');
const { getOwnerToken, bearer } = require('./helpers');

let token;
let seq = 0;
const bytes = (text) => Buffer.from(`${text} ${Date.now()} ${seq += 1}`);
const upload = (body, type = 'image/jpeg') => `data:${type};base64,${body.toString('base64')}`;
const pathOf = (link) => new URL(link).pathname;
const add = async (image, more = {}) => {
  const r = await request(app).post('/api/admin/products').set(bearer(token))
    .send({ name: `PHOTO-${Date.now()}-${seq += 1}`, price: 100, buyingPrice: 60, stock: 20, image, ...more });
  expect(r.body.success).toBe(true);
  return String(r.body.productId);
};
const edit = (id, body) => request(app).put('/api/admin/products/' + id).set(bearer(token)).send(body);
const saved = async (id) => (await col.products.findOne(idFilter(id))).image;
const shown = async (id) => (await request(app).get('/api/products')).body.find(p => String(p._id) === id);

beforeAll(async () => {
  await connectDb();
  token = await getOwnerToken(request, app);
});
afterAll(async () => { if (client) await client.close(); });

describe('product photos', () => {
  it('sends shoppers and HQ a link, and the link gives back the exact photo', async () => {
    const photo = bytes('milk');
    const id = await add([upload(photo)]);
    const shop = await request(app).get('/api/products');
    expect(shop.text).not.toContain('base64');
    const hq = await request(app).get('/api/admin/products').set(bearer(token));
    expect(hq.text).not.toContain('base64');

    const [link] = shop.body.find(p => String(p._id) === id).image;
    expect(link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/photos/${id}/[\\w-]{12}\\.jpg$`));
    expect(pathOf(hq.body.find(p => String(p._id) === id).image[0])).toBe(pathOf(link));

    const r = await request(app).get(pathOf(link));
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('image/jpeg');
    expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(r.headers['cross-origin-resource-policy']).toBe('cross-origin'); // phone and PC apps
    expect(Buffer.compare(r.body, photo)).toBe(0);

    const again = await request(app).get(pathOf(link)).set('If-None-Match', r.headers.etag);
    expect(again.statusCode).toBe(304);
  });

  it('gives https links on the live server', async () => {
    const id = await add([upload(bytes('tea'))]);
    process.env.RENDER = 'true';
    try {
      const r = await request(app).get('/api/products').set('Host', 'shop.example.com');
      expect(r.body.find(p => String(p._id) === id).image[0]).toMatch(/^https:\/\/shop\.example\.com\/photos\//);
    } finally { delete process.env.RENDER; }
  });

  it('keeps the photo when HQ saves a price with the link it was given', async () => {
    const photos = [upload(bytes('front')), 'https://example.com/back.jpg'];
    const id = await add(photos);
    const { image } = await shown(id);
    expect(image[1]).toBe('https://example.com/back.jpg');
    expect((await edit(id, { price: 120, image })).body.success).toBe(true);
    expect(await saved(id)).toEqual(photos);
    expect((await shown(id)).price).toBe(120);
  });

  it('can drop, add and replace photos', async () => {
    const first = upload(bytes('one'));
    const second = upload(bytes('two'), 'image/png');
    const id = await add([first, 'https://example.com/extra.jpg']);
    const [link] = (await shown(id)).image;
    await edit(id, { image: [link] });
    expect(await saved(id)).toEqual([first]);
    await edit(id, { image: [link, second] });
    expect(await saved(id)).toEqual([first, second]);
    await edit(id, { image: [second] });
    expect(await saved(id)).toEqual([second]);
    await edit(id, { image: null });
    expect(await saved(id)).toBeNull();
  });

  it('sends an old link on to the new photo, and an old form cannot undo the change', async () => {
    const id = await add([upload(bytes('old'))]);
    const [oldLink] = (await shown(id)).image;
    const newer = upload(bytes('new'), 'image/webp');
    await edit(id, { image: [newer] });
    const [newLink] = (await shown(id)).image;
    expect(newLink).not.toBe(oldLink);
    expect(newLink).toMatch(/\.webp$/);

    // asked for the first time after the change, so it isn't in memory
    const r = await request(app).get(pathOf(oldLink));
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe(pathOf(newLink));
    expect(r.headers['cache-control']).toBe('no-store');

    await edit(id, { price: 90, image: [oldLink] });
    expect(await saved(id)).toEqual([newer]);
  });

  it('works for a photo saved on its own, not in a list', async () => {
    const photo = upload(bytes('single'));
    const id = await add(photo);
    const { image } = await shown(id);
    expect(typeof image).toBe('string');
    await edit(id, { stock: 5, image });
    expect(await saved(id)).toBe(photo);
  });

  it('answers 404 for photos that do not exist', async () => {
    const id = await add([]);
    for (const path of [`/photos/${id}/AAAAAAAAAAAA.jpg`, '/photos/000000000000000000000000/AAAAAAAAAAAA.jpg', `/photos/${id}/x.jpg`, '/photos/%24ne/AAAAAAAAAAAA.jpg']) {
      expect((await request(app).get(path)).statusCode).toBe(404);
    }
  });

  it('never lets an uploaded SVG run as a page of this site', async () => {
    const id = await add([upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml')]);
    const [link] = (await shown(id)).image;
    const r = await request(app).get(pathOf(link));
    expect(r.headers['content-type']).toMatch(/svg/);
    expect(r.headers['content-security-policy']).toMatch(/default-src 'none'.*sandbox/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('links the photos in combo deals and in the assistant\'s add to cart', async () => {
    const photo = bytes('combo');
    const name = `Photocombo${Date.now()}`;
    const a = await add([upload(photo)], { name });
    const b = await add([]);
    const made = await request(app).post('/api/admin/bundles').set(bearer(token))
      .send({ name: 'Photo combo', items: [{ productId: a, qty: 1 }, { productId: b, qty: 1 }], priceType: 'fixed', value: 150 });
    expect(made.body.success).toBe(true);
    const deals = await request(app).get('/api/bundles');
    const item = deals.body.flatMap(d => d.items).find(i => i.productId === a);
    expect((await request(app).get(pathOf(item.image))).body.equals(photo)).toBe(true);
    await request(app).delete('/api/admin/bundles/' + made.body.bundleId).set(bearer(token));

    const chat = await request(app).post('/api/ai/chat').send({ message: `add 1 ${name} to cart` });
    expect(chat.body.action && chat.body.action.type).toBe('add_to_cart');
    expect(pathOf(chat.body.action.product.image[0])).toBe(pathOf(item.image));
  });
});
