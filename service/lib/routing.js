'use strict';
// IPv4 policy routing. The B6 has no working iptables, so isolation uses
// `ip rule` entries: DNS denies, LAN/multicast exceptions, then a final
// prohibit. Only rules recorded as owned are ever modified.
const net = require('./net');

const PREF = {dnsUdp: 11100, dnsTcp: 11101, mdns: 11102, ssdp: 11103, lanFirst: 11110, lanLast: 11141, deny: 11199};
const MAX_LAN = PREF.lanLast - PREF.lanFirst + 1;
const BASE = {'0': 'from all lookup local', '32766': 'from all lookup main', '32767': 'from all lookup default'};
// v0.1.0 used priorities 11000-11005. Recognised only to release them on upgrade or recovery.
const LEGACY = {
  11000: /^from all ipproto udp dport 53 prohibit$/,
  11001: /^from all ipproto tcp dport 53 prohibit$/,
  11002: /^from all to (\S+) lookup main$/,
  11003: /^from all to 224\.0\.0\.0\/24 lookup main$/,
  11004: /^from all to 239\.255\.255\.250 lookup main$/,
  11005: /^from all prohibit$/
};
const fail = msg => { throw new Error(msg); };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function normalize(text) {
  return String(text).trim().replace(/\s+/g, ' ')
    .replace(/\bipproto 17\b/, 'ipproto udp').replace(/\bipproto 6\b/, 'ipproto tcp')
    .replace(/\bto (\d+\.\d+\.\d+\.\d+)\/32\b/, 'to $1');
}

function parseRules(text) {
  const result = {};
  String(text).split('\n').filter(l => l.trim()).forEach(line => {
    const m = line.match(/^\s*(\d+):\s*(.*?)\s*$/);
    if (!m) fail('Unrecognized policy rule: ' + line);
    if (has(result, m[1])) fail('Duplicate routing priority ' + m[1]);
    result[m[1]] = normalize(m[2]);
  });
  return result;
}

function rule(pref, args) {
  return {pref: pref, text: 'from all ' + args.join(' ')};
}

function argsOf(text) {
  return text.replace(/^from all /, '').split(' ');
}

// lan: sorted, de-duplicated list of {network, prefix, cidr}.
function buildRules(lan) {
  if (lan.length > MAX_LAN) fail('At most ' + MAX_LAN + ' LAN ranges are supported.');
  const out = [
    rule(PREF.dnsUdp, ['ipproto', 'udp', 'dport', '53', 'prohibit']),
    rule(PREF.dnsTcp, ['ipproto', 'tcp', 'dport', '53', 'prohibit']),
    rule(PREF.mdns, ['to', '224.0.0.0/24', 'lookup', 'main']),
    rule(PREF.ssdp, ['to', '239.255.255.250', 'lookup', 'main'])
  ];
  lan.forEach((c, i) => out.push(rule(PREF.lanFirst + i, ['to', net.ruleTarget(c), 'lookup', 'main'])));
  out.push(rule(PREF.deny, ['prohibit']));
  return out;
}

function legacyOwned(current) {
  const out = {};
  Object.keys(LEGACY).forEach(k => {
    const t = current[k];
    const m = t !== undefined && t.match(LEGACY[k]);
    if (!m) return;
    if (k === '11002') { const c = net.parseCidr(m[1]); if (!c || !net.isPrivateCidr(c)) return; }
    out[k] = t;
  });
  return out;
}

// Map of pref -> text for rules this installation may touch.
function ownedMap(state, current) {
  const out = {};
  if (!state.owned) return out;
  (state.rules || []).forEach(r => { out[r.pref] = r.text; });
  if (state.layout !== 2) Object.assign(out, legacyOwned(current));
  return out;
}

function checkRules(current, owned) {
  Object.keys(BASE).forEach(k => { if (current[k] !== BASE[k]) fail('Unexpected baseline routing rule ' + k + '. Unsupported routing configuration.'); });
  Object.keys(current).forEach(k => {
    if (BASE[k] === current[k]) return;
    if (owned[k] === current[k]) return;
    fail('Unexpected routing rule at ' + k + '. Local Mode will not overwrite another network tool.');
  });
}

