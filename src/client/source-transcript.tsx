/** Decorate the official conversation rows while preserving their original plugin slots. */
import { createElement, useMemo, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime, PropsRenderSlots, PropsRenderFactories, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import type { TurnTailOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-attachment/client'
import { isSourceSessionId, parseSourceSessionId } from '../remote/protocol.ts'
import { ANTIGRAVITY_CARDS_DATA, AntigravityStepCards, antigravityTurnCardsDefinition } from './antigravity-cards.tsx'
import { sourceToolBlocks } from './source-command-model.ts'
import { useLiveDisclosure } from './live-disclosure.ts'
import { SourcePlanActions, proposedPlanText } from './source-plan.tsx'
import type { SourceFileClient } from './source-workspace-provider.ts'
import { nativeMessageIdentity } from './native-question-presentation.ts'
import { sourceQuestion, sourceQuestionCallId } from '../shared/native-async-questions.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'

import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RemotePaneSession } from './remote-reading-session.ts'
import { TurnTimelineScrubber } from './turn-timeline-scrubber.tsx'

/** The displayed occurrence owns both the committed source window and the mounted Chat. */
export function SourceTurnTimeline({ ctx, reference, owner }: { ctx: Context; reference: SessionReference; owner: HTMLElement }) {
    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
    const session = reference.binding.session as RemotePaneSession
    return session.turnDirectory && session.readingView ? <TurnTimelineScrubber session={session} owner={owner}
        language={language} t={ctx.locale.bind('hapiWorkspace')}/> : null
}

type Props = PropsRuntime<'conversation.chat.node', 'assistant-step'> & PropsRenderFactories
type OfficialProps = Props
    & Pick<PropsRenderSlots<'conversation.chat.reasoning.body' | 'conversation.chat.message.images'>, 'renderSlot'>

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

function antigravitySession(id: SessionId): boolean {
    if (!isSourceSessionId(id)) return false
    try { return parseSourceSessionId(id).engine === 'antigravity' } catch { return false }
}

export function installSourceTranscript(ctx: Context, client?: SourceFileClient): () => void {
    type TailProps = PropsRuntime<'conversation.chat.turnTail'> & TurnTailOwnerProps
    function TurnCards(props: TailProps) {
        const stream = props.turn.data.source(ANTIGRAVITY_CARDS_DATA)
        const blocks = useSyncExternalStore(stream.subscribe, stream.getSnapshot)
        return blocks?.length ? <AntigravityStepCards ctx={ctx} sessionId={props.sessionId} blocks={blocks}
            session={props.sessionBinding?.session as RemoteSourceSession | undefined}/> : null
    }
    const stopDefinition = ctx.uiConversation?.events.register(antigravityTurnCardsDefinition)
    const stopTail = ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail', id: 'hhpi.antigravity-turn-cards', order: 15,
    }, (props: TailProps) => antigravitySession(props.sessionId) ? <TurnCards {...props}/> : null))
    const stopNodes = ctx.slots.inject('conversation.chat.node', () => {
        const decorate = (key: 'assistant-step' | 'tool-call', register: (entry: StoredEntry) => () => void) => {
            let original: StoredEntry | undefined, remove: (() => void) | undefined, updating = false
            const reconcile = () => {
                if (updating) return
                const entry = ctx.slots.entries('conversation.chat.node').find(value => value.options.key === key && !(original && value.delegate === original))
                if (entry === original) return
                updating = true
                try {
                    remove?.(); original = entry; remove = entry ? register(entry) : undefined
                } finally { updating = false }
            }
            const stop = ctx.slots.subscribe('conversation.chat.node', reconcile); reconcile()
            return () => { stop(); remove?.() }
        }
        const assistant = decorate('assistant-step', entry => {
            const Official = entry.component as ComponentType<OfficialProps>
            function SourceNode(props: Props) {
                const source = isSourceSessionId(props.sessionId), running = props.node.data.status === 'running'
                const useDisclosure = useMemo(() => function useSourceDisclosure() {
                    return useLiveDisclosure(props.useDisclosure, running)
                }, [props.useDisclosure, running])
                const body = source && props.groupPart !== 'reasoning', blocks = props.node.data.blocks
                const plan = body ? proposedPlanText(blocks) : null
                const session = props.sessionBinding?.session as RemoteSourceSession | undefined
                return <>{createElement(Official, { ...props as OfficialProps, useDisclosure: source ? useDisclosure : props.useDisclosure })}
                    {plan && !running && <SourcePlanActions key={`${props.sessionId}:${props.node.key}`} ctx={ctx} sessionId={props.sessionId} planId={props.node.key} text={plan} session={session}/>}
                    {body && <NativeQuestionHistoryActions ctx={ctx} sessionId={props.sessionId} session={session} messageId={props.node.data.finalNode?.messageId}/>}
                </>
            }
            return ctx.slots.register({ name: 'conversation.chat.node', key: 'assistant-step', priority: (entry.options.priority ?? 0) - 1, delegate: entry }, SourceNode)
        })
        const tool = decorate('tool-call', entry => {
            const Official = entry.component as ComponentType<ToolProps>
            function SourceToolNode(props: ToolProps) {
                const { root } = props.node.data
                if (!antigravitySession(props.sessionId)) return <Official {...props}/>
                // The existing DSH send_message registration wins over source aliases.
                // Supply its native view with the AGY recipient on this source only.
                if (root.name === 'send_message') {
                    const adapted = sourceToolBlocks(root, 'send_message')[0] ?? root
                    return <Official {...props} node={{ ...props.node, data: { ...props.node.data, root: adapted } }}/>
                }
                return <Official {...props}/>
            }
            return ctx.slots.register({ name: 'conversation.chat.node', key: 'tool-call', priority: (entry.options.priority ?? 0) - 1, delegate: entry }, SourceToolNode)
        })
        return () => { tool(); assistant() }
    })
    return () => { stopNodes(); stopTail(); stopDefinition?.() }
}
