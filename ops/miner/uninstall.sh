#!/bin/sh
# Remove the nightly puzzle miner, as root. What it made (/var/lib/tinue-miner*) and its configuration stay, unless --purge.
# usage: uninstall.sh [--purge] [--dry-run]
set -eu
DRY="${DRY_RUN:-}"; [ "$DRY" = 0 ] && DRY=; PURGE=
while [ $# -gt 0 ]; do case "$1" in
  --dry-run) DRY=1 ;; --purge) PURGE=1 ;;
  *) echo "miner: unknown option $1" >&2; exit 2 ;;
esac; shift; done
run() { if [ -n "$DRY" ]; then echo "[dry-run] $*"; else "$@"; fi; }
[ -n "$DRY" ] || [ "$(id -u)" = 0 ] || { echo "miner: run as root" >&2; exit 1; }
run systemctl disable --now tinue-miner.timer || true
run systemctl stop tinue-miner.service tinue-miner-fetch.service tinue-miner-known.service || true
for u in tinue-miner.timer tinue-miner.service tinue-miner-fetch.service tinue-miner-known.service; do run rm -f "/etc/systemd/system/$u"; done
run systemctl daemon-reload
run systemctl reset-failed tinue-miner.service tinue-miner-fetch.service tinue-miner-known.service 2>/dev/null || true
run rm -f /var/lib/systemd/timers/stamp-tinue-miner.timer # with it, installing again would start a run at once
run rm -rf /var/lib/tinue-build/deep-miner
run rm -rf /opt/tinue-miner
if [ -n "$PURGE" ]; then
  run rm -rf /var/lib/tinue-miner /var/lib/tinue-miner-known /etc/tinue-miner
  if [ -n "$DRY" ] || id tinue-miner >/dev/null 2>&1; then run userdel tinue-miner; fi
fi
echo "miner: removed${PURGE:+ with its data}"
