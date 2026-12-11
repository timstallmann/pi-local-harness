---
created: 2026-12-11
source: research against stablyai/orca d74c3d5; not yet tested
---

# Orca + pibox notes

Orca (github.com/stablyai/orca) runs CLI agents in terminals, one git worktree
each, and supports Pi natively.

## Setup

In Orca → Settings → Agents → Pi:

- **Command:** `pibox` (full path if not on Orca's PATH).
- **Env:** `PI_CODING_AGENT_DIR=<your PIBOX_AGENT_DIR>` (e.g. `/Users/you/.pibox/agent`).
  Also start Orca with this variable set if you want Orca's Session History to
  see pibox sessions.

Orca then installs its three pi extensions (`orca-agent-status.ts`,
`orca-titlebar-spinner.ts`, `orca-prefill.ts`) into that agent dir on every
pane launch. Because pibox mounts the agent dir at the same absolute path,
pi inside the VM loads them, and session file paths match on both sides.

## How status gets out of the VM

- **Hook status (detailed):** the extension POSTs to
  `http://127.0.0.1:$ORCA_AGENT_HOOK_PORT/hook/pi` with token
  `ORCA_AGENT_HOOK_TOKEN`. The URL is hardcoded to 127.0.0.1, so
  `pibox-entry` runs a socat relay inside the guest to
  `host.microsandbox.internal:$PORT`, and pibox adds that one host port to the
  sandbox's network allowlist. Orca's server port and token are random per
  Orca start.
- **Title status (coarse, no network):** Orca reads pi's terminal title
  (spinner = working, `π !` = needs input). Works through the PTY with only
  `ORCA_PANE_KEY` forwarded.

## Env vars pibox forwards when present

`ORCA_AGENT_HOOK_*` (PORT, TOKEN, ENV, VERSION, TRANSPORT, …),
`ORCA_PANE_KEY`, `ORCA_TAB_ID`, `ORCA_WORKTREE_ID`, `ORCA_AGENT_LAUNCH_TOKEN`,
`ORCA_PI_PREFILL`, `ORCA_PI_SOURCE_AGENT_DIR`.

Not forwarded: `ORCA_AGENT_HOOK_ENDPOINT`. It names a file in Orca's
`agent-hooks/` folder, which also holds every pane's prompts and replies, so
it stays off the VM. Without it, the extension uses the env vars.

Set `PIBOX_ORCA_HOOKS=0` in the pibox config to turn off detailed status. The
hook token can post events for any Orca pane, so a misbehaving agent could
fake status lights. Title-based status keeps working.

## Known limits

- If Orca restarts while a pane is running, the hook port changes and the
  sandbox's allowlist is stale: restart the pane.
- Structured chat (Orca's `--mode rpc` UI) passes host paths inside Orca's
  app data to pi; not supported in v1.
- Orca's "Cloud VM" recipes (orca.yaml + `orca serve` in the VM) are an
  alternative, but put the worktree inside the VM; not used.
