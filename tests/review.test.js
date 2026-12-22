'use strict';
// Regression tests for the independent review findings (one section each).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const {FakeTV} = require('./helpers/faketv');
const {createController} = require('../service/lib/engine');
const store = require('../service/lib/store');
const lock = require('../service/lib/lock');
const {install} = require('../service/lib/install');
const service = require('../service/service');
const controller = require('../service/controller');

const ROOT = path.join(__dirname, '..');
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function setup(opts) {
  const tv = new FakeTV(opts);
  tv.connect('wlan0', '192.168.77.20/24', '192.168.77.1');
  tv.setV6('wlan0', '0');
  tv.setV6('eth0', '1');
  return tv;
}
const ctlOf = (tv, opts) => createController(tv.sys(), opts);
function withTV(fn, opts) { const tv = setup(opts); try { return fn(tv); } finally { tv.cleanup(); } }

// ---------------------------------------------------------------- finding 1

test('F1: a foreign rule that only some traffic matches is never reported as verified', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  assert.strictEqual(ctl.status().verified, true);
  // Each of these lets some traffic out while a plain `ip route get 1.1.1.1`
  // still returns "Permission denied" - the old verification's blind spot.
  ['from all fwmark 0x1 lookup main', 'from all uidrange 1000-1999 lookup main', 'from all iif wlan0 lookup main',
    'from all to 9.9.9.9 lookup main', 'from all ipproto udp dport 3478 lookup main'].forEach(text => {
    tv.rules.push([500, text]);
    assert.match(tv.routeGet('1.1.1.1').err, /Permission denied/, 'plain probe is blind to: ' + text);
    const st = ctl.status();
    assert.strictEqual(st.verified, false, text);
    assert.strictEqual(st.checks.rules, false, text);
    assert.deepStrictEqual(st.foreignRouting, ['rule 500: ' + text]);
    ctl.tick();
    assert.match(ctl.status().networkError, /Unexpected routing rule at 500/);
    tv.rules = tv.rules.filter(r => r[0] !== 500);
  });
  ctl.tick();
  assert.strictEqual(ctl.status().verified, true);
}));

test('F1: a foreign rule BELOW the final prohibit is also flagged (whole table must match)', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  tv.rules.push([20000, 'from all lookup main']);
  assert.strictEqual(ctl.status().verified, false);
}));

test('F1: unicast routes in the local table (consulted before our rules) defeat verification', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  tv.localTable = ['1.1.1.0/24 dev wlan0 scope link'];
  const st = ctl.status();
  assert.strictEqual(st.verified, false);
  assert.match(st.foreignRouting.join(), /unexpected local-table route: 1\.1\.1\.0\/24/);
  tv.localTable = ['multicast 224.0.0.0/4 dev wlan0 table local'];
  assert.strictEqual(ctl.status().verified, true, 'local/broadcast/multicast entries are fine');
}));

test('F1: activation with a leaking local table is refused and rolled back', () => withTV(tv => {
  tv.localTable = ['8.8.8.8 dev wlan0 scope link'];
  const ctl = ctlOf(tv);
  assert.throws(() => ctl.handle({action: 'privacy'}), /verification failed[\s\S]*unexpected local-table route: 8\.8\.8\.8/);
  assert.strictEqual(tv.owned().length, 0);
  assert.strictEqual(ctl.state.mode, 'online');
}));

test('F1: activation verification also probes per-protocol WAN lookups', () => withTV(tv => {
  const ctl = ctlOf(tv);
  // A kernel that only prohibits plain lookups (e.g. a broken rule
  // evaluation) must fail activation and roll back.
  const orig = tv.routeGet.bind(tv);
  tv.routeGet = (d, proto, port) => proto === 'tcp' && port === '443' ? {ok: true, out: d + ' via 192.168.77.1 dev wlan0', err: ''} : orig(d, proto, port);
  assert.throws(() => ctl.handle({action: 'privacy'}), /"ipv4":false/);
  assert.strictEqual(tv.owned().length, 0);
}));

// ---------------------------------------------------------------- finding 2

