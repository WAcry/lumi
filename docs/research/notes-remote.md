# Remote machines: Orca, harness constraints, transports

2026-12-29. Scope: what Lumi needs to run harnesses on another machine (SSH, Tailscale, Cloudflare Tunnel). T3 Code, Kettu and Alma/MyGo remote support are covered in other notes.

Tags: **[src]** read in source, not run · **[doc]** official docs · **[inferred]** my reading of src/doc · **[judgment]** design choice, can be overturned.

Sources used:
- Orca at `C:\git\agent\orca`, commit `1ce31efe` (2026-12-28).
- Codex at `C:\git\agent\codex`, commit `966b4b19` (2026-12-27; read only). `C:\git\codex` was not touched.
- Official docs fetched 2026-12-29.

Path prefixes in §1: **S**=`src/main/ssh/`, **M**=`src/main/managed-server/`, **R**=`src/shared/remote-runtime/`, **E**=`src/main/runtime/environments/`, **P**=`src/main/runtime/rpc/`, **C**=`cloud/`. Orca's citations were collected by a sub-agent, and I spot-checked them: `system-ssh-args.ts:64-71`, `orcad-managed-tunnel-transport.ts:1,60-68`, `protocol-version.ts:52-59`, `remote-runtime-socket-liveness.ts:1-16`, `hook-post-command.ts:100-117`.

---

## 0. Short version

- **The daemon has to run on the machine that runs the harness.** Each Claude channel (PTY, mod polling `MIMIMO_BASE`, HTTP hooks, MCP over HTTP) and the Codex stdio app-server assumes the harness and lumid share a host. Every product looked at here does the same:
  - Claude Desktop installs a per-user helper on the remote machine.
  - Orca installs `orcad`.
  - VS Code and Zed install their servers.
  - Antigravity installs `~/.antigravity-hub-server`.
- **SSH is the carrier that covers all three requests.** Tailscale is reachability plus optional Tailscale SSH. Cloudflare Tunnel can carry SSH through `ProxyCommand cloudflared access ssh`. If Lumi just runs the user's own `ssh` with the user's `~/.ssh/config`, it gets Tailscale, Cloudflare, jump hosts and keys for free.
- **Use stdio over `ssh`, not a forwarded port.** The pattern is `ssh host lumid attach`, which bridges to a user-only socket on the remote. It needs no `AllowTcpForwarding`, no listening port and no pairing.
- **Reconnect cheaply from the ledger.** The ledger is already the persisted source of truth, so reconnect is "cursor → replay from SQLite → live" rather than VS Code and Zed's in-memory ack buffers.

---

## 1. Orca (reference only)

Orca supports remote machines heavily. It has SSH hosts, WSL, `orca serve`, phones through a cloud relay, and desktop-to-desktop "paired servers".

### 1.1 What runs where

- **One runtime per machine.** It owns projects, terminals and agents. The desktop hosts it in Electron main; headless machines run `orcad` (docs/ARCHITECTURE.md:5,58). The remote machine also runs its own terminal daemon and PTY host (ARCHITECTURE.md:26-29,45).
  - The daemon outlives orcad restarts and version swaps (src/main/orcad/instance-lock/orcad-instance-lock.ts:1-2; M activation/orcad-daemon-protocol-crossing.ts:1).
  - One orcad runs per profile. `serve` exits with code 3 if another one already serves it (src/cli/specs/serve.ts:42).
- **SSH host.**
  - orcad is installed in `~/.orca-remote` (M install/remote-install-root.ts:1), binds `127.0.0.1` (M lifecycle/orcad-managed-runtime-context.ts:36), and is started with `nohup`/`setsid … --bind --port` (M install/orcad-remote-launch.ts:80-81,191).
  - **Agents run on the remote host.** TUI agents run inside the remote daemon's PTYs (src/main/daemon/pty-subprocess/shell-launch-plan.ts:67-70).
  - orcad exits after 15 idle minutes, unless live terminals, agents or automations exist (R orcad-lifecycle/orcad-idle-exit.ts:1,10).
- **WSL.** The same orcad runs inside the distro, with a 5-minute idle exit because the distro VM costs about 1.2 GB (orcad-idle-exit.ts:22-23). Panes owned by Windows use small guest scripts instead, such as the hook relay (ARCHITECTURE.md:64).
- **Several desktops can share one host orcad.** An activation fence coordinates them: "another desktop's update holds the fence" (S host-server/managed-server-update-check.ts:24). NFS homes get per-machine state (M host-state/orcad-machine-home.ts:1).

### 1.2 Transport

- **SSH client.**
  - The default is the JS `ssh2` library (S authentication/ssh2-module-load.ts:3).
  - Orca falls back to the system `ssh` for ProxyCommand, ProxyJump, FIDO keys, or when forced (S system-transport/ssh-transport-selection.ts:69-116).
  - With system ssh it sets `ControlMaster=auto`, `ControlPersist=300`, `ServerAliveInterval=15`, `ServerAliveCountMax=3` (S system-transport/system-ssh-args.ts:64-71).
  - With ssh2 it sets a 30 s ready timeout and a 15 s keepalive (S connection/ssh-connect-config.ts:38-39).
- **Reaching orcad.**
  - The desktop forwards a local TCP port to orcad's loopback WebSocket.
  - If sshd refuses forwarding, Orca falls back to an exec stdio bridge (M lifecycle/orcad-managed-tunnel-transport.ts:1,60-68). The bridge is inline Node doing `net.connect(127.0.0.1:port)`, with base64-line mode for PowerShell, which corrupts raw bytes (M lifecycle/orcad-stdio-bridge-script.ts:1,19-60).
  - WSL uses one `wsl.exe` stdio bridge per accepted socket, because "WSL localhost forwarding is unreliable" (src/main/wsl/orcad/wsl-orcad-stdio-bridge.ts:1,26).
- **Framing.**
  - RPC is JSON-RPC text frames, E2EE-sealed (R remote-runtime-client-handshake.ts:9-28).
  - Binary frames carry a first-byte tag: 0x74 terminal, 0x62 screencast, 0x64 download, 0x7a compressed (R protocol/runtime-binary-channel.ts:17-19).
  - Terminal frames have a 16-byte header and opcodes Output, Snapshot, Input, Resize, Ack and InputAck (src/shared/terminal/stream/terminal-stream-protocol.ts:3-39).
  - With capability `rpc.binary-channels.v1`, streams share one socket under an 8-byte channel header, up to 256 channels. Older hosts open one socket per stream (runtime-binary-channel.ts:6-15,33).
