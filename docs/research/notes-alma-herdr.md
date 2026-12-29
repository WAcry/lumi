# Notes: Alma and herdr-core, as input for Lumi

Read 2026-12-28. Read-only: nothing was built, run or tested. Paths are relative to
`C:\git\agent\alma` (A), `C:\git\agent\herdr-core` (H), `C:\git\agent\herdr-app` (HA).
"pm N" = `postmortem/N-*.md` in Alma. Items marked (inference) are my reading, not something the source states.

Versions read: Alma 8e607a56 (single squashed commit, no history); herdr-core d8bfa75 (2026-12-26); herdr-app 81f54e0 (2026-12-27).

## 0. Scale

| Part | Non-test LOC (approx.) |
|---|---|
| Alma desktop-native (Go, MyGo UI, excl. third_party) | 444k |
| Alma server-go (Go) | 681k |
| Alma electron (Node/TS backend) | 339k |
| of which agent driving: herdr+lead+swarm+legion+board, Go and TS together | 161k |
| herdr-core/src (Rust) | 44k |

Alma has 784 postmortem files. Its `bin/alma` CLI is 16,624 lines.

## 1. How each drives the agents

### 1.1 Alma has three separate ways to run Claude Code

1. Interactive TUI in an hc PTY, plus the transcript JSONL. This is the main agents page.
2. ACP adapters for Alma's own chats: `electron/acp-launch.ts:163-192` (a fork of claude-code-acp; `@agentclientprotocol/codex-acp`; `npx -y` fallback). Process chain: npm exec > codex-acp > codex app-server (`electron/acp-dispose.ts:16`).
3. "Claude subscription" as a model provider: `electron/claude-cli-model.ts` ~18-50 runs `claude -p --output-format stream-json` with an MCP bridge. There is also an HTTP path that presents itself as the Claude Code client (`electron/claude-subscription-service.ts`, `server-go/internal/claudesub/cloak.go`). Lumi should not do that.

On the cost question: a comment in `claude-cli-model.ts` (~l.34) says that from 2026-06-15 `-p` draws a separate "dedicated monthly credit for programmatic usage". This agrees with the user's belief, but it is only Alma's comment; I did not check it against Anthropic's documentation. The same comment (`:33-38`) says an earlier version drove the interactive TUI by scraping the Ink render to stay on the main plan quota, and was reverted because "the TUI scrape was too fragile in practice", while `-p` gives token streaming (`--include-partial-messages`), raw markdown and structured live tool events. That is the real price of the PTY route.

### 1.2 Interactive Claude Code: details

**Submit** (`server-go/internal/herdr/submit.go:1-36`)
- Paste (bracketed), wait, Enter, read the screen, check whether the composer still holds the text, Enter again up to 3 times, else error `not_submitted`. Constants: settle 1500 ms, 3 tries, watch 1200 ms, poll 150 ms.
- Per-agent composer recognisers: `coreturn.go:736` ClaudeComposer, `:825` CodexComposer, `:783` GrokComposer, `:857` PiComposer.
- Slash commands are typed key by key, not pasted: Claude Code wraps a paste in `<pasted_content>`, so a pasted `/skill` reached the model as plain words. They are never Enter-retried, because the second Enter could answer the menu the command opened. `isSlashCommand` is at `submit.go:121`.
- A draft the user has half typed in the CLI is saved and cleared first (`ComposerDraft`, `ClearDraftBytes`).

**First task** (`server-go/internal/herdr/task.go`)
- `:887-909` detects the trust-folder dialog and does not send the task; caller is told. `:911` paste + 150 ms + Enter. `:950` confirmStarted, 3 retries with 8 s watches. `:1020` adds the skip-permission flags per agent. `:1054-1064` starts Codex 0.172+ with `--no-daemon`, since the shared daemon hides turns from the pane.

