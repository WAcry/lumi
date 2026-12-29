# Multi-agent topology in Oh My Pi, Kimi Code and Pi: source notes

Read-only study, 2026-12-28. Nothing was run except `git log/show`, `grep/sed` and `gh issue view/list`; no behaviour below was reproduced live.

- `~` before a line number = approximate (taken from the range I printed).
- [inference] = my reading, not stated by the project.
- Not checked: Kimi idle compaction, Kimi memory, Kimi `autoReview`.

Versions: oh-my-pi d8edcc4c42 (2026-12-28, full history). kimi-code ad911e3 (2026-12-28, shallow clone, so history = changelogs + GitHub issues). pi 295ba95efc (2026-12-26).

---

## A. Oh My Pi (OMP)

Paths relative to `C:\git\agent\oh-my-pi\packages\coding-agent\src` unless noted.

### A1. Tools

| Need | Mechanism | Source |
|---|---|---|
| Spawn | `task`: `tasks[]` batch + shared `context`; per task `agent`, `name`, `task`, `solutionSpace`, optional `steps`, `outputSchema`, `effort`, `model`, `isolated`. Returns ids at once; agents marked BLOCKING return inline | prompts/tools/task.md |
| Send | `write agent://<id>`; `agent://all`; `agent://<id>?progress` = interim ack. No dedicated send tool | prompts/internal-urls/agent.md:1-2 |
| Read output | `read agent://<id>` (full output or progress, JSON path) | same |
| Read transcript | `history://<id>` with `?budget`, `?detail`, `?turns`; bare `history://` lists agents | prompts/internal-urls |
| List / cancel | `read proc://`, `write proc://<id>/kill` | async/job-control.ts |
| Retune live child | `agent://<id>/model`, `/effort` | agent.md:1-2 |
| Wait | `wait`, no arguments | tools/wait.ts, prompts/tools/wait.md |

- Messaging was an `irc` tool, then `hub`, then folded into `write agent://` (f89a6db15e, 2026-09-23).
- `wake: "each"|"all"` (task.md L26-30): "all" delivers sibling results as one follow-up. Since 2e48e0cd58 (2026-12-17) a settled member is held for a quarter of its run (5-60 s), restarted by each later settle, so one slow member no longer holds the rest.
- `wait` blocks only on own jobs/services, an answer to a question sent this run, or (subagent) the parent's next message. "Other agents' work never sustains a wait: a peer owes no message" (wait.ts ~405-430). The interactive main session is told to end its turn instead of waiting, because results start a new turn.
- Reuse: finished agents go idle, are parked to disk after 7 min (task/settings.ts:630) or beyond 16 idle (643). A message revives parked and killed agents (irc/bus.ts:318-417; docs/agent-hub.md:59). Isolated agents cannot be resumed or messaged (prompts/tools/task-follow-up.md:8-9).
- Also: eval `agent()`/`workpool()` handles; vibe mode (docs/vibe-mode.md), a director with only read + todo + worker tools and persistent `fast`/`good` workers.

### A2. Who can address whom

- `listVisibleTo` (registry/agent-registry.ts:583-592): "Flat namespace: every other agent is visible", minus advisors. Child to parent, sibling to sibling, grandchild to grandparent are all allowed.
- Broadcast is main-only (irc/messaging.ts:52-58): "Only the main agent can broadcast. Message the one agent that can answer".
- Cancel is limited to agents you spawned (async/job-control.ts:856-857): "Agent X was not spawned by you and cannot be cancelled."
- Advisors can never be addressed (irc/bus.ts:335).
- Cross-process: daemon room, `agent://<pid>` and `agent://<pid>/<id>` (irc/mesh-protocol.ts). Added 1f7aaf8299 (11-18), opt-in the same day (1151c1d182), default on 1d7c5a3a5a (11-24), all projects 1d9240e6df (11-27). The system prompt points at `agent://peers?all` instead of listing peers.
- Roster in the child prompt: id, displayName, kind, status, activity; live only, cap 32 (irc/irc-types.ts:4), running first (task/executor.ts ~470-505). Parked agents are counted, not named. `task.peerMessaging` (settings.ts:532, default true) turns it off.

