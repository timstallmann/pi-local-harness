#!/usr/bin/env bats
# Launcher tests: fake msb on PATH records its args (one per line); no VM needed.

setup() {
  PIBOX="$BATS_TEST_DIRNAME/../pibox"
  T=$(cd "$BATS_TEST_TMPDIR" && pwd -P)
  export HOME="$T/home" PIBOX_CONFIG="$T/config"
  mkdir -p "$HOME" "$T/bin"
  cat > "$T/bin/msb" <<'SH'
#!/usr/bin/env bash
if [ "${1:-}" = --version ]; then echo "msb ${FAKE_MSB_VERSION-0.8.5}"; exit 0; fi
printf '%s\n' "$@" > "$FAKE_MSB_LOG"
if [ -n "${FAKE_MSB_RUN:-}" ]; then sh -c "$FAKE_MSB_RUN"; fi
exit "${FAKE_MSB_EXIT:-0}"
SH
  chmod +x "$T/bin/msb"
  export PATH="$T/bin:$PATH" FAKE_MSB_LOG="$T/msb.args"
  unset PIBOX_DRY_RUN PIBOX_LMSTUDIO_URL PIBOX_MAX_CONTEXT LM_STUDIO_API_KEY PIBOX_HISTORY PIBOX_HISTORY_DIR FAKE_MSB_RUN FAKE_MSB_VERSION PIBOX_MSB_VERSION_CHECK COLORTERM TERM_PROGRAM TERM_PROGRAM_VERSION LC_TERMINAL ANTHROPIC_API_KEY ANTHROPIC_OAUTH_TOKEN OPENAI_API_KEY OPENROUTER_API_KEY GEMINI_API_KEY BRAVE_API_KEY
  export PIBOX_AUTO_UPDATE=0 # tests that want it set it themselves
  cd "$HOME"
}

# Run pibox via the fake msb; args land in $FAKE_MSB_LOG.
pibox() { run "$PIBOX" "$@"; }
args() { cat "$FAKE_MSB_LOG"; }
# has A B: consecutive args A then B.
has() { args | grep -qxF -- "$1" && args | grep -A1 -xF -- "$1" | grep -qxF -- "$2"; }
lacks() { ! args | grep -qF -- "$1"; }
netrule() { args | grep -A1 -xF -- --net-rule | tail -n1; }

@test "default mounts, same-path agent dir, PI_CODING_AGENT_DIR" {
  pibox
  [ "$status" -eq 0 ]
  [ "$(args | head -n3)" = "$(printf 'run\n--pull\nnever')" ]
  has --mount-dir "$HOME/.pibox/agent:$HOME/.pibox/agent:rw"
  has --mount-dir "$HOME/agent-workspace:/shared:rw"
  has --mount-dir "$HOME/agent-memory:/memory:rw"
  has -e "PI_CODING_AGENT_DIR=$HOME/.pibox/agent"
  has --detach-keys "ctrl-^,ctrl-^"
  has -H pibox
  [ -d "$HOME/.pibox/agent" ] && [ -d "$HOME/agent-workspace" ] && [ -d "$HOME/agent-memory" ]
}

@test "config overrides, ~ expanded, cpus/ram/image/msb args" {
  cat > "$PIBOX_CONFIG" <<'C'
PIBOX_IMAGE=img:test
PIBOX_AGENT_DIR="~/agentdir"
PIBOX_CPUS=2
PIBOX_RAM=8G
PIBOX_MSB_ARGS=(--root-disk 16G)
C
  pibox
  has --mount-dir "$HOME/agentdir:$HOME/agentdir:rw"
  has -c 2
  has -m 8G
  has --root-disk 16G
  [ "$(args | tail -n2 | head -n1)" = "img:test" ]
}

@test "pi args passed after --" {
  pibox -p "say hi" --model x
  [ "$(args | tail -n6)" = "$(printf 'pibox:latest\n--\n-p\nsay hi\n--model\nx')" ]
}

@test "project mode on: cwd mounted at same path, workdir" {
  mkdir -p "$T/proj" && cd "$T/proj"
  pibox
  has --mount-dir "$T/proj:$T/proj:rw"
  has -w "$T/proj"
}

