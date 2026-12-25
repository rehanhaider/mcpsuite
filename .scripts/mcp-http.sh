#!/usr/bin/env bash
# Launcher for the mcpsuite-crm MCP HTTP (Streamable HTTP) server.
# Runs as an always-on systemd user service; the Claude Desktop app connects to
# it over WSL's localhost forwarding (http://localhost:8765/mcp).
# Adds mise's install directory to PATH so it does not need a login shell.
# Runs node directly instead of through pnpm, whose processes would otherwise
# stay in memory for as long as the server does.
set -euo pipefail
cd "$(dirname "$0")/../apps/mcp"
# Last, so a node kept there cannot replace the one mise selects.
export PATH="$PATH:$HOME/.local/bin"
exec mise exec -- node --import tsx src/http.ts
