#!/usr/bin/env node
// Back up the shop database to this PC (read-only: it never changes the DB).
//
// Atlas's free tier (M0) has no automatic backups, so this is the shop's
// safety net. Every collection is written as Extended JSON (dates, ObjectIds
// and decimals survive exactly) and gzipped, one folder per run, plus a
// manifest with the document counts. Old runs beyond --keep are removed.
//
//   npm run backup                         # uses MONGODB_URI / DB_NAME from .env
//   npm run backup -- --out "D:\Backups"   # somewhere else (e.g. the USB drive)
//   npm run backup -- --keep 30
//
// The default folder is Documents\My-shop DOCs\db-backups. The backups hold
// customers' personal data: keep them on this PC and the encrypted USB only.
// Restore with scripts/restore-db.js.
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { MongoClient } = require('mongodb');
const { EJSON } = require('mongodb').BSON; // the driver's own BSON — no extra package

const arg = (name, dflt) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};

const URI = arg('uri', process.env.BACKUP_MONGODB_URI || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017');
const DB_NAME = arg('db', process.env.DB_NAME || 'my_shop');
const OUT_ROOT = arg('out', process.env.BACKUP_DIR || path.join(os.homedir(), 'Documents', 'My-shop DOCs', 'db-backups'));
const KEEP = Math.max(1, parseInt(arg('keep', process.env.BACKUP_KEEP || '14'), 10) || 14);
const PREFIX = 'blitzmall-';

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
// Never print a connection string with its password.
const safeUri = (u) => String(u).replace(/\/\/([^@/]+)@/, '//***@');

async function backup() {
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 15000, readPreference: 'secondaryPreferred' });
  await client.connect();
  const db = client.db(DB_NAME);
  const dir = path.join(OUT_ROOT, PREFIX + DB_NAME + '-' + stamp());
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { db: DB_NAME, from: safeUri(URI), startedAt: new Date().toISOString(), collections: {} };
  try {
    const names = (await db.listCollections({}, { nameOnly: true }).toArray())
      .map(c => c.name).filter(n => !n.startsWith('system.')).sort();
    for (const name of names) {
      const file = path.join(dir, name + '.ejson.gz');
      const gz = zlib.createGzip();
      const out = fs.createWriteStream(file);
      gz.pipe(out);
      let count = 0;
      gz.write('[\n');
      for await (const doc of db.collection(name).find({}, { batchSize: 500 })) {
        gz.write((count ? ',\n' : '') + EJSON.stringify(doc, { relaxed: false }));
        count++;
      }
      gz.end('\n]\n');
      await new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); });
      manifest.collections[name] = count;
      console.log(`  ${name.padEnd(28)} ${count}`);
    }
    manifest.finishedAt = new Date().toISOString();
    manifest.totalDocuments = Object.values(manifest.collections).reduce((a, b) => a + b, 0);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  } catch (e) {
    fs.writeFileSync(path.join(dir, 'FAILED.txt'), String(e && e.stack || e));
    throw e;
  } finally {
    await client.close();
  }
  return { dir, manifest };
}

// Keep the newest KEEP complete backups of this database; remove older ones.
function prune() {
  if (!fs.existsSync(OUT_ROOT)) return [];
  const mine = fs.readdirSync(OUT_ROOT, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name.startsWith(PREFIX + DB_NAME + '-') && fs.existsSync(path.join(OUT_ROOT, d.name, 'manifest.json')))
    .map(d => d.name).sort().reverse();
  const gone = mine.slice(KEEP);
  for (const name of gone) fs.rmSync(path.join(OUT_ROOT, name), { recursive: true, force: true });
  return gone;
}

if (require.main === module) {
  console.log(`Backing up ${DB_NAME} from ${safeUri(URI)}`);
  console.log(`→ ${OUT_ROOT}`);
  backup()
    .then(({ dir, manifest }) => {
      const gone = prune();
      console.log(`✅ Backed up ${manifest.totalDocuments} documents in ${Object.keys(manifest.collections).length} collections to\n   ${dir}`);
      if (gone.length) console.log(`   Removed ${gone.length} older backup(s); keeping the newest ${KEEP}.`);
    })
    .catch((e) => { console.error('❌ Backup failed:', e.message); process.exit(1); });
}

module.exports = { backup, prune };