function createRouting(sys) {
  const ip = args => sys.run(sys.paths.ip, args);
  const ipTry = args => sys.cmd(sys.paths.ip, args);
  const current = () => parseRules(ip(['-4', 'rule', 'show']));

  function add(r) { ip(['-4', 'rule', 'add', 'pref', String(r.pref)].concat(argsOf(r.text))); }
  function del(pref, text) { ip(['-4', 'rule', 'del', 'pref', String(pref)].concat(argsOf(text))); }

  // Bring owned rules to `desired` without ever removing the final prohibit
  // while protection is owned. Stale LAN rules are removed before new ones are
  // added, so a network change only narrows access in the interim.
  function reconcile(state, desired, save) {
    const cur = current();
    const owned = ownedMap(state, cur);
    checkRules(cur, owned);
    if (!state.owned) {
      state.owned = true; state.layout = 2; state.rules = []; state.ipv6 = {}; state.v6Initialized = false;
      save();
    }
    const want = {};
    desired.forEach(r => { want[r.pref] = r.text; });
    // Journal first: every rule we may add or still own is recorded before
    // any change, so a crash leaves enough information for recovery.
    const journal = {};
    Object.keys(owned).forEach(k => { if (cur[k] === owned[k]) journal[k] = owned[k]; });
    const pending = desired.filter(r => cur[r.pref] !== r.text && !has(journal, r.pref));
    state.rules = Object.keys(journal).map(k => ({pref: Number(k), text: journal[k]})).concat(pending.map(r => ({pref: r.pref, text: r.text})));
    state.layout = 2;
    save();
    Object.keys(journal).sort((a, b) => b - a).forEach(k => {
      if (want[k] === journal[k]) return;
      del(k, journal[k]);
      delete journal[k];
    });
    // Insert denies first, exceptions next, final prohibit last.
    const order = desired.slice().sort((a, b) => rank(a) - rank(b));
    state.rules = desired.map(r => ({pref: r.pref, text: r.text}));
    save();
    const now = current();
    order.forEach(r => { if (now[r.pref] !== r.text) add(r); });
  }

  function rank(r) {
    if (r.pref === PREF.deny) return 3;
    if (r.pref === PREF.dnsUdp || r.pref === PREF.dnsTcp) return 1;
    return 2;
  }

  // Remove exactly the owned rules. Exceptions first, prohibit last, so a
  // partial failure leaves the TV isolated rather than open.
  function release(state) {
    const problems = [];
    if (!state.owned) return problems;
    const cur = current();
    const owned = ownedMap(state, cur);
    const prefs = Object.keys(owned).map(Number).sort((a, b) => releaseRank(a) - releaseRank(b) || b - a);
    prefs.forEach(p => {
      const text = owned[p];
      // Never drop the final prohibit after an earlier failure: stay closed.
      if (releaseRank(p) === 3 && problems.length) { problems.push('Final prohibit kept because of earlier errors'); return; }
      if (cur[p] === text) {
        try { del(p, text); } catch (e) { problems.push(e.message); }
      } else if (cur[p] !== undefined) problems.push('Foreign rule occupies ' + p);
    });
    const after = current();
    prefs.forEach(p => { if (after[p] === owned[p]) problems.push('Owned rule still present: ' + p); });
    return problems;
  }

  function releaseRank(pref) {
    if (pref === PREF.deny || pref === 11005) return 3;
    if (pref === PREF.dnsUdp || pref === PREF.dnsTcp || pref === 11000 || pref === 11001) return 2;
    return 1;
  }

  // Remove v0.1.0-shaped rules when no state survives (recovery only).
  function releaseLegacyOrphans() {
    const cur = current();
    const legacy = legacyOwned(cur);
    const problems = [];
    Object.keys(legacy).map(Number).sort((a, b) => releaseRank(a) - releaseRank(b) || b - a).forEach(p => {
      try { del(p, legacy[p]); } catch (e) { problems.push(e.message); }
    });
    return {removed: Object.keys(legacy).length, problems: problems};
  }

  // Remove v0.2.0-shaped rules in our band when state was lost.
  function releaseOrphans() {
    const cur = current();
    const problems = [];
    let removed = 0;
    const known = text => /^from all (ipproto (udp|tcp) dport 53 prohibit|to \S+ lookup main|prohibit)$/.test(text);
    Object.keys(cur).map(Number).filter(p => p >= PREF.dnsUdp && p <= PREF.deny && known(cur[p]))
      .sort((a, b) => releaseRank(a) - releaseRank(b) || b - a).forEach(p => {
        try { del(p, cur[p]); removed++; } catch (e) { problems.push(e.message); }
      });
    const legacy = releaseLegacyOrphans();
    return {removed: removed + legacy.removed, problems: problems.concat(legacy.problems)};
  }

  function denied(args) {
    const r = ipTry(args);
    return !r.ok && !r.error && /Permission denied/i.test(r.err);
  }

  // Read-only verification through kernel route lookups. No packets are sent.
  function probe(desired, lan, ipv6) {
    const d = {rules: false, ipv4: false, dns: false, ipv6: false, lan: false, lanDetail: []};
    try {
      const cur = current();
      d.rules = desired.every(r => cur[r.pref] === r.text);
    } catch (e) { d.rules = false; }
    d.ipv4 = denied(['-4', 'route', 'get', '1.1.1.1']) && denied(['-4', 'route', 'get', '8.8.8.8']);
    const dnsTarget = (lan.filter(c => c.auto)[0] || {}).probe || '1.1.1.1';
    d.dns = denied(['-4', 'route', 'get', dnsTarget, 'ipproto', 'udp', 'dport', '53']) &&
      denied(['-4', 'route', 'get', dnsTarget, 'ipproto', 'tcp', 'dport', '53']);
    d.ipv6 = ipv6();
    lan.forEach(c => {
      const target = c.probe || net.formatIPv4(c.network + (c.prefix < 31 ? 1 : 0));
      const r = ipTry(['-4', 'route', 'get', target]);
      // Detected subnets must be on-link; explicit exceptions only need to be routable.
      const ok = r.ok && (!c.auto || (r.out.indexOf(' via ') < 0 && r.out.indexOf('dev ' + c.dev) >= 0));
      d.lanDetail.push({cidr: c.cidr, dev: c.dev || '', auto: !!c.auto, ok: ok});
    });
    d.lan = d.lanDetail.length > 0 && d.lanDetail.every(x => x.ok);
    return d;
  }

  return {current, reconcile, release, releaseOrphans, probe};
}

module.exports = {PREF, MAX_LAN, BASE, LEGACY, normalize, parseRules, buildRules, legacyOwned, ownedMap, checkRules, createRouting};