function v6Leaky(tv) {
  tv.exec = (orig => (f, a) => a && a[0] === '-6' && a[1] === 'route' ? {ok: true, out: 'via fe80::1', err: ''} : orig(f, a))(tv.exec.bind(tv));
}

test('F2: failed activation + failed IPv4 rollback keeps IPv6 disabled and records a degraded state', () => withTV(tv => {
  const ctl = ctlOf(tv);
  v6Leaky(tv); // verification fails after IPv6 was disabled
  tv.failDel = p => p === 11110;
  assert.throws(() => ctl.handle({action: 'privacy'}), /verification failed[\s\S]*Rollback incomplete: IPv4 rules could not all be removed/);
  assert.ok(tv.hasDeny(), 'IPv4 stays closed');
  ['default', 'wlan0'].forEach(d => assert.strictEqual(tv.getV6(d), '1', 'IPv6 stays closed: ' + d));
  let st = ctl.status();
  assert.strictEqual(st.mode, 'online');
  assert.strictEqual(st.verified, false);
  assert.deepStrictEqual([st.degraded.kind, st.degraded.ipv4Released, st.degraded.ipv6Restored, st.degraded.attempts], ['rollback', false, false, 1]);
  // Persisted: a restarted controller still knows it is degraded.
  const again = ctlOf(tv);
  assert.strictEqual(again.status().degraded.kind, 'rollback');
  again.tick(); // still failing: attempt counted, still closed
  assert.strictEqual(again.status().degraded.attempts, 2);
  assert.strictEqual(tv.getV6('wlan0'), '1');
  tv.failDel = null;
  again.tick();
  st = again.status();
  assert.strictEqual(st.degraded, null);
  assert.strictEqual(tv.owned().length, 0);
  assert.strictEqual(tv.getV6('wlan0'), '0');
  assert.strictEqual(tv.getV6('eth0'), '1');
}));

test('F2: IPv6 restore failure after IPv4 release is explicit and retried', {skip: asRoot && 'chmod cannot block root'}, () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  fs.chmodSync(tv.paths.v6Root + '/wlan0/disable_ipv6', 0o444);
  assert.throws(() => ctl.handle({action: 'online'}), /IPv4 released but IPv6 settings could not all be restored/);
  const st = ctl.status();
  assert.deepStrictEqual([st.degraded.kind, st.degraded.ipv4Released, st.degraded.ipv6Restored], ['release', true, false]);
  assert.strictEqual(tv.owned().length, 0, 'IPv4 is fully released');
  fs.chmodSync(tv.paths.v6Root + '/wlan0/disable_ipv6', 0o644);
  ctl.tick();
  assert.strictEqual(ctl.status().degraded, null);
  assert.strictEqual(tv.getV6('wlan0'), '0');
}));

test('F2: recovery failure is reported as degraded, not as success', () => withTV(tv => {
  ctlOf(tv).handle({action: 'privacy'});
  tv.failDel = p => p === 11102;
  const r = ctlOf(tv, {recovery: true});
  assert.throws(() => r.recover(false), /IPv4 rules could not all be removed/);
  assert.strictEqual(r.status().degraded.kind, 'recovery');
  assert.ok(tv.hasDeny());
  assert.strictEqual(tv.getV6('wlan0'), '1');
}));

// ---------------------------------------------------------------- finding 3

function appRoots(names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localmode-apps-'));
  names.forEach(n => fs.mkdirSync(path.join(dir, n)));
  return dir;
}

test('F3: suffixed sender IDs are rejected whenever a lookalike app is installed', () => {
  const clean = appRoots(['org.localmode.tv', 'com.other.app']);
  try {
    assert.strictEqual(service.allowed('org.localmode.tv', fs, [clean]), true);
    assert.strictEqual(service.allowed('org.localmode.tv-1', fs, [clean]), true, 'genuine instance suffix still works');
  } finally { fs.rmSync(clean, {recursive: true}); }
  ['org.localmode.tv-1', 'org.localmode.tv-2', 'org.localmode.tvx', 'org.localmode.tv.evil'].forEach(evil => {
    const dir = appRoots(['org.localmode.tv', evil]);
    try {
      assert.deepStrictEqual(service.lookalikes(fs, [dir]), [evil]);
      assert.strictEqual(service.allowed('org.localmode.tv-1', fs, [dir]), false, 'ambiguous with ' + evil);
      assert.strictEqual(service.allowed(evil, fs, [dir]), false, evil);
      assert.strictEqual(service.allowed('org.localmode.tv', fs, [dir]), true, 'exact ID unaffected');
    } finally { fs.rmSync(dir, {recursive: true}); }
  });
});

