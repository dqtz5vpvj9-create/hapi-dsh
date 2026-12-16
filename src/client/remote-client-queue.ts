import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SourceOperation, SourcePage, SourceReceipt, SourceSession } from '../remote/protocol.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import type { SourceQueueSnapshot } from './remote-native-queue.ts'
import type { NativeQueueItem, UnverifiedQueueHead } from './remote-native-task-state.ts'

type Payload = Pick<SourceOperation, 'images' | 'files'> & { text: string; paths: string[] }
interface Row extends Payload { id: string; state: 'queued' | 'unknown' | 'failed'; version: number }
type SourcePosition = Pick<SourcePage, 'epoch' | 'version'>
type QueueHead = SourceSession & { sourcePosition?: SourcePosition }
interface Journal { rows: Row[]; retired?: string[]; paused: boolean; start?: string; interruptTurn?: string; fence?: { id: string; busy: boolean; seenBusy?: boolean; createdAt?: number; before?: SourcePosition } }
export type ClientQueueAction = { kind: 'remove' | 'start' | 'steer' } | { kind: 'edit'; content: readonly { text: string }[]; version?: number }

/** Only emitted after the refused row is safely back in the editable journal. */
export class RetainedQueueRefusal extends Error {
  constructor(readonly rowId: string, message: string) { super(message) }
}

/** A sessionStorage journal is private to this tab and survives a pane remount. */
export class ClientQueueStorage {
  private readonly memory = new Map<string, Journal>()
  constructor(private scope?: string, private storage?: Storage) {}
  attach(scope: string, storage?: Storage) {
    this.scope = scope
    this.storage = storage
    if (storage) {
      for (const [id, state] of this.memory) storage.setItem(this.key(id), JSON.stringify(state))
      this.memory.clear()
    }
  }
  clearScope() {
    this.memory.clear()
    const prefix = 'hhpi:client-queue:v1:' + JSON.stringify([this.scope]).slice(0, -1) + ','
    for (let i = (this.storage?.length ?? 0) - 1; i >= 0; i--) {
      const key = this.storage!.key(i)
      if (key?.startsWith(prefix)) this.storage!.removeItem(key)
    }
  }
  private key(id: string) { return 'hhpi:client-queue:v1:' + JSON.stringify([this.scope, id]) }
  load(id: string): Journal {
    const saved = this.memory.get(id)
    if (saved) return structuredClone(saved)
    const raw = this.storage?.getItem(this.key(id))
    return raw ? JSON.parse(raw) : { rows: [], paused: false }
  }
  save(id: string, state: Journal) {
    if (!state.rows.length && !state.paused && !state.fence && !state.retired?.length) { this.clear(id); return }
    if (this.storage) this.storage.setItem(this.key(id), JSON.stringify(state))
    else this.memory.set(id, state)
  }
  clear(id: string) { this.storage?.removeItem(this.key(id)); this.memory.delete(id) }
}

const idle = (s: SourceSession) => !sourceIsOffline(s) && s.capabilities.queueOwner === 'client' && s.capabilities.send
  && s.status === 'idle' && !s.activeTurnId && !s.pendingRequests.length


