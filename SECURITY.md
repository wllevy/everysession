# Security

EverySession is intended for a trusted operator. One Hub password grants access to session history, local files, and code execution on every connected device, subject to the connector account and each agent's execution settings. Each device token also authenticates a connector that can use the Hub's bridge API. Issue a separate random token per device and restrict access to the configuration files, Hub data, and connector users.

With the Codex daemon transport, the Hub, terminal remote clients, and other clients on the same Unix socket share live threads. The default connector policy preserves the execution settings of existing shared threads. Explicitly enabling `yolo` can change the permissions for web-started turns on those threads and expose their effects to other clients. Review the daemon's local socket access and use a separate Codex home or stdio for isolation. Restarting a shared daemon to change its proxy environment can interrupt all of its clients.

Antigravity in default mode uses a separate review profile under the connector's data directory. It uses the native CLI's existing sign-in and the permissions defined in the review profile. Web approvals grant a single tool request. Stopping the turn cancels outstanding requests. Keep `yolo` limited to backends intended to run without tool approval.

The web login cookie is valid for 30 days and is marked HttpOnly, SameSite=Strict, and Secure by default. Use HTTPS and WSS for remote access. The Hub binds to loopback, so expose it through a reverse proxy you control. The demo password is for synthetic local data only.

The Hub stores a session index and request records. The device keeps its request journal locally. Both can contain work data. Proxy credentials are encrypted in the browser for the connected device and written to the device's `secrets.json` with mode `0600`. The Hub relays the encrypted fields without storing them. The application still trusts the Hub that serves the web client.

If a Hub password is exposed, rotate it and invalidate existing logins by stopping the Hub and clearing its login database rows before restarting. Rotate any exposed device tokens separately. Report vulnerabilities privately to the project maintainer.
