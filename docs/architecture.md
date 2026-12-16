# HHPI 架构说明

本文说明 HHPI 的进程边界、协议分层、两类引擎的共存方式以及状态一致性机制。线协议的精确 TypeScript 类型定义见 [`ds-harness-remote/docs/HHPI-PROTOCOL-V1.md`](https://github.com/dqtz5vpvj9-create/ds-harness-remote/blob/hhpi-runtime/docs/HHPI-PROTOCOL-V1.md)；更细的模块规范目录在 [docs/specs/README.md](specs/README.md)。

## 1. 分层与进程边界

```mermaid
flowchart TB
    subgraph Clients["客户端（无执行权，只持视图租约）"]
        Web["DSH Web + hapi-dsh-client\n多窗格工作台"]
        Android["dsh-Go (Flutter)\nAndroid 原生客户端"]
    end

    subgraph ControlPlane["Display Host (hapi-dsh)"]
        Auth["鉴权与账号边界"]
        Router["联邦路由与 WS 复用"]
        AccountSvc["账号服务\n已读水位 · 通知 · 布局 · 分享"]
    end

    subgraph SourceNode["源节点（本机或远端 Linux / Windows）"]
        Runtime["@dsh-remote/native-runtime\n事件索引 · 幂等账本 · 源工作区"]
        ClassA["Class A 守护进程引擎\nDSH · Codex app-server"]
        ClassB["Class B 文件型 CLI 引擎\nAntigravity (agy) · Claude Code"]
        OS["源 OS 资源\n原子文件读写 · 分块上传 · 持久化 PTY"]
    end

    Web <-->|"HTTPS + /api/remote.mux"| Auth
    Android <-->|"HTTPS + /api/remote.mux"| Auth
    Auth --> Router
    Auth --> AccountSvc
    Router <-->|"本机直调 / E2EE 多主机通道"| Runtime
    Runtime --> ClassA
    Runtime --> ClassB
    Runtime --> OS
```

三个关键边界：

1. **客户端不持有执行权**。浏览器和手机只维护视图租约（Reading Occurrence）和本地草稿。页面崩溃、切后台、关窗格都不影响源机上的 Agent 回合或 PTY 进程。
2. **Display Host 不解释远端路径**。中心节点只做账号鉴权、主机路由、以及跨设备的已读水位与通知汇总。文件路径、符号链接校验和子进程创建全部留在目标机器的 `Source Runner` 内完成。
3. **共享核心下沉到 `ds-harness-remote`**。所有引擎适配器、SQLite 事件索引、操作回执账本、源工作区接口和端到端加密 (E2EE) 传输都写在 `ds-harness-remote` (`@dsh-remote/native-runtime`)，Web 与 Android 共用同一套契约，避免两端各自翻译引擎协议。

## 2. 身份寻址与联邦路由

所有原生会话统一使用四元组身份编码：

```text
hhpi:<machineId>:<sourceId>:<engine>:<nativeId>
```

外层主机路由（如 `local` 或配对机器的 `hostId`）与内部原生身份分开存储。修改机器路由配置不会改写已有会话 ID，子会话（如 Codex subagent）也拥有自己的 `nativeId`，通过 `parentThreadId` / `parentNativeId` 关联父节点。

联邦网关收到未知、过期或对应主机离线的 `hhpi:` ID 时直接返回显式错误，绝不回落到中心机本地的 DSH 会话、文件或终端。

## 3. 两类引擎的双模共存

不同 AI CLI 的底层进程模型差别很大。强行把文件型 CLI 当守护进程管，很容易出现双进程覆写历史或争抢 OAuth 凭据。HHPI 把源引擎分成两类分别处理：

| 维度 | Class A：共享守护进程 | Class B：单实例文件型 CLI |
| --- | --- | --- |
| 代表引擎 | Codex (`app-server`)、官方 DSH | Antigravity (`agy`)、Claude Code |
| 实时执行方式 | 复用原生守护进程 JSON-RPC，与本机 CLI 共享同一后端 | 复用用户已有的 `tmux` (Linux) 或 `psmux` (Windows) 会话与独立 Engine Broker |
| 历史读取路径 | Codex 直读 `thread_history_1.sqlite` 内联 `item_json`，绕开慢速 JSONL rollout 重放 | 只读打开 SQLite / JSONL，通过字节游标做增量 `readDelta` + `fs.watch` |
| 终端共生保护 | 遵循守护进程原生锁与回合状态 | 写入前校验本地记录与终端面板归属，不吞用户已有窗口；重启 HHPI 只 detach 观察者 |
| 队列归属 | 原生后端队列（支持 `steer` 插话与排空） | 按能力声明由源端 Broker 或客户端前写队列托管，不确定提交暂停等待确认 |

## 4. 五个协议平面

HHPI v1 把接口拆成 5 个互不干扰的平面，避免大载荷或单引擎特性拖累通用路径：

| 平面 | 主要接口 | 作用 |
| --- | --- | --- |
| 寻址与发现 | `hhpi/catalog`, `hhpi/resolve`, `hhpi/create` | 目录汇总与单会话直连解析；`resolve` 绕过全量目录扫描 |
| 历史与增量流 | `hhpi/read`, `hhpi/changes` | 按 1.2 MiB 展示字节预算随机分页（`before` / `after` / `around`），附带结构依赖 `context: seq[]` 与回合索引 `turns`；增量流使用单调 `(epoch, version)` |
| 幂等操作账本 | `hhpi/operate`, `hhpi/receipt` | 以 `operationId` 为主键持久化三态回执（`accepted` / `rejected` / `indeterminate`），只在确认未派发时标记 `retryable: true`，并在回执中给出落盘后的 `observed: { epoch, seq }` |
| 引擎原生直通 | `hhpi/nativeCapabilities`, `hhpi/nativeCall`, `hhpi/nativeReply`, `hhpi/nativeEvents` | 零翻译调用原生能力（`thread/fork`, `thread/rollback`, `thread/goal/*`, `thread/queue/*`, `permissionProfile/*`, `session/selectModel`） |
| 带外资源与终端 | `hhpi/upload`, `hhpi/resource`, `sourceWorkspace/*`, `sourceTerminal/*` | 字节区间文件读取、最大 4 MiB 超长工具详情按需切片（`readDetail`）、二进制上传和持久化 PTY 流 |

## 5. 阅读窗口、幂等发送与终端归属

### 5.1 历史分页与阅读水位

源端事件索引 (`SourceEventIndex`) 为每条事件分配单调 `seq`。正常追加只递增 `version`；只有在源端历史前缀被改写（如回滚）时才切换 `epoch` 并下发 `reset: true`。

前端每个窗格维护独立的有界阅读窗口。为了避免把一条工具结果切在分页边界外，分页响应会把必需的前置结构事件放进 `context: seq[]`，它们参与渲染但不移动分页游标。阅读水位只在官方对话组件实际完成渲染提交（Render Proof）后才写入账号级 `read-state.sqlite`，单纯拉目录或后台预取不会把未读标成已读。

### 5.2 弱网发送与重连对账

所有写操作（发送、插话、取消、审批）都携带客户端生成的 `operationId`：

- 后端写入 SQLite 回执账本后再向引擎派发。
- 网络断开或页面刷新后，客户端按 `operationId` 查询 `hhpi/receipt` 并比对 `observed.seq`。
- 只要回执是 `indeterminate`，系统不会偷偷自动重发可能已执行的写操作，而是保留原 `operationId` 交由用户决定重试或放弃；编辑过内容则生成新 `operationId`。

### 5.3 文件、上传与持久化 PTY

源工作区通过对应 OS 用户的真实文件系统与子进程服务暴露读写、Git Diff、分块上传和 PTY：

- 文件保存走原子写入（Windows 保留 `ReplaceFile` 与 DACL 语义），发布前复核版本与权限。
- 上传先在本地持久化原始 File/Blob 再分块传输，切换会话或账号不会把附件串发到别的会话。
- PTY 生命周期与浏览器窗格解耦：关闭窗格只释放流订阅，进程继续在源机存活，只有显式执行关闭终端动作才终止该 PTY。

## 6. 复用官方 DSH 组件与扩展方式

Web 端没有重写第二套聊天渲染器，而是继续挂载官方 `@deepseek-ai/dsh` 的 Conversation、Chat、编辑器、文件预览和终端组件。

需要上游补充的少量底层能力（独立阅读 occurrence、结构化输入、通用文件上传 owner、通用终端 owner、原子文件提交）以固定版本的源码补丁打包在 `source-snapshots/dsh-ext/` 中，随构建脚本编译安装，不在运行时 monkey-patch 上游 bundle 或原型链。具体版本与补丁说明见 [docs/hhpi-extension-install.md](hhpi-extension-install.md)。

## 7. 运维与可观测性

全链路请求透传 W3C `traceparent` 与 `Server-Timing`，后端和客户端同步记录轻量宽事件，用来直接判断长尾延迟落在网络、SQLite、引擎适配还是前端主线程。

Linux 节点由 systemd 用户服务托管 Display Host 和独立 Engine Broker；Windows 节点通过计划任务托管 Source Runner 和命名管道 Broker，部署前先做脚本语法预检，重启时等旧任务锁完全释放再核对新代次。

Web 端提供确定性的 `[data-agent-id="dsh.web.*"]` 选择器和 `window.dshAgentFunctions`，Android 端提供 `dsh.go.*` 无障碍标识和 `AgentFunctions` ContentProvider，回归验证直接操作真实界面控件，不依赖脆弱的坐标或纯文本匹配。