export class RemoteClientQueue {
  private journal: Journal
  private live: QueueHead | undefined
  private activityRevision = 0
  private flight: Promise<void> | undefined
  private cancelling = false
  private disposed = false
  private listeners = new Set<() => void>()
  private taskState!: { queue: NativeQueueItem[]; queuePaused: boolean; unverifiedItem: UnverifiedQueueHead | null }
  constructor(private readonly id: string, private readonly storage: ClientQueueStorage, private readonly current: () => SourceSession,
    private readonly operate: (operation: SourceOperation) => Promise<SourceReceipt>, private readonly readHead: () => Promise<QueueHead>,
    private readonly publish: (value: SourceQueueSnapshot) => void, private readonly removed: (id: string, accepted?: boolean) => void) {
    this.journal = storage.load(id)
    this.emit()
  }
  readonly subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  readonly getSnapshot = () => this.taskState
  private commit(next: Journal) {
    if (this.disposed) throw new Error('The queue was released.')
    this.storage.save(this.id, next)
    this.journal = next
    this.emit()
  }
  private emit() {
    const actions: Record<string, SourceQueueSnapshot['actions'][string]> = {}
    const rows = this.journal.rows
    const unknown = this.flight ? undefined : rows.find(row => row.state === 'unknown')
    const inTransit = this.flight ? 'sending' as const : 'confirming' as const
    this.taskState = { queuePaused: this.journal.paused || !!unknown,
      unverifiedItem: unknown ? { itemId: unknown.id, operationId: unknown.id, version: unknown.version, previewText: unknown.text, reason: 'submission_unknown' } : null,
      queue: rows.map(row => ({
      id: row.id, clientUserMessageId: row.id, version: row.version, input: [{ type: 'text', text: row.text }, ...row.paths.map(path => ({ type: 'file', path, name: path }))],
      ...(row.state !== 'queued' ? { delivery: row.state === 'failed' ? 'failed' : inTransit } : {}),
    })) }
    const s = this.current()
    const messages = rows.map(row => {
      const pending = row.state === 'queued'
      const editable = row.state !== 'unknown'
      actions[row.id] = { edit: editable, remove: editable, steer: pending && !sourceIsOffline(s) && (s.status === 'running' || s.status === 'waiting') && s.capabilities.cancel && s.capabilities.steer && !s.pendingRequests.length,
        start: editable && idle(s) && !this.journal.fence, editText: row.text, ...(!editable && { delivery: inTransit }) }
      return { id: row.id as MessageId, role: 'user' as const, source: { kind: 'user' as const, rpcId: row.id as SessionRequestId },
        content: [{ type: 'text' as const, text: [row.text, ...row.paths].filter(Boolean).join('\n') }] }
    })
    const { unverifiedItem, queuePaused } = this.taskState
    this.publish({ actions, inbox: { 'next-turn': messages, 'next-step': [] },
      queueRecovery: unverifiedItem || queuePaused && rows.length && !this.flight && !this.cancelling
        ? { unverifiedItem, hasUnverified: !!unverifiedItem, queuePaused, pauseReason: unverifiedItem?.reason ?? null,
          honestStatus: null, evidenceUnreadable: false }
        : null })
    for (const fn of this.listeners) fn()
  }
  invalidate() {
    if (this.live) ++this.activityRevision
    this.live = undefined
    if (!this.disposed && this.journal.rows.length) this.emit()
  }
  get needsObservation() { return (!this.journal.paused || !!this.journal.start || this.cancelling) && this.journal.rows.some(row => row.state !== 'failed') }
  observeLive(s: QueueHead) {
    if (this.disposed) return
    const previous = this.live
    this.live = s
    const changed = !previous || previous.status !== s.status || previous.activeTurnId !== s.activeTurnId || previous.pendingRequests.length !== s.pendingRequests.length
    if (changed) ++this.activityRevision
    if (this.journal.interruptTurn && !this.cancelling && idle(s)) {
      const { interruptTurn: _, ...rest } = this.journal
      this.commit(rest)
    }
    const fence = this.journal.fence
    if (fence && !sourceIsOffline(s)) {
      // A concurrent source read can return exactly the pre-Enter idle page again.
      // Release once sourcePosition advances, or once we observed the turn running/waiting
      // and then returning to idle (covering cancelled turns with no transcript version bump).
      const position = s.sourcePosition
      const advanced = !fence.before || position && (position.epoch !== fence.before.epoch || position.version > fence.before.version)
      const staleFence = typeof fence.createdAt === 'number' && Date.now() - fence.createdAt > 8000
      if ((s.status === 'running' || s.status === 'waiting') && (!fence.busy || !fence.seenBusy)) {
        this.commit({ ...this.journal, fence: { ...fence, busy: true, seenBusy: true } })
      } else if (idle(s) && ((fence.busy && (advanced || fence.seenBusy)) || staleFence) && !this.journal.rows.some(r => r.id === fence.id && r.state === 'unknown')) {
        const { fence: _, ...rest } = this.journal
        this.commit(rest)
      }
    }
    if (this.journal.rows.length) {
      if (changed) this.emit()
      void this.drain().catch(() => {})
    }
  }
  private canDrain() {
    return !this.disposed && !this.cancelling && (!this.journal.paused || !!this.journal.start)
      && !this.journal.fence && !!this.live && idle(this.live) && idle(this.current())
  }
  private drain(): Promise<void> {
    if (this.flight) return this.flight
    if (!this.canDrain() || !this.journal.rows.some(row => row.state === 'queued')) return Promise.resolve()
    const revision = this.activityRevision
    // Read the current source directly. A repeated catalog, cached page, or reconnect
    // cannot establish idle, even if it wakes a controller with pending work.
    const work = this.readHead().then(async head => {
      if (revision !== this.activityRevision || !idle(head) || !this.canDrain()) return
      const row = this.journal.rows.find(r => r.state === 'queued' && (!this.journal.start || this.journal.start === r.id))
      if (!row) return
      const { start: _, ...rest } = this.journal
      // The write-ahead marker also covers a tab closing before the Enter receipt arrives.
      const fence = { id: row.id, busy: false, createdAt: Date.now(), ...(head.sourcePosition && { before: head.sourcePosition }) }
      this.commit({ ...rest, fence, rows: rest.rows.map(r => r === row ? { ...r, state: 'unknown' } : r) })
      let receipt: SourceReceipt
      try {
        receipt = await this.operate({ operationId: row.id, sessionId: this.id, kind: 'send', text: [row.text, ...row.paths].filter(Boolean).join('\n'),
          ...(row.images?.length ? { images: row.images } : {}), ...(row.files?.length ? { files: row.files } : {}) })
      } catch (error) {
        if ((error as { details?: { outcome?: string } } | null)?.details?.outcome !== 'rejected') throw error
        receipt = { operationId: row.id, sessionId: this.id, status: 'rejected', message: error instanceof Error ? error.message : 'The source rejected this submission.' }
      }
      if (this.disposed) return
      if (receipt.status === 'accepted' && !receipt.ownerAdmission) {
        // Enter was acknowledged. A later head read controls only the next item.
        this.live = undefined
        this.commit({ ...this.journal, rows: this.journal.rows.filter(r => r.id !== row.id), fence: { ...fence, busy: true } })
        this.removed(row.id, true)
        void this.readHead().then(head => {
          if (this.journal.fence?.id === row.id) this.observeLive(head)
        }).catch(() => { /* The next live observation can resume the queue. */ })
      } else {
        const state = receipt.status === 'rejected' ? 'failed' : 'unknown'
        const next: Journal = { ...this.journal, rows: this.journal.rows.map(r => r.id === row.id ? { ...r, state } : r) }
        if (state === 'failed') delete next.fence
        this.commit(next)
        if (state === 'failed' && receipt.retryable === true) throw new RetainedQueueRefusal(row.id, receipt.message)
        throw new Error(receipt.ownerAdmission ? 'The source has not confirmed the submission.' : receipt.message)
      }
    }).finally(() => {
      this.flight = undefined
      if (!this.disposed) this.emit()
      if (this.live && this.journal.fence?.busy) this.observeLive(this.live)
      else if (revision !== this.activityRevision && this.canDrain()) void this.drain().catch(() => {})
    })
    this.flight = work
    return work
  }
  async enqueue(id: string, payload: Payload, steer: boolean) {
    if (this.journal.retired?.includes(id)) throw new Error('The original uncertain submission cannot be replayed.')
    if (this.journal.rows.some(row => row.id === id)) {
      if (this.flight && this.journal.fence?.id === id) return this.flight
      throw new Error('This submission already belongs to the queue.')
    }
    if (!this.current().capabilities.send) throw new Error('This conversation is read-only.')
    const row: Row = { ...payload, id, state: 'queued', version: 0 }
    if (steer) this.assertSteer()
    this.commit({ ...this.journal, rows: [...this.journal.rows, row] })
    if (steer) return this.steer(id)
    if (this.flight || this.journal.paused || this.journal.fence) return
    try {
      if (!this.live && idle(this.current())) this.live = await this.readHead()
      await this.drain()
    } catch (error) {
      if (!this.disposed && this.journal.rows.some(r => r.id === id && r.state === 'queued')) {
        this.commit({ ...this.journal, rows: this.journal.rows.filter(r => r.id !== id) })
      }
      throw error
    }
  }
  private pendingUnknown() {
    return this.journal.rows.some(row => row.state === 'unknown' && row.id === this.journal.fence?.id)
  }
  private assertSteer(): string | undefined {
    const s = this.current()
    if (this.cancelling || this.journal.interruptTurn || this.pendingUnknown() || sourceIsOffline(s) || (s.status !== 'running' && s.status !== 'waiting') || s.pendingRequests.length || !s.capabilities.steer || !s.capabilities.cancel) throw new Error('There is no running turn available to interrupt.')
    return s.activeTurnId ?? undefined
  }
  private async steer(id: string) {
    const turnId = this.assertSteer()
    this.live = undefined
    const { rows, paused } = this.journal
    // Pause durably before cancel. A crash or an ambiguous cancel cannot start the priority item.
    this.cancelling = true
    try {
      const { start: _, ...rest } = this.journal
      this.commit({ ...rest, paused: true, interruptTurn: turnId ?? '__running__', rows: [rows.find(r => r.id === id)!, ...rows.filter(r => r.id !== id)] })
      const before = await this.readHead()
      if (this.disposed || sourceIsOffline(before) || before.pendingRequests.length || !before.capabilities.cancel || !before.capabilities.steer) {
        const { interruptTurn: _it, ...recovered } = this.journal
        if (!this.disposed) this.commit({ ...recovered, paused })
        throw new Error('The active turn changed. The queue is paused.')
      }
      // If the turn already finished while we checked, skip cancel and send the priority item immediately.
      if (before.status === 'idle') {
        this.live = before
        const { interruptTurn: _it, fence: _f, ...confirmed } = this.journal
        this.commit({ ...confirmed, paused, start: id })
      } else {
        const effectiveTurnId = before.activeTurnId ?? turnId
        const receipt = await this.operate({ sessionId: this.id, operationId: crypto.randomUUID(), kind: 'cancel', ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}) })
        if (receipt.status !== 'accepted') {
          const { interruptTurn: _it, ...recovered } = this.journal
          if (!this.disposed) this.commit({ ...recovered, paused })
          throw new Error(receipt.message)
        }
        const live = await this.readHead()
        this.live = live
        if (live.pendingRequests.length) throw new Error('The active turn changed. The queue is paused.')
        const { interruptTurn: completedTurn, fence: _f, ...confirmed } = this.journal
        this.commit({ ...confirmed, paused, start: id })
      }
    } finally { this.cancelling = false }
    await this.drain()
  }
  async resolveUnverified(id: string, version: number, choice: 'resend_copy' | 'skip_and_continue') {
    const row = this.journal.rows.find(row => row.id === id)
    if (this.flight || this.cancelling || !row || row.state !== 'unknown' || row.version !== version || this.journal.fence?.id !== id)
      throw new Error('The uncertain submission changed. Refresh before continuing.')
    const rows = this.journal.rows.flatMap(old => old !== row ? [old] : choice === 'resend_copy'
      ? [{ ...row, id: crypto.randomUUID(), state: 'queued' as const, version: 0 }] : [])
    const { fence: _, start: _start, interruptTurn: _turn, ...rest } = this.journal
    this.commit({ ...rest, rows, paused: false, retired: [...rest.retired ?? [], id] })
    this.removed(id)
    this.live = await this.readHead()
    await this.drain()
  }
  async pause(paused: boolean) {
    if (this.cancelling) throw new Error('Wait for the interrupt to finish.')
    const head = paused ? undefined : await this.readHead()
    if (head && this.journal.interruptTurn && !idle(head)) throw new Error('Wait for confirmation that the interrupted turn is idle.')
    const { start: _, ...rest } = this.journal
    if (!paused) delete rest.interruptTurn
    this.commit({ ...rest, paused })
    if (head) {
      this.observeLive(head)
      await this.drain()
    }
  }
  move(id: string, direction: -1 | 1) {
    const rows = [...this.journal.rows], i = rows.findIndex(r => r.id === id), j = i + direction
    if (this.cancelling || rows[i]?.state !== 'queued' || rows[j]?.state !== 'queued') throw new Error('This message cannot be moved.')
    const moved = rows[i]!
    rows[i] = rows[j]!
    rows[j] = moved
    this.commit({ ...this.journal, rows })
  }
  async update(id: string, action: ClientQueueAction) {
    const row = this.journal.rows.find(r => r.id === id)
    if (!row || row.state === 'unknown' || row.state === 'failed' && action.kind === 'steer' || this.cancelling) throw new Error('This message has already left the editable queue.')
    if (action.kind === 'steer') return this.steer(id)
    if (action.kind === 'start') {
      if (!idle(this.current())) throw new Error('Wait for the current turn to finish.')
      this.live = await this.readHead()
      if (!idle(this.live) || !this.journal.rows.includes(row)) throw new Error('The message or active turn changed.')
      // Explicit user Start on an idle session clears any stale fence or interruptTurn.
      const { fence: _f, interruptTurn: _it, ...cleanJournal } = this.journal
      // A refused draft is inert. Only an explicit retry gives it a fresh
      // operation identity (the previous ID is bound to the original payload).
      if (row.state === 'failed') {
        const retry = { ...row, state: 'queued' as const, id: crypto.randomUUID() }
        this.commit({ ...cleanJournal, start: retry.id, rows: cleanJournal.rows.map(r => r === row ? retry : r) })
        this.removed(id)
      } else this.commit({ ...cleanJournal, start: id })
      return this.drain()
    }
    if (action.kind === 'edit') {
      const text = action.content.map(part => part.text).join('')
      if ((!text.trim() && !row.paths.length) || action.version !== undefined && action.version !== row.version) throw new Error('The edit is empty or the message changed.')
      this.commit({ ...this.journal, rows: this.journal.rows.map(r => r === row ? { ...r, text, version: r.version + 1 } : r) })
    } else {
      const remaining = this.journal.rows.filter(r => r !== row)
      const next = { ...this.journal, rows: remaining, ...(remaining.length === 0 ? { paused: false } : {}) }
      if (next.start === id) delete next.start
      this.commit(next)
      this.removed(id)
    }
  }
  dispose() { this.disposed = true; this.listeners.clear() }
}
