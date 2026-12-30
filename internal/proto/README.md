# Lumi protocol 1

Both directions use the same byte stream. A frame begins with a big-endian
uint32 length (4 to 1048576 inclusive, excluding itself), then a big-endian
uint32 channel and the payload. Channel 0 carries UTF-8 JSON, one object per
frame. Channel 4294967295 carries image uploads. Other nonzero channels carry
terminal bytes. Ignore unknown fields.

Send `{"t":"hello","protocol":[1,1],"client":"lumid-cli/0.1.0","device":"name"}`.
The range is inclusive. Expect `{"t":"welcome","protocol":1,"server":"0.1.0","machine":{"id":"…","name":"…","os":"…","arch":"…"}}`
or `{"t":"error","error":{"code":"protocol","message":"…","layer":"connection"}}` and EOF.
Use a stable device id for preferences. Answer `{"t":"ping"}` with `{"t":"pong"}`.
The server pings every 10 seconds. Either end closes after 30 seconds without
a frame. Show unknown status until reconnected.

## Commands

Send `{"t":"cmd","id":"unique","op":"thread.send","args":{"to":"thr_…","message":"hello"}}`.
Receive `{"t":"res","id":"unique","ok":true,"result":"msg_…"}` or `ok:false` and an
`error` object as above. Responses may arrive out of order. Match them by id.
Retry mutations with the same id and arguments within 24 hours. Terminal
commands, subscriptions, `thread.page`, `thread.around`, `search`, `caps.list`, `fs.search`,
`draft.get`, `prefs.get` and `config.get` bypass the command cache.

| op | args | result |
|---|---|---|
| status | {} | version, machine, connections, threads, instances, default |
| config.get | {} | public machine configuration and thread counts |
| config.set | configuration patch below | updated public configuration |
| thread.create | task or parts, optional harness (instance id), model, effort, permission, cwd, name | thread id |
| thread.send | to, message or parts, optional urgent | message id |
| thread.configure | thread, settings | true |
| thread.rename | thread, name | true |
| thread.pin | thread, pinned (boolean), order (integer) | true |
| thread.archive | thread, archived (boolean) | true |
| thread.page | thread, before, limit | first, seq, events |
| thread.around | thread, either message (message id) or seq (event sequence), limit | first, seq, anchor, events |
| search | query, optional thread, cursor, limit | hits, cursor? |
| thread.interrupt | thread, turn (the number observed in the snapshot or summary) | true |
| budget.reset | thread | true |
| thread.load | thread | true (accepted by scheduler) |
| thread.stop | thread, optional reason | true |
| request.resolve | request (full inbox id), resolution {allow, message?, answers?} | true |
| caps.list | instance and cwd, or thread, optional kinds and server | items, partial? |
| fs.search | cwd, query, optional limit | array of {path, type} |
| blob.put | name, size, sha256, then binary frames | id, path |
| draft.get | thread | parts array, initially [] |
| draft.put | thread, parts | true |
| prefs.get | key | JSON value, initially null |
| prefs.put | key, value | true |
| term.open | thread | channel number |
| term.resize | channel, cols, rows | true |
| term.close | channel | true |

Each question has a required `id`. `resolution.answers` maps it to the answer.
Codex keeps native ids. Claude uses the zero-based index as a string.
The CLI can also supply top-level `answers` as an ordered string array.
A successful trust decision immediately removes the inbox entry. Session
readiness still comes from the adapter.

On the thread topic, `request.resolved` identifies the original request by
`request.id`. Its optional `resolution` object contains `allow` (including
`false` for a denial), optional denial `message`, and question `answers`
keyed by question id, including answers submitted as an ordered array.
If the adapter reports no native decision, `resolution` is absent.
Treat the decision as unknown.

### Machine configuration

`config.get` returns `home` (the absolute Lumi data directory), `path` (the
configuration file), `version`, `default`, `wakeBudget`, `archiveAfterDays`,
`idleUnloadSeconds` and `instances`. Each entry has `id`, `harness`, `name`,
`color`, `configDir`, `builtin` and `threads`. Counts include archived and
stopped threads. An empty color uses the harness color.

`config.set` takes the patch directly as `args`. Supply any of the following.

- `default` must identify an instance in the resulting configuration.
- `wakeBudget` is an integer from 1 to 1000. `archiveAfterDays` and
  `idleUnloadSeconds` are nonnegative integers. Zero disables the respective timer.
- `instance: {id?, harness, name, color, configDir}` adds an instance with a
  unique name-derived id or edits an existing id. Colors use `#rrggbb`.
  Harnesses are `claude` and `codex`, plus `fake` on a test daemon.
- `remove` names an instance id. Built-ins and instances in use cannot be removed.
  To remove the default, choose a different default in the same patch.

