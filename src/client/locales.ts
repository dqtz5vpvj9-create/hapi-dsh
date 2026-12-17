import type { PaneOpenFailure } from './catalog-readiness.ts'

export const en = {
    timelineLabel: 'Turn timeline', timelineTurn: 'Turn {n}', timelinePosition: 'Turn {current}/{total}',
    timelineTools: '✦ {n} tool calls', timelineLatest: 'Latest', timelineSeekError: 'Could not reach this position. Select a turn to try again.',
    activityCancelled: 'Background cancelled', activityQuota: 'Quota exhausted', activityInterrupted: 'Background stopped',
    completedResult: 'Completed', latestResult: 'Latest completed result',
    sourceDisconnected: 'Disconnected. You can send messages once reconnected.',
    sourceStateView: 'Connection status', sourceStateHelp: 'See whether this machine is connected to the Agent and whether messages were delivered.', sourceStateUnavailable: 'Connection status is unavailable.', sourceHub: 'Connected machine', sourceSession: 'Linked conversation', sourceThread: 'Conversation thread', sourceExecution: 'Activity status',
    paneSourceOwnerMissing: 'The service ({host}) is not connected to the machine for this conversation.', paneOriginalMachine: 'Machine: {machine}.',
    originalConversation: 'Conversation', technicalDetails: 'Technical details',
    sourceLoading: 'Opening conversation…',
    sourceNotFound: 'This conversation could not be found. Check that its machine is connected and retry.',
    sourceRemoved: 'This conversation was removed.',
    sourceDenied: 'Your account does not have access to this conversation. Check your permissions and retry.',
    sourceTransport: 'Could not reach the machine. Try again when it reconnects.',
    sourceNotReady: 'The connection is still starting. Select Retry to continue opening the conversation.',
    sourceNotConnected: 'The machine for this conversation is disconnected. Reopen it when the machine is online.',
    sourceAmbiguous: 'More than one connection has the same name. Refresh the conversation list and choose again.',
    sourceIdentityMismatch: 'The conversation location has changed. Reopen it from the sidebar.',
    sourceResolveFailed: 'Could not load this conversation. Retry or check the technical details.',
    sidebarOptions: 'List options', floatActiveSessions: 'Group connected sessions above folders', activeSessionsOnly: 'Active sessions only', sessionPreviewLimit: 'Sessions per folder preview',
    pinnedGroup: 'Pinned', inProgressGroup: 'In progress', activeGroup: 'Active', pendingGroup: 'Pending', idleGroup: 'Idle connections', showMoreSessions: 'Show more sessions', showFewerSessions: 'Show fewer sessions',
    today: 'Today', yesterday: 'Yesterday', dateRange: 'Date range', dateFrom: 'From date', dateThrough: 'Through date', clearDateRange: 'Clear date range',
    openSearch: 'Search conversations', clearSearch: 'Clear search', closeDateRange: 'Close date range', previousMonth: 'Previous month', nextMonth: 'Next month',
    pickStartDate: 'Choose a start date', pickEndDate: 'Choose an end date', sessionActivityDate: 'Conversation activity',
    mobileStatusMode: 'Mobile row status', standardStatus: 'Standard', detailedStatus: 'Detailed',
    timeJustNow: 'Now', timeMinutesAgo: '{n}m ago', timeHoursAgo: '{n}h ago', timeDaysAgo: '{n}d ago',
    fastServiceTier: 'Fast service tier', todoProgress: 'Tasks: {completed}/{total}', pendingRequestCount: '{n} pending requests', backgroundTaskCount: '{n} background tasks', scheduledMessageCount: '{n} scheduled messages',
    firstTask: 'First task', firstTaskOptional: 'Optional — create an empty session, or describe the first task.', firstTaskAttachments: 'Task attachments', removeTaskAttachment: 'Remove', firstTaskConfirmed: 'The first task has started.', firstTaskPending: 'Conversation created. Sending the first task…', retryFirstTask: 'Resend the first task',
    browsePath: 'Browse path', parentDirectory: 'Parent folder', showHiddenFiles: 'Hidden folders', filterDirectories: 'Filter folders', showMoreDirectories: 'Show more folders', chooseDirectory: 'Use this folder', directoryOutsideRoots: 'This folder is outside the area this machine allows you to access.', worktreeDirectoryMissing: 'A worktree requires an existing project folder.', confirmCreateDirectory: 'This folder does not exist. Select Create again to create it.', directoryUnconfirmed: 'Could not check whether the folder exists. Check the connection and retry.',
    sourceDownload: 'Download file', sourceDownloading: 'Downloading…', sourcePathHelp: 'This file is on another machine. Download it to open it here.',
    sourceEngines: 'Available agents', sourceCreateHelp: 'Start a conversation on the selected machine.',
    sourceCustomModel: 'Enter a custom model ID', sourceModelPreset: 'HAPI preset', sourceModelVariant: 'Model reasoning variant',
    sourceCursorChooseVariant: 'Choose an exact model variant', sourceCursorSelectionRequired: 'Choose a variant for this Cursor model before creating the session.',
    sourceCursorSelectionUnavailable: 'This model is no longer available on this machine. Choose another model or refresh the list.',
    sourceStartingMode: 'Start control', sourceStartRemote: 'Remote control', sourceStartPty: 'Local terminal', sourceEngineUnavailable: 'This Agent is unavailable on this machine.',
    sourceCreationHistory: 'Creation history', sourceCreationUnknown: 'Checking whether the previous request created a conversation. Wait or refresh the list.',
    sourceForkUnavailable: 'This conversation cannot be forked.',
    sourceRejected: 'The setting did not change',
    sourceStatus: 'Machine connection', sourceLocallyControlled: 'This conversation is running in a local terminal. Switch to remote control to send messages here.', sourceReconnecting: 'Reconnecting to the machine…', sourceReadOnly: 'This conversation is read-only', sourceControlled: 'Local control', takeRemoteControl: 'Switch to remote control', sourceSettings: 'Conversation settings', sourceUnreportedValue: 'Default', sourceCopilotMode: 'Copilot agent mode', sourceApplied: 'Setting applied', sourceSubmitted: 'Applying setting…', sourceUnknown: 'The setting has not been confirmed. Refresh status to check.', sourceSettingCheck: 'Refresh status', sourceCollaboration: 'Collaboration mode', sourceServiceTier: 'Service tier',
    pluginViews: 'Plugin views', pluginViewsBeside: 'Plugin views in a new pane', openInWorkspacePane: 'Open in workspace pane',
    nativeHistory: 'Conversation history and accounts', sessionTools: 'Session tools', machines: 'Machines', online: 'Online',
    projectFiles: 'Project files', terminal: 'Terminal', closeFiles: 'Close file browser',
    closeUnsavedDocument: 'This document has unsaved changes. Close its view? Its draft stays in this browser until you save or reset it.',
    previousQuestion: 'Previous question', nextQuestion: 'Next question', skipQuestion: 'Skip', otherOption: 'None of the above', requiredAnswer: 'Answer this question before continuing.',
    confirmNativeUrl: 'Confirm the request before opening the link.', popupBlocked: 'Your browser blocked the link. Allow this popup, then submit again.',
    tokenUsage: 'Token usage', tokenBudget: 'Token budget', windowList: 'Switch window', openConversation: 'Open conversation', newPane: 'New pane', moveToNewWindow: 'Move to a new window', backToWorkspace: 'Back to workspace',
    groupingMode: 'Group conversations', recent: 'Recent', folders: 'Folders', all: 'All', attention: 'Needs attention', unread: 'Unread', markRead: 'Mark as read', markUnread: 'Mark as unread', markAllRead: 'Mark all read',
    waitingPermission: 'Waiting for approval', waitingInput: 'Waiting for input', background: 'Background tasks', activityError: 'Execution error', compacting: 'Compacting context', offline: 'Offline',
    unknownFolder: 'No directory', subagents: 'Subagents', folderUp: 'Move folder up', folderDown: 'Move folder down', newHere: 'New session here', copyDirectory: 'Copy directory',
    allChats: 'All conversations', backToConversations: 'Back to conversations', search: 'Search title, folder, or machine…', allEngines: 'All engines', allMachines: 'All machines',
    sessions: 'conversations', noSessions: 'No conversations match this view.', loading: 'Loading conversations…', refresh: 'Refresh',
    newSession: 'New conversation', splitHorizontal: 'Split left / right', splitVertical: 'Split top / bottom', newWindow: 'New window',
    closePane: 'Close pane', closeWindow: 'Close window', restoreWindow: 'Restore closed window', renameWindow: 'Rename window', keepOpen: 'Keep open', previewTabHint: 'Preview tab · Double-click or send a message to keep open',
    zoom: 'Zoom pane', unzoom: 'Show all panes', shortcuts: 'Workspace shortcuts', window: 'Window', pane: 'Pane',
    chooseSession: 'Choose a conversation from the sidebar', emptyHelp: 'Open any machine or engine here, or split this pane to work side by side.',
    openFailed: 'This conversation could not be opened.', retry: 'Retry', dismiss: 'Dismiss', local: 'Saved on this browser',
    saving: 'Saving workspace…', saved: 'Workspace saved', failed: 'Workspace could not be saved',
    running: 'Running', idle: 'Idle', rename: 'Rename', archive: 'Archive', unarchive: 'Unarchive', archived: 'Archived',
    showArchived: 'Show archived conversations', pin: 'Pin', unpin: 'Unpin', fork: 'Fork conversation', copyId: 'Copy session ID',
    openCurrent: 'Open in current pane', openNewWindow: 'Open in new window', openBelow: 'Open below this pane', copySourceId: 'Copy HAPI session ID', copyNativeId: 'Copy original session ID', copyDisplayId: 'Copy DSH conversation ID',
    nativeIdUnavailable: 'The original session ID is not available yet.', pinProject: 'Pin to project', unpinProject: 'Unpin from project', pinGlobal: 'Pin globally', unpinGlobal: 'Unpin globally',
    restartSession: 'Restart conversation', deleteSession: 'Delete conversation', exportSession: 'Export conversation', migrateSession: 'Migrate Codex home', editSummary: 'Edit summary',
    openBeside: 'Open beside this pane', actions: 'Conversation actions', moveTo: 'Move pane to window', cancel: 'Cancel', save: 'Save',
    resize: 'Resize split', resizeHelp: 'Drag or use arrow keys to resize.', prefix: 'Prefix: Ctrl B', prefixReady: 'Ctrl B · waiting for key',
    shortcutHint: 'Press Ctrl B, then a key. Escape cancels.', name: 'Name', showSidebar: 'Show all conversations',
    unsaved: 'Workspace changes could not be saved', previousWindow: 'Previous window', nextWindow: 'Next window',
    nextPane: 'Next pane', focusDirection: 'Focus pane in direction', windowNumber: 'Select window 1–9', closeHelp: 'Closing a pane releases its view. Execution keeps running.',
    machine: 'Machine', engine: 'Engine', copyFailed: 'Copy failed', selected: 'Selected', more: 'More',
    nativeRequests: 'Pending requests', nativeDelivery: 'Message delivery', awaitingConfirmation: 'Sent; waiting for source receipt…',
    approve: 'Approve', deny: 'Deny', approveSession: 'Approve for this session', abort: 'Abort', submit: 'Submit answer',
    steer: 'Send as steering', cancelQueued: 'Cancel queued message', retryDelivery: 'Retry delivery', answer: 'Your answer',
    nativeStatus: 'Codex connection', acknowledged: 'Sent. Waiting for a response…',
    nativeReconnecting: 'Codex is not connected. Your draft is preserved.', nativeResumeToSend: 'Resume this Codex conversation to send messages.', nativeReadOnly: 'This Codex conversation is read-only.',
    layoutConflict: 'Concurrent layout changes need a choice. Both layouts are preserved.', retryLayoutSync: 'Retry layout sync', restoreBrowserLayout: 'Restore previous browser layout', keepLocal: 'Keep this layout', useServer: 'Use server layout', nativeNew: 'New Codex session', directory: 'Working directory',
    codexHome: 'Codex home', launchAccount: 'Codex account', launchKeyProfile: 'Codex key profile', model: 'Model', reasoning: 'Reasoning effort', defaultOption: 'Default', machineOffline: 'Offline',
    nativeCreateHelp: 'Start a Codex conversation on a connected machine.', create: 'Create', noMachines: 'No machines are connected.',
    workingTree: 'New Git worktree', worktreeName: 'Worktree name', created: 'Session created', resume: 'Resume conversation',
    nativeForkUnavailable: 'This machine does not support conversation forks',
    hostTools: 'Machine tools', hostSettings: 'Machine settings', hostSettingsHelp: 'Open settings for this machine.', conversation: 'Conversation',
    nativeSettings: 'Conversation settings', nativeModel: 'Codex model', nativeReasoning: 'Codex reasoning effort', nativePermission: 'Codex permissions',
    nativeCollaboration: 'Codex collaboration mode', nativeServiceTier: 'Codex service tier', sourceUnreported: 'Default', modelDefault: 'Model default',
    permission: 'Permissions', permissionDefault: 'Request approval', permissionReadOnly: 'Read only', permissionYolo: 'Full access',
    collaboration: 'Mode', collaborationDefault: 'Default', collaborationPlan: 'Plan', serviceTier: 'Service tier',
    settingUnknown: 'The change is still unconfirmed. Refresh status before changing it again.', checkNativeResult: 'Refresh status',
    openFork: 'Open forked conversation', reconcileFork: 'Refresh fork status', closeForkIntent: 'Cancel this operation', forkRecovery: 'Recovery options',
    forkDuplicateHelp: 'The previous fork is still unconfirmed. Trying again may create two forks.',
    forkDuplicateAccept: 'I understand that this may create a duplicate fork', forkDuplicate: 'Create another fork',
    forkBoundaryHelp: 'Create a fork from this message.',
    forkLatestHelp: 'Create a fork from the latest message.',
    dshCreateHelp: 'Start a DSH conversation.', primaryHost: 'Current machine', hostDefaultDirectory: 'Default working directory', directoryRequired: 'Enter a working directory on this machine.',
    browseDirectory: 'Browse directories', homeDirectory: 'Home', newDirectory: 'New directory', showHidden: 'Show hidden directories',
    directoryTruncated: 'This directory listing is truncated. Enter an exact path to reach an omitted directory.', namedSessionRetry: 'Retry uses the same named blank session and directory.',
    nativeCreationHistory: 'Creation history', openCreatedSession: 'Open created session', reconcileCreation: 'Refresh creation status',
    nativePlan: 'Codex plan', implementPlan: 'Implement plan', planSubmitting: 'Sending the implementation request…',
    planSubmitted: 'Codex accepted the implementation request.', planQueued: 'Implementation has been queued.',
    planInvoked: 'Codex started the implementation turn. Follow its progress in the conversation.',
    planUnknown: 'Implementation is still unconfirmed. Refresh to check progress.', planRejected: 'Codex rejected this implementation request.',
    untitledConversation: 'Untitled conversation', paneCount: '{n} panes', statusFilter: 'Status',
    paneActions: 'Pane actions', windowActions: 'Window actions', paneDrag: 'Drag pane',
    composerMore: 'More input controls', composerTools: 'Conversation tools',
    nativeResumeHint: 'Disconnected. Messages you send are queued and delivered after reconnecting.',
    errorSummary: 'The action could not be completed.', readableMachineFallback: 'Unknown machine',
} as const

