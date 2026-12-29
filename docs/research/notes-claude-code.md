# Claude Code notes for Lumi

Checked 2026-12-28 against code.claude.com docs, the CHANGELOG (latest entry 2.1.358), support.claude.com, Anthropic's terms, and strings in the installed binary (`claude` 2.1.358). No model session was started, so nothing here is runtime-tested. "Binary" means a string found in `claude.exe`: evidence that something exists, not a contract.

Confidence: **H** = current official doc says so. **M** = official but incomplete, or inferred from two sources. **L** = binary string or inference only.

---

## 1. Billing and policy

### 1a. Does `claude -p` / Agent SDK cost extra? No, not today (H)

Source: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan (page dated Oct 30, 2026)

> Update October 7, 2026: Claude Max, Ultra, and Team plans now include monthly API credits. They cover the Claude API, Claude Managed Agents, and the Claude Agent SDK and claude -p when you run them with an API key from your linked Claude Console organization. Nothing changes for your plan: when you're signed in with your Claude plan, the Claude Agent SDK and claude -p still draw from your subscription limits.

> Update June 15, 2026: We've paused the previously-announced changes to Claude Agent SDK usage. For now, nothing has changed: Claude Agent SDK, claude -p, and third-party app usage still draw from your subscription limits.

Timeline (items marked * are press reports, secondary):
- Jan 9, 2026*: Max OAuth blocked in clients that spoofed Claude Code.
- Feb 2026*: docs clarified the OAuth rule (The Register, 2026/02/20).
- Apr 4, 2026*: third-party harnesses such as OpenClaw moved to "extra usage".
- May 13-14, 2026*: separate monthly Agent SDK credit announced for June 15 (Pro $20, Max 5x $100, Max 20x $200) (VentureBeat; The Register 2026/05/14; InfoWorld 4171274).
- June 15, 2026: that change paused (support article above; also The New Stack*).
- Oct 7, 2026: a different thing, monthly API credits, launched.

So the belief that headless/SDK use costs extra matches the change announced in May, which never took effect. "Paused" and "For now" mean it could return.

API credits: https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans
- Max $100, Ultra $200, Team $20/$100 per seat (pooled cap $500); not Pro. Claimed into a linked Console org; used with an API key.
- "Is this the same as the Agent SDK credits announced in June? No. That credit isn't available."
- "When you're signed in with your Claude plan instead, claude -p and Agent SDK usage still draw from your plan's usage limits and don't use your API credits."

Limits: https://support.claude.com/en/articles/11145838 - Pro/Max have 5-hour and weekly limits; Ultra weekly only; a separate weekly Fable limit on Max/Ultra.

Traps:
- `ANTHROPIC_API_KEY` in the environment overrides the subscription and bills the API. Lumi must scrub it from child environments.
- `--bare` never reads OAuth (API key only), so it cannot run on a subscription.

### 1b. May a third-party product drive the user's own Claude Code? (H for the rule, M for how it applies to Lumi)

https://code.claude.com/docs/en/legal-and-compliance
- Running Claude Code in your product "requires agreeing to our Commercial Terms of Service and complying with the conditions below": "The Claude Code binary must not be modified"; may not "remove, disable, or restrict any authentication method built into it"; "Customers may not pay for, resell, or intermediate Claude usage on their end users' behalf." Each end user authenticates with their own credentials, and subscription plan credentials are listed.
- "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens"
- "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription"
- Developers building products, "including those using the Agent SDK, should use API key authentication".
- "Advertised usage limits ... assume ordinary, individual usage of Claude Code and the Agent SDK."
- You may say in plain text that the product runs Claude Code; no Claude names or logos in the product name or logo. Enforcement may come without prior notice.

https://code.claude.com/docs/en/agent-sdk/overview
> Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK.

https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account (third-party tools section)
> The preferred way to access Anthropic services using third-party software, tools, or services ("third-party tools"), including open-source projects, is through API key authentication ... Anthropic may at its discretion allow paid subscribers who have enabled usage credits to use certain third-party tools ... but reserves the right to draw use of such third-party tools from usage credits rather than subscription limits.

> Use of third-party tools that misrepresent their identity to Anthropic's servers, attempt to route third-party traffic against subscription limits, or otherwise violate applicable terms or policies is prohibited

