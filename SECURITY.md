# Security

EverySession is intended for a trusted operator. One Hub password grants access to session history, local files, and code execution on every connected device, subject to the connector account and each agent's execution settings. Each device token also authenticates a connector that can use the Hub's bridge API. Issue a separate random token per device and restrict access to the configuration files, Hub data, and connector users.

The web login cookie is valid for 30 days and is marked HttpOnly, SameSite=Strict, and Secure by default. Use HTTPS and WSS for remote access. The Hub binds to loopback, so expose it through a reverse proxy you control. The demo password is for synthetic local data only.

The Hub stores a session index and request records. The device keeps its request journal locally. Both can contain work data. Proxy credentials are encrypted in the browser for the connected device and written to the device's `secrets.json` with mode `0600`. The Hub relays the encrypted fields without storing them. The application still trusts the Hub that serves the web client.

If a Hub password is exposed, rotate it and invalidate existing logins by stopping the Hub and clearing its login database rows before restarting. Rotate any exposed device tokens separately. Report vulnerabilities privately to the project maintainer.
