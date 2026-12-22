'use strict';
// Child-process harness: runs the real controller daemon (socket server,
// lock and request handling) against the simulated TV.
const {FakeTV} = require('./faketv');
const {serve} = require('../../service/controller');
const tv = new FakeTV();
tv.connect('wlan0', '192.168.77.20/24', '192.168.77.1');
tv.setV6('wlan0', '0');
// The parent test removes the directory (it may still need the lock path).
serve(tv.sys(), {monitor: false, onReady: () => process.send({sock: tv.paths.sock, run: tv.paths.run, paths: tv.paths, bootId: tv.bootIdValue, dir: tv.dir})});
