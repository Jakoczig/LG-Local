'use strict';
// Persistent configuration and runtime state, both in the root-only
// directory. Runtime state is tagged with the kernel boot_id: it survives
// /run being cleared, but is ignored after a reboot (the kernel's rules and
// sysctls are gone then). All writes are atomic; all reads are validated.
const fs = require('fs');
const hosts = require('./hosts');
const net = require('./net');
const routing = require('./routing');
const {validSaved} = require('./ipv6');

const CONFIG_VERSION = 2;
const STATE_VERSION = 3;
const MAX_EXCEPTIONS = 16;
const BOOT_ID = /^[0-9a-zA-Z-]{1,64}$/;
const MODES = ['online', 'privacy', 'maintenance'];
const DEGRADED = ['rollback', 'release', 'reactivation', 'recovery'];
const fail = msg => { throw new Error(msg); };
const isObj = o => !!o && typeof o === 'object' && !Array.isArray(o);
const nonNeg = v => typeof v === 'number' && isFinite(v) && v >= 0;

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
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
  if (text.length > 262144) fail('File too large: ' + file);
  return JSON.parse(text);
}

// ---------------------------------------------------------------- config

function validateConfig(c) {
  if (!isObj(c)) fail('Invalid configuration');
  if (c.version !== CONFIG_VERSION) fail('Invalid configuration version');
  if (typeof c.bootPrivacy !== 'boolean') fail('Invalid configuration: bootPrivacy');
  if (!isObj(c.hosts)) fail('Invalid configuration: hosts');
  if (Object.keys(c.hosts).length > hosts.MAX_HOSTS) fail('Too many local host overrides');
  Object.keys(c.hosts).forEach(h => hosts.validateHost(h, c.hosts[h]));
  if (!isObj(c.lan) || typeof c.lan.auto !== 'boolean' || !Array.isArray(c.lan.exceptions)) fail('Invalid configuration: lan');
  if (c.lan.exceptions.length > MAX_EXCEPTIONS) fail('Too many LAN exceptions');
  c.lan.exceptions.forEach(x => { if (typeof x !== 'string' || net.validateException(x).cidr !== x) fail('Invalid LAN exception'); });
  if (new Set(c.lan.exceptions).size !== c.lan.exceptions.length) fail('Duplicate LAN exception');
  if (!Array.isArray(c.dropped) || c.dropped.length > 64 ||
      !c.dropped.every(d => isObj(d) && typeof d.host === 'string' && typeof d.ip === 'string' && typeof d.reason === 'string' &&
        d.host.length <= 300 && d.ip.length <= 64 && d.reason.length <= 300)) fail('Invalid configuration: dropped');
  return c;
}

function defaults() {
  return {version: CONFIG_VERSION, bootPrivacy: false, hosts: {}, lan: {auto: true, exceptions: []}, dropped: []};
}

// Keep valid legacy entries; record (never silently lose) the invalid ones.
function migrateHosts(raw, dropped) {
  const out = {};
  if (!isObj(raw)) return out;
  Object.keys(raw).slice(0, 256).forEach(h => {
    const ip = raw[h];
    try {
      hosts.validateHost(h, ip);
      if (Object.keys(out).length >= hosts.MAX_HOSTS) fail('too many overrides');
      out[h] = ip;
    } catch (e) {
      if (dropped.length < 64) dropped.push({host: String(h).slice(0, 300), ip: String(ip).slice(0, 64), reason: e.message.slice(0, 300)});
    }
  });
  return out;
}

