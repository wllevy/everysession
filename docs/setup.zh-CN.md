# 安装与配置

[English](setup.md) · [返回 README](../README.zh-CN.md)

## 在 Linux 上连接真实设备

Hub 和各设备都需要 Node.js 24 或更新版本。复制项目后运行 `npm ci`，用拥有会话的系统用户运行连接器。

把 [Hub 示例](../examples/hub.json) 复制到 `~/.config/everysession/hub.json`，设置 HTTPS 来源、独立的强口令和各设备的随机令牌，将配置权限设为 `0600`，然后运行 `npm start`。Hub 只监听 `127.0.0.1`。远程访问时请配置 HTTPS 反向代理，并转发设备 WebSocket 和浏览器事件流。[英文版有 Caddy 示例](setup.md#connect-real-devices-on-linux)。默认的 `secureCookie: true` 让浏览器只通过 HTTPS 发送登录 Cookie。仅本机 HTTP 开发时可用 `false`。

把 [连接器示例](../examples/agent.json) 复制到设备的 `~/.config/everysession/agent.json`。设置与 Hub 对应的设备 ID、令牌和 `wss://<域名>/agent` 地址，只留下要使用的后端，并为每个后端指定稳定 ID。将配置权限设为 `0600`，运行 `npm run agent`。

- Codex 安装并登录 CLI。共用守护进程已在 Codex 0.175.0 验证。
- Claude Code 安装并登录 CLI，按需设置 `executable` 和 `configDir`。
- Antigravity 安装 `agy`，运行 `agy acp --login` 登录。

数据默认在 `~/.local/share/everysession` 下分别保存。Windows 平台默认使用 `%LOCALAPPDATA%\EverySession` 保存配置和数据。配置文件可用 `EVERYSESSION_HUB_CONFIG` 或 `EVERYSESSION_AGENT_CONFIG` 覆盖，数据目录可用配置中的 `dataDir` 覆盖。在项目目录运行 `npm install -g .` 可安装可选命令 `everysession-bridge`。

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
codex --remote unix://
```

> [!NOTE]
> 在 Windows 上实测 Codex 0.175.0 时，原生终端 `codex --remote unix://` 在发起轮次前就报错退出。网页和其他 app-server 客户端可以正常连接同一个守护进程。需要终端远程接入时，请在 Linux 或 macOS 上使用。

Windows 连接器通过 Codex 自带的 `app-server proxy` 访问 AF_UNIX 控制套接字。如果 PATH 里有旧启动器，用 `command` 指定 `codex.exe` 的绝对路径，也可以设置 `EVERYSESSION_CODEX_EXECUTABLE`。自定义套接字由设备侧单独启动。

连接器会自动检测桌面 IPC，并在「设备」里显示它是否可用。如果桌面应用没有提供兼容的 IPC，桌面应用创建的会话仅供阅读。IPC 可用时，网页可查看桌面实时状态、发送输入、修改设置、停止轮次并回答原生提问。

## 权限与安全

一个 Hub 口令允许访问所有连接设备的文件和会话，并以连接器用户及后端配置的权限执行代码。登录 Cookie 有效期为 30 天。详见 [安全说明](../SECURITY.md)。

后端默认使用 `execution: "default"`。共享守护进程上的已有线程保留原执行策略，桌面持有的线程也继承桌面里的策略。Codex 可在网页答复已送达的命令、文件审批及问题。Claude 会拒绝需要额外批准的工具请求，模型提问可在网页回答。

Antigravity 使用连接器数据目录里的独立审批配置，每轮从网页发起时切到 ACP 的 Default 模式。命令、文件写入、沙箱外操作、MCP 工具和网页动作按此配置发起审批，可在网页单次允许或拒绝。这个配置使用 CLI 原有的登录状态。请使用支持 `--cli_dir_name` 和 ACP Default 模式的版本，已实测 `agy 1.5.26`。

需要免审批执行时，明确将对应后端设为 `execution: "yolo"`，然后重启连接器。共享守护进程里，显式 `yolo` 对网页轮次的权限设置可能影响同一线程的其他客户端。需要隔离时使用独立 Codex home 或 stdio。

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

按设备角色选用命令。Hub 主机启用 Hub，接入设备启用连接器，并按需启用代理。
