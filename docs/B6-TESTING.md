# LG B6 hardware test plan (v0.2.0)

Exact steps for the reference TV: **LG OLED55B62LA, webOS 11.2.0, firmware
43.22.31**, rooted with the Homebrew Channel. The automated tests use a
simulated kernel; this plan verifies the behaviour that only real firmware
can confirm. Run every step in order and record the result of each **Expect**
line. Stop at the first unexpected result and report it (see the end).

Safety:

- Keep **two** SSH sessions open from a computer on the same LAN. SSH keeps
  working while privacy is on.
- Leave *Privacy at startup* **off** until step 13. With it off, restarting
  the TV always returns normal networking.
- Emergency exits, in order: the app's **Turn privacy off** (works without any
  network), `"$NODE" "$ROOT/controller.js" recover`, or restart the TV.

Define these in **each** SSH session after setup (step 2):

```sh
ROOT=/var/lib/webosbrew/localmode
NODE="$(cat $ROOT/node-path)"
CTL="$NODE $ROOT/controller.js"
```

## 0. Baseline (before installing; read-only)

```sh
mkdir -p /tmp/lm && cd /tmp/lm
cat /proc/sys/kernel/random/boot_id        > boot_id.txt
awk '$2=="/" || $2=="/run"' /proc/mounts    > mounts.txt
ip -4 rule show                             > rules-before.txt
ip -4 route show table local                > local-before.txt
for f in /proc/sys/net/ipv6/conf/*/disable_ipv6; do echo "$f $(cat $f)"; done > ipv6-before.txt
ip rule help 2>&1 | grep -c -E 'ipproto|dport'  > selectors.txt
node --version > node.txt; systemctl --version | head -1 > systemd.txt
head -c 300 /proc/self/stat > stat-sample.txt
cat boot_id.txt mounts.txt rules-before.txt selectors.txt node.txt
```

**Expect:** `mounts.txt` shows `/run` as `tmpfs`. `rules-before.txt` holds
exactly `0: from all lookup local`, `32766: from all lookup main` and
`32767: from all lookup default`. `selectors.txt` is at least `1`. If `/run`
is not `tmpfs`/`ramfs`, Local Mode will refuse to activate (by design); report
that. (`boot_id.txt` is recorded for diagnosis only: on this model it does not
change across reboots.)

## 1. Build and verify the package

On a computer:

```sh
git clone https://github.com/Jakoczig/LG-Local.git && cd LG-Local
git checkout <commit under test>
python3 build.py
cat dist/org.localmode.tv_0.2.0_all.ipk.sha256
```

