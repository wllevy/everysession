<div align="center">
  <img src="public/icon.svg" width="64" height="64" alt="EverySession 图标" />
  <h1>EverySession</h1>
  <p><strong>所有设备上的编码 Agent 会话，一个浏览器标签页全部看到。</strong></p>
  <p>
    <a href="#运行-demo">Demo</a> ·
    <a href="docs/setup.zh-CN.md">安装与配置</a> ·
    <a href="docs/proxy.zh-CN.md">设备代理</a> ·
    <a href="SECURITY.md">安全</a> ·
    <a href="README.md">English</a>
  </p>
  <img src="docs/images/hero.zh-CN.png" width="900" alt="EverySession 界面：侧栏列出多台设备的会话，右侧是正在运行的 Codex 回答、操作记录和输入框" />
</div>

EverySession 是自托管的网页工作台，面向你机器上已有的编码 Agent。Codex、Claude Code 和 Antigravity 照常跑在笔记本、台式机或服务器上；EverySession 把所有会话汇到一处，标出哪些在运行、哪些在等你，并让你在任何浏览器里接着干，手机也行。

它不替代 Agent，Agent 的登录和 API 密钥都留在各自设备上。每台设备运行一个小连接器，驱动你已经登录好的 Agent CLI；你自己部署的 Hub 提供网页。

## 能做什么

