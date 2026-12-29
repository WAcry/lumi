# Lumi

A message bus and thread ledger between the official agent harnesses (Claude Code, Codex). Lumi starts threads, delivers messages between them, wakes them, lets them read each other, and records everything. The model loops stay in the vendors' own harnesses.

Status: phase 0 (kernel, command line only). Design: [docs/harness-design.md](docs/harness-design.md) (Chinese). Phase 0 plan: [docs/phase0.md](docs/phase0.md).

The background service is `lumid`, written in Go. The desktop app (Electron) comes in phase 1.
