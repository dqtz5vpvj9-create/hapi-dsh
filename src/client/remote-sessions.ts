/** Public Session faces for native HHPI sources. These faces never create a DSH Agent. */
import type { Context } from '@deepseek-ai/cordis'
import { createScope, scopeOf, MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import { confirmedNativeArchive, confirmedNativeDelete } from './remote-operation-contracts.ts'
import type { AgentScopeHandle, BeginSubmissionInput, Budget, HistoryFeedV1, ISessions, PendingSubmissionRetirement, ProjectionsFace, SessionBinding, SessionFace, SessionListState, SessionReference, SessionRetainInfo, SessionRetainOptions, SessionSnapshot, SessionTarget, SubmissionHandle } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent/client'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/client'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { HhpiRemoteApi } from '../hhpi-api.ts'
import { sourceSessionId, isSourceSessionId, type SourceCatalog, type SourceOperation, type SourceReceipt, type SourceSession } from '../remote/protocol.ts'
import { isSourceDisplayId } from '../shared/source-display-id.ts'
import { operationRefusal, sourceControlOperationId } from '../shared/source-operation-policy.ts'
import { sourceIsOffline, sourceOffline } from '../shared/source-connectivity.ts'
import { SOURCE_INPUT_IMAGE_LIMITS } from '../shared/source-image-limits.ts'
import { prepareSourceImages } from './source-image-preparation.ts'
import { RemoteSessionState } from './remote-session-state.ts'
import { RemoteSourceHistory, type RemoteReadingIntent } from './remote-history.ts'
import { followSourceChanges } from './remote-follow.ts'
import { RemotePaneViews } from './remote-reading-session.ts'
import { decodeSourceAttachmentValue } from '../source-attachment-types.ts'
import { SourceReadingCache, type SourceReadingStorage } from './remote-reading-cache.ts'
import { installRemoteReadingMemory, registerSourceReadingCheckpoint } from './remote-reading-memory.ts'
import type { WorkspaceUpdatePreparations } from './update-preparation.ts'
import type { MountedChatControlV1 } from './mounted-chat-control.ts'
import { browserSourceStorage } from './remote-storage.ts'
import { RemoteCreationController } from './remote-creation.ts'
import type { OperationTransactions } from './remote-operation-ledger.ts'
import { RemoteOutbox, type SourceDeliveryStore } from './remote-outbox.ts'
import { SourceDirectories, type SourceDirectory } from './source-capabilities.ts'
import { NativeActionOwner } from './remote-native-actions.ts'
import type { SourceWorkspaceApi } from '../workspace/source-api.ts'
import { CODEX_SKILL_REFERENCE, isAcpSourceEngine, NativeSubmissionPending, readNativeReferences, remoteAttachmentPaths, submitRemoteStructuredInput, supportsCodexReference, type SessionPromptContentPart } from './remote-structured-input.ts'
import { RETAINED_QUEUE_NOTICE } from './error-policy.ts'
import { type ClientQueueAction, ClientQueueStorage, RemoteClientQueue, RetainedQueueRefusal } from './remote-client-queue.ts'
import { RemoteNativeQueue, type SourceQueueSnapshot } from './remote-native-queue.ts'
import { remoteNativeTasks } from './remote-native-task-state.ts'
import { sourceQuestion, sourceQuestionCallId } from '../shared/native-async-questions.ts'
import { NativeQuestionPresentation, nativeMessageIdentity, type NativeQuestionHead } from './native-question-presentation.ts'
import type { AskUserQuestionAnswer, UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'

declare module '@deepseek-ai/cordis' { interface Context { hhpiSessions: RemoteSessions } }
declare module '@deepseek-ai/dsh-session-projection/types' { interface SessionProjectionMap { hhpiArchived: boolean; hhpiSource: SourceSession; hhpiDiscovery: 'advertised' | 'last-known'; hhpiPreparingImages: boolean; hhpiClientQueue: RemoteClientQueue | undefined } }
class Value<T> {
  private readonly listeners = new Set<() => void>()
  constructor(private value: T) {}
  readonly getSnapshot = (): T => this.value
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  set(value: T): void { this.value = value; for (const listener of this.listeners) listener() }
}
export interface HhpiCatalogCapability { catalogReady: boolean; legacyHapi: boolean }
export interface HhpiCatalogCapabilityStore {
  getSnapshot(): HhpiCatalogCapability
  subscribe(listener: () => void): () => void
}
function result<T>(value: RemoteResult<T>): T { if (!value.ok) throw value.error; return value.value }
function sourceError(message: string, indeterminate = false): RemoteError<'hhpi/source'> {
  return new RemoteError('hhpi/source', message, { outcome: indeterminate ? 'indeterminate' : 'rejected', sourceCode: indeterminate ? 'outcome_unknown' : 'unsupported' })
}
interface TrackedOperation { readonly fingerprint: string; promise?: Promise<SourceReceipt> | undefined; receipt?: SourceReceipt | undefined }

export function sourceParentNativeId(session: SourceSession): string | null {
  if (session.codex?.parentThreadId) return session.codex.parentThreadId
  const agent = session.agent as { parentNativeId?: unknown } | undefined
  return typeof agent?.parentNativeId === 'string' && agent.parentNativeId.length > 0 ? agent.parentNativeId : null
}

const EMPTY_RETAINED_BY = Object.freeze({}) as SessionRetainInfo['retainedBy']
const EMPTY_SUBAGENTS: SubagentCatalogEntry[] = []
const sessionDerivedCache = new WeakMap<SourceSession, { title: string; parentNativeId: string | null; parentSessionId?: SessionId }>()

function derivedSessionFacts(session: SourceSession): { title: string; parentNativeId: string | null; parentSessionId?: SessionId } {
  let cached = sessionDerivedCache.get(session)
  if (cached === undefined) {
    const title = sourceEffectiveTitle(session)
    const parentNativeId = sourceParentNativeId(session)
    cached = parentNativeId
      ? { title, parentNativeId, parentSessionId: sourceSessionId({ ...session, nativeId: parentNativeId }) as SessionId }
      : { title, parentNativeId: null }
    sessionDerivedCache.set(session, cached)
  }
  return cached
}

const sessionJsonCache = new WeakMap<SourceSession, string>()
function serializedSession(session: SourceSession): string {
  let cached = sessionJsonCache.get(session)
  if (cached === undefined) {
    cached = JSON.stringify(session)
    sessionJsonCache.set(session, cached)
  }
  return cached
}

function sameSubagentCatalog(a: readonly SubagentCatalogEntry[] | undefined, b: readonly SubagentCatalogEntry[]): boolean {
  return (a?.length ?? 0) === b.length && b.every((entry, index) => {
    const prior = a?.[index]
    return prior?.id === entry.id && prior.createdAt === entry.createdAt && prior.mode === entry.mode && prior.label === entry.label
  })
}

function cleanRoleTitle(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'string' && parsed.trim()) return parsed.trim()
    } catch { /* Keep malformed role text as supplied. */ }
  }
  return raw.trim()
}

export function sourceEffectiveTitle(session: SourceSession): string {
  const role = (session.agent as { agentRole?: unknown } | undefined)?.agentRole
  if (typeof role !== 'string' || !role.trim()) return session.title
  const cleanRole = cleanRoleTitle(role.trim())
  const title = session.title.trim()
  if (!title || title === 'Untitled Session' || title === 'Antigravity' ||
      (title.startsWith('"') && cleanRoleTitle(title) === cleanRole)) return cleanRole
  return session.title
}

export class RemoteSourceSession implements SessionFace {
  readonly eventSource = new MutableSessionEventSource()
  readonly metadata: Value<SourceSession>
  readonly historyRead: { readonly version: 1; openView(viewId: string, budget?: Budget, signal?: AbortSignal, cacheId?: string, intent?: RemoteReadingIntent): Promise<HistoryFeedV1> }
  readonly projections: ProjectionsFace
  readonly deliveries: SourceDeliveryStore
  readonly controlStatus = new Value<string | null>(null)
  private refusedQueueRow: string | undefined
  private clearQueueRefusal(id: string) {
    if (this.refusedQueueRow !== id) return
    this.refusedQueueRow = undefined
    if (this.controlStatus.getSnapshot() === RETAINED_QUEUE_NOTICE) this.controlStatus.set(null)
  }
  private readonly state: Value<SessionSnapshot>
  private readonly projectionValues = new Map<string, Value<unknown>>()
  private readonly submissions = new Map<string, BeginSubmissionInput>()
  private readonly structuredSubmissionObservers = new Map<string, () => void>()
  private readonly submissionReaders = new Map<string, (nativeId: string) => boolean>()
  private readonly observedSubmissions = new Map<string, { nativeId: string; attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[]; position?: SourceReceipt['observed'] }>()
  private readonly nativeSubmissions = new Set<string>()
  /** Several local Send attempts can refer to one immutable native operation. */
  private readonly nativeSubmissionIds = new Map<string, string>()
  private readonly operations = new Map<string, TrackedOperation>()
  private readonly stopMetadata: () => void
  private readonly stopDeliveries: () => void
  private readonly stopRetirements: () => void
  private durableIds = new Set<string>()
  private readonly durableSubmissions = new Set<string>()
  private readonly retiredDeliveries = new Set<string>()
  private readonly deliveryReaders = new Set<(nativeId: string, position?: SourceReceipt['observed']) => boolean>()
  private readonly restoredDeliveries = new Set<string>()
  private readonly checkedRestoredDeliveries = new Set<string>()
  private clientQueue: RemoteClientQueue | undefined
  private nativeQueue: RemoteNativeQueue | undefined
  private stopQueueHistory: (() => void) | undefined
  private stopQuestionHistory: (() => void) | undefined
  private stopQuestionHead: (() => void) | undefined
  private latestNativeTurn: string | undefined
  private latestNativeSeq = -1
  private questionEpoch: string | undefined
  private questionHeadReady = false
  private lastNativeUserSeq = -1
  private readonly nativeQuestionPositions = new Map<string, number>()
  private readonly lifetime = new AbortController()
  private disposed = false
  private readyFlight: Promise<void> | undefined

  get ready(): Promise<void> {
    if (this.state.getSnapshot().openState === 'open') return Promise.resolve()
    if (!this.readyFlight) {
      const attempt = this.history.prepare(this.lifetime.signal).then(page => {
        if (this.disposed) throw new DOMException('The source view was released.', 'AbortError')
        this.state.set({ ...this.state.getSnapshot(), openState: 'open', openError: null, hasMore: page.hasBefore,
          blank: !page.entries.some(entry => ['user/message', 'assistant/message', 'tool/call'].includes(entry.event.type)) })
        this.checkRestoredDeliveries()
      }).catch(error => {
        if (this.readyFlight === attempt) this.readyFlight = undefined
        if (!this.disposed) this.state.set({ ...this.state.getSnapshot(), openState: 'error', openError: sourceError(error instanceof Error ? error.message : 'Source history is unavailable.') })
        throw error
      })
      this.readyFlight = attempt
      void attempt.catch(() => {})
    }
    return this.readyFlight
  }

