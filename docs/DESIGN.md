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
| `service/lib/store.js` | Config and runtime state (stored where it provably belongs to the current boot); strict validation; migration |
| `service/lib/lock.js` | Single-controller lock |
| `service/lib/install.js` | Atomic, interruption-safe installation of the controller |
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
information to release it. Ownership is only ever trusted when the record
provably belongs to the **current boot** (the kernel's rules and sysctls are
reset by a restart, and an identical rule after a restart may belong to
another tool):

| `/run` RAM-backed (tmpfs/ramfs per `/proc/mounts`) | Where runtime ownership is kept | Trusted when |
| --- | --- | --- |
| yes | `/run/localmode/state.volatile.json` | present (a reboot empties `/run`) and not tagged with a different boot id |
| no | nowhere | never: activation is **refused** before any change, and the app shows it as unsupported |

The kernel `boot_id` is **not** proof of a new boot: on the LG B6
(webOS 11.2.0) it stays identical across real reboots. It is recorded only
as an extra mismatch check. Ownership records in persistent storage (such as
`state.json` in the root directory, written by earlier 0.2.0 builds) are never
trusted, whatever boot id they carry. Their contents are not even read (only
their presence is noted), so a damaged leftover cannot prevent startup, and
they are left unchanged after an upgrade. User configuration (`config.json`) stays
in the persistent root directory. Clearing `/run` by hand without a reboot
also makes ownership unprovable: recovery then reports the rules and a
restart clears them. Each recorded rule must have one
of Local Mode's exact shapes at its exact priority, so a damaged or tampered
state file cannot name an unrelated rule. Release deletes only rules whose
priority **and** exact text match the record.

**No guessing.** If ownership cannot be proven (no state from this boot, or an
invalid state file), recovery removes **nothing**. It lists any rules that
look like Local Mode's (`status` shows them as `unownedRules`) and explains
that a restart clears them; startup protection is turned off first, so the
restart is safe. Another tool may legitimately use the same priorities and
shapes.

**Reconcile** (activation, every tick, network changes): stale owned rules are
removed first (only narrowing access), missing ones are then added in the
order DNS denies → exceptions → final prohibit. While protection is owned, the
final prohibit is never removed.

**Release** goes the other way: exceptions first, then DNS, then the prohibit,
which is kept if any earlier step failed. IPv6 settings are restored only
after *every* owned IPv4 rule is gone. The possible partial outcomes are:

| Failure | IPv4 | IPv6 | Reported as |
| --- | --- | --- | --- |
| An IPv4 rule cannot be removed | still partly blocked (prohibit kept) | still disabled (restore not attempted) | `ipv4Released: false, ipv6Restored: false` |
| IPv4 released, IPv6 restore fails | **open** (fully released) | still disabled on some interfaces | `ipv4Released: true, ipv6Restored: false` |

Neither outcome leaks more than intended (IPv6 left disabled is more
restrictive, not less), but in the second case IPv4 is already back to
normal. Both are persisted as degraded states and retried.

**Verification** is read-only:

- the **whole** rule table must be exactly the firmware defaults plus the
  desired Local Mode rules. Any other rule (a `fwmark`, `uidrange`, `iif`,
  protocol- or destination-specific rule, a rule below the prohibit, or a
  changed default) fails verification and is shown in the app, because such
  rules can let traffic out while ordinary route lookups still look blocked;
- the `local` table, which priority 0 consults first, may contain only
  `local`, `broadcast` and `multicast` routes;
- `ip route get` lookups (no packets) must be prohibited for `1.1.1.1` and
  `8.8.8.8`, including TCP 443/80 and UDP 443/123, and DNS to the LAN
  gateway;
- the IPv6 route lookup must fail with every relevant `disable_ipv6` = 1;
- each detected LAN must route on-link through its interface.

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
`lo`/`all` is saved (before anything is changed), then set to 1. Interface
names are not filtered by character set: any name the kernel can produce is
handled, and an impossible one makes activation fail closed. Interfaces that
appear while protected inherit the disabled default and get the *saved*
default on release, whether or not a reconciliation tick recorded them first
(an interface created just before *Turn privacy off* is restored too).
Recorded interfaces always get exactly their own saved value. An interface that vanishes
mid-operation is skipped and keeps its record. Release restores the saved
values (default first) and verifies them. A kernel without IPv6
(`/proc/sys/net/ipv6` absent) is accepted; IPv6 present but not controllable
is refused.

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
- Runtime state from a previous boot is discarded, so a restart always ends
  maintenance windows and ownership (the kernel state is gone too).

### Degraded states

When something cannot be completed, the state records it explicitly
(`degraded` in `status`, shown prominently in the app) instead of pretending
to be online or protected. Each record says whether IPv4 has been released and
whether IPv6 has been restored, and counts attempts. The controller retries on
every tick; a successful, verified apply or a complete release clears it.

