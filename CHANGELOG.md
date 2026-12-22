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
- Rollback restores IPv6 only after IPv4 is fully released: if IPv4 cannot be
  released both families stay blocked; if IPv4 is released but IPv6
  restoration fails, IPv4 is open and IPv6 stays disabled. Either way the
  outcome is persisted as an explicit degraded state (`rollback`, `release`,
  `reactivation`, `recovery`), shown in the app and retried automatically.
- LS2 accepts only the exact application ID `org.localmode.tv`; suffixed
  senders are rejected (and the app shows the sender it was refused with, for
  hardware diagnosis). A separately reported application ID must also match.
- Recovery never removes rules it cannot prove it owns. Runtime ownership
  records are kept only in a verified RAM-backed `/run`, which a reboot
  provably clears; the kernel boot id is not relied on (on the LG B6 it stays
  the same across reboots) and persistent ownership records are never
  trusted. Without a RAM-backed `/run`, activation is refused. User
  configuration stays persistent. State is strictly validated.
- The controller lock treats uncertain ownership (unreadable `/proc`,
  unparsable lock, unknown boot ids) as held, identifies holders by pid and
  start time, and takes over provably dead locks race-free. Recovery treats
  `systemctl stop` as advisory and proceeds only after independently
  establishing that no controller is running.
- Releasing protection also restores IPv6 on interfaces created after the
  last reconciliation (to the saved default).
- An obsolete persistent ownership record (`state.json` in the root
  directory, left by earlier 0.2.0 builds) is only detected, never parsed:
  a damaged one can no longer prevent the controller from starting, and it
  is left unchanged.
- A read-only `/etc/hosts` now produces an explanation (Homebrew's *Block
  system updates* option may provide a writable hosts file) instead of a raw
  `EROFS` error, and no longer blocks *Remove Local Mode changes*.
- A failed re-activation after maintenance is reported as such (the TV may
  be open) and retried; expiry is processed before any request.
- No direct CLI changes after a socket timeout; recovery also stops daemons
  started outside systemd.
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
