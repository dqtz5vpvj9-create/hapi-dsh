import { memo, useCallback, useEffect, useId, useRef, useMemo, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RemotePaneSession } from './remote-reading-session.ts'
import type { SourceTurnSummary } from './source-turn-summaries.ts'
import { resolveMountedChatForPane, revealMountedChatTarget, subscribePaneMountedChat } from './mounted-chat-control.ts'
import { messageNodeTarget } from './reading-anchor.ts'
import { loadedArtifacts } from './antigravity-cards.tsx'
import type { WorkspaceTranslate } from './locales.ts'

/** The displayed occurrence owns both the committed source window and the mounted Chat. */
export function SourceTurnTimeline({ ctx, reference, owner }: { ctx: Context; reference: SessionReference; owner: HTMLElement }) {
    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
    const session = reference.binding.session as RemotePaneSession
    return session.turnDirectory && session.readingView ? <TurnTimelineScrubber session={session} owner={owner}
        language={language} t={ctx.locale.bind('hapiWorkspace')}/> : null
}

const noSubscription = () => () => {}

type TimelinePane = Pick<RemotePaneSession, 'turnDirectory' | 'sourceEpoch' | 'readingView' | 'loadThrough' | 'returnToLive'>

const TurnList = memo(function TurnList({ turns, query, t, preview, choose }: {
    turns: readonly SourceTurnSummary[]; query: string; t: WorkspaceTranslate; preview(turn: number): void; choose(turn: SourceTurnSummary): void
}) {
    return <ol className="hhpi-turn-list" style={{ maxHeight: 'none' }}>{turns.map((item, idx) => (!query || String(idx + 1) === query || item.title.toLowerCase().includes(query)) && <li key={item.turn}>
        <button type="button" onPointerEnter={() => preview(item.turn)} onFocus={() => preview(item.turn)} onClick={() => choose(item)}>
            <span>{t('timelineTurn', { n: idx + 1 })}</span>{item.title && ` · ${item.title}`}
        </button>
    </li>)}</ol>
})

