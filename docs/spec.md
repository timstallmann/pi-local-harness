---
created: 2026-12-11
status: v1 implementation spec
---

# pibox v1 spec

Everything here is small on purpose. If something needs more than a few lines,
stop and reconsider. See `design.md` for rationale, and `microsandbox.md` for tool details.

## Repo layout

```
pibox                      # launcher (bash; keep it readable, bash 3.2, shellcheck-clean)
config.example             # sourced bash config, copied to ~/.config/pibox/config
image/Dockerfile           # node:24-bookworm-slim + tools + pi (pinned)
image/pibox-entry          # guest entrypoint: exec pi
image/web/package.json     # npm deps for the web extension (+ lockfile), installed to /opt/pibox-web
agent-template/AGENTS.md   # shared instructions + memory conventions
agent-template/models.json # LM Studio provider
agent-template/settings.json
agent-template/extensions/pibox-title.ts  # terminal tab title: session topic + working marker
agent-template/extensions/subagent/       # pi's subagent example extension, verbatim from the pinned pi
agent-template/extensions/web/            # web_fetch, web_search, browser tools (headless Chromium)
agent-template/agents/     # starter subagents (scout, planner, reviewer, worker; each also -sonnet, -haiku)
agent-template/prompts/    # subagent workflow prompts (/implement, /scout-and-plan, /implement-and-review)
test/pibox.bats            # dry-run tests of the launcher (fake msb)
test/integration.sh        # docker-based test of image + agent template
test/web-smoke.mjs         # offline checks of the web extension (runs in the image)
test/typecheck.sh          # strict tsc of agent-template/extensions (test/tsconfig.extensions.json)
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
               # ANTHROPIC_API_KEY ANTHROPIC_OAUTH_TOKEN OPENAI_API_KEY OPENROUTER_API_KEY GEMINI_API_KEY BRAVE_API_KEY
PIBOX_AUTO_UPDATE=1                        # sync template subfolders (extensions/...) into the agent dir each launch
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
  --net-rule "allow@host:tcp:<p>,...,allow@dns,allow@public" \
  [PIBOX_MSB_ARGS...] \
  $PIBOX_IMAGE -- [pi args...]
```

- The agent dir is mounted at the **same absolute path** and
  `PI_CODING_AGENT_DIR` points there, so session file paths are valid on the
  host too (so resume/history work on both sides).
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
- Ports (`PIBOX_HOST_PORTS`) must be 1–65535.
- Env vars are forwarded only if exported on the host.
- Always include `allow@dns,allow@public` in `--net-rule` (any rule replaces defaults).
- Missing host dirs for workspace/memory/agent dir: create them (mkdir -p). Missing
  extra mount → error.
- Image ENTRYPOINT is `pibox-entry`, which execs `pi`, so args after `--` go to pi.
  `pibox shell` uses `--entrypoint bash`.
- Exit code of msb is the exit code of pibox.
- macOS bash is 3.2: no associative arrays, no `mapfile`, no `${var,,}`.
  Must pass shellcheck.

## Terminal tabs

Pi itself sets the terminal title (`π - <session name> - <project>`), which
any tabbed terminal shows; the title passes through the VM's PTY unchanged.
`agent-template/extensions/pibox-title.ts` names unnamed sessions (first
words of the prompt, then an LLM-written topic, rechecked for drift every few prompts; a user-set name is never overwritten) and adds a working/finished marker. No launcher support needed.

## Image

`node:24-bookworm-slim`; apt: `bash ca-certificates git ripgrep curl
python3 less procps openssh-client jq poppler-utils`; `/opt/pibox-web`
(`npm ci --omit=dev` from `image/web/`: playwright-core, jsdom, readability,
turndown) plus Chromium headless shell via `playwright-core install
--with-deps --only-shell chromium`, `PLAYWRIGHT_BROWSERS_PATH=/opt/pibox-web/browsers`
(placed before the pi install so pi bumps keep the layer); `npm install -g --ignore-scripts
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
- `extensions/subagent/{index,agents}.ts`: byte-for-byte copies of
  `examples/extensions/subagent/` from the image's pi package (registers the
  `subagent` tool; each subagent is a child `pi --mode json -p --no-session`
  in the same VM, inheriting `PI_CODING_AGENT_DIR`). Recopy when bumping
  `PI_VERSION`; `test/integration.sh` fails while they differ.
- `agents/<type>.md` (scout, planner, reviewer, worker): pi's sample agents
  with the `model:` line removed, so they use the dispatching session's model
  (a local-model session stays local). `agents/<type>-sonnet.md` and
  `<type>-haiku.md`: the same prompt and tools with `model:
  anthropic/claude-{sonnet,haiku}-5-5`; the descriptions say when to pick each,
  so the main model chooses a model by choosing an agent (the tool has no
  model parameter). `prompts/*.md`: pi's sample workflow prompts, unchanged.
  Both are synced like `extensions/`, so they are pibox-owned: users add
  their own agents under other names.

## Tests (runnable in a Linux CI box without KVM)

- `shellcheck pibox image/pibox-entry test/integration.sh test/typecheck.sh`
- `test/typecheck.sh` — strict `tsc --noEmit` of `agent-template/extensions/**/*.ts`
  against the type declarations of pi at the image's `PI_VERSION` (CI installs
  it with npm); the tsconfig lives in `test/` so `pibox update` never syncs it.
- `bats test/` — fake `msb` on PATH (or `--dry-run`) asserts the constructed
  args: mounts, same-path agent dir, project mode on/off, env forwarding
  only for exported vars, protected cwds,
  bad ports and path characters, net-rule always has
  `allow@dns,allow@public`, extra mounts ro default, `init` doesn't clobber.
- `test/integration.sh` — builds the image for the native arch with Docker,
  starts a tiny stub OpenAI-compatible server (python) on the docker host,
  runs the image with `--add-host host.microsandbox.internal:host-gateway`,
  agent dir from the template, and `pi -p "say hi" --model lmstudio/<id>`;
  asserts the stub got a chat request whose system prompt contains a marker
  from AGENTS.md, and that pi printed the stub's reply. Then checks the
  vendored subagent extension equals the image's copy, and runs
  `pi -p run-subagent-test`: the stub answers with a `subagent` tool call
  (worker agent), the child pi's request must carry the worker prompt and
  task, and the parent must print the child's reply. Last, checks that
  `/opt/pibox-web`, `pdftotext` and a headless Chromium launch work (offline).
  Web tools: the first chat request must offer `web_fetch`, `web_search` and
  `browser`; `pi -p run-web-test` gets a `web_fetch` `render: browser` call
  for a page the stub serves, the tool result sent back must hold that page
  as markdown (heading and link), and pi must exit 0 within 90s (Chromium must
  not keep print mode alive). Then `test/web-smoke.mjs` runs in the image: it
  loads the extension via jiti with pi's aliases and checks HTML to markdown,
  `render: browser`, `normalizeUrl`, browser open/type/click on a local form,
  stale refs, images from `web_fetch` saved to a file (never inline),
  full-page screenshots (whole page on disk, top 1280x2000 inline), and no
  tools when `/opt/pibox-web` is missing.
  `PIBOX_TEST_LOCAL=1` runs all of this without Docker on a machine that is
  the image (a pibox VM), with the stubs on 127.0.0.1.
