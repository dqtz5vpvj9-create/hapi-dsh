# Spec 06：信息层级、工具执行轨迹、一等文档产物卡片与富媒体规范

> **所属体系**：[HHPI 规范总纲](./README.md) · **关联实现**：
> - `hapi-dsh/src/client/source-transcript.tsx`、`tool-progress-display.tsx`、`source-command-model.ts`、`native-tool-details.tsx`
> - `hapi-dsh/src/client/antigravity-cards.tsx`、`artifact-preview.tsx`、`source-markdown.tsx`
> - `ds-harness-remote/packages/native-runtime/src/remote/codex-presentation.ts`、`codex-image-pages.ts`、`ds-harness-remote/packages/plugin/src/acp/adapters/antigravity/image-store.ts`

---

## 1. 核心阅读体验原则：先见森林，按需看树（Forest-First Hierarchy）

AI 编程代理单轮任务常常连续调用 20–80 次文件读取、搜索与测试命令。若把每次工具调用的原样 JSON 和几百行终端输出全部平铺在聊天流中，用户的核心问题与最终结论会被彻底淹没；反之，若把模型交付给用户的**核心方案文档（Artifact）、架构图或提问卡**也折叠进“已调用工具”灰字里，用户又会完全看不见交付物。

参考 **Claude Artifacts / Google Antigravity IDE**、**Cursor Agent Trajectory** 与 **OpenAI Codex App**，HHPI 规定严格的三级对话信息层级：

| 层级 | 内容类别 | 默认呈现策略 |
| :--- | :--- | :--- |
| **L1：主阅读路径（默认完整展开）** | 用户消息与图片、助手正式回复正文（Markdown / 代码块 / Mermaid 图 / 文件链接）、**待处理的审批卡 / 提问卡 / 计划卡**、**面向用户的文档产物卡片（ArtifactCard）** | 始终醒目可见，绝不默认折叠进过程抽屉。 |
| **L2：执行过程轨迹（原生折叠分组）** | 思维链（Reasoning / CoT）、命令执行、文件读取/编辑、网页搜索、子代理派发、MCP 工具调用 | 运行中动态展示当前步骤一行人类可读进度；回合完成后聚合进 DSH 原生过程折叠组（如 `✦ 已调用工具` / `已完成，用时 2分5秒`），点击可逐项展开查看命令输入、退出码与输出详情。 |
| **L3：纯后台系统机制（默认零展示）** | 发件箱保存回执、目录轮询重试、阅读水位上报、WebSocket 自动重连握手 | 留在内部状态与诊断日志，**严禁（MUST NOT）** 生成任何聊天块或折叠块。 |

---

## 2. 跨引擎工具调用标准化展示规范（Normalized Tool Trajectory）

### 2.1 工具摘要标题映射表

在过程展开列表与实时进度条中，所有引擎的工具调用 **必须（MUST）** 提炼为干净、无转义引号的人类可读摘要（`source-command-model.ts` / `tool-progress-display.tsx`）：

| 原生工具名（Codex / Antigravity） | 规范展示类别 | 标题提炼优先级与格式要求 |
| :--- | :--- | :--- |
| `exec_command` / `run_command` | 终端命令 | 优先展示 `toolSummary`（如 `Run unit tests`），次选首行精简 `CommandLine`；失败时醒目标注非零退出码。 |
| `read_file` | 读取文件 | `读取 <basename(Path)>`（附行号区间 `#L1-L120`，若存在）。 |
| `write_file` / `edit_file` / `apply_patch` | 修改文件 | `写入 / 编辑 <basename(Path)>`；展开详情展示结构化补丁或内容块。 |
| `search_web` | 网页检索 | `搜索网页：<query>`（若指定 `domain` 附带域名标签）。 |
| `invoke_subagent` / 子线程派生 | 子代理协作 | `派发子代理：<Role>`（若解析出子会话 ID，提供一键跳转打开子会话入口）。 |
| `ask_question` | 提问交互 | 过程列表显示精简问题标题，同时在 L1 主路径渲染交互式提问卡。 |

### 2.2 参数清洁度不变量（Zero Double-Quote Leak — MUST）

- 无论工具记录来自实时流、完整日志还是本地 IndexedDB/Storage 旧缓存的紧凑日志，提取 `Path`、`toolSummary`、`CommandLine`、`query`、`Role` 时，若检测到首尾被 JSON 双引号包裹（如 `"\"/mnt/cache/src/package.json\""`），**必须自动剥离解码**，界面上严禁出现双引号包裹的文件名或标题。

---

## 3. 一等文档产物卡片规范（First-Class Artifact Cards）

对标 Antigravity 原生 Brain Artifacts 与 Claude Artifacts，当代理在对话中创建或更新面向用户的结构化文档时，必须在对应的助手步骤下方直接渲染 **文档产物卡片（`.hhpi-agy-artifact-card`）**。

### 3.1 识别规则（`antigravity-cards.tsx`）

