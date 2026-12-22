'use strict';
// Local Mode controller: root-only daemon on a local Unix socket (no network
// listener) plus a small root CLI for recovery, uninstall, LAN exceptions and
// compatibility reports.
const fs = require('fs');
const net = require('net');
const cp = require('child_process');
const store = require('./lib/store');
const {createSystem, VERSION} = require('./lib/system');
const {createController} = require('./lib/engine');

const UNIT = 'localmode-controller.service';
const TICK_MS = 5000;
const fail = msg => { throw new Error(msg); };

function serve(sys, opts) {
  opts = opts || {};
  const p = sys.paths;
  if (!sys.isRoot()) fail('Root required.');
  store.secureDir(p.root, sys.requireRootOwnership);
  store.secureDir(p.run, sys.requireRootOwnership);
  const ctl = createController(sys, {boot: true, persistMigration: true});
  let server = null;
  let timer = null;
  let monitor = null;
  let debounce = null;
  let stopping = false;

  function shutdown(code) {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    if (monitor) { try { monitor.kill(); } catch (e) { /* ignore */ } }
    // Owned rules intentionally remain: stopping the daemon fails closed.
    // Use `recover` to restore normal networking.
    if (server) server.close();
    try { fs.unlinkSync(p.sock); } catch (e) { /* ignore */ }
    process.exit(code);
  }

  function tick() {
    if (ctl.tick() === 'exit') shutdown(0);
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

  try {
    const x = fs.lstatSync(p.sock);
    if (!x.isSocket()) fail('Unexpected control path');
    fs.unlinkSync(p.sock);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }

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
  timer = setInterval(tick, TICK_MS);
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
}

function request(sys, req, cb) {
  let buf = '';
  let finished = false;
  const sock = net.createConnection(sys.paths.sock);
  const finish = (err, r) => { if (finished) return; finished = true; sock.destroy(); cb(err, r); };
  sock.setEncoding('utf8');
  sock.setTimeout(20000);
  sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'));
  sock.on('data', d => {
    buf += d;
    const nl = buf.indexOf('\n');
    if (nl >= 0) { try { finish(null, JSON.parse(buf.slice(0, nl))); } catch (e) { finish(e); } }
  });
  sock.on('error', e => finish(e));
  sock.on('timeout', () => finish(new Error('Controller timed out')));
  sock.on('end', () => finish(new Error('Controller closed the connection')));
}

function stopDaemon(sys) {
  const r = sys.cmd(sys.paths.systemctl, ['stop', UNIT]);
  if (!r.ok && !/not loaded|not found|does not exist|No such/i.test(r.err) && !r.error) fail('Unable to stop controller: ' + r.err);
}

function purge(sys) {
  const p = sys.paths;
  ['controller.js', 'boot.sh', 'node-path', 'config.json'].forEach(f => { try { fs.unlinkSync(p.root + '/' + f); } catch (e) { /* ignore */ } });
  try {
    fs.readdirSync(p.root + '/lib').forEach(f => { if (/^[a-z0-9-]+\.js$/.test(f)) fs.unlinkSync(p.root + '/lib/' + f); });
    fs.rmdirSync(p.root + '/lib');
  } catch (e) { /* ignore */ }
  try { fs.rmdirSync(p.root); } catch (e) { console.log('Left ' + p.root + ' in place (not empty).'); }
}

const USAGE = 'Usage: controller.js daemon | status | recover | uninstall [--purge] | report | selftest\n' +
  '       controller.js lan list | lan add <cidr> | lan remove <cidr> | lan auto on|off';

function lanRequest(args) {
  const [verb, arg] = args;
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

function main(argv) {
  const sys = createSystem();
  const cmd = argv[0];
  if (cmd === 'selftest') {
    // Used by setup.sh before switching to new code: loads every module and
    // validates any existing configuration without changing anything.
    store.loadConfig(sys.paths.config, '');
    console.log('Local Mode controller ' + VERSION + ' OK');
    return;
  }
  if (!sys.isRoot()) fail('Root required.');
  if (cmd === 'daemon') return serve(sys);
  if (cmd === 'status' || cmd === 'lan') {
    const req = cmd === 'status' ? {action: 'status'} : lanRequest(argv.slice(1));
    request(sys, req, (err, r) => {
      let out = r;
      if (err) {
        if (cmd === 'status') { console.log(JSON.stringify({running: false, error: err.message}, null, 2)); process.exitCode = 1; return; }
        // Daemon not running: apply the change to the saved configuration directly.
        store.secureDir(sys.paths.root, true); store.secureDir(sys.paths.run, true);
        try { out = createController(sys).handle(req); } catch (e) { console.error(e.message); process.exitCode = 1; return; }
      }
      if (!out.returnValue) { console.error(out.errorText); process.exitCode = 1; return; }
      if (cmd === 'lan') printLan(out); else console.log(JSON.stringify(out, null, 2));
    });
    return;
  }
  if (cmd === 'recover' || cmd === 'uninstall') {
    store.secureDir(sys.paths.root, true);
    store.secureDir(sys.paths.run, true);
    stopDaemon(sys);
    const ctl = createController(sys, {recovery: true});
    const notes = cmd === 'recover' ? ctl.recover(false) : ctl.uninstall(false);
    console.log(cmd === 'recover'
      ? 'Local Mode released; startup protection disabled. Hostname overrides retained.'
      : 'Local Mode released; startup protection and managed hostname overrides removed.');
    notes.forEach(n => console.log(n));
    if (cmd === 'uninstall' && argv[1] === '--purge') purge(sys);
    return;
  }
  if (cmd === 'report') {
    store.secureDir(sys.paths.run, true);
    console.log(JSON.stringify(createController(sys).report(), null, 2));
    return;
  }
  fail(USAGE);
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(1); }
}
module.exports = {main, serve, request, lanRequest};
