# Antigravity CLI (`agy`) - research notes for Lumi (2026-12-28)

Confidence tags: [H] official doc / own probe / source code read; [M] one good source or inference; [L] weak or unverified.
Raw material: `C:\Users\david\AppData\Local\Temp\claude\s\144760598101\scratchpad\agy\` (`changelog.txt`, `docs\*.md`, `strings.txt`, `acp-probe.log`, `bench\`).
No model turn was run. Everything about runtime behaviour comes from docs, changelog, or orca/t3code source, unless marked "probe".

## 0. Side effect to disclose
- My first `agy --version/help/models/changelog` calls triggered agy's background self-updater: **1.5.19 -> 1.6.4** (2026-12-28 10:19).
  Old binary kept: `C:\Users\david\AppData\Local\agy\bin\agy.exe.1798481987203072000.old`. Not rolled back.
- agy itself also wrote to `~/.gemini/antigravity-cli`: logs, `last_check.timestamp`, `updater/update_status.json`, refreshed `builtin/` skills, `media_cas/`, `conversation_summaries.db` schema. No hand edits. No agy process left running.
- Prevention: `AGY_CLI_DISABLE_AUTO_UPDATE=true` on every spawn (before 1.6.2 only the exact value `true` works). [H]

## 1. Integration surface
**Pick `agy acp`.** [H] Used by t3code, alma, and orca (structured chat). cumora uses stream-json.

| | `agy acp` | `agy -p` stream-json | PTY + hooks | remote-control / `agy server` |
|---|---|---|---|---|
| Streaming | message, thought, tool, diff, plan | step_update, text_delta | none structured (transcript tail) | UI protocol, undocumented |
| Mid-turn steer | yes: second `session/prompt` steers (1.5.0+) | no, one turn at a time | type into TUI | n/a |
| Queue | none native; client must queue | client must wait for `result` | TUI's own | n/a |
| Permission requests | `session/request_permission`, elicitation for ask_question | none; soft-denied | visible in TUI only; no hook event | in Google's UI |
| Resume / fork / rollback | load, resume, list, fork, fork-at-message; **no rewind** | `--conversation` | `/resume`, `/fork`, `/rewind` | n/a |
| MCP per session | `session/new` stdio + HTTP | no flag | no (profile/workspace config) | no |
| Model / effort | config options, live | flags at launch | flags, `/model` | n/a |
| Usage | `usage_update` per model call; `/usage`; `agy usage --json` | cumulative in `result` | `/usage` | n/a |

Sources: https://antigravity.google/docs/ide/extensions/acp/ , https://antigravity.google/docs/cli/headless/ , https://antigravity.google/docs/remote-control/ , changelog.

### Probe (initialize only)
0.33 s; agentInfo version 1.6.4; protocolVersion 1; `loadSession`; prompt image/audio/embeddedContext; sessionCapabilities resume, close, load, list, additionalDirectories, fork; mcp http; `_meta.antigravity`: tier, systemPrompt.append, autoReview, turnUsage; auth methods oauth-personal, gemini-api-key, agent-platform. [H]

### ACP details that shape the adapter
- Flags: `--add-dir --agent --app-data-dir --gemini-dir --dangerously-skip-permissions --sandbox --process-per-session --log-file --disable-telemetry --ide-mcp-port --login --include-default-customizations`. [H]
- Modes default / accept-edits / auto / plan. No yolo mode over ACP, only the launch flag. Auto needs an OS sandbox (Win11 24H2+). [H]
- `session/cancel` also stops the session's subagents and background tasks. [H]
- `session/prompt` stays open while non-daemon background tasks/subagents run (1.5.14+). Later wake-ups stream with no open prompt (1.5.9+), so the adapter must accept updates and permission requests outside a turn. [H]
- MCP: lazy by default since 1.5.26 (through `call_mcp_tool`). Make Lumi's server eager: `_meta.antigravity.eagerMcpServers: ["lumi"]`, or per tool `_meta["antigravity/alwaysLoad"]`. Not persisted: pass servers again on resume/load/fork. [H]
- Caller identity: MCP `tools/call` carries `_meta["antigravity.google/root_conversation_id"]` (1.4.4+). The binary also has the strings `antigravity.google/conversation_id`, `parent_conversation_id`, `agent_name` [M, strings only]. A per-session token in the injected MCP URL/env is more robust.
- **MCP tool-call timeout: 180 s by default** (connect 300 s). `timeoutSeconds` in `mcp_config.json` raises it (-1 = off). https://antigravity.google/docs/mcp#mcp-server-timeouts [H]. I found no documented override for servers injected through ACP. [M] => a blocking `wait` tool must return in <180 s, or the agent ends its turn and Lumi wakes it with a new `session/prompt`.
- `systemPrompt.append` is accepted on session/new only and is persisted; do not resend it on reopen (orca #53195). [M]
- Child activity: root session shows child tool ids `<childUuid>:<...>` and notification `antigravity/session/child_update` (orca `antigravity-child-sessions.ts`). [M]
- One login per machine (OS keyring): two sessions cannot use two accounts at once. [M, orca comment]
- Workspace trust is exact-path; a trusted parent does not cover child worktrees. [M, orca]

### Known failure modes that others had to handle (from t3code / orca source comments) [M]
- Prompt left open without updates: t3code uses a 15 min inactivity timeout, plus a 30 min hold for lost background-command wakes.
- "agy takes concurrent prompts in any order": hold a steer until agy is working on the first prompt.
- After an explicit Stop, t3code recycles the agy process.
- Upstream API errors arrive as a chat message + `end_turn`; t3code reads the session SQLite log to detect them.
- The executed model is reported only in `transcript.jsonl`, not over ACP.
- Poisoned sessions (30 MiB inline media budget, INVALID_MEDIA, invalid thinking signature) fail forever; start a new session.
- `/name` anywhere after whitespace in prompt text runs a slash command; orca inserts a zero-width space.
- `initialize` can answer 250-300 ms before keyring auth is ready: transient -32000.
- Launch is heavy (about 1 GB unpacked per t3code); reuse processes.
- Advertising client fs write swaps diff edits for whole-file edits; t3code does not advertise it.

### Windows [H, changelog]
Fixed only recently: flashing console windows (1.5.32, 1.6.2), hooks with double quotes silently skipped (1.5.8), leftover stdio MCP children (1.5.1), CRLF edit failures (1.5.1/1.5.10), config reads under AV locks (1.6.3), `--continue` picking the wrong conversation on drive-letter case (1.6.2), junction-linked skills skipped (1.6.2). Hooks run through `cmd.exe`. Suggested floor: **1.6.2+**, version-gated, updater off.
Release speed: 1.5.19 -> 1.6.4 in about 4 weeks.

### Fallbacks
- stream-json: fine for unattended one-shot workers; no permissions, steering, or per-session MCP. Slash commands such as /model or /usage end the stream.
- `agy server` (1.6.0+): local shared server, protocol undocumented; do not build on it.
- ConversationService (local HTTP, `ANTIGRAVITY_LS_ADDRESS` + CSRF token in agent shells): create/list/get/update/delete only; no documented send or transcript read.

## 2. Billing, quota, terms
**Quota: same subscription pool** [H for "no separate meter documented"]. https://antigravity.google/docs/plans/ ; ACP `/usage` shows the account quota; headless "uses your cached credentials". A forum answer of 2026-12-24 says multi-agent workflows "share your subscription's normal quota, which concurrent agents consume faster" (https://discuss.ai.google.dev/t/217372).
Plans: Free/Plus weekly limit, Helium + Hydrogen only. Pro: 5-hour refresh up to a weekly limit. Ultra: highest. Gemini and Claude/GPT groups are metered apart.

**Terms (section 6, live text fetched 2026-12-28)** https://antigravity.google/terms
> "running the unmodified Antigravity harness through its supported interfaces-such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)-is permitted."

Prohibited: "(a) using entitlements or credentials (such as OAuth tokens) ... directly within third-party software ... outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users."
"Violations may result in suspension of your Antigravity access ... no impact on your broader Google account." Same rule in the FAQ: https://antigravity.google/docs/faq/

**Timeline**
- Before the change, forum answers said wrapping agy in third-party apps/agents was NOT allowed: 2026-10-19 (https://discuss.ai.google.dev/t/190447), 2026-11-12/13 (/t/199906, /t/199882). The answerers carry the "Regular" title; I could not confirm they are Google staff.
- About 2026-11-30 the terms were rewritten: https://9to5google.com/2026/11/30/google-antigravity-terms-account-bans/ , https://www.infoworld.com/article/4255695/ . These older answers are superseded.

**Suspensions reported AFTER the change, by users who say they used official `agy acp`** [M: self-reported, causes unconfirmed]
- 12-08 custom agent + systemPrompt.append from an OpenCode plugin: https://discuss.ai.google.dev/t/210892
- 12-09 ACP from a custom harness + Claude Code: /t/211638. Reply 12-15 by an account titled "Google": ACP use "is permitted"; cannot say why it was suspended.
- 12-19 orca: /t/215845 and /t/215834. 12-19 (suspended early Dec) other ACP tool: /t/216004.
- 12-26 Paseo UI, `agy acp`, 1.6.4: /t/218111.
- Also users who report no third-party tool at all: /t/219188 (12-28, clean install), /t/217782 (12-25). So false positives are not specific to ACP.
- Enforcement is automated, triggers are not disclosed ("cannot ... guarantee that patterns like ... will never trigger automated flags", /t/214354).
- **One appeal remediation per account; a repeat is reported as permanent** (InfoWorld, quoting a Google moderator, 2026-11-17). Several posters report waits of a week or more.
- This is a self-selected sample; there is no base rate.

Consequence: permitted by the text, but with a real operational risk of losing agy access. Suggested: explicit user opt-in with this warning; no token handling at all (use `agy acp --login`); one account; no account rotation; treat 403 TOS as terminal and stop retrying; keep agy optional.
Scheduled/unattended ACP: forum support declined to give a binding ruling (/t/217372).

Data use: consumer interactions may be used/reviewed for training unless telemetry is turned off. [H, terms]

## 3. Multi-agent features
### Swarm - the user's memory is right [H] https://antigravity.google/docs/swarm/
- `/swarm`, preview, all plans, added 1.5.5. The current conversation becomes coordinator.
- One shared ordered public board. Tools: `swarm{status|models|add|model|kill|title|channel}`, `post_message`, `read_board{since,channel}`, `swarm_wait{since,mentions_only}`. `@name`, `@group`, `@all`, `@#channel`. A waiting member wakes on mention: "`@name` is a wakeup doorbell, never a CC". Waiting costs nothing.
- Everybody can talk on the board; workers may add helpers and kill only their own; coordinator can kill any. Per-worker workspace: inherit/share/branch. Automatic stall monitor.
- Workers have no subagents, no direct messaging, no plugins and **no MCP servers**: "The board is its only channel". => **swarm workers cannot reach Lumi's MCP tools**, and members are limited to agy's own models.
- Off unless the user types `/swarm` (since 1.5.13 the agent cannot start one by itself).
- Good design reference for Lumi: sequence-numbered board, mention = wake, free wait.

