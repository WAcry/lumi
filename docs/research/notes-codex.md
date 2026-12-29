# Codex notes (source C:\git\agent\codex HEAD 966b4b198f 2026-12-27; full clone, not shallow; installed CLI 0.180.0)
All paths are relative to codex-rs/ unless noted. "off" = `codex features list` false on 0.180.0.

## 1. Multi-agent
### V3 EXISTS (the coordinator's "no v3 string" grep was wrong)
- `enum MultiAgentVersion { Disabled, V1, V2, V3 }` protocol/src/protocol.rs ~3603-3617; `uses_v2_runtime()` = V2|V3.
- PRs, all merged: #64735 (2026-11-30, 808f3345e9, V3 selector on V2 runtime), #64750 (11-30, 31d8ed6d0f, send_message wakes idle worker, followup_task removed), #65008, #65025, #65061 (12-01, 9f02599a9a, stop_agent replaces interrupt_agent), #65076 (12-01, b9cbe0d977, worker must report explicitly), #65866 (12-05, b787c57d57, board `post` as the report path when disable_direct_message).
- Shipped in releases since rust-v0.174.0, so the V3 code is in installed 0.180.0.
- NOT a feature flag. Selected by the model catalog field `multi_agent_version` (core/src/config/mod.rs multi_agent_version_override). Bundled models-manager/models.json: no model selects v3 (v2 for nearly all; v1 gpt-5.6-luna + codex-auto-review; null gpt-5.5). Server-refreshed catalog not checked (would touch ~/.codex).
- App-server reports V3 as `v2` (app-server-protocol/src/protocol/v2/model.rs:45-46).
- V3 tool set: spawn_agent, send_message, stop_agent, list_agents, wait_agent (core/src/tools/spec_plan.rs:1086ff). Prompt: prompts/src/model_messages/multi_agent.rs (root: "If using a shared channel, tell workers where to report results"; worker: "Your parent does not automatically receive your final answer. Report your result to your parent, then call stop_agent with your own canonical path").
- Success not auto-forwarded; errors still are (core/src/agent/control/completion.rs:97-112).

### V1 (namespace multi_agent_v1)
spawn_agent, send_input(target,message|items,interrupt), wait_agent(targets), resume_agent, close_agent. Thread-id addressing. Depth limit agents.max_depth default 1 (config/mod.rs:306); max threads 6 (config/mod.rs:296). Specs: core/src/tools/handlers/multi_agents_spec.rs:76,187,286,308,357.
### V2 (namespace `collaboration`, config/mod.rs:301)
- spawn_agent(task_name,message,fork_turns none|all [numbers accepted but = all],agent_type,...) multi_agents_v2/spawn.rs:232-257
- send_message(target,message): QUEUE ONLY, no turn; followup_task: triggers turn, can't target root (control/api.rs:146-152); wait_agent(timeout_ms) = any mailbox activity, no target, returns no content (min 10s, default 30s, max 1h; config/mod.rs:298-300); interrupt_agent; list_agents(path_prefix) whole root tree; list_agent_models (lookup).
- `message` arg is encrypted (`with_encrypted`) -> harness/observers can't read it from the call. Open issue #28058 complains.
- Addressing: AgentPath /root/a/b, relative or canonical (control/target.rs:45-60). No parent/child check in send -> any agent in the same root tree can message any other (siblings, nested, root). Not across trees.
- Concurrency: max_concurrent_threads_per_session default 4 incl. root (config/mod.rs:297, 2010); slots are turn-scoped; no depth check for V2 (spec_plan.rs collab_tools_enabled).
- Label seen by model: "Message Type: NEW_TASK|MESSAGE|FINAL_ANSWER / Task name: <recipient> / Sender: <author> / Payload:" ; ResponseItem type `agent_message` {author,recipient,content}.
- Finish: final answer auto-delivered to PARENT only, queue-only trigger_turn=false (completion.rs:117-123).
- Delivery: queued in mailbox; mid-turn preempts sampling at item boundary (session/turn.rs ~3800) unless defer_mailbox_preemption (off); wakes wait_agent; idle root is NOT woken unless `wake_on_agent_messages` (off) (session/handlers.rs:185-203).
- Direct app-server input to native V2 subagents is rejected: "direct app-server input is not allowed for multi-agent v2 sub-agents" (app-server/src/request_processors/thread_input.rs:8-37).
- Sibling guidance: none. Prompts describe a "team", shared dir; children are not given a sibling roster except list_agents/env context.

