<div align="center">
  <img src="public/icon.svg" width="64" height="64" alt="EverySession logo" />
  <h1>EverySession</h1>
  <p><strong>Every coding-agent session on every machine you own, in one browser tab.</strong></p>
  <p>
    <a href="#try-the-demo">Demo</a> ·
    <a href="docs/setup.md">Setup</a> ·
    <a href="docs/proxy.md">Device proxy</a> ·
    <a href="SECURITY.md">Security</a> ·
    <a href="README.zh-CN.md">简体中文</a>
  </p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png" />
    <img src="docs/images/hero.png" width="900" alt="EverySession showing sessions from several devices in a sidebar, with a running Codex turn, its tool activity and the message composer" />
  </picture>
</div>

EverySession is a self-hosted web workspace for the coding agents already on your machines. You keep running Codex, Claude Code and Antigravity on a laptop, a desktop or a server the way you do now. EverySession lists every session in one place, shows which ones are running or waiting on you, and lets you carry on from any browser, including your phone.

It does not replace the agents, and your agent logins and API keys stay on each device. Each device runs a small connector that drives the agent CLIs you have already signed in to, and a Hub you host serves the web UI.

## What you get

- Switch devices and agents directly from the sidebar. Reorder shortcuts and choose icons or names in **Settings → Sidebar**.
- Choose per-session permissions, and archive or delete sessions individually or from a selection.
- Set defaults for devices and agents, manage proxy routes, and change browser preferences from [Settings](docs/setup.md#global-settings).
- **One inbox for all devices.** See each request's device, project, and time since the Hub first saw it. Requests that need the original client are marked. On a phone, tap **Inbox** below the session list, then **Review** to work through available requests oldest first. Each successful submission opens the next request. You can return at any time.
- **Know where a message will go.** The composer shows if a message answers a question, joins the current turn, waits for the next turn, or stays on the Hub until the device reconnects.
- **Math and multiline messages.** Use `$…$` or `\(…\)` for inline math and `$$…$$` or `\[…\]` for display math. Formulas in code stay literal. Press Enter to send and Shift+Enter for a new line.
- **Continue anywhere.** Read the full history with commands and file changes, then send a follow-up, add to a running turn, stop it, compact it, or change model, effort and speed.
- **Terminal sessions included.** Sessions you started in a terminal show up too. Codex sessions on the shared app-server daemon can be controlled live from the web.
- **Approvals in the browser.** Approve or decline Codex commands and file edits, answer agent questions, and allow Antigravity tools one request at a time. Nothing runs unattended unless you opt a backend into `yolo`.
- **A network exit per agent.** The optional device proxy gives each agent its own exit (direct, SSH, SOCKS5 or HTTP), tests it before saving and switches it from the web. Proxy credentials stay on the device.
- **Usage at a glance.** Rate limits and quotas for Codex, Claude Code and Antigravity.
- **Small and boring to run.** Node.js 24, two npm dependencies, no build step, SQLite built into Node. Installable as a web app. English and 简体中文.

## Try the demo

```sh
git clone https://github.com/wllevy/everysession.git
cd everysession
npm ci
npm run dev
```

Open <http://127.0.0.1:18450> and sign in with `dev`. You get three simulated devices with sample sessions, approvals and activity. No agent accounts are needed and nothing leaves your machine.

## Install

You need a **Hub** (one machine you can reach over HTTPS) and a **connector** on each device whose agents you want to use. The Hub can run on one of those devices.

**1. Hub.** Copy [`examples/hub.json`](examples/hub.json) to `~/.config/everysession/hub.json`, set your HTTPS origin, a strong password and one random token per device, then run `npm start`. The Hub listens on `127.0.0.1` only, so put an HTTPS reverse proxy in front of it. See [HTTPS access options](docs/setup.md#reach-a-hub-on-a-private-network).

**2. Devices.** Copy [`examples/agent.json`](examples/agent.json) to `~/.config/everysession/agent.json`, set the device ID, its token and `wss://<your-hub>/agent`, keep the agents you use, then run `npm run agent` as the user who owns those sessions.

**3. Sign in to an agent.** EverySession uses the CLIs you already have, and you need at least one of them:

| Agent       | Sign in             | How EverySession talks to it                                                  |
| ----------- | ------------------- | ----------------------------------------------------------------------------- |
| Codex       | `codex login`       | The shared `codex app-server` daemon (default), or a private stdio app-server |
| Claude Code | `claude auth login` | The Claude Agent SDK with your local `claude` binary and its config directory |
| Antigravity | `agy acp --login`   | `agy acp`, with an approval profile unless you choose `yolo`                  |

**4. Keep it running.** systemd user units for the Hub, connector and proxy are in [`deploy/systemd`](deploy/systemd). See [Run as user services](docs/setup.md#run-as-user-services-on-linux).

Windows works for the connector. Codex there uses the same shared daemon. Sessions owned by the Codex desktop app are read-only unless the app exposes its desktop IPC. See the [Windows setup guide](docs/setup.md#run-the-connector-at-logon-on-windows) and the [logon task examples](deploy/windows).

## Before you expose it

We recommend accessing the Hub only from [your private network](docs/setup.md#reach-a-hub-on-a-private-network).

One Hub password lets its holder run code on every connected device as the connector's user. Serve it over HTTPS only, use a long random password and a separate token per device, and read [SECURITY.md](SECURITY.md). Web users can choose Full access for a session unless the device sets a lower `maxExecution`. See [session permissions](docs/setup.md#session-permissions).

## "Why does this exist?"

I run agents on a laptop, a desktop and a home server, and kept losing track of which one was waiting on me. EverySession started as that personal dashboard. It stays close to the agents' own protocols and avoids inventing a new agent runtime, so a session you start on the web is still an ordinary Codex, Claude Code or Antigravity session on that machine.

## Documentation

- [Setup](docs/setup.md): Hub and connector configuration, Codex transports, Windows, permissions and systemd
- [Device proxy](docs/proxy.md): per-agent exits, credentials, migration and the Codex daemon environment
- [Security](SECURITY.md): threat model, credential storage and what to rotate

New agents only need a backend adapter. The UI discovers them automatically. See the [Agent registry](docs/setup.md#agent-registry).

## Contributing

Issues and pull requests are welcome. Small, focused fixes are the easiest to merge. Please open an issue to discuss larger features first. Run `npm ci && npm test` before sending a change. The tests use fixtures and need no agent logins. `npm run dev` gives you the demo for UI work.

## License

[Apache License 2.0](LICENSE). Bundled frontend libraries keep their own [licenses](public/vendor/LICENSES.txt).

The Claude and Google sidebar glyphs come from [Simple Icons](https://simpleicons.org/) under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). Codex uses a project-drawn letter mark. All trademarks belong to their respective owners.

EverySession is an independent project and is not affiliated with OpenAI, Anthropic or Google. Codex, Claude Code and Antigravity are trademarks of their respective owners.
