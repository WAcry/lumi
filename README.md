# Lumi

Lumi brings Claude Code and Codex conversations into one desktop workspace. Each thread runs in the vendor's own client. The Go service, `lumid`, stores history, delivers messages and resumes idle threads. The Electron app can connect to local and remote machines over SSH.

## Try it

Install Go 1.27.5 or later, Node.js 24.4 or later, and the agent clients you use. Sign in through those clients. From the repository root, run

```sh
cd app
npm ci
npm run dev
```

This development build uses protocol 2 and a new database format. Run matching desktop and daemon builds. If you used an earlier development build, set `LUMI_HOME` to a fresh directory and keep the old directory for access with the earlier build.

For the command line, build with `go build ./cmd/lumid`. Run `lumid help` for the command list. See [daemon configuration](internal/daemon/README.md) for accounts, data directories and SSH.

## Working with threads

- Drag a conversation from the sidebar, a pane header or the **会话关系** panel to the left or right edge of a pane. Up to three columns fit across the workspace. Extra panes scroll horizontally. Drop on the middle to replace a conversation or swap two open panes. Drop in the composer to insert a reference.
- **会话关系** links a thread to its parent, delegated threads, native agents, forks and side chats. Pin a conversation for direct access from the sidebar. A native agent opens as a read-only transcript.
- Start a side chat alongside your work. It inherits the history up to the latest available fork point. You can promote it to the main list. An ordinary fork opens as an independent conversation.
- Re-edit a user message to start again with its text and attachments in the composer. Roll back to a completed turn to continue there. Both keep the old version and its draft in the archive. All versions share the working directory. **Files stay as they are.**
- Delegated threads inherit the parent's permission preset at creation. The assigning agent can answer ordinary questions. Approvals remain with the user, who can also handle a descendant's request from the parent pane.
- Agents deliver results explicitly and can use `thread_read` to page back through the branch and its inherited history. Knowing a thread ID on the same daemon is enough to read or message it.

Explore the [three-column workspace](app/screenshots/strip-three-light.png) and the [relationship panel](app/screenshots/relations-light.png). The [screenshot gallery](app/README.md#截图) shows both themes.

See the [collaboration design](docs/harness-design.md), [desktop design](docs/phase1.md) and [wire protocol](internal/proto/README.md).

## Tests

`go test ./...` runs the Go suite. Run `npm test` in `app` for the desktop suite. The adapter integration tests use installed clients and local model stubs with `go test -tags e2e ./internal/adapter/...`. The [opt-in live exercises](scripts/gate0/README.md) consume model quota.
