# Spec 08：账号级后台通知、安全分享、会话导出与人话错误恢复规范

> **所属体系**：[HHPI 规范总纲](./README.md) · **关联实现**：
> - `hapi-dsh/src/workspace/notification-host.ts`、`notification-service.ts`、`notification-vapid.ts`、`share-service.ts`
> - `hapi-dsh/src/client/source-notifications/`、`turn-share.tsx`、`share-receiver.tsx`、`source-export-state.ts`、`error-policy.ts`、`locales.ts`

---

## 1. 背景与设计目标

异步使用 AI 编程代理时，用户最大的焦虑有两个：
1. **“跑完或卡住了我不知道”**：长任务跑了 40 分钟，第 5 分钟停在审批弹窗等拍板，用户却以为它还在干活；
2. **“报错天书看不懂”**：顶部突然挂一条常驻红字 `transport failure for /api/hapi/catalog: HTTP 502` 或 `ANTIGRAVITY_EXIT: code 1`，既不知道聊天还能不能看，也不知道下一步该点哪里。

本规范参考 **Happier**（后台阻塞即时推送）与 **Apple / Linear 人机界面指南**（面向用户影响与下一步行动的错误表达），定义账号级通知、分享、导出与全链路人话错误恢复契约。

---

## 2. 源级后台注意力与 Web Push 通知规范（Notifications）

### 2.1 不依赖打开窗格的源级监听（Source-Level Attention Feed）

1. **全源后台感知（MUST）**：
   - Display Host 的 `AppNotificationHost` 同时订阅本机源网关与所有在线联邦 Runner 的 `/hapi-dsh/source-attention/feed`；
   - **即使浏览器没有打开某个会话的窗格，甚至所有网页标签页都已关闭**，只要源端会话发生需要用户关注的事件，宿主就能第一时间捕获。
2. **触发推送的高价值事件类型（仅推送真正有价值的信号，严禁噪音轰炸）**：
   - **等待人工介入（最高优先级）**：新增待审批请求（命令/补丁/Guardian）或新增待回答问题；
   - **长回合完成或异常中断**：后台运行的回合正式结束或因错误中止。
3. **双通道投递与去重**：
   - 前台已连接页面通过 `/hapi-dsh/notifications` 流实时更新未读/待办提示；
   - 后台/移动设备通过标准 **VAPID Web Push**（Service Worker `/hapi-dsh/notifications-worker.js`）推送系统通知；
   - 当请求已在其他终端处理完毕时，`appNotificationResolve` 返回 `requestState: 'settled'`，点击通知打开会话后清楚定位上下文而不再弹出过期审批框。

### 2.2 隐私与安全边界（MUST）

- Web Push 订阅密钥（`p256dh` / `auth`）仅保存在服务端数据库，**严禁**回显在前端设置查询响应中；
- 推送载荷不携带大段敏感源码，点击通知后经宿主登录态与 `authorizeSource` 二次鉴权后才加载对应会话详情。

---

## 3. 账号内安全分享与深链定位规范（Sharing & Deep Links）

1. **精确位置深链**：支持分享整条会话（`kind: 'session'`）或精确到某一轮消息位置（`kind: 'reading'`，携带源端 `{ epoch, seq }` 坐标）。
2. **账号边界零泄漏（MUST）**：
   - `appShareCreate` 生成的分享记录严格绑定 `AppAccountScope`（`visibility: 'account'`），**严禁生成未鉴权即可公开读取代码的匿名 Bearer URL**。
   - 打开分享链接时（`appShareResolve` 或 `?hapiSession=...`），在当前工作区平滑定位目标会话与消息行：**绝不自动重发任何消息、绝不复制新的执行进程、也不越权授予额外源权限**。

---

## 4. 会话无损导出规范（Session Export）

在侧栏右键菜单或窗格菜单点击「导出会话」支持两种格式：
1. **Markdown 可读归档（`.md`）**：保留清晰的时间、模型名、用户提问、助手完整正文、关键工具调用摘要与产物路径，适合复盘存档或转贴文档。
2. **JSON 源事件归档（`.json`）**：完整保留源端事件序列与元数据，供精确离线审计与故障复现；大型外部二进制图片保持引用而不把单文件撑爆为数百 MB Base64。