  constructor(readonly sessionId: SessionId, metadata: SourceSession, readonly history: RemoteSourceHistory, private readonly api: HhpiRemoteApi, private readonly outbox?: RemoteOutbox, private readonly directories?: SourceDirectories, readonly nativeActions?: NativeActionOwner, private readonly sourceUploads?: Pick<SourceWorkspaceApi, 'uploadInputs'>, private readonly sourceActions?: Pick<RemoteSessions['sourceActions'], 'rename'>, private readonly queueStorage = new ClientQueueStorage()) {
    this.metadata = new Value(metadata)
    this.state = new Value<SessionSnapshot>({ sessionId, pendingSubmissions: [], running: !sourceIsOffline(metadata) && (metadata.status === 'running' || metadata.status === 'waiting' || (metadata.capabilities.queueOwner !== 'client' && Boolean(metadata.backgroundActivity?.state === 'running' && metadata.backgroundActivity.awaitingWakeup))), subagent: null,
      removed: false, openState: 'loading', openError: null, hasMore: false, loadingOlder: false, historyWasPartial: false, historyLoadStatus: 'idle', promptError: null, blank: false,
      lastAgentError: null, promptAttempted: false, awaitingFirstTurn: false })
    this.projectionValues.set('hhpiPreparingImages', new Value(false))
    this.projections = { faceOf: key => {
      let value = this.projectionValues.get(key)
      if (!value) { value = new Value<unknown>(undefined); this.projectionValues.set(key, value) }
      return value
    } }
    this.historyRead = { version: 1, openView: (viewId, budget = { events: 5000, bytes: 12 * 1024 * 1024, nodes: 2000 }, signal, cacheId, intent) => {
      if (this.disposed) return Promise.reject(new DOMException('The source view was released.', 'AbortError'))
      return history.openView(viewId, budget, signal, cacheId, intent)
    } }
    this.deliveries = outbox?.view(sessionId) ?? new Value([])
    this.stopDeliveries = this.deliveries.subscribe(() => { this.syncDeliveries() })
    this.stopRetirements = outbox?.onRetire((id, observed, anonymous) => {
      // Admission and arriving history do not replace a mounted reader's
      // committed body. Its existing exact-message observer owns that handoff.
      const hasMountedReader = this.submissionReaders.has(id) || this.deliveryReaders.size > 0
      if (observed && !anonymous && hasMountedReader && this.durableSubmissions.has(id) && this.submissions.has(id)) return
      this.retire(id, observed ? { reason: 'observed', attachments: [] } : { reason: 'failed' })
    }) ?? (() => {})
    this.syncDeliveries()
    this.update(metadata)
    const supportsNativeActions = Boolean(metadata.codex || isAcpSourceEngine(metadata.engine))
    if (supportsNativeActions && directories && !sourceIsOffline(metadata)) void this.sourceDirectory()?.capabilities().catch(() => {})
    this.configureQueue(metadata)
    let subscribing = true
    this.stopMetadata = history.subscribeSession(session => {
      if (history.metadataFromCache) return
      if (this.metadata.getSnapshot() !== session) this.update(session)
      if (!subscribing) this.clientQueue?.observeLive({ ...session, sourcePosition: { epoch: history.sourceEpoch, version: history.sourceVersion } })
    })
    subscribing = false
    this.stopQuestionHistory = history.subscribeEntries(entries => {
      if (this.questionHeadReady && this.questionEpoch !== history.sourceEpoch) {
        this.questionHeadReady = false; this.latestNativeTurn = undefined; this.nativeQuestionPositions.clear(); this.lastNativeUserSeq = -1
        const questions = this.projectionValues.get('userQuestions')
        if (questions) questions.set(questions.getSnapshot())
      }
      if (this.questionHeadReady) this.observeQuestionHead(entries)
    })
    this.stopQuestionHead = history.subscribeHead(page => {
      if (!page.session.codex) return
      this.questionHeadReady = true
      this.observeQuestionHead(page.entries)
    })
    void this.ready.catch(() => {})
  }
  readonly getSnapshot = (): SessionSnapshot => this.state.getSnapshot()
  readonly subscribe = (listener: () => void): (() => void) => this.state.subscribe(listener)
  private observeQuestionHead(entries: readonly import('../remote/protocol.ts').SourceEntry[]): void {
    const epoch = this.history.sourceEpoch
    if (this.questionEpoch !== epoch) {
      this.questionEpoch = epoch; this.latestNativeSeq = -1; this.latestNativeTurn = undefined
      this.lastNativeUserSeq = -1; this.nativeQuestionPositions.clear()
    }
    let changed = false
    for (const entry of entries) {
      const event = entry.event
      const id = event.type === 'assistant/message' ? event.data.message.id : event.type === 'user/message' ? event.data.id : undefined
      const identity = nativeMessageIdentity(id, this.metadata.getSnapshot().nativeId)
      if (!identity) continue
      if (event.seq > this.latestNativeSeq) { this.latestNativeSeq = event.seq; this.latestNativeTurn = identity.turnId; changed = true }
      if (event.type === 'assistant/message' && this.nativeQuestionPositions.get(identity.itemId) !== event.seq) {
        this.nativeQuestionPositions.set(identity.itemId, event.seq); changed = true
      }
      if (event.type === 'user/message' && event.data.source.kind !== 'user-question-reply' && event.seq > this.lastNativeUserSeq) {
        this.lastNativeUserSeq = event.seq; changed = true
      }
    }
    while (this.nativeQuestionPositions.size > 2000) this.nativeQuestionPositions.delete(this.nativeQuestionPositions.keys().next().value!)
    if (changed) {
      const questions = this.projectionValues.get('userQuestions')
      if (questions) questions.set(questions.getSnapshot())
    }
  }
  private configureQueue(metadata: SourceSession): void {
    this.stopQueueHistory?.()
    this.nativeQueue?.dispose()
    this.nativeQueue = undefined
    this.clientQueue?.dispose()
    if (this.refusedQueueRow) this.clearQueueRefusal(this.refusedQueueRow)
    this.clientQueue = undefined
    if (metadata.capabilities.queueOwner === 'none') this.publishNativeQueue({ actions: {}, inbox: { 'next-step': [], 'next-turn': [] } })
    if (metadata.capabilities.queueOwner === 'client') {
      const queue = new RemoteClientQueue(this.sessionId, this.queueStorage, this.metadata.getSnapshot, op => this.operate(op),
        async () => {
          const page = result(await this.api.read({ sessionId: this.sessionId, limit: 1 }, this.lifetime.signal))
          this.lifetime.signal.throwIfAborted()
          if (page.session.id !== this.sessionId || page.session.capabilities.queueOwner !== 'client'
            || this.metadata.getSnapshot().capabilities.queueOwner !== 'client'
            || (this.history.sourceEpoch && page.epoch === this.history.sourceEpoch && page.version < this.history.sourceVersion))
            throw sourceError('The source state changed while checking the queue.')
          this.update(page.session)
          return { ...page.session, sourcePosition: { epoch: page.epoch, version: page.version } }
        },
        snapshot => this.publishNativeQueue(snapshot), (id, accepted) => {
          this.clearQueueRefusal(id)
          if (accepted) {
            this.acceptSubmission(id)
            // The source observed Enter. History owns its own message and attachment IDs.
            this.retire(id, { reason: 'observed', attachments: [] })
          } else this.retire(id, { reason: 'failed' })
        })
      this.clientQueue = queue
      // A head read can be ahead of the change stream's applied version.
      this.stopQueueHistory = this.history.subscribeHead(page => queue.observeLive({
        ...page.session, sourcePosition: { epoch: page.epoch, version: page.version },
      }))
      for (const row of queue.getSnapshot().queue) {
        this.submissions.set(row.id, { text: String(row.input[0]?.text ?? ''), mode: 'queue', attachments: [] })
      }
    } else if (metadata.capabilities.queueOwner !== 'none' && (metadata.capabilities.queueOwner === 'source' || metadata.codex || isAcpSourceEngine(metadata.engine)) && this.nativeActions && this.directories) {
      const native: RemoteNativeQueue = new RemoteNativeQueue(this, this.api, snapshot => {
        if (this.nativeQueue === native) this.publishNativeQueue(snapshot)
      })
      this.nativeQueue = native
      let initialSnapshot = true
      this.stopQueueHistory = this.history.subscribeEntries(entries => native.observe(entries, initialSnapshot))
      initialSnapshot = false
      void this.nativeQueue.refresh()
    }
    const store = this.projectionValues.get('hhpiClientQueue')
    if (store) store.set(this.clientQueue)
    else this.projectionValues.set('hhpiClientQueue', new Value<unknown>(this.clientQueue))
  }
  retainQueueObservation(release: () => void): (() => void) | undefined {
    const queue = this.clientQueue
    if (!queue?.needsObservation) return undefined
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, this.lifetime.signal])
    const stop = queue.subscribe(() => { if (!queue.needsObservation) queueMicrotask(() => { if (!queue.needsObservation && !signal.aborted) release() }) })
    let feed: HistoryFeedV1 | undefined
    void this.history.openView('hhpi:client-queue:' + crypto.randomUUID(), { events: 64, nodes: 64, bytes: 262144 }, signal, 'hhpi:client-queue').then(opened => {
      if (signal.aborted) opened.release()
      else feed = opened
    }).catch(() => { if (!signal.aborted) release() })
    return () => { stop(); abort.abort(); feed?.release() }
  }
  questionPresentationHead(): NativeQuestionHead { return { turnId: this.latestNativeTurn, lastUserSeq: this.lastNativeUserSeq, positions: this.nativeQuestionPositions } }
  private publishNativeQueue(snapshot: SourceQueueSnapshot): void {
    if (this.disposed) return
    for (const [key, value] of [['queueActions', snapshot.actions], ['inbox', snapshot.inbox], ['hhpiQueueRecovery', snapshot.queueRecovery ?? null]] as const) {
      const store = this.projectionValues.get(key)
      if (!store) this.projectionValues.set(key, new Value<unknown>(value))
      else if (JSON.stringify(store.getSnapshot()) !== JSON.stringify(value)) store.set(value)
    }
  }
  async resolveUnverifiedQueueItem(itemId: string, expectedVersion: number, choice: 'resend_copy' | 'skip_and_continue'): Promise<void> {
    if (this.disposed) throw sourceError('The source view was released.')
    if (this.clientQueue) return this.clientQueue.resolveUnverified(itemId, expectedVersion, choice)
    if (this.metadata.getSnapshot().capabilities.queueOwner === 'none') throw sourceError('Native queue recovery is unavailable.')
    const controller = remoteNativeTasks(this, this.api)
    if (!controller) throw new Error('Native queue recovery is unavailable.')
    const result = await controller.resolveUnverified(itemId, expectedVersion, choice)
    await this.nativeQueue?.refresh()
    if (result.phase !== 'accepted') {
      throw new Error(result.outcome?.message ?? 'Could not resolve the unverified queued message.')
    }
  }
  async resumePausedQueue(expectedRevision?: number): Promise<void> {
    if (this.disposed) throw sourceError('The source view was released.')
    if (this.clientQueue) return this.clientQueue.pause(false)
    if (this.metadata.getSnapshot().capabilities.queueOwner === 'none') throw sourceError('Queue editing is unavailable.')
    const controller = remoteNativeTasks(this, this.api)
    if (!controller) throw new Error('Native queue recovery is unavailable.')
    const result = await controller.resumeQueue(expectedRevision)
    await this.nativeQueue?.refresh()
    if (result.phase !== 'accepted') {
      throw new Error(result.outcome?.message ?? 'Could not resume the paused queue.')
    }
  }
  sourceDirectory(): SourceDirectory | undefined {
    if (this.disposed) throw sourceError('The source view was released.')
    return this.directories?.forSession(this.metadata.getSnapshot())
  }
  async readQueue(threadId: string, signal?: AbortSignal): Promise<unknown> {
    if (this.disposed || !this.api.nativeCall || ['client', 'none'].includes(this.metadata.getSnapshot().capabilities.queueOwner ?? 'source')) return undefined
    const response = await this.api.nativeCall({
      sourceId: this.metadata.getSnapshot().sourceId,
      method: 'thread/queue/list',
      params: { threadId, cursor: null, limit: 100 },
    }, signal)
    return response.ok && response.value.status === 'accepted' ? response.value.result : undefined
  }
  async confirmInterruptedQueue(signal?: AbortSignal): Promise<boolean> {
    const head = await this.history.page({}, signal ?? this.lifetime.signal, true)
    const current = this.metadata.getSnapshot()
    if (this.disposed || head.hasAfter || head.session.status !== 'idle' || head.session.activeTurnId
      || current.status !== 'idle' || current.activeTurnId || sourceIsOffline(current)) return false
    const last = head.entries.findLast(({ event }) => event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'user/message')?.event
    return last?.type === 'turn/end' && last.data.reason.kind === 'aborted' && last.data.reason.reason.kind === 'user'
  }
  private syncDeliveries(): void {
    if (this.disposed) return
    const all = this.deliveries.getSnapshot()
    for (const id of this.retiredDeliveries) if (!all.some(entry => entry.operation.operationId === id)) this.retiredDeliveries.delete(id)
    const deliveries = all.filter(entry => !this.retiredDeliveries.has(entry.operation.operationId) && ['send', 'steer'].includes(entry.operation.kind)), prior = this.durableIds
    this.durableIds = new Set(deliveries.map(entry => entry.operation.operationId))
    const state = this.state.getSnapshot()
    const codexQueue = !!this.metadata.getSnapshot().codex && !!this.nativeActions && !!this.directories
    const acpQueue = !!this.nativeQueue && !this.metadata.getSnapshot().codex && !!this.nativeActions && !!this.directories
    for (const entry of deliveries) {
      const id = entry.operation.operationId
      this.durableSubmissions.add(id)
      if (!this.submissions.has(id)) {
        if (entry.attempts > 0) this.restoredDeliveries.add(id)
        this.submissions.set(id, { mode: entry.operation.kind === 'steer' ? 'steer' : 'queue', text: entry.operation.text ?? '',
          attachments: state.pendingSubmissions.find(item => item.requestId === id)?.attachments
            ?? entry.operation.images?.map(image => ({ type: 'image' as const, value: { previewUrl: `data:${image.mediaType};base64,${image.data}` } })) ?? [] })
      }
      if (this.restoredDeliveries.has(id) && entry.receipt?.status === 'accepted' && entry.receipt.observed)
        this.observedSubmissions.set(id, { nativeId: id, attachments: this.observedSubmissions.get(id)?.attachments ?? [], position: entry.receipt.observed })
    }
    const visible = deliveries.filter(entry => (codexQueue || entry.state !== 'rejected') && !(entry.state === 'confirming' && entry.retryAt === Infinity))
    this.state.set({ ...state, pendingSubmissions: [...state.pendingSubmissions.filter(entry => !this.durableIds.has(entry.requestId)
      && (!prior.has(entry.requestId) || this.submissions.has(entry.requestId))),
      ...visible.map(entry => {
        const priorPlacement = state.pendingSubmissions.find(item => item.requestId === entry.operation.operationId)?.placement
        const queuedInSource = !this.observedSubmissions.has(entry.operation.operationId) && (codexQueue || acpQueue && (entry.state === 'owner-accepted'
          || entry.receipt?.ownerAdmission?.state === 'queued'
          || priorPlacement === 'queued'
          || state.running && !entry.receipt))
        return { requestId: entry.operation.operationId as SessionRequestId,
          placement: entry.operation.kind === 'steer' ? 'steering' as const : queuedInSource ? 'queued' as const : 'transcript' as const,
          time: entry.createdAt, text: entry.operation.text ?? '', attachments: this.submissions.get(entry.operation.operationId)!.attachments }
      })] })
    for (const entry of deliveries) this.watchStructuredSubmission(entry.operation.operationId, entry.operation.operationId)
    this.reconcilePublishedSubmissions()
    if (this.state.getSnapshot().openState === 'open') this.checkRestoredDeliveries()
    this.nativeQueue?.pendingChanged()
    if (acpQueue && deliveries.some(entry => entry.state === 'owner-accepted' || entry.state === 'accepted')) {
      void this.nativeQueue?.refresh()
    }
  }
  private checkRestoredDeliveries(refresh = false): void {
    if (refresh) this.checkedRestoredDeliveries.clear()
    for (const id of this.restoredDeliveries) if (!this.checkedRestoredDeliveries.has(id) && this.outbox?.get(id)?.state === 'owner-accepted'
      && !this.outbox.get(id)?.receipt?.observed) {
      this.checkedRestoredDeliveries.add(id)
      void this.outbox.checkOwnerAdmission(id)
    }
  }
  /** Restored deliveries use exact body acknowledgement or confirmed official window bounds. */
  registerDeliveryReader(reader: (nativeId: string, position?: SourceReceipt['observed']) => boolean): () => void {
    this.deliveryReaders.add(reader)
    return () => { this.deliveryReaders.delete(reader) }
  }
  retrySubmission(operationId: string): void {
    const saved = this.outbox?.get(operationId)
    if (!saved || saved.operation.sessionId !== this.sessionId) return
    try {
      this.controlStatus.set(null)
      if (saved.attempts === 0) this.assertOperationCurrent(saved.operation)
      this.outbox?.retry(operationId)
    } catch (cause) { this.controlStatus.set(cause instanceof Error ? cause.message : 'The original request cannot be resumed.') }
  }
  async resendSubmission(operationId: string): Promise<void> {
    const saved = this.outbox?.get(operationId)
    if (this.disposed || !saved || saved.operation.sessionId !== this.sessionId
      || !['send', 'steer'].includes(saved.operation.kind) || !['confirming', 'rejected'].includes(saved.state)) return
    const op = saved.operation
    // Only the tab that retired this still-unconfirmed intent may create its replacement.
    if (!await this.discardSubmission(operationId, true) || this.disposed) return
    this.controlStatus.set(null)
    const result = await this.prompt([
      ...(op.text ? [{ type: 'text' as const, text: op.text }] : []),
      ...(op.images ?? []).map(image => ({ type: 'image' as const, mediaType: image.mediaType, data: image.data })),
      ...(op.files ?? []).map(receiptId => ({ type: 'file' as const, receiptId: receiptId as FileUploadReceiptId })),
    ], op.kind === 'steer' ? 'steer' : 'queue')
    if (!result.ok && !this.disposed) this.controlStatus.set(result.error.message)
  }
  discardSubmission(operationId: string, forResend = false): void | Promise<void | boolean> {
    if (forResend) return this.outbox?.discard(operationId, true)
    const composer = this.nativeActions?.composer(this.sessionId, operationId)
    if (composer) {
      return this.nativeActions!.abandon(this.sessionId, composer.intent).then(() => this.retire(operationId, { reason: 'failed' }))
    }
    const saved = this.outbox?.get(operationId)
    if (saved?.state === 'queued' && saved.attempts === 0) this.outbox?.abandon(operationId)
    else return this.outbox?.discard(operationId)
  }
  ownsSavedSubmission(operationId: string | undefined, mode: Parameters<SessionFace['prompt']>[1] = 'queue'): boolean {
    const saved = operationId === undefined ? undefined : this.outbox?.get(operationId)
    return saved?.operation.sessionId === this.sessionId && saved.operation.kind === (mode === 'steer' ? 'steer' : 'send')
  }
  update(session: SourceSession): void {
    if (this.disposed) return
    if (session.id !== this.sessionId) throw new Error('Source metadata crossed session identities')
    // Page and stream replies can repeat the same metadata as fresh objects.
    // Keep external-store snapshots stable so body updates do not invalidate
    // every source-aware tool and the official conversation layout.
    const previous = this.metadata.getSnapshot()
    if (previous !== session && JSON.stringify(previous) === JSON.stringify(session)) session = previous
    if (previous !== session) this.metadata.set(session)
    if (previous.capabilities.queueOwner !== session.capabilities.queueOwner) this.configureQueue(session)
    if (sourceIsOffline(session) || previous.status !== session.status || previous.activeTurnId !== session.activeTurnId
      || previous.pendingRequests.length !== session.pendingRequests.length) this.clientQueue?.invalidate()
    if (previous.status !== session.status || previous.activeTurnId !== session.activeTurnId
      || previous.capabilities.steer !== session.capabilities.steer
      || previous.backgroundActivity?.state !== session.backgroundActivity?.state
      || previous.queueRevision !== session.queueRevision
      || previous.pendingRequests.length !== session.pendingRequests.length
      || JSON.stringify(previous.connection) !== JSON.stringify(session.connection))
      void this.nativeQueue?.refresh()
    const state = this.state.getSnapshot()
    const running = !sourceIsOffline(session) && (session.status === 'running' || session.status === 'waiting' || (session.capabilities.queueOwner !== 'client' && Boolean(session.backgroundActivity?.state === 'running' && session.backgroundActivity.awaitingWakeup)))
    if (running !== state.running) this.state.set({ ...state, running })
    const rawPressure = session.agent?.contextPressure
    const contextPressure = rawPressure && (rawPressure.pressureTokens !== undefined || rawPressure.contextWindow !== undefined)
      ? {
        ...(rawPressure.pressureTokens !== undefined ? { pressureTokens: rawPressure.pressureTokens, projectedTokens: rawPressure.pressureTokens } : {}),
        ...(rawPressure.contextWindow !== undefined ? { contextWindow: rawPressure.contextWindow } : {}),
      }
      : undefined
    for (const [key, value] of [['title', session.title], ['hhpiSource', session],
      ['imageLimits', session.capabilities.images ? SOURCE_INPUT_IMAGE_LIMITS : undefined]] as const) {
      let store = this.projectionValues.get(key)
      if (!store) { store = new Value<unknown>(value); this.projectionValues.set(key, store) } else if (store.getSnapshot() !== value) store.set(value)
    }
    let pressureStore = this.projectionValues.get('contextPressure')
    if (!pressureStore) {
      pressureStore = new Value<unknown>(contextPressure)
      this.projectionValues.set('contextPressure', pressureStore)
    } else if (JSON.stringify(pressureStore.getSnapshot()) !== JSON.stringify(contextPressure)) {
      pressureStore.set(contextPressure)
    }
    // Reconnection/catalog refresh may supply proof that the first lookup
    // could not read. Reuse that event; no polling or input replay is added.
    if (this.state.getSnapshot().openState === 'open' && !sourceIsOffline(session)) this.checkRestoredDeliveries(true)
    const questions: UserQuestionProjectionView = { active: session.pendingRequests.flatMap(request => {
      const question = sourceQuestion(request)
      return question ? [{ callId: sourceQuestionCallId(request) as ToolCallId, questions: [question], state: 'continued' as const }] : []
    }), settled: [] }
    const projected = this.projections.faceOf('userQuestions')
    if (previous.activeTurnId !== session.activeTurnId || JSON.stringify(projected.getSnapshot()) !== JSON.stringify(questions)) this.projectionValues.get('userQuestions')!.set(questions)
  }
  /** Official question composer channel; the source owns validation, dispatch and settlement. */
  async answerQuestion(callId: string, answer: AskUserQuestionAnswer): Promise<boolean> {
    const request = this.metadata.getSnapshot().pendingRequests.find(row => sourceQuestionCallId(row) === callId && sourceQuestion(row))
    if (!request) return false
    const operationId = await sourceControlOperationId(this.sessionId, 'approve', sourceQuestionCallId(request))
    if (!this.metadata.getSnapshot().pendingRequests.some(row => sourceQuestionCallId(row) === callId)) return false
    const receipt = await this.operate({ sessionId: this.sessionId, operationId, kind: 'approve', requestId: request.id,
      response: { answers: answer.answers, nativeQuestionRevision: request.params.revision } })
    if (receipt.status !== 'accepted') throw new Error(receipt.message)
    return true
  }
  readonly promptReferences = { accepts: (source: string): boolean => {
    const metadata = this.metadata.getSnapshot()
    return metadata.capabilities.queueOwner !== 'none' && (!!metadata.codex || isAcpSourceEngine(metadata.engine)) && !!this.nativeActions && !!this.directories && supportsCodexReference(source)
  } }
  private nativeComposerAvailable(): boolean {
    const metadata = this.metadata.getSnapshot()
    return !!metadata.codex && !!this.nativeActions && !!this.directories && !sourceIsOffline(metadata)
  }
  beginSubmission(input: BeginSubmissionInput & { readonly content?: readonly SessionPromptContentPart[] }, bodyPublished?: (nativeId: string) => boolean): SubmissionHandle {
    if (this.disposed) throw sourceError('The source view was released.')
    const session = this.metadata.getSnapshot()
    const capabilities = session.capabilities
    // An uploaded image may arrive as a file preview. Its scoped receipt resolver
    // distinguishes localImage from an ordinary file before dispatch.
    const filePreview = capabilities.files || capabilities.imageDelivery === 'remote-path' && capabilities.images
    if (input.attachments.some(attachment => attachment.type === 'file' ? !filePreview : !capabilities.images))
      throw sourceError('This source cannot accept these attachments. Your files and draft have been kept.')
    if (session.capabilities.queueOwner === 'none' && !session.capabilities.send) throw sourceError('This conversation is read-only.')
    const requestId = crypto.randomUUID() as SessionRequestId
    if (bodyPublished) this.submissionReaders.set(requestId, bodyPublished)
    // Choose the carrier before accepting the draft. An online Codex message
    // shares structured input's native queue and durable composer intent.
    // Offline text keeps its existing outbox admission and original identity.
    const native = this.nativeComposerAvailable() || input.content?.some(part => part.type === 'reference')
    if (native) this.nativeSubmissions.add(requestId)
    if (this.outbox && !this.clientQueue && !native && !input.attachments.length) {
      const metadata = this.metadata.getSnapshot()
      const kind = input.mode === 'steer' ? 'steer' : 'send'
      const effectiveTurnId = metadata.activeTurnId ?? (!metadata.codex && this.state.getSnapshot().running ? metadata.nativeId : null)
      const operation: SourceOperation = { sessionId: this.sessionId, operationId: requestId, kind, text: input.text,
        ...(kind === 'steer' && effectiveTurnId ? { turnId: effectiveTurnId } : {}) }
      if (kind !== 'send') this.assertOperationCurrent(operation)
      else if (!sourceIsOffline(metadata) && !metadata.capabilities.send) throw sourceError('The source does not support send.')
      const admitted = this.outbox.tryEnqueue(operation)
      this.submissions.set(requestId, input)
      if (admitted) this.acceptSubmission(requestId)
      return { requestId, abandon: () => {
        if (this.outbox?.get(requestId)) this.outbox.abandon(requestId)
        else this.retire(requestId, { reason: 'failed' })
      } }
    }
    this.submissions.set(requestId, input)
    this.state.set({ ...this.state.getSnapshot(), pendingSubmissions: [...this.state.getSnapshot().pendingSubmissions,
      { requestId, placement: this.clientQueue ? 'queued' : input.mode === 'steer' ? 'steering' : native ? 'queued' : 'transcript', time: Date.now(), text: input.text, attachments: input.attachments }] })
    this.nativeQueue?.pendingChanged()
    return { requestId, abandon: () => { this.retire(requestId, { reason: 'failed' }) } }
  }
  private acceptSubmission(id: string): void {
    const pending = this.submissions.get(id)
    if (!pending?.onAccept) return
    const { onAccept, ...accepted } = pending
    this.submissions.set(id, accepted)
    onAccept()
  }
  private associateNativeSubmission(requestId: string, nativeId: string): void {
    if (!this.submissions.has(requestId)) return
    // Keep settled aliases only while their original composer operation is
    // current, so rechecking the same handle cannot open a second carrier.
    for (const [id, original] of this.nativeSubmissionIds) if (!this.submissions.has(id) && original !== nativeId) this.nativeSubmissionIds.delete(id)
    this.nativeSubmissionIds.set(requestId, nativeId)
    const state = this.state.getSnapshot(), aliases = new Set(this.nativeSubmissionAliases(nativeId))
    const occurrence = state.pendingSubmissions.find(item => aliases.has(item.requestId) || item.requestId === nativeId)
    if (!occurrence) return
    this.state.set({ ...state, pendingSubmissions: [...state.pendingSubmissions.filter(item => !aliases.has(item.requestId) && item.requestId !== nativeId),
      { ...occurrence, requestId: nativeId as SessionRequestId }] })
  }
  private nativeSubmissionAliases(nativeId: string): string[] {
    return [...this.submissions.keys()].filter(id => (this.nativeSubmissionIds.get(id) ?? id) === nativeId)
  }
  private acceptNativeSubmission(nativeId: string): void { for (const id of this.nativeSubmissionAliases(nativeId)) this.acceptSubmission(id) }
  private retire(id: string, retirement: PendingSubmissionRetirement): void {
    const pending = this.submissions.get(id)
    if (!pending) return
    const nativeId = this.nativeSubmissionIds.get(id) ?? id
    const durable = this.durableSubmissions.delete(id)
    if (durable && retirement.reason === 'observed') this.retiredDeliveries.add(id)
    this.submissions.delete(id)
    this.nativeSubmissions.delete(id)
    this.submissionReaders.delete(id); this.observedSubmissions.delete(id)
    this.structuredSubmissionObservers.get(id)?.(); this.structuredSubmissionObservers.delete(id)
    const stillOwned = this.nativeSubmissionAliases(nativeId).length > 0
    this.state.set({ ...this.state.getSnapshot(), pendingSubmissions: this.state.getSnapshot().pendingSubmissions.filter(value =>
      value.requestId === nativeId ? stillOwned : value.requestId !== id) })
    pending.onRetire?.(retirement)
    this.restoredDeliveries.delete(id); this.checkedRestoredDeliveries.delete(id)
    if (durable && retirement.reason === 'observed') this.outbox?.settleOwnerAdmission(id)
  }
  /** An explicit source-confirmed removal retires only that original queued occurrence. */
  retireQueuedSubmission(nativeId: string): void {
    const aliases = this.nativeSubmissionAliases(nativeId)
    for (const id of new Set([nativeId, ...aliases])) {
      if (this.outbox?.get(id)) void this.outbox.discard(id)
    }
    for (const id of aliases) this.retire(id, { reason: 'observed', attachments: [] })
  }
  /** A source-confirmed text edit updates the handoff fallback, never creates a new submission. */
  updateQueuedSubmissionText(requestId: string, text: string): void {
    const state = this.state.getSnapshot()
    if (state.pendingSubmissions.some(item => item.requestId === requestId && item.text !== text)) this.state.set({ ...state,
      pendingSubmissions: state.pendingSubmissions.map(item => item.requestId === requestId ? { ...item, text } : item) })
  }
  /** The submitting Pane retires its handoff only after its official body window publishes the exact message. */
  reconcilePublishedSubmissions(): void {
    for (const observed of this.observedSubmissions.values()) {
      const aliases = this.nativeSubmissionAliases(observed.nativeId)
      if (aliases.every(id => {
        const reader = this.submissionReaders.get(id)
        return reader ? reader(observed.nativeId) : !this.durableSubmissions.has(id)
          || [...this.deliveryReaders].some(read => read(observed.nativeId, this.restoredDeliveries.has(id) ? observed.position : undefined))
      }))
        for (const id of aliases) this.retire(id, { reason: 'observed', attachments: observed.attachments })
    }
  }
  private watchStructuredSubmission(requestId: string, nativeId: string): void {
    this.associateNativeSubmission(requestId, nativeId)
    if (!this.submissions.has(requestId) || this.structuredSubmissionObservers.has(requestId)) return
    const stop = this.history.subscribeEntries(entries => {
      const observed = entries.find(entry => entry.event.type === 'user/message' && (entry.event.data as { source?: { rpcId?: string } }).source?.rpcId === nativeId)
      if (!observed || observed.event.type !== 'user/message') return
      this.acceptNativeSubmission(nativeId)
      const attachments = observed.event.data.content.flatMap(part => part.type === 'image' ? [part.attachment] : [])
      this.observedSubmissions.set(requestId, { nativeId, attachments, position: this.observedSubmissions.get(requestId)?.position })
      this.reconcilePublishedSubmissions()
      // The exact source user event proves consumption before any assistant output.
      // Keep one echo in the transcript until this Pane commits the official node.
      const state = this.state.getSnapshot()
      if (state.pendingSubmissions.some(item => item.requestId === nativeId && item.placement === 'queued')) {
        this.state.set({ ...state, pendingSubmissions: state.pendingSubmissions.map(item =>
          item.requestId === nativeId ? { ...item, placement: 'transcript' as const } : item) })
        this.nativeQueue?.pendingChanged()
      }
    })
    if (this.submissions.has(requestId)) this.structuredSubmissionObservers.set(requestId, stop)
    else stop()
  }
  async prompt(content: SessionPromptContentPart[], mode: 'queue' | 'steer', signal?: AbortSignal, suppliedId?: SessionRequestId): ReturnType<SessionFace['prompt']> {
    const requestId = suppliedId ?? crypto.randomUUID() as SessionRequestId
    const metadataAtSubmit = this.metadata.getSnapshot()
    const lifetime = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    let paths: string[] = []
    try {
      if (metadataAtSubmit.capabilities.queueOwner === 'none' && !metadataAtSubmit.capabilities.send) throw sourceError('This conversation is read-only.')
      if (metadataAtSubmit.capabilities.imageDelivery === 'remote-path') {
        lifetime.throwIfAborted()
        paths = await remoteAttachmentPaths(metadataAtSubmit, content, async receiptIds => {
          if (!this.sourceUploads?.uploadInputs) throw sourceError('The source upload resolver is unavailable.')
          return result(await this.sourceUploads.uploadInputs({ sessionId: this.sessionId, receiptIds, clientUserMessageId: requestId }, lifetime)).input
        })
        lifetime.throwIfAborted()
        if (this.metadata.getSnapshot().capabilities.imageDelivery !== 'remote-path') throw sourceError('The attachment delivery method changed.')
        if (!this.clientQueue && paths.length) {
          let index = 0
          content = content.map(part => part.type === 'file' ? { type: 'text', text: paths[index++]! } : part)
        }
      }
    } catch (cause) {
      this.retire(requestId, { reason: 'failed' })
      return { ok: false, error: sourceError(cause instanceof Error ? cause.message : 'The source upload resolver is unavailable.') }
    }
    if (this.clientQueue) {
      const queue = this.clientQueue
      try {
        const snapshot = this.metadata.getSnapshot()
        const capabilities = snapshot.capabilities
        const refCatalogs = new Map<string, Awaited<ReturnType<typeof readNativeReferences>>>()
        const segments: string[] = []
        for (const part of content) {
          if (part.type === 'text') {
            segments.push(part.text)
          } else if (part.type === 'reference') {
            const directory = this.sourceDirectory()
            if (!supportsCodexReference(part.source) || !directory) {
              throw sourceError('The selected reference is unavailable for this source.')
            }
            let rows = refCatalogs.get(part.source)
            if (!rows) {
              rows = await readNativeReferences(directory, snapshot, part.source, lifetime)
              lifetime.throwIfAborted()
              refCatalogs.set(part.source, rows)
            }
            const selected = rows.find(row => row.ref === part.ref)
            if (!selected) throw sourceError('The selected skill or plugin is no longer available in this source. Your draft has been kept.')
            const token = part.source === CODEX_SKILL_REFERENCE
              ? `/${selected.name.replace(/^\/+/, '')}`
              : `@${selected.name}`
            segments.push(token)
          }
        }
        const text = segments.reduce((acc, seg) => {
          if (!acc) return seg
          if (!seg) return acc
          if (/[\s]$/.test(acc) || /^[\s]/.test(seg)) return acc + seg
          return `${acc} ${seg}`
        }, '')
        const files = content.flatMap(part => part.type === 'file' ? [part.receiptId] : [])
        const inline = content.flatMap(part => part.type === 'image' ? [{ mediaType: part.mediaType, data: part.data }] : [])
        if (inline.length && (!capabilities.images || capabilities.imageDelivery === 'remote-path')) throw sourceError('Wait for the image upload to finish.')
        if (files.length && !paths.length && !capabilities.files) throw sourceError('This source cannot accept files.')
        const images = await this.prepareImages(inline, lifetime)
        lifetime.throwIfAborted()
        if (!this.submissions.has(requestId)) this.submissions.set(requestId, { text, mode, attachments: [] })
        await queue.enqueue(requestId, { text, paths, ...(images.length ? { images } : {}), ...(files.length && !paths.length ? { files } : {}) }, mode === 'steer')
        this.acceptSubmission(requestId)
        return { ok: true, value: { accepted: true } }
      } catch (cause) {
        const held = queue.getSnapshot().queue.find(row => row.id === requestId)
        if (!held) this.retire(requestId, { reason: 'failed' })
        const error = sourceError(cause instanceof Error ? cause.message : 'The submission could not be confirmed.', held?.delivery === 'confirming')
        if (!this.disposed) this.state.set({ ...this.state.getSnapshot(), promptError: { op: 'send', error } })
        return { ok: false, error }
      }
    }
    // A saved outbox ID never switches to another write carrier after reconnect.
    const saved = this.outbox?.get(requestId)
    const native = this.nativeSubmissions.has(requestId) || this.nativeSubmissionIds.has(requestId) || !!this.nativeActions?.composer(this.sessionId, requestId)
    if (!saved && (native || !this.submissions.has(requestId) && this.nativeComposerAvailable() || content.some(part => part.type === 'reference'))) {
      try {
        if (this.disposed) throw sourceError('The source view was released.')
        const signalForAttempt = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
        signalForAttempt.throwIfAborted()
        if (content.some(part => part.type === 'file' && !this.metadata.getSnapshot().capabilities.files || part.type === 'image' && !this.metadata.getSnapshot().capabilities.images)) throw sourceError('This source cannot accept these attachments. Your files and draft have been kept.')
        const images = await this.prepareImages(content.flatMap(part => part.type === 'image' ? [{ mediaType: part.mediaType, data: part.data }] : []), signalForAttempt)
        let imageIndex = 0
        const normalized = content.map(part => part.type === 'image' ? { ...part, ...images[imageIndex++]! } : part)
        const nativeId = await submitRemoteStructuredInput(this, this.metadata.getSnapshot(), normalized, mode, this.nativeSubmissionIds.get(requestId) ?? requestId, async (receiptIds, uploadSignal, clientUserMessageId) => {
          if (!receiptIds.length) return []
          if (!this.sourceUploads?.uploadInputs) throw sourceError('The source upload receipt resolver is unavailable. Your files and draft have been kept.')
          return result(await this.sourceUploads.uploadInputs({ sessionId: this.sessionId, receiptIds: [...receiptIds], ...(clientUserMessageId ? { clientUserMessageId } : {}) }, uploadSignal)).input
        }, signalForAttempt)
        if (!this.disposed) {
          this.associateNativeSubmission(requestId, nativeId)
          this.acceptNativeSubmission(nativeId)
          this.watchStructuredSubmission(requestId, nativeId)
          const queue = this.nativeQueue
          void queue?.refresh().then(() => {
            // An immediate dequeue can precede follow delivery. Read once without
            // moving the Pane or inferring consumption from a missing queue row.
            if (mode === 'queue' && !this.disposed && queue === this.nativeQueue && this.submissions.has(requestId)
              && !this.observedSubmissions.has(requestId) && !queue.hasQueuedInput(nativeId))
              return this.history.page({}, this.lifetime.signal, true)
          }).catch(() => { /* The live subscription remains authoritative. */ })
          this.state.set({ ...this.state.getSnapshot(), promptAttempted: true, promptError: null })
        }
        return { ok: true, value: { accepted: true } }
      } catch (cause) {
        if (!this.disposed) {
          if (cause instanceof NativeSubmissionPending) this.watchStructuredSubmission(requestId, cause.clientUserMessageId)
          else this.retire(requestId, { reason: 'failed' })
        }
        const error = cause instanceof RemoteError ? cause as RemoteError<'hhpi/source'> : sourceError(cause instanceof Error ? cause.message : 'The native structured input could not be submitted.', cause instanceof NativeSubmissionPending)
        if (!this.disposed) this.state.set({ ...this.state.getSnapshot(), promptError: { op: 'send', error } })
        return { ok: false, error }
      }
    }
    if (this.outbox) {
      try {
        if (content.some(part => part.type === 'reference')) throw sourceError('A saved submission cannot be changed after admission.')
        if (content.some(part => part.type === 'file' && !this.metadata.getSnapshot().capabilities.files || part.type === 'image' && !this.metadata.getSnapshot().capabilities.images)) {
          this.outbox.abandon(requestId)
          throw sourceError('This source cannot accept these attachments. Your files and draft have been kept.')
        }
        const text = content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
        const files = content.flatMap(part => part.type === 'file' ? [part.receiptId] : [])
        const images = await this.prepareImages(content.flatMap(part => part.type === 'image' ? [{ mediaType: part.mediaType, data: part.data }] : []), signal)
        const saved = this.outbox.get(requestId)
        if (!saved) signal?.throwIfAborted()
        if (saved && (saved.operation.sessionId !== this.sessionId || saved.operation.text !== text || JSON.stringify(saved.operation.images ?? []) !== JSON.stringify(images) || JSON.stringify(saved.operation.files ?? []) !== JSON.stringify(files) || saved.operation.kind !== (mode === 'steer' ? 'steer' : 'send'))) {
          this.outbox.abandon(requestId)
          throw sourceError('A saved submission cannot be changed after admission.')
        }
        if (!saved) {
          if (this.disposed) throw sourceError('The source view was released.')
          signal?.throwIfAborted()
          const metadata = this.metadata.getSnapshot()
          if (mode !== 'steer' && !sourceIsOffline(metadata) && !metadata.capabilities.send) throw sourceError('The source does not support send.')
          const kind = mode === 'steer' ? 'steer' : 'send'
          const effectiveTurnId = metadata.activeTurnId ?? (!metadata.codex && this.state.getSnapshot().running ? metadata.nativeId : null)
          const operation: SourceOperation = { sessionId: this.sessionId, operationId: requestId, kind, text, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
            ...(kind === 'steer' && effectiveTurnId ? { turnId: effectiveTurnId } : {}) }
          if (kind !== 'send') this.assertOperationCurrent(operation)
          await this.outbox.admit(operation)
        }
        this.acceptSubmission(requestId)
        this.outbox.start(requestId)
        if (!this.disposed) this.state.set({ ...this.state.getSnapshot(), promptAttempted: true, promptError: null })
        return { ok: true, value: { accepted: true } }
      } catch (cause) {
        if (!this.outbox.get(requestId)) this.retire(requestId, { reason: 'failed' })
        const error = cause instanceof RemoteError ? cause as RemoteError<'hhpi/source'> : sourceError(cause instanceof Error ? cause.message : 'The message could not be saved.')
        if (!this.disposed) this.state.set({ ...this.state.getSnapshot(), promptError: { op: 'send', error } })
        return { ok: false, error }
      }
    }
    if (signal?.aborted) {
      this.retire(requestId, { reason: 'failed' })
      signal.throwIfAborted()
    }
    if (this.disposed) return { ok: false, error: sourceError('The source view was released.') }
    this.state.set({ ...this.state.getSnapshot(), promptAttempted: true, promptError: null })
    try {
      if (content.some(part => part.type === 'file' && !this.metadata.getSnapshot().capabilities.files || part.type === 'image' && !this.metadata.getSnapshot().capabilities.images)) throw sourceError('This source cannot accept these attachments. File resources remain scoped to its source machine.')
      const files = content.flatMap(part => part.type === 'file' ? [part.receiptId] : [])
      const images = await this.prepareImages(content.flatMap(part => part.type === 'image' ? [{ mediaType: part.mediaType, data: part.data }] : []), signal)
      const text = content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
      const metadata = this.metadata.getSnapshot()
      const kind = mode === 'steer' ? 'steer' : 'send'
      if (sourceIsOffline(metadata)) throw sourceError('The source is offline. No operation was sent.')
      if (!metadata.capabilities[kind]) throw sourceError(`The source does not support ${kind}.`)
      const effectiveTurnId = metadata.activeTurnId ?? (!metadata.codex && this.state.getSnapshot().running ? metadata.nativeId : null)
      if (kind === 'steer' && !effectiveTurnId) throw sourceError('There is no active native turn to steer.')
      const receipt = await this.operate({ sessionId: this.sessionId, operationId: requestId, kind, text, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
        ...(kind === 'steer' && effectiveTurnId ? { turnId: effectiveTurnId } : {}) })
      if (receipt.status !== 'accepted') throw sourceError(receipt.message, receipt.status === 'indeterminate')
      this.acceptSubmission(requestId)
      if (!metadata.codex && !receipt.observed && (kind === 'send' || metadata.agent)) this.retire(requestId, { reason: 'observed', attachments: [] })
      return { ok: true, value: { accepted: true } }
    } catch (cause) {
      const error = cause instanceof RemoteError ? cause as RemoteError<'hhpi/source'> : sourceError(cause instanceof Error ? cause.message : 'The source did not acknowledge this operation.', true)
      if (!(error.details as { outcome?: string } | undefined)?.outcome || (error.details as { outcome?: string }).outcome !== 'indeterminate') this.retire(requestId, { reason: 'failed' })
      if (!this.disposed) this.state.set({ ...this.state.getSnapshot(), promptError: { op: 'send', error } })
      return { ok: false, error }
    }
  }
  private preparingImagesCount = 0
  private async prepareImages(images: NonNullable<SourceOperation['images']>, signal?: AbortSignal): Promise<NonNullable<SourceOperation['images']>> {
    if (!images.length) return images
    const state = this.projectionValues.get('hhpiPreparingImages')!
    if (++this.preparingImagesCount === 1) state.set(true)
    try { return await prepareSourceImages(images, signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal])) }
    finally { if (--this.preparingImagesCount === 0) state.set(false) }
  }
  /** Share exact operation identities across Panes, including uncertain outcomes. */
  operate(operation: SourceOperation): Promise<SourceReceipt> {
    if (this.disposed) return Promise.reject(sourceError('The source view was released.'))
    if (operation.sessionId !== this.sessionId) return Promise.reject(sourceError('An operation belongs to another source session.'))
    // Structured answers may contain secret fields; do not persist them in the browser outbox.
    if (this.outbox && operation.response === undefined && !(this.clientQueue && (operation.kind === 'send' || operation.kind === 'cancel'))) {
      const saved = this.outbox.get(operation.operationId)
      if (!saved) this.assertOperationCurrent(operation)
      return this.outbox.submit(operation)
    }
    const fingerprint = JSON.stringify([operation.kind, operation.text ?? null, operation.turnId ?? null, operation.requestId ?? null, operation.decision ?? null, ...(operation.response === undefined ? [] : [operation.response]), ...(operation.images === undefined ? [] : [operation.images]), ...(operation.files === undefined ? [] : [operation.files])])
    const existing = this.operations.get(operation.operationId)
    if (existing && existing.fingerprint !== fingerprint) return Promise.reject(sourceError('An operation ID was reused with different arguments.'))
    if (existing?.promise) return existing.promise
    if (existing && this.clientQueue && (operation.kind === 'send' || operation.kind === 'cancel'))
      return Promise.resolve(existing.receipt ?? { sessionId: this.sessionId, operationId: operation.operationId, status: 'indeterminate', message: 'The original request is awaiting confirmation.' })
    if (existing?.receipt && existing.receipt.status !== 'indeterminate' && existing.receipt.retryable !== true) return Promise.resolve(existing.receipt)
    const tracked = existing ?? { fingerprint }
    const request = Object.freeze({ ...operation })
    // Publish the identity before invoking remote code, including a synchronous
    // callback. Once dispatched, releasing a view never cancels the native write.
    const promise = Promise.resolve().then(async () => {
      // Lost browser ACKs are read using the same immutable identity. Looking
      // up an existing receipt cannot dispatch a control to a replacement turn.
      if (existing && this.api.receipt) {
        const prior = result(await this.api.receipt(request))
        if (!prior) return { operationId: request.operationId, sessionId: request.sessionId, status: 'indeterminate' as const, message: 'No receipt is available yet. The original operation was not resent.' }
        if (prior.retryable !== true) return prior
      }
      this.assertOperationCurrent(request)
      return result(await this.api.operate(request))
    }).then(receipt => {
      if (receipt.sessionId !== request.sessionId || receipt.operationId !== request.operationId) throw sourceError('The source returned a receipt for a different operation or session.', true)
      tracked.receipt = Object.freeze({ ...receipt })
      return tracked.receipt
    }).finally(() => {
      if (tracked.promise === promise) tracked.promise = undefined
    })
    tracked.promise = promise; this.operations.set(request.operationId, tracked)
    return promise
  }
  private assertOperationCurrent(operation: SourceOperation): void {
    if (this.disposed) throw sourceError('The source view was released.')
    const session = this.metadata.getSnapshot()
    if (this.clientQueue && operation.kind === 'send' && (session.status !== 'idle' || session.activeTurnId || session.pendingRequests.length))
      throw sourceError('The source is busy.')
    const refusal = operationRefusal(session, operation)
    if (refusal) throw sourceError(refusal)
  }
  async cancel(): ReturnType<SessionFace['cancel']> {
    let session = this.metadata.getSnapshot()
    if (sourceIsOffline(session)) {
      const message = 'Waiting for the source connection. Reconnect before stopping the original turn.'
      this.controlStatus.set(message)
      return { ok: false, error: new RemoteError('hhpi/source', message, { outcome: 'rejected', sourceCode: 'TARGET_UNAVAILABLE' }) }
    }
    if (!session.capabilities.cancel && this.state.getSnapshot().running) {
      await this.history.page({}, this.lifetime.signal, true).catch(() => {})
      session = this.metadata.getSnapshot()
      if (!this.state.getSnapshot().running) {
        this.controlStatus.set(null)
        return { ok: true, value: { accepted: true } }
      }
      if (!session.capabilities.cancel) {
        const message = 'This turn is running in an external terminal and cannot be stopped from here.'
        this.controlStatus.set(message)
        return { ok: false, error: new RemoteError('hhpi/source', message, { outcome: 'rejected', sourceCode: 'EXTERNAL_TURN_NOT_CANCELLABLE' }) }
      }
    }
    if (!this.clientQueue && !session.activeTurnId && this.state.getSnapshot().running) {
      void this.history.page({}, this.lifetime.signal, true).catch(() => {})
      const deadline = Date.now() + 5_000
      while (!this.disposed && this.state.getSnapshot().running && !this.metadata.getSnapshot().activeTurnId && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      session = this.metadata.getSnapshot()
    }
    const turnId = session.activeTurnId ?? (!session.codex && this.state.getSnapshot().running ? session.nativeId : null)
    if ((!turnId && !this.clientQueue) || !session.capabilities.cancel) {
      this.controlStatus.set('There is no cancellable native turn. No control was sent.')
      return { ok: false, error: sourceError('There is no cancellable native turn.') }
    }
    try {
      if (this.clientQueue?.getSnapshot().queue.length) await this.clientQueue.pause(true)
      const cancelScope = session.codex && turnId ? turnId : `${turnId ?? session.nativeId}:${Date.now()}`
      const receipt = await this.operate({ sessionId: this.sessionId, operationId: await sourceControlOperationId(this.sessionId, 'cancel', cancelScope), kind: 'cancel', ...(session.activeTurnId ? { turnId: session.activeTurnId } : (!this.clientQueue && turnId ? { turnId } : {})) })
      this.controlStatus.set(receipt.status === 'accepted' ? null : 'The action did not complete.')
      if (receipt.status !== 'accepted') throw sourceError(receipt.message, receipt.status === 'indeterminate')
      // A control receipt confirms admission. Re-read the source head if the
      // original turn still appears active, without moving any reading window.
      if (!this.disposed && this.state.getSnapshot().running && this.metadata.getSnapshot().activeTurnId === session.activeTurnId) {
        void this.history.page({}, this.lifetime.signal, true).catch(() => { /* The live subscription still owns recovery. */ })
      }
      return { ok: true, value: { accepted: true } }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Cancellation is waiting for confirmation for the original turn.'
      this.controlStatus.set(message)
      return { ok: false, error: sourceError(message, true) }
    }
  }
  async readAttachment(...[attachment]: Parameters<SessionFace['readAttachment']>): ReturnType<SessionFace['readAttachment']> {
    if (this.disposed) return { ok: false, error: sourceError('The source view was released.') }
    try {
      const attachmentId = attachment.attachmentId
      const epoch = this.history.sourceEpoch
      const resource = result(await this.api.resource({ sessionId: this.sessionId, path: `attachment:${attachmentId}` }))
      if (this.disposed || this.history.sourceEpoch !== epoch) throw sourceError('The source history changed while its image was loading.')
      if (!resource.attachment || resource.attachment.attachmentId !== attachmentId || resource.attachment.mediaType !== resource.mimeType) {
        throw sourceError('The source returned a different image reference.')
      }
      return { ok: true, value: decodeSourceAttachmentValue({ attachment: resource.attachment, data: resource.content }) }
    } catch (cause) {
      return { ok: false, error: sourceError(cause instanceof Error ? cause.message : 'The native image is unavailable.') }
    }
  }
  async updateQueue(...[itemId, action]: Parameters<SessionFace['updateQueue']>): ReturnType<SessionFace['updateQueue']> {
    const queue = this.clientQueue ?? this.nativeQueue
    if (!queue) return { ok: false, error: sourceError('This engine does not expose native queue editing.') }
    try {
      await queue.update(itemId, action)
      this.clearQueueRefusal(itemId)
      return { ok: true, value: { accepted: true } }
    } catch (cause) {
      // QueueDock's generic failure means the queue mutation was not confirmed.
      // Here the local start was processed and its delivery definitively refused.
      // Keep the editable row, never acknowledge a native submission.
      if ((action as ClientQueueAction).kind === 'start' && cause instanceof RetainedQueueRefusal && queue === this.clientQueue &&
          !this.disposed && this.clientQueue?.getSnapshot().queue.some(row => row.id === cause.rowId && row.delivery === 'failed')) {
        this.refusedQueueRow = cause.rowId
        this.controlStatus.set(RETAINED_QUEUE_NOTICE)
        return { ok: true, value: { accepted: true } }
      }
      return { ok: false, error: sourceError(cause instanceof Error ? cause.message : 'The source queue action could not be confirmed.',
        !!this.clientQueue?.getSnapshot().unverifiedItem) }
    }
  }
  async rename(title: string): ReturnType<SessionFace['rename']> {
    if (!this.sourceActions) return { ok: false, error: sourceError('Renaming is unavailable for this source.') }
    try {
      await this.sourceActions.rename(this.sessionId, title)
      // Native title changes carry no DSH event. Return the current reading frontier.
      const seq = this.history.entriesAfter(-1).at(-1)?.event.seq ?? SessionSeq(0)
      return { ok: true, value: { title: title.trim(), seq } }
    } catch (error) { return { ok: false, error: sourceError(error instanceof Error ? error.message : 'The source could not rename the conversation.') } }
  }
  async command(): ReturnType<SessionFace['command']> { return { ok: false, error: sourceError('Send source commands as text through its native input.') } }
  /** Native history is published by the pane reader, with no deferred local page. */
  consumeOlder(): boolean { return false }
  async loadOlder(): Promise<void> { throw sourceError('History navigation requires the current Pane reader.') }
  async loadThrough(): Promise<void> { throw sourceError('History navigation requires the current Pane reader.') }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true; this.lifetime.abort(); this.stopMetadata(); this.stopDeliveries(); this.stopRetirements()
    this.clientQueue?.dispose()
    this.stopQueueHistory?.(); this.stopQuestionHistory?.(); this.stopQuestionHead?.(); this.nativeQueue?.dispose()
    for (const id of this.submissions.keys()) if (!this.outbox?.get(id)) this.retire(id, { reason: 'failed' })
    this.submissions.clear()
    this.nativeSubmissions.clear()
    this.deliveryReaders.clear(); this.durableSubmissions.clear(); this.retiredDeliveries.clear()
    this.restoredDeliveries.clear(); this.checkedRestoredDeliveries.clear()
  }
}

