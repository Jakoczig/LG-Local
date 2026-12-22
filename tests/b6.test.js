'use strict';
// Regressions from physical testing on the LG B6 (webOS 11.2.0): the kernel
// boot_id stays identical across real reboots, /run is RAM-backed, and
// /etc/hosts may be read-only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {FakeTV} = require('./helpers/faketv');
const {createController} = require('../service/lib/engine');
const store = require('../service/lib/store');
const hosts = require('../service/lib/hosts');

function setup(opts) {
  const tv = new FakeTV(opts);
  tv.connect('wlan0', '192.168.77.20/24', '192.168.77.1');
  tv.setV6('wlan0', '0');
  return tv;
}
const ctlOf = (tv, opts) => createController(tv.sys(), opts);
function withTV(fn, opts) { const tv = setup(opts); try { return fn(tv); } finally { tv.cleanup(); } }

test('B6: after a reboot with an UNCHANGED boot id, identical rules from another tool are not trusted or removed', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'hostAdd', host: 'media.example.test', ip: '192.168.77.10'});
  ctl.handle({action: 'lanAdd', cidr: '192.168.30.0/24'});
  ctl.handle({action: 'privacy'});
  const ours = tv.owned().map(r => r.slice());
  const bootId = tv.bootIdValue;
  tv.reboot({keepBootId: true});
  assert.strictEqual(tv.bootIdValue, bootId, 'same boot id, as on the B6');
  assert.ok(!fs.existsSync(tv.paths.volatileState), 'ownership record died with /run');
  // Another tool now holds rules identical to the ones Local Mode had.
  ours.forEach(r => tv.rules.push(r));
  const r = ctlOf(tv, {recovery: true});
  assert.strictEqual(r.state.owned, false);
  const notes = r.recover(false);
  assert.deepStrictEqual(tv.owned().sort(), ours.sort(), 'nothing removed');
  assert.match(notes.join(' '), /cannot be proven[\s\S]*NOT removed/);
  // Persistent user configuration survived the reboot.
  const cfg = ctlOf(tv).config;
  assert.deepStrictEqual(cfg.hosts, {'media.example.test': '192.168.77.10'});
  assert.deepStrictEqual(cfg.lan.exceptions, ['192.168.30.0/24']);
}));

test('B6: an old persistent ownership record is never trusted, even with a matching valid boot id', () => withTV(tv => {
  // Written by an earlier 0.2.0 build into the root directory, same boot id.
  const old = store.initialState(store.defaults(), false, tv.bootIdValue);
  old.owned = true;
  old.rules = [{pref: 11199, text: 'from all prohibit'}, {pref: 11100, text: 'from all ipproto udp dport 53 prohibit'}];
  old.ipv6 = {default: '0', wlan0: '0'};
  fs.writeFileSync(tv.paths.state, JSON.stringify(old));
  tv.rules.push([11199, 'from all prohibit'], [11100, 'from all ipproto udp dport 53 prohibit']);
  tv.setV6('wlan0', '1');
  const r = ctlOf(tv, {recovery: true});
  assert.strictEqual(r.stateSource, 'unproven');
  r.recover(false);
  assert.ok(tv.rules.some(x => x[0] === 11199) && tv.rules.some(x => x[0] === 11100), 'not removed');
  assert.strictEqual(tv.getV6('wlan0'), '1', 'IPv6 not "restored" from an unproven record');
}));

test('B6: ownership records go to the RAM-backed /run even when a valid boot id exists', () => withTV(tv => {
  const ctl = ctlOf(tv);
  assert.strictEqual(ctl.tracking, 'volatile');
  ctl.handle({action: 'privacy'});
  assert.ok(fs.existsSync(tv.paths.volatileState));
  assert.ok(!fs.existsSync(tv.paths.state), 'no persistent ownership record');
  // Same boot (controller restart): ownership is kept and released normally.
  ctlOf(tv).handle({action: 'online'});
  assert.ok(fs.existsSync(tv.paths.config) && fs.lstatSync(tv.paths.config).isFile(), 'user configuration is persistent (root directory)');
  assert.ok(!fs.existsSync(tv.paths.state));
  assert.strictEqual(tv.owned().length, 0);
  assert.strictEqual(tv.getV6('wlan0'), '0');
}));

