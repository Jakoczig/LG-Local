# Design and security model

## Components

```
 Local Mode app (web, ES5)                         runs as the app user
        │  luna://org.localmode.tv.service/<method>
        ▼
 service/service.js  (LS2 JS service, elevated)    root, started on demand by ls-hubd
        │  one JSON line over /run/localmode/control.sock (0600, dir 0700)
        ▼
 /var/lib/webosbrew/localmode/controller.js daemon root, transient unit localmode-controller
        │  fixed argv, no shell
        ▼
 /usr/sbin/ip (rules, route lookups) · /proc/sys/net/ipv6/conf/*/disable_ipv6
 /etc/hosts · /var/palm/jail/com.sostk.nativejelly/etc/hosts
```

| File | Responsibility |
| --- | --- |
| `service/controller.js` | Daemon, Unix socket server, network-change monitor, root CLI |
| `service/lib/engine.js` | State machine: privacy, maintenance, startup, rollback, recovery, uninstall |
| `service/lib/routing.js` | Rule layout, ownership checks, reconcile/release, verification |
| `service/lib/net.js` | IPv4 parsing, active subnet detection, exception validation |
| `service/lib/ipv6.js` | IPv6 disable/restore through sysctl |
| `service/lib/hosts.js` | Hostname overrides, conflict detection, jail synchronization |
| `service/lib/store.js` | Config (persistent) and state (`/run`, cleared on reboot); migration |
| `service/lib/capabilities.js` | Capability detection and privacy-preserving compatibility report |
| `service/lib/system.js` | The only module that spawns processes; default paths |
| `service/service.js` | LS2 gateway: caller check, method allowlist, typed fields, on-demand start |
| `service/setup.sh`, `boot.sh` | Install/upgrade; controller launcher |

## Policy routing

The tested B6 has no working iptables and no IPv6 policy routing, so isolation
uses IPv4 `ip rule` entries plus per-interface IPv6 disable. Local Mode owns
priorities **11100–11199**:

| Priority | Rule | Purpose |
| --- | --- | --- |
| 11100 | `ipproto udp dport 53 prohibit` | No DNS, even to LAN resolvers |
| 11101 | `ipproto tcp dport 53 prohibit` | |
| 11102 | `to 224.0.0.0/24 lookup main` | Link-local multicast (mDNS, etc.) |
| 11103 | `to 239.255.255.250 lookup main` | SSDP/DLNA discovery |
| 11110–11141 | `to <subnet> lookup main` | Detected LAN subnets, then exceptions (sorted) |
| 11199 | `prohibit` | Everything else |

