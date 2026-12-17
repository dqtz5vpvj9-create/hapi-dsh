/** Explicit Mark as read queries the original history without opening an execution. */
import type { SessionRemote } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HhpiRemoteApi } from '../hhpi-api.ts'
import { remoteValue } from '../client-api.ts'
import type { AppReadPosition, AppSourceRoute } from '../workspace/app-service-types.ts'

export type ReadHead = { position: AppReadPosition; at: number; reply?: { seq: number; at: number } | null }
export type SourceReadHead = (source: AppSourceRoute, signal: AbortSignal) => Promise<ReadHead | null>

/** A native assistant event may contain only reasoning or tool calls. Preserve
 * the complete head for explicit read actions, and compare replies separately. */
function latestReply(entries: readonly { type: string; event: { type: string; time: number; seq: number; data?: unknown } }[]) {
    const last = entries.findLast(({ type, event }) => {
        if (type !== 'event' || event.type !== 'assistant/message' || !Number.isFinite(event.time)) return false
        const content = (event.data as { message?: { content?: unknown } } | undefined)?.message?.content
        return Array.isArray(content) && content.some(block => block?.type === 'image'
            || (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()))
    })
    return last ? { seq: last.event.seq, at: last.event.time } : null
}

/** Control records and metadata changes do not introduce conversation content. */
function readableHead<T extends { readonly type: string; readonly event: { readonly type: string; readonly seq: number; readonly time: number } }>(entries: readonly T[]) {
    return entries.findLast(entry => entry.type === 'event' && ['user/message', 'assistant/message', 'tool/call', 'tool/result'].includes(entry.event.type))
}

export function createSourceReadHead(hostId: string, ordinary: Pick<SessionRemote, 'events'>,
    hhpi?: Pick<HhpiRemoteApi, 'read'>): SourceReadHead {
    return async (source, signal) => {
        signal.throwIfAborted()
        if (source.hostId !== hostId) throw new Error('The reading position belongs to another Host')
        if (source.kind === 'hhpi') {
            if (!hhpi) return null
            const page = remoteValue(await hhpi.read({ sessionId: source.sessionId, limit: 160 }, signal))
            signal.throwIfAborted()
            if (page.session.id !== source.sessionId) throw new Error('The reading position belongs to another original session')
            const last = readableHead(page.entries)
            if (!last || !Number.isFinite(last.event.time)) return null
            const at = !page.hasAfter && Number.isFinite(page.session.updatedAt) ? Math.max(last.event.time, page.session.updatedAt) : last.event.time
            return { position: { kind: 'hhpi', epoch: page.epoch, seq: last.event.seq }, at: Math.max(0, Math.floor(at)), reply: latestReply(page.entries) }
        }
        const page = remoteValue(await ordinary.events({ address: { kind: 'session', sessionId: source.sessionId as SessionId }, maxMessages: 1 }, signal))
        signal.throwIfAborted()
        const last = readableHead(page.records)
        return last && Number.isFinite(last.event.time) ? { position: { kind: 'dsh', seq: last.event.seq }, at: Math.max(0, Math.floor(last.event.time)), reply: latestReply(page.records) } : null
    }
}
