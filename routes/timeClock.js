// Clock in / out for every staff member, and timesheets for the owner.
const { ObjectId } = require('mongodb');
const { col } = require('../lib/db');
const { authenticate, hasPermission, auditLog } = require('../lib/auth');
const { MAX_ENTRY_HOURS, minutesBetween, summarise } = require('../lib/timeClock');

const oid = (id) => (ObjectId.isValid(id) ? new ObjectId(String(id)) : null);
const unwrap = (r) => (r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r);
const who = (req) => req.user.name || req.user.username;
const canSeeAll = (req) => req.user.role === 'owner' || hasPermission(req.user, 'records');

module.exports = function register(app) {
  app.get('/api/admin/clock/me', authenticate, async (req, res) => {
    try {
      const userId = String(req.user.userId);
      const open = await col.time_clock.findOne({ userId, open: true });
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const done = await col.time_clock.find({ userId, open: false, in: { $gte: today } }).toArray();
      const minutesToday = done.reduce((t, e) => t + (e.minutes || 0), 0) + (open ? minutesBetween(open.in, new Date()) : 0);
      res.json({ open: open || null, minutesToday });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
  });

  app.post('/api/admin/clock/in', authenticate, async (req, res) => {
    try {
      const userId = String(req.user.userId);
      const now = new Date();
      // upsert on the open entry, so a double tap doesn't make two
      const entry = unwrap(await col.time_clock.findOneAndUpdate(
        { userId, open: true },
        { $setOnInsert: { userId, username: req.user.username, name: who(req), role: req.user.role, branchId: req.user.branchId || null, in: now, out: null, open: true, createdAt: now } },
        { upsert: true, returnDocument: 'after' }
      ));
      res.json({ success: true, entry, already: entry && new Date(entry.in).getTime() !== now.getTime() });
    } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to clock in' }); }
  });

  app.post('/api/admin/clock/out', authenticate, async (req, res) => {
    try {
      const userId = String(req.user.userId);
      const open = await col.time_clock.findOne({ userId, open: true });
      if (!open) return res.status(400).json({ error: 'You are not clocked in' });
      const now = new Date();
      const minutes = minutesBetween(open.in, now);
      const r = await col.time_clock.updateOne({ _id: open._id, open: true }, { $set: { open: false, out: now, minutes } });
      if (!r.matchedCount) return res.status(400).json({ error: 'You are not clocked in' });
      res.json({ success: true, minutes });
    } catch (e) { res.status(500).json({ error: 'Failed to clock out' }); }
  });

  // ?days=7 or ?from=YYYY-MM-DD&to=YYYY-MM-DD. Staff without Records see only themselves.
  app.get('/api/admin/timesheets', authenticate, async (req, res) => {
    try {
      let from, to;
      if (req.query.from) {
        from = new Date(`${req.query.from}T00:00:00`);
        to = req.query.to ? new Date(`${req.query.to}T00:00:00`) : new Date(from);
        to.setDate(to.getDate() + 1);
      } else {
        const days = Math.max(1, Math.min(93, parseInt(req.query.days, 10) || 7));
        to = new Date(); to.setHours(24, 0, 0, 0);
        from = new Date(to); from.setDate(from.getDate() - days);
      }
      if (isNaN(from) || isNaN(to)) return res.status(400).json({ error: 'Bad dates' });
      const filter = { in: { $lt: to }, $or: [{ out: { $gte: from } }, { open: true }] };
      if (!canSeeAll(req)) filter.userId = String(req.user.userId);
      else if (req.user.role !== 'owner' && req.user.branchId) filter.branchId = req.user.branchId;
      const entries = await col.time_clock.find(filter).sort({ in: -1 }).limit(2000).toArray();
      res.json({ from, to, people: summarise(entries, from, to), entries });
    } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to load timesheets' }); }
  });

  // fix a forgotten clock-out or a wrong time (owner, or a manager for others)
  app.put('/api/admin/timesheets/:id', authenticate, async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid entry' });
    if (!['owner', 'manager'].includes(req.user.role)) return res.status(403).json({ error: 'Only the owner or a manager can change times' });
    try {
      const e = await col.time_clock.findOne({ _id: id });
      if (!e) return res.status(404).json({ error: 'Entry not found' });
      if (req.user.role !== 'owner' && String(e.userId) === String(req.user.userId)) return res.status(403).json({ error: 'Ask the owner to change your own times' });
      const inAt = req.body.in ? new Date(req.body.in) : new Date(e.in);
      const outAt = req.body.out ? new Date(req.body.out) : (e.out ? new Date(e.out) : null);
      if (isNaN(inAt) || (outAt && isNaN(outAt))) return res.status(400).json({ error: 'Bad time' });
      if (!outAt) return res.status(400).json({ error: 'Enter the clock-out time' });
      if (outAt <= inAt) return res.status(400).json({ error: 'Clock-out must be after clock-in' });
      if ((outAt - inAt) / 3600000 > MAX_ENTRY_HOURS) return res.status(400).json({ error: `An entry can't be longer than ${MAX_ENTRY_HOURS} hours` });
      const edit = { by: who(req), at: new Date(), from: { in: e.in, out: e.out }, note: String(req.body.note || '').slice(0, 200) };
      await col.time_clock.updateOne({ _id: id }, {
        $set: { in: inAt, out: outAt, open: false, minutes: minutesBetween(inAt, outAt), needsFix: false },
        $push: { edits: edit }
      });
      auditLog(req, 'timesheet_fixed', `${e.name}: ${inAt.toISOString()} to ${outAt.toISOString()}${edit.note ? ' (' + edit.note + ')' : ''}`);
      res.json({ success: true });
    } catch (err) { console.error(err); res.status(500).json({ error: 'Failed' }); }
  });
};