## 2. Message board (agent_message_board, agent_message_board_mcp both off, under development)
- Slack-like: board = one root agent tree (SessionId); channels -> threads (root post + replies) -> posts. Not a shared editable whiteboard: posts append only, no edit/delete tool. message-board/src/types.rs, local/pool.rs SCHEMA.
- 9 model tools (tools/selection.rs DISCUSSION): create_channel, get_channels, list_threads, search_posts, read_thread, read_post, subscribe, unsubscribe, post. (upsert_channel, append, get_channel_names used by Guardian V3.)
- post(..., agents_to_notify[<=256]) ; posting auto-subscribes author to thread; subscribers + named agents get a CHANNEL_POST notice with 150-char preview through the ordinary queue-only mailbox (local.rs post_inner), best effort, no retry.
- Limits: post 64 KiB, channel name 512 B, description 1600 B, page 20 default/50 max, read 20k chars, tool response 11,900 bytes, args 128 KiB.
- Storage: local SQLite (sqlite home), or in-memory, or remote (bearer token), or MCP mode (loopback HTTP launcher, in-memory). ACL: read_only/read_write connections, host-supplied; connected boards can span independent threads but only via Rust host API.
- Standalone MCP server crate message-board-mcp: validates against Codex registry, notifies through app-server `thread/inject_items`.
- Requires multi_agent_v2. Not for non-Codex agents.

