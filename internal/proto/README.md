# Lumi protocol 3

Both directions use the same byte stream. A frame begins with a big-endian
uint32 length (4 to 1048576 inclusive, excluding itself), then a big-endian
uint32 channel and the payload. Channel 0 carries UTF-8 JSON, one object per
frame. Channel 4294967295 carries image uploads. All other channels are reserved. Ignore unknown fields.

Send `{"t":"hello","protocol":[3,3],"client":"lumid-cli/0.1.0","device":"name"}`.
The range is inclusive. Expect `{"t":"welcome","protocol":3,"server":"0.1.0","machine":{"id":"…","name":"…","os":"…","arch":"…","home":"/home/me"}}`
or `{"t":"error","error":{"code":"protocol","message":"…","layer":"connection"}}` and EOF.
Use a stable device id for preferences. Answer `{"t":"ping"}` with `{"t":"pong"}`.
The server pings every 10 seconds. Either end closes after 30 seconds without
a frame. Show unknown status until reconnected.

`welcome.machine.home` is the host user's absolute home directory.
`config.get.home` names the separate Lumi data directory.
After connecting and whenever the layout changes, a desktop client sends
`{"t":"views","views":["thr_…","thr_…"]}`. This replaces the connection's
set of open threads, including offscreen and stowed panes. A floating
preview by itself does not add a view. There is no reply.
An empty list or a disconnect releases that connection's views.

## Commands

Send `{"t":"cmd","id":"unique","op":"thread.send","args":{"to":"thr_…","message":"hello"}}`.
Receive `{"t":"res","id":"unique","ok":true,"result":"msg_…"}` or `ok:false` and an
`error` object as above. Responses may arrive out of order. Match them by id.
For `thread.send`, pass `"steer":true` and the positive `turn` number from the
running thread to insert input at its next tool boundary. Missing or stale
turns queue input for a new turn. A retry keeps the original turn number.

Retry mutations with the same id and arguments within 24 hours. Subscriptions, `thread.page`, `thread.around`, `thread.userMessage`, `thread.preview`, `thread.search`, `search`, `caps.list`, `fs.directories`, `fs.search`,
`request.read`, `draft.get`, `prefs.get`, `status` and `config.get` bypass the command cache.

| op | args | result |
|---|---|---|
| status | {} | version, machine, connections, threads, instances, default |
| config.get | {} | public machine configuration and thread counts |
| config.set | configuration patch below | updated public configuration |
| thread.create | task or parts, optional harness (instance id), model, effort, permission, cwd, name | thread id |
| thread.fork | thread, optional mode, seq and expected for edit | new thread id |
| thread.promote | thread (a side chat), optional expected | true |
| thread.send | to, message or parts, optional steer with observed turn | message id |
| thread.retry | thread, message (pending user message id), expected (triage version) | true |
| thread.steer | thread, message (queued user message id), turn | true |
| thread.compact | thread, turn | true |
| thread.configure | thread, settings | true |
| thread.rename | thread, name | true |
| thread.pin | thread, pinned (boolean), order (integer), optional expected | triage version |
| thread.preview | thread | {user?, assistant?, activity?} |
| thread.archiveMany | items (1–512 distinct {thread, expected} entries) | true |
| thread.archive | thread, archived (boolean), optional expected | triage version |
| thread.snooze | thread, until (string), optional expected | triage version |
| thread.restoreTriage | items (1–512 {thread, expected, archived, pinned, order, snoozedUntil} entries) | {thread: triage version} of those restored |
| thread.page | thread, before, limit | first, seq, events |
| thread.around | thread, one of message, request or seq, limit | first, seq, anchor, events |
| thread.userMessage | thread, seq, mode (previous or next) | nearest user message sequence, or 0 |
| search | query, optional limit | conversations, query?, more? |
| thread.search | thread, query, optional cursor, limit | hits, count?, cursor? |
| thread.interrupt | thread, turn (the number observed in the snapshot or summary) | true |
| budget.reset | thread | true |
| thread.stop | thread, optional reason | true |
| request.read | request (full inbox id), optional offset in bytes | request with a detail fragment, next? |
| request.resolve | request (full inbox id), resolution {allow, message?, answers?} | true |
| caps.list | instance and cwd, or thread, optional kinds, server, name, offset, previewDir | items, partial?, next? |
| fs.directories | optional cwd, hidden, offset | path, separator, names, parent?, prefix?, roots?, more? |
| fs.search | cwd, query, optional limit | array of {path, type} |
| blob.put | name, size, sha256, then binary frames | id, path |
| draft.get | thread | {version, parts}, initially {"version":"","parts":[]} |
| draft.put | thread, version, parts | new version string, empty on clear |
| prefs.get | key | JSON value, initially null |
| prefs.put | key, value | true |