Priority 0 (`lookup local`) still precedes these, so the TV's own addresses
and subnet broadcasts keep working. The firmware's rules 0/32766/32767 must be
exactly the defaults. Any other rule causes a refusal ("will not overwrite
another network tool"). Version 0.1.0 used 11000–11005. Those rules are
recognised only so that upgrade and recovery can release them.

**Ownership.** The runtime state records every rule Local Mode may have added
*before* adding it (a journal), so a crash at any point leaves enough
information to release it. Release deletes only rules whose priority **and**
exact text match the record.

**Reconcile** (activation, every tick, network changes): stale owned rules are
removed first (only narrowing access), missing ones are then added in the
order DNS denies → exceptions → final prohibit. While protection is owned, the
final prohibit is never removed. Release goes the other way: exceptions first,
then DNS, then prohibit, and the prohibit is kept if any earlier step failed.
A partial failure therefore leaves the TV isolated, not open.

**Verification** uses `ip route get` lookups (no packets): `1.1.1.1` and
`8.8.8.8` must be prohibited, DNS to the LAN gateway must be prohibited, the
IPv6 route lookup must fail with every relevant `disable_ipv6` = 1, and each
detected LAN must route on-link through its interface (`dev X`, no `via`).

## Active subnet detection

The LAN is the set of directly connected IPv4 subnets on interfaces that carry
a default route (`ip -4 route show table main`, `ip -4 -o addr show`), so Wi-Fi,
Ethernet, or both. A subnet is used only if it is RFC 1918 and between /16 and
/30. Public, carrier-grade NAT (100.64/10) and wider subnets are reported and
**not** allowed. Wi-Fi Direct and similar interfaces without a default route
are ignored. Explicit exceptions follow the same RFC 1918 / ≥ /16 rule and are
managed only by root over SSH.

Changes are picked up from `ip -4 monitor address route` (debounced) and from
a 5-second poll. Activation is refused when no LAN is detected; later loss of
the LAN keeps protection on with no LAN exception.

## IPv6

On enable, the current `disable_ipv6` of `default` and every interface except
`lo`/`all` is saved, then set to 1. Interfaces that appear while protected
inherit the disabled default and are recorded with the *saved* default, so
they return to it on release. Release restores the saved values (default
first) and verifies them. A kernel without IPv6 (`/proc/sys/net/ipv6` absent)
is accepted. IPv6 present but not controllable is refused.

## States

```
online ──Enable──▶ privacy ──Maintenance n min──▶ maintenance
   ▲                │  ▲                            │
   └──Turn off──────┘  └──deadline / End maint.─────┘
```

- A *failed activation* from online or maintenance rolls back completely and
  returns to online. A *failed repair* while already in privacy keeps
  protection (fail closed) and reports the error.
- Turning privacy off also clears startup protection.
- The maintenance deadline uses the monotonic uptime clock (not affected by
  NTP changes) and is enforced by the controller, independent of the UI.
- Runtime state lives in `/run`, so a restart always discards maintenance
  windows and ownership (the kernel state is gone too).

## Startup protection

Opt-in, and only allowed after protection has been verified with a working
LAN route. It installs one symlink in the Homebrew startup directory
(`init.d/55-localmode → $ROOT/boot.sh`) and refuses if that name is occupied by
something else. Without it, nothing runs at boot; the elevated service starts
the controller on demand through the same root-owned launcher.

## Upgrade and uninstall

- **IPK upgrade:** the app directory briefly disappears. The controller waits
  90 seconds before treating that as an uninstall, keeping protection in place
  meanwhile.
- **setup.sh** (install, re-run and upgrade) always releases through the
  *installed* controller first, stages and self-tests the new code, switches
  atomically, and finishes online with startup protection off.
- **Config migration:** 0.1.0 `{bootPrivacy, hosts}` → v2 with `lan`
  settings. If no config file exists, `# localmode-managed` lines already in
  `/etc/hosts` are adopted (validated), so upgrades do not drop overrides.
- **Uninstall:** release, remove startup hook, remove managed hosts lines.
  When the app has been removed, the controller does this by itself after the
  grace period.

## Security model

**Trust boundary.** The privileged pieces are the elevated LS2 service and the
root controller. Neither listens on the network.

- *Caller authorization:* the service accepts calls only when the LS2 sender
  is exactly `org.localmode.tv` (or a numeric instance suffix
  `org.localmode.tv-N`), and only when it actually runs as root.
- *Allowlist:* eight methods (`status`, `privacy`, `maintenance`, `online`,
  `boot`, `hostAdd`, `hostRemove`, `reset`), each with fixed, typed fields.
  Everything else in the payload is dropped. LAN exception management is not
  reachable from the app.
- *Local IPC only:* `/run/localmode/control.sock`, mode 0600 inside a 0700
  root directory; requests are a single JSON line of up to 8 KiB.
- *No arbitrary execution:* processes are started only from `lib/system.js`
  (fixed `ip`, `systemctl`, `luna-send` with constant arguments) and the
  on-demand launcher (`/bin/sh $ROOT/boot.sh ondemand`, only after checking
  that `$ROOT` and the launcher are root-owned and not writable by others).
  There is no shell interpolation, eval, or path input from callers.
- *Input validation:* hostnames are lowercase FQDNs, addresses private IPv4,
  durations one of 15/30/60, and CIDRs canonical RFC 1918 ≥ /16. LG and
  Homebrew domains are reserved.
- *File safety:* hosts files are edited in place through `O_NOFOLLOW`
  descriptors. Jail paths are opened component by component without following
  symlinks. Hard-linked or oversized files are refused. Config and state
  writes are atomic and mode 0600 in root-only directories.

**Out of scope / residual risk.** Any root process on the TV can undo these
rules. Raw sockets, other network namespaces, and connections opened before
activation are not filtered. LAN devices can relay traffic. Boot traffic
before the hook runs is not covered. The tests use a simulated kernel, so
hardware results per model and firmware are recorded in
[COMPATIBILITY.md](COMPATIBILITY.md).
