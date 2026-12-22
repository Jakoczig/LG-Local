# LG Local

Your TV. Your network. Your choice.

LG Local is an open-source app for **rooted** LG webOS TVs. Its on-TV app is
called **Local Mode**. It keeps the TV's ordinary routed traffic on your local
network: while privacy is on, the kernel refuses to route IPv4 traffic to the
internet, IPv6 is switched off, and outbound DNS (port 53) is blocked. Your
local media servers, SSH and other LAN services keep working, and you can map
your own HTTPS hostnames to LAN addresses so they resolve without external DNS.

> **Status: v0.2.0 public beta.** Hardware testing so far covers the LG B6
> OLED55B62LA.CEUQLJP running webOS 11.2.0, firmware 43.22.31.
> Testing is partial (see [Compatibility](docs/COMPATIBILITY.md)). Read
> [Limitations](#limitations) before relying on it.

## What it does

| Feature | Summary |
| --- | --- |
| Privacy mode | IPv4 policy-routing rules: DNS denies, LAN and local-multicast exceptions, then a final `prohibit`. No iptables required. |
| Automatic LAN detection | Allows only the directly connected subnet of the active Wi-Fi or Ethernet interface. It is not "all private ranges". It follows network changes within seconds. |
| LAN exceptions | Extra private ranges (for example a NAS VLAN), configured over SSH. |
| IPv6 | Disabled per interface while active; the exact previous values are restored afterwards. |
| Hostname overrides | `name → LAN IP` entries in the system hosts file and the Native Jelly app sandbox. Conflicting entries are refused, never overwritten. |
| Maintenance mode | Opens the internet for 15, 30 or 60 minutes for app updates. Privacy resumes automatically, even if the app is closed. |
| Privacy at startup | Off by default. You can turn it on only after protection has been verified on your network. |
| Verification | Checks itself through kernel route lookups (no packets sent) and shows the result on screen. |
| Safety | Capability checks before any change, rollback when activation fails, recovery and uninstall commands, and handling for upgrades. |

## Limitations

This is **routed traffic isolation**, not a guarantee of privacy. In
particular:

- It applies to traffic the kernel routes. Raw/packet sockets, other network
  namespaces, connections that were already open before activation, and
  anything that happens before the controller starts at boot are not covered.
- **Startup privacy gap (observed on webOS 11.2.0, LG B6):** ConnMan started
  about 13 seconds after boot and the Local Mode controller about 47 seconds
  after boot. This is a roughly 33.5-second difference between service start
  times, not a measured duration of internet connectivity. Traffic before
  protection is applied may escape, even with Privacy at startup enabled.
  Local Mode does not stop local telemetry collection or erase queued data.
  For continuous isolation, including during boot, enforce access restrictions
  outside the TV (for example, on your router or firewall). See
  [hardware observations](docs/COMPATIBILITY.md#startup-privacy-gap).
- Devices on your LAN can still relay traffic to the internet (proxies,
  DNS forwarders reached via non-standard ports, a compromised LAN host).
- While privacy is on, the TV re-checks the network every 5 seconds and when
  the kernel reports a change. Until a re-check runs, stale rules only ever
  *restrict* access; the final `prohibit` rule is never removed while
  protection is active.
- Maintenance mode really does open the internet for the time you choose.
- It is not a replacement for a firewall on your router.

## Requirements

- A **rooted** LG webOS TV with the [Homebrew Channel](https://www.webosbrew.org/)
  (root), SSH access, `systemd-run`, iproute2 with policy-routing and
  `ipproto`/`dport` rule selectors, and IPv6 controllable through sysctl (or no
  IPv6 at all). Local Mode checks all of this itself and refuses to activate
  on a TV that does not support it.
- A home network on an RFC 1918 subnet (`10.x`, `172.16–31.x`, `192.168.x`),
  `/16` or narrower.

## Quick start

1. Download `org.localmode.tv_0.2.0_all.ipk` and its `.sha256` file from
   [Releases](https://github.com/Jakoczig/LG-Local/releases) and verify the
   checksum (`sha256sum -c org.localmode.tv_0.2.0_all.ipk.sha256`).
2. Install the IPK with webOS Dev Manager, or copy it with `scp` and install it
   with `luna-send` ([commands](docs/INSTALL.md#option-c-manual-installation-with-scp-and-luna-send)).
   Do not open the app yet.
3. Over SSH as root, run the setup script (required after every install and
   upgrade):
   `/bin/sh /media/developer/apps/usr/palm/services/org.localmode.tv.service/setup.sh`
4. Open **Local Mode**, check the detected local network, select **Enable
   privacy**, and test your local apps.
5. Only after testing, consider turning **Privacy at startup** on, and read
   the [boot-time limitation](docs/INSTALL.md#boot-time-privacy-limitation).

Full instructions, hostname overrides, upgrade, recovery and uninstall:
**[docs/INSTALL.md](docs/INSTALL.md)**.

## Documentation

- [Installation, upgrade, recovery and uninstall](docs/INSTALL.md)
- [Design and security model](docs/DESIGN.md)
- [Compatibility and reporting](docs/COMPATIBILITY.md)
- [Testing](docs/TESTING.md)
- [Security policy](SECURITY.md) · [Changelog](CHANGELOG.md) · [Release notes 0.2.0](docs/release-notes/v0.2.0.md)
- [Releasing (maintainers)](docs/RELEASING.md)

## Building

```sh
python3 build.py              # dist/org.localmode.tv_<version>_all.ipk + .sha256
node --test tests/*.test.js   # full test suite (Node 18+)
```

The build is reproducible: the same sources produce a byte-identical IPK
(see [docs/TESTING.md](docs/TESTING.md#reproducible-builds)).

## What it never touches

LG firmware, DTS or panel-maintenance settings, LG system services, your
router, and the Homebrew Channel's own update protection (its hosts entries are
preserved and LG/Homebrew domains cannot be overridden). Local Mode itself
makes no internet connections and contains no telemetry.

## License

LG Local is released under the [MIT License](LICENSE). The license notice is
included in the installable IPK.

LG and webOS are trademarks of LG Electronics. This project is not affiliated
with or endorsed by LG Electronics.