export const zh: Record<keyof typeof en, string> = {
    timelineLabel: '回合时间轴', timelineTurn: '回合 {n}', timelinePosition: '回合 {current}/{total}',
    timelineTools: '✦ {n} 次工具调用', timelineLatest: '回到最新', timelineSeekError: '未能跳转到该位置，请重新选择回合。',
    activityCancelled: '后台已取消', activityQuota: '额度用尽', activityInterrupted: '后台中断',
    completedResult: '已完成', latestResult: '最新完成的结果',
    sourceDisconnected: '连接已断开，恢复后即可发送消息。',
    sourceStateView: '连接状态', sourceStateHelp: '显示当前机器与 Agent 的连接及消息投递状态。', sourceStateUnavailable: '暂无连接状态信息。', sourceHub: '所属节点', sourceSession: '关联会话', sourceThread: '会话线程', sourceExecution: '运行状态',
    paneSourceOwnerMissing: '当前服务（{host}）未连接该会话所在的机器。', paneOriginalMachine: '所属机器：{machine}。',
    originalConversation: '会话', technicalDetails: '技术详情',
    sourceLoading: '正在打开会话，请稍候…',
    sourceNotFound: '未找到这个会话，请确认所在机器已连接后重试。',
    sourceRemoved: '这个会话已被删除或移除。',
    sourceDenied: '当前账号无权访问这个会话，请检查权限后重试。',
    sourceTransport: '暂时无法连接到所在机器，网络恢复后可重试。',
    sourceNotReady: '正在准备会话连接，请点击重试继续打开。',
    sourceNotConnected: '该会话所在的机器当前未连接，上线后即可重新打开。',
    sourceAmbiguous: '检测到多个同名连接，请刷新会话列表后重新选择。',
    sourceIdentityMismatch: '会话归属信息已变更，请从左侧列表重新打开。',
    sourceResolveFailed: '暂时无法加载这个会话，请重试或查看技术详情。',
    sidebarOptions: '列表选项', floatActiveSessions: '连接中的会话在目录上方分组', activeSessionsOnly: '仅显示活跃会话', sessionPreviewLimit: '每个目录的预览会话数',
    pinnedGroup: '置顶', inProgressGroup: '进行中', activeGroup: '活跃', pendingGroup: '待处理', idleGroup: '空闲连接', showMoreSessions: '显示更多会话', showFewerSessions: '收起部分会话',
    today: '今天', yesterday: '昨天', dateRange: '日期范围', dateFrom: '开始日期', dateThrough: '结束日期', clearDateRange: '清空日期范围',
    openSearch: '搜索会话', clearSearch: '清空搜索', closeDateRange: '关闭日期范围', previousMonth: '上个月', nextMonth: '下个月',
    pickStartDate: '选择开始日期', pickEndDate: '选择结束日期', sessionActivityDate: '有会话活动',
    mobileStatusMode: '移动端行状态', standardStatus: '标准', detailedStatus: '详细',
    timeJustNow: '刚刚', timeMinutesAgo: '{n} 分钟前', timeHoursAgo: '{n} 小时前', timeDaysAgo: '{n} 天前',
    fastServiceTier: '快速服务', todoProgress: '任务：{completed}/{total}', pendingRequestCount: '{n} 个待处理请求', backgroundTaskCount: '{n} 个后台任务', scheduledMessageCount: '{n} 条定时消息',
    firstTask: '首条任务', firstTaskOptional: '可选：创建空白会话，或在此描述首条任务。', firstTaskAttachments: '任务附件', removeTaskAttachment: '移除', firstTaskConfirmed: '已开始执行首条任务。', firstTaskPending: '会话已创建，正在发送首条任务…', retryFirstTask: '重新发送首条任务',
    browsePath: '浏览路径', parentDirectory: '上级目录', showHiddenFiles: '隐藏目录', filterDirectories: '筛选目录', showMoreDirectories: '显示更多目录', chooseDirectory: '使用此目录', directoryOutsideRoots: '所选目录超出当前机器允许访问的范围。', worktreeDirectoryMissing: '创建工作树需要一个已经存在的项目目录。', confirmCreateDirectory: '该目录尚不存在，再次点击「创建」将自动新建此目录。', directoryUnconfirmed: '暂时无法确认目录是否存在，请检查连接后重试。',
    sourceDownload: '下载文件', sourceDownloading: '正在下载…', sourcePathHelp: '此文件位于远端机器上，下载后可在本地打开。',
    sourceEngines: '可用 Agent', sourceCreateHelp: '在所选机器上新建对话。',
    sourceCustomModel: '输入自定义模型 ID', sourceModelPreset: 'HAPI 预设', sourceModelVariant: '模型推理变体',
    sourceCursorChooseVariant: '请选择精确的模型变体', sourceCursorSelectionRequired: '请为这个 Cursor 模型选择变体，再创建会话。',
    sourceCursorSelectionUnavailable: '当前机器已无此模型，请切换其他模型或刷新列表。',
    sourceStartingMode: '启动控制方式', sourceStartRemote: '远程控制', sourceStartPty: '本地终端', sourceEngineUnavailable: '当前机器暂不支持该 Agent。',
    sourceCreationHistory: '新建记录', sourceCreationUnknown: '正在确认上次新建请求的结果，请稍候或刷新列表。',
    sourceForkUnavailable: '当前会话暂不支持创建分支。',
    sourceRejected: '设置修改未生效',
    sourceStatus: '机器连接', sourceLocallyControlled: '该会话正在本地终端中运行，切换为远程控制后即可在此发送消息。', sourceReconnecting: '正在重新连接机器…', sourceReadOnly: '当前会话为只读模式', sourceControlled: '本地控制', takeRemoteControl: '切换到远程控制', sourceSettings: '会话设置', sourceUnreportedValue: '默认', sourceCopilotMode: 'Copilot 代理模式', sourceApplied: '设置已生效', sourceSubmitted: '正在应用设置…', sourceUnknown: '暂未确认设置结果，请点击刷新状态', sourceSettingCheck: '刷新状态', sourceCollaboration: '协作模式', sourceServiceTier: '服务级别',
    pluginViews: '插件视图', pluginViewsBeside: '在新窗格打开插件视图', openInWorkspacePane: '在工作区窗格中打开',
    nativeHistory: '历史会话与账号', sessionTools: '会话工具', machines: '机器', online: '在线',
    projectFiles: '项目文件', terminal: '终端', closeFiles: '关闭文件浏览器',
    closeUnsavedDocument: '文档有未保存的改动。关闭视图吗？草稿会保留在此浏览器中，直到保存或重置。',
    previousQuestion: '上一题', nextQuestion: '下一题', skipQuestion: '跳过', otherOption: '以上均不符合', requiredAnswer: '请先回答当前问题。',
    confirmNativeUrl: '请先确认此请求，再打开链接。', popupBlocked: '浏览器阻止了链接弹窗。允许此弹窗后请重新提交。',
    tokenUsage: 'Token 用量', tokenBudget: 'Token 预算', windowList: '切换窗口', openConversation: '打开聊天', newPane: '新窗格', moveToNewWindow: '移动到新窗口', backToWorkspace: '返回工作区',
    groupingMode: '会话分组方式', recent: '时间', folders: '目录', all: '全部', attention: '需要处理', unread: '未读', markRead: '标记已读', markUnread: '标记未读', markAllRead: '全部已读',
    waitingPermission: '等待批准', waitingInput: '等待回答', background: '后台任务', activityError: '执行异常', compacting: '压缩上下文', offline: '离线',
    unknownFolder: '无目录', subagents: '子会话', folderUp: '目录上移', folderDown: '目录下移', newHere: '在此新建会话', copyDirectory: '复制目录',
    allChats: '全部聊天', backToConversations: '返回会话列表', search: '搜索标题、目录或机器…', allEngines: '全部引擎', allMachines: '全部机器',
    sessions: '会话', noSessions: '没有符合当前条件的会话。', loading: '正在载入会话…', refresh: '刷新',
    newSession: '新建聊天', splitHorizontal: '左右分屏', splitVertical: '上下分屏', newWindow: '新建窗口',
    closePane: '关闭窗格', closeWindow: '关闭窗口', restoreWindow: '恢复已关闭窗口', renameWindow: '重命名窗口', keepOpen: '保持打开', previewTabHint: '预览标签 · 双击标签或发送消息后固定保持打开',
    zoom: '放大窗格', unzoom: '显示全部窗格', shortcuts: '工作区快捷键', window: '窗口', pane: '窗格',
    chooseSession: '从侧边栏选择聊天', emptyHelp: '在这里打开任意机器和引擎的会话，或通过分屏并排工作。',
    openFailed: '无法打开这个会话。', retry: '重试', dismiss: '关闭提示', local: '已保存在此浏览器',
    saving: '正在保存工作区…', saved: '工作区已保存', failed: '工作区保存失败',
    running: '运行中', idle: '空闲', rename: '重命名', archive: '归档', unarchive: '取消归档', archived: '已归档',
    showArchived: '显示已归档会话', pin: '置顶', unpin: '取消置顶', fork: '分支会话', copyId: '复制会话 ID',
    openCurrent: '在当前窗格打开', openNewWindow: '在新窗口打开', openBelow: '在下方打开', copySourceId: '复制 HAPI 会话 ID', copyNativeId: '复制原始会话 ID', copyDisplayId: '复制 DSH 会话 ID',
    nativeIdUnavailable: '原始会话 ID 尚不可用。', pinProject: '在项目内置顶', unpinProject: '取消项目置顶', pinGlobal: '全局置顶', unpinGlobal: '取消全局置顶',
    restartSession: '重启会话', deleteSession: '删除会话', exportSession: '导出会话', migrateSession: '迁移 Codex home', editSummary: '编辑摘要',
    openBeside: '分屏打开', actions: '会话操作', moveTo: '移动窗格到窗口', cancel: '取消', save: '保存',
    resize: '调整分屏大小', resizeHelp: '拖动或使用方向键调整大小。', prefix: '前缀键：Ctrl B', prefixReady: 'Ctrl B · 等待按键',
    shortcutHint: '按 Ctrl B 后再按快捷键。Escape 取消。', name: '名称', showSidebar: '展开全部聊天',
    unsaved: '无法保存工作区改动', previousWindow: '上一个窗口', nextWindow: '下一个窗口',
    nextPane: '下一个窗格', focusDirection: '按方向切换窗格', windowNumber: '切换到窗口 1–9', closeHelp: '关闭窗格只释放视图，会话会继续运行。',
    machine: '机器', engine: '引擎', copyFailed: '复制失败', selected: '已选择', more: '更多',
    nativeRequests: '待处理请求', nativeDelivery: '消息发送', awaitingConfirmation: '已发送，等待源机回执…',
    approve: '批准', deny: '拒绝', approveSession: '在此会话中批准', abort: '中止', submit: '提交答案',
    steer: '作为引导发送', cancelQueued: '取消排队消息', retryDelivery: '重试投递', answer: '你的回答',
    nativeStatus: 'Codex 连接', acknowledged: '已发送，正在等待响应…',
    nativeReconnecting: 'Codex 尚未连接，草稿已保留。', nativeResumeToSend: '恢复此 Codex 会话后即可发送消息。', nativeReadOnly: '此 Codex 会话为只读模式。',
    layoutConflict: '两端的布局改动无法自动合并，两个布局均已保留。', retryLayoutSync: '重试布局同步', restoreBrowserLayout: '恢复此浏览器上次的布局', keepLocal: '保留此布局', useServer: '使用服务端布局', nativeNew: '新建 Codex 会话', directory: '工作目录',
    codexHome: 'Codex home', launchAccount: 'Codex 账号', launchKeyProfile: 'Codex 密钥配置', model: '模型', reasoning: '推理强度', defaultOption: '默认', machineOffline: '离线',
    nativeCreateHelp: '在已连接的机器上新建 Codex 会话。', create: '创建', noMachines: '暂无已连接的机器。',
    workingTree: '新建 Git worktree', worktreeName: 'Worktree 名称', created: '会话已创建', resume: '恢复会话',
    nativeForkUnavailable: '当前机器暂不支持分支会话',
    hostTools: '机器工具', hostSettings: '机器设置', hostSettingsHelp: '打开这台机器的设置面板。', conversation: '聊天',
    nativeSettings: '会话设置', nativeModel: 'Codex 模型', nativeReasoning: 'Codex 推理强度', nativePermission: 'Codex 权限',
    nativeCollaboration: 'Codex 协作模式', nativeServiceTier: 'Codex 服务级别', sourceUnreported: '默认', modelDefault: '模型默认值',
    permission: '权限', permissionDefault: '请求批准', permissionReadOnly: '只读', permissionYolo: '完全访问',
    collaboration: '模式', collaborationDefault: '默认', collaborationPlan: '计划', serviceTier: '服务级别',
    settingUnknown: '设置修改尚未确认生效，请先刷新状态。', checkNativeResult: '刷新状态',
    openFork: '打开分支会话', reconcileFork: '刷新分支状态', closeForkIntent: '取消此次操作', forkRecovery: '恢复选项',
    forkDuplicateHelp: '上次创建分支的请求尚未确认结果，重新发起可能会生成两个分支会话。',
    forkDuplicateAccept: '已知晓可能生成重复分支', forkDuplicate: '重新创建分支',
    forkBoundaryHelp: '从这条消息处创建新分支会话。',
    forkLatestHelp: '从最新消息处创建新分支会话。',
    dshCreateHelp: '新建 DSH 会话。', primaryHost: '当前机器', hostDefaultDirectory: '默认工作目录', directoryRequired: '请填写这台机器上的工作目录。',
    browseDirectory: '浏览目录', homeDirectory: '主目录', newDirectory: '新建目录', showHidden: '显示隐藏目录',
    directoryTruncated: '目录列表已截断。可以输入准确路径进入未列出的目录。', namedSessionRetry: '重试会使用同一个具名空白会话和目录。',
    nativeCreationHistory: '新建记录', openCreatedSession: '打开已创建的会话', reconcileCreation: '刷新创建状态',
    nativePlan: 'Codex 计划', implementPlan: '实施计划', planSubmitting: '正在提交实施请求…',
    planSubmitted: 'Codex 已接受实施请求。', planQueued: '实施请求已加入队列。',
    planInvoked: 'Codex 已开始实施回合，请在聊天中查看执行进度。',
    planUnknown: '暂未确认实施请求是否已启动，请刷新查看会话进展。', planRejected: 'Codex 拒绝了此次实施请求。',
    untitledConversation: '未命名会话', paneCount: '{n} 个窗格', statusFilter: '状态',
    paneActions: '窗格操作', windowActions: '窗口操作', paneDrag: '拖动窗格',
    composerMore: '更多输入控件', composerTools: '会话工具',
    nativeResumeHint: '连接已断开；你发送的消息会自动排队保存，重连后继续执行。',
    errorSummary: '操作未能完成。', readableMachineFallback: '未知机器',
}