test('F3: malformed and homoglyph sender IDs are rejected', () => {
  const dir = appRoots([]);
  try {
    ['org.localmode.tv-1234567', 'org.localmode.tv-1\n', 'org.localmode.tv‐1', 'org.localmode.tv‑', 'org.loca1mode.tv',
      'ORG.LOCALMODE.TV', ' org.localmode.tv', 'org.localmode.tv ', 'org.localmode.tv-+1', 'org.localmode.tv--1'].forEach(x =>
      assert.strictEqual(service.allowed(x, fs, [dir]), false, JSON.stringify(x)));
  } finally { fs.rmSync(dir, {recursive: true}); }
});

test('F3: a separately reported application ID must also be ours', () => {
  const dir = appRoots([]);
  try {
    const ok = m => service.authorize(m, fs, [dir]);
    assert.strictEqual(ok({sender: 'org.localmode.tv'}), true);
    assert.strictEqual(ok({sender: 'org.localmode.tv', applicationID: 'org.localmode.tv 1'}), true);
    assert.strictEqual(ok({sender: 'org.localmode.tv-1', applicationID: 'com.evil.app'}), false);
    assert.strictEqual(ok({sender: 'org.localmode.tv', applicationID: 42}), false);
    assert.strictEqual(ok(null), false);
  } finally { fs.rmSync(dir, {recursive: true}); }
});

// ---------------------------------------------------------------- finding 4

test('F4: rules from a previous boot are never trusted or removed', () => withTV(tv => {
  ctlOf(tv).handle({action: 'privacy'});
  const rules = tv.owned();
  // Boot id changes but (artificially) identical rules exist - e.g. another
  // tool that happens to use the same priorities and shapes.
  tv.bootIdValue = 'b00t-9999';
  const r = ctlOf(tv, {recovery: true});
  assert.strictEqual(r.stateSource, 'stale');
  const notes = r.recover(false);
  assert.deepStrictEqual(tv.owned(), rules, 'nothing removed without proof');
  assert.match(notes.join(' '), /cannot be proven[\s\S]*NOT removed/);
}));

test('F4: a tampered state file cannot make recovery delete unrelated rules', () => withTV(tv => {
  tv.rules.push([500, 'from all lookup main'], [11150, 'from all to 8.8.8.0/24 lookup main'], [11110, 'from all to 10.0.0.0/8 lookup main']);
  const base = store.initialState(store.defaults(), false, tv.bootIdValue);
  [[{pref: 500, text: 'from all lookup main'}], [{pref: 11150, text: 'from all to 8.8.8.0/24 lookup main'}],
    [{pref: 11110, text: 'from all to 10.0.0.0/8 lookup main'}], [{pref: 11199, text: 'from all lookup main'}]].forEach(rules => {
    fs.writeFileSync(tv.paths.state, JSON.stringify(Object.assign({}, base, {owned: true, rules: rules})));
    assert.throws(() => ctlOf(tv), /Invalid runtime state/);
    ctlOf(tv, {recovery: true}).recover(false);
    assert.ok(tv.rules.some(r => r[0] === 500) && tv.rules.some(r => r[0] === 11150) && tv.rules.some(r => r[0] === 11110), JSON.stringify(rules));
  });
}));

test('F4: an owned priority now holding a different rule is left alone and reported', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  tv.rules = tv.rules.filter(r => r[0] !== 11102);
  tv.rules.push([11102, 'from all to 224.0.0.0/4 lookup main']);
  assert.throws(() => ctl.handle({action: 'online'}), /Foreign rule occupies 11102/);
  assert.ok(tv.rules.some(r => r[0] === 11102 && r[1] === 'from all to 224.0.0.0/4 lookup main'));
}));

