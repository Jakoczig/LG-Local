# Compatibility

Local Mode decides at runtime whether a TV is supported (see
[capability detection](DESIGN.md#policy-routing)) and refuses to activate
otherwise. This table records what has actually been tested on hardware.

## Tested devices

| Model | webOS | Firmware | Local Mode | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| OLED55B62LA | 11.2.0 | 43.22.31 | 0.1.0 prototype | Partial | Temporary policy rules, Wi-Fi IPv6 disable and local HTTPS playback verified by hand. No working iptables; no IPv6 policy routing. Packaged daemon, boot hook and full IPv6 handling not yet verified. |
| OLED55B62LA.CEUQLJP | 11.2.0 | 43.22.31 | 0.2.0 (pre-release, before the `/run` ownership change) | Partial | Kernel 6.12.44, Node 20.12.2. Verified: IPv4, IPv6 and DNS blocking, LAN access, LS2 authorization (exact app ID), Jellyfin HTTPS. Found: the kernel `boot_id` stays identical across real reboots while `/run` is genuinely volatile (Local Mode now relies on `/run` only); `/etc/hosts` may be read-only (see INSTALL.md). Earlier-build observations; see the revised-build results below. |
| OLED55B62LA.CEUQLJP | 11.2.0 | 43.22.31 | 0.2.0 (`d6fd6b0`, 2026-12-22) | Partial | Upgrade, IPv4 internet blocking, local HTTPS/Jellyfin playback, SSH, both startup-protection reboot scenarios and volatile ownership verified on hardware. See notes below. |

"Partial" means some functions were verified and others not. Please do not
read the table as a guarantee for other models or firmware.

## B6 hardware validation (22 December 2026)

- TV: LG OLED55B62LA.CEUQLJP (55-inch B6 OLED)
- webOS: 11.2.0; firmware: 43.22.31
- Kernel: `6.12.44-67.18.qilian.5` (aarch64); Node.js: 20.12.2
- Rooted with Homebrew Channel; tested over Wi-Fi
- Local Mode: 0.2.0, commit [`d6fd6b0`](https://github.com/Jakoczig/LG-Local/commit/d6fd6b0d9b556bc7774bcbb483cf25f9e0bd4d1848561ba8641bd47da2042728)
- Tested IPK SHA-256: `c58847edc63c458fc41fd4848f93a4b549f1a6c4287b0c47c8aca43b611464db`

Observed on the revised build:

| Check | Result |
| --- | --- |
| Upgrade from earlier 0.2.0 | Passed; configuration and local hostname override retained |
| Privacy mode | IPv4 external route lookup denied; local HTTPS returned HTTP 200; Native Jelly playback worked |
| SSH during protection and after restart | Passed |
| Startup protection enabled | Privacy restored after restart; six rules owned by the new runtime record, with the old persistent record unchanged and inactive |
| Startup protection disabled | After restart, only default IPv4 rules remained; runtime ownership file absent |

These are the confirmed hardware observations, not a completed run of every
step in the [B6 test plan](B6-TESTING.md). Earlier build results for IPv6 and
DNS blocking are recorded in the table above.

### Startup privacy gap

On this particular firmware, monotonic systemd timestamps from a boot with
startup protection enabled showed:

| Event | Seconds after boot |
| --- | ---: |
| ConnMan network service active | 13.21 |
| Developer mode service active | 23.61 |
| Local Mode controller started | 46.70 |

The difference between ConnMan and controller start is approximately 33.49
seconds. That is **not** a measurement of how long internet access was
available; neither Wi-Fi connection time nor the exact moment protection
became effective was captured, and no telemetry transmission was verified.

On this webOS build, `/etc` is read-only and `/run` is volatile. The writable
persistent `/var` directory is not among the configured systemd unit search
paths. No supported persistent early-boot service mechanism was established.
Local Mode intentionally uses the Homebrew startup hook rather than modifying
firmware or LG system services.

Even with **Privacy at startup** enabled, traffic before the rules are
applied is not covered; queued data may be transmitted during that interval.
Local Mode neither prevents local telemetry collection nor clears existing
telemetry stores. For protection from power-on, enforce isolation outside the
TV, such as with a router/firewall that permits LAN access but denies WAN
access (including IPv6 and external DNS). Timing may differ on other models,
firmware versions and boots.

## Requirements checked at runtime

| Capability | Needed | How it is checked |
| --- | --- | --- |
| Root controller | yes | process uid |
| iproute2 `ip` with IPv4 policy routing | yes | `ip -4 rule show` parses |
| Default rule set (0 / 32766 / 32767) only | yes | exact match; foreign rules cause a refusal |
| `ipproto` / `dport` rule selectors | yes | `ip rule help`, then the rule insertion itself |
| IPv6 disable via sysctl | yes, if the kernel has IPv6 | `/proc/sys/net/ipv6/conf/default/disable_ipv6` |
| RFC 1918 LAN, /16–/30 | yes (or explicit exceptions) | active subnet detection |
| iptables | no (not used) | reported only (`/proc/net/ip_tables_names`) |
| IPv6 policy routing | no (not used) | reported only (`ip -6 rule show`) |
| `/run` on tmpfs/ramfs (provable ownership; `boot_id` is not relied on) | yes | `/proc/mounts` |
| Exact LS2 sender `org.localmode.tv` for the app | yes | rejected callers see the sender that was refused |
| `systemd-run`, Homebrew Channel | yes | `setup.sh` |

## Reporting compatibility

Please report every model you try, whether it works or not, using the
**Compatibility report** issue template. Generate the machine-readable part
on the TV:

```sh
ROOT=/var/lib/webosbrew/localmode
"$(cat $ROOT/node-path)" $ROOT/controller.js report
```

The report is read-only and contains the model name, firmware/webOS
versions, kernel, Node and iproute2 versions, capability flags, and the
**prefix length and interface name** of detected networks. It deliberately
contains no IP or MAC addresses, serial numbers, hostnames or your hostname
overrides. Review it before posting anyway.

Please also tell us which steps of the
[hardware checklist](TESTING.md#hardware-checklist) you completed.
