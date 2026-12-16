// Visits to the RedMan website: the site posts them, the owner reads them in HQ.
const express = require('express');
const { ObjectId } = require('mongodb');
const { col } = require('../lib/db');
const { authenticate, authorize, auditLog } = require('../lib/auth');
const { siteVisitLimiter } = require('../lib/limiters');
const { SITE, recordVisit, visitReport } = require('../lib/siteVisits');
const { visitorIp } = require('../lib/visitorIp');

module.exports = function register(app) {
  // Sent as plain text so the browser can post it while the page is closing.
  app.post('/api/site/visit', siteVisitLimiter, express.text({ limit: '4kb' }), async (req, res) => {
    if (!SITE.test(req.get('origin') || '')) return res.status(403).end();
    let body;
    try { body = JSON.parse(req.body); } catch (e) { return res.status(400).end(); }
    try {
      await recordVisit({ ip: visitorIp(req), ua: String(req.get('user-agent') || '').slice(0, 400), body });
      res.status(204).end();
    } catch (e) { console.error('Visit not saved:', e.message); res.status(500).end(); }
  });

  app.get('/api/admin/site-visits', authenticate, authorize('owner'), async (req, res) => {
    const days = Math.max(1, Math.min(90, parseInt(req.query.days, 10) || 7));
    try {
      res.json(await visitReport({ days, viewerIp: visitorIp(req) }));
    } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to load visitors' }); }
  });

  // Everything kept about one visitor, for when somebody asks to be removed
  app.delete('/api/admin/site-visits/:id', authenticate, authorize('owner'), async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid visit' });
    try {
      const v = await col.site_visits.findOne({ _id: new ObjectId(String(req.params.id)) });
      if (!v) return res.status(404).json({ error: 'Visit not found' });
      const r = await col.site_visits.deleteMany({ key: v.key });
      auditLog(req, 'site_visitor_deleted', `${r.deletedCount} visits`);
      res.json({ success: true, deleted: r.deletedCount });
    } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to delete' }); }
  });
};
