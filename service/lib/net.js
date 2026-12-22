'use strict';
// IPv4 helpers and active-subnet detection. Pure functions: no I/O.

// Automatically detected subnets must be RFC 1918 and no wider than /16.
// Explicit exceptions follow the same rule; this keeps "allow the LAN" from
// silently becoming "allow every private address".
const MIN_PREFIX = 16;
const MAX_AUTO_PREFIX = 30;

function parseIPv4(text) {
  if (typeof text !== 'string' || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(text)) return null;
  const parts = text.split('.');
  if (parts.some(p => p.length > 1 && p[0] === '0')) return null;
  const n = parts.map(Number);
  if (n.some(v => v > 255)) return null;
  return ((n[0] << 24) >>> 0) + (n[1] << 16) + (n[2] << 8) + n[3];
}

function formatIPv4(n) {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function maskOf(prefix) {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

function makeCidr(address, prefix) {
  const network = (address & maskOf(prefix)) >>> 0;
  return {network: network, prefix: prefix, cidr: formatIPv4(network) + '/' + prefix};
}

// Strict: "192.168.20.7/24" is rejected; write the network address.
function parseCidr(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/^([0-9.]+)(?:\/(\d{1,2}))?$/);
  if (!m) return null;
  const address = parseIPv4(m[1]);
  const prefix = m[2] === undefined ? 32 : Number(m[2]);
  if (address === null || prefix > 32 || (m[2] !== undefined && m[2].length > 1 && m[2][0] === '0')) return null;
  const c = makeCidr(address, prefix);
  return c.network === address ? c : null;
}

function contains(cidr, address) {
  return ((address & maskOf(cidr.prefix)) >>> 0) === cidr.network;
}

const PRIVATE = [makeCidr(parseIPv4('10.0.0.0'), 8), makeCidr(parseIPv4('172.16.0.0'), 12), makeCidr(parseIPv4('192.168.0.0'), 16)];

function isPrivateAddress(address) {
  return PRIVATE.some(p => contains(p, address));
}

function isPrivateCidr(c) {
  return PRIVATE.some(p => c.prefix >= p.prefix && contains(p, c.network));
}

// Text used in `ip rule`: iproute2 prints host prefixes without "/32".
function ruleTarget(c) {
  return c.prefix === 32 ? formatIPv4(c.network) : c.cidr;
}

function compareCidr(a, b) {
  return a.network - b.network || a.prefix - b.prefix;
}

function validateException(text) {
  const c = parseCidr(text);
  if (!c) throw new Error('Use a network address such as 192.168.20.0/24.');
  if (!isPrivateCidr(c)) throw new Error('Only RFC 1918 private ranges can be LAN exceptions.');
  if (c.prefix < MIN_PREFIX) throw new Error('LAN exceptions must be /' + MIN_PREFIX + ' or narrower.');
  return c;
}

// Parse `ip -4 -o addr show`.
function parseAddresses(text) {
  const out = [];
  String(text || '').split('\n').forEach(line => {
    const m = line.match(/^\s*\d+:\s+([^\s@:]+)\S*\s+inet\s+([0-9.]+)\/(\d{1,2})\b(.*)$/);
    if (!m) return;
    const address = parseIPv4(m[2]);
    const prefix = Number(m[3]);
    const scope = (m[4].match(/\bscope\s+(\S+)/) || [])[1] || '';
    if (address === null || prefix > 32) return;
    out.push({dev: m[1], address: address, prefix: prefix, scope: scope});
  });
  return out;
}

// Parse `ip -4 route show table main` for default routes.
function parseDefaults(text) {
  const out = [];
  String(text || '').split('\n').forEach(line => {
    const t = line.trim().replace(/\s+/g, ' ');
    if (!/^default\b/.test(t)) return;
    const via = (t.match(/\bvia ([0-9.]+)/) || [])[1];
    const dev = (t.match(/\bdev (\S+)/) || [])[1];
    const metric = Number((t.match(/\bmetric (\d+)/) || [])[1] || 0);
    if (!dev) return;
    out.push({dev: dev, via: via ? parseIPv4(via) : null, metric: metric});
  });
  return out.sort((a, b) => a.metric - b.metric);
}

// The active LAN is the directly connected subnet of each interface that
// currently carries a default route (Wi-Fi, Ethernet, or both).
function detectLan(addrText, routeText) {
  const defaults = parseDefaults(routeText);
  const addresses = parseAddresses(addrText);
  const networks = [];
  const rejected = [];
  const seen = {};
  const devs = [];
  defaults.forEach(d => { if (devs.indexOf(d.dev) < 0) devs.push(d.dev); });
  devs.forEach(dev => {
    const gw = (defaults.filter(d => d.dev === dev && d.via !== null)[0] || {}).via;
    addresses.filter(a => a.dev === dev && a.scope === 'global').forEach(a => {
      const c = makeCidr(a.address, a.prefix);
      let reason = '';
      if (!isPrivateCidr(c)) reason = 'not an RFC 1918 private subnet';
      else if (c.prefix < MIN_PREFIX) reason = 'wider than /' + MIN_PREFIX;
      else if (c.prefix > MAX_AUTO_PREFIX) reason = 'narrower than /' + MAX_AUTO_PREFIX;
      if (reason) { rejected.push({cidr: c.cidr, dev: dev, reason: reason}); return; }
      if (seen[c.cidr]) return;
      seen[c.cidr] = true;
      let probe = gw !== undefined && gw !== a.address && contains(c, gw) ? gw : c.network + 1;
      if (probe === a.address) probe = c.network + 2;
      networks.push({network: c.network, prefix: c.prefix, cidr: c.cidr, dev: dev, probe: formatIPv4(probe), auto: true});
    });
  });
  return {networks: networks, rejected: rejected, interfaces: devs};
}

module.exports = {
  MIN_PREFIX, MAX_AUTO_PREFIX, parseIPv4, formatIPv4, parseCidr, makeCidr, contains,
  isPrivateAddress, isPrivateCidr, ruleTarget, compareCidr, validateException,
  parseAddresses, parseDefaults, detectLan
};
