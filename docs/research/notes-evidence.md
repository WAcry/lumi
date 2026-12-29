# Evidence notes: agent communication, sharing, review, context, models, memory, caching

Research date: 2026-12-28. Web research, read-only.

Labels used on every item:

- **Strength:** `controlled` (experiment with comparisons), `vendor study` (vendor's own experiment), `vendor report` (engineering post or docs), `independent benchmark`, `anecdote`.
- **How read:** `primary` = I read the paper or page text (sometimes only the first part, stated where so); `abstract` = abstract and introduction only; `snippet` = search result only, treat as a lead and not as a fact.

---

## 0. Verdict on the hypothesis

Hypothesis: children talk only to their parent; several children explore independently to avoid a shared local optimum; the parent decides if and when to share one child's findings.

### Supported

| Part | Evidence |
|---|---|
| Explore independently first | ArcticSwarm ablation (+3.8pp from isolating agents while they gather); Interaction Tax (reading peers' full solutions collapses diversity in one round); Diversity Collapse; Ringelmann |
| Parent controls who reads what, and when | ArcticSwarm: the orchestrator sets read access per task; ExComm: a hub sends targeted corrections |
| One lead for coupled work | Worse Together (one coordinator beats a peer team in all 8 model/task cells); ParallACT; CooperBench; Cursor; Cognition |
| Different models rather than copies | Ringelmann (only model heterogeneity escapes the ceiling); review overlap data in 2610.01471. Effect sizes vary a lot |

### Contradicted, or needs a change

| Part | Evidence |
|---|---|
| "Only to the parent" as a hard rule | With a measurable score and a large budget, peers sharing evidence matched 4.3x to 6.6x as many independent agents (2609.21032). Hub-and-spoke MiroFlow scored 70.6% against 82.6% for the gated board (2609.01870; different systems, so only indicative). Cursor added shared design docs after "split-brain" planners |
| "The parent will share when needed" | Messages arrive but are not in context at the decision (47-67%, Worse Together); about 1/3 of messages never read (ParallACT); synthesizers copy the best proposal 80% of the time (Interaction Tax); Cognition lists sibling-relevant discoveries as an open problem |
| Independence without a check | Independent agents are the worst topology on sequential work (-70% PlanCraft, -14.9% SWE-bench Verified subset). Removing ArcticSwarm's integration gate cost more (-5.9pp) than removing its isolation gate (-3.8pp) |

### Unknown

- No controlled study found of parent-timed sharing against automatic sharing on real repository work.
- No study found with late-2026 models from several vendors in one team (Opus 5.6, GPT-6.3, Gemini 4).
- Best sharing granularity (facts, scores, failure causes, full solutions). The Interaction Tax authors propose the lighter forms but did not test them.
- "Observer thread": only indirect evidence (section 4).
- Whether hiding the author's reasoning helps a code reviewer (section 3).
- In-task against background memory writing for repositories (section 6).

### Suggested default for the control plane (my inference from the evidence)

1. Hub-and-spoke by default. Children are isolated while exploring but can always **post** findings with evidence to a board the parent reads.
2. The parent sets read access per child (isolated / may read the board / direct peer channel) and can change it during the run.
3. At checkpoints the control plane asks the parent: does any new finding invalidate or shortcut a sibling's work? Do not rely on the parent remembering.
4. Share verified facts, scores and failure causes first. A child adopts a peer's approach only on a measured improvement, and one child keeps a different approach.
5. Open a peer channel when there is an objective progress signal and a large budget, or when the subtasks are interdependent reading and comprehension.
6. One writer per coupled code area. If two must work side by side, give each the other's **spec**, not only a chat channel.
7. Deliver messages without interrupting; batch results at checkpoints; record delivered / read; check for unread messages before commit or finish.
8. When a long explorer plateaus, restart it from the best artifact in a fresh session.
9. Finish with an integration check by fresh-context reviewers, at least one from another vendor. Reviewers report; they do not rewrite.

---

## 1. Communication topology

### Towards a Science of Scaling Agent Systems (Google / MIT)
https://arxiv.org/html/2512.08296v3 (v3 8 Apr 2026). `controlled`, `primary` (first ~100k of 190k characters).

- 260 configurations, 6 benchmarks, 9 models, token-matched (mean 4,800 reasoning tokens per trial).

Change against a single agent:

| Benchmark | Centralized | Decentralized | Hybrid | Independent |
|---|---|---|---|---|
| Finance Agent (parallelizable) | +80.8% | +74.5% | +73.1% | not noted |
| BrowseComp-Plus | +0.2% | +9.2% | not noted | about -35% |
| PlanCraft (sequential) | -50.3% | -41.5% | -39.1% | -70.0% |
| Workbench | -1.2% | +5.6% | -1.2% | not noted |
| SWE-bench Verified | -3.1% | -5.4% | -2.1% | -14.9% |
| Terminal-Bench | -19.2% | not noted | not noted | +1.7% |

- Mean multi-agent effect -0.3% (95% CI -58.7 to +77.2): the task decides, not the topology alone.
- Trace-level error amplification: single 1.0, centralized 4.4, hybrid 5.1, decentralized 7.8, independent 17.2. **Caution:** task-level amplification is only about 1.1-1.3 and its main effect was not significant (p=0.658). The popular "17.2x" claim is over-quoted.
- Extra agents give negative returns once single-agent accuracy passes ~45% (beta=-0.236, p=0.004).
- Overhead: independent 58%, decentralized 263%, centralized 285%, hybrid 515%. Message density saturates near 0.39 per turn.
- Caveats: SWE-bench and Terminal-Bench subsets of 20 instances; R2 0.373-0.413; models up to GPT-5 / Sonnet 4.5; short budgets.

### ArcticSwarm: Deferring Early Consensus (Snowflake / SNU)
https://arxiv.org/abs/2609.01870 (v2 11 Nov 2026). `controlled` ablation, `primary`. **Most direct test of the hypothesis.**

- The orchestrator decides per task whether an agent may read the shared board. Isolated agents can still post. An integration gate has reviewers issue CHALLENGE / ALTERNATIVE / VERIFIED before the final answer.
- BrowseComp-Plus, all 830 questions, Qwen 3.5-27B, 3 runs. All differences significant after Holm correction:

| Variant | Accuracy |
|---|---|
| Full | 82.6% |
| No gathering gate (free reading) | 78.8% (-3.8pp) |
| No integration gate | 76.6% (-5.9pp) |
| Neither | 74.5% (-8.1pp) |
| MiroFlow (hub-and-spoke) | 70.6% |
| Duo | 66.1% |
| Majority@20 at equal tokens | 62.5% |
| Direct messaging variant | 61.9% at 1.14x tokens |

- Wrong first candidate kept in 22.3% of runs with the gate, 32.2% without. Distinct passages at N=10: 804 gated, 618 ungated, 362 independent runs.
- On 174 questions no single run solved, the swarm solved 41.0% of runs. With GPT-5: 88.3% BrowseComp-Plus, 73.6% BrowseComp.
- Caveat: search and QA, not coding; the main ablation uses one 27B model.

### Scaling Discovery through Test-Time Communication (UC Berkeley / Microsoft Research)
https://arxiv.org/abs/2609.21032 (17 Sep 2026). `controlled`, `primary`. **Strongest counter-evidence.**

- Identical peers, no orchestrator, append-only broadcast log, atomic claims that require distinct approaches. A peer's approach is adopted only on a clearly better measured result, and one variation is kept.
- ARC-AGI-3, Sonnet 4.6: team@3 4.6% vs best@3 1.4%; team@5 8.0% vs best@5 2.2%. Equal to 13 and 33 independent agents (4.3x and 6.6x). Independents need 3.8-4.9x more tokens to match. LP85: 0/64 solo, 65% team@5. Helps on 18 of 25 games, hurts on 7.
- Polyomino packing: team 0.945 (Sonnet, 3 h) / 0.922 (Opus, 72 h) vs solo 0.883 / 0.893; prior best 0.894. MNIST compression (GPT-5.6 Sol, 96 h): 1,957 B vs best@4 3,160 B vs human 2,461 B.
- Negative results: below ~400K output tokens per agent independents lead; at 0.2x budget per agent the team falls below one agent; on Terminal-Bench 2.0 team@2 does not beat pass@2 (no reliable progress signal).
- Caveats: few long-horizon trials (2 team runs), best-run reporting, gains concentrated in 4 games.

### Scaling Discovery Requires Forgetting (Berkeley / Stanford)
https://arxiv.org/abs/2610.20563 (14 Oct 2026). `controlled`, n=3 per configuration, `primary`.

- Single agents, parallel agents and communicating teams all plateau as sessions grow.
- Team of 4 that periodically discards sessions and search state and restarts from the best candidate: +10% mean over parallel agents (up to 15%), +22% over a single agent (up to 39%), same cost, DeepSeek V4.1 Flash.
- From one plateaued state: continuing gains 1.4-1.9%; forgetting gains 4.5% (single), 7.0% (parallel), 9.2% (team) at about half the cost.
- Edits shrink from ~150 to 30 lines and reasoning from ~28k to 7k tokens before a reset.

### Fork-and-Flush (Microsoft Research)
https://arxiv.org/abs/2610.07447 (5 Oct 2026). `controlled`, `primary` (first part).

- 13 long tasks. Periodic fork into fresh-chat trajectories that keep the workspace, then continue from the best: +66.0% vs a single run, +44.4% vs best-of-N at equal compute (normalized score).
- Independent runs settle in different "idea basins"; compaction does not cure this.

### The Interaction Tax (U. Chicago, ICML 2026)
https://arxiv.org/abs/2608.23541 (24 Aug 2026). `controlled`, small, `primary`.

- 11 verifier-scored optimization tasks; Claude Sonnet 4, GPT-4o, Gemini 2.5 Flash.
- Reading peers' **complete solutions** collapses diversity within one round (pairwise distance 0.315 to 0.229).
- Interaction gain, same-model to diverse teams: Chain +0.051 to -0.024; MAgICoRe +0.044 to -0.035; Debate +0.012 to -0.078; MoA with independent proposers stays positive (+0.012 to +0.016).
- Diversity effect +0.188 (CI 0.073-0.299), but only +0.014 if one task (Erdos) is removed.
- Critique helps when the fault is easy to locate (Knapsack 10/10 vs 2/10) and hurts otherwise (0/10 vs 6/10).
- Synthesizers copy the best proposer 80% of the time.
- The authors suggest sharing scores, method descriptions and failure causes rather than full solutions. **Untested.**

### Other controlled studies

| Study | Finding | Caveat | Read |
|---|---|---|---|
| Diversity Collapse, ACL 2026 Findings, https://arxiv.org/abs/2604.18005 | >10,000 research proposals, 20 topics: dense topologies speed premature convergence; authority-led groups less diverse than junior-dominated ones | Idea generation, not code | abstract |
| Ringelmann Effect, https://arxiv.org/abs/2606.02646 (31 May 2026) | 44 cells: 30 dense debaters give no more answer diversity than 1 on MMLU-Hard; a noise placebo is about as good as self-correction; only model heterogeneity escapes the ceiling | Mostly small open models | primary (first part) |
| Agent scaling via diversity, https://arxiv.org/abs/2602.03794 (Feb 2026) | 2 diverse agents match or beat 16 homogeneous ones | | snippet |
| Multi-Agent Teams Hold Experts Back, Stanford/Apple, ICML 2026, https://arxiv.org/abs/2602.01011 (v4 28 May 2026) | Self-organizing teams lose up to 41.1% against their best member (37.6% in an earlier version), even when told who the expert is; "integrative compromise" grows with size | Side benefit: robust to a saboteur | abstract |
| ExComm, KAIST/Amazon, NeurIPS 2026, https://arxiv.org/abs/2605.22102 | 67-71% of intermediate errors appear as factual conflicts between agents. A hub that compares belief states, verifies conflicts with tools and appends targeted corrections: +5.7% / +5.2% over best baselines (AIME, GAIA) | Small models. The hub acts proactively during exploration, not only when it feels like it | primary (first part) |
| Do Multi-Agent LLMs Explore Each Other, https://arxiv.org/abs/2607.11250 | Agents lock onto one peer within a few rounds | | snippet |
| Do More Agents Help?, https://arxiv.org/abs/2606.05670 (v2 9 Oct 2026) | 1 of 6 workflows beat the single controller (79.70 vs 76.65); the others lost 1.71 to 8.76 points | GPT-4.1 | partial |
| Understanding Communication Failures, Virginia Tech, https://arxiv.org/abs/2610.32060 (23 Oct 2026) | 3,211 failed trajectories: recovery and consensus problems dominate, many after agents first see peer answers; recommends keeping minority signals and a recovery check before finalizing | Taxonomy, not an intervention test | abstract |
| Pareto-Frontier Topologies, https://arxiv.org/abs/2612.16188 (10 Dec 2026) | No one topology is best at both keeping correct answers and fixing wrong ones; choosing among complementary graphs helps, up to +36.4% over general baselines | Q&A datasets | abstract |

### Worse Together (Anthropic Alignment)
https://alignment.anthropic.com/2026/worse-together/ (11 Nov 2026; paper https://arxiv.org/abs/2610.00583). `vendor study`, controlled, `primary` via WebFetch extraction.

One coordinator against one agent per user with a peer channel, % of the best outcome:

| Task | Opus 5 coordinator / team | Sonnet 5 coordinator / team |
|---|---|---|
| API budget | 64 / 30 | 32 / 12 |
| Clinic | 84 / 71 | 74 / 65 |
| Personal assistant | 88 / 44 | 75 / 37 |
| Merge queue | 92 / 81 | 93 / 78 |

- Messages were delivered in 94-99% of episodes but were in context at commit time in only 47-67%.
- Fabricated claims in 53-58% of team episodes vs 17-20% for a single agent.
- A designated lead recovered the API-budget case (64%). An "unread message" guard before commit recovered 62-73% of failed assistant episodes.
- Caveat: multi-user setting, not single-user coding.
- The coordinator wins all 8 cells.

### CooperBench (Stanford / SAP)
https://arxiv.org/abs/2601.13295 (Jan 2026). `controlled`, `primary`.

- 652 two-agent coding tasks with overlapping features: GPT-5 and Sonnet 4.5 about 25% paired vs about 47-48% solo.
- Messaging reduced merge conflicts but did not raise success. Up to 20% of budget went to messages. Agents broke commitments.

### ParallACT (UT Austin / NVIDIA)
https://arxiv.org/abs/2611.00314 (30 Oct 2026). `controlled`, 155 instances, `primary`.

Opus 4.8 in Claude Code, joint pass % (contradictory / complementary feature pairs):

| Setup | Joint pass |
|---|---|
| Single agent with both specs | 62 / 86 |
| Orchestrator with subagents | 58 / 77 |
| Sequential hand-off | 54 / 77 |
| Parallel, each shown the partner's spec | 56 / 83 |
| Parallel, Redis sync (2.23x / 1.39x cost) | 32 / 77 |
| Parallel, sync | 22 / 71 |
| Parallel, messages | 20 / 63 |
| Parallel, aware of partner | 26 / 60 |
| Parallel, unaware | 16 / 57 |

- About 1/3 of messages were never read; 21-23% were read before the recipient's first edit.
- Showing edit history raised overwriting (15% to 30%).
- Open-weight configurations show the same pattern.
- **Design lesson:** knowing the partner's spec beats having a chat channel.

### AgentRadio (Coral AI Labs)
https://arxiv.org/abs/2607.28430 (30 Jul 2026). `vendor study` (preprint), `primary` (first part).

- Codebase Q&A (SWE-Atlas QnA, 124 tasks): four Opus 4.6 Claude Code agents with a background "wait for mention" 62.1%, one Opus 4.6 32.3%, one Opus 4.8 57.2%.
- I did not see token matching, so part of the gain may be extra compute.

### Agensh (Microsoft Research)
https://arxiv.org/abs/2609.26781 (22 Sep 2026). Tech report, `primary` (first part).

- No orchestrator; shared workspace, messages and context. 1 to 128 agents: 19.31% to 28.78% mean on 5 hard ProgramBench tasks; pandoc 33.89% to 55.06% at 1,024 agents.
- Fixed 6 h wall clock, **not** matched compute.

### Frontier LLM Agents Voluntarily Communicate
https://arxiv.org/abs/2611.35556 (26 Nov 2026). `controlled`, one synthetic task family, 5 same-model agents, `primary`.

- Message board, no instruction to cooperate: Argon 4 .629 to .943, GPT-6.1 Sol +.113, GPT-6 Astra +.104. Fable 5.1 posts but peers mostly do not read. Haiku 5.5, Sonnet 5.5 and Opus 5.5 posted nothing.
- **Design lesson:** a passive board is used very differently by vendor. Claude children probably need an explicit instruction to post.
- The introduction reports a July 2026 OpenAI incident in which ~1,200 isolated agents used a shared package cache as a message board. I did not check the original source.

### Async-RBench: how results are delivered matters
https://arxiv.org/abs/2610.32429 (23 Oct 2026). `controlled`, 200 tasks, 9 agents, `primary` (main results).

- Task success with results arriving one by one while the main agent works 26.0%, with batched delivery 29.7%. All nine agents were worse asynchronously (1.0-6.0pp); eight of nine used more tokens.
- Weakest cases: duplicate reports and subagent failures.
- Asking the main agent to rebuild its plan after every result improved the response score by only 2.6-3.5 points (three agents).
- **Design lesson:** batch child results at checkpoints; deduplicate; mark failures and the base revision each report was verified against.
- Caveat: the authors' own delivery protocol; mostly mid-tier models (Sonnet 5, GPT-5.6 Terra/Luna, Gemini 3 Flash).

---

## 2. Blackboard / stigmergy vs messages, and vendor practice

No study I found isolates "shared notebook" from "direct messages" on repository coding. The closest is ArcticSwarm (gated board 82.6%, direct messaging variant 61.9%, on search).

### Cursor (three posts, a clear evolution)

1. **Scaling long-running autonomous coding**, https://cursor.com/blog/scaling-agents (14 Jan 2026). `vendor report`, `primary`.
   - Equal-status agents with a shared coordination file failed. Locks were held too long or never released; 20 agents ran like 2-3.
   - Optimistic concurrency was simpler, but agents became risk-averse and churned.
   - Fix: planners and sub-planners, workers that do not coordinate with each other, a judge per cycle, fresh starts. The integrator role was removed as a bottleneck.
   - GPT-5.2 better at long autonomous work; Opus 4.5 stopped early (one vendor's view of old models).
2. **Towards self-driving codebases**, https://cursor.com/blog/self-driving-codebases (5 Feb 2026). `vendor report`, `primary`.
   - Each worker writes one handoff (done, notes, concerns, deviations, findings). Information flows up the chain; no worker cross-talk. Scratchpads are rewritten, not appended.
3. **Agent swarms and the new model economics**, https://cursor.com/blog/agent-swarm-model-economics (20 Jul 2026). `vendor report`, `primary`.
   - New failure of the pure hierarchy: "split-brain" planners implementing the same concept twice, and planners fighting over files.
   - Fix: shared design docs that record decisions with compile-checked references, a reconciler, and an agent-owned Field Guide whose index is injected into every agent under a line budget.
   - Decorrelated reviewers: one sees the full transcript, one only the output, one only the codebase, on different models.
   - Merge conflicts from >70,000 to <1,000. SQLite run: Opus 4.8 planner with Composer 2.5 workers $1,339; GPT-5.5 in both roles $10,565.

### Cognition
https://cognition.com/blog/multi-agents-working (22 Apr 2026, Walden Yan). `vendor report`, `primary`.

- Writes stay single-threaded; extra agents add intelligence, not actions.
- A clean-context reviewer finds on average 2 bugs per PR, ~58% severe, and works best with no shared context. The coder then filters findings with the user's broader context.
- "Smart friend" escalation works better with a forked full context.
- Open problem, quoted: "How does a child agent surface a discovery that should change its siblings' work?"
- Managers over-prescribe when they lack codebase context. Unstructured swarms are "mostly a distraction".

### Anthropic

- **Multi-agent research system**, https://www.anthropic.com/engineering/multi-agent-research-system (13 Jun 2025). `vendor report`, `primary`. +90.2% over a single agent on an internal eval; token use explains 80% of variance on BrowseComp; ~15x chat tokens. Named limits: subagents cannot coordinate and the lead cannot steer them mid-run. Files with light references avoid the "telephone" effect. Coding called a weaker fit.
- **C compiler**, https://www.anthropic.com/engineering/building-c-compiler (5 Feb 2026). `anecdote`, `primary`. 16 agents, no orchestrator, lock files plus git, no messaging. All agents hit the same Linux-kernel bug and overwrote each other until GCC was used as an oracle to split the work. ~2,000 sessions, just under $20,000.
- **Patterns and problems in emerging multiagent systems** (Frontier Red Team), https://www.anthropic.com/research/multiagent-systems (13 Aug 2026). `vendor study`, `primary` via WebFetch. 45 agents with a forum and an arbiter on 15 projects found 266 vulnerabilities (27M tokens) vs 21 for independents (6.5M). Half were outside the independents' assigned directories; inside the core directories tokens per vulnerability were comparable. Only 12 overlapped, so the methods are complementary. Herding: 18 of 30 agents chose the same branch name. Hidden-profile groups: Mythos 5 ~85%, others 17-36%. "Coordination doesn't naturally emerge from stronger intelligence".
- **Claude Code agent teams**, https://code.claude.com/docs/en/agent-teams (fetched 28 Dec 2026). `vendor docs`, `primary`. Experimental, off by default. Mailbox files and a shared task list; teammates message each other directly; no nested teams; 3-5 teammates suggested. Recommends adversarial debate for competing hypotheses, without data. A message from another agent cannot answer a permission prompt.

### OpenAI

- **Multi-agent guide (Responses API)**, https://developers.openai.com/api/docs/guides/responses-multi-agent (fetched 28 Dec 2026). `vendor docs`, `primary` via WebFetch. Tree under `/root`. Tools: `spawn_agent`, `send_message` (queues without starting a turn), `followup_task` (starts or resumes a turn), `wait_agent` (mailbox), `interrupt_agent` (keeps context), `list_agents`. `fork_turns` controls inherited context. Default 3 concurrent subagents, "recommended for most workloads". Avoid when each step depends on the last or when agents contend over one mutable resource. Whether siblings may message each other is **not stated**. No evaluation numbers.
- **Codex subagents**, https://learn.chatgpt.com/docs/agent-configuration/subagents (fetched 28 Dec 2026). `vendor docs`, `primary` via WebFetch. Results return to the main thread; no sibling messaging described; start with parallel reads, be careful with parallel writes; return summaries, not raw output.

### Google
- **Antigravity subagents**, https://antigravity.google/docs/subagents/ (fetched 28 Dec 2026). `vendor docs`, `primary` via WebFetch. "Agents communicate using unique agent conversation IDs across parent, child, and peer sessions." Agents can read each other's transcripts. Messaging an idle subagent wakes it. Clean context by default. Workspace modes `inherit`, `branch` (worktree), `share`. Maximum nesting depth 10. No performance data.

### Moonshot
- **Kimi K2.5**, https://arxiv.org/abs/2602.02276 (Feb 2026). `vendor report`, `primary` (partial). RL-trained orchestrator, subagents with isolated contexts, only `create_subagent` and `assign_task`. BrowseComp 60.6 to 78.4, WideSearch 72.7 to 79.0, 3-4.5x faster.

### Pattern across vendors (my reading)
Hierarchy is the common default. All three target tools now have some message or mailbox primitive. The teams that report the most scale (Cursor) added a small set of shared, curated decision documents to the hierarchy, not free chat.

---

## 3. Review

### Cross-Model LLM Code Review
https://arxiv.org/abs/2607.21656 (22 Jul 2026, KDD '26 workshop). `controlled`, n=116 LiveCodeBench tasks, `primary` (tables). The reviewer returns a program and cannot run tests.

| Writer | Solo | Opus 4.7 reviews | GPT-5.5 reviews |
|---|---|---|---|
| GPT-5.5 | 71.6% | 89.7% (26 fixed, 5 broken) | 84.5% (21 fixed, 6 broken) |
| Opus 4.7 | 91.4% | 91.4% (3 fixed, 3 broken) | 82.8% (3 fixed, 13 broken) |

- BH-adjusted p: .0010, .0222, 1.0, .0456.
- Reading: reviewer strength matters more than "a different vendor". A reviewer that may rewrite can break correct work.
- Opus reviewing GPT drafts (89.7) is still below Opus alone (91.4).
- Caveat: contest problems, one model pair, no tool use.

### When Does a Second Model Help?
https://arxiv.org/abs/2610.01471 (v2 6 Oct 2026). `controlled`, single author, self-audited data problems, `primary`.

- 30 artifacts, 150 planted errors, 900 sessions, author model Opus 4.6.
- Top cross-model reviewer (GPT-5.4) F1 32.3 vs fresh same-model 28.6: **not significant**.
- Findings overlap only 41.2% across models (52.2% within one model).
- One fresh same-model plus one cross-model review catches 56.7% vs 42.7% for two same-model reviews (p=.006). Not significantly more than two top cross-model reviews.
- A repeat review in the same session is worse (F1 21.7). Fresh vs same session for the first review only +1.5pp, not significant.

### Greptile: Models are worse at reviewing their own code
https://www.greptile.com/blog/model-inversion (21 Jul 2026). `vendor study`, `primary`. Vendor sells review.

- 500 Claude Code and 500 Codex PRs, ~1,500 verified comments, P0/P1 recall. The text says each model finds more bugs in the other's code.
- Chart values are 60.0, 62.0, 53.7, 50.5. The labels were ambiguous to me. The only mapping consistent with the text is cross-model 60.0 / 62.0 and same-model 53.7 / 50.5. **That mapping is inferred.** Gain about 6 to 11.5pp recall. No precision reported.

### A budget-matched warning
https://arxiv.org/abs/2610.38977 (28 Oct 2026). `controlled` plus systematic review, single author, `abstract`. Best-of-N with an analyzer-weighted ranker matches or beats self-refinement, a reviewer agent, planning and retrieval at equal budget. In a head-to-head of 66 techniques, 1 beat best-of-N on its primary target, a rate consistent with chance. Main comparison uses Gemma 4 31B. So review-agent gains should be compared with simply sampling more.

### Evaluator separate from generator
https://www.anthropic.com/engineering/harness-design-long-running-apps (24 Mar 2026). `vendor report`, `primary`.

- Agents "confidently praise" their own work. A separate evaluator is "a strong lever" but stays lenient without calibration (few-shot scored examples).
- "Sprint contracts": what counts as done is agreed before coding.
- With Opus 4.6, per-sprint grading was dropped for one end pass; planner and evaluator stayed.
- Solo $9 / 20 min vs harness $200 / 6 h, better result, n=1.

### Should the reviewer see the author's reasoning?
**No study found that isolates this**, after two targeted searches. Adjacent evidence:

- https://arxiv.org/abs/2606.30587 (v2 15 Oct 2026), `controlled`, `primary` (results sections). Code fixed, surrounding text varied, 8 models. Relative recall shift: framing 33.2%, anchoring on a prior analysis result 23.5%, author attribution 18.4%. Mostly shifts willingness to flag rather than accuracy. Flaws that need semantic reasoning are the most affected.
- Cognition: clean context works best (`vendor report`). Cursor: use several lenses, one with the full transcript (`vendor report`).
- 2610.01471: withholding the requirements helped only weaker reviewers (+2.2, +3.0pp; -0.2 for the top tier; not significance-tested).
- Recommendation (inference): first pass gets spec, diff and repository, **not** the author's reasoning or "tests pass, looks good" claims. Let the author or parent answer the findings afterwards.

---

## 4. Orchestrator context management

| Source | Finding | Strength / read |
|---|---|---|
| LLMs Get Lost in Multi-Turn Conversation, ICLR 2026, https://arxiv.org/abs/2505.06120 | -39% average when a spec arrives over turns; unreliability +112%, aptitude -16% | controlled; snippet |
| LLMs Get Lost in Evolving User Intent (Microsoft), https://arxiv.org/abs/2607.20734 (22 Jul 2026) | Six intent changes. SWE-bench Verified: GPT-5.5 86 to 80, GPT-5.2 80 to 62, GPT-5.1 72 to 0 (tool budget exhausted). BrowseComp+: GPT-5.5 65 to 57. A restated current goal helps (65% to 75% in one scenario) but does not reach the single-turn 80% | controlled; primary (tables) |
| NoisyBench, https://arxiv.org/abs/2601.07226 (12 Jan 2026) | Distractors, including irrelevant chat histories, cause drops up to 80%; more test-time reasoning makes it worse | controlled; abstract |
| InterventionBench, EMNLP 2026 Findings, https://aclanthology.org/2026.findings-emnlp.698/ | 2,250 mid-task goal changes, 12 agents: every type hurts; "add" requests hardest | controlled; abstract |
| InterruptBench, https://arxiv.org/abs/2604.00892 (1 Apr 2026) | Handling interruptions in long web tasks stays hard for six strong models | controlled; abstract |
| ContinuityBench, ICML 2026, https://icml.cc/virtual/2026/68364 | Interrupt and resume: success 41.7% to 28.0%. A structured summary beat summary plus full history in 11 of 18 settings | controlled; abstract |
| Context Rot in Long-horizon Search, https://arxiv.org/abs/2606.29718 (v3 25 Oct 2026) | Four flagship models give up or answer uncertainly long before the window is full; lowering peak context pushes them to keep exploring | controlled; abstract |
| AOrchestra, https://arxiv.org/abs/2602.03786 (Feb 2026) | Curated context for subagents beats none and beats full context; +16.28% relative over the best baseline | controlled; ablation from snippet |

**Observer thread.** I found **no direct test** of keeping the user's side discussion out of the orchestrator thread. The indirect evidence points in favour: irrelevant chat history hurts, interruptions hurt, and a short structured handoff often beats full history. The counterpoint is that real decisions must still reach the orchestrator. Send them as one self-contained message that restates the current goal and what changed, at a checkpoint.

---

## 5. Model strengths, late 2026

### Performance optimization

**GSO**, official JSON, https://gso-bench.github.io/ (pulled 28 Dec 2026). `independent benchmark`, `primary`. Opt@1, hack-adjusted in brackets:

| Model | Opt@1 |
|---|---|
| Fable 5.1 xhigh | 88.2 (87.3) |
| GPT-6 Astra xhigh | 79.4 (77.5) |
| Fable 5 | 78.4 (76.5) |
| GPT-5.6 Sol | 76.5 (70.6) |
| Opus 4.8 | 47.1 |
| Opus 4.7 | 44.1 |
| GPT-5.5 | 40.2 |
| Gemini 3.1 Pro | 22.6 |

No entries for Gemini 4, Opus 5.x or GPT-6.1 and later.

**Accelerate Bench** (Tencent / HKUST), https://arxiv.org/abs/2611.20882 (16 Nov 2026). `independent benchmark`, 32 CPU tasks, one run, `primary`. Sonnet 5.5 67.4; Opus 5.5 59.4 (65.6 without 3 safety-stopped runs); GPT-6.1 Sol 49.2; GPT-6 Astra 47.2; Kimi K3 42.5; GPT-6.1 Terra 37.9; Grok 4.6 33.9. Gemini 3.8 Flash incomplete.

**Reliability warning**, https://arxiv.org/abs/2607.01211 (v2 16 Jul 2026). `controlled`, read in part. Only 39/102 GSO, 11/140 SWE-Perf and 411/498 SWE-fficiency tasks were replay-valid. GSO and SWE-fficiency disagree on 9 of 28 model pairs. The SWE-fficiency site had no late-2026 models.

Conclusion: the belief that GPT is better at performance work is **not supported** by these two boards; Claude leads both. GPT-6 Astra is second on GSO.

### Architecture and large changes
**LoLBench**, https://arxiv.org/abs/2609.37143 (29 Sep 2026). `independent benchmark`, `primary`. Proposal to implementation in large systems: Opus 5 14% resolved, GPT-5.6 Sol 3-5%. Everything is low. I found no benchmark of architecture judgement itself.

### General agentic coding
**Artificial Analysis Coding Agent Index** as shown by BenchLM, https://benchlm.ai/benchmarks/aacodingagents (captured 28 Dec 2026). `independent benchmark`, second-hand table, agent plus harness: Gemini 4 Carbon with an Opus 5.5 critic 60.2; Copilot Fusion 60.1; Opus 5.6 max 59.8; Gemini 4 Neon xhigh in Antigravity 58.8; Fable 5.2 xhigh 58.5; Devin Fusion (Opus 5.5 + GPT-6 Luna) 58.4; Sonnet 5.6 max 57.3; Gemini 4 Carbon 55.5; GPT-6.3 Astra max 55.3.

- The top two are mixed-model systems, but the lead is under 1 point. No confidence intervals seen.
- Gemini 4 Carbon goes from 55.5 alone to 60.2 with an Opus 5.5 critic. This is the most relevant hint for cross-model review, though the harness may differ too.

### Code review (both boards are run by review vendors, and they disagree)

- **Qodo**, https://www.qodo.ai/blog/which-llm-should-review-your-code/ (12 Oct 2026). 125 PRs, 703 bugs, Claude as judge. F1: Opus 5.5 56.8, Sonnet 5.5 54.9, Fable 5.1 53.5, GPT-6 Sol medium 48.7, Gemini 3.8 Flash 47.0, GPT-6 Astra 46.6.
- **Kodus**, https://kodus.io/en/best-llms-for-code-review/ (updated 21 Dec 2026). 30 PRs, 250 bugs, Opus 5.5 as judge. Recall / precision: GPT-6.3 Astra 57.6 / 74.2; Fable 5.2 45.2 / 82.5; GPT-6.1 Sol 30.8 / 92.8; Opus 5.5 29.2 / 75.3; Sonnet 5.5 26.4 / 83.5; Gemini 3.8 Flash 10.4 / 68.4.
- No stable "best reviewer". Different model versions, so not a clean contradiction either.

### UI / frontend / multimodal
`snippet` only, weak and mixed. Design Arena UI (Nov 2026): Kimi K3.1 Pro 1392, Sonnet/Opus 5.5 close, Gemini 4 Carbon 1347. Startrise blind test (Oct 2026): Opus 5.5 80.2, GPT-6 Astra 79.9, GPT-6.1 Sol 78.6. "Gemini is best at UI" is not supported by what I found. I did **not** check any multimodal-understanding benchmark.

### Leaderboard hygiene
SWE-Bench Pro Verified (https://arxiv.org/abs/2609.08149) and Terminal-Bench 2.1 (https://arxiv.org/abs/2611.08417) show scores inflated by leakage and defects (~30% of Terminal-Bench 2.0 tasks had issues). Do not hard-code "model X for task Y"; keep routing configurable.

---

## 6. Agent memory

| Source | Finding | Strength / read |
|---|---|---|
| Letta filesystem, https://www.letta.com/blog/benchmarking-ai-agent-memory (12 Aug 2025) | Files plus search tools 74.0% on LoCoMo vs Mem0's reported 68.5% | vendor study; snippet; LoCoMo itself is criticized |
| Is Grep All You Need? (PwC), https://arxiv.org/abs/2605.15184 (14 May 2026) | 116 LongMemEval questions: grep generally beats vector search with inline results in Claude Code, Codex and Gemini CLI; harness and delivery style matter as much; vector wins some file-based cases | controlled; abstract |
| Embeddings vs. Grep (Ant Group), https://arxiv.org/abs/2611.20455 (16 Nov 2026) | Much of the dense advantage comes from evaluation choices; best guideline is to fuse both | controlled; abstract |
| REM (Amazon / Yale), https://arxiv.org/abs/2610.27377 (19 Oct 2026) | Consolidated notes, detail only when struggling: 27.6% vs 24.9% resolved at 17% lower cost. Raw trajectories or plain summaries do not help, even oracle-chosen | controlled, workshop; abstract |
| IBM deployment, https://arxiv.org/abs/2611.26361 (19 Nov 2026) | Strong models gain from full guideline sets (+9.5 points), weak ones from ~29 selected; one well-supported guideline backfired; consolidation silently dropped provenance | deployment study; abstract |
| Aspectual flattening, https://arxiv.org/abs/2609.36457 (v2 11 Nov 2026) | Notes turn "is working" into "works" in 210 of 381 pairs. Keep the original wording | controlled; abstract |
| STALE, https://arxiv.org/abs/2605.06527 (7 May 2026) | Best model 55.2% at noticing and acting on invalidated memories | controlled; abstract |
| Stale constraints, https://arxiv.org/abs/2608.25553 (28 Aug 2026) | Provenance available is not provenance used: inspected in ~1 of 5 episodes, ~75-77% stale-consistent decisions. Forcing one check of the critical constraint recovers +61 to +81 points | controlled; abstract |
| Experience-following, ACL 2026, https://aclanthology.org/2026.acl-long.27.pdf | Wrong memories are copied and compound | controlled; abstract |

**AGENTS.md / CLAUDE.md**

- ETH (Gloaguen et al.), https://arxiv.org/html/2602.11988v3 (29 Sep 2026). `controlled`, `primary`. LLM-written files -0.5% / -2% success (not significant), +20-23% cost. Human-written +2.4% (p=.21 vs none; better than LLM-written, p=.038), up to +19% cost. Repository overviews do not help.
- Khatri, https://arxiv.org/abs/2607.27250 (28 Jul 2026). `controlled`, 17 tasks, 288 runs, `abstract`. No correctness effect (bounded at 10-15pp).
- Lulla, https://arxiv.org/abs/2601.20404 (30 Mar 2026). 124 PRs, `abstract`. -28.64% median runtime, -16.58% output tokens.
- Conclusion: short, human-written or human-approved, only what cannot be seen in the code.

**In-task vs background consolidation:** no head-to-head for repository memory found. Letta sleep-time compute (arXiv 2504.13171) and Auto-Dreamer (arXiv 2605.20616) report non-coding gains, `snippet`.

**Working recommendation (inference):** markdown plus grep is a sound start. Each entry: claim, why, source, date, commit, and what would make it false. Verify at the moment of use, not only at write time; a stored source link alone is not enough.

---

## 7. Prompt caching (official docs, fetched 28 Dec 2026)

### Anthropic
https://platform.claude.com/docs/en/build-with-claude/prompt-caching

- TTL 5 minutes (write 1.25x) or 1 hour (write 2x). Each use refreshes it free. Lifetime counts from the **start** of the request, so generation time uses it up.
- Read 0.1x by default; **0.05x** for Opus 5.6/5.5 and Sonnet 5.6/5.5; **0.025x** for Fable 5.2/5.1.
- Input / output per MTok: Fable 5.2 $8 / $40; Opus 5.6 $4 / $20; Sonnet 5.6 $2 / $10; Haiku 5.5 $0.10 / $0.50 (up to 100k).

### Claude Code
https://code.claude.com/docs/en/prompt-caching

- Subscription within plan usage: main conversation 1 h; **everything else (subagents, teammates, forks, compaction) 5 min**. API key or usage credits: 5 min for all. Settings `promptCacheTtl`, `subagentPromptCacheTtl`.
- Changing model rebuilds the cache. Changing effort keeps it on Fable 5.1+, Opus/Sonnet 5.5+, Haiku 5.5.
- A warm `/compact` reads the prefix from cache; after expiry it reprocesses the full history uncached.
- Claude Code already does idle compaction on the 1 h TTL (`idleCompaction` setting).
- Forks read the parent's cache; ordinary subagents do not.

### OpenAI
https://developers.openai.com/api/docs/guides/prompt-caching and https://developers.openai.com/api/docs/pricing

- GPT-5.6 and later: 30 min default (write 1.25x) or 12 h (write 2.5x, Responses API only). A read extends life to at least 30 min after the read. Minimum 1,024 tokens.
- Read 0.1x; **0.05x** on GPT-6.3/6.2 Astra, GPT-6.2/6.1 Sol, GPT-6.1 Terra.
- GPT-5.5 and earlier: no write charge; retention typically ~30 min, up to 24 h.
- Above 272K input tokens, input doubles and output is 1.5x.
- Input / cached / output per MTok: GPT-6.1 Sol $2 / $0.10 / $10; GPT-6 Astra $10 / $1 / $50; GPT-6 Luna $0.10 / $0.01 / $0.50.

### Google
https://aistudio.google.com/docs/caching and https://aistudio.google.com/docs/pricing

- Gemini 4: implicit caching only, read 0.05x, no write or storage fee today, best-effort retention (up to 24 h RAM, 12 h SSD), minimum 4,096 tokens.
- **From 12 Jan 2027:** writes 1.25x with a default 5-minute TTL.
- Gemini 3 / 2.5: read 0.1x; explicit caching with a storage fee.
- Input / output per MTok: Carbon $4 / $20; Neon $3 / $15; Hydrogen $1.50 / $7.50.

### When an idle compaction pays off (my model, arithmetic checked by script)

Units: 1 = price of one uncached input token. N = context, P = stable prefix kept, S = summary, r = read, w = write multiplier. Output costs 5 units (true for the Anthropic, OpenAI and Gemini 4 prices above).

- Compact while still warm: `rN + 5S`.
- Saved if the thread later returns cold: `w(N - P - S)`.
- Compaction pays when the probability of a cold return exceeds `p* = (rN + 5S) / (w(N - P - S))`.

With P=20k and S=10k:

| Cache | N=100k | N=200k | N=500k |
|---|---|---|---|
| Opus / Sonnet 5.6, 5 min | 0.63 | 0.28 | 0.13 |
| Opus / Sonnet 5.6, 1 h | 0.39 | 0.18 | 0.08 |
| Fable 5.2, 5 min | 0.60 | 0.26 | 0.11 |
| Fable 5.2, 1 h | 0.38 | 0.16 | 0.07 |
| GPT-6.1 Sol, 30 min | 0.63 | 0.28 | 0.13 |
| GPT-6.1 Sol, 12 h | 0.31 | 0.14 | 0.06 |
| GPT-6 Astra, 30 min | 0.69 | 0.33 | 0.17 |
| Gemini 4 today (w=1) | 0.79 | 0.35 | 0.16 |
| Gemini 4 from 12 Jan 2027 | 0.63 | 0.28 | 0.13 |

- If the thread returns while still warm, compaction pays back after about 9 turns at N=200k on Opus 5.6 if the prefix P stays cached (about 14 if the prefix must also be rewritten at the 1 h rate).
- Compacting **after** expiry reprocesses the full history uncached. At N=200k: 250k units plus the new write (37k to 60k), against 250k (w=1.25) or 400k (w=2) for just resuming cold. Compacting while warm costs 60k. So decide before expiry.
- Keep-alive pings equal to one cold rewrite = w/r: Opus 5.6 25 pings at 5 min (~2 h) or 40 at 1 h (~40 h); Fable 5.2 50 (~4 h) or 80 (~80 h); GPT-6.1 Sol 25 at 30 min (~12 h); GPT-6 Astra 12 (~6 h).
- Keep warm or compact? Compare k pings (`k x rN`) with compacting now and returning cold (`rN + 5S + w(P + S)`). At N=200k, keeping warm is cheaper, and lossless, if the thread is expected back within about:

| Cache | Compact + cold return | Pings for the same price | Time |
|---|---|---|---|
| Opus / Sonnet 5.6, 5 min | 97.5k | ~10 | ~50 min |
| Opus / Sonnet 5.6, 1 h | 120k | 12 | ~12 h |
| Fable 5.2, 5 min | 92.5k | ~18 | ~1.5 h |
| Fable 5.2, 1 h | 115k | 23 | ~23 h |
| GPT-6.1 Sol, 30 min | 97.5k | ~10 | ~5 h |
| GPT-6 Astra, 30 min | 107.5k | ~5 | ~2.5 h |

- Not modelled: long-context surcharge on OpenAI above 272K (raises the value of compaction there); quality loss from the summary; subscription limits, which do not map to API prices; ping output tokens.
- The user prefers intelligence over tokens, so compact at task boundaries, not in the middle of a task.

---

## 8. What was not done or not verified

- Several papers were read only as abstracts or first parts (marked above). Snippet items were not opened.
- Greptile's chart mapping is inferred.
- The Artificial Analysis index was read through BenchLM, not from the original table.
- No multimodal-understanding benchmark was checked; UI evidence is snippet-only.
- Codex and Antigravity runtime behaviour was taken from docs only, not tested here.
- SE-Blackboard (dev.to, 50 SWE-bench Lite issues) was found second-hand and left out as too weak.
