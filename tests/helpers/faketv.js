'use strict';
// Simulated TV for tests: an `ip` implementation that evaluates policy rules
// like the kernel (ordered rules, to/ipproto/dport selectors, prohibit,
// fall-through when a table has no route), a real temporary sysctl tree for
// IPv6, real hosts files and a Native Jelly jail. Nothing touches the host.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('../../service/lib/net');
const {derive} = require('../../service/lib/system');

const BASE = [[0, 'from all lookup local'], [32766, 'from all lookup main'], [32767, 'from all lookup default']];

function normalize(text) {
  return text.trim().replace(/\s+/g, ' ').replace(/\bto (\d+\.\d+\.\d+\.\d+)\/32\b/, 'to $1');
}

class FakeTV {
  constructor(opts) {
    opts = opts || {};
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localmode-tv-'));
    const d = this.dir;
    ['root', 'run', 'init.d', 'conf', 'jail/com.sostk.nativejelly/etc', 'app'].forEach(x => fs.mkdirSync(path.join(d, x), {recursive: true}));
    fs.chmodSync(path.join(d, 'root'), 0o700);
    fs.chmodSync(path.join(d, 'run'), 0o700);
    fs.writeFileSync(path.join(d, 'app/appinfo.json'), '{}');
    fs.writeFileSync(path.join(d, 'ip'), '');
    fs.writeFileSync(path.join(d, 'hosts'), opts.hosts || '127.0.0.1 localhost\n::1 localhost\n127.0.0.1 snu.lge.com # webosbrew\n');
    if (opts.jailHosts !== null) fs.writeFileSync(path.join(d, 'jail/com.sostk.nativejelly/etc/hosts'), opts.jailHosts || '127.0.0.1 localhost\n');
    this.paths = derive({
      root: path.join(d, 'root'), run: path.join(d, 'run'), appInfo: path.join(d, 'app/appinfo.json'),
      hook: path.join(d, 'init.d/55-localmode'), hosts: path.join(d, 'hosts'), jailRoot: path.join(d, 'jail'),
      v6Root: path.join(d, 'conf'), ip: path.join(d, 'ip'), systemctl: 'systemctl', lunaSend: path.join(d, 'no-luna-send'),
      uptime: path.join(d, 'uptime'), osRelease: path.join(d, 'osrelease'), iptablesNames: path.join(d, 'no-iptables'),
      mounts: path.join(d, 'mounts')
    });
    this.setRunVolatile(opts.runVolatile !== false);
    fs.writeFileSync(this.paths.boot, '#!/bin/sh\n');
    this.ifaces = {};
    this.defaults = [];
    this.rules = BASE.map(r => r.slice());
    this.v6Route = true;
    this.ipproto = opts.ipproto !== false;
    this.v6RulesWork = false;
    this.failAdd = null;
    this.failDel = null;
    this.time = 1000;
    this.calls = [];
    this.onChange = null;
    this.bootIdValue = 'b00t-0001';
    this.localTable = null; // extra lines for `ip route show table local`
    this.v6Defaults = {};
    this.setV6('all', '0'); this.setV6('lo', '0'); this.setV6('default', '0');
    if (opts.v6 === 'absent') fs.rmSync(this.paths.v6Root, {recursive: true});
  }

  // Interface management ------------------------------------------------------
  connect(dev, cidrAddr, gw) {
    if (!fs.existsSync(path.join(this.paths.v6Root, dev)) && fs.existsSync(this.paths.v6Root)) this.setV6(dev, this.getV6('default'));
    this.ifaces[dev] = [cidrAddr];
    this.defaults = this.defaults.filter(x => x.dev !== dev);
    if (gw) this.defaults.push({dev: dev, via: gw});
  }
  disconnect(dev) {
    delete this.ifaces[dev];
    this.defaults = this.defaults.filter(x => x.dev !== dev);
  }
  removeInterface(dev) {
    this.disconnect(dev);
    fs.rmSync(path.join(this.paths.v6Root, dev), {recursive: true, force: true});
  }
  setV6(dev, v) {
    fs.mkdirSync(path.join(this.paths.v6Root, dev), {recursive: true});
    fs.writeFileSync(path.join(this.paths.v6Root, dev, 'disable_ipv6'), v + '\n');
  }
  getV6(dev) { return fs.readFileSync(path.join(this.paths.v6Root, dev, 'disable_ipv6'), 'utf8').trim(); }
  ruleMap() { const m = {}; this.rules.forEach(r => { m[r[0]] = r[1]; }); return m; }
  owned() { return this.rules.filter(r => r[0] >= 11000 && r[0] < 12000); }
  hasDeny() { return this.rules.some(r => r[1] === 'from all prohibit'); }

