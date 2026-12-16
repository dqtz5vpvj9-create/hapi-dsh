import { useSharedWorkspacePane } from './surface/pane-context.tsx'
import { userErrorText } from './error-policy.ts'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AssistantBlock, ConversationMatch, ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, MarkdownText, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isAbsoluteWorkspacePath, fileAddressFor, workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import { randomId } from './random-id.ts'
import type { RemotePaneSession } from './remote-reading-session.ts'
import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RemoteSourceSession } from './remote-sessions.ts'
import { loadWorkspaceArtifact, readWorkspaceArtifactBytes } from './artifact-content.ts'
import type { SourceFileContext } from './source-workspace-provider.ts'
import { normalizeMarkdownFileLinks } from './source-document-path.ts'
import { SourceMarkdown, sourceMarkdownLabels } from './source-markdown.tsx'

type Artifact = { kind: 'artifact'; callId: string; path: string; summary: string; text?: string; excerpt: boolean }
type Question = { kind: 'question'; callId: string; index: number; question: string; options: Map<string, string>; multi: boolean }
type Card = Artifact | Question
const brainDocument = /[/\\]\.gemini[/\\]antigravity-cli[/\\]brain[/\\][^/\\]+[/\\][^/\\]+\.(?:md|png|jpe?g|webp|svg|html|json)$/i
const noUpdates = () => () => {}, noMetadata = () => undefined
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

const questionTool = (name: string) => name === 'ask_question' || name === 'AskUserQuestion'
export function cardTool(name: string): boolean {
    return name === 'write_file' || name === 'edit_file' || questionTool(name)
}

export const ANTIGRAVITY_CARDS_DATA = 'hhpi-antigravity-cards'
declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
    interface ConversationTurnDataMap { 'hhpi-antigravity-cards': readonly AssistantBlock[] }
}

function collectTurnCalls(state: readonly AssistantBlock[], { event }: ConversationMatch): readonly AssistantBlock[] {
    let blocks: AssistantBlock[] | undefined
    function add(callId: string, name: string, argsRaw: string) {
        if (!cardTool(name)) return
        const current = blocks ?? state
        const index = current.findIndex(block => block.kind === 'tool-call' && block.callId === callId)
        const previous = current[index]
        if (previous?.kind === 'tool-call' && previous.name === name
            && (previous.argsRaw === argsRaw || /^\s*(?:\{\s*\})?\s*$/u.test(argsRaw))) return
        blocks ??= [...state]
        blocks[index < 0 ? blocks.length : index] = { kind: 'tool-call', callId, name, argsRaw }
    }
    if (event.type === 'tool/call') {
        const { callId, name, arguments: argsRaw } = event.data
        add(callId, name, argsRaw)
    } else if (event.type === 'assistant/message') {
        for (const block of event.data.message.content) {
            if (block.type === 'tool-call') add(block.id, block.name, block.arguments)
        }
    }
    return blocks ?? state
}

export const antigravityTurnCardsDefinition: ConversationNodeDefinition<readonly AssistantBlock[]> = {
    kind: ANTIGRAVITY_CARDS_DATA,
    match(event) {
        if (event.type === 'tool/call' && cardTool(event.data.name)
            || event.type === 'assistant/message' && event.data.message.content.some(b => b.type === 'tool-call' && cardTool(b.name))) {
            return { id: String(event.data.turn), role: 'start' }
        }
        return null
    },
    start(_context, match) { return collectTurnCalls([], match) },
    update(context, match) { return collectTurnCalls(context.state, match) },
    buildLocationData(context, scope, previous) {
        if (scope !== 'turn') return null
        const value = context.state ?? context.matches.reduce(collectTurnCalls, [] as readonly AssistantBlock[])
        if (!value.length) return null
        if (previous?.kind === 'turn' && previous.key === ANTIGRAVITY_CARDS_DATA && previous.value === value) return previous
        return { kind: 'turn', turn: Number(context.id), key: ANTIGRAVITY_CARDS_DATA, value }
    },
}

