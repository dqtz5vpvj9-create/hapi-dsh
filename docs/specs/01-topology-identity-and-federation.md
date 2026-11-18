# Spec 01：拓扑、规范身份编码与跨机器联邦规范

> **所属体系**：[HHPI 规范总纲](./README.md) · **关联实现**：
> - `ds-harness-remote/packages/native-runtime/src/remote/protocol.ts`
> - `hapi-dsh/src/hub/federation.ts`
> - `hapi-dsh/src/runner/index.ts`、`hapi-dsh/src/runner/client.ts`
> - `hapi-dsh/src/shared/remote-carrier.ts`、`hapi-dsh/src/workspace/source-attention-route.ts`

---

## 1. 背景与设计目标

在 T3 Code、OpenCode 等单机优先产品中，前端只需连接本机 `localhost` 上的单一守护进程；而在 Happier (`slopus/happy`) 中，多设备虽然通过加密 Relay 互通，但每个会话各自独立，缺乏桌面级多机统一工作台。

HHPI 的核心场景是：**开发者同时拥有一台 Linux 主力服务器/工作站、一台或多台 Windows 桌面机（如运行桌面环境、游戏/图形工程或特定工具链）以及移动终端，希望在一个统一的 DSH Web 工作台中无缝浏览、搜索、分屏对比并操控所有机器上的 Codex、Google Antigravity (`agy`) 与原生 DSH 会话。**

为支撑这一场景且彻底杜绝“跨机串数据、重复列表、路由变更导致书签/阅读进度失效”，本规范定义严格的拓扑角色、身份编码与联邦传输契约。

---

## 2. 规范会话身份编码（Canonical Identity Spec）

### 2.1 四元组结构与编码格式

每一个非普通 DSH 的原生源会话，其全局唯一身份由四个不可变字段组成：

```ts
export interface SourceIdentity {
  machineId: string; // 源物理机器的稳定唯一标识（如 UUID），由该机器配置固化
  sourceId: string;  // 该机器内注册的逻辑源实例名（如 "codex-native", "chris-antigravity"）
  engine: string;    // 引擎类型标识（如 "codex", "antigravity"）
  nativeId: string;  // 引擎原生持久化会话 ID（如 Codex threadId 或 Antigravity conversation UUID）
}
```

规范字符串编码规则（`sourceSessionId`）：

```text
hhpi:<encodeURIComponent(machineId)>:<encodeURIComponent(sourceId)>:<encodeURIComponent(engine)>:<encodeURIComponent(nativeId)>
```

### 2.2 身份不变量（Identity Invariants）

1. **双向规范性校验（MUST）**：
   - 任何以 `hhpi:` 开头的字符串一律由 HHPI 命名空间接管（`isSourceSessionId`）。
   - 解析函数 `parseSourceSessionId(raw)` **必须（MUST）** 校验：按 `:` 切分后恰好 5 段、首段为 `'hhpi'`、其余 4 段经 `decodeURIComponent` 后非空且不含 `\0` 字节，并且重新调用 `sourceSessionId(decoded)` 所得结果与原字符串**逐字符完全一致**（拒绝非规范大小写或双重编码绕过）。
2. **外层路由与内层身份正交分离（MUST）**：
   - 外层宿主路由 `hostId`（本机为 `'local'`，联邦机器为其 `machine.id`）仅描述「当前请求发往哪台宿主网关」，**严禁（MUST NOT）** 编入 `SourceIdentity`。
   - 当某台机器从反向 WebSocket 联邦切换至 `carrier: "remote"`（端到端加密通道），或调整网络地址时，`SourceIdentity` 保持 100% 不变，所有历史深链、工作区窗格保存记录、已读水位、置顶与重命名别名均无缝延续。
3. **父子会话身份独立（MUST）**：
   - 子代理（Subagent，如 Codex 子线程或 Antigravity `invoke_subagent` 派生的子会话）拥有自己独立的 `nativeId` 与完整 `hhpi:...` 会话 ID；其父子关系仅通过元数据字段 `codex.parentThreadId` 或 `agent.parentNativeId` 表达，**严禁**将父 ID 拼接进子会话的 `nativeId`。
