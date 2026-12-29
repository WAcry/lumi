# Notes: Alma's UI, MyGo 1.0, and a UI design for Lumi

Read 2026-12-29. Static reading only: nothing built or run (Go is not installed here). Items marked
(inference) are my reading, not stated by the source; (judgment) marks design choices that can be overturned.
Orchestration-side Alma findings are in [notes-alma-herdr.md](notes-alma-herdr.md) and are not repeated.

**Versions and path prefixes**

| Prefix | Path | Version |
|---|---|---|
| `A/` | `C:\git\agent\alma` | 8e607a56 (one squashed commit) |
| `DN/` | `A/desktop-native` | MyGo **v0.7.4** replaced by `DN/third_party/mygo` (`DN/go.mod:11,46-47`) |
| `APP/` | `DN/internal/app` | 2,838 files |
| `AMG/` | `DN/third_party/mygo` | patched v0.7.4 |
| `SG/` | `A/server-go/internal` | |
| `M/` | `C:\git\agent\mygo-b18` | **v1.0.0-beta.18**, 3770faaa0, 2026-12-29 (detached worktree of `C:\git\agent\mygo`; I fetched tags there, main untouched) |
| pm N | `A/postmortem/N-*.md` | 634 and 650 each have two files (`634-two`, `650-every`) |

I pinned beta.18 rather than beta.17 because it was the latest tag at reading time (140 commits after beta.17).

---------------------------------------------------------------------------------------------------
## 0. The fact that changes how to read Alma

- **Alma's MyGo is a different engine from MyGo 1.0.** v0.7.4 (2026-11-01) was immediate mode: "`ui` builds every window's whole tree again whenever anything changes, the way Dear ImGui does" (`M/docs/rfc/retained-ui.md:6-9`). 1.0 (beta.1 2026-12-07) is "a retained, fine-grained reactive toolkit: the view function runs **once** per window… updates run only the signal bindings, layout passes, and paint subtrees affected" (`M/docs/architecture.md:3679-3682`; migration table `M/docs/ui/migration.md:1-30`).
- So Alma's worst UI pain (whole-window rebuild per update, culling hacks, 5–9 s first frame) belongs to the old engine, and its 50k-line patch is against an API that no longer exists. Its lessons about **protocol, state ownership and data volume** still apply; its lessons about **frame cost** mostly do not.
- MyGo moves very fast: 4,512 commits since 2026-09-26, 18 betas in 3 weeks, 140 commits between beta.17 (12-27) and beta.18 (12-29). Requires Go 1.27.3 (`M/go.mod:3`). MIT licence (`M/LICENSE`). Pin a tag and upgrade deliberately; a fork is cheap legally but expensive to keep current (judgment).

---------------------------------------------------------------------------------------------------
## 1. Alma's UI architecture

### 1.1 Process split as seen from the UI
- The MyGo app is a thin client of the same HTTP/WS API the Electron renderer and iOS use, on `127.0.0.1:<port>` with no auth (`DN/internal/sidecar/sidecar.go:1-8`, `DN/internal/api/client.go:19-20`). But it still carries a lot of client logic: a thread-state ledger (`DN/internal/ledger/ledger.go:1-10`), a seq-aware delta accumulator (`api/delta.go:107-121`), its own pure-Go VT emulator (`APP/artifacts_term_vt.go:1-4`), the herdr client, local UI-pref stores (`APP/local_store.go:6-12`).
- `sidecar.StartWith` (`sidecar.go:103-153`): reap orphan → claim (attach or not) → skip a port held by a silent process → spawn → wait healthy → version check → supervise. Restart backoff 1/2/5/10/30 s, reset after 5 min up (`fa6_supervise.go:116-150`).
- `internal/daemon` installs a launchd/systemd-user service on 23001; unsupported on Windows (`DN/internal/daemon/daemon.go:1-7,24-37`). `asdaemon` is just an NDJSON client for a macOS helper (`asdaemon.go:1-9`).
- Window is created before the backend is ready; 30 s deadline then "server not answering" with Retry (`DN/main.go:119-139`, `APP/bk_wait.go:13-27`).
- Handshake: `GET /api/health` (800 ms) → `{status, uid, daemon, version, goVersion, versionMismatch, dataDir, execPath}`; another uid → own server on another port; leftover server identified by pidfile + command line (`fa6_claim.go:18-58,116-163`). Before this, anything answering 200 was adopted (pm 353:18-34).

### 1.2 UI↔backend protocol
- REST JSON, 60 s timeout (`api/client.go:21-47`); thread list `/api/threads?fields=list`; thread windows `?tail=N` / `?before=id&limit=N`, 409 `window_anchor_gone` (`:179-218`).
- Many WebSockets: `/ws/threads`, `/ws/settings`, `/ws/providers`, `/ws/team`, `/ws/memory`, `/ws/skills`, `/ws/plugins`, `/ws/herdr?delta=1`, `/ws/herdr/chat`, `/ws/herdr/screen?patch=1`, `/ws/terminal/:id` (`APP/app.go:451`, `APP/sync_ws.go:23-37`, `DN/internal/herdr/store.go:559`).
- `/ws/threads` frames `{type,data,timestamp}` with **no envelope seq** (`api/socket.go:12-21`). Seq exists only per streaming message: `(streamEpoch, seq)` on deltas, a watermark on snapshots; the accumulator drops old seqs, buffers gaps up to 512, rebases onto snapshots (`api/delta.go:11-36,62,68-90,168,225-310`). Tool stdout deltas are outside the seq space (`:94-97`). Gap → resync fetch debounced 300 ms, backoff 3→60 s (`APP/gap_resync.go:9-13`).
- On every reconnect: refetch list, refetch open thread, mark other live threads stale (`APP/app.go:452-532`), because "the server may drop streaming frames under backpressure" (`api/socket.go:43-45`). Stale HTTP replies dropped by an atomic fetch-seq (`app.go:534-548`).
- **Cleanest pattern is herdr's**: full `snapshot`, then `snapshot_delta` with `seq`; anything but last+1 or a failed apply → redial for a full snapshot (`herdr/store.go:557-604`, pm 348). Chat resumes by offset (`from=end`, `tick` frames carry `end`) (`herdr/chat.go:640-700`).
- Reconnect backoff 1→8 s, `Kick()` closes a wedged socket (`api/socket.go:75-137`); "Reconnecting…" pill after 1.5 s grace, Retry after 10 s (`APP/ux4_conn.go:12-20,80`).
- Idempotency: client mints `optimistic-<ms>`, server stores and dedupes it (`ledger.go:25,52`; `APP/events.go:787-800`). `SendWait` queues the user's messages in order for 30 s while down and resends once (`api/socket.go:211-268`). A connection-session counter decides resends (pm 751). Rows keyed by send identity, never the server id (pm 364).

### 1.3 State management
- One global `App` struct of ~220 lines of fields, UI-thread owned; goroutines hand results back only through `win.Update` (`APP/app.go:3-4,79-297`). Per-thread `threadState` in an LRU of 12 (`app.go:35-77,781-792`). Each extra window is "a whole App of its own" with its own socket (`APP/nw_window.go:1-7`).
- Immediate mode: `View(c)` builds the whole window each frame (`APP/view.go:109-200`). Wrappers: `a.update` (run + invalidate all windows), `updateIf`, `updateMainOnly` for deltas, `onUI` without redraw (`app.go:372-430`, `APP/onui.go:5-31`). Alma patched in `Painter.Live` + `Services.Repaint` to repaint without rebuild (`AMG/ui/live.go:5-21`).
- Idle discipline: "stir" counters let polls skip waking the UI thread (`APP/idle_looks.go:9-40`); a watchdog logs the main goroutine's stack if the UI thread is silent 4 s (`APP/ui_stall_watch.go:13-60`).

### 1.4 Streaming to views
- Socket goroutine pre-decodes deltas (`api/delta_event.go:14-62`; before: a 1 MB delta cost 20 ms on the UI thread, pm 690). `win.Post(handleEvent)`; invalidate only if that chat was drawn last frame; hidden chats redraw at most every 500 ms (`APP/sf_frames.go:12-78`). Accumulator does `p.Text += d.Text` (`api/delta.go:312-317`).
- View: `markdown.Stream(c, wholeText, &s.prose)` while live, `markdown.View` when done (`APP/messages_row.go:488-495`). Measured: 118.5 µs and 366 KB per delta on a 1,000-message thread (`A/docs/perf/baseline-639fe6a95.md:58`); stream frames p95 5.5 ms, p99 8.6 ms (`DN/ALIGNMENT-BACKLOG.md:168`).
- `livetr` is live translation and `searchlist` parses web-search answers; neither is streaming infrastructure (`DN/internal/livetr/chunks.go:1-5`, `searchlist.go:1-8`).