Request previews in the inbox and large events on the thread topic can carry
`truncated:true`. Read the live request with `request.read` before presenting
approval controls for abbreviated input. Start at offset zero and repeat with
the returned `next` until omitted. Concatenate `request.detail` from each page
in order. Each page carries the same local request id and metadata. Use the
full inbox id for `request.resolve`. A withdrawn request can no longer be read.

Each question has a required `id`. `resolution.answers` maps it to the answer.
Codex keeps native ids. Claude uses the zero-based index as a string.
The CLI can also supply top-level `answers` as an ordered string array.

On the thread topic, `request.resolved` identifies the original request by
`request.id`. Its optional `resolution` object contains `allow` (including
`false` for a denial), optional denial `message`, and question `answers`
keyed by question id, including answers submitted as an ordered array.
If the adapter reports no native decision, `resolution` is absent.
Treat the decision as unknown.

For a delegated question, `request.responders` lists the threads invited to
answer. An agent can answer with the MCP tool `thread_answer`. A user can
always submit an answer directly. The first accepted answer wins. The daemon
sets `resolution.by` to the answering thread id for delegated decisions and
ignores any client-supplied `by`. Permissions and secret fields stay with the
user. Secret answers are redacted in history.

`request.at` is when the bus received the request. Clients list the oldest first.

`request.async` denotes a nonblocking question. It survives session unload and
daemon restart. Its answer is queued durably and delivered as a new input.
Render the decision once using the receipt. Skip the corresponding user input
with `answerTo` or individual entries of kind `answer` in a delivery batch.

### Machine configuration

`config.get` returns `home` (the absolute Lumi data directory), `path` (the
configuration file), `version`, `default`, `wakeBudget`, `archiveAfterDays`,
`idleUnloadSeconds` and `instances`. Each entry has `id`, `harness`, `name`,
`color`, `configDir`, `defaults`, `disabledModels`, `firstLineTitle`, `titleModel`, `builtin` and
`threads`. Counts include archived and stopped threads. An empty color uses the harness color.

`config.set` takes the patch directly as `args`. Supply any of the following.

- `default` must identify an instance in the resulting configuration.
- `wakeBudget` is an integer from 1 to 1000. `archiveAfterDays` and
  `idleUnloadSeconds` are nonnegative integers. Zero disables the respective timer.
- `instance: {id?, harness, name, color, configDir, defaults?, disabledModels?, firstLineTitle?, titleModel?}` adds an instance with a
  unique name-derived id or edits an existing id. Colors use `#rrggbb`.
  Harnesses are `claude` and `codex`, plus `fake` on a test daemon.
  `defaults` is a template for new threads with optional `model`, `effort` and
  `permission`. Disable a model by listing its selectors in `disabledModels`.
  Select an enabled default model when using this list. Send an empty array
  to re-enable everything. Set `titleModel` to an enabled model for automatic
  titles. Omit it on edits to keep the existing choice. Send `titleModel:""`
  to follow `defaults.model` or the native default when unset. Set
  `firstLineTitle:true` to skip title requests.
- `remove` names an instance id. Built-ins and instances in use cannot be removed.
  To remove the default, choose a different default in the same patch.

Both replies omit launch options including `env`, `args` and `binary`. A
successful patch also sends `{"t":"status","topic":"index","gen":…,"data":{"version":…,"instances":[…],"default":…}}`
to index subscribers. This uses the public `status` shape below and does not
advance the ledger cursor. Obtain current status on every connection.

