# Spec 04：连续历史窗口、虚拟化几何稳定与跨设备阅读水位同步规范

> **所属体系**：[HHPI 规范总纲](./README.md) · **关联实现**：
> - `ds-harness-remote/packages/native-runtime/src/remote/event-index.ts`、`acp-adapter.ts`、`codex-adapter.ts`
> - `hapi-dsh/src/client/remote-history.ts`、`remote-reading-session.ts`、`remote-reading-memory.ts`、`source-reading-commit.ts`、`seamless/`
> - `hapi-dsh/src/workspace/read-state-service.ts`、`read-sync.ts`、`source-attention-route.ts`

---

## 1. 背景与核心挑战

长周期 AI 研发会话（如持续数小时的重构、调试或 `/goal` 任务）动辄产生 **1,500–5,000+ 条事件、数 MB 代码与工具输出**。如果每次打开全量拉取，首屏会卡死数秒；如果简单分页但在补页时丢失滚动锚点，用户向上翻阅时画面会剧烈跳动；如果跨机器阅读水位路由缺失，又会引发全网 `404` 请求风暴或「标记已读」永久置灰。

本规范定义 HHPI 从源端事件索引、有界窗口分页、虚拟滚动锚点保持到跨设备阅读水位同步的端到端确定性契约。

---

## 2. 源端单调事件索引契约（`SourceEventIndex`）

### 2.1 `(epoch, seq)` 坐标空间

1. **源端唯一编号权（MUST）**：
   - 每个会话的 `seq`（从 `0` 或 `1` 递增的非负整数）**只能由源端 `SourceEventIndex` 分配**，浏览器、联邦代理或本地缓存严禁自行重排或编造 `seq`。
2. **纪元切换（`epoch`）与历史重写保护（MUST）**：
   - 正常流式追加：保持 `epoch` 不变，`version` 与新增事件的 `seq` 单调递增。
   - 历史前缀改写（例如底层会话被截断回滚、分支覆盖或冷启动发现既有事件内容不等价）：源端 **必须生成全新 `epoch`**，并在 `SourceChanges` 中发出 `reset: true`，通知所有在线读者废弃旧纪元缓存窗口并平滑重对齐，严禁新旧纪元事件混排。

### 2.2 有界分页与上下文依赖闭包（`SourcePage`）

```ts
export interface SourceReadRequest {
  sessionId: string;
  before?: number; // 向上翻旧页：取 seq < before 的最近窗口
  after?: number;  // 向下补新页：取 seq > after 的连续窗口
  around?: number; // 定点跳转（搜索命中/通知/分享定位）：以 around 为中心取窗口
  limit?: number;  // 单页事件预算（默认 160，合法范围 1..500）
  epoch?: string;  // 期望纪元校验
}
```

**完整性闭包不变量（Complete Window Closure — MUST）**：
- DSH 官方 `Conversation` 渲染器要求每个 `assistant/message`、`tool/call`、`tool/result` 必须具备其所属 `turn/start`、`step/start` 等结构性前置事件才能正确拼装消息节点。
- 因此，源端返回任意中间切片 `entries` 时，**必须（MUST）** 在 `SourcePage.context` 中附带该窗口所需的最小结构依赖事件集合，同时 `before` / `after` 游标只由真实正文边界推进，绝不被 `context` 依赖项污染游标导致死循环翻页。

---

## 3. 「打开即完整可用」与连续翻页契约

### 3.1 会话打开单一成功标准（Complete Opening Contract）

1. 用户点击打开任意在线或已缓存会话，**第一次呈现的目标画面就必须同时具备**：
   - 可读的最近一屏真实正文（非空会话）；
   - 就绪的底部输入区（或对只读/离线会话显示明确的只读状态，但**严禁因禁止发送而拒绝渲染正文**）；
   - 可用的向上滚动补页与实时增量订阅。