function unwrapCompactValue(value: unknown, prefix: '"' | '{' | '['): unknown {
    if (typeof value !== 'string') return value
    const trimmed = value.trim()
    if (!trimmed.startsWith(prefix) || (prefix === '"' && !trimmed.endsWith('"'))) return value
    try { return JSON.parse(trimmed) } catch { return value }
}

function stepCards(blocks: readonly AssistantBlock[]): Card[] {
    const cards = new Map<string, Card>()
    for (const block of blocks) {
        if (block.kind !== 'tool-call' || !cardTool(block.name)) continue
        let args: unknown
        try { args = JSON.parse(block.argsRaw) } catch { continue }
        if (!record(args)) continue
        if (questionTool(block.name)) {
            const questions = unwrapCompactValue(args.questions, '[')
            if (!Array.isArray(questions)) continue
            questions.forEach((item: unknown, index: number) => {
                if (!record(item) || typeof item.question !== 'string' || !item.question.trim()) return
                const options = new Map<string, string>()
                for (const option of Array.isArray(item.options) ? item.options : []) {
                    const label = record(option) ? option.label : option
                    if (typeof label === 'string' && label.trim()) options.set(label, record(option) && typeof option.description === 'string' ? option.description : '')
                }
                cards.set(JSON.stringify([block.callId, index]), { kind: 'question', callId: block.callId, index,
                    question: item.question, options, multi: item.is_multi_select === true || item.multiSelect === true })
            })
            continue
        }
        const path = unwrapCompactValue(args.Path, '"')
        if (typeof path !== 'string' || !path.trim()) continue
        const previous = cards.get(path)
        const meta = unwrapCompactValue(args.ArtifactMetadata, '{')
        if (!record(meta) && !brainDocument.test(path) && previous?.kind !== 'artifact') continue
        const summary = record(meta) && typeof meta.Summary === 'string' ? meta.Summary : previous?.kind === 'artifact' ? previous.summary : ''
        const excerpt = block.name === 'edit_file'
        const content = unwrapCompactValue(excerpt ? args.Replacement : args.Content, '"')
        cards.set(path, { kind: 'artifact', callId: block.callId, path, summary, excerpt, ...(typeof content === 'string' ? { text: content } : {}) })
    }
    return [...cards.values()]
}

export function loadedArtifacts(entries: readonly SessionEventLikeEntry[]) {
    const artifacts = new Map<string, { turn: number; path: string }>()
    const add = (turn: number, name: string, callId: string, argsRaw: string) => {
        if (name !== 'write_file' && name !== 'edit_file') return
        for (const card of stepCards([{ kind: 'tool-call', name, callId, argsRaw }])) {
            if (card.kind === 'artifact') artifacts.set(card.path, { turn, path: card.path })
        }
    }
    for (const { event } of entries) {
        if (event.type === 'tool/call') add(event.data.turn, event.data.name, event.data.callId, event.data.arguments)
        if (event.type === 'assistant/message') for (const block of event.data.message.content) {
            if (block.type === 'tool-call') add(event.data.turn, block.name, block.id, block.arguments)
        }
    }
    return [...artifacts.values()]
}

async function copyPath(path: string) {
    try { await navigator.clipboard.writeText(path); return } catch { /* Try legacy clipboard support. */ }
    const focus = document.activeElement
    const field = document.createElement('textarea')
    field.value = path
    field.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
    document.body.append(field)
    try {
        field.focus({ preventScroll: true }); field.select()
        if (!document.execCommand('copy')) throw new Error('Copy failed')
    } finally { field.remove(); if (focus instanceof HTMLElement) focus.focus({ preventScroll: true }) }
}

function insideWorkspace(path: string, cwd?: string): boolean {
    if (!cwd || !isAbsoluteWorkspacePath(cwd) || path.split(/[/\\]/).includes('..') || /[\u0000-\u001f]/.test(path)) return false
    const windows = /^(?:[a-z]:[/\\]|[/\\]{2})/i.test(cwd)
    const normalize = (value: string) => windows ? value.replaceAll('\\', '/').toLowerCase() : value
    if (!isAbsoluteWorkspacePath(path)) return !/^(?:[a-z]:|\\)/i.test(path)
    return normalize(path).startsWith(normalize(cwd).replace(/\/+$/, '') + '/')
}

