'use strict';
// Contender for the multi-process lock race test: waits for a common start
// time, tries to take the lock once, holds it briefly, reports the result.
const lock = require('../../service/lib/lock');
const [file, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) { /* spin to start together */ }
let held = null;
try { held = lock.acquire(file, 'cli', {procRoot: '/proc', bootId: 'race', script: process.argv[1]}); } catch (e) {
  process.stdout.write(e.code === 'ELOCKED' ? 'LOCKED' : 'ERROR ' + e.message);
  process.exit(0);
}
process.stdout.write('ACQUIRED');
setTimeout(() => { held.release(); process.exit(0); }, 300);
