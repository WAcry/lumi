#!/bin/sh
# Run as user lumi: installs Claude Code and Codex into ~/.local/bin (persisted in the home volume).
set -e
CODEX_VERSION=${CODEX_VERSION:-0.180.0}
mkdir -p "$HOME/.local/bin"
command -v claude >/dev/null 2>&1 || [ -x "$HOME/.local/bin/claude" ] || curl -fsSL https://claude.ai/install.sh | bash
if [ ! -x "$HOME/.local/bin/codex" ]; then
  arch=$(uname -m); case "$arch" in x86_64) t=x86_64;; aarch64) t=aarch64;; *) echo "unsupported $arch"; exit 1;; esac
  curl -fsSL "https://github.com/openai/codex/releases/download/rust-v$CODEX_VERSION/codex-$t-unknown-linux-musl.tar.gz" | tar -xz -C "$HOME/.local/bin"
  mv "$HOME/.local/bin/codex-$t-unknown-linux-musl" "$HOME/.local/bin/codex"
fi
"$HOME/.local/bin/claude" --version; "$HOME/.local/bin/codex" --version
