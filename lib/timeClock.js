// Staff clock-in / clock-out. One open entry per person in `time_clock`.
// A clock-out that was forgotten is closed after FORGOT_AFTER_HOURS with no
// hours counted and flagged, so a manager puts in the real time.
const { col } = require('./db');

const FORGOT_AFTER_HOURS = 16;
const MAX_ENTRY_HOURS = 24;

const minutesBetween = (a, b) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000));

// minutes of an entry that fall inside [from, to)
function minutesInRange(entry, from, to, now = new Date()) {
  const start = new Date(Math.max(new Date(entry.in), new Date(from)));
  const endRaw = entry.out ? new Date(entry.out) : (entry.open ? now : new Date(entry.in));
  const end = new Date(Math.min(endRaw, new Date(to)));
  return end > start ? minutesBetween(start, end) : 0;
}

// per-person totals for the timesheet card
function summarise(entries, from, to, now = new Date()) {
  const people = new Map();
  for (const e of entries) {
    const key = String(e.userId);
    const row = people.get(key) || { userId: key, name: e.name || e.username, role: e.role, minutes: 0, days: new Set(), entries: 0, needsFix: 0, clockedIn: false };
    const mins = minutesInRange(e, from, to, now);
    row.minutes += mins;
    if (mins > 0) row.days.add(new Date(e.in).toDateString());
    row.entries += 1;
    if (e.needsFix) row.needsFix += 1;
    if (e.open) row.clockedIn = true;
    people.set(key, row);
  }
  return [...people.values()]
    .map(r => ({ ...r, days: r.days.size, hours: Math.round((r.minutes / 60) * 10) / 10 }))
    .sort((a, b) => b.minutes - a.minutes);
}

// scheduler: close entries left open far too long
async function closeForgottenClockOuts(now = new Date()) {
  const cutoff = new Date(now.getTime() - FORGOT_AFTER_HOURS * 3600000);
  const stale = await col.time_clock.find({ open: true, in: { $lt: cutoff } }).toArray();
  for (const e of stale) {
    await col.time_clock.updateOne({ _id: e._id, open: true }, { $set: { open: false, out: e.in, minutes: 0, needsFix: true, autoClosed: true } });
  }
  return stale.length;
}

module.exports = { FORGOT_AFTER_HOURS, MAX_ENTRY_HOURS, minutesBetween, minutesInRange, summarise, closeForgottenClockOuts };
