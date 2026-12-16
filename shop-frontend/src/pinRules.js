// PINs a stranger tries first, refused when one is created or changed. The
// server has the same rules (lib/customerAuth.js) — keep the two in step.
export const WEAK_PIN_ERROR = 'That PIN is too easy to guess. Avoid repeats like 0000, runs like 1234, or the end of your phone number.';

export function isWeakPin(pin, phone = '') {
  const p = String(pin || '');
  const steps = [...p].slice(1).map((d, i) => Number(d) - Number(p[i]));
  if ([0, 1, -1].some(step => steps.every(s => s === step))) return true; // 0000, 1234, 4321
  if (/^(\d\d)\1+$/.test(p) || /^(\d{3})\1$/.test(p)) return true;       // 1212, 123123
  if (p === '2580' || p === '0852') return true;                         // straight down or up the keypad
  return String(phone || '').replace(/\D/g, '').endsWith(p);
}