function ArtifactCard({ card, sessionId, ctx, cwd, language }: {
    card: Artifact; sessionId: SessionId; ctx: Context; cwd: string | undefined; language: string
}) {
    const pane = useSharedWorkspacePane()
    const openFile = (address: string, line?: number) => {
        const options = line === undefined ? {} : { params: { line } }
        if (pane) pane.openResource(address, options)
        else ctx.sidebarRight.openResourceIn(sessionId, address, options)
    }
    const [preview, setPreview] = useState(false), [error, setError] = useState('')
    const zh = language.startsWith('zh'), title = workspaceTitleOf(card.path)
    const image = /\.(?:png|jpe?g|webp|svg)$/i.test(card.path)
    const routed = insideWorkspace(card.path, cwd) || Boolean(cwd && brainDocument.test(card.path) && !card.path.split(/[/\\]/).includes('..'))
    const [imageUrl, setImageUrl] = useState('')
    const [files, setFiles] = useState<SourceFileContext>()
    const hasInlineText = !image && card.text !== undefined
    useEffect(() => {
        if (!preview) return
        const client = ctx.get?.('sourceFiles')
        if (!client) return
        const lifetime = new AbortController()
        let url: string | undefined
        const load = async () => {
            const access = ctx.hhpiSessions.captureWorkspaceAccess(sessionId)
            const signal = AbortSignal.any([lifetime.signal, access.signal])
            access.signal.addEventListener('abort', () => setPreview(false), { once: true, signal: lifetime.signal })
            const context = await client.resolve(sessionId, signal)
            signal.throwIfAborted()
            access.assertCurrent()
            if (context.owner.scope !== access.scope || context.owner.binding.target.sessionId !== sessionId) throw new Error('The document owner changed.')
            if (image && routed) {
                const resource = { target: context.owner.binding.target, document: { kind: 'file' as const, path: card.path } }
                const loaded = await loadWorkspaceArtifact({ resolve: async () => context }, resource, signal)
                const { metadata } = loaded
                if (!/^image\/(?:png|jpeg|webp|svg\+xml)$/i.test(metadata.mimeType)) throw new Error('Unsupported image format.')
                const bytes = await readWorkspaceArtifactBytes(loaded, signal)
                signal.throwIfAborted()
                url = URL.createObjectURL(new Blob([bytes], { type: metadata.mimeType }))
                setImageUrl(url)
            }
            setFiles(context)
        }
        void load().catch(cause => {
            if (lifetime.signal.aborted) return
            if (hasInlineText) { setFiles(undefined); return }
            setError(userErrorText(cause, language))
            setPreview(false)
        })
        return () => { lifetime.abort(); if (url) URL.revokeObjectURL(url); setImageUrl(''); setFiles(undefined) }
    }, [ctx, sessionId, preview, language, image, routed, card.path, hasInlineText])
    return <section className="hhpi-agy-artifact-card" aria-label={title}>
        <header><small>{zh ? '文档产物' : 'Artifact'}</small><strong style={{ overflowWrap: 'anywhere' }}>{title}</strong></header>
        {card.summary && <p>{card.summary}</p>}
        <div className="hhpi-agy-card-actions">
            <Button size="sm" variant="outline" disabled={image ? !routed || !ctx.get?.('sourceFiles') : card.text === undefined} onClick={() => { setError(''); setPreview(true) }}>{zh ? '预览文档' : 'Preview'}</Button>
            <Button size="sm" variant="ghost" onClick={async () => {
                try { await copyPath(card.path); setError('') }
                catch { setError(zh ? '复制失败，请手动复制路径。' : 'Copy failed. Copy the path manually.') }
            }}>{zh ? '复制路径' : 'Copy path'}</Button>
            {routed && <Button size="sm" variant="ghost" onClick={() => openFile(fileAddressFor(sessionId, cwd, card.path))}>
                {zh ? '打开文件' : 'Open file'}</Button>}
        </div>
        {error && <p role="alert">{userErrorText(error, zh ? 'zh' : 'en')} <code style={{ overflowWrap: 'anywhere', wordBreak: 'break-all' }}>{card.path}</code></p>}
        {preview && <Modal open onClose={() => setPreview(false)} title={title} closeLabel={zh ? '关闭' : 'Close'}
            contentClassName="hhpi-agy-preview" {...(card.excerpt ? { description: zh ? '本次编辑的替换内容' : 'Replacement from this edit' } : {})}>
            {image ? (imageUrl ? <img src={imageUrl} alt={title} style={{ maxWidth: '100%' }}/> : <p role="status">{zh ? '正在读取图片…' : 'Loading image…'}</p>) : files ? <SourceMarkdown text={card.text ?? ''} complete context={files} language={language} documentPath={card.path}
                fileDrag={ctx.fileDrag.actions} openFile={(path, line) => {
                    openFile(fileAddressFor(sessionId, files.owner.binding.root, path),
                        line)
                    setPreview(false)
                }}/> : <MarkdownText text={normalizeMarkdownFileLinks(card.text ?? '')} labels={sourceMarkdownLabels(language)} />}
        </Modal>}
    </section>
}