Both replies omit launch options including `env`, `args` and `binary`. A
successful patch also sends `{"t":"status","topic":"index","gen":…,"data":{"version":…,"instances":[…],"default":…}}`
to index subscribers. This uses the public `status` shape below and does not
advance the ledger cursor. Obtain current status on every connection.

### Composer and settings

`status.instances` lists the available harness instances in id order, including
built-ins, as `{id, harness, name?, color?, terminal}`. `status.default` is the default
instance id. Launch arguments, environment and other private configuration
are never included. `terminal` is a boolean. Claude and Codex always provide a native
terminal. Fake instances opt into an echo-only terminal with `fakeTerminal:true`
when running the test daemon with `LUMI_FAKE=1`.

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
| command | name | `/name` |
| image | name, id from blob.put or its exact path | `[image: name]` |

At most one skill or command is allowed. It must be the first part after
blank text. The daemon resolves image ids to uploaded paths before committing.
The rendered message and the stored parts array each have a 256 KiB limit.
For user submissions, the `input` event carries the original parts with resolved
paths, plain `text` and message ids in `markers`. Agent and Lumi inputs carry
each message in `delivered`. Agent tools accept text only. `urgent:true`
requests steering during a running turn. Claude input containing files or
images waits for the idle prompt.

`thread.configure` patches the selected `settings`, for example
`{"thread":"thr_…","settings":{"model":"echo-plus","effort":"high","permission":"edits"}}`.
Omitted fields retain their values. Set a string to `""` to use the harness
default. Permission presets are `ask`, `edits`, `auto` and `full`. Changes apply
on the next turn. `ready` and `turn.started` events may carry the actual
`settings` reported by the adapter. A `settings` event carries changes
reported by another Codex client. The index reflects these updates and
preserves any pending selection for the next delivery.

### Discovery and storage

`caps.list` queries the configured adapter. A thread selects its instance, cwd
and current session if loaded. Listing never loads a thread. `kinds` filters
by `model`, `permission`, `skill`, `command`, `server` or `tool`. Omit it to ask
for all kinds. `server` restricts tools to one MCP server. Items have `kind`,
`name` and optional `server`, `path`, `description`, `scope`, `efforts`,
`defaultEffort`, `default` and `terminal`. `partial:true` means some data is
unavailable. An adapter without a lister returns `items:[]` and `partial:true`.
Results are cached per daemon, instance, cwd,
session and filters for 30 seconds. Changes to the daemon, user or project
configuration files invalidate cached listings. A command with `terminal:true`
opens the terminal and pre-fills `/name` without Enter. Codex `compact` and
`review` use dedicated RPCs. The TUI decides which other commands are
available for the current platform, account and features.

`fs.search` matches a case-insensitive subsequence of each relative path.
Paths use forward slashes and `type` is `file` or `directory`. The default
limit is 50. The server caches file lists for five seconds per cwd. Git lists
tracked and nonignored untracked files. The fallback walks at most eight
levels and 20000 entries. A new search cancels any pending search on the
same connection. Discard replies for superseded ids.

Drafts belong to threads on their hosting daemon. Preferences belong to the
handshake device on the local daemon. Use a nonempty key such as `layout`.
A draft parts array or a preference value may contain up to 256 KiB of JSON.
Save `[]` to clear a draft. References are validated at send time.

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

Unreferenced uploads expire after 24 hours. Any unsettled message keeps its
images alive. The last settlement starts a seven-day retention period.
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

The server echoes `gen` on every snapshot page, `ev`, `delta`, `reset` and topic
error. Discard frames that do not match the active generation before joining
pages or handling errors. Frames from a replaced subscription may still be in flight.

### Index

Index data contains `threads` and `inbox` arrays. Join the two arrays
separately across pages. Each index event replaces one summary by id including
all its inbox entries (absent means empty). Request titles and details are
previews. The thread topic carries the full request.

Each summary includes `id`, optional `parent`, `name` (up to 100 characters),
`harness`, `instance`, `cwd`, `state`, `status`, `turn`, `loaded`, optional `inbox`,
`activity` (RFC 3339 timestamp of the latest durable activity, initially creation),
`settings` (selected), `effective` (last reported), `model` (effective model
with selected model as fallback), `pinned`, `order` and `archived`. For each
unselected setting show the corresponding effective value.

`loaded` reports whether lumid has a native session for the thread. It can
be true before startup finishes. An idle thread with `loaded:false` still
has its full history. Sending input or requesting `thread.load` resumes the
saved native ID, waiting for any previous shutdown to finish. Reading,
subscribing and pinning in the sidebar do not keep sessions loaded.