### Composer and settings

`status.instances` lists the available harness instances in id order, including
built-ins, as `{id, harness, name?, color?, defaults?, disabledModels?}`. `status.default` is the default
instance id. Launch arguments, environment and other private configuration
are never included.

People can supply a `parts` array in place of a task or message. Each element
has a `kind` and the fields below. The rendered text concatenates parts exactly
in order. Include any spaces required between chips as text.

| kind | fields | rendered text |
|---|---|---|
| text | text | unchanged |
| thread | id of an existing thread on this machine | thr_… |
| file, directory | path (absolute on this machine) | path in double quotes if it contains spaces |
| skill | name, path as listed | `$name` |
| tool | server, name | `server/name` |
| image | name, id from blob.put or its exact path | `[image: name]` |

At most one skill is allowed. It must be the first part after
blank text. The daemon resolves image ids to uploaded paths before committing.
The rendered message and the stored parts array each have a 256 KiB limit.
For user submissions, the `input` event carries the original parts with resolved
paths, plain `text` and message ids in `markers`. Use `sentAt` for the original
user send time, including time spent in the queue. Fall back to `at` for
events without it. Agent and Lumi inputs carry
each message in `delivered`. Agent tools accept text only. `steer:true`
requests steering during a running turn, including messages with images.
Claude sends image bytes as base64 content blocks, paths as text, skills
as `/name args` and MCP tools as `mcp__server__tool`. Other slash lines
are ordinary text. The receiving client may interpret them.

`thread.compact` asks the native client to compress context in an idle
conversation. Pass the observed nonzero turn number. The server rejects a
stale turn, open requests, active agents or pending deliveries. The action
has its own receipt and does not insert a user message.

`summary.queue` previews the next queued user message with `id`, `text`,
`count` and optional `steering`. Use `thread.steer` to change delivery of
that message during the observed turn. It rejects a stale message or turn
and never creates a second message.

If a thread fails with a pending user message, `thread.retry` restarts
delivery of that message. Supply the id from `pending` and the observed
`triageVersion` as `expected`. Lumi checks any uncertain delivery against
the native session before resubmitting the original message.

Each explicit agent send also creates a `sent` event in the sender's topic.
It has the message id in `item`, the recipient in `to` and the original `text`.
The recipient sees an entry in `delivered` when the message enters context.

`thread.fork` takes a source thread and an optional `mode`. The result has
the same agent instance, selected settings and working directory. The client
starts a native session on first input. This operation leaves files unchanged.

| Mode | Boundary | Result |
|---|---|---|
| `branch` (default) | successful `turn.completed` with a `forkPoint`, newest if `seq` omitted | independent conversation |
| `side` | same as branch, or the initial context if no completed turn exists | independent conversation attached to its source through `sideOf` |
| `edit` | `seq` of the user input that started a turn | previous completed turn plus the selected input as an unsent draft |

`canFork` indicates at least one usable completion. Without a sequence,
Lumi uses the newest native fork point. A side chat starts at the beginning
only when there were no successful local turns. An explicit sequence must
match the requested boundary exactly. An unnamed branch uses the source name
plus `的分叉`. A side chat created without `seq` pins that boundary when opened.
On the first question, Lumi supplements the pinned context with up to 8,000
characters of recent source activity through enqueue time. The supplement
survives retries and first-message edits. It is separate from displayed inputs,
search and `thread_read`. An explicit historical side chat has no supplement.

`canRevise` requires a quiet thread with no running native agents, open
requests, outstanding assignments or queued deliveries. Editing archives the original version with its draft,
transfers its pin and preserves `parent` or `sideOf`. `thread.promote` clears
`sideOf` and makes a side chat visible in the main list. It preserves the
history, original `forkMode` and thread ID.

