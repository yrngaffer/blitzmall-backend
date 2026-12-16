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

// The date line shoppers see: always once goods are past their date, and on
// goods in the expiry sale before that. '' for everything else.
export const dateNote = (p) => {
  if (isExpired(p)) return `${t('Expired')} ${dayText(p.expiryDate)}`;
  if (p && p.expirySale && p.expiryDate) return `${t('Best before')} ${dayText(p.expiryDate)}`;
  return '';
};
