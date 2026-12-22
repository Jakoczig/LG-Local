#!/bin/sh
# Local Mode setup / upgrade. Run once as root over SSH after installing or
# upgrading the IPK:
#   /bin/sh /media/developer/apps/usr/palm/services/org.localmode.tv.service/setup.sh
#
# Always finishes in the safe state: privacy OFF and startup protection OFF.
# It never touches firmware, system services or Homebrew's update protection.
set -eu
ROOT=/var/lib/webosbrew/localmode
SERVICE=/media/developer/apps/usr/palm/services/org.localmode.tv.service
APP=/media/developer/apps/usr/palm/applications/org.localmode.tv/appinfo.json
HBC=/media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service/elevate-service
UNIT=localmode-controller.service

die() { echo "Setup stopped: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run setup as root."
[ -f "$APP" ] && [ -f "$SERVICE/controller.js" ] && [ -d "$SERVICE/lib" ] || die "install the Local Mode IPK first."
[ -x "$HBC" ] || die "Homebrew Channel (root) is required."
command -v systemd-run >/dev/null 2>&1 || die "systemd-run not found; unsupported firmware."
[ -x /usr/sbin/ip ] || die "/usr/sbin/ip not found; unsupported firmware."
NODE=$(command -v node || true)
[ -n "$NODE" ] && [ -x "$NODE" ] || die "firmware node executable not found."
for f in "$SERVICE"/controller.js "$SERVICE"/service.js "$SERVICE"/lib/*.js; do
    "$NODE" --check "$f" || die "syntax check failed for $f"
done
[ ! -L "$ROOT" ] || die "unsafe persistent path $ROOT (symlink)."

# Upgrade or re-run: release with the *installed* code, which created the
# current state (works for 0.1.0 and later). If it cannot run (for example a
# damaged earlier install), the new controller, which understands every
# earlier state format, performs the recovery instead. Overrides are kept.
if [ -f "$ROOT/controller.js" ] && [ -f "$ROOT/node-path" ]; then
    echo "Existing installation found; restoring normal networking before upgrading..."
    OLDNODE=$(cat "$ROOT/node-path")
    if ! "$OLDNODE" "$ROOT/controller.js" recover; then
        echo "Installed controller could not recover; trying the new one..."
        "$NODE" "$SERVICE/controller.js" recover || die "recovery failed; nothing was installed. See docs/INSTALL.md#recovery."
    fi
elif systemctl is-active --quiet "$UNIT"; then
    die "a controller is running without an installation directory; stop it manually first."
fi

mkdir -p "$ROOT"
chown root:root "$ROOT"
chmod 700 "$ROOT"

# Atomic install: a complete, self-tested release directory is prepared
# first; switching to it is a single rename, so an interrupted setup always
# leaves a runnable controller (old or new). Re-running setup is safe.
chown -R root:root "$SERVICE/lib" "$SERVICE/controller.js" "$SERVICE/boot.sh"
"$NODE" "$SERVICE/controller.js" install "$SERVICE" "$NODE" || die "installation failed; the previous controller (if any) is still active."

# Only our own service is elevated; never grant broad permissions to every app.
chown root:root "$SERVICE" "$SERVICE/service.js"
chmod 755 "$SERVICE"
chmod 644 "$SERVICE/service.js"
"$HBC" org.localmode.tv.service

# Start the controller in the online state (no routing changes).
/bin/sh "$ROOT/boot.sh" setup

echo "Setup complete. Privacy and startup protection are OFF."
echo "Open Local Mode from Home and select Enable privacy when ready."
echo "If the app was open during setup, close it fully; if it still reports the"
echo "service is not elevated, restart the TV once."