  // System adapter ------------------------------------------------------------
  sys() {
    const self = this;
    return {
      paths: this.paths,
      cmd: (file, args) => self.exec(file, args),
      run: (file, args) => {
        const r = self.exec(file, args);
        if (!r.ok) throw new Error(file + ' ' + args.join(' ') + ': ' + r.err);
        return r.out;
      },
      clock: () => self.time,
      bootId: () => self.bootIdValue,
      isRoot: () => true,
      requireRootOwnership: false
    };
  }

  exec(file, args) {
    this.calls.push([file].concat(args).join(' '));
    const ok = out => ({ok: true, out: out || '', err: '', error: undefined});
    const err = e => ({ok: false, out: '', err: e, error: undefined});
    if (file === 'systemctl') return this.systemctl ? Object.assign({ok: false, out: '', err: ''}, this.systemctl) : ok('');
    if (file !== this.paths.ip) return {ok: false, out: '', err: '', error: new Error('ENOENT')};
    const a = args.join(' ');
    if (a === '-4 rule show') return ok(this.rules.slice().sort((x, y) => x[0] - y[0]).map(r => r[0] + ':\t' + r[1]).join('\n'));
    if (a === '-6 rule show') return this.v6RulesWork ? ok('0:\tfrom all lookup local') : err('RTNETLINK answers: Address family not supported by protocol');
    if (a === 'rule help') return err(this.ipproto ? 'Usage: ip rule { add | del } SELECTOR ACTION\nSELECTOR := [ not ] [ from PREFIX ] [ to PREFIX ] [ ipproto PROTOCOL ] [ sport [ NUMBER | NUMBER-NUMBER ] ] [ dport [ NUMBER | NUMBER-NUMBER ] ]' : 'Usage: ip rule { add | del } SELECTOR ACTION\nSELECTOR := [ not ] [ from PREFIX ] [ to PREFIX ] [ fwmark FWMARK ]');
    if (a === '-V') return ok('ip utility, iproute2-6.1.0');
    if (a === '-4 -o addr show') return ok(this.addrText());
    if (a === '-4 route show table main') return ok(this.routeText());
    if (a === '-4 route show table local') return ok(this.localText());
    if (args[0] === '-4' && args[1] === 'rule' && (args[2] === 'add' || args[2] === 'del') && args[3] === 'pref') {
      const pref = Number(args[4]);
      const text = normalize('from all ' + args.slice(5).join(' '));
      if (args[2] === 'add') {
        if (/ipproto/.test(text) && !this.ipproto) return err('Error: argument "ipproto" is wrong: Failed to parse rule type');
        if (this.failAdd && this.failAdd(pref, text)) return err('RTNETLINK answers: Operation not permitted');
        this.rules.push([pref, text]);
      } else {
        if (this.failDel && this.failDel(pref, text)) return err('RTNETLINK answers: Operation not permitted');
        const i = this.rules.findIndex(r => r[0] === pref && r[1] === text);
        if (i < 0) return err('RTNETLINK answers: No such file or directory');
        this.rules.splice(i, 1);
      }
      if (this.onChange) this.onChange(args[2], pref, text);
      return ok('');
    }
    if (args[0] === '-4' && args[1] === 'route' && args[2] === 'get') return this.routeGet(args[3], args[5], args[7]);
    if (args[0] === '-6' && args[1] === 'route' && args[2] === 'get') {
      const enabled = Object.keys(this.ifaces).some(d => fs.existsSync(path.join(this.paths.v6Root, d)) && this.getV6(d) === '0');
      return this.v6Route && enabled ? ok(args[3] + ' from :: via fe80::1 dev wlan0') : err('RTNETLINK answers: Network is unreachable');
    }
    throw new Error('Unexpected ip command: ' + a);
  }

  addrText() {
    const lines = ['1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever'];
    Object.keys(this.ifaces).forEach((d, i) => this.ifaces[d].forEach(a => {
      lines.push((i + 2) + ': ' + d + '    inet ' + a + ' brd 0.0.0.0 scope global dynamic ' + d + '\\       valid_lft 86000sec preferred_lft 86000sec');
    }));
    return lines.join('\n');
  }

