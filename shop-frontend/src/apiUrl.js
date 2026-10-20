// Which BlitzMall server the apps talk to.
//   1. The server picked on the HQ login screen (localStorage blitz_api_url).
//   2. A page served by the local dev server itself (`npm run dev`, opened at
//      http://localhost:5000) uses that same server, so testing locally never
//      falls through to the live shop by accident.
//   3. Otherwise the live cloud server.
// Capacitor (https://localhost) and Electron (file://) builds skip step 2; the
// React dev server (port 3000) has no API, so it keeps the cloud default.
export const CLOUD_API_URL = 'https://blitzmall-backend.onrender.com/api';

// The address "Local Server (Development)" points at, or null where a local
// server can't be reached: the live https site (a browser won't call a plain-http
// server from it, and its hostname is the cloud's, not this PC's) and the phone
// app. A page opened over http (this PC or another on the shop Wi-Fi) uses its
// own host; the PC app (file://) uses this PC.
export const localServerApiUrl = () => {
  try {
    if (window.Capacitor?.isNativePlatform?.()) return null;
    const { protocol, hostname } = window.location;
    if (protocol === 'file:') return 'http://localhost:5000/api';
    if (protocol === 'http:') return `http://${hostname || 'localhost'}:5000/api`;
  } catch (e) { /* no window */ }
  return null;
};

// A saved plain-http server can't be used from an https page that isn't this
// PC (mixed content) — e.g. the Local option picked on the live site before it
// was hidden there — so fall back to the cloud instead of failing every call.
const usableSaved = (saved) => {
  try {
    const { protocol, hostname } = window.location;
    if (protocol === 'https:' && saved.startsWith('http:') && !/^(localhost|127\.0\.0\.1)$/.test(hostname)) return false;
  } catch (e) { /* no window */ }
  return true;
};

export const getDefaultApiUrl = () => {
  try {
    const saved = localStorage.getItem('blitz_api_url');
    if (saved && usableSaved(saved)) return saved;
  } catch (e) { /* storage blocked */ }
  try {
    const { protocol, hostname, port, origin } = window.location;
    if (protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(hostname) && port && port !== '3000') {
      return origin + '/api';
    }
  } catch (e) { /* no window */ }
  return CLOUD_API_URL;
};
