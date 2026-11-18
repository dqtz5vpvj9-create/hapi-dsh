# Spec 02：双模原生引擎适配与 Web / 终端共生规范

> **所属体系**：[HHPI 规范总纲](./README.md) · **关联实现**：
> - **Class A（Codex）**：`ds-harness-remote/packages/native-runtime/src/remote/codex-adapter.ts`、`codex-rpc.ts`、`codex-history.ts`、`codex-queue-steer.ts`
> - **Class B（Antigravity / ACP）**：`ds-harness-remote/packages/native-runtime/src/remote/acp-adapter.ts`、`ds-harness-remote/packages/plugin/src/acp/adapters/antigravity-process.ts`、`antigravity/transcript-loader.ts`、`antigravity/transcript-watcher.ts`、`antigravity/models.ts`

---

## 1. 核心洞察：为什么必须区分两类原生引擎？

纵观市面上的 AI 编程工具，底层引擎在进程模型与持久化机制上天然分为**截然不同的两类**。早期将两者混为一谈，是导致状态不同步、历史消失与凭据冲突的根本原因：

| 架构特征 | **Class A：共享守护进程型引擎**<br>（代表：`OpenAI Codex app-server`、`OpenCode Server`） | **Class B：单实例文件日志型 CLI 引擎**<br>（代表：`Google Antigravity agy`、`Claude Code`、`Cursor Agent`、`Pi`） |
| :--- | :--- | :--- |
| **原生多客户端能力** | 原生支持。守护进程监听 Unix Socket / Named Pipe / WS，维护内存线程状态并向所有连接客户端广播实时 JSON-RPC 事件。 | **不支持**。每个 CLI 进程启动时将 `conversations/<id>.pb` 读入本进程 Go/Node 内存，结束每步时全量覆写回磁盘。 |
| **并发附着后果** | 通过 `ownership: "shared"` + `writerLock: "native"` 安全协调 Web 与终端 `codex resume`。 | **灾难性覆写**：若 Web 常驻一个 `agy --conversation <id>` 后台子进程，用户在终端再开一个 `agy -c`，后发言的一方会用自己内存里的旧 `.pb` 快照把另一方的历史直接抹掉！ |
| **只读打开的正确姿势** | 调 `thread/read` 或直读 rollout JSONL（**严禁调 `thread/resume`** 抢占活跃线程）。 | **零子进程直读磁盘日志**（按字节游标增量读取 `transcript.jsonl` + 按需补全 `transcript_full.jsonl`），绝不为“看一眼历史”拉起 `agy` 进程。 |
| **终端实时同步 Web** | `app-server` 事件流天然实时推送。 | 通过监听磁盘 `transcript.jsonl`（`fs.watch` + 50ms 防抖）驱动源索引增量读取并推送 `hhpi/changes`，实现 `<100ms` 准实时同步。 |
| **凭据存储陷阱** | `$CODEX_HOME/auth.json` 纯文件存储，无桌面 Keyring 副作用。 | `agy` 在 Linux 检测到无 `SSH_CONNECTION` 且存在 `gnome-keyring` / `DISPLAY` 时，会自动将 `~/.gemini/antigravity-cli/antigravity-oauth-token` **迁移进桌面 Keyring 并删除原文件**，导致 SSH 终端下次启动被迫重新登录！ |

---

## 2. 统一适配器契约（`SourceAdapter` Interface）

无论底层属于 Class A 还是 Class B，所有引擎适配器向 HHPI 上层暴露完全一致的异步契约（定义于 `protocol.ts`）：

1. **`list(signal)`**：返回按 `updatedAt` 降序排列的 `SourceSession[]` 摘要列表（含模型、目录、运行态、待决审批、父子血缘 `parentThreadId` / `parentNativeId` 与角色名 `agentRole`）。
2. **`resolve(sessionId, signal)`**：无需等待全量目录扫描，按精确 `sessionId` 快速解析单个会话元数据。
3. **`read(request, signal)`**：基于源端 `SourceEventIndex` 返回指定窗口（最新尾部、`before`、`after` 或 `around`）的 `SourcePage` 及上下文依赖事件闭包 `context`。
4. **`changes(request, signal)`**：订阅指定 `(epoch, version)` 之后的增量事件流 `AsyncIterable<SourceChanges>`。
5. **`operate(operation)` / `receipt(operation)`**：幂等执行 `send`、`steer`、`cancel`、`approve` 并持久化 `SourceReceipt`。
6. **`create(request)`**：在指定真实工作目录 `cwd` 下创建新原生会话。
7. **`readResource(request)` / `upload(request)`**：读取会话关联图片/附件或向会话工作区安全暂存输入图片。

