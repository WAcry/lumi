#!/bin/sh
# Run as user lumi: installs Claude Code and Codex into ~/.local/bin (persisted in the home volume).
# Codex uses its official installer, which also installs codex-code-mode-host. Without it, Codex can't run commands.
set -e
CODEX_VERSION=${CODEX_VERSION:-0.180.0}
bin="$HOME/.local/bin"
host="${CODEX_HOME:-$HOME/.codex}/packages/standalone/current/bin/codex-code-mode-host"
mkdir -p "$bin"
[ -x "$bin/claude" ] || curl -fsSL https://claude.ai/install.sh | bash
if [ ! -x "$bin/codex" ] || [ ! -x "$host" ]; then
  stage=$(mktemp -d "$bin/.codex.XXXXXX")
  trap 'rm -f "$stage/install.sh" "$stage/codex"; rmdir "$stage"' EXIT
  curl -fsSL https://chatgpt.com/codex/install.sh > "$stage/install.sh"
  # Keep the staging directory out of shell profiles and the old launcher in place.
  PATH="$stage:$PATH" CODEX_INSTALL_DIR="$stage" CODEX_RELEASE="$CODEX_VERSION" \
    CODEX_NON_INTERACTIVE=true sh "$stage/install.sh"
  [ -x "$host" ]
  "$stage/codex" --version >/dev/null
  mv -f "$stage/codex" "$bin/codex"
fi
"$bin/claude" --version
"$bin/codex" --version