// ---------------------------------------------------------------- finding 5

test('F5: maintenance expiry failure is reported accurately and retried until it succeeds', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  ctl.handle({action: 'maintenance', minutes: 15});
  tv.rules.push([600, 'from all lookup 50']); // blocks re-activation
  tv.time += 900;
  ctl.tick();
  let st = ctl.status();
  assert.strictEqual(st.mode, 'privacy');
  assert.strictEqual(st.remaining, 0);
  assert.strictEqual(st.verified, false);
  assert.deepStrictEqual([st.degraded.kind, st.degraded.attempts, st.degraded.ipv4Released], ['reactivation', 1, true],
    'status says plainly that the TV is open');
  assert.match(st.degraded.error, /after maintenance: Unexpected routing rule at 600/);
  ctl.tick(); ctl.tick();
  assert.strictEqual(ctl.status().degraded.attempts, 3);
  assert.throws(() => ctl.handle({action: 'maintenance', minutes: 15}), /Resolve the current problem/);
  tv.rules = tv.rules.filter(r => r[0] !== 600);
  ctl.tick();
  st = ctl.status();
  assert.strictEqual(st.degraded, null);
  assert.strictEqual(st.verified, true);
}));

test('F5: a partial re-activation failure is retried without duplicate rules', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  ctl.handle({action: 'maintenance', minutes: 30});
  let fails = 2;
  tv.failAdd = p => p === 11199 && fails-- > 0;
  tv.time += 1800;
  ctl.tick();
  assert.strictEqual(ctl.status().degraded.kind, 'reactivation');
  assert.strictEqual(ctl.status().degraded.ipv4Released, false, 'some rules were added: partly closed');
  ctl.tick();
  ctl.tick();
  const prefs = tv.rules.map(r => r[0]);
  assert.strictEqual(new Set(prefs).size, prefs.length, 'no duplicate priorities');
  assert.strictEqual(ctl.status().verified, true);
}));

test('F5: an expired window is applied before any request, even without a tick', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  ctl.handle({action: 'maintenance', minutes: 15});
  tv.time += 901;
  const st = ctl.handle({action: 'status'});
  assert.strictEqual(st.mode, 'privacy');
  assert.strictEqual(st.verified, true);
}));

test('F5: Turn off clears a failed re-activation', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  ctl.handle({action: 'maintenance', minutes: 15});
  tv.rules.push([600, 'from all lookup 50']);
  tv.time += 900;
  ctl.tick();
  ctl.handle({action: 'online'});
  assert.strictEqual(ctl.status().degraded, null);
  assert.strictEqual(ctl.status().mode, 'online');
}));

// ---------------------------------------------------------------- finding 6

function lockFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localmode-lock-'));
  return {dir: dir, file: path.join(dir, 'controller.lock')};
}

test('F6: only one controller may hold the lock; stale, reused-pid and previous-boot locks are taken over', async () => {
  const l = lockFile();
  const o = {procRoot: '/proc', bootId: 'b1', script: process.argv[1]};
  try {
    const a = lock.acquire(l.file, 'daemon', o);
    assert.throws(() => lock.acquire(l.file, 'cli', o), e => e.code === 'ELOCKED' && e.holder.role === 'daemon');
    a.release();
    lock.acquire(l.file, 'cli', o).release();
    // Dead holder.
    const dead = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout;
    fs.writeFileSync(l.file, JSON.stringify({pid: Number(dead), role: 'daemon', bootId: 'b1', script: process.argv[1]}));
    lock.acquire(l.file, 'cli', o).release();
    // Live pid, but a different program (pid reuse).
    fs.writeFileSync(l.file, JSON.stringify({pid: process.pid, role: 'daemon', bootId: 'b1', script: '/nonexistent/controller.js'}));
    lock.acquire(l.file, 'cli', o).release();
    // Previous boot.
    fs.writeFileSync(l.file, JSON.stringify({pid: process.pid, role: 'daemon', bootId: 'b0', script: process.argv[1]}));
    lock.acquire(l.file, 'cli', o).release();
    // Garbage.
    fs.writeFileSync(l.file, 'not json');
    lock.acquire(l.file, 'cli', o).release();
  } finally { fs.rmSync(l.dir, {recursive: true, force: true}); }
});

