/** Real history owner/feed recovery; only authenticated source IO is controlled. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { recoverableSourceRead } from '../src/client/remote-read-recovery.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { RemoteSourceHistory, type RemoteHistoryTransport } from '../src/client/remote-history.ts'
import type { SourceChanges, SourceChangesRequest, SourceEntry, SourcePage, SourceSession } from '../src/remote/protocol.ts'

const session: SourceSession = { id: 'hhpi:machine:source:codex:thread', machineId: 'machine', sourceId: 'source', engine: 'codex', nativeId: 'thread',
  title: 'Synthetic recovery', cwd: '/synthetic', updatedAt: 1, status: 'idle', activeTurnId: null, pendingRequests: [],
  capabilities: { send: true, steer: false, cancel: false, approve: false, files: false } }
const budget = { events: 5000, bytes: 12 * 1024 * 1024, nodes: 2000 }
function entry(seq: number, text = `body-${seq}`): SourceEntry { return { type: 'event', event: { type: 'user/message', seq: SessionSeq(seq), time: 1, surfaceOp: 'append',
  data: { id: MessageId(`message-${seq}`), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } } } }
function page(version = 1): SourcePage { return { session, epoch: 'epoch', version, entries: [entry(version)], before: version, after: version,
  hasBefore: false, hasAfter: false, context: [] } }
const unavailable = (): RemoteError<'hhpi/source'> => new RemoteError('hhpi/source', 'Source temporarily unavailable', { sourceCode: 'TARGET_UNAVAILABLE', outcome: 'rejected' })
async function turn(): Promise<void> { await new Promise<void>(resolve => setImmediate(resolve)) }
async function* idle(_request: SourceChangesRequest, signal?: AbortSignal): AsyncIterable<SourceChanges> {
  if (signal?.aborted) return
  await new Promise<void>(resolve => { signal?.addEventListener('abort', () => resolve(), { once: true }) })
}

test('opening survives transient source failure and resumes without reopening the Pane', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0, settled = false
  const owner = new RemoteSourceHistory(session.id, { read: async () => { if (++reads < 3) throw unavailable(); return page() }, changes: idle })
  t.after(() => owner.dispose())
  const opened = owner.openView('pane', budget).then(value => { settled = true; return value })
  await turn()
  assert.equal(settled, false)
  t.mock.timers.tick(10_000); await turn()
  assert.equal(settled, false)
  t.mock.timers.tick(10_000)
  const feed = await opened
  assert.equal(reads, 3)
  assert.equal(feed.initial.entries[0]?.event.seq, 1)
})

test('closing the final pending opener cancels recovery without cancelling a surviving opener', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  const owner = new RemoteSourceHistory(session.id, { read: async () => { ++reads; throw unavailable() }, changes: idle })
  t.after(() => owner.dispose())
  const a = new AbortController(), b = new AbortController()
  const first = owner.prepare(a.signal), second = owner.prepare(b.signal)
  const rejectedA = assert.rejects(first, { name: 'AbortError' }), rejectedB = assert.rejects(second, { name: 'AbortError' })
  await turn(); a.abort(); await rejectedA
  t.mock.timers.tick(10_000); await turn()
  assert.equal(reads, 2, 'one surviving opener keeps the shared read recoverable')
  b.abort(); await rejectedB; await turn()
  t.mock.timers.tick(60_000); await turn()
  assert.equal(reads, 2, 'no opener remains to own another source read')
})

test('a wrapped gateway carrier failure resumes live updates from the accepted source cursor', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests: SourceChangesRequest[] = [], update = Promise.withResolvers<void>()
  const transport: RemoteHistoryTransport = { read: async () => page(),
    async *changes(request, signal) {
      requests.push(request)
      if (requests.length === 1) throw new RemoteError('gateway/internal', 'HHPI source updates ended unexpectedly', {}, {
        cause: new RemoteStreamCarrierError('socket closed'),
      })
      await update.promise
      if (signal?.aborted) return
      yield { session, epoch: 'epoch', base: 1, version: 2, reset: false, upserts: [entry(2)], removed: [] }
      yield* idle(request, signal)
    } }
  const owner = new RemoteSourceHistory(session.id, transport)
  t.after(() => owner.dispose())
  const feed = await owner.openView('pane', budget), abort = new AbortController()
  const stream = feed.changes(feed.initial.version, abort.signal)[Symbol.asyncIterator](), next = stream.next()
  await turn(); t.mock.timers.tick(10_000); await turn()
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1], requests[0])
  update.resolve()
  const accepted = await next
  assert.deepEqual(accepted.value?.snapshot?.entries.map((value: SessionEventLikeEntry) => value.event.seq), [1, 2])
  abort.abort(); await stream.return?.()
})

test('a version gap rebaselines the existing reader and keeps permanent failures terminal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0, follows = 0
  const owner = new RemoteSourceHistory(session.id, { read: async () => page(++reads === 1 ? 1 : 3),
    async *changes(request, signal) {
      if (++follows === 1) yield { session, epoch: 'epoch', base: 2, version: 3, reset: false, upserts: [entry(3)], removed: [] }
      yield* idle(request, signal)
    } })
  t.after(() => owner.dispose())
  const feed = await owner.openView('pane', budget), abort = new AbortController()
  const stream = feed.changes(feed.initial.version, abort.signal)[Symbol.asyncIterator]()
  const recovered = await stream.next()
  assert.equal(recovered.value?.snapshot?.entries[0]?.event.seq, 3)
  assert.equal(owner.sourceVersion, 3)
  abort.abort(); await stream.return?.()

  const denied = new RemoteError('hhpi/source', 'This source is not authorized', { sourceCode: 'UNSUPPORTED', outcome: 'rejected' })
  const unavailableOwner = new RemoteSourceHistory(session.id, { read: async () => { throw denied }, changes: idle })
  t.after(() => unavailableOwner.dispose())
  await assert.rejects(unavailableOwner.prepare(), error => error === denied)
})


test('an unavailable foreground source exits its RPC budget and an explicit retry can open it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let online = false
  const owner = new RemoteSourceHistory(session.id, { read: async () => { if (!online) throw unavailable(); return page() }, changes: idle })
  t.after(() => owner.dispose())
  const failed = assert.rejects(owner.prepare(), error => error instanceof RemoteError && error.details?.sourceCode === 'TARGET_UNAVAILABLE' && error.message.includes('Source temporarily unavailable'))
  await turn(); t.mock.timers.tick(30_000); await failed
  assert.ok(owner.openError instanceof RemoteError)
  online = true
  assert.equal((await owner.openView('retry', budget)).initial.entries[0]?.event.seq, 1)
  assert.equal(owner.openError, undefined)
})

test('a source read that ignores cancellation cannot keep a foreground opener pending forever', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = Promise.withResolvers<SourcePage>()
  const owner = new RemoteSourceHistory(session.id, { read: () => stalled.promise, changes: idle })
  t.after(() => owner.dispose())
  const failed = assert.rejects(owner.prepare(), { code: 'TARGET_UNAVAILABLE' })
  await turn(); t.mock.timers.tick(30_000); await failed
  stalled.resolve(page()); await turn()
  assert.equal(owner.sourceVersion, 0, 'late timed-out transport results cannot become accepted history')
})

test('an authoritative target is readable while the disconnected source version stream is behind', async t => {
  let calls = 0
  const owner = new RemoteSourceHistory(session.id, { read: async () => page(++calls), changes: idle })
  t.after(() => owner.dispose())
  const feed = await owner.openView('pane', budget)
  const target = await feed.read({ kind: 'around', target: { key: 'message-2', seq: 2 as never } }, budget, new AbortController().signal)
  assert.equal(target.entries[0]?.event.seq, 2)
  assert.equal(owner.sourceVersion, 1, 'target navigation does not advance the shared stream or conceal its gap')
  feed.publication!.accept(target.version)
  assert.equal(owner.acceptedReadingPosition('pane', target.version, 2)?.seq, 2)
})

test('same-epoch replay expiry revalidates the whole retained interval without jumping to latest', async t => {
  const reset = Promise.withResolvers<SourceChanges>(), revalidated = Promise.withResolvers<void>()
  let version = 1, gap = false
  const owner = new RemoteSourceHistory(session.id, {
    read: async request => {
      const start = request.after !== undefined ? request.after + 1 : request.before !== undefined ? request.before - 160 : 840
      if (gap) revalidated.resolve()
      const entries = Array.from({ length: request.limit ?? 160 }, (_, offset) => entry(start + offset)).filter(value => !gap || value.event.seq !== 700)
      return { session, epoch: 'epoch', version, entries, before: start, after: entries.at(-1)!.event.seq, hasBefore: true, hasAfter: request.around !== undefined || request.after !== undefined, context: [] }
    },
    async *changes(request, signal) { yield await reset.promise; yield* idle(request, signal) },
  })
  t.after(() => owner.dispose())
  const feed = await owner.openView('pane', budget, undefined, 'pane', { kind: 'around', seq: 920 })
  const older = await feed.read({ kind: 'before', cursor: feed.initial.before! }, budget, new AbortController().signal)
  assert.equal(older.hasAfter, true)
  feed.publication!.accept(older.version)
  version = 2; gap = true
  const abort = new AbortController(), stream = feed.changes(older.version, abort.signal)[Symbol.asyncIterator](), next = stream.next()
  reset.resolve({ session, epoch: 'epoch', base: 1, version: 2, reset: true, upserts: [], removed: [] })
  await revalidated.promise
  const restored = await next
  const seqs = restored.value!.snapshot!.entries.map((value: SessionEventLikeEntry) => value.event.seq)
  assert.ok(seqs.includes(680)); assert.ok(seqs.includes(999))
  assert.ok(!seqs.includes(700), 'authoritative deletion in a missed journal range is respected')
  assert.ok(restored.value!.snapshot!.hasAfter, 'recovery remains in the historic interval')
  abort.abort(); await stream.return?.()
})


test('retained-range recovery extends the live revision already published during its read', async t => {
  const reset = Promise.withResolvers<void>(), recovering = Promise.withResolvers<void>()
  const live = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), later = Promise.withResolvers<void>()
  let version = 1, reads = 0
  const revised = entry(1, 'revision accepted during recovery')
  const owner = new RemoteSourceHistory(session.id, {
    read: async request => {
      ++reads
      const snapshot = { ...page(version), entries: [entry(1)], before: 1, after: 1, hasBefore: true }
      if (request.after !== undefined) { recovering.resolve(); await release.promise }
      return snapshot
    },
    async *changes(request, signal) {
      await reset.promise
      if (signal?.aborted) return
      yield { session, epoch: 'epoch', base: version, version: ++version, reset: true, upserts: [], removed: [] }
      await live.promise
      if (signal?.aborted) return
      yield { session, epoch: 'epoch', base: version, version: ++version, reset: false, upserts: [revised], removed: [] }
      await later.promise
      if (signal?.aborted) return
      yield { session, epoch: 'epoch', base: version, version: ++version, reset: false, upserts: [entry(2)], removed: [] }
      yield* idle(request, signal)
    },
  })
  const abort = new AbortController()
  t.after(() => { abort.abort(); release.resolve(); reset.resolve(); live.resolve(); later.resolve(); owner.dispose() })
  const feed = await owner.openView('same-mounted-pane', budget)
  feed.publication!.accept(feed.initial.version)
  const stream = feed.changes(feed.initial.version, abort.signal)[Symbol.asyncIterator]()
  const next = stream.next()
  reset.resolve(); await recovering.promise
  live.resolve()
  const updated = (await next).value!
  assert.equal(updated.snapshot!.entries[0], revised, 'live body is published before recovery finishes')
  assert.equal(updated.snapshot!.hasBefore, true)
  feed.publication!.accept(updated.version)
  const recovered = stream.next()
  release.resolve()
  const replacement = (await recovered).value!
  assert.equal(replacement.base, updated.version, 'recovery continues the current published chain, rather than its old start')
  assert.equal(replacement.snapshot!.entries[0], revised, 'the stale read is replayed through the accepted live revision')
  feed.publication!.accept(replacement.version)
  const following = stream.next()
  later.resolve()
  const appended = (await following).value!
  assert.equal(appended.base, replacement.version, 'the same reader continues its live subscription after recovery')
  assert.deepEqual(appended.snapshot!.entries.map((value: SessionEventLikeEntry) => value.event.seq), [1, 2])
  assert.equal(appended.snapshot!.entries[0], revised)
  assert.equal(reads, 2, 'one retained-range read recovers without another latest read or reconnect')
  abort.abort(); await stream.return?.()
})

test('carrier and transient gateway failures retry while explicit access denials stay terminal', () => {
  const carrier = new RemoteStreamCarrierError('socket closed')
  for (const error of [carrier, new Error('wrapped', { cause: carrier }), new Error('stream mux closed'),
    new Error('remote stream interrupted'), ...['HISTORY_UNAVAILABLE', 'gateway/unavailable', 'gateway/timeout'].map(code => Object.assign(new Error(), { code }))]) {
    assert.equal(recoverableSourceRead(error), true)
  }
  assert.equal(recoverableSourceRead(Object.assign(new Error('remote stream denied'), { code: 'remote-access/denied' })), false)
})

test('an inactive reader resumes after full snapshots exhaust the replay byte budget', async t => {
  const resume = Promise.withResolvers<void>(), drained = Promise.withResolvers<void>()
  const initial = entry(1, 'x'.repeat(2 * 1024 * 1024))
  const owner = new RemoteSourceHistory(session.id, { read: async () => ({ ...page(), entries: [initial] }),
    async *changes(request, signal) {
      await resume.promise
      for (let version = 2; version <= 24; ++version) {
        yield { session, epoch: 'epoch', base: version - 1, version, reset: false, upserts: [entry(version)], removed: [] }
      }
      drained.resolve(); yield* idle(request, signal)
    } })
  t.after(() => owner.dispose())
  const feed = await owner.openView('background', budget), signal = new AbortController().signal
  feed.publication!.accept(feed.initial.version)
  resume.resolve(); await drained.promise
  const stream = feed.changes(feed.initial.version, signal)[Symbol.asyncIterator]()
  let current = feed.initial.version, tail = 1
  while (tail < 24) {
    const delta = (await stream.next()).value!
    assert.equal(delta.base, current)
    if (tail === 1) assert.equal(delta.changes[0]!.kind, 'replace')
    feed.publication!.accept(delta.version)
    tail = delta.snapshot!.entries.at(-1)!.event.seq; current = delta.version
  }
  await stream.return?.()
})

test('discarded same-epoch navigation yields a publishable restored window', async t => {
  const owner = new RemoteSourceHistory(session.id, { read: async request => page(request.around ?? 1), changes: idle })
  t.after(() => owner.dispose())
  const feed = await owner.openView('pane', budget), signal = new AbortController().signal
  feed.publication!.accept(feed.initial.version)
  const moved = await feed.read({ kind: 'around', target: { key: 'later', seq: SessionSeq(4) } }, budget, signal)
  feed.publication!.discard(moved.version)
  const stream = feed.changes(moved.version, signal)[Symbol.asyncIterator]()
  const restored = (await stream.next()).value!
  assert.equal(restored.base, moved.version)
  assert.deepEqual(restored.snapshot!.entries, feed.initial.entries)
  feed.publication!.accept(restored.version)
  await stream.return?.()
})

test('return to latest reads the source even if its original opening page is still cached', async t => {
  let reads = 0
  const owner = new RemoteSourceHistory(session.id, { read: async request => {
    ++reads
    if (request.around !== undefined) return { ...page(), hasAfter: true }
    return page(reads)
  }, changes: idle })
  t.after(() => owner.dispose())
  const feed = await owner.openView('pane', budget), signal = new AbortController().signal
  await feed.read({ kind: 'around', target: { key: 'old', seq: SessionSeq(1) } }, budget, signal)
  const latest = await feed.read({ kind: 'latest' }, budget, signal)
  assert.equal(latest.entries.at(-1)?.event.seq, 3)
})

test('a long turn keeps a sparse dependency header while trimming its contiguous body', async t => {
  const header = { type: 'event', event: { type: 'turn/start', seq: 1, time: 0, data: { turn: 1 } } } as SourceEntry
  const owner = new RemoteSourceHistory(session.id, { read: async request => {
    const seqs = request.after === undefined ? [200, 201] : [202, 203]
    return { ...page(), entries: [header, ...seqs.map(seq => entry(seq))], context: [1],
      before: seqs[0]!, after: seqs[1]!, hasBefore: true, hasAfter: request.after === undefined }
  }, changes: idle }, { events: 4, bytes: 2048 })
  t.after(() => owner.dispose())
  const feed = await owner.openView('pane', budget)
  const snapshot = await feed.read({ kind: 'after', cursor: feed.initial.after! }, budget, new AbortController().signal)
  assert.deepEqual(snapshot.entries.map(row => row.event.seq), [1, 201, 202, 203])
  assert.deepEqual(JSON.parse(snapshot.before!), ['epoch', 201])
  feed.publication!.accept(snapshot.version)
})

test('a popped same-epoch candidate remains publishable while background recovery reads', async t => {
  const update = Promise.withResolvers<void>(), reset = Promise.withResolvers<void>()
  const recovering = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const owner = new RemoteSourceHistory(session.id, {
    read: async request => {
      if (request.after === undefined) return page()
      recovering.resolve(); await release.promise
      return { ...page(3), entries: [entry(1), entry(2)], before: 1, after: 2 }
    },
    async *changes(request, signal) {
      await update.promise
      yield { session, epoch: 'epoch', base: 1, version: 2, reset: false, upserts: [entry(2)], removed: [] }
      await reset.promise
      yield { session, epoch: 'epoch', base: 2, version: 3, reset: true, upserts: [], removed: [] }
      yield* idle(request, signal)
    },
  })
  t.after(() => { owner.dispose(); release.resolve() })
  const feed = await owner.openView('pane', budget)
  feed.publication!.accept(feed.initial.version)
  const stream = feed.changes(feed.initial.version, new AbortController().signal)[Symbol.asyncIterator]()
  update.resolve()
  const popped = (await stream.next()).value!
  reset.resolve(); await recovering.promise
  feed.publication!.accept(popped.version)
  release.resolve()
  assert.equal((await stream.next()).value!.base, popped.version)
  await stream.return?.()
})

test('another pane may keep a row trimmed out of the advancing pane', async t => {
  const owner = new RemoteSourceHistory(session.id, { read: async request => {
    const seqs = request.around !== undefined ? [1] : request.after !== undefined ? [5] : [1, 2, 3, 4]
    return { ...page(), entries: seqs.map(seq => entry(seq)), before: seqs[0]!, after: seqs.at(-1)!, hasAfter: seqs.at(-1)! < 5 }
  }, changes: idle }, { events: 4, bytes: 2048 })
  t.after(() => owner.dispose())
  const feed = await owner.openView('advancing', budget)
  feed.publication!.accept(feed.initial.version)
  const other = await owner.openView('historical', budget, undefined, 'historical', { kind: 'around', seq: 1 })
  other.publication!.accept(other.initial.version)
  const snapshot = await feed.read({ kind: 'after', cursor: feed.initial.after! }, budget, new AbortController().signal)
  feed.publication!.accept(snapshot.version)
  assert.deepEqual(snapshot.entries.map(row => row.event.seq), [3, 4, 5])
  assert.equal(owner.acceptedReadingPosition('historical', other.initial.version, 1)?.seq, 1)
  assert.equal(owner.retainedEvents, 4)
})
