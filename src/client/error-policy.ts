/**
 * User-visible error policy for the HAPI workspace.
 *
 * Ported from HAPI's reconnecting/notice semantics: background cancellations
 * stay silent, transient transport failures show one delayed notice only if
 * they persist, and authentication or user-operation failures stay explicit.
 * Internal Remote endpoint names never reach the notice text.
 */

export type ClientErrorKind = 'cancel' | 'transient' | 'auth' | 'operation'

const CANCELLED = /was (aborted|cancelled)|gateway\/cancelled|abort(ed)?\b/i
const AUTH = /\b(?:401|403|unauthori[sz]ed|forbidden|credentials?|auth(?:entication|ori[sz]ation)?|(?:invalid|expired|missing|access|refresh|bearer) token|token (?:expired|invalid|required))\b/i
const TRANSIENT = /disconnect|connect(ion)? (failed|lost)|network|fetch failed|failed to fetch|load failed|transport failure|HTTP\s+5\d\d\b|ECONN|socket|reconnect|timed? ?out|timeout/i

function errorField(error: unknown, key: string): unknown {
    if (!error || typeof error !== 'object') return undefined
    try { return Reflect.get(error, key) } catch { return undefined }
}

function errorMessage(error: unknown): string {
    const message = typeof error === 'string' ? error : errorField(error, 'message')
    return typeof message === 'string' ? message : ''
}

/**
 * Classify one client failure by its code and message, not by endpoint name.
 * @param error - rejected client error.
 * @returns policy class for the notice gate.
 */
export function classifyClientError(error: unknown): ClientErrorKind {
    const message = errorMessage(error)
    const code = errorField(error, 'code')
    const operation = errorField(error, 'hapiOperation')
    const text = `${typeof code === 'string' ? code : ''} ${message}`
    if (CANCELLED.test(text) || /The original Runner attention service refused the read \(404\)/i.test(message)) return 'cancel'
    if (AUTH.test(text)) return 'auth'
    if (TRANSIENT.test(text)) return 'transient'
    // Background source reads/recovery are retried by their owners; a single
    // miss must not flash an error while the next attempt is already running.
    if (typeof operation === 'string' && BACKGROUND_OPERATION.test(operation)) return 'transient'
    return 'operation'
}

/** Operations whose failures are retried in the background on the user's behalf. */
const BACKGROUND_OPERATION = /^hapi\/(source(ReadStates|DisplayLease|SessionResolve|History|Display|Machine|Catalog|Companion|Legacy|Window|Attachment)|nativeTerminal|observed|native(?!Settings|Fork))/

/** Background catalog faults belong to connection details, never a raw global notice. */
export function catalogFailureText(error: unknown, language: string): string {
    const chinese = language.startsWith('zh')
    if (classifyClientError(error) === 'auth') return chinese
        ? '会话列表认证失败，请检查登录和访问权限后重试。'
        : 'Conversation list access failed. Check your sign-in and permissions, then retry.'
    return chinese ? '会话目录暂时无法更新，正在自动重试。'
        : 'The conversation list could not update. Retrying automatically.'
}

/** HAPI keeps a reconnect banner off screen for this long before showing it. */
export const TRANSIENT_NOTICE_DELAY_MS = 4_000

/** Remove gateway method wrappers while retaining the backend's explanation. */
export function cleanPaneFailureError(error: unknown): string {
    const message = errorMessage(error)
    return message.trim().replace(/^(?:client api:\s*(?:[\w/-]+ failed:\s*)?|(?:hapi|hhpi)\/[\w/-]+(?:\s+failed)?\s*:\s*)+/i, '').trim()
}

export const missingSourceOwner = /No registered source owns this session identity/i