interface RecordOwner { scope: AgentScopeHandle; session: RemoteSourceSession; binding: SessionBinding; counts: Map<SessionRetainOptions['source'], number>; stopQueueObservation?: (() => void) | undefined }
/** Delegate native DSH unchanged and add only explicitly advertised HHPI identities. */
export class RemoteSessions implements ISessions {
  readonly list: Value<SessionListState>
  readonly historySource?: NonNullable<ISessions['historySource']>
  readonly windowCommit?: NonNullable<ISessions['windowCommit']>
  private readonly metadata = new Map<string, SourceSession>()
  private readonly revokedReadingSources = new Set<string>()
  private readonly acceptedState = new RemoteSessionState()
  private historyMetadataRevision = 0
  private readonly historyMetadataRevisions = new Map<string, number>()
  private readonly stopActions: () => void
  private readonly records = new Map<SessionId, RecordOwner>()
  private readonly readingViews = new RemotePaneViews()
  private readonly histories = new Map<SessionId, RemoteSourceHistory>()
  private readonly releaseTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  private readonly inactiveHistories = new Map<SessionId, true>()
  private readonly retainObservers = new Map<SessionId, Value<SessionRetainInfo>>()
  private readonly stopOriginal: () => void
  private readonly lifetime = new AbortController()
  private readingCache: SourceReadingCache | undefined
  private readonly readingSamples = new WeakMap<SessionBinding, number>()
  private clientQueuesStorage = new ClientQueueStorage()
  private readingStorage: SourceReadingStorage | undefined
  private readonly questionPresentation = new NativeQuestionPresentation(() => this.readingStorage)
  private storageRevoked = false
  private readonly outbox: RemoteOutbox
  private readonly directories: SourceDirectories
  readonly nativeActions: NativeActionOwner
  private readonly sourceConnections = new Map<string, boolean>()
  private stopReadingMemory: (() => void) | undefined
  private refreshRead: Promise<void> | undefined
  private refreshAbort: AbortController | undefined
  private storageGeneration = 0
  private storageLifetime = new AbortController()
  private readonly workspaceLifetimes = new Map<string, AbortController>()
  private timer: ReturnType<typeof setInterval> | undefined
  private catalogChecked = false
  private catalogReceived = false
  private outboxCatalogAccepted = false
  private catalogSnapshot: SourceCatalog | null = null
  cachedCatalog(): SourceCatalog | null { return this.catalogReceived ? this.catalogSnapshot : null }
  private advertised = new Set<string>()
  private directoryOmissions = new Set<string>()
  private readonly awaitingDiscovery = new Set<string>()
  readonly capabilities: HhpiCatalogCapabilityStore
  private readonly capabilityState: Value<HhpiCatalogCapability>
  private readonly creations = new Map<string, RemoteCreationController>()