2. **严禁分阶段残缺闪烁（MUST NOT）**：禁止“先显示空白或报错 → 几秒后突然刷出内容”或“目录刷新失败把已打开的有效聊天正文清空”。

### 3.2 向上连续翻页与零跳变几何锚点（Zero-Jump Virtualization）

1. **连续补页保证（MUST）**：只要 `hasBefore === true`，用户连续向上滚动（至少连续 6 页及以上）必须平滑加载并拼接更早历史正文，无需手工反复点击按钮（保留无障碍/兜底「加载更早」控件，由 `seamless` 控制器统一驱动官方分页入口）。
2. **零跳变锚点不变量（`anchorDelta === 0` — MUST）**：
   - 每次旧页数据到达并提交至挂载读者（Mounted Reader）前后，当前视口内参考锚点行相对于滚动容器顶部的视觉偏移变化量 **`delta` 必须为 `0px`**，严禁向上插入旧消息时把用户正在阅读的段落顶出屏幕。
3. **已加载尾部零重复请求（`cachedTailReadDelta === 0` — MUST）**：
   - 当用户回到底部后，在已加载的内存窗口区间内再次上下滑动阅读时，**严禁（MUST NOT）** 重新发起网络 `hhpi/read` 请求。
4. **渲染帧率与流畅度基线**：
   - 补页几何读写采用批处理测量（避免逐行强制同步回流 Layout Thrashing）；
   - 硬件加速桌面浏览器常规滚动目标帧间隔 `<16.7ms`（60fps），发布门禁单次最大主线程阻塞帧间隔目标 `<80ms`（注：无 GPU 的软件光栅化无头 Chromium 环境帧耗时单独作为诊断基线记录，须明确区分硬件渲染与软件光栅化）。

---

## 4. 跨设备阅读水位与已读/未读同步规范（Read State Sync）

### 4.1 账号级水位数据模型（`AppReadState`）

阅读状态存储在 Display Host 的 `read-state.sqlite` 中，按 `(accountId, origin)` 严格隔离，支持桌面与手机实时同步：

```ts
export interface AppReadState {
  scope: { accountId: string; origin: string };
  source: AppSourceRoute; // 支持 'local-dsh' | 'federated-dsh' | 'hhpi'
  revision: number;       // 乐观并发控制版本号 (CAS)
  seen: {
    position: AppReadPosition; // { kind: 'hhpi', epoch, seq } 或 { kind: 'dsh', seq }
    at: number;
  } | null;
  manualUnreadAt: number | null; // 用户显式点击「标记未读」的时间戳
  lastOperationId: string | null;
}
```

### 4.2 跨机器零 404 路由契约（Zero-404 Federation Rule）

> **历史事故教训**：曾因远端 Windows Runner 的 `/hapi-dsh/source-attention/authorize` 与 `appReadState` 路由只处理了部分源类型或对未落盘新会话返回 404，导致每次打开页面就向后端轰炸数十个 `404 Not Found`，并使未读圆点与已读同步全面瘫痪。

强制路由规则：

1. **三类源全覆盖（MUST）**：`appServices/appReadState`、`appServices/appReadStates`（批量最多 200 条）与 `appServices/appReadStateWrite` **必须（MUST）** 完整支持 `local-dsh`、`federated-dsh` 与所有本机/联邦 `hhpi` 源（含 Codex 与 Antigravity）。
2. **尚无水位记录返回 `null` 而非 `404`（MUST）**：
   - 当某个合法会话尚未产生任何 `read-state` 行时，`appReadState` **必须返回 HTTP 200 且 `value: null`**（`appReadStates` 对应位置返回 `null`），**严禁返回 HTTP 404**！
3. **旧版本/离线联邦节点优雅降级（MUST）**：
   - 当某个联邦 Runner 暂时离线，或处于滚动升级过渡期尚未暴露新路由时，宿主转发层与客户端 `read-sync.ts` 必须将其视为「水位暂不可写/返回空水位」并在本地缓存优雅承接，**严禁抛出未捕获错误或持续重试制造请求风暴**。

