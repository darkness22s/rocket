#!/usr/bin/env bash
# End-to-end check of Rocket on a Linux host with KVM: daemon, VM boot, provisioning, exec,
# and (for the desktop profile) CUA Driver screenshots and background typing.
#
#   bash scripts/ci-smoke.sh docker     # Alpine, Docker run
#   bash scripts/ci-smoke.sh desktop    # Ubuntu desktop, CUA Driver GUI checks
#
# Artifacts (screenshots, logs) are written to $ARTIFACTS (default: ./artifacts).
set -euo pipefail

PROFILE="${1:-docker}"
NAME="ci-${PROFILE}"
ARTIFACTS="${ARTIFACTS:-$PWD/artifacts}"
DATA="${VMCTL_HOME:-$HOME/.local/share/vmctl}"
ROCKET="node $(dirname "$0")/../bin/rocket.js"
mkdir -p "$ARTIFACTS"

step() { echo; echo "=== $* ==="; }
fail() { echo "FAIL: $*" >&2; dump_logs; exit 1; }

dump_logs() {
  mkdir -p "$ARTIFACTS/$NAME"
  cp "$DATA/vms/$NAME/console.log" "$DATA/vms/$NAME/qemu.log" "$ARTIFACTS/$NAME/" 2>/dev/null || true
}

# ---- daemon --------------------------------------------------------------
step "start daemon"
$ROCKET serve > "$ARTIFACTS/serve.log" 2>&1 &
for _ in $(seq 1 30); do curl -sf http://127.0.0.1:7878/health >/dev/null && break; sleep 1; done
curl -sf http://127.0.0.1:7878/health || fail "daemon did not start"

step "doctor"
$ROCKET doctor | tee "$ARTIFACTS/doctor.json"
grep -q '"ok": true' "$ARTIFACTS/doctor.json" || fail "doctor reports missing tools"

# ---- VM ------------------------------------------------------------------
step "create $NAME ($PROFILE)"
$ROCKET create "$NAME" --profile "$PROFILE" | tee "$ARTIFACTS/create.json"

step "wait until ready"
TIMEOUT=2400
[ "$PROFILE" = "desktop" ] && TIMEOUT=3000
$ROCKET wait "$NAME" --timeout "$TIMEOUT" | tee "$ARTIFACTS/wait.json" || fail "VM not ready"
grep -q '"ready": true' "$ARTIFACTS/wait.json" || fail "VM not ready"

# ---- checks per profile --------------------------------------------------
if [ "$PROFILE" = "docker" ]; then
  step "docker run hello-world inside the VM"
  $ROCKET exec "$NAME" -- "docker run --rm hello-world" | tee "$ARTIFACTS/hello.json"
  grep -q "Hello from Docker" "$ARTIFACTS/hello.json" || fail "hello-world did not run"
fi

if [ "$PROFILE" = "desktop" ]; then
  step "CUA Driver tool list"
  $ROCKET gui "$NAME" tools > "$ARTIFACTS/gui-tools.json"
  grep -q '"get_desktop_state"' "$ARTIFACTS/gui-tools.json" || fail "CUA Driver tools not listed"

  step "list_apps via CUA Driver"
  $ROCKET gui "$NAME" call list_apps > "$ARTIFACTS/list-apps.json"
  grep -q "Found" "$ARTIFACTS/list-apps.json" || fail "list_apps returned no apps"

  step "desktop screenshot (full display)"
  $ROCKET gui "$NAME" call get_desktop_state '{"screenshot_out_file":"/tmp/ci-desktop.png"}' > "$ARTIFACTS/desktop-state.json"
  PORT=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["sshPort"])' "$DATA/vms/$NAME/vm.json")
  KEY="$DATA/vms/$NAME/id_ed25519"
  SSH="ssh -i $KEY -p $PORT -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -o LogLevel=ERROR ubuntu@127.0.0.1"
  $SSH 'cat /tmp/ci-desktop.png' > "$ARTIFACTS/desktop-full.png"
  [ -s "$ARTIFACTS/desktop-full.png" ] || fail "screenshot is empty"
  file "$ARTIFACTS/desktop-full.png" 2>/dev/null || true

  step "background typing into the xterm"
  # pcmanfm is full-screen and listed first, so pick the xterm by its app class (app=XTerm).
  # Its title is set by the shell (for example "ubuntu@ci-desktop: /"), so it is not a reliable
  # selector. The xterm starts after the desktop session, so poll the window list until it
  # appears, for up to 120 seconds.
  pick_xterm() {
    python3 - "$1" <<'PY' 2>/dev/null || true
import json, re, sys
try:
    text = json.load(open(sys.argv[1]))["content"][0]["text"]
except Exception:
    text = ""
m = re.search(r"pid=(\d+) window_id=(\d+).*app=XTerm$", text, re.M)
print(f"{m.group(1)} {m.group(2)}" if m else "")
PY
  }
  PIDWID=""
  DEADLINE=$(( $(date +%s) + 120 ))
  while [ "$(date +%s)" -lt "$DEADLINE" ]; do
    $ROCKET gui "$NAME" call get_desktop_state '{"screenshot_out_file":"/tmp/ci-desktop.png"}' > "$ARTIFACTS/xterm-state.json" || true
    PIDWID=$(pick_xterm "$ARTIFACTS/xterm-state.json")
    [ -n "$PIDWID" ] && break
    sleep 2
  done
  [ -n "$PIDWID" ] || fail "no xterm window on the desktop after 120 seconds"
  read -r PID WID <<< "$PIDWID"
  $ROCKET gui "$NAME" call type_text "{\"pid\":$PID,\"window_id\":$WID,\"text\":\"echo ci-typed > /tmp/ci-typed.txt\n\"}" > "$ARTIFACTS/type.json"
  sleep 3
  $SSH 'cat /tmp/ci-typed.txt' | grep -q "ci-typed" || fail "typed text did not reach the xterm"
  $SSH 'cat /tmp/ci-typed.txt' > "$ARTIFACTS/typed.txt"

  step "screenshot after typing"
  $ROCKET gui "$NAME" call get_desktop_state '{"screenshot_out_file":"/tmp/ci-after.png"}' > /dev/null
  $SSH 'cat /tmp/ci-after.png' > "$ARTIFACTS/desktop-after-typing.png"

  step "telemetry is off"
  $SSH '~/.local/bin/cua-driver telemetry status' | tee "$ARTIFACTS/telemetry.txt"
  grep -q "disabled" "$ARTIFACTS/telemetry.txt" || fail "telemetry is not disabled"
fi

# ---- teardown ------------------------------------------------------------
step "stop and remove"
$ROCKET rm "$NAME" | tee "$ARTIFACTS/rm.json"
echo "PASS: $PROFILE"
