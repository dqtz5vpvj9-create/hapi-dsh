# Spec 05：输入提交、幂等发件箱、原生队列与人机协同卡片规范

> **所属体系**：[HHPI 规范总纲](./README.md) · **关联实现**：
> - `hapi-dsh/src/client/source-composer.tsx`、`native-composer.ts`、`remote-outbox.ts`、`remote-native-queue.ts`、`source-queue.tsx`
> - `hapi-dsh/src/client/remote-controls.tsx`、`remote-native-question.tsx`、`antigravity-cards.tsx`、`source-plan.tsx`、`composer-goal.tsx`
> - `ds-harness-remote/packages/native-runtime/src/remote/operation-ledger.ts`、`codex-queue-steer.ts`、`codex-async-questions.ts`

---

## 1. 设计原则：可靠投递且「用户永远只看到一份连续的消息」

远程向 AI 代理发消息面临天然的分布式不确定性：移动网络可能在请求发出后、回执到达前断开；此时代理可能正在繁忙执行上一轮工具；或者代理正停在半路等待人类审批一条危险命令或回答一个多选题。

参考 **OpenAI Codex App**（原生排队与插话）、**Microsoft Agent Host Protocol (AHP)**（State-First 与前写对账）、**Bayou 弱连接复制存储模型（SOSP '95）** 与 **Zed ACP**（结构化权限握手），HHPI 在输入与控制层强制执行三条核心准则：