export function TurnTimelineScrubber({ session, owner, t, language }: {
    session: TimelinePane; owner: HTMLElement; t: WorkspaceTranslate; language: string
}) {
    const turns = useSyncExternalStore(session.turnDirectory.subscribe, session.turnDirectory.getSnapshot)
    const [open, setOpen] = useState(false), [preview, setPreview] = useState<number>()
    const [query, setQuery] = useState('')
    const view = session.readingView?.snapshot
    const entries = useSyncExternalStore(view?.subscribe ?? noSubscription, () => open ? view?.getSnapshot().entries : undefined)
    const artifacts = useMemo(() => entries ? loadedArtifacts(entries) : [], [entries])
    const turnByNumber = useMemo(() => {
        const map = new Map<number, { item: SourceTurnSummary; index: number }>()
        for (let i = 0; i < turns.length; i++) map.set(turns[i]!.turn, { item: turns[i]!, index: i })
        return map
    }, [turns])
    const frame = useRef<number | undefined>(undefined)
    const scrubIndex = useRef<number | undefined>(undefined)
    useEffect(() => () => cancelAnimationFrame(frame.current ?? 0), [open, session])
    const [error, setError] = useState(false)
    const root = useRef<HTMLElement>(null), toggle = useRef<HTMLButtonElement>(null)
    const pending = useRef<AbortController | undefined>(undefined)
    const popup = useId()
    const observe = useCallback((notify: () => void) => {
        let stop: (() => void) | undefined
        const mounted = () => { stop?.(); stop = resolveMountedChatForPane(owner)?.subscribe(notify); notify() }
        const unmount = subscribePaneMountedChat(owner, mounted)
        const unview = session.readingView?.snapshot.subscribe?.(notify)
        mounted()
        return () => { unmount(); stop?.(); unview?.() }
    }, [owner, session])
    const current = useSyncExternalStore(observe, () => {
        const facts = resolveMountedChatForPane(owner)?.read()
        const viewSnap = session.readingView?.snapshot.getSnapshot()
        if (facts && !viewSnap?.hasAfter && (facts.following || !facts.anchor)) return turns.at(-1)?.turn
        const chatNodes = session.readingView?.reads.get('chat')?.nodes
        const resolveNodeTurn = (key: string | undefined): number | undefined => {
            if (!key || !chatNodes) return undefined
            const node = chatNodes.get(key)
            if (node && (node.location.kind === 'step' || node.location.kind === 'turn')) return node.location.turn.turn
            // Composite process-group anchor keys embed the owning assistant-step key (e.g. group:["process","14:assistant-step89:1","reasoning"])
            if (key.startsWith('group:')) {
                try {
                    const parts = JSON.parse(key.slice(6)) as unknown
                    if (Array.isArray(parts)) {
                        for (const part of parts) {
                            if (typeof part === 'string') {
                                const member = chatNodes.get(part)
                                if (member && (member.location.kind === 'step' || member.location.kind === 'turn')) return member.location.turn.turn
                            }
                        }
                    }
                } catch { /* ignore non-JSON composite keys */ }
            }
            return undefined
        }
        const fromAnchor = resolveNodeTurn(facts?.anchor?.key)
        if (fromAnchor !== undefined) return fromAnchor
        // Fallback when parked at bottom of a detached window (`hasAfter=true` and `anchor=null`):
        // inspect visible transcript rows inside the scrollport instead of clamping to Turn 1.
        if (typeof owner.querySelector === 'function' && typeof owner.querySelectorAll === 'function') {
            const port = owner.querySelector<HTMLElement>('[data-conversation-scroll]')
            const pr = port?.getBoundingClientRect()
            if (pr && pr.height > 0) {
                for (const el of owner.querySelectorAll<HTMLElement>('[data-chat-anchor-key],[data-chat-node-key],[data-chat-turn]')) {
                    const r = el.getBoundingClientRect()
                    if (r.height <= 0 || r.bottom <= pr.top + 4 || r.top >= pr.bottom - 4) continue
                    const fromEl = resolveNodeTurn(el.dataset.chatAnchorKey ?? el.dataset.chatNodeKey)
                    if (fromEl !== undefined) return fromEl
                    const rawTurn = el.dataset.chatTurn ? Number(el.dataset.chatTurn) : NaN
                    if (Number.isSafeInteger(rawTurn) && rawTurn > 0) return rawTurn
                }
            }
        }
        return undefined
    })
    const epoch = turns.length ? session.sourceEpoch : undefined
    useEffect(() => {
        setOpen(false); setPreview(undefined); setError(false)
        return () => pending.current?.abort()
    }, [session, epoch])
    useEffect(() => {
        if (!open) return
        const outside = (event: PointerEvent) => {
            if (!root.current?.contains(event.target as Node)) setOpen(false)
        }
        owner.ownerDocument.addEventListener('pointerdown', outside)
        return () => owner.ownerDocument.removeEventListener('pointerdown', outside)
    }, [open, owner])
    const choose = useCallback(async (item?: SourceTurnSummary) => {
        pending.current?.abort()
        const intent = new AbortController()
        pending.current = intent
        const signal = intent.signal
        setError(false)
        try {
            if (epoch !== session.sourceEpoch) return
            if (item) {
                await session.loadThrough(item.anchorSeq as Parameters<TimelinePane['loadThrough']>[0], signal)
                signal.throwIfAborted()
                if (epoch !== session.sourceEpoch) return
                const control = resolveMountedChatForPane(owner)
                if (!control) throw new Error('Mounted chat control is unavailable')
                const view = session.readingView
                const chatSnapshot = view?.reads.get('chat')
                const target = messageNodeTarget(chatSnapshot, item.anchorSeq, view?.snapshot.getSnapshot().entries)
                    ?? (() => {
                        const list = chatSnapshot ? [...chatSnapshot.nodes.values()] : []
                        const fallback = list.find(
                            (node: { key: string; kind: string; visibility?: string; location?: { kind: string; turn?: { turn: number } } }) =>
                                node.visibility !== 'hidden'
                                && (node.location?.kind === 'step' || node.location?.kind === 'turn')
                                && node.location.turn?.turn === item.turn,
                        )
                        return fallback ? { key: fallback.key, kind: fallback.kind, turn: item.turn } : undefined
                    })()
                if (!target) throw new Error('Missing turn anchor')
                await revealMountedChatTarget(control, owner, { key: target.key, seq: item.anchorSeq, kind: target.kind, turn: item.turn }, signal)
            } else {
                const control = resolveMountedChatForPane(owner)
                if (!control) throw new Error('Mounted chat control is unavailable')
                await session.returnToLive(signal)
                signal.throwIfAborted()
                await control.toLatest(signal)
            }
            signal.throwIfAborted()
            setOpen(false); toggle.current?.focus({ preventScroll: true })
        } catch (cause) {
            if (!signal.aborted) setError(true)
        }
    }, [session, owner, epoch])
    if (turns.length < 2) return null
    const currentIndex = current !== undefined ? (turnByNumber.get(current)?.index ?? -1) : -1
    const previewIndex = preview !== undefined ? (turnByNumber.get(preview)?.index ?? -1) : -1
    const index = open && previewIndex >= 0 ? previewIndex : Math.max(0, currentIndex)
    const displayCurrent = open && previewIndex >= 0 ? previewIndex + 1 : (currentIndex >= 0 ? currentIndex + 1 : '–')
    const item = turns[index]!
    return <nav className="hhpi-turn-timeline" ref={root} aria-label={t('timelineLabel')}
        onKeyDown={event => {
            if (event.key === 'Escape' && open) {
                event.stopPropagation(); setOpen(false); toggle.current?.focus()
            }
        }}>
        <button type="button" ref={toggle} className="hhpi-turn-toggle" aria-expanded={open} aria-controls={popup}
            onClick={() => { setOpen(!open); setQuery(''); setPreview(current); setError(false) }}>
            {t('timelinePosition', { current: displayCurrent, total: turns.length })} ▾
        </button>
        {open && <div className="hhpi-turn-popover" id={popup}>
            <div className="hhpi-turn-heading"><strong>{t('timelineTurn', { n: index + 1 })}</strong>
                <time>{new Date(item.time).toLocaleString(language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time></div>
            <p>{item.title}</p><small>{t('timelineTools', { n: item.toolCount })}</small>
            <input type="range" min={0} max={turns.length - 1} value={index} aria-label={t('timelineLabel')}
                aria-valuetext={t('timelineTurn', { n: index + 1 })}
                onChange={event => {
                    scrubIndex.current = event.currentTarget.valueAsNumber
                    const next = turns[scrubIndex.current]?.turn
                    if (turns.length <= 12) { setPreview(next); return }
                    cancelAnimationFrame(frame.current ?? 0)
                    frame.current = requestAnimationFrame(() => setPreview(next))
                }}
                onPointerDown={() => { scrubIndex.current = undefined }}
                onPointerUp={event => { const target = turns[scrubIndex.current ?? event.currentTarget.valueAsNumber]; scrubIndex.current = undefined; if (target) void choose(target) }}
                onPointerCancel={() => { scrubIndex.current = undefined; cancelAnimationFrame(frame.current ?? 0); setPreview(current) }}
                onKeyUp={event => {
                    if (['Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key))
                        { const target = turns[scrubIndex.current ?? event.currentTarget.valueAsNumber]; scrubIndex.current = undefined; if (target) void choose(target) }
                }}/>
            {turns.length > 12 && <input type="search" aria-label={language.startsWith('zh') ? '筛选回合' : 'Filter turns'} placeholder={language.startsWith('zh') ? '筛选回合' : 'Filter turns'} value={query} onChange={event => setQuery(event.currentTarget.value)}/>}
            <div style={{ maxHeight: 'min(22rem, 55vh)', overflowY: 'auto' }}>
                {artifacts.length > 0 && <section><strong>{language.startsWith('zh') ? '文档产物' : 'Artifacts'} ({artifacts.length})</strong>
                    {artifacts.map(({ turn, path }) => {
                        const target = turnByNumber.get(turn)?.item
                        return target && <button type="button" style={{ display: 'block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} key={path} title={path} onClick={() => void choose(target)}>{path.split(/[/\\]/).pop()}</button>
                    })}
                </section>}
                <TurnList turns={turns} query={query.trim().toLowerCase()} t={t} preview={setPreview} choose={choose}/>
            </div>
            {error && <p role="alert">{t('timelineSeekError')}</p>}
            <button type="button" className="hhpi-turn-latest" onClick={() => void choose()}>{t('timelineLatest')} ↓</button>
        </div>}
    </nav>
}