### 4.3 水位推进与手动标已读/未读规则

1. **自动已读必须基于真实渲染证明（Render Proof — MUST）**：
   - 只有当会话在某个挂载窗格中实际完成正文节点渲染提交（`registerSourceReadingCheckpoint` / `commitSourceReading`）且最新可见消息进入视口后，才推进 `seen.position`。
   - **严禁**因为后台拉取了 `hhpi/catalog`、预加载了缓存或鼠标掠过侧栏就自动把未读会话标为已读。
2. **显式「标记已读 / 标记未读」随时可用（MUST）**：
   - 用户在侧栏右键菜单点击「**标记未读**」：写入 `intent: { kind: 'unread', at: Date.now() }`，立即显示未读蓝点。
   - 用户在侧栏右键菜单点击「**标记已读**」：即使该会话从未在本浏览器点开滚动过（尚无精确渲染坐标），也 **必须（MUST）** 允许点击并使用已知最新纪元/兜底水位（如 `{ kind: 'hhpi', epoch: currentEpoch ?? '0', seq: latestSeq ?? 0 }`）提交 `seen` 意图清除未读态，**严禁将「标记已读」按钮永久置灰锁死**！
3. **冲突保护（CAS）**：`appReadStateWrite` 校验 `expectedRevision`；若遇到并发设备更新返回 `{ applied: false, state: currentState }`，客户端采纳更新的 `state`，确保较早发出的自动已读不会覆盖用户在另一台手机上刚刚点击的「标记未读」。

---

## 5. 验收准则（Acceptance Criteria）

- [ ] **AC-04-1**：打开页面并加载全部本机 + Windows 远端会话后，全程网络面板中 `/api/appServices/appReadState*` 请求失败数为 **`0`**（零 404、零 500）。
- [ ] **AC-04-2**：对未曾点开过的未读会话，右键菜单「标记已读」处于可点击状态，点击后未读圆点立即消失且刷新页面不反弹。
- [ ] **AC-04-3**：在长历史会话上执行 `scripts/test-hhpi-smoke.mjs`，连续 6 页向上滚动全部可见（`earlierPagesVisible === 6`）、所有 `layoutCommits` 的 `delta === 0`、回到底部后缓存区重滑 `cachedTailReadDelta === 0`。

---

## 6. 下一代成熟模式演进：Master-Detail 懒加载与无阻塞时间轴跳转

针对数千步自主任务中“98% 事件为默认折叠的工具调用/内部思考，导致平权分页连拉数页见不到上一轮文字回复，且浏览器滚动条无法随机直跳”的问题，采用 **GitHub Actions 主从表分离懒加载（Master-Detail Lazy Disclosure）** 与 **Discourse/SQLite 稀疏索引游标跳转（Keyset Timeline Seek）** 标准方案（完整数据库表结构、协议字段与前端交互设计见 **[Spec 11：成熟工程模式融合实施方案 §2](./11-mature-patterns-fusion-roadmap.md)**）：

1. **主从分页分离（`projection: 'summary' | 'detail'`）**：历史已结束回合默认只查询 `tier = 1` 主表行（用户提问、助手外显回复、产物/审批卡）及单行回合折叠摘要 `collapsedTurns`，将单次向上翻页复杂度从 $O(\text{工具调用数})$ 降至严格的 $O(\text{对话轮数})$；仅当用户点击展开某轮 `✦ 已调用工具` 时才按 `detailRange` 懒加载 `tier = 2` 明细。
2. **无阻塞时间轴滑块（`TimelineScrubber`）**：首屏下发轻量 `turn_summaries` 稀疏索引（`< 10KB`），驱动独立右侧时间轴滑块，支持 0 阻塞拖动预览并通过主键游标 `around: startSeq`（$O(\log N)$）一步空降任意历史回合。
