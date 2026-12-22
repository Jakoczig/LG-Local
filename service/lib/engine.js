'use strict';
// Controller state machine. All privileged effects go through `sys` (process
// execution) and the configured paths, so the whole engine runs in tests
// against a simulated kernel.
const fs = require('fs');
const net = require('./net');
const routing = require('./routing');
const hosts = require('./hosts');
const store = require('./store');
const capabilities = require('./capabilities');
const {createIPv6} = require('./ipv6');
const {VERSION} = require('./system');

const MAINTENANCE_MINUTES = [15, 30, 60];
// An IPK upgrade briefly removes the app. Only treat it as an uninstall
// after it has been missing this long; protection stays in place meanwhile.
const APP_GRACE_SECONDS = 90;
const fail = msg => { throw new Error(msg); };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function createController(sys, opts) {
  opts = opts || {};
  const p = sys.paths;
  const route = routing.createRouting(sys);
  const v6 = createIPv6(p.v6Root);
  let hostText = '';
  try { hostText = fs.readFileSync(p.hosts, 'utf8'); } catch (e) { /* first run */ }
  let loaded;
  try { loaded = store.loadConfig(p.config, hostText); } catch (e) {
    if (!opts.recovery) throw e;
    // Recovery must work with a damaged file: keep a copy, continue with defaults.
    try { fs.renameSync(p.config, p.config + '.invalid'); } catch (r) { /* ignore */ }
    loaded = {config: store.defaults(), migrated: false};
  }
  const c = loaded.config;
  let s;
  try { s = store.loadState(p.state, c, !!opts.boot); } catch (e) {
    if (!opts.recovery) throw e;
    s = store.initialState(c, false);
  }
  let netError = '';
  let hostError = '';
  let capsCache = null;

  const saveConfig = () => store.atomicJSON(p.config, c);
  const saveState = () => store.atomicJSON(p.state, s);
  if (loaded.migrated && opts.persistMigration) saveConfig();

  function caps(refresh) {
    if (!capsCache || refresh) capsCache = capabilities.detect(sys);
    return capsCache;
  }

  function detect() {
    const a = sys.cmd(p.ip, ['-4', '-o', 'addr', 'show']);
    const r = sys.cmd(p.ip, ['-4', 'route', 'show', 'table', 'main']);
    const found = net.detectLan(a.ok ? a.out : '', r.ok ? r.out : '');
    const list = c.lan.auto ? found.networks.slice() : [];
    c.lan.exceptions.forEach(x => {
      const e = net.validateException(x);
      if (!list.some(n => n.cidr === e.cidr)) list.push({network: e.network, prefix: e.prefix, cidr: e.cidr, auto: false});
    });
    list.sort(net.compareCidr);
    return {list: list, networks: found.networks, rejected: found.rejected, interfaces: found.interfaces};
  }

  function ipv6Ok() {
    const m = v6.mode();
    if (m === 'unsupported') return false;
    const r = sys.cmd(p.ip, ['-6', 'route', 'get', '2606:4700:4700::1111']);
    return !r.ok && !r.error && v6.allDisabled();
  }

  function apply(initial) {
    if (initial) {
      const problems = capabilities.problems(caps(true));
      if (problems.length) fail('Unsupported configuration: ' + problems.join(' '));
    }
    const lan = detect();
    if (initial && lan.list.length === 0) {
      const why = lan.rejected.length ? ' Rejected: ' + lan.rejected.map(x => x.cidr + ' on ' + x.dev + ' (' + x.reason + ')').join(', ') + '.' : '';
      fail('No supported local IPv4 network detected; refusing to enable.' + why);
    }
    const desired = routing.buildRules(lan.list);
    route.reconcile(s, desired, saveState);
    if (v6.mode() === 'sysctl') v6.block(s, saveState);
    const pr = route.probe(desired, lan.list, ipv6Ok);
    if (!pr.rules || !pr.ipv4 || !pr.dns || !pr.ipv6 || (initial && !pr.lan)) {
      fail('Isolation verification failed: ' + JSON.stringify({rules: pr.rules, ipv4: pr.ipv4, dns: pr.dns, ipv6: pr.ipv6, lan: pr.lan}));
    }
    return pr;
  }

  function release() {
    if (!s.owned) return;
    const problems = route.release(s).concat(v6.restore(s));
    if (problems.length) fail('Rollback incomplete: ' + problems.join('; '));
    s.owned = false; s.layout = 2; s.rules = []; s.ipv6 = {}; s.v6Initialized = false;
    saveState();
  }

  function installHook() {
    let target = null;
    try { target = fs.readlinkSync(p.hook); } catch (e) {
      if (e.code === 'EINVAL') fail('Startup hook name is occupied by another file; not replacing it.');
      if (e.code !== 'ENOENT') throw e;
    }
    if (target === p.boot) return;
    if (target !== null) fail('Startup hook name is occupied by another link; not replacing it.');
    fs.symlinkSync(p.boot, p.hook);
  }

  function removeHook() {
    try { if (fs.readlinkSync(p.hook) === p.boot) fs.unlinkSync(p.hook); } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'EINVAL') throw e;
    }
  }

  function killSwitch() {
    c.bootPrivacy = false; saveConfig(); removeHook();
    s.mode = 'online'; s.deadline = 0; saveState();
    release();
  }

  function syncHosts() {
    try { hosts.hostSync(p, c.hosts, false); hostError = ''; } catch (e) { hostError = e.message; }
  }

  function status() {
    let pr = {rules: false, ipv4: false, dns: false, ipv6: false, lan: false, lanDetail: []};
    let err = netError;
    let lan = {list: [], networks: [], rejected: [], interfaces: []};
    try {
      lan = detect();
      pr = route.probe(routing.buildRules(lan.list), lan.list, ipv6Ok);
    } catch (e) { err = err || e.message; }
    const cp = capabilities.problems(caps());
    const warnings = Object.keys(c.hosts).filter(h => {
      const a = net.parseIPv4(c.hosts[h]);
      return !lan.list.some(n => net.contains(n, a));
    }).map(h => h + ' points outside the allowed local networks.');
    return {
      returnValue: true,
      version: VERSION,
      mode: s.mode,
      verified: s.mode === 'privacy' && pr.rules && pr.ipv4 && pr.dns && pr.ipv6,
      checks: {rules: pr.rules, ipv4: pr.ipv4, dns: pr.dns, ipv6: pr.ipv6, lan: pr.lan},
      lan: {auto: c.lan.auto, exceptions: c.lan.exceptions.slice(), networks: pr.lanDetail, rejected: lan.rejected},
      bootPrivacy: c.bootPrivacy,
      remaining: s.mode === 'maintenance' ? Math.max(0, s.deadline - sys.clock()) : 0,
      hosts: Object.assign({}, c.hosts),
      hostWarnings: warnings,
      supported: cp.length === 0,
      unsupportedReasons: cp,
      networkError: err,
      hostError: hostError
    };
  }

  // Periodic reconciliation (every few seconds and on netlink changes).
  // Returns 'exit' after an uninstall has been completed.
  function tick() {
    if (!fs.existsSync(p.appInfo)) {
      const now = sys.clock();
      if (!s.appMissingSince) { s.appMissingSince = now || 1; saveState(); }
      else if (now - s.appMissingSince >= APP_GRACE_SECONDS) {
        uninstall(true);
        return 'exit';
      }
    } else if (s.appMissingSince) { s.appMissingSince = 0; saveState(); }
    try {
      if (s.mode === 'maintenance' && sys.clock() >= s.deadline) { s.mode = 'privacy'; s.deadline = 0; saveState(); }
      if (s.mode === 'privacy') apply(false); else release();
      netError = '';
    } catch (e) { netError = e.message; }
    syncHosts();
    return 'ok';
  }

  function enablePrivacy() {
    const wasPrivacy = s.mode === 'privacy';
    s.mode = 'privacy'; s.deadline = 0; saveState();
    try { apply(true); netError = ''; } catch (e) {
      // A repair attempt keeps protection (fail closed); a new activation rolls back.
      if (wasPrivacy) { netError = e.message; throw e; }
      s.mode = 'online'; s.deadline = 0; saveState();
      try { release(); } catch (r) { netError = r.message; throw new Error(e.message + ' ' + r.message); }
      throw e;
    }
  }

  function handle(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) fail('Invalid request');
    const action = req.action;
    if (action === 'status') return status();
    if (action === 'privacy') enablePrivacy();
    else if (action === 'maintenance') {
      if (MAINTENANCE_MINUTES.indexOf(req.minutes) < 0) fail('Choose 15, 30 or 60 minutes.');
      if (s.mode !== 'privacy' && s.mode !== 'maintenance') fail('Enable privacy before starting maintenance.');
      s.mode = 'maintenance'; s.deadline = sys.clock() + req.minutes * 60; saveState();
      release(); netError = '';
    } else if (action === 'online') {
      s.mode = 'online'; s.deadline = 0; saveState();
      release(); netError = '';
      c.bootPrivacy = false; saveConfig(); removeHook();
    } else if (action === 'boot') {
      if (typeof req.enabled !== 'boolean') fail('Invalid startup preference');
      if (req.enabled) {
        const st = status();
        if (!st.verified || !st.checks.lan) fail('Verify privacy and local network access on this TV before enabling it at startup.');
        installHook();
      }
      c.bootPrivacy = req.enabled; saveConfig();
      if (!req.enabled) removeHook();
    } else if (action === 'hostAdd') {
      hosts.validateHost(req.host, req.ip);
      if (!has(c.hosts, req.host) && Object.keys(c.hosts).length >= hosts.MAX_HOSTS) fail('Maximum ' + hosts.MAX_HOSTS + ' overrides');
      const next = Object.assign({}, c.hosts);
      next[req.host] = req.ip;
      try { hosts.hostSync(p, next, false); } catch (e) {
        try { hosts.hostSync(p, c.hosts, false); } catch (r) { /* report original error */ }
        throw e;
      }
      c.hosts = next; saveConfig(); hostError = '';
    } else if (action === 'hostRemove') {
      if (typeof req.host !== 'string' || !has(c.hosts, req.host)) fail('Unknown hostname');
      delete c.hosts[req.host]; saveConfig(); syncHosts();
    } else if (action === 'reset') {
      killSwitch(); c.hosts = {}; saveConfig(); hosts.hostSync(p, {}, true); hostError = ''; netError = '';
    } else if (action === 'lanAdd' || action === 'lanRemove' || action === 'lanAuto') {
      lanChange(req);
    } else fail('Unknown operation');
    return status();
  }

  // LAN configuration for the root SSH CLI. The app's LS2 service never forwards
  // these actions (see service.js METHODS).
  function lanChange(req) {
    const before = JSON.stringify(c.lan);
    if (req.action === 'lanAuto') {
      if (typeof req.enabled !== 'boolean') fail('Invalid value');
      c.lan.auto = req.enabled;
    } else {
      const e = net.validateException(req.cidr);
      const i = c.lan.exceptions.indexOf(e.cidr);
      if (req.action === 'lanAdd') {
        if (i >= 0) return;
        if (c.lan.exceptions.length >= store.MAX_EXCEPTIONS) fail('Maximum ' + store.MAX_EXCEPTIONS + ' LAN exceptions');
        c.lan.exceptions.push(e.cidr);
      } else {
        if (i < 0) fail('Unknown LAN exception');
        c.lan.exceptions.splice(i, 1);
      }
    }
    store.validateConfig(c);
    if (s.mode === 'privacy') {
      try { apply(false); } catch (e) {
        c.lan = JSON.parse(before);
        try { apply(false); } catch (r) { netError = r.message; }
        throw e;
      }
    }
    saveConfig();
  }

  // Emergency recovery: release everything this package owns, keep hostnames.
  function recover(removeHosts) {
    const notes = [];
    const hadState = s.owned;
    killSwitch();
    // State lost (e.g. /run cleared by hand) but rules remain: remove only
    // rules with Local Mode's exact shapes in its own priority bands.
    const orphans = route.releaseOrphans();
    if (orphans.removed) notes.push('Removed ' + orphans.removed + ' orphaned Local Mode rule(s).');
    if (orphans.problems.length) fail('Recovery incomplete: ' + orphans.problems.join('; '));
    if (!hadState && v6.mode() === 'sysctl') {
      try {
        if (v6.read('default') === '1') notes.push('IPv6 is disabled by default and no saved value was available; restart the TV to restore firmware defaults.');
      } catch (e) { /* ignore */ }
    }
    if (removeHosts) { c.hosts = {}; saveConfig(); hosts.hostSync(p, {}, true); }
    return notes;
  }

  // CLI uninstall forgets overrides; an automatic uninstall (app removed)
  // only removes the managed lines and keeps config for a reinstall.
  function uninstall(keepConfig) {
    const notes = recover(!keepConfig);
    if (keepConfig) hosts.hostSync(p, {}, true);
    return notes;
  }

  return {
    config: c, state: s, apply, release, tick, handle, status, recover, uninstall, detect,
    report: () => capabilities.report(sys, VERSION, detect()),
    syncHosts
  };
}

module.exports = {createController, MAINTENANCE_MINUTES, APP_GRACE_SECONDS};
