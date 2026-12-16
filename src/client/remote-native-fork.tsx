import { userErrorText } from './error-policy.ts'
/** A finalized native message names its original turn; display sequence numbers never define a fork. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isSourceSessionId, sourceSessionId } from '../remote/protocol.ts'
import { projectNativeAction, type NativeActionRecord } from './remote-operation-contracts.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import { isAcpSourceEngine } from './remote-structured-input.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import { boundedSourceRead } from './remote-read-recovery.ts'
import { useWorkspacePane } from './surface/pane-context.tsx'

export function nativeForkTurn(messageId: string, nativeId: string): string | undefined {
  const parts = messageId.split(':')
  if (parts.length !== 4 || parts[0] !== 'codex') return undefined
  try {
    const [thread, turn, item] = parts.slice(1).map(decodeURIComponent)
    return thread === nativeId && turn && item ? turn : undefined
  } catch { return undefined }
}

export function acpForkTurn(messageId: string, nativeId: string, turnHint?: number, session?: Pick<RemoteSourceSession, 'history'>): string | undefined {
  if (typeof turnHint === 'number' && Number.isSafeInteger(turnHint) && turnHint >= 0) {
    return `turn:${turnHint}`
  }
  const entries = typeof session?.history?.entriesAfter === 'function' ? session.history.entriesAfter(-1) : undefined
  if (entries) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const event = entries[i]?.event
      if (event?.type === 'assistant/message' && event.data?.message?.id === messageId
        && typeof event.data.turn === 'number' && Number.isSafeInteger(event.data.turn) && event.data.turn >= 0) {
        return `turn:${event.data.turn}`
      }
    }
  }
  if (nativeId && messageId.startsWith(`${nativeId}:`)) {
    const suffix = messageId.slice(nativeId.length + 1)
    const turnStep = /^(\d+):(\d+)$/.exec(suffix)
    if (turnStep) return `turn:${turnStep[1]}`
    const explicitTurn = /^turn:(\d+)(?::.*)?$/.exec(suffix)
    if (explicitTurn) return `turn:${explicitTurn[1]}`
    const stepKey = /^(\d+)(?:_\d+)?$/.exec(suffix)
    if (stepKey) return `turn:${stepKey[1]}`
  }
  const historyPrefix = /^[a-z0-9-]+-history:/.exec(messageId)
  if (historyPrefix && nativeId) {
    const rest = messageId.slice(historyPrefix[0].length)
    if (rest.startsWith(`${nativeId}:`)) {
      const indexMatch = /^(\d+)$/.exec(rest.slice(nativeId.length + 1))
      if (indexMatch) return `turn:${indexMatch[1]}`
    }
  }
  return undefined
}

const noRecords: readonly NativeActionRecord[] = []
const emptyStore = { subscribe: () => () => {}, getSnapshot: () => noRecords }

export function RemoteNativeForkAction({ session, messageId, finished, chinese, open, turnHint }: {
  session: RemoteSourceSession; messageId: string; finished: boolean; chinese: boolean; open(sessionId: string): void; turnHint?: number | undefined
}) {
  const metadata = useSyncExternalStore(session.metadata.subscribe, session.metadata.getSnapshot)
  const isCodex = Boolean(metadata.codex)
  const isAcp = !isCodex && isAcpSourceEngine(metadata.engine)
  const owner = session.nativeActions, intent = `fork:${messageId}`
  const turn = isCodex ? nativeForkTurn(messageId, metadata.nativeId)
    : isAcp ? acpForkTurn(messageId, metadata.nativeId, turnHint, session) : undefined
  const store = useMemo(() => owner?.view(session.sessionId) ?? emptyStore, [owner, session])
  const { active: original, pending, applied, resumable } = projectNativeAction(useSyncExternalStore(store.subscribe, store.getSnapshot), intent)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [acpForkSupported, setAcpForkSupported] = useState(false)
  const generation = useRef(0), gate = useRef(false)
  const lifetime = useRef<AbortController | null>(null)
  useEffect(() => {
    const active = new AbortController(); lifetime.current = active
    ++generation.current; gate.current = false; setBusy(false); setError('')
    return () => { ++generation.current; active.abort(); if (lifetime.current === active) lifetime.current = null }
  }, [owner, session, messageId])
  useEffect(() => {
    if (!isAcp || !turn || !finished || !owner) { setAcpForkSupported(false); return }
    const directory = session.sourceDirectory?.()
    if (!directory) { setAcpForkSupported(false); return }
    const abort = new AbortController()
    void directory.capabilities(abort.signal).then(cap => {
      if (!abort.signal.aborted) setAcpForkSupported(cap.methods['thread/fork'] === 'write')
    }, () => {
      if (!abort.signal.aborted) setAcpForkSupported(false)
    })
    return () => abort.abort()
  }, [isAcp, turn, finished, owner, session, metadata.connection?.state])
  const tr = (en: string, zh: string) => chinese ? zh : en
  if ((!isCodex && !(isAcp && acpForkSupported)) || !turn || !finished || !owner) return null
  const run = async () => {
    const active = lifetime.current
    if (gate.current || sourceIsOffline(metadata) || !active || active.signal.aborted) return
    gate.current = true; setBusy(true); setError('')
    const revision = generation.current
    try {
      const assertCurrent = owner.captureAuthorization(session.sessionId)
      await owner.restore(); assertCurrent()
      if (generation.current !== revision) return
      const previous = owner.get(session.sessionId, intent)
      let result = previous
      if (!previous || previous.phase === 'rejected' || previous.phase === 'prepared') {
        const directory = session.sourceDirectory()
        const capability = directory && await boundedSourceRead(signal => directory.capabilities(signal), active.signal)
        assertCurrent(); active.signal.throwIfAborted()
        if (capability?.methods['thread/fork'] !== 'write') throw new Error(tr('This conversation cannot be forked.', '当前会话暂不支持创建分支。'))
        result = await owner.submit(previous?.phase === 'prepared'
          ? { sessionId: session.sessionId, intent, kind: 'fork', request: previous.request }
          : { sessionId: session.sessionId, intent, kind: 'fork', newAttempt: previous?.phase === 'rejected',
            request: { sourceId: metadata.sourceId, method: 'thread/fork', params: { threadId: metadata.nativeId, lastTurnId: turn, excludeTurns: true } } })
      } else if (previous.phase !== 'accepted') result = await owner.recover(session.sessionId, intent)
      assertCurrent()
      if (revision !== generation.current || active.signal.aborted) return
      const nativeId = result?.phase === 'accepted' ? result.outcome?.targetNativeId : undefined
      if (nativeId && nativeId !== metadata.nativeId) open(sourceSessionId({ ...metadata, nativeId }))
      else if (result?.phase === 'accepted') setError(tr('The fork cannot be opened yet. Refresh fork status.', '暂时无法打开新分支，请刷新分支状态。'))
      else if (result?.phase === 'rejected') setError(tr('Could not create the fork. Your draft was kept. Refresh and try again.', '未能创建分支。草稿已保留，请刷新后重试。'))
    } catch (cause) { if (revision === generation.current && !active.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { if (revision === generation.current) { gate.current = false; setBusy(false) } }
  }
  const label = applied ? tr('Open message branch', '打开消息分支')
    : resumable ? tr('Continue original message branch', '继续原消息分支')
    : pending ? tr('Check original message branch', '检查原消息分支') : tr('Branch from this message', '从此消息分支')
  return <span data-hhpi-message-fork>
    <Button variant="ghost" size="sm" className="hapi-native-fork-action" type="button" aria-label={label} title={label} disabled={busy || sourceIsOffline(metadata)} onClick={() => { void run() }}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M6 7v10M18 7v2a4 4 0 0 1-4 4H6"/></svg>
    </Button>
    {pending && <span role="status">{tr('Creating the fork. Please wait…', '正在创建分支会话，请稍候…')}</span>}
    {error && <span role="alert">{userErrorText(error, chinese ? 'zh' : 'en')}</span>}
  </span>
}

export function installRemoteNativeFork(ctx: Context): () => void {
  const Action = (props: PropsRuntime<'conversation.chat.assistant-actions'>) => {
    const pane = useWorkspacePane(ctx), binding = props.sessionBinding
    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
    const turnHint = typeof props.useChat === 'function' ? props.useChat(snapshot => {
      const nodes = (snapshot as unknown as { nodes?: ReadonlyMap<string, { data?: { turn?: unknown; finalNode?: { messageId?: unknown } }; location?: { turn?: { turn?: unknown } } }> } | undefined)?.nodes
      if (!nodes) return undefined
      for (const node of nodes.values()) {
        if (node?.data?.finalNode?.messageId === props.messageId) {
          if (typeof node.data.turn === 'number' && Number.isSafeInteger(node.data.turn) && node.data.turn >= 0) return node.data.turn
          if (typeof node.location?.turn?.turn === 'number' && Number.isSafeInteger(node.location.turn.turn) && node.location.turn.turn >= 0) return node.location.turn.turn
        }
      }
      return undefined
    }) : undefined
    if (!pane || !binding || binding.sessionId !== props.sessionId || !isSourceSessionId(props.sessionId)) return null
    // This official slot receives finalized assistant messages only. It already
    // owns completion admission, so each action adds no transcript scan/read.
    return <RemoteNativeForkAction key={JSON.stringify([binding.sessionId, props.messageId])} session={binding.session as RemoteSourceSession}
      messageId={props.messageId} turnHint={turnHint} finished chinese={language.startsWith('zh')} open={sessionId => {
        if (pane.state.getSnapshot().visible && !binding.session.getSnapshot().removed) pane.openSession(sessionId, { beside: 'horizontal' })
      }}/>
  }
  return ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({ name: 'conversation.chat.assistant-actions', id: 'hhpi.native-message-fork', order: 45 }, Action))
}
