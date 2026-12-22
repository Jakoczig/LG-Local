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