- **Liveness numbers.**
  - Client: WS ping every 10 s; dead after 25 s of silence; an 8 s probe after OS resume (R remote-runtime-socket-liveness.ts:4-16).
  - Server: heartbeat every 15 s; drop after 3 missed probes; pre-auth timeout 10 s; at most 512 sockets (P transports/websocket/ws-transport.ts:36-43).
  - App-level request heartbeat: 30 s (R control/remote-runtime-shared-control-app-heartbeat.ts:3-8).
  - Reconnect delays: 250 ms → 30 s while active, up to 5 min when idle (R control/remote-runtime-shared-control-reconnect.ts:3-4).
  - SSH redial ladder: 1, 2, 5, 5, 10, 10, 10, 30, 30 s, reset after 60 s stable (S connection/ssh-connection-timing.ts:1-3; reconnect/ssh-reconnect-ladder.ts:4-15).

### 1.3 Auth and pairing

- **Pairing offer.** The offer is `orca://pair?code=<base64url JSON>` and carries the endpoint, a device token, the host's public key, a scope and an optional relay block (R pairing/pairing.ts:30-43; mobile-relay-pairing-offer.ts:12,82-99).
  - The code is a single-use ticket, exchanged within 10 min (P server/pairing/pairing-ticket-exchange.ts:13-20).
  - The host stores a SHA-256 hash of each token and compares in constant time (P server/pairing/device-token-hash.ts:8-19).
- **E2EE on every paired connection, not only through the relay.** It uses X25519, HKDF-SHA256, then XSalsa20-Poly1305 or AES-256-GCM (R e2ee/paired-e2ee-v2-key-schedule.ts:20-29). The host key is static, so there is no forward secrecy if it is stolen [inferred].
- **SSH-managed hosts.** SSH is the root of trust. The desktop reads the offer that orcad publishes and requires a loopback endpoint (M lifecycle/orcad-tunneled-pairing.ts:10-28).
- **Secrets on disk.**
  - Host: `orca-devices.json` and `orca-e2ee-keypair.json` (mode 0600 or a DACL) (P server/pairing/e2ee-keypair.ts:74-86).
  - Client: `orca-environments.json`, which holds the device token.
- **Scopes.** Permissions are workspace, desktop-control, accounts-admin, settings-write, … (P callers/rpc-method-permission.ts:4-21).
  - Paired runtimes get everything except desktop-control and pairing-admin.
  - Phones get a method allowlist (P callers/rpc-caller-scope.ts:42-90).
- **Network admission.** localhost, LAN and Tailscale CGNAT addresses are accepted; public addresses need `--allow-public` (serve.ts:35).
- **No Cloudflare integration.** There is only a generic `--pairing-address` for a reverse proxy (serve.ts:33).

### 1.4 Install, upgrade, versions

- **Upload from the desktop first.**
  - The desktop uploads a pinned Node 24.22.3 (src/shared/node-runtime/node-runtime-pin.ts:58). A POSIX host can download it itself with a sha256 check; Windows hosts never do (M install/remote-node-runtime-host-download.ts:202-240).
  - Transfer is SFTP with an exec-stdin fallback (M install/remote-install-transfers.ts:25-48), into one immutable directory per version (M install/remote-versioned-install.ts:2).
- **Platform probe.** `uname -sm`, then PowerShell (S remote-host/ssh-remote-platform-detection.ts:43,55-77). Supported: linux, darwin and win32 on x64 and arm64.
- **Update on connect.**
  - The desktop pushes its own build and skips when the host is current, newer, rolled back, or failed before (M lifecycle/orcad-managed-update-decision.ts:10-55).
  - Ending live terminals needs the user's consent (R orcad-lifecycle/orcad-managed-runtime.ts:79-85).
- **Protocol.** `RUNTIME_PROTOCOL_VERSION = 3` with client and server minimum 2: "permit app-version drift … never require equal app versions". New features are capabilities (R protocol/protocol-version.ts:52-59). A mismatch gives a "client-too-old" or "server-too-old" verdict (R protocol/protocol-compat.ts:18-61).

### 1.5 How agent hooks reach back

- **Hook call.** Hooks are a curl POST to `http://127.0.0.1:$ORCA_AGENT_HOOK_PORT/hook/<source>`: 0.5 s connect, 1.5 s max, `--noproxy` (src/main/agent-hooks/installation/scripts/hook-post-command.ts:102-116).
  - They carry header `X-Orca-Agent-Hook-Token`, a random UUID compared in constant time (src/shared/agent-hook-listener/transport/agent-hook-token-check.ts:3-12).
  - Scripts re-read `endpoint.env` on every call, so long-lived agents survive a restart (endpoint-publication.ts:9-11).
- **SSH: nothing is tunnelled.** orcad on the host is the hook server (src/main/orcad/host-runtime/orcad-managed-agent-hooks.ts:22-28,63-76).
- **WSL panes owned by Windows.**
  - A guest relay binds guest `127.0.0.1` with the same port and token, and forwards to Windows over `wsl.exe` stdio (src/wsl-guest/wsl-agent-hook-relay.ts:33-68; src/wsl-guest/transport/wire/protocol.ts:6-14).
  - It always answers 204, so hooks fail open (agent-hook-request.ts:194-197).
  - When curl fails, the script spools to disk (5 MiB, kept 7 days) (hook-stdin-contract.ts:200-227).

### 1.6 Terminals, files, images

- **Terminals.**
  - The remote daemon keeps a headless xterm: 5,000 rows by default, 1,000 rows or 512 KiB for mobile (src/main/daemon/emulation/headless-emulator.ts:109; src/shared/terminal/replay/terminal-scrollback-policy.ts:3).
  - Subscribing sends a snapshot first (P methods/terminal/terminal-multiplex-initial-snapshot.ts:29-35). A client that presents its stream token gets only the missed bytes; otherwise it gets a new snapshot (terminal-subscribe-binary-resume.ts:9-30).
  - Input has a sequence number and an InputAck (applied / delivery-unknown / resend), which stops double typing after reconnect (terminal-stream-protocol.ts:34-48).
  - The desktop viewer claims the PTY size; phones are passive (terminal-multiplex-slot-frames.ts:123-165).
