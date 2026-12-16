/** Account-owned native intents survive Pane disposal without acquiring a new writer. */
import { QUEUED_STEER_METHOD, type CodexCall, type CodexCallResult } from '../remote/codex-access.ts'
import { codexMethods, type CodexMethod } from '../remote/codex-methods.ts'
import { randomId } from './random-id.ts'
import { RemoteOperationLedger, type OperationTransactions } from './remote-operation-ledger.ts'
import { nativeActionStoragePrefix, onSourceStorageClear, writeWithOptionalCacheReclaim, type SourceStorage } from './remote-storage.ts'
import { assertNativeActionTarget, claimNativeAction, confirmedNativeArchive, nativeActionKey, settleNativeAction,
  type NativeActionKind, type NativeActionRecord } from './remote-operation-contracts.ts'

export interface NativeActionTransport {
  call(request: CodexCall, sessionId: string): Promise<CodexCallResult>
  receipt(request: CodexCall, sessionId: string): Promise<CodexCallResult>
}
export interface NativeActionInput {
  sessionId: string
  intent: string
  kind: NativeActionKind
  request: CodexCall
  /** Only an explicit new user action can replace an already settled intent. */
  replaceSettled?: boolean
  newAttempt?: boolean
}
export interface NativeActionStore {
  getSnapshot(): readonly NativeActionRecord[]
  subscribe(listener: () => void): () => void
}
interface ActionPointer { version: 1; sessionId: string; intent: string }
interface OwnerOptions {
  createLedger?: (access: SourceStorage) => OperationTransactions
  operationId?: () => string
  now?: () => number
}
const EMPTY: readonly NativeActionRecord[] = Object.freeze([])
const phases = new Set(['prepared', 'dispatching', 'confirming', 'accepted', 'rejected'])
const settled = (record: NativeActionRecord): boolean => record.phase === 'accepted' || record.phase === 'rejected'
const normalize = (value: unknown): unknown => Array.isArray(value) ? value.map(normalize)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, normalize(item)])) : value
const payload = (record: { kind: NativeActionKind; request: CodexCall }): string => JSON.stringify(normalize([record.kind, record.request.sourceId, record.request.method, record.request.params]))
function decode(raw: string): NativeActionRecord {
  const record = JSON.parse(raw) as NativeActionRecord
  if (record.version !== 1 || typeof record.intent !== 'string' || !record.intent || !record.request?.operationId
    || !phases.has(record.phase) || !Number.isFinite(record.createdAt) || !Number.isFinite(record.updatedAt)) {
    throw new Error('The saved native action cannot be read. Nothing was sent.')
  }
  assertNativeActionTarget(record)
  return Object.freeze(record)
}