- 在侧栏一键切换设备或 Agent。到「设置 → 侧栏」可以重排快捷项，选择只显示图标或同时显示名称。
- 按会话选择权限档位，也可以单独或批量归档和删除会话。
- 在[设置](docs/setup.zh-CN.md#全局设置)中管理设备代理、设备和 Agent 的默认值，以及当前浏览器的偏好。
- **跨设备处理待办。** 收件箱按等待时长列出审批和提问，标明设备、项目和需要回原客户端处理的原因。等待时间从 Hub 首次看到请求算起。手机上点会话列表底部的「收件箱」，选择「连续处理」，每次提交成功后自动打开下一条，随时可以返回。
- **发送前看清去向。** 输入框上方会提示消息将追加到当前轮次、排队等下一轮，还是在 Hub 等待设备上线。回答单个问题时也会明确提示。
- **公式和多行输入。** 会话支持行内公式 `$…$`、`\(…\)` 和独立公式 `$$…$$`、`\[…\]`。代码中的公式保留原文。按 Enter 发送，Shift+Enter 换行。
- **随处接着干。** 查看完整历史（含命令和文件改动），追问、往运行中的轮次追加、停止、压缩，切换模型、思考强度和速度档。
- **终端里开的会话也在。** 在终端发起的会话同样会列出；跑在共享 app-server 守护进程上的 Codex 会话可在网页实时控制。
- **在浏览器里审批。** 批准或拒绝 Codex 的命令和文件改动，回答 Agent 的提问，逐次允许 Antigravity 的工具调用。除非你给某个后端显式开启 `yolo`，否则不会无人值守地执行。
- **每个 Agent 一个网络出口。** 可选的设备代理让每个 Agent 有自己的出口（直连、SSH、SOCKS5 或 HTTP），保存前先测试，网页上就能切换；代理凭据只保存在设备上。
- **额度一眼看清。** 显示 Codex、Claude Code 和 Antigravity 的用量与限额。
- **部署简单。** Node.js 24、两个 npm 依赖、无需构建，数据库用 Node 自带的 SQLite。可安装为网页应用，界面支持简体中文和英文。

## 运行 Demo

```sh
git clone https://github.com/wllevy/everysession.git
cd everysession
npm ci
npm run dev
```

打开 <http://127.0.0.1:18450>，口令 `dev`。Demo 有三台模拟设备、示例会话、审批和动态，不需要任何 Agent 账号，也不会联网调用模型。需要中文示例数据时，用 `EVERYSESSION_DEMO_LANG=zh-CN npm run dev` 启动。

## 安装

需要一个 **Hub**（一台能通过 HTTPS 访问到的机器），以及在每台要接入的设备上运行一个**连接器**。Hub 也可以跑在其中一台设备上。

**1. Hub。** 把 [`examples/hub.json`](examples/hub.json) 复制到 `~/.config/everysession/hub.json`，填上 HTTPS 地址、强口令和每台设备各自的随机令牌，然后运行 `npm start`。Hub 只监听 `127.0.0.1`，前面要放 HTTPS 反向代理，见 [HTTPS 接入方式](docs/setup.zh-CN.md#访问内网里的-hub)。

**2. 设备。** 把 [`examples/agent.json`](examples/agent.json) 复制到 `~/.config/everysession/agent.json`，填上设备 ID、令牌和 `wss://<你的 Hub>/agent`，只保留要用的 Agent，再以拥有这些会话的系统用户运行 `npm run agent`。

**3. 登录 Agent。** EverySession 直接用你已有的 CLI，至少需要其中一个：

| Agent       | 登录                | EverySession 如何连接                                           |
| ----------- | ------------------- | --------------------------------------------------------------- |
| Codex       | `codex login`       | 共享的 `codex app-server` 守护进程（默认），或独立的 stdio 进程 |
| Claude Code | `claude auth login` | Claude Agent SDK，调用本机 `claude` 和它的配置目录              |
| Antigravity | `agy acp --login`   | `agy acp`，默认带审批配置，显式 `yolo` 时除外                   |

**4. 常驻运行。** Hub、连接器和代理的 systemd 用户服务样例在 [`deploy/systemd`](deploy/systemd)，用法见[使用 systemd 用户服务](docs/setup.zh-CN.md#使用-systemd-用户服务)。

连接器也支持 Windows，Codex 同样走共享守护进程。Codex 桌面应用持有的会话在应用不提供桌面 IPC 时只能查看。见 [Windows 安装说明](docs/setup.zh-CN.md#在-windows-登录时启动连接器)和[登录任务样例](deploy/windows)。

## 公开访问之前

推荐只在[自己的私有网络](docs/setup.zh-CN.md#访问内网里的-hub)里访问 Hub。

拿到 Hub 口令的人，就能以连接器用户的身份在所有已连接设备上执行代码。只通过 HTTPS 提供服务，使用足够长的随机口令，每台设备单独一个令牌，并先读一遍 [SECURITY.md](SECURITY.md)。网页用户可以按会话选择完全访问。要限制权限提升，请在设备上设置较低的 `maxExecution`，见[会话权限](docs/setup.zh-CN.md#会话权限)。

## 为什么做这个

我在笔记本、台式机和家里的服务器上都跑着 Agent，总是搞不清哪台在等我回复。EverySession 起初就是给自己用的面板。它尽量贴着各家 Agent 自己的协议来做，不另造一套 Agent 运行时，所以你在网页上开的会话，在那台机器上仍然是普通的 Codex、Claude Code 或 Antigravity 会话。

## 文档

- [安装与配置](docs/setup.zh-CN.md)：Hub 和连接器配置、Codex 传输方式、Windows、权限和 systemd
- [设备代理](docs/proxy.zh-CN.md)：按 Agent 绑定出口、凭据、迁移和 Codex 守护进程的代理环境
- [安全说明](SECURITY.md)：威胁模型、凭据存放和需要轮换的内容

新 Agent 只需实现后端适配器，界面会自动识别。见 [Agent 注册表](docs/setup.zh-CN.md#agent-注册表)。

## 参与贡献

欢迎提 Issue 和 PR。小而聚焦的修复最容易合并，较大的功能请先开 Issue 讨论。提交前运行 `npm ci && npm test`，测试只用夹具，不需要任何 Agent 登录。做界面时可以用 `npm run dev` 起 Demo。

## 许可证

[Apache License 2.0](LICENSE)。前端自带的第三方库保留各自的[许可证](public/vendor/LICENSES.txt)。

Claude 和 Google 的侧栏图标来自 [Simple Icons](https://simpleicons.org/)，采用 [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) 授权。Codex 使用项目绘制的字母图标。商标归各自所有者。

EverySession 是独立项目，与 OpenAI、Anthropic、Google 无关。Codex、Claude Code 和 Antigravity 是其各自所有者的商标。
