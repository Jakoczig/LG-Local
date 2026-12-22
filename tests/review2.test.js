'use strict';
// Regression tests for the second independent review (R1-R4).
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
const service = require('../service/service');
const controller = require('../service/controller');

function setup(opts) {
  const tv = new FakeTV(opts);
  tv.connect('wlan0', '192.168.77.20/24', '192.168.77.1');
  tv.setV6('wlan0', '0');
  tv.setV6('eth0', '1');
  return tv;
}
const ctlOf = (tv, opts) => createController(tv.sys(), opts);
function withTV(fn, opts) { const tv = setup(opts); try { return fn(tv); } finally { tv.cleanup(); } }
const tmpDir = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
// A directory on the repository's (usually disk-backed) filesystem: unlike
// tmpfs, filesystems such as ext4 reuse freed inode numbers immediately,
// which is the condition the lock must survive.
const diskDir = p => fs.mkdtempSync(path.join(__dirname, '.tmp-' + p));

// ------------------------------------------------- R1: LS2 authorization

test('R1: suffixed sender IDs are rejected even when no application directory can be read', () => {
  const orig = fs.readdirSync;
  fs.readdirSync = () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; };
  try {
    ['org.localmode.tv-123', 'org.localmode.tv-1', 'org.localmode.tv-0'].forEach(x => {
      assert.strictEqual(service.allowed(x), false, x);
      assert.strictEqual(service.authorize({sender: x}), false, x);
    });
    assert.strictEqual(service.authorize({sender: 'org.localmode.tv'}), true);
  } finally { fs.readdirSync = orig; }
});

test('R1: authorization never consults the filesystem (no "absence as proof")', () => {
  const calls = [];
  const wrap = name => { const o = fs[name]; fs[name] = function () { calls.push(name); return o.apply(fs, arguments); }; return () => { fs[name] = o; }; };
  const undo = ['readdirSync', 'existsSync', 'statSync', 'lstatSync', 'readFileSync'].map(wrap);
  try {
    service.authorize({sender: 'org.localmode.tv-5'});
    service.authorize({sender: 'org.localmode.tv'});
  } finally { undo.forEach(u => u()); }
  assert.deepStrictEqual(calls, []);
});

test('R1: a rejected caller is told which sender was seen (for B6 diagnosis), and nothing is forwarded', () => {
  let reply = null;
  service.call({sender: 'org.localmode.tv-7', applicationID: 'org.localmode.tv 1', payload: {}, respond: r => { reply = r; }}, 'privacy');
  assert.strictEqual(reply.returnValue, false);
  assert.match(reply.errorText, /Caller is not the Local Mode application \(sender "org\.localmode\.tv-7", applicationID "org\.localmode\.tv 1"\)/);
  service.call({sender: 'x'.repeat(500), respond: r => { reply = r; }}, 'status');
  assert.ok(reply.errorText.length < 200, 'bounded');
});

// ----------------------------------------------------- R2: controller lock

test('R2: unreadable /proc metadata never counts as a dead holder (no second controller)', () => {
  const d = tmpDir('localmode-lock-');
  try {
    const file = path.join(d, 'controller.lock');
    const first = lock.acquire(file, 'daemon', {procRoot: '/proc', bootId: 'b1'});
    // /proc unavailable (missing) or unreadable for the contender.
    const noProc = path.join(d, 'no-proc');
    const unreadable = path.join(d, 'proc');
    fs.mkdirSync(path.join(unreadable, String(process.pid)), {recursive: true});
    fs.writeFileSync(path.join(unreadable, String(process.pid), 'stat'), 'garbage');
    [noProc, unreadable].forEach(procRoot => {
      assert.throws(() => lock.acquire(file, 'daemon', {procRoot: procRoot, bootId: 'b1'}), e => e.code === 'ELOCKED', procRoot);
    });
    // Unknown boot ids on either side are not proof of a different boot.
    assert.throws(() => lock.acquire(file, 'daemon', {procRoot: '/proc', bootId: 'unknown'}), e => e.code === 'ELOCKED');
    first.release();
    const other = lock.acquire(file, 'daemon', {procRoot: '/proc', bootId: 'unknown'});
    assert.throws(() => lock.acquire(file, 'cli', {procRoot: '/proc', bootId: 'b1'}), e => e.code === 'ELOCKED');
    other.release();
  } finally { fs.rmSync(d, {recursive: true, force: true}); }
});

test('R2: an unparsable lock file is treated as held, with instructions', () => {
  const d = tmpDir('localmode-lock-');
  try {
    const file = path.join(d, 'controller.lock');
    ['not json', '{}', JSON.stringify({pid: 'x'})].forEach(text => {
      fs.writeFileSync(file, text);
      assert.throws(() => lock.acquire(file, 'cli', {bootId: 'b1'}), e => e.code === 'ELOCKED' && /unreadable; ownership is uncertain/.test(e.message));
      assert.strictEqual(fs.readFileSync(file, 'utf8'), text, 'left in place');
    });
  } finally { fs.rmSync(d, {recursive: true, force: true}); }
});

