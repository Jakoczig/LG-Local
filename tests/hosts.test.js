'use strict';
// Hostname overrides: validation, conflicts, preservation, jail sync, safety.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const hosts = require('../service/lib/hosts');
const {FakeTV} = require('./helpers/faketv');
const {createController} = require('../service/lib/engine');

const base = '127.0.0.1 localhost\n::1 localhost\n127.0.0.1 snu.lge.com # webosbrew\n';
const map = {'media.example.test': '192.168.77.10'};

test('transform is idempotent and preserves unowned lines', () => {
  const patched = hosts.transformHosts(base, map);
  assert.ok(patched.startsWith(base));
  assert.ok(patched.includes('192.168.77.10 media.example.test # localmode-managed'));
  assert.strictEqual(hosts.transformHosts(patched, map), patched);
  assert.strictEqual(hosts.cleanOwned(patched).trim(), base.trim());
});

test('conflicting unmanaged entries are refused, matching ones are not duplicated', () => {
  assert.throws(() => hosts.transformHosts(base + '192.168.77.99 media.example.test\n', map), /Conflicting unmanaged hosts entry/);
  assert.throws(() => hosts.transformHosts(base + '192.168.77.99 alias MEDIA.example.test # mixed case\n', map), /Conflicting/);
  const same = hosts.transformHosts(base + '192.168.77.10 media.example.test\n', map);
  assert.ok(!same.includes('localmode-managed'), 'identical unmanaged entry is reused, not duplicated');
  // A commented-out entry is not a conflict.
  assert.ok(hosts.transformHosts(base + '# 10.0.0.1 media.example.test\n', map).includes('# localmode-managed'));
});

test('hostname and address validation', () => {
  ['bad;command', 'UPPER.example.test', 'single', '-x.example.test', 'a..b', 'x'.repeat(64) + '.test'].forEach(h =>
    assert.throws(() => hosts.validateHost(h, '192.168.0.10'), /hostname/, h));
  ['snu.lge.com', 'lge.com', 'x.lgtvsdp.com', 'localhost.localdomain.lge.com', 'repo.webosbrew.org'].forEach(h =>
    assert.throws(() => hosts.validateHost(h, '192.168.0.10'), /reserved/, h));
  assert.throws(() => hosts.validateHost('localhost', '192.168.0.10'));
  ['8.8.8.8', '192.168.0.255', '10.0.0.0', '100.64.0.1', '192.168.0.010', '1.2.3', ''].forEach(a =>
    assert.throws(() => hosts.validateHost('ok.example.test', a), /private LAN IPv4/, a));
  ['10.2.3.4', '172.20.1.1', '192.168.50.7'].forEach(a => hosts.validateHost('ok.example.test', a));
});

test('adoption of managed lines (upgrade without saved config) ignores invalid ones', () => {
  const text = base + '192.168.77.10 media.example.test # localmode-managed\n8.8.8.8 evil.example.test # localmode-managed\n';
  assert.deepStrictEqual(hosts.managedMappings(text), map);
});

