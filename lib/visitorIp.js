// The address of the person making a request, for the rate limits and audit log.
const net = require('net');
const { ipKeyGenerator } = require('express-rate-limit');

const cleanIp = (value) => {
  const ip = String(value || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
  return net.isIP(ip) ? ip : '';
};

// On Render every request comes through Cloudflare, which puts the visitor's
// address in cf-connecting-ip. req.ip there is only one of the host's machines.
// Anywhere else (shop Wi-Fi, a dev PC) people reach this server directly and
// can send any header they like, so only the connection's own address counts.
// Render sets RENDER=true by itself.
function visitorIp(req) {
  if (process.env.RENDER !== 'true') return cleanIp(req.socket && req.socket.remoteAddress);
  return cleanIp(req.headers && req.headers['cf-connecting-ip']) || cleanIp(req.ip);
}

// One home or phone can hold a whole block of IPv6 addresses, so those count as one.
const visitorKey = (req) => ipKeyGenerator(visitorIp(req) || 'unknown');

module.exports = { visitorIp, visitorKey };