@test "project mode off in \$HOME (quietly), / and agent dir (with note)" {
  pibox
  has -w /shared
  lacks "$HOME:$HOME:rw"
  [[ "$output" != *"not mounting"* ]]
  cd /
  pibox
  has -w /shared
  lacks "/:/:rw"
  [[ "$output" == *"not mounting / (protected); working in /shared"* ]]
  mkdir -p "$HOME/.pibox/agent/sessions" && cd "$HOME/.pibox/agent/sessions"
  pibox
  has -w /shared
  lacks "sessions:"
}

# protected DIR: run pibox in DIR; expect no mount, -w /shared and the note.
protected() {
  mkdir -p "$1" && cd "$1"
  pibox
  [ "$status" -eq 0 ]
  has -w /shared
  ! args | grep -qxF -- "$1:$1:rw"
  [[ "$output" == *"not mounting $1 (protected)"* ]]
}

@test "protected cwd: ancestor of HOME, ~/.ssh, ~/.config/x, ~/Library/x" {
  protected "$T"
  protected "$HOME/.ssh"
  protected "$HOME/.config/x"
  protected "$HOME/Library/x"
  protected "$HOME/Library"
}

@test "protected cwd: agent dir configured outside HOME" {
  printf 'PIBOX_AGENT_DIR=%q\n' "$T/agents/pi" > "$PIBOX_CONFIG"
  protected "$T/agents/pi"
  protected "$T/agents/pi/sessions"
}

@test "protected cwd compared case-insensitively" {
  export HOME="$T/X/Home"
  mkdir -p "$HOME"
  protected "$T/x"
  protected "$T/X/home/.SSH"
  protected "$T/X/HOME/library/y"
}

@test "not protected: dirs merely sharing a prefix" {
  mkdir -p "$HOME/Libraryx" "$HOME/proj" && cd "$HOME/Libraryx"
  pibox
  has -w "$HOME/Libraryx"
  cd "$HOME/proj"
  pibox
  has --mount-dir "$HOME/proj:$HOME/proj:rw"
  [[ "$output" != *"not mounting"* ]]
}

@test "cwd with , : or ; falls back to /shared with a warning" {
  for d in "$T/a:b" "$T/a,b" "$T/a;b"; do
    mkdir -p "$d" && cd "$d"
    pibox
    [ "$status" -eq 0 ]
    has -w /shared
    lacks "$d"
    [[ "$output" == *"not mounting $d (contains , : or ;)"* ]]
  done
}

@test "agent dir, workspace, memory or extra mount with , : or ; dies" {
  mkdir -p "$T/x:y"
  for line in "PIBOX_AGENT_DIR=$T/a:b" "PIBOX_WORKSPACE=$T/a,b" "PIBOX_MEMORY_DIR=$T/a\;b" \
              "PIBOX_MOUNTS=($T/x:y)"; do
    echo "$line" > "$PIBOX_CONFIG"
    pibox
    [ "$status" -ne 0 ]
    [[ "$output" == *"must not contain"* ]]
    [ ! -e "$FAKE_MSB_LOG" ]
  done
}

@test "--no-project forces project mode off" {
  mkdir -p "$T/proj" && cd "$T/proj"
  pibox --no-project
  has -w /shared
  lacks "$T/proj"
}

@test "cwd == workspace: -w /shared, no duplicate mount" {
  mkdir -p "$HOME/agent-workspace/sub" && cd "$HOME/agent-workspace"
  pibox
  has -w /shared
  [ "$(args | grep -c agent-workspace)" -eq 1 ]
  cd sub
  pibox
  has -w /shared/sub
}

@test "BRAVE_API_KEY is forwarded by default when set" {
  export BRAVE_API_KEY=bsk-1
  pibox
  has -e BRAVE_API_KEY
  lacks bsk-1
}

@test "env forwarded by name only when set" {
  export OPENAI_API_KEY=sk-1 GEMINI_API_KEY="" COLORTERM=truecolor
  pibox
  has -e OPENAI_API_KEY
  has -e GEMINI_API_KEY
  has -e COLORTERM
  lacks ANTHROPIC_API_KEY
  lacks OPENROUTER_API_KEY
  lacks sk-1
}

@test "TERM forwarded with value" {
  TERM=xterm-kitty pibox
  has -e TERM=xterm-kitty
}