export class NativeActionOwner {
  private access: SourceStorage | undefined
  private ledger: OperationTransactions | undefined
  private readonly entries = new Map<string, NativeActionRecord>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly changes = new Set<() => void>()
  private readonly snapshots = new Map<string, readonly NativeActionRecord[]>()
  private readonly flights = new Map<string, Promise<NativeActionRecord>>()
  private readonly revocations = new Map<string, number>()
  private generation = 0
  private restoreRevision = 0
  private restoring: Promise<void> = Promise.resolve()
  private restoreError: unknown
  private disposed = false
  private stopRevocation: (() => void) | undefined
  private readonly stop: () => void
  constructor(private readonly transport: NativeActionTransport, private readonly options: OwnerOptions = {}) {
    const changed = (): void => { void this.restore().catch(() => {}) }
    if (typeof window === 'undefined') this.stop = () => {}
    else {
      window.addEventListener('storage', changed)
      this.stop = () => window.removeEventListener('storage', changed)
    }
  }
  setStorage(access: SourceStorage | undefined): void {
    if (this.disposed || access?.scope === this.access?.scope && access?.storage === this.access?.storage) return
    if (this.access || !access || this.generation > 0) ++this.generation
    this.stopRevocation?.()
    this.access = access
    this.ledger = access ? (this.options.createLedger?.(access) ?? new RemoteOperationLedger(access)) : undefined
    this.stopRevocation = access ? onSourceStorageClear(access.storage, () => this.setStorage(undefined)) : undefined
    this.entries.clear(); this.flights.clear(); this.revocations.clear(); this.restoreError = undefined
    this.publish()
    this.restoring = this.restore()
    void this.restoring.catch(() => {})
  }
  /** Local reconciliation only. No native dispatch or receipt query on mount or reconnect. */
  async restore(): Promise<void> {
    const access = this.access, ledger = this.ledger, generation = this.generation, revision = ++this.restoreRevision
    const revocations = new Map(this.revocations)
    if (!access || !ledger || this.disposed) return
    const prefix = nativeActionStoragePrefix(access.scope), restored = new Map<string, NativeActionRecord>()
    const work = (async () => {
      const pointers: Array<{ id: string; pointer: ActionPointer }> = []
      for (let index = 0; index < access.storage.length; index++) {
        const key = access.storage.key(index)
        if (!key?.startsWith(prefix)) continue
        const raw = access.storage.getItem(key)
        if (raw === null) continue
        // A bad index entry cannot invalidate other conversations in this account.
        let pointer: ActionPointer
        try { pointer = JSON.parse(raw) as ActionPointer } catch { continue }
        if (pointer?.version !== 1 || typeof pointer.sessionId !== 'string' || typeof pointer.intent !== 'string') continue
        const id = nativeActionKey(pointer.sessionId, pointer.intent)
        if (key !== prefix + encodeURIComponent(id)) continue
        pointers.push({ id, pointer })
      }
      for (const { id, pointer } of pointers) {
        let raw = await ledger.read(id)
        if (!this.current(generation) || revision !== this.restoreRevision) return
        const revoked = (): boolean => this.revocations.get(pointer.sessionId) !== revocations.get(pointer.sessionId)
        if (revoked()) continue
        if (raw === undefined) {
          // localStorage can outlive an aborted IndexedDB transaction. Recheck
          // under the writer lock: another tab may already have committed it.
          // Retire only a missing operation, so retrying its ID cannot replay it.
          raw = await ledger.transition(id, value => {
            this.assertCurrent(generation)
            return value ?? null
          }, () => {})
          if (!this.current(generation) || revision !== this.restoreRevision) return
          if (revoked()) continue
        }
        if (raw === null) {
          // Delete the pointer only after the tombstone is durable. Check
          // again in a serialized transition in case a new attempt won.
          raw = await ledger.transition(id, value => {
            this.assertCurrent(generation)
            return value ?? null
          }, value => {
            if (value === null && !revoked()) access.storage.removeItem(prefix + encodeURIComponent(id))
          })
        }
        if (raw === null || revoked()) continue
        let record: NativeActionRecord
        try { record = decode(raw) } catch { continue }
        if (record.sessionId !== pointer.sessionId || record.intent !== pointer.intent) continue
        const existing = this.entries.get(id)
        restored.set(id, existing && JSON.stringify(existing) === JSON.stringify(record) ? existing : record)
      }
      if (!this.current(generation) || revision !== this.restoreRevision) return
      this.entries.clear()
      for (const [id, record] of restored) {
        if (this.revocations.get(record.sessionId) === revocations.get(record.sessionId)) this.entries.set(id, record)
      }
      this.restoreError = undefined; this.publish()
    })().catch(error => {
      if (this.current(generation) && revision === this.restoreRevision) this.restoreError = error
      throw error
    })
    this.restoring = work
    return work
  }
  /** One owner-level notification after restore or one transaction settles. */
  subscribe(listener: () => void): () => void {
    this.changes.add(listener)
    return () => { this.changes.delete(listener) }
  }
  view(sessionId: string): NativeActionStore {
    return { getSnapshot: () => this.snapshots.get(sessionId) ?? EMPTY, subscribe: listener => {
      let listeners = this.listeners.get(sessionId)
      if (!listeners) { listeners = new Set(); this.listeners.set(sessionId, listeners) }
      listeners.add(listener)
      return () => { listeners.delete(listener); if (!listeners.size) this.listeners.delete(sessionId) }
    } }
  }
  get(sessionId: string, intent: string): NativeActionRecord | undefined { return this.entries.get(nativeActionKey(sessionId, intent)) }
  composer(sessionId: string, requestId: string): NativeActionRecord | undefined {
    const current = this.get(sessionId, `composer:${requestId}`)
    if (current) return current
    const legacy = this.get(sessionId, 'composer')
    return legacy?.request.operationId === requestId ? legacy : undefined
  }
  async abandon(sessionId: string, intent: string): Promise<void> {
    const access = this.access, ledger = this.ledger, assertCurrent = this.captureAuthorization(sessionId)
    if (!access || !ledger) return
    const id = nativeActionKey(sessionId, intent), original = this.get(sessionId, intent)
    if (!original) return
    const raw = await ledger.transition(id, value => {
      assertCurrent()
      if (!value) return null
      const record = decode(value)
      return record.request.operationId === original.request.operationId && ['prepared', 'confirming', 'rejected'].includes(record.phase) ? null : value
    }, value => this.mirror(access, id, value))
    assertCurrent()
    if (raw !== null) throw new Error('The native action has already advanced.')
    ++this.restoreRevision
    this.entries.delete(id); this.publish()
  }
  /** Pin account/source authorization while a caller resolves native input before admission. */
  captureAuthorization(sessionId: string): () => void {
    const generation = this.generation, revocation = this.revocations.get(sessionId) ?? 0
    const assert = (): void => this.assertTarget(generation, sessionId, revocation)
    assert()
    return assert
  }
  submit(input: NativeActionInput): Promise<NativeActionRecord> {
    const id = nativeActionKey(input.sessionId, input.intent)
    const active = this.flights.get(id)
    if (active) return active.then(record => {
      if (payload(record) !== payload(input)) throw new Error('This intent already has another native action. Confirm its original result first.')
      return record
    })
    const generation = this.generation
    const work = this.submitOnce(input, generation).finally(() => { if (this.flights.get(id) === work) this.flights.delete(id) })
    this.flights.set(id, work)
    return work
  }
  private async submitOnce(input: NativeActionInput, generation: number): Promise<NativeActionRecord> {
    const access = this.access, ledger = this.ledger
    const revocation = this.revocations.get(input.sessionId) ?? 0
    await this.restoring
    const assertTarget = (): void => this.assertTarget(generation, input.sessionId, revocation)
    assertTarget()
    if (!access || !ledger || this.restoreError) throw new Error('Native action storage is unavailable. Nothing was sent.')
    if (
      !input.intent.trim()
      || (
        codexMethods[input.request.method as CodexMethod] !== 'write'
        && input.request.method !== QUEUED_STEER_METHOD
        && input.request.method !== 'hhpi/queue/pause'
        && input.request.method !== 'hhpi/queue/resume'
        && input.request.method !== 'hhpi/queue/resolveUnverified'
        && input.request.method !== 'session/selectModel'
      )
    ) throw new Error('A native write and a stable user intent are required.')
    const now = this.options.now?.() ?? Date.now()
    const record: NativeActionRecord = { version: 1, sessionId: input.sessionId, intent: input.intent, kind: input.kind,
      request: JSON.parse(JSON.stringify({ ...input.request, operationId: input.request.operationId ?? this.options.operationId?.() ?? randomId() })) as NativeActionRecord['request'],
      phase: 'prepared', createdAt: now, updatedAt: now }
    assertNativeActionTarget(record)
    const id = nativeActionKey(record.sessionId, record.intent)
    const mirror = (value: string | null): void => this.mirror(access, id, value)
    const prepared = await ledger.transition(id, (raw, terminal) => {
      assertTarget()
      if (terminal && !(input.replaceSettled || input.newAttempt)) throw new Error('This native action was revoked. A newly authorized user action requires an explicit new attempt.')
      if (raw === undefined && !terminal && access.storage.getItem(nativeActionStoragePrefix(access.scope) + encodeURIComponent(id)) !== null) {
        throw new Error('The saved native action is unavailable. Nothing was sent.')
      }
      if (raw) {
        const previous = decode(raw)
        if (previous.sessionId !== input.sessionId || previous.intent !== input.intent) throw new Error('The saved native action belongs to another conversation.')
        if (!settled(previous) || !(input.replaceSettled || input.newAttempt)) {
          if (payload(previous) !== payload(record) || input.request.operationId && previous.request.operationId !== input.request.operationId) {
            throw new Error('This intent already has another native action. Confirm its original result before starting a new attempt.')
          }
          return raw
        }
        if (previous.request.operationId === record.request.operationId) throw new Error('A new attempt requires a new operation identity.')
        const archive = confirmedNativeArchive(previous)
        if (archive && record.kind === 'archive') return JSON.stringify({ ...record, previousAcceptedArchive: archive })
      }
      return JSON.stringify(record)
    }, mirror)
    assertTarget()
    if (!prepared) throw new Error('This native action was revoked. Nothing was sent.')
    this.accept(id, prepared, generation)
    let claimed = false
    const raw = await ledger.transition(id, (value, terminal) => {
      assertTarget()
      if (terminal || !value) return null
      const previous = decode(value), next = claimNativeAction(previous, this.options.now?.() ?? Date.now())
      claimed = !!next
      return next ? JSON.stringify(next) : value
    }, mirror)
    assertTarget()
    if (!raw) throw new Error('This native action was revoked. Nothing was sent.')
    const dispatched = this.accept(id, raw, generation)
    if (!claimed) return dispatched
    let response: CodexCallResult
    try { response = await this.transport.call(dispatched.request, dispatched.sessionId) }
    catch { response = { status: 'indeterminate', message: 'The native outcome is unknown. Check the original receipt; this action will not be resent.' } }
    return this.settle(id, dispatched, response, access, ledger, generation, revocation)
  }
  /** Explicit reconciliation queries the original immutable request, including operationId. */
  async recover(sessionId: string, intent: string): Promise<NativeActionRecord | undefined> {
    const access = this.access, ledger = this.ledger, generation = this.generation
    const revocation = this.revocations.get(sessionId) ?? 0
    await this.restoring
    this.assertTarget(generation, sessionId, revocation)
    if (!access || !ledger || this.restoreError) throw new Error('Native action storage is unavailable.')
    const id = nativeActionKey(sessionId, intent), raw = await ledger.read(id)
    this.assertTarget(generation, sessionId, revocation)
    if (!raw) return undefined
    const record = this.accept(id, raw, generation)
    if (record.phase === 'prepared' || settled(record)) return record
    let response: CodexCallResult
    try { response = await this.transport.receipt(record.request, record.sessionId) }
    catch { response = { status: 'indeterminate', message: 'The original native receipt is unavailable. The action remains unconfirmed and will not be resent.' } }
    return this.settle(id, record, response, access, ledger, generation, revocation)
  }
  /** Explicit source revocation is separate from a temporarily missing catalog row. */
  async revokeSession(sessionId: string): Promise<void> {
    const access = this.access, ledger = this.ledger
    // A target revocation must not discard another conversation's in-flight restore.
    // restore() checks each target against the captured revocation generation.
    this.revocations.set(sessionId, (this.revocations.get(sessionId) ?? 0) + 1)
    for (const [id, record] of this.entries) if (record.sessionId === sessionId) this.entries.delete(id)
    for (const id of this.flights.keys()) if ((JSON.parse(id) as string[])[1] === sessionId) this.flights.delete(id)
    this.publish()
    if (!access || !ledger) return
    const keys: Array<{ key: string; id: string }> = [], prefix = nativeActionStoragePrefix(access.scope)
    for (let index = 0; index < access.storage.length; index++) {
      const key = access.storage.key(index)
      if (!key?.startsWith(prefix)) continue
      const raw = access.storage.getItem(key)
      if (raw === null) continue
      try {
        const pointer = JSON.parse(raw) as Partial<ActionPointer> | null
        if (pointer && pointer.sessionId === sessionId && typeof pointer.intent === 'string') {
          keys.push({ key, id: nativeActionKey(sessionId, pointer.intent) })
        }
      } catch { /* Do not let one corrupt unrelated index key block session revocation. */ }
    }
    for (const { key } of keys) access.storage.removeItem(key)
    await Promise.all(keys.map(({ key, id }) => ledger.transition(id, () => null, () => access.storage.removeItem(key))))
  }
  private async settle(id: string, original: NativeActionRecord, response: CodexCallResult, access: SourceStorage, ledger: OperationTransactions, generation: number, revocation: number): Promise<NativeActionRecord> {
    this.assertTarget(generation, original.sessionId, revocation)
    const raw = await ledger.transition(id, (value, terminal) => {
      this.assertTarget(generation, original.sessionId, revocation)
      if (terminal || !value) return null
      const current = decode(value)
      // A delayed old read cannot overwrite a newer attempt or a terminal receipt.
      if (current.request.operationId !== original.request.operationId || settled(current)) return value
      return JSON.stringify(settleNativeAction(current, response, this.options.now?.() ?? Date.now()))
    }, value => this.mirror(access, id, value))
    this.assertTarget(generation, original.sessionId, revocation)
    if (!raw) { this.entries.delete(id); this.publish(); throw new Error('This native action was revoked.') }
    return this.accept(id, raw, generation)
  }
  private mirror(access: SourceStorage, id: string, raw: string | null): void {
    const prefix = nativeActionStoragePrefix(access.scope), key = prefix + encodeURIComponent(id)
    if (raw === null) { access.storage.removeItem(key); return }
    if (!access.storage.getItem(key)) {
      let count = 0
      for (let i = 0; i < access.storage.length; i++) if (access.storage.key(i)?.startsWith(prefix)) count++
      if (count >= 256) {
        // Retire an old settled composer entry to a payload-free tombstone.
        // Rechecking that ID after expiry cannot dispatch another native write.
        const oldest = [...this.entries.values()].filter(row => settled(row) && row.intent.startsWith('composer:'))
          .sort((a, b) => a.updatedAt - b.updatedAt).find(row => access.storage.getItem(prefix + encodeURIComponent(nativeActionKey(row.sessionId, row.intent))))
        if (!oldest) throw new Error('The saved native action index is full. Existing actions have been kept; nothing new was sent.')
        const expired = nativeActionKey(oldest.sessionId, oldest.intent)
        const expiredKey = prefix + encodeURIComponent(expired)
        access.storage.removeItem(expiredKey); this.entries.delete(expired)
        void this.ledger?.transition(expired, value => {
          if (!value) return null
          const record = decode(value)
          return record.request.operationId === oldest.request.operationId && settled(record) ? null : value
        }, value => { if (!value) access.storage.removeItem(expiredKey) }).catch(() => {})
      }
    }
    const record = decode(raw)
    const serialized = JSON.stringify({ version: 1, sessionId: record.sessionId, intent: record.intent } satisfies ActionPointer)
    writeWithOptionalCacheReclaim(access.storage, () => { access.storage.setItem(key, serialized) })
  }
  private accept(id: string, raw: string, generation: number): NativeActionRecord {
    this.assertCurrent(generation)
    ++this.restoreRevision
    const record = decode(raw)
    this.entries.set(id, record); this.publish(); return record
  }
  private current(generation: number): boolean { return !this.disposed && generation === this.generation }
  private assertCurrent(generation: number): void { if (!this.current(generation)) throw new Error('The authenticated native action scope changed. Its original action was not resent.') }
  private assertTarget(generation: number, sessionId: string, revocation: number): void {
    this.assertCurrent(generation)
    if ((this.revocations.get(sessionId) ?? 0) !== revocation) throw new Error('This source conversation was revoked. Its original action was not resent.')
  }
  private publish(): void {
    const sessions = new Set([...this.snapshots.keys(), ...this.listeners.keys(), ...[...this.entries.values()].map(record => record.sessionId)])
    for (const sessionId of sessions) {
      const prev = this.snapshots.get(sessionId) ?? EMPTY
      const records = [...this.entries.values()].filter(record => record.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt)
      const unchanged = prev.length === records.length && prev.every((item, idx) => item === records[idx])
      if (unchanged) continue
      this.snapshots.set(sessionId, records.length ? Object.freeze(records) : EMPTY)
      for (const listener of this.listeners.get(sessionId) ?? []) listener()
    }
    for (const listener of this.changes) listener()
  }
  dispose(): void {
    this.disposed = true; ++this.generation; this.stop(); this.stopRevocation?.(); this.entries.clear(); this.flights.clear(); this.publish(); this.listeners.clear(); this.changes.clear()
  }
}
export { NativeActionOwner as RemoteNativeActions }
