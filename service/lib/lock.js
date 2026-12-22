'use strict';
// Single-controller lock. Exactly one process (the daemon, or a root CLI
// command acting without it) may change routing, IPv6 or files at a time.
//
// Acquisition: link(2) of a fully written temp file onto the lock path (atomic,
// fails if it exists).
//
// Liveness is judged conservatively: a holder is considered DEAD only when
// that is provable (no such pid, the pid now belongs to a process with a
// different start time, or a different *known* boot). Anything uncertain -
// unreadable /proc data, an unparsable lock file, unknown boot ids - counts
// as alive, and the caller gets a clear error instead of a second controller.
//
// Stale takeover: the contender first creates an exclusive "reaper" hard
// link to the lock's inode (link(2) fails if another reaper exists) and checks
// that it is the very inode it judged dead. While the reaper exists no one
// else can replace the lock (normal acquisition needs the lock absent; other
// takeovers need the reaper), so unlinking the stale lock cannot remove a
// fresh one. Two simultaneous takeovers therefore cannot both succeed.
const fs = require('fs');

const REAPER_STALE_SECONDS = 30;
const fail = msg => { throw new Error(msg); };
const lockedError = (msg, holder) => { const e = new Error(msg); e.code = 'ELOCKED'; e.holder = holder; return e; };

// Field 22 of /proc/<pid>/stat: start time in clock ticks since boot. Parsed
// after the last ')' because the command name may contain spaces/parens.
function startTime(procRoot, pid) {
  const text = fs.readFileSync(procRoot + '/' + pid + '/stat', 'utf8');
  const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
  const v = rest[19];
  if (!/^\d+$/.test(v || '')) fail('unparsable stat');
  return v;
}

function selfStart(procRoot) {
  try { return startTime(procRoot, process.pid); } catch (e) { return null; }
}

function parseHolder(text) {
  try {
    const h = JSON.parse(text);
    if (!h || !Number.isInteger(h.pid) || h.pid <= 0 || typeof h.role !== 'string' || typeof h.bootId !== 'string' ||
        (h.start !== null && typeof h.start !== 'string')) return null;
    return h;
  } catch (e) { return null; }
}

function readHolder(file) {
  try { return parseHolder(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

// 'dead' (provably), or 'alive' (running or uncertain).
function holderState(h, procRoot, bootId) {
  if (!h) return 'alive';
  if (h.bootId !== 'unknown' && bootId !== 'unknown' && h.bootId !== bootId) return 'dead';
  try { process.kill(h.pid, 0); } catch (e) {
    if (e.code === 'ESRCH') return 'dead';
    if (e.code !== 'EPERM') return 'alive';
  }
  let st;
  try { st = startTime(procRoot, h.pid); } catch (e) {
    // The pid existed a moment ago. A missing /proc entry is proof of death
    // only if the pid is now gone too (otherwise /proc may be unavailable).
    if (e.code === 'ENOENT' || e.code === 'ESRCH') {
      try { process.kill(h.pid, 0); } catch (k) { if (k.code === 'ESRCH') return 'dead'; }
    }
    return 'alive';
  }
  if (h.start !== null && h.start !== st) return 'dead'; // pid reused by another process
  return 'alive';
}

function holderAlive(h, procRoot, bootId) {
  return holderState(h, procRoot || '/proc', bootId || 'unknown') === 'alive';
}

function inode(file) {
  try { return fs.lstatSync(file).ino; } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

// Exclusively remove a lock judged dead (identified by inode). Returns true
// when the stale lock is gone; false when the lock changed meanwhile (the
// caller retries). Throws ELOCKED while another takeover is in progress.
function reap(file, staleIno) {
  const reaper = file + '.reaper';
  try { fs.linkSync(file, reaper); } catch (e) {
    if (e.code === 'ENOENT') return false; // lock vanished: retry normal acquisition
    if (e.code !== 'EEXIST') throw e;
    // Another takeover is in progress - or a reaper died within its few
    // system calls. Its owner cannot be identified, so it is never removed
    // automatically; an old one is reported with instructions.
    let age = 0;
    try { age = (Date.now() - fs.lstatSync(reaper).ctimeMs) / 1000; } catch (r) { return false; }
    if (age > REAPER_STALE_SECONDS) {
      throw lockedError('An interrupted lock takeover left ' + reaper + '. Make sure no Local Mode controller is running, remove that file, or restart the TV.', null);
    }
    throw lockedError('Another process is taking over the Local Mode lock; try again.', null);
  }
  try {
    if (inode(reaper) !== staleIno) return false; // lock was replaced before we linked
    // We hold the reaper and the lock is still the dead inode: no one else can
    // replace it now, so this unlink cannot remove a live lock.
    fs.unlinkSync(file);
    return true;
  } finally {
    try { fs.unlinkSync(reaper); } catch (e) { /* ignore */ }
  }
}

// Returns {release(), holder} or throws (err.code === 'ELOCKED', err.holder).
function acquire(file, role, opts) {
  opts = opts || {};
  const procRoot = opts.procRoot || '/proc';
  const bootId = opts.bootId || 'unknown';
  const me = {pid: process.pid, role: role, bootId: bootId, start: selfStart(procRoot), script: opts.script || process.argv[1] || ''};
  const temp = file + '.' + process.pid + '.tmp';
  for (let attempt = 0; attempt < 5; attempt++) {
    try { fs.unlinkSync(temp); } catch (e) { /* ignore */ }
    fs.writeFileSync(temp, JSON.stringify(me), {mode: 0o600, flag: 'wx'});
    let linked = false;
    try { fs.linkSync(temp, file); linked = true; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    } finally { try { fs.unlinkSync(temp); } catch (e) { /* ignore */ } }
    if (linked) return {release: () => release(file, me), holder: me};
    // Read content and inode from the same open file.
    let h = null;
    let ino = null;
    try {
      const fd = fs.openSync(file, 'r');
      try { ino = fs.fstatSync(fd).ino; h = parseHolder(fs.readFileSync(fd, 'utf8')); } finally { fs.closeSync(fd); }
    } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (!h) throw lockedError('The Local Mode lock file ' + file + ' is unreadable; ownership is uncertain. Make sure no controller is running, then remove it or restart the TV.', null);
    if (holderState(h, procRoot, bootId) !== 'dead') {
      throw lockedError('Another Local Mode controller is running (' + h.role + ', pid ' + h.pid + ').', h);
    }
    reap(file, ino);
  }
  fail('Could not acquire the controller lock.');
}

function release(file, me) {
  const h = readHolder(file);
  if (h && h.pid === me.pid && h.start === me.start && h.role === me.role) {
    try { fs.unlinkSync(file); } catch (e) { /* ignore */ }
  }
}

function holder(file, procRoot, bootId) {
  const h = readHolder(file);
  return h && holderAlive(h, procRoot, bootId) ? h : null;
}

module.exports = {acquire, holder, readHolder, holderAlive, holderState, reap, startTime, REAPER_STALE_SECONDS};
