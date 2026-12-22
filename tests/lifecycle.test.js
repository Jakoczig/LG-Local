'use strict';
// IPv6 restoration, maintenance expiry, startup opt-in, failed activation
// rollback, recovery, uninstall and upgrade handling.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const {FakeTV} = require('./helpers/faketv');
const {createController, APP_GRACE_SECONDS} = require('../service/lib/engine');

function setup(opts) {
  const tv = new FakeTV(opts);
  tv.connect('wlan0', '192.168.77.20/24', '192.168.77.1');
  tv.setV6('wlan0', '0');
  tv.setV6('eth0', '1'); // user had IPv6 off on Ethernet: must stay off afterwards
  return tv;
}
const restart = (tv, opts) => createController(tv.sys(), opts);

test('IPv6: exact previous values restored, including new and vanished interfaces', () => {
  const tv = setup();
  try {
    const ctl = restart(tv);
    ctl.handle({action: 'privacy'});
    ['default', 'wlan0', 'eth0'].forEach(d => assert.strictEqual(tv.getV6(d), '1', d));
    assert.strictEqual(tv.getV6('lo'), '0', 'loopback untouched');
    assert.strictEqual(tv.getV6('all'), '0', '"all" untouched');
    // An interface created while protected inherits the disabled default.
    tv.connect('usb0', '192.168.77.99/24');
    assert.strictEqual(tv.getV6('usb0'), '1');
    ctl.tick();
    tv.removeInterface('eth0');
    ctl.handle({action: 'online'});
    assert.strictEqual(tv.getV6('default'), '0');
    assert.strictEqual(tv.getV6('wlan0'), '0');
    assert.strictEqual(tv.getV6('usb0'), '0', 'new interface returns to the saved default');
    tv.setV6('eth0', '1');
    assert.strictEqual(ctl.status().checks.ipv6, false);
  } finally { tv.cleanup(); }
});

test('IPv6 restore survives a controller restart', () => {
  const tv = setup();
  try {
    restart(tv).handle({action: 'privacy'});
    const again = restart(tv);
    assert.strictEqual(again.state.mode, 'privacy');
    again.tick();
    again.handle({action: 'online'});
    assert.strictEqual(tv.getV6('wlan0'), '0');
    assert.strictEqual(tv.getV6('eth0'), '1');
    assert.strictEqual(tv.owned().length, 0);
  } finally { tv.cleanup(); }
});

test('maintenance window releases, then expires back to privacy without the UI', () => {
  const tv = setup();
  try {
    let ctl = restart(tv);
    assert.throws(() => ctl.handle({action: 'maintenance', minutes: 15}), /Enable privacy/);
    ctl.handle({action: 'privacy'});
    assert.throws(() => ctl.handle({action: 'maintenance', minutes: 5}), /15, 30 or 60/);
    assert.throws(() => ctl.handle({action: 'maintenance', minutes: '15'}), /15, 30 or 60/);
    const st = ctl.handle({action: 'maintenance', minutes: 15});
    assert.strictEqual(st.mode, 'maintenance');
    assert.strictEqual(st.remaining, 900);
    assert.strictEqual(tv.owned().length, 0, 'internet open during maintenance');
    assert.strictEqual(tv.getV6('wlan0'), '0');
    tv.time += 600;
    ctl.tick();
    assert.strictEqual(ctl.status().remaining, 300);
    assert.strictEqual(tv.owned().length, 0);
    // The app UI being closed is irrelevant: the controller's tick enforces expiry.
    // Also survive a controller restart mid-window.
    ctl = restart(tv);
    tv.time += 300;
    ctl.tick();
    const after = ctl.status();
    assert.strictEqual(after.mode, 'privacy');
    assert.strictEqual(after.verified, true);
    assert.strictEqual(tv.getV6('wlan0'), '1');
  } finally { tv.cleanup(); }
});

test('ending maintenance early re-enables privacy', () => {
  const tv = setup();
  try {
    const ctl = restart(tv);
    ctl.handle({action: 'privacy'});
    ctl.handle({action: 'maintenance', minutes: 60});
    const st = ctl.handle({action: 'privacy'});
    assert.strictEqual(st.mode, 'privacy');
    assert.strictEqual(st.verified, true);
    assert.strictEqual(st.remaining, 0);
  } finally { tv.cleanup(); }
});

