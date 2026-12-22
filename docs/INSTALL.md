# Installation, upgrade, recovery and uninstall

All commands run **as root over SSH** on the TV. Keep an SSH session open
while you test: SSH from your LAN keeps working while privacy is on.

Paths used below:

```sh
SERVICE=/media/developer/apps/usr/palm/services/org.localmode.tv.service
ROOT=/var/lib/webosbrew/localmode          # root-only controller copy and config
CTL="$(cat $ROOT/node-path) $ROOT/controller.js"
```

## 1. Install

1. Install `org.localmode.tv_<version>_all.ipk` with the Homebrew Channel,
   Developer Manager or `ares-install`. Verify the download against the
   published `.sha256` first.
2. Run setup once:

   ```sh
   /bin/sh /media/developer/apps/usr/palm/services/org.localmode.tv.service/setup.sh
   ```

   Setup checks that it is running as root and that the Homebrew Channel,
   `systemd-run`, `ip` and the firmware's `node` are present. It then copies
   the controller into the root-only directory `$ROOT` (mode 700), asks the
   Homebrew Channel to elevate **only** Local Mode's own service, and starts
   the controller as a transient systemd unit. It does **not** change routing
   and does not enable anything at startup.
3. If the app was open during setup, close it fully. If it still says the
   service is not elevated, restart the TV once.

## 2. First activation

