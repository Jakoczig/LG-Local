#!/usr/bin/env python3
"""Reproducible webOS IPK build. Pure Python standard library; no SDK, no `ar`.

Byte-identical output for identical sources and Python/zlib versions:
sorted entries, fixed timestamps (SOURCE_DATE_EPOCH, default 0), root:root
ownership, fixed modes and a deterministic ar container.

    python3 build.py [--out DIR]
"""
import argparse
import gzip
import hashlib
import io
import json
import os
import pathlib
import re
import sys
import tarfile

ROOT = pathlib.Path(__file__).resolve().parent
APP = 'org.localmode.tv'
SERVICE = APP + '.service'
EPOCH = int(os.environ.get('SOURCE_DATE_EPOCH', '0'))
SKIP = re.compile(r'(^|/)(\.|__pycache__|node_modules)|\.md$')


def fail(msg):
    sys.exit('build.py: ' + msg)


def version():
    v = json.loads((ROOT / 'app/appinfo.json').read_text())['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+', v):
        fail('invalid version ' + v)
    checks = {
        'service/package.json': json.loads((ROOT / 'service/package.json').read_text())['version'],
        'service/lib/system.js': re.search(r"VERSION = '([^']+)'", (ROOT / 'service/lib/system.js').read_text()).group(1),
        'service/service.js': re.search(r"VERSION = '([^']+)'", (ROOT / 'service/service.js').read_text()).group(1),
        'app/index.html': re.search(r'class="version">([0-9.]+)', (ROOT / 'app/index.html').read_text()).group(1),
    }
    bad = {k: x for k, x in checks.items() if x != v}
    if bad:
        fail('version mismatch with appinfo.json %s: %s' % (v, bad))
    return v


def tar_gz(files):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w', format=tarfile.USTAR_FORMAT) as tar:
        dirs = set()
        for name in files:
            parts = pathlib.PurePosixPath(name).parts[:-1]
            for i in range(1, len(parts) + 1):
                dirs.add('/'.join(parts[:i]))
        entries = [(d + '/', None, 0o755) for d in dirs] + [(n, d, m) for n, (d, m) in files.items()]
        for name, data, mode in sorted(entries, key=lambda e: e[0]):
            info = tarfile.TarInfo(name)
            info.mode, info.mtime = mode, EPOCH
            info.uid = info.gid = 0
            info.uname = info.gname = 'root'
            if data is None:
                info.type = tarfile.DIRTYPE
                tar.addfile(info)
            else:
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    return gzip.compress(raw.getvalue(), compresslevel=9, mtime=EPOCH)


def ar(members):
    out = [b'!<arch>\n']
    for name, data in members:
        header = '%-16s%-12d%-6d%-6d%-8s%-10d`\n' % (name + '/', EPOCH, 0, 0, '644', len(data))
        assert len(header) == 60
        out += [header.encode(), data, b'\n' if len(data) % 2 else b'']
    return b''.join(out)


def collect():
    files = {}
    for folder, prefix in [('app', 'usr/palm/applications/' + APP), ('service', 'usr/palm/services/' + SERVICE)]:
        base = ROOT / folder
        for p in sorted(base.rglob('*')):
            rel = p.relative_to(base).as_posix()
            if p.is_file() and not SKIP.search(rel):
                files[prefix + '/' + rel] = (p.read_bytes(), 0o755 if p.suffix == '.sh' else 0o644)
    return files


def build(out_dir):
    v = version()
    files = collect()
    # Keep the distribution's MIT notice with the packaged application.
    files['usr/palm/applications/%s/LICENSE' % APP] = ((ROOT / 'LICENSE').read_bytes(), 0o644)
    files['usr/palm/packages/%s/packageinfo.json' % APP] = (
        (json.dumps({'id': APP, 'version': v, 'app': APP, 'services': [SERVICE]}, indent=2) + '\n').encode(), 0o644)
    control = ('Package: %s\nVersion: %s\nArchitecture: all\nSection: misc\nPriority: optional\n'
               'Maintainer: LG Local contributors\n'
               'Description: Local network isolation for rooted LG webOS TVs (public beta)\n'
               'webOS-Package-Format-Version: 2\n' % (APP, v)).encode()
    ipk = ar([('debian-binary', b'2.0\n'),
              ('control.tar.gz', tar_gz({'control': (control, 0o644)})),
              ('data.tar.gz', tar_gz(files))])
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / ('%s_%s_all.ipk' % (APP, v))
    out.write_bytes(ipk)
    digest = hashlib.sha256(ipk).hexdigest()
    (out_dir / (out.name + '.sha256')).write_text('%s  %s\n' % (digest, out.name))
    return out, digest


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--out', default=str(ROOT / 'dist'))
    a = ap.parse_args()
    path, digest = build(pathlib.Path(a.out))
    print('%s\nsha256 %s' % (path, digest))