test('startup protection is opt-in, requires verification, and is cleared by Turn off', () => {
  const tv = setup();
  try {
    const ctl = restart(tv);
    assert.strictEqual(ctl.status().bootPrivacy, false);
    assert.strictEqual(fs.existsSync(tv.paths.hook), false);
    assert.throws(() => ctl.handle({action: 'boot', enabled: true}), /Verify privacy/);
    ctl.handle({action: 'privacy'});
    ctl.handle({action: 'boot', enabled: true});
    assert.strictEqual(fs.readlinkSync(tv.paths.hook), tv.paths.boot);
    // Reboot: /run is cleared; the boot start applies privacy.
    fs.unlinkSync(tv.paths.volatileState);
    tv.rules = tv.rules.filter(r => r[0] < 11000 || r[0] >= 12000);
    ['default', 'wlan0'].forEach(d => tv.setV6(d, '0'));
    const booted = restart(tv, {boot: true});
    assert.strictEqual(booted.state.mode, 'privacy');
    booted.tick();
    assert.strictEqual(booted.status().verified, true);
    booted.handle({action: 'online'});
    assert.strictEqual(booted.status().bootPrivacy, false);
    assert.strictEqual(fs.existsSync(tv.paths.hook), false);
    // Without startup protection a boot (or on-demand) start stays online.
    fs.unlinkSync(tv.paths.volatileState);
    assert.strictEqual(restart(tv, {boot: true}).state.mode, 'online');
  } finally { tv.cleanup(); }
});

test('startup hook refuses to replace a foreign file', () => {
  const tv = setup();
  try {
    fs.writeFileSync(tv.paths.hook, 'someone else');
    const ctl = restart(tv);
    ctl.handle({action: 'privacy'});
    assert.throws(() => ctl.handle({action: 'boot', enabled: true}), /occupied by another file/);
    assert.strictEqual(fs.readFileSync(tv.paths.hook, 'utf8'), 'someone else');
  } finally { tv.cleanup(); }
});

function assertClean(tv, ctl) {
  assert.strictEqual(tv.owned().length, 0, 'no owned rules left: ' + JSON.stringify(tv.owned()));
  assert.strictEqual(tv.getV6('default'), '0');
  assert.strictEqual(tv.getV6('wlan0'), '0');
  assert.strictEqual(tv.getV6('eth0'), '1');
  assert.strictEqual(ctl.state.mode, 'online');
  assert.strictEqual(ctl.state.owned, false);
}

test('failed activation rolls back: rule insertion failure at each step', () => {
  [11100, 11101, 11102, 11110, 11199].forEach(pref => {
    const tv = setup();
    try {
      tv.failAdd = p => p === pref;
      const ctl = restart(tv);
      assert.throws(() => ctl.handle({action: 'privacy'}), /Operation not permitted/, 'pref ' + pref);
      assertClean(tv, ctl);
    } finally { tv.cleanup(); }
  });
});

test('failed activation rolls back: IPv6 write failure and failed verification', () => {
  const tv = setup();
  try {
    const ctl = restart(tv);
    fs.chmodSync(tv.paths.v6Root + '/wlan0/disable_ipv6', 0o444);
    if (process.getuid && process.getuid() !== 0) {
      assert.throws(() => ctl.handle({action: 'privacy'}), /EACCES/);
      fs.chmodSync(tv.paths.v6Root + '/wlan0/disable_ipv6', 0o644);
      assertClean(tv, ctl);
    }
    fs.chmodSync(tv.paths.v6Root + '/wlan0/disable_ipv6', 0o644);
    tv.v6Route = true;
    // IPv6 route still reachable through an interface we cannot see in sysctl.
    tv.exec = (orig => (f, a) => a && a[0] === '-6' && a[1] === 'route' ? {ok: true, out: 'via fe80::1', err: ''} : orig(f, a))(tv.exec.bind(tv));
    assert.throws(() => ctl.handle({action: 'privacy'}), /verification failed.*"ipv6":false/);
    assertClean(tv, ctl);
  } finally { tv.cleanup(); }
});

test('failed repair keeps protection in place (fail closed)', () => {
  const tv = setup();
  try {
    const ctl = restart(tv);
    ctl.handle({action: 'privacy'});
    tv.rules.push([11160, 'from all lookup 99']);
    assert.throws(() => ctl.handle({action: 'privacy'}), /Unexpected routing rule/);
    assert.strictEqual(ctl.state.mode, 'privacy');
    assert.ok(tv.hasDeny());
  } finally { tv.cleanup(); }
});

