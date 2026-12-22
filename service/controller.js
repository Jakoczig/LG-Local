'use strict';
// Local Mode controller: root-only daemon on a local Unix socket (no network
// listener) plus a small root CLI for recovery, uninstall, LAN exceptions,
// installation and compatibility reports.
const fs = require('fs');
const net = require('net');
const cp = require('child_process');
const store = require('./lib/store');
const lock = require('./lib/lock');
const {createSystem, VERSION} = require('./lib/system');
const {createController, ReleaseError} = require('./lib/engine');

const UNIT = 'localmode-controller.service';
const TICK_MS = 5000;
const fail = msg => { throw new Error(msg); };

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function lockOpts(sys) {
  return {procRoot: sys.paths.proc, bootId: sys.bootId(), script: process.argv[1] || ''};
}

// ------------------------------------------------------------------ daemon

function serve(sys, opts) {
  opts = opts || {};
  const p = sys.paths;
  if (!sys.isRoot()) fail('Root required.');
  store.secureDir(p.root, sys.requireRootOwnership);
  store.secureDir(p.run, sys.requireRootOwnership);
  let held;
  try { held = lock.acquire(p.lock, 'daemon', lockOpts(sys)); } catch (e) {
    if (e.code !== 'ELOCKED') throw e;
    // Exactly one controller. Exit cleanly so systemd does not loop.
    console.error(e.message + ' Not starting a second one.');
    if (opts.onLocked) opts.onLocked(e);
    process.exitCode = 0;
    return null;
  }
  let ctl;
  try { ctl = createController(sys, {boot: true, persistMigration: true}); } catch (e) { held.release(); throw e; }
  let server = null;
  let timer = null;
  let monitor = null;
  let debounce = null;
  let stopping = false;

  function shutdown(code) {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    clearTimeout(debounce);
    if (monitor) { try { monitor.kill(); } catch (e) { /* ignore */ } }
    // Owned rules intentionally remain: stopping the daemon fails closed.
    // Use `recover` to restore normal networking.
    if (server) server.close();
    try { fs.unlinkSync(p.sock); } catch (e) { /* ignore */ }
    held.release();
    process.exit(code);
  }

  function tick() {
    if (stopping) return;
    let r = 'ok';
    try { r = ctl.tick(); } catch (e) { console.error('tick: ' + e.message); }
    if (r === 'exit') shutdown(0);
  }

  // React to Wi-Fi/Ethernet/DHCP changes immediately; polling remains the fallback.
  function watch() {
    if (stopping) return;
    try {
      monitor = cp.spawn(p.ip, ['-4', 'monitor', 'address', 'route'], {stdio: ['ignore', 'pipe', 'ignore'], env: {PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C'}});
    } catch (e) { setTimeout(watch, 30000); return; }
    monitor.stdout.on('data', () => {
      clearTimeout(debounce);
      debounce = setTimeout(tick, 400);
    });
    monitor.on('error', () => {});
    monitor.on('exit', () => { monitor = null; if (!stopping) setTimeout(watch, 30000); });
  }

  // We hold the lock, so any existing socket file is stale.
  try {
    const x = fs.lstatSync(p.sock);
    if (!x.isSocket()) fail('Unexpected control path');
    fs.unlinkSync(p.sock);
  } catch (e) { if (e.code !== 'ENOENT') { held.release(); throw e; } }

  server = net.createServer(socket => {
    socket.setTimeout(20000);
    socket.setEncoding('utf8');
    let buf = '';
    let done = false;
    socket.on('error', () => {});
    socket.on('timeout', () => socket.destroy());
    socket.on('data', chunk => {
      if (done) return;
      buf += chunk;
      if (buf.length > 8192) { socket.destroy(); return; }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      done = true;
      let reply;
      try { reply = ctl.handle(JSON.parse(buf.slice(0, nl))); } catch (e) { reply = {returnValue: false, errorText: e.message}; }
      socket.end(JSON.stringify(reply) + '\n');
    });
  });
  const old = process.umask(0o077);
  server.listen(p.sock, () => {
    process.umask(old);
    fs.chmodSync(p.sock, 0o600);
    tick();
    if (opts.monitor !== false) watch();
    if (opts.onReady) opts.onReady();
  });
  timer = setInterval(tick, opts.tickMs || TICK_MS);
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  return {shutdown: shutdown};
}

// ------------------------------------------------------------------ client

// cb(err, reply). err.kind: 'absent' (no daemon listening), 'timeout',
// 'closed', 'invalid' or 'error'. Only 'absent' proves there is no daemon.
function request(sys, req, cb, timeoutMs) {
  let buf = '';
  let finished = false;
  const sock = net.createConnection(sys.paths.sock);
  const finish = (kind, message, r) => {
    if (finished) return;
    finished = true;
    sock.destroy();
    if (!kind) { cb(null, r); return; }
    const e = new Error(message);
    e.kind = kind;
    cb(e);
  };
  sock.setEncoding('utf8');
  sock.setTimeout(timeoutMs || sys.requestTimeoutMs || 20000);
  sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'));
  sock.on('data', d => {
    buf += d;
    if (buf.length > 1048576) { finish('invalid', 'Controller reply too large'); return; }
    const nl = buf.indexOf('\n');
    if (nl >= 0) { try { finish(null, '', JSON.parse(buf.slice(0, nl))); } catch (e) { finish('invalid', 'Invalid controller reply'); } }
  });
  sock.on('error', e => finish(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'absent' : 'error', 'Controller unavailable: ' + e.message));
  sock.on('timeout', () => finish('timeout', 'Controller timed out; it may still be working. Not falling back to direct changes.'));
  sock.on('end', () => finish('closed', 'Controller closed the connection'));
}

// ---------------------------------------------------------------- commands

// Ask systemd to stop the unit. The result is only advisory: termination is
// established independently (lock + socket) before anything is changed.
function stopDaemon(sys) {
  const r = sys.cmd(sys.paths.systemctl, ['stop', UNIT]);
  if (r.ok) return '';
  return r.error ? 'systemctl could not be run (' + r.error.message + ')' : 'systemctl stop failed (' + (r.err || 'unknown error') + ')';
}

// cb('absent' | 'listening' | 'unknown'): is anything answering on the
// control socket? Only ENOENT/ECONNREFUSED prove that nothing is.
function probeSocket(sys, cb) {
  let done = false;
  const finish = v => { if (!done) { done = true; sock.destroy(); cb(v); } };
  const sock = net.createConnection(sys.paths.sock);
  sock.setTimeout(3000);
  sock.on('connect', () => finish('listening'));
  sock.on('error', e => finish(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'absent' : 'unknown'));
  sock.on('timeout', () => finish('unknown'));
}

// Exclusive lock for a root CLI operation. A daemon started outside systemd
// (which `systemctl stop` cannot reach) is asked to stop when `stopDaemons`.
function lockForCli(sys, role, stopDaemons) {
  const o = lockOpts(sys);
  for (let i = 0; i < 2; i++) {
    try { return lock.acquire(sys.paths.lock, role, o); } catch (e) {
      if (e.code !== 'ELOCKED' || !stopDaemons || e.holder.role !== 'daemon' || i > 0) throw e;
      try { process.kill(e.holder.pid, 'SIGTERM'); } catch (k) { /* gone */ }
      for (let t = 0; t < 50 && lock.holder(sys.paths.lock, o.procRoot, o.bootId); t++) sleepMs(100);
    }
  }
  fail('Could not acquire the controller lock.');
}

function purge(sys) {
  const {rmTree} = require('./lib/install');
  const p = sys.paths;
  ['controller.js', 'boot.sh', 'node-path', 'config.json', 'state.json', 'current', 'releases', 'lib'].forEach(f => {
    try { rmTree(p.root + '/' + f); } catch (e) { /* ignore */ }
  });
  try { fs.rmdirSync(p.root); } catch (e) { console.log('Left ' + p.root + ' in place (not empty).'); }
}

const USAGE = 'Usage: controller.js daemon | status | recover | uninstall [--purge] | report | selftest [config]\n' +
  '       controller.js lan list | lan add <cidr> | lan remove <cidr> | lan auto on|off\n' +
  '       controller.js install <service-dir> <node>   (used by setup.sh)';

function lanRequest(args) {
  const verb = args[0];
  const arg = args[1];
  if (verb === 'list' || verb === undefined) return {action: 'status'};
  if (verb === 'add') return {action: 'lanAdd', cidr: arg};
  if (verb === 'remove') return {action: 'lanRemove', cidr: arg};
  if (verb === 'auto' && (arg === 'on' || arg === 'off')) return {action: 'lanAuto', enabled: arg === 'on'};
  fail(USAGE);
}

function printLan(st) {
  console.log('Automatic detection: ' + (st.lan.auto ? 'on' : 'off'));
  st.lan.networks.forEach(n => console.log('  ' + n.cidr + (n.auto ? ' (detected on ' + n.dev + ')' : ' (exception)') + (n.ok ? '' : ' - not reachable')));
  st.lan.rejected.forEach(n => console.log('  rejected ' + n.cidr + ' on ' + n.dev + ': ' + n.reason));
  console.log('Exceptions: ' + (st.lan.exceptions.join(', ') || 'none'));
}

function recoverCommand(sys, cmd, argv, done) {
  store.secureDir(sys.paths.root, sys.requireRootOwnership);
  store.secureDir(sys.paths.run, sys.requireRootOwnership);
  const stopProblem = stopDaemon(sys);
  // Also stops a lock-holding daemon that systemd does not manage; fails if
  // any holder is alive or its state is uncertain.
  const held = lockForCli(sys, cmd, true);
  probeSocket(sys, sockState => {
    try {
      if (sockState !== 'absent') {
        // Something (for example a controller without lock support) still
        // answers, or we cannot tell: never act alongside it.
        process.exitCode = 1;
        console.error('A Local Mode controller may still be running (control socket ' + sockState + ')' +
          (stopProblem ? '; ' + stopProblem : '') + '. Nothing was changed. Stop it first, or restart the TV.');
        return;
      }
      const ctl = createController(sys, {recovery: true});
      let notes;
      try { notes = cmd === 'recover' ? ctl.recover(false) : ctl.uninstall(false); } catch (e) {
        if (!(e instanceof ReleaseError)) throw e;
        console.error('Recovery INCOMPLETE. The TV is in a degraded state: ' + e.message);
        console.error('Startup protection is off. Restarting the TV restores firmware network defaults.');
        process.exitCode = 2;
        return;
      }
      console.log(cmd === 'recover'
        ? 'Local Mode released; startup protection disabled. Hostname overrides retained.'
        : 'Local Mode released; startup protection and managed hostname overrides removed.');
      notes.forEach(n => console.log(n));
      if (cmd === 'uninstall' && argv[1] === '--purge') purge(sys);
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    } finally {
      held.release();
      if (done) done();
    }
  });
}

function main(argv, sys, opts) {
  sys = sys || createSystem();
  const cmd = argv[0];
  if (cmd === 'selftest') {
    // Used before switching to new code: loads every module and validates
    // the existing configuration without changing anything.
    require('./lib/install');
    require('./lib/capabilities');
    store.loadConfig(argv[1] || sys.paths.config, '');
    console.log('Local Mode controller ' + VERSION + ' OK');
    return;
  }
  if (!sys.isRoot()) fail('Root required.');
  if (cmd === 'daemon') { serve(sys); return; }
  if (cmd === 'install') {
    if (!argv[1] || !argv[2]) fail(USAGE);
    store.secureDir(sys.paths.run, sys.requireRootOwnership);
    const held = lockForCli(sys, 'install', false);
    try {
      const r = require('./lib/install').install({src: argv[1], node: argv[2], root: sys.paths.root, version: VERSION, requireRoot: sys.requireRootOwnership});
      console.log('Installed release ' + r.release + (r.previous ? ' (previous: ' + r.previous + ')' : ''));
    } finally { held.release(); }
    return;
  }
  if (cmd === 'status' || cmd === 'lan') {
    const req = cmd === 'status' ? {action: 'status'} : lanRequest(argv.slice(1));
    request(sys, req, (err, r) => {
      let out = r;
      if (err) {
        // Only a provably absent daemon allows acting directly; a timeout
        // means a controller may still be working, so never race it.
        if (cmd === 'status' || err.kind !== 'absent') { console.error(err.message); process.exitCode = 1; return; }
        let held;
        try {
          store.secureDir(sys.paths.root, sys.requireRootOwnership); store.secureDir(sys.paths.run, sys.requireRootOwnership);
          held = lockForCli(sys, 'cli', false);
          out = createController(sys, {persistMigration: true}).handle(req);
        } catch (e) { console.error(e.message); process.exitCode = 1; return; } finally { if (held) held.release(); }
      }
      if (!out.returnValue) { console.error(out.errorText); process.exitCode = 1; return; }
      if (cmd === 'lan') printLan(out); else console.log(JSON.stringify(out, null, 2));
    });
    return;
  }
  if (cmd === 'recover' || cmd === 'uninstall') { recoverCommand(sys, cmd, argv, opts && opts.done); return; }
  if (cmd === 'report') {
    store.secureDir(sys.paths.run, sys.requireRootOwnership);
    console.log(JSON.stringify(createController(sys).report(), null, 2));
    return;
  }
  fail(USAGE);
}

function cli(argv) {
  try { main(argv); } catch (e) { console.error(e.message); process.exit(1); }
}

if (require.main === module) cli(process.argv.slice(2));
module.exports = {main, cli, serve, request, lanRequest, lockForCli, probeSocket};
