#!/usr/bin/env bash
# Strict TypeScript check of agent-template/extensions/**/*.ts against the
# installed pi's type declarations (no emit). Links pi to test/.pi, which
# test/tsconfig.extensions.json maps @earendil-works/* and typebox to.
#
# Usage: bash test/typecheck.sh   (needs tsc and pi installed, e.g.
#   npm install -g typescript @earendil-works/pi-coding-agent@<PI_VERSION>)
# Env:   PI_ROOT  pi package dir (default: $(npm root -g)/@earendil-works/pi-coding-agent)
#        TSC      tsc command (default: tsc)
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PI_ROOT="${PI_ROOT:-$(npm root -g)/@earendil-works/pi-coding-agent}"
[[ -f "$PI_ROOT/dist/index.d.ts" ]] || { echo "pi not found at $PI_ROOT (set PI_ROOT)" >&2; exit 1; }
ln -sfn "$PI_ROOT" "$DIR/.pi"
"${TSC:-tsc}" -p "$DIR/tsconfig.extensions.json"
echo "typecheck passed (pi $(node -p "require('$PI_ROOT/package.json').version"))"