After 120 eligible idle seconds by default, the scheduler publishes an
`unloaded` thread event and updates the index. This event needs no display,
does not advance `activity` and leaves archived threads archived. Pending
requests, blocked input, queued or active work, deliverable messages, open
terminal channels and background work defer the countdown. After four hours
without session events, background work alone stops deferring it.

`thread.archive` affects the selected subtree. New messages and durable
events other than `unloaded` reveal the thread and its ancestors.
At startup and hourly the daemon
archives idle root threads with their descendants after `archiveAfterDays`
in `config.json` (default 7, zero disables). Activity, pinned members, pending
messages and requests keep the tree visible.

### Message search

`search` covers all threads on this machine, including archived and stopped
threads. Supply `thread` to search just that conversation. Each hit is
`{thread, seq, message?, role, sender?, at, snippet}`. The sequence identifies
the event in the receiving thread. Roles are `user` (including native input),
`assistant` (each completed message, including interim messages) and `agent`
(one hit per delivered message from another thread). An agent hit carries
the sending thread in `sender` and the Lumi message id in `message`. User
input also carries `message` when available. Only message bodies are searched.
Several deliveries can share a sequence. Use `thread.around` with the hit's
`thread` and `seq` to open any result.

Whitespace separates terms. All terms must match, in any order. Each term
matches adjacent tokens, with a prefix match on its final token when the
term ends in a non-CJK character. Han, Hiragana, Katakana and Hangul are
tokenized one character at a time. Quotes and operators have no special
syntax. Terms with no tokens are dropped. An empty query returns `hits:[]`.
Matching ignores case and Latin diacritics. The `snippet` contains source text
and may include Markdown. It starts up to 60 characters before the first
match and fits 200 characters including
`…` at cut edges. The client strips Markdown before trimming and highlighting.

Hits are newest first. The default `limit` is 30 and the maximum is 100.
Pass the returned opaque string `cursor` unchanged with the same query and
thread filter to get the next page. The final page omits the cursor.

### Thread history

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

`thread.page` returns events strictly before `before`. Use the earliest
loaded `first` as the next cursor. `thread.around` centers on the input
event for `message` or the event at a positive `seq` in this thread. Supply
exactly one. Its `anchor` is that event's seq. A missing event or a
message still awaiting confirmation returns an error.
Both commands take a positive `limit`, return chronological `events` with
inclusive `first` and `seq`, and may return fewer entries to fit one frame.
At the start of history the result is `{"first":0,"seq":0,"events":[]}`.

`{"t":"delta","topic":"thread/…","gen":4,"item":"…","off":0,"text":"…"}` carries transient
UTF-8 text, coalesced for about 25 ms. Append at the matching byte length, ignore
earlier offsets. The final message event replaces the partial text. On a gap or
`{"t":"reset","topic":"…","gen":4}` discard local state and subscribe without a cursor.

## Terminals

For an unloaded session send `thread.load {thread}`. It queues startup under
the same per-tree concurrency limit as delivery. It never supplies input,
increments a turn or spends the wake budget. Repeat calls are harmless. A
successful response means accepted. Follow the index through queued and
starting to loaded and idle (or running if other work arrived). Startup
requests may need approval first. Stopped threads stay stopped. Loading
a failed session does not authorize a retry of pending input. Such delivery
still waits for explicit user input.

`term.open {thread}` returns a connection-local channel. If it races an
unload and returns `session not loaded`, request `thread.load`, wait for
startup and open again. Each channel keeps the session loaded until closed
or disconnected. Idle timing starts anew when the last channel across all
connections closes and the session is otherwise eligible. Use
`term.resize {channel,cols,rows}` after fitting and `term.close {channel}` to
release it. Terminal output starts with a full repaint. Send raw keystrokes on the same
channel. Over 256 KiB of backlog triggers a repaint. Terminal operations are
scoped to the connection and never deduplicated. Open a new channel with a
new command id after reconnecting. A full input queue closes only that channel
and sends a control frame with `t:"error"`, `channel` and an `error` object.

The first viewer of a Codex session starts a native TUI connected to the
same private app-server and thread as the conversation. Viewers share the
PTY. Closing the last channel stops the TUI. The session can then idle out.
An independent TUI exit ends each channel with
`{"t":"error","channel":1,"error":{"code":"terminal","message":"terminal exited","layer":"adapter"}}`.
Open a fresh channel to start another TUI. A launch error fails `term.open`.
A repaint restores the visible screen, not the entire scrollback.

Claude's PTY stays alive until the session ends. Native session changes produce
a notice and update the persisted resume ID. A clean idle exit unloads the
session. Send new input or use `thread.load` to resume. The fake terminal
accepts `/exit` followed by Enter to simulate a TUI exit without unloading.