const messages: readonly (readonly [RegExp, string, string])[] = [
    [/Invalid remote conversation address|^URI malformed$/i, '会话地址无效，请从侧边栏重新打开。', 'Invalid conversation address. Reopen it from the sidebar.'],
    [missingSourceOwner, '当前机器未连接该会话所属的 Agent，请等待机器上线或重新选择会话。', 'This machine is not connected to the Agent for this conversation. Wait for it to reconnect or choose another conversation.'],
    [/The paired source Runner is unavailable|original remote Host is unavailable/i, '所在机器当前离线或连接已断开，请稍后重试。', 'The machine is offline or disconnected. Try again shortly.'],
    [/Cursor ACP is disabled|ACP backend is disabled|service is starting up or currently unavailable|ACP is not ready|ANTIGRAVITY_UNAVAILABLE/i, '当前 Agent 服务正在启动或暂不可用，请稍后重试。', 'The agent service is starting up or temporarily unavailable. Please retry shortly.'],
    [/not found in this backend catalog|conversation could not be found|native session was not found|SESSION_NOT_FOUND/i, '未找到该会话，请刷新会话列表或重新选择。', 'This conversation could not be found. Refresh the list or choose another conversation.'],
    [/Codex rollout file missing/i, '该 Codex 会话记录文件不存在或已被移除。', 'The Codex conversation history file is missing.'],
    [/Authoritative native history is unavailable|Unable to load latest history/i, '暂时无法读取最新会话记录，当前显示已缓存内容。', 'Unable to load the latest conversation history. Showing cached messages.'],
    [/No central Host|not supported by the selected machine|not supported for this conversation/i, '当前机器或会话暂不支持此操作。', 'This action is not supported on this machine or conversation.'],
    [/source control service is not connected|model controls are unavailable/i, '当前会话尚未连接完成，暂时无法读取设置。', 'Conversation connection is not ready to load settings yet.'],
    [/belongs to another Host/i, '该会话位于其他机器上，无法在当前窗口直接打开。', 'This conversation belongs to another machine.'],
    [/QuotaExceeded|IndexedDB|IDBDatabase|localStorage/i, '浏览器本地存储空间不足或不可用，请清理缓存后重试。', 'Browser storage is full or unavailable.'],
    [/\bINTERNAL_ERROR\b|ReferenceError|TypeError|SyntaxError|RangeError/i, '主机服务处理该会话时发生内部异常，已保留本地缓存内容；请点击重试、刷新页面或重启主机服务后恢复。', 'The host hit an internal fault while serving this conversation. Cached content is preserved; retry, reload, or restart the host service to recover.'],
    [/The native transcript is unavailable|HISTORY_UNAVAILABLE/i, '当前会话记录暂不可用，请点击重试或等待主机恢复同步。', 'The conversation history is temporarily unavailable. Retry or wait for the host to finish syncing.'],
    [/TARGET_UNAVAILABLE/, '所在机器或会话暂时不可用，请点击重试。', 'The machine or conversation is temporarily unavailable. Select Retry to try again.'],
    [/This source no longer permits sending|This conversation does not allow sending this message/i, '当前会话暂不支持发送此消息，草稿已保留。', 'Sending is unavailable. Your draft has been saved.'],
    [/The saved-message queue is full/i, '待发送队列已满，已为你保留草稿。', 'The send queue is full. Your draft has been saved.'],
    [/HISTORY_INCOMPLETE|not completed this record/i, '会话记录仍在写入中，请稍候刷新。', 'The conversation history is still being written. Refresh shortly.'],
    [/OUTCOME_UNKNOWN/i, '暂未确认操作结果，请刷新状态。', 'The result is still unconfirmed. Refresh status to check.'],
    [/running prompt is being cancelled|wait for it to finish|ACP_SESSION_BUSY/i, '上一轮正在停止，请稍候片刻再试。', 'The previous turn is still stopping. Try again in a moment.'],
    [/ANTIGRAVITY_UPSTREAM_ERROR/i, '模型服务暂时返回异常，请稍后重试。', 'The model service returned an error. Please retry shortly.'],
    [/Push delivery is not configured|has not provided a Push public key/i, '当前服务器未配置浏览器推送服务。', 'Push notifications are not configured on this server.'],
    [/Source notifications are recovering/i, '消息通知连接正在恢复…', 'Notifications are reconnecting…'],
    [/Source notification access was revoked/i, '消息通知权限已失效，请重新登录。', 'Notification access expired. Please sign in again.'],
    [/CURSOR_UNAVAILABLE/i, '暂时无法跳转到该消息，请刷新后重试。', 'Could not reach this message. Refresh and try again.'],
    [/EXTERNAL_TURN_NOT_CANCELLABLE|running in an external terminal|acp-external-turn/i, '当前回合由外部终端进程运行，无法从网页端停止；请等待该回合结束或在外部终端中断。', 'This turn is running in an external terminal and cannot be stopped from here.'],
    [/There is no cancellable native turn/i, '当前没有可停止的运行中回合。', 'There is no active turn to stop.'],
    [/The source running turn is not available for this queued message/i, '当前没有可插队的运行中回合，请稍后重试。', 'There is no active turn available for steering right now.'],
]

export const RETAINED_QUEUE_NOTICE = 'Queue item retained before dispatch'