### Subagents [H] https://antigravity.google/docs/subagents/
- On by default; the model decides. Tools `invoke_subagent`, `define_subagent`, `send_message(Recipient, Message)`, `manage_subagents(list|kill|kill_all)`. Built-ins research, browser, image-generator, self.
- "Agents communicate using unique agent conversation IDs across parent, child, and peer sessions, and can read each other's conversation transcripts." "Messaging an idle subagent automatically wakes it."
- Nesting: docs say 10; 1.6.4 changed the local default to 5.
- Definitions: `.agents/agents/<name>.md`, `~/.gemini/config/agents/`; frontmatter tools, excludeDefaultComponents, mainAgent, subagent, model, mcpServers, inheritMcp, inheritCustomizations.

### Others
`/teamwork` (paid; Sentinel, Orchestrator, Workers, Critic, Auditor), `/run-workflow` (all plans; Python script; asks for approval; agents do not see each other), `/boost` (paid), Orchestrator model row. `docs/teams` is about billing, not agent teams.

### Disabling native subagents
No global CLI setting found in settings.md / cli_reference.md. The Python SDK has `enable_subagents=False`; the CLI does not document it. Options (none verified with a model turn):
1. PreToolUse hook, matcher `invoke_subagent|define_subagent|run_workflow`, returns `{"decision":"deny"}` [M]. User hooks fail open on crash/timeout.
2. Launch with `--agent <custom>` whose `tools` omits them [M].
3. Instruction in `systemPrompt.append` [L].

