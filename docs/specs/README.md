# HHPI 产品与工程规范总纲（Master Specification Suite）

> **状态**：权威基线规范（Canonical Baseline v1.2，2026-11-18）
> **适用仓库**：`ds-harness-remote`（共享核心底座：端到端加密传输、`@dsh-remote/native-runtime`、Codex / Antigravity / Claude Code 等原生引擎适配器、源工作区资源）与 `hapi-dsh`（极薄 DSH Web 多窗格工作区壳层与账号级服务）
> **规范关键词约定**：本文档集中的 **必须（MUST）**、**严禁（MUST NOT）**、**应当（SHOULD）**、**可选（MAY）** 遵循 RFC 2119 规范化语义。任何代码修改、架构演进、UI 调整或 AI 代理（Subagent / Codex 力工）派发任务，若与本规范集冲突，一律以本规范集为最高裁决依据。
> **延伸原理导读**：若需结合生活比喻、图解与 25 行极简代码深入理解本规范背后的分布式系统与操作系统经典原语（Bayou 前写日志、Pure Reducer、CPU Store Buffer、Linux VFS 超集、前置结构闭包），请参阅配套学习手册 **[从零读懂 HHPI 背后的分布式系统与操作系统原理](../learning/distributed-agent-systems-guide.md)**。

---

## 1. 为什么需要这套规范：从「无源之水」到「有据可依」

在建立本规范集之前，HHPI 的演进长期面临五个结构性痛点：

1. **只有零碎补丁记录，没有顶层第一性原理契约**：仓库 `docs/adr/` 与 `docs/upstream-pr-*.md` 中积累了 70 余篇针对局部偶发竞态的修补备忘，把分布式同步写成了多套各自为政的命令式事件回调（Event-First 泥潭），每次修一个局部问题，容易在相邻链路引入新的回归。
2. **忽略底层引擎形态差异，用同一种假设套所有 CLI**：把没有守护进程的「单实例文件型 CLI」（如 Google Antigravity `agy`、Claude Code）当成「共享守护进程型引擎」（如 `codex app-server`、OpenCode Server）来管理，直接导致了 **Web 与终端不同步、双进程内存快照互相覆盖丢失历史、后台服务偷走交互式 SSH OAuth 凭据触发反复重登** 等严重故障。
3. **前端泄漏底层引擎方言，同时编码模型“只增不删”导致历史包袱堆积**：前端组件中散落 `if (engine === 'codex')` / `if (engine === 'antigravity')` 特判；编码模型（如 Astra）习惯性在旧代码外层叠包 Adapter / Fallback 而不删除废弃实现，导致四代过渡代码并存。
4. **防御性后端思维污染前端用户体验（“Astra 投毒综合症”）**：为了在单测里证明「状态完备」，把内部对账回执（如“原执行端已保存 · 查看原文”）、未初始化水位（`? 原始阅读位置不可用`）、原始 HTTP/RPC 路径错误直接暴露在用户主界面，见树木不见森林。
5. **跨机器拓扑缺乏唯一性约束**：同一台物理机器上的同一个引擎实例同时通过 SSH 隧道与联邦 Runner 双重接入，造成会话列表翻倍、发件箱分裂与写锁冲突。

本规范集的目标，是参考 2025–2026 年业界最成熟的远程多代理工作区同类产品与分布式操作系统经典原语，为 HHPI 建立**覆盖全链路 10 个核心环节的完整、可测试、可审计的产品与工程规范**。

---

## 2. 同类产品深度对标与三大系统架构支柱

### 2.1 核心对标产品与协议矩阵

