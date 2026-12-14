// Printing helpers for HQ: shelf labels and the Z-report.
// printHtml prints a whole page through a hidden iframe so the HQ screen
// itself isn't touched (window.print would print the dashboard).

export function printHtml(html) {
  return new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    Object.assign(frame.style, { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: '0' });
    document.body.appendChild(frame);
    const doc = frame.contentWindow.document;
    doc.open(); doc.write(html); doc.close();
    const done = () => { setTimeout(() => { frame.remove(); resolve(); }, 500); };
    setTimeout(() => {
      try {
        frame.contentWindow.focus();
        frame.contentWindow.onafterprint = done;
        frame.contentWindow.print();
      } catch (e) { console.error('print failed', e); }
      // some browsers never fire afterprint
      setTimeout(done, 60000);
    }, 300);
  });
}

export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---- Code 128 barcodes (B for text, C for long digit runs) ----
// bar/space widths for each symbol value 0..106 (106 = stop)
const PATTERNS = (
  '212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 ' +
  '221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 ' +
  '221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 ' +
  '212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 ' +
  '231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 ' +
  '231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 ' +
  '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 ' +
  '112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 ' +
  '111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 ' +
  '214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 ' +
  '114131 311141 411131 211412 211214 211232 2331112'
).split(' ');
const START_B = 104, START_C = 105, STOP = 106;

export function code128Values(text) {
  const s = String(text);
  if (!s || /[^\x20-\x7e]/.test(s)) return null;
  // all digits and an even length: code C packs two digits per symbol
  if (/^\d+$/.test(s) && s.length >= 4 && s.length % 2 === 0) {
    const vals = [START_C];
    for (let i = 0; i < s.length; i += 2) vals.push(parseInt(s.slice(i, i + 2), 10));
    return vals;
  }
  return [START_B, ...[...s].map(c => c.charCodeAt(0) - 32)];
}

// SVG markup for a barcode, or '' when the text can't be encoded
export function code128Svg(text, { height = 40, module = 1.4 } = {}) {
  const vals = code128Values(text);
  if (!vals) return '';
  let check = vals[0];
  for (let i = 1; i < vals.length; i++) check += vals[i] * i;
  const all = [...vals, check % 103, STOP];
  let x = 10 * module; // quiet zone
  const bars = [];
  for (const v of all) {
    const widths = PATTERNS[v];
    for (let i = 0; i < widths.length; i++) {
      const w = Number(widths[i]) * module;
      if (i % 2 === 0) bars.push(`<rect x="${x.toFixed(2)}" y="0" width="${w.toFixed(2)}" height="${height}"/>`);
      x += w;
    }
  }
  const width = x + 10 * module;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width.toFixed(2)} ${height}" preserveAspectRatio="none" class="bc">${bars.join('')}</svg>`;
}
