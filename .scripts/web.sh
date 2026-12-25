#!/usr/bin/env bash
# Launcher for the mcpsuite web app (TanStack Start, production build via srvx).
# Runs as an always-on systemd user service; reachable from Windows over WSL's
# localhost forwarding at http://localhost:2222.
# Builds on first run if the production bundle is missing. Adds mise's install
# directory to PATH so it does not depend on a login shell.
# Runs srvx directly instead of through pnpm, whose processes would otherwise
# stay in memory for as long as the server does.
set -euo pipefail
cd "$(dirname "$0")/.."
# Last, so a node kept there cannot replace the one mise selects.
export PATH="$PATH:$HOME/.local/bin"
if [ ! -f apps/web/dist/server/server.js ]; then
  echo "[mcpsuite-web] no production build found — building..."
  mise exec -- pnpm -s build
fi
cd apps/web
# Same flags as the `start` script in apps/web/package.json. Names node itself:
# the srvx wrapper in .bin would take whichever node comes first on PATH.
exec mise exec -- node node_modules/srvx/bin/srvx.mjs serve --prod --dir . \
  --entry dist/server/server.js --static dist/client --port 2222
