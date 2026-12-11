#!/usr/bin/env bash
# Docker-based integration test of image/ and agent-template/.
#
# Builds the image for the native arch, then checks that:
#   1. pi in the image talks to an OpenAI-compatible stub on the docker host
#      (reached as host.microsandbox.internal), prints the stub's reply, and
#      sends agent-template/AGENTS.md in the system prompt;
#   2. pibox-entry's socat relay carries guest 127.0.0.1:$ORCA_AGENT_HOOK_PORT
#      to the same port on the host.
#
# Usage: bash test/integration.sh   (needs docker and python3)
# Env:   PIBOX_TEST_IMAGE        image tag to build/test (default pibox:itest)
#        PIBOX_TEST_SKIP_BUILD=1 test an already-built PIBOX_TEST_IMAGE
#        PIBOX_TEST_BUILD_ARGS   extra `docker build` args (word-split), e.g.
#                                "--network host --build-arg PI_VERSION=1.9.1"
#        PIBOX_TEST_KEEP=1       keep the temp dir (stub logs, agent dir)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${PIBOX_TEST_IMAGE:-pibox:itest}"
MARKER="# pibox shared instructions"
REPLY="pibox-stub-reply-7f3a"
HOOK_REPLY="pibox-hook-ok-91c2"
CONTAINER_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $*"; }

