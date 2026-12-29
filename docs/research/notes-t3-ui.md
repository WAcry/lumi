# T3 Code UI: the multi-pane stack, client/server UI architecture and remote environments (research notes for Lumi, formerly Mimimo)

Read on 2026-12-29. I only read code. I ran nothing, ran no tests and timed nothing myself; the numbers quoted are T3's own.
This is reference only: the user deliberately did not adopt T3 Code. The agent and orchestration side is in [notes-t3-orca.md](notes-t3-orca.md) and is not repeated here.

**Repos**
- `C:\git\agent\t3code-upstream` is a blobless clone of `pingdotgg/t3code` with a sparse checkout detached at **`1d5700a6cc`**. That commit is the head of PR #28845 (layer 6), so it contains layers 1–5 and main up to its last merge. Every line number below is from this commit. `origin/main` was `c2162fa9f2`.
- `C:\git\agent\t3code` is the WAcry fork (HEAD `00275634`, tag `…-pr28845.4`). It also contains layer 6, but its tree differs from the PR head (34 files differ in `layout/` alone), so I cite the upstream PR head instead.

**Path shorthands**
- `L/` = `apps/web/src/layout/`
- `W/` = `apps/web/src/`
- `CR/` = `packages/client-runtime/src/`
- `C/` = `packages/contracts/src/`
- `S/` = `apps/server/src/`

**Markers.** **[code]** means I read it in code. **[doc]** means it comes from T3's docs or PR text. **[judgment]** is my design opinion and can be overruled. Two parts were read by helper agents and spot-checked by me: section 3 (overall architecture) and section 4 (remote). I re-opened about ten of their citations and all of them matched.

