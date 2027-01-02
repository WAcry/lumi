# Lumi

Lumi brings Claude Code and Codex conversations into one desktop workspace. Each thread runs in the vendor's own client. The Go service, `lumid`, stores history, delivers messages and resumes idle threads. The Electron app can connect to local and remote machines over SSH.

## Try it

Install Go 1.27.5 or later, Node.js 24.4 or later, and the agent clients you use. Sign in through those clients. From the repository root, run

```sh
cd app
npm ci
npm run dev
```

The desktop and `lumid` use protocol 3. Update and restart the local and remote daemons together with the desktop. The database format is version 3. For a database in an older format, point `LUMI_HOME` at a fresh directory and keep the old one for use with its original build.

For the command line, build with `go build ./cmd/lumid`. Run `lumid help` for the command list. See [daemon configuration](internal/daemon/README.md) for accounts, data directories and SSH.

## Start a conversation

The first pane starts in the machine's home directory. Within a project, new conversations start in its working directory. Each project keeps its own unsent draft. Click the folder to browse or type a path and press Tab. In **设置 → 机器**, each agent instance has its own model list, model, reasoning effort, permission preset and naming preference. The composer shows the selected values. Use Ctrl+Shift+M, E or P to change the model, effort or permissions (⌘ on macOS).

Type `@` for files and conversations, `$` for skills and MCP tools, or `/` at the start for skills. Plain slash text goes to the native client, which may interpret it. The context meter opens usage details and the **压缩上下文** action. Tool results show commands and file changes in place. Public thinking summaries appear only when supplied by the client.

Long or multiline opening messages can trigger a separate title request on the selected account. Titles follow the model for new threads. In **设置 → 机器**, open an instance to pick a specific **命名模型** or choose **会话标题 → 使用首行** to skip the request.

## Organize a busy workspace

- Open **全部项目** to find a project by name, directory or machine. Lumi groups threads by machine and working directory. Pin frequently used projects and threads. An empty pinned project still opens a new conversation in its directory. Filter for active or unread conversations, or find drafts on this device.
- Forks stay with their source. Create a **任务组** to bring related conversations across directories together. Drag a row into the group, and back out onto the projects. Use **多选整理** to move several at once.
- Rest the pointer on a conversation to read its latest exchange, or press Space in the list and browse with the arrow keys. Nothing opens and unread marks stay.
- Shift-click a conversation to watch it in a picture-in-picture window. Open as many as you like. Each one is live: reply, approve, drag it anywhere, resize it. The text beside it moves over. The button in a pane header lifts that pane into a window. Fold a window and it shrinks to a see-through tag in the same spot. It opens under the pointer and folds again when you leave, or stays once pinned. Ctrl+Shift+H folds all windows and opens them again.
- Drag such a window out of Lumi, or press Ctrl+O, and it stays on your desktop above your browser and everything else. It keeps updating while Lumi is minimized, and you can still reply, approve or fold it there.
- A column can hold several conversations as tabs in the title bar. Drag a conversation onto a pane header, or press Ctrl+T. If you prefer tabs altogether, set **打开会话** to **新标签页** in the appearance settings.
- Open **Agent 地图** to follow forks, side chats and delegated tasks.
- Use **搞定** to archive one or more conversations in Lumi. Open **已搞定** to read them or restore them. The native sessions stay intact. The clock puts a thread aside until the chosen time or indefinitely.

## Working with threads

- Drag a conversation from the sidebar, a pane header or the **会话关系** panel to the left or right edge of a pane. Up to three columns fit across the workspace. Extra panes scroll horizontally. Drop on the middle to replace a conversation or swap two open panes. Drop in the composer to insert a reference.
- **会话关系** links a thread to its parent, delegated threads, native agents, forks and side chats. Pin a conversation for direct access from the sidebar. A native agent opens as a read-only transcript.
- Press Ctrl+Shift+L to ask a side question while the main thread continues. The first question includes a short digest of activity since the last stable fork point, even during the first turn. A side chat opened at a specific turn stays at that point. You can promote it to the main list.
- Keep a pane open to keep the session available, even when scrolled out of view. After the last pane closes, idle sessions unload after two minutes by default. Reopening a saved thread resumes its session.
- Re-edit a user message to start again with its text and attachments in the composer. Lumi archives the old version with its draft. Fork at a completed turn to open an independent conversation. All versions share the working directory. **Files stay as they are.**
- Delegated threads inherit the parent's permission preset at creation. The assigning agent can answer ordinary questions. Approvals remain with the user, who can also handle a descendant's request from the parent pane.
- Agents deliver results explicitly and can use `thread_read` to page back through the branch and its inherited history. Knowing a thread ID on the same daemon is enough to read or message it.

Press Ctrl+K to find conversations by name, message, command or changed path, with a preview of each. Enter opens one, Ctrl+Enter opens it beside the current one, and Shift+Enter opens it picture-in-picture and keeps searching. Tab takes the query to a draft. Ctrl+F finds text in the current conversation, including history inherited at a fork.

Use the up and down chevrons to step through your messages. They skip incoming messages from other threads. One more step up takes you to the beginning, even in a thread with no user messages. **Back to latest** resumes following the conversation.

Explore the [project sidebar](app/screenshots/projects-light.png), [conversation map](app/screenshots/map-dark.png), [picture-in-picture](app/screenshots/floats-light.png), [three-column workspace](app/screenshots/strip-three-light.png) and the [relationship panel](app/screenshots/relations-light.png). The [screenshot gallery](app/README.md#截图) shows both themes.

See the [collaboration design](docs/harness-design.md), [desktop design](docs/phase1.md), [workspace decisions](docs/research/session-organization.md) and [wire protocol](internal/proto/README.md).

## Tests

`go test ./...` runs the Go suite. Run `npm test` in `app` for the desktop suite. The adapter integration tests use installed clients and local model stubs with `go test -tags e2e ./internal/adapter/...`. The [opt-in live exercises](scripts/gate0/README.md) and the [Astra desktop trial](app/tests/astra.customer.cjs) consume model quota.
