# Spec 07：源端文件系统、Git Diff、持久化 PTY 终端与 Web ↔ CLI 无损续接规范

> **所属体系**：[HHPI 规范总纲](./README.md) · **关联实现**：
> - `ds-harness-remote/packages/native-runtime/src/workspace/source-api.ts`、`source-files.ts`、`source-uploads.ts`、`source-terminal-service.ts`、`source-navigation-api.ts`
> - `hapi-dsh/src/client/source-file-actions.tsx`、`source-file-edit.ts`、`remote-file-upload.ts`、`source-terminal-actions.tsx`、`source-resume-command.ts`、`source-resume-menu.tsx`

---

## 1. 设计目标与同类产品对标

纯聊天伴侣类工具（如早期移动远程壳）只能看文字对话，一旦需要核对代理改了哪几行代码、顺手修一个配置常量、查看 `git diff`，或者切回 SSH 终端接管调试，就会束手无策。

对标 **T3 Code**（内置 Git Diff 与终端协同）、**Claude Code `--teleport`**（带环境校验的终端续接）与 **VS Code Remote**（远端 OS 文件系统权威），HHPI 将每台源机器的 **文件系统、Git 状态、分块上传、持久化 PTY 终端与一键 CLI 续接** 全部纳入统一的源授权工作台契约。

---

## 2. 源端文件系统与 Git 检查规范（`sourceWorkspace/*`）

### 2.1 源 OS 路径绝对权威（Source OS Path Authority — MUST）

1. 会话关联的所有文件树浏览（`list`）、模糊文件检索（`search`）、文档打开（`openDocument`）、二进制区间读取（`readDocumentBytes`）、保存（`save`）与 Git 查询（`git status | numstat | diff`），**必须且只能（MUST ONLY）** 路由到该会话所属的物理源机器（`machineId`）由该机器 OS 用户进程解释执行。
2. **严禁中央路径回退（MUST NOT）**：哪怕 Display Host 本机也存在同名的 `/mnt/cache/src` 或 `C:\repo` 目录，远端会话的文件请求也绝不允许落到 Display Host 本机文件系统。
3. **跨平台路径语义保真（MUST）**：
   - `SourceWorkspaceDescription.binding.pathStyle` 明确声明 `'posix'` 或 `'win32'`；
   - `openDocument` 精确检测并保留原文件的 BOM 与换行符格式（`\n` vs `\r\n`），防止在网页端小修一行 Windows 脚本就把整文件换行符改乱。

### 2.2 版本校验原子保存与脏稿保护

1. **乐观锁版本保护（MUST）**：
   - 每次 `openDocument` 返回文件当前内容摘要/状态版本 `version`；
   - 用户编辑后点击保存时，`sourceWorkspace/save` 携带基准版本与幂等 `operationId`，在源机通过正式原子写（POSIX 临时文件 `rename` / Windows `ReplaceFile` 保留原文件 DACL 权限）落盘；
   - 若保存前后台 Agent 或外部编辑器已修改了该文件，返回 `{ status: 'conflict', currentVersion }`，前端明确提示冲突供用户对比抉择，**严禁静默覆盖外部新改动**。
2. **关闭窗格脏稿拦截（MUST）**：
   - 当右侧或独立窗格中存在未保存的文件编辑脏稿（`hasDirtyNativeDocument`）时，关闭对应窗格或刷新工作区前必须触发确认拦截，防止误关丢失手写代码。

---

## 3. 跨机器分块断点续传上传规范（Chunked Resumable Uploads）

针对加密 JSON 通道（WebRTC / WS Relay）单包体积受限且移动网络易抖动的特点，文件与图片上传采用严格的三阶段偏移量对账协议：

1. **`beginUpload`**：声明目标会话/目录、文件名、总字节数与 `operationId`，源端创建受限私有临时文件并返回 `{ uploadId, chunkBytes, maxBytes }`。
2. **`appendUpload`**：按固定 `offset` 发送规范 Base64 分块；若网络抖动丢失响应，客户端调用 **`uploadStatus`** 查询源端真实已落盘的 `receivedBytes` 并从精确断点续传，不重传整文件。
3. **`finishUpload` / `cancelUpload`**：校验完整字节数后原子提交至目标工作区文件或会话附件仓；取消时立即清理源机临时碎片。

---

## 4. 资源归属型持久化 PTY 终端规范（Persistent Source Terminals）

