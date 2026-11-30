#!/bin/sh
# Install the nightly puzzle miner (dry run only) on the API host (Ubuntu, x86-64), as root, from a copy of this
# repository. Run it again for new code: a new release, `current` flipped, three kept. It touches nothing of the site's:
# no tinue.* unit, not /srv/tinue, not /etc/tinue.
# usage: install.sh [--no-enable] [--dry-run]     DRY_RUN=1 is the same as --dry-run; --no-enable leaves the timer off
set -eu
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../.." && pwd)
DRY="${DRY_RUN:-}"; [ "$DRY" = 0 ] && DRY=; ENABLE=1; TC=1.100.0; NODE=/usr/local/bin/node
while [ $# -gt 0 ]; do case "$1" in
  --dry-run) DRY=1 ;; --no-enable) ENABLE= ;;
  *) echo "miner: unknown option $1" >&2; exit 2 ;;
esac; shift; done
say() { echo "miner: $*"; }
die() { echo "miner: $*" >&2; exit 1; }
run() { if [ -n "$DRY" ]; then echo "[dry-run] $*"; else "$@"; fi; }
# put MODE DEST: standard input into DEST, only if it differs; CHANGED is then set
put() {
  T=$(mktemp); cat > "$T"; CHANGED=
  if ! cmp -s "$T" "$2"; then CHANGED=1; say "write $2"; [ -n "$DRY" ] || { mkdir -p "$(dirname "$2")"; install -m "$1" "$T" "$2"; }; fi
  rm -f "$T"
}
dir() { run install -d -m "$1" -o "$2" -g "$3" "$4"; } # dir MODE OWNER GROUP PATH

# Keep the three newest whole releases, and the one `current` points at.
prune() {
  for old in $(ls -1 /opt/tinue-miner/releases | grep -v '\.part$' | sort -r | sed 1,3d); do
    [ "/opt/tinue-miner/releases/$old" = "$(readlink /opt/tinue-miner/current)" ] || rm -rf "/opt/tinue-miner/releases/${old:?}"
  done
}
# the run's own unit, sandbox and all, only to try the engine and the known list
preflight_unit() {
  sed -e '/^Wants=/d' -e '/^After=/d' -e 's/^\(ExecStart=.*\)$/\1 --preflight/' -e 's/^TimeoutStartSec=.*/TimeoutStartSec=10min/' "$1"
}

# 1. what it needs; nothing is changed before this is through
for f in package.json LICENSE shared scripts/miner/mine.mjs deep/check-proof.mjs deep/Cargo.toml deep/Cargo.lock deep/src; do
  [ -e "$REPO/$f" ] || die "no $f in $REPO (a deployed copy has not all of it). From a checkout:
  git archive --prefix=miner-src/ --add-virtual-file=miner-src/REVISION:\$(git rev-parse --short=12 HEAD) HEAD package.json LICENSE shared scripts/miner deep ops/miner | ssh HOST tar -x
and then on the host: sudo sh miner-src/ops/miner/install.sh"
done
SHA=$(git -C "$REPO" rev-parse --short=12 HEAD 2>/dev/null || cat "$REPO/REVISION" 2>/dev/null) || die "which commit is this? Write it to $REPO/REVISION"
case "$SHA" in ''|*[!0-9a-zA-Z]*) die "unreadable REVISION" ;; esac
if [ -z "$DRY" ]; then
  [ "$(id -u)" = 0 ] || die "run as root"
  for u in tinue-miner tinue-miner-fetch tinue-miner-known; do case "$(systemctl show -p ActiveState --value $u.service)" in
    active|activating|deactivating|reloading) die "a run is under way ($u.service): try later, or stop it first; nothing was changed" ;;
  esac; done
  V=$("$NODE" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0); [ "$V" -ge 24 ] || die "needs node 24 or newer at $NODE (provision.sh)"
  V=$(systemctl --version | sed -n '1s/^systemd \([0-9]*\).*/\1/p'); [ "${V:-0}" -ge 254 ] || die "needs systemd 254 or newer"
  [ -x /opt/syntaks/syntaks ] || die "no engine at /opt/syntaks/syntaks: run ops/build-syntaks.sh first"
  id tinue >/dev/null 2>&1 || die "no account tinue (provision.sh)"
fi

# 2. account and directories
id tinue-miner >/dev/null 2>&1 || run useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin tinue-miner
dir 755 root root /etc/tinue-miner; dir 755 root root /opt/tinue-miner; dir 755 root root /opt/tinue-miner/releases; dir 755 root root /opt/tinue-miner/bin
dir 750 root tinue-miner /var/lib/tinue-miner
for d in raw state batches; do dir 750 tinue-miner tinue-miner "/var/lib/tinue-miner/$d"; done
dir 2750 tinue tinue-miner /var/lib/tinue-miner-known

