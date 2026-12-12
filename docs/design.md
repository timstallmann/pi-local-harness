---
created: 2026-12-11
status: agreed direction; details being filled in
---

# Design (draft)

> Historical rationale. Where this differs from `spec.md` or the code (layout,
> mount paths, project mode), `spec.md` and the code win. Notably the agent
> template is `agent-template/` (not `pi-agent/`), the agent dir is mounted at
> its own host path (not `/root/.pi/agent`), and the project dir is mounted at
> its host path (not `/work`).

Goal: almost no code of our own. Pick an off-the-shelf microVM sandbox that
already does isolation + egress policy, ship a Pi config folder, and wrap it
in one short launcher script.

## Pieces

| Piece | What we ship | What we reuse |
|---|---|---|
| Isolation + network policy | nothing (config only) | sandbox runtime (see below) |
| Agent | nothing | Pi (`@earendil-works/pi-coding-agent`) |
| Model providers | `pi-agent/models.json` | Pi's custom-provider support |
| Shared instructions | `pi-agent/AGENTS.md` | Pi's global context file loading |
| Memory | conventions in `AGENTS.md` + a host folder | plain markdown files (optionally a pi memory package later) |
| Shared folders | a config file listing host dirs | sandbox's virtiofs mounts |
| Launcher | `pibox` shell script | — |
| UI | one terminal tab per session | any tabbed terminal; `pibox-title.ts` extension for tab titles |
| Subagents | pi's own `subagent` example extension, vendored in the template | child `pi` processes inside the same VM, so they share its isolation and mounts |

## Runtime comparison

Research notes: Docker Sandboxes, microsandbox, Gondolin, Apple `container`,
Lima, devvm, others. Items marked (?) are unverified and must be tested on the Mac.

| | Docker Sandboxes (`sbx`) | microsandbox (`msb`) | Apple `container` | Gondolin |
|---|---|---|---|---|
| Isolation | microVM per sandbox | libkrun microVM | VM per container | libkrun/QEMU microVM |
| Open source | no; Docker sign-in required | yes | yes | yes |
| Pi support | official Pi kit | official how-to (stale pkg name) | DIY image | official extension, but Pi runs on the host and only tools run in the VM |
| Host blocked by default | via host proxy; LAN/private ranges need explicit denies (?) | yes: host, loopback, private, link-local, metadata | no; we'd write macOS pf rules | yes, strongest |
| LM Studio exception | `sbx policy allow network localhost:1234` (documented) | `allow@host:tcp:1234` rule (?) | pf pass rule + LM Studio on LAN | `--tcp-map` |
| Open internet | yes (TCP via proxy; UDP blocked) | yes | yes | HTTP/HTTPS only (TLS intercepted) |
| Mounts | virtiofs, multiple, `:ro` | `--mount-dir`, multiple | virtiofs, `:ro` | hostfs |
| Fresh per session | wrapper must `sbx rm` | `--rm` | `--rm` | yes |
| Maturity | product, kits experimental | young (0.8.x), active | 1.7.x, stable | 0.14, active |
| Our glue | ~10-line wrapper + deny list | Dockerfile + wrapper | Dockerfile + wrapper + pf anchor (riskiest) | extension config + mount package |

**Recommendation:** microsandbox — open source, its default network policy
already matches the requirements (block host/private, allow internet), one
rule opens LM Studio, and `--rm` gives fresh sandboxes. Fallback: Docker
Sandboxes, if the closed-source + Docker-account trade-off is acceptable
(least glue, official Pi kit).

Rejected: Apple `container` (no egress policy; hand-written pf rules are
the riskiest piece and can break vmnet until reboot); Gondolin (Pi stays on
the host; HTTP-only egress conflicts with "open internet"); Lima (no
per-port host exception; full VMs are slower to create fresh).

## Layout

```
pi-local-harness/
  pibox                 # launcher script (bash)
  pi-agent/             # template Pi agent dir (PI_CODING_AGENT_DIR in the VM)
    AGENTS.md           # shared instructions + memory conventions
    models.json         # LM Studio + hosted providers
    settings.json       # default model, packages
  image/Dockerfile      # node + pi + common tools (if runtime needs it)
  config.example        # host paths: workspace, memory, extra mounts
  docs/
```

Host-side folders (all configurable):

| Host | In sandbox | Mode |
|---|---|---|
| `~/agent-workspace` | `/shared` | rw |
| memory dir (e.g. vault folder) | `/memory` | rw |
| `~/.pibox/pi-agent` (copied from template on first run; holds sessions) | `/root/.pi/agent` | rw |
| extra folders from config | `/mnt/<name>` | ro or rw |
| current directory (if a project) | `/work` | rw |

The host's real `~/.pi/agent` is never mounted (Pi's own guidance).

## Project mode

`pibox` mounts the current directory read-write if one is given. For
an "isolated copy", run `pibox` in a git worktree: changes are reviewed and
merged back through git. pibox mounts the main `.git` for worktrees.

## Memory

Start with no extension: `AGENTS.md` tells the agent to read
`/memory/index.md` at start and to write per-topic markdown files plus one
dated session note, append-only to the index. Evaluate community pi memory
packages later only if this falls short.

## Decisions (2026-12-11)

- **Runtime: microsandbox.**
- **Secrets: env vars** passed into the VM by name from a list in the config.
- **UI: a tabbed terminal.** Pi's terminal title carries the session name;
  Orca was tried and dropped as too heavy.