Commercial Terms D.4 (https://www.anthropic.com/legal/commercial-terms, effective Jun 17, 2025): may not "access the Services to build a competing product or service ... or resell the Services except as expressly approved by Anthropic", nor "reverse engineer".

Consumer Terms (https://www.anthropic.com/legal/consumer-terms, effective Oct 8, 2025), prohibited:
> Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise.

Reading (mine, not Anthropic's):
- Launching the user's own unmodified binary with their own login fits the legal page's explicit allowance.
- Embedding the Agent SDK package and running it on claude.ai login is the prohibited or approval-needed case.
- `claude -p` from the user's own binary sits between: same binary, but docs call it "the Agent SDK via the CLI".
- "Route third-party traffic against subscription limits" is broad and not defined for a wrapper around the real binary. This is the main residual policy risk.
- **PTY automation of interactive mode: no page read addresses it.** The consumer clause on "automated or non-human means" could reach it; "explicitly permit" covers documented automation surfaces more clearly than keystroke injection.
- The AUP (effective Dec 8, 2026) says nothing on PTY automation.

---

## 2. Hooks

https://code.claude.com/docs/en/hooks (H unless noted)

**Events:** SessionStart, Setup, UserPromptSubmit, UserPromptExpansion, PreSkillShellCommand, PreToolUse, PermissionRequest, PermissionDenied, PostToolUse, PostToolUseFailure, PostToolBatch, Notification, MessageDisplay, SubagentStart, SubagentStop, TaskCreated, TaskCompleted, Stop, StopFailure, Interrupt (2.1.335+), TeammateIdle, InstructionsLoaded, ConfigChange, CwdChanged, DirectoryAdded, FileChanged, WorktreeCreate, WorktreeRemove, PreCompact, PostCompact, PreModelSwitch, PostModelSwitch, Elicitation, ElicitationResult, SessionEnd.

No settings hook is dedicated to an incoming peer message; those fire UserPromptSubmit. Mods do have `session.receive` and `session.send`.

**Transports:** `command`, `http` (POST JSON), `mcp_tool`, `prompt`, `agent` (experimental). SessionStart supports only `command` and `mcp_tool`, and `mcp_tool` is skipped at launch.
**Timeouts:** 600 s command/http/mcp_tool; 30 s UserPromptSubmit, Interrupt, ModelSwitch and prompt hooks; 60 s agent; 10 s MessageDisplay; SessionEnd 1.5 s budget.

**Common input:** session_id, prompt_id, transcript_path ("written asynchronously and may lag"), cwd, scratchpad_dir, permission_mode, effort, model and context_window.context_window_size (2.1.345+), hook_event_name, agent_id, agent_type.
**Common output:** continue, stopReason, suppressOutput (no effect), systemMessage, terminalSequence. additionalContext, systemMessage and stdout are capped at 10,000 characters (over that: file plus 2,000-character preview). additionalContext is wrapped in a system reminder; text phrased as out-of-band commands can trigger injection defenses.

| Event | Input beyond common | Output |
|---|---|---|
| MessageDisplay (2.1.152+) | turn_id, message_id (not the API id), index, final, delta | displayContent (display only) |
| Stop | stop_hook_active, last_assistant_message, background_tasks[], session_crons[] | decision:block + reason, or additionalContext, continues the turn |
| SubagentStop | Stop fields + agent_id, agent_type, agent_transcript_path | same as Stop |
| UserPromptSubmit | prompt, session_title, attachments (2.1.348+) | block/reason, additionalContext, sessionTitle, suppressOriginalPrompt; cannot rewrite the prompt |
| SessionStart | source (startup/resume/clear/compact/fork), model, agent_type, session_title; on resume/fork also seconds_since_last_response, context_tokens, prompt_cache_likely_expired, estimated_cache_write_usd | additionalContext, initialUserMessage (only -p/SDK/VS Code/cloud), sessionTitle, watchPaths, reloadSkills |
| PreCompact | trigger (manual/auto), custom_instructions | exit 2 or block stops it; stdout becomes summary instructions |
| PostCompact | trigger, compact_summary | - |
| Notification | message, title, notification_type | - |
| PermissionRequest | tool_name, tool_input, permission_suggestions, mcp_server (no tool_use_id) | decision {behavior allow/deny, updatedInput, updatedPermissions, message, interrupt} |
| Elicitation | mcp_server_name, message, mode, url, elicitation_id, requested_schema | action accept/decline/cancel + content |
| ElicitationResult | Elicitation fields + action, content | - |
| TeammateIdle | teammate_name, team_name | exit 2/block keeps it working |
| Interrupt | source (user/session/system), reason, via | - |
| StopFailure | error, error_details, last_assistant_message | - |

- **MessageDisplay is not token streaming.** Interactive: batches of newly completed lines, assistant text only, and the hook blocks display of each batch. `-p`/SDK: one call per message with the full text.
- Stop does not run on a user interrupt (Interrupt) or API error (StopFailure). Blocking is capped at 8 in a row (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`, 0 disables the cap).
- SubagentStop also fires for internal agents (prompt suggestions, /btw) with empty agent_type. In auto mode the subagent's real report is in the `SubagentHandback` tool input `message`.
- notification_type: permission_prompt (after ~6 s), idle_prompt (after ~60 s), auth_success, auth_storage_failure, elicitation_dialog, elicitation_url_dialog, elicitation_complete, elicitation_response, agent_needs_input, agent_completed, quota_auto_resume_fired/stale/disabled, plugin_notification. For an immediate signal use PermissionRequest.
- PermissionRequest does not fire for sandbox network requests; exit 2 is not a decision.

**Waking an idle session with hooks:** only `asyncRewake: true` command hooks. The process runs in the background; exit code 2 wakes Claude immediately even when idle, with stderr (or stdout) shown as a system reminder. A plain `async` hook's output waits for the next user interaction. `timeout` applies to asyncRewake. 2.1.333 caps quick-exit wake loops at 8 in a row. Ignored on Interrupt.

---

## 3. Pushing a message into a running interactive session

| # | Path | Starts a turn when idle | Lands mid-turn | How Claude sees it |
|---|---|---|---|---|
| 1 | Mod, `$.prompt.submit` | yes | yes, with `wait:false` | "The <plugin> plugin sent a message", or bare text with `asUser:true` |
| 2 | Inbox socket / named pipe | yes | yes, between tool calls | message from another Claude session, not the user |
| 3 | `-p` with stream-json input (not a TUI) | yes | yes, `priority` | user message |
| 4 | asyncRewake hook | yes, once per arming | not checked | system reminder |
| 5 | PTY typing/paste | yes | yes, after current tool calls | typed text, or marked as pasted when collapsed |
| 6 | Channels | yes | no, next turn | `<channel source="...">` |
| 7 | `claude --resume <bg id> "prompt"` | yes | sent as next turn | prompt |
| 8 | Remote Control | yes, by a person in claude.ai | - | user |
| 9 | additionalContext from other hooks | **no** | yes (PostToolUse, PostToolBatch, Stop) | system reminder |

### 3.1 Mods (H on docs, runtime untested)
https://code.claude.com/docs/en/plugins/mods/api#start-a-turn-from-a-background-job, plus the type declarations (`d.ts`).
- In-process plugin event handlers, on by default since 2.1.287 on all plans; run in terminal, Desktop, VS Code and `-p`. Per launch: `--plugin-dir`.
- `$.prompt.submit({text})` waits for idle, then starts a turn. `wait:false`: "lets the prompt enter the running turn of the main conversation, after the tool calls under way ... It interrupts nothing, may wait to start the next turn, and speaks for no person, `asUser` or not."
- `asUser:true`: "Submit the text as the person's own words, read bare without the "The <plugin> plugin sent a message" frame"; the transcript still names the plugin. `consent` makes a turn count as the person's only when tied to a real act by them in the plugin's UI.
- After Esc, submits are refused until the user next sends input.
- Also: `$.session.compact`, `$.session.load` (resume/branch/rewind in the terminal, between turns), `$.session.messages` (structured transcript, newest 4096), `$.session.usage`, `$.turn.abort`, `$.session.send`/`append`, `$.command.run`; events `session.state` (busy/waiting/idle), `session.receive`, `turn.start/step/complete` (`turn.step` streams chunks), `tool.call`, `tool.check`, `agent.spawn` (can deny).
- Bridge to Lumi: `$.http.fetch` (30 s, 4 MiB body) or `$.process.open` (2.1.336+, bidirectional stdio). No Node APIs.
- Turned off by `disableAllHooks`, `--safe-mode`, `--bare`, and before folder trust. Admins can block with `disableSideloadFlags` (rejects `--plugin-dir`, `--agents` and `--mcp-config`) or `allowManagedModsOnly`. On Team/Enterprise a default guard refuses `--plugin-dir` mods hooking some events (`classic.*`, `session.compact`, system prompt).
- I found no "experimental" or stability label in the mods pages (keyword search only). The API is new and moving fast.

### 3.2 Inbox socket (H for existence and behaviour, L for payload format)
https://code.claude.com/docs/en/cross-session-messaging
- On by default. macOS/Linux 2.1.224+; native Windows 2.1.234+ per docs (the CHANGELOG lists Windows under 2.1.239). Same-machine traffic does not go through Anthropic.
- Unix socket or Windows named pipe. Address in `/status` and `CLAUDE_CODE_MESSAGING_SOCKET`, token in `CLAUDE_CODE_MESSAGING_TOKEN`; both are exported to hooks (including SessionStart) and Bash. On Windows the first line must be `{"type":"auth","token":"..."}`.
- Payload line, from the binary only:
  `{"type":"user","message":{"role":"user","content":"hello"}}` followed by a newline.
- Hidden flag `--messaging-socket-path <path>` (binary; not in `--help` or docs). On Windows it must be `\\.\pipe\<name>`. Would let the launcher choose the address. Undocumented, so do not depend on it.
- Local registry `~/.claude/sessions/<pid>.json` (seen on this machine; not in the docs I downloaded): sessionId, cwd, kind, status, name, messagingSocketPath, version, peerProtocol; a `.key` file sits beside it. I did not open the key. Prefer `claude agents --json` and the SessionStart env vars.
- Framing (binary): "This is from another Claude session, not your user. After completing your current task, decide whether/how to respond." Tag `<cross-session-message from=... from-session=... hop-chain=... from-name=... from-mode="bypass|prompting" from-plugin=...>`.
- Never counts as user consent. Slash commands arrive as plain text.
- `crossSessionInbound`: accept / hold / refuse, settable per launch with `--settings`. By default messages are held when the receiver bypasses permissions unless the sender identifies as bypassing too. Hold dialog expires after 5 min.
- Limits: ~1M characters, 50 queued, bursts refused, identical repeats dropped, connection closed after 30 s without a complete line. `--bare` and `--restricted` don't bind.
- `notify_when_idle` on SendMessage: one-shot idle notice, 12 h expiry, same machine (2.1.236+).
- Binary strings mention a server-side gate ("cross-session messaging gate off (will late-bind if a GrowthBook refresh enables it)"), so availability can change remotely (L).

### 3.3 Headless streaming instead of a TUI (H)
https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage
`claude -p --input-format stream-json --output-format stream-json` from the user's own binary. `priority`: `next` (default) is read in the same turn once running tool calls finish; `later` waits for the turn to end; `now` interrupts, or, with a `uuid` and human origin on 2.1.286+, backgrounds work that can continue. `shouldQuery:false` appends without a turn. Costs: no TUI, no teammates.

### 3.4 PTY (H on docs)
https://code.claude.com/docs/en/terminal-config#how-claude-treats-pasted-text
- Over 800 characters or more than three lines collapses to `[Pasted text #N]`, and "Claude sees the content behind each `[Pasted text #N]` placeholder marked as text you pasted from somewhere else rather than typed. Pastes can reach Claude unmarked, such as in your first session after an install". So authority is weaker, and not consistently so.
- Typed while busy: queued, read after the current tool calls; slash commands wait for turn end. Open dialogs can swallow input. The CHANGELOG shows repeated paste bugs (e.g. 2.1.339).
- PTY and mods are the only ways found to run slash commands from outside.

### 3.5 Channels (H)
https://code.claude.com/docs/en/channels, https://code.claude.com/docs/en/channels-reference
Research preview. `--channels` takes only allowlisted plugins; a custom one needs `--dangerously-load-development-channels server:<name>` with a confirmation dialog each launch, and is ignored in `-p`. Team/Enterprise need `channelsEnabled`. No ack; drops are silent. While busy, events are "delivered together on the next turn". Has a permission relay. Not shippable for Lumi.

### 3.6 Background sessions and the supervisor (H; research preview)
https://code.claude.com/docs/en/agent-view
- `claude --bg "prompt"`, `attach`, `logs`, `stop`, `respawn`, `rm`, `claude daemon status|logs|stop`. State files under `~/.claude/daemon*` and `~/.claude/jobs/` are not a stable interface.
- `claude agents --json [--all] [--cwd]` is "the supported way to read session state from outside", interactive sessions included: cwd, kind, startedAt, id, state, pid, status (busy/waiting/idle), waitingFor, sessionId, name.
- Idle unattached sessions may be stopped after 1 h. Same quota as interactive. Off: `CLAUDE_CODE_DISABLE_AGENT_VIEW=1`.

### 3.7 Remote Control (H)
Relay through claude.ai, subscription login only, for people. No public client API found.

---

## 4. Agent teams, workflows, Projects

**Teams** - https://code.claude.com/docs/en/agent-teams (H). "experimental and disabled by default"; `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`.
- A teammate is an Agent call with a `name` in an interactive session (not `-p`/SDK). Config `~/.claude/teams/session-<first 8 of session id>/config.json`, mailboxes `~/.claude/teams/{team}/inboxes/{agent}.json`, tasks `~/.claude/tasks/{team}/`.
- Any teammate can message any other by name. The idle notification to the lead includes the final answer.
- In-process by default; split panes need tmux or iTerm2, so not native Windows.
- Plan approval: a teammate in plan mode is auto-approved by Claude Code unless the mode changed.
- Limits: one team per session, no nested teams, in-process teammates are not resumed, fixed lead, no per-teammate permission mode at spawn, no background subagents from in-process teammates. Permission prompts go to the lead.
- Cost: "approximately 7x more tokens than standard sessions when teammates run in plan mode" (https://code.claude.com/docs/en/costs). 3-5 teammates recommended.

**Workflows** - https://code.claude.com/docs/en/workflows (H). A script orchestrating subagents; all paid plans (Pro opts in); 16 concurrent by default (`CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`, 1-256); no input mid-run.

**Projects** - https://code.claude.com/docs/en/claude-projects (H). Public beta. A coordinator conversation plus threads that run as cloud sessions (optionally on your computer), github.com repos, Claude only.

---

## 5. Turning off built-in delegation per launch

https://code.claude.com/docs/en/sub-agents, /tools-reference, /cli-reference, /env-vars, /workflows (H)

- Agent tool: `--disallowedTools "Agent" "Workflow"` or `permissions.deny` via `--settings`. A bare name removes the tool from context. Per type: `Agent(Explore)`. Must be passed again on resume.
- Workflows: `CLAUDE_CODE_DISABLE_WORKFLOWS=1` or `disableWorkflows: true`.
- Teams: off unless enabled; set `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=0` in case the user enabled them.
- Native peer messaging: deny `SendMessage` and `ListAgents`, and `crossSessionInbound: refuse`. Refusing also closes path 3.2, so do not combine it with the socket.
- Softer: `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`, `CLAUDE_CODE_FORK_SUBAGENT=0`, `CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS=1`, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`; a mod can deny in `agent.spawn` with a reason that points at Lumi's tool.
- `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS=1` works in `-p`/SDK only.
- `--tools` is an allowlist for built-ins only (MCP tools unaffected), but such sessions cannot `/fork`.

Lost: context-isolated exploration (Explore/Plan), background subagents, forks and `/subtask`, workflows, /deep-research, ultracode. Skills that run in or spawn subagents probably degrade (M, not tested).

---

## 6. Fork, resume, rewind

https://code.claude.com/docs/en/sessions, /checkpointing, /agent-sdk/typescript (H unless noted)

- `--fork-session` with `--resume`/`--continue`: new ID, SessionStart source `fork`, permission grants not carried. `--session-id <uuid>` works for new interactive sessions. `--resume` takes an id, name or absolute .jsonl path. `--mcp-config`, `--plugin-dir`, `--settings` and `--tools` must be passed again.
- Two processes on one session interleave writes and lose messages. Lumi needs a one-owner lock per session.
- Resume at a message: `--resume-session-at` / SDK `resumeSessionAt` is print-mode/SDK only ("Only the Agent SDK and print-mode resumes read the pair"); the flag is hidden from `--help`. For a TUI: SDK `forkSession(sessionId,{upToMessageId})` makes a truncated copy the CLI can resume, or mod `$.session.load`.
- `/rewind`: conversation only, code only, both, or summarize from/up to here. Interactive menu only. Rewound messages stay in the transcript and "can return if you exit before your next prompt".
- `/branch` copies and switches in the same process; `/fork` makes a background-session copy; `/subtask` runs a forked subagent.
- `/btw`: works while busy, one response, no tools, not added to history. Human overlay only.
- Transcript JSONL: "The entry format is internal to Claude Code and changes between versions, so scripts that parse these files directly can break on any release." Alternatives: hooks, `-p --output-format json`, SDK `getSessionMessages()`, `/export`, mod `$.session.messages()`.
- Files: `~/.claude/projects/<cwd, non-alphanumerics as ->/<session-id>.jsonl`, deleted after `cleanupPeriodDays` (30).
- Sessions started inside another Claude session may not be saved or listed. Scrub inherited `CLAUDE*`/`CLAUDECODE` variables, or set `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1`.

---

## 7. Compaction and prompt cache

https://code.claude.com/docs/en/prompt-caching, /settings-reference, /model-config, /statusline, /env-vars (H)

- Main conversation, `-p` and SDK included: **1 h TTL on a subscription within plan usage**; 5 min on usage credits, API key or cloud providers. Subagents, teammates and compaction: 5 min.
- Overrides (2.1.242+): `CLAUDE_CODE_PROMPT_CACHE_TTL`, `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` (`5m`|`1h`); also `ENABLE_PROMPT_CACHING_1H`, `FORCE_PROMPT_CACHING_5M`.
- Cache is invalidated by: model switch, effort change, connecting/removing an MCP server, toggling a plugin, denying a whole tool, compaction, upgrade. Fix the tool set and MCP servers at launch.
- Auto-compaction: current native-1M models compact near 400K by default, later in some cases. `--autocompact`, `autoCompactWindow`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (>=100k), `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, `DISABLE_AUTO_COMPACT=1` (manual /compact still works; also stops idle compaction).
- Idle compaction: `idleCompaction` on by default (2.1.290+). Interactive, 1 h TTL, context >=200,000 tokens (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`, floor 100,000), after about 1 h idle, before the cache expires. Fires PreCompact `auto`, which can block it.
- Triggering /compact from outside: typed through the PTY (runs at turn end) or mod `$.session.compact()`. Not by peer message: "a command in the message's text, such as /compact, arrives as plain text".
- Statusline JSON (set per launch with `--settings`): context_window {total_input_tokens, total_output_tokens, context_window_size, used_percentage, remaining_percentage, current_usage}, exceeds_200k_tokens, rate_limits.{five_hour,seven_day}.{used_percentage, resets_at} (Pro/Max/Ultra, after the first response), spend_limit, prompt_cache {warm, ttl, expires_at, hit_ratio, misses} (2.1.251+), cost, model, effort, session_id, session_name, transcript_path. Debounced 300 ms; `refreshInterval` >= 1 s. Setting it replaces the user's own status line for that launch.

---

## 8. Auto memory

https://code.claude.com/docs/en/memory#auto-memory (H unless noted)

- On by default locally. `~/.claude/projects/<project>/memory/`: `MEMORY.md` index (first 200 lines or 25 KB loaded at start) plus one topic file per memory, read on demand. Shared across worktrees of a repo. Exempt from transcript cleanup.
- Documented frontmatter: `type` (user | feedback | project | reference) and an automatic `modified` timestamp.
- Template in the binary (L):

```markdown
---
name: {{short-kebab-case-slug}}
description: {{one-line summary, used to decide relevance in future conversations, so be specific}}
metadata:
  type: {{...}}
---

{{memory content - for feedback/project types, structure as: rule/fact, then **Why:** and **How to apply:** lines. Link related memories with [[their-name]].}}
```

- Written by Claude during the session when it judges something useful. Strings also show a background extraction step (`tengu_extract_memories_*`), and the CHANGELOG mentions "memory extraction".
- Off: `autoMemoryEnabled: false` or `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (`0` forces it on). Redirect: `autoMemoryDirectory`, any settings scope including `--settings`.
- 2.1.348: MEMORY.md is no longer presented as must-follow instructions. 2.1.354: warning when over the limit.
- **Consolidation ("dream"): exists in the binary, undocumented.** Setting `autoDreamEnabled`: "Enable background memory consolidation (auto-dream). When set, overrides the server-side default." Its prompt starts "You are performing a dream - a reflective pass over your memory files." Strings show a minimum-hours and minimum-sessions gate and a `.consolidate-lock` file in the memory folder. No mention in the docs pages I downloaded or in the CHANGELOG. Whether it is on for this account is unknown.
- Consequence: if Lumi points several sessions at one shared memory directory, Claude may rewrite those files in the background. Set `autoDreamEnabled: false` with a redirected directory, or turn auto memory off and own memory in Lumi.

---

## Not verified

- Nothing was run: mod delivery, socket payload, `asUser` framing and hold behaviour all need a live test.
- Socket behaviour when the sender is a plain script rather than a Claude session: which label and hold rule apply.
- Whether Anthropic considers a PTY wrapper "third-party traffic against subscription limits".
- Press items in the 1a timeline were read as search results, not cross-checked against Anthropic posts.
