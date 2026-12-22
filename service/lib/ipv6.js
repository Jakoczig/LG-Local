'use strict';
// IPv6 isolation. The tested B6 has no usable IPv6 policy routing, so IPv6 is
// disabled per interface via sysctl while protection is owned, and the exact
// previous values are restored on release.
const fs = require('fs');
const fail = msg => { throw new Error(msg); };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const byDefaultFirst = (a, b) => a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b);

function createIPv6(root) {
  const file = n => root + '/' + n + '/disable_ipv6';

  // 'sysctl': can be controlled; 'absent': kernel has no IPv6; 'unsupported': refuse.
  function mode() {
    let names;
    try { names = fs.readdirSync(root); } catch (e) { return e.code === 'ENOENT' ? 'absent' : 'unsupported'; }
    if (names.indexOf('default') < 0) return 'unsupported';
    try { read('default'); } catch (e) { return 'unsupported'; }
    return 'sysctl';
  }

  function names() {
    return fs.readdirSync(root).filter(n => n !== 'all' && n !== 'lo' && /^[a-zA-Z0-9_.-]+$/.test(n)).sort(byDefaultFirst);
  }

  function read(n) {
    const v = fs.readFileSync(file(n), 'utf8').trim();
    if (v !== '0' && v !== '1') fail('Unexpected IPv6 setting for ' + n);
    return v;
  }

  function write(n, v) { fs.writeFileSync(file(n), v + '\n'); }
  function exists(n) { return fs.existsSync(file(n)); }

  // Interfaces appearing while protected inherit the saved *default*, because
  // the kernel created them from the disabled default.
  function block(state, save) {
    if (mode() !== 'sysctl') fail('IPv6 cannot be controlled on this TV.');
    if (!state.ipv6 || typeof state.ipv6 !== 'object') state.ipv6 = {};
    const list = names();
    let changed = false;
    list.forEach(n => {
      if (has(state.ipv6, n)) return;
      state.ipv6[n] = state.v6Initialized && n !== 'default' && has(state.ipv6, 'default') ? state.ipv6.default : read(n);
      changed = true;
    });
    if (!state.v6Initialized) { state.v6Initialized = true; changed = true; }
    if (changed) save();
    list.forEach(n => { if (read(n) !== '1') write(n, '1'); });
  }

  function restore(state) {
    const problems = [];
    const saved = state.ipv6 || {};
    Object.keys(saved).sort(byDefaultFirst).forEach(n => {
      try { if (exists(n) && read(n) !== saved[n]) write(n, saved[n]); } catch (e) { problems.push('IPv6 restore failed for ' + n + ': ' + e.message); }
    });
    Object.keys(saved).forEach(n => {
      try { if (exists(n) && read(n) !== saved[n]) problems.push('IPv6 restore failed: ' + n); } catch (e) { problems.push(e.message); }
    });
    return problems;
  }

  function allDisabled() {
    const m = mode();
    if (m === 'absent') return true;
    if (m !== 'sysctl') return false;
    try { return names().every(n => read(n) === '1'); } catch (e) { return false; }
  }

  return {mode, names, read, block, restore, allDisabled};
}

module.exports = {createIPv6};
