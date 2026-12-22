'use strict';
// The only place that spawns processes. Fixed absolute binaries, argv arrays,
// no shell, minimal environment. Tests substitute a simulated system.
const fs = require('fs');
const cp = require('child_process');

const APP_ID = 'org.localmode.tv';
const VERSION = '0.2.0';

const DEFAULT_PATHS = {
  root: '/var/lib/webosbrew/localmode',
  run: '/run/localmode',
  appInfo: '/media/developer/apps/usr/palm/applications/' + APP_ID + '/appinfo.json',
  hook: '/var/lib/webosbrew/init.d/55-localmode',
  hosts: '/etc/hosts',
  jailRoot: '/var/palm/jail',
  v6Root: '/proc/sys/net/ipv6/conf',
  ip: '/usr/sbin/ip',
  systemctl: 'systemctl',
  lunaSend: '/usr/bin/luna-send',
  uptime: '/proc/uptime',
  osRelease: '/proc/sys/kernel/osrelease',
  iptablesNames: '/proc/net/ip_tables_names',
  bootId: '/proc/sys/kernel/random/boot_id',
  mounts: '/proc/mounts',
  proc: '/proc'
};

function derive(paths) {
  const p = Object.assign({}, DEFAULT_PATHS, paths || {});
  p.sock = p.sock || p.run + '/control.sock';
  p.boot = p.boot || p.root + '/boot.sh';
  p.config = p.config || p.root + '/config.json';
  // Runtime ownership records live only in a RAM-backed /run (see
  // store.tracking). Earlier builds used these other locations; they are
  // never trusted (root) or migrated once (/run).
  p.volatileState = p.volatileState || p.run + '/state.volatile.json';
  p.state = p.state || p.root + '/state.json';
  p.legacyState = p.legacyState || p.run + '/state.json';
  p.lock = p.lock || p.run + '/controller.lock';
  return p;
}

const ENV = {PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C', LANG: 'C'};

// Kernel boot identifier, or 'unknown' if unavailable. Recorded for
// diagnosis and as an extra mismatch check only: it is never proof of the
// current boot (it does not change across reboots on the LG B6).
function readBootId(file) {
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-zA-Z-]{1,64}$/.test(v) ? v : 'unknown';
  } catch (e) { return 'unknown'; }
}

function createSystem(paths) {
  const p = derive(paths);
  function cmd(file, args) {
    const r = cp.spawnSync(file, args, {encoding: 'utf8', env: ENV, timeout: 6000, maxBuffer: 1024 * 1024});
    return {ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), error: r.error};
  }
  function run(file, args) {
    const r = cmd(file, args);
    if (!r.ok) throw new Error(file + ' ' + args.join(' ') + ': ' + (r.err || r.error || 'failed'));
    return r.out;
  }
  return {
    paths: p,
    cmd: cmd,
    run: run,
    clock: () => Math.floor(Number(fs.readFileSync(p.uptime, 'utf8').split(' ')[0])),
    isRoot: () => typeof process.getuid === 'function' && process.getuid() === 0,
    bootId: () => readBootId(p.bootId),
    requireRootOwnership: true
  };
}

module.exports = {APP_ID, VERSION, DEFAULT_PATHS, derive, createSystem, readBootId};
