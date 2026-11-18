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
const AUTH = /\b401\b|\b403\b|unauthori[sz]ed|forbidden|token|credential|auth/i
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

/** A user-facing message without internal Remote endpoint names. */
export function noticeText(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error)
    // The gateway prefixes every failure with its internal endpoint. Strip the
    // whole "client api: …" segment before any user sees it.
    const stripped = message
        .replace(/^\s*client api:\s*.*?(?::\s*)?/i, '')
        .replace(/^hapi\/[A-Za-z]+\s*(failed|was (aborted|cancelled))?:?\s*/i, '')
        .trim()
    if (/The paired source Runner is unavailable/i.test(stripped)) return '远端节点当前离线或连接已断开，请稍后重试。'
    if (/Source reader failed:\s*TARGET_UNAVAILABLE|The native transcript is unavailable/i.test(stripped))
        return '无法读取会话历史，该会话可能尚未生成记录或远端已离线。'
    if (/This source no longer permits sending/i.test(stripped)) return '当前会话暂时无法发送消息，已为你保留草稿。'
    if (/The saved-message queue is full/i.test(stripped)) return '待发送队列已满，已为你保留草稿。'
    if (/original remote Host is unavailable/i.test(message)) return '远程节点当前离线，请检查机器连接状态。'
    if (/HISTORY_INCOMPLETE|not completed this record/i.test(message)) return '会话记录仍在写入中，请稍候刷新。'
    if (/HISTORY_UNAVAILABLE|TARGET_UNAVAILABLE/i.test(message)) return '当前会话记录暂不可用，请稍后重试。'
    if (/transport failure for|\/api\/|HTTP\s+\d{3}\b/i.test(message)) return classifyClientError(error) === 'auth'
        ? '连接认证失败，请检查登录或访问权限。' : '连接暂时不可用，请稍后重试。'
    if (!stripped || /^(failed|failed to fetch)\.?$/i.test(stripped)) return '连接中断，正在重连…'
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
                this.shown = noticeText(error)
                this.publish(this.shown)
            }, TRANSIENT_NOTICE_DELAY_MS)
            return
        }
        // A real auth or operation failure replaces any pending transient notice.
        this.recovered()
        this.shown = noticeText(error)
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