- **Files.** Browse, read, write, diff and git all go through orcad RPC (src/main/runtime/rpc/methods/files/files.ts:49-362; git-diff-methods.ts:24-82).
  - Uploads use 384 KiB base64 chunks.
  - SFTP is used only to install orcad.
- **Pasted images.**
  1. `clipboard.startImageUpload` → `appendImageUploadChunk` (512 KiB) → `commitImageUpload` (src/main/window/clipboard/clipboard-runtime-image-upload.ts:72-125).
  2. The host writes the image to its own temp directory and returns the remote path (src/main/runtime/rpc/methods/clipboard/clipboard.ts:174-197).
  3. The renderer bracket-pastes that path into the PTY (terminal-clipboard-paste.ts:116-130).
- **WSL paths.** Orca maps paths both ways, including `wsl$` UNC paths and `/mnt/c` (src/shared/file-access/wsl-paths.ts:17-95).

### 1.7 Reconnect

- **PTYs survive in the remote daemon.** Losing contact means "unverifiable", never "exited" (docs/agents-md-refs/ssh-execution-boundary.md:5-16).
- **On reconnect** subscriptions are re-sent and binary streams resume with tokens (R requests/remote-runtime-shared-control-subscriptions.ts:105-126).
- **No offline queue.** Only a call refused by an idle-stop is resent, once (E requests/runtime-environment-idle-stop-resume.ts:13-14).

### 1.8 Relay (cloud/)

- **Purpose.** Phones reach hosts without inbound ports. Both sides dial out, and a director assigns cells (C README.md:3-7). Payloads are opaque E2EE (C packages/relay-contract/src/protocol-limits.ts:4).
- **Limits.**
  - Relay JWT 5 min, resume token 30 days, invite 10 min with 5 attempts.
  - Control channel pings every 15 s and closes after 75 s (protocol-limits.ts:9-19).
  - Catalogs over 1 MiB broke every reconnect, so the frame cap is now 8 MiB (protocol-limits.ts:4-6).
- **Region correction.**
  - A host moves only if the new region is at least 25 ms *and* 20% faster (docs/relay-region-correction/RELAY-REGION-CORRECTION-PLAN.md:9,44).
  - Moving live connections failed because two unconditional deadlines force-closed them (PLAN:24). The replacement is "idle cutover": move only with zero clients (RELAY-REGION-CORRECTION-API.md:3-4).
  - Known gaps: always-connected hosts never move; an ambiguous DB result fences the source indefinitely (RELAY-REGION-CORRECTION-IDLE-CUTOVER-PLAN.md:18,113-115).
  - The size of all this is itself the lesson: running a relay is an operations product.

### 1.9 Cross-machine

- **Runtimes dial paired runtimes "for cross-server orchestration"** (E requests/orchestration-environment-transport.ts:21-22).
- **Peer mail is pull-based.** "The server never dials back." The caller long-polls each peer, imports items and acks them (src/main/runtime/orchestration/federation/peer-mail/peer-mail-relay.ts:45-47). Retries back off from 1 s to 30 s (federation-relay-scheduler.ts:1-5).

### 1.10 Known problems worth learning from

