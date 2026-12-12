---
created: 2026-12-11
status: in progress; smoke test passing on macOS 27.2.1, msb 0.8.5 (2026-12-12)
---

# Testing on the Mac

Developed on Linux, where microsandbox can't run (no hardware virtualization).
`test/mac-smoke.sh` has run on a real Mac (see the status above); the manual
checklist items below are ticked off as they are verified. Unticked means not
yet verified.

## 1. Install and build

```bash
brew install superradcompany/tap/microsandbox
```

```bash
msb doctor
```

```bash
./pibox build
```

The image's apt and npm steps run for the first time here.

## 2. Launcher tests under macOS's bash 3.2

```bash
brew install bats-core shellcheck
```

```bash
/bin/bash -c 'bats test/pibox.bats'
```

`pibox` starts with `#!/usr/bin/env bash`, which may pick up a newer bash
from Homebrew. To exercise 3.2, run the tests with Homebrew's bash off your
PATH as well.

## 3. Isolation smoke test

```bash
bash test/mac-smoke.sh
```

It starts throwaway web servers on your Mac and checks from a fresh VM:
- runs as root;
- internet works;
- the allowed host port works;
- other host ports, your Mac's LAN address (IPv4 and IPv6), your router
  and the cloud metadata address are blocked;
- read-write and read-only folders behave.

It also reports whether symlinks survive in shared folders. The router check
passes trivially if your router serves no web page.

## 4. Manual checks

- [ ] `pibox init`, then `pibox` from `~`: Pi starts, `/shared` is the working
      directory, and `AGENTS.md` is in effect (ask "what are your mounts?").
- [ ] LM Studio: start its server, run `pibox models`, then
      `pibox --model lmstudio/<id>` answers.
- [ ] Claude: `pibox auth login anthropic --no-browser` works with the
      paste-code flow; a second fresh session is already signed in.
- [ ] `Ctrl+P` cycles Claude and LM Studio models.
- [ ] Project mode: from a git repo, Pi edits files there. Check whether
      `git status` and `npm install` behave, given the symlink issue.
- [ ] Protected folders: `cd ~/.ssh && pibox --dry-run` says "not mounting".
- [ ] Ctrl+C, window resize and exiting Pi all behave; the VM is gone
      afterwards (`msb ls`).
- [ ] Startup time of a fresh session.
- [ ] Two sessions at once, both writing to `/memory`.
- [ ] Terminal tabs (Ghostty/iTerm2): each tab's title shows the session
      name, and (with `pibox-title.ts` installed) a ⠋ while working and ● when
      done. Check the title survives passing through the VM's terminal.

## Things most likely to need fixing

- microsandbox flag behaviour on macOS 27 (it is beta software).
- Image build details (arm64 base image, apt package names).
- Whether Pi's interface works well through microsandbox's terminal.