function startDaemon() {
  const child = cp.fork(path.join(__dirname, 'helpers/daemon.js'), {stdio: ['ignore', 'ignore', 'pipe', 'ipc']});
  return new Promise((resolve, reject) => {
    child.once('message', info => resolve({child: child, info: info}));
    child.once('exit', c => reject(new Error('daemon exited ' + c)));
  });
}
const exited = child => new Promise(r => { if (child.exitCode !== null || child.signalCode !== null) r(); else child.once('exit', r); });
const rmDir = d => fs.rmSync(d.info.dir, {recursive: true, force: true});

test('F6: a second daemon refuses to start while one is running', async () => {
  const d = await startDaemon();
  try {
    const sys = {paths: d.info.paths, isRoot: () => true, requireRootOwnership: false, bootId: () => d.info.bootId};
    let locked = null;
    const r = controller.serve(sys, {onLocked: e => { locked = e; }});
    assert.strictEqual(r, null);
    assert.match(locked.message, /Another Local Mode controller is running \(daemon, pid \d+\)/);
    assert.ok(fs.lstatSync(d.info.sock).isSocket(), 'the running daemon keeps its socket');
  } finally { d.child.kill('SIGTERM'); await exited(d.child); rmDir(d); }
});

test('F6: recovery stops a daemon that systemd does not manage before acting', async () => {
  const d = await startDaemon();
  try {
    const sys = {paths: d.info.paths, isRoot: () => true, requireRootOwnership: false, bootId: () => d.info.bootId};
    assert.throws(() => controller.lockForCli(sys, 'cli', false), /Another Local Mode controller/);
    const held = controller.lockForCli(sys, 'recover', true);
    await exited(d.child);
    assert.strictEqual(d.child.exitCode, 0, 'daemon shut down cleanly on SIGTERM');
    held.release();
  } finally { if (d.child.exitCode === null) { d.child.kill('SIGKILL'); await exited(d.child); } rmDir(d); }
});

function runMain(argv, sys) {
  const errors = [];
  const orig = console.error;
  console.error = m => errors.push(String(m));
  const before = process.exitCode;
  const deadline = Date.now() + 3000;
  return new Promise(resolve => {
    controller.main(argv, sys);
    // Resolve on an exit code, or after a deadline (a command that "succeeds"
    // when it should have refused sets none) so a regression fails cleanly.
    const t = setInterval(() => {
      if (process.exitCode !== before || Date.now() > deadline) {
        clearInterval(t);
        console.error = orig;
        const code = process.exitCode;
        process.exitCode = before;
        resolve({code: code, errors: errors});
      }
    }, 20);
  });
}

test('F6: the CLI never falls back to direct changes after a socket timeout', async () => {
  const tv = setup();
  const silent = net.createServer(() => { /* accept, never answer */ });
  await new Promise(r => silent.listen(tv.paths.sock, r));
  try {
    const sys = Object.assign(tv.sys(), {requestTimeoutMs: 200});
    const r = await runMain(['lan', 'add', '192.168.30.0/24'], sys);
    assert.strictEqual(r.code, 1);
    assert.match(r.errors.join(), /timed out[\s\S]*Not falling back/);
    assert.strictEqual(fs.existsSync(tv.paths.config), false, 'no direct configuration change');
  } finally { silent.close(); tv.cleanup(); }
});

