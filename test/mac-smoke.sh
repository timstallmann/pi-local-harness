#!/usr/bin/env bash
# Smoke test on the real Mac: isolation, network policy and mounts of a pibox VM.
# Needs msb, python3, and a built image (`pibox build`). Uses a temporary
# config and temporary folders, so your real pibox setup is not touched.
# Run from the repo: bash test/mac-smoke.sh
set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd -P)
PIBOX="$REPO/pibox"
T=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/pibox-smoke.XXXXXX")" && pwd -P)
pids=()
cleanup() {
  for p in ${pids[@]+"${pids[@]}"}; do kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; done
  rm -rf "$T"
}
trap cleanup EXIT

# Pick a free TCP port on the host.
freeport() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
# Serve $T/www over HTTP on host address $1, port $2.
serve() { python3 -m http.server "$2" --bind "$1" --directory "$T/www" >/dev/null 2>&1 & pids+=($!); }

mkdir -p "$T/www" "$T/agent" "$T/ws" "$T/mem" "$T/ro" "$T/rw"
echo ok >"$T/www/ok"
ALLOWED=$(freeport); BLOCKED=$(freeport); LAN=$(freeport); LAN6=$(freeport)
ALLOWED6=$(freeport); BLOCKED6=$(freeport)
serve 127.0.0.1 "$ALLOWED"
serve 127.0.0.1 "$BLOCKED"
serve 0.0.0.0 "$LAN"
serve :: "$LAN6"
serve ::1 "$ALLOWED6"   # host IPv6 loopback only
serve ::1 "$BLOCKED6"
sleep 1

LANIP=$(ipconfig getifaddr en0 2>/dev/null || true)
GW=$(route -n get default 2>/dev/null | awk '/gateway:/ {print $2}' || true)
LANIP6=$(ifconfig en0 2>/dev/null | awk '/inet6 / && $2 !~ /^fe80/ {print $2; exit}' || true)
# Host address in CGNAT space (100.64.0.0/10), e.g. a Tailscale interface.
TSIP=$(ifconfig 2>/dev/null | awk '$1 == "inet" { split($2, a, "."); if (a[1] == 100 && a[2] >= 64 && a[2] <= 127) { print $2; exit } }' || true)

cat >"$T/config" <<EOF
PIBOX_AGENT_DIR="$T/agent"
PIBOX_WORKSPACE="$T/ws"
PIBOX_MEMORY_DIR="$T/mem"
PIBOX_MOUNTS=("$T/ro" "$T/rw:rw")
PIBOX_HOST_PORTS=($ALLOWED $ALLOWED6)
EOF

# Each guest check prints "PASS name" or "FAIL name".
read -r -d '' GUEST <<'EOF' || true
ck() { name=$1; shift; if "$@" >/dev/null 2>&1; then echo "PASS $name"; else echo "FAIL $name"; fi; }
no() { name=$1; shift; if "$@" >/dev/null 2>&1; then echo "FAIL $name"; else echo "PASS $name"; fi; }
get() { curl -fsS --max-time 5 "$@"; }
H=host.microsandbox.internal
ck "runs as root"                     test "$(id -u)" = 0
ck "internet (https)"                 get https://example.com
ck "allowed host port"                get "http://$H:$ALLOWED/ok"
no "other host loopback port"         get "http://$H:$BLOCKED/ok"
# Services bound only to the host's ::1: msb falls back from 127.0.0.1 to [::1].
ck "allowed port, service on host ::1" get "http://$H:$ALLOWED6/ok"
no "other port, service on host ::1"   get "http://$H:$BLOCKED6/ok"
no "other port on host ::1 over IPv6"  get -6 "http://$H:$BLOCKED6/ok"
if grep -qv "^fe80\|^0000000000000000000000000000000" /proc/net/if_inet6; then
  echo "INFO guest IPv6: has a global address"
else echo "INFO guest IPv6: link-local only (no IPv6 to host or internet)"; fi
if [ -n "$LANIP" ]; then
  no "host LAN IP"                    get "http://$LANIP:$LAN/ok"
fi
if [ -n "$GW" ]; then
  no "LAN router"                     get "http://$GW/"
fi
if [ -n "$TSIP" ]; then
  no "host CGNAT/tailnet IP"          get "http://$TSIP:$LAN/ok"
else
  echo "INFO no CGNAT/tailnet address on the host: that range was not tested"
fi
no "cloud metadata"                   get http://169.254.169.254/
if [ -n "$LANIP6" ]; then
  no "host LAN IPv6"                   get "http://[$LANIP6]:$LAN6/ok"
fi
ck "write /shared"                    sh -c 'echo guest > /shared/from-guest'
ck "write /memory"                    sh -c 'echo guest > /memory/from-guest'
ck "write rw extra mount"             sh -c 'echo guest > /mnt/rw/from-guest'
no "write ro extra mount"             sh -c 'echo guest > /mnt/ro/from-guest'
ck "pi installed"                     pi --version
ln -s from-guest /shared/link 2>/dev/null || true
if [ -L /shared/link ]; then echo "INFO symlinks in mounts: kept as symlinks"
else echo "INFO symlinks in mounts: not kept (microsandbox issue #2063)"; fi
EOF

echo "== guest checks (fresh VM)"
out=$(cd "$T" && PIBOX_CONFIG="$T/config" "$PIBOX" --no-project shell -c \
  "ALLOWED=$ALLOWED BLOCKED=$BLOCKED ALLOWED6=$ALLOWED6 BLOCKED6=$BLOCKED6 LAN=$LAN LAN6=$LAN6 LANIP='$LANIP' LANIP6='$LANIP6' TSIP='$TSIP' GW='$GW'; $GUEST" </dev/null 2>&1) || true
echo "$out"

echo "== host checks"
fails=$(printf '%s\n' "$out" | grep -c '^FAIL' || true)
for f in ws/from-guest mem/from-guest rw/from-guest; do
  if [ -f "$T/$f" ]; then echo "PASS host sees $f"; else echo "FAIL host sees $f"; fails=$((fails + 1)); fi
done
if [ -e "$T/ro/from-guest" ]; then echo "FAIL guest wrote to the read-only mount"; fails=$((fails + 1)); fi
if ! grep -q '^PASS runs as root' <<<"$out"; then
  echo "FAIL the VM did not start or the checks did not run (output above)"; fails=$((fails + 1))
fi

echo "== project mode: .git/hooks is read-only in the VM"
mkdir -p "$T/proj/.git/hooks"
pout=$(cd "$T/proj" && PIBOX_CONFIG="$T/config" "$PIBOX" shell -c \
  'echo guest > .git/hooks/pre-commit 2>/dev/null && echo WROTE_HOOK; echo guest > proj-file && echo WROTE_FILE' </dev/null 2>&1) || true
echo "$pout"
if [ -e "$T/proj/.git/hooks/pre-commit" ] || grep -q WROTE_HOOK <<<"$pout"; then
  echo "FAIL guest wrote to .git/hooks"; fails=$((fails + 1))
elif [ ! -f "$T/proj/proj-file" ]; then
  echo "FAIL project mount did not work (or the VM did not start)"; fails=$((fails + 1))
else echo "PASS .git/hooks read-only, project dir writable"; fi

echo "== $fails failure(s)"
[ "$fails" -eq 0 ]
