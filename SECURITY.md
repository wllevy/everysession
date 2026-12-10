# Security

EverySession is intended for a trusted operator. One Hub password grants access to session history, local files, and code execution on every connected device, subject to the connector account and each agent's execution settings. Each device token also authenticates a connector that can use the Hub's bridge API. Issue a separate random token per device and restrict access to the configuration files, Hub data, and connector users.

An authenticated user can select Full access for an individual session from the web UI or Bridge. The browser asks for confirmation. The connector enforces `maxExecution` on all clients. Set it to `"default"` to restrict sessions to Ask or `"auto-edit"` to allow Auto-edit without Full access. A session selection applies to future turns and does not interrupt a running turn.

Settings can also make Full access the default for new sessions. Device limits apply to these defaults, and an explicit backend `execution` in `agent.json` overrides the Hub's default. Account and security can revoke every browser login.

With the Codex daemon transport, the Hub, terminal remote clients, and other clients on the same Unix socket share live threads. The default connector policy preserves the execution settings of existing shared threads. Explicitly enabling `yolo` can change the permissions for web-started turns on those threads and expose their effects to other clients. Review the daemon's local socket access and use a separate Codex home or stdio for isolation. Restarting a shared daemon to change its proxy environment can interrupt all of its clients.

Antigravity in default mode uses a separate review profile under the connector's data directory. It uses the native CLI's existing sign-in and the permissions defined in the review profile. Web approvals grant a single tool request. Stopping the turn cancels outstanding requests. Keep `yolo` limited to backends intended to run without tool approval.

The web login cookie is valid for 30 days and is marked HttpOnly, SameSite=Strict, and Secure by default. Use HTTPS and WSS for remote access. The Hub binds to loopback, so expose it through a reverse proxy you control. The demo password is for synthetic local data only.

The Hub stores a session index and request records. The device keeps its request journal locally. Both can contain work data. Proxy credentials are encrypted in the browser for the connected device and written to the device's `secrets.json` with mode `0600`. The Hub relays the encrypted fields without storing them. The application still trusts the Hub that serves the web client.

If a Hub password is exposed, rotate it and invalidate existing logins by stopping the Hub and clearing its login database rows before restarting. Rotate any exposed device tokens separately. Report vulnerabilities privately to the project maintainer.

## 会话权限与数据

一个 Hub 口令可访问所有在线设备上的会话和文件，并以连接器账户的权限执行代码。网页和 Bridge 都可以把单个会话提升到完全访问。网页会要求二次确认。设备上的 `maxExecution: "default"` 只允许询问，`"auto-edit"` 还允许自动编辑。连接器会对所有客户端执行上限。新档位在下一轮生效。

设置页也可以把完全访问设为新会话的默认档位。设备权限上限同样适用，`agent.json` 中明确设置的后端 `execution` 优先于 Hub 的默认值。「账户与安全」可撤销所有浏览器的登录。

共享 Codex 守护进程上，显式选择的权限可能影响同一线程的其他客户端。需要隔离时使用独立的 Codex home 或 stdio。Antigravity 在审批模式下使用独立配置，网页确认只允许一次工具调用。

会话删除后的恢复文件保存在连接器的 `dataDir/trash` 中七天。保护设备上的数据目录，Hub 索引和请求记录也可能包含工作内容。远程访问应使用 HTTPS 和 WSS，登录 Cookie 有效期为 30 天。
