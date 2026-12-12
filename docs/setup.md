# Setup

[简体中文](setup.zh-CN.md) · [Back to README](../README.md)

## Connect real devices on Linux

On the Hub and each device, install Node.js 24 or later, get a copy of the project, and run `npm ci`. Run the connector as the OS user whose agent sessions you want to see.

On the Hub, create `~/.config/everysession` and copy `examples/hub.json` to `~/.config/everysession/hub.json`. Set the HTTPS origin, a strong unique web password, and a random token for each device. Protect the file with `chmod 600 ~/.config/everysession/hub.json`. From the project directory, start the Hub with `npm start`. Set `EVERYSESSION_HUB_CONFIG` to use a different configuration path.

The Hub listens only on `127.0.0.1`. Use an [HTTPS access method](#reach-a-hub-on-a-private-network) to reach it from other devices. Keep `secureCookie: true` (the default) so browsers only send the login cookie over HTTPS. Use `false` for local HTTP development.

On each device, copy `examples/agent.json` to `~/.config/everysession/agent.json`. Set the device ID and token to the corresponding Hub registry entry, and set the URL to `wss://<your-domain>/agent`. Keep only the backend entries you use, give each a stable unique ID, and set any executable paths. Protect the file with `chmod 600 ~/.config/everysession/agent.json` and start the connector with `npm run agent`. Set `EVERYSESSION_AGENT_CONFIG` to use a different configuration file.

Hub and connector data default to separate subdirectories of `~/.local/share/everysession`. On Windows the configuration and data use `%LOCALAPPDATA%\EverySession`. Set `dataDir` in the relevant configuration file to override its data directory.

| Backend     | Device setup                                                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | Install and sign in to the Codex CLI. Point `command` at the CLI if it is outside `PATH`. Use a recent Codex CLI with the app-server history and settings APIs. The shared daemon was tested with Codex 0.175.0. |
| Claude Code | Install and sign in to Claude Code, then set `executable` to the binary. Set `configDir` when using a custom Claude configuration directory.                                                                     |
| Antigravity | Install `agy` and sign in with `agy acp --login`. Use `command` if a custom executable path is needed.                                                                                                           |

### Codex transports

Set `transport` on a Codex backend in `agent.json`. Omit it to use the shared daemon.

| Transport | Behavior                                                                                                                                                                                                                                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `daemon`  | Default on Linux, macOS and Windows. Uses WebSocket over the control socket under `CODEX_HOME`, usually `~/.codex/app-server-control/app-server-control.sock`. The connector can start the local daemon using the backend environment. Set `daemonAutoStart: false` when another service manages it. Use `socketPath` to connect to a custom endpoint. |
| `desktop` | Explicit experimental option for the private desktop IPC protocol. Uses a standalone app-server for saved history and connector-owned turns. Use the desktop app for desktop approvals or compaction.                                                                                                                                                  |
| `stdio`   | Runs a standalone app-server for connector-owned sessions and provides a fallback when the shared daemon is unavailable.                                                                                                                                                                                                                               |

For a terminal session you also want to control from the web, use the same daemon from both clients.

```sh
codex app-server daemon version
codex --remote "unix://${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"
```

Codex 0.175.0 also accepts `unix://` for its default control socket. Use the configured absolute path if you set `socketPath`. EverySession follows an active daemon thread when you open it. For approval or input requests the server does not deliver to the web connection, the page directs you to the originating client. A regular terminal `codex` uses a different process. EverySession can read its saved history and infer activity from rollout files. Control those active turns in their terminal.

#### Windows shared daemon

Use the native Windows Codex CLI (tested with 0.175.0). Start it from your signed-in desktop session, then use the same daemon from the terminal and EverySession.

```powershell
codex app-server daemon start
codex app-server daemon version
```

> [!NOTE]
> With Codex 0.175.0 on Windows, the native TUI failed its daemon connection check with `--remote unix://`. The explicit `unix://C:/...` form had the same failure, and `unix:///C:/...` produced a drive-relative path and socket error 10050. A [related Windows AF_UNIX report](https://github.com/openai/codex/issues/22965) documents the same socket error in the Desktop SSH flow.
>
> The native TUI opened with `codex --remote ws://127.0.0.1:28888` when a temporary loopback relay forwarded its WebSocket bytes to `codex app-server proxy --sock <daemon-socket>`. This keeps the existing daemon running. A loopback relay gives local clients access to the daemon. Restrict access to the intended user and stop the relay after use. In an SSH TTY with `TERM=dumb`, set `$env:TERM = "xterm-256color"` before opening the TUI.

The Windows connector uses Codex's own `app-server proxy` to reach the AF_UNIX control socket. Set `command` to an absolute `codex.exe` path or set `EVERYSESSION_CODEX_EXECUTABLE` if an older launcher appears first on PATH. Start custom socket endpoints separately.

The connector reports desktop IPC availability in Devices. With IPC it can follow the desktop owner for live state, input, stopping, settings, and native questions. Without IPC, the default Windows daemon can resume desktop sessions once the app releases their writer locks. Browsing alone does not resume a session. The desktop may retain a lock after a turn ends. Unloaded desktop sessions stay read-only while locked, when lock support cannot be confirmed, or with a custom socket.

#### Share the daemon with Codex Desktop on Windows

With the default installation, quit Codex from the system tray and run `deploy\windows\shared-desktop.ps1` in Windows PowerShell. The launcher opens the installed desktop app with your usual profile. The normal shortcut still runs a separate server. Finish any active turns before switching because they cannot move between processes.

This requires the Microsoft Store app, Node.js, and the default EverySession configuration and Codex daemon locations. The launcher sets `CODEX_APP_SERVER_WS_URL` for the app, listens on a random loopback port with a per-launch access path, rejects browser origins and forwards connections through `codex app-server proxy` to the default socket. The relay exits with the app. The shared server has its own environment and tools. Both clients can inherit thread settings and permissions. Check desktop-specific tools separately.

## Run the connector at logon on Windows

Run `npm ci` in the checkout and configure `%LOCALAPPDATA%\EverySession\agent.json` using the [connector example](../examples/agent.json). From PowerShell, install the [connector task](../deploy/windows/install-connector.ps1) as the Windows user who owns the sessions.

```powershell
.\deploy\windows\install-connector.ps1
schtasks /run /tn "EverySession Connector"
```

The task runs at logon using **InteractiveToken** (only while this user is logged on), so the connector can access the user's desktop session. It runs `agent-supervisor.mjs`, which restarts an exited connector after a fixed five-second delay. The supervisor writes `connector.log` in the connector data directory and rotates it once at 1 MB. It also writes `supervisor.pid` while running. Task Scheduler retries the supervisor itself if it fails. [Windows ScheduledTasks reference](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtaskprincipal)

Both EverySession tasks run in the background without a console window. The installers use `conhost --headless` on Windows 10 version 1809 and later and a hidden PowerShell launcher on older versions. Running either installer again updates the named task in place. To find the tasks in Task Scheduler, enable **View → Show Hidden Tasks**. You can also inspect or stop them from PowerShell.

```powershell
Get-ScheduledTask -TaskName 'EverySession Connector', 'EverySession Proxy'
Stop-ScheduledTask -TaskName 'EverySession Connector'
```

Use `-ProjectDirectory`, `-ConfigPath`, `-NodePath`, and `-TaskName` to override the checkout, configuration, absolute path to `node.exe`, and task name. By default the installer finds the checkout relative to the script and resolves `node.exe` from PATH. If you set `EVERYSESSION_AGENT_CONFIG`, keep it consistent with `-ConfigPath`. Use `-Uninstall` with the same task name to stop and remove the task. The task leaves connector data on disk.

### Start the device proxy at logon (optional)

Install `sing-box.exe` and `curl.exe` where the logon user can run them. Install OpenSSH if you use SSH exits. Run setup before registering the [proxy task](../deploy/windows/install-proxy.ps1).

```powershell
node .\deploy\session-proxy\controller.mjs setup "$env:LOCALAPPDATA\EverySession\agent.json"
.\deploy\windows\install-proxy.ps1
schtasks /run /tn "EverySession Proxy"
schtasks /run /tn "EverySession Connector"
```

Start the proxy task first when starting both manually or restart an already running connector after setup. The proxy task supervises `controller.mjs serve` and relaunches it after five seconds if it exits. Use `-NodePath`, `-ProjectDirectory`, `-TaskName`, or `-Uninstall` as with the connector. For a custom environment, both installers accept `-EnvironmentFile` pointing to a Node env file. For example, put `EVERYSESSION_SING_BOX=C:/Tools/sing-box.exe` in the proxy task's file if sing-box is outside PATH. Use the same `EVERYSESSION_PROXY_DIR` for setup and both tasks if you override it. See [Device proxy](proxy.md) for backend bindings.

Task Scheduler retries task failures at one-minute intervals, up to 999 times. The supervisors recover their child processes directly, including when headless `conhost` would report a child's failure as a successful exit. On startup the proxy controller automatically recovers a lock left by an exited process and logs the recovery.

With the shared Codex transport, leave `daemonAutoStart` enabled if you want the connector to run `codex app-server daemon start` when the daemon is missing. It passes the Codex backend's proxy environment at launch. An existing daemon keeps the environment of the process that started it. See [Proxy environment for the Codex daemon](proxy.md#proxy-environment-for-the-codex-daemon).

## Reach a Hub on a private network

Keep the Hub listening on `127.0.0.1:18449`. Choose a single HTTPS hostname. In `hub.json`, set `origin` to the browser URL without a trailing slash, such as `https://sessions.example.com`. In each `agent.json`, set `url` to the same host with the `wss` scheme and the `/agent` path, such as `wss://sessions.example.com/agent`.

### 1. Tailscale or WireGuard (recommended)

Join the Hub host, connector devices and browser devices to the same private network. For Tailscale, enable MagicDNS and HTTPS certificates in the tailnet, then run this on the Hub host. [Tailscale Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve)

```sh
tailscale serve --bg --https=443 http://127.0.0.1:18449
```

Use the HTTPS hostname printed by Serve as `origin`, for example `https://hub.example.ts.net`, and set `url` to `wss://hub.example.ts.net/agent`. Use Serve to keep access within your tailnet. For WireGuard, bind your HTTPS proxy to the WireGuard interface, use private DNS for `sessions.example.com`, and configure a certificate trusted by browsers and connector devices. Point the proxy upstream to `127.0.0.1:18449` on the Hub host. The Caddy reverse proxy below also works on that host with the WireGuard address bound and the certificate configured.

### 2. Cloudflare Tunnel

Run `cloudflared` on the Hub host. In the Cloudflare dashboard create a tunnel, install its connector, and add a published application route for `sessions.example.com` with service type **HTTP** and origin `127.0.0.1:18449`. Cloudflare terminates public HTTPS and the tunnel uses an outbound connection, so you can run it without a VPS. [Cloudflare Tunnel setup](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)

Keep WebSockets enabled for `/agent`. Exclude `/api/*` from caching and keep streaming responses unbuffered. The Hub already sends `Content-Type: text/event-stream` on `/api/events` so `cloudflared` streams it. Any proxy you add in between must preserve this header and flush events. If you use Cloudflare Access, ensure its policy permits the connector's WebSocket handshake. [Cloudflare streaming guidance](https://developers.cloudflare.com/tunnel/troubleshooting/)

### 3. Reverse SSH tunnel and a VPS

Point `sessions.example.com` at the VPS. On the Hub host, set up an SSH alias named `vps` with noninteractive authentication and verify its host key. Put this unit in `~/.config/systemd/user/everysession-tunnel.service` on the Hub host. The reverse port stays on the VPS loopback.

```ini
[Unit]
Description=EverySession reverse SSH tunnel

[Service]
ExecStart=/usr/bin/ssh -NT -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 127.0.0.1:28449:127.0.0.1:18449 vps
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

Run `systemctl --user daemon-reload` and `systemctl --user enable --now everysession-tunnel.service`. The VPS SSH server must allow remote forwarding. Keep `GatewayPorts no` (the OpenSSH default) or use `clientspecified` to honor the loopback bind. The systemd restart and SSH keepalives reconnect the tunnel after a failure.

On the VPS, use this nginx configuration inside the `http` context. Supply a TLS certificate and its key for the hostname. Proxy the entire site so the browser, API, event stream, and connector share the same origin.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name sessions.example.com;
    ssl_certificate /etc/ssl/sessions.example.com/fullchain.pem;
    ssl_certificate_key /etc/ssl/sessions.example.com/privkey.pem;

    client_max_body_size 32m;

    location / {
        proxy_pass http://127.0.0.1:28449;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_buffering off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```

With Caddy, the site name enables automatic HTTPS. `reverse_proxy` handles the WebSocket upgrade and `flush_interval -1` flushes the event stream. Caddy leaves stream duration unlimited by default. [Caddy reverse proxy reference](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

```caddyfile
sessions.example.com {
    reverse_proxy 127.0.0.1:28449 {
        header_up X-Real-IP {http.request.remote.host}
        flush_interval -1
    }
}
```

### Client IP and login rate limiting

Keep `trustProxy: false` unless a trusted proxy always overwrites `X-Real-IP` with the actual client IP and the Hub port is reachable only by trusted local processes. Through a tunnel the Hub sees a loopback TCP peer, so it cannot tell which local process forwarded the request. With the direct-to-VPS nginx or Caddy example above, set `trustProxy: true` to rate-limit logins per client. With Tailscale Serve or Cloudflare Tunnel, leave it false unless you add a trusted proxy that derives and overwrites this header. When false, requests forwarded from the same peer share a login limit.

## Use other sessions from the command line

Agents launched by the connector inherit `agent-bridge` on their `PATH`. For independent terminals and existing daemons, run `npm install -g .` in the project checkout and make sure the npm bin directory is on their path. This installs both `agent-bridge` and the compatible `everysession-bridge` name. Run `agent-bridge help` for common actions or `help --all` for the full list.

```sh
agent-bridge sessions --search example
agent-bridge show example123 --turns 3
agent-bridge send example123 "Check the latest test results" --wait
agent-bridge send example123 "Review this screenshot" --file screenshot.png
```

- Use `show <session> --follow` to stream text and activity until the session stops running or needs input. Set `--timeout` in seconds. Use plain `show` for JSON or history.
- Use `stop --task <id>` with a message ID from `send` or `tasks` to withdraw one message waiting for a device or queued for the next turn. Once it starts, withdrawal fails. `stop <session>` clears the entire session queue and interrupts the current turn.
- List models and reasoning efforts with `models <device> <agent>`. Change either value for one session with `settings <session> --model <model> --effort <effort>`. Manage global settings at `/settings` in the web UI.
- Attach images and documents to messages with `send --file` or `new --file`. Repeat `--file` for multiple attachments. Use `scp` to copy files and `rsync` to sync directories.
- Use device/backend/ID, a full ID or a unique prefix of at least six characters for `<session>`. Use `show --all` for interjections and activity. Use `tasks --session <session> --json` for sender, turn and delivery details. The caller supplies the sender session for replies.
- `send` returns a message ID. Receipts distinguish a new turn, steering, waiting for the next turn and waiting for an offline device. A submission can still be awaiting confirmation. Answer one blocking question with text or multiple questions with a JSON object keyed by question ID. Handle approvals and private input in the client.
- `wait <task>` retrieves the matching turn and fails explicitly if it cannot verify the reply. Multiple messages can share a turn. `wait <session>` waits for idle. Background work can continue after either returns. Waits reconnect until the deadline. After a timeout, reuse the same ID.
- Check `cached` and `syncedAt` in `show --json` for freshness. Exit code 2 means timeout and 3 means input or approval is pending.

## Global settings

Open **Settings and account → Settings** in the sidebar, or go directly to `/settings`. The General and Models pages show which value applies at the selected scope. Reset removes the stored override at that scope. Device configuration takes priority over Hub settings. A backend override takes priority over its device default, followed by the global default and the built-in value. In particular, an explicit `execution` in `agent.json` takes precedence; remove that field if you want the Hub to choose the initial permission mode. Leave `maxExecution` in place to cap permissions on the device.

The device list shows the connector version, Codex transports, desktop IPC availability, and proxy controls. The Hub saves settings while a device is offline and applies them on reconnect. Older connectors continue to work and are marked as needing an update for settings. Updating a setting leaves active turns running.

| Setting                   | Codex 0.175                                                 | Claude Code 2.1.x                                              | Antigravity 1.5.x                                                       |
| ------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Model and effort defaults | Sent when starting a new thread                             | Passed to the SDK for a new session                            | Set through ACP for a new session                                       |
| Speed                     | App-server service tier, subject to model support           | SDK Fast mode, when the model supports it                      | ACP does not advertise a speed option                                   |
| Auto-compaction           | Token limit through the start configuration of a new thread | SDK auto-compaction window in tokens, applied on the next turn | Disabled because the ACP session does not expose a verifiable threshold |

See the [Codex app-server protocol](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/app-server/README.md), [Claude Code environment variables](https://code.claude.com/docs/en/env-vars), [Claude Fast mode](https://code.claude.com/docs/en/fast-mode), and [Antigravity ACP documentation](https://antigravity.google/docs/ide/extensions/acp/). EverySession does not rewrite the agents' configuration files.

Language, theme, default sidebar view, the stop confirmation, the context warning threshold, and automatic image previews apply only in the current browser. Files limits uploads at both the Hub and connector. The default is 20 MiB per file and can be lowered globally. Trash retention is set per device and defaults to seven days. **Account and security** can sign out every browser. The password and device tokens are managed in `hub.json`.

### Sidebar shortcuts

Choose **Settings → Sidebar** to show, hide, or reorder devices and agents and to switch between icons and icons with names. These preferences are local to the browser. Hidden shortcuts are still reachable from the overflow menus and the filter panel. Devices use recent session activity until you set a custom order. Device badges count sessions awaiting an answer or approval.

### Agent registry

A new agent only needs a backend adapter. The UI discovers agents by the capability kind in the connector's hello message (the existing `backend` field) and uses the reported display name and feature flags. Adapter IDs remain specific to each device. The optional [registry](../public/js/agents.js) adds a short name, icon, accent color, and fallback UI defaults. An unregistered kind gets a letter avatar and a stable color.

## Security and permissions

A single Hub password grants the ability to run code on every connected device with that device's connector account and backend permissions. The sign-in cookie lasts 30 days. See [SECURITY.md](../SECURITY.md) before allowing remote access.

### Session permissions

Set the initial choice for a new web session in General settings or on the backend in `agent.json`. Each session remembers its own choice on the device. Changes during a turn take effect on the next turn. A session opened elsewhere inherits its existing policy until you choose a mode. Code execution initiated in the terminal continues under the terminal's own settings.

| Choice                  | Codex                                                                                                           | Claude Code                                                                                              | Antigravity                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Ask (`default`)         | Workspace-write with on-request escalation                                                                      | Normal permission mode. The connector declines tools requiring extra approval and shows agent questions. | The device review profile prompts for approval in the browser.        |
| Auto-edit (`auto-edit`) | Workspace-write with no escalation prompts. In-sandbox commands can run, and actions requiring escalation fail. | Native `acceptEdits`.                                                                                    | Native ACP `accept-edits`.                                            |
| Full access (`yolo`)    | Full filesystem access with no approval prompts.                                                                | Approves tool callbacks. Agent questions remain interactive.                                             | A separate ACP process started with `--dangerously-skip-permissions`. |

The Hub password gives access to the permission control. The browser asks for confirmation before switching to Full access. Set `maxExecution: "default"` to allow Ask only or `maxExecution: "auto-edit"` to allow the first two choices. The default maximum is `"yolo"`. The device enforces the maximum also for Bridge calls. Changes to the device file take effect when its connector restarts. On a shared Codex daemon, explicit web-selected policies can affect other clients of the same thread. Use a separate Codex home or stdio when you need isolation.

Antigravity uses a separate review profile and native execution modes. Each ACP process retains its own in-memory view of the conversation. EverySession reloads from disk on a policy or external conversation change when the cached copy is stale. Use an agy version with `--cli_dir_name` and ACP Default and Accept edits modes.

Bridge accepts `--permission ask|auto-edit|full` on `new` and `send`. By default, `send` inherits the session permission. A send with an explicit permission waits for the current turn to finish. When submitting the message, the connector saves that permission for subsequent turns in the session. Check it with `show <session>`.

### Manage sessions

Use the session menu to archive, unarchive, or delete. The Archived filter in the sidebar and overview shows archived work. Use **Select sessions** in the sidebar for bulk actions. The connector must be online. Active sessions and sessions with queued work need to finish or be stopped before deletion.

Codex uses the native thread APIs. Claude transcripts and Antigravity conversations are backed up under the connector's `dataDir/trash` before deletion. For native deletion, the connector saves a copy first and the agent removes the original. Trash stays on the device for seven days by default. Archive is reversible from the web. Recovering deleted files requires access to the device. Bridge supports `archive`, `unarchive`, and `delete --yes` with multiple session references.

## Run as user services on Linux

Place the checkout at `~/.local/share/everysession/app` and run `npm ci` there, or adjust `WorkingDirectory` in the example units. Make sure `node` and the required agent CLIs are available in the user service’s PATH. For a version-managed Node installation, set an absolute Node path in `ExecStart` or configure the service’s PATH.

Copy the units you need from `deploy/systemd/` into `~/.config/systemd/user/`. On a Hub host, enable the Hub unit. On a device, run proxy setup first if using the proxy unit, then enable the proxy and connector that apply to that device.

```sh
mkdir -p ~/.config/systemd/user
cp deploy/systemd/everysession-*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now everysession-hub.service
systemctl --user enable --now everysession-proxy.service
systemctl --user enable --now everysession-connector.service
journalctl --user -u everysession-hub -u everysession-connector -u everysession-proxy -f
```

The proxy user service restarts a crashed controller after five seconds. The controller automatically recovers stale locks and logs the recovery in the journal.
