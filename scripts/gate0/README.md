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

## Customer exercises

Run only when you want to spend live model quota. These exercises run a
temporary Lumi bus with the production adapters. Each case uses at most one
GPT-6.2 Sol and one Claude Haiku 5.5 session. Both use low effort. The
history is scripted locally and includes a fork whose source later changed.
The dispatcher delegates a label to the planner, answers a missing choice
and collects feedback. Inspect the actual tool trace as well as the answer.
The follow-up case reuses one planner for a second assignment in a nested
side chat. The parent thread has changed since that chat began. Each case
has a two-minute deadline and checks a budget of 24 tool starts and nine
completed turns. Using Sleep, omitting the explicit reply, taking a value from the wrong side
of the fork or bypassing the dispatcher fails the exercise.

```sh
go test -tags customers ./internal/daemon -run '^TestLumiCustomers$/^SolDelegates$' -timeout 3m -count=1 -v
go test -tags customers ./internal/daemon -run '^TestLumiCustomers$/^HaikuDelegates$' -timeout 3m -count=1 -v
go test -tags customers ./internal/daemon -run '^TestLumiCustomerFollowUp$' -timeout 3m -count=1 -v
```
