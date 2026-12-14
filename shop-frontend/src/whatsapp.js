// WhatsApp "click to chat" links shared by HQ, the till and the shop app.
//
// Why api.whatsapp.com/send and not wa.me: wa.me answers with a redirect to
// api.whatsapp.com that re-encodes the ?text= value, and on the way any emoji
// outside the basic plane (🧾 🆔 💚 🛒 …, the 4-byte ones) is mangled — the
// message arrives with blanks or "�" where those emoji were, while older
// 3-byte symbols (✨ ➖ ✅) survive. Linking straight to api.whatsapp.com/send
// skips the redirect, so every emoji arrives exactly as written.
//
// Long links: the PC till opens links through Windows, which cuts a URL off
// at about 2,000 characters — the end of a long receipt (the total, the thank
// you and its emoji) silently disappeared. Callers that build long messages
// pass them through fitWhatsAppText() first.

export const WA_MAX_URL = 1900;

// 07…, 01…, 7…, 1…, +254…, 254… → 2547… (Kenyan default). Other countries'
// numbers in international form pass through unchanged.
export function waPhone(phone) {
  let p = String(phone || '').replace(/[^0-9]/g, '');
  if (!p) return '';
  if (p.startsWith('0')) p = '254' + p.slice(1);
  else if (/^[17]\d{8}$/.test(p)) p = '254' + p;
  return p;
}

// Link that opens a chat with `phone`, the message typed in and ready to send.
// No phone → WhatsApp asks who to send it to (sharing).
export function waLink(phone, text) {
  const p = waPhone(phone);
  const q = [];
  if (p) q.push('phone=' + p);
  if (text) q.push('text=' + encodeURIComponent(String(text).normalize('NFC')));
  return 'https://api.whatsapp.com/send' + (q.length ? '?' + q.join('&') : '');
}

export const waShareLink = (text) => waLink('', text);

// Builds the longest message that still fits in a link. `build(n)` returns the
// message showing the first n of `count` lines (and saying how many more there
// are); we use all of them when they fit, otherwise as many as will.
export function fitWhatsAppText(build, count, phone = '') {
  const fits = (txt) => waLink(phone, txt).length <= WA_MAX_URL;
  if (fits(build(count))) return build(count);
  let lo = 0, hi = count;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(build(mid))) lo = mid; else hi = mid - 1;
  }
  return build(lo);
}
