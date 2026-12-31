# Arc browser and ArcMD: design philosophy notes for Lumi

Read on 2026-12-29. Both are **references only**. Nothing here suggests adopting or copying either product.

- **ArcMD**: cloned to `C:\git\agent\ArcMD` at HEAD `247ca71` (2026-12-29). The repo has 495 commits since `init 0.0.1` on 2026-11-09, about 659k lines of Go (253k of them tests), MIT licence. I read the code and did not build or run it.
- **Arc**: primary sources only. These are The Browser Company's Substack (fetched through its post API), the live Arc Help Center (only the "Arc Sunset" section survives), and **Wayback snapshots** of help-centre articles that were removed after the sunset. Each snapshot URL below gives its capture date. Built-in web search failed with a tool error, so every source was fetched directly.
- Tags: **[doc]** means a primary source (a TBC post, the help centre, or ArcMD's own docs). **[source]** means I read code. **[judgment]** means my own opinion, which you can overrule.
- Path shorthand: `A/` = `C:\git\agent\ArcMD\`. Line numbers refer to `247ca71`.

---

## 1. Timeline (Arc / The Browser Company)

| Date | Event | Source |
|---|---|---|
| 2022-06-07 | "Optimizing For Feelings" manifesto | https://browsercompany.substack.com/p/optimizing-for-feelings |
| 2023-06-01 → 2023-08-24 | Today-tab syncing across windows removed, then restored ("Never lose a tab") | https://browsercompany.substack.com/p/there-and-back-again-the-product |
| ≤ 2023-10-03 | Arc Max page exists (first Wayback capture) | `web.archive.org/cdx?url=arc.net/max` |
| 2024-01 | "Act II" video and the "Arc Explore" prototype (dated by the 2025 letter) | letter below |
| ≤ 2024-01-29 | Arc Search launch post (first capture) | https://arc.net/blog/arc-search |
| summer 2024 | "pushed the boundaries of whether this truly was Arc 2.0" | letter below |
| ≤ 2024-11-27 | diabrowser.com exists (first capture) | Wayback CDX |
| 2025-05-26 | **"Letter to Arc members 2025"** (Josh Miller, signed April 2025) | https://browsercompany.substack.com/p/letter-to-arc-members-2025 |
| 2025-06-17 | **"The strategy behind Dia's design"** (Charlie Deets) | https://browsercompany.substack.com/p/the-strategy-behind-dias-design |
| 2025-09-04 | Atlassian agrees to acquire TBC (no price given in the post) | https://www.atlassian.com/blog/announcements/atlassian-acquires-the-browser-company |
| 2026-08-05 | Dia ships swipeable Profiles (Dia's replacement for Spaces) | https://browsercompany.substack.com/p/designer-roundtable-building-swipeable |
| 2026-10-22 | Arc sunset announced; no new accounts | Sunset key dates (below) |
| 2026-11-23 / 12-03 | AI features turned off in Arc Search, then in desktop Arc | same |
| 2026-11-24 | "Notes from the Belly of the Whale" | https://browsercompany.substack.com/p/notes-from-the-belly-of-the-whale |
| **2026-12-22** | **Arc stops working**; accounts deactivated; arc.net becomes a "Thank you for using Arc" page | https://resources.arc.net/hc/en-us/articles/44412972248471-Arc-Sunset-Key-Dates-and-What-to-Expect |

## 2. Arc features: how each worked, and what Dia did with it

The "In Dia" column comes from the official sunset FAQ: https://resources.arc.net/hc/en-us/articles/44413577819159-Arc-Sunset-Frequently-Asked-Questions **[doc]**. It is the best evidence of which ideas the team itself thought were worth keeping.

| Feature | How it worked [doc] | In Dia |
|---|---|---|
| **Sidebar instead of a tab strip** | Vertical, titled tabs. Favorites at the top, then the Space title, Pinned, a horizontal line, and Today (unpinned) tabs. | Kept, but as **one of two layouts**: top bar or sidebar. Importing from Arc switches Dia to the sidebar. |
| **Pinned tabs** | Saved to a Space, above the line, and "never Auto Archive". Described as a "cross between an App and a Bookmark". Off-site links open in Peek, so the pinned tab stays "contained". "Reset" returns the tab to its pinned URL. Pin with ⌘D or by dragging across the line. ([wb 2025-12-02](https://web.archive.org/web/20251202041552/https://resources.arc.net/hc/en-us/articles/19231060187159-Pinned-Tabs-Tabs-you-want-to-stick-around)) | Same |
| **Favorites** | Pinned tabs shared by every Space, shown as up to 12 icons at the very top ([wb 2025-11-27](https://web.archive.org/web/20251127144444/https://resources.arc.net/hc/en-us/articles/19230755904151-Favorites-Top-Tabs-Across-Every-Space)) | Renamed: icon-only pinned tabs |
| **Today tabs + Auto Archive** | "idle Unpinned Tabs archive every 12 hours" by default. "Viewing or clicking on a tab will always reset the timer". The timing can be set per Profile. **"Auto Archive can't be disabled."** The help page needed a section of coping tips: "This can be a little tough to get used to at first". Restore from the Archive with ⌘T → "View Archive". ([wb 2025-11-27](https://web.archive.org/web/20251127231753/https://resources.arc.net/hc/en-us/articles/19228855311127-Auto-Archive-Clean-as-you-go)) | **"Tidy Tabs": off by default.** When enabled it moves inactive tabs to Recently Closed once a day. |
| **Spaces** | "distinct browsing areas", each with its own Pinned and Unpinned sections, theme and icon. Switch with a two-finger swipe, Ctrl-1…9, or the Command Bar. Commonest setup: Work and Personal. ([wb 2025-11-28](https://web.archive.org/web/20251128111324/https://resources.arc.net/hc/en-us/articles/19228064149143-Spaces-Distinct-Browsing-Areas)) | Merged into **Profiles** (each Profile has its own tabs; swipe between them) |
| **Profiles** | Container for logins, cookies, history and archive timing, attached to one or more Spaces ([wb 2025-12-03](https://web.archive.org/web/20251203220635/https://resources.arc.net/hc/en-us/articles/19227964556183-Profiles-Separate-Work-Personal-Browsing)) | Profiles absorb Spaces: two concepts became one |
| **Folders** | User-created groups of pinned tabs | Renamed "Pinned Tab Groups" |
| **Live Folders** | Sidebar folder filled from outside, e.g. GitHub PRs created automatically ([wb 2026-04-02](https://web.archive.org/web/20260402162621/https://resources.arc.net/hc/en-us/articles/22731612065815-Automatic-GitHub-Live-Folders)) | Renamed "Live Groups" |
| **Command Bar** | ⌘T is both **"New tab"** and the Command Bar. It searches tabs, Spaces and history and runs every command: "View Archive", "Pin Tab", "Add Right Split", "Clear archive"… ([shortcuts, wb 2025-12-02](https://web.archive.org/web/20251202071112/https://resources.arc.net/hc/en-us/articles/20595231349911-Keyboard-Shortcuts)) | Kept; it can also send what you type to Chat |
| **Tab Switcher** | Ctrl-Tab cycles the 5 most recently used tabs | Same |
| **Peek** | A link clicked in a pinned or favourite tab opens in an overlay. ⌘O expands it to a tab, a button turns it into a split, and clicking outside closes it. ([wb 2025-12-21](https://web.archive.org/web/20251221235916/https://resources.arc.net/hc/en-us/articles/19335302900887-Peek-Preview-Sites-From-Pinned-Tabs)) | Kept, works differently: Shift-click opens Peek "just like Arc", and links in icon-only pinned tabs open in Peek too |
| **Split View** | Side by side or stacked. **"it becomes its own new tab in the sidebar that you can come back to later"**. Ctrl-Shift-+/- adds or closes a split; Ctrl-Shift-1, -2, … focuses the first, second, … split. ([wb 2025-12-04](https://web.archive.org/web/20251204145708/https://resources.arc.net/hc/en-us/articles/19335393146775-Split-View-View-Multiple-Tabs-at-Once)) | Same |
| **Little Arc** | Small window for links opened from other apps, or ⌘⌥N from anywhere. "Open In" or ⌘O moves it into the sidebar. **Auto-archives after 6 h**, and it can be turned off. ([wb 2025-12-08](https://web.archive.org/web/20251208133126/https://resources.arc.net/hc/en-us/articles/19235387524503-Little-Arc-Quick-Lookups-Instant-Triaging)) | **Dropped** |
| **Previews** (hover) | Hovering a pinned Gmail, Calendar, GitHub or Linear tab shows a live mini view ([wb 2025-12-23](https://web.archive.org/web/20251223131449/https://resources.arc.net/hc/en-us/articles/19335284431639-Previews-Glance-Top-Sites)) | Not listed. Calendar Preview on Hover had 0.4 % usage (§3). |
| **Boosts** | Per-site CSS, colour and font remixing, plus "Zap" to remove page elements ([wb 2026-03-01](https://web.archive.org/web/20260301173340/https://resources.arc.net/hc/en-us/articles/19212718608151-Boosts-Customize-Any-Website)) | **Dropped** |
| **Easels** / Notes | Whiteboards built from captures. Arc Notes was "phased out" even before the sunset (help article slug `...Phasing-Out-Arc-Notes`). ([wb 2025-12-15](https://web.archive.org/web/20251215214722/https://resources.arc.net/hc/en-us/articles/19231142050071-Easels-Capture-Create)) | **Dropped** |
| **Library** | Media, Downloads, Easels, Spaces, Archived Tabs ([wb 2026-04-09](https://web.archive.org/web/20260409042348/https://resources.arc.net/hc/en-us/articles/19230634389911-Library-A-home-for-your-downloads-archived-tabs-easels-and-more)) | Not listed |
| **Air Traffic Control** | Rules that route incoming links to a Space ("URL contains / is equal to") ([wb 2026-01-28](https://web.archive.org/web/20260128150740/https://resources.arc.net/hc/en-us/articles/22932014625431-Air-Traffic-Control-Automate-Your-Link-Routing)) | Renamed "Link Rules" (simpler) |
| **Arc Max** (AI) | 5-second hover summaries, Tidy Tab Titles (renames a tab when you pin it), Tidy Tabs (auto-sorts Today tabs once there are more than 6), ChatGPT in the Command Bar, Instant Links. Described as "experimental and free". ([wb 2026-01-02](https://web.archive.org/web/20260102042900/https://resources.arc.net/hc/en-us/articles/19335160678679-Arc-Max-Boost-Your-Browsing-with-AI)) | Instant Links and TypeTravel dropped. AI moved into Chat. |

**Pattern [judgment]:** what survived was **navigation and containment**: sidebar, pinned, profiles as contexts, the command bar, the MRU switcher, Peek and Split. What died was **creation and customisation surfaces**: Boosts, Easels, Notes and Little Arc. Auto-archive survived only as an **opt-in, gentler** feature.

## 3. Why Arc stopped: TBC in its own words

From the 2025 letter **[doc]** (quotes are verbatim):

- **Novelty tax:** "for most people, Arc was simply too different, with too many new things to learn, for too little reward."
- **Retention shape:** "D1 retention was strong — those who stuck around after a few days were fanatics — but our metrics were more like a highly specialized professional tool (like a video editor) than a mass-market consumer product".
- **No cohesion:** "Arc lacked cohesion — in both its core features and core value. It was experimental, that was part of its charm, but also its complexity."
- **Usage data:** "Only 5.52% of DAUs use more than one Space regularly. Only 4.17% use Live Folders (including GitHub Live Folders). It's 0.4% for one of our favorite features, Calendar Preview on Hover." For contrast, Dia's chat-with-tabs is used by 40 % and personalization by 37 %.
- **Denial:** "I would've stopped working on Arc a year earlier. Everything we ended up concluding … we had already seen in the data. We just didn't want to admit it."
- **Bloat:** "Arc was bloated. We built too much, too quickly." Dia dropped TCA and SwiftUI for speed.
- **What users wanted:** "most people haven't even noticed that we stopped actively building new features — which says something about what most people want from Arc (stability not more stuff to learn)."
- **Saxophone and piano:** Scott Forstall said Arc "felt like a saxophone — powerful but hard to learn … make it a piano". Dia's response: "hide complexity behind familiar interfaces."
- "Our tabs aren't expendable, they are our core context."

**Official reason for the 2026 sunset:** "Keeping a browser safe and secure has become harder and harder in the age of AI, and we could no longer keep Arc as safe and secure as it needs to be." (Sunset key dates page) **[doc]**

**The 2023 reversal memo** ("There and back again") **[doc]**:
- They removed Today-tab syncing across windows because it was the top complaint from new members and drove Day-1 churn. They restored it 2.5 months later because the change "violated an important value of ours: **Never lose a tab**" and weakened Spaces and Pins.
- The memo also names the flaw in the old model: "Two instances of the same tab could diverge … data loss was likely." Its verdict: "synced tabs was not perfect, but it was easy to understand. It made Arc feel smaller."
- It sets the trade-off: "familiarity isn't that interesting if we're not solving anything new."

**Dia's design principles** (2025-06-17 post) **[doc]**:
- **The "Tuesday morning" test:** "allow anyone to switch to Dia at 10am on a Tuesday morning."
- **Familiar, but elevated:** add craft only where it gives value "above and beyond what a user is expecting".
- **One way per task:** "there should be a single obvious way to accomplish any task" (no duplicate UI).
- **A novelty budget:** "Every product has a novelty budget… In Dia we spend our novelty budget on our Chat features."
- **Controls appear on intent:** the bookmark and site-settings buttons show only on hover. The profile selector shows only "if you are actively using a profile … leaning into the polarized user needs."
- **@-mentions:** "@" references tabs and history as context. It is "the same experience as tagging an entity on social media".
- **No update banners:** updates install while the app is backgrounded.

**Where TBC started** (2022 manifesto) **[doc]**: "we decided that we didn't want to optimize for numbers at all. We wanted to optimize for feelings"; "cede control to the individual". In 2026 they wrote: "People loved Arc, mostly for how it made them feel." **[judgment]** The 2025 letter is in effect a correction: they loved how Arc felt, and the data on what people actually used was what they ignored.

## 4. ArcMD

### 4.1 What it is
- A local, native **Markdown/rich-text editor built in Go on MyGo** (`mygo v1.0.0-beta.14`, Go 1.27.5; `A/go.mod:3,9`). Its interaction and character follow Arc and Zen: "竖向侧边栏、多 Space、命令栏、内容卡片、安静克制" (vertical sidebar, several Spaces, a command bar, content cards, quiet restraint). `A/AGENTS.md:3`.
- It is pure Go and native UI: no webview, no cgo.
- Built-in features include read-only Space Q&A, Git, cloud sync through a plugin, databases, whiteboards and mind maps. That scope is far beyond Arc's and is not relevant here.
- **Stated motive** (`A/docs/images/readme/intro-en.svg`): "When Arc entered maintenance mode, we couldn't let go of its vertical sidebar, vibrant Spaces, effortless Favorites, and calm breathing canvas — so we carried that craft into local Markdown with pure Go and Native UI."
- **Method:** it ports *measured* Arc metrics from **Cra** (github.com/VictorKildahl/cra, MIT), which is a measurement of Arc 1.170/1.171. Examples: favorites `A/AGENTS.md:119`, folder preview `A/internal/app/preview.go:27-34`, space pager `A/internal/app/spaceswitch.go:15`. Exact numbers are written into the contributor spec.

### 4.2 Stated design principles (`A/AGENTS.md:104-327`)
- **Quiet:** "少边框、少分隔线，层级靠留白和透明度" (few borders, few dividers; hierarchy comes from whitespace and opacity) (`:274`).
- **One style:** a single style for menus, modals and buttons (issue #140, `:107-112`). Colours come only from the theme (`theme.go` is the only token entry point, `:106`). Menu highlights are neutral grey and do not follow the Space colour.
- **Keyboard first:** "每个功能都要能从命令栏（⌘K）触达" (every feature must be reachable from the ⌘K command bar). Shortcuts appear in tooltips and can be remapped; new shortcuts must go into `bindings`, not be hard-coded (`:276`, `:324`).
- **Complete states:** every empty or failed state has its own UI, and **text accompanies colour** for accessibility. All motion goes through `Animate`, which respects reduced motion (`:326`).
- **Few, real settings:** the "⋯" menu holds exactly 10 top-level entries. "只放真实存在的设置，不做占位开关" (only settings that actually exist; no placeholder switches) (`:190`).
- **Motion vocabulary:** list moves use 0.22 s with cubic-bezier(0.2,0.9,0.25,1). Menu highlights take 80–120 ms. Springs are critically damped (`:110`, `:130`).

### 4.3 Layout and interaction model **[doc+source]**
- **Sidebar, top to bottom** (`:117`):
  - Favorites: global icon tiles.
  - Space header, with a "+" and a "•••" menu that appears on hover.
  - Pinned: per Space.
  - A hairline divider, shown only when there is content below it.
  - The folder tree: Arc's "Today".
  - A dashed "+ New document" slot.
  - A bottom bar with the Library button, Space icons and "+".
  - Three row densities: 28, 32 and 40 DIP (`:120`). The list is virtualised above 160 rows (`A/internal/app/sidebar.go:36`).
- **Pinned items stay loaded:** a pinned document, once shown, keeps its editor (caret, scroll, undo). A "−" button does "Close and keep pinned", and a closed pinned row is **dimmed**, "as Zen shows an unloaded tab" (`A/internal/app/opendocs.go:15-31`).
- **Visibility and residency are separate axes.** This is the most transferable idea here.
- **Collapsed folders still show the open child:** a collapsed folder that contains the open document keeps that row visible one level in (Arc's FolderPeek) (`A/internal/app/sidebar.go:1960-1963`; `:122`).
- **Hover preview:**
  - Resting **450 ms** on a collapsed folder opens a 240-wide card beside the sidebar. It lists every document inside, newest first, with "modified N h ago", under a search field that *already has keyboard focus*. ↑↓/↩ pick, Esc closes.
  - Resting on a document shows a scaled-down live thumbnail.
  - No previews appear while dragging or renaming. (`A/internal/app/preview.go:27-64`; `:123`)
- **Each Space remembers what it last showed** (`spaceSession`, `A/internal/app/app.go:91-99`). Opening a favourite never switches Space.
- **Space switching:** a 1:1 swipe pager with rubber-banding and velocity-based settling; the chrome tint blends between Spaces. Ctrl-1…9 and ⌥⌘←/→ also switch (`:124`).
- **Library is a mode of the sidebar, not a window:** it animates wider, Esc exits, and it has three pages: Spaces, Plugins and **Recently Deleted**. Recently Deleted is redrawn from Arc's archive page: searchable, grouped by "Today / Yesterday / date", click to restore, 30-day expiry (`:125-128`).
- **Split:**
  - Up to 4 panes per Space, each with its own editor, caret, undo and history.
  - **"A document already visible is focused instead of receiving a second writer."**
  - Opening an unrelated document suspends the group; its sidebar row restores it. The layout persists in `spaces.json`; undo history stays in memory. (`A/docs/architecture.md:74-99`; `:132`)
- **Command bar** (`:275`, `A/internal/app/palette.go`):
  - An empty query shows the 4 most recent documents (`recentLimit = 4`, `:1076`) and then 5 recent commands.
  - Typing fuzzy-matches documents in every Space, commands and full-text content. Full-text hits open with Find already active.
  - **Destructive commands are red and need a second Enter** (`palette.go:49-50`).
  - At most 9 named results (`:29`). It opens with no disk access on frame 0, because the index is cached on disk.
- **Undo toast** after moves and trash: 6 s, paused while the pointer hovers (`A/internal/app/undo.go:15`; `:203`).
- **Other patterns:**
  - Multi-select drags the whole group as a stack with a count (`:130`).
  - Rows are dragged across the divider to pin them, and onto a Space icon to move them (`:131`).
  - A narrow window (< 900) auto-collapses the sidebar into an edge-hover overlay (`:207`).
  - Focus mode hides all chrome.
  - A modal 8-step first-run tour (`:273`).

### 4.4 Engineering choices that matter for Lumi
- **The domain never imports the UI:** "The domain packages never import MyGo, so they test without a window and serve both the GUI, the CLI … the stdio MCP server". When the window is open, CLI and MCP talk to it over **loopback IPC with a Bearer token**. When it is closed, they "fall back to headless disk operations" (`A/docs/architecture.md:26-30`). Lumi's lumid/UI split follows the same idea.
- **Performance is a feature:** there is a benchmark harness and published per-operation budgets (body typing at 0.107 ms CPU scene P50 on a 1M-character document; `A/README.en.md`, `A/docs/performance.md`).
- **ACP is borrowed from Alma:** the ACP agent client added today (`0f8ef9e`) is "adapted from github.com/yetone/alma" (`A/internal/acp/presets.go:1`). ArcMD's agent layer is therefore Alma lineage, which is **not** a model for Lumi's adapters **[judgment]**.
- **Cost of the giant spec [judgment]:** `AGENTS.md` is **174 KB**, a pixel-level spec read by every coding agent. It buys consistent taste at a large per-session context cost. A better split for Lumi: short principles in the agent file, numbers as named constants in code.

### 4.5 What ArcMD *did not* take from Arc
- There is no auto-archive. "Today" is just the folder tree, because files are durable.
- There is no Little Arc, Boosts or Easels-as-browser-feature.
- It has no link-level Peek; it uses hover previews instead.
- **[judgment]** ArcMD is a *document* app, so Arc's ephemeral-tab machinery does not fit it. Lumi is closer to Arc than ArcMD is: agent threads are mostly short-lived like Today tabs, with a few long-lived ones like Pinned tabs.

## 5. Mapping to Lumi (all [judgment])

| Arc / ArcMD idea | Transfer? | Lumi form |
|---|---|---|
| Sidebar of titled items instead of tabs | **Yes** | The thread tree is the primary navigation; there is no tab strip. Dia launched with a top bar and later brought the sidebar back as an option. Its 2025 design post put "sidebar tabs" high on the priority list, and importing from Arc switches Dia to the sidebar. |
| Pinned above a line, Today below | **Yes** | "Needs you" sits on top always (already decided). Below it, **Pinned** threads. Then a hairline, then the active thread tree. Dragging a row across the line pins it. Ctrl-1…9 jumps to pinned thread N. |
| Favorites as a separate tier | **No** | Without Spaces, Favorites and Pinned are the same thing. Keep Pinned only ("single obvious way"). |
| Auto-archive of idle items | **Yes, adapted** | Threads are ephemeral, so this fits Lumi better than ArcMD. Learn from Arc's pain and Dia's retreat. Details in §6 item 3. |
| Visibility vs residency (ArcMD pinned-stays-loaded; Zen dims unloaded rows) | **Yes** | Being in the list is separate from having a live harness process. Release idle processes and show the row dimmed; opening it resumes with `--resume` or `thread/resume`. This matches "no PTY keep-alive in v1". |
| Spaces | **No** | A Space is the rejected "Project" under another name, and only 5.52 % of Arc DAUs used more than one. The most you could add is a **derived** filter by working directory, shown only when threads span more than one directory (Dia's "show it only to people who use it"). No themes, icons or swiping. |
| Profiles as environment containers | **Already have** | Harness instances (env and credentials per thread) play this role. Dia merged Spaces into Profiles; Lumi should keep the instance as the only container. |
| Folders and manual grouping | **No** | `parent` already provides the tree. Manual folders would be a second organising concept. |
| Live Folders (externally filled) | **No** (4.17 %) | The only computed section should be "Needs you", which reflects *your obligations*, not an integration feed. |
| Collapsed parent still shows the open child (FolderPeek) | **Yes** | A collapsed orchestrator keeps visible any child that needs you, is waiting on you, or is the open view. Its row shows a count such as "3 running · 1 waiting". |
| Peek | **Yes** | Clicking a thread reference in a transcript opens an overlay with the live tail. The reference can be a spawn result, an @-mention or an incoming agent message. Esc closes, Expand opens it, Split opens it side by side. The orchestrator stays the main view, as a pinned tab stays "contained". |
| Hover previews | **Convenience only** | After about 450 ms on a row, show a card: status, who it waits on, last assistant sentence, a pending approval. **Never hover-only for anything critical** (0.4 % used Calendar Preview). No LLM summary on hover: the last message costs nothing. |
| Split View | **Yes** | 2–4 panes, each with its own composer. **One thread, one pane**: re-selecting a thread focuses its existing pane (ArcMD's rule; Arc's diverging-tab data loss). A split is a remembered layout, not a sidebar entity, so it adds no concept. |
| Command Bar = new + find | **Yes, high value** | Ctrl-K/Ctrl-T. An empty query shows recent threads and recent commands. Typing matches threads (title, directory, content) and commands, and the last row is "New thread: ⟨text⟩" using the current instance and directory. Destructive commands (stop a thread tree) are red and need a second Enter. Every action is reachable from here. |
| Tab Switcher (Ctrl-Tab MRU) | **Yes** | Cheap, and kept in Dia |
| @-mention as context (Dia) | **Already have** | `@` grants access to the referenced thread. Make the grant **visible** as a chip ("A can read/write B"), because here @ grants rights, not just context. |
| Little Arc | **Partly** | Its idea, a throwaway context that stays out of the sidebar until promoted, is exactly **side chat** (`side_of`). Build it as a panel attached to the parent, not a separate OS window (Dia dropped Little Arc). "Promote" turns it into an ordinary child. Side chats auto-archive sooner, as Little Arc did (6 h vs 12 h). A global quick-thread hotkey is P2 at most. |
| Air Traffic Control | **No** | Schedules and webhooks that target threads already cover routing. No rule engine. |
| Boosts, Easels, Notes, Library-as-media-store | **No** | Dia dropped them, and they echo the existing "no whiteboard" decision |
| Arc Max (tidy titles, auto-organise) | **Minimal** | Use the harness's own title or the first prompt. Spend no extra model calls by default. Do not auto-reorganise the tree. |
| Per-Space gradient themes, vibrant colour | **No** | The only colour codes are harness-instance colour and "needs you". The UI should be "quiet" in ArcMD's sense. |
| Craft and motion | **Some** | Use ArcMD's restrained vocabulary (80–220 ms, critically damped, reduced motion respected). **Never animate streaming tokens or every status tick**: an agent UI updates constantly, so calm here means coalescing updates. |
| "Never lose a tab" | **Yes, as a value** | "Never lose a thread": archive hides but never deletes; closing the UI never stops agents (already decided); deletion is rare, explicit and done from the Archive. |
| Library as a sidebar mode | **Yes** | The Archive view, and possibly Schedules, open as a sidebar mode (Esc exits), searchable and grouped by date, click to restore. |
| Novelty tax and budget | **Yes, nuanced** | Lumi's user is the "professional tool" audience Arc's numbers described, so its novelty tax is lower than Arc's. Cohesion and bloat risks still apply. Spend novelty on what is genuinely new (inter-thread messages, waiting-on, @-grant, handoff). Everything else should look like the Claude and Codex apps ("10am Tuesday"). |

## 6. Implications for Lumi

1. **The sidebar has three tiers.** "Needs you" at the top (fixed), then Pinned, then a hairline, then the active thread tree. That is all; no Favorites, Spaces or folders. Rows carry a **text** status ("waiting on B", "running 4m", "done"), not just a coloured dot. The list is virtualised from the start.
2. **Keep "in the list" separate from "process alive."** Idle threads release their harness process and show dimmed; opening one resumes it. Pinned does not mean kept alive.
3. **Auto-archive is on, generous and reversible.**
   - Only threads that are idle can be archived: the turn has ended, no open requests point in either direction, no schedule is attached, the thread is not pinned, not open in a pane, and not viewed for N hours. Viewing resets the timer, as in Arc.
   - Any new turn or incoming message un-archives the thread.
   - Each sweep shows a toast: "Archived 7 idle threads · Undo".
   - The setting can be turned off; Arc's "can't be disabled" is the cautionary example.
   - Side chats get a shorter timer.
   - Archived threads stay searchable and @-referenceable, since the ledger is the source of truth.
4. **One command bar both creates and finds threads.** Ctrl-K/T: recent threads and commands when empty; matches plus "New thread: ⟨text⟩" while typing; double-Enter for destructive commands; every feature reachable. Add Ctrl-Tab MRU and Ctrl-1…9 for pinned threads.
5. **Use Peek instead of navigation.** Thread references in transcripts open as an overlay; Expand and Split are one key away. A ~450 ms hover card is a convenience and never the only place critical information appears.
6. **Split allows one writer per thread.** 2–4 panes with their own composers. Choosing a thread that is already visible focuses its pane. Splits are layouts, not saved entities.
7. **A collapsed parent never hides what needs you.** It shows children that need attention or are open, plus a "3 running · 1 waiting" summary.
8. **Side chat behaves like Little Arc, but as a panel.** It is hidden from the tree until promoted, archives fast, and does not get its own window.
9. **No Spaces.** If anything, add a derived directory filter that appears only when there is more than one directory. Harness instances remain the only container.
10. **Everything else gets a "single obvious way" plus a "novelty budget."** One primary path per action, plus the command bar. Familiar chat and approval UI. Novelty goes only into inter-thread visibility and handoff.
11. **The visual style is quiet and coalesced.** Hierarchy through whitespace and opacity; one style for menus, modals and buttons; colour only for harness instance and "needs you"; reduced motion respected; streaming updates batched per frame.
12. **Never lose a thread, and keep a cut list.** No hard delete outside the Archive. Arc's biggest regret was not cutting sooner ("we had already seen in the data"). After a month of real use, look at which features the user actually touches and delete the rest. Count usage locally; send no telemetry.
13. **Borrow carefully from ArcMD.** It is MIT and uses the same MyGo (beta.14), so its sidebar, virtualisation, drag-and-drop, glass menu and preview code are worth *reading* for MyGo techniques. Pin our own MyGo version rather than inheriting theirs. Do not follow ArcMD's ACP layer, which comes from Alma, or its 174 KB AGENTS.md style.

## 7. Reading and window surfaces in Lumi (2026-12-31)

The [Arc split view](https://jairusjoer.com/archive/aggregata/working-with-the-arc-browser/) shows how one continuous frame separates adjacent documents. In [this light theme](https://www.larevuegeek.com/articles/actualites-arc-browser-le-nouveau-navigateur-web-innovant-pour-macbook-debarque-en-version-1-0-article799), the selected sidebar entry has a lighter surface than its surroundings. The user's reference adds a useful detail. The field above that row looks slightly recessed.

ArcMD makes these distinctions explicit in its drawing code. The [document card](https://github.com/Ciao1019/ArcMD/blob/247ca71e92be4200ff4fce86f9f69617b38e5811/internal/app/view.go#L863-L879) uses a translucent one-pixel border and a short shadow (1 px offset, 4 px blur). The [selected sidebar row](https://github.com/Ciao1019/ArcMD/blob/247ca71e92be4200ff4fce86f9f69617b38e5811/internal/app/sidebar.go#L2334-L2346) gets a short shadow in light mode. Hover changes its fill.

Lumi uses this hierarchy at three distances. In the sidebar, hover darkens a row and selection raises it a little. Conversation panes sit on the same six-pixel strip of color, with a fine focus edge only when several panes are open. The strongest shadows belong to floating menus and dialogs. The initial pink and violet frame stays still when focus changes. Readers who identify each account by color can select “跟随实例”.

Reading tests exposed a separate constraint. An intact message ID and scroll offset can put a reader dozens of paragraphs behind after a font change. While the reader is away from the end, Lumi remembers a character near the top of a long record and measures it again after reflow. The transcript and independently scrolling command previews each track their own position. [Electron regression tests](../../app/tests/appearance.test.cjs) cover these cases, including a 640 × 400 window at 175% zoom.
