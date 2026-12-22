# Changelog

## 0.2.0 — public beta (unreleased)

First general-purpose version, built from the 0.1.0 prototype.

### Changed
- Removed all owner-specific configuration: no default hostname override, no
  fixed subnet or addresses. Fresh installs start with no overrides.
- The LAN exception is now the **detected** active subnet(s) (Wi-Fi and/or
  Ethernet with a default route, RFC 1918, /16–/30) instead of a fixed range.
  Other private ranges stay blocked unless added as explicit exceptions.
- Network changes (Wi-Fi ⇄ Ethernet, DHCP) are followed automatically through
  kernel notifications plus a 5-second poll. The final prohibit rule is never
  removed while protected.
- Rules moved to priorities 11100–11199. 0.1.0 rules (11000–11005) are
  recognised for upgrade and recovery.
- Hostname overrides accept any private IPv4 address. LG/Homebrew domains
  are reserved. Overrides outside the allowed networks show a warning.
- A failed *repair* while protected now keeps protection (fail closed)
  instead of rolling back to online.
- Release removes exceptions before the final prohibit and keeps the
  prohibit if anything failed.
- Controller code split into tested modules; IPK build is reproducible and no
  longer needs `ar`.

### Security and robustness (independent review)
- Verification no longer reports *Privacy active* when other routing rules
  exist: the whole rule table must match exactly, the `local` table may hold
  only local/broadcast/multicast routes, and WAN probes cover TCP/UDP ports.
  Foreign routing is shown in the app.
- Rollback restores IPv6 only after IPv4 is fully released. Failures are
  persisted as explicit degraded states (`rollback`, `release`,
  `reactivation`, `recovery`), shown in the app and retried automatically.
- LS2 callers with a suffixed app ID are rejected whenever a lookalike app is
  installed; a separately reported application ID must also match.
- Recovery never removes rules it cannot prove it owns. Runtime state moved
  to the root-only directory, tagged with the kernel boot id and strictly
  validated, so a cleared `/run` no longer loses ownership.
- A failed re-activation after maintenance is reported as such (the TV may
  be open) and retried; expiry is processed before any request.
- Single-controller lock; no direct CLI changes after a socket timeout;
  recovery also stops daemons started outside systemd.
- Strict validation of persisted state and config (newer versions are
  refused, not downgraded); IPv6 handles any interface name and interfaces
  that vanish mid-operation; invalid 0.1.0 overrides are reported, not lost
  silently; installation is atomic and safe to interrupt.

### Added
- Capability detection with refusal for unsupported TVs (policy routing,
  default rule set, `ipproto`/`dport` selectors, IPv6 controllability).
  Shown in the app.
- Root SSH CLI: `lan list|add|remove|auto`, `status`, `report`
  (privacy-preserving compatibility report), `uninstall --purge`, `selftest`.
- Controller started on demand by the app after a restart without startup
  protection.
- Upgrade handling: 90-second grace period during IPK upgrades. `setup.sh`
  releases through the installed controller, stages and self-tests new code,
  migrates config, and finishes in the safe state.
- Recovery works with lost or corrupt runtime state.
- Version mismatch warning in the app (setup not re-run after upgrade).
- Automated tests for routing, IPv6 restoration, hostname conflicts,
  maintenance expiry, network changes, failed activation, recovery, IPC
  authorization, packaging and the UI. CI workflow.
- Documentation: install/upgrade/recovery, design and security model,
  compatibility matrix and report template, testing and hardware checklist.

## 0.1.0 — prototype

Private prototype for a single LG OLED55B62LA (webOS 11.2.0, firmware
43.22.31). Not published.