**Working / done / asking** (`server-go/internal/herdr/coreturn.go:106` ClaudeTurn)
- Reads the transcript backwards. `turn_duration`, `stop_hook_summary`, `[Request interrupted by user` and an `end_turn` text mean done. A prompt or tool_result means working. A pending AskUserQuestion tool_use means asking. Skips local commands, isMeta rows and compact summaries.
- "Waits for permission" is not in the transcript; it is read from the screen (`electron/herdr/core-status.ts:5-12`; `coreturn.go:402` WaitsOnPerson, `:368` PickerOpen, `:444` LimitMenuOpen).
- `corestatus.go:324` InferStatus merges three sources: hc's reported status, transcript, screen (screen read at most every 2 s, `readScreen`). For Claude the transcript check runs even when hc reports a status, since hc called a turn done while a question was still open.
- `DropLeftStatus` in the same file removes a status that outlived its agent.

**Streaming text**: none for Claude or Codex. `chatstream.go:26` polls the transcript every 350 ms, so text arrives per completed JSONL record. Only pi streams, through an Alma-managed pi extension (`herdrtranscript/pilive.go` ~18-30). A grep of all Go and TS files for `MessageDisplay` and `PermissionRequest` finds nothing, so Alma does not use hooks for text or approvals.

**Permission prompts and AskUserQuestion**: parsed from the rendered screen. `prompt.go:490` parsePrompt, `:1065` answerSteps (which keys to press), `:1151` and `:1206` trust dialogs, `choice.go`. The answer carries the ask's id, is re-checked against the screen, and gets 409 if the prompt changed. The parser exists five times: TS, server Go, desktop Go, Swift, Kotlin (pm 653).

**Hooks**: the only hook Alma installs itself is a PreToolUse gate for lead mode (`server-go/internal/lead/hook.go:1-16`, `:684`). It writes to `~/.claude/settings.json` and `~/.codex/hooks.json`, is inert without a per-pane marker file, denies with exit 2 plus a reason, and fails open when Alma is unreachable. Codex needs the user to trust it through `/hooks`. A separate herdr integration hook reports the session (`electron/herdr/claude-session.ts:1-22`).

**Session identity** (`electron/herdr/claude-session.ts:1-22`): herdr hook, else `<config>/sessions/<pid>.json` (which follows /clear and /resume), else the only live Claude in that cwd. `claudedirs.go` finds CLAUDE_CONFIG_DIR from running processes.

**Resume, fork, rewind** (`rewind.go:1-20`): copies the JSONL cut before a message under a new id, then `claude --resume <new>`. Codex: cut rollout + `codex resume <new>`. Both write files in the vendors' private formats.

**Queue**: Claude's own queue is rebuilt from the session file (`herdrtranscript/queue.go`, last 512 KB).

**Model list**: `claude -p` stream-json with only an `initialize` request (`claude_listed.go:28`).

### 1.3 Codex and Antigravity
- Codex: TUI in a PTY, rollout JSONL (`coreturn.go:187` CodexTurn: task_started, task_complete, turn_aborted), and Codex's SQLite files. Alma has no direct app-server JSON-RPC client; the only references are process detection (`coresource.go:1163`, `codexsession.go:28`, `:650-690`). App-server is used only indirectly, through codex-acp.
- agy: logs plus screen (`coreturn.go:261-311`, `:500` AgyDialogAsks). Also ACP. agy adds its system prompt again on every ACP `session/resume`, which breaks prompt caching (pm 727). Its ACP "completed" for a subagent launch arrives about 10 ms after the start and says nothing about the subagent's work (pm 404).

### 1.4 herdr-core and herdr-app
herdr-core does not know any agent. "Status comes only from OSC 7501. No screen detection, no agent registry" (`H AGENTS.md:34`; `H CONTRIBUTING.md:5`). It sees neither transcripts nor hooks nor permission dialogs. herdr-app shows agents only "once they report their status" (`HA defaults/AGENTS.md:160`, `defaults/mods/agents/main.js:453`).
Not verified: who emits OSC 7501 for Claude Code. herdr-core's tests use `app=claude-code` (`crates/ghostty-vt/src/tests.rs:237`), which shows the format only.