test('B6: a valid boot id alone is not enough - non-volatile /run means activation is refused', () => withTV(tv => {
  tv.setRunVolatile(false);
  const ctl = ctlOf(tv);
  assert.strictEqual(ctl.tracking, 'none');
  assert.throws(() => ctl.handle({action: 'privacy'}), /cannot be established/);
  assert.strictEqual(tv.owned().length, 0);
  assert.ok(!fs.existsSync(tv.paths.state) && !fs.existsSync(tv.paths.volatileState));
}));

test('B6: startup protection still works across a reboot with an unchanged boot id', () => withTV(tv => {
  const ctl = ctlOf(tv);
  ctl.handle({action: 'privacy'});
  ctl.handle({action: 'boot', enabled: true});
  tv.reboot({keepBootId: true});
  const booted = ctlOf(tv, {boot: true});
  assert.strictEqual(booted.state.mode, 'privacy');
  booted.tick();
  assert.strictEqual(booted.status().verified, true);
  booted.handle({action: 'online'});
  assert.strictEqual(tv.owned().length, 0);
}));

function readOnlyHosts(tv, fn) {
  const orig = fs.openSync;
  fs.openSync = function (p, flags) {
    if (p === tv.paths.hosts && typeof flags === 'number' && (flags & (fs.constants.O_RDWR | fs.constants.O_WRONLY))) {
      const e = new Error("EROFS: read-only file system, open '" + p + "'"); e.code = 'EROFS'; throw e;
    }
    return orig.apply(fs, arguments);
  };
  try { return fn(); } finally { fs.openSync = orig; }
}

test('B6: a read-only /etc/hosts gives an actionable warning and does not block protection or removal', () => withTV(tv => {
  const ctl = ctlOf(tv);
  readOnlyHosts(tv, () => {
    const err = (() => { try { ctl.handle({action: 'hostAdd', host: 'media.example.test', ip: '192.168.77.10'}); } catch (e) { return e; } })();
    assert.ok(err, 'refused');
    assert.strictEqual(err.message, hosts.READ_ONLY_HOSTS);
    assert.match(err.message, /read-only[\s\S]*"Block system updates" may provide the required writable hosts file/);
    assert.match(err.message, /does not change Homebrew settings/);
    assert.deepStrictEqual(ctl.config.hosts, {}, 'not saved');
    ctl.handle({action: 'privacy'});
    assert.strictEqual(ctl.status().verified, true, 'protection unaffected');
    ctl.handle({action: 'reset'});
    assert.strictEqual(tv.owned().length, 0, 'removal completes despite the read-only hosts file');
  });
}));

