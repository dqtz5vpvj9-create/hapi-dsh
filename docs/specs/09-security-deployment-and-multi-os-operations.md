# Spec 09：安全鉴权边界、零停机打包升级与 Linux / Windows 跨系统运维规范

> **所属体系**：[HHPI 规范总纲](./README.md) · **关联实现**：
> - `hapi-dsh/src/shared/password-login.ts`、`remote-carrier.ts`、`scripts/bundle/`、`scripts/deploy.mjs`、`scripts/deploy-verification.mjs`
> - `ds-harness-remote/packages/plugin/src/acp/adapters/antigravity/transcript-loader.ts`、`antigravity-process.ts`

---

## 1. 安全边界与最小权限契约（Security & Access Control）

HHPI 直接连接开发者拥有真实代码读写与 Shell 执行权的机器，因此安全性必须是架构级硬约束，而非前端 UI 隐藏按钮：

1. **所有入口默认鉴权（Default-Deny Auth — MUST）**：
   - Display Host 除登录握手机制外，所有 HTTP API（`/api/*`）、多路复用流（`/hapi-dsh/remote.mux`）、通知流（`/hapi-dsh/notifications`）与联邦转发路由（`/hapi-dsh/machine/*`）**必须（MUST）** 通过已认证会话 Cookie 及严格的 `Origin` 同源校验（防 CSRF / 跨站 WebSocket 劫持）。
   - 账号上下文 `AppAccountScope` **只能**从服务端已验证连接身份派生，**严禁**相信请求 JSON 体中客户端自报的 `accountId` 或 `hostId`。
2. **文件系统防穿越与防符号链接逃逸（Filesystem Containment — MUST）**：
   - Antigravity 日志读取（`transcriptPath`、`scanLineage`）必须校验 `conversationId` 严格匹配 `/^[a-zA-Z0-9_-]{1,256}$/`，并通过 `realpath` 确认解析后的真实路径严格位于配置的 `brain` 根目录之内，且打开文件时附带 `O_NOFOLLOW`，彻底阻断符号链接越界读取任意系统文件。
   - 源工作区文件读写与上传目标路径必须在源机校验归属范围，拒绝含 `\0` 控制字符或越界 `..` 路径。
3. **凭据与隐私零入库红线（Zero Secrets Leak — MUST NOT）**：
   - 源码、示例配置、测试夹具、Git 提交与公开验收报告中，**严禁（MUST NOT）** 出现真实登录密码、`runner-pairings.json` 配对令牌、OAuth Token、私钥或用户私人会话原文；生产数据目录与临时备份统一使用 `0700` / `0600` 最小权限。

---

## 2. 发布包结构与双仓协同版本规范（Packaging & Provenance）

HHPI 运行时由两个强版本锁定的构建物组成：

1. **宿主与运行节点发布包（`hapi-dsh-bundle-<version>.tgz`）**：
   - 由 `scripts/bundle/pack.mjs --ext-release <dir>` 生成，内含：
     - `package/payload/hapi-dsh.tgz`（编译后的 Host、Client、Runner）；
     - `package/payload/dsh-ext/*.tgz`（经过批准并带 SHA256 校验的固定版本 DSH 扩展包集合）；
     - `package/manifest.json`（含确定性计算的 `releaseId`）与 `SHA256SUMS`。
   - `hapi-dsh/package.json` 与 `UPSTREAMS.json` **必须精确锁定** `@dsh-remote/native-runtime` 的不可变发布包（GitHub Release tarball + SHA512 完整性校验），禁止使用浮动语义化版本范围（如 `^` 或 `latest`）。
2. **Remote ACP 插件包（`ds-harness-remote-<tag>.tgz`）**：
   - 由 `ds-harness-remote/packages/plugin` 构建打包。
   - **唯一文件名防缓存陷阱（MUST）**：每次通过 `dsh plugin add -w file:<path>` 更新本地或 Windows 插件时，**必须使用带版本号或批次标识的唯一文件名**（如 `ds-harness-remote-wave2b-20261118.tgz`）并校验 SHA-512，防止包管理器因同名 `file:` URL 命中旧缓存而跳过解压新编译产物！

### 2.3 双仓代码归属硬边界与 `ds-harness-remote` 上游跟进纪律（MUST）

1. **共享下沉原则**：凡属远程连接协议（`@dsh-remote/protocol`、`@dsh-remote/crypto`、`@dsh-remote/webrtc`、`remote.multi-host.v1`）、引擎适配（Codex / Antigravity / Claude Code / 其他 ACP）、事件索引、操作账本、源端文件系统/上传/终端的代码，**必须维护在 `ds-harness-remote`（默认分支 `hhpi-runtime`）中**；`hapi-dsh` 仅通过锁定的 `@dsh-remote/native-runtime` 与 `ds-harness-remote` 插件包消费，严禁在 `hapi-dsh` 内复制一份平行实现，且在确认新调用链验收通过后及时清理 `hapi-dsh` 中被替代的旧代码。
2. **上游 `liguobao/ds-harness-remote` 持续跟进**：保留每日 Release tag 与每周 `main` 自动化临时合并检查工作流（校验协议、加密、传输、`native-runtime` 与插件构建兼容性），候选合并通过 Web / Android 实测验收后再合入 `hhpi-runtime`，确保我们的增强能力不与上游 Remote 生态分叉脱节。

---

## 3. Linux 与 Windows 跨系统生产运维规范（Multi-OS Runtime Spec）

### 3.1 Linux `systemd --user` 服务规范