test('F6: the CLI fallback refuses when a live controller holds the lock, even without a socket', async () => {
  const tv = setup();
  try {
    const sys = Object.assign(tv.sys(), {requestTimeoutMs: 200});
    const held = lock.acquire(tv.paths.lock, 'daemon', {procRoot: '/proc', bootId: tv.bootIdValue, script: process.argv[1]});
    try {
      const r = await runMain(['lan', 'add', '192.168.30.0/24'], sys);
      assert.strictEqual(r.code, 1);
      assert.match(r.errors.join(), /Another Local Mode controller is running/);
      assert.strictEqual(fs.existsSync(tv.paths.config), false);
    } finally { held.release(); }
    // With no controller at all, the direct change is allowed.
    tv.time += 1;
    const ok = await new Promise(resolve => {
      const orig = console.log;
      console.log = () => {};
      controller.main(['lan', 'add', '192.168.30.0/24'], sys);
      const t = setInterval(() => { if (fs.existsSync(tv.paths.config)) { clearInterval(t); console.log = orig; resolve(true); } }, 20);
    });
    assert.ok(ok);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(tv.paths.config, 'utf8')).lan.exceptions, ['192.168.30.0/24']);
  } finally { tv.cleanup(); }
});

// ---------------------------------------------------------------- finding 7

test('F7: persisted state is strictly validated', () => withTV(tv => {
  const base = store.initialState(store.defaults(), false, tv.bootIdValue);
  const bad = [
    {mode: 'turbo'}, {mode: 'privacy', deadline: 5}, {deadline: -1}, {deadline: NaN}, {deadline: 'soon'},
    {owned: 'yes'}, {layout: 3}, {rules: {}}, {owned: true, rules: [{pref: 11100, text: 'from all lookup main'}]},
    {owned: true, rules: [{pref: 11100, text: 'from all ipproto udp dport 53 prohibit'}, {pref: 11100, text: 'from all ipproto udp dport 53 prohibit'}]},
    {owned: true, ipv6: {wlan0: '2'}}, {owned: true, ipv6: {'../x': '1'}}, {owned: true, ipv6: {lo: '1'}}, {owned: true, ipv6: []},
    {owned: false, rules: [{pref: 11199, text: 'from all prohibit'}]}, {owned: false, ipv6: {wlan0: '0'}},
    {degraded: {kind: 'oops'}}, {degraded: {kind: 'release', error: 'x', since: 1, attempts: 1.5, ipv4Released: true, ipv6Restored: true}},
    {bootId: ''}, {bootId: 'a/b'}, {version: 2}, {appMissingSince: -5}
  ];
  bad.forEach(patch => {
    const s = Object.assign({}, base, patch);
    if (patch.bootId === undefined) s.bootId = tv.bootIdValue;
    fs.writeFileSync(tv.paths.state, JSON.stringify(s));
    assert.throws(() => ctlOf(tv), /Invalid runtime state|written by a newer/, JSON.stringify(patch));
  });
  fs.writeFileSync(tv.paths.state, JSON.stringify(Object.assign({}, base, {version: 99})));
  assert.throws(() => ctlOf(tv), /newer Local Mode/);
  fs.writeFileSync(tv.paths.state, '[]');
  assert.throws(() => ctlOf(tv), /Invalid runtime state/);
  fs.writeFileSync(tv.paths.state, JSON.stringify(base));
  assert.strictEqual(ctlOf(tv).stateSource, 'current');
}));

test('F7: configuration from a newer version or with invalid fields is refused, never silently rewritten', () => withTV(tv => {
  const c = store.defaults();
  [Object.assign({}, c, {version: 3}), Object.assign({}, c, {bootPrivacy: 'yes'}), Object.assign({}, c, {lan: {auto: true, exceptions: ['10.0.0.0/8']}}),
    Object.assign({}, c, {lan: {auto: true, exceptions: ['192.168.5.0/24', '192.168.5.0/24']}}), Object.assign({}, c, {hosts: {'x.example.test': '8.8.8.8'}}),
    Object.assign({}, c, {version: 'two'})].forEach(cfg => {
    fs.writeFileSync(tv.paths.config, JSON.stringify(cfg));
    assert.throws(() => ctlOf(tv), undefined, JSON.stringify(cfg));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(tv.paths.config, 'utf8')), cfg, 'left untouched');
  });
}));

