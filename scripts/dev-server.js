#!/usr/bin/env node
// Local development server: `npm run dev` (or double-click start-local-server.cmd).
//
// Runs the real backend (server.js) on http://localhost:5000 — the address the
// apps' "Local Server (Development)" connection uses — against a SEPARATE
// database so testing never touches the live shop:
//
//   * MongoDB on this PC, database `blitzmall_dev` (never `my_shop`, never the
//     Atlas cluster in .env). No MongoDB running → a JSON file in .dev/.
//   * First run copies the live product catalogue + banners into it (public
//     data only: no customers, orders, staff or cost prices). `--reset` wipes
//     the dev database and copies again; `--no-seed` skips the copy.
//   * Its own JWT / MFA secrets (generated once into .dev/, git-ignored), so a
//     dev token can never sign anyone into the live shop and vice versa.
//   * M-Pesa uses Safaricom's SANDBOX when .env has sandbox keys: a real
//     prompt reaches the phone but no real money moves. With live (production)
//     keys or none at all it is simulated instead (marked paid after 3 s, no
//     prompt) — live keys would take real money into a test database.
//     `--simulate-mpesa` forces the simulation.
//   * SMS, real push and KRA eTIMS submission are switched off, so nothing
//     else reaches real phones or KRA. Optional keys in .env (Ollama)
//     are still used.
//
// Open HQ / the shop, pick "Local Server (Development)" on the login screen,
// and create the dev owner account on first sign-in.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DEV_DIR = path.join(ROOT, '.dev');
const DB_NAME = 'blitzmall_dev';
const LOCAL_MONGO = `mongodb://127.0.0.1:27017/${DB_NAME}`;
const LIVE_API = 'https://blitzmall-backend.onrender.com/api';
const OFFLINE_FILE = path.join(DEV_DIR, 'dev_db.json');
const PORT = process.env.PORT || '5000';
const args = new Set(process.argv.slice(2));

// A checkout whose node_modules predates a newer dependency (e.g. qrcode for
// staff 2FA) would crash at boot, so install whatever package.json lists but
// node_modules lacks.
function ensureDependencies() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const missing = Object.keys(pkg.dependencies || {}).filter(d => !fs.existsSync(path.join(ROOT, 'node_modules', d, 'package.json')));
  if (!missing.length) return;
  console.log(`📦 Installing missing backend packages (${missing.join(', ')})…`);
  // `npm ci` installs exactly what package-lock.json pins and never rewrites it.
  const npm = (cmd) => spawnSync(`npm ${cmd} --no-audit --no-fund`, { cwd: ROOT, stdio: 'inherit', shell: true }).status;
  if (npm('ci') !== 0 && npm('install') !== 0) {
    console.error('❌ `npm install` failed — run it in this folder and try again.');
    process.exit(1);
  }
}

// The main checkout, also from inside a git worktree (which is a copy of it).
function mainCheckout() {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' });
  return git.status === 0 && git.stdout.trim() ? path.dirname(git.stdout.trim()) : ROOT;
}

// One set of dev secrets for every copy of the project, kept in the main
// checkout's .dev/. They all share the blitzmall_dev database, and an
// authenticator set up under one copy's key can't be read under another's, so
// every sign-in code would be refused.
function devSecrets() {
  const file = path.join(mainCheckout(), '.dev', 'secrets.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* first run */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const secrets = {
    JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    MFA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  };
  fs.writeFileSync(file, JSON.stringify(secrets, null, 2));
  console.log(`🔑 Generated dev-only secrets in ${file}`);
  return secrets;
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(timer); }
}