1. **必须通过稳定 Profile 软链启动（Stable Symlink Entrypoint — MUST）**：
   - `hapi-dsh-host.service` 与 `hapi-dsh-runner.service` 的 `ExecStart` **必须**指向稳定 Profile 入口：
     ```text
     <DSH_HOME>/profiles/<PROFILE>/node_modules/hapi-dsh/dist/cli.js
     ```
   - **严禁（MUST NOT）** 将 `ExecStart` 硬编码指向某个历史 `releases/r-<hash>/...` 目录（否则在执行 `--keep-previous 2` 清理第三老版本时会删空正在运行的目录导致重启崩溃！）。
2. **残留桌面环境变量防护**：
   - 在开启了 XRDP / VNC 的 Linux 服务器上，`systemd --user` 环境可能长期残留陈旧的 `DISPLAY=:10.0`。后台拉起 CLI 工具时必须遵循 Spec 02 的 `INVOCATION_ID` / `JOURNAL_STREAM` 检测规则，杜绝误走图形桌面 Keyring。

### 3.2 Windows Session 0 (`S4U`) 计划任务特殊规范（Critical Windows Invariant）

> **血泪经验存档**：Windows 节点的 `HHPI-WindowsSource-Runner` 通过计划任务以 **`S4U`（Service-for-User，无交互式桌面会话 Session 0）** 方式常驻后台，无需用户登录远程桌面即可开机自启。但官方未打补丁的某版新 Codex alpha 二进制（如 `0.169.0-alpha.11.1`）在 Windows Session 0 非交互式 Window Station 下启动沙箱命令执行器会直接抛出 `RuntimeException` 崩溃！

因此，Windows 节点运维 **必须（MUST）** 遵守以下四条硬规则：

1. **保持 `S4U` 登录类型不变（MUST）**：升级重启脚本必须先校验 `$task.Principal.LogonType -eq 'S4U'`；严禁将其改为仅交互式登录（`Interactive`），否则断开 RDP 后整台 Windows 源会立即掉线。
2. **Session 0 Window Station 兼容锁（MUST）**：
   - Windows 上的 `codex-command-runner.exe` / Codex 运行时必须兼容非交互式 Window Station（当前稳定受测基线为 `0.165.0-alpha.1.2-current-window-station-v1`）。
   - 升级任何新版本 Windows Codex 二进制前，**必须通过自动化金丝雀脚本（`update-desktop-runtime.ps1`）在真实 `S4U` 任务内执行命令探针验证**；一旦探针失败，必须自动回滚（`rejected-rolled-back`）至上一可用兼容版本，严禁盲目覆盖生产二进制！
3. **Host 与所有 Runner 保持相同 Bundle Release（MUST）**：
   - 每次升级时，Linux Host、Linux Runner 与 Windows Runner 必须同步升级到同一个 `releaseId` 的 `hapi-dsh-bundle`，确保前端扩展契约、联邦路由与源端协议 100% 同构。

---

## 4. 零数据丢失受控热升级与回滚流程（Zero-Downtime Rollout）

每次生产发布必须按以下标准六步流水线执行：

1. **升级前快照备份**：自动备份 `config.json`、`state.json` 及各 Profile 的 `package.json` / `pnpm-lock.yaml` / `cordis.patch.yml`，并保留最近 2 个完整历史 Release 目录（`--keep-previous 2`）。
2. **浏览器端平滑过渡保护（`WorkspaceUpdatePreparations`）**：前端检测到新构建就绪准备热重载时，先捕获当前阅读检查点（`checkpointReading`）、冻结保存草稿与布局，校验无未落盘脏状态后再刷新，恢复原阅读锚点。
3. **宿主升级、插件重挂载与构建指纹强校验（`verifyDeploymentBuild` — MUST）**：
   - **关键陷阱保护**：执行 `bundle upgrade` 会从 Bundle 重写 Profile 的 `package.json`，因此在重启服务**之前**，必须紧接着执行 `dsh plugin --profile <profile> add -w file:<unique-plugin.tgz>` 恢复 `ds-harness-remote` 插件绑定（否则插件提供的 ACP 源与桥接能力将缺失）！
   - 重启 `hapi-dsh-host.service` 后，脚本必须通过真实认证请求核对线上返回的 `clientRevision` 与 `expectedHostBuildId` 与本地刚构建产物 **100% 匹配**；
   - 同时握手验证 `/hapi-dsh/remote.mux` WebSocket 已启用 `permessage-deflate` 压缩。
4. **全量 Runner 同步升级**：依次完成本机与远端（Windows）Runner 的 `installRelease`、唯一文件名插件安装及服务平滑重启。
5. **全源在线健康门禁**：轮询校验 `hapi/catalog` 与所有联邦机器 `hhpi/catalog`，确认所有配置源（`codex-native`、`chris-antigravity`、`win-native`、`win-antigravity`）全部达到 `online: true`。
6. **一键回滚预案**：若步骤 3–5 任一门禁超时未就绪，立即切换回上一 `releaseId` 并恢复备份配置，**回滚过程绝不重放已执行的源端写操作**。

---

## 5. 验收准则（Acceptance Criteria）

- [ ] **AC-09-1**：升级完成后，Linux Host、Linux Runner、Windows Runner 报告完全一致的 `releaseId` 与 `@dsh-remote/native-runtime` 版本，且全部预期源 `online: true`。
- [ ] **AC-09-2**：未携带有效登录 Cookie 或伪造跨站 `Origin` 请求 `/api/hhpi/catalog`、`/hapi-dsh/remote.mux` 时，100% 被网关拦截拒绝。
- [ ] **AC-09-3**：在 `brain` 目录内放置指向 `/etc/passwd` 的恶意符号链接会话目录时，`transcript-loader` 100% 忽略/拒绝，零敏感内容泄露。
