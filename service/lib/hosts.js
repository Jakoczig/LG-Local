'use strict';
// Hostname overrides for the system hosts table and the Native Jelly jail.
// Unowned lines (including Homebrew's update-protection entries) are always
// preserved; conflicting unmanaged entries cause a refusal, never an overwrite.
const fs = require('fs');
const net = require('./net');

const MARK = '# localmode-managed';
const MAX_HOSTS = 32;
// Only this confirmed native app jail is synchronized; not arbitrary paths.
const JAILS = ['com.sostk.nativejelly'];
// Never redirect LG platform/update domains: that is Homebrew's territory.
const RESERVED = ['localhost', 'lge.com', 'lgtvsdp.com', 'lgappstv.com', 'lgsmartad.com', 'webosbrew.org'];
const fail = msg => { throw new Error(msg); };

function validateHost(host, address) {
  if (typeof host !== 'string' || host.length > 253 ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host) ||
      host.split('.').some(s => s.length > 63)) fail('Enter a lowercase fully qualified hostname.');
  if (RESERVED.some(r => host === r || host.endsWith('.' + r))) fail('This hostname is reserved and cannot be overridden.');
  const n = net.parseIPv4(address);
  if (n === null || !net.isPrivateAddress(n) || (n & 255) === 0 || (n & 255) === 255) {
    fail('Use a private LAN IPv4 address (10.x, 172.16-31.x or 192.168.x, not ending in .0 or .255).');
  }
}

function ownLine(line) { return line.trim().endsWith(MARK); }

function fieldsOf(line) { return line.split('#')[0].trim().split(/\s+/).filter(Boolean); }

function transformHosts(original, mappings) {
  const lines = original.split('\n').filter(line => !ownLine(line));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  Object.keys(mappings).sort().forEach(host => {
    const address = mappings[host];
    validateHost(host, address);
    let same = false;
    lines.forEach(line => {
      const f = fieldsOf(line);
      if (f.slice(1).some(v => v.toLowerCase() === host)) {
        if (f[0] !== address) fail('Conflicting unmanaged hosts entry for ' + host + ' (' + f[0] + ').');
        same = true;
      }
    });
    if (!same) lines.push(address + ' ' + host + ' ' + MARK);
  });
  return lines.join('\n') + '\n';
}

function cleanOwned(text) {
  return text.split('\n').filter(line => !ownLine(line)).join('\n');
}

// Recover managed mappings from an existing hosts file (v0.1.0 upgrade with
// no saved configuration). Invalid lines are ignored, never trusted.
function managedMappings(text) {
  const out = {};
  String(text).split('\n').filter(ownLine).forEach(line => {
    const f = fieldsOf(line);
    if (f.length !== 2) return;
    try { validateHost(f[1], f[0]); out[f[1]] = f[0]; } catch (e) { /* ignore */ }
  });
  return out;
}

function readFd(fd) {
  const s = fs.fstatSync(fd);
  if (!s.isFile() || s.size > 131072 || s.nlink !== 1) fail('Unsafe hosts file');
  return fs.readFileSync(fd, 'utf8');
}

function writeFd(fd, text) {
  const b = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < b.length) {
    const n = fs.writeSync(fd, b, offset, b.length - offset, offset);
    if (n <= 0) fail('Short hosts write');
    offset += n;
  }
  fs.ftruncateSync(fd, b.length);
  fs.fsyncSync(fd);
}

// In-place update (the system file may be a Homebrew bind mount; never replace it).
function updateRegular(file, mappings, clean, baseline) {
  const F = fs.constants;
  const empty = clean || Object.keys(mappings).length === 0;
  let fd;
  try { fd = fs.openSync(file, F.O_RDWR | F.O_NOFOLLOW); } catch (e) {
    if (e.code !== 'ENOENT' || baseline === undefined || empty) throw e;
    const fresh = transformHosts(baseline, mappings);
    fd = fs.openSync(file, F.O_WRONLY | F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW, 0o644);
    try { writeFd(fd, fresh); } finally { fs.closeSync(fd); }
    return;
  }
  try {
    const prev = readFd(fd);
    if (!prev.trim() && baseline === undefined) fail('System hosts file is unexpectedly empty');
    const next = empty ? cleanOwned(prev) : transformHosts(prev, mappings);
    if (prev !== next) writeFd(fd, next);
  } finally { fs.closeSync(fd); }
}

function dirFd(name) {
  return fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
}

// Directory descriptors anchor each path component; symlinks are refused.
function jailSync(jailRoot, jail, mappings, clean, baseline) {
  const fds = [];
  try {
    fds.push(dirFd(jailRoot));
    fds.push(dirFd('/proc/self/fd/' + fds[0] + '/' + jail));
    fds.push(dirFd('/proc/self/fd/' + fds[1] + '/etc'));
    updateRegular('/proc/self/fd/' + fds[2] + '/hosts', mappings, clean, baseline);
  } catch (e) { if (e.code !== 'ENOENT') throw e; } finally {
    for (let i = fds.length - 1; i >= 0; i--) fs.closeSync(fds[i]);
  }
}

const READ_ONLY_HOSTS = 'The system hosts file is read-only on this TV, so hostname overrides cannot be applied. ' +
  'Enabling the Homebrew Channel option "Block system updates" may provide the required writable hosts file ' +
  '(Local Mode does not change Homebrew settings). Privacy protection itself is not affected.';

function hostSync(paths, mappings, clean) {
  try { updateRegular(paths.hosts, mappings, clean); } catch (e) {
    if (e.code !== 'EROFS') throw e;
    // Nothing can have been written to a read-only file, so a removal has
    // nothing to do there; the jail is still cleaned below.
    if (!(clean || Object.keys(mappings).length === 0)) { const r = new Error(READ_ONLY_HOSTS); r.code = 'EROFS'; throw r; }
  }
  const base = fs.readFileSync(paths.hosts, 'utf8');
  JAILS.forEach(j => jailSync(paths.jailRoot, j, mappings, clean, base));
}

module.exports = {MARK, MAX_HOSTS, JAILS, RESERVED, READ_ONLY_HOSTS, validateHost, transformHosts, cleanOwned, managedMappings, updateRegular, jailSync, hostSync};
