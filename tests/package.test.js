'use strict';
// Packaging reproducibility, syntax, and "no hardcoded owner settings" guards.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..');
const shipped = () => {
  const out = [];
  const walk = d => fs.readdirSync(path.join(ROOT, d)).forEach(f => {
    const rel = d + '/' + f;
    if (fs.statSync(path.join(ROOT, rel)).isDirectory()) walk(rel);
    else if (/\.(js|sh|json|html|css)$/.test(f)) out.push(rel);
  });
  walk('app'); walk('service');
  return out;
};

function build(out) {
  const r = cp.spawnSync('python3', ['-I', path.join(ROOT, 'build.py'), '--out', out], {encoding: 'utf8', env: Object.assign({}, process.env, {SOURCE_DATE_EPOCH: '0'})});
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.match(/sha256 ([0-9a-f]{64})/)[1];
}

test('IPK build is byte-for-byte reproducible and contains exactly the app and service', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localmode-build-'));
  try {
    const a = build(path.join(dir, 'a'));
    const b = build(path.join(dir, 'b'));
    assert.strictEqual(a, b);
    const ipk = fs.readdirSync(path.join(dir, 'a')).find(f => f.endsWith('.ipk'));
    assert.match(ipk, /^org\.localmode\.tv_\d+\.\d+\.\d+_all\.ipk$/);
    const x = path.join(dir, 'x');
    fs.mkdirSync(x);
    assert.strictEqual(cp.spawnSync('ar', ['x', path.join(dir, 'a', ipk)], {cwd: x}).status, 0);
    const list = cp.spawnSync('tar', ['tzf', 'data.tar.gz'], {cwd: x, encoding: 'utf8'}).stdout.split('\n').filter(l => l && !l.endsWith('/'));
    const expected = shipped().filter(f => !f.endsWith('.md')).map(f => f.startsWith('app/')
      ? 'usr/palm/applications/org.localmode.tv/' + f.slice(4)
      : 'usr/palm/services/org.localmode.tv.service/' + f.slice(8))
      .concat(['usr/palm/applications/org.localmode.tv/icon.png', 'usr/palm/applications/org.localmode.tv/largeIcon.png', 'usr/palm/applications/org.localmode.tv/LICENSE', 'usr/palm/packages/org.localmode.tv/packageinfo.json']);
    assert.deepStrictEqual(list.sort(), expected.sort());
    const notice = cp.spawnSync('tar', ['xOf', 'data.tar.gz', 'usr/palm/applications/org.localmode.tv/LICENSE'], {cwd: x});
    assert.strictEqual(notice.status, 0, notice.stderr.toString());
    assert.deepStrictEqual(notice.stdout, fs.readFileSync(path.join(ROOT, 'LICENSE')));
    assert.ok(!list.some(f => /tests?\/|\.git|dist\//.test(f)));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('all JavaScript parses and shell scripts pass sh -n', () => {
  shipped().filter(f => f.endsWith('.js')).forEach(f => {
    const r = cp.spawnSync(process.execPath, ['--check', path.join(ROOT, f)], {encoding: 'utf8'});
    assert.strictEqual(r.status, 0, f + ': ' + r.stderr);
  });
  // The TV's /bin/sh may be BusyBox ash; check with it too when available.
  const shells = [['sh', '-n']];
  if (cp.spawnSync('busybox', ['true']).status === 0) shells.push(['busybox', 'sh', '-n']);
  shipped().filter(f => f.endsWith('.sh')).forEach(f => shells.forEach(s => {
    const r = cp.spawnSync(s[0], s.slice(1).concat(path.join(ROOT, f)), {encoding: 'utf8'});
    assert.strictEqual(r.status, 0, s.join(' ') + ' ' + f + ': ' + r.stderr);
  }));
});

test('service code avoids syntax newer than the firmware Node runtime may support', () => {
  shipped().filter(f => f.startsWith('service/') && f.endsWith('.js')).forEach(f => {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/'(?:[^'\\]|\\.)*'|\/\/.*$/gm, "''");
    assert.doesNotMatch(src, /\?\.[\w([]|\?\?=?|\|\|=|&&=|\bclass\s+\w+\s*\{[^}]*#\w|\bimport\s|\bawait\b|\basync\b/, f);
  });
  const ui = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
  assert.doesNotMatch(ui, /=>|\bconst\b|\blet\b|`/, 'UI stays ES5 for older webOS browsers');
});

const DOMAINS = new Set(['service.example.org', 'lge.com', 'lgtvsdp.com', 'lgappstv.com', 'lgsmartad.com', 'webosbrew.org']);
test('no hardcoded owner networks, domains or addresses in shipped code', () => {
  // Every IPv4 literal must be a well-known constant or a documented example.
  const allowed = new Set(['1.1.1.1', '8.8.8.8', '224.0.0.0', '239.255.255.250', '10.0.0.0', '172.16.0.0', '192.168.0.0',
    '127.0.0.1', '0.0.0.0', '192.168.20.0', '192.168.20.7', '192.168.0.20']);
  shipped().forEach(f => {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    (src.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) || []).forEach(ip => assert.ok(allowed.has(ip), f + ' contains ' + ip));
    // Only placeholder domains plus LG/Homebrew names used in the reserved list and app IDs.
    (src.match(/\b(?:[a-z0-9-]+\.)+(?:org|com|net|io|me|eu|hu|de|uk|info|xyz|app|cloud|duckdns|ddns)\b/g) || []).forEach(d =>
      assert.ok(DOMAINS.has(d), f + ' contains domain ' + d));
  });
});

test('version is consistent across app, service and package metadata', () => {
  const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/appinfo.json'), 'utf8')).version;
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(ROOT, 'service/package.json'), 'utf8')).version, v);
  assert.strictEqual(require('../service/lib/system').VERSION, v);
  assert.strictEqual(require('../service/service').VERSION, v);
  assert.match(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), new RegExp('## ' + v.replace(/\./g, '\\.')));
});
