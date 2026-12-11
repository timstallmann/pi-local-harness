---
created: 2026-12-11
source: research against superradcompany/microsandbox HEAD d42514f (v0.8.5); not yet tested on macOS
---

# microsandbox reference notes

Install: `curl -fsSL https://install.microsandbox.dev | sh` or
`brew install superradcompany/tap/microsandbox`. Apple Silicon only. No daemon,
no sign-in. `msb doctor` checks the host. Beta: pin a version.

## Running

`msb run [FLAGS] IMAGE [-- CMD ARGS...]`

- Unnamed runs are **ephemeral** (removed on exit). `-n NAME` persists.
- TTY is automatic when stdin is a terminal. Ctrl-C, resize and exit codes pass through.
- Default detach key is `ctrl-]`; override with `--detach-keys` to avoid clashing with pi.
- `-c/--cpus`, `-m/--memory 4G`, `--root-disk 16G`, `-w/--workdir`, `-u/--user`, `-H/--hostname`.
- `-e KEY=VAL`; bare `-e KEY` copies the host value and **errors if unset**.
- `--pull never` for locally loaded images.

## Images

Build with Docker for `linux/arm64`, then `docker save IMAGE | msb load`
(or `msb load --input oci.tar --tag IMAGE`).

## Mounts

`--mount-dir SRC:DEST[:ro|rw]` (repeatable; also `-v`). virtio-fs; `ro` is
enforced host-side. Files appear owned by the sandbox user.
Known issue #2063: guest-created symlinks on bind mounts become regular files
(strict stat-virt) — affects git/npm in a mounted project.

## Network

Default policy: egress deny except `allow@dns` (gateway) and `allow@public`.
Blocked groups: host (incl. host LAN IP), loopback, private (RFC1918, CGNAT,
fc00::/7, on-link nets), link-local, metadata, multicast. IPv4 + IPv6.
Enforced in the host-side VMM network stack; guest root cannot change it.

`--net-rule '<allow|deny>[:egress|ingress|any]@<target>[:<proto>[:<port|lo-hi|any>]]'`
comma-separated. Targets: IP/CIDR, domain, `*.suffix`, `dns`, groups
(`public private loopback link-local meta multicast host any`).

**Gotcha:** any `--net-rule` without `--net` replaces the defaults. Always add
`allow@dns,allow@public` back.

Host access: guest `host.microsandbox.internal:PORT` → host `127.0.0.1:PORT`
(fallback `[::1]`). Services bound only to host loopback are reachable this way.

Example for pibox:

```
--net-rule "allow@host:tcp:1234,allow@dns,allow@public"
```
