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
const TRANSIENT = /disconnect|connect(ion)? (failed|lost)|network|fetch failed|transport failure|HTTP\s+5\d\d\b|ECONN|socket|reconnect|timed? ?out|timeout/i

/**
 * Classify one client failure by its code and message, not by endpoint name.
 * @param error - rejected client error.
 * @returns policy class for the notice gate.
 */
export function classifyClientError(error: unknown): ClientErrorKind {
    const message = error instanceof Error ? error.message : String(error)
    const code = (error as { code?: unknown } | null)?.code
    const operation = (error as { hapiOperation?: unknown } | null)?.hapiOperation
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
        ? '来源列表认证失败，请检查登录和访问权限后重试。'
        : 'Source list access failed. Check your sign-in and permissions, then retry.'
    return chinese ? '来源列表暂时无法更新，正在自动重试。已加载的内容会保留。'
        : 'The source list could not update. Retrying automatically; loaded content is preserved.'
}

/** HAPI keeps a reconnect banner off screen for this long before showing it. */
export const TRANSIENT_NOTICE_DELAY_MS = 4_000

/** Remove gateway method wrappers while retaining the backend's explanation. */
export function cleanPaneFailureError(error: unknown): string {
    const message = typeof error === 'string' ? error : error && typeof error === 'object' ? Reflect.get(error, 'message') : undefined
    if (typeof message !== 'string') return ''
    return message.trim().replace(/^(?:client api:\s*(?:[\w/-]+ failed:\s*)?|(?:hapi|hhpi)\/[\w/-]+(?:\s+failed)?\s*:\s*)+/i, '').trim()
}

export const missingSourceOwner = /No registered source owns this session identity/i

/** A user-facing message without internal Remote endpoint names. */
export function noticeText(error: unknown, language = 'zh'): string {
    const chinese = language.startsWith('zh')
    const stripped = cleanPaneFailureError(error)
    if (/Invalid remote conversation address|^URI malformed$/i.test(stripped)) return chinese ? '会话地址无效，请从侧边栏重新打开。' : 'Invalid conversation address. Reopen it from the sidebar.'
    if (missingSourceOwner.test(stripped)) return chinese ? '当前节点未注册该会话所属的数据源，请等待原机器连接或从侧边栏重新打开。' : 'This host has no registered source for the conversation. Reconnect its original machine or reopen it from the sidebar.'
    if (/The paired source Runner is unavailable/i.test(stripped)) return chinese ? '远端节点当前离线或连接已断开，请稍后重试。' : 'The source runner is offline or disconnected. Retry when it reconnects.'
    if (/^Source reader failed:\s*TARGET_UNAVAILABLE\.?$/i.test(stripped)) return chinese ? '远端节点或会话暂时不可用，请点击重试。' : 'The source machine or conversation is temporarily unavailable. Retry opening it.'
    if (/The native transcript is unavailable/i.test(stripped))
        return chinese ? '无法读取会话历史，该会话可能尚未生成记录或远端已离线。' : 'The conversation history is unavailable. The transcript may be empty or the source offline.'
    if (/This source no longer permits sending/i.test(stripped)) return chinese ? '当前会话暂时无法发送消息，已为你保留草稿。' : 'Sending is unavailable. Your draft has been saved.'
    if (/The saved-message queue is full/i.test(stripped)) return chinese ? '待发送队列已满，已为你保留草稿。' : 'The send queue is full. Your draft has been saved.'
    if (/original remote Host is unavailable/i.test(stripped)) return chinese ? '远程节点当前离线，请检查机器连接状态。' : 'The remote host is offline. Check its connection.'
    if (/HISTORY_INCOMPLETE|not completed this record/i.test(stripped)) return chinese ? '会话记录仍在写入中，请稍候刷新。' : 'The conversation history is still being written. Refresh shortly.'
    if (/^(?:Source reader failed:\s*)?(?:HISTORY_UNAVAILABLE|TARGET_UNAVAILABLE)\.?$/i.test(stripped)) return chinese ? '当前会话记录暂不可用，请稍后重试。' : 'The conversation history is temporarily unavailable. Retry shortly.'
    if (/\((?:TARGET_UNAVAILABLE|HISTORY_UNAVAILABLE)\)$/.test(stripped)) return stripped
    if (/transport failure for|\/api\/|HTTP\s+\d{3}\b/i.test(stripped)) return classifyClientError(error) === 'auth'
        ? (chinese ? '连接认证失败，请检查登录或访问权限。' : 'Authentication failed. Check your sign-in and access permissions.')
        : (chinese ? '连接暂时不可用，请稍后重试。' : 'The connection is temporarily unavailable. Retry shortly.')
    if (!stripped || /^(failed|failed to fetch)\.?$/i.test(stripped)) return chinese ? '连接中断，正在重连…' : 'Connection interrupted. Reconnecting…'
    return stripped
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
     */
    constructor(private readonly publish: (text: string) => void,
        private readonly clear: () => void) {}

    /**
     * Apply the notice policy to one failure.
     * @param error - rejected client error.
     */
    report(error: unknown): void {
        const kind = classifyClientError(error)
        if (kind === 'cancel') return
        if (kind === 'transient') {
            // Before the first catalog success the workspace is still starting
            // up; background read failures there are expected and stay silent.
            if (!this.ready) return
            if (this.timer !== undefined) return
            this.timer = setTimeout(() => {
                this.timer = undefined
                this.shown = noticeText(error, globalThis.document?.documentElement.lang || 'zh')
                this.publish(this.shown)
            }, TRANSIENT_NOTICE_DELAY_MS)
            return
        }
        // A real auth or operation failure replaces any pending transient notice.
        this.recovered()
        this.shown = noticeText(error, globalThis.document?.documentElement.lang || 'zh')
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
