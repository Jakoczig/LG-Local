# Compatibility

Local Mode decides at runtime whether a TV is supported (see
[capability detection](DESIGN.md#policy-routing)) and refuses to activate
otherwise. This table records what has actually been tested on hardware.

## Tested devices

| Model | webOS | Firmware | Local Mode | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| OLED55B62LA | 11.2.0 | 43.22.31 | 0.1.0 prototype | Partial | Temporary policy rules, Wi-Fi IPv6 disable and local HTTPS playback verified by hand. No working iptables; no IPv6 policy routing. Packaged daemon, boot hook and full IPv6 handling not yet verified. |
| OLED55B62LA | 11.2.0 | 43.22.31 | 0.2.0 | **Not yet tested** | Required before a release. Follow [B6-TESTING.md](B6-TESTING.md). |

"Partial" means some functions were verified and others not. Please do not
read the table as a guarantee for other models or firmware.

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
| Provable ownership: kernel `boot_id`, or `/run` on tmpfs/ramfs | yes | `/proc/sys/kernel/random/boot_id`, `/proc/mounts` |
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
