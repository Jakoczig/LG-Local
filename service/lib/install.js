'use strict';
// Atomic, interruption-safe installation of the root controller copy.
//
//   $ROOT/releases/<id>/{controller.js,boot.sh,lib/*.js}   one directory per version
//   $ROOT/current -> releases/<id>                         switched with rename(2)
//   $ROOT/controller.js                                    stable shim -> ./current
//   $ROOT/boot.sh, node-path                               replaced with rename(2)
//
// A release is complete and self-tested (against the existing config) before
// `current` is switched, and every later step is a single atomic rename, so
// an interruption at any point leaves a runnable controller: either the old
// one or the new one. Re-running the installer completes or repeats the work.
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const store = require('./store');

const SHIM = "'use strict';\n" +
  '// Stable entry point. The active release is selected atomically through\n' +
  '// ./current (see lib/install.js); do not edit.\n' +
  "require('./current/controller.js').cli(process.argv.slice(2));\n";
const STEPS = ['release', 'selftest', 'switch', 'shim', 'boot', 'node-path', 'cleanup'];
const fail = msg => { throw new Error(msg); };

// Recursive delete using only long-standing fs calls (older firmware Node
// lacks the recursive removal helper). Never follows symlinks.
function rmTree(target) {
  let st;
  try { st = fs.lstatSync(target); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (st.isDirectory()) {
    fs.readdirSync(target).forEach(f => rmTree(path.join(target, f)));
    fs.rmdirSync(target);
  } else fs.unlinkSync(target);
}

function writeFileSynced(file, data, mode) {
  const fd = fs.openSync(file, 'wx', mode);
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.chmodSync(file, mode);
}

function replaceFile(file, data, mode) {
  const tmp = file + '.new.' + process.pid;
  try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  writeFileSynced(tmp, data, mode);
  fs.renameSync(tmp, file);
}

function syncDir(dir) {
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch (e) { /* best effort */ }
}

function defaultSelftest(node, controller, config) {
  const r = cp.spawnSync(node, [controller, 'selftest', config], {encoding: 'utf8', timeout: 30000});
  if (r.status !== 0) fail('new controller failed its self-test: ' + ((r.stderr || r.stdout || String(r.error || '')).trim()));
}

// opts: {src, root, node, version, requireRoot, selftest(node, controller, config), interrupt(step)}
function install(opts) {
  const interrupt = opts.interrupt || (() => {});
  const root = opts.root;
  if (!path.isAbsolute(root) || !path.isAbsolute(opts.node)) fail('Absolute paths required');
  if (!/^\d+\.\d+\.\d+$/.test(opts.version)) fail('Invalid version');
  store.secureDir(root, opts.requireRoot);
  const releases = path.join(root, 'releases');
  store.secureDir(releases, opts.requireRoot);
  const libs = fs.readdirSync(path.join(opts.src, 'lib')).filter(f => /^[a-z0-9-]+\.js$/.test(f)).sort();
  if (!libs.length) fail('No controller modules found in ' + opts.src);

  // 1. Complete release directory under a temporary name, then rename.
  const id = opts.version + '-' + Date.now().toString(36) + '-' + process.pid;
  const tmp = path.join(releases, '.tmp-' + id);
  fs.mkdirSync(tmp, {mode: 0o700});
  fs.mkdirSync(path.join(tmp, 'lib'), {mode: 0o700});
  writeFileSynced(path.join(tmp, 'controller.js'), fs.readFileSync(path.join(opts.src, 'controller.js')), 0o600);
  writeFileSynced(path.join(tmp, 'boot.sh'), fs.readFileSync(path.join(opts.src, 'boot.sh')), 0o700);
  libs.forEach(f => writeFileSynced(path.join(tmp, 'lib', f), fs.readFileSync(path.join(opts.src, 'lib', f)), 0o600));
  syncDir(path.join(tmp, 'lib')); syncDir(tmp);
  interrupt('release');
  const dir = path.join(releases, id);
  fs.renameSync(tmp, dir);
  syncDir(releases);

  // 2. Self-test the new code against the existing configuration.
  interrupt('selftest');
  (opts.selftest || defaultSelftest)(opts.node, path.join(dir, 'controller.js'), path.join(root, 'config.json'));

  // 3. Atomically point `current` at the new release.
  let previous = null;
  try { previous = fs.readlinkSync(path.join(root, 'current')); } catch (e) { /* first install */ }
  const link = path.join(root, 'current.new.' + process.pid);
  try { fs.unlinkSync(link); } catch (e) { /* ignore */ }
  fs.symlinkSync(path.join('releases', id), link);
  interrupt('switch');
  fs.renameSync(link, path.join(root, 'current'));
  syncDir(root);

  // 4-6. Stable entry points, each replaced atomically.
  interrupt('shim');
  replaceFile(path.join(root, 'controller.js'), SHIM, 0o700);
  interrupt('boot');
  replaceFile(path.join(root, 'boot.sh'), fs.readFileSync(path.join(dir, 'boot.sh')), 0o700);
  interrupt('node-path');
  replaceFile(path.join(root, 'node-path'), opts.node + '\n', 0o600);
  syncDir(root);

  // 7. Cleanup: keep the active and the previous release only.
  interrupt('cleanup');
  const keep = [id, previous && path.basename(previous)];
  fs.readdirSync(releases).forEach(f => {
    if (keep.indexOf(f) < 0) rmTree(path.join(releases, f));
  });
  // Layouts from earlier builds (single directory, staging leftovers).
  ['lib', 'lib.old'].forEach(f => rmTree(path.join(root, f)));
  fs.readdirSync(root).filter(f => /^\.stage\.\d+$|^current\.new\.\d+$|\.new\.\d+$/.test(f))
    .forEach(f => rmTree(path.join(root, f)));
  return {release: id, previous: previous};
}

module.exports = {install, rmTree, SHIM, STEPS};
