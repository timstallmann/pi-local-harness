---
created: 2026-12-11
status: agreed
---

# Requirements

## Overarching principle

**As simple and minimal as possible.** Fold in existing tooling wherever possible.
Prefer configuration of off-the-shelf tools (Pi, a VM/sandbox runner) plus a
small launcher script over a new codebase. We do not want to maintain a bespoke
system.

## Use cases

General-purpose LLM sessions driven through a coding harness, not only coding:
GitHub coding projects, research, interior-design support, etc.

## Host

- MacBook Pro, Apple Silicon, macOS 27.

## Functional requirements

1. **Strong isolation.** VM-level file and OS isolation per sandbox (plain
   shared-kernel Docker is not enough). The isolation layer must be simple to
   reason about.
2. **Fresh sandboxes.** Easy to launch a new session in a fresh sandbox.
3. **Broad privileges inside.** The agent is effectively root within its sandbox.
4. **No host access.** Traffic from the sandbox to the host (loopback and host
   addresses, IPv4 and IPv6) is blocked, enforced outside the guest.
   Exception: the configured local LLM endpoint (e.g. LM Studio).
5. **Open internet** otherwise.
6. **Shared agent workspace.** One folder shared live between the host and
   every session, for artifacts from agents and from the user.
7. **Persistent memory** across all sessions, as markdown on the host.
   Location is configurable (may point at an Obsidian vault folder).
8. **Extra shared folders** are easy to add (read-only or read-write).
9. **Project mode: TBD.** Possibly both: mount a host project dir read-write,
   or work on an isolated copy and return changes via git. Many sessions have
   no project at all.
10. **Agent harness: Pi** (`@earendil-works/pi-coding-agent`; formerly `@mariozechner/pi-coding-agent`).
11. **Model providers:** a mix: local LLMs via LM Studio (OpenAI-compatible),
    Claude via subscription sign-in (OAuth; user accepts the terms risk), and
    other hosted providers.
12. **Shared instructions** across all agents/sessions.
13. **UI:** easy switching between open sessions, with the session topic
    visible (a tabbed terminal is enough).

## Process

- Development and unit-level testing happen in a Linux cloud session; real
  macOS/VM testing is a later phase run by the user.