test('controller sync: system hosts and Native Jelly jail, rollback on conflict', () => {
  const tv = new FakeTV({jailHosts: '127.0.0.1 localhost\n10.9.9.9 jail-only.example.test\n'});
  try {
    const ctl = createController(tv.sys());
    ctl.handle({action: 'hostAdd', host: 'media.example.test', ip: '192.168.77.10'});
    const jail = path.join(tv.paths.jailRoot, 'com.sostk.nativejelly/etc/hosts');
    assert.match(fs.readFileSync(tv.paths.hosts, 'utf8'), /192\.168\.77\.10 media\.example\.test # localmode-managed/);
    assert.match(fs.readFileSync(jail, 'utf8'), /media\.example\.test # localmode-managed/);
    assert.match(fs.readFileSync(jail, 'utf8'), /jail-only/, 'jail lines preserved');
    // Conflict in the jail: refused, system file rolled back to the previous mappings.
    fs.appendFileSync(jail, '10.1.1.1 other.example.test\n');
    assert.throws(() => ctl.handle({action: 'hostAdd', host: 'other.example.test', ip: '192.168.77.11'}), /Conflicting/);
    assert.doesNotMatch(fs.readFileSync(tv.paths.hosts, 'utf8'), /other\.example\.test/);
    assert.deepStrictEqual(ctl.config.hosts, map);
    // A conflicting line added later is reported, never overwritten.
    fs.appendFileSync(tv.paths.hosts, '10.3.3.3 media.example.test\n');
    ctl.tick();
    assert.match(ctl.status().hostError, /Conflicting/);
    assert.match(fs.readFileSync(tv.paths.hosts, 'utf8'), /10\.3\.3\.3 media\.example\.test/);
    ctl.handle({action: 'hostRemove', host: 'media.example.test'});
    assert.throws(() => ctl.handle({action: 'hostRemove', host: 'nope.example.test'}), /Unknown hostname/);
  } finally { tv.cleanup(); }
});

test('missing jail hosts file is created from the system file; missing jail is ignored', () => {
  const tv = new FakeTV({jailHosts: null});
  try {
    const ctl = createController(tv.sys());
    ctl.handle({action: 'hostAdd', host: 'media.example.test', ip: '192.168.77.10'});
    const jail = path.join(tv.paths.jailRoot, 'com.sostk.nativejelly/etc/hosts');
    assert.match(fs.readFileSync(jail, 'utf8'), /snu\.lge\.com # webosbrew[\s\S]*media\.example\.test/);
    fs.rmSync(path.join(tv.paths.jailRoot, 'com.sostk.nativejelly'), {recursive: true});
    ctl.handle({action: 'hostAdd', host: 'b.example.test', ip: '192.168.77.12'});
  } finally { tv.cleanup(); }
});

test('symlinked jail components and hard-linked hosts files are refused', () => {
  const tv = new FakeTV();
  try {
    const victim = path.join(tv.dir, 'victim');
    fs.writeFileSync(victim, 'do not touch\n');
    const etc = path.join(tv.paths.jailRoot, 'com.sostk.nativejelly/etc');
    fs.rmSync(etc, {recursive: true});
    fs.mkdirSync(path.join(tv.dir, 'elsewhere'));
    fs.symlinkSync(path.join(tv.dir, 'elsewhere'), etc);
    const ctl = createController(tv.sys());
    assert.throws(() => ctl.handle({action: 'hostAdd', host: 'media.example.test', ip: '192.168.77.10'}), /ELOOP|ENOTDIR/);
    fs.rmSync(etc);
    fs.mkdirSync(etc);
    fs.linkSync(victim, path.join(etc, 'hosts'));
    assert.throws(() => ctl.handle({action: 'hostAdd', host: 'media.example.test', ip: '192.168.77.10'}), /Unsafe hosts file/);
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'do not touch\n');
  } finally { tv.cleanup(); }
});

test('override limit and warning for targets outside the allowed LAN', () => {
  const tv = new FakeTV();
  try {
    tv.connect('wlan0', '192.168.77.20/24', '192.168.77.1');
    const ctl = createController(tv.sys());
    ctl.handle({action: 'hostAdd', host: 'far.example.test', ip: '10.8.0.5'});
    assert.deepStrictEqual(ctl.status().hostWarnings, ['far.example.test points outside the allowed local networks.']);
    for (let i = 1; i < hosts.MAX_HOSTS; i++) ctl.handle({action: 'hostAdd', host: 'h' + i + '.example.test', ip: '192.168.77.' + (i + 1)});
    assert.throws(() => ctl.handle({action: 'hostAdd', host: 'one-more.example.test', ip: '192.168.77.200'}), /Maximum 32/);
  } finally { tv.cleanup(); }
});
