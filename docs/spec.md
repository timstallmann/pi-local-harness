---
created: 2026-12-11
status: v1 implementation spec
---

# pibox v1 spec

Everything here is small on purpose. If something needs more than a few lines,
stop and reconsider. See `design.md` for rationale, `microsandbox.md` and
`orca.md` for tool details.

## Repo layout

```
pibox                      # launcher (bash; keep it readable, bash 3.2, shellcheck-clean)
config.example             # sourced bash config, copied to ~/.config/pibox/config
image/Dockerfile           # node:24-bookworm-slim + tools + pi (pinned)
image/pibox-entry          # guest entrypoint: optional Orca hook relay, then exec pi
agent-template/AGENTS.md   # shared instructions + memory conventions
agent-template/models.json # LM Studio provider
agent-template/settings.json
test/pibox.bats            # dry-run tests of the launcher (fake msb)
test/integration.sh        # docker-based test of image + agent template
README.md
```

## Host config (`~/.config/pibox/config`, bash, sourced)

```bash
PIBOX_IMAGE="pibox:latest"
PIBOX_AGENT_DIR="$HOME/.pibox/agent"      # Pi agent dir (sessions, AGENTS.md, models.json)
PIBOX_WORKSPACE="$HOME/agent-workspace"   # -> /shared
PIBOX_MEMORY_DIR="$HOME/agent-memory"     # -> /memory
PIBOX_MOUNTS=()                           # "HOSTPATH[:ro|rw]" -> /mnt/<basename>; default ro
PIBOX_ENV=()   # extra names; always passed too (when exported): LM_STUDIO_API_KEY
               # ANTHROPIC_API_KEY ANTHROPIC_OAUTH_TOKEN OPENAI_API_KEY OPENROUTER_API_KEY GEMINI_API_KEY
PIBOX_ORCA_HOOKS=1                        # 0: no Orca hook port/token in the VM
PIBOX_PROTECT_GIT=1                       # project mode: mount .git/hooks read-only
PIBOX_HISTORY=1                           # snapshot the agent dir around sessions
PIBOX_HISTORY_DIR="$HOME/.pibox/history.git"
PIBOX_MSB_VERSION_CHECK=1                 # env only: 0 silences the msb version warning
PIBOX_HOST_PORTS=(1234)                   # host 127.0.0.1 ports the guest may reach (LM Studio)
PIBOX_CPUS=4
PIBOX_RAM=4G
PIBOX_MSB_ARGS=()                         # extra raw msb run args
```

Config path overridable with `PIBOX_CONFIG`. Missing config → built-in defaults above.

## Commands

- `pibox [pi args...]` — run pi in a fresh ephemeral sandbox (default command).
- `pibox shell` — bash in a fresh sandbox with the same mounts (debugging).
- `pibox init` — create the host dirs; copy `agent-template/*` into
  `PIBOX_AGENT_DIR` without overwriting existing files; copy `config.example`
  to the config path if absent.
- `pibox build` — `docker build --platform linux/arm64 -t $PIBOX_IMAGE image/`
  then `docker save $PIBOX_IMAGE | msb load` (also allow `container` instead
  of docker if docker is missing: `container build` + `container image save`
  + `msb load --input`).
- `pibox models` — query LM Studio on the host (`PIBOX_LMSTUDIO_URL`, default
  `http://127.0.0.1:1234`) and replace the `lmstudio` model list in the agent
  dir's `models.json`, keeping per-model settings; skips embedding models.
- `pibox history [git log args]` — log of agent-dir changes.
- **Agent-dir history:** before and after each run, commit the agent dir into
  a git dir outside it (`PIBOX_HISTORY_DIR`, default
  `~/.pibox/history.git`, never mounted). Exclude sessions, `auth.json`,
  `oauth.json`, locks, caches, installed packages and logs. After a session,
  list changed files on stderr. `PIBOX_HISTORY=0` disables. pibox stays
  running during the session (no `exec`) so it can take the second snapshot.
- `--dry-run` as the first arg (or `PIBOX_DRY_RUN=1`): print the `msb run`
  command (one arg per line, shell-quoted) instead of executing it.

## msb run construction

```
msb run --pull never -c $PIBOX_CPUS -m $PIBOX_RAM \
  --detach-keys "ctrl-^,ctrl-^" -H pibox \
  --mount-dir "$PIBOX_AGENT_DIR:$PIBOX_AGENT_DIR:rw" \
  --mount-dir "$PIBOX_WORKSPACE:/shared:rw" \
  --mount-dir "$PIBOX_MEMORY_DIR:/memory:rw" \
  [--mount-dir "<extra>:/mnt/<basename>:<ro|rw>" ...] \
  [--mount-dir "$PWD:$PWD:rw" -w "$PWD"]       # project mode, see below
  [-w /shared]                                  # otherwise
  -e PI_CODING_AGENT_DIR=$PIBOX_AGENT_DIR \
  -e TERM=$TERM [-e COLORTERM] \
  [-e NAME ... for each PIBOX_ENV name that is set on the host]   # bare -e errors if unset
  [-e ORCA_... see Orca section] \
  --net-rule "allow@host:tcp:<p>,...,allow@dns,allow@public" \
  [PIBOX_MSB_ARGS...] \
  $PIBOX_IMAGE -- [pi args...]
```

- The agent dir is mounted at the **same absolute path** and
  `PI_CODING_AGENT_DIR` points there, so session file paths are valid on the
  host too (needed by Orca resume/history).