Child prompt (prompts/system/subagent-system-prompt.md:48-55):

> Your assignment sets your files and scope; stay inside it. Address peers by exact roster id; NEVER invent names.
> - Messages: only a question that blocks you or a blocker/decision report, sent directly to the one agent that can answer. Short; never long-form content.
> - NEVER send FYI, progress, or "editing <file>" announcements.
> - Change needed outside your assignment? Ask its owner or Main first.
> - Asked a question? Keep working on whatever it does not block; NEVER `wait` on a peer's or Main's progress. [...]
> - Your final result reaches Main automatically. Message Main only for questions, blockers, or decisions — never progress or completion reports.

Parent side:
- task.md L45-46: "NEVER mention sibling agents or coordination". L87-88: "Shared edits need one integration owner; give each task its files".
- task-coordination-advisory.md: "{{count}} siblings run together. Overlapping files? Give each file one owner…; siblings message only to unblock, never to announce edits."
- system-prompt.md ~190-215: "NEVER delegate one slice", "NEVER babysit", "Agents lack conversation: supply full slice requirements", "Run parallel; B asks A via `write agent://<id>` only if blocked."

### A3. Delivery (session/irc-bridge.ts:218-336, irc/bus.ts)

- Send never blocks. Receipt: `injected | woken | revived | failed`.

| Recipient | Effect |
|---|---|
| Busy, sender is parent | real steer, `<irc from="parent">` (306-316) |
| Busy, sender is peer | queued, injected at next step boundary, ends a `wait` |
| Busy, progress or peer broadcast | quiet aside, does not end a wait (266-269, 317-320) |
| Idle | new wake turn; deliveries within 1 s share one turn (bd8fe16e08) |
| Parked / killed | revived |

- Peer messages are user-role and agent-attributed, never developer/system authority (7b42b1be60). Bodies are escaped so an agent cannot forge a harness envelope (270-274; 02d2eb3d79).
- A peer message to a subagent gets its own turn, so the reply cannot replace the final report (225-255; f13aa651eb).
- Wake relay (task/executor.ts:3970-4022): a woken subagent that ends its turn without messaging the sender has its last text relayed. Tagged `wakeRelay`; a relay never triggers another relay (irc-types.ts:19-25; 94c3b41fa9). A failed or cancelled turn is always relayed even if the agent already messaged, since a ping is not an answer.
- Mailbox: cap 100, drop oldest, in memory (bus.ts:59, 244, 413). Undelivered messages die with the process. `omp --restore` resumes interrupted turns and subagents under the same ids and tells the model not to respawn them (task/restore.ts:1-25; prompts/system/restored-subagents.md).
- Deadlock handling:
  - Wait-for graph `AgentAwaits` (registry/agent-awaits.ts:71-184), with the human modelled as `@user` (L14).
  - `wait` refuses to block on someone blocked on you and says so: "`B` is waiting on you (via `C`), so it cannot reply before you act. Answer it first, or finish without its reply." (wait.ts ~255-285). Separate texts for idle, waiting on user, finished without replying, outside session.
  - Stall guard at turn end (session/stalled-waiters.ts:39-102; session/agent-session.ts ~4855-4879): an agent about to go idle while others block on it is continued, once per (waiter, ask).
- Wait windows: 5 s first, then ~4 min, up to 10 min, tied to prompt-cache TTL minus 60 s (wait.ts:66-79).
- Cross-instance loop guard: 20 wakes per 10 min per peer, reset when a human types (irc/mesh-link.ts:32-73, 336-341).

### A4. Results and monitoring