test('R2: a stale-lock takeover cannot remove a lock that became live meanwhile (even with a reused inode)', () => {
  const d = diskDir('lock-');
  try {
    const file = path.join(d, 'controller.lock');
    const dead = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout;
    const staleText = JSON.stringify({pid: Number(dead), role: 'daemon', bootId: 'b1', start: '1', script: 'x'});
    let reused = 0;
    // Contender A judges a lock dead; contender B takes over first; A's late
    // takeover must never remove B's live lock. Repeated, because filesystems
    // such as ext4 hand the freed inode straight to B's new lock (the exact
    // condition that defeated an inode-based check).
    for (let i = 0; i < 100; i++) {
      fs.writeFileSync(file, staleText);
      const ino = fs.statSync(file).ino;
      fs.unlinkSync(file);
      const b = lock.acquire(file, 'daemon', {procRoot: '/proc', bootId: 'b1'});
      if (fs.statSync(file).ino === ino) reused++;
      assert.strictEqual(lock.reap(file, staleText), false, 'iteration ' + i);
      assert.strictEqual(lock.readHolder(file).pid, process.pid);
      assert.ok(!fs.existsSync(file + '.reaper'));
      b.release();
      assert.ok(!fs.existsSync(file), 'released');
    }
    process.stderr.write('inode reused in ' + reused + '/100 iterations on this filesystem\n');
    const b = lock.acquire(file, 'daemon', {procRoot: '/proc', bootId: 'b1'});
    // A takeover already in progress (reaper present) blocks others.
    fs.unlinkSync(file);
    fs.writeFileSync(file, staleText);
    fs.linkSync(file, file + '.reaper');
    assert.throws(() => lock.acquire(file, 'cli', {procRoot: '/proc', bootId: 'b1'}), /taking over/);
    assert.ok(fs.existsSync(file), 'stale lock not removed by the blocked contender');
    // An abandoned reaper (owner died mid-takeover) is reported with
    // instructions and never removed automatically. Its ctime cannot be set,
    // so the clock is advanced instead.
    const realNow = Date.now;
    Date.now = () => realNow() + (lock.REAPER_STALE_SECONDS + 5) * 1000;
    try {
      assert.throws(() => lock.acquire(file, 'cli', {procRoot: '/proc', bootId: 'b1'}), /interrupted lock takeover left .*\.reaper/);
    } finally { Date.now = realNow; }
    assert.ok(fs.existsSync(file + '.reaper') && fs.existsSync(file), 'nothing removed');
    fs.unlinkSync(file + '.reaper');
    b.release();
  } finally { fs.rmSync(d, {recursive: true, force: true}); }
});

test('R2: every lock acquisition is unique (nonce), and only its owner can release it', () => {
  const d = tmpDir('localmode-lock-');
  try {
    const file = path.join(d, 'controller.lock');
    const a = lock.acquire(file, 'daemon', {procRoot: '/proc', bootId: 'b1'});
    const first = fs.readFileSync(file, 'utf8');
    a.release();
    const b = lock.acquire(file, 'daemon', {procRoot: '/proc', bootId: 'b1'});
    assert.notStrictEqual(fs.readFileSync(file, 'utf8'), first, 'same process, same role: still different content');
    a.release(); // a stale handle must not release b's lock
    assert.ok(fs.existsSync(file));
    b.release();
    assert.ok(!fs.existsSync(file));
  } finally { fs.rmSync(d, {recursive: true, force: true}); }
});

test('R2: many processes racing for one stale lock: never more than one winner', async () => {
  const d = diskDir('race-');
  try {
    const file = path.join(d, 'controller.lock');
    let winsTotal = 0;
    for (let round = 0; round < 12; round++) {
      const dead = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout;
      fs.writeFileSync(file, JSON.stringify({pid: Number(dead), role: 'daemon', bootId: 'race', start: '1', script: 'x'}));
      const startAt = Date.now() + 400;
      const kids = Array.from({length: 8}, () => new Promise(resolve => {
        let out = '';
        const c = cp.spawn(process.execPath, [path.join(__dirname, 'helpers/locker.js'), file, String(startAt)]);
        c.stdout.on('data', x => { out += x; });
        c.on('exit', () => resolve(out));
      }));
      const results = await Promise.all(kids);
      assert.ok(!results.some(r => r.startsWith('ERROR')), results.join('|'));
      const wins = results.filter(r => r === 'ACQUIRED').length;
      assert.ok(wins <= 1, 'round ' + round + ': ' + wins + ' winners');
      winsTotal += wins;
      try { fs.unlinkSync(file); } catch (e) { /* released */ }
    }
    assert.ok(winsTotal > 0, 'stale locks are taken over');
  } finally { fs.rmSync(d, {recursive: true, force: true}); }
});