4. **非法或未知 ID 零回退原则（MUST NOT）**：
   - 当遇到格式非法的 `hhpi:` ID、已退役的展示临时 ID（`isSourceDisplayId`）或权限不匹配的源 ID 时，服务端与客户端 **必须立即明确拒绝**，**严禁（MUST NOT）** 回退查询本机普通 DSH `SessionStore`、本机文件系统或本机 PTY。

---

## 3. 多机拓扑架构与单源唯一性准则

### 3.1 节点角色划分

```mermaid
flowchart LR
    subgraph HostNode["Linux 主节点 (Display Host: hapi)"]
        Web["DSH Web Server (:3090)"]
        Hub["FederationHub"]
        LocalGW["Local SourceGateway\n- codex-native\n- chris-antigravity"]
        AppDB["Application SQLite\n- read-state.sqlite\n- shares.sqlite\n- notifications"]
    end

    subgraph WinNode["Windows 工作站 (Source Runner: hhpi-win-source)"]
        WinRunner["Runner Service (S4U)"]
        WinGW["Win SourceGateway\n- win-native (Codex)\n- win-antigravity (AGY)"]
        WinFS["Windows FS / Git / PTY Owner"]
    end

    Web --> LocalGW
    Web --> AppDB
    Web --> Hub
    Hub <-->|"/hapi-dsh/machine/<winHostId>/api/*"| WinRunner
    WinRunner --> WinGW
    WinGW --> WinFS
```

1. **Display Host（显示宿主，`src/index.ts`）**：
   - 承载用户浏览器访问入口、登录态校验、窗口多窗格持久化（`workspace.json`）与账号级服务（`AppServicesController`）。
   - 同时可挂载与自己同机的本地源（`config.sources` + `config.sourceWorkspaces`），此时外层路由 `hostId === 'local'`。
2. **Source Runner（远端源运行节点，`src/runner/index.ts`）**：
   - 运行在远端物理机/虚拟机上，使用与该机器真实开发用户一致的文件系统权限和工具链环境。
   - 暴露三组标准契约：
     1. **HHPI 源协议**（`hhpi/catalog`、`hhpi/resolve`、`hhpi/read`、`hhpi/changes`、`hhpi/operate`、`hhpi/receipt`、`hhpi/create`、`hhpi/resource`）；
     2. **源工作区协议**（`sourceWorkspace/*`、`sourceNavigation/*`、`sourceTerminal/*`）；
     3. **源级注意力与水位验证路由**（`/hapi-dsh/source-attention/sources`、`/feed`、`/request-state`、`/locate`、`/authorize`）。

### 3.2 单一物理源唯一接入不变量（Single-Authority Registration Rule）

> **历史事故教训**：曾在 Linux `config.json` 中通过 `ssh win ...` 配置了一个 `win-native` 源，同时又在 Windows 上部署了联邦 Runner `eb3551ef-...` 暴露同一个 `win-native` 源。结果导致侧栏出现 **368 条完全重复的 Windows 会话**，且跨主机文件浏览（`sourceWorkspaces`）只在联邦 Runner 上可用、SSH 源上缺失。

因此制定强制拓扑规则：

1. **唯一权威通道（MUST）**：同一物理机器上的同一个原生会话存储目录（如同一个 `$CODEX_HOME` 或同一个 `~/.gemini/antigravity-cli/brain`），在整个联邦拓扑中 **必须且只能（MUST ONLY）** 被一个 `SourceAdapter` 实例纳管。
2. **优先使用本机 Source Runner 而非跨机 SSH 包装（SHOULD）**：
   - 凡是可安装 Node.js 运行时的目标机器（Linux / macOS / Windows），**应当（SHOULD）** 部署本地 `Source Runner`，使引擎进程、文件原子读写、Git 状态和 PTY 终端均在该 OS 原生执行，而非通过中央机器拼装脆弱的 `ssh` 命令行转义。
3. **启动期与目录聚合期冲突检测（SHOULD）**：
   - 若 `FederationHub` 或客户端目录聚合发现两个不同路由（如 `local` 与联邦 `hostId`）广告了完全相同的 `(machineId, sourceId, engine)` 三元组，系统应当记录配置告警，且优先保留具备完整 `sourceWorkspaces` 能力的原生节点。