| 维度 | Happier (`slopus/happy`) | OpenCode (`anomalyco/opencode`) | T3 Code (`pingdotgg/t3code`) | OpenAI Codex App & `app-server` | Claude Code Remote (`--remote` / `--teleport`) | Zed ACP & **Microsoft AHP (`agent-host-protocol`)** | **HHPI (`ds-harness-remote` + `hapi-dsh`)** |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 终端 Agent 的 E2EE 手机/网页伴侣 | 客户端/服务端解耦的开源多模型 Agent | 本地多 CLI Agent 图形化控制面 | 官方并行线程 + Worktree 桌面编排器 | 本地 CLI 远程窗口与云端 Teleport 续接 | ACP：1v1 本地管道；**AHP：State-First 多端状态同步宿主协议** | **构建在 `ds-harness-remote` 之上的跨机器、多引擎 DSH Web 原生工作台控制面** |
| **执行归属** | 包装器 CLI (`happy claude/codex`) 驻留源机 | 单机 Hono HTTP Server (`opencode serve`) 统一执行 | 本地 `t3` 守护进程驱动本机 CLI | 本机 `codex app-server` 守护进程拥有线程与沙箱 | 本地终端进程原地执行，或云端容器 `--teleport` 拉回 | AHP Host 托管受控 SDK 会话 | **严格源机原生归属**：每台机器的原生引擎各自拥有会话、工具、文件与 PTY，绝不迁移到中央或浏览器 |
| **状态同步哲学** | 加密事件转发 | SQLite + SSE 广播 | 本地 Server 实时流 | JSON-RPC 事件流 + rollout | 终端流同步 | **AHP：Host 权威状态快照 + `serverSeq` + Write-Ahead 纯函数 Reducer** | **Bayou / AHP 式前写纯函数 Reducer 收敛 + 有界依赖闭包窗口** |
| **Web ↔ 终端共生** | `happier attach` 切换通道 | TUI 与 Web 同为无状态 SSE 客户端 | Web/Desktop 驱动后台进程 | CLI `codex resume` 与 App 共享锁 | Web 同步终端，`--teleport` 校验环境 | AHP 假设走受控 Host 通道 | **非侵入式双模共生**（Class A 共享守护进程双写锁；Class B 零进程字节游标直读 + `fs.watch` + `mtime` 校验短驻 Worker + 一键终端续接） |
| **工作区与产物** | 轻量终端输出查看为主 | LSP 诊断 + 补丁视图 | 每线程 Git Worktree + 一键 PR | Worktree 隔离 + Diff 审查 | 复用本地文件系统，Web 偏对话流 | AHP URI 通道（chat/terminal/changeset） | **完整源机工作台**：远端文件读写、Git Diff、分块上传、持久化 PTY 终端、L1 一等文档产物预览卡片 |
| **长会话扩展性** | 轻量历史 | 单库加载 | 高帧率虚拟列表 | 桌面原生 | 流式加载 | AHP 默认订阅全量通道快照 | **TDLib 式双向有界窗口 + 类视频关键帧前置结构闭包 `context`（数千步秒开 + 0px 跳屏）** |

### 2.2 三大核心系统架构支柱（Core Systems Doctrine — MUST）