// v1 (0.1.0): {bootPrivacy, hosts}. Missing file: adopt managed hosts lines so
// an upgrade never silently drops a user's override. A current-version file
// must be fully valid; a newer-version file is refused (no silent downgrade).
function loadConfig(file, hostsText) {
  const raw = readJSON(file, null);
  if (raw === null) {
    const c = defaults();
    if (hostsText) c.hosts = hosts.managedMappings(hostsText);
    return {config: validateConfig(c), migrated: Object.keys(c.hosts).length > 0};
  }
  if (!isObj(raw)) fail('Invalid configuration');
  if (typeof raw.version === 'number' && raw.version > CONFIG_VERSION) fail('Configuration was written by a newer Local Mode version; refusing to downgrade it.');
  if (raw.version === CONFIG_VERSION) {
    if (raw.dropped === undefined) raw.dropped = [];
    return {config: validateConfig(raw), migrated: false};
  }
  if (raw.version !== undefined) fail('Unknown configuration version');
  if (typeof raw.bootPrivacy !== 'boolean') fail('Invalid legacy configuration: bootPrivacy');
  const c = defaults();
  c.bootPrivacy = raw.bootPrivacy;
  c.hosts = migrateHosts(raw.hosts, c.dropped);
  return {config: validateConfig(c), migrated: true};
}

// ----------------------------------------------------------------- state

function initialState(c, boot, bootId) {
  return {version: STATE_VERSION, bootId: bootId, mode: boot && c.bootPrivacy ? 'privacy' : 'online', deadline: 0, owned: false,
    layout: 2, rules: [], ipv6: {}, v6Initialized: false, appMissingSince: 0, degraded: null};
}

function validateDegraded(d) {
  if (d === null) return;
  if (!isObj(d) || DEGRADED.indexOf(d.kind) < 0 || typeof d.error !== 'string' || d.error.length > 2000 ||
      !nonNeg(d.since) || !Number.isInteger(d.attempts) || d.attempts < 0 ||
      typeof d.ipv4Released !== 'boolean' || typeof d.ipv6Restored !== 'boolean') fail('Invalid runtime state: degraded');
}

function validateState(s) {
  if (!isObj(s)) fail('Invalid runtime state');
  if (s.version !== STATE_VERSION) fail('Invalid runtime state version');
  if (typeof s.bootId !== 'string' || !BOOT_ID.test(s.bootId)) fail('Invalid runtime state: bootId');
  if (MODES.indexOf(s.mode) < 0) fail('Invalid runtime state: mode');
  if (!nonNeg(s.deadline) || !nonNeg(s.appMissingSince)) fail('Invalid runtime state: timers');
  if (s.mode !== 'maintenance' && s.deadline !== 0) fail('Invalid runtime state: deadline');
  if (typeof s.owned !== 'boolean' || typeof s.v6Initialized !== 'boolean') fail('Invalid runtime state: flags');
  if (s.layout !== 1 && s.layout !== 2) fail('Invalid runtime state: layout');
  if (!Array.isArray(s.rules) || s.rules.length > 64) fail('Invalid runtime state: rules');
  const seen = {};
  s.rules.forEach(r => {
    if (!isObj(r) || !routing.isOwnedShape(r.pref, r.text) || seen[r.pref]) fail('Invalid runtime state: rule record');
    seen[r.pref] = true;
  });
  if (!validSaved(s.ipv6)) fail('Invalid runtime state: ipv6');
  if (!s.owned && (s.rules.length || Object.keys(s.ipv6).length)) fail('Invalid runtime state: records without ownership');
  validateDegraded(s.degraded);
  return s;
}

// Formats kept in /run by 0.1.0 and the first 0.2.0 development build. /run
// is cleared on reboot, so such a file always belongs to the current boot.
function migrateLegacyState(raw, bootId) {
  if (!isObj(raw) || MODES.indexOf(raw.mode) < 0 || typeof raw.owned !== 'boolean') fail('Invalid legacy runtime state');
  const s = {
    version: STATE_VERSION, bootId: bootId, mode: raw.mode,
    deadline: raw.mode === 'maintenance' && nonNeg(raw.deadline) ? raw.deadline : 0,
    owned: raw.owned, layout: raw.layout === 2 ? 2 : 1,
    rules: raw.layout === 2 && Array.isArray(raw.rules) ? raw.rules : [],
    ipv6: raw.ipv6 === undefined ? {} : raw.ipv6,
    v6Initialized: raw.v6Initialized === true,
    appMissingSince: nonNeg(raw.appMissingSince) ? raw.appMissingSince : 0,
    degraded: null
  };
  if (!s.owned) { s.rules = []; s.ipv6 = {}; s.v6Initialized = false; }
  return validateState(s);
}

