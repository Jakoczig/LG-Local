'use strict';
// Persistent configuration (root-only directory) and runtime state (/run,
// discarded on reboot). Writes are atomic.
const fs = require('fs');
const hosts = require('./hosts');
const net = require('./net');

const CONFIG_VERSION = 2;
const MAX_EXCEPTIONS = 16;
const MODES = ['online', 'privacy', 'maintenance'];
const fail = msg => { throw new Error(msg); };

function secureDir(dir, requireRoot) {
  try { fs.mkdirSync(dir, {mode: 0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || (s.mode & 0o077) || (requireRoot && s.uid !== 0)) fail('Unsafe directory: ' + dir);
}

function atomicJSON(file, data) {
  const temp = file + '.tmp.' + process.pid;
  try { fs.unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeSync(fd, JSON.stringify(data, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

function validateConfig(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) fail('Invalid configuration');
  if (typeof c.bootPrivacy !== 'boolean') fail('Invalid configuration: bootPrivacy');
  if (!c.hosts || typeof c.hosts !== 'object' || Array.isArray(c.hosts)) fail('Invalid configuration: hosts');
  if (Object.keys(c.hosts).length > hosts.MAX_HOSTS) fail('Too many local host overrides');
  Object.keys(c.hosts).forEach(h => hosts.validateHost(h, c.hosts[h]));
  if (!c.lan || typeof c.lan.auto !== 'boolean' || !Array.isArray(c.lan.exceptions)) fail('Invalid configuration: lan');
  if (c.lan.exceptions.length > MAX_EXCEPTIONS) fail('Too many LAN exceptions');
  c.lan.exceptions.forEach(x => net.validateException(x));
  return c;
}

function defaults() {
  return {version: CONFIG_VERSION, bootPrivacy: false, hosts: {}, lan: {auto: true, exceptions: []}};
}

// v1 (0.1.0): {bootPrivacy, hosts}. Missing file: adopt managed hosts lines so
// an upgrade never silently drops a user's override.
function loadConfig(file, hostsText) {
  const raw = readJSON(file, null);
  let c;
  let migrated = false;
  if (raw === null) {
    c = defaults();
    if (hostsText) c.hosts = hosts.managedMappings(hostsText);
    migrated = Object.keys(c.hosts).length > 0;
  } else {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Invalid configuration');
    c = {
      version: CONFIG_VERSION,
      bootPrivacy: raw.bootPrivacy,
      hosts: raw.hosts,
      lan: raw.lan === undefined ? {auto: true, exceptions: []} : raw.lan
    };
    migrated = raw.version !== CONFIG_VERSION;
  }
  return {config: validateConfig(c), migrated: migrated};
}

function initialState(c, boot) {
  return {version: 2, mode: boot && c.bootPrivacy ? 'privacy' : 'online', deadline: 0, owned: false, layout: 2, rules: [], ipv6: {}, v6Initialized: false, appMissingSince: 0};
}

function loadState(file, c, boot) {
  const s = readJSON(file, null);
  if (s === null) return initialState(c, boot);
  if (!s || typeof s !== 'object' || MODES.indexOf(s.mode) < 0 || typeof s.owned !== 'boolean') fail('Invalid runtime state; run recovery.');
  if (!s.ipv6 || typeof s.ipv6 !== 'object') s.ipv6 = {};
  if (!Array.isArray(s.rules)) s.rules = [];
  if (typeof s.deadline !== 'number') s.deadline = 0;
  if (typeof s.appMissingSince !== 'number') s.appMissingSince = 0;
  return s;
}

module.exports = {CONFIG_VERSION, MAX_EXCEPTIONS, secureDir, atomicJSON, readJSON, validateConfig, defaults, loadConfig, loadState, initialState};
