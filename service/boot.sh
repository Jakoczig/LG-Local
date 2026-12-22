#!/bin/sh
# Local Mode controller launcher (root-owned copy in /var/lib/webosbrew/localmode).
# Invoked by: setup.sh, the optional Homebrew startup hook (only while
# "Privacy at startup" is On), or on demand by the elevated Local Mode service.
# It only starts the controller; whether privacy is applied is decided by the
# controller's saved configuration.
set -eu
ROOT=/var/lib/webosbrew/localmode
APP=/media/developer/apps/usr/palm/applications/org.localmode.tv/appinfo.json
UNIT=localmode-controller
MODE=${1:-boot}

NODE=$(cat "$ROOT/node-path")
case "$NODE" in /*) ;; *) echo "Invalid node path" >&2; exit 1 ;; esac
[ -x "$NODE" ] || exit 1
# On demand starts come from the app, so the app must still be installed.
# At boot the controller itself handles a removed app (after a grace period).
if [ "$MODE" = ondemand ] && [ ! -f "$APP" ]; then
    exit 1
fi
if systemctl is-active --quiet "$UNIT.service"; then
    exit 0
fi
systemctl reset-failed "$UNIT.service" >/dev/null 2>&1 || true
# Transient unit: nothing is installed into the firmware's systemd configuration.
systemd-run --unit="$UNIT" \
    --property=Restart=on-failure --property=RestartSec=3s \
    "$NODE" "$ROOT/controller.js" daemon >/dev/null