### 1.5 Long lists and the first frame
- `ui.List` (v0.7.4) builds rows in view, overscan 2, ≤4,096 rows per frame, `FollowEnd`, estimates (`AMG/ui/list.go:11-80`). Alma added `ListState.Hold`, `Offset/ScrollBy`, `Sticky` (`AMG/ui/list_hold.go`, `list_offset.go`, `sticky.go`). Used at 11 call sites.
- Not enough: one message = one row, so tool calls are culled inside rows (`APP/msg_toolcull.go:6-30`); herdr chat replaces off-screen groups with stub boxes (`APP/hdc_cull.go:1-17`); markdown windows itself above 150 blocks (`AMG/ui/markdown/lazy.go:3-18`); bodies capped at 64 KB (`APP/msg_huge.go:3-20`); threads open with the last 300 messages, 200 per older page (`APP/lt_window.go:14-28`).
- Cause of slow first frames: a newly opened thread has no layout from the previous frame, so the first frame builds everything; 300 Edits ≈ 4 s (`msg_toolcull.go:20-26`); a 4.5 MB body took minutes (`msg_huge.go:3-7`).
- pm 630 (Git panel, 29,734 rows): open 5–9 s, scroll frame 253 ms, ~1 GB → fixed-height windowing: open 80 ms, scroll 1.8 ms, 26 MB (pm 630:9-33). pm 430 (agents sidebar, ~480 rows built every frame, ~20 rebuilds per click) → cull to ±240 px with stubs: click 7.0→2.3 ms (pm 430:7-35). pm 527: animation stepped during build rebuilt the window 120×/s (pm 527:9-41). pm 761: polls via `a.update` caused 12.8 redraws/s (pm 761:15-66).

### 1.6 Layout
- One row: sidebar | main | lead panel | `ap` panel | right dock (`APP/view.go:160-168`). No tabs in the main area.
- **Split panes exist**, ported from Electron's ChatSplitHost (`APP/chatview_split.go:3-16`): `cvSplitNode{id|br}`, `cvSplitBranch{axis, children, ratios}`, axes alternate by depth (`:62-105,434-469`); min pane 280×0.8125 DIP, ≤16 panes per branch (`:31-44`); drag a row onto a 30% edge band to split (`:34,1263-1269`); saved as JSON `alma:chat-split-trees`, coalesced 300 ms write (`:36-41`).
- Smell: chat code assumes one global "current" thread; each pane is drawn by swapping `a.cvPane`/`a.current` into the App (`chatview_split.go:1182-1200`), and async replies need `cvHere`/`cvUpdate` (`:1202-1228`) because a reply landed in the wrong pane (pm 558).
- Right dock tabs Files/Changes/Commit/Terminal/Browser/Subagents/Side chat (`APP/artifacts_dock.go:32-44`); widths kept in backend settings.

### 1.7 Terminal embedding
- Alma does **not** use MyGo's terminal plugin (imports only `plugins/glass`). Two paths of its own:
  1. Dock shells: `/ws/terminal/:id`, JSON text frames `terminal_output{data}`, `terminal_resize{cols,rows,pty}`, input/resize from client, one writer goroutine (`api/artifacts_term.go:12-27,97-156`); output coalesced with one `a.update` in flight (`APP/artifacts_term.go:386-424`); pure-Go VT, 1,000 lines scrollback (`artifacts_term_vt.go:141-151`); server replays scrollback on attach. Server side: scrollback capped at 100k UTF-16 units, ConPTY replay split into stretches tagged with their grid, effective size = smallest client grid, **unbounded** per-client send queue (`SG/terminal/manager.go:473-567`, `text.go:79-101`, `ws.go:194-201`).
  2. Agent panes: rendered screen snapshots, not bytes: `/ws/herdr/screen?patch=1` sends `{screen, seq, base, rows}`; base mismatch → full screen; 6 s silence → polling (`DN/internal/herdr/screen_feed.go:196-304`); input via HTTP `send_keys` (`herdr/screen_backend.go:52-106`); slow clients skip frames above 1 MB buffered (`SG/herdr/screenserve.go:153-155,190-192`). pm 649: per-screen processing 2.7→0.089 ms.

### 1.8 Keyboard
- Shortcuts re-registered every frame (`AMG/ui/context.go:590-598`); one dispatcher with palette keys, ⌘1–9 and a single Esc priority chain (`APP/view.go:149-150,220-252`); configurable `settings.keybindings`, unmodified bindings skipped while a text field has focus (`APP/palette_keys.go:18-55`).
- No focus manager: per-view `focusReq` flags consumed on the next build (`APP/hdt_screen.go:860`). Terminals claim Esc and Ctrl+L (`:897-912`).
- Palette is a cmdk port, full-window modal (`APP/palette.go:1-3,979-1077`).
- IME: composers ignore Enter while composing (`APP/composer.go:199-202`). Korean Backspace bug on macOS (pm 586, 589): keys routed by `hasMarkedText()` before the IME ran; fix forwards from `doCommandBySelector:` (pm 589:59-97). Upstream 1.0 documents the same rule (`M/docs/architecture.md:3741-3750`).

### 1.9 PARITY.md: the hidden cost
- "Electron is the source of truth"; native ships only when every box matches, with pixel-diff percentages (`DN/PARITY.md:3-6,23`; `DN/ALIGNMENT-BACKLOG.md:1-14`). CSS/Tailwind/framer semantics re-implemented: the 0.8125 zoom, framer springs matched within 2e-6, Chromium overlay scrollbars (`ALIGNMENT-BACKLOG.md:193-196,222-224`). Much of the native effort and of the MyGo patch serves this. Lumi has no reference app to match.

### 1.10 UI postmortems → rules (selected)

| pm | Cause | Rule |
|---|---|---|
| 761, 660 | Polls used `a.update` and rebuilt every window | Data arriving ≠ redraw; wake only what reads it |
| 649, 650-every | Pixel changes caused rebuilds; a repaint-only flag hid a pending rebuild | Separate "repaint" from "state changed" (1.0 does this natively) |
| 527, 429 | Animation stepped during build; a spinner kept Metal awake (+120 MB) | Animate at paint; idle GPU must be measured |
| 665 | Transparent window with shadow kept WindowServer at 21–30% GPU | Opaque windows; measure whole-machine GPU |
| 623 | File stat while drawing, 14 ms each on an automounted /home | No disk I/O on the UI thread, ever |
| 434 | Settings JSON rewritten per keystroke (8 ms) | In-memory state, coalesced background write, atomic rename |
| 690 | Deltas decoded on the UI thread (20 ms each); unchanged tool outputs resent per token | Decode on the socket goroutine; never resend unchanged parts |
| 709 | Every tool result rebroadcast the whole reply (quadratic) | Append-only events, incremental deltas, cap bytes/s |
| 430, 630 | Lists built every row | Virtualise every list that grows with user data |
| 437, 592, 754, 762 | Per-frame copies, diffs, regexes, N×M scans | Memoise by identity; compute sets once |
| 364, 629 | Rows keyed by server id; one message had three representations | Key by client send id; one element from send to transcript |
| 558, 745 | Per-pane state swapped into a global; a per-conversation switch was global | Pane owns its view model; UI state keyed by thread |
| 539 | A snapshot omitted a source the live events had | A replacing snapshot must cover everything live events can touch |
| 732 | Refetch flag cleared before the request | Clear on success; retry with backoff |
| 751, 536 | Pre-drop "generating" blocked resend; send failed instantly while reconnecting | Trust only the current connection; queue + idempotent resend |
| 714 | Two clients echoed a setting at 157 writes/s | Write back only locally originated values |
| 353 | Stale server adopted | Identity and version handshake, no lesser fallback |
| 347 | Flex children kept min-content width and pushed the dock off-screen | `MinWidth(0)` + clip on flex containers |
| 528, 614 | Drags ended only if the row still existed; a GTK drag never got "leave" | Gestures end from the top layer; every state has a second exit |
| 690 | UI stalls left no trace | Watchdog that logs the main stack |
| 634-two | Measurements skewed by cursor-blink builds | Count work per frame before optimising (1.0: `Tester.Stats`) |

