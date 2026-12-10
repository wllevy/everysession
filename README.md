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

| Backend     | Device setup                                                                                                                                                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | Install and sign in to the Codex CLI. Point `command` at the CLI if it is outside `PATH`. The connector launches its own `codex app-server` over stdio and reads saved sessions in the CLI's home. Use a recent CLI with the app-server history and settings APIs. The Linux release was tested with 0.175.0. |
| Claude Code | Install and sign in to Claude Code, then set `executable` to the binary. Set `configDir` when using a custom Claude configuration directory.                                                                                                                                                                  |
| Antigravity | Install `agy` and sign in with `agy acp --login`. Use `command` if a custom executable path is needed.                                                                                                                                                                                                        |

Windows Codex Desktop IPC is outside the first release. A separate Codex terminal or desktop process can write history the connector can read. Use that process to control a turn it owns, or continue the session through the Hub once the turn ends.

## Security and permissions

A single Hub password grants the ability to run code on every connected device with that device's connector account and backend permissions. The sign-in cookie lasts 30 days. See [SECURITY.md](SECURITY.md) before allowing remote access.

Each backend has an `execution` setting. With `"default"` (also used when omitted), Codex uses workspace-write with on-request approval. The browser handles Codex command and file-change approvals and questions. Claude keeps its standard permission mode and declines tools requiring additional approval, while showing its questions in the browser. Antigravity declines permission prompts and reports the denial. Handle other approval flows on the device.

Set `"execution": "yolo"` for a specific backend and restart the connector if you want it to run without interactive tool approvals. This sets full filesystem access and never-ask in Codex, grants Claude tool permission callbacks while keeping questions, and supplies Antigravity's skip-permissions flag.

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