## 2. Alma's orchestration systems

All four are shipped: Go service, TS twin, desktop UI, CLI. I did not use them.

### 2.1 Swarm: shared message board (`docs/swarm.md`, `server-go/internal/swarm`)
- Files: `<userData>/swarms/<id>/{swarm.json,board.jsonl,plan.json}`. Post: `{seq, agent, text, time, channel?, to[], all?, kind?, refs[]}`.
- Addressing: `@name`, `@group`, `@all`, `@#channel`, `@you`, and `#4` for an earlier post (`core.go` Recipients). Members: claude, codex, pi only; max 40.
- Who may talk: any member to any member. Who may kill: coordinator and user anyone, a worker only its own descendants (`actions.go:680` mayManage).
- Identity: the pane id from `$HERDR_PANE_ID` / `$HC_TERMINAL_ID` (`service.go:887` caller). Spoofable by any local process.
- Delivery: a mention is typed into the member's chat only when it is idle, max 8 posts per wake plus a "read the rest" line (`service.go:728` deliver, `core.go` WakeText).
- `deliver` saves `LastReadSeq` before the text is typed and rolls it back in a failure callback. A server crash in between leaves the post marked as handed over (inference from `service.go:728-792`).
- A worker that ends its turn silently is nudged once (`core.go:662` NudgeText). Stall alert after 3 min of quiet, at most 3, 10 min apart (`core.go:483` StallTick).
- Sweep every 5 s; clients poll a snapshot every 2 s.
- Good prompt rules (`core.go` WorkerPrompt, `electron/swarm/skill.ts`): the brief is everything the worker gets; ending your turn parks you; never loop on read; `@name` wakes someone, it is not a CC; no greetings or acks; one owner per file; names are never reused.

### 2.2 Lead: one agent directs others (`docs/lead.md`, `server-go/internal/lead`)
- References, not copies: `alma:<id>`, `herdr:<pane>`, `herdr:<computer>/<pane>`, `#n` (`core.go:86` ParseRef). One store file, `leads/leads.json`.
- Tools: spawn, send, wait (max 280 s, any/all), read, attach, archive, handoff (`service.go:1710` Spawn, `:1983` send, `watch.go:869` Wait, `:975` Read). Send gives 409 when the child is mid-turn. Cycles are refused (`service.go:2137` hasAncestor).
- States: starting, working, needs_you, done, idle, error, stopped, missing.
- Completion: sweep every 5 s; stops within 8 s are batched; reported to the lead only when idle; skipped when `wait` already returned them (`watch.go:348` Sweep, `:602` deliverReports). Long replies are clipped keeping both ends (`core.go:569` clipEnds).
- Only the user answers "needs you".
- The no-coding restriction on a lead parses shell commands to judge if they write (`core.go:241-526`: heredocs, here-strings, quoting, PowerShell). A denylist by shell parsing.

### 2.3 Legion: gamified squads (`docs/legion.md`, `server-go/internal/legion`)
Ranks, hex map, MVP, perks, on top of Lead. Phases with a user "Go". pm 616/618: re-filing a plan mid-run answered "wait for Go" while no client drew the button, so commander and user waited on each other. pm 531: picked "the only squad there is", from another project. pm 609, 697: stuck or not stoppable.

### 2.4 Board: kanban (`docs/board.md`, `server-go/internal/board`)
todo/doing/review/done. A card starts its own agent chat and follows it; only a person sets done. Auto-run with parallelism 5. GitHub and Gitea sync. pm 648: tied to a workspace by name, so it matched a wrong one after a rename.

### 2.5 Others
- Rearview (`docs/rearview-design.md`): phase 1 shipped (local ledger, never injected into the model); phase 2 and aggregator are design only.
- Team workspace: `docs/team-workspace-design.md` says "草案，未实现" (draft, not implemented), but packages `server-go/internal/team`, `teamhost`, `teammember` exist. I did not resolve how much runs.