@test "net rule: host ports then allow@dns,allow@public" {
  [ "$(pibox; netrule)" = "allow@host:tcp:1234,allow@dns,allow@public" ]
  echo 'PIBOX_HOST_PORTS=(1234 8080)' > "$PIBOX_CONFIG"
  pibox
  [ "$(netrule)" = "allow@host:tcp:1234,allow@host:tcp:8080,allow@dns,allow@public" ]
  echo 'PIBOX_HOST_PORTS=()' > "$PIBOX_CONFIG"
  pibox
  [ "$(netrule)" = "allow@dns,allow@public" ]
}

@test "invalid host port dies without running msb" {
  for bad in abc 0 65536 "" -1; do
    printf 'PIBOX_HOST_PORTS=(1234 %q)\n' "$bad" > "$PIBOX_CONFIG"
    pibox
    [ "$status" -ne 0 ]
    [[ "$output" == *"invalid port"* ]]
    [ ! -e "$FAKE_MSB_LOG" ]
  done
}

@test "non-exported config vars are not forwarded" {
  printf 'MY_TOKEN=x\nPIBOX_ENV=(MY_TOKEN EXPORTED_ONE)\n' > "$PIBOX_CONFIG"
  EXPORTED_ONE=y pibox
  has -e EXPORTED_ONE
  lacks MY_TOKEN
}

@test "extra mounts: ro default, :rw honoured, ~ expanded" {
  mkdir -p "$T/ref" "$HOME/scratch" "$T/ro dir"
  printf 'PIBOX_MOUNTS=(%q "~/scratch:rw" %q)\n' "$T/ref" "$T/ro dir:ro" > "$PIBOX_CONFIG"
  pibox
  has --mount-dir "$T/ref:/mnt/ref:ro"
  has --mount-dir "$HOME/scratch:/mnt/scratch:rw"
  has --mount-dir "$T/ro dir:/mnt/ro dir:ro"
}

@test "missing extra mount errors without running msb" {
  printf 'PIBOX_MOUNTS=(%q)\n' "$T/missing" > "$PIBOX_CONFIG"
  pibox
  [ "$status" -ne 0 ]
  [[ "$output" == *"$T/missing"* ]]
  [ ! -e "$FAKE_MSB_LOG" ]
}

@test "shell uses --entrypoint bash" {
  pibox shell
  [ "$status" -eq 0 ]
  has --entrypoint bash
  [ "$(args | tail -n1)" = "pibox:latest" ]
  pibox shell -c "echo hi"
  [ "$(args | tail -n3 | head -n1)" = "--" ]
}

@test "exit code of msb is passed through" {
  FAKE_MSB_EXIT=42 pibox
  [ "$status" -eq 42 ]
}

@test "--dry-run prints one quoted arg per line and does not run msb" {
  mkdir -p "$T/my proj" && cd "$T/my proj"
  pibox --dry-run -p "a b"
  [ "$status" -eq 0 ]
  [ ! -e "$FAKE_MSB_LOG" ]
  [ "${lines[0]}" = msb ]
  [ "${lines[1]}" = run ]
  [[ "$output" == *"$(printf '%q' "$T/my proj:$T/my proj:rw")"* ]]
  [ "${lines[${#lines[@]}-1]}" = "a\\ b" ]
  PIBOX_DRY_RUN=1 run "$PIBOX" --no-project
  [ "${lines[0]}" = msb ]
  [ ! -e "$FAKE_MSB_LOG" ]
}

@test "init creates dirs, copies template and config, does not clobber" {
  tpl="$T/tpl"; mkdir -p "$tpl"
  echo new > "$tpl/AGENTS.md"; echo '{}' > "$tpl/models.json"
  mkdir -p "$HOME/.pibox/agent" && echo mine > "$HOME/.pibox/agent/AGENTS.md"
  PIBOX_TEMPLATE_DIR="$tpl" pibox init
  [ "$status" -eq 0 ]
  [ "$(cat "$HOME/.pibox/agent/AGENTS.md")" = mine ]
  [ "$(cat "$HOME/.pibox/agent/models.json")" = "{}" ]
  [ -d "$HOME/agent-workspace" ] && [ -d "$HOME/agent-memory" ]
  cmp "$PIBOX_CONFIG" "$BATS_TEST_DIRNAME/../config.example"
  echo "# custom" > "$PIBOX_CONFIG"
  PIBOX_TEMPLATE_DIR="$tpl" pibox init
  [ "$status" -eq 0 ]
  [ "$(cat "$PIBOX_CONFIG")" = "# custom" ]
  [ ! -e "$FAKE_MSB_LOG" ]
}

