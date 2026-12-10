# EverySession

[English](README.md)

EverySession 是自托管的网页工作台，用来浏览和继续各设备上的 Codex、Claude Code 和 Antigravity 会话。Hub 提供网页与中转接口，各设备上的连接器读取本机会话并调用本机 Agent。

## 运行 Demo

安装 Node.js 24 或更新版本，在项目目录运行：

```sh
npm ci
npm run dev
```

打开 <http://127.0.0.1:18450>，口令为 `dev`。Demo 提供三台假设备、示例会话和代理设置预览，无需 Agent 账号。设定 `EVERYSESSION_DEV_PORT` 可以更换端口。界面默认跟随浏览器语言，可在「设置与账户」切换简体中文和英文。

## 在 Linux 上连接真实设备

Hub 和各设备都需要 Node.js 24 或更新版本。复制项目后运行 `npm ci`，用拥有会话的系统用户运行连接器。

把 [Hub 示例](examples/hub.json) 复制到 `~/.config/everysession/hub.json`，设置 HTTPS 来源、独立的强口令和各设备的随机令牌，将配置权限设为 `0600`，然后运行 `npm start`。Hub 只监听 `127.0.0.1`。远程访问时请配置 HTTPS 反向代理，并转发设备 WebSocket 和浏览器事件流。[英文版有 Caddy 示例](README.md#connect-real-devices-on-linux)。默认的 `secureCookie: true` 让浏览器只通过 HTTPS 发送登录 Cookie。仅本机 HTTP 开发时可用 `false`。

把 [连接器示例](examples/agent.json) 复制到设备的 `~/.config/everysession/agent.json`。设置与 Hub 对应的设备 ID、令牌和 `wss://<域名>/agent` 地址，只留下要使用的后端，并为每个后端指定稳定 ID。将配置权限设为 `0600`，运行 `npm run agent`。

- Codex 安装并登录 CLI。连接器自行启动 `codex app-server`，首发不接 Windows 桌面 IPC。
- Claude Code 安装并登录 CLI，按需设置 `executable` 和 `configDir`。
- Antigravity 安装 `agy`，运行 `agy acp --login` 登录。

数据默认在 `~/.local/share/everysession` 下分别保存。Windows 平台默认使用 `%LOCALAPPDATA%\EverySession` 保存配置和数据。配置文件可用 `EVERYSESSION_HUB_CONFIG` 或 `EVERYSESSION_AGENT_CONFIG` 覆盖，数据目录可用配置中的 `dataDir` 覆盖。在项目目录运行 `npm install -g .` 可安装可选命令 `everysession-bridge`。

## 权限与安全

一个 Hub 口令允许访问所有连接设备的文件和会话，并以连接器用户及后端配置的权限执行代码。登录 Cookie 有效期为 30 天。详见 [安全说明](SECURITY.md)。

后端默认使用 `execution: "default"`。Codex 可在网页答复命令、文件审批及问题。Claude 和 Antigravity 会拒绝需要额外批准的工具请求，Claude 的模型提问仍可在网页回答。需要免审批执行时，明确将对应后端设为 `execution: "yolo"`，然后重启连接器。

## 设备代理

在设备上安装 `sing-box`、`curl`，使用 SSH 出口时还需 OpenSSH。用连接器用户运行：

```sh
node deploy/session-proxy/controller.mjs setup
node deploy/session-proxy/controller.mjs serve
```

启动控制器后再启动连接器。网页「设备代理」可以新增、编辑、测试、删除出口，并按后端 ID 绑定。每个后端保留固定的本地 HTTP 入口。切换可能中断正在流式输出的轮次，网页会先显示运行中的会话数。

配置默认为 `~/.config/everysession/proxy/proxy.json`。用 `EVERYSESSION_PROXY_DIR` 覆盖目录，用 `EVERYSESSION_SING_BOX` 指定 sing-box。SSH 出口使用本机 SSH 别名。HTTP 和 SOCKS5 可用密码认证，凭据在浏览器加密后由设备保存到权限为 `0600` 的 `secrets.json`。

默认位置缺少配置时，setup 会复制旧的 `~/.config/agent-sessions/proxy/proxy.json`，保留原文件。v1 配置会在新目录内备份为 `proxy.json.v1` 并迁移。若旧代理还在运行，先用 `EVERYSESSION_PROXY_PORT_START` 选择不同的入口端口段。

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

开发检查运行 `npm ci && npm test`。项目使用 [Apache License 2.0](LICENSE)，前端第三方组件保留各自的[许可证](public/vendor/LICENSES.txt)。
