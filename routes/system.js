// App/OTA update info, old-APK redirects and the health probe.
const fs = require('fs');
const path = require('path');
const { ROOT, SHOP_COORDS } = require('../lib/config');
const { col } = require('../lib/db');

const OTA_LATEST = path.join(ROOT, 'shop-frontend/ota/latest.json');
const PC_RELEASES_REPO_DEFAULT = 'yrngaffer/blitzmall-backend';
// Shop contact shown when neither the server settings nor a branch has one.
const DEFAULT_PHONE = '0742540347';
const DEFAULT_LOCATION = 'Matunda, Eldoret-Kitale road, 30205';

// Where people download the apps. The website always holds the newest builds.
const DOWNLOAD_PAGE = 'https://redmanstores.github.io/#apps';

const APP_VERSION = (() => {
  try { return require(path.join(ROOT, 'shop-frontend/package.json')).version; } catch (e) { return 'unknown'; }
})();
// When this server process started: /api/health reports it so a sleeping or
// restarted Render instance (which skips scheduled pushes) is easy to spot.
const STARTED_AT = new Date();
const otaVersion = () => {
  try { return JSON.parse(fs.readFileSync(OTA_LATEST, 'utf8')).version || null; } catch (e) { return null; }
};

module.exports = function register(app) {
  // Where the in-app Share, Invite and Update buttons send people. The field is
  // still called apkUrl because apps already on phones read that name.
  app.get('/api/app-info', (req, res) => {
    res.json({ apkUrl: DOWNLOAD_PAGE, version: APP_VERSION });
  });

  // Old QR codes and shared invites point at /apk/blitzmall-vN.apk. Every one
  // of them now opens the download page.
  app.get('/apk/:file', (req, res, next) => {
    if (!/\.apk$/i.test(req.params.file)) return next();
    res.redirect(302, DOWNLOAD_PAGE);
  });

  // Reports the newest over-the-air web bundle for the native app. The mobile app
  // calls this on launch; if the version differs from what it's running, it
  // downloads the bundle and applies it on the next reopen. The bundle + its
  // latest.json are produced by `npm run build` (see scripts/make-ota-bundle.js).
  // The app installs it only if `signature` verifies against the public key
  // compiled into it and the zip matches `sha256` (src/otaUpdate.js) — this
  // endpoint just relays what the signed build wrote.
  app.get('/api/native-update', (req, res) => {
    try {
      if (!fs.existsSync(OTA_LATEST)) return res.json({ version: null });
      const info = JSON.parse(fs.readFileSync(OTA_LATEST, 'utf8'));
      if (!info.fileName || !info.version) return res.json({ version: null });
      const base = `${req.protocol}://${req.get('host')}`;
      res.json({
        version: info.version,
        url: `${base}/updates/${encodeURIComponent(info.fileName)}`,
        appVersion: info.appVersion || null,
        sha256: info.sha256 || null,
        signature: info.signature || null
      });
    } catch (e) {
      console.error('native-update error:', e);
      res.json({ version: null });
    }
  });

  // Update feed for the PC app (electron-updater, generic provider). Each file
  // redirects to the newest GitHub release asset, so moving the releases repo
  // (new account, rename) is a PC_RELEASES_REPO change here, not a new
  // installer on every PC. Only update file names are accepted.
  app.get('/api/pc-update/:file', (req, res) => {
    const file = req.params.file;
    if (!/^(latest\.yml|[\w.-]+\.exe(\.blockmap)?)$/i.test(file)) {
      return res.status(404).json({ error: 'Not found' });
    }
    const repo = /^[\w.-]+\/[\w.-]+$/.test(process.env.PC_RELEASES_REPO || '')
      ? process.env.PC_RELEASES_REPO
      : PC_RELEASES_REPO_DEFAULT;
    res.set('Cache-Control', 'no-store');
    res.redirect(302, `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(file)}`);
  });

  // Public shop contact for the apps' Help & support screens. Set SHOP_PHONE /
  // SHOP_WHATSAPP / SHOP_LOCATION on the server, or the first active branch's
  // phone and location are used, then the defaults at the top of this file.
  app.get('/api/shop-info', async (req, res) => {
    try {
      let branch = null;
      try { branch = await col.branches.findOne({ active: true }); } catch (e) { branch = null; }
      const phone = process.env.SHOP_PHONE || (branch && branch.phone) || DEFAULT_PHONE;
      res.json({
        name: process.env.SHOP_NAME || 'Blitz Mall',
        phone,
        whatsapp: process.env.SHOP_WHATSAPP || phone,
        location: process.env.SHOP_LOCATION || (branch && branch.location) || DEFAULT_LOCATION,
        coords: SHOP_COORDS,
        // Buy Goods till customers can pay by hand when the prompt fails.
        tillNumber: (process.env.MPESA_TILL_NUMBER || '').trim() || (process.env.DEV_SERVER === '1' ? 'TEST TILL' : '')
      });
    } catch (e) {
      console.error('shop-info error:', e);
      res.json({ name: 'Blitz Mall', phone: DEFAULT_PHONE, whatsapp: DEFAULT_PHONE, location: DEFAULT_LOCATION, coords: SHOP_COORDS });
    }
  });

  // Health/version probe: confirms which build is actually live after a deploy
  // (`curl /api/health`). Render sets RENDER_GIT_COMMIT on every deploy.
  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      version: APP_VERSION,
      bundle: otaVersion(),
      commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || null,
      db: col.db && typeof col.db.collection('orders').createIndex === 'function' ? 'mongodb' : 'offline-file',
      // `npm run dev` (separate test database) — lets the apps label it.
      devServer: process.env.DEV_SERVER === '1',
      // Optional SMS copy of the owner's closing report (no secrets).
      sms: { configured: !!(process.env.AT_USERNAME && process.env.AT_API_KEY), senderId: !!process.env.AT_SENDER_ID },
      time: new Date().toISOString(),
      startedAt: STARTED_AT.toISOString(),
      uptimeSec: Math.round((Date.now() - STARTED_AT.getTime()) / 1000)
    });
  });
};