---

## 5. 人话错误表达与自愈规范（Human-Centered Error & Recovery UX）

> **反 Astra 投毒核心铁律**：内部协议名、HTTP 状态码、RPC 方法路径、堆栈追踪与哈希值属于开发者诊断日志（`console.debug` / 服务端日志），**永远不允许直接作为面向用户的主错误文案！**

### 5.1 错误分级与展示位置规则

| 故障场景 | 严禁的错误做法（Anti-Pattern） | 必须遵守的规范行为（MUST） |
| :--- | :--- | :--- |
| **后台目录/状态单次轮询超时或闪断** | 顶部弹出常驻红条 `transport failure for /api/hapi/catalog: HTTP 502` | **默认静默后台退避重试**；保留当前已加载的全部有效侧栏目录、聊天正文与草稿；仅当持续断连超过阈值时以克制的离线连接指示器提示“连接恢复中”，一旦重连成功**自动立即消失**。 |
| **远端某一台机器（如 Windows）关机或休眠** | 整个工作区报错或清空该机器会话 | 本机与其他在线机器完全正常使用；仅将该离线机器的会话标记为 `离线`（可继续阅读已缓存历史），顶部不挂全局红条。 |
| **用户主动点击动作失败（发送/保存/新建/导出）** | 弹英文异常 `RpcError: HISTORY_INCOMPLETE` 或 `Operation invalid` | **就地（Inline）在触发该动作的输入框或弹窗旁**用清晰中文说明：**① 发生了什么影响**（如“消息尚未发出，草稿已为你保留”）+ **② 下一步怎么做**（如“请检查源机器连接后点击重试”）。 |
| **引擎鉴权过期或额度耗尽** | 只报 `Process exited with code 1` | 精确识别并提示具体恢复动作（如“Antigravity 登录凭据已过期，请在源机器终端执行 `agy auth login` 后重试”或“当前模型配额已达上限，请切换其他模型继续”）。 |

### 5.2 标准错误转译映射表（`error-policy.ts`）

客户端错误转译层 **必须（MUST）** 将所有已知底层错误码映射为可理解、可行动的双语文案：

- `HISTORY_UNAVAILABLE` → *“暂无法读取该会话的本地历史文件，请确认源机器在线且日志目录可访问。”*
- `HISTORY_INCOMPLETE` → *“会话正在写入最新内容，稍后将自动同步完整记录。”*
- `HISTORY_TOO_LARGE` → *“该会话原始日志体积超出单次传输上限，建议在终端中归档或开启新会话继续。”*
- `ANTIGRAVITY_CLOSED` / 进程异常退出 → *“Antigravity 后台会话进程已断开，重新发送消息将自动拉起恢复。”*
- 写锁/会话占用冲突 → *“该会话当前正由另一个终端进程写入，请等待当前回合结束后再试。”*

### 5.3 临时提示生命周期闭环（Auto-Clearing Rule — MUST）

每一个面向用户的临时状态条（如「连接中断」「继续上次阅读 ↑」「正在准备图片」）在编写代码时 **必须同时写明其自动消失条件**：
- 网络恢复正常响应 → 连接异常提示**立即自动移除**（绝不允许逼用户手动点关闭才消失）；
- 读者已滚动到达目标阅读水位 →「继续上次阅读」浮标**立即消失**；
- 窗格 A 的局部状态**严禁**窜到窗格 B 显示或被窗格 B 的事件误清。

---

## 6. 验收准则（Acceptance Criteria）

- [ ] **AC-08-1**：模拟单次 `hhpi/catalog` 网络超时后恢复，页面不出现顶部常驻技术错误红条，已打开正文与输入框草稿完好无损。
- [ ] **AC-08-2**：触发已知源端错误码（`HISTORY_UNAVAILABLE`、离线发送、进程退出）时，中文界面 100% 展示自然、带恢复指引的中文提示，零原始 URL、零堆栈泄露。
- [ ] **AC-08-3**：导出 Markdown 与 JSON 均生成结构合法、内容完整的下载文件；账号内分享链接在同一登录账号新标签页打开可精确定位目标会话与回合，未登录访客无法越权读取。