---------------------------------------------------------------------------------------------------
## 2. Alma's MyGo patch set

### 2.1 The patch file understates the fork
- `DN/third_party/mygo.patch` has 282 file sections (279 with `diff -ruN` headers; `ui/api_gen.go`, `ui/element.go`, `internal/web/files.go`, `internal/web/web.go` lack one); newest timestamp 2026-12-17. Its 79 deletions are all `internal/e2e/*_test.go`, i.e. vendoring.
- Fixes that later postmortems cite are in the tree but **not in the patch**: `internal/linux/signals.go` (pm 396), `internal/gpu/metal/patch.go` and `internal/raster/patch.go` (pm 429), `window_state.go` (pm 352), `internal/darwin/surface_input.go` (pm 589), `ui/svg_lazy.go` (pm 522).
- Real diff, `AMG/` vs upstream tag v0.7.4 (9bd34e1eb): 313 non-test files changed, +33,186/−7,590; minus the two regenerated shader blobs (`internal/gpu/d3d11/shaders.go`, `internal/gpu/metal/shaderlib.go`, which differ only in hash constants and byte arrays, rebuilt from a +12/−9 shader change that adds dotted borders) that is **+27,069/−1,482 of real code**, plus 150 test files (+15,208). 133 changed non-test files (+9,298) are missing from the patch.

### 2.2 Grouped by purpose (shares of the +27,069; grouping is my judgment per file)