1. **真实源机 Shell（MUST）**：在某个源会话中点击打开终端时，必须在**该会话所属源机器的真实 `cwd` 目录**下启动真实交互式伪终端（Linux `$SHELL` / Windows PowerShell 或配置的 Shell），严禁用单次非交互命令输出模拟伪终端。
2. **生命周期独立于视图窗格（MUST）**：
   - 关闭浏览器标签页、收起右侧终端面板或关闭某个终端 Pane 视图，仅释放流订阅引用（Stream Retain），**后台 PTY 进程及其启动的开发服务器/编译任务继续运行**，再次打开即可看到保留的环形输出缓冲并继续输入。
   - **只有**用户点击显式的「终止/关闭终端进程」动作时，才销毁源端 PTY 进程。

---

## 5. Web ↔ 终端无损续接规范（Seamless Terminal Handoff）

开发者最自然的日常节奏是：**出门在外用 HHPI Web 查看进度、回复简短指令；回到电脑前希望一键在本地/SSH 终端里接过同一个会话继续深度编码**（反之亦然）。

### 5.1 续接上下文解析（`sourceNavigation/resumeContext`）

服务端根据精确 `sessionId` 返回源机权威续接元数据：

```ts
export interface SourceResumeContext {
  sessionId: string;
  machineId: string;
  sourceId: string;
  engine: 'codex' | 'antigravity' | string;
  nativeId: string;
  cwd: string;             // 源机真实工作目录
  codexHome?: string;      // 若该源使用非默认 CODEX_HOME 则明确附带
  platformOs: string;      // 'linux' | 'win32' | 'darwin'
  platformFamily: 'unix' | 'windows';
}
```

### 5.2 按平台与引擎生成精确可粘贴命令（`source-resume-command.ts`）

严禁生成漏掉目录切换、漏掉 `CODEX_HOME` 或引号转义错误的半成品命令：

| 引擎与目标系统 | 生成的规范终端续接命令示例 |
| :--- | :--- |
| **Codex（Unix / Linux / macOS）** | `cd '/mnt/cache/src/hapi-dsh' && codex resume '01a159c6-d492-7e10-a72a-4cbd9ba4e6cb'`（若自定义 `codexHome` 则前缀 `CODEX_HOME='...' `） |
| **Codex（Windows PowerShell）** | `Set-Location -LiteralPath 'D:\src\project'; $env:CODEX_HOME = 'D:\hapi\codex'; codex resume '01a1...'` |
| **Antigravity（Unix / Linux / macOS）** | `cd '/mnt/cache/src' && agy --conversation '24e03945-91e3-4b71-91fe-ac05c7a9db69'` |
| **Antigravity（Windows PowerShell）** | `Set-Location -LiteralPath 'D:\src\project'; agy --conversation '24e03945-...'` |
| **Claude Code（Unix / Linux / macOS）** | `cd '/mnt/cache/src' && claude --resume '<sessionId>'` |
| **Claude Code（Windows PowerShell）** | `Set-Location -LiteralPath 'D:\src\project'; claude --resume '<sessionId>'` |

### 5.3 双向切换无损保证

1. **Web → 终端**：复制并执行上述命令进入终端交互；对于 Antigravity，若此前 Web 刚发过消息且未满 90s 空闲期，终端新一轮输出写入磁盘后，下次用户再回到 Web 发言时，Spec 02 的 `mtime` 检测会自动淘汰旧后台 Worker 重新加载最新 `.pb`，确保终端里的每一轮对话都完整保留。
2. **终端 → Web**：用户在终端里输入并运行期间，Spec 02 的 `fs.watch`（Antigravity）或 `app-server` 流（Codex）实时将最新消息推上 Web 界面，无需任何手工导出/导入操作。

---

## 6. 验收准则（Acceptance Criteria）

- [ ] **AC-07-1**：在 Windows 联邦源会话中打开工作区文件树，展示的是 Windows 机器真实磁盘目录；编辑保存文件后保留原 `\r\n` 换行格式，外部并发修改触发明确冲突提示。
- [ ] **AC-07-2**：在会话中打开 PTY 终端执行 `echo $PWD` 及启动长命令，关闭终端面板后再重开，原进程与输出历史仍在；点击显式销毁才退出进程。
- [ ] **AC-07-3**：右键任一 Codex 或 Antigravity 会话点击 `在终端继续 (<Engine>)`，剪贴板获得匹配该源操作系统语法（POSIX 单引号转义 vs PowerShell `-LiteralPath`）的完整续接命令，粘贴进对应终端可直接恢复该会话。
