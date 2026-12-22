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

class ReleaseError extends Error {
  constructor(message, ipv4Released, ipv6Restored) {
    super(message);
    this.ipv4Released = ipv4Released;
    this.ipv6Restored = ipv6Restored;
  }
}

function createController(sys, opts) {
  opts = opts || {};
  const p = sys.paths;
  const route = routing.createRouting(sys);
  const v6 = createIPv6(p.v6Root);
  const bootId = sys.bootId();
  const runVolatile = store.isVolatile(p.run, p.mounts);
  const tracking = store.tracking(bootId, runVolatile);
  const notes = [];
  let hostText = '';
  try { hostText = fs.readFileSync(p.hosts, 'utf8'); } catch (e) { /* first run */ }
  let loaded;
  try { loaded = store.loadConfig(p.config, hostText); } catch (e) {
    if (!opts.recovery) throw e;
    // Recovery must work with a damaged file: keep a copy, continue with defaults.
    try { fs.renameSync(p.config, p.config + '.invalid'); } catch (r) { /* ignore */ }
    notes.push('Configuration was invalid (' + e.message + '); saved as config.json.invalid, defaults used.');
    loaded = {config: store.defaults(), migrated: false};
  }
  const c = loaded.config;
  let s;
  let stateSource;
  let stateFile = tracking === 'volatile' ? p.volatileState : null;
  try {
    const st = store.loadState(p, c, !!opts.boot, bootId, runVolatile);
    s = st.state;
    stateSource = st.source;
    stateFile = st.file;
  } catch (e) {
    if (!opts.recovery) throw e;
    // Ownership cannot be proven from a damaged runtime record: nothing will
    // be removed on its basis (see recover()). Only the /run records that are
    // actually parsed are set aside; an obsolete persistent record is never
    // read, so it is left untouched.
    [p.volatileState, p.legacyState].forEach(f => { try { fs.renameSync(f, f + '.invalid'); } catch (r) { /* ignore */ } });
    notes.push('Runtime state was invalid (' + e.message + '); saved with an .invalid suffix.');
    s = store.initialState(c, false, bootId);
    stateSource = 'invalid';
  }
  let netError = '';
  let hostError = '';
  let capsCache = null;

  const saveConfig = () => store.atomicJSON(p.config, c);
  // With no provable location (tracking 'none') nothing may be owned, so
  // an unowned state is simply not persisted and taking ownership fails
  // before any rule or sysctl is touched.
  const NO_TRACKING = 'Ownership of network changes cannot be established on this TV (/run is not RAM-backed, so a restart cannot be detected).';
  const saveState = () => {
    if (stateFile) { store.atomicJSON(stateFile, s); return; }
    if (s.owned) fail(NO_TRACKING);
  };
  if (opts.persistMigration || opts.recovery) {
    if (loaded.migrated) saveConfig();
    if (stateSource === 'legacy') {
      saveState();
      try { fs.unlinkSync(p.legacyState); } catch (e) { /* ignore */ }
    }
  }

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

  // --------------------------------------------------------------- degraded

  function setDegraded(kind, err, ipv4Released, ipv6Restored) {
    const prev = s.degraded && s.degraded.kind === kind ? s.degraded : null;
    s.degraded = {kind: kind, error: String(err).slice(0, 2000), since: prev ? prev.since : sys.clock(),
      attempts: prev ? prev.attempts + 1 : 1, ipv4Released: ipv4Released, ipv6Restored: ipv6Restored};
    saveState();
  }

  function clearDegraded(kinds) {
    if (s.degraded && kinds.indexOf(s.degraded.kind) >= 0) { s.degraded = null; saveState(); }
  }

  // ------------------------------------------------------------ apply/release

  function apply(initial) {
    if (initial) {
      const problems = capabilities.problems(caps(true));
      if (tracking === 'none') problems.push(NO_TRACKING);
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
      fail('Isolation verification failed: ' + JSON.stringify({rules: pr.rules, ipv4: pr.ipv4, dns: pr.dns, ipv6: pr.ipv6, lan: pr.lan}) +
        (pr.foreign.length ? ' Foreign routing state: ' + pr.foreign.join('; ') : ''));
    }
    return pr;
  }

  // IPv4 first; IPv6 is restored only once every owned IPv4 rule is gone, so
  // a partial IPv4 failure keeps BOTH families closed. Throws ReleaseError
  // describing what remains.
  function releaseRaw() {
    if (!s.owned) return;
    const v4 = route.release(s);
    if (v4.length) throw new ReleaseError('IPv4 rules could not all be removed (protection partly active; IPv6 kept disabled): ' + v4.join('; '), false, false);
    const v6p = v6.restore(s);
    if (v6p.length) throw new ReleaseError('IPv4 released but IPv6 settings could not all be restored: ' + v6p.join('; '), true, false);
    s.owned = false; s.layout = 2; s.rules = []; s.ipv6 = {}; s.v6Initialized = false;
    saveState();
  }

  function release(kind) {
    try { releaseRaw(); } catch (e) {
      if (e instanceof ReleaseError) setDegraded(kind || 'release', e.message, e.ipv4Released, e.ipv6Restored);
      throw e;
    }
    clearDegraded(['rollback', 'release', 'recovery']);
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

  function killSwitch(kind) {
    c.bootPrivacy = false; saveConfig(); removeHook();
    s.mode = 'online'; s.deadline = 0; saveState();
    clearDegraded(['reactivation']);
    release(kind);
  }

  function syncHosts() {
    try { hosts.hostSync(p, c.hosts, false); hostError = ''; } catch (e) { hostError = e.message; }
  }

  // ------------------------------------------------------------- maintenance

  // At the deadline: switch to privacy and try to re-apply. A failure is a
  // visible degraded state (the TV may be open) that every later tick retries.
  function expireMaintenance() {
    if (s.mode !== 'maintenance' || sys.clock() < s.deadline) return;
    s.mode = 'privacy'; s.deadline = 0; saveState();
    reactivate();
  }

  function reactivate() {
    try { apply(false); netError = ''; clearDegraded(['rollback', 'release', 'reactivation', 'recovery']); } catch (e) {
      netError = e.message;
      setDegraded('reactivation', 'Privacy could not be re-enabled after maintenance: ' + e.message, !s.owned, !s.owned);
    }
  }

  // -------------------------------------------------------------------- status

  function status() {
    let pr = {rules: false, ipv4: false, dns: false, ipv6: false, lan: false, lanDetail: [], foreign: []};
    let err = netError;
    let lan = {list: [], networks: [], rejected: [], interfaces: []};
    try {
      lan = detect();
      pr = route.probe(routing.buildRules(lan.list), lan.list, ipv6Ok);
    } catch (e) { err = err || e.message; }
    const cp = capabilities.problems(caps());
    if (tracking === 'none') cp.push(NO_TRACKING);
    const warnings = Object.keys(c.hosts).filter(h => {
      const a = net.parseIPv4(c.hosts[h]);
      return !lan.list.some(n => net.contains(n, a));
    }).map(h => h + ' points outside the allowed local networks.');
    c.dropped.forEach(d => warnings.push('Override ' + d.host + ' was not migrated: ' + d.reason));
    let orphans = [];
    if (!s.owned) { try { orphans = route.suspects(); } catch (e) { /* reported via rules check */ } }
    return {
      returnValue: true,
      version: VERSION,
      mode: s.mode,
      verified: s.mode === 'privacy' && !s.degraded && pr.rules && pr.ipv4 && pr.dns && pr.ipv6,
      checks: {rules: pr.rules, ipv4: pr.ipv4, dns: pr.dns, ipv6: pr.ipv6, lan: pr.lan},
      foreignRouting: s.mode === 'online' ? [] : pr.foreign,
      degraded: s.degraded ? Object.assign({}, s.degraded) : null,
      unownedRules: orphans,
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

  // ---------------------------------------------------------------------- tick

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
    if (s.mode === 'maintenance' && sys.clock() >= s.deadline) expireMaintenance();
    else if (s.mode === 'privacy' && s.degraded && s.degraded.kind === 'reactivation') reactivate();
    else {
      try {
        if (s.mode === 'privacy') { apply(false); clearDegraded(['rollback', 'release', 'reactivation', 'recovery']); } else release(s.degraded ? s.degraded.kind : 'release');
        netError = '';
      } catch (e) { netError = e.message; }
    }
    syncHosts();
    return 'ok';
  }

  // ------------------------------------------------------------------- actions

  function enablePrivacy() {
    const wasPrivacy = s.mode === 'privacy';
    s.mode = 'privacy'; s.deadline = 0; saveState();
    // A successful, verified apply supersedes any earlier degraded record.
    try { apply(true); netError = ''; clearDegraded(['rollback', 'release', 'reactivation', 'recovery']); } catch (e) {
      // A repair attempt keeps protection (fail closed); a new activation rolls back.
      if (wasPrivacy) { netError = e.message; throw e; }
      s.mode = 'online'; s.deadline = 0; saveState();
      try { release('rollback'); } catch (r) {
        netError = r.message;
        throw new Error(e.message + ' Rollback incomplete: ' + r.message);
      }
      throw e;
    }
  }

  function handle(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) fail('Invalid request');
    // An expired window is handled before anything else so no request ever
    // sees or acts on a stale maintenance state.
    if (s.mode === 'maintenance' && sys.clock() >= s.deadline) expireMaintenance();
    const action = req.action;
    if (action === 'status') return status();
    if (action === 'privacy') enablePrivacy();
    else if (action === 'maintenance') {
      if (MAINTENANCE_MINUTES.indexOf(req.minutes) < 0) fail('Choose 15, 30 or 60 minutes.');
      if (s.mode !== 'privacy' && s.mode !== 'maintenance') fail('Enable privacy before starting maintenance.');
      if (s.degraded) fail('Resolve the current problem (' + s.degraded.kind + ') before starting maintenance.');
      s.mode = 'maintenance'; s.deadline = sys.clock() + req.minutes * 60; saveState();
      release('release'); netError = '';
    } else if (action === 'online') {
      s.mode = 'online'; s.deadline = 0; saveState();
      c.bootPrivacy = false; saveConfig(); removeHook();
      clearDegraded(['reactivation']);
      release('release'); netError = '';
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
      killSwitch('recovery'); c.hosts = {}; c.dropped = []; saveConfig(); hosts.hostSync(p, {}, true); hostError = ''; netError = '';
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

  // ------------------------------------------------------------------ recovery

  // Release everything this installation can PROVE it owns (state from the
  // current boot). Rules that merely look like Local Mode's are reported and
  // left alone. On failure, the degraded state is persisted and reported.
  function recover(removeHosts) {
    const out = notes.slice();
    const hadState = s.owned;
    killSwitch('recovery');
    const sus = route.suspects();
    if (sus.length) {
      out.push('Found ' + sus.length + ' rule(s) that look like Local Mode\'s but cannot be proven to be (no runtime state from this boot): priorities ' +
        sus.map(r => r.pref).join(', ') + '. They were NOT removed. Startup protection is off, so restarting the TV clears them.');
    }
    if (!hadState && v6.mode() === 'sysctl') {
      try {
        if (v6.read('default') === '1') out.push('IPv6 is disabled by default and no saved value was available; restart the TV to restore firmware defaults.');
      } catch (e) { /* ignore */ }
    }
    if (removeHosts) { c.hosts = {}; c.dropped = []; saveConfig(); hosts.hostSync(p, {}, true); }
    return out;
  }

  // CLI uninstall forgets overrides; an automatic uninstall (app removed)
  // only removes the managed lines and keeps config for a reinstall.
  function uninstall(keepConfig) {
    const out = recover(!keepConfig);
    if (keepConfig) hosts.hostSync(p, {}, true);
    return out;
  }

  return {
    config: c, state: s, stateSource: stateSource, tracking: tracking, apply, release, tick, handle, status, recover, uninstall, detect,
    report: () => capabilities.report(sys, VERSION, detect()),
    syncHosts
  };
}

module.exports = {createController, ReleaseError, MAINTENANCE_MINUTES, APP_GRACE_SECONDS};