command -v docker >/dev/null || fail "docker not found"
command -v python3 >/dev/null || fail "python3 not found"
# GNU timeout if available (not on stock macOS), else run directly.
tmo() { if command -v timeout >/dev/null; then timeout "$@"; else shift; "$@"; fi; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/pibox-itest.XXXXXX")"
WORK="$(cd "$WORK" && pwd -P)"
PIDS=()
cleanup() {
  local pid
  for pid in ${PIDS[@]+"${PIDS[@]}"}; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  if [[ -n "${PIBOX_TEST_KEEP:-}" ]]; then echo "kept $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# --- stub servers -----------------------------------------------------------
# One python script, two modes. Binds 0.0.0.0 on a free port (so containers
# reach it via host-gateway), writes the port to a file, logs request bodies.
cat >"$WORK/stub.py" <<'PY'
import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

mode, portfile, logfile, reply = sys.argv[1:5]

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n).decode("utf-8", "replace") if n else ""

    def _log(self, body):
        with open(logfile, "a") as f:
            f.write(json.dumps({"method": self.command, "path": self.path,
                                "body": body}) + "\n")

    def _send(self, code, ctype, data):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._log("")
        if mode == "hook":
            self._send(200, "text/plain", reply.encode())
        else:
            self._send(404, "application/json", b'{"error":"not found"}')

    def do_POST(self):
        body = self._body()
        self._log(body)
        if mode == "hook":
            return self._send(200, "text/plain", reply.encode())
        if not self.path.rstrip("/").endswith("/chat/completions"):
            return self._send(404, "application/json", b'{"error":"not found"}')
        req = json.loads(body or "{}")
        model = req.get("model", "stub")
        base = {"id": "chatcmpl-stub", "created": int(time.time()), "model": model}
        if not req.get("stream"):
            msg = dict(base, object="chat.completion", choices=[{
                "index": 0, "finish_reason": "stop",
                "message": {"role": "assistant", "content": reply}}],
                usage={"prompt_tokens": 10, "completion_tokens": 3, "total_tokens": 13})
            return self._send(200, "application/json", json.dumps(msg).encode())
        chunks = [
            dict(base, object="chat.completion.chunk", choices=[{
                "index": 0, "delta": {"role": "assistant", "content": reply},
                "finish_reason": None}]),
            dict(base, object="chat.completion.chunk", choices=[{
                "index": 0, "delta": {}, "finish_reason": "stop"}]),
            dict(base, object="chat.completion.chunk", choices=[],
                 usage={"prompt_tokens": 10, "completion_tokens": 3, "total_tokens": 13}),
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        for c in chunks:
            self.wfile.write(b"data: " + json.dumps(c).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()
        self.close_connection = True

srv = ThreadingHTTPServer(("0.0.0.0", 0), H)
with open(portfile + ".tmp", "w") as f:
    f.write(str(srv.server_address[1]))
import os; os.rename(portfile + ".tmp", portfile)
srv.serve_forever()
PY

# start_stub MODE NAME REPLY -> sets STUB_PORT
start_stub() {
  local mode="$1" name="$2" reply="$3" i
  : >"$WORK/$name.log"
  python3 -I "$WORK/stub.py" "$mode" "$WORK/$name.port" "$WORK/$name.log" "$reply" \
    2>"$WORK/$name.err" &
  PIDS+=("$!")
  for i in $(seq 50); do
    [[ -s "$WORK/$name.port" ]] && break
    sleep 0.1
    [[ $i -eq 50 ]] && fail "$name stub did not start: $(cat "$WORK/$name.err")"
  done
  STUB_PORT="$(cat "$WORK/$name.port")"
}

# --- build ------------------------------------------------------------------
if [[ "${PIBOX_TEST_SKIP_BUILD:-}" != 1 ]]; then
  echo "building $IMAGE (native arch)..."
  # shellcheck disable=SC2086 # intentional word splitting
  docker build -q ${PIBOX_TEST_BUILD_ARGS:-} -t "$IMAGE" "$ROOT/image" >/dev/null \
    || fail "docker build failed"
fi
docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "image $IMAGE not found"
pass "image $IMAGE available"

# --- 1. pi -> LM Studio stub, AGENTS.md in system prompt ---------------------
start_stub llm llm "$REPLY"
LLM_PORT="$STUB_PORT"

AGENT="$WORK/agent"
cp -R "$ROOT/agent-template" "$AGENT"
MODEL_ID="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["providers"]["lmstudio"]["models"][0]["id"])' "$AGENT/models.json")"
# The template targets LM Studio's port 1234; point it at the stub's port.
sed -i.bak "s#host.microsandbox.internal:1234/#host.microsandbox.internal:$LLM_PORT/#" "$AGENT/models.json"
rm -f "$AGENT/models.json.bak"
grep -q "host.microsandbox.internal:$LLM_PORT/v1" "$AGENT/models.json" \
  || fail "could not retarget models.json baseUrl"

set +e
OUT="$(tmo 180 docker run --rm \
  --add-host host.microsandbox.internal:host-gateway \
  -v "$AGENT:$AGENT" -e PI_CODING_AGENT_DIR="$AGENT" -e PI_OFFLINE=1 \
  "$IMAGE" -p "say hi" --model "lmstudio/$MODEL_ID" </dev/null 2>"$WORK/pi.err")"
RC=$?
set -e
if [[ $RC -ne 0 ]]; then
  echo "--- pi stdout ---" >&2; echo "$OUT" >&2
  echo "--- pi stderr ---" >&2; cat "$WORK/pi.err" >&2
  echo "--- stub log ---" >&2; cat "$WORK/llm.log" >&2
  fail "pi exited with $RC"
fi
[[ "$OUT" == *"$REPLY"* ]] || fail "pi output lacks stub reply; got: $OUT"
pass "pi printed the stub's reply via host.microsandbox.internal"

python3 -I - "$WORK/llm.log" "$MARKER" "$MODEL_ID" <<'PY' || fail "no chat request with AGENTS.md marker in system prompt (log: $(head -c 2000 "$WORK/llm.log"))"
import json, sys
log, marker, model = sys.argv[1:4]
for line in open(log):
    r = json.loads(line)
    if not r["path"].rstrip("/").endswith("/chat/completions"):
        continue
    req = json.loads(r["body"])
    if req.get("model") != model:
        continue
    for m in req.get("messages", []):
        if m.get("role") not in ("system", "developer"):
            continue
        c = m.get("content")
        text = c if isinstance(c, str) else "".join(
            p.get("text", "") for p in (c or []) if isinstance(p, dict))
        if marker in text:
            sys.exit(0)
sys.exit(1)
PY
pass "chat request system prompt contains AGENTS.md marker"
[[ -n "$(find "$AGENT" -name '*.jsonl' -print -quit)" ]] \
  && pass "session file written to the mounted agent dir"

# --- 2. Orca hook relay ------------------------------------------------------
start_stub hook hook "$HOOK_REPLY"
HOOK_PORT="$STUB_PORT"

# A fake `pi` ahead of the real one on PATH: the real pibox-entry starts the
# relay and execs it.
mkdir -p "$WORK/fakebin"
cat >"$WORK/fakebin/pi" <<'SH'
#!/bin/sh
# Stand-in for pi: POST to the hook URL the way Orca's extension does.
# Uses node (always in the image) as the HTTP client.
exec node -e '
const url = `http://127.0.0.1:${process.env.ORCA_AGENT_HOOK_PORT}/hook/pi`;
(async () => {
  for (let i = 0; i < 10; i++) {
    try {
      const r = await fetch(url, { method: "POST", body: "{\"event\":\"test\"}",
        headers: { "content-type": "application/json" } });
      if (r.ok) { console.log(await r.text()); return; }
    } catch (e) { if (i === 9) console.error(String(e)); }
    await new Promise((r) => setTimeout(r, 500));
  }
  process.exit(1);
})();'
SH
chmod +x "$WORK/fakebin/pi"

set +e
HOOK_OUT="$(tmo 60 docker run --rm \
  --add-host host.microsandbox.internal:host-gateway \
  -v "$WORK/fakebin:/opt/fakebin:ro" -e PATH="/opt/fakebin:$CONTAINER_PATH" \
  -e ORCA_AGENT_HOOK_PORT="$HOOK_PORT" "$IMAGE" 2>&1)"
RC=$?
set -e
[[ $RC -eq 0 && "$HOOK_OUT" == *"$HOOK_REPLY"* ]] \
  || fail "relay: POST to guest 127.0.0.1:$HOOK_PORT did not reach host stub (rc=$RC): $HOOK_OUT"
grep -q '"path": "/hook/pi"' "$WORK/hook.log" || fail "hook stub saw no /hook/pi request"
pass "socat relay: guest 127.0.0.1:$HOOK_PORT reaches host hook server"

# Without the port set, no relay runs and pi still starts.
VER="$(tmo 60 docker run --rm "$IMAGE" --version 2>&1)" \
  || fail "pi --version without ORCA_AGENT_HOOK_PORT failed: $VER"
pass "pibox-entry without hook port: pi --version -> $VER"

echo "all integration checks passed"
