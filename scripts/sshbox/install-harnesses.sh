#!/bin/sh
# Run as user lumi: installs Claude Code and Codex into ~/.local/bin (persisted in the home volume).
# Codex uses its official installer, which also installs codex-code-mode-host. Without it, Codex can't run commands.
set -e
CODEX_VERSION=${CODEX_VERSION:-0.180.0}
mkdir -p "$HOME/.local/bin"
[ -x "$HOME/.local/bin/claude" ] || curl -fsSL https://claude.ai/install.sh | bash
if [ ! -x "$HOME/.codex/packages/standalone/current/bin/codex-code-mode-host" ]; then
  rm -f "$HOME/.local/bin/codex" # a bare binary from an older version of this script
  curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_RELEASE="$CODEX_VERSION" CODEX_NON_INTERACTIVE=true sh
fi
"$HOME/.local/bin/claude" --version; "$HOME/.local/bin/codex" --version
