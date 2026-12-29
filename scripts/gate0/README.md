# Phase 0 gates

Run from the module root with Go, Git, and the authenticated Claude Code and Codex CLIs on PATH. These tests use real model quota. Use `-count=1` to bypass the Go test cache.

```sh
go test -tags gate ./scripts/gate0 -count=1 -v -run Gate1
go test -tags gate ./scripts/gate0 -count=1 -v -run Gate2
go test -tags gate ./scripts/gate0 -count=1 -v -run Gate3
go test -tags gate ./scripts/gate0 -count=1 -v -run Gate4
```

Each run builds `lumid`, creates a private `LUMI_HOME` and an uncommitted regression in a temporary Git repo, then drives the CLI. The evidence includes the reviewer’s finding, the parent’s summary and the number of confirmed inputs per message ID. The native harnesses keep their normal session history.

* Gate 1 asks Claude Haiku to delegate the review to Codex.
* Gate 2 reverses the roles. Use `-run Gate2/cheap` for Luna with low effort or `-run Gate2/default` for the user's own Codex model and effort. Any further tool call by Codex between a successful spawn and the end of that turn fails this test.
* Gate 3 kills the local daemon and its children during the Codex review, then restarts from the same ledger.
* Gate 4 requires the Linux amd64 [sshbox](../sshbox/README.md). It checks installation, the daemon's login PATH and reconnects over SSH. With either login missing it exercises the echo adapter and reports **SKIP**. Log in to both harnesses in the container and rerun Gate 4 for the real review.