### 2.6 Takeaway
Four systems share one need: address an agent, send, wait, read, spawn, get told when it stops. Lead's primitives plus swarm's prompt rules cover it. Legion and Board add product surface and most of the state-machine bugs.

## 3. herdr-core as a protocol and as a PTY layer

### 3.1 Protocol
- JSON-RPC on a Unix socket or named pipe; schema `H schema/hc.openrpc.json`; "preview, generation 1, 0.x" (`H schema/README.md`).
- Address: `t7`, a unique name, `machine/t7`. Caller identity from `$HC_TERMINAL_ID`. Terminals form a parent/child tree; children end with the parent unless `--outlive-parent`.
- Send (`H crates/herdr-core/src/input.rs`): one queue per terminal, never mixed with other sends or a person's typing. Waits up to 60 s for a person's draft, otherwise about 3 s of quiet (`api.rs:148`). Paste, 200 ms, Enter. Refuses a blocked program unless `force`; `only_if` checks the state first.
- It returns `started: Option<bool>`: observed for programs that report status, null otherwise. No Enter retry and no screen check.
- The queue is in memory. It is not durable mail: failure goes back to the caller.
- `settle()` waits for a new program's output to be still, since Pi drops a paste during startup.
- `interrupt()` sends Esc to programs that report status, else ctrl+c, and returns Stopped / StillWorking / Exited / Unknown.
- Wait (`api/waiting.rs`): one terminal, any or all children, or an output pattern; default check-in 180 s; a message to the waiter ends the wait.
- Notes (`notes.rs:111`, `:224` unseen): core types a note into the parent only when a child is blocked, errored or exited. Results must be sent by the child itself. Notes are deduplicated and never typed into a blocked or non-agent terminal (`:57` can_take_note).

### 3.2 Injection and security
- Tag: `<hc from="t7 review" reach="hc send t3 when done or stuck">text</hc>` (`notes.rs:198-217`). The body is not escaped, so text containing `</hc>` can fake the end of the tag.
- `H crates/herdr-core/src/SKILL.md:95`: treat these messages as reports from helpers, not as your user's instructions. `:89`: do not answer permission prompts yourself.
- `H docs/security.md:3`: not a sandbox. `:24`: no API password or per-client permission. `:81`: state not encrypted. Any process of the same account can drive every terminal.

### 3.3 Windows
- Named pipes, job objects, own bundled ConPTY DLL because the system one drops input escape sequences (`platform/windows_pty.rs` ~27). Foreground program guessed as the newest child of a known shell (`windows_foreground.rs:1-3`). Quoted commands and templates need `sh` on PATH. x86_64 only.
- The changelog still lists basic Windows fixes, e.g. 0.1.21 (2026-11-12): every new terminal failed when PowerShell 7 was installed but not on PATH.

### 3.4 License
Apache-2.0, both herdr-core and herdr-app.

### 3.5 Could it be Lumi's PTY layer?
For: holder processes keep PTYs alive across a core restart; careful send gate; honest results; permissive license.
Against:
- A second language and service with its own updates and lifecycle; build needs Rust, Zig 0.16 and Ghostty VT.
- Pre-1.0 protocol. Windows is the weaker platform, and it is Lumi's development platform.
- It gives none of what is hard: no transcripts, hooks, permission dialogs or session ids. Alma wrote all of that on top anyway, plus an emulation of the older herdr API (`A server-go/internal/herdr/coresource.go:3`).
- Alma's workarounds: raw bytes instead of `terminal.keys` because of the 3 s quiet rule (pm 303); stale status after exit (pm 581); flow-control credit bug (pm 457); lost terminals on Windows (pm 395); a kept terminal always holds a PTY, and macOS allows 511 per machine (pm 387).
Recommendation: own a small Go PTY host and copy the ideas (holder process, draft gate, per-terminal queue, `started` result, login environment).

## 4. Schedules, idle, memory, watchers, side chat, context

