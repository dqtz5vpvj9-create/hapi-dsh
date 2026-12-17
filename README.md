# HHPI

用一台浏览器和一个 Android 客户端，同时接管多台 Linux / Windows 开发机上的 DeepSeek Harness (DSH)、Codex、Antigravity (`agy`) 和 Claude Code 会话。

HHPI 是 Harness-Host Proxy Interface 的缩写（技术包名沿用早期 `hapi-dsh`）。它不另写一套聊天壳，也不把任务迁到云端或手机上跑：前端复用官方 DSH Web 的对话、编辑器和终端组件，后端只做路由、事件索引与幂等回执，所有进程、文件系统、Git 仓库和 Pseudo-Terminal (PTY) 始终留在原开发机。

[最新发行版 (`preview-20261217`)](https://github.com/dqtz5vpvj9-create/hapi-dsh/releases/tag/preview-20261217) · [架构设计](docs/architecture.md) · [协议规范 (`HHPI-PROTOCOL-V1`)](https://github.com/dqtz5vpvj9-create/ds-harness-remote/blob/hhpi-runtime/docs/HHPI-PROTOCOL-V1.md) · [共享运行时 (`ds-harness-remote`)](https://github.com/dqtz5vpvj9-create/ds-harness-remote/tree/hhpi-runtime) · [Android 客户端 (`dsh-Go`)](https://github.com/dqtz5vpvj9-create/dsh-Go) · [安装与部署](docs/install.md)

![HHPI Web 多窗格工作台：左侧 Codex 与右侧 Antigravity 并排运行，统一侧栏按引擎筛选，底部 tmux 风格窗口栏](docs/assets/hhpi-web-split-workspace.webp)

## 解决的具体问题

日常在多台机器上同时跑 Codex、`agy`、Claude Code 和 DSH 时，常见麻烦有三件：

1. VS Code 插件界面崩了或者断网重连，分不清后台 Agent 到底还在跑还是已经挂了。HHPI 把“界面视图”和“后台执行”拆开：浏览器关掉、刷新或切换窗格只释放视图租约，原机器的回合和 PTY 继续跑；重新打开直接按源端序号接回现场。
2. Codex 派出的 subagent 在原界面里很难看清进度，也接不进去。HHPI 在 Web 侧栏和手机端把父会话与 subagent 整理成树状入口，可以直接点进某个 subagent 看状态或继续对话。
3. 出门用手机跟进任务，远程桌面（RDP）在窄屏上很难点，原版 DSH Web 又只能看单机单窗格。HHPI 的 Web 端支持 tmux 键位分屏与多窗口，手机端走原生 Flutter 客户端 `dsh-Go`，不装 PRoot 也不在本机起模型进程。

## 界面实拍

**82 轮长对话时间轴跳转**：后端对历史做按字节预算分页和回合索引，打开长会话只拉最近窗口，点右上角 Turn 菜单可以直接跳到任意一轮，并显示该轮的工具调用次数。

![HHPI Web 长对话 Turn Scrubber：82 轮历史随机跳转与工具调用计数](docs/assets/hhpi-web-turn-scrubber.webp)

**原生 Android 客户端 (`dsh-Go`)**：从左到右分别是 Antigravity 实时对话与文件改动卡片、Codex subagent 列表与接续入口、以及权限 / Plan 模式 / 持久化 Goal 控制面板。

![DSH Go HHPI 真机实拍：Antigravity 文件改动卡片、Codex 2 个可接续 subagent、权限与目标控制](docs/assets/hhpi-android-showcase.webp)

## 三个仓库的边界

整套系统按职责拆成三个独立仓库，没有循环依赖：

| 仓库 | 职责 | 说明 |
| --- | --- | --- |
| [`ds-harness-remote` (`hhpi-runtime`)](https://github.com/dqtz5vpvj9-create/ds-harness-remote/tree/hhpi-runtime) | 共享运行时与协议层 | `@dsh-remote/native-runtime`、HHPI v1 协议、端到端加密 (E2EE) 多主机通道、Codex / Antigravity / Claude Code 适配器、源机文件系统与 PTY |
| [`hapi-dsh`](https://github.com/dqtz5vpvj9-create/hapi-dsh)（本仓库） | 显示宿主与 Web 工作台 | 中心鉴权、跨机联邦路由、tmux 风格多窗格布局、账号级已读水位与通知、Source Runner 入口 |
| [`dsh-Go`](https://github.com/dqtz5vpvj9-create/dsh-Go) | 原生移动端 | 基于 `ccch1mneyyy/dsh-Go` 的 Flutter 客户端，直连 HHPI HTTPS + 多路复用 WebSocket |

## 架构速览

```mermaid
flowchart LR
    Web["Web 工作台\n(DSH Web + hapi-dsh)"]
    Mobile["Android 客户端\n(dsh-Go)"]
    Host["Display Host\n鉴权 · 联邦路由 · 账号状态"]
    Linux["Linux 节点\n@dsh-remote/native-runtime"]
    Win["Windows 节点\nSource Runner + native-runtime"]
    Engines["源机原生进程与 OS 资源\nDSH · Codex · agy · Claude · FS/PTY"]

    Web <-->|"HTTPS RPC + 复用 WS"| Host
    Mobile <-->|"HTTPS RPC + 复用 WS"| Host
    Host <--> Linux
    Host <-->|"E2EE 通道 / 反向隧道"| Win
    Linux --> Engines
    Win --> Engines
```

核心设计取舍只有四条，详细接口与数据结构见 [docs/architecture.md](docs/architecture.md)：

- **执行权严格留在源机**。每个会话用四元组 `hhpi:<machineId>:<sourceId>:<engine>:<nativeId>` 寻址。文件读写、上传、Git Diff 和 PTY 都在对应机器的真实 OS 用户下执行；未知或离线 ID 直接报错，不会静默回落到本机。
- **区分两类引擎，不强行用同一套假设**。Codex (`app-server`) 和 DSH 属于共享守护进程，直接复接原生 RPC，并从 `thread_history_1.sqlite` 读内联 `item_json` 绕开慢速 rollout 重放；Antigravity (`agy`) 和 Claude Code 属于单实例文件型 CLI，实时控制走用户现有的 `tmux` (Linux) 或 `psmux` (Windows) 会话，历史读取走只读字节游标和 `fs.watch`，写入前校对 `mtime`，确保你在终端里直接打字和在网页/手机上操作互不踩踏。
- **薄信封 + 原生直通**。跨端通用部分（寻址、1.2 MiB 字节预算分页、单调 `(epoch, version)` 增量流、三态幂等操作账本 `accepted | rejected | indeterminate`）保持统一；引擎特有能力（Codex 的 fork、rollback、原生队列、goal，Antigravity 的额度与模型切换）通过 `hhpi/nativeCall` 直通，不做有损抽象。
- **大载荷走带外通道**。超长工具输出（单事件最高 4 MiB 按需分片）、图片上传、项目文件和 PTY 字节流全部与对话 JSON 事件流隔离，避免大文本拖死浏览器或手机主线程。

## 明确边界与不做的事

- 不在背后自动创建隐藏 Git worktree，新建会话直接绑定你选定的真实目录。
- Antigravity Desktop 桌面端创建的会话目前只读，完整交互控制仅作用于 `agy` CLI 会话。
- 模型登录态与 OAuth 凭据留在各台源机本地，Display Host 不集中托管各引擎的 API Key。
- 重启或停止 HHPI 只断开观察者，不会杀掉你在源机上跑着的 `tmux`/`psmux` 会话或正在进行的回合。

## 快速上手

### 1. 运行环境

Node.js 24.x、`pnpm@11.28.5`、`@deepseek-ai/dsh@0.3.0-rc.2`（需与配套 `source-snapshots/dsh-ext` 源码扩展版本对齐）。

### 2. 本地源码准备与检查

```bash
npm ci
# 按 docs/hhpi-extension-install.md 准备并安装固定版本的 DSH 源码扩展
npm run test:changed
npm run check
```

完整安装、Host/Runner 配对与升级流程见 [QUICKSTART.md](QUICKSTART.md)、[docs/install.md](docs/install.md) 和 [docs/distribution.md](docs/distribution.md)。

### 3. 常用分屏快捷键

先按 `Ctrl B`，松开后再按功能键：

| 按键 | 行为 |
| --- | --- |
| `%` / `"` | 左右 / 上下分屏 |
| `c` / `x` / `z` | 新建窗口 / 关闭当前窗格 / 放大或还原窗格 |
| 方向键 / `o` | 切换焦点 / 跳到下一个窗格 |
| `n` / `p` / `1`–`9` | 切换窗口 |
| `u` / `?` | 恢复刚关闭的窗口 / 打开快捷键列表 |

## 许可与致谢

本项目采用 [AGPL-3.0-only](LICENSE)。工作区部分交互参考并保留了 HAPI 的原作者声明；底层复用 MIT 许可的 DeepSeek Harness 与 `ds-harness-remote`；Android 客户端基于 `ccch1mneyyy/dsh-Go` 构建。上游固定版本与完整许可清单见 [UPSTREAMS.json](UPSTREAMS.json) 与 [NOTICE](NOTICE)。
