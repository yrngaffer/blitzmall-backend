#!/usr/bin/env node
// Restore a backup made by scripts/backup-db.js.
//
//   node scripts/restore-db.js --from "<backup folder>" --to-db blitzmall_restore_check
//
// Safe by default:
//  • it writes into the database named by --to-db (required), on the server in
//    --uri (default: this PC's local MongoDB, never the live Atlas cluster);
//  • a collection that already holds documents is skipped unless --replace;
//  • restoring into the live database name (my_shop) or onto a remote server
//    needs --i-understand-this-overwrites-live as well.
// The usual first step is to restore into a scratch database on this PC and
// check it, before touching the real one.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { MongoClient } = require('mongodb');
const { EJSON } = require('mongodb').BSON; // the driver's own BSON — no extra package

const has = (flag) => process.argv.includes('--' + flag);
const arg = (name, dflt) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};

const FROM = arg('from', '');
const TO_DB = arg('to-db', '');
const URI = arg('uri', 'mongodb://127.0.0.1:27017');
const REPLACE = has('replace');
const LIVE_OK = has('i-understand-this-overwrites-live');
const safeUri = (u) => String(u).replace(/\/\/([^@/]+)@/, '//***@');
const isLocal = (u) => /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$|\?)/.test(u);

async function restore() {
  if (!FROM || !fs.existsSync(path.join(FROM, 'manifest.json'))) throw new Error('--from must be a backup folder containing manifest.json');
  if (!TO_DB) throw new Error('--to-db is required (e.g. blitzmall_restore_check)');
  if ((TO_DB === 'my_shop' || !isLocal(URI)) && !LIVE_OK) {
    throw new Error(`Refusing to write to ${TO_DB} on ${safeUri(URI)} without --i-understand-this-overwrites-live`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(FROM, 'manifest.json'), 'utf8'));
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const db = client.db(TO_DB);
  const report = {};
  try {
    for (const [name, expected] of Object.entries(manifest.collections)) {
      const file = path.join(FROM, name + '.ejson.gz');
      if (!fs.existsSync(file)) { report[name] = 'missing file'; continue; }
      const coll = db.collection(name);
      const existing = await coll.countDocuments({});
      if (existing > 0 && !REPLACE) { report[name] = `skipped (already has ${existing})`; continue; }
      const docs = EJSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'), { relaxed: false });
      if (existing > 0) await coll.deleteMany({});
      for (let i = 0; i < docs.length; i += 1000) await coll.insertMany(docs.slice(i, i + 1000), { ordered: false });
      const now = await coll.countDocuments({});
      report[name] = now === expected ? `${now} ✓` : `${now} (backup said ${expected})`;
    }
  } finally {
    await client.close();
  }
  return { manifest, report };
}

if (require.main === module) {
  restore()
    .then(({ manifest, report }) => {
      console.log(`Restored backup of ${manifest.db} (${manifest.startedAt}) into ${TO_DB} on ${safeUri(URI)}:`);
      for (const [k, v] of Object.entries(report)) console.log(`  ${k.padEnd(28)} ${v}`);
    })
    .catch((e) => { console.error('❌ Restore failed:', e.message); process.exit(1); });
}

module.exports = { restore };