1. **Closing a socket path can unlink a live replacement's socket.** `net.Server.close()` did this to a newer daemon, leaving terminals that accepted keys and never ran them (src/main/daemon/AGENTS.md:13-18).
2. **Half-open tunnels never emit close**, so reconnect never triggers (#7718/#7489) (R remote-runtime-socket-liveness.ts:1-2).
3. **A WS ping proves only the nearest hop.** A socket looked "ready" for hours (#39785), hence an end-to-end app heartbeat (remote-runtime-shared-control-app-heartbeat.ts:3-5).
4. **Cellular and Tailscale links swallow pongs** (STA-3320), so Orca waits for 3 consecutive misses (remote-runtime-server-heartbeat.ts:4).
5. **Windows hosts have several hazards:**
   - PowerShell corrupts bytes, hence base64 framing.
   - PowerShell 5.1 stdin hangs (#16432).
   - Antivirus quarantined the install (#23999).
   - The OEM code page garbles paths (#52750).
   - SSH polling tripped EDR (S remote-exec/ssh-remote-powershell.ts:23,45; M install/orcad-remote-readiness-wait.ts:1).
6. **ssh2 library problems:** late SFTP errors crash main (#15479), and loading it at startup blocks main (#35731).
7. **sshd `MaxSessions` exhaustion** has to be handled explicitly (S connection/ssh-session-limit-error.ts:7).
8. **On shared NFS homes, a PID proves ownership only on its own machine** (#29059) (M host-state/orcad-machine-home.ts:1).
9. **The legacy relay migration is still carried**, with a revisit date of 2027-01-15 (S legacy-relay/README.md:3-6,36).

**What to copy:**
- one daemon per machine, owning the PTYs;
- agents run next to their daemon;
- hooks stay on loopback with a token;
- a stdio bridge when forwarding is refused;
- upload from local into per-version directories;
- a protocol range plus capabilities;
- terminal snapshot plus resume token;
- an end-to-end app heartbeat.

**What not to copy:** a JS SSH library, pairing and E2EE for SSH hosts, the relay, and the WSL-specific relays.

---

## 2. Harness constraints when the harness runs on a remote machine

### 2.1 Claude Code

**Login on a headless or SSH machine** [doc] (https://code.claude.com/docs/en/authentication):
- **Interactive login.** "If the browser doesn't open automatically, press `c` to copy the login URL … If your browser shows a login code instead of redirecting back after you sign in, paste it into the terminal." So a plain interactive `claude` in a remote PTY can log in from the local browser. Lumi's "native terminal" view is enough.
- **Long-lived token.** `claude setup-token` creates "a one-year OAuth token". It is printed, not saved, and used as `CLAUDE_CODE_OAUTH_TOKEN`.
  - It "can't establish Remote Control sessions or fetch claude.ai connectors. MCP servers you configure locally still work."
  - `--bare` doesn't read it.
  - It ranks 5th in precedence, after cloud-provider variables, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY` and `apiKeyHelper`, and before `/login` credentials.
- **Storage.**
  - Linux: `~/.claude/.credentials.json`, mode 0600.
  - macOS: "When the Keychain rejects the write, such as when it's locked in an SSH session", Claude falls back to the same file.
  - `CLAUDE_CONFIG_DIR` moves it.
- **Expiry.** `claude auth status --text` shows "Sign-in ends: between … and …". Using Claude does not extend the login.

**Claude Desktop "SSH sessions" is Anthropic's own reference design** for exactly this setup [doc] (https://code.claude.com/docs/en/desktop-ssh, /desktop-ssh-admin, /desktop-ssh-troubleshooting):
- **Installed per user, without sudo,** in `~/.claude/remote/`:
  - `srv/` — a helper `server`, "one folder per version";
  - `ccd-cli/` — Claude Code, "one file per version";
  - `run/` — "the helper's socket and log, and the token that Desktop presents to the helper";
  - `~/.claude/uploads/` — message attachments.
- **No network port.** "the helper listens on no network port … Desktop reaches the helper through the user's SSH connection, over the Unix socket `rpc.sock` … mode 600 and its folder has mode 700."
- **Remote requirements:** SFTP enabled, about 1 GB free in a home that is not `noexec`, and a login shell that runs commands sent over SSH. The default `ssh` timeout is 30 s; through a jump host, more than 90 s is advised.
- **Uses the system `ssh`** (and thus the user's config, agent, ProxyJump and Kerberos), except a built-in client in some Windows installs.
- **Forwarding is forced off.** Desktop "leaves the `ForwardAgent`, `ForwardX11`, `LocalForward`, `RemoteForward`, `DynamicForward`, `Tunnel`, and `GSSAPIDelegateCredentials` settings off". It also skips `RemoteCommand`.
- **Survival.**
  - Processes keep running after disconnect. "If Desktop doesn't connect for 30 days, the helper stops."
  - systemd-logind `KillUserProcesses=yes` kills them at logout.
  - On a Windows remote, processes survive with Microsoft OpenSSH Server 9.5.
- **Plugins vs settings.** Desktop copies user plugins and skills, and the `MCP_` env vars from `claude_desktop_config.json`, with this warning: "Keep secrets out of them unless you trust the machine". It does **not** copy `~/.claude/settings.json` hooks, `.mcp.json` or git credentials. It omits plugin hooks when either side is Windows.
- **Trust warnings.** "Someone who has taken over the remote machine can act as you in Claude, even after you disconnect." "The sign-in's credential is held on the remote machine, so whoever administers the machine … can read it."
- **One writer per conversation.** "don't run `claude --resume` for it while its Claude Code process is still running." This matches the existing single-writer rule.
- **MCP OAuth on a remote machine** is a manual workaround: paste the `http://localhost:` redirect URL into a `curl` on the remote. Lumi's MCP server doesn't need OAuth, but user-configured MCP servers on the remote do.

**Hooks, mod and MCP must reach lumid:**
- **HTTP hooks can target any URL** [doc] (https://code.claude.com/docs/en/hooks).
  - `allowedHttpHookUrls` and `httpHookAllowedEnvVars` are allowlists.
  - Header env interpolation needs `allowedEnvVars`.
  - The default timeout is 600 s.
  - "Connection failure: non-blocking error"; blocking needs `onFailure: "block"`.
- **Mod bridge.** `$.http.fetch` (30 s, 4 MiB body) or `$.process.open`, which is bidirectional stdio from 2.1.336 (notes-claude-code.md §3.1). A cross-origin redirect drops all headers except accept, accept-language, content-type and user-agent (https://code.claude.com/docs/en/plugins/mods/api).
- **Technically these could reach a daemon on another machine through a reverse tunnel.** Every reference product puts the daemon next to the harness instead.

**Remote Control** (relay through claude.ai, for people; cannot be started from a `setup-token` login) is not a Lumi transport.

### 2.2 Codex

**app-server transports** [src+doc]:
- **`--listen` values.** `stdio://` (default), `unix://`, `unix://PATH`, `ws://IP:PORT`, `off` (codex-rs/cli/src/main.rs:599-610; codex-rs/app-server-transport/src/transport/mod.rs:84-89,103,123).
- **Docs** (https://learn.chatgpt.com/docs/app-server):
  - "WebSocket transport is experimental and unsupported".
  - The Unix socket is "WebSocket connections over Codex's default app-server control socket or a custom Unix socket path".
  - "Use plain WebSockets only for localhost or an SSH port-forwarded connection."
  - Overload: JSON-RPC `-32001` "Server overloaded; retry later".
  - `codex --remote` accepts `ws://`, `wss://` and `unix://`.
- **WS auth.** `--ws-auth capability-token` (`--ws-token-file` / `--ws-token-sha256`) or `signed-bearer-token` (`--ws-shared-secret-file`, `--ws-issuer`, `--ws-audience`). It is checked "before JSON-RPC `initialize`".
- **Docs and source disagree.** The docs say "Non-loopback WebSocket listeners currently allow unauthenticated connections by default during rollout". The source at 966b4b19 refuses: "refusing to start non-loopback websocket listener … without auth" (app-server-transport/src/transport/websocket.rs:167-174; websocket-auth/src/lib.rs:279-284).
- **Other source details:**
  - Auth is checked at upgrade only and "does not enforce expiry or revocation after a WebSocket has been established" (websocket-auth/src/lib.rs:286-287).
  - Requests carrying an `Origin` header are rejected, which stops browser drive-by (websocket.rs:100-108).
  - Max decompressed message is 64 MiB (websocket.rs:59).
- **Rejoin.** After `thread/resume` the server replays `item/started` for unfinished items, "including streamed assistant text and the latest 20,000 characters of command output. Replay is best effort." Pending approvals use "the normal approval replay flow when a capable client reconnects" (codex-rs/app-server/README.md:17,61-68).
- **exec-server is Codex's own remote split.** The agent loop stays local, and process and filesystem operations run on a remote `codex exec-server`. It listens on `ws://IP:PORT` by default and can register with an environment registry over a "Noise relay". Tokens require `wss://` or loopback (codex-rs/exec-server/README.md:43-80).
  - Claude Code has no equivalent, so it cannot be Lumi's uniform model. It could become a Codex-only option later [judgment].

**Login on a headless machine** [doc] (https://learn.chatgpt.com/docs/auth):
- **Device code.** `codex login --device-auth` is beta and "preferred for headless". It must be enabled in ChatGPT security settings or workspace permissions first.
- **Callback forward.** `ssh -L 1455:localhost:1455 user@remote`, then `codex login` on the remote.
- **Copy `~/.codex/auth.json`:** "Treat `~/.codex/auth.json` like a password". This doesn't apply if the OS keyring holds the credential.
- **Storage.** `cli_auth_credentials_store` = `file` | `keyring` | `auto` | `ephemeral`. Tokens refresh automatically.
- **Not documented:** whether one `auth.json` can be used on several machines at once.
- **API key:** `printenv OPENAI_API_KEY | codex login --with-api-key`.

**Implication.** Keep the private stdio app-server as a child of the remote lumid. Never open Codex's WS listener and never use its remote-control daemon. Both are unnecessary when lumid sits next to Codex.

### 2.3 Antigravity (note only)

- **Remote Control** controls local sessions from a phone or browser over "encrypted WebRTC" ("Direct" on the LAN, "Relayed" otherwise). It is aimed at people. `agy remote-control start` installs an OS service that "acts as the shared local CLI server" for `agy --server`, an undocumented protocol (https://antigravity.google/docs/remote-control/).
- **App over SSH** (https://antigravity.google/docs/ssh/):
  - It installs `~/.antigravity-hub-server/` over a "managed OpenSSH tunnel", which needs `AllowTcpForwarding yes` on the host and on any ProxyJump.
  - It requires "64-bit Linux (`x86_64` or `arm64`) with `glibc` 2.26+". macOS, Windows and Alpine remotes are not supported.
  - "Your local browser completes the OAuth flow and saves credentials on `<host>`."
  - `agy --hub` serves a web UI "over `localhost` or `ssh -L`" without a cloud relay.
- For Lumi, `agy acp` would run on the remote next to lumid, like Codex. Login is unclear: `agy acp --login` on a remote has not been tested.

---

## 3. Transport patterns (primary sources)

### 3.1 VS Code Remote-SSH

- **Install.** It "will attempt to download on the remote host, and fail back to downloading VS Code Server locally and transferring it". `remote.SSH.localServerDownload` forces either path (https://code.visualstudio.com/docs/remote/ssh, /faq).
  - The server is installed under `~/.vscode-server`. It "is started and stopped by VS Code and is not wired into any user or global login or startup scripts".
  - It is "not intended or licensed for use by other clients".
- **Exact commit pin.** Folders are named `{quality}-{commit}`, downloads use `commit:<hash>/<platform>/<quality>`, and stopped servers are pruned (https://github.com/microsoft/vscode/blob/main/cli/src/tunnels/paths.rs, cli/src/update_service.rs). [inferred] Every client update installs a new server side by side.
- **Connection.**
  - "By default, the server listens to `localhost` on a random TCP port that is then forwarded". An optional per-user Unix socket mode needs OpenSSH 6.7+, doesn't support Windows hosts, and "disables connection multiplexing".
  - Two SSH connections are used: one to install or start the server, one for the tunnel.
  - Auth: "The server is started with a randomly generated key … readable only by the current user", and `/version` is unauthenticated (https://code.visualstudio.com/docs/remote/troubleshooting). Server flags: `--connection-token(-file)`, `--without-connection-token` ("only … if the connection is secured by other means"), `--socket-path` (src/vs/server/node/serverEnvironmentService.ts).
- **Reconnect** (https://github.com/microsoft/vscode/blob/main/src/vs/base/parts/ipc/common/ipc.net.ts `ProtocolConstants`):
  - `KeepAliveSendTime=5000`, `TimeoutTime=20000`, `ReconnectionGraceTime` 3 h, `ReconnectionShortGraceTime` 5 min.
  - `PersistentProtocol` keeps unacknowledged messages and replays them (Ack / ReplayRequest / Pause / Resume).
- **Platform.** Linux needs "kernel >= 4.18, glibc >=2.28, and libstdc++ >= 3.4.25" since 1.99. 1 GB RAM minimum. Windows hosts need the official OpenSSH Server. ControlMaster tips are "(macOS/Linux clients only)".

### 3.2 Zed remote development

- **Install and version.** The binary is `~/.zed_server/zed-remote-server-{channel}-{version}`, and "The version must exactly match the version of Zed itself". Zed downloads on the remote first, falls back to download-locally-and-upload, and `upload_binary_over_ssh` forces upload. Linux builds are static musl (https://zed.dev/docs/remote-development; crates/remote/src/transport/ssh.rs `ensure_server_binary`).
- **Transport.**
  - It shells out to the system `ssh` with `-N -o ControlMaster=yes -o ControlPersist=no`.
  - On Windows clients, "ControlMaster and ControlPath are not supported" (Win32-OpenSSH #405), so Zed falls back to one `ssh -t` session.
  - The protocol runs over the stdio of `ssh … <bin> proxy --identifier <id> [--reconnect]`: protobuf `Envelope`s, each with a u32 little-endian length prefix (crates/remote/src/protocol.rs).
- **Daemon and proxy split.** A long-lived daemon binds Unix sockets, and the per-connection `proxy` bridges ssh stdio to them.
  - The daemon exits after `IDLE_TIMEOUT` 10 min with no connection (crates/remote_server/src/server.rs).
  - `proxy --reconnect` exits with code 90 if no daemon is running (crates/remote/src/proxy.rs).
- **Heartbeat and reconnect.** 5 s interval and 5 s timeout, 5 missed beats, initial connect timeout 60 s, reconnect handshake 15 s, resync 15 s, 3 reconnect attempts. A buffered `VecDeque<Envelope>` is trimmed by ack id and flushed on resync (crates/remote/src/remote_client.rs).
- **What runs where.** Remote: language servers, tasks, terminals. Local: UI, LLM calls, unsaved buffers.

### 3.3 SSH stdio as the transport

- **Precedents.**
  - **git:** `ssh host "git-upload-pack '/project.git'"` (https://git-scm.com/docs/gitprotocol-pack).
  - **Docker** `ssh://` runs `ssh -T … docker system dial-stdio`. That subcommand bridges stdio to the daemon's Unix socket, and the client adds `-o ConnectTimeout=30` (https://github.com/docker/cli/blob/master/cli/connhelper/connhelper.go:55-66,87-99). Docker's docs suggest `ControlMaster auto` / `ControlPersist yes` to reuse connections (https://docs.docker.com/engine/security/protect-access/).
  - **Mutagen** copies agents with `scp` and talks to them "over standard input/output streams". Its default `ConnectTimeout` is 5 s, and it is "only known to work reliably with Bitvise SSH Server on Windows" (https://mutagen.io/documentation/transports/ssh).
  - **DevPod** "connects your local shell with the agent's STDIO" (https://devpod.sh/docs/how-it-works/overview).
- **OpenSSH facts** (https://man.openbsd.org/ssh.1, ssh_config.5, sshd_config.5):
  - `-W host:port` implies `-N -T`, `ExitOnForwardFailure` and `ClearAllForwardings`.
  - `-L local.sock:remote.sock` forwards Unix sockets. `AllowStreamLocalForwarding` defaults to yes; `StreamLocalBindUnlink` defaults to no, so a stale socket file blocks the forward.
  - `ServerAliveInterval` defaults to 0 (off), `ServerAliveCountMax` to 3. The example of interval 15 disconnects "after approximately 45 seconds". `ControlPersist` defaults to no. `ClientAliveInterval` defaults to 0.
- **Windows OpenSSH client has no ControlMaster.** "Client ControlMaster" is listed among features that won't work (https://github.com/PowerShell/Win32-OpenSSH/wiki/Project-Scope), and issue #405 is still open. So on a Windows client, every extra `ssh` invocation pays a full handshake and possibly a passphrase prompt.

### 3.4 Tailscale

- **tsnet** embeds a node in a Go program with a userspace gVisor stack and "No root privileges required" (https://pkg.go.dev/tailscale.com/tsnet).
  - Auth order: `AuthKey` → `TS_AUTHKEY` → OAuth secret → workload identity → interactive login URL. State lives in `Dir/tailscaled.state`.
  - Auth keys expire in 1–90 days, and node keys expire every 180 days (https://tailscale.com/kb/1085/auth-keys).
  - `ListenTLS` needs MagicDNS. Binary size is not documented.
  - Cost: an extra node identity per daemon, plus key management [judgment].
- **WhoIs.** `local.Client.WhoIs(ctx, "ip:port")` returns `{Node, UserProfile, CapMap}`; this is "considered a stable API" (https://github.com/tailscale/tailscale/blob/main/client/local/local.go; client/tailscale/apitype/apitype.go). [inferred] On tagged nodes, UserProfile is a placeholder, so check `Node.Tags`.
- **`tailscale serve`** (https://tailscale.com/kb/1312/serve, /kb/1242/tailscale-serve):
  - It needs HTTPS certificates enabled, and the CLI proxy target must be `http://127.0.0.1`.
  - It sets `Tailscale-User-Login`, `Tailscale-User-Name` and `Tailscale-User-Profile-Pic`, which "are not populated for traffic originating from tagged devices". Funnel traffic has no identity headers.
  - The source strips spoofed copies of these headers and accepts `unix:` targets (ipn/ipnlocal/serve.go).
  - WebSocket support is not stated; [inferred] it works, because serve proxies through Go's `httputil.ReverseProxy`.
- **Tailscale SSH** "claims port 22". The server side runs on Linux and macOS only, and check mode defaults to 12 h (https://tailscale.com/kb/1193/tailscale-ssh).

### 3.5 Cloudflare Tunnel + Access

- **WebSockets** are "supported on all Cloudflare plans".
  - "When Cloudflare releases new code … we may restart servers, which terminates WebSockets connections."
  - Idle connections are closed after an unstated period, and heartbeats are recommended. No frame-size limit is documented (https://developers.cloudflare.com/network/websockets/).
- **Timeouts** (https://developers.cloudflare.com/fundamentals/reference/connection-limits/, checked 2026-12-29):
  - Proxy Read 125 s (HTTP 524; Enterprise can raise it).
  - Proxy Write 30 s, Proxy Idle 900 s, client keep-alive and HTTP/2 idle 400 s, origin TCP connect 19 s.
  - With Tunnel, "the shorter timeout takes precedence".
  - → An app heartbeat every 30 s or less is safe [inferred].
- **Tunnel.**
  - cloudflared opens "four outbound-only connections" to at least two data centres.
  - When a cloudflared instance stops, "long-lived HTTP requests (for example, Websocket) and TCP connections … will be dropped".
  - The origin can be `unix:/path.sock`.
  - The `access: {required, teamName, audTag}` origin setting makes cloudflared validate the JWT itself.
  - Accounts get 1,000 tunnels and 25 replicas per tunnel (developers.cloudflare.com/cloudflare-one/… tunnel-availability, origin-parameters, account-limits).
- **Quick tunnels** are for testing only. They have no uptime guarantee, allow 200 in-flight requests before 429, and don't support SSE (https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).
- **Access for non-browser clients.**
  - Service tokens are sent as `CF-Access-Client-Id` and `CF-Access-Client-Secret` on *every* request (no cookie is returned) and last 8760 h by default (…/service-credentials/service-tokens/).
  - At the origin, validate `Cf-Access-Jwt-Assertion` against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, checking `iss`, `aud`, `exp` and `nbf`. Keys rotate every 6 weeks, and old keys stay valid for 7 days (…/validating-json/).
  - `cloudflared access` opens a browser login, and the docs say "persistent connections may close unexpectedly".
- **SSH through a tunnel:** `ProxyCommand /usr/local/bin/cloudflared access ssh --hostname %h` in `~/.ssh/config`, with a browser login on first use (https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/).

### 3.6 Multiplexing in Go

- **hashicorp/yamux defaults:** keepalive 30 s, write timeout 10 s, stream open timeout 75 s, per-stream window 256 KiB, backlog 256 (https://github.com/hashicorp/yamux/blob/master/mux.go:65-76, const.go:127-128).
  - Per-stream flow control stops a flooding PTY from starving approval events.
- **WebSocket as a byte stream.** `coder/websocket` `NetConn()` turns a WebSocket into a `net.Conn` (https://github.com/coder/websocket/blob/master/netconn.go:48), so the same mux can run over SSH stdio, a local socket or a WebSocket.

### 3.7 Patterns that recur

| | VS Code | Zed | Claude Desktop | Orca | Docker |
|---|---|---|---|---|---|
| Server binary | download remote → else upload; exact commit | download remote → else upload; exact version | installs per version | upload first; per-version dir; protocol range | preinstalled |
| SSH client | system ssh | system ssh + ControlMaster | system ssh (mostly) | ssh2 lib, system ssh fallback | system ssh |
| Carrier | forwarded TCP port (or socket) | stdio → proxy → Unix sockets | SSH → `rpc.sock` (600/700) | forwarded TCP port; stdio bridge fallback | stdio `dial-stdio` |
| Auth beyond SSH | connection token file | none | token in `run/` | pairing + E2EE | socket perms |
| Survives disconnect | grace 3 h | idle exit 10 min | yes; 30 days without a connection | yes; idle exit 15 min | n/a |
| Reconnect | ack + replay buffer | ack + replay buffer | n/a in docs | resubscribe + terminal resume token | n/a |

---

## 4. Implications for Lumi

### 4.1 What runs where

- **One lumid per user per machine** [judgment, matches every reference]. It owns that machine's ledger, its harness processes (PTYs, the private Codex app-server, later `agy acp`) and its loopback endpoints for mod, hooks and MCP. Nothing in §4.1 of harness-design.md changes; the adapters are simply always local to their daemon.
- **Each thread belongs to exactly one machine.** Add a `machine` column to `threads` (and to message addresses) from day one, even with only one machine.
- **The UI connects to N daemons and merges their trees.** It stays stateless. Closing the UI or losing the network must not stop remote work. Schedules on a remote daemon keep firing with no UI connected, which is a feature.
- **Don't split "agent loop here, tools there."** Claude can't do it. Codex exec-server can, but adopting it would give two models.

### 4.2 One protocol, three carriers

- **One framed protocol over any `io.ReadWriteCloser`** [judgment]:
  - **Local:** Unix socket in `~/.lumi/run/` (dir 0700, socket 0600), or a Windows named pipe with a current-user-only DACL.
  - **SSH stdio, day one:** the UI runs the user's `ssh -T -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 <host> ~/.lumi/bin/<ver>/lumid attach`. `attach` starts the daemon if it isn't running and then splices stdio to the local socket. This is the Docker `dial-stdio` and Zed `proxy` pattern, and it needs no `AllowTcpForwarding`, which Antigravity requires and VS Code assumes, and no listening port. Leave host-key policy to the user's config; never set `StrictHostKeyChecking=accept-new`.
  - **WebSocket, later and only if needed** (phones, browsers): the same frames over `wss`.
- **Tailscale and Cloudflare go through SSH at first.** Tailscale is just an SSH host name, via MagicDNS or Tailscale SSH. Cloudflare is the user's `ProxyCommand cloudflared access ssh`. Document both; build neither.
- **Windows clients have no ControlMaster.** Keep **one long-lived `ssh` process per machine** and multiplex inside it. Batch the install steps (probe, upload, start) into as few `ssh` invocations as possible.

### 4.3 Multiplexing

- **Run yamux (or similar) over the carrier** [judgment]:
  - stream 0 is control RPC (JSON-RPC lines: hello, commands, event subscription);
  - one stream per attached terminal carries raw PTY bytes plus resize;
  - one stream per bulk transfer (uploads, large file reads).
- **Per-stream windows stop a `cat bigfile` in a PTY from delaying approvals.** A MyGo terminal takes `Conn io.ReadWriteCloser`, so a yamux stream plugs in directly.
- **Turn on compression only for event and text streams on slow links.** This is a later optimisation.

### 4.4 Auth per carrier

- **Local socket:** OS permissions only.
- **SSH:** SSH is the authentication. `attach` connects to the user-only socket, so no pairing or token is needed. VS Code and Claude Desktop add a token file. That is optional defence in depth and not needed day one [judgment].
- **WebSocket (later)** needs all of the following [judgment]:
  - (a) a front door that authenticates: validate the `Cf-Access-Jwt-Assertion` JWT, or check Tailscale identity with WhoIs or the `Tailscale-User-Login` header against an allowlisted login (no tagged sources);
  - (b) a per-device bearer token, stored only as a hash and compared in constant time (Orca);
  - (c) refuse requests with an `Origin` header, as Codex does;
  - (d) authenticate before any RPC;
  - (e) refuse to bind non-loopback without (a) and (b), as Codex does.
- **Don't build pairing, E2EE or a relay.**

### 4.5 Reconnect: snapshot + replay

- **The ledger is the replay buffer.** `events` are already append-only per thread, so give each event a monotonically increasing sequence number per daemon.
  1. The UI's hello carries its last sequence number.
  2. The daemon streams `events > seq` from SQLite, then switches to live.
  3. If the cursor is unknown or too old, the daemon sends a snapshot first: threads, states, the "等你处理" list, pending approvals and questions. Then it continues live.
  - Unlike VS Code and Zed, no in-memory ack buffer is needed; the cursor is the ack.
- **UI→daemon commands carry idempotency keys** (messages already have them), so blind resend after reconnect is safe. Terminal input needs the same: Orca's InputAck "applied / delivery-unknown / resend".
- **Terminals.**
  - On attach, send a screen snapshot plus a byte offset; on a quick reattach, send bytes after that offset.
  - Simplest workable snapshot [judgment, to verify]: a raw ring buffer (~1 MiB), plus a PTY resize nudge that makes Claude's TUI repaint.
  - Better: a headless VT emulator in lumid, as Orca keeps a headless xterm, if MyGo's emulator is usable without a UI.
  - The desktop viewer owns the PTY size.
- **Liveness.**
  - Send an end-to-end app-level heartbeat from the daemon every 10–15 s, and declare the link dead after about 30 s. Use `ServerAliveInterval=15` at the SSH layer as well.
  - Don't trust carrier pings: half-open tunnels never close, and a ping proves only the nearest hop (Orca #7718, #39785).
  - Probe immediately after OS resume.
  - Redial with backoff (Orca: 1 s → 30 s). Show "unverifiable", never "exited", while disconnected.
- **Harness links don't drop with the network.** The daemon↔harness channels are local, so only the UI↔daemon link drops. Codex's best-effort rejoin replay is not needed.

### 4.6 Version negotiation

- **Hello exchange:** `{protocol, minProtocol, build, capabilities[]}` in both directions. Refuse with a clear "UI too old / daemon too old" verdict. Raise `protocol` only for breaking changes and add features as capabilities (Orca). Don't require exact versions as VS Code and Zed do [judgment].
  - Reason: a lumid restart kills its PTY children (harness-design §3 has no PTY keeper), so a daemon must be allowed to lag the UI until it is idle.
- **The mod ships inside the daemon's version directory** and is loaded per launch with `--plugin-dir`. The daemon↔mod protocol is therefore always same-version, and only UI↔daemon needs a range.

### 4.7 Remote install and upgrade

- **Build static, CGO-free Go binaries** for linux, darwin and windows × amd64 and arm64 [judgment]. This needs a pure-Go SQLite driver, otherwise cross-compiling is painful. Static binaries avoid the glibc floors VS Code (2.28) and Antigravity (2.26) hit.
- **Install steps:**
  1. **Probe:** `uname -sm`, else PowerShell.
  2. **Upload from the local machine by default.** This works on hosts with no internet route to the release server; it is Orca's default and VS Code's fallback. Use stdin (`cat > tmp && mv`) rather than requiring SFTP, which Claude Desktop does require. Verify sha256.
  3. **Place it in** `~/.lumi/bin/<version>/`, and prune versions no running daemon uses.
- **Upgrade.**
  - When the UI is newer and the daemon has no running turn, offer a restart into the new version: harness sessions come back with `--resume` / `thread/resume`.
  - While turns are running, keep talking to the old daemon within the protocol range, and ask before ending live PTYs (Orca asks too).
- **Starting and surviving.**
  - Start detached with `setsid`/`nohup` (Orca).
  - Document that systemd-logind `KillUserProcesses=yes` kills it at logout, and that Windows hosts need OpenSSH Server 9.5+ for processes to outlive the connection (Claude Desktop docs).
  - A user systemd unit with linger stays the user's choice.
  - No idle exit while threads, schedules or pending messages exist.
- **Don't install or update the harnesses on the remote.** The user installs `claude`, `codex` and `agy` there, as on the local machine.

### 4.8 Harness login on the remote

- **Lumi never moves credentials.** The user logs in on the remote through Lumi's native-terminal view of a remote PTY:
  - Claude: `claude`, then `c` to copy the URL, then paste the code. Alternatively `claude setup-token` locally and put `CLAUDE_CODE_OAUTH_TOKEN` in a remote harness instance, accepting no Remote Control and no claude.ai connectors.
  - Codex: `codex login --device-auth`, which must first be enabled in ChatGPT settings.
- **Harness-instance secret references resolve on the daemon's machine.** Never sync a local API key to a remote.
- **Surface expiry.** Read `claude auth status --text` "Sign-in ends" on the remote and show it, because unattended remote threads stop when it lapses.

### 4.9 Cross-machine thread messaging: not day one

- **Day one:** threads talk only within their daemon. The five MCP tools act on the local daemon.
  - The common case, "the repo lives on the box", puts the orchestrator and its workers on the same machine anyway.
  - The UI can still show and `@` threads across machines for the *user*.
- **Prepare for later:** globally unique thread ids (machine id + ULID) and a `to` address that can name a remote machine, so federation needs no migration.
- **If it's ever needed** [judgment]:
  - The laptop daemon dials the remote daemon over the same SSH carrier.
  - Store-and-forward outbox, pull-based as in Orca's peer mail ("the server never dials back"), which fits laptop→server reachability.
  - Messages from another daemon get source labels and never count as user consent. A compromised remote must not be able to approve anything locally.

### 4.10 Files, diffs, image paste

- **Paths are opaque strings plus the owning machine's OS.** The UI never joins, normalises or opens them locally.
- **All reads, diffs and git views come through daemon RPC,** with bulk data on its own stream. "Open in editor" for a remote thread hands off to the user's tool, such as `code --remote ssh-remote+<host> <path>` or `zed ssh://<host>/<path>` [judgment, unverified].
- **Image paste:**
  1. The UI streams the bytes in chunks; Orca uses 512 KiB.
  2. The daemon writes `~/.lumi/uploads/<sha256>.<ext>` on its machine (Claude Desktop uses `~/.claude/uploads/`).
  3. Delivery:
     - **Codex:** `turn/start` with `UserInput::LocalImage {path}` or an inline `Image {url: data:…}` (codex-rs/app-server-protocol/src/protocol/v2/turn.rs:467-515).
     - **Claude:** a path in the prompt or a bracketed paste into the PTY (Orca). Whether mod `prompt.submit` accepts images is **unverified**.

### 4.11 Security (remote access = remote code execution)

- **Anyone who reaches the daemon can run code as that user:** spawn a bypass-permission thread, or type into a PTY. So:
  - no TCP listener for the UI protocol by default;
  - a user-only socket;
  - SSH as the only remote carrier at first.
- **Loopback TCP is reachable by every local user on a shared remote host.**
  - Bind mod, hook and MCP endpoints to `127.0.0.1` only, never `0.0.0.0`.
  - Make each thread's URL contain 128-bit random secrets, not sequential ids, and compare them in constant time (Orca's hook token).
  - For HTTP hook headers, list the variable in `allowedEnvVars`, or carry the token in the URL path.
  - A no-TCP alternative is a mod `$.process.open` → `lumid bridge`, plus stdio MCP and command hooks going through the user-only socket. It's more moving parts and only worth it if shared hosts matter [judgment].
- **Turn off agent and port forwarding on Lumi's SSH connection** (as Claude Desktop does), so agents on the remote cannot use the user's forwarded SSH agent.
- **Copy nothing secret to the remote.** Warn that whoever administers the remote can read harness credentials and act as the user (Claude docs).
- **Never expose Codex's WS listener.** If Lumi later adds WebSocket, follow §4.4.

### 4.12 Not to build (day one)

Relay, pairing/E2EE, tsnet embedding, a WebSocket listener, Cloudflare or Tailscale integrations, daemon federation, file sync, harness installation, credential sync, a JS-style SSH library (use the system `ssh`).

### 4.13 Day-one checklist and open items

- **Build:**
  - local socket + SSH-stdio carrier;
  - `lumid attach`;
  - upload-install into per-version directories;
  - the hello handshake with protocol range and capabilities;
  - cursor replay plus snapshot;
  - mux with a separate terminal stream;
  - the `machine` column;
  - secret per-thread loopback URLs.
- **Verify:**
  - a Claude TUI repaint on reattach (resize nudge);
  - mod `prompt.submit` with images;
  - Windows remotes: named pipe plus `attach` under `cmd`/PowerShell over OpenSSH, and process survival on 9.5+;
  - `KillUserProcesses` behaviour;
  - `codex login --device-auth` availability on the user's plan;
  - whether `agy acp` can log in on a remote.