test('F7: 0.1.0 configuration with invalid overrides migrates the valid ones and reports the rest', () => withTV(tv => {
  fs.writeFileSync(tv.paths.config, JSON.stringify({bootPrivacy: true, hosts: {
    'media.example.test': '192.168.77.10', 'snu.lge.com': '192.168.77.11', 'pub.example.test': '8.8.8.8', 'BAD;NAME': '192.168.77.12'}}));
  const ctl = ctlOf(tv, {persistMigration: true});
  assert.deepStrictEqual(ctl.config.hosts, {'media.example.test': '192.168.77.10'});
  assert.strictEqual(ctl.config.bootPrivacy, true);
  assert.deepStrictEqual(ctl.config.dropped.map(d => d.host).sort(), ['BAD;NAME', 'pub.example.test', 'snu.lge.com']);
  const saved = JSON.parse(fs.readFileSync(tv.paths.config, 'utf8'));
  assert.strictEqual(saved.version, 2);
  assert.strictEqual(saved.dropped.length, 3);
  assert.strictEqual(ctl.status().hostWarnings.filter(w => /was not migrated/.test(w)).length, 3);
  assert.strictEqual(ctlOf(tv).config.dropped.length, 3, 'reload of migrated file is stable');
}));

test('F7: legacy /run state from the first 0.2.0 build migrates with its rule journal', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  const st = JSON.parse(fs.readFileSync(tv.paths.state, 'utf8'));
  fs.unlinkSync(tv.paths.state);
  fs.writeFileSync(tv.paths.legacyState, JSON.stringify({version: 2, mode: 'privacy', deadline: 0, owned: true, layout: 2,
    rules: st.rules, ipv6: st.ipv6, v6Initialized: true, appMissingSince: 0}));
  const m = ctlOf(tv, {persistMigration: true});
  assert.strictEqual(m.stateSource, 'legacy');
  m.handle({action: 'online'});
  assert.strictEqual(tv.owned().length, 0);
  assert.strictEqual(tv.getV6('wlan0'), '0');
  assert.strictEqual(tv.getV6('eth0'), '1');
}));

test('F7: state from a previous boot is discarded after a restart', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  ctl.handle({action: 'maintenance', minutes: 60});
  tv.reboot();
  const after = ctlOf(tv, {boot: true});
  assert.strictEqual(after.stateSource, 'stale');
  assert.strictEqual(after.state.mode, 'online', 'no startup protection: online, maintenance window gone');
  assert.strictEqual(after.state.owned, false);
}));

test('F7: IPv6 handles unusual interface names and interfaces that vanish mid-operation', () => withTV(tv => {
  ['wlan@0', 'eth0.100', 'wl#1', 'br-lan_2'].forEach(n => tv.setV6(n, '0'));
  // A directory whose disable_ipv6 vanished (interface being removed).
  fs.mkdirSync(tv.paths.v6Root + '/gone0');
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  ['wlan@0', 'eth0.100', 'wl#1', 'br-lan_2'].forEach(n => assert.strictEqual(tv.getV6(n), '1', n));
  assert.ok(!Object.prototype.hasOwnProperty.call(ctl.state.ipv6, 'gone0'));
  assert.strictEqual(ctl.status().verified, true);
  // Interface removed and recreated with the same name while protected.
  tv.removeInterface('wlan@0');
  tv.setV6('wlan@0', '1');
  ctl.tick();
  ctl.handle({action: 'online'});
  ['wlan@0', 'eth0.100', 'wl#1', 'br-lan_2', 'wlan0', 'default'].forEach(n => assert.strictEqual(tv.getV6(n), '0', n));
  assert.strictEqual(tv.getV6('eth0'), '1');
}));

test('F7: an interface name the kernel could not produce makes activation fail closed and roll back', () => withTV(tv => {
  tv.setV6('a'.repeat(16), '0');
  const ctl = ctlOf(tv);
  assert.throws(() => ctl.handle({action: 'privacy'}), /Unexpected IPv6 interface name/);
  assert.strictEqual(tv.owned().length, 0);
  assert.strictEqual(ctl.state.mode, 'online');
}));

