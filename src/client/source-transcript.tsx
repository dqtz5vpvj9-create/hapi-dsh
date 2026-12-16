/** Decorate the official conversation rows while preserving their original plugin slots. */
import { createElement, startTransition, useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime, PropsRenderSlots, PropsRenderFactories, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TurnTailOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-attachment/client'
import { isSourceSessionId } from '../remote/protocol.ts'
import { ANTIGRAVITY_CARDS_DATA, AntigravityStepCards, antigravityTurnCardsDefinition } from './antigravity-cards.tsx'
import { streamingMarkdown } from './source-markdown.tsx'
import { normalizeMarkdownFileLinks } from './source-document-path.ts'
import { sourceToolBlocks } from './source-command-model.ts'
import { useLiveDisclosure } from './live-disclosure.ts'
import { SourcePlanActions, proposedPlanText } from './source-plan.tsx'
import type { SourceFileClient } from './source-workspace-provider.ts'
import { nativeMessageIdentity } from './native-question-presentation.ts'
import { sourceQuestion, sourceQuestionCallId } from '../shared/native-async-questions.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'

import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
type ChangeSummary = { seq: number; total: number; added: number; deleted: number }

export function WorkspaceReviewLink({ ctx, sessionId, turn, changes }: {
    ctx: Context; sessionId: SessionId; turn: number; changes: ChangeSummary
}) {
    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
    const zh = language.startsWith('zh')
    const { seq, total, added, deleted } = changes
    const address = `dsh-resource://changes-review/session/${encodeURIComponent(sessionId)}/${seq}/${turn}`
    return <button className="hhpi-review-changes" type="button" data-agent-id="dsh.web.hhpi.turn.changes"
        onClick={() => ctx.sidebarRight.openResourceIn(sessionId, address)}>
        {zh ? `本轮改动 · ${total} 个文件` : `${total} changed ${total === 1 ? 'file' : 'files'}`}
        <span>+{added}</span><span>−{deleted}</span>
    </button>
}

type Props = PropsRuntime<'conversation.chat.node', 'assistant-step'> & PropsRenderFactories
type OfficialProps = Props
    & Pick<PropsRenderSlots<'conversation.chat.reasoning.body' | 'conversation.chat.message.images'>, 'renderSlot'>

// A React transition cannot interrupt a single synchronous Markdown parse.
const reasoningPageSize = 16_384
function ReasoningPages({ text, zh, render }: { text: string; zh: boolean; render(page: string): ReactNode }) {
    const [selected, setSelected] = useState(0)
    const pages = Math.ceil(text.length / reasoningPageSize), page = Math.min(selected, pages - 1)
    // Move both sides of a page break past a UTF-16 surrogate pair.
    const boundary = (offset: number) => {
        const code = text.charCodeAt(offset)
        return code >= 0xdc00 && code <= 0xdfff ? offset + 1 : offset
    }
    return <div>{render(text.slice(boundary(page * reasoningPageSize), boundary((page + 1) * reasoningPageSize)))}
        <nav aria-label={zh ? '推理内容分页' : 'Reasoning pages'}>
            <button type="button" disabled={page === 0} onClick={() => startTransition(() => setSelected(page - 1))}>{zh ? '上一段' : 'Previous section'}</button>
            <span> {page + 1}/{pages} </span>
            <button type="button" disabled={page === pages - 1} onClick={() => startTransition(() => setSelected(page + 1))}>{zh ? '下一段' : 'Next section'}</button>
        </nav>
    </div>
}

const emptySubscribe = () => () => {}, emptySnapshot = () => undefined
export function NativeQuestionHistoryActions({ ctx, sessionId, session, messageId }: {
    ctx: Context; sessionId: SessionId; session?: RemoteSourceSession | undefined; messageId?: string | undefined
}) {
    const metadata = useSyncExternalStore(session?.metadata.subscribe ?? emptySubscribe, session?.metadata.getSnapshot ?? emptySnapshot)
    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
    const identity = metadata && nativeMessageIdentity(messageId, metadata.nativeId)
    const questions = identity ? metadata!.pendingRequests.filter(row => row.itemId === identity.itemId && row.turnId === identity.turnId && sourceQuestion(row))
        .sort((a, b) => Number(a.params.index) - Number(b.params.index)) : []
    if (!questions.length) return null
    const zh = language.startsWith('zh')
    return <div className="hhpi-question-history-actions">{questions.map(request => {
        const callId = sourceQuestionCallId(request)
        return <button type="button" key={callId} onClick={() => { ctx.get('userQuestionPanels')?.reveal(sessionId, callId) }}>
            {questions.length === 1 ? zh ? '回答问题' : 'Answer question' : `${zh ? '回答问题' : 'Answer question'} ${Number(request.params.index) + 1}`}
        </button>
    })}</div>
}

type ToolProps = PropsRuntime<'conversation.chat.node', 'tool-call'>

export function installSourceTranscript(ctx: Context, client?: SourceFileClient): () => void {
    // Track live QuestionCards currently rendered inside running assistant-step nodes
    // so conversation.chat.turnTail never duplicates the same question while running.
    const liveQuestionCounts = new Map<SessionId, Map<string, number>>()
    const liveQuestionSnapshots = new Map<SessionId, ReadonlySet<string>>()
    const liveQuestionListeners = new Set<() => void>()
    const emptyCallIds: ReadonlySet<string> = new Set()
    const notifyLiveQuestions = (): void => { for (const listener of liveQuestionListeners) listener() }
    const subscribeLiveQuestions = (listener: () => void): (() => void) => {
        liveQuestionListeners.add(listener)
        return () => { liveQuestionListeners.delete(listener) }
    }
    const getLiveQuestionCallIds = (sessionId: SessionId): ReadonlySet<string> =>
        liveQuestionSnapshots.get(sessionId) ?? emptyCallIds
    const updateLiveQuestions = (sessionId: SessionId, callIds: readonly string[], delta: 1 | -1): void => {
        if (!callIds.length) return
        let counts = liveQuestionCounts.get(sessionId)
        if (!counts) {
            if (delta < 0) return
            counts = new Map()
            liveQuestionCounts.set(sessionId, counts)
        }
        let changed = false
        for (const callId of callIds) {
            const prev = counts.get(callId) ?? 0
            const next = prev + delta
            if (next <= 0) {
                if (prev > 0) { counts.delete(callId); changed = true }
            } else {
                counts.set(callId, next)
                if (prev === 0) changed = true
            }
        }
        if (counts.size === 0) {
            liveQuestionCounts.delete(sessionId)
            liveQuestionSnapshots.delete(sessionId)
        } else if (changed) {
            liveQuestionSnapshots.set(sessionId, new Set(counts.keys()))
        }
        if (changed) notifyLiveQuestions()
    }

    type TailProps = PropsRuntime<'conversation.chat.turnTail'> & TurnTailOwnerProps
    function TurnCards(props: TailProps) {
        const stream = props.turn.data.source(ANTIGRAVITY_CARDS_DATA)
        const blocks = useSyncExternalStore(stream.subscribe, stream.getSnapshot)
        const readLive = useCallback(() => getLiveQuestionCallIds(props.sessionId), [props.sessionId])
        const liveCallIds = useSyncExternalStore(subscribeLiveQuestions, readLive)
        const visibleBlocks = useMemo(() => {
            if (!blocks?.length || liveCallIds.size === 0) return blocks
            return blocks.filter(block => !(
                block.kind === 'tool-call'
                && (block.name === 'ask_question' || block.name === 'AskUserQuestion')
                && liveCallIds.has(block.callId)
            ))
        }, [blocks, liveCallIds])
        const changes = (props.turn.end as { workspaceChanges?: ChangeSummary } | undefined)?.workspaceChanges
        return <>
            {visibleBlocks?.length ? <AntigravityStepCards ctx={ctx} sessionId={props.sessionId} blocks={visibleBlocks}
                session={props.sessionBinding?.session as RemoteSourceSession | undefined}/> : null}
            {changes && <WorkspaceReviewLink ctx={ctx} sessionId={props.sessionId} turn={props.turn.turn} changes={changes}/>}
        </>
    }
    const stopDefinition = ctx.get('uiConversation')?.events.register(antigravityTurnCardsDefinition)
    const stopTail = ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail', id: 'hhpi.antigravity-turn-cards', order: 15,
    }, (props: TailProps) => isSourceSessionId(props.sessionId) ? <TurnCards {...props}/> : null))
    const stopNodes = ctx.slots.inject('conversation.chat.node', () => {
        const decorate = (key: 'assistant-step' | 'tool-call', register: (entry: StoredEntry, track: (component: unknown) => void) => () => void) => {
            let original: StoredEntry | undefined, wrapped: unknown, remove: (() => void) | undefined, updating = false
            const reconcile = () => {
                if (updating) return
                const entry = ctx.slots.entries('conversation.chat.node').find(value => value.options.key === key && value.component !== wrapped)
                if (entry === original) return
                updating = true
                try {
                    remove?.(); remove = undefined; wrapped = undefined; original = entry
                    remove = entry ? register(entry, component => { wrapped = component }) : undefined
                } finally { updating = false }
            }
            const stop = ctx.slots.subscribe('conversation.chat.node', reconcile); reconcile()
            return () => { stop(); remove?.() }
        }
        const assistant = decorate('assistant-step', (entry, track) => {
            const Official = entry.component as ComponentType<OfficialProps>
            const fallbackLocaleNs = entry.locale ?? 'chat'
            function SourceNode(props: Props) {
                const activeLanguage = useSyncExternalStore(
                    listener => ctx.get('locale')?.subscribe(listener) ?? (() => {}),
                    () => ctx.get('locale')?.getSnapshot().active ?? 'en',
                )
                const fallbackT = useMemo(() => {
                    void activeLanguage
                    const loc = ctx.get('locale')
                    return loc ? (loc.bind(fallbackLocaleNs as never) as (key: string) => string) : (key: string) => key
                }, [activeLanguage])
                const source = isSourceSessionId(props.sessionId), running = props.node.data.status === 'running'
                const useDisclosure = useMemo(() => function useSourceDisclosure() {
                    return useLiveDisclosure(props.useDisclosure, running)
                }, [props.useDisclosure, running])
                const body = source && props.groupPart !== 'reasoning', blocks = props.node.data.blocks
                const normalizedNode = useMemo(() => {
                    if (!source || !blocks.some(block => (block.kind === 'text' || block.kind === 'reasoning') && (/file:\/\//iu.test(block.text) || block.kind === 'text' && running && block.text.includes('$$')))) return props.node
                    return {
                        ...props.node,
                        data: {
                            ...props.node.data,
                            blocks: blocks.map(block => {
                                if (block.kind === 'text' && (/file:\/\//iu.test(block.text) || running && block.text.includes('$$'))) {
                                    return { ...block, text: normalizeMarkdownFileLinks(streamingMarkdown(block.text, !running)) }
                                }
                                if (block.kind === 'reasoning' && /file:\/\//iu.test(block.text)) {
                                    return { ...block, text: normalizeMarkdownFileLinks(block.text) }
                                }
                                return block
                            }),
                        },
                    }
                }, [props.node, blocks, source, running])
                const plan = body ? proposedPlanText(blocks) : null
                const liveQuestions = useMemo(() => (body && running
                    ? blocks.filter(b => b.kind === 'tool-call' && (b.name === 'ask_question' || b.name === 'AskUserQuestion'))
                    : []), [body, running, blocks])
                const liveQuestionKey = liveQuestions.map(b => b.kind === 'tool-call' ? b.callId : '').join('\0')
                useLayoutEffect(() => {
                    const ids = liveQuestionKey ? liveQuestionKey.split('\0').filter(Boolean) : []
                    if (!ids.length) return
                    updateLiveQuestions(props.sessionId, ids, 1)
                    return () => { updateLiveQuestions(props.sessionId, ids, -1) }
                }, [props.sessionId, liveQuestionKey])
                const session = props.sessionBinding?.session as RemoteSourceSession | undefined
                const official = props as OfficialProps
                const renderSlot: OfficialProps['renderSlot'] = (name, owner, ...options) => {
                    if (source && name === 'conversation.chat.reasoning.body' && 'text' in owner
                        && typeof owner.text === 'string' && owner.text.length > 50_000) {
                        return <ReasoningPages text={owner.text} zh={ctx.locale.getSnapshot().active.startsWith('zh')}
                            render={text => official.renderSlot(name, { ...owner, text, rawText: text }, ...options)}/>
                    }
                    return official.renderSlot(name, owner, ...options)
                }
                const officialCompat = {
                    ...official,
                    ...(typeof official.usePresentation === 'function' ? {} : {
                        usePresentation: (selector?: (policy: Record<string, unknown>) => unknown) => typeof selector === 'function' ? selector({}) : {},
                    }),
                    ...('fileMentions' in official && typeof official.fileMentions === 'function' ? {} : {
                        fileMentions: () => undefined,
                    }),
                    ...('t' in official && typeof official.t === 'function' ? {} : {
                        t: fallbackT,
                    }),
                    ...(typeof official.useContextMenu === 'function' ? {} : {
                        useContextMenu: () => ({ getTriggerProps: () => ({}) }),
                    }),
                    ...('resolveFilePath' in official && typeof official.resolveFilePath === 'function' ? {} : {
                        resolveFilePath: (p: string) => p,
                    }),
                    ...(typeof official.useTurnData === 'function' ? {} : {
                        useTurnData: () => undefined,
                    }),
                } as OfficialProps
                return <>{createElement(Official, { ...officialCompat, renderSlot, node: normalizedNode, useDisclosure: source ? useDisclosure : props.useDisclosure })}
                    {liveQuestions.length > 0 && <AntigravityStepCards ctx={ctx} sessionId={props.sessionId} blocks={liveQuestions} session={session}/>}
                    {plan && !running && <SourcePlanActions key={`${props.sessionId}:${props.node.key}`} ctx={ctx} sessionId={props.sessionId} planId={props.node.key} text={plan} session={session}/>}
                    {body && <NativeQuestionHistoryActions ctx={ctx} sessionId={props.sessionId} session={session} messageId={props.node.data.finalNode?.messageId}/>}
                </>
            }
            track(SourceNode)
            return ctx.slots.register({ name: 'conversation.chat.node', key: 'assistant-step', priority: (entry.options.priority ?? 0) - 1, delegate: entry }, SourceNode)
        })
        const tool = decorate('tool-call', (entry, track) => {
            const Official = entry.component as ComponentType<ToolProps>
            function SourceToolNode(props: ToolProps) {
                const { root } = props.node.data
                if (!isSourceSessionId(props.sessionId) || root.name !== 'send_message') return <Official {...props}/>
                const adapted = sourceToolBlocks(root, 'send_message')[0] ?? root
                return <Official {...props} node={{ ...props.node, data: { ...props.node.data, root: adapted } }}/>
            }
            track(SourceToolNode)
            return ctx.slots.register({ name: 'conversation.chat.node', key: 'tool-call', priority: (entry.options.priority ?? 0) - 1, delegate: entry }, SourceToolNode)
        })
        return () => { tool(); assistant() }
    })
    return () => { stopNodes(); stopTail(); stopDefinition?.() }
}
