// Customer data rights (Kenya Data Protection Act): download my data, delete
// my account. The work lives in lib/privacy.js.
const { authenticateCustomer, authenticate, authorize, auditLog } = require('../lib/auth');
const { col } = require('../lib/db');
const { authLimiter } = require('../lib/limiters');
const { isValidPin, verifySecret, lockMsLeft, registerFailedAttempt, clearAttempts } = require('../lib/customerAuth');
const { exportCustomerData, deletionBlockers, deleteCustomerData, RETENTION_DAYS } = require('../lib/privacy');
const { cleanPhone } = require('../lib/util');
const { requireReauth } = require('../lib/mfa');

module.exports = function register(app) {
  // Everything the shop holds about the signed-in customer, as a JSON file.
  app.get('/api/customer/my-data', authLimiter, authenticateCustomer, async (req, res) => {
    try {
      const data = await exportCustomerData(req.customerPhone);
      res.set('Content-Disposition', `attachment; filename="blitzmall-my-data-${new Date().toISOString().slice(0, 10)}.json"`);
      res.set('Cache-Control', 'no-store');
      res.json(data);
    } catch (e) { console.error('my-data export failed:', e); res.status(500).json({ error: 'Could not prepare your data. Please try again.' }); }
  });

  // What still stands in the way of deleting the account (shown before asking for the PIN).
  app.get('/api/customer/delete-account', authenticateCustomer, async (req, res) => {
    try { res.json({ blockers: await deletionBlockers(req.customerPhone), retentionDays: RETENTION_DAYS }); }
    catch (e) { res.status(500).json({ error: 'Failed' }); }
  });

  // Delete my account. Needs the PIN again (a borrowed, unlocked phone must not
  // be able to wipe someone's account) and nothing left to settle.
  app.post('/api/customer/delete-account', authLimiter, authenticateCustomer, async (req, res) => {
    try {
      const phone = req.customerPhone;
      const pin = req.body && req.body.pin;
      if (!isValidPin(pin)) return res.status(400).json({ error: 'Enter your PIN to confirm.' });
      const cust = await col.customers.findOne({ phone });
      if (!cust || !cust.pinHash) return res.status(400).json({ error: 'Set a PIN first.' });
      const lockLeft = lockMsLeft(cust);
      if (lockLeft > 0) return res.status(429).json({ error: `Too many wrong tries. Try again in ${Math.ceil(lockLeft / 60000)} min.`, locked: true });
      if (!(await verifySecret(pin, cust.pinHash))) {
        const r = await registerFailedAttempt(phone);
        return res.status(401).json({ error: r.locked ? 'Too many wrong tries — PIN locked for 15 minutes.' : `Wrong PIN. ${r.attemptsLeft} ${r.attemptsLeft === 1 ? 'try' : 'tries'} left.` });
      }
      await clearAttempts(phone);
      const blockers = await deletionBlockers(phone);
      if (blockers.length) return res.status(409).json({ error: blockers.join(' '), blockers });
      const r = await deleteCustomerData(phone, { by: 'customer' });
      res.json({ success: true, message: 'Your account and personal details have been deleted.', removed: r.done });
    } catch (e) { console.error('delete-account failed:', e); res.status(500).json({ error: 'Could not delete your account. Please try again or ask the shop.' }); }
  });

  // HQ (owner): answer a customer's data request made in person or by phone.
  app.get('/api/admin/customers/:phone/export', authenticate, authorize('owner'), async (req, res) => {
    try {
      const phone = cleanPhone(req.params.phone);
      if (!phone) return res.status(400).json({ error: 'Valid phone required' });
      auditLog(req, 'customer_data_exported', `Exported the data held for ${phone}`);
      res.set('Content-Disposition', `attachment; filename="customer-${phone}-data.json"`);
      res.json(await exportCustomerData(phone));
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });

  app.post('/api/admin/customers/:phone/erase', authenticate, authorize('owner'), requireReauth, async (req, res) => {
    try {
      const phone = cleanPhone(req.params.phone);
      if (!phone) return res.status(400).json({ error: 'Valid phone required' });
      const blockers = await deletionBlockers(phone);
      if (blockers.length && !(req.body && req.body.force === true)) return res.status(409).json({ error: blockers.join(' '), blockers });
      const r = await deleteCustomerData(phone, { by: `owner:${req.user.username}` });
      auditLog(req, 'customer_data_erased', `Erased customer ${phone} → ${r.alias}${blockers.length ? ' (with open balances: ' + blockers.join(' ') + ')' : ''}`);
      res.json({ success: true, alias: r.alias, removed: r.done });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });
};
