# Installing and using Local Mode

This guide takes you from a rooted TV to verified privacy, then covers
upgrades, maintenance, recovery and removal. Read
[Boot-time privacy limitation](#boot-time-privacy-limitation) before you rely
on Local Mode.

Contents:

1. [Prerequisites](#1-prerequisites)
2. [Download and verify the package](#2-download-and-verify-the-package)
3. [Install the package](#3-install-the-package)
4. [Run setup over SSH (required)](#4-run-setup-over-ssh-required)
5. [First activation and verification](#5-first-activation-and-verification)
6. [Hostname overrides](#6-hostname-overrides)
7. [Maintenance mode](#7-maintenance-mode)
8. [Privacy at startup](#8-privacy-at-startup)
9. [Upgrade](#9-upgrade)
10. [Recovery](#10-recovery)
11. [Uninstall](#11-uninstall)

Throughout this guide, replace `<tv-ip>` with your TV's LAN IP address. You
can find it in the TV's network settings.

## 1. Prerequisites

- **A rooted LG webOS TV** with the **Homebrew Channel** installed and
  showing root status. Whether and how a TV can be rooted depends on its model
  and firmware; follow the current guidance of the
  [webOS Homebrew Project](https://www.webosbrew.org/). Local Mode does not
  root TVs.
- **SSH access as root**, enabled in the Homebrew Channel's settings. Set it up
  as the Homebrew Channel documentation describes, preferably with SSH key
  authentication. Keep a second way in if you can (for example the Homebrew
  Channel's Telnet option) while you test. Disable Telnet again after testing.
- **A computer on the same LAN** with `ssh` and `scp` (built into Linux, macOS
  and current Windows).
- **A home network on a private (RFC 1918) subnet** such as `192.168.x.x`,
  `10.x.x.x` or `172.16–31.x.x`, `/16` or narrower. Local Mode detects it
  automatically.

Local Mode checks everything else itself (root, policy routing, rule
selectors, IPv6 control, a RAM-backed `/run`) and refuses to activate on a TV
that does not support it. Tested hardware is listed in
[COMPATIBILITY.md](COMPATIBILITY.md).

## 2. Download and verify the package

From the project's
[GitHub Releases](https://github.com/Jakoczig/LG-Local/releases) page, download
both files for the version you want:

- `org.localmode.tv_<version>_all.ipk`
- `org.localmode.tv_<version>_all.ipk.sha256`

Verify the checksum in the download folder before installing:

```sh
# Linux
sha256sum -c org.localmode.tv_0.2.0_all.ipk.sha256
# macOS
shasum -a 256 -c org.localmode.tv_0.2.0_all.ipk.sha256
```

```powershell
# Windows (PowerShell): compare the output with the .sha256 file
(Get-FileHash -Algorithm SHA256 .\org.localmode.tv_0.2.0_all.ipk).Hash.ToLower()
Get-Content .\org.localmode.tv_0.2.0_all.ipk.sha256
```

Linux and macOS must print `org.localmode.tv_0.2.0_all.ipk: OK`. On Windows the
two hex strings must be identical. **Do not install a file that fails this
check.** The release notes list the same checksum, and the package can be
rebuilt byte-for-byte from the tagged source (see
[TESTING.md](TESTING.md#reproducible-builds)).

## 3. Install the package

Use **one** of these methods. Do **not** open the app yet.

### Option A: Homebrew Channel

Once Local Mode is listed in the Homebrew Channel catalogue, install it from
there. Until then, use option B or C.

### Option B: webOS Dev Manager

In [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop),
connect to your TV, open the app list, choose to install a package and select
the downloaded `.ipk`. LG's `ares-install` command-line tool works as well if
you already use it.

### Option C: Manual installation with SCP and luna-send

On your computer, in the download folder, replace the example IP with your TV's LAN address.

Linux/macOS (shell):

```sh
TV_IP=192.168.0.20
scp -O org.localmode.tv_0.2.0_all.ipk root@"$TV_IP":/tmp/
ssh root@"$TV_IP"
```

Windows (PowerShell):

```powershell
$TV_IP = '192.168.0.20'
scp -O .\org.localmode.tv_0.2.0_all.ipk "root@${TV_IP}:/tmp/"
ssh "root@$TV_IP"
```

`-O` selects the classic SCP protocol, which the TV's SSH server needs with
recent OpenSSH clients. If your `scp` does not know `-O`, leave it out. On Linux/macOS, if
`scp` fails entirely, this does the same (before logging in):

```sh
ssh root@"$TV_IP" 'cat > /tmp/org.localmode.tv_0.2.0_all.ipk' < org.localmode.tv_0.2.0_all.ipk
```

Once logged in over SSH, verify and install:

```sh
sha256sum /tmp/org.localmode.tv_0.2.0_all.ipk     # must match the .sha256 file
luna-send -i -f 'luna://com.webos.appInstallService/dev/install' \
  '{"id":"com.ares.defaultName","ipkUrl":"/tmp/org.localmode.tv_0.2.0_all.ipk","subscribe":true}'
```

Wait for a reply containing `"state": "installed"`, then press **Ctrl+C**
to end `luna-send`. If installation reports an error, stop and investigate before running setup. Finally,
remove the copy:

```sh
rm /tmp/org.localmode.tv_0.2.0_all.ipk
```

## 4. Run setup over SSH (required)

Every installation **and every upgrade** needs this one command, run as root
on the TV:

```sh
/bin/sh /media/developer/apps/usr/palm/services/org.localmode.tv.service/setup.sh
```

Expected last lines:

```
Setup complete. Privacy and startup protection are OFF.
Open Local Mode from Home and select Enable privacy when ready.
```

What setup does:

1. Checks that it runs as root and that the Homebrew Channel, `systemd-run`,
   `ip` and the firmware's `node` are present.
2. Installs the controller into a root-only directory,
   `/var/lib/webosbrew/localmode`.
3. Asks the Homebrew Channel to elevate **only** Local Mode's own service.
4. Starts the controller.

It does **not** change routing or enable anything at startup. If the app was
open during setup, close it fully. If the app then says the service is not
elevated, restart the TV once.

For the commands later in this guide, define this shortcut in your SSH
session:

```sh
CTL="$(cat /var/lib/webosbrew/localmode/node-path) /var/lib/webosbrew/localmode/controller.js"
```

## 5. First activation and verification

1. Open **Local Mode** from Home. It should show *Internet access available*
   and a line such as `Local network: 192.168.x.0/24 (wlan0)`.
   - *No supported local network detected* gives the reason, for example a
     public, carrier-grade NAT or wider-than-/16 subnet. See
     [LAN exceptions](#lan-exceptions).
   - *Unsupported on this TV* means a required capability is missing. Please
     [report it](COMPATIBILITY.md#reporting-compatibility).
   - *Caller is not the Local Mode application (sender ...)* means webOS
     identified the app differently than expected. Report the exact text.
2. Select **Enable privacy**. Local Mode checks the TV, installs its rules,
   disables IPv6 and verifies the result. If anything fails, it undoes the
   changes and shows the error.
3. Check that **IPv4 internet**, **IPv6 internet** and **External DNS** show
   *Blocked* and **Local LAN route** shows *Available*.
4. Test what matters to you: local media playback (including Native Jelly if
   you use it), SSH, casting, home automation. An app that needs the internet
   should now fail.

Optional check from SSH:

```sh
$CTL status | grep -E '"verified"|"mode"'      # "verified": true, "mode": "privacy"
ip -4 route get 1.1.1.1                        # RTNETLINK answers: Permission denied
```

## 6. Hostname overrides

You only need these if you reach a local service by **name**, for example a
local Jellyfin or reverse proxy at `https://media.example.org` with a real
certificate. While privacy is on, the TV cannot ask any DNS server (port 53
is blocked), so such names stop resolving. An override maps the name to the
service's LAN address on the TV itself. Services you reach by IP address need
no override.

Add overrides in the app: hostname, then LAN IPv4 address. Requirements:

- a lowercase, fully qualified name (`media.example.org`, not `media`);
- a private IPv4 address (`10.x`, `172.16–31.x` or `192.168.x`, not ending in
  `.0` or `.255`), normally inside your local network;
- at most 32 overrides;
- LG and Homebrew domains (for example `lge.com`, `webosbrew.org`) cannot be
  overridden; they belong to Homebrew's update protection.

Local Mode writes overrides to the TV's hosts file and to the Native Jelly app
sandbox, marked `# localmode-managed`, and leaves every other line alone. If
an existing entry already maps the same name to a different address, the
override is refused rather than overwriting it.

### Read-only hosts file and "Block system updates"

On some firmware (including the tested LG B6), `/etc/hosts` is read-only by
default. The app then says **the system hosts file is read-only** and
overrides cannot be applied. Privacy protection itself is unaffected.

The Homebrew Channel's **Block system updates** option works by replacing
the hosts file with its own copy at each start, and on many firmware versions
that copy is writable, so enabling it may allow overrides. That option exists
to keep LG firmware updates from installing (which could remove root), so
decide on it for that reason, not only for Local Mode. Local Mode never
changes Homebrew settings itself.

Because such a copy is recreated at every restart, Local Mode re-adds your
overrides whenever its controller runs: at boot with
[Privacy at startup](#8-privacy-at-startup) on, otherwise as soon as you open
the app.

## 7. Maintenance mode

While privacy is on, choose **15**, **30** or **60 minutes** to allow internet
access temporarily, for example to update apps. The controller keeps the
time, so privacy resumes at the deadline **even if the app is closed**.
Select **End maintenance** to resume early.

A restart ends the window. The TV comes back online if startup protection is
off, or protected if it is on (see the next section for what "protected at
boot" means).

## 8. Privacy at startup

**Off by default.** It can only be turned on after privacy has been verified
on the current network. It adds one Homebrew startup hook
(`/var/lib/webosbrew/init.d/55-localmode`) so that the controller re-applies
privacy after every restart. **Turn privacy off** also turns this off and
removes the hook.

Without it, nothing runs at boot; the app starts the controller (online, no
changes) when you next open it.

### Boot-time privacy limitation

Privacy at startup is applied by the Homebrew startup hook, which runs
**after** the TV's network is already up. On the tested LG B6 (webOS 11.2.0)
the network service started about 13 s after boot and the Local Mode
controller about 47 s after boot. Traffic in that interval is **not**
blocked, and data the TV queued earlier may be sent then. This is the
difference between service start times, not a measured period of internet
access; details are in
[COMPATIBILITY.md](COMPATIBILITY.md#startup-privacy-gap). Local Mode does not
stop telemetry from being collected on the TV and does not delete stored data.

If you need isolation from the moment the TV powers on, block the TV's
internet access on your router or firewall: allow LAN traffic and deny WAN,
including IPv6 and external DNS. Local Mode is then a second layer, not the
only one.

## LAN exceptions

The local network is detected automatically: it is the directly connected
subnet of the Wi-Fi or Ethernet connection that has the default route. To
reach other private ranges (another VLAN, a NAS on a different subnet), add
exceptions over SSH:

```sh
$CTL lan list
$CTL lan add 192.168.20.0/24     # a whole subnet
$CTL lan add 10.0.5.10           # a single host
$CTL lan remove 192.168.20.0/24
```

Exceptions must be private ranges no wider than `/16`, at most 16 of them.
They apply immediately. Only root over SSH can change them, not the app.

Switching between Wi-Fi and Ethernet, or getting a new DHCP address, is
handled automatically within a few seconds. While no supported network is
connected, privacy stays on (nothing is allowed out).

## 9. Upgrade

1. Download and verify the new package ([step 2](#2-download-and-verify-the-package)).
2. Install it over the old one ([step 3](#3-install-the-package)). If privacy
   is on, it stays on while the app is briefly missing during the upgrade.
3. Run setup again ([step 4](#4-run-setup-over-ssh-required)). It restores
   normal networking with the previous controller, keeps your hostname
   overrides and LAN exceptions, and switches to the new controller only
   after it has passed a self-test. If setup is interrupted (power loss,
   closed SSH session), simply run it again.
4. Setup leaves privacy and startup protection **off**. Open the app and
   enable them again.

If the app says *Controller x differs from app y*, step 3 has not been run.

After an upgrade from an earlier 0.2.0 build, an old file
`/var/lib/webosbrew/localmode/state.json` may remain. Local Mode ignores it
and never uses it to decide what it owns; you can leave it in place.

## 10. Recovery

If something looks wrong, try these in order:

1. In the app: **Turn privacy off**. This works without any network.
2. Over SSH:

   ```sh
   $CTL recover
   ```

   This stops the controller, removes exactly the rules Local Mode can prove
   it added during the current boot, restores the saved IPv6 settings, and
   turns startup protection off. Hostname overrides are kept. If ownership
   cannot be proven (for example after `/run` was cleared), matching rules
   are listed but **not** removed, because another tool might own them.
3. **Restart the TV.** With startup protection off, a restart always returns
   normal networking.

If recovery cannot finish, it says so and exits with status 2, and the app
shows exactly what is still in place (for example *Rollback incomplete*). The
controller keeps retrying.

### SSH unavailable after a restart

During B6 testing, the Homebrew Channel's own `startup.sh` was once found
truncated to zero bytes, which stopped SSH from starting. The cause is
unknown. Local Mode never reads, writes or references that script (an
automated test enforces this); it only adds `init.d/55-localmode` while
startup protection is on. If it happens, connect with Telnet if you enabled
it, or reinstall the Homebrew Channel package to restore the script.

### Diagnostics (read-only)

```sh
$CTL status
systemctl status localmode-controller.service --no-pager
ip -4 rule show                       # Local Mode uses priorities 11100-11199
cat /proc/sys/net/ipv6/conf/*/disable_ipv6
ls -l /var/lib/webosbrew/init.d/55-localmode
$CTL report                           # compatibility report, no addresses
```

## 11. Uninstall

1. In the app, select **Remove Local Mode changes** and press it again to
   confirm. Alternatively run `$CTL uninstall` over SSH. Either way all rules
   and IPv6 changes are undone, the startup hook is removed, and managed
   hostname lines are deleted.
2. Uninstall the app as usual (Dev Manager, or the TV's app list).
3. Optional: `$CTL uninstall --purge` (run before step 2) also deletes the
   controller and its configuration in `/var/lib/webosbrew/localmode`.

If you uninstall the app first, the controller notices after 90 seconds and
undoes its changes by itself, keeping its configuration in case you
reinstall.