function runMain(argv, sys) {
  const errors = [];
  const origErr = console.error;
  const origLog = console.log;
  console.error = m => errors.push(String(m));
  console.log = () => {};
  const before = process.exitCode;
  process.exitCode = undefined;
  return new Promise(resolve => {
    controller.main(argv, sys, {done: () => {
      console.error = origErr; console.log = origLog;
      const code = process.exitCode || 0;
      process.exitCode = before;
      resolve({code: code, errors: errors});
    }});
  });
}

test('R2: a failed systemctl stop is ignored only when daemon termination is independently established', async () => {
  // systemctl cannot even run, but nothing holds the lock or answers: proceed.
  let tv = setup();
  try {
    ctlOf(tv).handle({action: 'privacy'});
    tv.systemctl = {error: new Error('spawn systemctl ENOENT')};
    const r = await runMain(['recover'], tv.sys());
    assert.strictEqual(r.code, 0, r.errors.join());
    assert.strictEqual(tv.owned().length, 0);
  } finally { tv.cleanup(); }
  // systemctl fails and something still answers on the control socket (for
  // example a controller without lock support): refuse, change nothing.
  tv = setup();
  const srv = net.createServer(c => c.end());
  try {
    ctlOf(tv).handle({action: 'privacy'});
    await new Promise(r => srv.listen(tv.paths.sock, r));
    tv.systemctl = {err: 'Failed to stop localmode-controller.service: Access denied'};
    const before = tv.owned().length;
    const r = await runMain(['recover'], tv.sys());
    assert.strictEqual(r.code, 1);
    assert.match(r.errors.join(), /may still be running \(control socket listening\); systemctl stop failed \(Failed to stop/);
    assert.strictEqual(tv.owned().length, before, 'nothing changed');
    // Even a successful-looking systemctl does not override a live socket.
    tv.systemctl = null;
    assert.strictEqual((await runMain(['recover'], tv.sys())).code, 1);
  } finally { srv.close(); tv.cleanup(); }
});

// ----------------------------------------------------- R3: boot identity

test('R3: a persisted state tagged "unknown" is never trusted - unrelated identical rules survive recovery', () => withTV(tv => {
  // Previous boot without a boot id wrote ownership of these rules...
  tv.bootIdValue = 'unknown';
  tv.setRunVolatile(false);
  const prev = store.initialState(store.defaults(), false, 'unknown');
  prev.owned = true;
  prev.rules = [{pref: 11199, text: 'from all prohibit'}, {pref: 11100, text: 'from all ipproto udp dport 53 prohibit'}];
  fs.writeFileSync(tv.paths.state, JSON.stringify(prev));
  // ...and after the restart another tool happens to own identical rules.
  tv.rules.push([11199, 'from all prohibit'], [11100, 'from all ipproto udp dport 53 prohibit']);
  [true, false].forEach(volatile => {
    tv.setRunVolatile(volatile);
    ['unknown', 'b00t-0042'].forEach(id => {
      tv.bootIdValue = id;
      const r = ctlOf(tv, {recovery: true});
      assert.strictEqual(r.state.owned, false, id + '/' + volatile);
      const notes = r.recover(false);
      assert.ok(tv.rules.some(x => x[0] === 11199) && tv.rules.some(x => x[0] === 11100), 'not removed: ' + id + '/' + volatile);
      assert.match(notes.join(' '), /cannot be proven/);
      fs.writeFileSync(tv.paths.state, JSON.stringify(prev));
    });
  });
}));

test('R3: without a boot id, ownership lives only in a RAM-backed /run and dies with a reboot', () => withTV(tv => {
  tv.bootIdValue = 'unknown';
  const ctl = ctlOf(tv);
  assert.strictEqual(ctl.tracking, 'volatile');
  ctl.handle({action: 'privacy'});
  assert.strictEqual(ctl.status().verified, true);
  assert.ok(fs.existsSync(tv.paths.volatileState));
  assert.ok(!fs.existsSync(tv.paths.state), 'nothing persisted across reboots');
  // A controller restart in the same boot still owns the rules.
  ctlOf(tv).handle({action: 'online'});
  assert.strictEqual(tv.owned().length, 0);
  ctlOf(tv).handle({action: 'privacy'});
  tv.reboot();
  tv.bootIdValue = 'unknown';
  tv.rules.push([11199, 'from all prohibit']); // identical rule, someone else's
  ctlOf(tv, {recovery: true}).recover(false);
  assert.ok(tv.rules.some(r => r[0] === 11199), 'previous boot ownership is gone with /run');
}));

test('R3: without a boot id and without a RAM-backed /run, activation is refused before any change', () => withTV(tv => {
  tv.bootIdValue = 'unknown';
  tv.setRunVolatile(false);
  const ctl = ctlOf(tv);
  assert.strictEqual(ctl.tracking, 'none');
  const st = ctl.status();
  assert.strictEqual(st.supported, false);
  assert.match(st.unsupportedReasons.join(), /Ownership of network changes cannot be established/);
  assert.throws(() => ctl.handle({action: 'privacy'}), /Ownership of network changes cannot be established/);
  assert.strictEqual(tv.owned().length, 0);
  assert.strictEqual(tv.getV6('wlan0'), '0');
  // Startup protection path (non-initial apply) also changes nothing.
  ctl.state.mode = 'privacy';
  ctl.tick();
  assert.strictEqual(tv.owned().length, 0);
  assert.strictEqual(tv.getV6('wlan0'), '0');
  assert.strictEqual(ctl.state.owned, false);
  assert.match(ctl.status().networkError, /cannot be established/);
  assert.ok(!fs.existsSync(tv.paths.state) && !fs.existsSync(tv.paths.volatileState));
}));

test('R3: old /run state is only trusted when /run is RAM-backed', () => withTV(tv => {
  fs.writeFileSync(tv.paths.legacyState, JSON.stringify({mode: 'privacy', owned: true, deadline: 0, ipv6: {}, v6Initialized: false}));
  tv.setRunVolatile(false);
  assert.strictEqual(ctlOf(tv).stateSource, 'unproven');
  tv.setRunVolatile(true);
  assert.strictEqual(ctlOf(tv).stateSource, 'legacy');
}));

test('R3: /run volatility is read from /proc/mounts (longest prefix, escapes, missing file)', () => {
  const d = tmpDir('localmode-mounts-');
  try {
    const m = path.join(d, 'mounts');
    const check = (text, dir) => { fs.writeFileSync(m, text); return store.isVolatile(dir, m); };
    assert.strictEqual(check('/dev/root / ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\n', '/run/localmode'), true);
    assert.strictEqual(check('/dev/root / ext4 rw 0 0\n', '/run/localmode'), false);
    assert.strictEqual(check('tmpfs /run tmpfs rw 0 0\n/dev/sda1 /run/localmode ext4 rw 0 0\n', '/run/localmode'), false);
    assert.strictEqual(check('tmpfs /run tmpfs rw 0 0\n', '/runner/x'), false, 'path boundary');
    assert.strictEqual(check('tmpfs /my\\040run tmpfs rw 0 0\n', '/my run/x'), true);
    assert.strictEqual(check('ramfs / ramfs rw 0 0\n', '/run/localmode'), true);
    assert.strictEqual(store.isVolatile('/run/localmode', path.join(d, 'missing')), false);
  } finally { fs.rmSync(d, {recursive: true, force: true}); }
});

// ----------------------------------------------------- R4: IPv6 restoration

test('R4: an interface created right before release (no tick) is restored to the saved default', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  tv.connect('usb0', '192.168.77.50/24'); // inherits the disabled default
  assert.strictEqual(tv.getV6('usb0'), '1');
  const st = ctl.handle({action: 'online'});
  assert.strictEqual(tv.getV6('usb0'), '0');
  assert.strictEqual(st.degraded, null);
  assert.strictEqual(tv.getV6('eth0'), '1', 'previously saved values preserved');
  assert.strictEqual(tv.getV6('wlan0'), '0');
  assert.strictEqual(tv.getV6('default'), '0');
}));

test('R4: with IPv6 originally disabled by default, a new interface stays disabled after release', () => withTV(tv => {
  tv.setV6('default', '1');
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  tv.connect('usb0', '192.168.77.50/24');
  ctl.handle({action: 'online'});
  assert.strictEqual(tv.getV6('usb0'), '1');
  assert.strictEqual(tv.getV6('wlan0'), '0', 'explicit per-interface value preserved');
  assert.strictEqual(tv.getV6('default'), '1');
}));

test('R4: rollback after failed activation also restores interfaces created during activation', () => withTV(tv => {
  const ctl = ctlOf(tv);
  const orig = tv.exec.bind(tv);
  tv.exec = (f, a) => {
    if (a && a[0] === '-6' && a[1] === 'route') {
      if (!fs.existsSync(tv.paths.v6Root + '/usb0')) tv.connect('usb0', '192.168.77.50/24');
      return {ok: true, out: 'via fe80::1', err: ''}; // verification fails
    }
    return orig(f, a);
  };
  assert.throws(() => ctl.handle({action: 'privacy'}), /verification failed/);
  assert.strictEqual(tv.getV6('usb0'), '0');
  assert.strictEqual(ctl.status().degraded, null);
  assert.strictEqual(tv.owned().length, 0);
}));
