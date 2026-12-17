import { dateNote, dayText } from './expiry';

const inDays = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

it('shows the date while there is time left and says nothing close to it', () => {
  expect(dateNote({ expiryDate: inDays(60) })).toBe('Expiry date ' + dayText(inDays(60)));
  expect(dateNote({ expiryDate: inDays(8) })).toBe('Expiry date ' + dayText(inDays(8)));
  expect(dateNote({ expiryDate: inDays(7) })).toBe('');
  expect(dateNote({ expiryDate: inDays(0) })).toBe('');
  expect(dateNote({ expiryDate: inDays(12), expirySale: true })).toBe('');
  expect(dateNote({})).toBe('');
});

it('always shows the date once goods are past it', () => {
  expect(dateNote({ expiryDate: inDays(-1) })).toBe('Clearance · Expiry date ' + dayText(inDays(-1)));
  expect(dateNote({ expiryDate: inDays(-30), expirySale: true })).toBe('Clearance · Expiry date ' + dayText(inDays(-30)));
});
