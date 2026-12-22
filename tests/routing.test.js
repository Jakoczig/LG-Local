'use strict';
// Policy routing, subnet detection, network changes and capability refusal.
const test = require('node:test');
const assert = require('node:assert');
const {FakeTV} = require('./helpers/faketv');
const {createController} = require('../service/lib/engine');
const routing = require('../service/lib/routing');
const net = require('../service/lib/net');

function setup(opts) {
  const tv = new FakeTV(opts);
  tv.connect('wlan0', '192.168.77.20/24', '192.168.77.1');
  tv.setV6('wlan0', '0');
  tv.setV6('eth0', '0');
  return tv;
}

test('detects the active subnet only for interfaces with a default route', () => {
  const addrs = '1: lo    inet 127.0.0.1/8 scope host lo\n3: wlan0    inet 10.20.30.40/24 brd 10.20.30.255 scope global wlan0\n4: p2p0    inet 192.168.49.1/24 scope global p2p0';
  const r = net.detectLan(addrs, 'default via 10.20.30.1 dev wlan0\n10.20.30.0/24 dev wlan0 proto kernel scope link');
  assert.deepStrictEqual(r.networks.map(n => [n.cidr, n.dev, n.probe]), [['10.20.30.0/24', 'wlan0', '10.20.30.1']]);
  assert.strictEqual(net.detectLan(addrs, '').networks.length, 0, 'no default route means no automatic LAN');
});

test('refuses public, CGNAT and overly wide subnets', () => {
  const route = 'default via 1.2.3.1 dev eth0';
  const cases = {'100.64.3.9/10': 'not an RFC 1918', '81.2.3.4/24': 'not an RFC 1918', '10.1.2.3/8': 'wider than /16', '192.168.5.9/31': 'narrower'};
  Object.keys(cases).forEach(a => {
    const r = net.detectLan('2: eth0    inet ' + a + ' scope global eth0', route);
    assert.strictEqual(r.networks.length, 0, a);
    assert.match(r.rejected[0].reason, new RegExp(cases[a]), a);
  });
});

test('LAN exception validation', () => {
  assert.strictEqual(net.validateException('192.168.20.0/24').cidr, '192.168.20.0/24');
  assert.strictEqual(net.validateException('10.0.0.5').prefix, 32);
  assert.throws(() => net.validateException('10.0.0.0/8'), /\/16 or narrower/);
  assert.throws(() => net.validateException('192.168.20.7/24'), /network address/);
  assert.throws(() => net.validateException('8.8.8.0/24'), /RFC 1918/);
  assert.throws(() => net.validateException('192.168.20.0/24; reboot'), /network address/);
});

test('rule parsing normalizes numeric protocols and refuses duplicates', () => {
  assert.deepStrictEqual(routing.parseRules('11100:\tfrom all ipproto 17 dport 53 prohibit'), {11100: 'from all ipproto udp dport 53 prohibit'});
  assert.throws(() => routing.parseRules('1: a\n1: b'), /Duplicate/);
  assert.throws(() => routing.checkRules(Object.assign({5: 'from all lookup 42'}, routing.BASE), {}), /Unexpected routing rule/);
});

test('activation blocks WAN and DNS, allows the detected LAN, and verifies', () => {
  const tv = setup();
  try {
    const ctl = createController(tv.sys());
    ctl.handle({action: 'privacy'});
    const st = ctl.status();
    assert.strictEqual(st.verified, true);
    assert.deepStrictEqual(st.checks, {rules: true, ipv4: true, dns: true, ipv6: true, lan: true});
    assert.strictEqual(tv.routeGet('192.168.77.50').ok, true);
    assert.match(tv.routeGet('1.1.1.1').err, /Permission denied/);
    assert.match(tv.routeGet('192.168.77.1', 'udp', '53').err, /Permission denied/);
    assert.strictEqual(tv.routeGet('224.0.0.251').ok, true, 'mDNS allowed');
    assert.strictEqual(tv.routeGet('239.255.255.250').ok, true, 'SSDP allowed');
    assert.match(tv.routeGet('10.9.9.9').err, /Permission denied/, 'other private ranges are NOT allowed');
    assert.match(tv.routeGet('192.168.78.1').err, /Permission denied/);
    assert.deepStrictEqual(st.lan.networks, [{cidr: '192.168.77.0/24', dev: 'wlan0', auto: true, ok: true}]);
  } finally { tv.cleanup(); }
});

test('refuses to overwrite foreign policy rules', () => {
  const tv = setup();
  try {
    tv.rules.push([11150, 'from all lookup 42']);
    const ctl = createController(tv.sys());
    assert.throws(() => ctl.handle({action: 'privacy'}), /Unexpected routing rule at 11150/);
    assert.strictEqual(ctl.state.mode, 'online');
    assert.deepStrictEqual(tv.rules.map(r => r[0]).sort((a, b) => a - b), [0, 11150, 32766, 32767]);
    assert.strictEqual(tv.getV6('wlan0'), '0');
  } finally { tv.cleanup(); }
});

