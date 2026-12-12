# 安装与配置

[English](setup.md) · [返回 README](../README.zh-CN.md)

## 在 Linux 上连接真实设备

Hub 和各设备都需要 Node.js 24 或更新版本。复制项目后运行 `npm ci`，用拥有会话的系统用户运行连接器。

把 [Hub 示例](../examples/hub.json) 复制到 `~/.config/everysession/hub.json`，设置 HTTPS 来源、独立的强口令和各设备的随机令牌，将配置权限设为 `0600`，然后运行 `npm start`。Hub 只监听 `127.0.0.1`。其他设备请通过 [HTTPS 接入](#访问内网里的-hub)。默认的 `secureCookie: true` 让浏览器只通过 HTTPS 发送登录 Cookie。仅本机 HTTP 开发时可用 `false`。

把 [连接器示例](../examples/agent.json) 复制到设备的 `~/.config/everysession/agent.json`。设置与 Hub 对应的设备 ID、令牌和 `wss://<域名>/agent` 地址，只留下要使用的后端，并为每个后端指定稳定 ID。将配置权限设为 `0600`，运行 `npm run agent`。

- Codex 安装并登录 CLI。共用守护进程已在 Codex 0.175.0 验证。
- Claude Code 安装并登录 CLI，按需设置 `executable` 和 `configDir`。
- Antigravity 安装 `agy`，运行 `agy acp --login` 登录。

数据默认在 `~/.local/share/everysession` 下分别保存。Windows 平台默认使用 `%LOCALAPPDATA%\EverySession` 保存配置和数据。配置文件可用 `EVERYSESSION_HUB_CONFIG` 或 `EVERYSESSION_AGENT_CONFIG` 覆盖，数据目录可用配置中的 `dataDir` 覆盖。

### Codex 传输方式

在 `agent.json` 的 Codex 后端设置 `transport`。示例面向 Linux，省略这个字段会按平台选择。

| 方式      | 行为                                                                                                                                                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon`  | Linux、macOS 和 Windows 默认。通过 WebSocket 连接共享守护进程，默认套接字在 `~/.codex/app-server-control/app-server-control.sock`，设了 `CODEX_HOME` 时以它为准。连接器可用后端环境启动本机守护进程。若由其他服务管理，可设 `daemonAutoStart: false`。用 `socketPath` 连接自定义端点。 |
| `desktop` | 显式启用桌面 IPC 实验协议。历史和连接器自己的轮次走独立 app-server。桌面持有的会话请在桌面应用中处理审批和压缩。                                                                                                                                                                       |
| `stdio`   | 启动独立 app-server，用于隔离连接器会话，或作为共享守护进程的后备。                                                                                                                                                                                                                    |

想从网页控制终端会话，推荐让终端和连接器使用同一个守护进程。

```sh
codex app-server daemon version
codex --remote "unix://${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"
```

Codex 0.175.0 也接受 `unix://` 作为默认套接字地址。自定义 `socketPath` 时，用对应的绝对路径。打开共享守护进程上的活跃会话时，连接器会订阅它。如果审批或提问没送达网页连接，网页会提示在发起轮次的客户端里处理。普通终端 `codex` 有自己的进程，网页可以读历史并从记录推断活动。轮次仍要在所属终端控制。

#### Windows 共享守护进程

使用原生 Windows Codex CLI，已实测 0.175.0。在已登录的桌面会话里启动后，终端和 EverySession 都连接同一个守护进程。

```powershell
codex app-server daemon start
codex app-server daemon version
```

> [!NOTE]
> Windows Codex 0.175.0 原生终端使用 `--remote unix://` 时，在检查守护进程连接的阶段失败。`unix://C:/...` 也失败，`unix:///C:/...` 被解析为盘符相对路径并返回套接字错误 10050。[相关上游报告](https://github.com/openai/codex/issues/22965)记录了 Windows 桌面 SSH 流程中的相同错误码。
>
> 实测用临时回环中继把 WebSocket 字节转发给 `codex app-server proxy --sock <守护进程套接字>` 后，`codex --remote ws://127.0.0.1:28888` 能打开原生终端，已有守护进程继续运行。回环中继会授予本机客户端访问守护进程的权限，请限制到所需用户并在用完后关闭。SSH 终端若显示 `TERM=dumb`，先设置 `$env:TERM = "xterm-256color"`。

Windows 连接器通过 Codex 自带的 `app-server proxy` 访问 AF_UNIX 控制套接字。如果 PATH 里有旧启动器，用 `command` 指定 `codex.exe` 的绝对路径，也可以设置 `EVERYSESSION_CODEX_EXECUTABLE`。自定义套接字由设备侧单独启动。

连接器会自动检测桌面 IPC，并在「设备」里显示它是否可用。IPC 可用时，网页可查看桌面实时状态、发送输入、修改设置、停止轮次并回答原生提问。没有兼容的 IPC 时，Windows 默认共享守护进程可以接续桌面已释放写锁的会话，首次写入时才恢复原会话。桌面仍持有写锁的会话只能查看，即使上一轮已经结束。自定义套接字或无法确认写锁状态时，尚未加载的桌面会话保持只读。

#### 让 Windows 桌面和网页共用一个 Codex 进程

在默认安装目录使用时，从系统托盘退出桌面应用，再用 Windows PowerShell 运行 `deploy\windows\shared-desktop.ps1`。它会启动已安装的 Codex 桌面应用，沿用原来的用户配置。普通入口仍使用桌面应用自己的进程。已在运行的会话无法跨进程迁移，请先等当前轮次结束。

此入口要求 Microsoft Store 版 Codex、Node.js、默认位置的 EverySession 配置和 Codex 守护进程。它通过 `CODEX_APP_SERVER_WS_URL` 把桌面应用连到本机随机端口，使用每次启动独立的访问路径，拒绝来自浏览器页面的连接，再由 `codex app-server proxy` 转发到默认套接字。桌面应用退出后转发随之结束。共享进程使用自己的启动环境和可用工具，权限和设置可能在两个客户端间继承。桌面专属工具需要单独验证。

## 在 Windows 登录时启动连接器

在项目目录运行 `npm ci`，参考[连接器示例](../examples/agent.json) 填写 `%LOCALAPPDATA%\EverySession\agent.json`。用拥有 Agent 会话的 Windows 用户打开 PowerShell，运行[连接器安装脚本](../deploy/windows/install-connector.ps1)。

```powershell
.\deploy\windows\install-connector.ps1
schtasks /run /tn "EverySession Connector"
```

任务使用 **InteractiveToken**，在该用户登录时进入交互会话。任务运行 `agent-supervisor.mjs`，连接器退出后固定等待 5 秒再启动。运行日志写到连接器数据目录的 `connector.log`，超过 1 MB 时轮转一次。supervisor 运行时还会写入 `supervisor.pid`。supervisor 本身失败时由计划任务重试。[Windows 计划任务文档](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtaskprincipal)

两个任务均在后台运行，无控制台窗口。Windows 10 1809 及以上使用 `conhost --headless`，较早的版本使用隐藏窗口的 PowerShell 启动器。再次运行安装脚本会就地更新同名任务。可在任务计划程序里开启「查看 → 显示隐藏的任务」，也可用 PowerShell 查看或停止任务。

```powershell
Get-ScheduledTask -TaskName 'EverySession Connector', 'EverySession Proxy'
Stop-ScheduledTask -TaskName 'EverySession Connector'
```

用 `-ProjectDirectory`、`-ConfigPath`、`-NodePath`、`-TaskName` 可以指定项目目录、配置路径、`node.exe` 的绝对路径和任务名。默认根据脚本位置找项目，在 PATH 里找 `node.exe`。如果设置了 `EVERYSESSION_AGENT_CONFIG`，请与 `-ConfigPath` 保持一致。卸载时用 `-Uninstall` 并传入原任务名，连接器数据会留在磁盘上。

### 登录时常驻设备代理（可选）

安装用户能运行的 `sing-box.exe` 和 `curl.exe`，SSH 出口还需要 OpenSSH。先运行 setup，再注册[代理任务](../deploy/windows/install-proxy.ps1)。

```powershell
node .\deploy\session-proxy\controller.mjs setup "$env:LOCALAPPDATA\EverySession\agent.json"
.\deploy\windows\install-proxy.ps1
schtasks /run /tn "EverySession Proxy"
schtasks /run /tn "EverySession Connector"
```

手动启动时先起代理。setup 后若连接器已在运行，请重启连接器。代理任务守护 `controller.mjs serve`，进程退出后等待五秒再启动。它支持 `-NodePath`、`-ProjectDirectory`、`-TaskName` 和 `-Uninstall`。两个安装脚本也支持用 `-EnvironmentFile` 传入 Node 环境变量文件。例如 sing-box 不在 PATH 时，可在代理任务的文件里填 `EVERYSESSION_SING_BOX=C:/Tools/sing-box.exe`。如果指定 `EVERYSESSION_PROXY_DIR`，setup 和两个任务均用同一目录。出口绑定方法见[设备代理](proxy.zh-CN.md)。

任务计划程序每隔一分钟重试失败的任务，最多 999 次。两项任务各自的 supervisor 会直接恢复子进程，即使无窗口的 `conhost` 会把子进程失败报告为正常退出。代理控制器启动时会自动接管已退出进程留下的锁，并写一条恢复日志。

使用 Codex 共享守护进程时，默认启用的 `daemonAutoStart` 会让连接器在守护进程缺失时运行 `codex app-server daemon start`，并注入 Codex 后端的代理环境。已在运行的守护进程沿用自身的启动环境。见 [Codex 守护进程的代理环境](proxy.zh-CN.md#给-codex-守护进程设置代理)。

## 访问内网里的 Hub

Hub 保持监听 `127.0.0.1:18449`。选定一个 HTTPS 域名，把浏览器地址填入 `hub.json` 的 `origin`，末尾不加斜杠，例如 `https://sessions.example.com`。每台设备的 `agent.json` 使用同一域名，协议改为 `wss`，路径加上 `/agent`，例如 `wss://sessions.example.com/agent`。

### 1. Tailscale 或 WireGuard（推荐）

Hub、连接器和访问网页的设备加入同一个私有网络。在 Tailscale 后台启用 MagicDNS 和 HTTPS 证书，然后在 Hub 所在机器运行以下命令。[Tailscale Serve 文档](https://tailscale.com/docs/reference/tailscale-cli/serve)

```sh
tailscale serve --bg --https=443 http://127.0.0.1:18449
```

把 Serve 显示的 HTTPS 地址填入 `origin`，例如 `https://hub.example.ts.net`，连接器填 `wss://hub.example.ts.net/agent`。Serve 将访问范围限制在 tailnet 内。如果用 WireGuard，让 HTTPS 代理监听 WireGuard 接口，通过私有 DNS 解析 `sessions.example.com`，并配置浏览器和连接器均信任的证书。代理转发到 Hub 本机的 `127.0.0.1:18449`。下方 Caddy 示例也可用于 Hub 本机，需改监听地址和上游端口并配置证书。

### 2. Cloudflare Tunnel

在 Hub 所在机器运行 `cloudflared`。在 Cloudflare 后台创建 Tunnel、安装其连接器，为 `sessions.example.com` 添加公开应用路由，服务类型选 **HTTP**，上游填 `127.0.0.1:18449`。Cloudflare 提供公网 HTTPS，Tunnel 主动向外连接，因此无需 VPS。[Cloudflare Tunnel 文档](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)

保持 `/agent` 的 WebSocket 可用，把 `/api/*` 排除在缓存外。Hub 已为 `/api/events` 返回 `Content-Type: text/event-stream`，`cloudflared` 会逐条转发。中间还有其他代理时，要保留该响应头并关闭 SSE 缓冲。使用 Cloudflare Access 时，确保连接器能完成 WebSocket 握手。[Cloudflare 流式转发说明](https://developers.cloudflare.com/tunnel/troubleshooting/)

### 3. 反向 SSH 通道加 VPS

把 `sessions.example.com` 指向 VPS。在 Hub 机器配置 SSH 别名 `vps`，确保能非交互式登录并验证主机密钥。把下面的单元保存为 `~/.config/systemd/user/everysession-tunnel.service`。反向转发端口只监听 VPS 的回环地址。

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

运行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now everysession-tunnel.service`。VPS 的 SSH 服务需允许远程转发。`GatewayPorts` 保持 OpenSSH 默认的 `no`，或设为 `clientspecified` 以遵守回环绑定。SSH 保活配合 systemd 自动重连。

在 VPS 上把以下配置放到 nginx 的 `http` 块里，并为示例域名配置证书和私钥。整站转发可以让网页、API、事件流和连接器走同一个域名。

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

Caddy 可以为域名自动配置 HTTPS，`reverse_proxy` 会处理 WebSocket 升级，`flush_interval -1` 让事件即时发出。Caddy 默认不限制流的持续时间。[Caddy 反向代理文档](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

```caddyfile
sessions.example.com {
    reverse_proxy 127.0.0.1:28449 {
        header_up X-Real-IP {http.request.remote.host}
        flush_interval -1
    }
}
```

### 客户端 IP 和登录限流

默认保留 `trustProxy: false`。只有可信代理会用实际客户端 IP 覆盖每个请求的 `X-Real-IP`，且 Hub 端口只能由可信本机进程访问时，才设为 `true`。通过隧道时 Hub 只看到回环地址，无法辨别是谁转发了请求。客户端直接连到上述 VPS 的 nginx 或 Caddy 时可以打开，按客户端 IP 分别限流。使用 Tailscale Serve 或 Cloudflare Tunnel 时，默认保持关闭。如需打开，先加一层能验证来源并覆盖该头的可信代理。关闭时，同一个 TCP 对端共享登录限额。

## 通过命令行使用其他会话

连接器启动的 Agent 会在 `PATH` 中获得 `agent-bridge`。独立终端或已经运行的守护进程需要在自己的环境中安装命令。在项目目录运行 `npm install -g .` 即可安装 `agent-bridge` 和兼容名称 `everysession-bridge`。运行 `agent-bridge help` 查看常用操作，`help --all` 查看完整用法。

```sh
agent-bridge sessions --search example
agent-bridge show example123 --turns 3
agent-bridge send example123 "请核对最近的测试结果" --wait
agent-bridge send example123 "请看这张截图" --file screenshot.png
```

- 用 `show <session> --follow` 持续查看当前会话的文本和操作，直到会话结束运行或需要输入。可用 `--timeout` 指定秒数。需要 JSON 或历史轮次时，使用普通的 `show`。
- 用 `stop --task <id>` 撤回一条排队中的消息，编号来自 `send` 或 `tasks`。无论消息在 Hub 等设备上线，还是已在设备上等下一轮，都只撤回指定消息。消息开始执行后无法单独撤回。`stop <session>` 会清空整个会话的队列并中断当前轮次。
- 用 `models <device> <agent>` 查看可用模型和思考强度，用 `settings <session> --model <model> --effort <effort>` 修改单个会话的模型或思考强度。全局设置在网页的 `/settings` 管理。
- 用 `send --file` 或 `new --file` 随消息附上图片和文档。多个附件可重复使用 `--file`。单独传输文件用 `scp`，同步目录用 `rsync`。
- `<session>` 可用设备/后端/会话 ID、完整 ID 或至少六位的唯一前缀。`show --all` 按需读取轮内追加的消息和操作。`tasks --session <session> --json` 可查看发送方、轮次和回执。发送方会话由调用端提供，仅供联系。
- `send` 默认返回消息编号。回执区分新轮次、插入当前轮次、等待下一轮和等待设备上线。未确认时只显示已提交。普通阻塞问题可直接用纯文本回答，多题用问题 ID 到答案的 JSON 对象。审批和私密输入请在客户端处理。
- `wait <task>` 查找这条消息对应的轮次，多条消息可能共享回复。找不到时会明确报错。`wait <session>` 等待会话空闲。两者都不判断后台实验是否完成。短暂断线时会在超时前重连，超时后可用同一编号继续等待。
- `show --json` 的 `cached` 和 `syncedAt` 用于判断数据是否来自缓存和同步时间。退出码 2 表示超时，3 表示等待输入或审批。

## 全局设置

在侧栏打开「设置与账户 → 设置」，也可以直接访问 `/settings`。常规和模型页会显示当前作用范围和生效值。「恢复默认」会移除当前范围的覆盖。设备配置优先于 Hub 设置，Hub 内依次应用后端覆盖、设备默认值、全局默认值和内置值。如果 `agent.json` 显式设置了 `execution`，它优先决定新会话的默认权限。需要交给 Hub 管理时，可移除这个字段，保留 `maxExecution` 来限制设备上的最高权限。

设备列表显示连接器版本、Codex 传输方式、桌面 IPC 是否可用，并提供现有的代理管理。设备离线时，Hub 保存设置，等它重新连接再同步。旧连接器照常工作，设置页会提示需要升级。修改设置时，正在运行的轮次可以继续。

| 设置               | Codex 0.175                     | Claude Code 2.1.x                        | Antigravity 1.5.x                  |
| ------------------ | ------------------------------- | ---------------------------------------- | ---------------------------------- |
| 默认模型和思考强度 | 新建线程时提交                  | 新建会话时传给 SDK                       | 新建会话时传给 ACP                 |
| 速度档             | app-server 服务档位，取决于模型 | 模型支持时用 SDK 的 Fast 模式            | ACP 未提供速度选项                 |
| 自动压缩           | 新建线程时传入 token 阈值       | 用 SDK 配置压缩窗口（token），下一轮生效 | ACP 会话没有可验证的阈值，此项禁用 |

见 [Codex app-server 协议](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/app-server/README.md)、[Claude Code 环境变量](https://code.claude.com/docs/en/env-vars)、[Claude Fast 模式](https://code.claude.com/docs/en/fast-mode)和 [Antigravity ACP 文档](https://antigravity.google/docs/ide/extensions/acp/)。EverySession 不会改写 Agent 自己的配置文件。

语言、主题、默认侧栏视图、停止前确认、上下文提醒阈值和自动图片预览只在当前浏览器生效。上传上限由 Hub 和连接器分别校验，默认每个文件 20 MiB，可在全局调低。回收站保留期按设备设置，默认七天。可以在「账户与安全」退出所有浏览器的登录，口令和设备令牌在 `hub.json` 管理。

### 侧栏快捷栏

在「设置 → 侧栏」选择要显示的设备和 Agent、上下调序，或切换图标与图标加名称。这些偏好保存在当前浏览器。取消勾选的项仍可从「更多」菜单和漏斗面板访问。未指定顺序时，设备按近期会话活动排序。设备角标显示等待回答或审批的会话数。

### Agent 注册表

新 Agent 只需实现后端适配器，界面会根据连接器 hello 消息中的能力类型（现有的 `backend` 字段）、显示名称和功能标记自动识别。后端 ID 仍按设备配置。[注册表](../public/js/agents.js)可为某类 Agent 补充简称、图标、强调色和界面默认值。未注册的类型会自动使用首字母头像和固定配色。

## 权限与安全

一个 Hub 口令允许访问所有连接设备的文件和会话，并以连接器用户及后端配置的权限执行代码。登录 Cookie 有效期为 30 天。详见 [安全说明](../SECURITY.md)。

### 会话权限

在常规设置或 `agent.json` 的后端配置中选择网页新建会话的初始档位。连接器按会话记住选择，运行中改档从下一轮生效。其他客户端发起的会话沿用原有策略，直到网页或 bridge 为它选了档位。终端发起的轮次仍由终端自己的设置控制。

| 档位                    | Codex                                                      | Claude Code                                                           | Antigravity                                               |
| ----------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| 询问（`default`）       | 工作区可写，按需请求提升权限。                             | 标准权限模式。连接器拒绝需要额外批准的工具，网页仍可回答 Agent 提问。 | 审批配置会在网页询问。                                    |
| 自动编辑（`auto-edit`） | 工作区可写，沙箱内的命令免询问。需要提升权限的操作会失败。 | 原生 `acceptEdits`。                                                  | ACP 原生 `accept-edits`。                                 |
| 完全访问（`yolo`）      | 全文件系统权限，免审批。                                   | 同意工具权限请求，Agent 提问仍需回答。                                | 使用带 `--dangerously-skip-permissions` 的独立 ACP 进程。 |

有 Hub 口令的用户可以按会话提升权限，选择完全访问时网页会再次确认。设 `maxExecution: "default"` 仅允许询问，设 `maxExecution: "auto-edit"` 可开放自动编辑。默认上限为 `"yolo"`。设备也会对 bridge 调用执行同一上限，修改设备配置后重启连接器生效。显式设置共享 Codex 线程的策略可能影响同线程的其他客户端，需要隔离时使用独立 Codex home 或 stdio。

Antigravity 使用独立审批配置和原生档位。不同 ACP 进程分别缓存会话，切档或终端更新记录后，过期副本会从磁盘重新加载。请使用支持 `--cli_dir_name`、ACP Default 和 Accept edits 模式的 agy 版本。

Bridge 的 `new` 和 `send` 支持 `--permission ask|auto-edit|full`。`send` 默认沿用会话权限。显式指定权限时，消息会等当前轮次结束再发送，连接器在提交消息时将新权限保存为会话设置，后续轮次继续沿用。用 `show <session>` 查看当前权限。

### 管理会话

会话右上角菜单支持归档、取消归档和删除。「已归档」筛选可在侧栏和概览打开。侧栏的「选择会话」可批量操作。管理时连接器须在线，删除前先完成或停止运行及排队中的任务。

Codex 使用原生线程接口。删除前会在连接器的 `dataDir/trash` 下保留文件。走原生删除时先备份一份，再由 Agent 删除原件。恢复文件默认留在设备上七天。网页可撤销归档，删除后的文件需要在设备上手动恢复。Bridge 的 `archive`、`unarchive` 和 `delete --yes` 支持传入多个会话。

## 使用 systemd 用户服务

把项目放到 `~/.local/share/everysession/app` 并运行 `npm ci`，或修改单元的 `WorkingDirectory`。让用户服务的 PATH 能找到 Node 和 Agent CLI，或在 `ExecStart` 里填 Node 的绝对路径。在需要代理的设备上先运行代理 setup。

```sh
mkdir -p ~/.config/systemd/user
cp deploy/systemd/everysession-*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now everysession-hub.service
systemctl --user enable --now everysession-proxy.service
systemctl --user enable --now everysession-connector.service
journalctl --user -u everysession-hub -u everysession-connector -u everysession-proxy -f
```

代理用户服务在控制器崩溃后等待五秒再启动。控制器会自动接管过期的锁，并将恢复情况写入 journal。

按设备角色选用命令。Hub 主机启用 Hub，接入设备启用连接器，并按需启用代理。