满足以下任一条件的 `write_file` 或 `edit_file` 调用即识别为文档产物（同一轮步骤对同一路径多次编辑时自动合并为最新一张卡片）：
1. 参数包含结构化对象 `ArtifactMetadata`（或紧凑 JSON 字符串经解析后得到的对象）；
2. 目标路径匹配 `~/.gemini/antigravity-cli/brain/<conversationId>/<name>.md`（排除 `.system_generated` 内部日志与 `scratch/` 临时脚本）。

### 3.2 卡片交互能力（MUST）

```text
┌──────────────────────────────────────────────────────────┐
│ [文档产物]  hhpi_master_spec.md                          │
│ 覆盖 HHPI 十大环节的产品与工程基线规范总览。             │
│                                                          │
│ [ 预览文档 ]   复制路径   在侧栏打开                     │
└──────────────────────────────────────────────────────────┘
```

1. **头部标识**：显示柔和胶囊标签 `文档产物`（英文 `Artifact`）+ 文档文件名 `basename(path)`。
2. **摘要说明**：若 `ArtifactMetadata.Summary` 非空，展示简洁摘要段落。
3. **三大标准动作**：
   - **`预览文档`（主动作）**：点击弹出响应式宽幅模态框（`.hhpi-agy-preview`，最大高度 `70vh` 可滚动），使用与聊天正文一致的 `MarkdownText` 完整渲染标题、表格、代码块、GitHub 提示框（`[!NOTE]`/`[!IMPORTANT]`）与 Mermaid 图；若是 `edit_file` 局部修改，副标题清楚注明「本次编辑的替换内容」。支持 `Esc` 或遮罩点击关闭并归还焦点。
   - **`复制路径`**：一键将完整绝对路径写入剪贴板；若浏览器权限受限，就地提示可手动复制的 `<code>path</code>`。
   - **`在侧栏打开`（条件展示）**：当产物路径位于当前会话所属工作区根目录 `cwd` 内部且不含路径穿越（`..`）时，提供一键在右侧工作区文件侧栏（`sidebarRight.openResourceIn`）打开完整文件视图。

### 3.3 Agent VFS 引擎无关演进约束（Zero Engine Branching — MUST）

- 「文档产物卡片」与「结构化提问卡片」属于 **Agent VFS 通用超集视图能力**，并非单一引擎特权。
- 源端（`ds-harness-remote`）负责将不同引擎的文档产出（如 Antigravity 的 `ArtifactMetadata`/`brain/*.md`、Claude Code 或 Codex 的交付文档）归一化为标准产物描述结构；前端渲染层 **严禁新增 `if (engine === ...)` 引擎名锁死判断**，只按回合是否存在标准产物/提问数据决定渲染。

---

## 4. 正文文件链接与会话链接规范

1. 助手正文中的 `file:///abs/path/to/file.ts#L10-L25` 链接，在属于当前源工作区范围时点击直接在右侧文件面板定位并高亮对应行区间；跨源外部路径安全复制或提示所属路径，严禁误跳到本机同名无关文件。
2. `conversation://<nativeId>` 子代理链接支持在当前工作区直接定位对应原生子会话。

---

## 5. 图片与超长截图富媒体管线规范（Rich Media & Tall Screenshots）

1. **私有安全暂存（MUST）**：
   - 用户发送或模型读取的图片仅保存在源机私有权限目录（如 `AGY_IMAGE_ROOT` 或 Codex 附件仓），通过受会话 ACL 保护的 `hhpi/resource` 按需读取，严禁暴露未鉴权静态公网目录。
2. **超长截图防模糊分页（Tall Image Tiling — MUST）**：
   - 当用户粘贴网页长截图或长终端截图发送给 Codex 时，若单图纵横比超出视觉模型单帧清晰度阈值，源端输入管道（`codex-image-pages.ts`）自动在保持原始水平像素清晰度的前提下切分为有界重叠图页送入模型，同时**在用户聊天界面与历史记录中仍展示干净的原始单张缩略图与原图灯箱预览**，不把内部切页碎片刷满用户屏幕。
3. **媒体预览器**：点击任意消息图片可打开缩放/原图预览弹层，`Esc` 关闭后精确回到原阅读滚动位置。

---

## 6. 验收准则（Acceptance Criteria）

- [ ] **AC-06-1**：工具调用列表中的文件名、命令摘要和子代理角色全部干净可读，无任何 `\"...\"` 转义双引号残留。
- [ ] **AC-06-2**：包含 `ArtifactMetadata` 或写入 `brain/<id>/*.md` 的步骤在正文中直接展示「文档产物」卡片；点击「预览文档」正常打开 Markdown 渲染弹窗，`Esc` 正常关闭。
- [ ] **AC-06-3**：粘贴 PNG/JPEG/WebP 图片发送并在刷新页面后重新打开，缩略图与大图预览均正常加载且无横向撑破布局。
