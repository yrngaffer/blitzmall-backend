// Optional MongoDB transactions, with a safe fallback.
//
// A few new writes change more than one document and must all land or none
// (e.g. debit a wallet AND mark a debt paid AND write the ledger entry). On
// Atlas (a replica set) we wrap those in a real transaction so a mid-way crash
// can't leave half of it written. But the offline mock DB (tests) and a plain
// standalone local MongoDB (dev) do NOT support transactions — so withTxn
// quietly runs the work WITHOUT a session there, exactly as the code did before
// transactions existed. The individual writes still carry their own atomic
// guards ($inc, conditional filters), so the fallback stays correct.
//
// Usage:
//   const { withTxn, sessionOpts } = require('./txn');
//   await withTxn(async (session) => {
//     await col.loyalty.updateOne(filter, upd, sessionOpts(session));
//     await col.credit.updateOne(filter2, upd2, sessionOpts(session));
//   });
// `session` is null when transactions aren't available; sessionOpts(null) === {}
// so the same call works both ways.
const { client, col } = require('./db');

// Build the options bag for a collection op. With a live session, bind the op
// to it; without one, no options (identical to calling the op plainly).
const sessionOpts = (session) => (session ? { session } : {});

let txnSupported = null; // cached after the first probe (null = not probed yet)

// The offline file-mock has no real transactions. We reuse the same signal
// db.js uses to tell the mock apart from real MongoDB: the mock's collections
// have no createIndex(). Never attempt a transaction against it.
function isRealMongo() {
  try {
    return !!(col.db && typeof col.db.collection === 'function'
      && typeof col.db.collection('__txn_probe').createIndex === 'function');
  } catch (_) { return false; }
}

// Probe ONCE whether this deployment can actually run a transaction, using a
// throwaway write bound to a session — never the caller's callback, so a
// standalone's "not allowed" error can't run real work twice. Cached forever.
async function transactionsAvailable() {
  if (txnSupported !== null) return txnSupported;
  if (!client || typeof client.startSession !== 'function' || !isRealMongo()) {
    txnSupported = false;
    return false;
  }
  let session;
  try {
    session = client.startSession();
    await session.withTransaction(async () => {
      await col.db.collection('__txn_probe').updateOne(
        { _id: 'probe' }, { $set: { at: new Date() } }, { session, upsert: true }
      );
    });
    txnSupported = true;
  } catch (e) {
    // Standalone mongod aborts with code 20 ("only allowed on a replica set");
    // anything else here also means we can't rely on transactions.
    txnSupported = false;
  } finally {
    if (session) { try { await session.endSession(); } catch (_) {} }
  }
  return txnSupported;
}

// Run `fn(session)` inside a transaction when the deployment supports it,
// otherwise run `fn(null)` directly. Returns whatever fn returns. A genuine
// error from fn always propagates (and aborts the transaction when there is one).
async function withTxn(fn) {
  if (!(await transactionsAvailable())) return fn(null);
  const session = client.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await fn(session); });
    return result;
  } finally {
    try { await session.endSession(); } catch (_) {}
  }
}

module.exports = { withTxn, sessionOpts, _transactionsAvailable: transactionsAvailable };