1. **端到端幂等不重发**：每次写操作绑定唯一 UUID `operationId`，源端持久化账本（`OperationLedger`）；回执未明（`indeterminate`）时先查 `receipt()`，绝不盲目重发导致同一条 Prompt 执行两次。
2. **Bayou 前写纯函数 Reducer 收敛（State-First Write-Ahead Pure Reducer — MUST）**：
   - **严禁（MUST NOT）** 为发送消息、排队、改模型配置、批权限、答问题分别手写多套散乱的命令式事件回调与局部缓存对账状态机！
   - 源端唯一持有带纪元与单调序号的权威状态快照 $(e, s, S_{\text{auth}}^{(e, s)})$（内含已确认落盘的 `committedOpIds` 集合）；客户端本地维护有序前写乐观队列 $W = [(\text{opId}, e, \text{intent})]$。
   - 任意时刻界面展示状态 $S_{\text{view}}$ **必须通过同一个确定性纯函数（Pure Reducer）$f: \Sigma \times \text{Action} \to \Sigma$ 即时投影得出**：
     $$W' = [\, w \in W \mid w.e = e \land w.\text{opId} \notin \text{CommittedOps}(S_{\text{auth}}^{(e, s)}) \land \neg \text{Rejected}(w) \,]$$
     $$S_{\text{view}} = \text{Fold}\!\left(f,\; S_{\text{auth}}^{(e, s)},\; W'\right)$$
   - **Store-Buffer 级性能保证**：点击瞬间写入 $W$ 并执行纯函数重算耗时 `<1ms`（将数百毫秒跨网 WAN RTT 从用户交互关键路径彻底摘除，并支持在复用 WebSocket 上连续流水线并发提交多条动作而不产生队头阻塞）。
3. **界面连续唯一可见**：由于服务端将 `opId` 记入 `CommittedOps` 与正式消息进入 $S_{\text{auth}}$ 在同一快照原子到达，纯函数求值在剔除乐观项的同一微秒由正式状态无缝顶上——从数学上保证消息在「原生队列槽位（QueueDock）→ 正式聊天正文」之间 **零闪烁空白期、零双胞胎重影，且严禁出现“原执行端已保存 · 查看原文”等冗余内部对账块**。

---

## 2. 多引擎输入区能力矩阵（Composer Capability Matrix）

输入区（Composer）复用官方 DSH 紧凑编辑器外壳，并根据当前绑定源的实际能力（`SourceSession` 元数据与引擎目录）动态装配控件，**不展示当前引擎不支持的空壳按钮**：

| 输入与控制能力 | 普通 / 联邦 DSH | HHPI Codex (`codex`) | HHPI Antigravity (`antigravity`) | 交互规范 |
| :--- | :---: | :---: | :---: | :--- |
| **多行草稿与按会话隔离持久化** | ✅ | ✅ | ✅ | 切换窗格、刷新页面不丢草稿；IME 中文候选回车不误发送。 |
| **模型与推理强度选择 (`ModelPicker`)** | ✅ | ✅（含 `low/medium/high/xhigh`） | ✅（实时读取 `agy models` 列表） | 显示人类可读模型名，长名称不撑破底部栏。 |
| **图片粘贴 / 拖拽 / 选择上传** | ✅ | ✅（含超长截图自动分页） | ✅（暂存至私有 `AGY_IMAGE_ROOT`） | 上传完成前发送按钮受控等待，移除附件后晚到响应不污染草稿。 |
| **`@` 工作区文件与会话引用** | ✅ | ✅（结构化引用） | ✅（路径引用注入） | 仅检索当前会话所属源机器的真实文件树。 |
| **`/` 技能与命令候选** | ✅ | ✅（源端 Skills 目录） | 按实际支持暴露 | 支持键盘上下选择与 `Esc` 关闭回焦点。 |
| **运行中发送（排队 `Queue` / 插话 `Steer`）** | ✅ | ✅（原生 `QueueDock` + `Steer`） | 受控排队 / 等待当前回合结束 | 见第 3 节发件箱与队列交接状态机。 |
| **Goal 持续目标面板** | 按插件 | ✅（原生 Goal 管理） | 推荐 `/goal` 指令 | 默认展示目标正文与状态，编辑时才展开表单。 |
| **本地语音输入（SpeechRecognition）** | ✅（支持桌面端） | ✅（支持桌面端） | ✅（支持桌面端） | 仅插入草稿框供用户核对，**严禁自动直接发送**。 |

---

## 3. 幂等发件箱与原生队列交接状态机（Outbox & Queue Handoff）

### 3.1 消息投递全生命周期

```mermaid
stateDiagram-v2
    [*] --> Draft: 用户编辑文本 / 添加图片附件
    Draft --> LocalAdmitted: 点击发送 (生成唯一 operationId, 清空输入框草稿)
    LocalAdmitted --> Dispatching: RemoteOutbox 立即投递 hhpi/operate (零目录轮询等待!)
    Dispatching --> AcceptedQueued: 引擎正忙 -> 进入原生 QueueDock 等待
    Dispatching --> AcceptedRunning: 引擎空闲 -> 立即启动新 Turn
    Dispatching --> Indeterminate: 网络超时/断连 (保留待确认态，重连后调 hhpi/receipt 对账)
    Dispatching --> Rejected: 明确拒绝 (恢复至原输入入口供用户一键重试/修改，不丢字、不丢图)
    Indeterminate --> AcceptedRunning: receipt 确认源端已接纳
    Indeterminate --> Rejected: receipt 确认未执行 (retryable: true)
    AcceptedQueued --> ObservedInTranscript: 轮到执行，源端事件流出现匹配的 observed {epoch, seq}
    AcceptedRunning --> ObservedInTranscript: 源端事件流出现匹配的 observed {epoch, seq}
    ObservedInTranscript --> [*]: 正式正文消息渲染就绪，原子移除临时/队列占位
```

### 3.2 关键工程不变量（Outbox Invariants）

1. **新建与即时解析会话零延迟就绪（Zero-Stall Session Registration — MUST）**：
   - 当通过 `NewSessionDialog` 创建新会话，或通过 `RemoteSessions.resolveSession()` 打开一个尚未出现在上轮目录轮询中的会话时，**必须立即调用 `outbox.updateSession(session)`** 将该会话注册进 `RemoteOutbox` 的已知活跃集！
   - **严禁（MUST NOT）** 让新会话的第一条消息傻等下一轮 15 秒目录轮询才开始派发。
2. **精确坐标交接，禁止文本猜测（Exact Coordinate Retirement — MUST）**：
   - 源端 `SourceReceipt.observed` 返回该条用户消息在 `SourceEventIndex` 中的精确 `{ epoch, seq }` 坐标。
   - 客户端仅当该精确坐标对应的正式用户消息节点已在会话事件源中接纳后，才退休发件箱/队列中的待处理项；严禁仅凭“收到 `accepted` 回执”就提前隐藏待处理项（否则在流式事件到达前会出现消息闪烁消失），也严禁凭模糊文本相等去误消另一条相同内容的短消息（如连续两次发 `"continue"`）。
3. **跨窗格一致性（MUST）**：同一会话在两个窗格打开时，共享同一个 `RemoteSourceSession.deliveries` 存储，任一窗格发送或取消队列项，另一窗格即时同步。

---

## 4. 人机协同介入规范：审批、结构化提问与计划（Interventions）

当后台 Agent 遇到高风险操作或需求分叉需要人类决策时，HHPI 必须在对话正文流的最醒目位置呈现原生交互卡片。

### 4.1 命令与文件修改审批卡片（Approval Cards）

1. **展示要素（MUST）**：
   - 清晰标明请求类型（如「请求执行终端命令」「请求修改工作区文件」「Guardian 安全复核拦截」）；
   - 以等宽代码块展示完整待执行命令、目标工作目录或补丁摘要（最大高度受控可内滚，不撑爆整屏）；
   - 提供明确语义按钮：**允许本次（`accept`）**、**本会话始终允许（`acceptForSession`，若引擎支持）**、**拒绝并告知模型（`decline`）**、**中止回合（`cancel`）**。
2. **多端结算同步（MUST）**：若用户在手机通知点开批准了该请求，或回到终端按了确认，源端 `pendingRequests` 更新后，桌面端卡片必须自动转为已结算终态，禁止残留失效的可点击按钮。

### 4.2 结构化提问卡片（Structured Question Cards）

同时覆盖 **Codex 原生异步问答**（`agentMessage.questions`）与 **Antigravity `ask_question` 工具调用**：

1. **交互形态**：
   - **单选题（`multi: false`）**：渲染清晰的选项按钮组（首项若有 `(Recommended)` 保留推荐语义）；在 Antigravity 卡片中点击单选项可直接提交，或选中后确认；在多题表单中统一提交。
   - **多选题（`is_multi_select: true`）**：支持多选切换（`aria-pressed` 视觉高亮）+「发送回答」主按钮。
   - **开放式补充输入**：无预设选项或允许补充说明时提供紧凑输入框。
2. **防重复提交与状态持久（MUST）**：
   - 点击提交后立即锁定按钮进入发送态；若返回 `indeterminate`，订阅 `session.deliveries` 直至确认落盘；若明确 `rejected`，解锁并就地展示可读错误提示允许重选。
   - 已回答或后续已有新用户回合推进的历史问题卡片，重开页面时保持只读已答外观，**严禁每次打开会话都把历史旧问题重新当成待办弹窗顶出来**。

### 4.3 计划审查卡片（Plan Review）

当 Agent 输出结构化执行计划等待确认时，在同一阅读路径呈现计划正文与「批准执行 / 提出修改意见」入口，修改意见直接聚焦并带入当前会话提交链路。

---

## 5. 验收准则（Acceptance Criteria）

- [ ] **AC-05-1**：新建会话打开后立即输入并回车发送，`hhpi/operate` 请求在 `<100ms` 内发出，无多秒轮询等待。
- [ ] **AC-05-2**：在模型正在输出时连续发送新消息，该消息立即出现在输入区上方的原生队列 UI 中，待上一轮结束转入正式正文后队列项平滑消失，全程无消息闪烁消失，无任何“原执行端已保存”冗余块。
- [ ] **AC-05-3**：Antigravity `ask_question` 工具调用（含紧凑 JSON 字符串参数与完整对象参数）均正确渲染为 `.hhpi-agy-question-card` 可交互选项卡片；点击选项后准确发送回答并锁定为已提交态。
- [ ] **AC-05-4**：模拟发送期间断网返回错误或 `indeterminate`，用户原本输入的文本与图片附件不丢失，重连后不会在未确认情况下重复执行两次相同指令。