- `<task-result id status …>` with preview + `agent://` pointer (prompts/tools/task-summary.md). "`completed`: subagent yielded successfully; claimed artifacts unverified" (task-async-contract.md).
- Plain child: last message is the result. Structured child: `yield`, up to 3 reminders (task/yield-driver.ts:14).
- `agent://` output is marked superseded while a newer run is going (agent-url-superseded.md).
- Completion probe: a side question on the child's cached context estimates % done at 2, 5, 10, 30 min, then hourly, without interrupting it (settings.ts:617-627; subagent-completion-probe.md).
- Soft budget 200 requests, then wrap-up steer, forced stop at 1.5x (settings.ts:656-663; executor.ts:240-296).
- Agent-to-agent traffic shows as display-only cards in the main UI (bus.ts:566).

### A5. Defaults (task/settings.ts)

Isolation off (34-37); merge mode patch (207-211); concurrency 32 (449); recursion depth 1, so children cannot spawn (545); no runtime limit (566); batch on (315). Parallel children share one checkout and are told not to run full builds or test suites.

### A6. Boards, observer, idle, memory

- No whiteboard. `local://<name>.md` holds bulk payloads; `context-notes` is a private per-session notebook (16 KiB, opt-in).
- **Advisor** (repo-root docs/advisor-watchdog.md; prompts/advisor/system.md; advisor/*; session/session-advisors.ts), off by default:
  - Separate model, preferably different from the primary; read-only read/grep/glob; WATCHDOG.md / WATCHDOG.yml configures a roster.
  - Input is transcript deltas (reasoning optional), its own notes filtered out.
  - Only output is `advise(note, severity)`: `nit` = aside at a boundary, `concern` = steer, `blocker` = interrupt.
  - Defaults (advisor/settings.ts): reviewMode turn, syncBacklog off, immuneTurns 3, continueSeverity concern, maxNotesPerUpdate 4.
  - Emission guard: normalise, drop content-free notes, dedupe, budget. Blockers bypass the budget.
  - Continuations it causes do not schedule new reviews, and cancel superseded ones. User Esc suppresses auto-resume.
  - Delivered as `<advisory severity guidance="weigh, don't blindly obey">`, noting it may be outdated.
  - Not a peer: cannot be messaged, revived or killed (docs/agent-hub.md:100-107, 121).
  - Prompt: prefer silence, do not nitpick what the user accepts, do not critique in-progress work, do not police scope.
- Idle compaction (docs/compaction.md:155-160, 577-579): at >= 200k tokens after 300 s idle, or ~54 min with a confirmed 1 h cache, so the summary reads a warm cache. Not armed while jobs could wake the session; incoming wakes wait for it.
- Memory (docs/memory.md): off by default; skipped for subagents; lessons apply next session to protect the cache.

### A7. Lessons from history

Topology and chatter
- 3cd5fd79c2 (June) told agents to message before overlapping edits. adcb8800b6 (2026-11-04) reversed it: "prompts no longer ask agents to message or broadcast before editing shared files; subagents message only to get unblocked". 6267263a35 removed subagent broadcast.
- 21b46bddb1: parallel children all ran builds/tests; verification moved to main.

Waiting
- Blocking send-with-reply was replaced by the mailbox bus (fcb8663de8). Await deadlocked when main was blocked on the batch (926dfdea39), and hung 120 s when a child stopped without replying (#9913, 3379b6bbc6).
- #24146: main + two children all blocked for 21 min, all shown as `running`, no warning. Causes in the report: cycle check ran only on entry; an answer was counted as a new question that is owed a reply; `wait` first in a batch held independent calls behind it; a finished result was withheld by the wait. Fix da4e2474b0: "An agent now counts as blocked unless someone it waits on can still act". The one-child case had been handled, the two-child case had not. Reporter's note: the tool description already forbids this wait pattern, "so the prompt alone does not prevent it".
- #7503: a `running` snapshot is a racy liveness test, since idle peers are wakeable.

Result attribution
- Peer message at the last turn replaced the report (f13aa651eb, 353a54c32c). Parent follow-up injected into a peer-woken turn lost the result (#16305, 13bc8bfb3d). Advisor continuation dropped the revised result (#21768). Child parked with no output and no settle notice (#22001).
- Parent told "finished without replying" while the answer came as a job result, so it asked again (#16929). Acks counted as answers, hence `?progress` (19dd7bc0a3); correlated reply ids were tried (cd170c8488) and dropped.
- Fan-out woke the parent once per child, hence `wake:"all"` (19dabf1021).

Loops
- Relay ping-pong (94c3b41fa9). A hop limit blocked legitimate chains (#21241), replaced by a wake budget reset by the human (99b44cb287). Loop guard defeated by varying a text argument (#10895, not planned).

Advisor
- #12917: 16 notes in ~2 user turns, 4 blockers, reworded repeats passing exact-text dedupe and exempt from the budget. Maintainers: "prompt wording alone is not a load-bearing safeguard". A commenter reports one agent interrupted five times by reworded false positives on the same `rm -rf`, and 24 of 25 mid-run blockers landing after the next tool call was already issued; asks for dedupe by root cause.
- #12777: advisor took its own shortened view for what main had read. #4840: late advice re-woke a finished agent, duplicate final answers. #9745: stale in-progress state trapped a review in polling. e8aa5185bd: superseded reviews re-raised issues already being fixed.

Isolation
- #4627: overlay-backed isolation corruption.

---

## B. Kimi Code

Paths relative to `C:\git\agent\kimi-code\packages\agent-core-v2\src\features` unless noted. Three separate layers.

### B1. Tools

**`Agent`** (subagent/tools/agent/agent.ts, agent.md): `prompt, description, subagent_type, resume, run_in_background, model`.
- Foreground by default; 2 h timeout; resume by id preferred over a fresh agent.
- Strict parent-child, no messaging. A running child cannot be resumed: "already running and cannot run concurrently" (agentTool.ts:296).
- Built-in subagents cannot spawn; custom ones opt in with a `subagents` allowlist (docs/en/customization/agents.md:17-19).
- Background control: `TaskList`, `TaskOutput` (`timeout` 0-1500 s; last 32 KiB of new output), `TaskStop`; experimental `WaitFor` (task/tools/task-wait): "Only call this tool when you really have no other work to do"; only tasks started by this agent.

**`AgentSwarm`** (swarm/tools/agent-swarm): `prompt_template` with `{{item}}`, up to 128 `items`, `resume_agent_ids`.
- User-enabled; must be the only tool call; blocks and aggregates per-item outcomes plus a resume hint (agentSwarmTool.ts:268-291).
- One agent first to warm the cache, then one every 700 ms; capacity shrinks and recovers on rate limits (swarm/session/agentRunBatch.ts). No messaging between members.

**Tower** (experimental, off; `KIMI_CODE_EXPERIMENTAL_TOWER` or config, then `/tower`):
- One tool, `TowerExec`, a JS sandbox with `tower.*` (tower/sandbox/exec.md). Coordinator: init, plan, spawn, status, missions, gate, worker.transcript, inbox.list/ack, send, finding, review, merge, rebase, mission, teardown. Workers: send, complete, finding, review, mission (sandbox/worker-exec.md).
- State on disk: `.tower/comms/` (inbox, findings, reviews, missions, log, state.json, MISSIONS.md; protocol/paths.ts) and `.tower/worktrees/`.
- Only the main agent spawns, merges, tears down (sandbox/ops/spawn.ts:169, integration.ts:52, workspace.ts:58). Workers have no `Agent` tool (docs/en/guides/tower.md:136).
- Foreground resume of a worker is denied: it "would freeze the tower until it finishes" (towerService.ts ~395).

Delegation default is now restraint: agent/loop/subagentRestrictionPolicy.ts (for k3.1-pro models), "Do not launch a subagent unless the user explicitly asks for one… Each subagent starts cold and re-derives context, costing time and tokens".

Repo skill `.agents/skills/swarm/SKILL.md`: self-contained briefs, own worktree, verdict PASS/ISSUES/BLOCKED with evidence, continue with N-1, missing evidence is a gap and not a pass.

### B2. Tower addressing

- `to` = agent name, `tower`, or `all`. Unknown names are rejected with the known list (protocol/store.ts:1516-1540). Siblings and worker broadcast are technically allowed.
- Prompts steer to the hub: "Workers and reviewers escalate through `tower.send` rather than contacting the human directly" (injection/tower-mode-full-reminder.md:7).
- Worker brief (sandbox/ops/spawn.ts ~700-760): "Ambiguity is escalated, not guessed: … tower.send({ to: "tower", subject: "clarify-request", … }) BEFORE acting — the tower relays to the human; you never ask the user directly." "Found something notable outside your scope? File it with tower.finding instead of fixing it."
- Survey workers are the exception: told to send summaries "to the tower and to dependent agents".
- Workers may read another agent's worktree "when coordination calls for it".
- Tower sees every inbox item; others see their own and `all` (store.ts:1945).
- No peer roster in the worker brief I read; it is available through status.

### B3. Tower delivery (sandbox/ops/messaging.ts)

- Every message is a file with id, sent_at and frontmatter; writes take file locks (store.ts:407-411).
- Running recipient: a user-role notice at the next step boundary, "[tower inbox] new message from X: "subject" — read it now with tower.inbox.list()… act on it before continuing" (103-119). The body is pulled.
- Idle recipient: not woken. The tower is told to `Agent(resume=…)` (79-86).
- [inference] A worker's message to an idle sibling, and any broadcast (95), produce no notice, so they sit unread until that agent next lists its inbox.
- Listing does not mark read; `ack(message_ids)` does. `tower.complete` refuses while unread messages exist (store.ts:1494-1509).
- The coordinator is woken by events, batched: up to 6 refs plus a gate digest of up to 4 missions (towerService.ts:123-131, 1201-1280).
- Loop limit: 8 auto-wakes in a row without progress, then 5 min cooldown (125-126, 1145-1165); any user prompt resets it (~285). Provider overload backs off 1 to 15 min, quota 15 min to 2 h, not counted (wakeBackoff.ts:1-5).
- Restart kills workers; roster entries go inactive; missions and messages survive. One coordinator per workspace.

### B4. Results, monitoring, silent stops

- **Reconcile watchdog** (reconcileWatch.ts; towerService.ts ~915-1081): 60 s scan while the tower is idle. Finds unread inbox, worker ended without complete, reviewer ended without review, dead agent, completed build with no reviewer. Needs two sightings in a row, deduped by fingerprint. Agents stopped by the user are "dead by intent: never resume, reassign, or replace it unless the human says otherwise".
- `tower.complete({report, key_artifacts})`. Build missions need an independent clean review bound to the exact commit tip; artifact missions need user acceptance; survey missions must have zero diff. A clean review is refused while the reviewer's background tasks run (messaging.ts:202-218). "The protocol is enforced by code, not by prompt text."
- Reviewer gets the mission text, the diff range, the author's own report and review history, and must map each task to the diff.
- Plain subagent: result = latest assistant text; empty text is an error (subagent/session/runAgentTurn.ts:277-328). Completion waits for the child's background tasks (194-201, 261).

### B5. Isolation and limits

One worktree and branch per mission, scope globs, write guard outside the worktree; overlapping scopes auto-add a merge dependency; one worker per worktree (spawn.ts:238-251); worktrees start from a snapshot of uncommitted changes. Workers run without approval prompts. Max 256 running (towerRateLimitService.ts:11, raised from 16); 60 s spawn pause after a rate limit. Tower excludes Goal, Plan and Swarm modes.

### B6. Boards, observer, scheduling

- `.tower/comms` is the closest thing to a shared board, but typed: missions, findings, reviews, inbox, log. Findings go to the tower for routing, not to all workers.
- No advisor equivalent found. `btw` is a side question.
- Cron: fires only while the session is alive and idle; missed fires collapse into one with `coalescedCount`; the last fire is marked stale.

### B7. Lessons

- #3854: a worker absorbed in its task never checked its inbox and stalled everything, which led to the step-boundary notices.
- #5715 (open): `TaskStop` leaves an orphan child that wakes from its own background-task notification and keeps editing; `TaskList` shows 0 running and resume says "already running".
- #5050 (open): finished background subagent reported as "ended without a final message".
- #2456 (open): coordinator stalls, `task.lost`.
- #4682: a worker died on its first 429 while the tower kept spawning; the rate-limit reporters were never called in production. #4926: swarm exceeded maxConcurrency during recovery.
- #5155 (open): merge gate could never find reviews because the roster lacked missionId.
- #6311 (open): ~2.4k-token reminder reinjected on every user message.
- #6784: workers ignored the parent's disallowedTools and ran shell in auto mode.
- #6332: a failed injected wake turn could not be continued. #4020: MB-size worker outputs bloat context and UI.
- #3350: resume does not log `task.started`, so external readers of `wire.jsonl` see the task as lost. Relevant to Lumi if it reads CLI logs.
- Changelog, apps/kimi-code/CHANGELOG.md: worker shown "completed" during rework (#3833); new agents confused with earlier sessions' roster entries (#3752); background notification stopping Tower tasks (#4992). packages/agent-core-v2/CHANGELOG.md: two waiters both taking a dead holder's lock (#6102); Windows EPERM and sharing errors on state files (#6048, #6523).
- docs/en/release-notes/changelog.md: nested agents for `coder` added (978), later off by default (728).

---

## C. Pi upstream

- README.md:19: "Pi ships with powerful defaults but skips features like sub-agents and plan mode. Ask Pi to build what you want, or install a package". Example: packages/coding-agent/examples/extensions/subagent.
- The newer app Pi Roam (`apps/roam`) does ship them.
- `apps/roam/plugins/subagents/README.md`: `spawn({name, task, context: fresh|fork, model, location, tools, wait|once, schema})`, `send({to, message, wait?})`, `answer({name})` (non-blocking latest answer + state), `update`, `stop({archive})`, `list`.
  - spawn/update/stop are main-only. A subagent may send, answer and list, siblings included (docs/target-api.md:2120).
  - "A subagent's final answer is its report; its `send` is for questions and notes." Results arrive as messages, "never polling".
  - A person's Stop is reported once; messages to an archived sibling are refused; `orphans.ts` cleans half-made spawns at startup.
- `apps/roam/plugins/agent-to-agent/README.md:22-33, 75-80`: across sessions, main agents only. Each message grants exactly one reply; waits for the recipient's run to end unless `steer`; idempotent id `a2a:<S>:<task>`; the grant is spent before placement ("one whose outcome is lost costs the grant, never a second message"); caller identity comes from the principal, never from input. Inbox modes `open` / `replies`.

---

## D. Reading across the three [inference]

1. Ownership is a tree everywhere: spawn, cancel and results follow the parent. By default nobody lets children spawn.
2. Sibling messages are allowed in all three messaging designs, and prompts keep them rare. OMP tried proactive coordination and reversed it.
3. Nobody ships a free-form whiteboard. Kimi's shared state is typed, has owners, and is gated by code.
4. The observer is a role outside the namespace with its own output channel, not a peer.
5. These harnesses own their agent loop. Lumi drives official CLIs, so injection at a step boundary may not be available everywhere; delivery state (stored, seen, answered) should be explicit and durable.