Event sequences are local to each thread. Follow `forkedFrom` recursively,
including each source only through its inclusive `forkSeq`. A missing or
zero `forkSeq` contributes no local events from that source but still
inherits its own prefix. Only subscribe to live events from the open branch.
The desktop uses that sequence of ranges for virtual scrolling and restores
the local sequence for `thread.around`. The agent tool `thread_read` follows
the same boundaries. Native fork markers are opaque.

`thread.search` follows the same pinned prefixes. Each hit reports the
original `thread` and its local `seq`. To open a hit inside a branch, keep
the branch selected and locate the matching source range. `search` counts
each message once, at its source, regardless of how many branches inherit it.

`thread.configure` patches the selected `settings`, for example
`{"thread":"thr_…","settings":{"model":"echo-plus","effort":"high","permission":"edits"}}`.
Omitted fields retain their values except that changing the model resets
its effort unless the patch supplies one. An empty model selects the
instance's default model and effort. Empty effort or permission values
follow the client settings. Permission presets are `ask`, `edits`, `auto` and `full`. Changes apply
on the next turn. `ready` and `turn.started` events may carry the actual
`settings` reported by the adapter. The adapter reports native settings
changes in a `settings` event. An effective permission report never
changes the user's chosen permission preset.

### Discovery and storage

`caps.list` queries the configured adapter. A thread selects its instance, cwd
and current session if loaded. Listing never loads a thread. `kinds` filters
by `model`, `permission`, `skill`, `server` or `tool`. Omit it to ask
for all kinds. `server` restricts tools to one MCP server. Items have `kind`,
`name` and optional `resolved`, `displayName`, `server`, `path`, `description`, `scope`, `efforts`,
`defaultEffort` and `default`. `partial:true` means some data is
unavailable. An adapter without a lister returns `items:[]` and `partial:true`.
Use `resolved` to display the version behind an alias. Pass `next` as
`offset` to continue listing. A `name` filter requests descriptions up to
64 KiB instead of the 384-byte menu preview. When creating an instance,
use `previewDir` with a built-in client id and a cwd to load models and
permissions for a prospective configuration directory.

Claude reads `initialize` and `get_settings` and asks `mcp_status` for
live servers and tools. Cold lookups share a short-lived client handshake
for 30 seconds per instance and cwd. Built-in commands are excluded.
Codex listings are cached for 30 seconds per instance, cwd, session and
filter. Relevant configuration changes invalidate the cache.

`fs.directories` resolves an empty path, `~` or a relative path from the
host user's home directory. A partial final component filters names in
its parent. The response includes the resolved directory, native separator,
up to 80 child names, and applicable parent, prefix or Windows drive roots.
Pass the number of names already read as `offset` while `more` is true.
Set `hidden:true` or type a dot prefix to include dot directories.

`fs.search` matches a case-insensitive subsequence of each relative path.
Paths use forward slashes and `type` is `file` or `directory`. The default
limit is 50. The server caches file lists for five seconds per cwd. Git lists
tracked and nonignored untracked files. The fallback walks at most eight
levels and 20000 entries. A new search cancels any pending search on the
same connection. Discard replies for superseded ids.

Drafts belong to threads on their hosting daemon. Preferences belong to the
handshake device on each daemon. Use a nonempty key such as `layout`.
The desktop stores a general new-thread draft in `composer.new` on the local
daemon. Each project has a separate `composer.new:<project>` preference.
Keep the destination's `welcome.machine.id` with its directory, settings and
parts. An SSH alias can change between selection and transmission. Check the
connected machine id before sending, including from quick-create shortcuts.
A draft parts array or a preference value may contain up to 256 KiB of JSON.
Send the version from the last successful read or write with each edit.
Only that version is replaced. Concurrent edits from a stale version
produce independent drafts. Reads prefer the current device's draft and
otherwise return the most recent one. Send `[]` to clear the loaded version.
Clearing a stale version leaves newer edits intact. Serialize saves per
device and thread. Retry an unacknowledged save with its original id and
arguments, then use the returned version for the next edit. The ledger
retains draft command ids beyond the 24-hour reply cache so a late retry
cannot recreate a consumed version. References are validated at send time.

### Binary image upload