## 3. App-server (partial; continued below)
- generate-ts: 114 stable client methods, 200 with --experimental (scratchpad/codex-ts, codex-ts-exp).
- thread/rollback REMOVED (app-server/README.md "Thread rollback"); replacement thread/revert {threadId,beforeTurnId} stable, paginated threads only.
- thread/fork stable: lastTurnId (inclusive), ephemeral, config, developerInstructions. experimental: beforeTurnId, attachToSource, experimentalPredictionMode.
- turn/start stable incl parentTurnId, rootTurnId, turnTrigger, toolOutput. experimental: additionalContext, collaborationMode, environments, permissions. multiAgentMode deprecated + ignored (use effort "ultra").
- thread/inject_items stable: raw Responses items; accepts `agent_message` items {author,recipient,content:[input_text]}; for roots recorded without a turn; starts a turn only with wake_on_agent_messages (tests/suite/v2/thread_inject_items.rs). Items can be wrapped {item,retention}.
- experimental: thread/queue/*, thread/search, thread/sample, thread/settings/update, thread/timeline/list, memory/*, dynamicTools, thread/items/read.

## 0. DEFAULTS CAVEAT
`codex features list` on this PC includes the user's config. Diff vs a clean CODEX_HOME (scratchpad/feat-user.txt, feat-clean.txt):
user has memories=true, multi_agent_v2=true, default_mode_request_user_input=true, apps/plugins/plugin_sharing/remote_plugin=false.
Real defaults: memories=false, multi_agent_v2=false, apps=true, plugins=true. V2 still runs by default because the model catalog selects it.

## 3b. App-server details
- Codex ALREADY has cross-thread (separate root threads) messaging, client-side: tui/src/dynamic_tools.rs namespace `codex_tui` (Desktop equivalent `codex_app`, cloud `cloud_threads`): list_threads, read_thread, wait_threads (max 8 targets, 120 s), send_message_to_thread (prompt max 1,000 bytes), create_thread ("only when the user explicitly asks"), fork_thread, set_thread_title, set_thread_archived. Served as dynamic tools (non-delegation subset only) or a loopback MCP server with per-thread bearer credentials (tui/src/dynamic_tools_mcp.rs:58-110).
- Delivery = turn/start with input:[] and toolOutput {name, namespace, kind:"delegation", retain:true, output:"<codex_delegation><source_thread_id>..</source_thread_id><input>..</input></codex_delegation>"} (dynamic_tools.rs:1319-1595). turn/start on an active turn STEERS (start_or_steer_turn, app-server/src/request_processors/turn_processor.rs:845ff). Guardian recognises only codex_app/codex_tui/cloud_threads names for sender provenance (core/src/agent/control/sender_context.rs:36-42).
- Transports: stdio (default), unix:// , unix://PATH, ws://IP:PORT, off. Daemon control socket CODEX_HOME/app-server-control/app-server-control.sock (app-server-transport/src/transport/mod.rs:56-74), AF_UNIX on Windows too, 108-byte limit, speaks WebSocket. `codex app-server proxy` = stdio bridge to it.
- daemon_auto_start stable/on: plain `codex` TUI attaches to the daemon (tui/src/startup_orchestration.rs:753-835), falls back to embedded in excluded cases (-c overrides etc). So one daemon can serve TUI + our app; subscriptions are per connection, multiple subscribers per thread (app-server/src/thread_state.rs:584-1049). thread/resume on a running thread rejoins live and replays unfinished items (README "Rejoining a running thread").
- Daemon auto-updates hourly and restarts (default grace 60 s) -> can interrupt turns; env is the daemon's, not the client's.
- Approvals are server->client requests sent to all subscribed connections; serverRequest/resolved tells the others. Dynamic tool calls (item/tool/call) go the same way -> two clients could both answer.
- dynamicTools: experimental, only on thread/start (persisted, inherited on fork), no field on resume/fork; V2 subagents don't inherit unless multi_agent_v2_dynamic_tools (off). MCP servers via `config.mcp_servers` on start/resume/fork are stable.
- codex queue --thread --message [--resume]: writes durable per-thread queue (ext/queue), dispatched when idle; app-server thread/queue/* is experimental.

## 4. Turning native subagents off
- Version resolution core/src/config/mod.rs:1965-2003: features.multi_agent_v2=true wins over everything; else agents.enabled=false -> Disabled; else model catalog; else features.multi_agent.
- So per thread send config {"features.multi_agent_v2":false,"agents.enabled":false}. On this PC agents.enabled=false alone does nothing.
- /review does the equivalent internally (core/src/tasks/review.rs:94-95). `codex exec --no-subagents` = agents.enabled=false.
- Alternative: features.multi_agent_v2.disable_native_tools=true hides native tools but keeps the V2 runtime for host tools (feature_configs.rs).
- multi_agent_mode feature removed; multiAgentMode param ignored; proactive delegation comes from effort "ultra".

## 6. Memory (partial)
- v1 dir ~/.codex/memories, v2 ~/.codex/memories_v2 (protocol/src/memory_version.rs:17). Feature `memories` default OFF.
- Version default: v2 for a fresh profile (no memories/ dir) since #56211 2026-10-22; v1 if ~/.codex/memories exists or dual_write=false (core/src/config/mod.rs:4072-4084). dual_write warms v2 while on v1.
- Phase 1 per-rollout extraction gpt-6-luna effort low; phase 2 consolidation agent gpt-6.1-terra effort medium (model-provider/src/provider.rs; memories/write/src/lib.rs). Runs at root session start only, in background; uses the user's quota, skipped below 25% rate limit remaining; 2 rollouts/startup, idle >=6h, age <=10d; max 256 raw memories; unused 30d => ineligible (config/src/types.rs:60-65).
- v1: raw_memory + rollout_summary + slug -> raw_memories.md, rollout_summaries/, MEMORY.md, memory_summary.md, skills/. Prompts 569 + 880 lines. v2: rollout_summary + slug only -> rollout_summaries/ + one memory_summary.md (<10,000 bytes). Prompts 53 + 52 lines. Read prompt 6.7 KB vs 2.1 KB.
- Usage: <oai-mem-citation> rollout_ids increments usage_count/last_usage in state DB (core/src/stream_events_utils.rs:156-227, state/src/runtime/memories.rs:58-77); phase 2 ranks by usage_count then recency.
- external_agent_memory_import stable, ON by default since 2026-12-15 (#68286): imports ~/.claude/projects/*/memory/**/*.md as an extension resource; via externalAgentConfig/import (user-initiated migration), not continuous.

