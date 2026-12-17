// Small shared helpers.
const crypto = require('crypto');
const { ObjectId } = require('mongodb');

const idFilter = (id) => ({ _id: ObjectId.isValid(id) ? new ObjectId(id) : id });
// A route whose :phone param must belong to the signed-in customer.
const samePhone = (raw, phone) => String(raw || '').replace(/[^0-9]/g, '') === String(phone);
const cleanPhone = (p) => String(p || '').replace(/[^0-9]/g, '');
const isValidPhone = (p) => /^\d{9,13}$/.test(p);
// Every way one Kenyan number gets typed: 0711…, 254711… (or +254…), 711…,
// 2540711… and 0254711…. A number that isn't Kenyan only has the one form.
const phoneForms = (p) => {
  const digits = cleanPhone(p);
  const m = /^(?:0?254)?0?([17]\d{8})$/.exec(digits);
  return m ? ['0' + m[1], '254' + m[1], m[1], '2540' + m[1], '0254' + m[1]] : [digits];
};

// Removes keys that could act as database operators ("$where", "a.b") or reach
// into an object's prototype, at any depth. A loop, not recursion: a request
// nested thousands deep must not be able to overflow the stack and skip the rest.
function stripUnsafeKeys(obj) {
  const todo = [obj];
  while (todo.length) {
    const o = todo.pop();
    if (!o || typeof o !== 'object') continue;
    for (const key of Object.keys(o)) {
      if (key.startsWith('$') || key.includes('.') || key === '__proto__') delete o[key];
      else todo.push(o[key]);
    }
  }
  return obj;
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// JSON reply with an ETag. The apps poll some big lists (the HQ order list
// every 15 s, the product list after every sale); a client that sends back
// the ETag it last saw (If-None-Match) gets an empty 304 when nothing changed
// instead of the whole payload again. (/api is Cache-Control: no-store, so the
// apps send the header themselves.)
function sendJsonCached(req, res, data) {
  const body = JSON.stringify(data);
  const etag = '"' + crypto.createHash('sha1').update(body).digest('base64url') + '"';
  res.set('ETag', etag);
  if (req.get('If-None-Match') === etag) return res.status(304).end();
  res.type('application/json').send(body);
}

module.exports = { idFilter, samePhone, cleanPhone, isValidPhone, phoneForms, stripUnsafeKeys, safeEqual, sendJsonCached };