## 4. Hooks [H] https://antigravity.google/docs/hooks/
- Files: `.agents/hooks.json` (trusted workspace), `~/.gemini/config/hooks.json`, plugins. Also run under `agy acp`.
- Events: SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop; UserPromptSubmit through portable plugins (1.6.1+).
- Payload: conversationId, rootConversationId, workspacePaths, transcriptPath, artifactDirectoryPath, modelName, lastUserInput, hookEventName, cwd.
- **Inject context: yes.** SessionStart / PreInvocation / PostInvocation return `injectSteps`; PreInvocation fires before every model call, so it works mid-turn.
- **Keep going: yes.** Stop returns `{"decision":"continue","reason":...}` (about 10 consecutive by default); PostInvocation has `force_continue`.
- No event for permission requests or subagent start/stop. Default timeout 30 s; user hooks fail open since 1.5.25.
- With ACP, steering already covers injection, so hooks are optional there. They matter for PTY sessions.

## 5. Memory and rules
- `/learn` page: "Agents don't remember conversations." [H]
- But 1.6.4 ships a built-in `/memory` skill ("what the agent remembers across chats"), and the binary has a memory store (`MEMORY.md`, `topics/<slug>.md`, `preferences.md`, global/project scope, `finish_consolidation`, `native_memory_enabled`). No changelog entry, docs page or off switch found. Reading: rolled out by server flag. [L-M]
- Practical control: separate `--gemini-dir` / `--app-data-dir`; also check the profile for memory files.
- Rules [H] https://antigravity.google/docs/rules/ : `AGENTS.md` and `GEMINI.md` in the workspace folder and each parent up to repo root, `.agents/rules/*.md`, global `~/.gemini/{AGENTS,GEMINI}.md`, `~/.gemini/config/...`. Not CLAUDE.md. 24 KB per file, 20,000 tokens total.
- agy creates empty `.gemini/skills` and `.agents/skills` in workspaces (t3code docs). [M]