1. **支柱一：State-First 权威快照 + Bayou 前写纯函数 Reducer 收敛（取代命令式事件拼图）**：
   - 源端 Host 唯一持有带纪元号与单调递增序号的权威状态快照 $(e, s, S_{\text{auth}}^{(e, s)})$（含已落盘确认的 `committedOpIds`）；客户端本地仅维护有序前写乐观队列 $W = [(\text{opId}, e, \text{intent})]$。
   - 任何时刻界面渲染状态 $S_{\text{view}}$ **必须通过同一个确定性纯函数（Pure Reducer）$f: \Sigma \times \text{Action} \to \Sigma$ 即时投影计算**：
     $$W' = [\, w \in W \mid w.e = e \land w.\text{opId} \notin \text{CommittedOps}(S_{\text{auth}}^{(e, s)}) \land \neg \text{Rejected}(w) \,]$$
     $$S_{\text{view}} = \text{Fold}\!\left(f,\; S_{\text{auth}}^{(e, s)},\; W'\right)$$
   - 既从数学上消灭队列转正文时的闪烁空白与双胞胎重影，又如 CPU Store Buffer 般将数百毫秒跨网 RTT 从交互关键路径摘除（`<1ms` 本地反馈 + WebSocket 并发流水线传输），彻底淘汰散落在多处的命令式对账回调。

2. **支柱二：Agent VFS 能力超集架构 + 最大化下沉复用 `ds-harness-remote` + 前端「零引擎特判」**：
   - **UI 是能力超集（Superset VFS）**：DSH Web + HHPI 扩展层定义覆盖各引擎全部交互形态的标准超集插槽（流式对话、过程折叠、参数控制、原生排队槽、实时审批卡、结构化单/多选提问卡、L1 一等文档产物卡片、远端文件/Diff/PTY）与 `SourceCapabilities` 布尔位图。
   - **`ds-harness-remote` 是唯一共享底座与驱动翻译层**：端到端加密多主机连接栈（`remote.multi-host.v1` / Noise E2EE / WebRTC）、全部原生引擎适配器（Codex、Antigravity、**Claude Code** 及其他 ACP 后端）、事件索引、幂等回执账本与源机文件/上传/终端，**100% 在 `ds-harness-remote`（`hhpi-runtime` 分支）中实现并归一化为引擎无关的标准状态**，同时服务 Web、Desktop、TUI 与 Android。
   - **前端严禁再写 `if (engine === ...)`（Zero Engine Branching in UI — MUST NOT）**：`hapi-dsh` 只做极薄的多机器侧栏与多窗格工作区编排壳层，前端组件只看标准 VFS 数据字段与 `capabilities` 开关渲染，严禁耦合具体引擎名称或私有 RPC 方法名；存量前端引擎分支在重构中逐步下沉删除。

3. **支柱三：强制减法演进与反代码沉积铁律（Subtractive Evolution & `Net LOC < 0` — MUST）**：
   - 针对 AI 编码模型“只敢在旧代码外层包 Wrapper、不敢删旧实现”的通病，所有架构收敛、状态机统一、能力下沉 `ds-harness-remote` 与载体切换任务，**必须在派工单中明确列出 `Deletion List`（必删旧文件/旧状态类/旧兼容胶水清单）**；
   - 凡属架构收敛与重构任务，目标模块必须达成 **净代码行数减少（`Net LOC < 0`）** 且通过未引用死代码清零检查，严禁新旧两套状态机长期并存。

### 2.3 明确非目标（Explicit Non-Goals）

1. **不做全局 `Ctrl/Cmd + K` 命令面板**。
2. **新建会话不做自动创建隐藏 Git Worktree**：始终直接绑定用户指定的真实源工作目录或远端浏览目录。
3. **不手搓第二套通用聊天渲染器或平行状态面板**：完整复用官方 `@deepseek-ai/dsh` 组件树与受控 `dsh-ext` 扩展。

---

## 3. 全局系统分层架构图

```mermaid
flowchart TB
    subgraph Clients["多端控制面（无执行权 VFS 状态投影 + Write-Ahead 纯函数 Reducer）"]
        WebDesktop["桌面浏览器多窗格工作台 (DSH Web + hapi-dsh-client)"]
        WebMobile["移动浏览器 / PWA + Service Worker Web Push"]
        NativeCLI["源机原生交互终端 (codex / agy --conversation / claude --resume)"]
    end

    subgraph DisplayHost["极薄中心显示宿主 Display Host (hapi-dsh)"]
        Auth["认证与会话安全边界 (Cookie / Origin / AccountScope)"]
        FedHub["载体路由 (目标主干: ds-harness-remote E2EE Multi-Host; 过渡: Reverse WS)"]
        AppSvc["账号级应用服务 (ReadState 水位 / Notifications 推送 / Share / Alias / WorkspaceLayout)"]
        LocalSrc["本机源网关 (@dsh-remote/native-runtime)"]
    end

    subgraph RemoteRunner["远端机器源节点 Source Runner (Linux / Windows S4U)"]
        RunnerBoot["hapi-dsh-runner + SourceAttentionRoutes"]
        RemoteSrc["远端源网关 (@dsh-remote/native-runtime Agent VFS 驱动层)"]
    end

    subgraph Engines["源机原生执行引擎与 OS 资源 Owner (100% 由 ds-harness-remote 适配)"]
        ClassA["Class A 共享守护进程引擎\n(Codex app-server / OpenCode)"]
        ClassB["Class B 单实例文件型 CLI 引擎\n(Antigravity agy / Claude Code: 字节游标直读 + fs.watch + mtime 短租约 Worker)"]
        NativeDSH["普通/联邦官方 DSH Session"]
        OSOwner["源 OS 资源所有权\n(原子文件系统 / 分块上传 / 持久化 PTY 终端 / Git)"]
    end

    WebDesktop <-->|"HTTPS RPC + 压缩 WS (/hapi-dsh/remote.mux)"| Auth
    WebMobile <-->|"HTTPS RPC + SSE/Push (/hapi-dsh/notifications)"| Auth
    Auth --> FedHub
    Auth --> AppSvc
    Auth --> LocalSrc
    FedHub <-->|"Pinned Noise E2EE Remote Carrier / 反向隧道"| RunnerBoot
    RunnerBoot --> RemoteSrc
    LocalSrc --> ClassA
    LocalSrc --> ClassB
    LocalSrc --> NativeDSH
    LocalSrc --> OSOwner
    RemoteSrc --> ClassA
    RemoteSrc --> ClassB
    RemoteSrc --> OSOwner
    NativeCLI <-->|"原生锁协同"| ClassA
    NativeCLI <-->|"共享文件凭据 + mtime 乐观并发保护"| ClassB
```

---

## 4. 核心领域术语词典（Canonical Glossary）

| 标准术语 | 精确定义 | 严禁混淆的概念 |
| :--- | :--- | :--- |
| **`Display Host`（显示宿主）** | 对外提供 DSH Web 界面、登录鉴权、窗口布局持久化、账号级通知/已读水位，并汇聚本机及各联邦源的宿主进程（默认 profile `hapi`）。 | 不是远端代码的执行者，不解释远端机器的文件路径。 |
| **`Source Runner`（源运行节点）** | 部署在各开发机（如 Windows 工作站、独立 GPU 机）上的后台守护服务，暴露该机器上的原生引擎与文件系统/PTY（如 `hhpi-win-source`）。 | 已退休旧 `HAPI Hub / Observer` 概念。 |
| **`Agent VFS`（代理虚拟能力超集）** | 由 `@dsh-remote/native-runtime` 定义的引擎无关标准会话状态、控制项、待办介入、交付产物与 `SourceCapabilities` 位图契约。 | 前端 UI 只认 VFS 标准契约，严禁耦合底层引擎名。 |
| **`SourceIdentity`（规范源会话身份）** | 四元组 `{ machineId, sourceId, engine, nativeId }`，唯一编码为 `hhpi:<machineId>:<sourceId>:<engine>:<nativeId>`。 | 严禁把外层路由 `hostId`（如 `'local'`）混入 `SourceIdentity`。 |
| **`SessionBinding`（会话视图绑定）** | 工作区中某个具体窗格（Pane）对某个会话的一次独立阅读与操作租约（Reading Occurrence）。 | 关闭窗格只释放绑定，不终止会话或 PTY。 |
| **`Epoch & Seq`（源纪元与单调序号）** | 源端事件索引（`SourceEventIndex`）分配的版本空间。常规追加使 `seq` 单调递增；历史前缀改写时切换新 `epoch` 并触发 `reset: true`。 | 浏览器和分页响应永远不自行编造 `seq`。 |
| **`Write-Ahead Queue`（前写乐观队列）** | 客户端尚未在源端权威快照 `committedOpIds` 中观测到的本地有序意图队列 $W$，通过纯函数 Reducer 投影进视图。 | 严禁在组件内另建脱离纯函数 Reducer 的平行待确认状态。 |
| **`Read Watermark`（阅读水位）** | 经真实挂载读者渲染确认（Render Proof）后提交的源端事件坐标 `{ epoch, seq }`，持久化于 `read-state.sqlite`。 | 仅拉取目录、鼠标悬停或预取严禁推进阅读水位。 |

---

## 5. 分环节详尽规范索引（Specification Map）

| 编号 | 规范文档 | 覆盖的核心问题与代码模块 |
| :--- | :--- | :--- |
| **Spec 01** | [01-topology-identity-and-federation.md](./01-topology-identity-and-federation.md) | **拓扑、身份编码与向 `ds-harness-remote` 载体收敛**：`hhpi:` 四段规范 ID、单源唯一接入准则、`carrier: "remote"` 加密多主机收敛路线、在线/离线状态分离。 |
| **Spec 02** | [02-engine-adapters-and-cli-coexistence.md](./02-engine-adapters-and-cli-coexistence.md) | **Agent VFS 超集、双模引擎适配与 Claude Code 复用方案**：前端零引擎特判铁律、Class A vs Class B 共生协议、字节游标增量直读、`fs.watch`、`mtime` 防覆写、Linux 凭据保护、Claude Code 100% 复用 `ds-harness-remote` 接入规范。 |
| **Spec 03** | [03-catalog-sidebar-and-navigation.md](./03-catalog-sidebar-and-navigation.md) | **会话目录、侧栏信息架构与多窗格导航**：「时间 / 目录」双视图、子代理折叠树、悬浮动作 `74px` 防遮挡、`15s + WeakMap` 零卡顿轮询、秒开新建会话（不做自动 Worktree）。 |
| **Spec 04** | [04-history-virtualization-and-reading-sync.md](./04-history-virtualization-and-reading-sync.md) | **连续历史窗口、前置结构闭包与阅读水位同步**：`(epoch, seq)` 与类视频关键帧 `context` 闭包、6 页上翻 `anchorDelta === 0`、跨机 `appReadState*` 零 404、随时可点的「标记已读/未读」。 |
| **Spec 05** | [05-composer-outbox-queue-and-interventions.md](./05-composer-outbox-queue-and-interventions.md) | **Bayou 前写纯函数 Reducer、幂等发件箱与人机协同**：$S_{\text{view}} = \text{Fold}(f, S_{\text{auth}}, W')$ 纯函数收敛、Store-Buffer 零延迟流水线、`QueueDock → 正文` 原子交接、审批与结构化提问卡。 |
| **Spec 06** | [06-tool-cards-artifacts-and-rich-media.md](./06-tool-cards-artifacts-and-rich-media.md) | **信息层级、工具执行轨迹、一等文档产物卡片与富媒体**：L1/L2/L3 层级、`turnTail` 主路径一等产物预览弹窗、紧凑 JSON 去引号、VFS 标准产物演进与超长图分页。 |
| **Spec 07** | [07-workspace-files-diff-terminal-and-handoff.md](./07-workspace-files-diff-terminal-and-handoff.md) | **远端文件系统、Git Diff、持久化终端与 CLI 续接**：源 OS 路径权威与原子保存、分块断点续传、持久化 PTY、`codex resume` / `agy --conversation` / `claude --resume` 续接。 |
| **Spec 08** | [08-notifications-sharing-export-and-error-ux.md](./08-notifications-sharing-export-and-error-ux.md) | **后台通知、会话分享、导出与人话错误恢复**：源级 Attention + VAPID Web Push、账号内安全深链分享、JSON/Markdown 导出、人话错误转译与自动消退闭环。 |
| **Spec 09** | [09-security-deployment-and-multi-os-operations.md](./09-security-deployment-and-multi-os-operations.md) | **安全边界、双仓职责与 Linux/Windows 运维**：鉴权与符号链接沙箱、`ds-harness-remote` 上游自动跟进、Profile 软链与 `bundle upgrade` 后插件重挂保护、Windows `S4U` 金丝雀回滚。 |
| **Spec 10** | [10-verification-and-agent-governance.md](./10-verification-and-agent-governance.md) | **分层验证门禁、强制减法（`Net LOC < 0`）与 AI 力工防投毒治理**：四级验证金字塔、必删清单门禁、按仓库常驻线程缓存复用、禁用 `fast` priority 服务档位。 |
| **Spec 11** | [11-mature-patterns-fusion-roadmap.md](./11-mature-patterns-fusion-roadmap.md) | **成熟工程模式融合实施方案（架构演进蓝图）**：Master-Detail 历史懒加载、Keyset 无阻塞时间轴滑块、Adapter 能力标志位去前端特判（含 Claude Code 接入）、单一纯函数乐观 Reducer 与客户端减法路线图。 |

---

## 6. 最高优先级十条产品与架构红线（Ten Golden Invariants）

1. **绝不丢失或覆盖原生历史**：Web 读取严禁产生写副作用；向单实例 CLI 发送消息前必须校验磁盘日志 `mtime`，外部终端已推进时必须先重建后台 Worker 再发送。
2. **绝不破坏交互式 CLI 登录态**：Linux 后台服务拉起 CLI 时，严禁触发桌面 Keyring 迁移并删除文件 OAuth 凭据。
3. **绝不因关闭视图终止执行**：关闭浏览器、关闭窗格、切换工作区，严禁杀死正在运行的原生回合或持久化 PTY 终端。
4. **绝不在前端新增引擎方言特判（Agent VFS 铁律）**：引擎协议差异 100% 在 `ds-harness-remote` 驱动层归一化为标准 VFS 状态与 `capabilities` 位图，前端严禁新增 `if (engine === ...)` 业务分支。
5. **绝不用散乱回调代替纯函数状态收敛（Bayou Reducer 铁律）**：乐观写操作与源端权威快照必须经由统一纯函数 Reducer 投影视图，保证消息在队列与正文间连续唯一可见，零闪烁、零重影、零“原执行端已保存”冗余块。
6. **绝不只增不删堆砌死代码（`Net LOC < 0` 减法铁律）**：架构收敛与下沉迁移任务必须附带明确必删清单，物理清除被替代的旧状态机与兼容垫片。
7. **绝不跨源静默降级或重复挂载同一物理源**：非法或离线 `hhpi:` ID 严禁回退本机；同一 `(machineId, engine, nativeStore)` 严禁 SSH 与联邦 Runner 双挂。
8. **绝不向用户展示无法行动的内部噪音**：严禁出现 `? 原始阅读位置不可用` 徽标、转义双引号标题、常驻顶栏原始 HTTP/RPC 技术报错。
9. **绝不允许后台轮询卡死交互帧或跳屏**：千级会话目录对账耗时 `<2ms`，连续上翻 6 页历史视口锚点偏移 `anchorDelta === 0px`。
10. **绝不放任编码力工无边界自循环、烧配额或跳过看图验收**：按仓库复用单一常驻力工 `threadId` 命中缓存、强制 `serviceTier: null` 禁用 `fast` priority、严格白名单文件与单条定向测试；构建、部署与真实中文截图肉眼验收由主架构师独占负责。