1. Send `{"t":"cmd","id":"u1","op":"blob.put","args":{"name":"photo.png","size":12345,"sha256":"…"}}`
   with the exact byte count (1 byte to 20 MiB) and 64 hexadecimal SHA-256 digits.
2. Immediately send exactly that many raw bytes on channel `0xffffffff`,
   split into payloads of at most 1048572 bytes each. One upload may be in
   progress per connection. Other channels remain usable. There is no initial
   acknowledgement or end marker. A disconnect discards incomplete data.
3. Wait for the ordinary `res` for `u1`. To retry, resend the command and all
   bytes with the same id. The daemon checks the digest and file signature
   against the extension (PNG, JPEG, GIF or WebP) and stores the file under
   `~/.lumi/blobs/` with a random basename and the original extension.
4. Use the returned `{"id":"blob_…","path":"…"}` (absolute path) in a part
   such as `{"kind":"image","id":"blob_…","name":"photo.png"}`.

Unreferenced uploads expire after 24 hours. Saved drafts protect their current
images. A new-thread draft targeting a remote machine mirrors just its image
IDs there in the corresponding device preference `composer.uploads` or
`composer.uploads:<project>`. Persist pending updates
including an empty list after removing the last image. Route retries by
machine id even if the SSH alias changes. Images sent in a
message remain available with that message, including for forks and edits.
Cleanup runs on startup and hourly.

## Topics

Send `{"t":"sub","topic":"index","gen":3,"since":42}` or use `thread/<id>`.
Each `sub` requires a fresh integer `gen`, including retries and reconnects.
The server rejects subscriptions that omit it.
A subscription replaces the previous one for that topic. Send
`{"t":"unsub","topic":"…"}` to stop one. Unknown topics are ignored on
unsubscribe. A retained cursor
replays `{"t":"ev","topic":"index","gen":3,"seq":43,"ev":{…}}` strictly after it.
Omit the cursor or send an expired cursor for `{"t":"snapshot","topic":"index","gen":3,"seq":43,"data":{…}}`.
For both topics, concatenate consecutive pages while `more:true`. Continue
from the final seq. An event too large for one frame has shortened fields and
`truncated:true` on the wire only.

The server echoes `gen` on every snapshot page, `ev`, `delta`, `pending`, `reset` and topic
error. Discard frames that do not match the active generation before joining
pages or handling errors. Frames from a replaced subscription may still be in flight.

### Index

Index data contains `threads` and `inbox` arrays. Join the two arrays
separately across pages. Each index event replaces one summary by id including
all its inbox entries (absent means empty). Request titles and details are
previews. Use `request.read` for the complete pending request.

`parent` identifies a delegated thread or native agent. `nativeAgent: true`
means a read-only transcript whose requests and execution belong to its
parent. A client may page or search the transcript and open the owner.
The main list omits children and side chats unless explicitly pinned.
Pinning a conversation also takes it out of the archive. All pending requests
remain in the inbox.

Each summary includes `id`, optional `parent`, `name` (up to 100 characters),
`harness`, `instance`, `cwd`, `state`, `status`, `turn`, `loaded`, optional `inbox`,
`activity` (RFC 3339 timestamp of the latest durable activity, initially creation),
`turnAt` (timestamp of the latest turn start or end, initially creation),
optional `replyAt` (timestamp of the latest nonempty assistant message),
`settings` (selected), `effective` (last reported), `model` (effective model
with selected model as fallback), `pinned`, `order` and `archived`. For each
unselected setting show the corresponding effective value.

`loaded` reports whether lumid has a native session for the thread. It can
be true before startup finishes. An idle thread with `loaded:false` still
has its full history. Opening a pane for a saved idle thread resumes the
native session without submitting input. An archived thread stays cold
while browsing. Restoring an archived thread in an open pane resumes its
session. Any open pane keeps an already loaded session available. A history
subscription or sidebar pin alone does not.

After 120 eligible idle seconds by default, the scheduler publishes an
`unloaded` thread event and updates the index. This event needs no display,
does not advance `activity` and leaves archived threads archived. Pending synchronous
requests, queued or active work, deliverable messages and background work defer the countdown. After four hours
without session events, background work alone stops deferring it.