### 2.1 Agent VFS 能力超集原则与前端「零引擎特判」铁律（Zero Engine Branching in UI — MUST）

类比操作系统内核中的 **VFS（Virtual File System，虚拟文件系统）**：

1. **UI 层是所有引擎能力的超集（Capability Superset）**：
   - DSH Web + HHPI 界面层负责定义面向人类开发者的**能力超集插槽**（流式对话、过程轨迹折叠、运行时参数选择器、原生排队槽 `QueueDock`、实时审批卡、结构化单/多选提问卡、L1 一等文档产物预览卡 `ArtifactCard`、远端文件树/Git Diff/持久化 PTY、一键复制终端续接命令）以及对应的布尔能力位图 `SourceCapabilities`。
2. **`ds-harness-remote` 驱动层独占方言翻译权（MUST）**：
   - 各引擎的私有协议、方法名与工具参数格式（如 Codex 的 `thread/settings/update`、Antigravity 的 `ArtifactMetadata` / `ask_question`、Claude Code 的 `session/request_permission`）**必须 100% 在 `ds-harness-remote` 源适配器内部归一化为引擎无关的标准 VFS 数据结构**。
3. **前端严禁再写 `if (engine === ...)` 业务分支（MUST NOT）**：
   - `hapi-dsh/src/client/` 中的视图与状态组件 **必须且只能** 依据标准数据字段是否存在（如 `turn.deliverables.length > 0`、`session.pendingRequests.length > 0`）以及 `session.capabilities.*` 开关决定渲染行为；
   - **严禁（MUST NOT）** 在任何新增或重构的前端组件中编写 `if (engine === 'codex')`、`if (engine === 'antigravity')`、`if (engine === 'claude')` 或硬编码特定后端的私有 RPC 方法名。存量遗留特判（如 `remote-codex-controls.tsx`、`antigravity-cards.tsx`）在演进中按减法原则逐步下沉至 `ds-harness-remote` 并物理删除前端分支。

---

## 3. Class A 引擎规范：OpenAI Codex (`codex app-server`)

### 3.1 连接与所有权模式

1. **连接复用（MUST）**：`DirectCodexConfig` 支持连接已运行的 Unix Socket / Named Pipe（`endpoint`），或按配置管理受控 `app-server` 子进程。
2. **只读零打扰（MUST NOT）**：浏览目录、搜索全文、打开会话阅读历史、翻阅旧页，**严禁（MUST NOT）** 调用 `thread/resume` 或任何改变线程活跃归属的写方法。
3. **写锁与并发策略（MUST）**：
   - `ownership: "shared"` 且 `writerLock: "native"`：允许显式发送消息时恢复同一持久化线程，由底层原生跨进程写锁串行化保护。
   - 若运行时未声明 `writerLock: "native"` 且非 `exclusive`，遇到外部正在占用的线程时必须明确返回可理解的占用冲突提示，严禁强行双写损坏 rollout 文件。

### 3.2 原生能力完整透传

Class A Codex 适配器 **必须（MUST）** 完整映射以下原生能力，严禁阉割为纯文本聊天：