/** Translate known failures before falling back to the cleaned explanation. */
export function noticeText(error: unknown, language = 'zh'): string {
    const chinese = language.toLowerCase().startsWith('zh')
    if (error === RETAINED_QUEUE_NOTICE) return chinese
        ? '消息未发送，原文已保留在队列中，可重试。'
        : 'Message not sent. The original is still in the queue. Edit it or retry.'
    const stripped = cleanPaneFailureError(error).replace(/(?:\s*\([A-Z0-9_/-]{3,}\))+(?=[.!。]?\s*$)/, '').trim()
    const code = errorField(error, 'code')
    const sourceCode = errorField(errorField(error, 'details'), 'sourceCode')
    const facts = [stripped, errorMessage(error).trim(), typeof code === 'string' ? code : '', typeof sourceCode === 'string' ? sourceCode : '']
    for (const [pattern, zh, en] of messages) {
        if (facts.some(fact => pattern.test(fact))) return chinese ? zh : en
    }
    if (classifyClientError(error) === 'auth') return chinese
        ? '连接认证失败，请检查登录或访问权限。' : 'Authentication failed. Check your sign-in and access permissions.'
    if (/transport failure for|\/api\/|HTTP\s+\d{3}\b/i.test(stripped)) return chinese
        ? '连接暂时不可用，请稍后重试。' : 'The connection is temporarily unavailable. Retry shortly.'
    if (stripped && /^(failed|failed to fetch)\.?$/i.test(stripped)) return chinese ? '连接已断开，正在重连…' : 'Disconnected, reconnecting…'
    return stripped
}

const INTERNAL_COPY = /源会话|源端|源\s*(?:Hub|Runner)|原生来源|原(?:始)?来源|原生处理器|(?:原生|有界)回执|已保存的操作意图|未解决意图|版本基线|已读内容与已提交消息保留|官方(?:输入框|页头)|\b(?:Runner|source (?:session|Hub|host|runner|reader|snapshot|owner|identity|receipt)|native (?:handler|receipt|binding)|bounded receipt|unresolved intent|execution owner)\b/i

const TECHNICAL_COPY = /\b(?:[A-Z][A-Za-z]*Error|Error):|\b(?:EACCES|EPERM|ENOENT|EISDIR|ENOSPC|ENOTFOUND|ECONNRESET|ECONNREFUSED)\b|\n\s+at\s+/

export function userErrorText(
    error: unknown,
    language = 'zh',
    fallbackZh = '操作未能完成，请稍后重试。',
    fallbackEn = 'Could not complete this action. Please try again.',
): string {
    const translated = noticeText(error, language)
    const chinese = language.toLowerCase().startsWith('zh')
    if (!translated || INTERNAL_COPY.test(translated) || TECHNICAL_COPY.test(translated) || /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/.test(translated)
        || (chinese ? !/[\u4e00-\u9fff]/.test(translated) : /^[A-Z0-9_:/-]+$/.test(translated))) {
        return chinese ? fallbackZh : fallbackEn
    }
    return translated
}

/**
 * Gate one workspace's notices so transient failures cannot flash internal
 * errors while a reconnect is already recovering.
 */
export class NoticeGate {
    private timer: ReturnType<typeof setTimeout> | undefined
    private shown: string | undefined
    private ready = false

    /**
     * @param publish - emits the final user-visible notice text.
     * @param clear - removes a notice this gate previously published.
     * @param getLocale - optional active locale getter; falls back to documentElement.lang.
     */
    constructor(private readonly publish: (text: string) => void,
        private readonly clear: () => void,
        private readonly getLocale?: () => string) {}

    /**
     * Apply the notice policy to one failure.
     * @param error - rejected client error.
     */
    report(error: unknown): void {
        const kind = classifyClientError(error)
        if (kind === 'cancel' || kind === 'transient') return
        // Only real auth or explicit user-operation failures surface a notice;
        // transient disconnects recover silently in the background.
        this.recovered()
        const locale = this.getLocale?.() || globalThis.document?.documentElement.lang || 'zh'
        this.shown = noticeText(error, locale)
        this.publish(this.shown)
    }

    /** The workspace reached a usable state; transient notices may surface now. */
    markReady(): void { this.ready = true }

    /** A successful connect/read cancels a pending or shown transient notice. */
    recovered(): void {
        if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
        if (this.shown !== undefined) { this.shown = undefined; this.clear() }
    }

    /** Release the pending timer with the owner. */
    dispose(): void {
        this.recovered()
    }
}