`thread.preview` reads the latest exchange on this thread from durable events.
It stops at the last user input or delegated task, 160 events, or after
consuming 4 MiB of events. The optional fields `user`, `assistant`
and `activity` have limits of 400, 1600 and 120 characters. A file change can
supply the activity's basename. The command does not read inherited history,
open a native session, acknowledge a reminder or subscribe to updates.

`thread.archiveMany` validates the entire batch against each thread's
`triageVersion` and applies it atomically on this daemon. Each item requires
`expected`. Bulk archive accepts independent idle threads and skips no item on
error. Pinned, snoozed and busy threads are ineligible. Clients operating
across machines or batches track successes independently and only offer
undo for those successes.

`thread.restoreTriage` takes back pins, reminders and archives. Each item
says where its thread was and the version the edit led to. The items don't
depend on each other. A thread that has changed since, or that would be
archived while it has work to do, keeps its state and is missing from the
result. A reminder comes back even if it has just come due.

`thread.archive` changes just the selected thread in Lumi. It has no
provider-side effect. `archivedAt` records the time of archiving separately
from `activity`. Restoring the thread clears the archive date and restarts
its automatic archive interval. Archiving clears an outstanding reminder.
New messages and durable events reveal the thread and its ancestors, except
for idle unloads and passive restore notifications. The desktop lists all
archived sessions under “已搞定”.

`thread.snooze` sets `snoozedUntil` to a future RFC 3339 timestamp or
`forever`. Send an empty `until` to clear it. The desktop displays due
items from the clock without starting a provider turn. Keep pending
approvals visible. Pinning clears a reminder and restores the thread.

For `thread.archive`, `thread.pin`, `thread.snooze`, `thread.promote` and
`thread.fork` in `edit` mode, send the summary's
`triageVersion` (absent means zero) as `expected`. A stale write fails
with `thread triage changed`. A stale reminder acknowledgement is a no-op.
The returned version equals the one before if nothing was different.
Pin, archive, reminder and pending attention changes advance the version.

At startup and hourly the daemon archives idle root threads with their
descendants after `archiveAfterDays` in `config.json` (default 7, zero
disables). Open panes, recent activity, pins, reminders, pending messages
and requests keep the tree visible. So does any saved draft on an
unarchived member. Explicit archive keeps the draft intact.

### Search

`search` ranks all conversations on this machine by their messages, including
archived and stopped ones. Each result is `{score, count, hit}`: how well the
conversation matches, how many of its messages do, and the best of them. The
default `limit` is 30 and the maximum is 100. `more` says that others matched.
Of a long query, only the first 300 characters and 16 words count. A new
search cancels any pending one on the same connection.

`score` is comparable between machines. It is twice the level, plus one when
the best hit is the user's own text or a changed file:

| Level | The terms are |
| --- | --- |
| 4 | in one message, in a row as typed |
| 3 | in one message |
| 2 | in one message, with the characters of a CJK term close together |
| 1 | partly in the name or directory, the rest in messages |
| 0 | in different messages |

Results are sorted by level, archived conversations last, then by score and by
activity. A conversation whose name alone matches is not returned. The client
knows every name, and also groups, projects and machines.

`thread.search` lists the matching messages of one conversation, newest first,
with the history it inherited. If no message has every term, it lists those
with any. The first page carries the total `count`. Pass the opaque `cursor`
unchanged to get the next page. The last page omits it.

A hit is `{thread, seq, message?, role, sender?, at, snippet}`. The sequence
identifies the event in that thread. Roles are `user`, `assistant` (including
interim messages and explicit sends), `agent`, `command` and `file`. Completed
tool events contribute the displayed command or changed paths. Output, patch
bodies and other tool arguments are excluded. Render these snippets as literal
text. Inbound agent deliveries carry `sender` and `message`. User input also
carries `message` when available. A question and its answer are indexed at the
decision event, with `sender` for a delegated answer. Secret fields are
excluded. Several deliveries can share a sequence. Use `thread.around` with the
hit's `thread` and `seq` to open any result.