| Group | Lines | Share | Main items (path in `AMG/`) | Why |
|---|---|---|---|---|
| Performance | +4,105 | 15% | CPU-painted small damage so Metal can idle (`internal/scene/damage.go`, `internal/gpu/metal/patch.go:18`, `internal/raster/patch.go`); paint-time animation without rebuild (`ui/paint_rotate.go:9` "alma patch: endless animations read as the frames paint", `live.go`, `repaint.go`); glyph strike cache and batching (`internal/text/raster.go`, `internal/gpu/gpu.go`); lazy SVG, markdown image LRU, bitmap mips (`ui/svg_lazy.go`, `ui/markdown/image.go:15`, `ui/bitmap.go`); markdown windowing (`ui/markdown/lazy.go:3`) | pm 429 (+120 MB GPU for a spinner), 527, 659, 522, 597. Row culling for pm 430/630 was done in app code, not the patch |
| General widgets / APIs | +6,205 | 23% | List `Hold` (`ui/list_hold.go:22`), `Offset/ScrollBy` (`list_offset.go`), `Metrics/RowOffset`, `FollowAnimation`, `Wheeling` (`ui/scroll.go`), CSS sticky (`ui/sticky.go:10`), group opacity (`ui/group.go:9`), `BackdropBlur`, text-selection queries (`ui/textselection_query.go`), `PlainSelection`/`Composing`, link menus; ~25 new markdown hooks (`ui/markdown/view.go` +751: `appear.go`, `replace.go` for live translation, `highlight.go` find-in-page, `alerts.go`, `outline.go`, `direction.go`, `code_tabs.go`, `copy.go`); editor snippets/brackets/shell lexer; SVG text/markers; terminal Sixel/iTerm2 images (`plugins/terminal/internal/vt/sixel.go`, `graphics.go`) | Chat transcript needs on an immature engine |
| Alma-specific capabilities | +4,865 | 18% | Echo-cancelled microphone (`audio/*` +2,152; `audio/input.go:44,76`); in-app browser automation (`pageinput.go` + native event synthesis, `devtools.go:30` `CallDevTools`, `scriptdialog.go:58`, `pagescripts.go`); scaled page capture (`capture_image.go:71`, pm 761); vector SVG export (`ui/vector.go:28`) | Voice, browser agent, infographics |
| Bug fixes | +2,448 | 9% | Linux `SA_ONSTACK` GC-signal trampoline (`internal/linux/signals.go:15`, pm 396); Linux double paint (`internal/linux/surface.go:461`, pm 640); window-state clamp (`window_state.go:141`, pm 352); Korean IME (`internal/darwin/surface_input.go:175`, pm 586/589); WSL folder dialog (`internal/windows/dialog.go:159`, pm 513); glyph outliving its font (`ui/glyphs.go:83`, pm 704); macOS 12 / old GPUs (pm 349); Windows paths in markdown, keycap emoji, Hangul breaks | Platform bugs |
| Platform integration | +5,678 | 21% | macOS window chrome (`internal/darwin/window.go` +495, `roundBySystem` :381 = pm 665's GPU fix), vibrancy regions; inbound drag of file promises / Windows virtual files / Linux XDS (`internal/darwin/surface_drop_promise.go:17`, `internal/windows/surface_drop_virtual.go:14`, `internal/linux/surface_drop_xds.go:20`); per-session proxies (`session_proxy.go:61`); touch; notification actions (`modules.go:1072`); NSIS silent update reusing electron-builder's uninstall GUID (`cmd/mygo/nsis.go`); wasm backend dialogs/files | Electron-era feature parity |
| Electron pixel parity | +3,377 | 12.5% (15–20% counting CSS tweaks inside other files, inference) | CSS pixel snapping (`ui/text_snap.go:7` "as Chromium paints…"), Chromium classic scroll bars (`ui/paint.go:1500`, `ui/input.go`, `ui/autoscroll.go`), Chromium text metrics (`internal/text/layout.go:993` `cssBox`, `coretext_darwin.go:418` "patched for Electron parity"), HTML blocks like a browser (`ui/markdown/htmlblock.go` +504), CodeMirror inline folds (`ui/editor/inlinefold.go:10`), dotted borders (shaders) | `DN/PARITY.md:3-6` |
| Infra/debug | +391 | 1.4% | animtrace, headless hooks, framestats | |

### 2.3 Status in upstream beta.18
- **Present upstream now**: list hold (`M/ui/list.go:1049` `HoldRow`, `:1110` `HoldPlace`), `ScrollBy` (`:1008`), `FollowEnd`/`FollowAnimation` (`:1085,1100`), sticky (`M/style/style.go:358-362`) and list section headers (`list.go:1148`), group opacity (`M/ui/group.go:5`), glass blur (`M/plugins/glass/blur.go:11`), paint-time values (`M/ui/live.go`), markdown streaming with reveal and alerts (`M/ui/markdown/view.go:249`, `reveal.go:15`, `alert_icons.go:10`), `HTML`/`Block` hooks (`view.go:39-186`), editor folds/snippets, side-by-side `DiffView` (`M/ui/editor/diffmount.go:20`, `diffside.go`), notification actions API (`M/modules.go:1490`), macOS Korean IME fix (`M/internal/darwin/surface.go:1731,1893`), WSL dialog (`M/internal/windows/dialog.go:243`), GC-signal clash fixed differently (`M/internal/linux/jsc_signal.go:11`), double paint moot (Linux moved from GTK 3 to GTK 4), opaque rounded windows by another mechanism (`M/internal/darwin/corners.go:3`), touch, SVG text/markers, microphone capture (`M/plugins/audiocapture/audiocapture.go:1`).
- **Partial**: list offset/metrics (only `ContentHeight`, `AtEnd`, `Visible`), text-selection query (`M/ui/textselect.go:260`), window-state work-area fit (`M/window_state.go:156-163`), Metal idle trim but no CPU-patch fallback (`M/internal/gpu/metal/metal.go:2312`), session proxy only at creation (`M/session.go:118`).
- **Absent**: `RenderSVG`, markdown `Appear`/`Replace`/`Highlight`/lazy windowing hooks, terminal Sixel/iTerm2 images, echo cancellation, page input/DevTools/script-dialog APIs, runtime `SetProxy`, classic scroll bars, CSS pixel snap, dotted borders, inbound promise/virtual-file/XDS drops (inference).
- **Not portable**: 1.0 removed `ui.ListState` and the `*ui.Context` parameter (`M/internal/uimigrate/migrate.go:1-11,1113,1754`); only 174 of Alma's 311 changed paths still exist; `ui` grew from 368 to 1,312 files; upstream churn v0.7.4→beta.18 is +417k/−83k non-test lines. Some darwin/windows platform patches (drag-in, proxies, NSIS) might still apply.
- No patch touches a command palette or split panes: Alma built those in app code (inference).

---------------------------------------------------------------------------------------------------
## 3. MyGo 1.0 (beta.18) as the base for Lumi

### 3.1 Engine and threading
- Retained tree, components run once; `ui.Show/For/Switch/Dynamic` for structure; properties take a value, signal or func; a constant makes no binding (`M/docs/rfc/retained-ui.md:160-176`). Writes in one handler are batched before the next frame; equal writes wake nothing (`:189-192`).
- **Stores** for plain Go data: `ui.NewStore`, `Update(func(*T))` with diffing of only the nodes that exist, `ui.Reconcile(&slice, fresh, key)` keeps identities, `ForStore` gives each row its own store; flat structs compare with `==` (`retained-ui.md:221-316`; `M/ui/reactive.go:93,103`; `M/ui/forstore.go:78`). Measured on 3,000 rows (M5): one label via store `Update` 20 µs reactive / 0.30 ms whole frame; first mount 14.8 ms (`retained-ui.md:318-326`).
- Frame cost (`M/docs/ui/performance.md:49-62`): one label change 7.0 ms (pre-1.0) → 0.11 ms; key typed 8.0 ms → 6 µs; mount 3,000 rows 9.3 ms. Pointer-free hot nodes, interned styles, hierarchical dirty bits, scene replay of unchanged subtrees, whole-pixel `Moved` for scrolling (`performance.md:6-27`).
- **Threading**: the reactive graph is main-thread only and unguarded (`M/internal/reactive/reactive.go:303-311`; `M/docs/ui/views.md:564-600`). Goroutines must capture `c := ui.Current()` and call `c.Post(fn)` (`M/ui/engine.go:1639`) or `Window.Update(fn)` (`M/content.go:192`). Dev builds and the inspector log off-main reads/writes; `mygo vet` finds some statically (`views.md:600-603`). Note the RFC sketch says `Set` "from any goroutine: off the main thread it is posted" (`retained-ui.md:190`) — the shipped code does **not** do that.
- The post queue is an unbounded slice with a mutex; each first post signals the native loop; drain runs everything queued (`M/loop.go:9-60`). "A burst of them paints once" (`views.md:584-585`), but each post is a closure and a lock. For many streaming threads, batch in the client goroutine and post once per batch (judgment).
- Async data: `ui.NewAsync(source, fetch)` with cancellation, `Loading`/`Errored` boundaries, stale-while-revalidate, `RefreshCoalesced`; `NewAsyncSource` for subscription caches (`M/docs/ui/data.md:1-160`).
- Tooling worth using from day one: `ui.NewTester` (headless mount, click, type) with exact work counts `Stats()` — Frames, Made, Measured, Shaped, Painted, Reused, Moved, Bindings, Restyled — and `Untracked()` reads (`M/ui/tester.go:231,500`; `performance.md:120-160`); the inspector's Performance tab; the automation plugin that lets an external process (e.g. an agent) drive a built app over a Unix socket (`M/docs/plugins/automation.md:1-35`).
- Benchmarks are macOS-centric (input-to-screen 26.6 ms at 120 Hz on M5); one Windows figure: pointer moves with 300 moving boxes show in 25 ms on a Radeon 780M at 60 Hz (`M/docs/architecture.md:7165-7210`).

### 3.2 Lists and virtualisation
- `ui.List(items, key, row)` mounts only rows in view (+2 overscan); items may be a slice, signal, memo or func; rows kept by key, rebuilt when the item under a key changes — keep volatile fields in their own signals (`M/docs/ui/list.md:1-60`; `M/ui/list.go:265`).
- Everything a transcript needs is upstream now: `EstimatedRowHeight`, `RowHeight`, `MadeWhileShown`, `Keep(rows)`, `FollowEnd` + `FollowAnimation`, `AtEnd`, `ScrollToEnd`, `HoldPlace` (a fold opening in the last message), `KeepOffset`, anchoring that keeps rows in place when older messages load above, sticky `Header(fn)`, `EndReached/NearEnd` paging, `Reorder`, `DragRows`, `SelectMany`, `KeepFocus` for palettes (`list.md:49-60,170-300`; `M/ui/list.go:738-1148`, `list_side.go:254`). These are the capabilities Alma patched in (`list_hold`, `list_offset`, `sticky`).
- `ui.Tree` is built on List and virtualised; expansion in an app-owned `*ui.Set` (`M/docs/ui/tree.md:5-67`; `M/ui/tree.go:382`). Its `Header` is unusable from outside (unexported `treeEntry`), so no sticky sections in a Tree; `Reorder` returns flat indexes (inference from `M/ui/tree.go:359-362`, `list.go:1148`).
- `ui.Sidebar` is **not** virtualised: a plain scroll box, single selection, every key walks all items (`M/ui/sidebar.go:20,143-180`). Do not use it for thousands of threads.
- `ui.Table`, `ui.GridView` are virtualised too (`performance.md:45-47`).

### 3.3 Layout: splits, tabs, docking
- `ui.Split/SplitVertical/SplitPercent` take a size signal and exactly **two** panes; more panes by nesting (`M/ui/split.go:108-125`; `M/docs/ui/split.md:5-36,118-129`). Divider drag, double-click reset, arrow keys; 40-DIP built-in minimum; `Limits`/`LimitsFunc`; `Collapsed(v)` keeps state and scroll; persistence is the app's (`split.md:44-156`).
- `ui.Tabs` + `TabPanels` **destroys the panel you leave** (`M/docs/ui/tabs.md:6-7`; `M/ui/tabs.go:83-97`). Keep panes alive with `Element.Hidden(v)` instead (`M/docs/ui/layout.md:268-273`). `TabsBase` has reorder and close; no drag between tab groups — only `OnDragMissed(Point)` for tear-out (`tabs.md:51-102`; `M/ui/tabs_move.go:24-29`).
- **No docking / drag-to-split** anywhere in docs or code (grep). Overlays are separate layers; `AttachTo` anchors popovers (`M/docs/ui/overlays.md:11-12,118-189`).

### 3.4 Markdown (`ui/markdown`)
- `markdown.Stream(src, done, &opts)` / `markdown.View` (`M/ui/markdown/view.go:236-253`). No delta API: you `Set` the whole growing string; the view checks `strings.HasPrefix` against what it shows and calls `doc.Append(suffix)` or a full `doc.Set` (`view.go:543-567`). The parser is incremental (re-parses only the open block) (`M/ui/markdown/parser/document.go:523-538`), but the prefix compare and a walk over all block rows (`view.go:798-840`) grow with message length (inference).
- GFM + footnotes + math (shown as TeX unless hooks) + alerts + mentions; passes CommonMark 0.31.2; half-written syntax shown healed while streaming; reveal animation ByWord… `AtOnce`, 16 ms timer per revealing view (`parser/document.go:63-69`; `M/docs/ui/markdown.md:41-93`; `view.go:596`).
- Hooks: `CodeBlock`, `Block`, `HTML` (for `<details>`/`<think>`), `OnLink`, `CodeLink` (turns `` `src/app.go:12` `` into a link), `Resolve` for mentions (`view.go:57-164`).
- Cross-message selection: `ShareSelection` + `ui.Column().Selectable().CopyData(markdown.CopyData)` (`markdown.md:141-166`); breaks when rows unmount (inference from `M/docs/ui/text.md:182-184`).
- Each view owns its document and mounts all its blocks (`view.go:1520-1522`); virtualisation comes from the outer List. A row that scrolls back re-parses once, without animation (inference from `view.go:391-407`, `reveal.go:82-86`).

### 3.5 Code and diffs (`ui/editor`, `ui/syntax`)
- Read-only editor; 37 languages (no PowerShell or batch) (`M/ui/syntax/languages.go:231-647`); highlighting on the UI thread within 4 ms per frame, only up to the last visible line, plain above 10,000-byte lines (`M/ui/editor/mount.go:382`, `editor/syntax.go:192-366`). In markdown code fences, highlighting is synchronous with no budget, laid out in 32-line chunks (`M/ui/markdown/code.go:72-145`).
- Diff viewer: `DiffState{Old, New *Buffer}`, split or unified, word/char inline diff, context 3 with expanders, ignore whitespace (`M/ui/editor/diffview.go:24-88`; `M/docs/ui/diff-viewer.md:18-107`). Unified patches via `ParsePatch` + `SetPatch` / `SetPatchFiles` (`M/ui/editor/patch.go:44,360,427`). Above 10k lines or 1 MB the diff runs on a goroutine (`diffmodel.go:60-70`). Hunk Keep/Revert, line actions, annotations (`diffview.go:123-161`). Only visible lines are laid out, also with `FitContent` inside an outer scroll (`mount.go:370-386`).
- Each DiffView = two editors + a model; per-instance cost unmeasured (inference). Show summaries in the transcript, mount a DiffView only when expanded (judgment).

### 3.6 Terminal (`plugins/terminal`)
- libghostty-vt loaded without cgo (purego / `LoadLibrary`), one pinned build per OS×arch with SHA-256 in `mygo-plugin.json`; layout checked at load; packaged apps must bundle `ghostty-vt.dll` (no download) (`M/plugins/terminal/internal/library/library.go:52-118`). Windows 10 1809+, macOS 13+, glibc 2.28+, x64/arm64 (`M/docs/plugins/terminal.md:949-966`). **Not available in wasm** (`internal/vt/ffi_other.go:1-8`).
- Local PTY uses the system ConPTY via kernel32, nothing bundled (`internal/pty/pty_windows.go:15-73`); internal package, so lumid can't import it — but it is MIT and copyable.
- `Options.Conn io.ReadWriteCloser` (`M/plugins/terminal/terminal.go:97-108`): bytes read are shown; keys, pastes and the emulator's query replies are written. Resize is duck-typed: a Conn with `Resize(cols,rows)` or `ResizePixels(cols,rows,cw,ch)` is told sizes from a coalescing goroutine; `UseTheme(*Theme)` optional (`terminal.go:1636-1710`). A Conn with neither is never told sizes.
- `ResizeByConn: true`: the view only *asks* for a size; the screen changes size only when the app calls `term.Resize` where the server's stream says it resized — keeps relative-redraw TUIs (Claude Code) byte-exact (`terminal.go:109-121`).
- The terminal owns the Conn: closes it on `Close()` or any read error, prints "[Disconnected]", `OnExit(0)` (no real exit code over a Conn); a write error silently stops input (`terminal.go:1186-1229,1984-1988`). One reader (64 KiB), one writer (unbounded queue), one resize goroutine (`terminal.go:1055-1066,1925-1994`).
- **Mirror** (`M/plugins/terminal/mirror.go:15-41`; docs `terminal.md:800-881`): a headless server-side Terminal produces `Frame()` VT sequences that bring a client terminal (fed through a Conn with `ResizeByConn`) to the same screen and scrollback cell for cell, with cursor, input modes, OSC 133 marks; first frame starts the client over; frames are withheld during synchronized updates (mode 2026). The server terminal answers the program's queries itself, using cell pixel sizes and theme the window sends via `ResizePixels`/`UseTheme`. User clears go to the server (`OnClear`). This is exactly the daemon-held-terminal model Lumi needs (see §5).
- Other: OSC 8 links, `path:line:col` Ctrl+click, bracketed paste, image-only paste sends an empty bracketed paste so Claude Code reads the clipboard itself, IME at the cursor, OSC 133/7 shell status, OSC 7501 program status (Claude Code probably does not emit it — inference), "Claude Dark/Light" themes, scrollback in bytes (10 MB default), idle scrollback compressed in memory (`paste.go:22-49`; `M/docs/plugins/terminal.md:81-124`; `program_status.go:13-66`; `compress.go:8-73`).
- Keys go `OnKey` → keybinds → program; on Windows/Linux every Ctrl/Alt key reaches the terminal, so app shortcuts must be let through in `OnKey` (`M/plugins/terminal/view.go:1494-1570`).
- A hidden terminal requests no frames but still parses output; one terminal per view at a time (`budget_test.go:76-79`; `view.go:19-23`). No throughput numbers recorded.

### 3.7 Text input, keyboard, focus, palette
- `ui.TextArea(sig)` with `Lines(min,max)`, `OnTextKey` before typing keys (Enter-to-send), `Composing()` reactive; IME keys stay the IME's (Enter choosing a candidate never reaches you) (`M/docs/ui/text-input.md:5-35,238-260`; `M/docs/architecture.md:3741-3745`).
- IME: **Windows IMM32, not TSF** (`M/internal/windows/surface.go:36-45`), macOS NSTextInputClient, Linux GtkIMMulticontext (IBus/Fcitx). Chinese IMEs on Windows need real-device testing (judgment).
- @-mentions: `Autocomplete`/`TokenField` match the whole field, not a trigger at the caret; TextArea has no public caret-rect API; the rich-text editor has `doc.CaretRect()` and inline chips (`M/docs/ui/autocomplete.md:5-10`; `M/docs/ui/rich-text-editor.md:271-318`). No OS spell check.
- Shortcuts: `ui.Shortcut(mods,key,fn)` window-wide while its component lives; focused `OnKey` wins; text fields take bare letters but Cmd/Ctrl shortcuts still run; modals hold outside shortcuts; `Element.OnShortcut` per pane; no chords, no central keymap (`M/docs/ui/input.md:289-333`). `ShortcutRecorder` for rebinding. Global hotkeys `RegisterHotKey` / Wayland portal.
- Focus: `FocusGroup` re-enters at the last focused element (per-pane focus memory); `FocusBind(sig, value)` ties focus to state; dialogs restore focus (`input.md:166-262`; `M/ui/focus.go:57-74`).
- Palette `ui/command`: `Item{ID,Title,Detail,Keywords,Shortcut,Disabled}`, items can be an `*ui.Async`, fuzzy matcher with CJK, virtualised results, modal dialog; no groups/icons/MRU/sub-pages (`M/ui/command/command.go:25-93,272-436`; `M/docs/ui/command-palette.md`).

### 3.8 Windows, notifications, theming, accessibility, platforms
- Multi-window: each window's view runs once with its own tree; signals created outside views are shared; one main thread (`M/docs/ui/windows.md:3-21`). `StateKey` persists window bounds; `c.WindowHidden()` to pause unseen work (`windows.md:160-195`). Tray, taskbar overlay badge, `FlashFrame`, single instance, deep links (`M/docs/architecture.md:7385-7420`; `M/docs/app.md:124-195`).
- Notifications support `Actions`, but **Windows ignores them** — balloons have no buttons (`M/docs/native.md:175-180`; `M/docs/architecture.md:7390`). So "approve from the notification" is impossible on Windows; click-to-focus only.
- Theming: `s.Palette` tokens, `s.LightDark`, runtime `SetTheme/SetThemes`, `ui.Themed` subtree, `Theme.Spacing` density, system accent/high contrast/reduce motion/text scale tracked live (`M/docs/ui/styling.md:393-517`).
- Accessibility: UIA on Windows (incl. Text pattern), NSAccessibility, GTK→AT-SPI (the "none yet" row at `architecture.md:7479` is stale per `M/internal/linux/surface_access.go:17-30`); tree built only when AT asks; `Context.Announce`, `RoleLog/Status/Alert` live regions for streaming output (`M/docs/ui/accessibility.md:11-12,215-231`). Not in browsers.
- Platforms: Windows 10/11 x64+arm64 (D3D11, WARP fallback, per-monitor DPI v2), macOS 13+ (Metal), Linux GTK 4.14+ (Vulkan + DMA-BUF, CPU renderer in VMs/WSL), browser wasm (WebGL 2) (`M/README.md:217-219`; `M/docs/ui/rendering.md:3-22`). Native-only apps need no WebView2 (`mygo_nowebview`).

### 3.9 Gaps Lumi would build or patch

| Gap | Severity for Lumi | Plan (judgment) |
|---|---|---|
| No docking, only 2-way Split, no tab drag across groups | Medium | Own pane tree of nested `Split`s; drop zones from `OnDrop`; no tear-out in v1 |
| `TabPanels` destroys inactive panels | Low | `Hidden()` for kept panes |
| `Sidebar` not virtualised; Tree has no sticky headers | Medium | Thread list = `ui.List` with `Header`; hierarchy by indentation from a flattened model, or Tree without sticky sections |
| No markdown delta append; O(n) work per token | Low–medium | `strings.Builder` + one `Set` per batch; split very long messages at block boundaries; patch an append fast path only if profiling says so |
| Windows notifications without actions | Medium (Windows first) | In-app "needs you" inbox + toast + taskbar badge/flash; click-to-focus |
| No caret rect on TextArea | Low | Composer on the rich-text editor, or popup anchored to the field |
| IMM32-only IME on Windows | Unknown | Test Microsoft Pinyin, Sogou, WeChat IME early |
| No PowerShell/batch lexers | Low | `editor.NewLexer` |
| Palette lacks groups/MRU/providers | Low | Extend on `ComboboxBase`/`List` |
| No chords/keymap | Low | Small keymap table on top of `ui.Shortcut` |
| Terminal not in wasm | Only for a web client | Web client shows transcript only, or another emulator |
| Conn exit code always 0, win32-input-mode tracked only when UI is Windows (`terminal.go:1081-1083`) | Low–medium (remote mixed OS) | Exit codes out of band; patch if a macOS UI drives a Windows daemon |

### 3.10 Do Alma's patches mean upstream is missing pieces?

- **Yes for v0.7.4, mostly no for 1.0.** About 38% of the real patch (perf 15% + general widgets 23%) went to things any agent-manager UI needs on the old engine: rebuild cost, GPU idling, list anchoring/follow-end/hold, sticky headers, streaming-markdown hooks, selection queries. beta.18 ships nearly all of it natively (§2.3), and the retained engine removes the cause of the culling hacks.
- 40–50% is Alma-specific (Electron parity, voice with echo cancellation, browser automation, SVG export) and irrelevant to Lumi.
- What is still missing upstream *and* relevant to Lumi: markdown delta append / long-message windowing, docking and N-way splits, notification actions on Windows (upstream API exists, Windows backend ignores it), TSF IME, PowerShell lexer, terminal images (Sixel/iTerm2), a CPU-paint idle path for spinners (pm 429 measured +120 MB on Metal; Windows unmeasured). None blocks v1.
- So the harness-design line "Alma 为它背了一份五万行的补丁" should read: the fork is ~27k lines of real code against a pre-1.0 engine, most of which 1.0 made unnecessary; it is not evidence that MyGo 1.0 needs a large fork.

---------------------------------------------------------------------------------------------------
## 4. Remote machines

### 4.1 Alma: five forms of remote
1. **Desktop drives a whole remote Alma.** A loopback proxy `/api/herdr-remote/<per-launch token>/<host>/…` in the desktop process; one E2E tunnel per host, preferring LAN, then tailnet, then relay, re-probing for a direct road while on the relay (`DN/internal/herdr/remote_hosts.go:3-19`, `remote_tunnel.go:3-8,259-300`). The far side can be headless `alma-server pair --token`. Errors distinguish "host silent" from "host offline" (`remote_client.go:37-55`).
2. **Herdr Core machines over SSH** (`hc machine add user@host`, panes addressed `box/t7`) (`SG/herdr/machines.go:3-6`, `coremachine.go:3-48`); agent sessions there are read by polling `machine.exec` every few seconds and copying transcript pieces (`coremachine.go:3-10`). The server reaches other computers *only through the desktop app* (`SG/server/g159_leadgo.go:747-763`).
3. **SSH remote workspaces**: uploads `alma-remote-daemon.mjs` and runs it with `--stdio`, NDJSON-RPC, "opens no ports — SSH stdio IS the transport" (`SG/remotehosts/alma-remote-daemon.mjs:2-8`); `BatchMode=yes`, `StrictHostKeyChecking=accept-new`, shared ControlMaster except on Windows (`SG/remotehosts/ssh.go:74-95`); a password is used once to install a key (`SG/sshlogin/sshlogin.go:1-3`).
4. **Phones and browsers**: relay (Cloudflare Durable Objects, account JWT), LAN-direct WS on tcp/23019, tailnet auto-detected (100.64/10), public IPv6/UPnP, WebRTC (STUN only, no TURN) (`SG/mobilerelay/client.go:3-8`, `landirect.go:3-151`, `rtcdirect.go:3-66`). **The web client is the same MyGo UI compiled to wasm**, served by alma-server, talking to the API on the page's origin (`DN/main_js.go:1-4`).
5. **Team host** on 0.0.0.0 with invite codes → bearer member tokens; its relay tunnel has E2E off (`SG/teamhost/teamhost.go:2,230`, `writes.go:75-113`). share-server is only static artifact publishing (`A/share-server/src/worker.mjs:1-17`).

Relay details worth knowing: 32-byte pairing code shown as `alma://connect?u=&k=&e2e=1`; the relay sees only a routing hash (`client.go:450-457`); ECDH P-256 + HKDF + AES-256-GCM with a 1024 replay window (`SG/relaye2e/crypto.go:5-212`); heartbeat 10 s, hedged second dial at 3.5 s, tuned from 440 measured drops (`client.go:100-128`); tunnels parked for 30 s with ≤8 MiB queued during a desktop redial (`:57-84`); close 4000 = "replaced, stand down" (`:763,793-796`); deltas coalesced at 32 ms and deflated (`SG/herdr/delta_coalesce.go:10-21`).

Weaknesses: **pairing code = full local API** (responder forwards any path to 127.0.0.1, `SG/mobilerelay/responder.go:456-470`); device ids self-asserted, so revocation is weak (inference); no server-side event replay log (inference); unbounded terminal send queue; smallest-grid resize as the only multi-viewer policy.

Remote postmortems (cause → rule): pm 266 two desktops with one pairing replaced each other every second → "replaced" stops auto-reconnect; pm 267 tunnel "ready" but unpinged, tunneled requests without timeout → per-connection-epoch heartbeat, every request has a deadline; pm 268 a successful write treated as delivery → ack by client id + idempotent resend, never delete user input on failure; pm 284 a large frame starved the heartbeat, outbox in memory only → separate busy from dead, persist the outbox; pm 286 fixed 45 s timeout from enqueue killed uploads → timeouts scale with payload and start after the body drains; pm 298, 300 direct-link upgrade skipped while busy, backoff not interruptible → probe, then switch; backoff wakes on link-up; pm 250, 255 transient 502 stored as persistent, clients trusted deltas alone → classify errors, full snapshot + deltas + reconcile; pm 477 host moved, tunnel kept old address → relink on change, errors name the endpoint; pm 684, 687 resume after sleep ran checks in series (31 s) and old frames counted as life → race liveness against a fresh dial, only an answer to *this* ping proves life; pm 448, 664, 667 any web page could POST `/api/terminal/exec`, path/ssh-option injection → Origin/Host checks or a token on every port, allow-list validation; pm 644 an "SSH host" was this machine → compare boot id, not hostnames; pm 656 one slow RPC reset the shared SSH ControlMaster and killed live chats → never reset a shared master for one RPC; pm 641 the 42 MB wasm was refetched on every reload over LAN/Tailscale → split and cache assets; pm 674 WSL paths opened PowerShell → normalise paths to the machine they live on.

### 4.2 MyGo pieces for remote
- **Terminal over a remote stream works, with conditions** (§3.6): give the Conn `ResizePixels` + `UseTheme`, use `ResizeByConn`, and keep the authoritative terminal in the daemon with a `Mirror` per client. Reasons:
  - Query replies (DA, CPR, size, colour queries) are produced by whichever emulator the program writes to (`terminal.go:827-876`). If the only emulator is in the UI, each reply arrives a round trip late, and **nothing answers while no UI is attached** (inference). A daemon-side emulator answers locally.
  - Rendering never throttles the UI-side reader and nothing caps unrendered bytes (`view.go:58-69`); the input queue is unbounded (`terminal.go:1925-1959`). With raw bytes over a slow link the only backpressure is TCP. Mirror frames are state, not history: a slow client simply gets a bigger next frame (inference from `mirror.go:15-41`), so the daemon never has to block the PTY reader or buffer without limit.
  - Snapshot + raw replay can mis-render agent TUIs that redraw relative to the cursor (`M/docs/plugins/terminal.md:812-815`); Mirror avoids it. `Frame()` has no change callback, so the daemon polls it after output or on a frame timer (inference).
  - Cost: lumid links `plugins/terminal` (which imports `ui`) and ships libghostty-vt. Needs a spike: does a headless `terminal.New` work in a process with no MyGo app running, on a GUI-less Linux box (inference: the backend is only initialised by `App.Run`, `M/docs/architecture.md:227-241`).
  - Mixed OS: win32-input-mode is tracked only when the UI runs on Windows (`terminal.go:1081-1083`), so a macOS UI on a Windows daemon may lose Shift+Enter etc. (inference). Dropped-path quoting uses the UI's OS (`paste.go:348-363`).
- **Browser client**: the same native-UI Go code compiles to wasm and draws with WebGL 2 (`M/docs/ui/browsers.md:1-60`); missing there: notifications, global shortcuts, tray, file dialogs, accessibility, the terminal plugin (`M/docs/ui/browsers.md:109-121`; `M/plugins/terminal/internal/vt/ffi_other.go:1-8`). Networking from wasm is the browser's fetch/WebSocket only (inference). Alma ships exactly this (`DN/main_js.go`).
- **Phones**: the same app builds for iOS/Android with native UI (Metal / GLES) (`M/docs/mobile/README.md:1-30`); the terminal works there only through a Conn (`terminal.go:727-731`).
- The `plugins/websocket` plugin is for **webview pages** (TS API with headers, buffering), not for native-UI Go code (`M/docs/plugins/websocket.md:1-20`). Native code uses any Go WebSocket client (Alma uses `github.com/coder/websocket`, `DN/go.mod:8`, which also has a wasm implementation — inference).
- **Unix sockets on Windows**: MyGo itself uses `net.Listen("unix", …)` on Windows for single-instance and automation, with short-path handling for the ~100-byte limit (`M/single_instance_windows.go:15-40`, `M/single_instance.go:202,253`, `M/plugins/automation/listen.go:23`). Codex's control socket does the same (notes-codex.md:53). So one AF_UNIX code path serves all three desktop OSes; no named-pipe library needed.
- `klauspost/compress` is already a MyGo dependency (`M/go.mod:10`) if frames need zstd over WAN.

---------------------------------------------------------------------------------------------------
## 5. Recommended UI architecture for Lumi (all judgment unless cited)

### 5.1 Shape
```
MyGo UI (desktop; later wasm/phone)          lumid (one per machine that runs agents)
 ├ view: panes, sidebar, palette               ├ ledger (SQLite), adapters, scheduler, MCP
 ├ model: ui.Store / signals, main thread      ├ session hub: topics, snapshots, replay
 └ client (pure Go, no MyGo import) ──frames── ├ term host: PTY + headless terminal + Mirror per client
     transports: unix socket | ssh stdio | wss └ blob store (attachments, large outputs)
```
- The UI never touches the machine's files or processes directly. Everything goes through lumid, also when both run on the same box. Local is just the remote case with zero latency. This is what makes remote "day one" instead of a port.
- `client` is its own Go package with no MyGo import: testable with `go test`, reusable by a CLI and a wasm build.

### 5.2 Transports (one protocol, three carriers)
| Carrier | How | Auth |
|---|---|---|
| Local | AF_UNIX socket in a per-user directory (all OSes) | Directory permissions; plus a token file readable only by the user |
| SSH | UI runs `ssh host lumid connect --stdio`; `connect` bridges stdio to the daemon socket (cf. `codex app-server proxy`, Alma's `--stdio` helper). Keep login-shell noise off stdout | SSH did it; daemon trusts the local socket |
| WebSocket | `wss://host/lumi/v1`, one binary WS message per frame; for Tailscale, Cloudflare Tunnel, reverse proxies, browsers | Per-device bearer token from a pairing step, scoped and revocable; Origin check; never an unauthenticated port (pm 448/664). Tailscale still needs the token; Cloudflare Tunnel should also sit behind Access |

TLS comes from the carrier (SSH, WireGuard, tunnel, wss). Lumi does not need its own relay or E2E layer in v1; Alma needed one because it relays through a vendor service.

### 5.3 Framing and channels
- Frame: `u32 length | u8 type | u32 channel | payload`. Channel 0 = control (JSON in v1; CBOR later if profiling says so). Other channels are opened by request: one per attached terminal, one per blob transfer.
- **Per-channel credit flow control** (receiver grants bytes, like SSH windows or yamux): a flooding terminal cannot starve control messages, and control frames are written first. Hand-rolled is a few hundred lines; `hashicorp/yamux` or `xtaci/smux` over any `io.ReadWriteCloser` are alternatives.
- Heartbeat ping/pong every 10–15 s on channel 0; liveness only from an answer to the current ping (pm 684). Every request has a deadline that scales with payload (pm 286).
- Optional zstd for snapshot frames above a few KB on non-local carriers.

### 5.4 Session: hello, topics, snapshot + replay
- `hello` from the client: `{proto:"lumi/1", client_id, client_build, caps, resume?:{topics:[{topic, seq}]}}`. Reply: `{daemon_id, daemon_build, proto, host:{os, path_style, home, hostname}, caps}`. Mismatched major → explicit error screen, no degraded fallback (pm 353). A second UI with the same client_id gets "replaced" and does not auto-reconnect (pm 266).
- All ids on the wire are qualified as `daemon_id/thread_id` from day one, so a UI can later hold several machines at once.
- **Topics**, each with its own monotonically increasing `seq`:
  - `index`: every non-archived thread's summary (status, waiting-on, title, harness instance, model, parent/relations, last activity, unread, usage gauges) plus the **needs-you inbox** (pending approvals and questions with the command they cover, deadlocks, exhausted budgets). Thousands × ~300 B is a fine snapshot.
  - `thread/<id>`: transcript items. Snapshot = the last N items (≈200; Alma uses 300 with 200-item pages, `APP/lt_window.go:14-28`) + `has_older`; older pages by request.
  - `usage`, `settings`, `instances` (harness instances): small.
- `sub {topic, since?}` → if the daemon still has events after `since`, it replays them; otherwise it sends `snapshot {topic, seq, data}`. Then live `ev {topic, seq, …}` with seq = previous + 1. The daemon builds the snapshot and registers the subscriber atomically (one goroutine per topic, or under the ledger lock) so nothing falls between. Any gap or apply failure on the client → resubscribe (the herdr pattern, pm 348). A replacing snapshot must cover everything events can change (pm 539).
- Durable events map 1:1 to ledger `events` rows; the topic seq is per thread for `thread/*` and a daemon counter for `index`.
- **Streaming text is not a durable event.** `item.text {item, part, off, text}` carries a byte offset: the client appends if `off == len`, ignores if `off < len`, resubscribes if `off > len`. The daemon persists the item when it completes (and checkpoints long ones); a snapshot includes the in-progress text from memory. Tool output streams the same way. T3 Code also keeps live command output out of events (notes-t3-orca.md §7); Alma did the same for tool stdout (`api/delta.go:94-97`).
- The daemon coalesces deltas per item for ~16–33 ms before sending (Alma: 32 ms, `SG/herdr/delta_coalesce.go:10-21`), never resends unchanged parts (pm 690) and never resends a whole reply per tool result (pm 709).
- **Backpressure**: each subscription has a bounded outbound queue. If it overflows, the daemon drops that subscription and sends `resync {topic}`; the client resubscribes and gets a snapshot. The daemon never blocks an adapter on a slow UI.

### 5.5 Commands
- `cmd {cmd_id, op, args}` → `ack {cmd_id, ok|err, result}`. `cmd_id` is a client UUID; the daemon dedupes on it (it is the ledger's idempotency key), so the client may resend after a reconnect (pm 536, 751, 268). The composer shows a pending bubble keyed by `cmd_id` until `item.add` carrying `client_cmd_id` arrives (pm 364, 629). The user's unsent messages live in a small on-disk outbox in the UI until acked (pm 284).
- Approvals and questions: `approval.answer {approval_id, decision, reason?, cmd_id}`; the id covers the exact command/diff shown; `conflict` if it was already answered or changed (pm 653). First answer wins across clients; others see the resolution event.
- Errors say which hop failed: carrier, daemon, adapter, harness (Alma `remote_client.go:37-55`, pm 477).

### 5.6 Terminal channel
- `term.attach {thread, cols, rows, cell_w, cell_h, theme}` opens a channel. lumid owns the PTY and a headless `terminal.Terminal` per PTY, and one `Mirror` per attached client; it sends `Frame()` output when the channel has credit (state, not history, so slow clients get coalesced frames).
- UI side: `terminal.New(Options{Conn: ch, ResizeByConn: true})` where `ch` implements `Read/Write/Close` + `ResizePixels` + `UseTheme`, safe for concurrent use. Resize: the view asks via `ResizePixels` → control message → daemon resizes the PTY and its terminal → in-band "resized to c×r" marker → UI calls `term.Resize` before frames of the new size.
- Multi-viewer policy: one **controller** (the client that last typed or focused it) sets the size; other viewers follow its size, scaled or cropped. Not Alma's smallest-grid rule.
- Exit code, cwd and program status travel as thread events, not through the Conn (Conn reports exit 0).
- Fallback if linking the terminal into lumid fails the spike: raw bytes + daemon-side ring buffer with replay, accepting mis-renders on reattach; or reattach via Claude Code's own redraw after a resize nudge (inference).
- Daemon-side PTY: copy MyGo's MIT `internal/pty` ConPTY code, or let the headless `terminal.Terminal` spawn the process itself with `Command` (to check: process-tree kill, job objects, env control).

### 5.7 Files, blobs, paths
- Paths are opaque strings in the host's style (`host.path_style` from hello); the UI never opens them locally unless the host is local. `fs.read {path, offset, max}` returns bounded chunks (Alma: 4 MiB ranges, 512 MiB cap, `SG/herdr/machine_files.go:27-38`). Diffs arrive as data in tool items; the UI does not read the working tree.
- Attachments go up as content-addressed blobs on a blob channel (resumable, temp file then rename); transcript items reference them by hash. Large tool outputs are blobs too, with a preview in the item.
- Normalise WSL vs Windows paths at the daemon (pm 674).

### 5.8 UI-side model
- The client goroutine decodes, then **batches**: it posts one closure per batch to the main thread (`c.Post` or `Window.Update`), flushing when its input is drained or every ~8 ms. The main thread only reconciles into stores. Nothing that reads disk or network runs on the main thread (pm 623, 690).
- `index` → `ui.NewStore(Index{Threads []ThreadSummary, Inbox []Need})`, applied with `ui.Reconcile` by id; keep `ThreadSummary` flat (no pointers or slices) so a row's store compares with `==` (`retained-ui.md:221-316`).
- `ThreadVM` per subscribed thread: `items *ui.Signal[[]ItemKey]` (keys only) + per-item VMs with their own signals (status, text, collapsed). Live text in a `strings.Builder`, one `Set(b.String())` per batch. LRU of ~8–12 VMs (Alma: 12); a thread not visible in any pane is unsubscribed after a grace period.
- Off-screen threads stream nothing to the UI except their `index` summary.

### 5.9 Pane model
- `Layout = Split{axis, ratio *ui.Signal[float32], a, b Layout} | Pane{id, view: transcript|terminal|diff, thread: ThreadRef}`, rendered with nested `ui.Split`, one small `ui.DynamicOn(layoutVersion, …)` at the root; panes hidden with `Hidden()` rather than unmounted when switching views.
- Each `Pane` holds its own `ThreadVM` pointer and focus scope (`FocusGroup`); a `focusedPane` signal drives `FocusBind`. **No global "current thread"** (pm 558, 745).
- Layout persists per client device (local file keyed by `daemon_id`), written coalesced and atomically (pm 434), not in the daemon: different screens want different layouts.
- v1: up to 4 panes by splitting (shortcut or drag a sidebar row onto a pane edge), no tabs inside panes, no tear-out windows.

### 5.10 What to virtualise
| Surface | Widget | Notes |
|---|---|---|
| Thread list (thousands) | `ui.List` with `Header` sections ("Needs you", pinned, active, recent) | Not `ui.Sidebar`; volatile fields (status, unread) as per-row signals |
| Transcript (any length) | `ui.List`, `EstimatedRowHeight`, `FollowEnd`, `Keep(live row)`, `HoldPlace` on expand | Older pages on scroll-up; heterogeneous rows: message, tool call, diff summary, approval card, inter-thread message |
| Tool output | Collapsed by default (`CollapsibleBase`, built only when open); live tail capped; 32-line text chunks | Full output in a read-only editor (line-virtualised) or a blob download |
| Diffs | Summary row (file, ±counts); `DiffView` with `FitContent` only when expanded | Large ones open in a pane |
| Palette, @-mention results | `ui/command` / `List` with `KeepFocus` | Items from the index store |
| Terminal scrollback | The widget | 10 MB default; history lazily via `PrependHistory` |
| Needs-you inbox | `List` | Usually short, but can spike |

### 5.11 Build order and gates
1. Protocol spec + `client` package + a fake daemon that replays recorded event logs. Tests: kill the carrier mid-stream; gap → resync; duplicate `cmd_id`; slow consumer → `resync`; SSH stdio and wss carriers in CI. Remote is in this step, not later.
2. Window skeleton: thread list (List + sections) + one transcript pane (streaming markdown, collapsed tool calls) + composer (TextArea, IME) + inline approval/question cards + needs-you section. This alone passes harness-design §11 items 1–3.
3. **Perf gates with `ui.Tester.Stats`** (judgment numbers): opening a 30k-item thread mounts only visible rows (Made ≈ visible) and its first frame stays under ~50 ms; 20 threads streaming 50 deltas/s each cost < 2 ms main-thread time per frame; 5k-thread list scrolls with Painted ≈ rows in view; `Untracked()` empty.
4. Terminal attach via Mirror (spike first: headless terminal in lumid), local and over SSH.
5. Splits (2–4 panes), keymap, palette.
6. Diff viewer, @-mentions, OS notifications (click-to-focus), taskbar badge.
7. Only if wanted: wasm web client (no terminal, no notifications) served by lumid; phone later.

---------------------------------------------------------------------------------------------------
## 6. Not verified
- Anything at run time: frame times on Windows, IMM32 with Chinese IMEs, D3D11 on this machine, libghostty-vt size.
- Whether a headless `terminal.Terminal` + `Mirror` runs inside a non-GUI process (lumid) on Windows and on a GUI-less Linux server.
- Markdown cost per token for long messages (benchmarks exist, `M/ui/markdown/bench_test.go:22-56`, no recorded numbers); per-instance DiffView cost.
- Claude Code's TUI over Mirror at WAN latency (query replies answered by the daemon terminal should make it fine — inference).
- Whether `coder/websocket`'s wasm build is enough for a browser client (inference).
- Alma's run-time behaviour of everything above; its 784 postmortems were sampled (~80 read for this note).

---------------------------------------------------------------------------------------------------
## Implications for Lumi

1. **Use MyGo 1.0, not Alma's lessons about frame cost.** The retained engine removes the root cause of Alma's whole-window rebuilds; `List` now has follow-end, hold-place, sticky headers and anchoring upstream. Pin a beta tag (beta.18 read here), track releases, keep patches small and upstreamable.
2. **Remote is the default architecture**: the UI talks only to lumid, over one framed protocol on three carriers (AF_UNIX, SSH stdio, wss). Local is the zero-latency case. Qualified ids (`daemon/thread`) from day one.
3. **Protocol**: topics with per-topic seq, snapshot-or-replay on subscribe, resubscribe on any gap, offset-addressed streaming text outside the durable seq, bounded queues that degrade to `resync`, idempotent commands keyed by client id, approvals whose id covers the command.
4. **Terminal**: the daemon keeps the authoritative terminal and sends `Mirror` frames; the UI uses `Conn` + `ResizePixels` + `UseTheme` + `ResizeByConn`. Spike this before committing; fallback is raw bytes with replay.
5. **Threading rule**: one client goroutine decodes and batches; one `Post` per batch; the main thread only reconciles stores. No I/O on the main thread.
6. **Pane model owns its state**; no global current thread. Two-way `Split` nesting is enough for v1; docking is not needed.
7. **Virtualise** the thread list (List, not Sidebar), every transcript, tool output and diffs (summary first, viewer on demand).
8. **Windows-first gaps to plan for**: no notification actions (in-app inbox instead), IMM32-only IME (test early), no PowerShell lexer, bundle `ghostty-vt.dll`.
9. **Don't copy Alma's**: pixel parity as acceptance criterion, many WebSockets per feature, unauthenticated loopback API, pairing code = full API, smallest-grid resize, unbounded terminal queues, polling remote files.
10. **Do copy Alma's**: herdr's snapshot + seq delta + redial, client message ids with server dedupe, decode off the UI thread, stall watchdog, connection pill with grace period, errors that name the failing hop, SSH stdio helper that opens no ports.
