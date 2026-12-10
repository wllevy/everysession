# EverySession

[简体中文](README.zh-CN.md)

EverySession is a self-hosted web workspace for browsing and continuing Codex, Claude Code, and Antigravity sessions across your devices. A Hub serves the web UI. Each device runs a connector that reads its local sessions and calls its local agent.

## Try the demo

Install Node.js 24 or later, then run these commands from the project directory.

```sh
npm ci
npm run dev
```

Open <http://127.0.0.1:18450> and sign in with `dev`. The three simulated devices have sample sessions, questions, and activity. The demo uses temporary data and needs no agent accounts. Set `EVERYSESSION_DEV_PORT` to choose a different port. The interface follows your browser language. Switch between English and Simplified Chinese in **Settings and account**.

## Connect real devices on Linux

On the Hub and each device, install Node.js 24 or later, get a copy of the project, and run `npm ci`. Run the connector as the OS user whose agent sessions you want to see.

On the Hub, create `~/.config/everysession` and copy `examples/hub.json` to `~/.config/everysession/hub.json`. Set the HTTPS origin, a strong unique web password, and a random token for each device. Protect the file with `chmod 600 ~/.config/everysession/hub.json`. From the project directory, start the Hub with `npm start`. Set `EVERYSESSION_HUB_CONFIG` to use a different configuration path.

The Hub listens only on `127.0.0.1`. For remote access configure an HTTPS reverse proxy on the Hub host. This Caddy example forwards both the device WebSocket and browser event stream.

```caddyfile
sessions.example.com {
    reverse_proxy 127.0.0.1:18449 {
        header_up X-Real-IP {remote_host}
        flush_interval -1
    }
}
```

Use your actual DNS name and certificate. Set `trustProxy` only when the local reverse proxy overwrites `X-Real-IP` with the client's address. Keep `secureCookie: true` (the default) so browsers only send the login cookie over HTTPS. Use `false` for local HTTP development.

On each device, copy `examples/agent.json` to `~/.config/everysession/agent.json`. Set the device ID and token to the corresponding Hub registry entry, and set the URL to `wss://<your-domain>/agent`. Keep only the backend entries you use, give each a stable unique ID, and set any executable paths. Protect the file with `chmod 600 ~/.config/everysession/agent.json` and start the connector with `npm run agent`. Set `EVERYSESSION_AGENT_CONFIG` to use a different configuration file.

Hub and connector data default to separate subdirectories of `~/.local/share/everysession`. On Windows the configuration and data use `%LOCALAPPDATA%\EverySession`. Set `dataDir` in the relevant configuration file to override its data directory. The optional bridge command can be installed with `npm install -g .` from the project checkout. Its command name is `everysession-bridge`.

| Backend     | Device setup                                                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | Install and sign in to the Codex CLI. Point `command` at the CLI if it is outside `PATH`. Use a recent Codex CLI with the app-server history and settings APIs. The shared daemon was tested with Codex 0.175.0. |
| Claude Code | Install and sign in to Claude Code, then set `executable` to the binary. Set `configDir` when using a custom Claude configuration directory.                                                                     |
| Antigravity | Install `agy` and sign in with `agy acp --login`. Use `command` if a custom executable path is needed.                                                                                                           |

### Codex transports

Set `transport` on a Codex backend in `agent.json`. The sample explicitly selects the Linux mode. Omit the field to use the platform default.

| Transport | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon`  | Default on Linux and macOS. Connects by WebSocket over the Unix socket at `~/.codex/app-server-control/app-server-control.sock` (under `CODEX_HOME` when set). Use `socketPath` for an alternative socket. If the socket is missing, the connector attempts `codex app-server daemon start` with the backend environment. Starting uses the socket under the configured Codex home. Set `daemonAutoStart: false` when another service owns the daemon lifecycle.             |
| `desktop` | Default on Windows. Experimental support for the private named-pipe protocol. The connector uses stdio for saved history and its own work. It uses the desktop owner's pipe for live state, input, settings, stopping and native questions. Desktop upgrades can change the protocol. To compact a desktop-owned thread or answer approvals that the pipe does not expose, use the desktop app. Set `command` or `EVERYSESSION_CODEX_EXECUTABLE` if Codex cannot be located. |
| `stdio`   | Runs a standalone local app-server. Use it for an independent session process or as a fallback if the daemon or desktop IPC is unavailable.                                                                                                                                                                                                                                                                                                                                  |

For a terminal session you also want to control from the web, use the same daemon from both clients.

```sh
codex app-server daemon version
codex --remote "unix://${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"
```

Codex 0.175.0 also accepts `unix://` for its default control socket. Use the configured absolute path if you set `socketPath`. EverySession follows an active daemon thread when you open it. For approval or input requests the server does not deliver to the web connection, the page directs you to the originating client. A regular terminal `codex` uses a different process. EverySession can read its saved history and infer activity from rollout files. Control those active turns in their terminal.

## Security and permissions