- **Project mode:** mount `$PWD` at the same absolute path rw and use it as
  workdir, unless it is protected: `/`, `$HOME`, an ancestor of `$HOME`,
  `~/Library/**`, any dot-dir in `$HOME` (`~/.ssh`, `~/.pibox`, …), or the
  agent dir (compared case-insensitively). Protected or `--no-project` →
  `-w /shared`. Inside `PIBOX_WORKSPACE` → `-w /shared/<rel>`, no extra mount.
  Paths containing `,` `:` `;` can't be mounted by msb: warn and fall back.
- **Project-mode safety:** with `PIBOX_PROTECT_GIT=1` (default) and a
  `.git/hooks` dir, add `--mount-dir "<proj>/.git/hooks:$PWD/.git/hooks:ro"`
  after the project mount. `.git/config` can't be mounted separately, so
  pibox fingerprints `.git/config` and `.git/hooks` before and after the
  session and warns on stderr if they changed.
- **History git** runs with `core.hooksPath=/dev/null` and `core.fsmonitor=false`.
- **msb version:** `msb --version` is checked before a run; outside the tested
  series (`MSB_TESTED` in `pibox`, 0.8) pibox warns but continues.
- **Signals:** HUP and INT are trapped while msb runs so the after-session
  steps still happen. SIGTERM sent to pibox alone is not handled.
- Ports (`PIBOX_HOST_PORTS`, `ORCA_AGENT_HOOK_PORT`) must be 1–65535.
- Env vars are forwarded only if exported on the host.
- Always include `allow@dns,allow@public` in `--net-rule` (any rule replaces defaults).
- Missing host dirs for workspace/memory/agent dir: create them (mkdir -p). Missing
  extra mount → error.
- Image ENTRYPOINT is `pibox-entry`, which execs `pi`, so args after `--` go to pi.
  `pibox shell` uses `--entrypoint bash`.
- Exit code of msb is the exit code of pibox.
- macOS bash is 3.2: no associative arrays, no `mapfile`, no `${var,,}`.
  Must pass shellcheck.

## Orca integration (terminal mode)

Always forward, when set: `ORCA_PANE_KEY ORCA_TAB_ID ORCA_WORKTREE_ID
ORCA_AGENT_LAUNCH_TOKEN ORCA_PI_PREFILL ORCA_PI_SOURCE_AGENT_DIR`.

If `ORCA_AGENT_HOOK_PORT` is set and valid and `PIBOX_ORCA_HOOKS=1` (default):

- forward every `ORCA_AGENT_HOOK_*` variable **except
  `ORCA_AGENT_HOOK_ENDPOINT`**;
- add `allow@host:tcp:$ORCA_AGENT_HOOK_PORT` to the net rule.

The endpoint file is deliberately not mounted: its directory holds every
Orca pane's status data, and the extension falls back to env without it.

Guest side, `pibox-entry`: if `ORCA_AGENT_HOOK_PORT` is set, start
`socat TCP-LISTEN:$PORT,bind=127.0.0.1,fork,reuseaddr TCP:host.microsandbox.internal:$PORT`
in the background, then `exec pi "$@"`. Orca's extension hardcodes
`http://127.0.0.1:$PORT`, which this relay carries to the host.

Without the hook port, Orca still gets coarse status from pi's terminal title
(needs only `ORCA_PANE_KEY`).

Known v1 limits: Orca restart changes the hook port (restart the pane);
structured-chat (`--mode rpc`) mode is not supported yet.

## Image

`node:24-bookworm-slim`; apt: `bash ca-certificates git ripgrep socat curl
python3 less procps openssh-client jq`; `npm install -g --ignore-scripts
@earendil-works/pi-coding-agent@${PI_VERSION}` (ARG, pinned to a concrete
version, currently 1.9.1). Runs as root. `ENTRYPOINT ["/usr/local/bin/pibox-entry"]`.
Set `PI_TELEMETRY=0`? only if verified to exist; otherwise skip.

## Agent template

- `models.json`: provider `lmstudio`, `baseUrl`
  `http://host.microsandbox.internal:1234/v1`, `api: "openai-completions"`,
  dummy apiKey, one placeholder model with a clear id the user will replace.
  Must validate against pi's schema (pi loads it without error).
- `settings.json`: default `anthropic/claude-sonnet-5-5`; `enabledModels`
  cycles Claude Sonnet/Opus/Haiku 5.5 and `lmstudio/*`.
- `AGENTS.md`: short. Environment facts (you are in an isolated VM, root, the
  mounts and their purpose, host unreachable except LM Studio), the shared
  workspace convention (`/shared`), and memory conventions:
  read `/memory/index.md` at session start; one note per topic under
  `/memory/topics/`; dated session notes under `/memory/sessions/`; only
  append to `index.md`; never store secrets; frontmatter + YYYY-MM-DD dates
  (compatible with an Obsidian vault). Keep the whole file under ~60 lines.

## Tests (runnable in a Linux CI box without KVM)

- `shellcheck pibox image/pibox-entry test/integration.sh`
- `bats test/` — fake `msb` on PATH (or `--dry-run`) asserts the constructed
  args: mounts, same-path agent dir, project mode on/off, env forwarding
  only for exported vars, Orca vars + port (no endpoint), protected cwds,
  bad ports and path characters, net-rule always has
  `allow@dns,allow@public`, extra mounts ro default, `init` doesn't clobber.
- `test/integration.sh` — builds the image for the native arch with Docker,
  starts a tiny stub OpenAI-compatible server (python) on the docker host,
  runs the image with `--add-host host.microsandbox.internal:host-gateway`,
  agent dir from the template, and `pi -p "say hi" --model lmstudio/<id>`;
  asserts the stub got a chat request whose system prompt contains a marker
  from AGENTS.md, and that pi printed the stub's reply. Also asserts the
  socat relay: with `ORCA_AGENT_HOOK_PORT` set and a stub hook server on the
  host, `curl 127.0.0.1:$PORT` inside the container reaches it.