test('B6: Local Mode never references or writes Homebrew\'s startup.sh', () => {
  const root = path.join(__dirname, '..');
  const files = [];
  const walk = d => fs.readdirSync(path.join(root, d)).forEach(f => {
    const rel = d + '/' + f;
    if (fs.statSync(path.join(root, rel)).isDirectory()) walk(rel); else if (/\.(js|sh|json|html)$/.test(f)) files.push(rel);
  });
  walk('app'); walk('service');
  files.forEach(f => {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(src, /startup\.sh/, f);
    (src.match(/org\.webosbrew\.hbchannel[^\s"']*/g) || []).forEach(m =>
      assert.strictEqual(m, 'org.webosbrew.hbchannel.service/elevate-service', f + ': ' + m));
  });
});

// Obsolete persistent ownership records (root state.json from earlier 0.2.0
// builds) are never parsed or trusted: malformed ones must not block startup,
// valid-looking ones must not establish ownership, and none is modified.
const OBSOLETE = {
  malformed: '{not json',
  empty: '',
  binary: Buffer.from([0, 255, 254, 1, 2, 3]),
  oversized: 'x'.repeat(300000),
  'wrong schema': JSON.stringify({version: 99, owned: 'yes', rules: 'all'}),
  'stale but valid-looking': null // filled in per TV (matching boot id)
};

Object.keys(OBSOLETE).forEach(kind => {
  test('B6: an obsolete persistent record (' + kind + ') never blocks startup or establishes ownership', () => withTV(tv => {
    let content = OBSOLETE[kind];
    if (content === null) {
      const old = store.initialState(store.defaults(), false, tv.bootIdValue);
      old.owned = true;
      old.rules = [{pref: 11199, text: 'from all prohibit'}];
      content = JSON.stringify(old);
      tv.rules.push([11199, 'from all prohibit']); // someone else's identical rule
    }
    fs.writeFileSync(tv.paths.state, content);
    const before = fs.readFileSync(tv.paths.state);
    const ctl = ctlOf(tv, {boot: true, persistMigration: true});
    assert.strictEqual(ctl.stateSource, 'unproven');
    assert.strictEqual(ctl.state.owned, false);
    const notes = ctlOf(tv, {recovery: true}).recover(false);
    if (kind === 'stale but valid-looking') {
      assert.ok(tv.rules.some(r => r[0] === 11199), 'not removed on the basis of the old record');
      assert.match(notes.join(' '), /cannot be proven/);
      tv.rules = tv.rules.filter(r => r[0] !== 11199);
    }
    // Normal operation is unaffected and uses only the runtime record in /run.
    ctlOf(tv).handle({action: 'privacy'});
    assert.strictEqual(ctlOf(tv).status().verified, true);
    ctlOf(tv).handle({action: 'online'});
    assert.strictEqual(tv.owned().length, 0);
    assert.ok(fs.readFileSync(tv.paths.state).equals(before), 'obsolete record left byte-for-byte unchanged');
    assert.ok(!fs.existsSync(tv.paths.state + '.invalid'));
  }));
});

test('B6: an obsolete record that is a directory or a dangling symlink does not block startup', () => withTV(tv => {
  fs.mkdirSync(tv.paths.state);
  assert.strictEqual(ctlOf(tv).stateSource, 'unproven');
  fs.rmdirSync(tv.paths.state);
  fs.symlinkSync(path.join(tv.dir, 'nowhere'), tv.paths.state);
  assert.strictEqual(ctlOf(tv).stateSource, 'unproven');
}));

test('B6: legitimate runtime records in /run are still strictly validated', () => withTV(tv => {
  fs.writeFileSync(tv.paths.volatileState, '{not json');
  assert.throws(() => ctlOf(tv));
  fs.writeFileSync(tv.paths.volatileState, JSON.stringify(Object.assign(store.initialState(store.defaults(), false, tv.bootIdValue), {owned: 'yes'})));
  assert.throws(() => ctlOf(tv), /Invalid runtime state/);
  // Recovery sets the damaged runtime record aside but never touches the obsolete one.
  fs.writeFileSync(tv.paths.state, '{also bad');
  ctlOf(tv, {recovery: true}).recover(false);
  assert.ok(fs.existsSync(tv.paths.volatileState + '.invalid'));
  assert.strictEqual(fs.readFileSync(tv.paths.state, 'utf8'), '{also bad');
}));

test('B6: with a non-volatile /run, malformed /run leftovers are only noted, never parsed', () => withTV(tv => {
  tv.setRunVolatile(false);
  fs.writeFileSync(tv.paths.volatileState, '{bad');
  fs.writeFileSync(tv.paths.legacyState, '{bad');
  const ctl = ctlOf(tv);
  assert.strictEqual(ctl.stateSource, 'unproven');
  assert.throws(() => ctl.handle({action: 'privacy'}), /cannot be established/);
}));