// Where ownership records can be kept so that their presence PROVES they
// belong to the current boot:
//   'boot-id'  - root directory, tagged with the kernel boot_id;
//   'volatile' - no boot_id, but /run is RAM-backed (cleared by any reboot);
//   'none'     - neither: ownership cannot be established; activation refused.
function tracking(bootId, runVolatile) {
  if (bootId !== 'unknown') return 'boot-id';
  return runVolatile ? 'volatile' : 'none';
}

function loadFrom(file, c, boot, bootId, requireTag) {
  const raw = readJSON(file, null);
  if (raw === null) return null;
  if (isObj(raw) && typeof raw.version === 'number' && raw.version > STATE_VERSION) fail('Runtime state was written by a newer Local Mode version.');
  // A well-formed record that is not provably from this boot (another boot
  // id, or the placeholder "unknown") is never trusted; anything malformed
  // is invalid. Recovery acts on neither.
  if (requireTag && isObj(raw) && typeof raw.bootId === 'string' && BOOT_ID.test(raw.bootId) && (raw.bootId !== bootId || raw.bootId === 'unknown')) {
    return {state: initialState(c, boot, bootId), source: raw.bootId === 'unknown' ? 'unproven' : 'stale'};
  }
  const st = validateState(raw);
  if (st.bootId !== bootId) fail('Invalid runtime state: boot id');
  return {state: st, source: 'current'};
}

// Returns {state, source, file}. source: 'current', 'legacy' (migrated from
// an older /run format), 'stale' (previous boot), 'unproven' (cannot be tied
// to this boot) or 'fresh'. file: where to save (null when mode is 'none').
function loadState(paths, c, boot, bootId, runVolatile) {
  const mode = tracking(bootId, runVolatile);
  if (mode === 'boot-id') {
    const r = loadFrom(paths.state, c, boot, bootId, true);
    if (r) return Object.assign(r, {file: paths.state});
  } else if (mode === 'volatile') {
    const r = loadFrom(paths.volatileState, c, boot, bootId, false);
    if (r) return Object.assign(r, {file: paths.volatileState});
  }
  const file = mode === 'boot-id' ? paths.state : mode === 'volatile' ? paths.volatileState : null;
  // Older builds kept state in /run. That only proves "this boot" if /run is
  // RAM-backed; otherwise the file is not trusted.
  const legacy = paths.legacyState ? readJSON(paths.legacyState, null) : null;
  if (legacy !== null) {
    if (runVolatile && file) return {state: migrateLegacyState(legacy, bootId), source: 'legacy', file: file};
    return {state: initialState(c, boot, bootId), source: 'unproven', file: file};
  }
  if (mode === 'boot-id' && readJSON(paths.volatileState, null) !== null) return {state: initialState(c, boot, bootId), source: 'unproven', file: file};
  return {state: initialState(c, boot, bootId), source: 'fresh', file: file};
}

// Is `dir` on a RAM-backed filesystem (per /proc/mounts)? Unknown -> false.
function isVolatile(dir, mountsFile) {
  let text;
  try { text = fs.readFileSync(mountsFile, 'utf8'); } catch (e) { return false; }
  let best = null;
  text.split('\n').forEach(line => {
    const f = line.split(' ');
    if (f.length < 3) return;
    const mp = f[1].replace(/\\([0-7]{3})/g, (m, o) => String.fromCharCode(parseInt(o, 8)));
    const within = mp === '/' || dir === mp || dir.indexOf(mp + '/') === 0;
    if (within && (!best || mp.length >= best.mp.length)) best = {mp: mp, type: f[2]};
  });
  return !!best && (best.type === 'tmpfs' || best.type === 'ramfs');
}

module.exports = {CONFIG_VERSION, STATE_VERSION, MAX_EXCEPTIONS, DEGRADED, secureDir, atomicJSON, readJSON, validateConfig, validateState, tracking, isVolatile,
  defaults, loadConfig, loadState, initialState, migrateLegacyState};