// All pane bindings of one native session share its metadata owner. Keep the
// admission through row virtualization and through a tool-to-reply handoff.
type Answer = { choices: readonly string[]; waitingFor?: string; rejected?: boolean; error?: string }
const answers = new WeakMap<RemoteSourceSession['metadata'], Map<string, SnapshotStore<Answer | null>>>()
function questionAnswer(owner: RemoteSourceSession['metadata'] | undefined, key: string) {
    if (!owner) return undefined
    let questions = answers.get(owner)
    if (!questions) { questions = new Map(); answers.set(owner, questions) }
    let answer = questions.get(key)
    if (!answer) { answer = createSnapshotStore<Answer | null>(null); questions.set(key, answer) }
    return answer
}

function QuestionCard({ card, session, sessionId, questionKey, canSend, isCurrent, zh }: {
    card: Question; session: RemoteSourceSession | undefined; sessionId: SessionId; questionKey: string; canSend: boolean; isCurrent(): boolean; zh: boolean
}) {
    const [selection, select] = useState<string[]>([]), [reply, setReply] = useState('')
    const owner = session?.metadata
    const answer = useMemo(() => questionAnswer(owner, questionKey), [owner, questionKey])
    const attempt = useSyncExternalStore(answer?.subscribe ?? noUpdates, answer?.getSnapshot ?? noMetadata)
    // An uncertain transport receipt can settle after this row moves to another pane.
    useEffect(() => {
        const deliveries = session?.deliveries
        if (!answer || !attempt?.waitingFor || !deliveries) return
        const reconcile = () => {
            if (answer.getSnapshot() !== attempt) return
            const entry = deliveries.getSnapshot().find(item => item.operation.operationId === attempt.waitingFor)
            if (entry?.state === 'rejected') answer.set({ choices: attempt.choices, rejected: true, error: entry.message })
            else if (!entry || entry.state === 'accepted' || entry.state === 'owner-accepted') answer.set({ choices: attempt.choices })
        }
        const stop = deliveries.subscribe(reconcile)
        reconcile()
        return stop
    }, [session, answer, attempt])
    const submitted = attempt && !attempt.rejected ? attempt : undefined
    const disabled = !canSend || !!submitted
    const send = async (choices: string[]) => {
        const previous = answer?.getSnapshot()
        if (!session || !canSend || !isCurrent() || !answer || (previous && !previous.rejected) || !choices.length) return
        answer.set({ choices })
        try {
            const operationId = randomId()
            const receipt = await session.operate({ sessionId, operationId, kind: 'send', text: choices.join(', ') })
            if (receipt.status === 'indeterminate') answer.set({ choices, waitingFor: operationId, error: receipt.message })
            if (receipt.status === 'rejected') answer.set({ choices, rejected: true, error: receipt.message })
        } catch (cause) { answer.set({ choices, rejected: true, error: cause instanceof Error ? cause.message : String(cause) }) }
    }
    return <section className="hhpi-agy-question-card" aria-label={card.question}>
        <strong>{card.question}</strong>
        <div className="hhpi-agy-card-actions">{[...card.options].map(([option, description]) => <Button key={option} size="sm" variant="outline" title={description || undefined}
            aria-pressed={(submitted?.choices ?? selection).includes(option)} disabled={disabled} onClick={() => {
                if (card.multi) select(previous => previous.includes(option) ? previous.filter(value => value !== option) : [...previous, option])
                else { select([option]); void send([option]) }
            }}>{option}</Button>)}</div>
        {!card.options.size && <input aria-label={card.question} value={submitted?.choices[0] ?? reply} disabled={disabled} onChange={event => setReply(event.target.value)}/>}
        {(card.multi || !card.options.size) && <Button size="sm" variant="primary" disabled={disabled || !(card.options.size ? selection.length : reply.trim())}
            onClick={() => void send(card.options.size ? selection : [reply.trim()])}>{zh ? '发送回答' : 'Send answer'}</Button>}
        {attempt?.error && <p role="alert">{userErrorText(attempt.error, zh ? 'zh' : 'en')}</p>}
    </section>
}