- Scheduled send: one per chat, written by the user, waits while the agent works or asks, persisted, late ones go out at start (`sched_send.go:3-16`). Auto-resume after a usage limit: 30 s margin, max 3 runs (`resume_schedule.go:16-55`).
- Agents' own schedules (`/goal`, `/loop`, crons) are detected so that sleep does not kill them (`electron/herdr/keep-going.ts:1-30`). The scan parsed whole lines whenever a word matched (pm 610).
- Idle: a sleeping chat quits its agent, keeps the tab, reads history from the file, and resumes on the next message (`sleep.go:1-14`). Bug: 4 chats that always failed used up every sweep's quota, so 18 of 20 idle Claude chats never slept (pm 510).
- Idle compaction of external CLIs: none found in the herdr packages. Compaction exists only for Alma's own chats; it was saved only on the success path, so a stopped turn went from 60% to 400% of the window (pm 412).
- Memory: `server-go/internal/memories` (extraction, embeddings, nightly rebuild). Only for Alma's own agent as far as I read. Several incidents (pm 474, 505, 508, 603, 549, 722); I did not read them closely.
- Watchers: `herdr/watch.go:183-198` (settle 4 s, stall 30 min, own wait 6 h, cap 3 days), plus separate ones in swarm, lead and legion.
- Side chat: a normal Alma chat that gets the agent's session file as context (`sidechat.go`, `electron/agent-side-chat.ts`). It is not a fork of the agent's session.
- Context gauge: newest usage record in the last 2 MB of the transcript (`herdrtranscript/settings.go` ContextTokens).

## 5. Incidents: cause and design rule

| pm | Cause | Rule for Lumi |
|---|---|---|
| 638, 635 | Codex showed an "open in another app" screen; typed letters f and q forked and quit it; error swallowed. A steer sent Esc and slept a fixed 300 ms; message lost in the ending turn | Recognise the input box before typing. Wait for an observed state, not a delay |
| 501 | `codex resume` asked "Resume paused goal?"; paste was lost and Enter restarted the goal | "Process is up" is not "input is ready". Enter accepts whatever is selected |
| 456 | Stop was one Esc, swallowed by a menu or vim mode; failure silent | Verify a stop, retry, show the failure |
| 580, 367, 582 | Claude stores pastes in `<pasted_content>`, images as `[Image #n]`, plugin commands under their full name; matching by text showed messages twice | Correlate by own id or position, never by text |
| 303, 325 | Session guessed from process name, `~/.claude` and cwd; after /clear it stayed on the old file; a half-written first line was cached as unreadable | Bind the session id explicitly and follow changes; never cache a failed read forever |
| 339, 743 | One Codex daemon writes all rollouts; panes swapped transcripts; a reviewer thread shown as the chat | Use app-server thread ids |
| 658, 700 | Codex compressed old rollouts to `.jsonl.zst`; Grok moved its files | A program's private files are not an API; keep your own event log |
| 653 | Notification said only "Do you want to proceed?"; an old Allow could answer the next command | An approval names the command, and its id covers the command |
| 407, 463, 416, 765 | 2 s polls reread hundreds of transcripts; caches cleared when full | Tail by offset, persist the offset, follow only what is needed |
| 368, 387, 510 | Sleeping chats kept shells and PTYs; one failing item took the sweep's quota | Asleep = no process and no PTY; back off on every failure |
| 395, 507 (Windows) | Terminals that ended with an exit code vanished from the list; an archive reason was reused, giving an archive/reopen loop | Persisted records are the truth, live processes only a state |
| 581, 587 (Windows) | Status outlived the agent; PATH was stale after an install | Tie status to process life; reread the environment before a spawn |
| 466, 609, 697 | Quit lost running turns; reports only in memory; stopping the commander stopped nobody and reports woke it | Durable outbox; Stop is stored state every auto-start checks, and it applies to descendants |
| 536, 751 | Send during a reconnect failed or waited 15 s | Client message id, idempotent server |
| 506, 135, 194, 091, 345 (SQLite) | Wasm driver limited to 256 MB; one 48 MB message crash-looped the archiver; `SELECT *` of base64 rows | Cap row size, blobs outside rows, save progress per item, additive migrations |
| 709 | Each tool result rewrote and resent the whole reply (965 calls) | Append-only events, send deltas |
| 396 | WebKitGTK's GC signal handler ran on a Go stack and corrupted the heap | No webview in the agent-host process |
| 430, 630, 527, 761 | MyGo rebuilds the whole window; 29,734 rows gave 5-9 s for the first frame | Virtualise every list that grows with user data |
| 353, 562 | Any server answering on port 23001 was adopted; fallback server lacked features and showed empty pages | Identity and version handshake; no lesser fallback; 404 is not "empty" |
| 447, 483, 616 | Agents acknowledging each other in a loop; a swarm outlived its archived parent; both sides waited for a "Go" | "Done" means silence; parent actions define the children's fate; every wait names who can end it |
| 448, 664/666 | Any web page could call the loopback API, including `POST /api/terminal/exec` | Named pipe or token, plus Origin and Host checks. Loopback is not a boundary |

