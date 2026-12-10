# 设备代理

[English](proxy.md) · [返回 README](../README.zh-CN.md)

在设备上安装 `sing-box`、`curl`，使用 SSH 出口时还需 OpenSSH。用连接器用户运行：

```sh
node deploy/session-proxy/controller.mjs setup
node deploy/session-proxy/controller.mjs serve
```

启动控制器后再启动连接器。网页「设备代理」可以新增、编辑、测试、删除出口，并按后端 ID 绑定。每个后端保留固定的本地 HTTP 入口。切换可能中断正在流式输出的轮次，网页会先显示运行中的会话数。

配置默认为 `~/.config/everysession/proxy/proxy.json`。用 `EVERYSESSION_PROXY_DIR` 覆盖目录，用 `EVERYSESSION_SING_BOX` 指定 sing-box。SSH 出口使用本机 SSH 别名。HTTP 和 SOCKS5 可用密码认证，凭据在浏览器加密后由设备保存到权限为 `0600` 的 `secrets.json`。

默认位置缺少配置时，setup 会复制旧的 `~/.config/agent-sessions/proxy/proxy.json`，保留原文件。v1 配置会在新目录内备份为 `proxy.json.v1` 并迁移。若旧代理还在运行，先用 `EVERYSESSION_PROXY_PORT_START` 选择不同的入口端口段。

## 给 Codex 守护进程设置代理

守护进程在启动时读取代理环境。连接器负责启动时，会注入该后端的固定本地 HTTP 入口。已在运行的守护进程继续使用原环境。多个后端连接同一个守护进程时，共享这个进程的代理出口。

应用新的代理环境前，先安排正在运行的轮次结束。`codex app-server daemon version` 显示 `pid` 时，按 [英文说明的命令](proxy.md#proxy-environment-for-the-codex-daemon) 在代理环境中重启。由 systemd 管理时，在对应的 Codex 用户单元里设置 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及小写变量，再重启该单元。代理入口固定后，网页更换上游无须重启守护进程。