// Fields the public catalogue adds on the fly (live pricing rules, ratings);
// the dev copy stores the plain product so its own pricing rules apply.
const COMPUTED = ['appliedRules', 'discountApplied', 'isFlashSale', 'expirySale', 'flashSaleDiscount', 'flashSaleExpires', 'flashSaleReason', 'originalPrice', 'ratingAvg', 'ratingCount'];
const toDoc = (item, ObjectId) => {
  const doc = { ...item };
  if (typeof doc._id === 'string' && /^[0-9a-f]{24}$/i.test(doc._id)) doc._id = new ObjectId(doc._id);
  if (item.originalPrice !== undefined) doc.price = item.originalPrice;
  for (const k of COMPUTED) delete doc[k];
  for (const k of ['createdAt', 'updatedAt', 'expiryDate']) if (typeof doc[k] === 'string' && doc[k]) doc[k] = new Date(doc[k]);
  return doc;
};

// The live list only links to its uploaded photos. Download each one and store it
// on the product, as HQ does, so the local shop never loads photos from the live one.
async function withStoredPhotos(products) {
  const live = new URL(LIVE_API).origin + '/photos/';
  const store = async (src) => {
    if (typeof src !== 'string' || !src.startsWith(live)) return src;
    try {
      const r = await fetch(src, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) return null;
      return `data:${r.headers.get('content-type')};base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`;
    } catch (e) { return null; }
  };
  const out = [];
  for (const p of products) {
    const photos = await Promise.all([].concat(p.image || []).map(store));
    out.push({ ...p, image: photos.filter(Boolean) });
  }
  return out;
}

// First run: copy the live public catalogue into an empty dev database (works
// the same on MongoDB and on the JSON-file fallback).
async function seedCatalogue(db, ObjectId) {
  const products = db.collection('products');
  if (args.has('--no-seed') || await products.countDocuments() > 0) return;
  try {
    console.log('📥 Copying the live catalogue (products + banners) into the dev database…');
    const [liveProducts, liveBanners] = await Promise.all([
      fetchJson(`${LIVE_API}/products`),
      fetchJson(`${LIVE_API}/banners`).catch(() => []),
    ]);
    if (Array.isArray(liveProducts) && liveProducts.length) {
      await products.insertMany((await withStoredPhotos(liveProducts)).map(p => toDoc(p, ObjectId)));
    }
    const banners = db.collection('banners');
    if (Array.isArray(liveBanners) && liveBanners.length && await banners.countDocuments() === 0) {
      await banners.insertMany(liveBanners.map(b => toDoc(b, ObjectId)));
    }
    console.log(`✅ Copied ${liveProducts.length || 0} products and ${liveBanners.length || 0} banners (no cost prices — set them in HQ if you need profit reports)`);
  } catch (e) {
    console.warn('⚠️ Could not copy the live catalogue (offline?) — the dev shop starts empty:', e.message);
  }
}

// MongoDB on this PC when it's running (database blitzmall_dev), otherwise the
// JSON file in .dev/ — the server makes the same choice when it starts.
async function prepareDevDatabase() {
  let MongoClient, ObjectId;
  try { ({ MongoClient, ObjectId } = require('mongodb')); } catch (e) {
    console.error('❌ Backend packages are missing. Run `npm install` in this folder and try again.');
    process.exit(1);
  }
  const client = new MongoClient(LOCAL_MONGO, { serverSelectionTimeoutMS: 2500 });
  try {
    await client.connect();
  } catch (e) {
    console.warn('⚠️ MongoDB is not running on this PC — using the file database .dev/dev_db.json instead.');
    console.warn('   (To use MongoDB: start the "MongoDB" service in Windows Services, then restart this.)');
    if (args.has('--reset')) {
      try { fs.rmSync(OFFLINE_FILE, { force: true }); console.log('🧹 Wiped the dev file database'); } catch (err) { /* nothing to wipe */ }
    }
    fs.mkdirSync(DEV_DIR, { recursive: true });
    const { createFileDb } = require(path.join(ROOT, 'lib', 'mockdb'));
    await seedCatalogue(createFileDb(OFFLINE_FILE), ObjectId);
    return false;
  }
  try {
    const db = client.db(DB_NAME);
    if (args.has('--reset')) {
      await db.dropDatabase();
      console.log(`🧹 Wiped the ${DB_NAME} database`);
    }
    await seedCatalogue(db, ObjectId);
    return true;
  } finally {
    await client.close().catch(() => {});
  }
}

