'use strict';
// Capability detection and compatibility reporting. Read-only: no rule, sysctl
// or firewall changes, and iptables is never invoked (only a /proc file is read).
const fs = require('fs');
const routing = require('./routing');
const {createIPv6} = require('./ipv6');

function detect(sys) {
  const p = sys.paths;
  const caps = {
    root: sys.isRoot(),
    ipBinary: fs.existsSync(p.ip),
    policyRouting: false,
    baselineRules: false,
    ruleSelectors: 'unknown',
    ipv6: createIPv6(p.v6Root).mode(),
    ipv6PolicyRouting: false,
    iptables: fs.existsSync(p.iptablesNames)
  };
  if (caps.ipBinary) {
    const rules = sys.cmd(p.ip, ['-4', 'rule', 'show']);
    if (rules.ok) {
      try {
        const cur = routing.parseRules(rules.out);
        caps.policyRouting = true;
        caps.baselineRules = Object.keys(routing.BASE).every(k => cur[k] === routing.BASE[k]);
      } catch (e) { caps.policyRouting = false; }
    }
    // iproute2 prints usage on stderr with a non-zero status.
    const help = sys.cmd(p.ip, ['rule', 'help']);
    const text = (help.out + '\n' + help.err);
    if (/ipproto/.test(text) && /dport/.test(text)) caps.ruleSelectors = 'yes';
    else if (/Usage:\s*ip rule/.test(text)) caps.ruleSelectors = 'no';
    caps.ipv6PolicyRouting = sys.cmd(p.ip, ['-6', 'rule', 'show']).ok;
  }
  return caps;
}

// Reasons this TV cannot safely be protected. Empty list means proceed (the
// post-activation verification is still mandatory).
function problems(caps) {
  const out = [];
  if (!caps.root) out.push('Controller is not running as root.');
  if (!caps.ipBinary) out.push('iproute2 "ip" binary not found.');
  else if (!caps.policyRouting) out.push('IPv4 policy routing is not available.');
  else if (!caps.baselineRules) out.push('Unexpected baseline routing rules; unsupported configuration.');
  if (caps.ruleSelectors === 'no') out.push('iproute2 lacks ipproto/dport rule selectors (needed to block DNS).');
  if (caps.ipv6 === 'unsupported') out.push('IPv6 is present but cannot be disabled through sysctl.');
  return out;
}

function readKeys(file, keys) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = {};
    keys.forEach(k => { if (typeof raw[k] === 'string' || typeof raw[k] === 'number') out[k] = raw[k]; });
    return out;
  } catch (e) { return {}; }
}

// Privacy-preserving compatibility report: no addresses, MACs, serials or
// hostnames, only model/firmware identifiers and capability flags.
function report(sys, version, lan) {
  const p = sys.paths;
  const caps = detect(sys);
  const r = {
    localMode: version,
    kernel: (() => { try { return fs.readFileSync(p.osRelease, 'utf8').trim(); } catch (e) { return ''; } })(),
    node: process.version,
    iproute2: (sys.cmd(p.ip, ['-V']).out || '').replace(/[^\w .,()-]/g, '').slice(0, 80),
    os: readKeys('/var/run/nyx/os_info.json', ['webos_name', 'webos_release', 'webos_build_id', 'core_os_release']),
    system: {},
    capabilities: caps,
    problems: problems(caps),
    lan: {
      detected: (lan.networks || []).map(n => ({dev: n.dev, prefix: n.prefix})),
      rejected: (lan.rejected || []).map(n => ({dev: n.dev, reason: n.reason}))
    }
  };
  if (fs.existsSync(p.lunaSend)) {
    const q = sys.cmd(p.lunaSend, ['-n', '1', '-f', 'luna://com.webos.service.tv.systemproperty/getSystemInfo', '{"keys":["modelName","firmwareVersion","sdkVersion","boardType"]}']);
    if (q.ok) {
      try {
        const j = JSON.parse(q.out);
        ['modelName', 'firmwareVersion', 'sdkVersion', 'boardType'].forEach(k => { if (typeof j[k] === 'string') r.system[k] = j[k]; });
      } catch (e) { /* ignore */ }
    }
  }
  return r;
}

module.exports = {detect, problems, report};