// Interrupted upgrades: every step of the installer, against a previous install.
function installRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localmode-install-'));
  const root = path.join(dir, 'root');
  fs.mkdirSync(root, {mode: 0o700});
  // A previous single-directory install (0.1.0 / first 0.2.0 layout).
  fs.writeFileSync(path.join(root, 'controller.js'), "if (process.argv[2] === 'selftest') console.log('old OK');\n");
  fs.mkdirSync(path.join(root, 'lib'));
  fs.writeFileSync(path.join(root, 'lib', 'old.js'), '');
  fs.writeFileSync(path.join(root, 'boot.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(root, 'node-path'), process.execPath + '\n');
  return {dir: dir, root: root};
}
function runnable(root) {
  const r = cp.spawnSync(process.execPath, [path.join(root, 'controller.js'), 'selftest', path.join(root, 'config.json')], {encoding: 'utf8'});
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('F7: an install interrupted at any step leaves a runnable controller; re-running completes it', () => {
  const {STEPS} = require('../service/lib/install');
  STEPS.forEach(step => {
    const t = installRoot();
    try {
      const o = {src: path.join(ROOT, 'service'), root: t.root, node: process.execPath, version: '0.2.0', requireRoot: false};
      assert.throws(() => install(Object.assign({}, o, {interrupt: s => { if (s === step) throw new Error('power cut at ' + s); }})), /power cut/);
      assert.match(runnable(t.root), /^(old OK|Local Mode controller 0\.2\.0 OK)$/, 'after interruption at ' + step);
      install(o);
      assert.strictEqual(runnable(t.root), 'Local Mode controller 0.2.0 OK');
      const rel = fs.readdirSync(path.join(t.root, 'releases'));
      assert.ok(rel.length <= 2 && rel.every(f => !f.startsWith('.tmp')), step + ': ' + rel);
      assert.ok(!fs.existsSync(path.join(t.root, 'lib')), 'old layout removed');
      assert.ok(!fs.readdirSync(t.root).some(f => /\.new\.|^current\.new/.test(f)), 'no leftovers');
      assert.strictEqual(fs.readFileSync(path.join(t.root, 'node-path'), 'utf8'), process.execPath + '\n');
    } finally { fs.rmSync(t.dir, {recursive: true, force: true}); }
  });
});

test('F7: an upgrade whose self-test fails (e.g. config from a newer version) never switches', () => {
  const t = installRoot();
  try {
    fs.writeFileSync(path.join(t.root, 'config.json'), JSON.stringify({version: 99}));
    const o = {src: path.join(ROOT, 'service'), root: t.root, node: process.execPath, version: '0.2.0', requireRoot: false};
    assert.throws(() => install(o), /self-test[\s\S]*newer Local Mode/);
    assert.strictEqual(runnable(t.root), 'old OK');
    assert.ok(!fs.existsSync(path.join(t.root, 'current')));
  } finally { fs.rmSync(t.dir, {recursive: true, force: true}); }
});

test('F7: the installed shim keeps every entry point working (boot hook, launcher, recovery)', () => {
  const t = installRoot();
  try {
    install({src: path.join(ROOT, 'service'), root: t.root, node: process.execPath, version: '0.2.0', requireRoot: false});
    const shim = fs.readFileSync(path.join(t.root, 'controller.js'), 'utf8');
    assert.match(shim, /require\('\.\/current\/controller\.js'\)\.cli/);
    assert.strictEqual(fs.statSync(path.join(t.root, 'controller.js')).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(path.join(t.root, 'node-path')).mode & 0o777, 0o600);
    assert.strictEqual(fs.readFileSync(path.join(t.root, 'boot.sh'), 'utf8'), fs.readFileSync(path.join(ROOT, 'service/boot.sh'), 'utf8'));
    assert.match(fs.readlinkSync(path.join(t.root, 'current')), /^releases\/0\.2\.0-/);
    // A second install keeps exactly one previous release for rollback.
    install({src: path.join(ROOT, 'service'), root: t.root, node: process.execPath, version: '0.2.0', requireRoot: false});
    install({src: path.join(ROOT, 'service'), root: t.root, node: process.execPath, version: '0.2.0', requireRoot: false});
    assert.strictEqual(fs.readdirSync(path.join(t.root, 'releases')).length, 2);
  } finally { fs.rmSync(t.dir, {recursive: true, force: true}); }
});