| 原生能力 | 源端与协议映射 |
| :--- | :--- |
| **模型与推理强度选择** | 读取实际可用模型列表（如 `gpt-6.2-sol`、`gpt-6.2-astra` 等）及 `reasoningEffort`（`low`/`medium`/`high`/`xhigh`），支持会话级切换。 |
| **活动回合插话与排队** | 空闲时发送启动新 turn；运行中支持原生 `steer`（当前回合注入）与原生 `Queue`（排队等待、编辑队列项、调整顺序、立即插队、取消）。 |
| **审批门控（Approvals）** | 映射命令执行、文件补丁及 Guardian 拦截请求，支持 `accept`、`acceptForSession`、`decline`、`cancel`，结算后立即从 `pendingRequests` 移除。 |
| **异步结构化提问** | 重建原生 `agentMessage.questions` 与逐题答复，回合结束不误清未答问题，已答问题重开会话不重复弹出。 |
| **子代理线程血缘** | 提取 `parentThreadId` 与 `agentNickname`，供侧栏折叠进父会话树。 |

---

## 4. Class B 引擎规范：Google Antigravity (`agy`) 及文件日志型 CLI

本节规定所有单实例 CLI 引擎接入 HHPI 的强制标准，彻底根治历史三大顽疾。

### 4.1 零进程增量历史读取规范（Incremental Transcript Loader）

Antigravity 会话日志位于 `<brainDir>/<conversationId>/.system_generated/logs/` 下，由两个 JSONL 文件组成：
- `transcript.jsonl`（紧凑版）：体积小，但有两个必须处理的原生序列化特性：
  1. 当单步字段超长时，标记 `truncated_fields: ["content" | "thinking" | "tool_calls"]` 并截断文本；
  2. **Go 紧凑日志二次序列化特性**：对于 `tool_calls[].args` 对象，紧凑日志将**每一个参数值**单独执行了一次 `JSON.stringify` 存为字符串（例如 `Path: "\"/path/to/file.md\""`、`WaitMsBeforeAsync: "5000"`、`ArtifactMetadata: "{\"Summary\":\"...\"}"`、`Role: "\"Frontend & UX Auditor\""`）。
- `transcript_full.jsonl`（完整版）：包含未截断原文及已解码的原生 JSON 参数对象，但在大长会话中体积可达数 MB 至数十 MB。

#### 强制读取算法（MUST）

1. **双文件字节游标缓存（`FileCursor`）**：
   - 按文件路径缓存 `{ ino, size, mtimeMs, byteOffset, needsNewline }`，LRU 上限 `96` 个会话。
   - 当 `ino` 未变且 `stat.size === byteOffset` 且 `mtimeMs` 未变时，直接命中内存已冻结的 `HydratedTranscript`，**热读取耗时必须 `<2ms`**（严禁每次 `hhpi/read` 全量重读磁盘或全量 `JSON.parse`）。
   - 当文件追加增长（`stat.size > byteOffset`）时，仅调用 `fs.open` + `handle.read` 读取 `[byteOffset, stat.size)` 增量尾部字节！
2. **紧凑版 `tool_calls[].args` 自动解码（MUST）**：
   - 对所有从 `transcript.jsonl` 读入的记录，在进入事件水合前执行 `decodeCompactToolCallArgs`：
     - 当 `call.args` 所有值均为字符串且至少含有一个以 `"`、`{`、`[` 开头的值时：
       - 非截断记录：原子性地对每个字段执行 `JSON.parse`，还原真实字符串、数字、布尔值及嵌套对象（如 `ArtifactMetadata`、`questions`）；
       - 截断记录（`truncated_fields` 含 `'tool_calls'`）：逐字段安全解析未截断字段（确保 `Role`、`TypeName`、`Path` 等短字段即使在长 `Prompt`/`Content` 被截断时也能正确去引号）。
3. **按需精准回填 `transcript_full.jsonl` 与流式尾帧容错（MUST）**：
   - 仅当 `truncatedIndices.length > 0` 时，才对 `transcript_full.jsonl` 执行同样的增量字节游标读取，并以 `[step_index, type, created_at]` 为唯一键替换截断记录。
   - **流式并发工具批次尾帧容错**：当活跃会话正在高速写入（例如一个 `PLANNER_RESPONSE` 紧跟若干并发 `GENERIC` 工具返回）且 `transcript_full.jsonl` 尚未刷盘最新批次时，位于最后未结算回合尾部的截断记录应标记为 `trailingUnflushedTruncated = true` 暂用紧凑记录展示，待下次 `fs.watch` 唤醒补齐，**严禁在实时流式阶段向前端抛出致命 `HISTORY_INCOMPLETE` 导致翻页报错**。