A single Hub password grants the ability to run code on every connected device with that device's connector account and backend permissions. The sign-in cookie lasts 30 days. See [SECURITY.md](SECURITY.md) before allowing remote access.

Each backend has an `execution` setting. With `"default"` (also used when omitted), the standalone Codex client uses workspace-write with on-request approval. The daemon uses that policy for new web threads and preserves the existing policy on resumed and running threads. Desktop-owned threads keep the desktop thread policy. The browser handles Codex command and file-change approvals and questions. Claude keeps its standard permission mode and declines tools requiring additional approval, while showing its questions in the browser.

Antigravity uses an EverySession review profile in the connector data directory and selects the ACP Default mode before each web turn. The profile asks for approval for commands, writes, work outside the sandbox, MCP tools, and web actions. Allow once or decline in the browser. The profile has its own settings and uses the CLI's existing sign-in. Use a version of `agy` that supports `--cli_dir_name` and the ACP Default mode. Tested with `agy 1.5.26`.

Set `"execution": "yolo"` for a specific backend and restart the connector if you want it to run without interactive tool approvals. This sets full filesystem access and never-ask for new Codex work, grants Claude tool permission callbacks while keeping questions, and supplies Antigravity's skip-permissions flag. On a shared Codex daemon, web turn settings can also affect other clients of the same thread. Use a separate Codex home or stdio when you need permission isolation.

## Optional per-device outbound proxy

Install `sing-box` (tested with 1.13.0), `curl`, and OpenSSH if using SSH exits. In the connector directory, run the following as the connector user.

```sh
node deploy/session-proxy/controller.mjs setup
node deploy/session-proxy/controller.mjs serve
```

Keep the controller running and start or restart the connector after setup so its agent processes get their local proxy environment. In the web UI, open **Device proxy** to add, edit, test, and delete exits and bind each backend ID separately. Backends can choose the device default, direct, or a specific exit. For active sessions the UI shows a count and requests confirmation before a switch. Switching keeps the local HTTP URL stable and can disconnect the current streaming turn.

Setup creates `~/.config/everysession/proxy/proxy.json` with a direct exit and a fixed HTTP/SOCKS port pair per backend ID. Both listeners bind to loopback. Set `EVERYSESSION_PROXY_DIR` for both the controller and connector to use a different directory. Set `EVERYSESSION_SING_BOX` if the binary is outside `PATH`. To move the initial port range, set `EVERYSESSION_PROXY_PORT_START` before setup. Keep `ports` for existing IDs to preserve local URLs. Stop the controller before changing the port layout and restart the connector after changing the local proxy environment. Use the top-level `noProxy` array for additional hosts that should bypass the proxy. Loopback and the Hub host are included by default.

An SSH proxy uses a local SSH config alias and `ssh -D`. Set `EVERYSESSION_SSH_CONFIG` to use an alternate SSH config file. HTTP CONNECT and SOCKS5 upstreams can use a username and password. The browser encrypts those fields for the device. The device stores them in `secrets.json` with mode `0600`. The UI displays whether credentials are present. Leave both credential fields empty to keep the saved credentials, or select **Clear saved credentials** to remove them. New and edited exits are tested in isolation before saving. Tests look for a usable vendor route and check the vendor-visible exit region. A direct route uses the device's own network.

When the default EverySession proxy configuration is missing, setup copies an existing `~/.config/agent-sessions/proxy/proxy.json` into the new directory. It leaves the original file untouched. For v1, setup saves `proxy.json.v1`, maps SSH aliases and per-agent routes to the configured backend IDs, and reuses the first backend’s original port pair for each kind. Configure a different port range before setup if the old listeners must keep running.

### Proxy environment for the Codex daemon

The daemon inherits proxy variables at launch. A daemon started by the connector gets the Codex backend's fixed local proxy URL. An already running daemon uses the environment with which it was launched. Several backends pointing to one daemon share its process-level route.

To apply proxy settings to an existing daemon, wait for its active turns to finish and arrange a restart with its operator. For the `pid` backend reported by `codex app-server daemon version`, use the Codex HTTP port from `proxy.json` in the following shell command.

```sh
route=http://127.0.0.1:18118
bypass=localhost,127.0.0.1,::1
env HTTP_PROXY="$route" HTTPS_PROXY="$route" ALL_PROXY="$route" NO_PROXY="$bypass" \
    http_proxy="$route" https_proxy="$route" all_proxy="$route" no_proxy="$bypass" \
    codex app-server daemon restart
```

For a systemd-managed Codex daemon, add those values with `systemctl --user edit <Codex daemon unit>` and restart that unit after the EverySession proxy is running. Once the daemon uses the fixed local proxy port, changing that port's upstream from the web needs no daemon restart.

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

## Development

Run `npm ci && npm test`. The default test suite uses local fixtures and does not need agent logins or proxy binaries.

Project code is available under the [Apache License 2.0](LICENSE). Bundled frontend dependencies have their own [license notices](public/vendor/LICENSES.txt).
