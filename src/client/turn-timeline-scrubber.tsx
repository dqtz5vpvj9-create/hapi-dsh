import { memo, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RemotePaneSession } from './remote-reading-session.ts'
import type { SourceTurnSummary } from './source-turn-summaries.ts'
import { resolveMountedChatForPane, subscribePaneMountedChat } from './mounted-chat-control.ts'
import { messageNodeTarget } from './reading-anchor.ts'
import type { WorkspaceTranslate } from './locales.ts'

/** The displayed occurrence owns both the committed source window and the mounted Chat. */
export function SourceTurnTimeline({ ctx, reference, owner }: { ctx: Context; reference: SessionReference; owner: HTMLElement }) {
    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
    const session = reference.binding.session as RemotePaneSession
    return session.turnDirectory && session.readingView ? <TurnTimelineScrubber session={session} owner={owner}
        language={language} t={ctx.locale.bind('hapiWorkspace')}/> : null
}

type TimelinePane = Pick<RemotePaneSession, 'turnDirectory' | 'sourceEpoch' | 'readingView' | 'loadThrough' | 'returnToLive'>

const TurnList = memo(function TurnList({ turns, t, preview, choose }: {
    turns: readonly SourceTurnSummary[]; t: WorkspaceTranslate; preview(turn: number): void; choose(turn: SourceTurnSummary): void
}) {
    return <ol className="hhpi-turn-list">{turns.map(item => <li key={item.turn}>
        <button type="button" onPointerEnter={() => preview(item.turn)} onFocus={() => preview(item.turn)} onClick={() => choose(item)}>
            <span>{t('timelineTurn', { n: item.turn })}</span> {item.title}
        </button>
    </li>)}</ol>
})

export function TurnTimelineScrubber({ session, owner, t, language }: {
    session: TimelinePane; owner: HTMLElement; t: WorkspaceTranslate; language: string
}) {
    const turns = useSyncExternalStore(session.turnDirectory.subscribe, session.turnDirectory.getSnapshot)
    const [open, setOpen] = useState(false), [preview, setPreview] = useState<number>()
    const [error, setError] = useState(false)
    const root = useRef<HTMLElement>(null), toggle = useRef<HTMLButtonElement>(null)
    const pending = useRef<AbortController | undefined>(undefined)
    const popup = useId()
    const observe = useCallback((notify: () => void) => {
        let stop: (() => void) | undefined
        const mounted = () => { stop?.(); stop = resolveMountedChatForPane(owner)?.subscribe(notify); notify() }
        const unmount = subscribePaneMountedChat(owner, mounted)
        mounted()
        return () => { unmount(); stop?.() }
    }, [owner])
    const current = useSyncExternalStore(observe, () => {
        const facts = resolveMountedChatForPane(owner)?.read()
        if (facts?.following && !session.readingView?.snapshot.getSnapshot().hasAfter) return turns.at(-1)?.turn
        const node = facts?.anchor && session.readingView?.reads.get('chat')?.nodes.get(facts.anchor.key)
        return node && (node.location.kind === 'step' || node.location.kind === 'turn') ? node.location.turn.turn : undefined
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
                if (control) {
                    const view = session.readingView
                    const target = messageNodeTarget(view?.reads.get('chat'), item.anchorSeq, view?.snapshot.getSnapshot().entries)
                    if (!target) throw new Error('Missing turn anchor')
                    await control.reveal({ key: target.key, seq: item.anchorSeq }, signal)
                }
            } else {
                await session.returnToLive(signal)
                signal.throwIfAborted()
                await resolveMountedChatForPane(owner)?.toLatest(signal)
            }
            signal.throwIfAborted()
            setOpen(false); toggle.current?.focus({ preventScroll: true })
        } catch (cause) {
            if (!signal.aborted && !(cause instanceof Error && cause.name === 'AbortError')) setError(true)
        }
    }, [session, owner, epoch])
    if (turns.length < 2) return null
    const currentIndex = turns.findIndex(item => item.turn === current)
    const previewIndex = turns.findIndex(item => item.turn === preview)
    const index = previewIndex >= 0 ? previewIndex : Math.max(0, currentIndex)
    const item = turns[index]!
    const currentTurn = turns[currentIndex]
    const position = currentTurn && turns[0]!.turn === 1 && turns.at(-1)!.turn === turns.length
        ? t('timelinePosition', { n: currentTurn.turn, total: turns.length })
        : currentTurn ? t('timelineTurn', { n: currentTurn.turn }) : t('timelineLabel')
    return <nav className="hhpi-turn-timeline" ref={root} aria-label={t('timelineLabel')}
        onKeyDown={event => {
            if (event.key === 'Escape' && open) {
                event.stopPropagation(); setOpen(false); toggle.current?.focus()
            }
        }}>
        <button type="button" ref={toggle} className="hhpi-turn-toggle" aria-expanded={open} aria-controls={popup}
            onClick={() => { setOpen(!open); setPreview(current); setError(false) }}>
            {position} ▾
        </button>
        {open && <div className="hhpi-turn-popover" id={popup}>
            <div className="hhpi-turn-heading"><strong>{t('timelineTurn', { n: item.turn })}</strong>
                <time>{new Date(item.time).toLocaleString(language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time></div>
            <p>{item.title}</p><small>{t('timelineTools', { n: item.toolCount })}</small>
            <input type="range" min={0} max={turns.length - 1} value={index} aria-label={t('timelineLabel')}
                aria-valuetext={t('timelineTurn', { n: item.turn })}
                onChange={event => setPreview(turns[event.currentTarget.valueAsNumber]?.turn)}
                onPointerUp={event => void choose(turns[event.currentTarget.valueAsNumber]!)}
                onPointerCancel={() => setPreview(current)}
                onKeyUp={event => {
                    if (['Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key))
                        void choose(turns[event.currentTarget.valueAsNumber]!)
                }}/>
            <TurnList turns={turns} t={t} preview={setPreview} choose={choose}/>
            {error && <p role="alert">{t('timelineSeekError')}</p>}
            <button type="button" className="hhpi-turn-latest" onClick={() => void choose()}>{t('timelineLatest')} ↓</button>
        </div>}
    </nav>
}