@test "init uses the repo's agent-template when run via a symlink" {
  [ -d "$BATS_TEST_DIRNAME/../agent-template" ] || skip "agent-template/ not present yet"
  ln -s "$PIBOX" "$T/bin/pibox-link"
  run "$T/bin/pibox-link" init
  [ "$status" -eq 0 ]
  for f in "$BATS_TEST_DIRNAME"/../agent-template/*; do [ -e "$HOME/.pibox/agent/$(basename "$f")" ]; done
}

@test "help" {
  pibox help
  [ "$status" -eq 0 ] && [[ "$output" == Usage:* ]]
  pibox -h
  [[ "$output" == Usage:* ]]
  [ ! -e "$FAKE_MSB_LOG" ]
}

@test "build uses docker then msb load" {
  cat > "$T/bin/docker" <<'SH'
#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_MSB_LOG.build"
SH
  printf '#!/usr/bin/env bash\necho "msb $* $(cat | wc -c)" >> "$FAKE_MSB_LOG.build"\n' > "$T/bin/msb"
  chmod +x "$T/bin/docker" "$T/bin/msb"
  pibox build
  [ "$status" -eq 0 ]
  grep -q '^docker build --platform linux/arm64 -t pibox:latest .*/image$' "$FAKE_MSB_LOG.build"
  grep -q '^docker save pibox:latest' "$FAKE_MSB_LOG.build"
  grep -q '^msb load' "$FAKE_MSB_LOG.build"
}

@test "update: adds/overwrites template subfolder files, never top-level ones" {
  tpl="$T/tpl"; mkdir -p "$tpl/extensions" "$HOME/.pibox/agent/extensions"
  echo new > "$tpl/extensions/a.ts"; echo v2 > "$tpl/extensions/b.ts"; echo tplmd > "$tpl/AGENTS.md"
  echo mine > "$HOME/.pibox/agent/AGENTS.md"; echo v1 > "$HOME/.pibox/agent/extensions/b.ts"
  echo keep > "$HOME/.pibox/agent/extensions/orca-x.ts"
  PIBOX_TEMPLATE_DIR="$tpl" pibox update
  [ "$status" -eq 0 ]
  [[ "$output" == *"added $HOME/.pibox/agent/extensions/a.ts"* ]]
  [[ "$output" == *"updated $HOME/.pibox/agent/extensions/b.ts"* ]]
  [ "$(cat "$HOME/.pibox/agent/extensions/b.ts")" = v2 ]
  [ "$(cat "$HOME/.pibox/agent/AGENTS.md")" = mine ]
  [ -e "$HOME/.pibox/agent/extensions/orca-x.ts" ]
  PIBOX_TEMPLATE_DIR="$tpl" pibox update
  [ "$output" = "up to date" ]
}