## 6. Storage
- `~/.gemini/antigravity-cli/conversations/<uuid>.db`: SQLite with protobuf payloads, undocumented. [H, schema read locally]
- `~/.gemini/antigravity-cli/conversation_summaries.db`: titles, workspace, status, parent, nesting depth, FTS5. [H]
- `<app-data-dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`: plain JSONL; path handed to hooks as `transcriptPath`. Best source for "read another agent". [H for path; format seen only in docs/orca/t3code because local conversations are empty]
- App, CLI and IDE use different app data dirs.

## 7. Models
- This machine's account lists only `gemini-helium-*` and `gemini-4-hydrogen-*` (low..xhigh). Per the docs, Neon, Carbon and Claude need paid Pro or Ultra => the signed-in account **looks like** Free/Plus/trial tier [M: inferred, plan not read].
- Docs https://antigravity.google/docs/models/ : Neon (512K), Carbon, Helium, Hydrogen, Orchestrator; Claude Sonnet 5.5 / Opus 5.5 on paid Pro/Ultra. GPT for consumer plans: unclear.

### What Gemini 4 is comparatively good at
Three-way table (Google's numbers unless noted; competitors mostly self-reported): https://ofox.ai/blog/gemini-4-neon-vs-claude-opus-5-5-vs-gpt-6-2-sol/
- **Long context: strongest signal.** GraphWalks 256k-1M: Neon 95.2, Sol 80.1, Opus 66.8 (Google self-computed).
- **Video/multimodal:** LVBench 89.0 vs 87.6 (Sol) / 83.7 (Opus); MKA (Artificial Analysis) 56.5 vs 52.7 / 53.0. Chart reading: Sol ahead (75.1 vs 73.5). No frontend/UI benchmark found.
- **Repo-wide bug finding:** SWE-sweep ("repository-wide bug discovery and fixing") 39.0 in agy vs 10.1 (Opus in Claude Code) / 8.3 (Sol in Codex); neutral mini-SWE harness: 12.8 vs 3.6 / 11.6. Google self-computed; much of the lead is agy's fan-out tool. Independent code-review test: Neon 102/102 planted bugs, Opus 101, Sol 97, but Neon took 148 s vs 65 s for Opus (https://qodex.ai/blog/gemini-4-neon-vs-claude-opus-5-5-vs-gpt-6-2-sol).
- **General agentic coding: roughly level.** Terminal-Bench 4.1: 65.2 vs 65.8 (Opus) / 61.5 (Sol). FrontierCode 2.0: 46.2 vs 47.3 / 43.8. AA Coding Agent Index: Neon 58.6, #1 at launch.
- **Speed/cost: not Neon.** AA Intelligence Index per task: Sol $1.01 / 8.5 min, Neon $6.44 / 21.5 min, Opus $10.04 / 24.5 min. Helium is the cheap one: index 50.1, $1.72, 15.7 min per task vs Hydrogen 52.3, $4.42, 32.0 min (https://www.orcarouter.ai/blog/gemini-helium-coding-agent-index, citing Artificial Analysis).

### Hypothesis "Gemini is good at performance optimization": not established
- For: Google used Gemini 4 in Antigravity to speed up 9 of the 10 most-cited open-source simulation engines, by up to 54% on workflow bundles, 63 PRs merged upstream (https://antigravity.google/blog/accelerating-simulation-engines-with-gemini/). Real merged work, but a vendor case study with no other model compared.
- Against / missing: GSO, the main optimization benchmark (https://gso-bench.github.io/), has **no Gemini 4 entry**. Top: Claude Fable 5.1 88.2, GPT-6 Astra 79.4, Fable 5 78.4, GPT-5.6 Sol 76.5 (2026-09-27, new elicitation). Earlier Gemini trailed: 3.1 Pro 22.6 vs GPT 5.4 xhigh 31.4 and Opus 4.6 33.3 (Feb-Mar 2026). SWE-fficiency: Gemini 3 Pro 0.102 vs Opus 4.5 0.225; no Gemini 4.
- These benchmarks are noisy (https://arxiv.org/abs/2607.01211).
- To settle it: run the same profiling task through the three harnesses in Lumi.

## 8. Open
- Nothing was verified with a model turn: steering, eager MCP, subagent-deny hook, resume with re-injected MCP, transcript format.
- Which plan the local account has; whether the user accepts the suspension risk.
