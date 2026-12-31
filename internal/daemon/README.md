# Running the phase 0 daemon

`lumid serve` runs in the foreground. Use `lumid serve --detach` to start
a persistent local daemon. The SSH entry point `lumid attach` starts it on
demand. Keep stdout free for protocol frames. The log is `logs/lumid.log`
under `LUMI_HOME` (default `~/.lumi`).

The optional `config.json` in that directory can define an instance per
account and a wake limit per tree. For example

```json
{
  "default": "claude",
  "wakeBudget": 30,
  "archiveAfterDays": 7,
  "idleUnloadSeconds": 120,
  "instances": [
    {
      "id": "work",
      "name": "Work",
      "harness": "codex",
      "configDir": "/home/me/.codex-work",
      "defaults": {"model": "gpt-6.3-astra", "effort": "high", "permission": "ask"},
      "firstLineTitle": true,
      "env": {"EXAMPLE": "secret:WORK_VALUE"}
    }
  ]
}
```

Use `-H work` to select this instance. Built-in ids match the registered
harness names. The daemon resolves `secret:WORK_VALUE` from its own environment.
The app uses [config.get and config.set](../proto/README.md#machine-configuration)
to read and patch this machine's settings. Writes reread the file, keep unmanaged
fields and atomically replace it with a private file. An entry with a built-in id
overrides that instance. Built-ins cannot be deleted. Other instances can only
be deleted when no thread uses them.

`defaults` fills in choices for new threads. Explicit choices take precedence.
Delegated threads take the parent’s permission preset, including across
instances. Set `disabledModels` to a list of unavailable selectors and
choose an enabled `defaults.model`. The desktop stores both the invocation
alias and the resolved version when the client reports both. Pickers and
new delegations honor this list. Saved threads retain their choices.

Agents can call `thread_models()` to discover the instances on their machine.
For example, `thread_models(harness="work", cwd="/home/me/repo")` lists just
that account's enabled models in the target directory. Use `harness`, `model`
and one of the reported `efforts` as `effort` in `thread_spawn`. Omitting
`harness` selects the caller's instance. Omitting `model` and `effort` uses
the instance's `defaults`, even when the caller changed its own model.
For an explicit model ID, `default_effort` is the level used when `effort`
is omitted. Unknown levels are left out.

This uses the desktop's capability lookup and short-lived cache. A cold lookup
may start the client to read its catalog. It sends no model prompt and does
not check remaining quota. An instance marked `partial` has incomplete data.
An `unavailable` instance could not be queried. Other instances still return
their results.

With automatic titles, the first line appears immediately. Multiline openings
or openings longer than 36 characters are eligible for one extra request on
the same account using up to 2,000 characters of typed text. File, image,
skill and tool parts are excluded. Each title gets a separate, tool-free
session with one short instruction. It receives no chat history, Lumi agent
instructions or project instruction files. Claude Code adds its own environment
description, including the working directory. Lumi uses fullwidth `＠` in the
Claude title input so typed file mentions stay plain text. The conversation
itself keeps the original message.

Titles follow the instance's `defaults.model` or the native client's default
in the working directory when that field is empty. A model chosen for one
conversation only affects that conversation. Set `titleModel` on an instance
to pin a separate model for titles. Omit it or use `""` to follow the
new-thread model. Set `firstLineTitle` to `true` to skip title requests.

The daemon allows two title jobs at a time with a 20-second timeout. If a
job fails or the selected model is unavailable, the first line stays in
place. A manual name wins.

Claude Code runs as a persistent `claude` subprocess per loaded thread.
It inherits the user's settings, CLAUDE.md, MCP servers, plugins, skills and
hooks. Lumi adds its HTTP MCP server and session instructions. The daemon
needs no Node runtime or installed Agent SDK. Codex shares a stdio
`codex app-server` across the loaded threads of each instance.

Claude's default `CLAUDE_CODE_ENTRYPOINT` is `lumi`, including with custom
providers. Inherited Claude client labels (`cli`, `mcp`, `local-agent`, `sdk*`
and `claude-*`) are replaced. Other inherited labels are preserved. To choose
a label explicitly, add an entry like this to `instances` in `~/.lumi/config.json`.

```json
{"id":"claude","harness":"claude","env":{"CLAUDE_CODE_ENTRYPOINT":"my-client"}}
```

Instance values take precedence, including explicit client labels. Unless
either `CLAUDE_CODE_ARTIFACT` or `CLAUDE_CODE_DISABLE_ARTIFACT` is set,
Claude processes get `CLAUDE_CODE_ARTIFACT=0`. Lumi strips parent session
metadata and removes `NODE_OPTIONS` and `DEBUG` from Claude's environment.
Provider configuration, `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`
are preserved. Full access is unavailable to root outside `IS_SANDBOX=1`.

The wake limit (1–1000, default 30), idle deadline and default instance change
immediately. The hourly archive pass uses the latest interval. New sessions
use the updated instance and existing sessions keep their current account
until unload. Restart lumid after hand-editing advanced launch options.

Set `idleUnloadSeconds` to the number of seconds to keep a ready, idle
session loaded (default 120, zero disables unloading, negative values
are invalid). An open desktop pane keeps a session resident even when the
renderer virtualizes it. Closing the last pane starts the idle timer when
work has stopped. Reopening an unloaded conversation with a saved native ID
resumes it without sending any message. Background work
defers the countdown until four hours pass without a session event.
Sending input resumes the saved session automatically.

Set `archiveAfterDays` to zero to disable automatic archiving. The default
is seven days. The root must be idle. Descendants may be idle or stopped.
Open panes, pinned members, recent activity, pending decisions and unsettled messages
keep the tree visible.

For offline development set `LUMI_HOME` to a fresh temporary directory and
`LUMI_FAKE=1` before starting the daemon. `lumid new -H fake "hello"` uses
the echo adapter. A non-default Windows home has its own named pipe.

Run `go run ./scripts/dist` from the module root. `lumid remote install HOST`
looks for the Linux or macOS binary beside the CLI, in its `dist` subdirectory,
then in `./dist`. Remote install and attach use a POSIX shell, `uname`,
`grep`, `sort`, `head`, `cut`, `dirname`, `basename` and either `sha256sum`
or `shasum`. `LUMI_SSH` can select a test ssh executable.
