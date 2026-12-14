// Background jobs (stock sweep, morning digest, closing report, reminders,
// deal announcements, M-Pesa reconcile, eTIMS retries) on ONE minute timer.
//
// Each run is claimed in shop_settings (`_id: 'job:<name>'`) before it starts,
// so a restarted or woken-up server picks up exactly where the last one left
// off (a job that was due while the instance slept runs on the next tick), and
// two server instances never both run the same job. One failing job never
// stops the others.
const { col } = require('./db');
const { notifyStaffAlerts, sendMorningDigest } = require('./notifications');
const { dailyReportTick } = require('./dailyReport');
const { submitPendingInvoices } = require('./etims');
const { escalatePendingOrders, reconcilePendingMpesa, remindDeliverySlots, remindExpiringVouchers } = require('./reminders');
const { scanDeals } = require('./deals');
const { remindOverdueDebts } = require('./credit');
const { purgeOldPersonalData } = require('./privacy');

const MIN = 60 * 1000;
const pad = (n) => String(n).padStart(2, '0');
// Calendar date and clock in shop time (the process TZ is pinned to Africa/Nairobi).
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const withinHours = (now, hours) => !hours || (clock(now) >= hours[0] && clock(now) < hours[1]);

// everyMs: run at most once per interval. dailyAt: once per shop date, at or
// after that time. hours: only inside this [from, to) window (shop time).
const JOBS = [
  { name: 'stockSweep', everyMs: 30 * MIN, run: (now) => notifyStaffAlerts(now) },
  // The window stops a server that was down all morning sending a
  // "morning" digest late at night.
  { name: 'morningDigest', dailyAt: '07:30', hours: ['07:30', '21:00'], run: (now) => sendMorningDigest(now) },
  { name: 'dailyReport', everyMs: 1 * MIN, run: (now) => dailyReportTick(now) },
  { name: 'pendingOrders', everyMs: 2 * MIN, run: (now) => escalatePendingOrders(now) },
  { name: 'mpesaReconcile', everyMs: 2 * MIN, run: (now) => reconcilePendingMpesa(now) },
  { name: 'deals', everyMs: 5 * MIN, hours: ['08:00', '20:00'], run: (now) => scanDeals(now) },
  { name: 'vouchers', everyMs: 60 * MIN, hours: ['09:00', '19:00'], run: (now) => remindExpiringVouchers(now) },
  { name: 'slots', everyMs: 5 * MIN, run: (now) => remindDeliverySlots(now) },
  { name: 'etims', everyMs: 5 * MIN, run: () => submitPendingInvoices() },
  // Customers who owe the shop: a gentle "pay from the app" push. The per-phone
  // ~20h throttle lives in remindOverdueDebts itself.
  // Data protection: personal logs (assistant chats, message copies) are kept
  // only as long as lib/privacy.js RETENTION_DAYS says.
  { name: 'privacyPurge', dailyAt: '03:00', hours: ['03:00', '06:00'], run: (now) => purgeOldPersonalData(now) },
  { name: 'debtReminders', everyMs: 6 * 60 * MIN, hours: ['09:00', '19:00'], run: () => remindOverdueDebts() },
  // repeat orders and lay-by reminders (each plan is also claimed on its own doc)
  { name: 'repeatOrders', everyMs: 1 * MIN, run: (now) => require('./repeatOrders').repeatOrdersTick(now) },
  { name: 'layawayReminders', everyMs: 15 * MIN, hours: ['08:00', '20:00'], run: (now) => require('./layaway').layawayRemindersTick(now) },
  // supplier side: draft orders before opening (only if the owner switched it on), bills due
  { name: 'autoRestock', dailyAt: '06:30', hours: ['06:30', '12:00'], run: (now) => require('./restock').autoDraftPurchaseOrders(now) },
  { name: 'supplierBills', dailyAt: '08:00', hours: ['08:00', '18:00'], run: (now) => require('./supplierBills').remindSupplierBills(now) },
  { name: 'clockSweep', everyMs: 60 * MIN, run: (now) => require('./timeClock').closeForgottenClockOuts(now) }
];

// The driver returns the document itself; the offline mock (and old drivers)
// wrap it in { value }.
const unwrap = (r) => (r && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r);

// Atomically claims this run of `job`. Returns true when THIS caller may run it.
async function claimJob(job, now, source) {
  const _id = 'job:' + job.name;
  let filter, set;
  if (job.dailyAt) {
    if (clock(now) < job.dailyAt) return false;
    const today = dateKey(now);
    filter = { _id, lastDate: { $ne: today } };
    set = { lastDate: today, lastRunAt: now, by: source };
  } else {
    // 5s of slack so a 60s timer that fires a hair early still runs a
    // 2-minute job every second tick.
    filter = { _id, $or: [{ lastRunAt: { $lt: new Date(now - job.everyMs + 5000) } }, { lastRunAt: { $exists: false } }] };
    set = { lastRunAt: now, by: source };
  }
  let claimed;
  try {
    claimed = unwrap(await col.shop_settings.findOneAndUpdate(filter, { $set: set }, { upsert: true, returnDocument: 'after' }));
  } catch (e) {
    if (e && e.code === 11000) return false; // the job doc exists and isn't due: someone else has it
    throw e;
  }
  if (!claimed) return false;
  if (job.dailyAt) return claimed.lastDate === set.lastDate;
  return new Date(claimed.lastRunAt).getTime() === now.getTime();
}

// Jobs still running in THIS process (a slow Safaricom query must not stack up
// a second copy of the same job on the next tick).
const running = new Set();

async function runJob(job, now, source) {
  if (running.has(job.name)) return false;
  if (!withinHours(now, job.hours)) return false;
  running.add(job.name);
  try {
    if (!(await claimJob(job, now, source))) return false;
    await job.run(now);
    return true;
  } catch (e) {
    console.error(`Scheduled job ${job.name} failed:`, e && e.message ? e.message : e);
    return false;
  } finally {
    running.delete(job.name);
  }
}

// Runs every job that is due at `now`. `only` limits it to the named jobs
// (tests). Never throws.
async function runDueJobs({ now = new Date(), source = 'timer', only = null } = {}) {
  const ran = [];
  if (!col.shop_settings) return { ran };
  const jobs = only ? JOBS.filter(j => only.includes(j.name)) : JOBS;
  await Promise.all(jobs.map(async (job) => {
    if (await runJob(job, now, source)) ran.push(job.name);
  }));
  return { ran };
}

module.exports = { JOBS, claimJob, runDueJobs };
