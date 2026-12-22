# Testing

## Automated tests

```sh
node --test tests/*.test.js        # Node 18 or newer
```

The suites run without root and never touch the host's network. They use a
simulated TV (`tests/helpers/faketv.js`): an `ip` implementation that evaluates
policy rules like the kernel does (ordered rules, `to`/`ipproto`/`dport`
selectors, `prohibit`, fall-through when a table has no route), a real
temporary `disable_ipv6` sysctl tree, and real hosts files and a Native Jelly
jail directory.

| Suite | Covers |
| --- | --- |
| `routing.test.js` | Subnet detection (default-route interfaces only; public/CGNAT/too-wide refused), exception validation, rule parsing, activation and verification, other private ranges stay blocked, foreign-rule refusal, capability refusal (no `ipproto`, IPv6 not controllable, non-default baseline), IPv6-less kernels, no-LAN refusal, **Wi-Fi ⇄ Ethernet switch** with the final prohibit never absent, DHCP subnet change, dual interfaces, LAN exceptions |
| `lifecycle.test.js` | **IPv6 restoration** (exact values, new and vanished interfaces, controller restart), **maintenance expiry** without the UI and across a restart, ending maintenance early, startup opt-in and hook safety, **failed activation** at every rule and on IPv6/verification failure, failed repair stays closed, failed rollback stays closed, **recovery** (mid-activation crash, `/run` cleared, corrupt state), uninstall, upgrade grace period and automatic uninstall, **0.1.0 upgrade** (legacy rules, config migration, adoption of managed hosts lines) |
| `hosts.test.js` | Idempotent transforms, preservation of foreign lines, **hostname conflicts** (including case, aliases and conflicts appearing later), validation, reserved LG/Homebrew domains, jail sync and rollback, symlink and hard-link refusal, limits, out-of-LAN warnings |
| `review.test.js` | Regression tests for the independent review: foreign rules and local-table routes never verified (F1), IPv4/IPv6-consistent rollback with persisted degraded states (F2), malformed/homoglyph app IDs and mismatched application IDs (F3), no removal of unproven, previous-boot or tampered-state rules (F4), maintenance-expiry failure reporting and safe retries (F5), single-controller lock, no CLI fallback after timeouts, stopping unmanaged daemons (F6), strict state/config validation, IPv6 interface edge cases, legacy migration and installs interrupted at every step (F7) |
| `review2.test.js` | Second review: only the exact app ID is accepted, without consulting the filesystem, and rejected senders are reported (R1); unreadable `/proc`, unparsable locks and unknown boot ids never count as a dead holder, takeovers cannot remove a live lock, 8 processes racing for a stale lock never produce two winners, and recovery proceeds after a failed `systemctl stop` only when the daemon is independently gone (R2); `unknown` boot ids are never trusted and ownership falls back to a RAM-backed `/run` or is refused (R3); interfaces created right before release get the saved IPv6 default (R4) |
| `b6.test.js` | Findings from LG B6 hardware testing: reboot with an **unchanged** boot id (ownership not carried over; identical foreign rules untouched; configuration kept; startup protection still works), persistent ownership records never trusted, records only in a RAM-backed `/run`, read-only `/etc/hosts` warning and safe removal, no reference to Homebrew's `startup.sh` |
| `service.test.js` | Caller authorization, method allowlist, typed field filtering, launcher ownership checks, private directories, no network listeners or shell execution in privileged code |
| `daemon.test.js` | The real daemon end to end over its Unix socket: socket and directory permissions, request framing, malformed and oversized requests, a full privacy/maintenance/online cycle |
| `package.test.js` | Reproducible IPK, exact package contents, `node --check`/`sh -n`, conservative syntax for older firmware Node, **no hardcoded networks or domains** in shipped code, version consistency |
| `ui.test.js` | Browser test of the TV UI against a mocked LS2 bridge, including 720p layout. Skipped if Playwright is not installed. |

To run the UI test, make `playwright` (or `playwright-core`) resolvable and
provide a Chromium build, for example:

```sh
npm install --no-save playwright-core && npx playwright-core install chromium-headless-shell
node --test tests/ui.test.js
```

## Reproducible builds

`python3 build.py` produces the same bytes for the same sources and
Python/zlib versions: sorted entries, timestamps from `SOURCE_DATE_EPOCH`
(default 0), root:root ownership, fixed modes, and an ar container written by
the script itself. CI builds twice and compares the hashes. To verify a
published IPK, check out the release tag and compare the SHA-256 with the
published `.sha256`.

## Hardware checklist

For the reference LG B6, follow the exact, step-by-step plan in
**[B6-TESTING.md](B6-TESTING.md)**. The short checklist below applies to any model.

The simulated kernel cannot prove behaviour on real firmware. Before a
release, run these on each model you list as supported, with an SSH session
open:

1. Fresh install + `setup.sh`: app shows *Internet access available*, the
   correct subnet and interface, and no *Unsupported* warning.
2. Enable privacy: all four checks pass; `ip -4 rule show` shows
   11100–11199 only; every `disable_ipv6` except `lo`/`all` is `1`.
3. Local playback (including Native Jelly with a hostname override), SSH,
   casting/DLNA discovery. An internet-dependent app fails.
4. Switch Wi-Fi → Ethernet → Wi-Fi while protected: the LAN line follows and
   verification returns within ~5 s; the old subnet's rule disappears.
5. Maintenance 15 min: internet works. Close the app, wait for expiry, then
   check from SSH that the rules are back.
6. Turn privacy off: rules gone, `disable_ipv6` values equal those before step 2.
7. Startup protection on, restart: protected after boot. Turn off, restart:
   online, and the app starts the controller when opened.
8. `controller.js recover` while protected: networking normal, hook removed.
9. Upgrade: install the IPK over itself while protected (protection stays),
   re-run `setup.sh`, check that the hostname overrides are kept.
10. Remove Local Mode changes, uninstall the app; `ip -4 rule show` and hosts
    files are clean.
11. Run `controller.js report` and file a compatibility report.
