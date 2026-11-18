# Spec 11 — 回合对齐分页与无阻塞关键帧跳转：形式化算法规范与正确性证明

> **状态**：Implemented & Live-Verified (`v2.1`，2026-11-18：形式化证明 + Stage 1 回合对齐分页与关键帧时间轴 + Stage 2 Claude Code 原生 Class B 接入与前端零引擎特判减法收口已全量落地并通过门禁)  
> **核查基准文件**：
> - [event-index.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/event-index.ts#L135-L272)
> - [codex-history.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/codex-history.ts#L45-L180)
> - [codex-adapter.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/codex-adapter.ts#L660-L870)
> - [acp-adapter.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/acp-adapter.ts#L206-L238)
> - [remote-history.ts](file:///mnt/cache/src/hapi-dsh/src/client/remote-history.ts#L484-L744)
> - [source-window-retention.ts](file:///mnt/cache/src/hapi-dsh/src/client/source-window-retention.ts#L58-L214)
> - [remote-reading-session.ts](file:///mnt/cache/src/hapi-dsh/src/client/remote-reading-session.ts#L159-L193)

---

## 0. 形式化证明在现有代码中抓出的 4 个隐蔽反例（Counterexamples）

在对算法做数学证明的过程中，我们与 `gpt-6.2-astra` 发现了现有代码库中**仅靠直觉极易漏掉的 4 个反例**：

1. **反例 1（仅改 `SourceEventIndex.read()` 无法解决稀疏 Codex 会话的拆回合问题）**：
   - 在 [codex-adapter.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/codex-adapter.ts#L766-L790) 中，稀疏 Codex 适配器每次按 $\lceil L / 8 \rceil = \lceil 160 / 8 \rceil = 20$ 条原生记录按需物化到 SQLite，并将 `range = { from, through }` 传给 `index.read()`。
   - 若一轮包含 80 次工具调用（80 条原生 Item），`codex-adapter.ts` 只物化了最后 20 条就截断了 `range`——即便 `event-index.ts` 想对齐到回合开头，SQLite 里也还没有物化前半截！
   - **规范修正**：稀疏 Codex 选页必须先将原生窗口沿请求方向扩展到包含完整当前回合（或达到硬上限 $L_{\max}=500$ 条事件 / $\sim 62$ 条原生记录），再交由 `index.read()` 选页。
2. **反例 2（`event-index.ts:265` 的字节裁剪循环在 `around(a)` 下可能把目标锚点 $a$ 自己裁掉）**：
   - 现有代码 [event-index.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/event-index.ts#L265) 写的是：
     `if (request.after !== undefined) selected.pop(); else selected.shift();`
   - 当执行 `around(a)` 且初始窗口字节数超限时，`request.after` 为 `undefined`，循环无条件执行 `selected.shift()`（从左侧丢弃），可能把必选锚点 $a$ 自己删掉，违反 $a \in S$！
   - **规范修正**：`around(a)` 的裁剪循环必须比较两端点到 $a$ 在 $B$ 中的秩距离（rank distance），始终丢弃距 $a$ 更远的一端，**绝不丢弃 $a$**。
3. **反例 3（`remote-history.ts:671-672` 增量拼页时的 `context` 覆盖 Body 漏洞）**：
   - 现有代码在 `before/after` 拼页时，虽然把新页 `page.entries` 的 Body 序号从 `nextContext` 中删掉了，但若新页的 `page.context` 恰好包含了**旧窗口已作为 Body 接受过的序号**（例如稀疏 `turn/start` 或共享前置消息），`...page.context` 会把它重新塞回 `nextContext`！
   - **规范修正**：合并窗口时必须强制执行 **Body 优先律**：
     $$C_{\text{merged}} = (C_1 \cup C_2) \setminus (S_1 \cup S_2)$$
     即任何一页中作为 Body ($S_1 \cup S_2$) 出现的序号，永远不得进入 `nextContext`。
4. **反例 4（`RemotePaneSession.loadThrough` 的驻留短路与外层队列竞态）**：
   - 现有 [remote-reading-session.ts](file:///mnt/cache/src/hapi-dsh/src/client/remote-reading-session.ts#L184-L188) 中：
     1. `state.entries.some(e => e.event.seq === seq)` 未区分 Body 与 `context`——若目标回合的 `turn/start` 仅作为后续回合的 `context` 驻留在窗口中（其正文根本没加载），`loadThrough` 会误以为已加载而直接短路返回！
     2. 当跳转请求 A 正在等待网络 I/O 时，用户点击跳转请求 B：DSH 官方 `BoundHistoryView` 在外层队列串行化 `view.read()`，导致 A 仍能完成提交；若 B 命中驻留短路返回，A 甚至会在 B 完成后晚一步覆盖界面！
   - **规范修正**：在 `RemotePaneSession` 的**意图发起时刻（Intent Time）**同步递增面板级导航代数 $g$ 并中断旧 `AbortController`，且驻留短路仅在目标序号属于**已发布 Body（$q \in S_{\text{published}} \setminus C_{\text{published}}$）**时生效。

---

## 1. 形式化状态模型与核心不变式（State Model & Invariants）

### 1.1 源端事件索引模型（Source State）

固定会话 $s$、源端纪元（epoch）$e$ 与一致观测版本 $v$。设已索引事件有限集为 $E$，每个事件 $x \in E$ 具有：
- 严格递增的唯一序号 $q(x) \in \mathbb{N}^+$；
- 编码字节代价 $b(x) = |\operatorname{UTF8}(\operatorname{JSON}(x.\text{event}))| \le B_{\text{entry}} = 4\text{ MiB}$；
- 直接依赖集 $D(x) \subseteq E$。由 [event-index.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/event-index.ts#L184) 的写入校验保证严格拓扑序：
  $$\forall d \in D(x),\quad q(d) < q(x)$$

因此 $(E, D)$ 构成有向无环图（DAG）。定义任意子集 $S \subseteq E$ 的**自反传递依赖闭包** $\operatorname{Cl}(S)$ 与**纯上下文集** $C(S)$ 为：
$$\operatorname{Cl}(S) = \min_{\subseteq} \{ X \subseteq E \mid S \subseteq X \land \forall x \in X,\, D(x) \subseteq X \}, \qquad C(S) = \operatorname{Cl}(S) \setminus S$$

设按序号升序排列的**合格正文序列（Eligible Body）**为 $B = (b_1, b_2, \dots, b_n)$，其中 $q(b_1) < q(b_2) < \dots < q(b_n)$：
- 对于普通全量索引（ACP），$B = E$；
- 对于启用了 `native-source-coordinates` 的稀疏索引（Codex），$B = \{ x \in E \mid \operatorname{type}(x) \ne \texttt{'turn/start'} \}$（若传入权威原生覆盖区间 $[q_{\text{from}}, q_{\text{through}}]$，则限制在该区间内）。
- $B$ 上的**连续区间**定义为秩区间 $B[i..j] = \{ b_k \mid i \le k \le j \}$。

### 1.2 回合归属与分块划分（Turn Ownership & Block Partition）

根据 [codex-history.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/codex-history.ts#L118-L178) 与 [acp-adapter.ts](file:///mnt/cache/src/ds-harness-remote/packages/native-runtime/src/remote/acp-adapter.ts#L208-L227) 的投影规则：
- 每个 `turn/start` 事件 $r$ 的宿主回合根为 $r(r) = q(r)$；
- 对于非 `turn/start` 事件 $x$，若其首依赖 $D(x)[0]$ 解析为 `turn/start` 事件，则其宿主回合根为 $r(x) = q(D(x)[0])$；否则视作独立单元 $r(x) = q(x)$。
- 对每个宿主根 $u$，取其在 $B$ 中所拥有元素的最小秩至最大秩的凸包（contiguous hull），并将互相重叠的凸包合并，得到 $B$ 的**不相交连续块划分（Disjoint Contiguous Turn Blocks）**：
  $$\mathcal{T} = (T_1, T_2, \dots, T_m), \qquad B = \bigsqcup_{k=1}^m T_k$$
  在标准顺序对话中，每个块 $T_k$ 恰好对应一轮完整对话的正文序列（从 `user/message` 到该轮最末 `step/end` / `turn/end`）。

---

## 2. 算法 1：回合边界对齐的依赖闭合分页（Turn-Aligned Dependency-Closed Keyset Paging）

### 2.1 可行性谓词（Feasibility Predicate $F(S)$）

设定**软目标正文条数** $L_{\text{soft}} = 160$，**硬返回总条数上限（含 `context`）** $L_{\max} = 500$，**硬字节上限** $P_{\max} = 8\text{ MiB}$。定义候选正文子集 $S \subseteq B$ 的可行性谓词：
$$F(S) \iff |\operatorname{Cl}(S)| \le L_{\max} \;\land\; \sum_{x \in \operatorname{Cl}(S)} b(x) \le P_{\max}$$

**引理 2.1（向下闭合性 Downward Closure）**：若 $S' \subseteq S$，则 $\operatorname{Cl}(S') \subseteq \operatorname{Cl}(S)$。因计数与字节代价均为非负测度，$F(S) \implies F(S')$。

### 2.2 四种读取模式的精确选页算法

对于给定的读取请求，首先确定**必选近端锚点（Mandatory Near Edge）**：
- `latest`：近端元素为最末正文 $b_n$，方向为向旧（`older`）；
- `before(c)`：近端元素为满足 $q(b_k) < c$ 的最大秩元素 $b_k$，方向为向旧（`older`）；
- `after(c)`：近端元素为满足 $q(b_k) > c$ 的最小秩元素 $b_k$，方向为向新（`newer`）；
- `around(a)`：近端元素为精确匹配 $q(b_k) = a$ 的正文锚点 $b_k$，方向为双向（`both`）。

#### 步骤 A：稀疏源端原生覆盖保证（Codex Native Coverage）
在 `codex-adapter.ts` 调用 `index.read()` 前，若当前物化区间未到达所属回合边界且未触及 $(L_{\max}, P_{\max})$ 上限，沿请求方向继续读取并投影原生记录（每次最多补齐至覆盖当前回合起点及紧邻上一轮末尾，硬上限不超过 $\lceil L_{\max}/5 \rceil = 100$ 条原生记录），确保 $B$ 在选页方向上不存在未物化的回合内空洞。

#### 步骤 B：按块贪心装填（Whole-Block Packing）
1. **向旧选页（`latest` / `before(c)`）**：
   - 设近端元素 $b_k$ 所在块在合格侧的剩余部分为 $T_{\text{init}} = \{ x \in T(b_k) \mid q(x) \le q(b_k) \}$。
   - **情形 1（首块可行：$F(T_{\text{init}})$ 成立）**：
     - 令 $S \leftarrow T_{\text{init}}$（即使 $|T_{\text{init}}| > 160$，也整块收入，绝不腰斩）。
     - 当 $|S| < L_{\text{soft}}$ 时，依次考察紧邻的前驱块 $T_{\text{prev}}$：若 $F(T_{\text{prev}} \cup S)$ 成立，则令 $S \leftarrow T_{\text{prev}} \cup S$；一旦某前驱块加入后不满足 $F$，**立即在该块之前停止**（绝不跳块，也绝不截取下一块的残缺尾部）。
     - **关键帧前瞻补齐（Keyframe Lookahead）**：装填循环结束后，若紧邻的前驱块 $T_{\text{prev}}$ 尚未并入，但 $|T_{\text{prev}}| \le 32$ 且 $F(T_{\text{prev}} \cup S)$ 成立（即上一轮末尾的简短文字回复能一并装下），则将 $T_{\text{prev}}$ 整块并入 $S$，使用户翻过长工具轮后直接看到上一轮的文字关键帧。
   - **情形 2（超大首块退化：$\neg F(T_{\text{init}})$）**：
     - 取 $T_{\text{init}}$ 靠近近端 $b_k$ 的至多 $L_{\max}$ 条连续后缀作为初始切片，循环从远端（最小 `seq` 端）逐条弹出元素直至 $F(S)$ 成立。
2. **向新选页（`after(c)`）**：与 `before(c)` 完全对称（取首块前缀，向新扩展整块，超大块从最大 `seq` 端回缩）。
3. **居中选页（`around(a)`）**：
   - 若锚点块 $T(a)$ 满足 $F(T(a))$，令 $S \leftarrow T(a)$，随后在 $|S| < L_{\text{soft}}$ 时优先向距 $a$ 已选条数较少的一侧（平局优先向旧）整块扩展相邻块。
   - 若 $\neg F(T(a))$，以 $a$ 的秩为中心截取 $T(a)$ 内至多 $L_{\max}$ 条连续区间；当 $\neg F(S)$ 时，**比较两端点与 $a$ 的秩距离，丢弃距 $a$ 更远的一端（平局丢弃较新端），永远保留 $a$**。

#### 步骤 C：闭合输出与游标生成
对选定的非空正文区间 $S = B[i..j]$，返回：
$$\text{entries} = \operatorname{sort}_q(\operatorname{Cl}(S)), \quad \text{context} = \operatorname{sort}_q(\operatorname{Cl}(S) \setminus S), \quad \text{before} = q(b_i), \quad \text{after} = q(b_j)$$
$$\text{hasBefore} = (i > 1) \lor \text{nativeHasBefore}, \qquad \text{hasAfter} = (j < n) \lor \text{nativeHasAfter}$$

---

## 3. 算法 2：权威回合关键帧目录与意图线性化跳转（Turn Keyframes & Linearizable Seek）

### 3.1 回合关键帧目录（Turn Keyframe Directory）
每个回合摘要项定义为五元组：
$$\tau_k = (\text{turnOrdinal}: k,\; \text{turnId}: \text{string},\; \text{anchorSeq}: a_k \in q(B),\; \text{title}: \text{string},\; \text{toolCount}: \mathbb{N},\; \text{time}: \mathbb{N})$$
- **正文锚点选择规则**：$a_k$ 必须选自该回合在合格正文 $B$ 中的首条可渲染事件（优先 `user/message`，无用户消息时取首条 `assistant/message`），**严禁把处于 $C(S)$ 中的 `turn/start` 序号直接当作 `loadThrough` 的驻留判定依据**。

### 3.2 面板级意图代数与非阻塞跳转（Intent-Generation Seek）
在 `RemotePaneSession` 中维护单调递增的**面板意图代数** $g \in \mathbb{N}$ 与 `seekAbort: AbortController`：
1. 当用户拖动时间轴松手跳转到回合 $k$（锚点 $a_k$）或点击回到底部（`returnToLive`）时，**在入口处同步执行**：
   $$g \leftarrow g + 1, \qquad \text{seekAbort.abort()}, \qquad \text{seekAbort} \leftarrow \text{new AbortController}()$$
2. **安全驻留短路判定**：仅当当前已发布窗口满足 $e_{\text{published}} = e_{\text{source}}$ 且 $a_k \in q(S_{\text{published}}) \setminus C_{\text{published}}$（即 $a_k$ 确认为已发布正文而非纯依赖上下文）时，直接调用 `control.reveal({ key, seq: a_k })`；否则携带 `seekAbort.signal` 调用 `view.read({ kind: 'around', target: { key: String(a_k), seq: a_k } }, seekAbort.signal)`。
3. 在 `RemoteHistoryWindow` 合并页时，强制执行**双向 Body 优先律**：
   $$\text{nextContext} = (\text{this.context} \cup \text{page.context}) \setminus \{ e.\text{event}.\text{seq} \mid e \in \text{mergedBodyEntries} \}$$

---

## 4. 五大核心正确性定理与形式化证明（Formal Proofs）

### 定理 1（正文区间连续性与游标隔离定理 / Contiguous Body & Cursor Separation）
> **命题**：算法 1 返回的任意非空页，其正文集 $S$ 必为 $B$ 上的连续秩区间 $B[i..j]$，其返回条目集恰好为 $\operatorname{Cl}(S)$，上下文集恰好为 $C(S) = \operatorname{Cl}(S) \setminus S$，且游标 $(\text{before}, \text{after}) = (q(b_i), q(b_j))$ 完全独立于 $C(S)$。

**证明**：
1. **区间连续性**：分块划分 $\mathcal{T}$ 将 $B$ 划分为不相交连续秩区间。算法从包含近端元素的单个连续块（或其在游标侧的连续截断）出发，每次仅在相邻侧并入紧邻的完整块（一旦某邻块不可行即终止该侧扩展，绝不跨块跳跃）；若进入超大块回缩循环，每次仅删除区间端点。由数学归纳法，$S = B[i..j]$ 恒为 $B$ 上的连续秩区间。
2. **依赖闭合完备性与终止性**：BFS 队列从 $S$ 出发遍历 $D(x)$ 并按序号去重。因 $E$ 有限且 $\forall d \in D(x), q(d) < q(x)$，路径长度严格有界于 $|E|$，算法必然终止且精确到达 $\operatorname{Cl}(S)$。不在 $S$ 中的被访问节点集合即为 $\operatorname{Cl}(S) \setminus S = C(S)$。
3. **游标隔离性**：$\text{before} = \min_{x \in S} q(x) = q(b_i)$，$\text{after} = \max_{x \in S} q(x) = q(b_j)$，均仅在 $S$ 上取值。即便某条早期 `turn/start` 因依赖关系进入 $C(S)$（且 $q(r) \ll q(b_i)$），也不会改变 $\text{before}$ 游标，从而绝不会在下一次 `before` 翻页时跳过 $[q(r), q(b_i))$ 之间的未读正文。$\blacksquare$

---

### 定理 2（严格单调推进与无遗漏无重分区覆盖定理 / Strict Progress & Exact Partition Coverage）
> **命题**：在固定权威正文序列 $B = (b_1, \dots, b_n)$ 上，若每个必选单元素的依赖闭包均满足 $F(\{b_k\})$，则从 `latest` 开始反复执行 `before(\text{page.before})`（或从 `around` 向两侧执行 `before` / `after`）每次必使游标秩严格递减（或递增），在至多 $n$ 步内必然终止，且所有返回页的正文集合 $\{S_1, S_2, \dots, S_p\}$ 构成 $B$ 的精确划分（不漏任一正文事件、不重复任一正文区间、永不死循环）。

**证明**：
1. 设当前已覆盖的最老正文元素为 $b_i$（$i > 1$），则 $\text{hasBefore} = \text{true}$，下一请求为 `before(q(b_i))`。
2. 根据近端元素选择规则，小于 $q(b_i)$ 的最大合格正文元素必为 $b_{i-1}$。由假设 $F(\{b_{i-1}\})$ 成立，且 $F$ 向下闭合，算法 1 必返回以 $b_{i-1}$ 为右端点的非空连续区间 $S_{\text{next}} = B[h..i-1]$（其中 $1 \le h \le i-1$）。
3. 新的左游标为 $q(b_h) \le q(b_{i-1}) < q(b_i)$。定义良基势函数（Lyapunov Variant）$V = i - 1 \in \mathbb{N}$：每次 `before` 调用后 $V' = h - 1 \le i - 2 < V$，势函数严格单调递减至少 $1$。
4. 因 $\mathbb{N}$ 良基，过程必在 $\le n$ 步内到达 $h = 1$（此时 $\text{hasBefore} = \text{false}$）并终止。且相邻两页正文区间 $B[h..i-1]$ 与 $B[i..j]$ 共享紧邻秩边界 $i-1$ 与 $i$，故 $\bigsqcup_{r=1}^p S_r = B$。向新（`after`）方向完全对称。$\blacksquare$

---

### 定理 3（可行回合完整性与超大回合优雅降级定理 / Turn-Completeness & Graceful Degradation）
> **命题**：在从回合边界开始的翻页序列中，任意满足 $F(T_k)$ 的回合块 $T_k$ 在首次被选页触及时必被**一次性完整返回**（绝不在回合中间截断，彻底消除 `32 -> 64 -> 90` 分段跳字）；若单个超大回合块不满足 $F(T_k)$，但其中每个单元素满足 $F(\{b\})$，则该回合被自动切分为若干个满足定理 1 与定理 2 的极大连续可行切片。

**证明**：
1. **归纳基**：`latest` 从最末块 $T_m$ 的右端点开始；若 $F(T_m)$ 成立，整块装填规则将 $T_m$ 完整选入第一页。
2. **归纳步**：假设前序页左游标停在某个块 $T_{k+1}$ 的左边界 $b_{\min}(T_{k+1})$，则后续过程触及的第一个前驱元素必为 $T_k$ 的右端点 $b_{\max}(T_k)$。
   - 若 $T_k$ 在上一页的扩展循环中被考察：当 $F(T_k \cup S)$ 成立时它被整块并入上一页；当 $\neg F(T_k \cup S)$ 时算法在 $T_k$ 之前停止，保持游标恰好停在 $T_{k+1}$ 的左边界。
   - 当 $T_k$ 作为下一页的首块被考察且 $F(T_k)$ 成立时，$T_{\text{init}} = T_k$，算法直接令 $S \leftarrow T_k$ 整块收入（即便 $|T_k| = 450 > L_{\text{soft}} = 160$）。
   - 因此，任何满足 $F(T_k)$ 的回合块永远不会在内部产生游标断点。
3. **超大回合优雅降级**：若 $\neg F(T_k)$，回缩循环从包含近端 $b_{\text{near}}$ 的至多 $L_{\max}$ 条连续切片中每次移除远端元素，最多迭代 $L_{\max}-1 = 499$ 次必收敛到满足 $F(S)$ 且包含 $b_{\text{near}}$ 的非空连续子区间，随后下一轮翻页继续从截断点严格推进。$\blacksquare$

---

### 定理 4（客户端单页准入恒成立与窗口保留精确充要条件 / Client Admission & Retention Compatibility）
> **命题**：算法 1 产出的任意满足 $F(S)$ 的单页 `page`，必无条件通过 [remote-history.ts](file:///mnt/cache/src/hapi-dsh/src/client/remote-history.ts#L667) 的单页预算准入校验（`budget.events = 5000`, `budget.bytes = 12 MiB`）；在多页合并进共享缓存（`32 MiB / 20,000 events`）时，精确当留存区间覆盖必保集合 $R$ 时无 `CAPACITY_EXCEEDED` 异常。

**证明**：
1. **单页准入恒成立（Per-Page Admission）**：
   - 条数校验：$|\text{page.entries}| = |\operatorname{Cl}(S)| \le L_{\max} = 500 < \text{budget.events} = 5000$。
   - 字节校验：源端统计 `JSON.stringify(event)` 字节数 $\le P_{\max} = 8\cdot 2^{20}$；客户端 `windowBytes(page.entries)` 统计外包一层 `{"type":"event","event":...}` 的 UTF-8 字节数，每条固定增加 $25$ 字节：
     $$\operatorname{windowBytes}(\text{page.entries}) \le 8\cdot 2^{20} + 25 \times 500 = 8,401,108\text{ bytes} < 12\cdot 2^{20} = 12,582,912\text{ bytes}$$
   - 故 `page.entries.length > budget.events || windowBytes(page.entries) > budget.bytes` **恒为假**，单页准入 100% 通过。
2. **窗口合并与留存准则（Window Retention）**：
   - 对于 `around` 跳转，因 `extending = false`，候选窗口即为单页 `page.entries`（$\le 500$ 条 / $\le 8.01\text{ MiB}$），在单面板或其余面板占用 $< 23.9\text{ MiB}$ 时直接整页通过 `admitWindow`。
   - 对于连续向旧/向新扩展（`extending = true`），当累计窗口超出共享缓存剩余额度 $A$ 时，`sourceRetentionPlan` 按方向裁剪远端旧组，保留包含新请求页 $P$ 与显式依赖 $C_{\text{next}}$ 的连续组区间 $I$。$\blacksquare$

---

### 定理 5（并发时间轴跳转的线性化与最后意图必胜定理 / Linearizable Last-Intent-Wins Seek）
> **命题**：在算法 2 的意图代数 $g$ 与双向 Body 优先律下，任意并发时间轴拖动、快速连点与驻留跳转序列 $g_1 < g_2 < \dots < g_r$ 均满足**最后意图必胜（Last-Intent-Wins Linearizability）**：任何过时意图 $g_i (i < r)$ 均无法覆盖已发布窗口或触发迟到滚动，且落点窗口 $S_r$ 必然包含精确正文锚点 $a_r$ 并支持无缝双向续翻。

**证明**：
1. **全序意图绑定与过时拦截**：每次用户发起跳转时同步分配 $g_i$ 并调用旧 `seekAbort.abort()`。若 $g_i < g_r$，其 `AbortSignal` 在进入或等待外层读取队列、`RemoteHistoryWindow.read` 及 `HistoryPublication.validate` 时立即处于 `aborted` 状态，且提交边界校验 `record.metadata.navigation === this.navigation` 拒绝任何旧代数候选。
2. **驻留短路正确性**：驻留短路仅在 $a_r \in q(S_{\text{published}}) \setminus C_{\text{published}}$ 时触发，且同样先执行 $g \leftarrow g + 1$ 与 `seekAbort.abort()`，从而消除了「在途网络请求 A 晚于驻留点击 B 返回并反噬界面」的竞态。
3. **落点包含性与双向续翻**：由算法 1 的居中回缩不删锚点性质，只要 $F(\{a_r\})$ 成立，返回页必满足 $a_r \in S_r$；且由定理 1 与定理 2，提交后的新窗口具备完整的 $(q(b_i), q(b_j))$ 正文游标，后续 `before` / `after` / `returnToLive` 均可无缝衔接。$\blacksquare$