/** The pane renders the current language even when its failed lease predates a locale change. */
export const zhPaneOpenFailure: Record<PaneOpenFailure, string> = {
    'address-invalid': '保存的会话地址无效。请从侧边栏选择会话，或关闭此窗格。',
    'host-offline': '会话所在的机器尚未连接。连接恢复后，此窗格会自动打开。',
    'catalog-loading': '正在加载会话列表。找到会话后，此窗格会自动打开。',
    'source-offline': '暂时无法连接会话的所在机器。连接恢复后，此窗格会自动打开。',
    'source-archived': '原会话已归档。请先取消归档，再重试。',
    'session-archived': '这个会话已归档。请先取消归档，再重试。',
    'source-not-found': '所在机器的列表中找不到这个会话。请从侧边栏重新选择会话，或关闭此窗格。',
    'source-hub-changed': '会话所在的机器已变更，请从侧边栏重新打开。',
    'session-not-listed': '机器的会话列表中已找不到这个会话。请选择其他会话，或关闭此窗格。',
    'binding-denied': '当前账号没有访问此会话的权限。请确认权限后重试。',
    'binding-failed': '当前无法连接到该会话，请点击重试。如果仍无法连接，请确认所在机器在线，或从侧边栏重新打开会话。',
    'resource-migration-required': '请先恢复这个文件或终端的原始地址，再重新打开窗格。',
    'source-reference-incomplete': '会话地址不完整，请从侧边栏重新打开。',
}

