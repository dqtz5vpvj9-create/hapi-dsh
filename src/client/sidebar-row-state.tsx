/** Current source row facts; no independent session polling. */
import { useSyncExternalStore } from 'react'
import { blockingRequests, type ActivityKind } from '../workspace/presentation.ts'
import type { SourceSession } from '../remote/protocol.ts'
import type { WorkspaceTranslate } from './locales.ts'
import { sessionRelativeTime, sourceTimeMilliseconds } from '../workspace/sidebar-row.ts'

// Original HAPI's shared minute clock; a clock tick only refreshes time labels,
// not the catalog, search index, ordering, or every virtual row's content.
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined
let now = Date.now()
function tick(): void {
    now = Date.now()
    for (const listener of listeners) listener()
    timer = listeners.size ? setTimeout(tick, 60_000 - Date.now() % 60_000) : undefined
}
function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    if (!timer) { now = Date.now(); timer = setTimeout(tick, 60_000 - now % 60_000) }
    return () => { listeners.delete(listener); if (!listeners.size) { clearTimeout(timer); timer = undefined } }
}
const snapshot = (): number => now
const serverSnapshot = (): number => 0

export function SessionTime({ at, t }: { at: number; t: WorkspaceTranslate }) {
    const current = useSyncExternalStore(subscribe, snapshot, serverSnapshot)
    const milliseconds = sourceTimeMilliseconds(at), label = sessionRelativeTime(at, t, current ? Date.now() : current)
    if (milliseconds === null || label === null) return null
    return <time className="hapi-session-time" dateTime={new Date(milliseconds).toISOString()} title={new Date(milliseconds).toLocaleString()}>{label}</time>
}

export function SessionRowState({ source, primary, t }: { primary?: ActivityKind; source: SourceSession | undefined; t: WorkspaceTranslate }) {
    const pending = blockingRequests(source).length
    const bg = source?.backgroundActivity
    const interruptedCount = bg?.interruptedCount ?? 0
    const pendingBadge = pending > 0 && !(pending === 1 && (primary === 'permission' || primary === 'input'))
        ? <span className="hapi-session-request-count" title={t('pendingRequestCount', { n: pending })}
            aria-label={t('pendingRequestCount', { n: pending })}>×{pending}</span>
        : null
    const interruptedLabel = bg?.cause === 'user_canceled'
        ? `后台任务已取消 (${interruptedCount})`
        : bg?.cause === 'provider_error'
            ? `后台任务异常 (${interruptedCount})`
            : bg?.cause === 'task_canceled'
                ? `后台任务已中止 (${interruptedCount})`
                : `后台任务中断 (${interruptedCount})`
    const showingInterruption = primary === 'error' || primary === 'interrupted' || primary === 'cancelled'
    const interruptedBadge = interruptedCount > 0 && !(interruptedCount === 1 && showingInterruption)
        ? <span className="hapi-session-request-count hapi-session-bg-interrupted" data-bg-state="interrupted" title={interruptedLabel} aria-label={interruptedLabel}>{showingInterruption ? '×' : '⚠ '}{interruptedCount}</span>
        : null
    if (pendingBadge && interruptedBadge) return <>{pendingBadge}{interruptedBadge}</>
    return pendingBadge ?? interruptedBadge
}

export function ReadStateIndicator({ status, chinese }: { status: 'pending' | 'ready' | 'error' | 'unavailable' | undefined; chinese: boolean }) {
    if (status !== 'error') return null
    const label = chinese ? '阅读状态同步延迟' : 'Read sync delayed'
    return <span className="hapi-session-read-state" role="status" aria-label={label} title={label}>·</span>
}