test('capability detection refuses unsupported TVs before changing anything', () => {
  const tv = setup({ipproto: false});
  try {
    const ctl = createController(tv.sys());
    assert.throws(() => ctl.handle({action: 'privacy'}), /Unsupported configuration: .*ipproto/);
    assert.strictEqual(tv.owned().length, 0);
    assert.strictEqual(ctl.status().supported, false);
  } finally { tv.cleanup(); }
  const tv2 = setup();
  try {
    require('fs').rmSync(tv2.paths.v6Root + '/default', {recursive: true});
    const ctl = createController(tv2.sys());
    assert.throws(() => ctl.handle({action: 'privacy'}), /IPv6 is present but cannot be disabled/);
    assert.strictEqual(tv2.owned().length, 0);
  } finally { tv2.cleanup(); }
  const tv3 = setup();
  try {
    tv3.rules = tv3.rules.filter(r => r[0] !== 32767);
    assert.throws(() => createController(tv3.sys()).handle({action: 'privacy'}), /baseline/);
    assert.strictEqual(tv3.owned().length, 0);
  } finally { tv3.cleanup(); }
});

test('kernel without IPv6 is supported (nothing to disable)', () => {
  const tv = new FakeTV({v6: 'absent'});
  try {
    tv.connect('eth0', '10.5.0.9/16', '10.5.0.1');
    const ctl = createController(tv.sys());
    ctl.handle({action: 'privacy'});
    assert.strictEqual(ctl.status().verified, true);
    ctl.handle({action: 'online'});
    assert.strictEqual(tv.owned().length, 0);
  } finally { tv.cleanup(); }
});

test('refuses activation when no supported LAN is detected', () => {
  const tv = new FakeTV();
  try {
    tv.connect('eth0', '100.70.1.2/10', '100.64.0.1');
    const ctl = createController(tv.sys());
    assert.throws(() => ctl.handle({action: 'privacy'}), /No supported local IPv4 network.*100\.64\.0\.0\/10/);
    assert.strictEqual(tv.owned().length, 0);
  } finally { tv.cleanup(); }
});

test('Wi-Fi to Ethernet switch: LAN rule follows, final prohibit never disappears', () => {
  const tv = setup();
  try {
    const ctl = createController(tv.sys());
    ctl.handle({action: 'privacy'});
    let gaps = 0;
    tv.onChange = () => { if (!tv.hasDeny()) gaps++; };
    // Switch: Wi-Fi drops, Ethernet comes up on another subnet.
    tv.disconnect('wlan0');
    ctl.tick();
    assert.strictEqual(ctl.status().checks.lan, false, 'no LAN while disconnected');
    assert.ok(tv.hasDeny());
    tv.connect('eth0', '10.44.0.12/24', '10.44.0.1');
    ctl.tick();
    const st = ctl.status();
    assert.strictEqual(st.verified, true);
    assert.deepStrictEqual(st.lan.networks.map(n => n.cidr + '@' + n.dev), ['10.44.0.0/24@eth0']);
    assert.match(tv.routeGet('192.168.77.50').err, /Permission denied/, 'old subnet no longer allowed (would route via new gateway)');
    assert.strictEqual(tv.routeGet('10.44.0.7').ok, true);
    assert.strictEqual(gaps, 0, 'prohibit rule must stay in place during reconciliation');
    assert.strictEqual(tv.getV6('eth0'), '1', 'IPv6 disabled on the new interface');
  } finally { tv.cleanup(); }
});

test('DHCP subnet change on the same interface and dual Wi-Fi + Ethernet', () => {
  const tv = setup();
  try {
    const ctl = createController(tv.sys());
    ctl.handle({action: 'privacy'});
    tv.connect('wlan0', '192.168.88.30/24', '192.168.88.1');
    ctl.tick();
    assert.deepStrictEqual(ctl.status().lan.networks.map(n => n.cidr), ['192.168.88.0/24']);
    tv.connect('eth0', '10.1.0.5/24', '10.1.0.1');
    ctl.tick();
    assert.deepStrictEqual(ctl.status().lan.networks.map(n => n.cidr), ['10.1.0.0/24', '192.168.88.0/24']);
    assert.strictEqual(ctl.status().verified, true);
  } finally { tv.cleanup(); }
});

test('configured LAN exceptions are added, validated and removable', () => {
  const tv = setup();
  try {
    const ctl = createController(tv.sys());
    ctl.handle({action: 'privacy'});
    assert.match(tv.routeGet('192.168.30.5').err, /Permission denied/);
    ctl.handle({action: 'lanAdd', cidr: '192.168.30.0/24'});
    assert.strictEqual(tv.routeGet('192.168.30.5').ok, true);
    assert.throws(() => ctl.handle({action: 'lanAdd', cidr: '172.16.0.0/12'}), /\/16 or narrower/);
    ctl.handle({action: 'lanAuto', enabled: false});
    assert.match(tv.routeGet('192.168.77.50').err, /Permission denied/);
    ctl.handle({action: 'lanAuto', enabled: true});
    ctl.handle({action: 'lanRemove', cidr: '192.168.30.0/24'});
    assert.match(tv.routeGet('192.168.30.5').err, /Permission denied/);
    assert.strictEqual(ctl.status().verified, true);
  } finally { tv.cleanup(); }
});
