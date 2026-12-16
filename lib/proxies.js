// Which addresses in front of this server are proxies, not visitors.
//
// On Render a request passes Cloudflare and Render's own network, and each adds
// the address it heard from to the end of X-Forwarded-For. Counting hops isn't
// safe (the number isn't promised): one hop gave Cloudflare's address instead of
// the visitor's, so shoppers shared each other's rate limits. Express reads the
// list from the end and stops at the first address that isn't listed here. A
// visitor can only add to the FRONT of the list, so a made-up address is never
// reached.
const net = require('net');

const proxies = new net.BlockList();
const add = (ranges, type) => ranges.forEach(r => { const [ip, bits] = r.split('/'); proxies.addSubnet(ip, Number(bits), type); });
// Private networks (Render's side).
add(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16'], 'ipv4');
add(['::1/128', 'fc00::/7', 'fe80::/10'], 'ipv6');
// Cloudflare: https://www.cloudflare.com/ips/ (checked December 2026).
// 2a06:98c0::/29 is left out on purpose: anyone's Cloudflare Worker sends
// requests from it, and could then put a made-up visitor in the list.
add(['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'], 'ipv4');
add(['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2c0f:f248::/32'], 'ipv6');

const isProxy = (address) => {
  const ip = String(address || '').replace(/^::ffff:(?=\d+\.)/i, '');
  const v = net.isIP(ip);
  return v > 0 && proxies.check(ip, v === 6 ? 'ipv6' : 'ipv4');
};

// For app.set('trust proxy', …). hop 0 is whatever connected to this server,
// which on Render is always Render itself.
const trustProxy = (address, hop) => hop === 0 || isProxy(address);

module.exports = { isProxy, trustProxy };
