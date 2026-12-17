// Product photos, each at its own address: /photos/<product id>/<tag>.jpg
//
// An uploaded photo is stored on its product as base64 text. The product lists
// used to carry that text, so every open of the shop downloaded every photo
// again (2.2 MB for 50 products). They now carry a link, and the phone fetches
// a photo when it comes on screen.
//
// The tag is made from the photo itself: a link always means the same picture,
// so phones keep it for good, and a changed photo gets a new link. Photos that
// are already web links are left as they are.
const crypto = require('crypto');
const { col } = require('./db');
const { idFilter } = require('./util');

const PATH = '/photos/';
const INLINE = /^data:(image\/[\w.+-]+)(?:;[\w=.+-]+)*;base64,/i;
const LINK = /\/photos\/([\w-]{1,40})\/([\w-]{12})\.\w{1,5}$/;
const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' };

const asList = (image) => (Array.isArray(image) ? image : [image]).filter(Boolean);
// Only the start is checked: a full-size photo is millions of characters long.
const inlineType = (src) => {
  const m = typeof src === 'string' ? INLINE.exec(src.slice(0, 120)) : null;
  return m ? m[1].toLowerCase() : null;
};
const photoTag = (src) => crypto.createHash('sha1').update(src).digest('base64url').slice(0, 12);

const linkFor = (id, src) => {
  const type = inlineType(src);
  if (!type) return src;
  const ext = EXTENSIONS[type] || (/^image\/[a-z0-9]{1,5}$/.test(type) ? type.slice(6) : 'img');
  return `${PATH}${id}/${photoTag(src)}.${ext}`;
};
const eachPhoto = (p, change) => {
  if (!p || !p.image) return p;
  return { ...p, image: Array.isArray(p.image) ? p.image.map(change) : change(p.image) };
};

// Uploaded photos → links without a server name, so the list can be cached.
const withPhotoLinks = (list) => list.map(p => eachPhoto(p, src => linkFor(p._id, src)));

// The phone and PC apps aren't served from this address, so they need the full one.
const originOf = (req) => {
  const host = req.get('host');
  if (!host) return '';
  return `${process.env.RENDER === 'true' ? 'https' : req.protocol}://${host}`;
};
const withFullLinks = (req, list) => {
  const origin = originOf(req);
  return list.map(p => eachPhoto(p, src => (typeof src === 'string' && src.startsWith(PATH) ? origin + src : src)));
};
const linkPhotos = (req, list) => withFullLinks(req, withPhotoLinks(list));

// The HQ form sends back the links it was given. Turn them into the stored
// photos again, so saving a new price never replaces a photo with a link to
// itself. `current` is the product being edited (none when adding one).
async function storedPhotos(image, current = null) {
  const links = asList(image).map(src => (typeof src === 'string' && src.length < 500 ? LINK.exec(src) : null));
  if (!links.some(Boolean)) return image;
  const out = [];
  for (const [i, src] of asList(image).entries()) {
    if (!links[i]) { out.push(src); continue; }
    const [, id, tag] = links[i];
    const own = current && String(current._id) === id;
    const product = own ? current : await col.products.findOne(idFilter(id), { projection: { image: 1 } });
    const photo = asList(product && product.image).find(p => inlineType(p) && photoTag(p) === tag);
    if (photo) out.push(photo);
    // Changed on another device since this form was opened: keep the newer one.
    else if (own) out.push(...asList(current.image));
  }
  const photos = [...new Set(out)];
  return Array.isArray(image) ? photos : (photos[0] || null);
}

// ===== SERVING =====
// Recently shown photos stay in memory, so shoppers looking at the same items
// don't each cost a database read. The oldest go first once it is full.
const MAX_HELD_BYTES = 48 * 1024 * 1024;
const held = new Map(); // "<id>/<tag>" → { type, body }
let heldBytes = 0;
const loading = new Map(); // the same photo asked for twice at once is read once

function hold(key, photo) {
  if (photo.body.length > MAX_HELD_BYTES / 4 || held.has(key)) return;
  held.set(key, photo);
  heldBytes += photo.body.length;
  for (const [oldest, { body }] of held) {
    if (heldBytes <= MAX_HELD_BYTES) break;
    held.delete(oldest);
    heldBytes -= body.length;
  }
}

// → { photo } or, when the product has a different photo now, { moved: its link }
async function readPhoto(id, tag) {
  const product = await col.products.findOne(idFilter(id), { projection: { image: 1 } });
  const photos = asList(product && product.image);
  const src = photos.find(p => inlineType(p) && photoTag(p) === tag);
  if (!src) return { moved: photos.length ? linkFor(id, photos[0]) : null };
  const photo = { type: inlineType(src), body: Buffer.from(src.slice(src.indexOf(',') + 1), 'base64') };
  hold(`${id}/${tag}`, photo);
  return { photo };
}

async function servePhoto(req, res) {
  const link = LINK.exec(PATH + req.params.id + '/' + req.params.file);
  if (!link) return res.status(404).end();
  const [, id, tag] = link;
  const key = `${id}/${tag}`;
  try {
    let photo = held.get(key);
    if (photo) { held.delete(key); held.set(key, photo); } // used just now: goes last
    else {
      if (!loading.has(key)) loading.set(key, readPhoto(id, tag).finally(() => loading.delete(key)));
      const found = await loading.get(key);
      if (!found.photo) {
        res.set('Cache-Control', 'no-store');
        return found.moved ? res.redirect(302, found.moved) : res.status(404).end();
      }
      photo = found.photo;
    }
    res.set({
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: `"${tag}"`,
      // An SVG can hold scripts; opened on its own it must not run as this site.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    });
    res.type(photo.type).send(photo.body);
  } catch (e) {
    console.error('photo failed:', e.message);
    res.set('Cache-Control', 'no-store').status(500).end();
  }
}

module.exports = { withPhotoLinks, withFullLinks, linkPhotos, storedPhotos, servePhoto };
