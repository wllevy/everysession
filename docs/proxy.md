# Device proxy

[简体中文](proxy.zh-CN.md) · [Back to README](../README.md)

Install `sing-box` (tested with 1.13.0), `curl`, and OpenSSH if using SSH exits. In the connector directory, run the following as the connector user.

```sh
node deploy/session-proxy/controller.mjs setup
node deploy/session-proxy/controller.mjs serve
```

Keep the controller running and start or restart the connector after setup so its agent processes get their local proxy environment. In the web UI, open **Device proxy** to add, edit, test, and delete exits and bind each backend ID separately. Backends can choose the device default, direct, or a specific exit. For active sessions the UI shows a count and requests confirmation before a switch. Switching keeps the local HTTP URL stable and can disconnect the current streaming turn.

Setup creates `~/.config/everysession/proxy/proxy.json` with a direct exit and a fixed HTTP/SOCKS port pair per backend ID. Both listeners bind to loopback. Set `EVERYSESSION_PROXY_DIR` for both the controller and connector to use a different directory. Set `EVERYSESSION_SING_BOX` if the binary is outside `PATH`. To move the initial port range, set `EVERYSESSION_PROXY_PORT_START` before setup. Keep `ports` for existing IDs to preserve local URLs. Stop the controller before changing the port layout and restart the connector after changing the local proxy environment. Use the top-level `noProxy` array for additional hosts that should bypass the proxy. Loopback and the Hub host are included by default.

An SSH proxy uses a local SSH config alias and `ssh -D`. Set `EVERYSESSION_SSH_CONFIG` to use an alternate SSH config file. HTTP CONNECT and SOCKS5 upstreams can use a username and password. The browser encrypts those fields for the device. The device stores them in `secrets.json` with mode `0600`. The UI displays whether credentials are present. Leave both credential fields empty to keep the saved credentials, or select **Clear saved credentials** to remove them. New and edited exits are tested in isolation before saving. Tests look for a usable vendor route and check the vendor-visible exit region. A direct route uses the device's own network.

When the default EverySession proxy configuration is missing, setup copies an existing `~/.config/agent-sessions/proxy/proxy.json` into the new directory. It leaves the original file untouched. For v1, setup saves `proxy.json.v1`, maps SSH aliases and per-agent routes to the configured backend IDs, and reuses the first backend’s original port pair for each kind. Configure a different port range before setup if the old listeners must keep running.

## Proxy environment for the Codex daemon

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