Whitespace separates terms, in any order. A term matches adjacent words, and
its last word may be unfinished once it has two characters. A lone letter is
ignored. Words inside identifiers match too: `store.ts` finds `threadStore.ts`.
Han, Hiragana, Katakana and Hangul are indexed one character at a time. A CJK
term of three or more different characters also matches where they stand close
together, as does one of two when there are other terms. If nothing matches, a
longer CJK phrase is taken apart into words that the messages and names do
contain, and `query` returns them separated by spaces. Quotes and operators have
no special syntax. Matching ignores case and Latin diacritics.

The `snippet` contains source text and may include Markdown. It starts up to 60
characters before the place where the most terms come together and fits 200
characters including `…` at cut edges.

### Thread history

`tool.started` and `tool.completed` pair by `item` within the same native
session. A background command can finish after its turn. `tool` may contain
`command`, `exitCode`, `output`, `outputTail`, `omitted` (bytes) or `changes`.
Long output keeps up to 8 KiB at the start and 24 KiB at the end. A patch
shares a 96 KiB preview across files, with paths, operation kinds, added
and removed line counts, and per-file `truncated` flags.

`usage.contextTokens` and `usage.contextWindow` describe context occupancy.
`usage.last` gives the last inference's input and output. `cached` and
optional `cacheWrite` are part of input. Optional `reasoning` is part of
output. Do not add these components to the totals again.

If the adapter rejects a submission before delivery, a `notice` carries
the message ids in `markers` and the reason in `error`. For user messages
it also includes the original `text` and `parts`. There is no `input` event
for that submission and the session stays loaded.

A thread snapshot contains a `data` array of core events. Its top-level `turn`
matches the summary and is omitted when zero. A stale interrupt fails with
"turn already ended". Use `{"t":"sub","topic":"thread/thr_…","gen":4,"tail":500}` for
the last 500 events followed by live updates. A valid `since` takes precedence over
`tail`. Omit `tail` for a full snapshot. Each nonempty frame gives the
inclusive `first` and `seq` of its array. An empty snapshot has `seq:0`.

Add `"includePending":true` to the thread subscription to show a saved
user message while the native client confirms delivery. After the snapshot
or replay, and on changes, `{"t":"pending","topic":"thread/…","gen":4,
"data":{"id":"msg_…","text":"…","sentAt":"…"}}` replaces the pending
message at the live tail. Optional `parts` and `steer` match the input format.
A null `data` clears it. A resumed subscription always refreshes this state,
even if the cursor is current. A fresh snapshot starts empty.

Keep the cursor unchanged. Match the message id in the `markers` of an
`input` or rejection `notice` to replace the bubble in place. Only confirmed
inputs enter the conversation history. Further queued messages stay in the
index queue preview until their delivery starts.

`thread.userMessage` finds a displayed user message strictly before or after
`seq`. Both numbers count from the beginning of the inherited history, across
pinned fork boundaries. Steers and failed user sends count. Agent deliveries
and answers displayed on question cards do not. Zero means there is no match
in that direction. The desktop can then jump to the very beginning.

`thread.page` returns events strictly before `before`. Use the earliest
loaded `first` as the next cursor. `thread.around` centers on the input
for `message`, the card or decision for a full inbox `request` id, or the
event at a positive `seq` in this thread. Supply exactly one. Its `anchor` is that event's seq. A missing event or a
message still awaiting confirmation returns an error.
Both commands take a positive `limit`, return chronological `events` with
inclusive `first` and `seq`, and may return fewer entries to fit one frame.
At the start of history the result is `{"first":0,"seq":0,"events":[]}`.

`{"t":"delta","topic":"thread/…","gen":4,"item":"…","off":0,"text":"…"}` carries transient
UTF-8 text, coalesced for about 25 ms. Append at the matching byte length, ignore
earlier offsets. `reasoning:true` marks a public summary stream. Completed
`message` and `reasoning` events replace their corresponding streams. On a gap or
`{"t":"reset","topic":"…","gen":4}` discard local state and subscribe without a cursor.
