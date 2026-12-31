# Lumi

Lumi brings Claude Code and Codex conversations into one desktop workspace. Each thread runs in the vendor's own client. The Go service, `lumid`, stores history, delivers messages and resumes idle threads. The Electron app can connect to local and remote machines over SSH.

## Try it

Install Go 1.27.5 or later, Node.js 24.4 or later, and the agent clients you use. Sign in through those clients. From the repository root, run

```sh
cd app
npm ci
npm run dev
```

The desktop and `lumid` use protocol 3. Update and restart the local and remote daemons together with the desktop. The database format remains at version 2. For a database from before format 2, point `LUMI_HOME` at a fresh directory and keep the old one for use with its original build.

For the command line, build with `go build ./cmd/lumid`. Run `lumid help` for the command list. See [daemon configuration](internal/daemon/README.md) for accounts, data directories and SSH.

## Start a conversation

A new pane starts in the selected machine's home directory. Click the folder to browse or type a path and press Tab. In **设置 → 机器**, each agent instance has its own model list, model, reasoning effort, permission preset and naming preference. The composer shows the selected values. Use Ctrl+Shift+M, E or P to change the model, effort or permissions (⌘ on macOS).

Type `@` for files and conversations, `$` for skills and MCP tools, or `/` at the start for skills. Plain slash text goes to the native client, which may interpret it. The context meter opens usage details and the **压缩上下文** action. Tool results show commands and file changes in place. Public thinking summaries appear only when supplied by the client.

Long or multiline opening messages can trigger a separate title request using Luna or Haiku on the selected account. Choose **会话标题 → 使用首行** to skip that request.

## Working with threads

- Drag a conversation from the sidebar, a pane header or the **会话关系** panel to the left or right edge of a pane. Up to three columns fit across the workspace. Extra panes scroll horizontally. Drop on the middle to replace a conversation or swap two open panes. Drop in the composer to insert a reference.
- **会话关系** links a thread to its parent, delegated threads, native agents, forks and side chats. Pin a conversation for direct access from the sidebar. A native agent opens as a read-only transcript.
- Press Ctrl+Shift+L to ask a side question while the main thread continues. The first question includes a short digest of activity since the last stable fork point, even during the first turn. A side chat opened at a specific turn stays at that point. You can promote it to the main list.
- Keep a pane open to keep the session available, even when scrolled out of view. After the last pane closes, idle sessions unload after two minutes by default. Reopening a saved thread resumes its session.
- Re-edit a user message to start again with its text and attachments in the composer. Lumi archives the old version with its draft. Fork at a completed turn to open an independent conversation. All versions share the working directory. **Files stay as they are.**
- Delegated threads inherit the parent's permission preset at creation. The assigning agent can answer ordinary questions. Approvals remain with the user, who can also handle a descendant's request from the parent pane.
- Agents deliver results explicitly and can use `thread_read` to page back through the branch and its inherited history. Knowing a thread ID on the same daemon is enough to read or message it.

Explore the [three-column workspace](app/screenshots/strip-three-light.png) and the [relationship panel](app/screenshots/relations-light.png). The [screenshot gallery](app/README.md#截图) shows both themes.

See the [collaboration design](docs/harness-design.md), [desktop design](docs/phase1.md) and [wire protocol](internal/proto/README.md).

## Tests

`go test ./...` runs the Go suite. Run `npm test` in `app` for the desktop suite. The adapter integration tests use installed clients and local model stubs with `go test -tags e2e ./internal/adapter/...`. The [opt-in live exercises](scripts/gate0/README.md) and the [Astra desktop trial](app/tests/astra.customer.cjs) consume model quota.
