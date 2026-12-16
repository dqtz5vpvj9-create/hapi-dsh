import { sessionActivity } from '../../workspace/presentation.ts'
import { userErrorText } from '../error-policy.ts'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationHistoryViewV1, HistoryViewSnapshotV1 } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SourceViewportSession } from '../source-session-types.ts'
import type { SourceWindowProgress } from '../source-session-types.ts'
import { useWorkspacePane } from './pane-context.tsx'
import { findChatElement, messageNodeTarget } from '../reading-anchor.ts'
import { resolveMountedChatForPane, subscribePaneMountedChat, type MountedChatControlV1 } from '../mounted-chat-control.ts'
import { useDebouncedOffline } from '../lifecycle-resilience.ts'

type WindowProgress = { readonly hasMoreAfter: boolean } & Partial<SourceWindowProgress>
const emptySourceWindow: WindowProgress = Object.freeze({ hasMoreAfter: false, before: null })
const noSourceWindow = {
    getSnapshot: (): WindowProgress => emptySourceWindow,
    subscribe: (_listener: () => void) => () => {},
}
const noReading = { getSnapshot: (): HistoryViewSnapshotV1 | undefined => undefined, subscribe: (_listener: () => void) => () => {} }

/** Every direct-source action remains on the selected official reading occurrence. */
export function installSourceWindowNavigation(ctx: Context): () => void {
    const Latest = (props: PropsRuntime<'conversation.input.dock'> & PropsLocale<'chat'>) => {
        const { sessionId, useSession, t } = props
        const pane = useWorkspacePane(ctx)
        const binding = props.sessionBinding ?? ctx.sessions.binding(sessionId)
        const session = binding?.session as
            (SessionFace & Partial<SourceViewportSession> & { readonly readingView?: ConversationHistoryViewV1; readonly resumeReadingTarget?: number }) | undefined
        const window = session?.sourceWindow
        const sourceWindow = useSyncExternalStore<WindowProgress>(window?.subscribe ?? noSourceWindow.subscribe,
            window?.getSnapshot ?? noSourceWindow.getSnapshot, window?.getSnapshot ?? noSourceWindow.getSnapshot)
        const reader = session?.readingView
        const reading = useSyncExternalStore<HistoryViewSnapshotV1 | undefined>(reader?.snapshot.subscribe ?? noReading.subscribe,
            reader?.snapshot.getSnapshot ?? noReading.getSnapshot, reader?.snapshot.getSnapshot ?? noReading.getSnapshot)
        const legacyBusy = useSession(value => value.loadingOlder)
        const [retryError, setRetryError] = useState<string | undefined>(), retryingRef = useRef(false), mountedRef = useRef(true)
        const [autoAttempts, setAutoAttempts] = useState(0); useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
        const dock = useRef<HTMLDivElement>(null)
        const [resumed, setResumed] = useState<{ session: object; seq: number }>()
        const opening = useRef({ session, intent: pane?.reading?.getSnapshot() })
        if (opening.current.session !== session) opening.current = { session, intent: pane?.reading?.getSnapshot() }
        const connection = ((typeof ctx.get === 'function'
            ? ctx.get('connection') : undefined)
            ?? (ctx as unknown as { connection?: ConnectionHandle }).connection) as ConnectionHandle | undefined
        const connectionState = useSyncExternalStore(
            connection?.state?.subscribe ?? noSourceWindow.subscribe,
            () => connection?.state?.getSnapshot() ?? 'connected',
            () => connection?.state?.getSnapshot() ?? 'connected',
        )
        const paneVisible = useSyncExternalStore(
            pane?.state?.subscribe ?? noSourceWindow.subscribe,
            () => pane?.state?.getSnapshot().visible ?? true,
            () => pane?.state?.getSnapshot().visible ?? true,
        )
        const readSourceOffline = () => {
            const row = pane?.catalog?.getSnapshot()
            return !!row && sessionActivity(row).kind === 'offline'
        }
        const sourceOffline = useSyncExternalStore(pane?.catalog?.subscribe ?? noSourceWindow.subscribe, readSourceOffline, readSourceOffline)
        const busy = reading?.busy ?? legacyBusy
        const failure = reading?.phase === 'error' || reading?.correction === 'failed' || sourceWindow.pagingError
        const reconnecting = connectionState === 'disconnected' || connectionState === 'connecting'
        useEffect(() => {
            if (!failure) {
                setAutoAttempts(0)
                setRetryError(undefined)
                return
            }
            if (!paneVisible || busy || reconnecting || !reader) return
            if (autoAttempts >= 3) return
            const delayMs = autoAttempts === 0 ? 1200 : autoAttempts === 1 ? 3000 : 6000
            const timer = setTimeout(() => {
                setAutoAttempts(n => n + 1)
                void reader.refresh().catch(() => {})
            }, delayMs)
            return () => { clearTimeout(timer) }
        }, [failure, paneVisible, busy, reconnecting, reader, autoAttempts])
        useEffect(() => {
            if (!failure || !paneVisible || !connection?.state) return
            let prev = connection.state.getSnapshot()
            return connection.state.subscribe(() => {
                const next = connection.state.getSnapshot()
                if (next === 'connected' && prev !== 'connected') {
                    setAutoAttempts(0)
                    setRetryError(undefined)
                    const recovery = reader ? reader.refresh() : session?.loadOlder()
                    void recovery?.catch(() => {})
                }
                prev = next
            })
        }, [failure, paneVisible, connection, reader, session])
        const detached = reading?.hasAfter ?? sourceWindow.hasMoreAfter
        const savedTarget = session?.resumeReadingTarget
        const resume = resumed?.session === session && resumed?.seq === savedTarget ? undefined : savedTarget
        useLayoutEffect(() => {
            if (!pane?.reading || !session || resume === undefined) return
            const changed = (): void => {
                const intent = pane.reading.getSnapshot()
                if (!intent || intent === opening.current.intent || intent.sessionId !== sessionId) return
                // Startup latest, page commits and source updates are not user
                // destinations. A newer explicit destination ends this offer.
                if (intent.target.kind !== 'message' || intent.target.messageId !== String(resume)) setResumed({ session, seq: resume })
            }
            const stop = pane.reading.subscribe(changed)
            changed()
            return stop
        }, [pane, session, sessionId, resume])
        useLayoutEffect(() => {
            if (!pane || !binding || !session || !reader || resume === undefined || failure) return
            const root = dock.current?.closest<HTMLElement>('[data-hhpi-reading-owner]')
            const frame = root?.ownerDocument.defaultView
            if (!root || !frame) return
            const chat = ctx.uiConversation.binding(binding).target('chat')
            let stopped = false, scheduled: number | undefined, control: MountedChatControlV1 | undefined
            let stopControl = (): void => {}
            const sample = (): void => {
                scheduled = undefined
                if (stopped || !pane.state.getSnapshot().visible || !root.isConnected || root.hidden
                    || root.ownerDocument.visibilityState === 'hidden' || !control) return
                const reading = reader.snapshot.getSnapshot(), facts = control.read()
                if (reading.phase !== 'ready' || reading.busy || reading.correction === 'failed' || facts.busy
                    || !facts.renderRevision || !control.renderedNode) return
                const snapshot = chat.getSnapshot(), target = messageNodeTarget(snapshot, resume, reading.entries)
                const node = target && snapshot?.nodes.get(target.key)
                if (!node || control.renderedNode(node.key) !== node) return
                const row = findChatElement(root, node.key), port = root.querySelector<HTMLElement>('[data-conversation-scroll]')
                if (!row || !port || !port.contains(row) || row.closest('[hidden],[aria-hidden="true"],[data-turn-process-hidden="true"]')
                    || !row.getClientRects().length || frame.getComputedStyle(row).visibility !== 'visible') return
                const box = port.getBoundingClientRect(), rect = row.getBoundingClientRect()
                const bottom = Math.min(frame.innerHeight, box.bottom - (port.querySelector<HTMLElement>('[data-composer-seat]')?.offsetHeight ?? 0))
                if (rect.height <= 0 || rect.width <= 0 || rect.bottom <= Math.max(0, box.top) || rect.top >= bottom
                    || rect.right <= Math.max(0, box.left) || rect.left >= Math.min(frame.innerWidth, box.right)) return
                // Only this occurrence's rendered, visible destination retires
                // its reminder. Loading a page or clicking a failed jump does not.
                setResumed({ session, seq: resume })
            }
            const schedule = (): void => { if (!stopped && scheduled === undefined) scheduled = frame.requestAnimationFrame(sample) }
            const mounted = (): void => {
                stopControl(); control = resolveMountedChatForPane(root)
                stopControl = control?.subscribe(schedule) ?? (() => {})
                schedule()
            }
            const stops = [subscribePaneMountedChat(root, mounted), pane.state.subscribe(schedule),
                reader.snapshot.subscribe(schedule), chat.subscribe(schedule)]
            const observer = new frame.MutationObserver(schedule)
            observer.observe(root, { subtree: true, attributes: true, attributeFilter: ['style', 'hidden', 'data-hapi-reading'] })
            const navigation = (event: Event): void => {
                if (!event.isTrusted || !pane.state.getSnapshot().visible) return
                const button = (event.target as Element | null)?.closest?.('button')
                if (!button || button.disabled) return
                const latest = button.className.includes('toBottom') && button.getAttribute('aria-label') === t('chat.toBottom')
                const rail = button.closest('nav[aria-label]')
                const turn = button.getAttribute('data-index') !== null
                    && rail?.getAttribute('aria-label') === ctx.locale.bind('chat')('chat.turnNavigation.label')
                if (latest || turn) setResumed({ session, seq: resume })
            }
            root.addEventListener('click', navigation, true)
            root.addEventListener('scroll', schedule, { capture: true, passive: true })
            root.ownerDocument.addEventListener('visibilitychange', schedule)
            mounted()
            return () => {
                stopped = true
                if (scheduled !== undefined) frame.cancelAnimationFrame(scheduled)
                stopControl(); for (const stop of stops) stop(); observer.disconnect()
                root.removeEventListener('click', navigation, true)
                root.removeEventListener('scroll', schedule, true)
                root.ownerDocument.removeEventListener('visibilitychange', schedule)
            }
        }, [ctx, pane, binding, session, reader, resume, failure])
        const rawOffline = (reconnecting || sourceOffline) && !!reader
        const offline = useDebouncedOffline(rawOffline)
        if (!pane || (!detached && !failure && !offline && resume === undefined)) return null
        if (failure || offline) {
            const zh = ctx.locale.getSnapshot().active.startsWith('zh')
            const defaultMsg = offline ? (zh ? '会话来源已断开连接。' : 'The conversation source is offline.')
                : zh ? '暂时无法加载更早的消息，请稍后重试。' : 'Could not load earlier messages. Please try again.'
            return <div className="hapi-source-latest hapi-history-page-error"
                data-history-page-error role="status" aria-live="polite">
                <span>{retryError ?? defaultMsg}</span>
                <button type="button" disabled={busy} onClick={() => {
                    if (retryingRef.current) return; retryingRef.current = true; setRetryError(undefined)
                    try {
                        const recovery = reader ? reader.refresh() : session?.loadOlder()
                        if (!recovery) { retryingRef.current = false; return }
                        void recovery.catch((error: unknown) => { if (mountedRef.current) setRetryError(userErrorText(error, zh ? 'zh' : 'en', defaultMsg, defaultMsg)) }).finally(() => { retryingRef.current = false })
                    } catch (error: unknown) { retryingRef.current = false; if (mountedRef.current) setRetryError(userErrorText(error, zh ? 'zh' : 'en', defaultMsg, defaultMsg)) } }}>{busy ? t('chat.loadingHistory') : (zh ? offline ? '重试' : '重试加载' : 'Retry')}</button>
            </div>
        }
        return <div className="hapi-source-latest" ref={dock}>
            {resume !== undefined && <button type="button" disabled={busy} onClick={() => {
                pane.locate({ kind: 'message', messageId: String(resume), origin: 'link' })
            }}>{ctx.locale.getSnapshot().active.startsWith('zh') ? '继续上次阅读' : 'Continue reading'} ↑</button>}
            {detached && <button type="button" aria-label={t('chat.toBottom')} disabled={busy}
                onClick={() => pane.locate({ kind: 'latest' })}>{t('chat.toBottom')} ↓</button>}
        </div>
    }
    return ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock', id: 'hapi.source-latest', order: -100, locale: 'chat',
    }, Latest))
}