  constructor(private readonly ctx: Context, private readonly original: ISessions, readonly api: HhpiRemoteApi, readingStorage?: SourceReadingStorage, private readonly createOperations?: (access: SourceReadingStorage) => OperationTransactions,
    private readonly sourceUploads?: Pick<SourceWorkspaceApi, 'uploadInputs'>) {
    // This registry belongs to this exact authenticated Remote graph. Another
    // Host has another instance, even when it advertises the same source ID.
    this.directories = new SourceDirectories(api, 'bound-host', readingStorage?.scope ?? 'unresolved', this.storageGeneration)
    this.nativeActions = new NativeActionOwner({
      call: async request => {
        if (!this.api.nativeCall) throw sourceError('Native source actions are not connected.')
        return result(await this.api.nativeCall(request))
      },
      receipt: async request => {
        if (!this.api.nativeReceipt) throw sourceError('Native action receipts are not connected.', true)
        return result(await this.api.nativeReceipt(request))
      },
    }, createOperations ? { createLedger: createOperations } : {})
    this.outbox = new RemoteOutbox(async operation => result(await this.api.operate(operation)),
      this.api.receipt ? async operation => result(await this.api.receipt!(operation)) : undefined,
      async (operation, receipt) => {
        // An open official reader publishes accepted entries normally. Exact
        // receipt coordinates still reconcile messages outside its viewport;
        // with no Pane, a bounded tail read also works without a rendering graph.
        if (this.metadata.get(operation.sessionId)?.codex && this.records.has(operation.sessionId as SessionId) && !receipt.observed) return []
        const page = result(await this.api.read({ sessionId: operation.sessionId, limit: 160,
          ...(receipt.observed ? { epoch: receipt.observed.epoch, around: receipt.observed.seq } : {}) }, this.lifetime.signal))
        if (page.session.id !== operation.sessionId) throw sourceError('The source returned another session while confirming delivery.', true)
        if (receipt.observed && page.epoch !== receipt.observed.epoch) return []
        return page
      }, createOperations)
    if (original.historySource) this.historySource = original.historySource
    if (original.windowCommit) this.windowCommit = original.windowCommit
    this.capabilityState = new Value({ catalogReady: false, legacyHapi: false })
    this.capabilities = this.capabilityState
    this.list = new Value(this.listSnapshot(original.list.getSnapshot()))
    this.stopActions = this.nativeActions.subscribe(() => this.publish())
    this.stopOriginal = original.list.subscribe(() => { this.publish() })
    this.setReadingStorage(readingStorage)
    void this.refreshSources().catch(() => {
      // A failed HHPI request must not keep ordinary DSH sessions in `pending`.
      // The next interval retry will publish advertised source rows on success.
      if (!this.catalogChecked) { this.catalogChecked = true; this.publish() }
    })
    this.timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return
      void this.refreshSources().catch(() => {})
    }, 15_000)
    // ForeCache-style 80ms hover prefetch on sidebar session items so clicking opens in O(1) from warm RemoteSourceHistory
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      let hoverTimer: ReturnType<typeof setTimeout> | undefined
      let hoveredId: string | undefined
      const clearHover = () => {
        if (hoverTimer !== undefined) { clearTimeout(hoverTimer); hoverTimer = undefined }
        hoveredId = undefined
      }
      document.addEventListener('pointerover', event => {
        const target = event.target instanceof Element ? event.target : null
        if (!target) return
        const node = target.closest('[data-session-id],[data-hapi-session-id],a[href*="hhpi%3A"],a[href*="hhpi:"]')
        if (!node) { clearHover(); return }
        let href = node.getAttribute('href') ?? ''
        try { href = decodeURIComponent(href) } catch { /* Keep raw href when percent-encoding is malformed. */ }
        const raw = node.getAttribute('data-session-id')
          ?? node.getAttribute('data-hapi-session-id')
          ?? href
        const match = /(hhpi:[^\s"'/?#]+)/.exec(raw)?.[1]
        if (!match || !this.metadata.has(match) || this.records.has(match as SessionId) || this.histories.has(match as SessionId)) {
          clearHover()
          return
        }
        if (hoveredId === match) return
        clearHover()
        hoveredId = match
        hoverTimer = setTimeout(() => {
          hoverTimer = undefined
          if (this.lifetime.signal.aborted || !this.metadata.has(match) || this.records.has(match as SessionId)) return
          try {
            const ref = this.retain(match as SessionId, { source: 'hapiHoverWarm' as never })
            void ref.ready.finally(() => { ref.release() }).catch(() => {})
          } catch { /* Best-effort hover warmup never disrupts navigation. */ }
        }, 80)
      }, { passive: true, signal: this.lifetime.signal })
      this.lifetime.signal.addEventListener('abort', clearHover, { once: true })
    }
  }
  /** The caller supplies only storage selected by the authenticated bootstrap/catalog scope. */
  setReadingStorage(access: SourceReadingStorage | undefined, refresh = true): void {
    if (this.storageRevoked && access) return
    if (!this.storageRevoked && access?.scope === this.readingStorage?.scope && access?.storage === this.readingStorage?.storage) return
    const adopting = !this.readingStorage && !this.storageRevoked && !!access
    if (!adopting) {
      this.storageLifetime.abort(); this.storageLifetime = new AbortController()
      for (const lifetime of this.workspaceLifetimes.values()) lifetime.abort()
      this.workspaceLifetimes.clear()
      ++this.storageGeneration; this.refreshAbort?.abort(); this.refreshAbort = undefined; this.refreshRead = undefined
      this.catalogReceived = false; this.outboxCatalogAccepted = false; this.catalogSnapshot = null; this.lastCatalogRevision = undefined; this.deltaUnsupported = false
      for (const creation of this.creations.values()) creation.dispose()
      this.creations.clear()
      this.directories.reset(access?.scope ?? 'revoked', this.storageGeneration)
      this.sourceConnections.clear()
      for (const id of [...this.metadata.keys()]) this.removeReadingSource(id)
      this.revokedReadingSources.clear()
      if (this.readingCache) {
        this.readingCache.clear(); this.readingCache.dispose(); this.readingCache = undefined
      }
      this.questionPresentation.clear()
      this.outbox.clear()
      this.clientQueuesStorage.clearScope()
      this.clientQueuesStorage = new ClientQueueStorage()
    } else this.directories.reset(access.scope, this.storageGeneration)
    if (access) {
      let storage: Storage | undefined
      try { storage = globalThis.sessionStorage } catch { /* An in-memory tab queue still survives pane switches. */ }
      this.clientQueuesStorage.attach(access.scope, storage)
    }
    this.readingStorage = access
    this.outbox.setStorage(access)
    this.nativeActions.setStorage(access)
    if (access) {
      this.readingCache = new SourceReadingCache(access)
      for (const session of this.readingCache.sessions()) if (!this.metadata.has(session.id)) this.metadata.set(session.id, sourceOffline(session))
      if (adopting) for (const history of this.histories.values()) history.attachCache(this.readingCache)
      if (!this.stopReadingMemory) this.stopReadingMemory = installRemoteReadingMemory(this.ctx, () => this.readingCache, binding => this.ownsBinding(binding), undefined,
        binding => { this.readingSamples.set(binding, (this.readingSamples.get(binding) ?? 0) + 1) })
      if (this.metadata.size) this.catalogChecked = true
    }
    this.publish()
    if (refresh && this.timer !== undefined) void this.refreshSources().catch(() => {})
  }
  questionAutoPresent(sessionId: SessionId, callId: string): boolean {
    if (!isSourceSessionId(sessionId)) return true
    const session = this.records.get(sessionId)?.session
    return !!session && this.questionPresentation.isVisible(session.metadata.getSnapshot(), session.questionPresentationHead(), callId)
  }
  dismissQuestionPresentation(sessionId: SessionId, callId: string): void {
    const session = isSourceSessionId(sessionId) && this.records.get(sessionId)?.session
    if (session) this.questionPresentation.dismiss(session.metadata.getSnapshot(), callId)
  }
  /** Register an actual mounted reader; source/cache presence alone never proves a capture. */
  installReadingCheckpoint(updates: WorkspaceUpdatePreparations, binding: SessionBinding,
    reader: () => MountedChatControlV1 | undefined): () => void {
    if (!isSourceSessionId(binding.sessionId)) return () => {}
    const cache = this.readingCache
    if (!cache || !this.readingStorage?.scope) return () => {}
    const access = this.captureWorkspaceAccess(binding.sessionId)
    return registerSourceReadingCheckpoint(updates, binding, reader, { cache,
      current: () => {
        if (this.readingCache !== cache || access.signal.aborted || !this.ownsBinding(binding)) return false
        try { access.assertCurrent(); return true } catch { return false }
      }, samples: () => this.readingSamples.get(binding) ?? 0,
    })
  }
  /** Source tools pin the authenticated account and abort when that account or source is revoked. */
  captureWorkspaceAccess(sessionId: string): { scope: string; signal: AbortSignal; assertCurrent(): void } {
    const scope = this.readingStorage?.scope, generation = this.storageGeneration
    const assertCurrent = () => {
      this.lifetime.signal.throwIfAborted()
      if (!scope || this.storageRevoked || generation !== this.storageGeneration || this.revokedReadingSources.has(sessionId)) {
        throw sourceError('The authenticated source workspace changed. Reopen it before continuing.')
      }
      if (!isSourceSessionId(sessionId)) throw sourceError('The workspace must name an exact source session.')
    }
    assertCurrent()
    let lifetime = this.workspaceLifetimes.get(sessionId)
    if (!lifetime) { lifetime = new AbortController(); this.workspaceLifetimes.set(sessionId, lifetime) }
    return { scope: scope!, signal: AbortSignal.any([this.lifetime.signal, this.storageLifetime.signal, lifetime.signal]), assertCurrent }
  }
  /** Explicit Host/account revocation, never an ordinary network loss or page close. */
  revokeStorage(): void {
    this.storageRevoked = true
    this.setReadingStorage(undefined, false)
  }
  /** One creation intent belongs to this authenticated Host, not to a modal lifetime. */
  createController = (intent = 'new-session'): RemoteCreationController => {
    this.lifetime.signal.throwIfAborted()
    let creation = this.creations.get(intent)
    if (!creation) {
      creation = new RemoteCreationController(this.api, this.readingStorage, { intent,
        ...(this.createOperations ? { createLedger: this.createOperations } : {}) })
      this.creations.set(intent, creation)
    }
    return creation
  }
  private removeReadingSource(id: string): void {
    this.clientQueuesStorage.clear(id)
    this.inactiveHistories.delete(id as SessionId)
    this.histories.get(id as SessionId)?.revokeCachedReading()
    this.readingViews.releaseSession(id)
    const record = this.records.get(id as SessionId)
    if (record) { record.stopQueueObservation?.(); this.records.delete(id as SessionId); record.session.dispose(); void record.scope.fiber.dispose() }
    this.histories.get(id as SessionId)?.dispose(); this.histories.delete(id as SessionId)
    this.awaitingDiscovery.delete(id); this.directoryOmissions.delete(id)
    this.readingCache?.remove(id); this.metadata.delete(id); this.acceptedState.forget(id); this.historyMetadataRevisions.delete(id); this.retainObservers.delete(id as SessionId)
  }
  /** Called only for an explicit source removal/revocation, never a partial directory omission. */
  revokeReadingSource(id: string): void {
    if (!isSourceSessionId(id)) throw new Error('Only a native HHPI source reading cache can be revoked.')
    this.revokedReadingSources.add(id)
    this.workspaceLifetimes.get(id)?.abort(); this.workspaceLifetimes.delete(id)
    void this.nativeActions.revokeSession(id).catch(error => { console.error('HHPI native action revocation failed.', error) })
    this.outbox.revokeSession(id); this.removeReadingSource(id); this.publish()
  }
  get searchResultLimit(): number { return this.original.searchResultLimit }
  ownsBinding(binding: SessionBinding): boolean {
    return this.readingViews.owns(binding) || this.binding(binding.sessionId) === binding || this.original.ownsBinding?.(binding) === true
  }
  bindingOf(ctx: Context): SessionBinding | undefined {
    if (this.readingViews.isPaneContext(ctx)) return this.readingViews.bindingOf(ctx)
    const id = this.scopeOf(ctx)
    return this.original.bindingOf?.(ctx) ?? (id === undefined ? undefined : this.records.get(id)?.binding)
  }
  openReadingView(reference: SessionReference, viewId: string): SessionReference | undefined {
    this.lifetime.signal.throwIfAborted()
    if (!isSourceSessionId(reference.sessionId)) return this.original.openReadingView?.(reference, viewId)
    if (this.binding(reference.sessionId) !== reference.binding) throw new Error('The canonical source Session is no longer retained.')
    if (this.windowCommit?.readingOccurrences !== 1) throw new Error('Independent source reading requires the complete reading-occurrence extension set.')
    return this.readingViews.open(this.retain(reference.sessionId, { source: 'hapiWorkspace' }), viewId)
  }
  private lastCatalogRevision: number | undefined
  private deltaUnsupported = false
  private async refreshSources(): Promise<void> {
    if (this.storageRevoked || this.lifetime.signal.aborted) return
    if (this.refreshRead) return this.refreshRead
    // Catalog metadata has no source version. A response may only replace a
    // source whose accepted history state has not advanced since this request.
    // Native updatedAt cannot order ownership/capability changes in one second.
    const startedAt = this.historyMetadataRevision
    const generation = this.storageGeneration, abort = new AbortController()
    this.refreshAbort = abort
    const signal = AbortSignal.any([this.lifetime.signal, abort.signal])
    const applyCatalogPayload = (
      sources: SourceCatalog['sources'],
      storageScope: string | undefined,
      mode: { kind: 'full'; sessions: SourceSession[]; revision?: number; partial?: boolean }
        | { kind: 'delta'; upserted: SourceSession[]; removedIds: string[]; revision: number },
    ) => {
      if (storageScope && storageScope !== this.readingStorage?.scope) {
        const access = this.readingStorage ? { ...this.readingStorage, scope: storageScope } : browserSourceStorage(storageScope)
        this.setReadingStorage(access, false)
      }
      this.catalogReceived = true
      for (const source of sources) {
        if (this.sourceConnections.has(source.id) && this.sourceConnections.get(source.id) !== source.online) this.directories.invalidate(source.id)
        this.sourceConnections.set(source.id, source.online)
      }
      this.catalogChecked = true
      const failedSources = new Set(sources.filter(source => !source.online).map(source => source.id))
      const unchanged = (id: string): boolean => (this.historyMetadataRevisions.get(id) ?? 0) <= startedAt

      if (mode.kind === 'delta') {
        this.lastCatalogRevision = mode.revision
        const nextAdvertised = new Set(this.advertised)
        for (const id of mode.removedIds) nextAdvertised.delete(id)
        for (const s of mode.upserted) nextAdvertised.add(s.id)
        this.advertised = nextAdvertised
        for (const id of mode.removedIds) {
          const old = this.metadata.get(id)
          if (!old || !unchanged(id)) continue
          if (failedSources.has(old.sourceId)) {
            const offline = sourceOffline(old)
            this.metadata.set(id, offline); this.records.get(id as SessionId)?.session.update(offline)
          } else if (!this.awaitingDiscovery.has(id) && (old.codex || old.capabilities.steer)
            && sources.some(source => source.id === old.sourceId && source.machineId === old.machineId && source.online)) {
            this.directoryOmissions.add(id)
          }
        }
        for (const advertised of mode.upserted) {
          this.directoryOmissions.delete(advertised.id); this.awaitingDiscovery.delete(advertised.id)
          if (!this.revokedReadingSources.has(advertised.id) && unchanged(advertised.id)) {
            const session = this.acceptedState.hint(advertised, this.histories.get(advertised.id as SessionId)?.hasOpenWindows === true)
            this.metadata.set(session.id, session); this.records.get(session.id as SessionId)?.session.update(session)
          }
        }
        this.catalogSnapshot = {
          protocol: 1,
          legacyHapi: false,
          ...(storageScope ? { storageScope } : {}),
          revision: mode.revision,
          sessions: [...this.metadata.values()].filter(s => nextAdvertised.has(s.id)),
          sources,
        }
      } else {
        if (!mode.partial && mode.revision !== undefined) this.lastCatalogRevision = mode.revision
        const active = new Set(mode.sessions.map(session => session.id))
        if (!mode.partial) {
          this.advertised = active
          for (const [id, old] of this.metadata) {
            if (active.has(id)) { this.directoryOmissions.delete(id); this.awaitingDiscovery.delete(id) }
            else if (unchanged(id) && !this.awaitingDiscovery.has(id) && (old.codex || old.capabilities.steer)
              && sources.some(source => source.id === old.sourceId && source.machineId === old.machineId && source.online)) this.directoryOmissions.add(id)
          }
          for (const [id, old] of this.metadata) if (!active.has(id) && failedSources.has(old.sourceId) && unchanged(id)) {
            const offline = sourceOffline(old)
            this.metadata.set(id, offline); this.records.get(id as SessionId)?.session.update(offline)
          }
        } else {
          for (const id of active) {
            this.advertised.add(id); this.directoryOmissions.delete(id); this.awaitingDiscovery.delete(id)
          }
        }
        for (const advertised of mode.sessions) if (!this.revokedReadingSources.has(advertised.id) && unchanged(advertised.id)) {
          const session = this.acceptedState.hint(advertised, this.histories.get(advertised.id as SessionId)?.hasOpenWindows === true)
          this.metadata.set(session.id, session); this.records.get(session.id as SessionId)?.session.update(session)
        }
        this.catalogSnapshot = {
          protocol: 1,
          legacyHapi: false,
          ...(storageScope ? { storageScope } : {}),
          ...(mode.revision !== undefined ? { revision: mode.revision } : {}),
          sessions: mode.sessions,
          sources,
        }
      }
      if (storageScope && storageScope === this.readingStorage?.scope) {
        if (this.outboxCatalogAccepted && mode.kind === 'delta' && mode.removedIds.length === 0) {
          for (const up of mode.upserted) {
            if (this.revokedReadingSources.has(up.id)) continue
            const latest = this.metadata.get(up.id)
            if (latest) this.outbox.updateSession(latest)
          }
        } else {
          this.outbox.acceptCatalog([...this.metadata.values()].filter(session => !this.revokedReadingSources.has(session.id)))
          this.outboxCatalogAccepted = true
        }
      }
      this.publish()
      if (!this.capabilityState.getSnapshot().catalogReady) this.capabilityState.set({ catalogReady: true, legacyHapi: false })
    }

    const work = (async () => {
      if (this.api.catalogDelta && !this.deltaUnsupported) {
        try {
          if (!this.catalogReceived && this.lastCatalogRevision === undefined) {
            // Stage 1: Viewport-first fast slice (top 50 sessions) for <5ms initial paint
            const firstSlice = result(await this.api.catalogDelta({ limit: 50 }, signal))
            signal.throwIfAborted()
            if (generation !== this.storageGeneration) return
            applyCatalogPayload(firstSlice.sources, firstSlice.storageScope, {
              kind: 'full',
              sessions: firstSlice.upserted,
              revision: firstSlice.revision,
              ...(firstSlice.partial !== undefined ? { partial: firstSlice.partial } : {}),
            })
            if (firstSlice.partial) {
              const full = result(await this.api.catalogDelta({}, signal))
              signal.throwIfAborted()
              if (generation !== this.storageGeneration) return
              applyCatalogPayload(full.sources, full.storageScope, {
                kind: 'full',
                sessions: full.upserted,
                revision: full.revision,
              })
            }
            return
          }
          if (this.lastCatalogRevision !== undefined) {
            const delta = result(await this.api.catalogDelta({ sinceRevision: this.lastCatalogRevision }, signal))
            signal.throwIfAborted()
            if (generation !== this.storageGeneration) return
            if (delta.reset) {
              applyCatalogPayload(delta.sources, delta.storageScope, {
                kind: 'full',
                sessions: delta.upserted,
                revision: delta.revision,
              })
            } else {
              applyCatalogPayload(delta.sources, delta.storageScope, {
                kind: 'delta',
                upserted: delta.upserted,
                removedIds: delta.removedIds,
                revision: delta.revision,
              })
            }
            return
          }
        } catch (err) {
          signal.throwIfAborted()
          const msg = err instanceof Error ? err.message : String(err)
          const code = (err as { code?: unknown })?.code
          if (code === 'METHOD_NOT_FOUND' || code === 'UNSUPPORTED' || /catalogDelta|method not found|not registered|404/i.test(msg)) {
            this.deltaUnsupported = true
          } else {
            throw err
          }
        }
      }
      const catalog = result(await this.api.catalog(signal))
      signal.throwIfAborted()
      if (generation !== this.storageGeneration) return
      applyCatalogPayload(catalog.sources, catalog.storageScope, {
        kind: 'full',
        sessions: catalog.sessions,
        ...(catalog.revision !== undefined ? { revision: catalog.revision } : {}),
      })
    })().finally(() => {
      if (this.refreshRead === work) this.refreshRead = undefined
      if (this.refreshAbort === abort) this.refreshAbort = undefined
    })
    this.refreshRead = work
    return work
  }
  /** A saved original identity can open before the full source directory is loaded. */
  async resolveSession(id: SessionId, signal: AbortSignal, created = false): Promise<void> {
    if (!isSourceSessionId(id)) return
    if (this.storageRevoked || this.revokedReadingSources.has(id)) throw sourceError('Access to this source was revoked.')
    if (this.metadata.has(id)) {
      if (created && !this.advertised.has(id)) { this.awaitingDiscovery.add(id); this.directoryOmissions.delete(id); this.publish() }
      return
    }
    if (!this.api.resolve) { await this.refreshSources(); return }
    const generation = this.storageGeneration
    const session = result(await this.api.resolve({ sessionId: id }, signal))
    signal.throwIfAborted(); this.lifetime.signal.throwIfAborted()
    if (generation !== this.storageGeneration || this.storageRevoked || this.revokedReadingSources.has(id))
      throw sourceError('The authenticated source scope changed while resolving this conversation.')
    if (session.id !== id) throw sourceError('The source resolved a different conversation.')
    if (created && !this.advertised.has(id)) this.awaitingDiscovery.add(id)
    this.metadata.set(id, session)
    this.outbox.updateSession(session)
    this.historyMetadataRevisions.set(id, ++this.historyMetadataRevision)
    this.catalogChecked = true
    this.publish()
  }
  private retainWarmHistory(id: SessionId): void {
    const history = this.histories.get(id)
    if (!history) return
    this.acceptedState.forget(id)
    history.suspend()
    if (!this.readingCache) {
      const timer = setTimeout(() => {
        this.releaseTimers.delete(id)
        if (!this.records.has(id) && this.histories.get(id) === history) { history.dispose(); this.histories.delete(id) }
      }, 300)
      timer.unref?.(); this.releaseTimers.set(id, timer); return
    }
    this.inactiveHistories.delete(id); this.inactiveHistories.set(id, true)
    let bytes = [...this.histories.values()].reduce((total, value) => total + value.retainedBytes, 0)
    for (const candidate of this.inactiveHistories.keys()) {
      if (this.inactiveHistories.size <= this.readingCache.maxSessions && bytes <= 32 * 1024 * 1024) break
      const inactive = this.histories.get(candidate)
      this.inactiveHistories.delete(candidate)
      if (this.records.has(candidate)) continue
      if (inactive) { bytes -= inactive.retainedBytes; inactive.dispose(); this.histories.delete(candidate) }
    }
  }
  private buildRowForSession(
    session: SourceSession,
    retainedBy: SessionRetainInfo['retainedBy'],
    children: SubagentCatalogEntry[],
    discovery: 'advertised' | 'last-known',
    archive: { archived: boolean } | undefined,
  ): SessionListState['byId'][SessionId] {
    const { title, parentSessionId } = derivedSessionFacts(session)
    return {
      id: session.id as SessionId,
      title,
      displayTitle: title,
      cwd: session.cwd,
      ...(parentSessionId ? { parentId: parentSessionId, origin: 'subagent' as const } : {}),
      running: !sourceIsOffline(session) && (session.status === 'running' || session.status === 'waiting' || (session.capabilities.queueOwner !== 'client' && Boolean(session.backgroundActivity?.state === 'running' && session.backgroundActivity.awaitingWakeup))),
      retainedBy,
      blank: false,
      updatedAt: session.updatedAt,
      projectionValues: { ...(archive ? { hhpiArchived: archive.archived } : {}), hhpiSource: session, subagentCatalog: children, hhpiDiscovery: discovery },
    }
  }
  private publishSingleSession(id: SessionId, priorSession: SourceSession | undefined, session: SourceSession): void {
    const previous = this.list.getSnapshot()
    const prior = previous.byId[id]
    if (!prior || !priorSession || !this.catalogChecked || previous.phase === 'pending' || isSourceDisplayId(id)) {
      this.publish()
      return
    }
    const priorFacts = derivedSessionFacts(priorSession)
    const nextFacts = derivedSessionFacts(session)
    if (priorFacts.parentSessionId !== nextFacts.parentSessionId
      || (nextFacts.parentSessionId !== undefined && (priorSession.updatedAt !== session.updatedAt || priorFacts.title !== nextFacts.title))) {
      this.publish()
      return
    }
    if (confirmedNativeDelete(this.nativeActions.get(id, 'delete'))) {
      this.publish()
      return
    }
    const archive = confirmedNativeArchive(this.nativeActions.get(id, 'archive'))
    const retainedBy = this.retainObservers.get(id)?.getSnapshot().retainedBy ?? EMPTY_RETAINED_BY
    const discovery = this.advertised.has(session.id) ? 'advertised' : 'last-known'
    const values = prior.projectionValues
    const children = (values?.subagentCatalog as SubagentCatalogEntry[] | undefined) ?? EMPTY_SUBAGENTS
    const visible = this.directoryMember(id, retainedBy)
    const present = previous.ids.includes(id)
    if (visible !== present) {
      this.publish()
      return
    }
    if (prior.retainedBy === retainedBy && values?.hhpiArchived === archive?.archived
      && values?.hhpiDiscovery === discovery && (values.hhpiSource === session || (values.hhpiSource !== undefined && serializedSession(values.hhpiSource) === serializedSession(session)))) {
      return
    }
    const nextRow = this.buildRowForSession(session, retainedBy, children, discovery, archive)
    const nextProj = { values: nextRow.projectionValues!, state: 'ready' as const, error: null }
    this.list.set({
      ...previous,
      byId: { ...previous.byId, [id]: nextRow },
      projectionsBySession: { ...previous.projectionsBySession, [id]: nextProj },
    })
  }
  private publish(): void {
    const base = this.original.list.getSnapshot()
    const previous = this.list.getSnapshot()
    const ids = [...base.ids], byId = { ...base.byId }, projectionsBySession = { ...base.projectionsBySession }
    const catalogs = new Map<string, SubagentCatalogEntry[]>()
    for (const child of this.metadata.values()) {
      const { parentSessionId, title } = derivedSessionFacts(child)
      if (!parentSessionId) continue
      const entries = catalogs.get(parentSessionId)
      const item: SubagentCatalogEntry = { id: child.id as SessionId, createdAt: child.updatedAt, mode: 'external', label: title }
      if (entries) entries.push(item)
      else catalogs.set(parentSessionId, [item])
    }
    let rowsChanged = false
    for (const session of this.metadata.values()) {
      const id = session.id as SessionId
      if (confirmedNativeDelete(this.nativeActions.get(id, 'delete'))) continue
      const archive = confirmedNativeArchive(this.nativeActions.get(id, 'archive'))
      const retainedBy = this.retainObservers.get(id)?.getSnapshot().retainedBy ?? EMPTY_RETAINED_BY
      const children = catalogs.get(session.id) ?? EMPTY_SUBAGENTS
      const discovery = this.advertised.has(session.id) ? 'advertised' : 'last-known'
      const prior = previous.byId[id], values = prior?.projectionValues
      if (this.directoryMember(id, retainedBy)) ids.push(id)
      // RPC catalogs contain fresh objects even when their facts did not change.
      // Keep unrelated external-store rows stable across a poll or one source's
      // metadata update; parent lineage remains an explicit row dependency.
      if (prior && prior.retainedBy === retainedBy && values?.hhpiArchived === archive?.archived
        && values?.hhpiDiscovery === discovery && (values.hhpiSource === session || (values.hhpiSource !== undefined && serializedSession(values.hhpiSource) === serializedSession(session)))
        && sameSubagentCatalog(values.subagentCatalog, children)) {
        byId[id] = prior
        projectionsBySession[id] = previous.projectionsBySession[id]!
        continue
      }
      rowsChanged = true
      byId[id] = this.buildRowForSession(session, retainedBy, children, discovery, archive)
      projectionsBySession[id] = { values: byId[id]!.projectionValues!, state: 'ready', error: null }
    }
    const next = this.listSnapshot({ ...base, ids, byId, projectionsBySession })
    const sameIds = next.ids.length === previous.ids.length && next.ids.every((id, index) => id === previous.ids[index])
    if (sameIds) next.ids = previous.ids
    if (!rowsChanged && next.phase === previous.phase && sameIds) {
      let keysMatch = true
      for (const k in previous.byId) {
        if (next.byId[k as SessionId] !== previous.byId[k as SessionId]) { keysMatch = false; break }
      }
      if (keysMatch) {
        for (const k in next.byId) {
          if (next.byId[k as SessionId] !== previous.byId[k as SessionId]) { keysMatch = false; break }
        }
      }
      if (keysMatch) return
    }
    this.list.set(next)
  }
  private listSnapshot(base: SessionListState): SessionListState {
    const ordinaryReady = base.ids.some(id => !isSourceSessionId(id) && !isSourceDisplayId(id))
    const pending = !this.catalogChecked && base.phase === 'ready' && !ordinaryReady
    const current: SessionListState = pending ? { ...base, phase: 'pending' } : base
    let hasHidden = false
    for (let i = 0; i < base.ids.length; i++) {
      if (isSourceDisplayId(base.ids[i]!)) { hasHidden = true; break }
    }
    if (!hasHidden) {
      for (const id in base.byId) {
        if (isSourceDisplayId(id)) { hasHidden = true; break }
      }
    }
    if (!hasHidden) return current
    const hidden = new Set([...base.ids, ...Object.keys(base.byId)].filter(isSourceDisplayId) as SessionId[])
    const byId = { ...base.byId }
    const projectionsBySession = { ...base.projectionsBySession }
    for (const id of hidden) { delete byId[id]; delete projectionsBySession[id] }
    return { ...current, ids: base.ids.filter(id => !hidden.has(id)), byId, projectionsBySession }
  }
  retain(target: SessionTarget, options: SessionRetainOptions): SessionReference {
    if (typeof target !== 'string' || !isSourceSessionId(target)) return this.original.retain(target, options)
    const releaseTimer = this.releaseTimers.get(target)
    if (releaseTimer !== undefined) { clearTimeout(releaseTimer); this.releaseTimers.delete(target) }
    this.inactiveHistories.delete(target)
    this.lifetime.signal.throwIfAborted(); options.signal?.throwIfAborted()
    if (!this.windowCommit) throw new Error('Direct HHPI sources require the pinned DSH history/window extension. Rebuild and install the source overlay.')
    let record = this.records.get(target)
    if (!record) {
      const metadata = this.metadata.get(target)
      if (!metadata) throw new Error('This source session has not been advertised by its Host.')
      let history = this.histories.get(target)
      if (!history) {
        history = new RemoteSourceHistory(target, {
          read: async (request, signal) => result(await this.api.read(request, signal)),
          changes: (request, signal) => followSourceChanges(this.ctx.remote, (cursor, generation) => this.api.changes(cursor, generation), request, signal),
        }, undefined, this.readingCache)
        this.histories.set(target, history)
        const observedHistory = history
        history.subscribeEntries(entries => { if (entries.length) this.outbox.observe(this.metadata.get(target) ?? target, entries, observedHistory.sourceEpoch) })
        history.subscribeHead(page => this.outbox.observe(page.session, page.entries, page.epoch, page.after))
        // Subscribe once per shared history, not per Pane/Session face. Cached
        // metadata replay on a later retain is not a new native observation.
        // History disposal clears this subscription with its accepted cache.
        history.subscribeSession(session => {
          if (this.lifetime.signal.aborted || observedHistory.metadataFromCache || this.revokedReadingSources.has(session.id)) return
          const observed = this.acceptedState.observe(session)
          const priorMeta = this.metadata.get(target)
          const changed = !priorMeta || serializedSession(priorMeta) !== serializedSession(observed)
          if (this.inactiveHistories.has(target) || this.releaseTimers.has(target)) return
          this.metadata.set(target, observed)
          this.historyMetadataRevisions.set(target, ++this.historyMetadataRevision)
          this.records.get(target)?.session.update(observed)
          this.outbox.updateSession(observed)
          // Body-only changes often repeat metadata; avoid rebuilding the
          // complete sidebar catalog for every accepted output chunk.
          if (changed) this.publishSingleSession(target, priorMeta, observed)
        })
      }
      const scope = createScope(this.ctx, target)
      const session = new RemoteSourceSession(target, metadata, history, this.api, this.outbox, this.directories, this.nativeActions, this.sourceUploads, this.sourceActions, this.clientQueuesStorage)
      const binding: SessionBinding = { sessionId: target, session, eventSource: session.eventSource, ctx: scope.ctx }
      record = { scope, session, binding, counts: new Map() }
      this.records.set(target, record)
    }
    const held = record
    held.stopQueueObservation?.(); held.stopQueueObservation = undefined
    held.counts.set(options.source, (held.counts.get(options.source) ?? 0) + 1)
    this.publishRetains(target, held)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      options.signal?.removeEventListener('abort', release)
      const count = held.counts.get(options.source) ?? 0
      if (count <= 1) held.counts.delete(options.source); else held.counts.set(options.source, count - 1)
      if (this.records.get(target) === held) this.publishRetains(target, held)
      if (held.counts.size === 0 && this.records.get(target) === held) {
        const releaseOwner = () => {
          if (held.counts.size || this.records.get(target) !== held) return
          held.stopQueueObservation?.()
          this.records.delete(target); held.session.dispose(); void held.scope.fiber.dispose()
          this.retainWarmHistory(target)
        }
        held.stopQueueObservation = held.session.retainQueueObservation(releaseOwner)
        if (!held.stopQueueObservation) releaseOwner()
      }
    }
    options.signal?.addEventListener('abort', release, { once: true })
    const ready = held.session.ready.then(() => { if (released) throw new DOMException('The view was released.', 'AbortError'); return held.binding })
    void ready.catch(() => {})
    return { sessionId: target, get binding() { if (released) throw new Error('The view was released'); return held.binding }, ready, release, [Symbol.dispose]: release }
  }
  async using<T>(target: SessionTarget, options: SessionRetainOptions, operation: (reference: SessionReference) => T | Promise<T>): Promise<T> {
    const reference = this.retain(target, options); try { return await operation(reference) } finally { reference.release() }
  }
  retainInfo(id: SessionId): ReturnType<ISessions['retainInfo']> {
    if (!isSourceSessionId(id)) return this.original.retainInfo(id)
    let store = this.retainObservers.get(id)
    if (!store) { store = new Value<SessionRetainInfo>({ referenceCount: 0, retainedBy: EMPTY_RETAINED_BY }); this.retainObservers.set(id, store) }
    return store
  }
  private publishRetains(id: SessionId, record: RecordOwner): void {
    this.retainInfo(id)
    const observer = this.retainObservers.get(id)!
    observer.set({ referenceCount: [...record.counts.values()].reduce((a, b) => a + b, 0), retainedBy: Object.fromEntries(record.counts) })
    // A lease changes this row's references, not source facts or parent lineage.
    // Read after notifying observers: a synchronous listener may retain/release
    // again, so this publication must use its latest counts and list snapshot.
    const retainedBy = observer.getSnapshot().retainedBy
    const previous = this.list.getSnapshot(), row = previous.byId[id]
    if (!row || !this.metadata.has(id)) { this.publish(); return }
    if (row.retainedBy === retainedBy) return
    const visible = this.directoryMember(id, retainedBy), present = previous.ids.includes(id)
    const ids = visible === present ? previous.ids : visible ? [...previous.ids, id] : previous.ids.filter(value => value !== id)
    this.list.set({ ...previous, ids, byId: { ...previous.byId, [id]: { ...row, retainedBy } } })
  }
  private directoryMember(id: SessionId, retainedBy: Readonly<Record<string, number>>): boolean {
    if (confirmedNativeDelete(this.nativeActions.get(id, 'delete'))) return false
    return confirmedNativeArchive(this.nativeActions.get(id, 'archive'))?.archived === true || !this.directoryOmissions.has(id) || Object.values(retainedBy).some(count => count > 0)
      || this.outbox.view(id).getSnapshot().length > 0
      || [...this.creations.values()].some(owner => owner.getSnapshot().record?.target?.id === id)
  }
  create(...args: Parameters<ISessions['create']>): ReturnType<ISessions['create']> { return this.original.create(...args) }
  subagentAddress(...args: Parameters<ISessions['subagentAddress']>): ReturnType<ISessions['subagentAddress']> { return this.original.subagentAddress(...args) }
  async refreshProjections(id: SessionId): Promise<void> { if (isSourceSessionId(id)) return this.refreshSources(); return this.original.refreshProjections(id) }
  async refresh(): Promise<void> { await Promise.all([this.original.refresh(), this.refreshSources()]) }
  search(...args: Parameters<ISessions['search']>): ReturnType<ISessions['search']> { return this.original.search(...args) }
  /** Source lifecycle actions have native receipts, not fabricated DSH event sequences. */
  readonly sourceActions = {
    rename: async (sessionId: SessionId, title: string): Promise<void> => {
      const name = title.trim()
      if (!name) throw sourceError('A conversation name cannot be empty.')
      await this.runSourceAction(sessionId, 'rename', 'thread/name/set', { name })
    },
    archive: async (sessionId: SessionId, archived: boolean): Promise<void> => {
      await this.runSourceAction(sessionId, 'archive', archived ? 'thread/archive' : 'thread/unarchive', {})
    },
    delete: async (sessionId: SessionId): Promise<void> => {
      await this.runSourceAction(sessionId, 'delete', 'thread/delete', {})
      this.metadata.delete(sessionId)
      this.advertised.delete(sessionId)
      this.directoryOmissions.add(sessionId)
      this.publish()
    },
  }
  private async runSourceAction(sessionId: SessionId, kind: 'rename' | 'archive' | 'delete', method: string, params: Record<string, unknown>): Promise<void> {
    if (!isSourceSessionId(sessionId)) throw sourceError('This action requires an exact HHPI source identity.')
    await this.resolveSession(sessionId, this.lifetime.signal)
    const source = this.metadata.get(sessionId)
    if (!source || sourceIsOffline(source) && method !== 'thread/unarchive') throw sourceError('Reconnect the original source before changing this conversation.')
    const capabilities = await this.directories.forSession(source).capabilities(this.lifetime.signal)
    if (capabilities.methods[method] !== 'write') throw sourceError('The original source does not support this action.')
    const action = await this.nativeActions.submit({ sessionId, intent: kind, kind, newAttempt: true,
      request: { sourceId: source.sourceId, method, params: { threadId: source.nativeId, ...params } } })
    if (action.phase !== 'accepted') throw sourceError(action.outcome?.message ?? 'The original action is waiting for confirmation.', action.phase !== 'rejected')
  }
  async fork(options: Parameters<ISessions['fork']>[0]): ReturnType<ISessions['fork']> {
    if (!isSourceSessionId(options.sessionId)) return this.original.fork(options)
    if (options.atSeq !== undefined) throw sourceError('Forking at this displayed event is unavailable; use the source conversation fork action.')
    await this.resolveSession(options.sessionId, this.lifetime.signal)
    const source = this.metadata.get(options.sessionId)
    if (!source || sourceIsOffline(source)) throw sourceError('Reconnect the original source before creating a branch.')
    const capability = await this.directories.forSession(source).capabilities(this.lifetime.signal)
    if (capability.methods['thread/fork'] !== 'write') throw sourceError('The original source does not support branching.')
    const action = await this.nativeActions.submit({ sessionId: source.id, intent: 'fork', kind: 'fork', newAttempt: true,
      request: { sourceId: source.sourceId, method: 'thread/fork', params: { threadId: source.nativeId, excludeTurns: true } } })
    if (action.phase !== 'accepted' || !action.outcome?.targetNativeId)
      throw sourceError(action.outcome?.message ?? 'The original branch request is waiting for confirmation. Check its result before retrying.', action.phase !== 'rejected')
    const childId = sourceSessionId({ ...source, nativeId: action.outcome.targetNativeId }) as SessionId
    // Catalog propagation is a read after the confirmed native write. A failed
    // read must not turn a created branch into a retryable creation failure.
    try { await this.resolveSession(childId, this.lifetime.signal, true) } catch { /* Opening the exact returned ID resolves it again. */ }
    if (!this.lifetime.signal.aborted) options.onCreated?.(childId)
    return childId
  }
  scope(id: SessionId): ReturnType<ISessions['scope']> { return this.records.get(id)?.scope.ctx ?? this.original.scope(id) }
  scopeOf(ctx: Context): SessionId | undefined { return scopeOf(ctx) ?? this.original.scopeOf(ctx) }
  sessionOf(ctx: Context): SessionFace | undefined {
    if (this.readingViews.isPaneContext(ctx)) return this.readingViews.bindingOf(ctx)?.session
    const id = this.scopeOf(ctx); return id ? this.records.get(id)?.session ?? this.original.sessionOf(ctx) : undefined
  }
  binding(id: SessionId): SessionBinding | undefined { return this.records.get(id)?.binding ?? this.original.binding(id) }
  dispose(): void {
    this.readingViews.dispose()
    for (const creation of this.creations.values()) creation.dispose()
    this.creations.clear()
    this.directories.dispose(); this.sourceConnections.clear()
    this.stopActions()
    this.nativeActions.dispose()
    this.lifetime.abort(); this.storageLifetime.abort(); this.workspaceLifetimes.clear(); if (this.timer) clearInterval(this.timer); this.stopOriginal()
    for (const record of this.records.values()) { record.stopQueueObservation?.(); record.session.dispose(); void record.scope.fiber.dispose() }
    for (const history of this.histories.values()) history.dispose()
    this.readingCache?.dispose(); this.stopReadingMemory?.(); this.outbox.dispose()
    for (const timer of this.releaseTimers.values()) clearTimeout(timer)
    this.releaseTimers.clear()
    this.records.clear(); this.histories.clear(); this.inactiveHistories.clear(); this.metadata.clear(); this.advertised.clear(); this.directoryOmissions.clear(); this.awaitingDiscovery.clear(); this.acceptedState.clear(); this.historyMetadataRevisions.clear(); this.revokedReadingSources.clear()
  }
}