test('rollback failure leaves the TV isolated, not open, and reports it', () => {
  const tv = setup();
  try {
    const ctl = restart(tv);
    ctl.handle({action: 'privacy'});
    tv.failDel = p => p === 11110;
    assert.throws(() => ctl.handle({action: 'online'}), /IPv4 rules could not all be removed/);
    assert.ok(tv.hasDeny(), 'final prohibit removed last, so still present');
    assert.strictEqual(tv.getV6('wlan0'), '1', 'IPv6 stays disabled while IPv4 is not released');
    tv.failDel = null;
    ctl.tick();
    assert.strictEqual(tv.owned().length, 0, 'next tick completes the release');
    assert.strictEqual(tv.getV6('wlan0'), '0');
    assert.strictEqual(ctl.status().degraded, null);
  } finally { tv.cleanup(); }
});

test('recovery: after a crash mid-activation, with /run cleared (unprovable), and with a corrupt state file', () => {
  // Crash after journaling but before all rules were added: state proves ownership.
  let tv = setup();
  try {
    tv.failAdd = p => p === 11110;
    const ctl = restart(tv);
    ctl.state.mode = 'privacy';
    assert.throws(() => ctl.apply(true));
    assert.ok(tv.owned().length > 0, 'partial rules present');
    const notes = restart(tv, {recovery: true}).recover(false);
    assert.deepStrictEqual(notes, []);
    assert.strictEqual(tv.owned().length, 0);
  } finally { tv.cleanup(); }

  // /run cleared while protected (without a reboot): ownership records are
  // gone, so ownership can no longer be proven and nothing is removed; the
  // user is told a restart clears the rules.
  tv = setup();
  try {
    restart(tv).handle({action: 'privacy'});
    const before = tv.owned().length;
    fs.readdirSync(tv.paths.run).forEach(f => fs.unlinkSync(tv.paths.run + '/' + f));
    tv.rules.push([10500, 'from all lookup 77']);
    const notes = restart(tv, {recovery: true}).recover(false);
    assert.strictEqual(tv.owned().length, before, 'unproven rules are not removed');
    assert.ok(tv.rules.some(r => r[0] === 10500), 'foreign rule kept');
    assert.match(notes.join(' '), /cannot be proven[\s\S]*restart/);
  } finally { tv.cleanup(); }

  // Corrupt state: ownership cannot be proven, so nothing is removed; the
  // user is told exactly what remains and that a restart clears it.
  tv = setup();
  try {
    restart(tv).handle({action: 'privacy'});
    const before = tv.owned().length;
    fs.writeFileSync(tv.paths.volatileState, '{not json');
    assert.throws(() => restart(tv));
    const notes = restart(tv, {recovery: true}).recover(false);
    assert.strictEqual(tv.owned().length, before, 'unproven rules are not removed');
    assert.match(notes.join(' '), /invalid/);
    assert.match(notes.join(' '), /cannot be proven[\s\S]*NOT removed/);
    assert.match(notes.join(' '), /restart the TV/);
    assert.ok(fs.existsSync(tv.paths.volatileState + '.invalid'));
  } finally { tv.cleanup(); }
});