**Expect:** the SHA-256 equals the checksum reported for that commit (and
the CI `build` job's artifact).

## 2. Install and set up

Install the IPK with the Homebrew Channel or `ares-install`, **without
opening the app**. Then, as root over SSH:

```sh
/bin/sh /media/developer/apps/usr/palm/services/org.localmode.tv.service/setup.sh
ls -l /var/lib/webosbrew/localmode /var/lib/webosbrew/localmode/current
```

**Expect:** `Setup complete. Privacy and startup protection are OFF.`;
`current -> releases/0.2.0-...`; the directory is `drwx------ root`.

```sh
$CTL report > /tmp/lm/report.json; cat /tmp/lm/report.json
```

**Expect:** `"problems": []`, `ruleSelectors: "yes"`, `ipv6: "sysctl"`.

## 3. Caller identity (LS2 sender) - review item R1

Open **Local Mode** from Home.

**Expect:** *Internet access available* and a line
`Local network: <subnet> (wlan0)`.

If instead the bottom line reads
`Caller is not the Local Mode application (sender "...", applicationID "...")`,
**stop**. Record both quoted values exactly and report them. They show how
the B6 identifies the genuine app. Do not work around it; suffixed senders are
rejected on purpose until their identity can be verified.

## 4. Ownership tracking - review item R3

```sh
$CTL status | grep -E '"supported"|unsupportedReasons' -A1
```

**Expect:** `"supported": true` and an empty `unsupportedReasons`.

## 5. Enable privacy

First record any obsolete ownership file an earlier 0.2.0 build may have
left (it is expected after such an upgrade, and must never be used):

```sh
sha256sum $ROOT/state.json > /tmp/lm/old-record.txt 2>&1; cat /tmp/lm/old-record.txt
```

Select **Enable privacy** in the app.

**Expect:** *Privacy active*; IPv4, IPv6 and DNS *Blocked*; LAN *Available*.

```sh
ip -4 rule show
ip -4 route get 1.1.1.1; ip -4 route get 8.8.8.8 ipproto tcp dport 443
for f in /proc/sys/net/ipv6/conf/*/disable_ipv6; do echo "$f $(cat $f)"; done
"$NODE" -e "s=require('/run/localmode/state.volatile.json');console.log(s.owned, s.rules.length)"
sha256sum $ROOT/state.json 2>&1 | diff - /tmp/lm/old-record.txt && echo OLD-RECORD-UNCHANGED
```

**Expect:**
- rules 0, 11100, 11101, 11102, 11103, 11110 (your subnet), 11199, 32766 and
  32767, and nothing else;
- both route lookups print `RTNETLINK answers: Permission denied`;
- every `disable_ipv6` is `1` except `all` and `lo`;
- the runtime record in `/run` shows `true 6`;
- `OLD-RECORD-UNCHANGED`: either there is no `$ROOT/state.json` (both runs
  report `No such file or directory`), or an old one left by an earlier
  0.2.0 build is byte-for-byte unchanged. Local Mode never reads, trusts or
  rewrites it, even if it is damaged.

Test local playback (and Native Jelly with a hostname override if you use
it), SSH, and casting. An app that needs the internet should fail.

## 6. Foreign routing rule is never "verified" - earlier finding F1

```sh
ip rule add pref 500 from all fwmark 0x1 lookup main
```

**Expect (within ~5 s):** *Protection not verified*, and the notice says
`Other routing rules may bypass protection: rule 500: from all fwmark 0x1 lookup main`.

```sh
ip rule del pref 500 from all fwmark 0x1 lookup main
```

**Expect:** back to *Privacy active* within ~5 s.

## 7. Single controller - review item R2

```sh
$CTL daemon; echo "exit=$?"
ps | grep '[c]ontroller.js daemon'
ls -l /run/localmode/
```

**Expect:** `Another Local Mode controller is running (daemon, pid N). Not
starting a second one.`, `exit=0`, exactly **one** daemon process, and no
`controller.lock.reaper` file. (If the command does *not* return, a second
controller started: press Ctrl+C, then report it as a failure.)

## 8. Wi-Fi and Ethernet

Connect Ethernet, then disable Wi-Fi in the TV settings (or the reverse).

**Expect:** within ~5 s the LAN line shows the new interface/subnet and the
status returns to *Privacy active*. `ip -4 rule show` contains only the new
subnet at 11110. Switch back and check again.

## 9. Maintenance expiry with the app closed

Select **15 minutes**. Check from SSH that `ip -4 rule show` shows no
111xx rules and the internet works. Press **Home** to close the app and wait
16 minutes. Then:

```sh
ip -4 rule show | grep -c '^111'
$CTL status | grep -E '"mode"|"verified"|"degraded"'
```

**Expect:** `6`, `"mode": "privacy"`, `"verified": true`, `"degraded": null`.

## 10. IPv6 on a new interface at release - review item R4

```sh
ip link add lmtest0 type dummy || ip link add lmtest0 type bridge
cat /proc/sys/net/ipv6/conf/lmtest0/disable_ipv6       # expect 1 (inherited)
$CTL recover                                          # releases without a tick
cat /proc/sys/net/ipv6/conf/lmtest0/disable_ipv6       # expect the baseline "default" value
for f in /proc/sys/net/ipv6/conf/*/disable_ipv6; do echo "$f $(cat $f)"; done | grep -v lmtest0 | diff - /tmp/lm/ipv6-before.txt && echo IPV6-RESTORED
ip link del lmtest0
```

**Expect:** `1` before, then the value of `default` from `ipv6-before.txt`
(normally `0`) after, and `IPV6-RESTORED`. If neither `dummy` nor `bridge`
interfaces can be created, note it and continue.

## 11. Recovery verifies the daemon is really gone - review item R2

Open the app and enable privacy again. Then:

```sh
$CTL recover; echo "exit=$?"
ip -4 rule show | diff - /tmp/lm/rules-before.txt && echo RULES-RESTORED
systemctl is-active localmode-controller.service
```

**Expect:** `Local Mode released; ...`, `exit=0`, `RULES-RESTORED`, and
`inactive`. (If a line starting `A Local Mode controller may still be
running` appears, nothing was changed; record the full message.)

## 12. Ownership does not survive a restart - review item R3

Open the app (it restarts the controller), enable privacy, then restart the
TV from its menu (startup protection is still off). After boot:

```sh
ip -4 rule show | diff - /tmp/lm/rules-before.txt && echo CLEAN-AFTER-BOOT
$CTL recover
```

**Expect:** `CLEAN-AFTER-BOOT`, and recovery prints **no** line about rules
that "look like Local Mode's" and nothing about removed rules.

## 13. Startup protection

Enable privacy, then turn **Privacy at startup** On and restart the TV.

**Expect:** after boot the app shows *Privacy active* without any action.
Then select **Turn privacy off**. **Expect:** the startup setting is Off and
`ls /var/lib/webosbrew/init.d/55-localmode` reports no such file.

## 14. Upgrade in place

With privacy enabled, reinstall the same IPK over itself, then within 90 s:

```sh
ip -4 rule show | grep -c '^111'     # expect 6: protection kept during the upgrade
/bin/sh /media/developer/apps/usr/palm/services/org.localmode.tv.service/setup.sh
ls -l $ROOT/current $ROOT/releases
```

**Expect:** `6`, then setup completes, `current` points to a new release,
at most two releases remain, and hostname overrides are still listed in the
app. Privacy is off after setup (by design).

## 15. Uninstall

In the app, press **Remove Local Mode changes** twice, then uninstall the app.

```sh
ip -4 rule show | diff - /tmp/lm/rules-before.txt && echo RULES-CLEAN
grep -c localmode-managed /etc/hosts
```

**Expect:** `RULES-CLEAN` and `0`.

## Reporting

Attach `/tmp/lm/*.txt`, `/tmp/lm/report.json`, the commit and the checksum,
and for each step either **pass** or the exact output. Use the
*Compatibility report* issue template.
