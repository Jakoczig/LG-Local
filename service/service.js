'use strict';
// Elevated LS2 gateway between the Local Mode app and the root controller.
// The bus API is intentionally narrow: a fixed method allowlist, typed fields,
// only the Local Mode app may call it, and the only privileged side effect
// besides forwarding is starting the controller through a fixed, root-owned
// launcher. No shell commands, paths, destinations or network listeners.
const net = require('net');
const fs = require('fs');
const cp = require('child_process');

const APP = 'org.localmode.tv';
const NAME = APP + '.service';
const VERSION = '0.2.0';
const ROOT = '/var/lib/webosbrew/localmode';
const SOCK = '/run/localmode/control.sock';
const LAUNCHER = ROOT + '/boot.sh';

// LAN exception management is deliberately absent: root SSH CLI only.
const METHODS = {
  status: [], privacy: [], maintenance: ['minutes'], online: [], boot: ['enabled'],
  hostAdd: ['host', 'ip'], hostRemove: ['host'], reset: []
};
const TYPES = {minutes: 'number', enabled: 'boolean', host: 'string', ip: 'string'};

function allowed(sender) {
  // webOS may attach a numeric launch-instance suffix to a genuine app ID.
  return typeof sender === 'string' && (sender === APP || /^org\.localmode\.tv-[0-9]+$/.test(sender));
}

function buildRequest(action, payload) {
  if (!Object.prototype.hasOwnProperty.call(METHODS, action)) throw new Error('Unknown operation');
  const p = payload && typeof payload === 'object' ? payload : {};
  const req = {action: action};
  METHODS[action].forEach(k => {
    const v = p[k];
    if (typeof v !== TYPES[k] || (typeof v === 'string' && v.length > 253)) throw new Error('Invalid ' + k);
    req[k] = v;
  });
  return req;
}

// The launcher must be root-owned and not writable by anyone else.
function launcherSafe(fsys) {
  fsys = fsys || fs;
  try {
    const d = fsys.lstatSync(ROOT);
    const f = fsys.lstatSync(LAUNCHER);
    return d.isDirectory() && d.uid === 0 && (d.mode & 0o077) === 0 &&
      f.isFile() && f.uid === 0 && (f.mode & 0o022) === 0 && f.nlink === 1;
  } catch (e) { return false; }
}

let lastStart = 0;
function startController(done) {
  const now = Date.now();
  if (now - lastStart < 20000 || !launcherSafe()) { done(false); return; }
  lastStart = now;
  cp.execFile('/bin/sh', [LAUNCHER, 'ondemand'], {env: {PATH: '/usr/sbin:/usr/bin:/sbin:/bin'}, timeout: 15000},
    err => setTimeout(() => done(!err), err ? 0 : 1500));
}

function talk(request, cb) {
  let finished = false;
  let buffer = '';
  const socket = net.createConnection(SOCK);
  function finish(kind, r) { if (finished) return; finished = true; socket.destroy(); cb(kind, r); }
  socket.setTimeout(15000);
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
  socket.on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 65536) { finish('invalid'); return; }
    const nl = buffer.indexOf('\n');
    if (nl >= 0) {
      try { finish(null, JSON.parse(buffer.slice(0, nl))); } catch (e) { finish('invalid'); }
    }
  });
  socket.on('error', e => finish(e && (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') ? 'absent' : 'error'));
  socket.on('timeout', () => finish('timeout'));
  socket.on('end', () => finish('closed'));
}

const ERRORS = {
  absent: 'Controller not available. Run the SSH setup (see README) or recovery.',
  error: 'Controller not available. Run the SSH setup (see README) or recovery.',
  invalid: 'Invalid controller response.',
  timeout: 'Controller timed out; refresh status.',
  closed: 'Controller closed before answering.'
};

function call(message, action) {
  if (!allowed(message.sender)) {
    message.respond({returnValue: false, errorText: 'Caller is not the Local Mode application.'});
    return;
  }
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    message.respond({returnValue: false, errorText: 'Service is not elevated. Complete the SSH setup in the README.'});
    return;
  }
  let request;
  try { request = buildRequest(action, message.payload); } catch (e) {
    message.respond({returnValue: false, errorText: e.message});
    return;
  }
  const reply = (kind, r) => {
    if (kind) { message.respond({returnValue: false, errorText: ERRORS[kind], serviceVersion: VERSION}); return; }
    r.serviceVersion = VERSION;
    message.respond(r);
  };
  talk(request, (kind, r) => {
    // After a restart without startup protection the controller is not
    // running yet; start it (online, no routing changes) and retry once.
    if (kind !== 'absent') { reply(kind, r); return; }
    startController(ok => { if (!ok) reply(kind); else talk(request, reply); });
  });
}

let Service = null;
try { Service = require('webos-service'); } catch (e) { Service = null; }
if (Service) {
  const service = new Service(NAME);
  Object.keys(METHODS).forEach(m => service.register(m, msg => call(msg, m)));
}

module.exports = {allowed, buildRequest, launcherSafe, METHODS, VERSION};