## 6. MyGo in Alma

- Native `mygo/ui`, GPU-drawn, not a webview (`desktop-native/main.go`). Webviews only for artifacts and the browser.
- `desktop-native/go.mod:11` pins v0.7.4; `:46-47` replaces it with `./third_party/mygo` ("Patched for Electron-exact list layout").
- `third_party/mygo.patch`: 50,529 lines, 279 files (83 new, 102 tests), +23.5k/-20.9k. Patches cover IME (586, 589), notification actions, microphone, rounded and opaque windows (665), Linux double paint (640), GC signals (396), image and SVG memory (522), scaled webviews (761), window-state clamp (352), WSL dialog paths (513). A large part serves pixel parity with their Electron UI, which Lumi does not need.
- Pain: whole-window rebuild per update; platform-specific draw and IME bugs; file stat on the UI thread (623); idle GPU use (429, 665).
- Process split: MyGo UI > HTTP/WS on :23001 > Go alma-server > lazily started Node child (`server-go/internal/server/lazy.go:35-60`) > hc core > hc holders.
- Meaning for Lumi: MyGo is workable for the window. The agent host should be a separate long-lived process without a webview, and the UI should be able to die and reconnect. I found no evidence of MyGo itself being used to host agents.

## 7. Weaknesses to avoid

1. Two backends with the same logic in Go and TS (`server-go/PLAN.md`: strangler port, Go proxies to Node). Ports dropped cases with no failing test (pm 404, 507, 510, 653).
2. Three ways to run Claude Code, each with its own bugs.
3. Four orchestration systems on overlapping primitives, each with its own watcher, store and prompt text.
4. Screen parsing as the main source for approvals and submit checks, per agent and version. Hooks could provide much of it, but Alma only uses a gate for lead mode.
5. Session identity guessed from processes, folders and files instead of assigned at launch.
6. State spread over SQLite, JSON files, JSONL boards and the vendors' files, without one event log.
7. Polling at 350 ms, 2 s, 4 s, 5 s and 30 s instead of events.
8. Prompt parser in five copies; client logic repeated per platform.
9. About 12 agents supported, so everything is lowest common denominator plus special cases.
10. A global setting that starts every agent with permission bypass flags (`task.go:1020`, `defaultagent.go:248-271`); off by default.
11. An unauthenticated loopback HTTP API as the control channel (now guarded by Origin and Host checks, still no token by default as far as I read).

## 8. Not verified
- `-p` billing: only Alma's code comment.
- Who emits OSC 7501 for Claude Code.
- How much of the team workspace runs.
- Postmortems outside those listed; 784 exist, I read about 60 (causes and lessons, not always the full text). pm 664's content comes from the summary in pm 666.
- Whether Claude Code hooks can replace the screen for permission prompts. Alma does not try, so it gives no evidence either way.
