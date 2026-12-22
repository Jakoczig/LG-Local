'use strict';
// IPv6 isolation. The tested B6 has no usable IPv6 policy routing, so IPv6 is
// disabled per interface via sysctl while protection is owned, and the exact
// previous values are restored on release.
const fs = require('fs');
const fail = msg => { throw new Error(msg); };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const byDefaultFirst = (a, b) => a === 'default' ? -1 : b === 'default' ? 1 : (a < b ? -1 : a > b ? 1 : 0);

// Any name the kernel can give an interface (IFNAMSIZ-1, no '/', no
// whitespace). Deliberately NOT restricted to "nice" characters: skipping an
// oddly named interface would leave IPv6 enabled on it.
function validName(n) {
  return typeof n === 'string' && n.length > 0 && n.length <= 15 && n !== '.' && n !== '..' && !/[\/\s\0]/.test(n);
}

function validSaved(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
  return Object.keys(map).length <= 256 && Object.keys(map).every(n => validName(n) && n !== 'all' && n !== 'lo' && (map[n] === '0' || map[n] === '1'));
}

function createIPv6(root) {
  const file = n => root + '/' + n + '/disable_ipv6';
  const gone = e => e && (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'ENODEV');

  // 'sysctl': can be controlled; 'absent': kernel has no IPv6; 'unsupported': refuse.
  function mode() {
    let list;
    try { list = fs.readdirSync(root); } catch (e) { return e.code === 'ENOENT' ? 'absent' : 'unsupported'; }
    if (list.indexOf('default') < 0) return 'unsupported';
    try { read('default'); } catch (e) { return 'unsupported'; }
    return 'sysctl';
  }

  function names() {
    return fs.readdirSync(root).filter(n => n !== 'all' && n !== 'lo').map(n => {
      if (!validName(n)) fail('Unexpected IPv6 interface name');
      return n;
    }).sort(byDefaultFirst);
  }

  function read(n) {
    const v = fs.readFileSync(file(n), 'utf8').trim();
    if (v !== '0' && v !== '1') fail('Unexpected IPv6 setting for ' + n);
    return v;
  }

  // null when the interface disappeared meanwhile.
  function readOpt(n) {
    try { return read(n); } catch (e) { if (gone(e)) return null; throw e; }
  }

  function write(n, v) { fs.writeFileSync(file(n), v + '\n'); }
  function exists(n) { return fs.existsSync(file(n)); }

  // Interfaces appearing while protected inherit the saved *default*, because
  // the kernel created them from the disabled default. Interfaces that vanish
  // between listing and writing are skipped (their record stays for restore).
  function block(state, save) {
    if (mode() !== 'sysctl') fail('IPv6 cannot be controlled on this TV.');
    if (!validSaved(state.ipv6)) state.ipv6 = {};
    const list = names();
    let changed = false;
    list.forEach(n => {
      if (has(state.ipv6, n)) return;
      let v;
      if (state.v6Initialized && n !== 'default' && has(state.ipv6, 'default')) v = state.ipv6.default;
      else v = readOpt(n);
      if (v === null) return;
      state.ipv6[n] = v;
      changed = true;
    });
    if (!has(state.ipv6, 'default')) fail('IPv6 default setting could not be saved');
    if (!state.v6Initialized) { state.v6Initialized = true; changed = true; }
    // Persist every original value BEFORE changing anything.
    if (changed) save();
    list.forEach(n => {
      try { if (read(n) !== '1') write(n, '1'); } catch (e) { if (!gone(e)) throw e; }
    });
  }

  // Target values: every recorded interface gets exactly its saved value.
  // Interfaces that appeared after the last record (e.g. created just before
  // release, without a reconciliation tick) were created from the disabled
  // default, so they get the saved *default* - what the kernel would have
  // given them had protection never been active.
  function targets(state, problems) {
    const saved = state.ipv6 || {};
    const out = Object.assign({}, saved);
    if (state.v6Initialized && has(saved, 'default') && mode() === 'sysctl') {
      try { names().forEach(n => { if (!has(out, n)) out[n] = saved.default; }); } catch (e) { problems.push('IPv6 interfaces could not be listed: ' + e.message); }
    }
    return out;
  }

  function restore(state) {
    const problems = [];
    const want = targets(state, problems);
    Object.keys(want).sort(byDefaultFirst).forEach(n => {
      try {
        const v = readOpt(n);
        if (v !== null && v !== want[n]) write(n, want[n]);
      } catch (e) { if (!gone(e)) problems.push('IPv6 restore failed for ' + n + ': ' + e.message); }
    });
    Object.keys(want).forEach(n => {
      try { const v = readOpt(n); if (v !== null && v !== want[n]) problems.push('IPv6 restore failed: ' + n); } catch (e) { problems.push(e.message); }
    });
    return problems;
  }

  function allDisabled() {
    const m = mode();
    if (m === 'absent') return true;
    if (m !== 'sysctl') return false;
    try { return names().every(n => { const v = readOpt(n); return v === null || v === '1'; }); } catch (e) { return false; }
  }

  return {mode, names, read, block, restore, allDisabled, exists};
}

module.exports = {createIPv6, validName, validSaved};
