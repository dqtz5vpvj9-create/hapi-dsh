import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'

/** Recover only source/transport availability failures, never malformed data or denied access. */
export function sourceReadFailureCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const value = error as { code?: unknown; details?: { sourceCode?: unknown } }
  return typeof value.details?.sourceCode === 'string' ? value.details.sourceCode : typeof value.code === 'string' ? value.code : undefined
}

const NON_RETRYABLE_CRASH_NAMES = /^(?:ReferenceError|TypeError|SyntaxError|RangeError|EvalError|URIError)$/

export function isNonRetryableInternalCrash(error: unknown): boolean {
  const code = sourceReadFailureCode(error)
  if (code === 'INTERNAL_ERROR') return true
  if (typeof error !== 'object' || error === null) return false
  const details = (error as { details?: { retryable?: unknown; causeName?: unknown; causeCode?: unknown; sourceCode?: unknown } }).details
  if (details?.retryable === false) return true
  if (typeof details?.sourceCode === 'string' && details.sourceCode.toUpperCase() === 'INTERNAL_ERROR') return true
  if (typeof details?.causeCode === 'string' && details.causeCode.toUpperCase() === 'INTERNAL_ERROR') return true
  if (typeof details?.causeName === 'string' && NON_RETRYABLE_CRASH_NAMES.test(details.causeName)) return true
  if (error instanceof Error && NON_RETRYABLE_CRASH_NAMES.test(error.name)) return true
  return false
}

const PERMANENT_ABSENT_PATTERN = /SESSION_NOT_FOUND|ACP_WORKSPACE_UNAVAILABLE|Claude session workspace changed|has no trusted workspace|not found in this backend catalog|conversation could not be found|native session was not found|The native conversation is unavailable|The native owner removed this thread|thread not loaded:|no rollout found|no such (?:session|conversation)/i

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    const msg = (error as { message?: unknown }).message
    if (typeof msg === 'string') return msg
  }
  return ''
}

/** Terminal source absence or workspace-untrusted failures that will not self-heal on polling. */
export function isPermanentSourceReadFailure(error: unknown): boolean {
  if (revokedSourceRead(error)) return true
  const code = sourceReadFailureCode(error)
  const details = typeof error === 'object' && error !== null
    ? (error as { details?: { causeCode?: unknown; causeMessage?: unknown } }).details : undefined
  const causeCode = details?.causeCode
  const causeMessage = typeof details?.causeMessage === 'string' ? details.causeMessage : ''
  if (code === 'SESSION_NOT_FOUND' || causeCode === 'SESSION_NOT_FOUND' || code === 'ACP_WORKSPACE_UNAVAILABLE' || causeCode === 'ACP_WORKSPACE_UNAVAILABLE') return true
  const message = errorMessageOf(error)
  if ((message && PERMANENT_ABSENT_PATTERN.test(message)) || (causeMessage && PERMANENT_ABSENT_PATTERN.test(causeMessage))) return true
  return false
}

export function recoverableSourceRead(error: unknown): boolean {
  const code = sourceReadFailureCode(error)
  if (isPermanentSourceReadFailure(error)) return false
  if (isNonRetryableInternalCrash(error)) return false
  if (code === 'TARGET_UNAVAILABLE' || code === 'HISTORY_UNAVAILABLE' || code === 'gateway/unavailable' || code === 'gateway/timeout') return true
  if (error instanceof RemoteStreamCarrierError || error instanceof Error && error.cause instanceof RemoteStreamCarrierError) return true
  if ((!code || code === 'gateway/internal') && error instanceof Error && /ended unexpectedly|stream mux|remote stream|has no active Connection/i.test(error.message)) return true
  if ((code && code !== 'gateway/internal') || !(error instanceof Error)) return false
  // The pinned Gateway wraps unary carrier failures with this public prefix.
  // Its other internal failures describe retired methods or local protocol bugs.
  if (!/^(?:client api: hhpi\/(?:read|changes) failed: |transport failure for \/api\/hhpi\/(?:read|changes): )/.test(error.message)) return false
  const http = /HTTP (\d{3})\b/.exec(error.message)
  if (http) return [408, 425, 429].includes(Number(http[1])) || Number(http[1]) >= 500
  return /fetch|network|connection|socket|offline|timed? ?out/i.test(error.message)
}

/** Explicit authorization failures invalidate durable source content, not just a retry attempt. */
export function revokedSourceRead(error: unknown): boolean {
  const code = sourceReadFailureCode(error)
  // Legacy Hosts encoded ACL denial as UNSUPPORTED; retain fail-closed handling.
  if (code === 'UNSUPPORTED' || code === 'remote-access/denied') return true
  return code === 'gateway/internal' && error instanceof Error
    && /^client api: hhpi\/(?:read|changes) failed: /.test(error.message) && /HTTP (?:401|403)\b/.test(error.message)
}

/** Backoff is bounded and paused offline; foreground/online events immediately retry a pending read. */
export function waitForSourceReadRecovery(attempt: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const target = typeof window === 'undefined' ? undefined : window
    const document = target?.document
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      target?.removeEventListener('online', wake)
      target?.removeEventListener('pageshow', wake)
      document?.removeEventListener('visibilitychange', visible)
    }
    const wake = (): void => { cleanup(); resolve() }
    const stop = (): void => { cleanup(); reject(signal.reason ?? new DOMException('Reading released.', 'AbortError')) }
    const visible = (): void => { if (document?.visibilityState === 'visible') wake() }
    target?.addEventListener('online', wake)
    target?.addEventListener('pageshow', wake)
    document?.addEventListener('visibilitychange', visible)
    signal.addEventListener('abort', stop, { once: true })
    if (target?.navigator.onLine !== false) {
      const delay = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5)) * (0.8 + Math.random() * 0.4)
      timer = setTimeout(wake, delay)
      timer.unref?.()
    }
    if (signal.aborted) stop()
  })
}

/** Match the unary RPC budget; pause deadline while backgrounded/offline so lid-close or tab switches do not prematurely fault. */
export const SOURCE_READ_TIMEOUT_MS = 30_000
export async function boundedSourceRead<T>(work: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const controller = new AbortController(), lifetime = AbortSignal.any([signal, controller.signal])
  const failure = Object.assign(new Error('The source did not finish this history read within 30 seconds. Retry when its connection is available.'), { code: 'TARGET_UNAVAILABLE' })
  let timer: ReturnType<typeof setTimeout> | undefined
  const win = typeof window === 'undefined' ? undefined : window
  const doc = win?.document
  const armTimer = (): void => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    if (lifetime.aborted) return
    if (doc?.visibilityState === 'hidden' || win?.navigator.onLine === false) return
    timer = setTimeout(() => controller.abort(failure), SOURCE_READ_TIMEOUT_MS)
    timer.unref?.()
  }
  const onLifecycle = (): void => { armTimer() }
  win?.addEventListener('online', onLifecycle)
  win?.addEventListener('offline', onLifecycle)
  doc?.addEventListener('visibilitychange', onLifecycle)
  try {
    return await new Promise<T>((resolve, reject) => {
      const stop = (): void => reject(lifetime.reason)
      lifetime.addEventListener('abort', stop, { once: true })
      armTimer()
      Promise.resolve().then(() => work(lifetime)).then(resolve, reject).finally(() => lifetime.removeEventListener('abort', stop))
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    win?.removeEventListener('online', onLifecycle)
    win?.removeEventListener('offline', onLifecycle)
    doc?.removeEventListener('visibilitychange', onLifecycle)
  }
}
