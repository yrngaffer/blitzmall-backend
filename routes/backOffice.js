// Cost watch + staff performance
const { authenticate, authorize, requirePermission, auditLog, branchFilter } = require('../lib/auth');
const { col } = require('../lib/db');
const { costWatchReport, saveCostWatchSettings } = require('../lib/costWatch');
const { staffPerformance } = require('../lib/staffPerformance');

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
};
