// Cost watch, staff performance and the Z-report
const { ObjectId } = require('mongodb');
const { authenticate, authorize, requirePermission, hasPermission, auditLog, branchFilter } = require('../lib/auth');
const { col } = require('../lib/db');
const { costWatchReport, saveCostWatchSettings } = require('../lib/costWatch');
const { staffPerformance } = require('../lib/staffPerformance');
const { buildZReport, zReportText } = require('../lib/zReport');

module.exports = function register(app) {
  app.get('/api/admin/cost-watch', authenticate, requirePermission('suppliers', 'inventory', 'records'), async (req, res) => {
    try {
      const days = Math.max(7, Math.min(365, parseInt(req.query.days, 10) || 90));
      const report = await costWatchReport({ days });
      res.json(report);
    } catch (e) { console.error('cost-watch failed:', e); res.status(500).json({ error: 'Failed to build the cost report' }); }
  });

  app.put('/api/admin/cost-watch/settings', authenticate, authorize('owner'), async (req, res) => {
    try {
      const v = await saveCostWatchSettings({ marginFloor: req.body.marginFloor });
      auditLog(req, 'cost_watch_settings', `Margin floor set to ${v.marginFloor}%`);
      res.json({ success: true, settings: v });
    } catch (e) { res.status(400).json({ error: e.message || 'Failed' }); }
  });

  // owner or staff with Records access
  app.get('/api/admin/staff-performance', authenticate, requirePermission('records'), async (req, res) => {
    try {
      const days = Math.max(1, Math.min(366, parseInt(req.query.days, 10) || 7));
      const since = new Date(Date.now() - days * 86400000);
      const filter = branchFilter(req);
      const [sales, voids, returns, shifts, users] = await Promise.all([
        col.sales.find({ ...filter, createdAt: { $gte: since } }).toArray(),
        col.voided_sales.find({ voidedAt: { $gte: since } }).toArray(),
        col.sale_returns.find({ ...filter, createdAt: { $gte: since } }).toArray(),
        col.shifts.find({ ...filter, startTime: { $gte: since } }).toArray(),
        col.users.find({}).toArray()
      ]);
      const branchVoids = filter.branchId ? voids.filter(v => v.sale && v.sale.branchId === filter.branchId) : voids;
      // leave out lay-by collections
      const tillSales = sales.filter(s => s.channel !== 'layaway');
      const people = users.map(u => ({ _id: u._id, name: u.name, username: u.username }));
      const report = staffPerformance({ sales: tillSales, voids: branchVoids, returns, shifts, users: people });
      res.json({ days, since, ...report });
    } catch (e) { console.error('staff-performance failed:', e); res.status(500).json({ error: 'Failed to build the staff report' }); }
  });
  // ?date=YYYY-MM-DD for the day (Records access), or ?shiftId= for one shift
  // (Records access, or the cashier whose shift it is)
  app.get('/api/admin/z-report', authenticate, async (req, res) => {
    try {
      const records = req.user.role === 'owner' || hasPermission(req.user, 'records');
      let shift = null;
      if (req.query.shiftId) {
        if (!ObjectId.isValid(req.query.shiftId)) return res.status(400).json({ error: 'Invalid shift' });
        shift = await col.shifts.findOne({ _id: new ObjectId(String(req.query.shiftId)) });
        if (!shift) return res.status(404).json({ error: 'Shift not found' });
        if (!records && String(shift.cashierId) !== String(req.user.userId)) return res.status(403).json({ error: 'Insufficient permissions' });
      } else {
        if (!records) return res.status(403).json({ error: 'Insufficient permissions' });
        if (req.query.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date))) return res.status(400).json({ error: 'Bad date' });
      }
      const { branchId } = branchFilter(req);
      const report = await buildZReport({ date: req.query.date, shift, branchId, withProfit: records });
      res.json({ ...report, text: zReportText(report, process.env.SHOP_NAME || 'Blitz Mall') });
    } catch (e) { console.error('z-report failed:', e); res.status(500).json({ error: 'Failed to build the Z-report' }); }
  });
};
