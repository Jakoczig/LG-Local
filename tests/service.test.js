'use strict';
// LS2 gateway authorization/allowlist and the root controller socket.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const service = require('../service/service');
const store = require('../service/lib/store');

test('only the Local Mode app (with optional numeric instance suffix) may call', () => {
  ['org.localmode.tv', 'org.localmode.tv-1', 'org.localmode.tv-20'].forEach(s => assert.ok(service.allowed(s), s));
  ['org.localmode.tvx', 'org.localmode.tv-', 'org.localmode.tv-1a', 'com.evil.app', 'org.localmode.tv.service', '', null, undefined, 42, {}]
    .forEach(s => assert.ok(!service.allowed(s), String(s)));
});

test('method allowlist: no LAN, shell, file or arbitrary operations from the app', () => {
  assert.deepStrictEqual(Object.keys(service.METHODS).sort(), ['boot', 'hostAdd', 'hostRemove', 'maintenance', 'online', 'privacy', 'reset', 'status']);
  ['lanAdd', 'lanRemove', 'lanAuto', 'exec', 'run', '__proto__', 'constructor', 'toString'].forEach(m =>
    assert.throws(() => service.buildRequest(m, {}), /Unknown operation/, m));
});

test('requests carry only typed, allowlisted fields', () => {
  assert.deepStrictEqual(service.buildRequest('maintenance', {minutes: 15, action: 'reset', extra: 'x'}), {action: 'maintenance', minutes: 15});
  assert.deepStrictEqual(service.buildRequest('status', {cmd: 'rm -rf /'}), {action: 'status'});
  assert.throws(() => service.buildRequest('maintenance', {minutes: '15'}), /Invalid minutes/);
  assert.throws(() => service.buildRequest('boot', {enabled: 'true'}), /Invalid enabled/);
  assert.throws(() => service.buildRequest('hostAdd', {host: 'a'.repeat(300), ip: '192.168.0.2'}), /Invalid host/);
  assert.throws(() => service.buildRequest('hostAdd', {host: 'a.example.test'}), /Invalid ip/);
});

test('on-demand launcher is used only when root-owned and private', () => {
  const st = (o) => Object.assign({isDirectory: () => o.dir, isFile: () => !o.dir, uid: 0, mode: o.dir ? 0o40700 : 0o100700, nlink: 1}, o);
  const fake = m => ({lstatSync: p => { if (!m[p]) throw new Error('ENOENT'); return m[p]; }});
  const ok = {'/var/lib/webosbrew/localmode': st({dir: true}), '/var/lib/webosbrew/localmode/boot.sh': st({})};
  assert.strictEqual(service.launcherSafe(fake(ok)), true);
  const variants = [
    {'/var/lib/webosbrew/localmode': st({dir: true, mode: 0o40755})},
    {'/var/lib/webosbrew/localmode': st({dir: true, uid: 1000})},
    {'/var/lib/webosbrew/localmode/boot.sh': st({mode: 0o100722})},
    {'/var/lib/webosbrew/localmode/boot.sh': st({uid: 5000})},
    {'/var/lib/webosbrew/localmode/boot.sh': st({nlink: 2})},
    {'/var/lib/webosbrew/localmode/boot.sh': undefined}
  ];
  variants.forEach(v => assert.strictEqual(service.launcherSafe(fake(Object.assign({}, ok, v))), false, JSON.stringify(v)));
});

test('controller directories must be private', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'localmode-dir-'));
  try {
    const d = path.join(dir, 'x');
    store.secureDir(d, false);
    assert.strictEqual(fs.statSync(d).mode & 0o777, 0o700);
    fs.chmodSync(d, 0o755);
    assert.throws(() => store.secureDir(d, false), /Unsafe directory/);
    fs.symlinkSync(dir, path.join(dir, 'link'));
    assert.throws(() => store.secureDir(path.join(dir, 'link'), false), /Unsafe directory/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('controller listens only on a Unix socket; no TCP/UDP listener or shell in privileged code', () => {
  const files = ['controller.js', 'service.js'].concat(fs.readdirSync(path.join(__dirname, '../service/lib')).map(f => 'lib/' + f));
  files.forEach(f => {
    const src = fs.readFileSync(path.join(__dirname, '../service', f), 'utf8');
    assert.doesNotMatch(src, /\blisten\(\s*\d|createSocket|require\('(http|https|dgram|tls)'\)/, f + ': network listener');
    assert.doesNotMatch(src, /\bexecSync\b|\bexec\(|shell:\s*true|\beval\(|new Function/, f + ': shell / dynamic code');
  });
  const ctl = fs.readFileSync(path.join(__dirname, '../service/controller.js'), 'utf8');
  assert.match(ctl, /server\.listen\(p\.sock/);
  assert.match(ctl, /chmodSync\(p\.sock, 0o600\)/);
});