---------------------------------------------------------------------------------------------------
## 0. Short version
- **The six PRs are a stacked UI redesign, not a pane feature.** Layers 1–5 are visual: primitives, the composer, panels, settings and voice. Only layer 6 (#28845) adds panes.
  - All six are OPEN. They say "Do not merge: this stack still needs review", have had no human maintainer review, and are still open eight weeks after 2026-11-01.
  - Layer 6 is 51 files and 19,015 non-test lines in `L/` alone, built over 225 non-merge commits touching `L/`. Layer 6 alone has 1,196 non-merge commits and 144 merge commits; 76 of those merges re-merge layer 5 into layer 6, and the numbered "top-up" merges with main reach at least 47.
- **The pane model is good and small at its core.** It is a niri-style tree: `LayoutState → workspaces → columns → panes → tabs`. The reducers are pure (`L/layoutModel.ts`).
  - A tab shows one of: a chat (a thread or draft), a thread "surface" (terminal, diff, files, browser, PR, device), a page, or a launcher.
  - **A piece of content can be open in only one tab**, so a thread has at most one chat tab.
  - The layout is **device-local** (localStorage). The server knows nothing about panes.
- **Most of the cost is in web and React work.** Examples: render gating, `content-visibility`, the `:has()` restyle storms, keeping the URL in sync, syncing two older stores into the tabs, Electron webviews, pop-out portals.
  - What transfers to Lumi: the model, the rule that a tab's identity does not depend on where it sits in the tree, the render budget, and the streaming design (one shared stream per thread, upserts plus offset-checked text deltas, bounded snapshots, heavy bodies fetched on demand).
- **Remote:** T3 has one execution model. The server owns everything on the remote machine, and clients reach it over plain HTTP plus a WebSocket.
  - Tailscale, SSH and Cloudflare are just routes to that server. Auth is always the server's own: pairing code → scoped token → per-RPC scopes.
  - Lumi's architecture (`lumid` owns everything, the UI is stateless) already has the same shape, so this transfers almost directly (section 4).
- **Lumi now targets Electron + React + TypeScript**, so much of T3's web UI is directly reusable. T3 is MIT; only its name, logos and trade dress are reserved. Section 5 lists what to lift (the layout reducers, the render gate, the markdown chunker) and which third-party libraries to use directly. T3's `client-runtime` and `contracts` are tied to Effect and to T3's own domain, so reimplement their protocol shape instead of importing them.

---------------------------------------------------------------------------------------------------
## 1. The stack (found via `gh pr view`; every PR's body lists the stack; each PR's base branch is the layer below)

| # | Branch (`maria/redesign/…`) | Title | Size vs base (gh)* | What it changes / key files |
|---|---|---|---|---|
| #28839 | `1-primitives-shell` (base `main`) | redesigned shell, menus and dialogs on shared primitives | +149k −141k, 719 files | See notes for layer 1 below. |
| #28840 | `2-composer-timeline` | approvals, questions and the queue move into the composer | +143k −130k, 203 files | See notes for layer 2 below. |
| #28841 | `3-panels-pages` | review panels lead with merge readiness and file status | +142k −133k, 155 files | PR readiness card, one diff toolbar `components/diffs/DiffViewControls.tsx`, per-file working-tree status from `S/vcs/GitVcsDriverCore.ts`, more GitHub fields. |
| #28842 | `4-settings-setup` | settings open in a floating panel with redesigned pages | +24k −15k, 221 files | Settings sections and rows (`settings/settingsLayout.tsx`), search, a keybinding table, `agentSessions.importWithProgress` stream in `S/ws.ts`. |
| #28844 | `5-voice` | keep the mic beside Send… | +1.1k −0.5k, 29 files | `chat/ComposerSpeechButton.tsx`. Mic levels move to a `useSyncExternalStore` source so they stay out of composer state (maria's reply on #28844). |
| #28845 | `6-workspace-panes` | chats, files, terminals and PRs open as tabs in split panes | +239k −160k, 1,078 files | See section 2. `L/layoutModel.ts`, `L/SurfaceHost.tsx`, `L/surfaceSync.ts`, `L/PaneTabs.tsx`, `L/useSyncLayoutBehavior.ts`, `C/settings.ts`. Replaces `ChatRightPanel`, `RightPanelSheet`, `ChatTerminalDrawers`, `PersistentThreadTerminals`. |

\*The sizes are inflated by main merges and translation files. For example, in layer 6 each `W/i18n/translations/*.json` is about 2,100 changed lines, and `W/index.css` is +7.5k.

Layer 6 only, `git diff pr/28844 pr/28845`: `W/` 793 files +102k/−38k; `apps/server` 23 files +1k; `packages` 57 files +4.7k.

**Layer 1 (#28839).**
- The seven text roles are in `W/components/ui/text.tsx`; tokens and surfaces in `W/index.css`; variants in `ui/button.tsx`.
- Adds a dev-only `/design-system` catalogue.
- Four lint rules with per-file debt ceilings in `lint-ceilings.json`, documented at `docs/internals/10_web-ui.md:182-195`.
- `C/settings.ts` gains `surfaceStyle`.

**Layer 2 (#28840).**
- Request cards via `chat/ComposerRequestCard.tsx`, queue rows via `chat/QueuedRunsControl.tsx`, and a tray for branch, model, effort and mode.
- `wireProjection.ts` moves from server to `packages/shared` "so `/design-system/scenes` can replay turns in the browser".
- The server reads shell exit codes from OSC 133/633 marks (`S/terminal/Manager.ts`).
- **Approvals were later moved back.** Layer 6 commit `5c5553c403` (2026-11-23) "move pending and answered approval cards into the timeline". At the head, approvals render on the tool row (`chat/TimelinePendingApprovalRow.tsx`). Only questions and the task row use `ComposerRequestCard`.

**State of review.**
- Bots: CodeRabbit left 14 findings on #28845 on 2026-11-19. Macroscope skipped it because the review "would cost an estimated $56.78".
- Humans: no review approval. Community members filed bugs, asked when it will merge (2026-11-25, 2026-12-07), and built stacked follow-ups on it (#66757, a snap picker; perf PRs #32756, #32769, #32782, #32786 into layer 2).
- The PR body says: "Original work with Claude Code (Opus 5.5) in T3 Code", with follow-ups by GPT-6.3 via Codex.

---------------------------------------------------------------------------------------------------
## 2. The pane model (layer 6)

### 2.1 Data model [code]
`L/layoutModel.ts:42-125`:
```
LayoutState     { workspaces[], focusedWorkspaceId }
LayoutWorkspace { id, name|null, columns[], focusedPaneId|null, cameraWidth|null }
LayoutColumn    { id, panes[], width }              // share of the strip ("niri's proportion"), neighbours never change it
LayoutPane      { id, tabs[], activeTabId|null, size } // share of column height; a column's panes sum to 1
LayoutTab       { id, content, ghostOf? }
content = chat{target: server{threadRef}|draft{draftId}} | page{kind: settings|usage|pull-requests|issues|workflows, href?}
        | launcher{id, context: ThreadRouteTarget|null} | surface{threadRef, surfaceId}
```
- **Geometry.** A pane is one stack of tabs inside one column; columns sit in a row (the "strip").
  - Width presets cycle through 1/3, 1/2, 2/3, 1. The minimum column share is 0.2, the "readable" floor is 420 px, and the minimum pane share is 0.1 (`:149-154`).
  - IDs are `prefix:` + 8 random hex digits + a counter: "unique per device, short in storage" (`:156-165`).
- **Reducers.** Every operation is a pure function that returns the same object when nothing changed ("preserve identity on no-ops", `:1`). They are built on `mapWorkspaces`/`mapPanes`, which copy only the changed path (`:611-640`).
  - Operations include open, show, split, move, close, focus, resize, cycle width, pull, and move-to-workspace (export list `:168-2436`). There are about 60 exported functions, plus 1,017 lines of unit tests.
- **Pixel layout.** It is computed, never stored. `selectLayoutPaneSlots(workspace, viewport)` (`:336-393`) returns fractional rectangles plus neighbour flags, which the host uses to draw gaps between panes only.
  - `cameraWidth` pins the pixel width the columns were last arranged at, so resizing the window clips columns instead of reflowing them (`:113-119`, `arrangeLayoutWorkspaces` `:776`).
  - `fitLayoutColumns` (`:800`) runs only when columns are added or removed. It applies one of three modes (`shrink-then-scroll`, `always-shrink`, `always-scroll`); a new column takes the average width of the others.
- **Settings.** `LayoutSettings` in `C/settings.ts:437-530` holds a *template* and is "Device-local".
  - The template is columns → panes with kinds `chat|terminal|diff|files|browser`. The default is chat 0.64 above terminal 0.36 (`:469-479`).
  - Other fields: `terminalPlacement`, `sidePanePlacement`, `sidePaneOpensOn`, `newTabPosition`, `whenNoRoom`.
  - Labs flags `scrollingWorkspacesEnabled` and `layoutThreeFingerSwipe` default to false (`:550-552`).

### 2.2 How a thread is bound to a pane [code]
- **One content key, at most one tab.** `layoutTabContentKey` (`:167-177`): "Two tabs with the same key show the same thing; opening one focuses the other."
  - `openLayoutTab` (`:1356-1391`) and `showLayoutContent` (`:1540-1560`) first look for an existing tab with that key.
  - So you cannot show the same thread in two panes. Keys include the environment (`scopedThreadKey`), so threads from different servers can share one layout.
- **Ghost (preview) tabs**, like VS Code's preview mode. A normal open (sidebar click, link, palette) replaces the pane's single ghost tab or places one after the focused tab. A middle click or an explicit placement opens a kept tab instead (`:72-88`, `:1510-1560`, `:1605-1614`).
  - Lineage children (subagents and side chats) open as a ghost right after their parent's chat tab (`openLayoutGhostChat` `:1616-1643`).
  - "A ghost shows as one only beside other tabs" (`:1473-1479`).
- **Drafts become threads in place.** `replaceLayoutTabContent` keeps the tab id when a draft is promoted to a thread, and re-points launcher tabs whose context was the draft (`:1393-1471`).
- **Surfaces are separate tabs tied to a thread, not owned by its chat.** "it stays when the chat closes" (`:51-57`).
  - Placement keeps a chat's side panes next to it: `companionRunEnd` (`:1271-1300`) and `splitPaneWithTab` (`:1302-1350`).
  - What a surface shows still lives in two older stores, `rightPanelStore` and `terminalUiStateStore`. `L/surfaceSync.ts` keeps them and the tabs in step, in both directions (`:1-2`, subscriptions `:682-765`, `onLayoutChange` `:617-661`).
  - Hiding a terminal tab keeps its shells running (`:633-636`).
- **"Related" chat.** When a thread's surface tab has focus, its chat is "related". It answers only that thread's own commands and lends its composer (`L/layoutPaneContext.ts:31-36`). The URL stays on the chat (`L/SurfaceHost.tsx:2212-2213`).
- **Agents can open panes.** A surface the agent opened without focus is marked unseen (`surfaceSync.ts:321-324`). Off screen, a dot appears on the strip edge (`L/layoutStore.ts:336-342`; `UnseenPeekDot` `SurfaceHost.tsx:164-186`).

### 2.3 Focus and keyboard [code]
- **One focused pane, one focused tab.** Each workspace has one `focusedPaneId`, and the layout has one `focusedWorkspaceId` (`:108-125`). "Only the focused chat handles global input; only visible chats count as visited" (`layoutPaneContext.ts:4-6`). `LayoutPaneState` carries `focused`, `related`, `visible`, `split`, `narrow` and the leading/trailing edge flags used to avoid the traffic lights and caption buttons (`:8-39`).
- **Keymap.** It is niri's (`layoutModel.ts:908`, `L/layoutCommands.ts`). There are 25 `layout.*` commands plus `tab.new|next|previous|close` (`C/keybindings.ts:65-89,147-150`).
  - Defaults per `docs/user/layout.md`:
    - `mod+alt+arrow` focuses a neighbour; add `ctrl` to move the pane instead.
    - `mod+\` splits right, `mod+alt+shift+d` splits down.
    - `mod+j` puts the terminal under the chat; `mod+d` puts the diff beside it.
    - `mod+alt+u/i` switch workspace, `mod+alt+o` opens the overview.
    - Holding `mod+alt` shows the keys.
  - `focusLayoutDirection` (`:888-906`) goes left or right to the same pane index in the next column (clamped). Going up or down past the last pane steps to the next workspace.
- **Commands work inside terminals and editors.** They listen in the capture phase "so an editor, a terminal or a pane's own key handling" cannot swallow them (`layoutCommands.ts:2-4,287,498`).
- **Focus is applied ahead of React.** On a keypress the camera moves before React commits, and rapid presses queue against the *intended* layout (`layoutStore.ts:146-192`, `selectIntendedLayout`).
  - A focused chat that has not rendered yet registers a "waiting chat". The first key or pointer press force-renders it with `flushSync`, so the key is not lost or delivered to the old chat (`L/chatRenderGate.ts:11-32`; `SurfaceHost.tsx:2194-2202`).
- **Routing (web only).** The URL follows the focused pane, and the route and layout are synced both ways (`L/useLayoutRouteSync.ts`, 287 lines).

### 2.4 Drag and resize [code]
- **Drag.** Pointer state is kept outside React so movement re-renders only the drop zones, and drop targets are measured from current DOM geometry on each move (`L/layoutDrag.ts:1-4`).
  - Sources: a tab or a multi-selection of tabs, a sidebar thread, a page, a surface, or a new tab (`:59-69`).
  - Targets (`resolveLayoutDropTarget` `:193-230`):
    - `extend` edge: within 10 px of the strip's left, right or bottom edge, or 16 px outside it.
    - `into`: the top 48 px "chrome" strip of a pane.
    - `side`: otherwise, the nearest side of the pane body, measured as a fraction so both wide and tall panes can split both ways.
  - Composers under the pointer take the drop as a mention (`:102-105`).
  - Drags start after 6 px of travel (`:115`).
- **Resize.** `L/ColumnResizeHandle.tsx` uses an 8 px hit gutter (`:32-39`) and snaps to presets (`snapToPreset` `:63`).
  - A drag previews in local state and commits to the store once on release (`SurfaceHost.tsx:720-722`); `saveLayoutNow()` flushes storage then (`layoutStore.ts:247-253`).
  - Pane sizes are fractions of the column.

### 2.5 Persistence [code]
- **Storage.** zustand `persist` writes to `localStorage` under `"t3code:layout-state:v2"`, storage version 3 (`layoutStore.ts:194-199`).
  - Writes are deferred: "serialized once they go quiet", with field-by-field identity comparison to skip no-op saves and a flush on `pagehide` (`:201-235`).
  - Persisted fields: `layout`, `companionShares` (remembered terminal and side-pane sizes) and `hiddenCompanionsByThreadKey` (`:274-277`). Everything else is session-only: maximized tab, overview, hints, on-screen keys, unseen tabs (`:279-408`).
- **Decoding.** `decodePersistedLayoutState` (`layoutModel.ts:2435-2487`) checks the shape and falls back to the default layout if *any* part is malformed. It also migrates legacy tab contents. Older side panes become surface tabs in place (`surfaceSync.ts:500-530`).
- **Scope.** "Layout state belongs to the device, across environments" (`layoutStore.ts:1`). The arrangement is saved per device (`docs/user/layout.md:40-42`). The server never sees it.
- **Reopen closed tab.** `view.reopenClosed` (Cmd+Shift+T) is in `W/components/ReopenClosedViewShortcut.tsx`; `rememberClosedPage` is at `layoutActions.ts:154,227`.

### 2.6 Rendering and performance [code]
- **Tab identity is separate from where the tab sits.** The host renders every rendered chat tab as one flat list keyed by `tab.id`, absolutely positioned by its slot rectangle (`SurfaceHost.tsx:1752-1807`).
  - Moving a tab to another pane, column or workspace therefore does not remount its ChatView or terminal. See commit `3f8e13b9af` "keep sibling pane tabs in one list so switching tabs does not remount them" and `8953787b60` "switching back to a workspace no longer mounts its files and diffs again".
- **Render budget** (`SurfaceHost.tsx:116-157`, 905-930):
  - Rendered: chats "near" the camera (within about one viewport each side), the focused chat, the related chat, and the `RENDERED_RECENT_CHATS = 8` most recently near.
  - Also kept: up to `KEPT_HIDDEN_SURFACES = 4` hidden surface tabs.
  - Everything else unmounts `UNRENDER_DELAY_MS = 1500` after leaving the budget. That is postponed (×4 timer) while the tab holds DOM focus, any modal is open, or the chat "holds live work": a running turn, a send in flight, or a pending approval or question (`chatRenderGate.ts:91-115`; `SurfaceHost.tsx:2152-2171`).
  - Comment at `:128-131`: "Each rendered chat holds a ChatView's DOM and memory, and every focus move re-renders them." "Its draft, scroll position, side pane and terminal live outside it and come back with it" (`:2152-2153`).
- **First render is queued, one chat per frame, focused first.** `queueChatRender` with priorities focused, normal and later (`chatRenderGate.ts:34-89`). Idle thumbnails use `requestIdleCallback` with a 2 s maximum wait, so "typing never queues behind an entire workspace". A 250 ms timer backs up the frame callback when the window is hidden.
  - Until ChatView mounts, the pane shows `ChatPaneStandIn`, the real header over an inert body, so a new pane paints at once without layout shift (`L/ChatPaneStandIn.tsx:18-20`).
- **Off-screen panes keep their layout.** They are translated away and set to `content-visibility:hidden` instead of unmounted, "so the timeline's scroll position and the terminal's size survive" (`SurfaceHost.tsx:2043-2048`). The chat body is `memo`'d so a resize drag does not re-render ChatViews (`:2076-2079`). `HiddenThreadContext` marks a thread "kept mounted out of sight" (`W/components/chat/backgroundThread.ts:10-14`).
- **Overview thumbnails don't load threads.** They are "inert store-backed thumbnails" built from the thread shell plus the last messages ChatView remembers painting. They deliberately avoid a live list and editor per pane (`L/PaneThumbnail.tsx:208-209,486-490`), and use one shared SVG sprite "so a 50-pane overview keeps its node count" (`:66-69`).
- **Most perf work was fixing DOM restyles.** 28 `perf(web)` commits touch `L/`, and layer 6 has 90 in total. The telling one is `6f72d4b778`: a `:has()` rule outside its subject meant "every DOM change inside a pane (each streamed chunk…) invalidated the pane's whole subtree: about 320 elements restyled per forced layout instead of 4."
  - Others: workspace switches re-rendered off-screen chats (`4f99011599`, #31615); "every focus move navigates, so it re-rendered every mounted chat twice per keypress" (`SurfaceHost.tsx:2117-2119`); hidden terminals kept rendering (`5d6fac9685`, #48997).
- **Transcript cost** (from an outside contributor on #28840, 2026-11-08): about 4–5 ms of row derivation per streamed update on an 8,600-item thread. Almost all of it is `deriveMessagesTimelineRows`, which rebuilds every turn's rows on each update.
  - The proposal: cache the derived settled prefix up to the last response boundary and re-derive only the live tail, aiming for 0.5–1 ms. Not merged as far as I saw.

### 2.7 How streaming reaches several panes [code]
- **Each tab subscribes to its own thread.** Each rendered ChatView reads atom families keyed by `ScopedThreadRef` (`W/state/entities.ts:190-300`). Mounted consumers of the same thread share one atom, and so one RPC stream, which stops when the last one unmounts (section 3.3).
  - Because a thread has at most one chat tab, "multiple panes" means N different threads, each with its own stream. The number of streams equals the number of rendered chats (budget above) plus keep-alive and prefetch. There is **no cap or LRU on subscriptions** (helper finding).
- **Fine-grained invalidation.** `useQuietThreadShell` and `useQuietThreadProjection` drop streaming timestamps and streamed text (`entities.ts:196-242`). Only the components that render text subscribe to the deltas, so one streaming chat does not re-render the others' trees.
- **Command output is a separate stream**, subscribed "only while mounted, so collapsed rows and other threads receive nothing" (`W/components/chat/CommandOutputPanel.tsx:15-37`).
- **Panes are purely client-side.** No contract or server change was needed for them. The layer-6 contract changes are settings and keybindings, IPC for desktop chords, an optional `retryOfRunId`, and a Claude `ContextBreakdown` (#28845 body).
  - The visibility state the client derives feeds features: notifications are suppressed for threads on screen (`W/components/ThreadNotificationCoordinator.tsx:199-204`), and visits are marked only for visible chats.

### 2.8 Known problems and review findings on #28845
- **Fixed by head:**
  - Approval toasts were suppressed for threads in offscreen columns. The check now also requires `!scrolledOffTabIds.has(tab.id)` (`ThreadNotificationCoordinator.tsx:199-204`, commit `6fb77e8228`).
  - "Close others" ended live terminals with no confirmation (`15745c2288` "confirm once before Close others…").
  - A failed lazy page import could take down the whole workspace. `L/PageSurface.tsx:77-106` now wraps each page in `RenderErrorBoundary`.
- **Still open or unknown at head:**
  - **Client-allocated terminal ids.** The CodeRabbit finding was "two clients that hold equal stale lists can choose the same ID… the two viewports share one shell". The head unions every client-side id source, and adds a UUID suffix only in some cases (`W/components/ThreadTerminalSurfaces.tsx:175-187`). The comment there admits "an id collision attaches two viewports to one PTY session".
  - **A terminal tab disappears before the PTY close succeeds** (CodeRabbit "heavy lift").
  - **Incognito browser URLs persisted to localStorage.**
  - **Image Read output no longer shown.** Regression of #30473, reported by daviesayo 2026-11-21.
  - **A swipe target disappearing mid-gesture.**
- **Human reports:**
  - Ctrl+Alt+wheel does not scroll the strip over an Electron `<webview>`, because guest events don't propagate (kvnloo, 2026-11-04).
  - Shrinking the viewport with the right pane focused shifts the strip by −160 px and clips the left pane under the sidebar. Filed as #49702 and closed because it isn't on main (willk30, 2026-12-06).
  - A user asks to keep the old flat, edge-to-edge layout and objects to "separate rounded panes… gutters… grid background" (pouyarezvani; discussion #32130).
- **Not verified, per the PR body:** "dragging a tab onto another pane (it did not move in the capture run)", desktop, mobile, Safari, real providers, touch and narrow widths, extra workspaces.

---------------------------------------------------------------------------------------------------
## 3. Overall UI architecture (main plus the stack; from a helper agent's code read, spot-checked)

### 3.1 Process split and transport
- **Who owns what** (`docs/internals/01_architecture.md:8-21`):
  - The server owns providers, PTYs, git, checkpoints, durable state and files.
  - `packages/client-runtime` owns connections and domain state, shared by web, desktop and mobile.
  - `packages/contracts` is the typed wire boundary between independently versioned clients and servers.
  - The desktop app bundles a server as a child process but goes through the same boundary.
- **RPC is Effect RPC over one WebSocket** (`GET /ws`) with JSON serialization (`S/ws.ts:4815-4817,4856`; `CR/rpc/session.ts:449,535`), plus `perMessageDeflate` (`S/server.ts:439`).
  - Methods are declared as `Rpc.make(tag,{payload,success,error,stream?})` in one `WsRpcGroup` (`C/rpc.ts:2475-2480,2712`). The orchestration tags are at `C/orchestrationV2.ts:4581-4605`.
- **Framing on top of that:**
  - Frames over 48 KiB are split into parts (`packages/shared/src/socketFrameParts.ts:19-66`).
  - Streams use per-chunk acks with count windows; terminal streams also use a 64 KiB byte window (`S/terminal/OutputProtocol.ts:17-31,75`).
  - The client drops the socket after 15 s with no frames (`CR/rpc/protocol.ts:11-13`); the server sends a heartbeat every 20 s.
- **HTTP alongside the socket** (`C/environmentHttp.ts:800-864`): the shell snapshot, a thread's full or bounded snapshot, history pages (`cursor`, `view=conversation|activity|work`, `detach`), the transcript, attachments and assets.

### 3.2 Read models (projections) and live updates
- **Shell stream** (the sidebar). It sends `snapshot`, `thread.updated` (the full row), `thread.patched` (a sparse patch), `thread.removed` and `cursor{sequence}` (`C/orchestrationV2.ts:2934-2988`).
  - The shell is intentionally partial: idle subagent children and older settled threads load on demand, so "a missing shell row therefore never proves a thread is deleted" (`docs/internals/09_connection-runtime.md:52-59`).
- **Thread stream.** It sends `snapshot{snapshotSequence, projection, historyCursor, hasMoreHistory}`, `event{sequence, DomainEvent}` and `text-delta` (`orchestrationV2.ts:5048-5070`).
  - The projection is normalized arrays (`thread`, runs, attempts, messages, turnItems, runtimeRequests, plans, checkpoints…) plus a precomputed `visibleTurnItems` (`:2575-2600`).
- **Two kinds of live delta:**
  - **Whole-entity upserts.** A per-subscriber coalescer merges updates within 50 ms, holding at most 512 pending, and survivors keep their original sequence (`S/orchestration-v2/ThreadLiveEventCoalescer.ts:18-19,50-51`).
  - **Append-only text deltas** `{target: message|turn-item|plan, id, offset, chunk, done?}` (`orchestrationV2.ts:5007-5045`). The client checks `offset == current length`. A mismatch forces a fresh snapshot, and after 2 resyncs the client falls back to full events (`CR/state/orchestrationV2Projection.ts:605-622`; `CR/state/threads.ts:84,810-845`).
- **Wire projection** (`packages/shared/src/wireProjection.ts:33-44`). It strips heavy payloads before sending: command output, full diffs, handoff history. Caps are 200 checkpoint files, 32 KiB detail strings and 256 KiB on-demand values.
  - Projected events are cached per stored event in a `WeakMap`, so all subscribers share one copy (`:859-877`).
  - `makeLiveBodyDeduper` blanks bodies the client already has; full bodies come via `getTurnItem` (`:896-958`).
- **Resume.** The server subscribes *before* reading persisted events, and the client de-duplicates by sequence (`S/ws.ts:1555`).
  - The server sends a snapshot instead of a replay when any of these hold: the cursor is ahead of the high-water mark, the cursor is older than the pruned window, or the replay would be over 128 events or 1 MiB (`ws.ts:1576-1645`; `S/orchestration-v2/ThreadStream.ts:31-33,120-137`).
  - The event log is only a bounded replay window (`01_architecture.md:45-47`).
- **Cold open is bounded.** The first page is 10 user turns, 75 items, 500 turn items and 1 MiB. Older pages are 40 turns, 150 items and 2 MiB (`S/orchestration-v2/threadHistoryPaging.ts:26-46`).
  - Completed work beyond 150 inline items is deferred behind fold anchors and fetched when the fold is expanded (`:34,670-700`).
  - The client prefetches 1.25–3 viewports ahead, at most 4 loads in a row (`CR/state/threadHistoryAutoLoad.ts:110-116`).
- **Wire budgets measured in CI** (bot comment on #28845):
  - Short turn resume: 10.4 KiB decoded.
  - Long running turn, cold open: 68.5 KiB over HTTP, 75 rows.
  - Shell snapshot: 8.8 KiB for 27 rows.
  - Idle thread resume: 65 B.
  - One live turn: 1 WebSocket message, 1.2 KiB on the wire, 21.9 KiB decoded.

### 3.3 Client state
- **Connections.** One `EnvironmentSupervisor` per environment is the only owner of retries (`CR/connection/supervisor.ts:337-353`). Durable subscriptions follow replacement sessions automatically (`CR/rpc/client.ts:440-576`).
- **State containers.** Effect `Atom` holds domain state; zustand holds roughly 51 local UI stores.
- **Subscription lifetime vs cache lifetime** (`CR/state/threads.ts:1723-1766`):
  - `family(key)` has `setIdleTTL(0)`: all mounted consumers of a thread share one stream, which stops when the last unmounts.
  - `resumeFamily` keeps `{snapshot, cursor}` for 5 min (`CR/state/threadRetention.ts:1`).
  - An IndexedDB cache seeds `afterSequence` (`W/connection/storage.ts:52-56`).
  - State and cursor are committed together under a lock, and an `owner` token stops an old scope from overwriting a newer one (`threads.ts:341-366`).
  - During catch-up, items are held until `synchronized`, so a replay renders once (`:902-950`).
- **What keeps streams alive:**
  - Hover prefetch: mount after 150 ms, release 1 s after the pointer leaves (`W/components/sidebar/useThreadIntentPrefetch.ts:7-9`).
  - Running threads, but only on local backends: "without burning wire bandwidth on remote, relay, or SSH-tunnel environments" (`W/state/threads.ts:96-110`).
  - The server buffers at most 1,000 items or 8 MiB per subscriber (`S/orchestration-v2/LiveStreamBudget.ts:18-19`).
- **Commands and optimism:**
  - Commands carry client UUIDs (`commandId`, `messageId`), and the server replays the stored receipt for a repeated id. Only message sends are automatically resent after a socket loss (at most 2, with a 60 s timeout; `CR/operations/commands.ts:335-433`).
  - "Reconnection never auto-replays mutations—retry and idempotency belong to each operation" (`09_connection-runtime.md:78-79`).
  - Optimistic user messages drop out when the echo with the same `messageId` arrives (`W/components/chat/optimisticUserMessages.ts:10-50`).
  - Optimistic shell commands (settle, pin…) form an overlay kept until `snapshotSequence >= ackSequence` (`CR/state/threadLifecycle.ts:25-130`).
  - Approvals are not optimistic; only a local "responding" flag is shown.
- **Drafts are client-only** (`localStorage` `t3code:composer-drafts:v1`, `W/composerDraftStore.ts:98-143`).

### 3.4 Transcript rendering
- **List.** Virtualized with `@legendapp/list` on both web and mobile. Layer 6 patches it for the scaled overview.
- **Row pipeline.** `visibleTurnItems` → incremental entries (`W/hooks/useIncrementalTimelineEntries.ts`) → `deriveMessagesTimelineRows` (`W/components/chat/MessagesTimeline.logic.ts:2695`), which produces about 25 row kinds.
  - A streaming fast path swaps only the streaming rows (`:4731,4911-4921`).
  - Row objects are reused by id so unchanged rows skip rendering (`:4924-4943`).
- **Folding.** A finished turn folds to one `TurnFold` row with `ending: worked|stopped|failed|limited` and a diff stat. Failed and limited folds start open (`:905-927,4702-4704`).
- **Tool calls** use `TimelineWorkEntryRow`, `V2ItemInspector` and `FetchedToolOutput`, which fetch full bodies on demand.
- **Live command output** bypasses the event log through `S/orchestration-v2/CommandOutputHub.ts`:
  - frames at most every 100 ms;
  - a subscriber 16 KiB behind gets the tail resent;
  - at most 64 live commands;
  - frames are `{replace|append, text, truncated, running}`.
- **Diffs** use `@pierre/diffs` in a worker pool and are fetched on demand (`getTurnDiff`).
- **Requests.** Approvals are inline on the tool row (`TimelinePendingApprovalRow`). Questions are composer cards (`ComposerPendingUserInputPanel` on `ComposerRequestCard`, portaled into the composer host, `ChatView.tsx:4572-4576`).
- **Perf guards.** `reactCompilerCoverage.test.ts` fails the build on any React Compiler bail-out. Client wire ceilings are in `CR/state/wireEfficiency.test.ts:92-100` (for example, at most 7 thread-visit dispatches per 60 s).

### 3.5 Provider instances settings
- **Schema.** `ProviderInstanceConfig = {driver, displayName?, accentColor?, environment?: [{name, value: string|SecretReference{provider,reference}, sensitive, valueRedacted?}], enabled?, usageAccess?, config?: Unknown}` (`C/providerInstance.ts:32-87`).
  - "Drivers decode their own config; unknown-driver envelopes round-trip verbatim" (`:78`).
  - The default instance id equals the driver kind.
- **Storage.** It lives in server settings with per-project overrides (`C/settings.ts:1427-1429,1801-1804`), and is mutated with `providerInstanceMutation: create|upsert|remove` (`C/rpc.ts:1162-1173`).
- **UI.** `W/components/settings/ProviderSettingsPanel`, `ProviderInstanceCard`, `AddProviderInstanceDialog` (a wizard), `ProviderAccentColorPicker`.

### 3.6 Mobile and pop-outs
- **Mobile** (Expo / React Native) uses the same client-runtime, contracts and shared packages, the same `/ws` plus HTTP, and the same thread atoms (`apps/mobile/src/state/threads.ts:44`).
  - Its own pieces: an `expo-sqlite` cache, AppState wake-ups, and its own thread feed UI (`apps/mobile/src/features/threads/`, 221 files).
  - It reuses the presentation helpers, not `MessagesTimeline.logic.ts`.
- **Desktop pop-outs** are `about:blank` windows that the main page draws into with `createPortal`. That means one React tree, one set of connections and drafts, and "nothing to keep in sync between windows" (`docs/internals/10_web-ui.md:99-159`; `W/threadPopoutStore.ts:279-283`).
  - The price is a long list of rules about multiple windows: owner-window listeners, per-window focus, portals, and Electron destroying a webview that moves.

---------------------------------------------------------------------------------------------------
## 4. Remote environments (helper agent's code read; I spot-checked `utils.ts`, `tunnel.ts`, `05_remote.md` and the grep for identity headers)

### 4.1 What runs where
- **One execution model.** "Direct access, Tailscale, SSH, and T3 Connect change how the client reaches the server; they do not introduce a different execution model" (`docs/internals/05_remote.md:3-5`).
  - The server on the remote machine owns projects, PTYs, git, provider CLIs and the user's provider logins. "A remote client must never substitute its own filesystem, provider credentials, or machine state" (`01_architecture.md:3-6`).
- **Desktop.** It bundles a local server as a child process and treats it as ready once `/.well-known/t3/environment` answers (`apps/desktop/src/backend/DesktopBackendManager.ts:59`). Closing the last window stops it. The local environment can be switched off, which leaves a remote-only client.
- **Headless host.** `t3 up` and `t3 service install` create a user service on systemd, launchd or Task Scheduler (`docs/user/background-service.md:9-43`).
  - **It binds to localhost by default.** `--lan` binds `0.0.0.0` with `privateNetworkOnly`, and the server closes non-private peers (`S/cli/config.ts:448-462`; `S/server.ts:426-428`).
  - A stable launcher owns the service and is "the only runtime writer of durable service state" (`docs/internals/07_server-updates.md:5-8`).
- **T3 Connect relay** (`infra/relay`, a Cloudflare Worker). It is only a control plane: account linking, environment listing, minting bootstrap credentials, managed-tunnel allocation and push. It is "intentionally not in the hot path" (`infra/relay/README.md:6-24`).
  - Data travels through a managed `cloudflared` tunnel. The host runs `cloudflared tunnel run` with `TUNNEL_TOKEN` (`S/cloud/ManagedEndpointRuntime.ts:951-973`), and the tunnel exposes only the loopback origin.
  - (inferred) Cloudflare terminates TLS, so it sees the plaintext HTTP.
  - The mobile "cloudflare_tunnel" provider kind is this managed tunnel (`C/relay.ts:170-174`; `apps/mobile/src/features/cloud/T3ConnectProfilePage.tsx:39-46`), not a tunnel the user runs.

### 4.2 Environments in one UI
- **Descriptor.** `ExecutionEnvironmentDescriptor` (`C/environment.ts:269-284`) has `environmentId`, `label`, `platform`, `serverVersion`, `orchestrationProtocolVersion`, `databaseMigration`, `alwaysOn?` and `capabilities`.
  - There are about 90 optional capability flags (`:94-266`), for example `connectionProbe`, `accessTokenRenewal`, `fileAttachments{maxUploadBytes}`, `serverSelfUpdate`, `wsAckWindow` and `commandOutputStreaming`.
  - `alwaysOn` is measured by the server: up 22 of 24 h on 2 of the last 3 days (`S/cloud/alwaysOn.ts:15-44`). Clients skip `alwaysOn:false` machines when reporting connection failures (`09_connection-runtime.md:61-70`).
- **Ids and refs.** The environment id is a UUIDv4 persisted on the server (`S/environment/ServerEnvironment.ts:163-181`), stable across restarts and endpoint changes. Every reference is scoped: `ScopedThreadRef{environmentId, threadId}` (`C/environment.ts:325-335`).
- **Registry.** `EnvironmentRegistry` keeps one entry, supervisor and `Scope` per environment (`CR/connection/registry.ts:107-238`).
  - An involuntary disconnect keeps the registration, caches and drafts. Explicit removal clears credentials, caches and drafts.
- **Routes.** A catalog entry is `target + profile + alternateRoutes[]` (`CR/connection/catalog.ts:56-64`).
  - Route kinds are ranked loopback < lan < tailnet/vpn < public < ssh < relay (`CR/connection/routes.ts:26-33,191-199`).
  - Servers advertise `directEndpoints` as "Hints only; verify each address answers as this environment" (`C/server.ts:1101-1102`). Clients switch back to a better route when one becomes available (rechecked every 60 s).
- **Settings ownership.** Client preferences belong to the device. Environment defaults and project overrides belong to their server: "An unavailable settings target must never fall back to another environment" (`01_architecture.md:23-28`).

### 4.3 Discovery, pairing and authentication
- **Unauthenticated descriptor.** `GET /.well-known/t3/environment` is open (`C/environmentHttp.ts:621-625`). Anyone who reaches the port can only "Read the environment descriptor, pair with a valid one-time credential, run OAuth flows. Nothing else." (`SECURITY.md:28`).
  - Clients refuse to send credentials if the descriptor's `environmentId` differs from the expected one (`CR/authorization/service.ts:249-254`).
- **Pairing.** A 12-character one-time code with a 5-minute TTL (`C/auth.ts:292-294`; `S/auth/PairingGrantStore.ts:326`).
  - It is delivered as a URL `/pair#token=…` (the secret sits in the fragment) or as a QR code in the terminal.
  - The code can narrow scopes, and can be bound to the requesting session's DPoP key (`C/auth.ts:514-534`).
- **Tokens.** An RFC 8693-style exchange at `POST /oauth/token` returns a Bearer or DPoP access token.
  - Tokens are HMAC-signed claims backed by DB session rows, so they can be revoked. Sessions default to 30 days; DPoP tokens last 1 h and renew within a 30-day window (`S/auth/SessionStore.ts:492-493`; `S/auth/EnvironmentAuth.ts:96-98`).
- **WebSocket auth.** Clients mint a short-lived `wsTicket` (5 min) at `POST /api/auth/websocket-ticket/:use` and pass it in the query: "WebSocket clients cannot set headers, so the proof travels in the query" (`EnvironmentAuth.ts:1626-1676`).
  - The handshake grants nothing more. *Every* RPC has a required scope, enforced in the types (`S/auth/RpcAuthorization.ts:45,235-239,269`), for example `terminal:operate` vs `terminal:read`.
  - There are 18 scopes in total. Revoking a session kills its live socket (`S/ws.ts:4920-4934`).
- **Device management.** Clients can be listed and revoked, as can "all others" and pairing links (`environmentHttp.ts:673-711`).
- **Tailscale.**
  - No peer discovery and **no identity headers**: `Tailscale-User-Login` and `whois` appear nowhere.
  - The host reads its own MagicDNS name and IPs (`packages/tailscale/src/tailscale.ts:159-173`) and can run `tailscale serve --bg --https=<port> http://127.0.0.1:<port>` (`:485`). It then probes that the Serve URL returns *its own* environment id (`:904-923`).
  - The desktop advertises the `100.x` address and the Tailscale HTTPS name (`apps/desktop/src/backend/tailscaleEndpointProvider.ts:55-159`).
  - `X-Forwarded-For` is trusted only from a loopback peer, meaning Serve: "trust only the entry it appended" (`S/auth/utils.ts:179-187`).
  - "Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility" (`05_remote.md:73`).
- **Cloudflare.** Cloudflare Access JWTs and service tokens are not used. The only header read is `cf-ray`, as a signal that a tunnel is in between (`utils.ts:189-200`).
- **Plain HTTP.** Plain HTTP on a LAN or tailnet is the user's choice (`SECURITY.md:89-91`). A token paired over HTTPS is never sent over HTTP (`routes.ts:428-450`).
- **SSH** (desktop-managed, `packages/ssh`):
  - It runs the system `ssh` with `RemoteCommand=none`, `RequestTTY=no` and `ConnectTimeout=10` (`command.ts:112-128`).
  - Hosts come from `~/.ssh/config` and `known_hosts` (`config.ts:363-400`). Passwords and 2FA go through `SSH_ASKPASS` or an existing ControlMaster (`auth.ts:215-250`; `tunnel.ts:1701-1719`).
  - A posix-sh runner uses `t3` on PATH only if its **version matches exactly**. Otherwise it downloads `t3-<ver>-<platform>.tar.gz` plus `SHA256SUMS`, verifies the checksum and unpacks to `~/.t3/runtime/versions/<ver>` (`tunnel.ts:481-605`). Only darwin-arm64, linux-arm64 and linux-x64 are supported.
  - It starts `nohup … serve --host 127.0.0.1 --port $REMOTE_PORT` (default 3773, scanning 200 ports) and forwards with `ssh -N -L local:127.0.0.1:remote` (`ExitOnForwardFailure`, `ServerAliveInterval=15`; `tunnel.ts:59-60,1125,1674-1696`).
  - It pairs by running `t3 auth pairing create --json` over SSH (`:1178-1190`).
  - Cleanup stops the remote server only if this launcher started it. It never replaces a same-or-newer server: "An older client replacing a same-or-newer server would run below the database's migrations" (`tunnel.ts:813-816`).
- **Guest links.** HMAC share tokens, never sessions, served only on the T3 Connect hostname (`04_environment-auth.md:48-52`).

### 4.4 Transport over slow links
- **TLS.** The server speaks plain `node:http` only. TLS comes from Tailscale Serve, cloudflared or the user's own proxy (inferred).
- **WebSocket tuning:**
  - `perMessageDeflate` is on, except for desktop-bootstrap local sessions.
  - The server heartbeats every 20 s because "Reverse proxies close a socket after 60 seconds" (`S/socketHeartbeat.ts:6-11`).
  - 48 KiB frame parts are sized so a slow link stays within the client's 15 s liveness timeout.
  - The ack window goes up to 4, because "One ACK round trip per chunk stalls sync on high-latency links" (`S/terminal/OutputProtocol.ts:17-31`).
- **HTTP.** zstd, brotli or gzip above 512 B, and ETag/304 on snapshot and history routes (`S/http.ts:459-472`).
  - Over the relay, the client fetches the shell snapshot by HTTP while the socket opens.
- **Reconnects.** The supervisor probes the existing session instead of reconnecting (15 s probe, 3 s quick probe). Backoff runs from 1 s to 5 min and resets after 30 s of uptime (`CR/connection/supervisor.ts:53-107`).
- **Mobile resume.** The app races a replacement socket against a slow probe, because a socket that died while suspended gives no close event. Anything that must reach the host as the app backgrounds is sent from the AppState event, not from a timer (`09_connection-runtime.md:9-23`).
- **Replay.** Clients resume with `afterSequence`. A gap gets `snapshot-required`, and the client re-downloads over compressed HTTP.
  - Cached shell rows are reused only if `serverVersion` and `databaseMigration` match and the rows are under 12 h old (`CR/state/shell.ts:142,181-215`).
  - Cached projections "must never imply a live connection or overwrite newer live data". Mutations are never replayed automatically; `commandId` receipts make retries idempotent (`S/orchestration-v2/Orchestrator.ts:18442-18487`).

### 4.5 Files, terminals, images and editors when the server is remote
- **Paths.** All paths are server paths (`C/filesystem.ts:30-46`).
  - A dropped local folder becomes a path only for the local environment. "a saved loopback address can be a forward to another machine", so SSH forwards upload the content instead (`W/components/chat/folderDrop.ts:14-88`).
- **Uploads.** Image paste and attachments use a signed one-shot `/api/attachments/upload/<token>` (`S/assets/AttachmentUpload.ts:37,68`).
  - The limit is 50 MB, or up to 2 GiB on direct routes (loopback or tailnet, with no `cf-ray`; `S/http.ts:814-820`; `CR/connection/routes.ts:160-179`).
  - Signed asset URLs are bearer credentials for one file until they expire (`04_environment-auth.md:160-166`).
- **Terminals.** The PTY runs on the server.
  - Attach carries `afterSequence`, `sessionGeneration`, `maxHistoryBytes`, `cols` and `rows`.
  - `terminal.write` is capped at 65,536 code units. Output uses a 64 KiB byte window (`C/terminal.ts:241-336`).
  - Terminal ids are chosen by the client (see the collision bug in 2.8).
- **Opening a local editor.**
  - Over an SSH route, the client builds `vscode://vscode-remote/ssh-remote+…`, Zed `ssh://` or JetBrains Gateway links (`W/remoteOpen.ts:66-111`).
  - Otherwise it uses server-advertised targets: Tailscale MagicDNS or mDNS `.local` hosts, after the server probes for sshd (`S/environment/RemoteOpenTargets.ts:40-88`).
- **Previews.** The desktop renders a remote `localhost` page through a local SOCKS5 proxy; each TCP connection rides a WebSocket to `/api/preview/tunnel` (`apps/desktop/src/preview/LoopbackTunnel.ts`; `S/preview/PreviewTunnel.ts`). Web and mobile stream a headless Chromium running on the server instead.
- **Git** runs on the server, with the host's own credential helpers.

### 4.6 Version skew and upgrades
- **Hard gate.** `ORCHESTRATION_PROTOCOL_VERSION = 2`. A mismatch gets HTTP 426, and the client shows either "This client is not supported by this server. Update your app" or "This client requires a newer server" (`C/environment.ts:15-18`; `S/ws.ts:4773-4785`; `CR/connection/compatibility.ts:14-36`).
- **Soft negotiation inside a version.** "Remote servers outlive client releases. Clients negotiate features via advertised capabilities rather than assuming version parity" (`05_remote.md:76-78`).
  - Clients also declare their own capabilities, and the schemas use `ForwardCompatibleOptional` and `ForwardCompatibleArray`, which drop values they can't read (`C/baseSchemas.ts:107-199`).
- **Remote upgrade.** `updateOutdatedHost` opens a bare socket and calls only the self-update RPCs, "whose wire shape has not changed across protocol versions" (`CR/connection/outdatedHostUpdate.ts:43-119`).
  - The launcher stages the new version, snapshots SQLite, runs a trial, then commits or rolls back. Clients match an update id to tell commit from rollback (`07_server-updates.md:17-35`).
- **Known limits:**
  - SSH needs Linux or Apple-silicon macOS, provider CLIs on the PATH of a non-interactive login shell, and ControlMaster for 2FA hosts.
  - T3 Connect needs outbound port 7844.
  - The relay may accept a revoked host credential for up to 30 s (`SECURITY.md:56-58`).
  - `localServerStop` is unsupported on Windows hosts.
  - Recent fixes show what breaks in practice: a tunnel that died in sleep (`2f615f0231`), the tunnel port preserved on reconnect (`26ee73bd3d`), an abandoned SSH recovery lock (`1fea9872e1`), leaving QUIC after three outages (`2de4d34308`).

---------------------------------------------------------------------------------------------------
## 5. Reuse for Lumi: Electron + React renderer, Go daemon `lumid` [judgment unless marked]

Context: Lumi (formerly Mimimo) keeps a separate Go daemon, `lumid`, that holds all state. The UI is an Electron app with a React + TypeScript renderer, and `lumid` also serves the same renderer as a web app for remote or phone use. That makes T3's web UI much more directly reusable than it was for MyGo. The catch is that T3's TypeScript client is built for a TypeScript server that uses Effect.

### 5.1 License and branding [code]
- **License.** The whole repository is **MIT**, "Copyright (c) 2026 T3 Tools Inc." (`LICENSE`). Copying, modifying and redistributing the code is allowed if the copyright and permission notice are kept with the copied parts.
- **Branding.** `TRADEMARK.md` says the MIT license "applies **only to the source code**". It reserves:
  - the names T3 Code, T3 Connect and T3 Tools;
  - the wordmark, logos and app icons (`assets/`, `T3Wordmark`);
  - "visual trade dress".
  - A derived project must "Use your own branding" and may state factually that it is derived. So copy code, but not the look: theme tokens, brand art, `art-nightly-*` assets.
- **Packages are not published.** All workspace packages are `"private": true` (`apps/web`, `packages/client-runtime`, `contracts`, `shared`). Reuse means vendoring files with the MIT header, not `npm install`.
- **Vendored code inside the repo has its own MIT notices:**
  - the opencode Office viewers (`apps/web/src/components/files/office/LICENSE.opencode`);
  - libghostty-vt, "Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors" (`native/libghostty-vt/LICENSE`);
  - the Nerd Font symbols (`apps/web/src/terminal/ghostty/fonts/LICENSE`).
  - The third-party inventory only contains permissive licenses: MIT, ISC, BSD-2/3, Apache-2.0, CC0, OFL-1.1, Unlicense (`third-party-licenses/spdx/v3.28.0/`, `third-party-licenses.config.json`).
- **T3 patches several dependencies** (`pnpm-workspace.yaml` patchedDependencies, `patches/`):
  - `@legendapp/list@3.9.0` (480 lines);
  - `@pierre/diffs@1.7.0-beta.4` (472);
  - `@pierre/trees`;
  - `micromark@4.0.2` (87);
  - `micromark-extension-gfm-table` (146);
  - `mdast-util-to-hast` (44);
  - `mdast-util-math`.
  - Copied T3 code may rely on these patches. Check each one before vendoring the markdown or diff code.

### 5.2 Third-party libraries worth using directly (licenses from the npm registry, 2026-12-29)
| Need | What T3 uses | License | Note for Lumi |
|---|---|---|---|
| Long chat list | `@legendapp/list` 3.9 (web and mobile) | MIT | Adopt; no T3 patch needed without the scaled overview. Alternatives: `virtua` (MIT), `@tanstack/react-virtual` (MIT). |
| Diffs | `@pierre/diffs` (React bindings, worker pool, `parsePatchFiles`) | **Apache-2.0** | Adopt; keep its NOTICE. T3 pins a beta and patches it. |
| File tree | `@pierre/trees` | Apache-2.0 | Optional. |
| Markdown | `unified` + `remark-parse` + `remark-gfm` + `remark-math` → `mdast-util-to-hast` → `hast-util-sanitize` → `hast-util-to-jsx-runtime` (all MIT), plus T3's own chunker (see 5.3) | MIT | Adopt the pipeline. `streamdown` (Apache-2.0) is a ready-made streaming renderer I did not study. |
| Diagrams, math | `pele` (obsidianmd, lazy Mermaid-style diagrams), `katex` | MIT | Optional. |
| Terminal | libghostty-vt compiled to **WASM** plus T3's own Canvas 2D renderer (`apps/web/src/terminal/ghostty/`, 5,062 non-test lines; README: "intentionally not an xterm compatibility layer"). No xterm.js in `apps/web/package.json`. | MIT | T3 *replaced* xterm.js with this in PR #4860 (merged 2026-07-31). Its stated reasons: one Ghostty model shared with Android, "stronger grapheme, Unicode, VT, mouse, selection, hyperlink, and modern keyboard-protocol behavior", and a 631 KB / 188 KB gzip WASM. It rejected `ghostty-web` (coder, MIT, 0.4) for "lifecycle and input limitations" and "single-maintainer" risk. For Lumi: start with `@xterm/xterm` 6 + `addon-webgl` + `addon-fit` (MIT, VS Code's terminal) and test the Claude Code TUI in it. If fidelity falls short, lift T3's adapter (MIT) together with its WASM build script and ABI pin. |
| Composer | Tiptap 3 (`@tiptap/react` and extensions) | MIT | Adopt if you want mentions, chips and paste handling. |
| Primitives, styling | `@base-ui/react`, Tailwind 4, `class-variance-authority`, `lucide-react` | MIT, MIT, Apache-2.0, ISC | Fine. Don't copy T3's tokens and trade dress. |
| Sortable lists | `@dnd-kit/*` (sidebar, queue, settings lists) | MIT | Pane drag is T3's own pointer code (`L/layoutDrag.ts`), not dnd-kit. |
| Local state | `zustand` 5 (about 51 stores) | MIT | Adopt for UI-only state. |
| Domain state, RPC | `effect` 4.2 (`Atom`, `@effect/atom-react`, Effect RPC, Schema) | MIT | See 5.3: only worth it if the whole wire layer is Effect. |
| Routing | `@tanstack/react-router` | MIT | Useful for the web/phone build (deep links). In Electron a memory or hash router is enough. |
| Panes | none; T3's own `L/` | — | Port `layoutModel.ts` (5.3), or use `dockview` / `react-resizable-panels` / `allotment` (all MIT) if you accept their model and serialization. |

### 5.3 What T3 code can be lifted nearly as-is
- **`L/layoutModel.ts`** (2,487 lines) plus `layoutModel.test.ts` (1,017).
  - It only depends on `scopedThreadKey`, `ScopedThreadRef`, two helpers in `lib/tabSelection`, the `ThreadRouteTarget` type and two string unions (`layoutModel.ts:3-8`).
  - Swap in Lumi's `(environmentId, threadId)` ref and it is a self-contained pure reducer library.
  - Drop the workspace stack, `cameraWidth` and scroll logic if v1 has no scrolling strips.
- **`resolveLayoutDropTarget`** (`L/layoutDrag.ts:193-230`, pure) and the drag-outside-React pattern (`:1-4,117-124`).
- **`L/chatRenderGate.ts`** (115 lines): the render queue that does one chat per frame, focused first, with the "waiting chat" input gate.
  - Also lift the keep/unmount policy constants and logic from `SurfaceHost.tsx:116-157,905-930,2144-2171`, not the 2,663-line host itself.
- **Markdown:** `packages/shared/src/markdownChunks.ts` (2,054 lines; imports only unified/remark plus its siblings `markdownFrontmatter`, `markdownLinks`, `markdownMath`) and `markdownHast.ts` (sanitize schema).
  - The chunker "Cuts Markdown into pieces of roughly `targetChars`, only at column-0 headings or paragraphs that start a new top-level block". Link and footnote definitions are shared across pieces (`:1002-1006`).
  - It notes "parsing costs up to ~40 ms per KB with tables and math" (`:10`), (inferred) which is why streamed messages re-parse only the last piece.
  - `W/components/ChatMarkdown.tsx` (2,429 lines) is too tied to T3's stores to copy; use it only as a reference.
- **Client-side delta application:** `CR/state/orchestrationV2Projection.ts:605-622` (offset-checked text deltas) and `W/components/chat/optimisticUserMessages.ts` (an optimistic row dropped on echo, keyed by `messageId`).
  - Both are small patterns. Re-type them for Lumi's events.
- **`packages/shared/src/socketFrameParts.ts`:** 48 KiB frame parts for slow links.

### 5.4 What not to take as-is
- **`packages/client-runtime`** (98,995 non-test lines; 168 of 324 files import Effect). It is the supervisor, registry, relay, DPoP auth, shell and thread atoms, about 90 capability flags and the orchestration-v2 domain.
- **`packages/contracts`** (37,177 lines of Effect Schema; `orchestrationV2.ts` and `rpc.ts` are T3's domain).
- **Why both stay out:** with a Go daemon you would have to re-implement Effect RPC's JSON message protocol (requests, chunks, acks, exits) and every Schema encoding in Go, exactly. Take the *shape* instead:
  - snapshot-then-delta subscriptions with sequence cursors;
  - a bounded first page plus history paging;
  - `text-delta{id, offset, chunk}`;
  - command output as its own stream;
  - per-RPC scopes.
  - Generate TypeScript types from Go structs (for example with `tygo`) or from one shared schema (JSON Schema, TypeSpec). Validate at the boundary with a light schema library.
- **`ChatView.tsx`, `ChatComposer.tsx`, `MessagesTimeline*`.** These are thousands of lines each, bound to T3's stores and roughly 25 row kinds. Read them for behaviour: the streaming fast path at `MessagesTimeline.logic.ts:4731`, row reuse at `:4924-4943`, turn folds at `:905-927`.
- **`surfaceSync.ts`** (two-way sync with older stores), URL ↔ layout sync, workspace stack, overview and thumbnails, tour and hints.

### 5.5 Web lessons that now apply to Lumi directly (they were web-only when the target was MyGo)
- **React and V8 memory.** Under the React Compiler, memoized handlers keep old render scopes alive in long-lived components (`docs/internals/10_web-ui.md:83-97`). T3 forbids manual `useMemo`/`useCallback` and fails CI on any compiler bail-out (`:161-180`).
- **CSS restyle scope.** A `:has()` rule outside its subject restyled about 320 elements per streamed chunk (`6f72d4b778`).
- **Hiding instead of unmounting.** Off-screen panes use `content-visibility:hidden` so scroll position and terminal size survive (`SurfaceHost.tsx:2043-2048`). Resize drags re-render only via a memoized boundary (`:2076-2079`).
- **Fine-grained subscriptions.** A streaming chat must not re-render the others. T3 uses "quiet" atoms that drop streaming fields (`W/state/entities.ts:196-242`), and command output subscribes only while a row is expanded (`CommandOutputPanel.tsx:15-37`).
- **Electron specifics** from `apps/desktop`:
  - The renderer is served from a privileged custom scheme (`t3code://`) with a CSP (`apps/desktop/src/electron/ElectronProtocol.ts:19-20,114-130`).
  - The bundled backend counts as ready once `/.well-known/t3/environment` answers (`apps/desktop/src/backend/DesktopBackendManager.ts:59`).
  - A desktop-bootstrap credential is exchanged at `/oauth/token` (`DesktopLocalEnvironmentAuth.ts:20`), and the renderer then talks to the backend directly over HTTP and WebSocket.
  - Pop-outs are `about:blank` windows the main page draws into with React portals, which needs background throttling turned off (`10_web-ui.md:99-159`). Electron destroys a `<webview>` that moves.
  - **Difference that matters for Lumi:** T3's desktop *stops* its bundled local server when the last window closes (`docs/user/remote-access.md:9`); only `t3 service` keeps one running. Lumi's daemon must outlive the UI (harness-design §3).

---------------------------------------------------------------------------------------------------
## 6. Implications for Lumi (Electron + React renderer, Go `lumid`) [judgment unless marked]

**Process and transport**
1. **`lumid` serves both renderers.** It keeps running on its own, owns the ledger, harnesses and PTYs, and serves the same renderer bundle over HTTP for browser and phone use, as T3's server does.
   - Electron's main process only starts or attaches to `lumid`, serves the renderer from a custom scheme with a CSP, and mints a bootstrap credential over the local socket. The renderer never touches Node.
2. **One message protocol, several byte transports.**
   - Use JSON frames with a request id, a stream id, chunks, acks and end. These carry T3's shapes: subscribe with a cursor, snapshot or replay, `synchronized`, then live.
   - Carry them over three transports:
     - **(a)** a loopback WebSocket from the renderer, which is what T3 does and what browsers and phones need anyway;
     - **(b)** the local socket or named pipe, for the CLI and Electron main;
     - **(c)** `ssh host lumid stdio` for remote hosts. T3 instead uses `ssh -L` port forwarding (`packages/ssh/src/tunnel.ts:1674-1696`). Stdio avoids picking a remote port but needs Electron main to bridge it to the renderer over a `MessagePort`.
   - Recommendation: do (a) from day one, and add (c) as a main-process bridge so the renderer code stays transport-agnostic.
3. **Thin renderer client, not T3's `client-runtime`.**
   - One connection supervisor per environment that owns retries; probe before reconnecting.
   - One reference-counted stream per thread, with an idle TTL for the cache.
   - State and cursor committed together; hold replays until `synchronized`; no automatic replay of mutations; `commandId` receipts for idempotency.
   - Use zustand or `useSyncExternalStore` stores keyed per thread, with selectors, so only the text widget re-renders while text streams.
   - Generate TypeScript types from the Go definitions.
4. **Wire budgets from the start.** Bounded cold open (about 75 items), history pages, tool output and diffs fetched on demand, 50 ms coalescing in `lumid`, text deltas with an offset check, a 20 s heartbeat and 15 s liveness timeout, windowed acks (byte window for PTY output), and compression.
   - Track it in CI like T3's thread-transfer report.

**Panes**
5. **Vendor `layoutModel.ts` and its tests with the MIT notice.** Trim it to columns → panes → tabs for v1. Keep "one content key → one tab" (a thread has at most one chat tab), preview (ghost) tabs, and terminal or diff tabs tied to a thread that survive closing the chat.
   - Write a small host that renders every tab in one flat keyed layer positioned by slot rectangles, so moving a tab never remounts it.
   - Apply T3's render budget: visible, focused, related or live-work views plus about 8 recent ones; unmount the rest about 1.5 s after they leave.
   - Use `dockview` only if you would rather accept its model than own about 3k lines.
6. **`lumid` stores layout, drafts, scroll anchors and terminal sizes** per client device, debounced. T3 keeps layout and drafts in localStorage, which breaks Lumi's "UI holds no state" rule. It would also lose drafts when the same UI is opened from a phone.
   - Decode stored layouts all-or-nothing with a default fallback (`layoutModel.ts:2435-2487`).
7. **Keys and focus.** Run layout shortcuts in the capture phase so they work inside xterm and Tiptap (`layoutCommands.ts:2-4,287,498`). Keep exactly one focused pane. Use real on-screen visibility for notifications and "seen" marks.
8. **`lumid` allocates every live-resource id** (PTY sessions, threads). Close a terminal tab only after `lumid` confirms the PTY closed. Both are open bugs in T3 (2.8).
9. **Approvals** appear inline on the tool row *and* in the pinned "needs you" list. T3 moved them into the composer and then back to the timeline (`5c5553c403`).

**Rendering libraries** (5.2)
10. Use `@legendapp/list` for transcripts; the unified/remark pipeline plus a vendored `markdownChunks.ts` (check the micromark patches first); `@pierre/diffs` (Apache-2.0, keep its NOTICE); xterm.js with WebGL for terminals. Test Claude Code's TUI in it early; T3's move to libghostty-vt (#4860) suggests xterm.js may fall short on fidelity; Tiptap for the composer; `@base-ui/react` and Tailwind for primitives, with Lumi's own visual design (T3 trade dress is excluded).

**Remote (from section 4; all still hold)**
11. **Same execution model.** `lumid` runs on the machine that owns the repositories and the user's Claude and Codex logins. Every UI reference is `(environmentId, threadId)`, and the id is a persisted UUID that the client checks against the descriptor before sending credentials.
    - The renderer keeps a registry of environments with ranked routes (loopback < LAN < tailnet < public < SSH). Tabs from several daemons can share one layout.
    - Recommendation: the local `lumid` is "home" for layout and preferences.
12. **Auth is always `lumid`'s own.** An unauthenticated `/.well-known/lumi/environment` descriptor; a one-time pairing code or QR code (secret in the URL fragment) exchanged for a scoped, revocable token; short-lived WebSocket tickets, because browsers can't set headers on a WebSocket; authorization on every RPC; revocation kills live sockets.
    - Never trust Tailscale or Cloudflare identity headers, and trust `X-Forwarded-For` only from a loopback peer.
    - TLS comes from Tailscale Serve, cloudflared or a reverse proxy. Bind to loopback by default; LAN access is opt-in and private-network only.
13. **SSH bootstrap.** Use the system `ssh` (ControlMaster or askpass) and check the remote `lumid --version`.
    - If it differs, install the release for that OS and architecture after verifying its checksum. A static Go binary is simpler than T3's tarball runtime.
    - Start it on 127.0.0.1, or use stdio as in item 2, and pair by running `lumid pair` over SSH.
    - Never replace a same-or-newer remote daemon (ledger migrations), and stop only the daemon this UI started.
14. **Version skew.** One protocol version as a hard gate, capability flags in the descriptor, decoding that ignores unknown fields, and a self-update RPC whose wire shape never changes, with a ledger snapshot before upgrading.
15. **Remote files and terminals.** Paths are always `lumid`'s own. Image paste uses a signed one-shot upload URL with a size cap per route. Terminals attach from a sequence with bounded history, and the renderer's xterm.js is fed from the `lumid` PTY stream. "Open in editor" over SSH means `vscode-remote` or Zed `ssh://` links.
    - Skip preview port tunnelling and a hosted relay (T3 Connect) for v1.

## 7. Not verified
- Nothing was run, so the UI claims and every timing above are T3's own text or code comments.
- The exact CI byte ceilings in `transferBudgetV2` were not read; the numbers I quote come from the bot comment.
- Whether the open CodeRabbit findings, apart from the three checked above, are fixed at head.
- Mobile pane behaviour (`docs/internals/11_mobile-layout.md`) and `apps/mobile-nitro` were not read.
- Remote, not read in full: `DesktopSshEnvironment.ts`, `CloudLink.ts`, the relay's `EnvironmentConnector.ts`, self-update internals.
- Library licenses come from npm registry metadata (latest versions), not from each package's LICENSE file. `streamdown`, `ghostty-web`, `dockview` and `virtua` were not evaluated beyond their license.
- Not checked: which behaviour depends on T3's micromark, mdast, `@pierre/diffs` and Legend List patches; how T3's Electron renderer reaches the local backend in detail (same-origin cookie vs bearer token; `CR/connection/catalog.ts:128-138` suggests the former).
