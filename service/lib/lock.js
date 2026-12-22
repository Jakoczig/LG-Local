'use strict';
// Single-controller lock. Exactly one process (the daemon, or a root CLI
// command acting without it) may change routing, IPv6 or files at a time.
// The lock file is created atomically (link(2) of a fully written temp file)
// and records pid, role, boot id and the script path; a holder is only
// considered alive if that pid exists AND its command line still contains
// the recorded script (protects against pid reuse).
const fs = require('fs');
const path = require('path');

const fail = msg => { throw new Error(msg); };

function readHolder(file) {
  try {
    const h = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!h || !Number.isInteger(h.pid) || h.pid <= 0 || typeof h.script !== 'string' || typeof h.role !== 'string') return null;
    return h;
  } catch (e) { return null; }
}

function holderAlive(h, procRoot, bootId) {
  if (!h || h.bootId !== bootId) return false;
  try { process.kill(h.pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  try {
    const args = fs.readFileSync(procRoot + '/' + h.pid + '/cmdline', 'utf8').split('\0');
    // The command line keeps paths as typed; resolve relative ones against
    // the holder's own working directory before comparing.
    let cwd = null;
    try { cwd = fs.readlinkSync(procRoot + '/' + h.pid + '/cwd'); } catch (e) { /* unknown */ }
    return args.some(a => a === h.script || (cwd !== null && a !== '' && path.resolve(cwd, a) === h.script));
  } catch (e) { return false; }
}

// Returns {release(), holder} or throws (err.code === 'ELOCKED', err.holder).
function acquire(file, role, opts) {
  opts = opts || {};
  const procRoot = opts.procRoot || '/proc';
  const bootId = opts.bootId || 'unknown';
  const me = {pid: process.pid, role: role, bootId: bootId, script: opts.script || process.argv[1] || ''};
  const temp = file + '.' + process.pid + '.tmp';
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.unlinkSync(temp); } catch (e) { /* ignore */ }
    fs.writeFileSync(temp, JSON.stringify(me), {mode: 0o600, flag: 'wx'});
    try {
      fs.linkSync(temp, file);
      fs.unlinkSync(temp);
      return {release: () => release(file, me), holder: me};
    } catch (e) {
      fs.unlinkSync(temp);
      if (e.code !== 'EEXIST') throw e;
    }
    const h = readHolder(file);
    if (holderAlive(h, procRoot, bootId)) {
      const err = new Error('Another Local Mode controller is running (' + h.role + ', pid ' + h.pid + ').');
      err.code = 'ELOCKED';
      err.holder = h;
      throw err;
    }
    // Stale (dead holder, previous boot, or unreadable). Remove it only if it
    // is still the same file we judged stale.
    if (fs.existsSync(file) && JSON.stringify(h) === JSON.stringify(readHolder(file))) {
      try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  fail('Could not acquire the controller lock.');
}

function release(file, me) {
  const h = readHolder(file);
  if (h && h.pid === me.pid && h.script === me.script) {
    try { fs.unlinkSync(file); } catch (e) { /* ignore */ }
  }
}

function holder(file, procRoot, bootId) {
  const h = readHolder(file);
  return holderAlive(h, procRoot || '/proc', bootId || 'unknown') ? h : null;
}

module.exports = {acquire, holder, readHolder, holderAlive};
