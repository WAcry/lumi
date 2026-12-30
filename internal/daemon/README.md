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

The wake limit (1–1000, default 30), idle deadline and default instance change
immediately. The hourly archive pass uses the latest interval. New sessions
use the updated instance and existing sessions keep their current account
until unload. Restart lumid after hand-editing advanced launch options.

Set `idleUnloadSeconds` to the number of seconds to keep a ready, idle
session loaded (default 120, zero disables unloading, negative values
are invalid). Open terminal channels keep sessions loaded. Background work
defers the countdown until four hours pass without a session event.
Sending input resumes the saved session automatically.

Set `archiveAfterDays` to zero to disable automatic archiving. The default
is seven days. The root must be idle. Descendants may be idle or stopped.
Pinned members, recent activity, pending decisions and unsettled messages
keep the tree visible.

For offline development set `LUMI_HOME` to a fresh temporary directory and
`LUMI_FAKE=1` before starting the daemon. `lumid new -H fake "hello"` uses
the echo adapter. A non-default Windows home has its own named pipe.

Run `go run ./scripts/dist` from the module root. `lumid remote install HOST`
looks for the Linux or macOS binary beside the CLI, in its `dist` subdirectory,
then in `./dist`. Remote install and attach use a POSIX shell, `uname`,
`grep`, `sort`, `head`, `cut`, `dirname`, `basename` and either `sha256sum`
or `shasum`. `LUMI_SSH` can select a test ssh executable.
