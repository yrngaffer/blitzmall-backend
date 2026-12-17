// Expiry dates are shop calendar days (Nairobi), same rule as the server: goods
// are in date up to the end of the day on the packet.
import { t } from './i18n';

const dayKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

export const isExpired = (p, now = new Date()) => {
  if (!p || !p.expiryDate || isNaN(new Date(p.expiryDate))) return false;
  return dayKey(p.expiryDate) < dayKey(now);
};

// '18 Dec 2026'
export const dayText = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' });

// Same week as the "expiring soon" list in HQ.
const CLOSE_DAYS = 7;
const isClose = (p, now = new Date()) => dayKey(p.expiryDate) <= dayKey(now.getTime() + CLOSE_DAYS * 86400000);

export const clearanceNote = (d) => `${t('Clearance')} · ${t('Expiry date')} ${dayText(d)}`;

// The date line shoppers see. Goods with time left show their date. Close to it,
// or in the expiry sale, nothing is said. Goods past their date always
// show it, as a clearance item.
export const dateNote = (p) => {
  if (!p || !p.expiryDate || isNaN(new Date(p.expiryDate))) return '';
  if (isExpired(p)) return clearanceNote(p.expiryDate);
  if (p.expirySale || isClose(p)) return '';
  return `${t('Expiry date')} ${dayText(p.expiryDate)}`;
};