## 3c. App-server corrections and additions
- CORRECTION to section 3: new non-ephemeral threads default to historyMode `paginated` when the local state DB is available (app-server/src/request_processors/thread_processor.rs:1785-1788; thread-store/src/local/mod.rs:1021), so stable `thread/revert` works on normal new threads without the experimental field. It still rejects ephemeral and legacy threads (thread_processor.rs:2476-2485) and doesn't revert files.
- Server->client requests, including item/tool/call, are sent to every connection subscribed to the thread (outgoing_message.rs:241-252, 506-620; bespoke_event_handling.rs:1138). One callback per request id. A source TODO admits odd behaviour for dynamic tools when another client on the thread lacks experimentalApi (initialize_processor.rs:67-72). Not run live.
- Idle thread unloads 60 s after its last subscriber leaves (thread_unload_delay_secs, config_toml.rs:361-367; core/src/config/mod.rs:4560). MCP connections are released; state held only in an MCP server is lost.
- toolOutput kinds (app-server/README.md:78-102): delegation = prompt from another thread, automation = scheduled prompt, toolResult. Delegation/automation need string output. A delivery that steers gets isSteer:true. "Neither field changes the model's input or the authority of the output."
- TypeScript SDK (sdk/typescript/README.md) now drives `codex app-server` over stdio rather than `codex exec`, but usually closes the process after each turn and resumes by id. Per-thread instructions (#71229) and steer (#71230) landed 2026-12-27, first tag rust-v0.181.0-alpha.32, so NOT in 0.180.0. Direct app-server is the better fit for a long-lived control plane.

## 1b. V3 release/status check
- V3 selector commit 808f3345e9 is contained in rust-v0.174.0 and later. GitHub commit search on 2026-12-28 found no V3 commits newer than the local clone (HEAD 12-27; two newer commits upstream are TUI-only).
- Delegation text: explicit-request-only by default, proactive only at effort `ultra` (core/src/session/multi_agents.rs:142-180).
- With disable_native_tools=true Codex still injects mode text plus "Before calling any multi-agent tool, read the full multi-agent skill using its listed package locator" (multi_agents.rs:16, 182-191). That suits OpenAI's hosted tools, not ours -> prefer fully Disabled.

## 5. Compaction and cache
- Auto-compact limit = min(configured limit, 90% of context window) (protocol/src/openai_models.rs:627-638), plus a hard cap at the effective full window (core/src/session/context_window.rs:145-175).
- Keys: model_auto_compact_token_limit, model_auto_compact_token_limit_scope (total | body_after_prefix), model_post_turn_compact_threshold_percent (compacts after a final response; omitted/0 = off) (config/src/config_toml.rs:188-201).
- Manual: thread/compact/start (stable). async_compaction: under development, off; default trigger 65% (core/src/config/mod.rs:266).
- No idle/time-based compaction found by grep.
- PromptCacheTtl 30m|12h exists (#59480, protocol/src/turn_input.rs:331-338) but app-server passes None (turn_processor.rs:857), so clients can't request it and no TTL field is sent. Actual TTL on subscriptions: UNKNOWN from source.
- prompt_cache_key derives from session id (core/src/client.rs:884-904). Measure hits via thread/tokenUsage/updated cachedInputTokens / cacheWriteInputTokens.

## 6b. Memory additions
- v2 summary validation: first line `v1`, <10,000 bytes, four required headings (memories/write/src/workspace.rs:115-128). v1 requires MEMORY.md too.
- Phase 2 selection SQL: usage_count DESC, then last_usage/source_updated_at DESC; drops rows outside max_unused_days (state/src/runtime/memories.rs:442-485).
- Rate-limit guard checks both primary and secondary windows (memories/write/src/guard.rs:51-76).
- Per thread: config memories.use_memories / memories.generate_memories (stable config path); thread/memoryMode/set (experimental). Ephemeral and subagent threads never generate.

## 7. Goals, automation, guardian
- goals: stable, on. thread/goal/set|get|clear, model tools get/create/update_goal, tokenBudget; states active, paused, blocked, usageLimited, budgetLimited, complete. Codex starts a new turn itself when the thread goes idle with an active goal (ext/goal/src/runtime.rs:443-514).
- Automations: in_app_local_automation is a requirements-only gate for the Desktop app (features/src/lib.rs:433-436). No scheduler method in the app-server method list; the host schedules and can deliver with toolOutput kind automation. clock.sleep up to 12 h, ends early on new input (core/src/tools/handlers/sleep.rs).
- guardian_approval stable, on. With no explicit reviewer, OpenAI provider + workspace-write + an eligible approval policy => approvalsReviewer auto_review, not user (core/src/config/mod.rs:4841-4870). Set approvalsReviewer:"user" to receive approvals in our UI. guardianv2/v3 under development, off.
- Guardian sender provenance recognises only codex_app/codex_tui/cloud_threads tool namespaces (core/src/agent/control/sender_context.rs:36-43).

## Not verified
Live model catalog (could select V3 server-side; `codex debug models` would write ~/.codex); real cache TTL; behaviour of models with native tools disabled; two clients answering one request. No model turns were run.
