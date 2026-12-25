#!/usr/bin/env bash
# Launcher for the mcpsuite-crm MCP stdio server.
# Used by Claude Code (.mcp.json) and the Claude Desktop app (via wsl.exe).
# cd's to the repo regardless of where it is invoked from, and adds mise's
# install directory to PATH so it does not depend on a login shell.
# Runs node directly instead of through pnpm, whose processes would otherwise
# stay in memory for as long as the server does.
set -euo pipefail
cd "$(dirname "$0")/.."
# The stdio server authenticates with MCPSUITE_API_KEY (create a key in Admin ->
# Agents). If it isn't already in the environment, source it from an optional
# gitignored data/mcp.env (format: MCPSUITE_API_KEY=...). Proceeding without it is
# fine — the server itself prints a clear error and exits non-zero.
if [ -z "${MCPSUITE_API_KEY:-}" ] && [ -f data/mcp.env ]; then
  set -a
  # shellcheck disable=SC1091
  . data/mcp.env
  set +a
fi
# Last, so a node kept there cannot replace the one mise selects.
export PATH="$PATH:$HOME/.local/bin"
cd apps/mcp
exec mise exec -- node --import tsx src/stdio.ts