export type WorkspaceKey = keyof typeof en
export type WorkspaceTranslate = (key: WorkspaceKey, params?: Record<string, unknown>) => string

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
    interface LocaleNamespaceMap { hapiWorkspace: WorkspaceKey }
}

/**
 * User-facing labels for engine, host and model values. Internal projection
 * identifiers (`hapi-observed`, `hapi-codex-native`, provider tuples, bare
 * UUIDs) never reach the sidebar, window tabs or the source header verbatim.
 */
const INTERNAL_NAMES: Record<string, string> = {
    dsh: 'DSH', codex: 'Codex', claude: 'Claude', gemini: 'Gemini', cursor: 'Cursor', copilot: 'Copilot',
    opencode: 'OpenCode', antigravity: 'Antigravity', pi: 'Pi', hermes: 'Hermes',
    hapi: 'HAPI', 'hapi-observed': 'HAPI', 'hapi-codex-native': 'Codex',
    'hapi-dsh-runner': 'HAPI', 'hapi-runner': 'HAPI', 'hapi-presets': 'HAPI presets',
    'hapi-codex': 'Codex', 'codex-native': 'Codex', 'dsh-native': 'DSH',
}
const INTERNAL_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:hapi|host|machine|session|native|dsh)-(?:observed|codex-native|runner|dsh-runner)(?:[-:][\w-]+)?|[0-9a-f]{24,})$/i