| Kind | Meaning |
| --- | --- |
| `rollback` | A failed activation could not be fully undone. |
| `release` | Turning off or starting maintenance could not fully release. |
| `reactivation` | Maintenance ended but protection could not be re-applied, so the TV may be open. Retried every tick; maintenance cannot be restarted until resolved. |
| `recovery` | `recover`/`uninstall` could not complete (the command exits with status 2). |

An expired maintenance window is applied before any request is answered, so
no caller ever acts on a stale state.

## Startup protection

Opt-in, and only allowed after protection has been verified with a working
LAN route. It installs one symlink in the Homebrew startup directory
(`init.d/55-localmode → $ROOT/boot.sh`) and refuses if that name is occupied by
something else. Without it, nothing runs at boot; the elevated service starts
the controller on demand through the same root-owned launcher.

## Single controller

A lock in `/run/localmode` (created atomically with `link(2)`; records pid,
role, boot id and the process start time from `/proc/<pid>/stat`) guarantees
that only one process changes routing, IPv6 or files at a time.

Ownership is judged **conservatively**: a holder is treated as dead only when
that is provable: the pid no longer exists, the pid now belongs to a process
with a different start time (pid reuse), or the lock comes from a different
*known* boot. Unreadable or unavailable `/proc` data, an unparsable lock file,
or unknown boot ids all count as "alive", and the caller gets an error with
instructions instead of becoming a second controller.

Taking over a provably dead lock is race-free: the contender first creates
an exclusive "reaper" hard link to the lock's inode and checks it is the very
inode it judged dead. While the reaper exists nobody else can replace the
lock, so the stale lock can be removed without ever removing a live one. A
reaper abandoned by a crash in that window is reported, never removed
automatically.

- A second daemon (boot hook and on-demand start racing, or a manual start)
  exits cleanly without touching the socket.
- `recover`/`uninstall` ask systemd to stop the unit, but treat its result as
  advisory. They proceed only after independently establishing that no
  controller is running: the lock must be free (a lock-holding daemon outside
  systemd is asked to stop and waited for), **and** nothing may answer on the
  control socket (which also covers controllers without lock support, such as
  0.1.0). Otherwise nothing is changed and the reason is printed.
- The CLI only changes configuration directly when the daemon is **provably
  absent** (no socket, or connection refused) **and** the lock is free. A
  timeout or any other error is reported and never followed by a direct
  change, because a slow controller may still be working.

## Upgrade and uninstall

- **IPK upgrade:** the app directory briefly disappears. The controller waits
  90 seconds before treating that as an uninstall, keeping protection in place
  meanwhile.
- **setup.sh** (install, re-run and upgrade) first releases through the
  *installed* controller (falling back to the new one, which understands
  every earlier state format, if the old one cannot run). The new controller
  then installs itself atomically:

  ```
  $ROOT/releases/<version>-<id>/   complete copy, self-tested against the existing config
  $ROOT/current -> releases/...     switched with one rename(2)
  $ROOT/controller.js               stable shim: require('./current/controller.js')
  $ROOT/boot.sh, node-path          each replaced with one rename(2)
  ```

  Interrupted at any point, the installation still has a runnable controller
  (old or new), and re-running setup completes it. A self-test failure (for
  example a configuration written by a newer version) aborts before the
  switch. The previous release is kept for manual rollback.
- **Config migration:** 0.1.0 `{bootPrivacy, hosts}` → v2 with `lan`
  settings. Valid overrides are kept; invalid ones are listed under `dropped`
  and shown as warnings instead of being lost silently. If no config file
  exists, `# localmode-managed` lines already in `/etc/hosts` are adopted
  (validated). A configuration or state written by a **newer** version is
  refused rather than downgraded.
- **State migration:** the `/run` state formats of 0.1.0 and the first 0.2.0
  build are read once and moved to the current location, but only if `/run`
  is RAM-backed (otherwise they cannot be tied to the current boot and are
  ignored).
- **Uninstall:** release, remove startup hook, remove managed hosts lines.
  When the app has been removed, the controller does this by itself after the
  grace period.

## Security model

**Trust boundary.** The privileged pieces are the elevated LS2 service and the
root controller. Neither listens on the network.

- *Caller authorization:* the service accepts calls only when the LS2 sender
  is **exactly** `org.localmode.tv`, and only when it actually runs as root.
  Suffixed forms such as `org.localmode.tv-1` are rejected: app IDs may
  contain `-`, so such a sender could be another app, and the absence of a
  directory is not proof of identity. If webOS on a given TV reports a
  suffixed sender for the genuine app, the app shows the exact sender it was
  refused with (see [B6-TESTING.md](B6-TESTING.md)); support for it would only
  be added with an authenticated way to verify it. If LS2 also reports an
  application ID, it must be ours (optionally followed by a numeric display
  id after a space, which cannot be part of an app ID).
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