# 3. the code: only what the miner loads
R="/opt/tinue-miner/releases/$(date -u +%Y%m%dT%H%M%SZ)-$SHA"
say "release $R"
if [ -z "$DRY" ]; then
  umask 022; rm -rf /opt/tinue-miner/releases/*.part; mkdir -p "$R.part/scripts" "$R.part/deep"
  cp "$REPO/package.json" "$REPO/LICENSE" "$R.part/"; cp -R "$REPO/shared" "$R.part/shared"; cp -R "$REPO/scripts/miner" "$R.part/scripts/miner"
  cp "$REPO/deep/check-proof.mjs" "$R.part/deep/"; rm -f "$R.part/scripts/miner/calibrate.mjs"; echo "$SHA" > "$R.part/REVISION"
  chown -R root:root "$R.part"; chmod -R u=rwX,go=rX "$R.part"
  mv "$R.part" "$R"; ln -sfn "$R" /opt/tinue-miner/current.new; mv -T /opt/tinue-miner/current.new /opt/tinue-miner/current
  prune
else echo "[dry-run] copy package.json LICENSE shared/ scripts/miner/ deep/check-proof.mjs; current -> $R; keep 3"; fi

# 4. the Rust prover, compiled by tinue-build (no sudo, no network); without it the miner runs on Syntaks alone
if [ -n "$DRY" ]; then echo "[dry-run] as tinue-build: rust $TC; cargo build --release --locked --offline in deep/; then /opt/tinue-miner/bin/deep"
else
  B=/var/lib/tinue-build/deep-miner; AS="runuser -u tinue-build -- env HOME=/var/lib/tinue-build"
  if (cd / && $AS sh -c "rm -rf $B/src && mkdir -p $B") && tar -C "$REPO/deep" -cf - Cargo.toml Cargo.lock src | (cd / && $AS tar -C "$B" -xf -) \
    && (cd / && $AS sh -c "cd $B && nice rustup run $TC cargo build --release --locked --offline") < /dev/null \
    && (cd / && $AS cat "$B/target/release/deep") > /opt/tinue-miner/bin/deep.new; then
    chmod 755 /opt/tinue-miner/bin/deep.new; mv /opt/tinue-miner/bin/deep.new /opt/tinue-miner/bin/deep; say "deep built"
  else rm -f /opt/tinue-miner/bin/deep.new; say "WARNING: deep did not build; the miner runs without it"; fi
fi

# 5. configuration and units
[ -e /etc/tinue-miner/miner.json ] || put 644 /etc/tinue-miner/miner.json < "$HERE/miner.json"
C=; for f in "$HERE"/systemd/*; do put 644 "/etc/systemd/system/$(basename "$f")" < "$f"; C=$C$CHANGED; done
[ -z "$C" ] || run systemctl daemon-reload

# 6. try it, in the run's own sandbox: the known list, then the engine. (The fetch is first tried by the first night.)
if [ -e /etc/tinue-miner/OFF ]; then say "done; /etc/tinue-miner/OFF is there, so nothing was tried and the timer is as it was: run this again once it is gone"; exit 0; fi
run systemctl start tinue-miner-known.service || { run systemctl disable --now tinue-miner.timer || true; die "the list of known puzzles could not be made (journalctl -u tinue-miner-known); timer not enabled"; }
if [ -n "$DRY" ]; then echo "[dry-run] start tinue-miner-preflight.service (tinue-miner.service with --preflight; not kept)"
else
  mkdir -p /run/systemd/system
  preflight_unit "$HERE/systemd/tinue-miner.service" > /run/systemd/system/tinue-miner-preflight.service; systemctl daemon-reload
  E=; systemctl start tinue-miner-preflight.service || E=$(systemctl show -p ExecMainStatus --value tinue-miner-preflight.service):
  rm -f /run/systemd/system/tinue-miner-preflight.service; systemctl reset-failed tinue-miner-preflight.service 2>/dev/null || true; systemctl daemon-reload
  [ "$E" != 75: ] || die "installed, but a run holds the state, so nothing was tried; the timer is as it was: run this again later"
  [ -z "$E" ] || { systemctl disable --now tinue-miner.timer || true; die "preflight failed (journalctl -u tinue-miner-preflight); timer not enabled"; }
  say "preflight passed"
fi
if [ -n "$ENABLE" ]; then run systemctl enable --quiet --now tinue-miner.timer; say "done: it runs every night (off: touch /etc/tinue-miner/OFF)"
else say "done; timer not enabled"; fi