/** A value that is a machine/engine/session identifier rather than a label. */
const INTERNAL_ROUTE = /^(?:(?:hapi-remote|hhpi-route(?:@[^:\s]+)?|hhpi)(?::|%3a)|hapi-(?:\S*%3a|(?:[\w-]+-)?(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})))/i
export function isInternalIdentifier(value: string | null | undefined): boolean {
    const raw = value?.trim()
    return Boolean(raw && (INTERNAL_ID.test(raw) || INTERNAL_ROUTE.test(raw)))
}

/**
 * Engine values are stored as source flavors (`dsh`, `codex`, `hapi-observed`).
 * Return the human name and leave unknown custom flavors capitalized.
 */
export function readableEngine(value: string | null | undefined): string {
    const raw = value?.trim()
    if (!raw) return ''
    const known = INTERNAL_NAMES[raw.toLowerCase()]
    if (known) return known
    const tail = raw.split(/[:/]/).filter(Boolean).at(-1) ?? raw
    const mapped = INTERNAL_NAMES[tail.toLowerCase()]
    if (mapped) return mapped
    return tail.charAt(0).toUpperCase() + tail.slice(1)
}

/** Machine labels fall back to nothing instead of a raw host id. */
export function readableHost(value: string | null | undefined): string {
    const raw = value?.trim()
    if (!raw || isInternalIdentifier(raw)) return ''
    const known = INTERNAL_NAMES[raw.toLowerCase()]
    return known ?? raw
}