@test "update with the real template installs the subagent extension, agents and prompts" {
  pibox update
  [ "$status" -eq 0 ]
  A="$HOME/.pibox/agent"
  for f in extensions/subagent/index.ts extensions/subagent/agents.ts \
           agents/scout.md agents/planner.md agents/reviewer.md agents/worker.md \
           prompts/implement.md prompts/scout-and-plan.md prompts/implement-and-review.md; do
    [ -f "$A/$f" ]
  done
  # Base agents inherit the session's model; -sonnet/-haiku variants pin one.
  for t in scout planner reviewer worker; do
    ! grep -q '^model:' "$A/agents/$t.md"
    grep -qx 'model: anthropic/claude-sonnet-5-5' "$A/agents/$t-sonnet.md"
    grep -qx 'model: anthropic/claude-haiku-5-5' "$A/agents/$t-haiku.md"
    grep -qx "name: $t-haiku" "$A/agents/$t-haiku.md"
  done
  # A ": " inside an unquoted YAML value makes pi skip the agent.
  ! grep -E '^description: .*: ' "$A"/agents/*.md
}

@test "auto-update: launch syncs template files; PIBOX_AUTO_UPDATE=0 skips; session diff stays clean" {
  tpl="$T/tpl"; mkdir -p "$tpl/extensions"; echo v2 > "$tpl/extensions/a.ts"
  export PIBOX_TEMPLATE_DIR="$tpl" PIBOX_AUTO_UPDATE=1
  pibox
  [ "$status" -eq 0 ]
  [[ "$output" == *"pibox: added $HOME/.pibox/agent/extensions/a.ts"* ]]
  [[ "$output" != *"this session changed the agent dir"* ]]
  [ "$(cat "$HOME/.pibox/agent/extensions/a.ts")" = v2 ]
  echo v3 > "$tpl/extensions/a.ts"; echo 'PIBOX_AUTO_UPDATE=0' > "$PIBOX_CONFIG"
  pibox
  [ "$(cat "$HOME/.pibox/agent/extensions/a.ts")" = v2 ]
  rm "$PIBOX_CONFIG"
  PIBOX_DRY_RUN=1 pibox
  [ "$(cat "$HOME/.pibox/agent/extensions/a.ts")" = v2 ]
}

@test "models: /v1 fallback syncs ids, keeps settings, skips embeddings" {
  mkdir -p "$HOME/.pibox/agent"
  cat > "$HOME/.pibox/agent/models.json" <<'J'
{"providers":{"lmstudio":{"baseUrl":"http://host.microsandbox.internal:1234/v1","api":"openai-completions","apiKey":"lmstudio",
 "models":[{"id":"old-gone"},{"id":"qwen3","contextWindow":65536}]}},"other":1}
J
  # Older LM Studio: no /api/v0, only /v1/models.
  cat > "$T/bin/curl" <<'SH'
#!/usr/bin/env bash
echo "$@" >> "$FAKE_CURL_LOG"
case "$*" in *api/v0*) exit 22 ;; esac
echo '{"data":[{"id":"qwen3"},{"id":"gemma-4"},{"id":"text-embedding-nomic"}]}'
SH
  chmod +x "$T/bin/curl"
  export FAKE_CURL_LOG="$T/curl.args" PIBOX_LMSTUDIO_URL=http://127.0.0.1:9999
  pibox models
  [ "$status" -eq 0 ]
  [ "$output" = "$(printf 'lmstudio/qwen3  context: 65536\nlmstudio/gemma-4  context: pi default (128K)')" ]
  grep -q "http://127.0.0.1:9999/api/v0/models" "$FAKE_CURL_LOG"
  grep -q "http://127.0.0.1:9999/v1/models" "$FAKE_CURL_LOG"
  f="$HOME/.pibox/agent/models.json"
  [ "$(jq -c '.providers.lmstudio.models' "$f")" = '[{"id":"qwen3","contextWindow":65536},{"id":"gemma-4"}]' ]
  [ "$(jq -r '.providers.lmstudio.baseUrl' "$f")" = "http://host.microsandbox.internal:1234/v1" ]
  [ "$(jq '.other' "$f")" = 1 ]
  [ ! -e "$FAKE_MSB_LOG" ]
}

@test "models: /api/v0 records loaded context (capped), vision input, skips embeddings" {
  mkdir -p "$HOME/.pibox/agent"
  echo '{"providers":{"lmstudio":{"models":[{"id":"qwen4-35b-a3b-dflash2","contextWindow":32768,"maxTokens":4096}]}}}' \
    > "$HOME/.pibox/agent/models.json"
  # Real response shape from LM Studio on the Mac (2026-12-12).
  cat > "$T/bin/curl" <<'SH'
#!/usr/bin/env bash
cat <<'J'
{"data":[
 {"id":"qwen/qwen4-35b-a3b","type":"vlm","state":"loaded","max_context_length":1048576,"loaded_context_length":1048576},
 {"id":"qwen4-35b-a3b-dflash2","type":"llm","state":"not-loaded","max_context_length":1048576,"loaded_context_length":null},
 {"id":"small","type":"llm","state":"loaded","max_context_length":32768,"loaded_context_length":4096},
 {"id":"text-embedding-nomic-embed-text-v1.5","type":"embeddings","state":"not-loaded","max_context_length":2048,"loaded_context_length":null}]}
J
SH
  chmod +x "$T/bin/curl"
  pibox models
  [ "$status" -eq 0 ]
  f="$HOME/.pibox/agent/models.json"
  [ "$(jq -c '.providers.lmstudio.models' "$f")" = '[{"id":"qwen/qwen4-35b-a3b","contextWindow":131072,"input":["text","image"]},{"id":"qwen4-35b-a3b-dflash2","contextWindow":32768,"maxTokens":4096},{"id":"small","contextWindow":4096}]' ]
  [[ "$output" == *"lmstudio/qwen/qwen4-35b-a3b  context: 131072"* ]]
  [[ "$output" == *"lmstudio/qwen4-35b-a3b-dflash2  context: 32768  (not loaded; load it and rerun"* ]]
  [[ "$output" == *"lmstudio/small  context: 4096"* ]]
  [[ "$output" != *"embed"* ]]
  PIBOX_MAX_CONTEXT=1048576 pibox models
  [ "$(jq '.providers.lmstudio.models[0].contextWindow' "$f")" = 1048576 ]
  PIBOX_MAX_CONTEXT=lots pibox models
  [ "$status" -ne 0 ]
}

@test "models: fails cleanly without models.json or LM Studio" {
  pibox models
  [ "$status" -ne 0 ]
  [[ "$output" == *"pibox init"* ]]
  mkdir -p "$HOME/.pibox/agent" && echo '{}' > "$HOME/.pibox/agent/models.json"
  printf '#!/bin/sh\nexit 7\n' > "$T/bin/curl" && chmod +x "$T/bin/curl"
  pibox models
  [ "$status" -ne 0 ]
  [[ "$output" == *"not reachable"* ]]
  [ "$(cat "$HOME/.pibox/agent/models.json")" = "{}" ]
}

@test "ANTHROPIC_OAUTH_TOKEN forwarded by name when set" {
  ANTHROPIC_OAUTH_TOKEN=sk-ant-oat-secret pibox
  has -e ANTHROPIC_OAUTH_TOKEN
  lacks sk-ant-oat-secret
}

# History helpers: git log of the agent-dir history repo.
hlog() { git --git-dir="$HOME/.pibox/history.git" log --format=%s; }
hfiles() { git --git-dir="$HOME/.pibox/history.git" show --name-only --format= "${1:-HEAD}"; }

@test "history: session edits are committed separately and reported" {
  mkdir -p "$HOME/.pibox/agent" && echo base > "$HOME/.pibox/agent/AGENTS.md"
  A="$HOME/.pibox/agent"
  FAKE_MSB_RUN="echo planted > '$A/AGENTS.md'; mkdir -p '$A/extensions' '$A/sessions'; echo x > '$A/extensions/evil.ts'; echo s > '$A/sessions/s.jsonl'; echo t > '$A/auth.json'" pibox
  [ "$status" -eq 0 ]
  [[ "$output" == *"this session changed the agent dir"* ]]
  [[ "$output" == *"AGENTS.md"* ]] && [[ "$output" == *"extensions/evil.ts"* ]]
  [[ "$output" != *"auth.json"* ]] && [[ "$output" != *"sessions/"* ]]
  [ "$(hlog | wc -l)" -eq 2 ]
  [[ "$(hlog | head -n1)" == "session "* ]]
  [[ "$(hlog | tail -n1)" == "before session"* ]]
  [ "$(hfiles HEAD | sort | tr '\n' ' ')" = "AGENTS.md extensions/evil.ts " ]
  [ ! -e "$A/.git" ]
}

@test "history: edits between sessions land in the before-session snapshot" {
  mkdir -p "$HOME/.pibox/agent" && echo base > "$HOME/.pibox/agent/AGENTS.md"
  pibox
  [ "$(hlog | wc -l)" -eq 1 ]
  [[ "$output" != *"changed the agent dir"* ]]
  echo edited > "$HOME/.pibox/agent/AGENTS.md"
  pibox
  [ "$(hlog | wc -l)" -eq 2 ]
  [[ "$(hlog | head -n1)" == "before session"* ]]
  [[ "$output" != *"changed the agent dir"* ]]
}

@test "history: command shows the log; errors before any history" {
  pibox history
  [ "$status" -ne 0 ]
  mkdir -p "$HOME/.pibox/agent" && echo base > "$HOME/.pibox/agent/AGENTS.md"
  pibox
  pibox history
  [ "$status" -eq 0 ]
  [[ "$output" == *"AGENTS.md"* ]]
}

@test "history: PIBOX_HISTORY=0 and --dry-run make no snapshots; exit code kept" {
  mkdir -p "$HOME/.pibox/agent" && echo base > "$HOME/.pibox/agent/AGENTS.md"
  PIBOX_HISTORY=0 pibox
  [ ! -d "$HOME/.pibox/history.git" ]
  pibox --dry-run
  [ ! -d "$HOME/.pibox/history.git" ]
  FAKE_MSB_EXIT=5 FAKE_MSB_RUN="echo x > '$HOME/.pibox/agent/AGENTS.md'" pibox
  [ "$status" -eq 5 ]
  [[ "$output" == *"changed the agent dir"* ]]
}

@test "project mode: .git/hooks mounted read-only unless PIBOX_PROTECT_GIT=0 or no hooks dir" {
  mkdir -p "$T/proj/.git/hooks"
  cd "$T/proj"
  pibox
  has --mount-dir "$T/proj:$T/proj:rw"
  has --mount-dir "$T/proj/.git/hooks:$T/proj/.git/hooks:ro"
  # ro mount comes after the rw project mount
  [ "$(args | grep -nF -- "$T/proj:$T/proj:rw" | cut -d: -f1)" -lt "$(args | grep -nF -- ".git/hooks" | cut -d: -f1)" ]
  echo 'PIBOX_PROTECT_GIT=0' > "$PIBOX_CONFIG"
  pibox
  lacks ".git/hooks"
  rm "$PIBOX_CONFIG"; rmdir "$T/proj/.git/hooks"
  pibox
  lacks ".git/hooks"
}

@test "project mode: warns when a session changes .git/config or hooks" {
  mkdir -p "$T/proj/.git/hooks"; echo '[core]' > "$T/proj/.git/config"
  cd "$T/proj"
  pibox
  [[ "$output" != *".git/config"* ]]
  FAKE_MSB_RUN="echo 'fsmonitor = /x' >> '$T/proj/.git/config'" pibox
  [ "$status" -eq 0 ]
  [[ "$output" == *"changed $T/proj/.git/config or $T/proj/.git/hooks"* ]]
  FAKE_MSB_RUN="echo '#!/bin/sh' > '$T/proj/.git/hooks/pre-commit'" pibox
  [[ "$output" == *"changed $T/proj/.git/config or $T/proj/.git/hooks"* ]]
}

@test "history: git hooks and fsmonitor from user config or the agent dir never run" {
  mkdir -p "$HOME/.pibox/agent" "$T/hooks"
  echo base > "$HOME/.pibox/agent/AGENTS.md"
  printf '#!/bin/sh\ntouch "%s/hook-ran"\n' "$T" > "$T/hooks/pre-commit"
  printf '#!/bin/sh\ntouch "%s/fsmon-ran"\n' "$T" > "$T/fsmon"
  chmod +x "$T/hooks/pre-commit" "$T/fsmon"
  git config --file "$HOME/.gitconfig" core.hooksPath "$T/hooks"
  git config --file "$HOME/.gitconfig" core.fsmonitor "$T/fsmon"
  FAKE_MSB_RUN="echo x > '$HOME/.pibox/agent/new.md'" pibox
  [ "$status" -eq 0 ]
  [ "$(hlog | wc -l)" -eq 2 ]
  [ ! -e "$T/hook-ran" ] && [ ! -e "$T/fsmon-ran" ]
}

@test "mounts use resolved host paths; guest paths stay as configured" {
  mkdir -p "$T/real/ws" "$T/real/proj" "$T/real/extra"
  ln -s "$T/real" "$T/link"
  cat > "$PIBOX_CONFIG" <<C
PIBOX_WORKSPACE="$T/link/ws"
PIBOX_MOUNTS=("$T/link/extra")
C
  cd "$T/link/proj"
  pibox
  [ "$status" -eq 0 ]
  has --mount-dir "$T/real/ws:/shared:rw"
  has --mount-dir "$T/real/extra:/mnt/extra:ro"
  has --mount-dir "$T/real/proj:$T/link/proj:rw"
  has -w "$T/link/proj"
}

@test "terminal identity vars forwarded when set" {
  TERM_PROGRAM=ghostty pibox
  has -e TERM_PROGRAM
  lacks LC_TERMINAL
}

@test "msb version: silent on the tested series, warns otherwise, can be silenced" {
  pibox
  [[ "$output" != *"tested with msb"* ]]
  FAKE_MSB_VERSION=0.9.1 pibox
  [ "$status" -eq 0 ]
  [[ "$output" == *"msb 0.9.1 found; pibox is tested with msb 0.8.x"* ]]
  FAKE_MSB_VERSION= pibox
  [[ "$output" == *"could not read"* ]]
  FAKE_MSB_VERSION=0.9.1 PIBOX_MSB_VERSION_CHECK=0 pibox
  [[ "$output" != *"tested with msb"* ]]
  FAKE_MSB_VERSION=0.9.1 pibox --dry-run
  [[ "$output" != *"tested with msb"* ]]
}

@test "SIGHUP during the session still runs the after-session checks and keeps the exit code" {
  mkdir -p "$HOME/.pibox/agent" && echo base > "$HOME/.pibox/agent/AGENTS.md"
  FAKE_MSB_EXIT=3 FAKE_MSB_RUN="echo x > '$HOME/.pibox/agent/new.md'; kill -HUP \$(ps -o ppid= -p \$PPID | tr -d ' '); sleep 0.2" pibox
  [ "$status" -eq 3 ]
  [[ "$output" == *"this session changed the agent dir"* ]]
}

@test "git worktree: main checkout's .git dir mounted at the same path" {
  mkdir -p "$T/repo" && cd "$T/repo"
  git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
  git worktree add -q "$T/wt" -b feature
  cd "$T/wt"
  pibox
  [ "$status" -eq 0 ]
  has --mount-dir "$T/wt:$T/wt:rw"
  has --mount-dir "$T/repo/.git:$T/repo/.git:rw"
  has --mount-dir "$T/repo/.git/hooks:$T/repo/.git/hooks:ro"
  lacks "$T/repo:"
}

@test "plain git repo: no extra git dir mount" {
  mkdir -p "$T/repo" && cd "$T/repo" && git init -q
  pibox
  lacks "$T/repo/.git:$T/repo/.git:rw"
}

@test "git worktree: session changing the main .git config is reported" {
  mkdir -p "$T/repo" && cd "$T/repo"
  git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
  git worktree add -q "$T/wt" -b feature
  cd "$T/wt"
  FAKE_MSB_RUN="echo '[core] fsmonitor = evil' >> '$T/repo/.git/config'" pibox
  [[ "$output" == *"changed $T/repo/.git/config or $T/repo/.git/hooks"* ]]
}

@test "models: LM Studio API key goes to curl on stdin, never in argv; forwarded to VM" {
  mkdir -p "$HOME/.pibox/agent" && echo '{}' > "$HOME/.pibox/agent/models.json"
  cat > "$T/bin/curl" <<'SH'
#!/usr/bin/env bash
echo "ARGS $*" >> "$FAKE_CURL_LOG"
echo "STDIN $(cat)" >> "$FAKE_CURL_LOG"
echo '{"data":[{"id":"m","type":"llm","state":"loaded","loaded_context_length":8192}]}'
SH
  chmod +x "$T/bin/curl"
  export FAKE_CURL_LOG="$T/curl.log" LM_STUDIO_API_KEY=lms-secret
  pibox models
  [ "$status" -eq 0 ]
  grep -q "^STDIN Authorization: Bearer lms-secret$" "$FAKE_CURL_LOG"
  ! grep "^ARGS" "$FAKE_CURL_LOG" | grep -q lms-secret
  pibox
  has -e LM_STUDIO_API_KEY
  lacks lms-secret
}

@test "agent template: LM Studio apiKey falls back to a dummy key" {
  run sh -c "unset LM_STUDIO_API_KEY; $(jq -r '.providers.lmstudio.apiKey | ltrimstr("!")' "$BATS_TEST_DIRNAME/../agent-template/models.json")"
  [ "$output" = lm-studio ]
  run env LM_STUDIO_API_KEY=k sh -c "$(jq -r '.providers.lmstudio.apiKey | ltrimstr("!")' "$BATS_TEST_DIRNAME/../agent-template/models.json")"
  [ "$output" = k ]
}

@test "PIBOX_ENV in config adds to the built-in key list instead of replacing it" {
  printf 'PIBOX_ENV=(MY_TOKEN)\n' > "$PIBOX_CONFIG"
  export MY_TOKEN=x LM_STUDIO_API_KEY=y
  pibox
  has -e MY_TOKEN
  has -e LM_STUDIO_API_KEY
}
