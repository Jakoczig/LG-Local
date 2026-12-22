'use strict';
// End-to-end: the real daemon and its Unix socket protocol.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const cp = require('child_process');

function send(sock, raw) {
  return new Promise(resolve => {
    let buf = '';
    const c = net.createConnection(sock);
    c.setEncoding('utf8');
    c.on('connect', () => c.write(raw));
    c.on('data', d => { buf += d; });
    c.on('close', () => resolve(buf));
    c.on('error', () => resolve(buf));
  });
}
const ask = async (sock, obj) => JSON.parse(await send(sock, JSON.stringify(obj) + '\n'));

test('daemon: private socket, request framing, validation, full privacy cycle', async () => {
  let dir = null;
  const child = cp.fork(path.join(__dirname, 'helpers/daemon.js'), {stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
  try {
    const info = await new Promise((resolve, reject) => { child.once('message', resolve); child.once('exit', c => reject(new Error('daemon exited ' + c))); });
    dir = info.dir;
    assert.strictEqual(fs.statSync(info.sock).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(info.run).mode & 0o777, 0o700);
    let st = await ask(info.sock, {action: 'status'});
    assert.strictEqual(st.returnValue, true);
    assert.strictEqual(st.mode, 'online');
    assert.strictEqual(st.supported, true);
    assert.deepStrictEqual(JSON.parse(await send(info.sock, '{bad json\n')).returnValue, false);
    assert.match((await ask(info.sock, {action: 'shell', cmd: 'id'})).errorText, /Unknown operation/);
    assert.match((await ask(info.sock, [1, 2])).errorText, /Invalid request/);
    assert.strictEqual(await send(info.sock, 'x'.repeat(9000) + '\n'), '', 'oversized request is dropped without a reply');
    st = await ask(info.sock, {action: 'privacy'});
    assert.strictEqual(st.verified, true, JSON.stringify(st));
    st = await ask(info.sock, {action: 'lanAdd', cidr: '192.168.30.0/24'});
    assert.ok(st.lan.networks.some(n => n.cidr === '192.168.30.0/24'));
    st = await ask(info.sock, {action: 'maintenance', minutes: 30});
    assert.strictEqual(st.mode, 'maintenance');
    st = await ask(info.sock, {action: 'online'});
    assert.strictEqual(st.mode, 'online');
    assert.strictEqual(st.checks.rules, false);
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => child.once('exit', r));
    if (dir) fs.rmSync(dir, {recursive: true, force: true});
  }
});