function modelName(value: unknown, depth: number): string | null {
    if (depth > 3 || value === null || value === undefined) return null
    if (typeof value === 'string') {
        const text = value.trim()
        return text && !INTERNAL_NAMES[text.toLowerCase()] ? text : null
    }
    if (Array.isArray(value)) {
        for (const item of [...value].reverse()) {
            const found = modelName(item, depth + 1)
            if (found) return found
        }
        return null
    }
    if (typeof value !== 'object') return null
    const record = value as Record<string, unknown>
    for (const key of ['model', 'modelName', 'name', 'label', 'displayName', 'id']) {
        const found = modelName(record[key], depth + 1)
        if (found) return found
    }
    return null
}

/**
 * Some sources serialize the model as a provider tuple. Show the model name,
 * and drop values that are only a provider identifier.
 */
export function readableModel(value: string | null | undefined): string | null {
    const raw = value?.trim()
    if (!raw) return null
    if (raw.startsWith('{') || raw.startsWith('[')) {
        try { return modelName(JSON.parse(raw), 0) } catch { return null }
    }
    const name = raw.replace(/^hapi-(?:observed|codex-native)[:/]/i, '').trim()
    return name && !INTERNAL_NAMES[name.toLowerCase()] ? name : null
}

/** Collapse whitespace and clip at a stable character budget. */
export function stableLabel(value: string | null | undefined, max = 48): string | null {
    const raw = value?.replace(/\s+/g, ' ').trim()
    if (!raw) return null
    return raw.length > max ? `${raw.slice(0, Math.max(1, max - 1)).trimEnd()}…` : raw
}

/** Composer admission copy. Only a genuine read-only projection locks input;
 * a disconnected Codex source stays sendable through the durable submit/resume
 * path and therefore gets a resume hint instead of a read-only claim. */
export interface ComposerAdmission { readonly key: WorkspaceKey; readonly resume: boolean }
export function composerAdmission(input: {
    nativeConnection?: string | null | undefined
    readOnly?: boolean | undefined
    readOnlyReason?: string | null | undefined
}): ComposerAdmission | null {
    if (input.nativeConnection !== undefined && input.nativeConnection !== 'attached') return { key: 'nativeResumeHint', resume: true }
    if (!input.readOnly) return null
    return { key: input.readOnlyReason === 'engine-owned' ? 'sourceLocallyControlled' : 'sourceReadOnly', resume: false }
}

export function browserWorkspaceLanguage(): 'zh-CN' | 'en-US' {
    return globalThis.navigator?.language?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
}