4. **增量检查点水合与引用稳定性（MUST）**：
   - `hydrateRecords` 维护最后一个稳定回合边界 `Checkpoint`；追加新步时仅重放 `checkpoint.recordIndex` 之后的尾部记录，已稳定的历史 `HydratedSessionEvent` 保持原对象引用（`Object.freeze`），配合 `DirectAcpAdapter` 中的 `WeakMap<object, string>` 摘要缓存实现 **O(新增步数)** 级别的极速 Diff。

### 4.2 实时文件监听推送（Live Transcript Watcher）

1. 当任意客户端订阅某个 Antigravity 会话的 `hhpi/changes`（或打开该会话）时，`DirectAcpAdapter` **必须（MUST）** 在 `<brainDir>/<nativeId>/.system_generated/logs` 目录上挂载轻量 `fs.watch` 监听器（50ms 防抖合并）。
2. 当用户在 **SSH 终端** 中使用 `agy -c` 对话时，磁盘 `transcript.jsonl` 每追加一步，监听器在 **`<100ms`** 内自动触发增量读取并向所有打开的 Web 窗格推送 `SourceChanges`，实现**无需守护进程也能终端→Web 准实时直播**！
3. 所有监听句柄在无活跃订阅者或适配器销毁时必须干净释放（`unref` + `close`），不泄漏 fd。

### 4.3 按需短驻 Worker 与防覆写协议（Process Lifecycle & `.pb` Safety）

为彻底消灭「Web 后台 `agy` 进程用旧内存快照覆盖终端新历史」的致命缺陷，`AntigravityAcpClient` **必须（MUST）** 遵守以下生命周期状态机：

```mermaid
stateDiagram-v2
    [*] --> ColdNoProcess: 仅浏览/读取历史 (0 个 agy 子进程)
    ColdNoProcess --> ActiveWorker: 用户在 Web 点击发送 / 切换模型\n(拉起 agy --conversation <id>，记录磁盘基准 syncedMtime)
    ActiveWorker --> PromptInFlight: 校验当前磁盘 mtime <= syncedMtime\n写入 stream-json prompt
    ActiveWorker --> RecycleWorker: 检测到当前磁盘 mtime > syncedMtime\n(外部终端已推进对话!)
    RecycleWorker --> PromptInFlight: 立即 kill 旧进程，携带原模型与 cwd\n重新拉起 agy --conversation <id> 加载最新 .pb
    PromptInFlight --> IdleCooldown: 收到 result 事件，更新 syncedMtime\n启动 90s 空闲定时器
    IdleCooldown --> ActiveWorker: 90s 内用户在 Web 继续追问 (零冷启动延迟)
    IdleCooldown --> ColdNoProcess: 空闲满 90s 无新请求 -> 自动 kill 释放进程与内存
```

1. **只读零进程（MUST）**：`list()`、`read()`、`changes()` 永远不启动会话 Worker 进程。
2. **发送前 `mtime` 强制新鲜度校验（MUST）**：
   - Worker 启动或上一轮 `result` 完成时，记录 `syncedTranscriptMtimeMs`。
   - 每次执行 `session/prompt` 前，读取磁盘 `transcript.jsonl` 当前 `mtimeMs`：若 `currentMtimeMs > syncedTranscriptMtimeMs`，证明外部终端或其他进程已更新过该会话，**必须先销毁当前旧内存 Worker，携带已选模型与 `cwd` 重新拉起新 Worker** 加载最新 `.pb` 后再发送本条消息！
3. **90 秒空闲自动回收（MUST）**：
   - 会话 Worker 在无 `PromptInFlight` 且无暂存操作满 `90,000ms` 后自动退出并从连接池移除，既释放数以百 MB 计的 Go 进程内存，又把会话控制权干净交还给随时可能打开的交互式终端。

### 4.4 Linux 凭据隔离保护（SSH OAuth Token Preservation）