// This folder's .env, or — in a git worktree, which has none — the main
// checkout's, so every copy of the project finds the same M-Pesa keys.
function readDotenv() {
  const candidates = [path.join(ROOT, '.env'), path.join(mainCheckout(), '.env')];
  for (const file of candidates) {
    try { return require('dotenv').parse(fs.readFileSync(file)); } catch (e) { /* try the next */ }
  }
  return {};
}

// How the local server takes M-Pesa payments. Returns the env to apply and a
// one-line description for the banner.
function mpesaSetup() {
  const simulated = (why) => ({ env: { MPESA_MOCK_ENABLED: 'true', MPESA_ENV: 'sandbox', MPESA_TILL_NUMBER: '' }, label: `M-Pesa simulated (${why})` });
  if (args.has('--simulate-mpesa')) return simulated('--simulate-mpesa');
  const dotenv = readDotenv();
  const keys = ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY'];
  if (!keys.every(k => dotenv[k] && !dotenv[k].startsWith('your_'))) return simulated('no M-Pesa keys in .env');
  if ((dotenv.MPESA_ENV || 'sandbox') !== 'sandbox') {
    console.warn('⚠️ .env has LIVE M-Pesa keys — the local server simulates M-Pesa so no real money lands in the test database.');
    return simulated('.env keys are live, not sandbox');
  }
  // The sandbox shortcode is a PayBill, so a live till number must not ride along.
  const env = { MPESA_MOCK_ENABLED: 'false', MPESA_ENV: 'sandbox', MPESA_TILL_NUMBER: '' };
  for (const k of keys) env[k] = dotenv[k];
  // Safaricom insists on a public https callback; this machine has none, so the
  // result comes from the server asking Safaricom (STK query) while the till
  // waits. example.com is reserved, so no one receives the callback.
  env.CALLBACK_URL = 'https://example.com/blitzmall-dev-mpesa-callback';
  return { env, label: 'M-Pesa SANDBOX — real prompt on the phone, no real money' };
}

async function main() {
  ensureDependencies();
  const secrets = devSecrets();
  await prepareDevDatabase();
  const mpesa = mpesaSetup();

  // Everything set here wins over .env (dotenv never overrides a set
  // variable, even an empty one), so live credentials in .env stay unused.
  const env = {
    ...process.env,
    PORT,
    NODE_ENV: 'development',
    DB_NAME,
    MONGODB_URI: LOCAL_MONGO,
    ALLOW_OFFLINE_DB: 'true',
    OFFLINE_DB_FILE: OFFLINE_FILE,
    JWT_SECRET: secrets.JWT_SECRET,
    MFA_ENCRYPTION_KEY: secrets.MFA_ENCRYPTION_KEY,
    MPESA_CALLBACK_SECRET: '',
    CALLBACK_URL: '',
    ...mpesa.env,
    AT_USERNAME: '', AT_API_KEY: '', AT_SENDER_ID: '', AT_SANDBOX: '',
    FCM_SERVICE_ACCOUNT_JSON: '',
    ETIMS_VSCU_URL: '', ETIMS_VSCU_KEY: '',
    DEV_SERVER: '1',
  };

  console.log(`\n🧪 BlitzMall LOCAL DEV server → http://localhost:${PORT}  (database: ${DB_NAME}, no SMS/push)`);
  console.log(`   💳 ${mpesa.label}`);
  console.log('   In the app: login screen → Server Connection → "Local Server (Development)". Ctrl+C to stop.\n');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'inherit' });
  const stop = () => child.kill('SIGINT');
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.on('exit', (code) => process.exit(code ?? 0));
}

main().catch((e) => { console.error('❌ Dev server failed to start:', e); process.exit(1); });