---

## 4. 联邦传输载体收敛规范：全面向 `ds-harness-remote` 收敛

HHPI 的传输演进遵循 **「最大化复用 `ds-harness-remote` 多主机加密传输，逐步退役 `hapi-dsh` 历史私有反向连接器」** 的明确收敛路线：

| 载体模式 | 承载仓库与核心模块 | 定位与演进方向 | 安全与切换不变量 |
| :--- | :--- | :--- | :--- |
| **目标主载体：`ds-harness-remote` 端到端加密多主机载体（`carrier: "remote"`）** | `ds-harness-remote`（`@dsh-remote/protocol`、`@dsh-remote/crypto`、`@dsh-remote/client-core`、`remote.multi-host.v1`、`WebSourceCarrier`） | **战略目标载体（Target Carrier）**。支持同一账号控制连接下同时挂载多台独立公钥固定的 Host（WebRTC LAN/P2P + 加密 Relay），且与 DSH Remote Desktop / Android 共享同一套底层连接栈。 | 客户端通过 `/hapi-dsh/remote/enroll` 调用 `dshRemote.registerOwnedClient` 获取独立客户端凭据，私钥永不越界；**一旦某台机器完成验收并设 `carrier: "remote"`，永久停用旧反向连接器，断连时严禁降级回 HTTP/旧通道**。 |
| **过渡兼容载体：标准反向联邦载体（Legacy Reverse WS）** | `hapi-dsh`（`FederationHub` + `RunnerClient`） | **存量过渡兼容载体（Transitional Only）**。仅用于尚未完成 `carrier: "remote"` 切换验收的存量节点。 | **严禁在旧反向连接器上堆叠新私有协议特性**；所有新增源协议与工作区能力必须先构建在 `@dsh-remote/native-runtime` 之上，对两种载体保持透明兼容。 |

---

## 5. 在线状态与执行状态解耦规范

在分布式网络中，「连接暂时中断」不等于「远端任务已停止」。`SourceSession` 严格区分两个维度：

```ts
export interface SourceSession extends SourceIdentity {
  status: 'idle' | 'running' | 'waiting' | 'offline'; // 引擎执行态（兼容旧 offline 枚举）
  connection?: {
    state: 'online' | 'offline';
    observedAt: number; // 最近一次连接状态观测毫秒时间戳
  };
  // ...
}
```

### 状态机规则

1. **执行态保留（MUST）**：当某个联邦 Runner 网络闪断或重启时，客户端已缓存的会话 **必须（MUST）** 保留其最后已知的标题、目录、历史正文和最新执行态，仅将其连接状态标记为离线（`sourceOffline`），允许用户继续离线阅读已缓存正文与复制内容。
2. **目录缺席不等于删除（MUST NOT）**：
   - 源端在重启或扫描期间可能暂时返回空列表或部分列表；客户端 **严禁（MUST NOT）** 因单次轮询缺席而清空用户的本地阅读缓存（`SourceReadingCache`）或未决发件箱记录。
   - 只有显式撤销源访问权（`revokeReadingSource`）或确认归档时，才从主活动视图移除。
3. **写操作门控（MUST）**：当 `sourceIsOffline(session) === true` 时，发送、取消、审批按钮必须禁用并给出清晰离线提示，严禁在明知离线时伪造“发送成功”。

---

## 6. 验收准则（Acceptance Criteria）

- [ ] **AC-01-1**：任意 `hhpi:` 会话 ID 经 `parseSourceSessionId` 往返编码一致；构造缺段、含空段、含 `%00` 或非规范转义的 `hhpi:` ID 时，100% 抛出拒绝错误且不触发任何本机文件/会话读取。
- [ ] **AC-01-2**：`hapi/catalog` 与各宿主 `hhpi/catalog` 汇总后，每台机器的每个引擎源仅出现唯一一份会话集合，无重复会话行。
- [ ] **AC-01-3**：模拟重启远端 Runner（如 Windows `HHPI-WindowsSource-Runner`），重启期间打开该机器已缓存会话仍可正常阅读且不报未捕获异常；Runner 恢复后 `online: true` 自动点亮，无需刷新整页。