> **根因**：`agy` 二进制内部（`composite_token_storage.go`）在 Linux 下仅当检测到 `SSH_CONNECTION` / `SSH_CLIENT` / `SSH_TTY` 时才使用文件凭据 `~/.gemini/antigravity-cli/antigravity-oauth-token`；否则若环境存在 `gnome-keyring-daemon`（哪怕处于 `systemd --user` 后台服务或残留了 XRDP 的 `DISPLAY=:10.0`），就会把文件凭据读走塞进 Keyring 并**删除磁盘原文件**，导致用户在 SSH 终端每次打开 `agy` 都被迫重新扫码登录！

强制保护规则（`antigravitySpawnEnv`）：
- 在 `process.platform === 'linux'` 下，只要父环境未设置 `SSH_CONNECTION` / `SSH_CLIENT` / `SSH_TTY`，且满足以下任一条件：
  1. 无桌面显示变量（`!DISPLAY && !WAYLAND_DISPLAY`）；
  2. 处于 `systemd` 服务管理下（存在 `INVOCATION_ID` 或 `JOURNAL_STREAM`）；
  3. 磁盘上已存在 `~/.gemini/antigravity-cli/antigravity-oauth-token` 文件；
- 适配器拉起 `agy` 子进程时 **必须（MUST）** 注入环境变量 `SSH_CONNECTION="127.0.0.1 0 127.0.0.1 22"`，强制 `agy` 始终与交互式 SSH 终端共用同一套文件凭据，严禁触碰或删除 OAuth 令牌文件！

### 4.5 子代理血缘增量扫描（Subagent Lineage）

1. `scanLineage` 按文件 `{ ino, size, mtimeMs }` 增量缓存每个会话日志中的 `invoke_subagent` 调用及对应 `GENERIC` 返回中的 `conversationId`。
2. 解码 `call.args.Role`（去除紧凑日志外层双引号），为子会话注入 `{ parentNativeId, agentRole }`；当子会话自身无显式标题或为默认标题时，自动以清晰的 `agentRole`（如 `Frontend & UX Auditor`）作为展示标题。

---

## 5. 下一优先级引擎专项规范：Claude Code (`engine: "claude"`) — 100% 复用 `ds-harness-remote`

根据产品路线裁定，**Claude Code (`engine: "claude"`)** 是继 Codex 与 Antigravity 之后的第一优先级接入引擎。接入 **严禁（MUST NOT）** 在 `hapi-dsh` 中另写一套独立适配器，**必须（MUST）** 直接复用并增强 `ds-harness-remote` 已有的 ACP 基础设施（`packages/plugin/src/acp/adapters/claude-process.ts`、`claude-history.ts`、`AcpVirtualHarness`、`createAcpSourcePort` 与 `DirectAcpAdapter`）：

### 5.1 复用链路与双端收益

```text
Claude CLI / claude-agent-acp + ~/.claude/projects/<slug>/<sessionId>.jsonl
  └─▶ ds-harness-remote/packages/plugin/src/acp/adapters/claude-* (单一实现!)
        └─▶ AcpVirtualHarness + createAcpSourcePort(createPeer, host, 'claude')
              ├─▶ DirectAcpAdapter (@dsh-remote/native-runtime) ──▶ HHPI DSH Web 多窗格工作台
              └─▶ Remote ACP PeerBridge ──▶ DSH Remote Desktop / Android 客户端同步受益
```

### 5.2 在 `ds-harness-remote` 上补齐的四项 Class B 共生改造（MUST）

1. **打通 `source-port.ts` 与 `DirectAcpConfig` 类型收口**：
   - 将 `createAcpSourcePort` 的 `backend` 参数从仅 `'antigravity'` 扩展为 `'antigravity' | 'claude'`，并在 `@dsh-remote/native-runtime/src/remote/protocol.ts` 的 `DirectAcpConfig` 中支持 `engine: 'antigravity' | 'claude'`。
