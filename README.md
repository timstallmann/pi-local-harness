# pibox

Run the [Pi coding agent](https://github.com/earendil-works/pi) in a fresh,
throwaway microVM on your Mac, one VM per session. The VM boundary comes from
[microsandbox](https://github.com/superradcompany/microsandbox). pibox itself
is one short bash script plus a Pi config folder.

- **Isolation:** each session is its own VM. Pi runs as root inside it.
- **Network:** open internet. Your Mac and your local network are blocked
  (IPv4 and IPv6), except LM Studio. The blocking happens on the Mac side, so
  nothing inside the VM can undo it.
- **Shared folders:** a workspace, a memory folder and any extra folders you
  list are shared live with every session.
- **Models:** Claude (subscription sign-in or API key), local models in
  LM Studio, and any other provider Pi supports.
- **Terminal tabs:** one terminal tab per session; see
  [Terminal tabs](#terminal-tabs).

## Requirements

- Apple Silicon Mac. The smoke test (`test/mac-smoke.sh`) passes on macOS 27
  with microsandbox 0.8.5; pibox warns on other msb series, which are untested.
- [microsandbox](https://github.com/superradcompany/microsandbox):
  `brew install superradcompany/tap/microsandbox` (check with `msb doctor`).
- Docker or Apple's `container` tool, to build the image.
- `jq` and `curl`, for `pibox models`. Both come with recent macOS.

## Setup

```bash
git clone https://github.com/timstallmann/pi-local-harness ~/src/pi-local-harness
```

```bash
ln -s ~/src/pi-local-harness/pibox ~/.local/bin/pibox
```

```bash
pibox build
```

```bash
pibox init
```

`pibox build` builds the image and loads it into microsandbox. `pibox init`
creates your folders and copies in the Pi config without overwriting anything:

| On your Mac | In the VM | What it is |
|---|---|---|
| `~/.config/pibox/config` | | pibox settings: folders, API keys to pass in, resources |
| `~/.pibox/agent/` | same path | Pi's config folder: `AGENTS.md`, `models.json`, `settings.json`, sign-ins, sessions |
| `~/agent-workspace/` | `/shared` | shared workspace for you and the agents |
| `~/agent-memory/` | `/memory` | long-term memory as markdown (can be an Obsidian vault folder) |

Edit `~/.config/pibox/config` to change any of these paths or add extra folders.

### Local models (LM Studio)

Start LM Studio's server (it can stay on localhost), load your models, then:

```bash
pibox models
```

This writes LM Studio's current models into `~/.pibox/agent/models.json`.
For each loaded model it records the context length LM Studio loaded it
with, capped at 128K (`PIBOX_MAX_CONTEXT` changes the cap), so Pi compacts
long sessions before LM Studio runs out of room. Vision models get image
input. Run it again whenever you add a model or change a context length.
Other settings you add to a model by hand are kept.

Load models with a generous context length (32K or more). With a small one,
LM Studio silently drops the middle of the conversation, and the model
forgets what it has read.

If you turned on LM Studio's API key requirement, export the key as
`LM_STUDIO_API_KEY` in your shell. pibox passes it into the VM, Pi sends
it, and `pibox models` uses it too. Without it, Pi sends a dummy key.

### Claude

Sign in once with your Claude subscription. Pi prints a link: open it in your
browser, then paste the code back into the terminal:

```bash
pibox auth login anthropic --no-browser
```

The sign-in is saved in `~/.pibox/agent/auth.json` and used by every session.
Alternatives: set `ANTHROPIC_API_KEY`, or set `ANTHROPIC_OAUTH_TOKEN` to a
`claude setup-token` token, in your shell. pibox passes both into the VM.

Note: Anthropic's terms restrict using Claude.ai sign-in in third-party
tools, and Pi warns that such usage may be billed as extra usage. An API key
avoids both.

### Other providers

Export the provider's key in your shell. pibox always passes
`LM_STUDIO_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_OAUTH_TOKEN`,
`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY` and `BRAVE_API_KEY` (for web search) when they are
exported. Add any other key's name to `PIBOX_ENV` in your config. Or sign in with `pibox auth login <provider> --no-browser`.

## Use

```bash
pibox
```

Starts Pi in a new VM. Started from a project folder, pibox shares that folder
with the VM and Pi works in it. Otherwise Pi works in `/shared`: from your
home folder, with `--no-project`, and from protected folders that are never
shared (anything containing your home folder, `~/Library`, and dot-folders
like `~/.ssh`). The VM is deleted when Pi exits;
anything outside the shared folders goes with it.

- Arguments go to Pi, e.g. `pibox --model lmstudio/qwen3` or `pibox -p "summarise /shared/notes.md"`.
- `Ctrl+P` switches models. The list is `enabledModels` in `~/.pibox/agent/settings.json`.
- `pibox shell` opens bash in a fresh VM with the same folders, for debugging.
- `pibox --dry-run` prints the `msb` command instead of running it.
- `pibox history` lists changes to the Pi config folder (`pibox history -p` shows diffs). See below.

### Shared instructions and memory

`~/.pibox/agent/AGENTS.md` is loaded into every session: it describes the
VM, the shared folders and how to use memory. Edit it freely. Projects can add
their own `AGENTS.md`, which Pi loads as well.

Memory is plain markdown in `/memory`: an append-only `index.md`, one note
per topic under `topics/`, and one note per session under `sessions/`, with
frontmatter and `[[wikilinks]]` so it works as an Obsidian vault.

## Terminal tabs

Use any terminal with tabs that show the title Pi sets, e.g. Ghostty or
iTerm2 (Cmd-1..9 / Cmd-Shift-[ ] to switch). Run `pibox` in each tab. Pi sets
the title to `π - <session name> - <project>`; `/name` or `--name` sets the
name.

`agent-template/extensions/pibox-title.ts` improves on that: it names an
unnamed session after your first prompt (first words at once, then a short
LLM-written topic from Haiku, or the session's own model if it isn't an
Anthropic one) and puts the topic first, with a working (⠋) / finished (●)
marker. It rechecks the topic on the 3rd prompt and every 5th after, and
retitles if the session has drifted; a name you set with `/name` (or a
resumed session's existing name) is never changed. `PIBOX_TITLE_MODEL=provider/id` picks another model, `off` skips the
call; add it to `PIBOX_ENV` in your pibox config to pass it into the VM. `pibox init` copies it only into a fresh
agent dir. Run `pibox update` (or just launch: `PIBOX_AUTO_UPDATE=1` is the
default) to copy new or changed files from the template's subfolders such as
`extensions/` into `~/.pibox/agent`. That overwrites local edits to those
files (recoverable via `pibox history -p`); top-level files like `AGENTS.md`
are never touched. Set `PIBOX_AUTO_UPDATE=0` to only update on request.

## Subagents

The template includes Pi's own subagent extension (`agent-template/extensions/subagent/`,
copied unchanged from the `examples/` of the pinned Pi version). It gives Pi a
`subagent` tool that hands a task to another agent with a fresh context window,
one agent at a time, several in parallel (up to 8, 4 at once), or as a chain.
Each subagent is a separate `pi` process in the same VM, so it has the same
shared folders and network rules as the session.

- Agents live in `~/.pibox/agent/agents/`: `scout` (quick code search),
  `planner` (writes a plan, changes nothing), `reviewer` (reviews code, only
  reads) and `worker` (can do anything). Ask for them by name: "use scout to
  find the auth code", "run two scouts in parallel...".
- Workflow commands in `~/.pibox/agent/prompts/`: `/implement <task>`
  (scout, then planner, then worker), `/scout-and-plan <task>`,
  `/implement-and-review <task>`.
- Each agent comes in three versions: `scout` uses the session's own
  model, `scout-sonnet` runs on Claude Sonnet 5.5, `scout-haiku` on Claude
  Haiku 5.5 (same for `planner`, `reviewer`, `worker`). The descriptions tell
  the main model when to use which (Haiku for simple, well-defined tasks,
  Sonnet for most, the session model when a task needs the strongest), so it
  picks a model by picking an agent. You can also ask: "use scout-haiku to...".
- The `-sonnet` and `-haiku` agents always call Anthropic, even from a
  session on a local model; use the base agents (or say so) to stay local.
  The workflow commands use the base agents.
- To pin another model or change a prompt, copy an agent to a new file with
  a new `name:` (e.g. `agents/scout-qwen.md` with
  `model: lmstudio/<model-id>`). pibox overwrites its own `agents/` and
  `prompts/` files on update, the same way it does `extensions/`.
- Agents in a project's `.pi/agents/` are ignored unless you ask for them,
  and Pi asks for confirmation before it runs them, because they are prompts
  that come with the repository.
- Each subagent's tokens are shown in its tool result but are not added to
  the session's cost total.

Existing setups get these files on the next launch (or `pibox update`).
To turn it off, add `"extensions": ["-extensions/subagent/index.ts"]` to
`~/.pibox/agent/settings.json`. (Deleting the folder doesn't last: auto-update
puts it back on the next launch.)

## Web browsing

The template includes a `web` extension (`agent-template/extensions/web/`)
with three tools:

- `web_fetch`: fetches a URL and returns readable markdown. It tries a plain
  HTTP fetch first and falls back to headless Chromium for pages that need
  JavaScript. PDFs are converted with `pdftotext`. Images and other files
  are saved under `/tmp/pibox-web/`; the model opens images with `read`.
- `web_search`: searches the web. With `BRAVE_API_KEY` set (optional; get a
  key for the [Brave Search API](https://brave.com/search/api/)) it uses
  Brave. Without a key it scrapes Bing in headless Chromium, which may break
  or get rate-limited; DuckDuckGo HTML is the last resort. `BRAVE_API_KEY` is
  passed into the VM like the other keys when it is exported.
- `browser`: an interactive headless Chromium (open, snapshot, click, type,
  select, press, scroll, back, find, text, screenshot, close). Elements get
  numbered refs that the other actions use. Screenshots go to vision models
  inline; a full-page screenshot is saved whole, and only its top 2000px are
  shown inline.

The browser runs inside the VM, so it follows the network policy: internet
yes, your Mac and LAN no. There is no persistent profile: cookies and logins
vanish when the session ends. Don't log in to sites with real credentials.

The image is about 400-500 MB bigger (Chromium and its libraries). Run
`pibox build` after updating; `pibox update` (or auto-update) only syncs the
extension source. With an older image the tools report missing dependencies.

## Security model

- **The boundary is the microVM.** Pi can do anything inside it, including
  installing packages and running code from the internet.
- **What Pi can change on your Mac:** the shared folders. That includes the
  project folder, read-write, so use git. It also includes the Pi config
  folder, which holds sign-in tokens, `AGENTS.md`, settings and
  add-ons. A compromised session could change these, and the change would
  carry into later sessions. Pi needs this folder writable to save sessions
  and refresh sign-ins. Don't run Pi directly on your Mac with this folder.
- **Config history:** pibox commits the Pi config folder before and after
  every session. The history is kept in `~/.pibox/history.git`, which no VM
  can reach. When a session changes anything (instructions, settings,
  models, add-ons), pibox lists the files as Pi exits. `pibox history -p`
  shows exactly what changed. Session logs and sign-in tokens aren't tracked.
  With several sessions running at once, one session's snapshot can include
  another's changes. If pibox is killed before it can snapshot, the next
  session's "before" snapshot records the changes instead.
- **Project folders can carry code onto your Mac.** Anything in a shared
  folder that you later run on the Mac is a way out of the VM: `.git/config`
  (`core.hooksPath`, `core.fsmonitor`, aliases), `.envrc`, `package.json`
  scripts, `Makefile`, editor task files and so on. pibox mounts the
  project's `.git/hooks` read-only (`PIBOX_PROTECT_GIT=0` turns that off) and
  warns when a session changes `.git/config` or the hooks. It cannot protect
  the rest, so review a session's changes (`git diff`, `git config --local -l`)
  before running git, npm or make on the Mac.
- **Git worktrees share the main checkout's `.git`.** In a worktree,
  `.git` is a file pointing at the main checkout's `.git` folder.
  pibox shares that folder too, at the same path, so git works in the VM. The
  hooks protection and the config warning apply to it as well. The rest of
  the main checkout is not shared.
- **API keys you pass in** are visible inside the VM.
- **The saved Claude sign-in is readable by the VM too.** `auth.json` holds a
  refresh token, so a compromised session with internet access can copy it and
  keep using your account after the VM is gone. An API key with a spend limit
  is the lower-risk choice. If you suspect a leak, sign out in your Claude
  account settings and run `pibox auth login anthropic --no-browser` again.
- **Network:** everything on your Mac is blocked except LM Studio's port.
  Your local network is blocked too.

## Known limits

- Symlinks created inside the VM in shared folders may be stored as plain
  files on the Mac (microsandbox issue #2063). They were kept as symlinks in
  testing on macOS 27 with microsandbox 0.8.5; `test/mac-smoke.sh` reports
  which you get.
- IPv6: on a network without public IPv6, the VM gets only a link-local
  address, so no IPv6 reaches your Mac or the internet. IPv4 is used instead.
  Allowed ports reach a service on your Mac whether it listens on
  `127.0.0.1` or `::1`.
- File changes made on the Mac may not trigger file watchers inside the VM.
- microsandbox is beta software, and its options may change between versions.

## Development

```bash
shellcheck pibox image/pibox-entry test/integration.sh test/typecheck.sh
```

```bash
bash test/typecheck.sh   # strict tsc of agent-template/extensions; needs tsc and pi
```

```bash
bats test/pibox.bats
```

```bash
bash test/integration.sh
```

On the Mac, `bash test/mac-smoke.sh` checks the VM's isolation and shared
folders for real. See [docs/testing-on-mac.md](docs/testing-on-mac.md).

The bats tests fake `msb` and need no VM. `test/integration.sh` builds the
image with Docker, then runs Pi in it against a fake LM Studio server, on
Linux; this includes a `web_fetch` through headless Chromium and
`test/web-smoke.mjs` (offline checks of the web tools). Inside a pibox VM,
which is the image, `PIBOX_TEST_LOCAL=1 bash test/integration.sh` runs the
same checks without Docker. Design notes are in [docs/](docs/).
