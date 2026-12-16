/** Native queue and Goal state. Read refreshes never dispatch writes or replay pending operations. */
import type { HhpiRemoteApi } from '../hhpi-api.ts'
import { QUEUE_VIEW_METHOD, type CodexCapabilities } from '../remote/codex-access.ts'
import type { SourceSession } from '../remote/protocol.ts'
import type { NativeActionRecord } from './remote-operation-contracts.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import { boundedSourceRead } from './remote-read-recovery.ts'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import { sourceImageAttachmentRefSchema } from '../source-attachment-types.ts'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export interface NativeQueueItem {
  id: string
  clientUserMessageId: string
  input: readonly Readonly<Record<string, unknown>>[]
  version?: number
  state?: 'queued' | 'unverified'
  unverifiedReason?: string
  delivery?: 'sending' | 'confirming' | 'failed' | 'unverified'
  resumeOperationId?: string
  resumeTurnId?: string
  transferHeld?: boolean
  presentationContent?: UserMessage['content']
}
export interface UnverifiedQueueHead {
  itemId: string
  operationId: string
  version: number
  previewText: string
  reason: string
}
export interface FailedQueueItemNotice {
  itemId: string
  previewText: string
  errorCode: string
  errorMessage: string
}
export interface QueueRecoveryState {
  hasUnverified: boolean
  unverifiedItem: UnverifiedQueueHead | null
  queuePaused: boolean
  pauseReason: string | null
  honestStatus: string | null
  evidenceUnreadable: boolean
  hasConfirmedReceived?: boolean
  lastFailedItem?: FailedQueueItemNotice | null
  executorRevision?: number
}
const TRAILING_AGY_REMOTE_IMAGES = /(?:^|\n)<AGY_REMOTE_IMAGES>\nUser attached images\.(?: Use view_file to inspect these images before answering\.)?\n[^\n]+\n<\/AGY_REMOTE_IMAGES>$/
export function stripRemoteImagesTag(text: string): string {
  return text.replace(TRAILING_AGY_REMOTE_IMAGES, '').trim()
}
export type NativeGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete'
export interface NativeGoal {
  objective: string
  status: NativeGoalStatus
  tokenBudget: number | null
  tokensUsed: number
  tokensEstimated: boolean
  timeUsedSeconds: number
  roundsStarted: number | null
  maxGoalRounds: number | null
  revision?: number
}
export interface NativeTaskSnapshot {
  current: boolean
  capabilities: CodexCapabilities | undefined
  queue: readonly NativeQueueItem[] | undefined
  queuePaused?: boolean
  pauseReason?: string | null
  honestStatus?: string | null
  executorRevision?: number
  unverifiedItem?: UnverifiedQueueHead | null
  goal: NativeGoal | null | undefined
  loading: boolean
  error: string | null
}
export const queueIntent = (id: string): string => `queue:${id}`
const goalStates = new Set<unknown>(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'])
export function nativeQueueItem(value: unknown): NativeQueueItem {
  if (!record(value) || typeof value.id !== 'string' || !value.id || typeof value.clientUserMessageId !== 'string'
    || !Array.isArray(value.input) || value.input.some(input => !record(input) || typeof input.type !== 'string')) throw new Error('The source returned an invalid native queue item.')
  // Clone bounded composer input arrays once outside the loop (satisfies no-deep-clone-in-hot-loop).
  const clonedInputList = structuredClone(value.input) as Record<string, unknown>[]
  const sanitizedInput: Readonly<Record<string, unknown>>[] = []
  for (const cloned of clonedInputList) {
    if (cloned.type === 'text' && typeof cloned.text === 'string' && TRAILING_AGY_REMOTE_IMAGES.test(cloned.text)) {
      const cleaned = stripRemoteImagesTag(cloned.text)
      if (!cleaned && clonedInputList.length > 1) continue
      cloned.text = cleaned
    }
    sanitizedInput.push(Object.freeze(cloned))
  }
  const finalInput = sanitizedInput.length > 0 ? sanitizedInput : clonedInputList.map(input => Object.freeze(input))
  const validPresentation = Array.isArray(value.presentationContent) && value.presentationContent.length <= 256 && value.presentationContent.every(part => record(part)
    && (part.type === 'text' && typeof part.text === 'string'
      || part.type === 'image' && sourceImageAttachmentRefSchema.safeParse(part.attachment).success
      || part.type === 'file' && record(part.attachment) && typeof part.attachment.attachmentId === 'string' && typeof part.attachment.name === 'string' && typeof part.attachment.bytes === 'number'))
  let sanitizedPresentation: UserMessage['content'] | undefined
  if (validPresentation) {
    const clonedPresentationList = structuredClone(value.presentationContent) as UserMessage['content']
    const nextPresentation: UserMessage['content'][number][] = []
    for (const part of clonedPresentationList) {
      if (part.type === 'text' && TRAILING_AGY_REMOTE_IMAGES.test(part.text)) {
        const cleaned = stripRemoteImagesTag(part.text)
        if (!cleaned && clonedPresentationList.length > 1) continue
        nextPresentation.push({ ...part, text: cleaned })
      } else {
        nextPresentation.push(part)
      }
    }
    if (nextPresentation.length > 0) sanitizedPresentation = nextPresentation as UserMessage['content']
  }
  return Object.freeze({ id: value.id, clientUserMessageId: value.clientUserMessageId, input: Object.freeze(finalInput),
    ...(typeof value.version === 'number' && Number.isInteger(value.version) && value.version >= 0 ? { version: value.version } : {}),
    ...(value.state === 'queued' || value.state === 'unverified' ? { state: value.state } : {}),
    ...(typeof value.unverifiedReason === 'string' && value.unverifiedReason ? { unverifiedReason: value.unverifiedReason } : {}),
    ...(sanitizedPresentation && sanitizedPresentation.length > 0 ? { presentationContent: sanitizedPresentation as UserMessage['content'] } : {}),
    ...(['sending', 'confirming', 'failed', 'unverified'].includes(String(value.hhpiDelivery)) ? { delivery: value.hhpiDelivery as NonNullable<NativeQueueItem['delivery']> } : {}),
    ...(typeof value.hhpiResumeOperationId === 'string' && typeof value.hhpiResumeTurnId === 'string' ? {
      resumeOperationId: value.hhpiResumeOperationId, resumeTurnId: value.hhpiResumeTurnId, transferHeld: value.hhpiTransferHeld === true,
    } : {}) })
}
const ATTACHED_FILE_TEXT = /^Attached file(?: "(?:\\.|[^"\\])+": "(?:\\.|[^"\\])+"|: "(?:\\.|[^"\\])+")$/
export function isAttachedFileTextPart(part: Readonly<Record<string, unknown>>): boolean {
  return part.type === 'text' && typeof part.text === 'string' && ATTACHED_FILE_TEXT.test(part.text)
}
export const queueTextBlocks = (row: NativeQueueItem): readonly string[] => row.input.flatMap(input => input.type === 'text' && typeof input.text === 'string' && !isAttachedFileTextPart(input) ? [input.text] : [])
export function queueInputSummary(row: NativeQueueItem, zh = false): string {
  return row.input.map(input => {
    switch (input.type) {
      case 'text': return stripRemoteImagesTag(String(input.text ?? ''))
      case 'skill': case 'mention': return String(input.name ?? input.type)
      case 'file': return typeof input.name === 'string' && input.name ? `[${input.name}]` : zh ? '[文件]' : '[File]'
      case 'image': case 'localImage': return zh ? '[图片]' : '[Image]'
      case 'audio': case 'localAudio': return zh ? '[音频]' : '[Audio]'
      default: return zh ? '[原生输入]' : '[Native input]'
    }
  }).filter(Boolean).join(' ')
}
export function goalOf(value: unknown, nativeId: string): NativeGoal | null {
  if (!record(value)) throw new Error('The source returned an invalid native Goal.')
  if (value.goal === null || value.goal === undefined) return null
  const goal = value.goal
  if (!record(goal) || goal.threadId !== nativeId || typeof goal.objective !== 'string' || !goalStates.has(goal.status)
    || typeof goal.tokensUsed !== 'number' || typeof goal.timeUsedSeconds !== 'number' || goal.tokenBudget != null && typeof goal.tokenBudget !== 'number') throw new Error('The source returned a Goal for an invalid native thread.')
  const revision = typeof goal.revision === 'number' && Number.isSafeInteger(goal.revision) && goal.revision >= 0 ? goal.revision : undefined
  const rawMaxRounds = goal.effectiveMaxGoalRounds ?? goal.maxGoalRounds
  const maxGoalRounds = typeof rawMaxRounds === 'number' && Number.isSafeInteger(rawMaxRounds) && rawMaxRounds >= 0 ? rawMaxRounds : null
  const roundsStarted = typeof goal.roundsStarted === 'number' && Number.isSafeInteger(goal.roundsStarted) && goal.roundsStarted >= 0 ? goal.roundsStarted : null
  const tokensEstimated = goal.tokensEstimated === true
  return {
    objective: goal.objective,
    status: goal.status as NativeGoalStatus,
    tokenBudget: goal.tokenBudget as number | null ?? null,
    tokensUsed: goal.tokensUsed,
    tokensEstimated,
    timeUsedSeconds: goal.timeUsedSeconds,
    roundsStarted,
    maxGoalRounds,
    ...(revision !== undefined ? { revision } : {}),
  }
}
export class RemoteNativeTasks {
  private snapshot: NativeTaskSnapshot = { current: true, capabilities: undefined, queue: undefined, goal: undefined, loading: false, error: null }
  private readonly listeners = new Set<() => void>()
  private readFlight: Promise<void> | undefined
  private readDirty = false
  private readonly assertAuthorization: () => void
  private readonly lifetime = new AbortController()
  private stopOwner: (() => void) | undefined
  constructor(readonly session: RemoteSourceSession, private readonly api: Pick<HhpiRemoteApi, 'nativeCall'>) {
    if (!session.nativeActions) throw new Error('The native operation owner is unavailable.')
    try { session.sourceDirectory(); this.assertAuthorization = session.nativeActions.captureAuthorization(session.sessionId) }
    catch (cause) { this.assertAuthorization = () => { throw cause }; this.invalidate(); return }
    this.stopOwner = session.nativeActions.subscribe(() => { if (!this.current()) this.invalidate() })
  }
  readonly getSnapshot = (): NativeTaskSnapshot => this.snapshot
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  current(): boolean { try { this.lifetime.signal.throwIfAborted(); this.assertAuthorization(); return true } catch { return false } }
  private invalidate(): void {
    if (!this.snapshot.current) return
    this.lifetime.abort(); this.stopOwner?.(); this.stopOwner = undefined
    this.snapshot = { current: false, capabilities: undefined, queue: undefined, goal: undefined, loading: false, error: null }
    for (const listener of this.listeners) listener()
  }
  private publish(patch: Partial<NativeTaskSnapshot>): void {
    if (!this.current()) { this.invalidate(); return }
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }
  private metadata(): SourceSession { this.assertAuthorization(); return this.session.metadata.getSnapshot() }
  private async read(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const metadata = this.metadata(), directory = this.session.sourceDirectory()
    if (!directory || !this.api.nativeCall) throw new Error('The native source reader is unavailable.')
    const lifetime = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    const capabilities = await boundedSourceRead(signal => directory.capabilities(signal), lifetime); this.assertAuthorization()
    if (capabilities.methods[method] !== 'read') throw new Error(capabilities.unavailable[method] ?? 'This source does not provide this native read.')
    const response = await boundedSourceRead(signal => {
      if (method === QUEUE_VIEW_METHOD || method.startsWith('thread/queue/')) this.assertSourceQueue()
      return this.api.nativeCall!({ sourceId: metadata.sourceId, method, params: { threadId: metadata.nativeId, ...params } }, signal)
    }, lifetime)
    this.assertAuthorization(); signal?.throwIfAborted()
    if (!response.ok) throw response.error
    if (response.value.status !== 'accepted') throw new Error(response.value.message)
    return response.value.result
  }
  private async readQueue(capabilities?: CodexCapabilities): Promise<{
    rows: readonly NativeQueueItem[]
    queuePaused?: boolean
    pauseReason?: string | null
    honestStatus?: string | null
    executorRevision?: number
    unverifiedItem?: UnverifiedQueueHead | null
  }> {
    this.assertSourceQueue()
    const resolvedCapabilities = capabilities ?? this.snapshot.capabilities ?? await boundedSourceRead(signal => this.session.sourceDirectory()?.capabilities(signal) ?? Promise.resolve(undefined), this.lifetime.signal)
    const rows: NativeQueueItem[] = [], cursors = new Set<string>()
    let cursor: string | null = null
    let queuePaused: boolean | undefined
    let pauseReason: string | null | undefined
    let honestStatus: string | null | undefined
    let executorRevision: number | undefined
    let unverifiedItem: UnverifiedQueueHead | null | undefined
    let firstPage = true
    do {
      const method = resolvedCapabilities?.methods[QUEUE_VIEW_METHOD] === 'read' ? QUEUE_VIEW_METHOD : 'thread/queue/list'
      const page = await this.read(method, { cursor, limit: 100 })
      if (!record(page) || !Array.isArray(page.data)) throw new Error('The source returned an invalid native queue page.')
      if (firstPage) {
        firstPage = false
        if (typeof page.queuePaused === 'boolean') queuePaused = page.queuePaused
        if (typeof page.pauseReason === 'string' || page.pauseReason === null) pauseReason = page.pauseReason
        if (typeof page.honestStatus === 'string' || page.honestStatus === null) honestStatus = page.honestStatus
        if (typeof page.executorRevision === 'number' && Number.isInteger(page.executorRevision)) executorRevision = page.executorRevision
        if (page.unverifiedItem === null) {
          unverifiedItem = null
        } else if (record(page.unverifiedItem) && typeof page.unverifiedItem.itemId === 'string' && page.unverifiedItem.itemId) {
          const rawPreview = typeof page.unverifiedItem.previewText === 'string' ? page.unverifiedItem.previewText : ''
          const cleanedPreview = stripRemoteImagesTag(rawPreview)
          unverifiedItem = {
            itemId: page.unverifiedItem.itemId,
            operationId: typeof page.unverifiedItem.operationId === 'string' ? page.unverifiedItem.operationId : '',
            version: typeof page.unverifiedItem.version === 'number' ? page.unverifiedItem.version : 0,
            previewText: cleanedPreview || (rawPreview !== cleanedPreview ? '[图片]' : ''),
            reason: typeof page.unverifiedItem.reason === 'string' ? page.unverifiedItem.reason : '',
          }
        }
      }
      rows.push(...page.data.map(nativeQueueItem))
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null
      if (cursor && cursors.has(cursor)) throw new Error('The native queue cursor did not advance.')
      if (cursor) cursors.add(cursor)
    } while (cursor)
    return {
      rows: Object.freeze(rows),
      ...(queuePaused !== undefined ? { queuePaused } : {}),
      ...(pauseReason !== undefined ? { pauseReason } : {}),
      ...(honestStatus !== undefined ? { honestStatus } : {}),
      ...(executorRevision !== undefined ? { executorRevision } : {}),
      ...(unverifiedItem !== undefined ? { unverifiedItem } : {}),
    }
  }
  /** Capability reads and current state only. Mount/reconnect never executes pending actions. */
  refresh = (): Promise<void> => {
    if (!this.current()) { this.invalidate(); return Promise.resolve() }
    if (this.readFlight) { this.readDirty = true; return this.readFlight }
    const work = (async () => {
      this.publish({ loading: true, error: null })
      try {
        do {
          this.readDirty = false
          const capabilities = await boundedSourceRead(signal => this.session.sourceDirectory()?.capabilities(signal) ?? Promise.resolve(undefined), this.lifetime.signal)
          this.assertAuthorization()
          if (!capabilities) throw new Error('Native task discovery is unavailable.')
          this.publish({ capabilities })
          const results = await Promise.allSettled([
            (this.metadata().capabilities?.queueOwner ?? 'source') === 'source' && (capabilities.methods['thread/queue/list'] === 'read' || capabilities.methods[QUEUE_VIEW_METHOD] === 'read') ? this.readQueue(capabilities) : Promise.resolve(undefined),
            capabilities.methods['thread/goal/get'] === 'read' ? this.read('thread/goal/get', {}).then(value => goalOf(value, this.metadata().nativeId)) : Promise.resolve(undefined),
          ])
          this.assertAuthorization()
          const errors: string[] = []
          const queue = results[0]!, goal = results[1]!
          if (queue.status === 'fulfilled') {
            if (queue.value) {
              this.publish({
                queue: queue.value.rows,
                ...(queue.value.queuePaused !== undefined ? { queuePaused: queue.value.queuePaused } : {}),
                ...(queue.value.pauseReason !== undefined ? { pauseReason: queue.value.pauseReason } : {}),
                ...(queue.value.honestStatus !== undefined ? { honestStatus: queue.value.honestStatus } : {}),
                ...(queue.value.executorRevision !== undefined ? { executorRevision: queue.value.executorRevision } : {}),
                ...(queue.value.unverifiedItem !== undefined ? { unverifiedItem: queue.value.unverifiedItem } : { unverifiedItem: null }),
              })
            } else {
              this.publish({ queue: undefined })
            }
          }
          else errors.push(queue.reason instanceof Error ? queue.reason.message : String(queue.reason))
          if (goal.status === 'fulfilled') this.publish({ goal: goal.value })
          else errors.push(goal.reason instanceof Error ? goal.reason.message : String(goal.reason))
          this.publish({ error: errors.length ? errors.join('；') : null })
        } while (this.readDirty && this.current())
      } catch (error) { if (this.current()) this.publish({ error: error instanceof Error ? error.message : String(error) }) }
      finally { if (this.current()) this.publish({ loading: false }) }
    })().finally(() => { if (this.readFlight === work) this.readFlight = undefined })
    this.readFlight = work
    return work
  }
  private assertSourceQueue(): void {
    if ((this.metadata().capabilities?.queueOwner ?? 'source') !== 'source') throw new Error('This session has no source-owned queue.')
  }
  private async mutate(intent: string, kind: 'queue' | 'goal', method: string, params: Record<string, unknown>): Promise<NativeActionRecord> {
    const metadata = this.metadata(), owner = this.session.nativeActions!
    if (kind === 'queue') this.assertSourceQueue()
    if (sourceIsOffline(metadata)) throw new Error('The source is offline. Your edits have been kept.')
    const capabilities = await this.session.sourceDirectory()?.capabilities(this.lifetime.signal); this.assertAuthorization()
    if (capabilities?.methods[method] !== 'write') throw new Error(capabilities?.unavailable[method] ?? 'This source does not support this action.')
    await owner.restore(); this.assertAuthorization()
    if (kind === 'queue') this.assertSourceQueue()
    const result = await owner.submit({ sessionId: metadata.id, intent, kind, newAttempt: true,
      request: { sourceId: metadata.sourceId, method, params: { threadId: metadata.nativeId, ...params } } })
    this.assertAuthorization()
    if (result.phase === 'accepted' || result.phase === 'rejected') await this.refresh()
    return result
  }
  async check(intent: string): Promise<NativeActionRecord | undefined> {
    this.assertAuthorization()
    const original = this.session.nativeActions!.get(this.session.sessionId, intent)
    if (original?.kind === 'queue') this.assertSourceQueue()
    const result = original?.phase === 'prepared' ? await this.session.nativeActions!.submit({ sessionId: this.session.sessionId, intent, kind: original.kind, request: original.request })
      : await this.session.nativeActions!.recover(this.session.sessionId, intent)
    this.assertAuthorization()
    if (result?.phase === 'accepted' || result?.phase === 'rejected') await this.refresh()
    return result
  }
  async edit(original: NativeQueueItem, texts: readonly string[]): Promise<NativeActionRecord> {
    const queueSnap = await this.readQueue()
    const queue = queueSnap.rows
    this.assertAuthorization()
    this.publish({ queue, ...(queueSnap.executorRevision !== undefined ? { executorRevision: queueSnap.executorRevision } : {}) })
    const current = queue.find(row => row.id === original.id)
    if (!current || current.clientUserMessageId !== original.clientUserMessageId) throw new Error('This exact item has started or left the native queue. Your edit is kept; it was not added again.')
    // P1 #3: NEVER stamp a freshly fetched server version onto an edit opened on an older version!
    if (original.version !== undefined && current.version !== undefined && current.version !== original.version) {
      throw new Error('The source changed this queued message. Your edit is kept; read the current item before replacing it.')
    }
    if (JSON.stringify(current.input) !== JSON.stringify(original.input)) throw new Error('The source changed this queued message. Your edit is kept; read the current item before replacing it.')
    if (texts.length !== queueTextBlocks(original).length) throw new Error('The original native input structure changed. Your edit has been kept.')
    let index = 0
    const input = original.input.map(part => part.type === 'text' && typeof part.text === 'string' && !isAttachedFileTextPart(part) ? { ...part, text: texts[index++]!, text_elements: [] } : part)
    const expectedVersion = original.version !== undefined ? original.version : current.version
    return this.mutate(queueIntent(original.id), 'queue', 'thread/queue/update', {
      queuedSubmissionId: original.id,
      input,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    })
  }
  remove(id: string): Promise<NativeActionRecord> {
    const current = this.snapshot.queue?.find(row => row.id === id)
    return this.mutate(queueIntent(id), 'queue', 'thread/queue/delete', {
      queuedSubmissionId: id,
      ...(current?.version !== undefined ? { expectedVersion: current.version } : {}),
    })
  }
  start(id: string): Promise<NativeActionRecord> {
    const current = this.snapshot.queue?.find(row => row.id === id)
    return this.mutate(queueIntent(id), 'queue', 'thread/queue/start', {
      queuedSubmissionId: id,
      ...(current?.version !== undefined ? { expectedVersion: current.version } : {}),
    })
  }
  pauseQueue(): Promise<NativeActionRecord> {
    return this.mutate('queue-pause', 'queue', 'hhpi/queue/pause', {
      ...(this.snapshot.executorRevision !== undefined ? { expectedRevision: this.snapshot.executorRevision } : {}),
    })
  }
  resumeQueue(expectedRevision?: number): Promise<NativeActionRecord> {
    const rev = expectedRevision ?? this.snapshot.executorRevision
    return this.mutate('queue-resume', 'queue', 'hhpi/queue/resume', {
      ...(rev !== undefined ? { expectedRevision: rev } : {}),
    })
  }
  resolveUnverified(itemId: string, expectedVersion: number, choice: 'resend_copy' | 'skip_and_continue'): Promise<NativeActionRecord> {
    return this.mutate(`queue-unverified:${itemId}`, 'queue', 'hhpi/queue/resolveUnverified', {
      itemId,
      expectedVersion,
      choice,
    })
  }
  async move(id: string, direction: -1 | 1): Promise<NativeActionRecord> {
    this.assertAuthorization()
    // P1 #3: Reorder strictly from the viewed snapshot (`this.snapshot.queue` + `this.snapshot.executorRevision`),
    // NEVER silently re-reading and stamping a fresh server revision onto a shifted neighbor!
    const queue = this.snapshot.queue
    if (!queue) throw new Error('Refresh the queue before reordering.')
    const index = queue.findIndex(row => row.id === id), target = index + direction
    if (index < 0 || target < 0 || target >= queue.length) throw new Error('This item cannot move in the current native queue.')
    const ids = queue.map(row => row.id); [ids[index], ids[target]] = [ids[target]!, ids[index]!]
    const expectedRevision = this.snapshot.executorRevision
    return this.mutate('queue-order', 'queue', 'thread/queue/reorder', {
      queuedSubmissionIds: ids,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    })
  }
  setGoal(objective: string, tokenBudget: number | null, status?: NativeGoalStatus): Promise<NativeActionRecord> {
    if (!objective.trim() || tokenBudget !== null && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) throw new Error('Enter a goal and a positive whole-number token budget, or leave the budget empty.')
    const expectedRevision = this.snapshot.goal?.revision
    return this.mutate('goal', 'goal', 'thread/goal/set', {
      objective: objective.trim(),
      tokenBudget,
      origin: 'user',
      ...(status ? { status } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    })
  }
  clearGoal(): Promise<NativeActionRecord> {
    const expectedRevision = this.snapshot.goal?.revision
    return this.mutate('goal', 'goal', 'thread/goal/clear', {
      origin: 'user',
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    })
  }
}
const controllers = new WeakMap<RemoteSourceSession['metadata'], RemoteNativeTasks>()
/** The same account/session controller is shared by the task tab and every Pane entry. */
export function remoteNativeTasks(session: RemoteSourceSession, api: Pick<HhpiRemoteApi, 'nativeCall'>): RemoteNativeTasks | undefined {
  if (!session.nativeActions) return undefined
  let controller = controllers.get(session.metadata)
  if (!controller?.current()) { controller = new RemoteNativeTasks(session, api); controllers.set(session.metadata, controller) }
  return controller
}