1. Open **Local Mode**. It should show *Internet access available* and a line
   such as `Local network: 192.168.0.0/24 (wlan0)`.
   - If it shows *No supported local network detected*, read the reason
     shown (for example a public, carrier-grade NAT or wider-than-/16
     subnet). You can add an explicit [LAN exception](#lan-exceptions).
   - If it shows *Unsupported on this TV*, stop here and please
     [report compatibility](COMPATIBILITY.md).
2. Select **Enable privacy**. Local Mode first runs its capability checks,
   then installs its rules, disables IPv6, and verifies the result. If any step
   fails, it rolls everything back and shows the error.
3. Check that IPv4, IPv6 and DNS show *Blocked* and Local LAN route shows
   *Available*. Then test your own setup: local media playback (including
   Native Jelly if you use it), SSH, home automation, casting, and an app that
   needs the internet (it should fail).

## 3. Hostname overrides

If you reach a local service through an HTTPS hostname (for example a reverse
proxy with a real certificate), add `hostname → LAN IP` in the app. Overrides:

- are written to `/etc/hosts` and to the Native Jelly sandbox, tagged with
  `# localmode-managed`; all other lines are preserved;
- must be lowercase fully qualified names pointing at private IPv4 addresses;
- are refused if an unmanaged entry already maps the same name to a different
  address. Local Mode never overwrites someone else's entry;
- cannot target LG or Homebrew domains, which belong to Homebrew's update
  protection;
- show a warning if the address is outside the currently allowed networks.

If the app reports that **the system hosts file is read-only**, hostname
overrides cannot be applied on this TV as it is configured. Enabling the
Homebrew Channel option **Block system updates** may provide the writable
hosts file they need. Local Mode does not change Homebrew settings itself, and
privacy protection works either way.

## 4. Maintenance mode

While privacy is on, choose 15, 30 or 60 minutes to allow internet access
(for app updates, for example). The controller enforces the countdown, so
privacy resumes at the deadline **whether or not the app is open**. Select
**End maintenance** to resume early. A restart discards the window: the TV
comes back either online (startup protection off) or protected (startup
protection on).

## 5. Privacy at startup (optional)

Off by default. It can only be turned on after privacy has been verified on
the current network. It installs one Homebrew startup hook
(`/var/lib/webosbrew/init.d/55-localmode`) that starts the controller at boot.
Traffic before the hook runs is not covered. **Turn privacy off** clears
startup protection and removes the hook.

Without startup protection the controller is not started at boot. The app
starts it on demand (online, no changes) the next time you open it.

## LAN exceptions

The detected LAN is the directly connected subnet of the interface(s) that
carry the default route. To reach other private ranges (another VLAN, a single
NAS), add explicit exceptions over SSH:

```sh
$CTL lan list
$CTL lan add 192.168.20.0/24     # a whole subnet
$CTL lan add 10.0.5.10           # a single host (/32)
$CTL lan remove 192.168.20.0/24
$CTL lan auto off                # use exceptions only (not recommended)
```

Exceptions must be RFC 1918 ranges no wider than /16 (at most 16). They apply
immediately if privacy is on. These commands are only available to root over
SSH; the app cannot change them.

## Network changes

Switching between Wi-Fi and Ethernet, or receiving a new DHCP subnet, is
handled automatically. The controller reacts to kernel network notifications
and re-checks every 5 seconds. While no supported network is connected,
privacy stays on with no LAN exception (fail closed). The previous subnet's
exception is removed before the new one is added, and the final `prohibit`
rule stays in place throughout.

## Upgrade

1. Install the new IPK over the old one. The running controller keeps
   protection in place while the app is briefly missing during the upgrade
   (90-second grace period).
2. Run `setup.sh` again. It uses the **installed** (previous) controller to
   restore normal networking, keeps your hostname overrides and LAN
   exceptions, then installs the new controller atomically: a complete copy is
   self-tested against your configuration before a single rename switches to
   it. If setup is interrupted (power loss, closed SSH session), the previous
   or the new controller is in place and working; just run setup again. Upgrading from 0.1.0 is supported: its rules (priorities
   11000–11005) and settings are migrated.
3. As with a fresh install, setup leaves privacy and startup protection
   **off**. Enable them again from the app after checking.

If the app shows *Controller x differs from app y*, step 2 has not been run.

## Recovery

If anything looks wrong, run:

```sh
$CTL recover
```

This stops the controller (including one started outside systemd), removes
exactly the rules Local Mode can prove it owns from this boot, restores the
saved IPv6 settings, turns startup protection off and removes the startup
hook. Hostname overrides are kept.

Recovery never guesses: if the runtime state is missing, from a previous
boot or damaged, rules that merely *look* like Local Mode's are listed but not
removed (another tool might own them), and the damaged file is kept with an
`.invalid` suffix. Because startup protection is now off, a restart clears
them and restores firmware IPv6 defaults.

If recovery cannot finish, it says so, exits with status 2 and the app shows
the exact degraded state (for example *Rollback incomplete: IPv4 partly
blocked · IPv6 still off*). The controller keeps retrying.

Because privacy is not applied at boot unless you enabled startup protection,
**restarting the TV is always a safe fallback** when startup protection is
off. If startup protection is on and you cannot reach SSH, open Local Mode on
the TV and select **Turn privacy off**; it works without any network.

### SSH unavailable after a restart

During B6 testing, Homebrew Channel's own `startup.sh` was once found
truncated to zero bytes, which prevented SSH from starting. The cause is
unknown. Local Mode never reads, writes or references that script (an
automated test enforces this); it only adds `init.d/55-localmode` when
startup protection is on. If it happens: use Telnet if it is enabled, or
reinstall the Homebrew Channel package to restore the script. Local Mode
itself stays recoverable through the app (**Turn privacy off**) and restarts
are safe while startup protection is off.

Read-only diagnostics:

```sh
$CTL status
systemctl status localmode-controller.service --no-pager
ip -4 rule show                       # Local Mode uses priorities 11100-11199
cat /proc/sys/net/ipv6/conf/*/disable_ipv6
ls -l /var/lib/webosbrew/init.d/55-localmode
```

## Uninstall

1. In the app, select **Remove Local Mode changes** (press twice), or run
   `$CTL uninstall`. This releases everything, removes the startup hook and
   removes managed hostname lines from the system and Native Jelly hosts files.
2. Uninstall the app normally.
3. Optional: `$CTL uninstall --purge` also deletes the controller copy and
   configuration in `$ROOT`. Do not delete `$ROOT` by hand while privacy is
   on; run `recover` first.

If you uninstall the app first, the controller notices that the app has been
gone for 90 seconds and releases everything by itself (removing the managed
hostname lines, keeping the configuration in case you reinstall).