  routeText() {
    const lines = this.defaults.map(x => 'default via ' + x.via + ' dev ' + x.dev + ' metric 10');
    Object.keys(this.ifaces).forEach(d => this.ifaces[d].forEach(a => {
      const [ip, p] = a.split('/');
      const c = net.makeCidr(net.parseIPv4(ip), Number(p));
      lines.push(c.cidr + ' dev ' + d + ' proto kernel scope link src ' + ip);
    }));
    return lines.join('\n');
  }

  localText() {
    const lines = ['local 127.0.0.0/8 dev lo proto kernel scope host src 127.0.0.1', 'broadcast 127.255.255.255 dev lo proto kernel scope link src 127.0.0.1'];
    Object.keys(this.ifaces).forEach(d => this.ifaces[d].forEach(a => lines.push('local ' + a.split('/')[0] + ' dev ' + d + ' proto kernel scope host src ' + a.split('/')[0])));
    return lines.concat(this.localTable || []).join('\n');
  }

  // /proc/mounts as the controller sees it: /run on tmpfs (default) or on
  // persistent storage.
  setRunVolatile(v) {
    fs.writeFileSync(this.paths.mounts, '/dev/root / ext4 rw 0 0\n' + (v ? 'tmpfs ' + this.paths.run + ' tmpfs rw,nosuid 0 0\n' : ''));
  }

  // Restart: kernel rules and sysctls return to firmware defaults, /run is
  // emptied, the boot id changes. Files in the root directory persist.
  // keepBootId: the LG B6 reports the same boot_id after a real reboot.
  reboot(opts) {
    this.rules = BASE.map(r => r.slice());
    fs.readdirSync(this.paths.v6Root).forEach(d => { if (d !== 'all' && d !== 'lo') this.setV6(d, this.v6Defaults[d] || '0'); });
    fs.readdirSync(this.paths.run).forEach(f => fs.rmSync(path.join(this.paths.run, f), {recursive: true, force: true}));
    if (!(opts && opts.keepBootId)) this.bootIdValue = 'b00t-' + String(Number(this.bootIdValue.slice(5)) + 1).padStart(4, '0');
  }

  ownAddress(ip) {
    return Object.keys(this.ifaces).some(d => this.ifaces[d].some(a => net.parseIPv4(a.split('/')[0]) === ip));
  }

  mainLookup(dst, ip) {
    let best = null;
    Object.keys(this.ifaces).forEach(d => this.ifaces[d].forEach(a => {
      const [src, p] = a.split('/');
      const c = net.makeCidr(net.parseIPv4(src), Number(p));
      if (net.contains(c, ip) && (!best || c.prefix > best.prefix)) best = {prefix: c.prefix, out: dst + ' dev ' + d + ' src ' + src + ' uid 0'};
    }));
    if (best) return best.out;
    const def = this.defaults[0];
    if (!def) return null;
    const src = (this.ifaces[def.dev] || ['0.0.0.0/0'])[0].split('/')[0];
    return dst + ' via ' + def.via + ' dev ' + def.dev + ' src ' + src + ' uid 0';
  }

  routeGet(dst, proto, dport) {
    const ip = net.parseIPv4(dst);
    const rules = this.rules.slice().sort((x, y) => x[0] - y[0]);
    for (const [pref, text] of rules) {
      if (pref === 0) { if (this.ownAddress(ip)) return {ok: true, out: 'local ' + dst + ' dev lo src ' + dst, err: ''}; continue; }
      // Selectors a plain `ip route get` never carries (mark, uid, input
      // interface...) do not match it, exactly as on Linux.
      if (/\b(fwmark|uidrange|iif|oif|tos|sport|l3mdev)\b/.test(text)) continue;
      const m = text.match(/^from all(?: to (\S+))?(?: ipproto (\w+))?(?: dport (\d+))? (?:lookup (\w+)|(prohibit))$/);
      if (!m) throw new Error('Fake kernel cannot evaluate rule: ' + text);
      if (m[1]) { const c = net.parseCidr(m[1].indexOf('/') < 0 ? m[1] + '/32' : m[1]); if (!net.contains(c, ip)) continue; }
      if (m[2] && m[2] !== proto) continue;
      if (m[3] && m[3] !== dport) continue;
      if (m[5]) return {ok: false, out: '', err: 'RTNETLINK answers: Permission denied'};
      if (m[4] && m[4] !== 'default') { const r = this.mainLookup(dst, ip); if (r) return {ok: true, out: r, err: ''}; }
    }
    return {ok: false, out: '', err: 'RTNETLINK answers: Network is unreachable'};
  }

  cleanup() { fs.rmSync(this.dir, {recursive: true, force: true}); }
}

module.exports = {FakeTV, BASE};