2. **用零进程增量 JSONL 直读替代临时子进程重放（核心性能与稳定性改造 — MUST）**：
   - 当前 `ClaudeAcpClient.history()` 每次读历史需临时拉起一个 `claude-agent-acp` 子进程执行 `session/load` 重放（耗时高且受并发进程上限 30 限制）。
   - **必须复用 Antigravity 已验证的 `FileCursor` 双游标模式**，在 `ds-harness-remote/packages/plugin/src/acp/adapters/claude-history.ts` 中直接按字节偏移增量解析 `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`（提取用户消息、思维链 `thinking`、`tool_use` / `tool_result`、子代理 `Task` 血缘与工作目录），并挂载 `fs.watch` 实现终端 `claude` 实时向 Web 推送 `hhpi/changes`（仅在无本地 JSONL 的特殊环境下才回退 `ClaudeAcpClient.history()`）。
3. **原生 ACP 权限审批桥接（`session/request_permission` — MUST）**：
   - 复用 `AcpVirtualHarness.pendingApprovals` 已实现的 ACP `session/request_permission` 拦截，映射为 `SourceSession.pendingRequests`（`accept` → `allow_once`、`acceptForSession` → `allow_always`、`decline` / `cancel` → `reject`），在前端直接复用现有 `remote-controls.tsx` 原生审批卡片，无需新增平行审批 UI。
4. **Web ↔ `claude --resume` 无损共生与空闲进程回收（MUST）**：
   - 会话 Worker 发送前校验磁盘 `<sessionId>.jsonl` 的 `mtimeMs`，若用户在终端通过 `claude --resume <sessionId>` 推进了对话，自动重建 `claude-agent-acp` 会话连接后再发消息，空闲满 `90s` 自动释放活跃子进程；
   - 在 `source-navigation-api.ts` 与 `source-resume-command.ts` 中新增 `engine === 'claude'` 分支，生成精确终端续接命令：
     - Unix：`cd '<cwd>' && claude --resume '<sessionId>'`
     - Windows PowerShell：`Set-Location -LiteralPath '<cwd>'; claude --resume '<sessionId>'`

### 5.3 未来其他 ACP 引擎（OpenCode / Cursor / Pi / Hermes）通用复用准则

`ds-harness-remote/packages/plugin/src/acp/adapters/` 已内置 `opencode`、`cursor`、`pi`、`hermes` 适配器：
- `OpenCode`（具备 `opencode-native-api.ts` HTTP/SSE 服务）按 **Class A** 规则接入 `createAcpSourcePort`；
- `Cursor` / `Pi` / `Hermes` 按 **Class B** 规则补齐磁盘历史直读（或缓存）+ 空闲进程回收后，统一经由 `createAcpSourcePort` → `DirectAcpAdapter` 暴露给 HHPI，`hapi-dsh` 客户端仅需声明引擎显示名与终端续接命令即可零侵入接入。

---

## 6. 验收准则（Acceptance Criteria）

- [ ] **AC-02-1（热读取性能）**：对 1,500+ 步（紧凑日志 >1.5MB，完整日志 >4MB）的 Antigravity 会话，未变更时内存增量加载耗时 `<2ms`（HTTP 端到端暖读 `<30ms`）。
- [ ] **AC-02-2（实时终端→Web 同步）**：向磁盘 `transcript.jsonl` 追加一条新记录后，无需刷新网页，`100ms` 内通过 `hhpi/changes` 推送到客户端。
- [ ] **AC-02-3（Web↔终端防覆写）**：Web 先发送第 1 轮 → 模拟外部终端修改 `transcript.jsonl` `mtime` → Web 再发送第 2 轮：旧 Worker 必须被自动 `kill` 并携带原模型与 `cwd` 重拉新 Worker，历史零丢失。
- [ ] **AC-02-4（凭据零破坏）**：在含 `DISPLAY=:10.0` 与 `INVOCATION_ID` 的 Linux `systemd --user` 环境中重启宿主并调用 Antigravity 后，`~/.gemini/antigravity-cli/antigravity-oauth-token` 100% 完好保留。
- [ ] **AC-02-5（紧凑参数去引号）**：紧凑版 `transcript.jsonl` 中的 `Role`、`Path`、`toolSummary`、`ArtifactMetadata` 解码后无多余外层 `"` 引号，`ArtifactMetadata` 为结构化对象。