// All turn-tail cards in the pane share the same accepted event array. Index
// its later turns and user messages once, including on a cold transcript load.
const settledByWindow = new WeakMap<readonly SessionEventLikeEntry[], ReadonlySet<string>>()
function settledQuestions(entries: readonly SessionEventLikeEntry[]): ReadonlySet<string> {
    const prior = settledByWindow.get(entries)
    if (prior) return prior
    const settled = new Set<string>()
    let userSeq = -1, latestTurn = -1
    for (let i = entries.length - 1; i >= 0; --i) {
        const { event } = entries[i]!
        if (event.type === 'user/message') userSeq = Math.max(userSeq, event.seq)
        const data = event.data
        if (!record(data) || !('turn' in data) || typeof data.turn !== 'number') continue
        if (event.seq < userSeq || data.turn < latestTurn) {
            if (event.type === 'tool/call' && questionTool(event.data.name)) settled.add(event.data.callId)
            if (event.type === 'assistant/message') for (const block of event.data.message.content) {
                if (block.type === 'tool-call' && questionTool(block.name)) settled.add(block.id)
            }
        }
        latestTurn = Math.max(latestTurn, data.turn)
    }
    settledByWindow.set(entries, settled)
    return settled
}

export function AntigravityStepCards({ ctx, sessionId, session, blocks, toolCallId }: {
    ctx: Context; sessionId: SessionId; session?: RemoteSourceSession | undefined; blocks: readonly AssistantBlock[]; toolCallId?: string
}) {
    const cards = useMemo(() => stepCards(blocks), [blocks])
    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
    const metadata = useSyncExternalStore(session?.metadata.subscribe ?? noUpdates, session?.metadata.getSnapshot ?? noMetadata)
    const reading = (session as unknown as RemotePaneSession | undefined)?.readingView?.snapshot ?? session?.eventSource
    const readWindow = (): { entries: readonly SessionEventLikeEntry[]; hasAfter?: boolean } | undefined => reading?.getSnapshot()
    const subscribe = useCallback((changed: () => void) => reading?.subscribe(changed) ?? (() => {}), [reading])
    const snapshot = useSyncExternalStore(subscribe, readWindow)
    const settled = snapshot && settledQuestions(snapshot.entries)
    const canSend = !snapshot?.hasAfter && metadata?.id === sessionId && metadata.capabilities.send && !sourceIsOffline(metadata)
    return <>{cards.filter(card => toolCallId === undefined || toolCallId === card.callId).map(card => {
        if (card.kind === 'artifact') return <ArtifactCard key={card.path} card={card} ctx={ctx} sessionId={sessionId}
            cwd={metadata?.id === sessionId ? metadata.cwd : undefined} language={language}/>
        const key = JSON.stringify([sessionId, card.callId, card.index, card.question, [...card.options.keys()], card.multi])
        return <QuestionCard key={key} questionKey={key} card={card} session={session} sessionId={sessionId} canSend={canSend && !settled?.has(card.callId)} isCurrent={() => {
            const current = readWindow(), metadata = session?.metadata.getSnapshot()
            return !!metadata && metadata.id === sessionId && metadata.capabilities.send && !sourceIsOffline(metadata)
                && (!current || !current.hasAfter && !settledQuestions(current.entries).has(card.callId))
        }} zh={language.startsWith('zh')}/>
    })}</>
}