test('recovery keeps hostnames; uninstall removes them; both remove the startup hook', () => {
  const tv = setup();
  try {
    const ctl = restart(tv);
    ctl.handle({action: 'hostAdd', host: 'media.example.test', ip: '192.168.77.10'});
    ctl.handle({action: 'privacy'});
    ctl.handle({action: 'boot', enabled: true});
    restart(tv, {recovery: true}).recover(false);
    assert.strictEqual(fs.existsSync(tv.paths.hook), false);
    assert.match(fs.readFileSync(tv.paths.hosts, 'utf8'), /media\.example\.test/);
    assert.strictEqual(JSON.parse(fs.readFileSync(tv.paths.config, 'utf8')).bootPrivacy, false);
    restart(tv, {recovery: true}).uninstall(false);
    assert.doesNotMatch(fs.readFileSync(tv.paths.hosts, 'utf8'), /media\.example\.test/);
    assert.doesNotMatch(fs.readFileSync(tv.paths.jailRoot + '/com.sostk.nativejelly/etc/hosts', 'utf8'), /localmode-managed/);
    assert.match(fs.readFileSync(tv.paths.hosts, 'utf8'), /snu\.lge\.com # webosbrew/, 'Homebrew lines untouched');
  } finally { tv.cleanup(); }
});

test('app removal: grace period for upgrades, then automatic uninstall', () => {
  const tv = setup();
  try {
    const ctl = restart(tv);
    ctl.handle({action: 'hostAdd', host: 'media.example.test', ip: '192.168.77.10'});
    ctl.handle({action: 'privacy'});
    fs.renameSync(tv.paths.appInfo, tv.paths.appInfo + '.x');
    assert.strictEqual(ctl.tick(), 'ok');
    tv.time += 30;
    assert.strictEqual(ctl.tick(), 'ok');
    assert.ok(tv.hasDeny(), 'protection stays during an upgrade');
    fs.renameSync(tv.paths.appInfo + '.x', tv.paths.appInfo); // upgrade finished
    tv.time += APP_GRACE_SECONDS;
    assert.strictEqual(ctl.tick(), 'ok');
    assert.strictEqual(ctl.state.mode, 'privacy');
    fs.unlinkSync(tv.paths.appInfo); // real uninstall
    ctl.tick();
    tv.time += APP_GRACE_SECONDS;
    assert.strictEqual(ctl.tick(), 'exit');
    assert.strictEqual(tv.owned().length, 0);
    assert.strictEqual(tv.getV6('wlan0'), '0');
    assert.doesNotMatch(fs.readFileSync(tv.paths.hosts, 'utf8'), /localmode-managed/);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(tv.paths.config, 'utf8')).hosts, {'media.example.test': '192.168.77.10'}, 'config kept for reinstall');
  } finally { tv.cleanup(); }
});

test('upgrade from 0.1.0: legacy rules released, legacy config migrated, managed lines adopted', () => {
  const tv = setup({hosts: '127.0.0.1 localhost\n192.168.77.10 media.example.test # localmode-managed\n'});
  try {
    // State written by 0.1.0 in /run while privacy was active (priorities 11000-11005).
    [[11000, 'from all ipproto udp dport 53 prohibit'], [11001, 'from all ipproto tcp dport 53 prohibit'],
      [11002, 'from all to 192.168.77.0/24 lookup main'], [11003, 'from all to 224.0.0.0/24 lookup main'],
      [11004, 'from all to 239.255.255.250 lookup main'], [11005, 'from all prohibit']].forEach(r => tv.rules.push(r));
    tv.setV6('default', '1'); tv.setV6('wlan0', '1');
    fs.writeFileSync(tv.paths.legacyState, JSON.stringify({mode: 'privacy', owned: true, deadline: 0, ipv6: {default: '0', wlan0: '0', eth0: '1'}, v6Initialized: true, error: ''}));
    const ctl = restart(tv, {persistMigration: true});
    assert.strictEqual(ctl.stateSource, 'legacy');
    assert.ok(!fs.existsSync(tv.paths.legacyState), 'legacy state migrated into the root directory');
    assert.strictEqual(JSON.parse(fs.readFileSync(tv.paths.volatileState, 'utf8')).layout, 1);
    assert.deepStrictEqual(ctl.config.hosts, {'media.example.test': '192.168.77.10'}, 'adopted from hosts file');
    ctl.tick(); // in-place: legacy rules replaced by the 0.2 layout
    assert.ok(!tv.rules.some(r => r[0] >= 11000 && r[0] <= 11005));
    assert.strictEqual(ctl.status().verified, true);
    ctl.handle({action: 'online'});
    assert.strictEqual(tv.owned().length, 0);
    assert.strictEqual(tv.getV6('wlan0'), '0');
    const cfg = JSON.parse(fs.readFileSync(tv.paths.config, 'utf8'));
    assert.strictEqual(cfg.version, 2);
    assert.deepStrictEqual(cfg.lan, {auto: true, exceptions: []});
  } finally { tv.cleanup(); }
});

test('recovery never removes 0.1.0-shaped rules without proof of ownership', () => {
  const tv = setup();
  try {
    const legacy = [[11000, 'from all ipproto udp dport 53 prohibit'], [11005, 'from all prohibit'], [11002, 'from all to 81.2.3.0/24 lookup main']];
    legacy.forEach(r => tv.rules.push(r));
    const notes = restart(tv, {recovery: true}).recover(false);
    assert.deepStrictEqual(tv.owned().sort((a, b) => a[0] - b[0]), legacy.sort((a, b) => a[0] - b[0]));
    assert.match(notes.join(' '), /priorities 11000, 11005/, 'reported (public-target look-alike not even reported)');
  } finally { tv.cleanup(); }
});
