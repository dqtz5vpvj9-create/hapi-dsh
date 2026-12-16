/** Real HHPI Session/history/action owner; remote RPC and upload resolution are the only fixtures. */
import assert from 'node:assert/strict'
import { before, test, type TestContext } from 'node:test'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPromptContentPart } from '@deepseek-ai/dsh-api-session-controller/client'
import type { HhpiRemoteApi } from '../src/hhpi-api.ts'
import type { SourcePage, SourceSession, SourceEntry, SourceReceipt } from '../src/remote/protocol.ts'
import type { RemoteSourceSession } from '../src/client/remote-sessions.ts'
import type { RemotePaneSession } from '../src/client/remote-reading-session.ts'
import type { ConversationHistoryViewV1, HistoryViewSnapshotV1 } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SourceWorkspaceApi } from '../src/workspace/source-api.ts'
import { RemoteOutbox } from '../src/client/remote-outbox.ts'
import type { CodexCall, CodexCallResult } from '../src/remote/codex-access.ts'
import { RemoteSourceHistory } from '../src/client/remote-history.ts'
import { SourceDirectory, type SourceDirectories } from '../src/client/source-capabilities.ts'
import { NativeActionOwner } from '../src/client/remote-native-actions.ts'
import type { NativeQueueItem } from '../src/client/remote-native-task-state.ts'
import { BrowserStorage } from './fixtures/browser-storage.ts'
import { officialChat } from './official-conversation-fixture.ts'
import { nativeQuestionReply, questionItemId, sourceQuestionCallId } from '../src/shared/native-async-questions.ts'
import { sourceControlOperationId } from '../src/shared/source-operation-policy.ts'
import { memoryOperations } from './fixtures/operation-transactions.ts'
let Session: typeof RemoteSourceSession
let Pane: typeof RemotePaneSession
before(async () => {
  const root = resolve(import.meta.dirname, '..'), require = createRequire(import.meta.url)
  const output = await build({ stdin: { contents: `export { RemoteSourceSession } from './src/client/remote-sessions.ts'; export { RemotePaneSession } from './src/client/remote-reading-session.ts'`, resolveDir: root },
    alias: { '@deepseek-ai/dsh-api-session-controller/client': resolve(root, 'tests/fixtures/client-session-contract.ts') },
    external: ['@deepseek-ai/cordis'], bundle: true, platform: 'node', format: 'cjs', target: 'node24', write: false, logLevel: 'silent' })
  const module = { exports: {} as { RemoteSourceSession: typeof RemoteSourceSession; RemotePaneSession: typeof RemotePaneSession } }
  new Function('require', 'module', 'exports', output.outputFiles[0]!.text)(require, module, module.exports)
  Session = module.exports.RemoteSourceSession
  Pane = module.exports.RemotePaneSession
})
const queueInbox = (face: RemoteSourceSession) => face.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
const content: SessionPromptContentPart[] = [{ type: 'text', text: 'Use ' }, { type: 'reference', source: 'hhpi:codex:skill', ref: '/native/skill/SKILL.md', label: 'Review' }]
async function fixture(t: TestContext, call: (request: CodexCall) => Promise<CodexCallResult>, uploadInputs?: SourceWorkspaceApi['uploadInputs'], options: { queueOwner?: 'client' | 'none' | 'source'; imageDelivery?: 'remote-path'; operate?: HhpiRemoteApi['operate']; engine?: string; outbox?: RemoteOutbox; offline?: boolean; receipt?: (request: CodexCall) => Promise<CodexCallResult>; queuedSteer?: boolean; queuedStart?: boolean } = {}) {
  const engine = options.engine ?? 'codex'
  const session: SourceSession = { id: `hhpi:machine:source:${engine}:thread`, machineId: 'machine', sourceId: 'source', nativeId: 'thread', engine, title: 'Synthetic', cwd: '/native', updatedAt: 1,
    status: 'idle', activeTurnId: null, capabilities: { send: true, steer: true, cancel: true, approve: true, files: true, images: true, ...(options.queueOwner && { queueOwner: options.queueOwner }), ...(options.imageDelivery && { imageDelivery: options.imageDelivery }) }, codex: engine === 'codex' ? { model: 'fixture' } as SourceSession['codex'] : undefined, pendingRequests: [] }
  if (options.offline) session.status = 'offline'
  if (options.queuedSteer) { session.status = 'running'; session.activeTurnId = 'exact-active-turn' }
  let page: SourcePage = { session, epoch: 'epoch', version: 1, entries: [], before: null, after: null, hasBefore: false, hasAfter: false, context: [] }
  const history = new RemoteSourceHistory(session.id, { read: async () => page, async *changes() { throw new Error('No mounted reading view') } })
  let queue: readonly NativeQueueItem[] = []
  let queueReadError: Error | undefined
  const nativeReads: string[] = []
  const api = { read: async () => ({ ok: true, value: page }), operate: options.operate, async nativeCapabilities() { return { ok: true, value: { methods: { 'skills/list': 'read', 'thread/queue/add': 'write', 'thread/queue/list': 'read', 'thread/queue/update': 'write', 'thread/queue/delete': 'write', 'turn/steer': 'write' }, ...(options.queuedSteer ? { methods: { 'skills/list': 'read', 'thread/queue/add': 'write', 'thread/queue/list': 'read', 'thread/queue/update': 'write', 'thread/queue/delete': 'write', 'turn/steer': 'write', 'hhpi/queue/steer': 'write', 'hhpi/queue/list': 'read' } } : {}), ...(options.queuedStart ? { methods: { 'skills/list': 'read', 'thread/queue/add': 'write', 'thread/queue/list': 'read', 'thread/queue/update': 'write', 'thread/queue/delete': 'write', 'thread/queue/start': 'write' } } : {}), unavailable: {} } } },
    async nativeCall(request: CodexCall) {
      nativeReads.push(request.method)
      if ((request.method === 'thread/queue/list' || request.method === 'hhpi/queue/list') && queueReadError) throw queueReadError
      return { ok: true, value: { status: 'accepted', result: (request.method === 'thread/queue/list' || request.method === 'hhpi/queue/list') ? { data: queue, nextCursor: null } : { data: [{ skills: [{ name: 'review', path: '/native/skill/SKILL.md', enabled: true }] }] } } }
    } } as unknown as HhpiRemoteApi
  const directory = new SourceDirectory(api, 'source'), actions = new NativeActionOwner({ call, async receipt(request) { return options.receipt?.(request) ?? { status: 'indeterminate', message: 'Original still unknown' } } })
  actions.setStorage({ storage: new BrowserStorage(), scope: 'session-input' })
  const outbox = options.outbox ?? { view: () => ({ getSnapshot: () => [], subscribe: () => () => {} }), onRetire: () => () => {}, get: () => undefined,
    enqueue() { throw new Error('Structured input must never be prematurely admitted as ordinary text') } } as unknown as RemoteOutbox
  const face = new Session(session.id as SessionId, session, history, api, outbox, { forSession: () => directory } as unknown as SourceDirectories, actions, uploadInputs ? { uploadInputs } : undefined)
  t.after(() => { face.dispose(); history.dispose(); actions.dispose(); directory.dispose() })
  await face.ready
  const observe = async (rpcId: string, kind: 'user' | 'user-question-reply' = 'user') => {
    const seq = page.entries.length ? page.entries[0]!.event.seq + 1 : 0
    const event = { type: 'user/message', seq, time: 1000 + seq, surfaceOp: 'append', data: { id: `native-message-${rpcId}`, role: 'user', source: { kind, rpcId }, content: [{ type: 'text', text: 'Use Review' }] } } as unknown as SourceEntry['event']
    page = { ...page, entries: [{ type: 'event', event } as SourceEntry], before: seq, after: seq }
    await history.page({ around: seq }, new AbortController().signal)
  }
  const setQueue = async (rows: typeof queue) => {
    queue = rows
    const previous = face.metadata.getSnapshot()
    face.update({ ...previous, queueRevision: (previous.queueRevision ?? 0) + 1, updatedAt: previous.updatedAt + 1 })
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const setSource = (facts: Partial<SourceSession>, entries = page.entries) => {
    page = { ...page, version: page.version + 1, session: { ...page.session, ...facts }, entries,
      before: entries[0]?.event.seq ?? null, after: entries.at(-1)?.event.seq ?? null }
  }
  const refreshHead = () => history.page({}, new AbortController().signal, true)
  const live = async (facts: Partial<SourceSession>) => { setSource(facts); await refreshHead() }
  return { face, actions, observe, session, history, setQueue, nativeReads, setSource, refreshHead, live, entries: () => page.entries, failQueueReads(error: Error | undefined) { queueReadError = error } }
}

test('accepted Antigravity stop refreshes the source head when no live idle notification arrives', async t => {
  const f = await fixture(t, async () => { throw Error('Unexpected native write') }, undefined, { engine: 'antigravity' })
  const calls: string[] = []
  const api = { operate: async (op: { operationId: string; sessionId: string; turnId: string }) => {
    calls.push(op.turnId)
    return { ok: true, value: { sessionId: op.sessionId, operationId: op.operationId, status: 'accepted', message: 'Stopped' } }
  } } as unknown as HhpiRemoteApi
  const face = new Session(f.face.sessionId, f.session, f.history, api)
  t.after(() => face.dispose())
  await face.ready
  face.update({ ...f.session, status: 'running', activeTurnId: 'original-turn' })
  assert.equal(face.getSnapshot().running, true)
  assert.equal((await face.cancel()).ok, true)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['original-turn'])
  assert.equal(face.getSnapshot().running, false)
})

test('a Pi session displays the source-owned native queue', async t => {
  const f = await fixture(t, async () => { throw new Error('Reading the source queue must not write to it') }, undefined, { engine: 'pi' })
  await f.setQueue([{ id: 'pi-item', clientUserMessageId: 'pi-request', input: [{ type: 'text', text: 'Queued on Pi', text_elements: [] }] }])
  assert.equal(queueInbox(f.face)?.['next-turn'][0]?.source.rpcId, 'pi-request')
})

for (const engine of ['codex', 'opencode']) for (const offline of [false, true]) test(`${engine} capabilities ${offline ? 'stay lazy offline' : 'prewarm online without an action owner'}`, async t => {
  const f = await fixture(t, async () => { throw new Error('Capability discovery must not submit input') }, undefined, { engine })
  let reads = 0
  const directory = new SourceDirectory({ async nativeCapabilities() {
    reads++
    return { ok: true, value: { methods: { 'thread/queue/add': 'write' }, unavailable: {} } }
  } } as unknown as HhpiRemoteApi, f.session.sourceId)
  const metadata = { ...f.session, status: offline ? 'offline' as const : 'idle' as const }
  const face = new Session(f.face.sessionId, metadata, f.history, {} as HhpiRemoteApi, undefined,
    { forSession: () => directory } as unknown as SourceDirectories)
  t.after(() => { face.dispose(); directory.dispose() })
  assert.equal(reads, offline ? 0 : 1, 'online discovery begins during construction, without Send or a queue refresh')
  await face.ready
  await directory.capabilities()
  await directory.capabilities()
  assert.equal(reads, 1, 'later structured input reuses the same cached source capabilities')
})

test('structured admission never enters ordinary text outbox and cached exact native identity retires its echo', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'accepted', message: 'Queued' } })
  let accepted = 0, retired = 0
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'Use Review', content, attachments: [], onAccept: () => accepted++, onRetire: () => retired++ })
  // Source history may arrive before the native receipt; subscribeEntries must inspect current resident data.
  await f.observe(pending.requestId)
  assert.equal((await f.face.prompt(content, 'queue', undefined, pending.requestId)).ok, true)
  assert.equal(calls.length, 1); assert.equal(accepted, 1); assert.equal(retired, 1)
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
})

test('a failed file receipt resolver keeps attachments unaccepted and removes its unsent temporary echo', async t => {
  let writes = 0, accepted = 0, retired = 0
  const f = await fixture(t, async () => { writes++; return { status: 'accepted', message: 'Unexpected' } }, async () => { throw new Error('Source revoked the upload receipt') })
  const withFile = [...content, { type: 'file' as const, receiptId: '00000000-0000-4000-8000-000000000003' as never }]
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'Use Review', content: withFile, attachments: [], onAccept: () => accepted++, onRetire: () => retired++ })
  assert.equal((await f.face.prompt(withFile, 'queue', undefined, pending.requestId)).ok, false)
  assert.equal(writes, 0); assert.equal(accepted, 0); assert.equal(retired, 1)
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
})

test('unknown structured delivery remains visible until its exact source event arrives without settling the unknown receipt', async t => {
  let accepted = 0
  const f = await fixture(t, async () => { throw new Error('lost receipt') })
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'Use Review', content, attachments: [], onAccept: () => accepted++ })
  assert.equal((await f.face.prompt(content, 'queue', undefined, pending.requestId)).ok, false)
  assert.equal(accepted, 0); assert.equal(f.face.getSnapshot().pendingSubmissions.length, 1)
  await f.observe('unrelated-id')
  assert.equal(accepted, 0)
  await f.observe(pending.requestId)
  assert.equal(accepted, 1); assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
  assert.equal(f.actions.composer(f.face.sessionId, pending.requestId)?.phase, 'confirming', 'an exact transcript event retires its echo; it does not forge a native operation receipt')
})

test('the actual Session inspects small-byte inline images before native admission and keeps failed preparation unsent', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap')
  let writes = 0, inspected = 0
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async () => { inspected++; throw new Error('Local image decoder unavailable') } })
  t.after(() => { if (original) Object.defineProperty(globalThis, 'createImageBitmap', original); else Reflect.deleteProperty(globalThis, 'createImageBitmap') })
  const f = await fixture(t, async () => { writes++; return { status: 'accepted', message: 'Unexpected' } })
  const smallImage: SessionPromptContentPart[] = [...content, { type: 'image', mediaType: 'image/png', data: 'AQID' }]
  let accepted = 0
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'Use Review', content: smallImage, attachments: [], onAccept: () => accepted++ })
  assert.equal((await f.face.prompt(smallImage, 'queue', undefined, pending.requestId)).ok, false)
  assert.equal(inspected, 1); assert.equal(writes, 0); assert.equal(accepted, 0)
  assert.equal(f.face.projections.faceOf('hhpiPreparingImages').getSnapshot(), false)
})

test('online plain text shares native queue admission and confirmed identity with structured input', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'accepted', message: 'Queued' } })
  const plain: SessionPromptContentPart[] = [{ type: 'text', text: 'Ordinary text' }]
  let accepted = 0
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'Ordinary text', content: plain, attachments: [], onAccept: () => accepted++ })
  assert.equal(accepted, 0, 'native ownership must be confirmed before clearing the draft')
  assert.equal((await f.face.prompt(plain, 'queue', undefined, pending.requestId)).ok, true)
  assert.equal(accepted, 1)
  assert.equal(calls[0]?.method, 'thread/queue/add')
  assert.equal(calls[0]?.operationId, pending.requestId)
  assert.equal(calls[0]?.params?.clientUserMessageId, pending.requestId)
  assert.equal(f.actions.composer(f.session.id, pending.requestId)?.phase, 'accepted')
  assert.equal((await f.face.prompt(plain, 'queue', undefined, pending.requestId)).ok, true)
  assert.equal(calls.length, 1, 'rechecking accepted input is not another attempt')
  assert.equal((await f.face.prompt([{ type: 'text', text: 'Changed draft' }], 'queue', undefined, pending.requestId)).ok, false)
  assert.equal(calls.length, 1, 'a confirmed ID cannot clear or accept different text')
  assert.equal((await f.face.prompt(content, 'queue')).ok, true)
  assert.equal(calls.length, 2); assert.equal(calls[1]?.method, 'thread/queue/add')
})

for (const first of ['plain', 'structured'] as const) test(`uncertain ${first} input keeps its identity alongside a second independent submission`, async t => {
  const calls: CodexCall[] = [], receipts: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'indeterminate', message: 'Original still unknown' } }, undefined,
    { receipt: async request => { receipts.push(request); return { status: 'indeterminate', message: 'Original still unknown' } } })
  const plain: SessionPromptContentPart[] = [{ type: 'text', text: 'Ordinary text' }]
  const original = first === 'plain' ? plain : content, replacement = first === 'plain' ? content : plain
  const initial = f.face.beginSubmission({ mode: 'queue', text: first, content: original, attachments: [] })
  assert.equal((await f.face.prompt(original, 'queue', undefined, initial.requestId)).ok, false)
  let accepted = 0
  const next = f.face.beginSubmission({ mode: 'queue', text: 'Replacement', content: replacement, attachments: [], onAccept: () => accepted++ })
  assert.equal((await f.face.prompt(replacement, 'queue', undefined, next.requestId)).ok, false)
  assert.equal(calls.length, 2); assert.equal(accepted, 0); assert.equal(receipts.length, 0)
  assert.equal(f.actions.composer(f.session.id, initial.requestId)?.request.operationId, initial.requestId)
  assert.equal((await f.face.prompt(original, 'queue', undefined, initial.requestId)).ok, false)
  assert.deepEqual(receipts, [calls[0]], 'only the original immutable request is queried')
  assert.equal(calls.length, 2)
})

test('offline admitted plain text keeps its original outbox carrier after reconnect instead of also using native composer', async t => {
  const operations: string[] = [], native: CodexCall[] = [], accepted = Promise.withResolvers<void>()
  const outbox = new RemoteOutbox(async operation => { operations.push(operation.operationId); accepted.resolve(); return {
    operationId: operation.operationId, sessionId: operation.sessionId, status: 'accepted', message: 'Native queue accepted',
    ownerAdmission: { localId: operation.operationId, state: 'queued' },
  } })
  outbox.setStorage({ storage: new BrowserStorage(), scope: 'offline-text-carrier' })
  t.after(() => outbox.dispose())
  const f = await fixture(t, async request => { native.push(request); return { status: 'accepted', message: 'Unexpected second carrier' } }, undefined, { outbox, offline: true })
  outbox.acceptCatalog([f.session])
  const plain: SessionPromptContentPart[] = [{ type: 'text', text: 'Saved offline' }]
  let draftAccepted = 0
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'Saved offline', content: plain, attachments: [], onAccept: () => draftAccepted++ })
  assert.equal(draftAccepted, 1); assert.equal(outbox.get(pending.requestId)?.attempts, 0)
  assert.equal((await f.face.prompt(plain, 'queue', undefined, pending.requestId)).ok, true)
  assert.deepEqual(operations, []); assert.deepEqual(native, [])
  const online = { ...f.session, status: 'idle' as const }
  f.face.update(online); outbox.acceptCatalog([online])
  // Calling prompt again while the original ID is saved cannot open another carrier.
  assert.equal((await f.face.prompt(plain, 'queue', undefined, pending.requestId)).ok, true)
  await accepted.promise
  assert.deepEqual(operations, [pending.requestId]); assert.deepEqual(native, [])
  assert.equal(f.actions.composer(f.session.id, pending.requestId), undefined)
})

test('confirmed input stays in the native QueueDock through queue ownership and consumption without resending', async t => {
  let writes = 0
  const f = await fixture(t, async () => { writes++; return { status: 'accepted', message: 'Saved in native queue' } })
  let accepted = 0, retired = 0
  const plain: SessionPromptContentPart[] = [{ type: 'text', text: 'Manage this through native Queue' }]
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'Manage this through native Queue', content: plain, attachments: [],
    onAccept: () => accepted++, onRetire: () => retired++ })
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 1)
  assert.equal((await f.face.prompt(plain, 'queue', undefined, pending.requestId)).ok, true)
  assert.equal(accepted, 1); assert.equal(retired, 0)
  assert.equal(f.face.getSnapshot().pendingSubmissions[0]?.placement, 'queued')
  assert.equal(f.face.getSnapshot().pendingSubmissions[0]?.text, 'Manage this through native Queue')
  const queued = { id: 'original-native-queue-id', clientUserMessageId: pending.requestId, input: [{ type: 'text', text: 'Manage this through native Queue', text_elements: [] as never[] }] }
  await f.setQueue([queued])
  const inbox = queueInbox(f.face)
  assert.equal((inbox?.['next-turn'][0] as { id?: string } | undefined)?.id, queued.id)
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 1, 'the original dock deduplicates an exact queue rpcId while the fallback survives source handoff')
  const external = 'Edited by the native source owner'
  await f.setQueue([{ ...queued, input: [{ type: 'text', text: external, text_elements: [] }] }])
  assert.deepEqual(queueInbox(f.face)?.['next-turn'][0]?.content, [{ type: 'text', text: external }])
  assert.equal(f.face.getSnapshot().pendingSubmissions[0]?.text, external, 'handoff fallback follows a confirmed source edit')
  await f.setQueue([])
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 1, 'queue removal before the native body arrives is not a disappearing message')
  await f.observe('unrelated-id')
  assert.equal(retired, 0)
  await f.observe(pending.requestId)
  assert.equal(retired, 1); assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
  await f.setQueue([queued])
  assert.equal(queueInbox(f.face)?.['next-turn'].length, 0, 'a late stale queue read cannot duplicate the native message')
  assert.equal(writes, 1)
  assert.equal(f.actions.composer(f.session.id, pending.requestId)?.request.operationId, pending.requestId)
  assert.equal(f.actions.composer(f.session.id, pending.requestId)?.phase, 'accepted')
})

test('a restored native QueueDock uses the source originals without inventing local sends', async t => {
  const writes: CodexCall[] = []
  const f = await fixture(t, async request => { writes.push(request); return { status: 'accepted', message: 'Native accepted' } }, undefined, { queuedSteer: true })
  const image = { attachmentId: 'sha256:' + 'a'.repeat(64), bytes: 1000, width: 1216, height: 37686, mediaType: 'image/jpeg' } as never
  const input = [{ type: 'localImage', path: '/owned/page-1.webp', detail: 'original' }, { type: 'text', text: 'Between originals', text_elements: [] }, { type: 'localImage', path: '/owned/page-2.webp', detail: 'original' }]
  await f.setQueue([{ id: 'owned-queued', clientUserMessageId: 'owned-client', input, presentationContent: [{ type: 'image', attachment: image }, { type: 'text', text: 'Between originals' }, { type: 'image', attachment: image }] }])
  assert.deepEqual(queueInbox(f.face)?.['next-turn'][0]?.content.map(part => part.type), ['image', 'text', 'image'])
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
  assert.equal(writes.length, 0)
})

test('native input reaches the transcript before the first assistant token without retiring the pending copy early', async t => {
  const f = await fixture(t, async () => ({ status: 'accepted', message: 'Queued' }))
  const chat = officialChat()
  t.after(() => chat.close())
  chat.assembler.replaceWindow([], false); chat.assembler.activateTarget('chat'); chat.assembler.flush()
  const pane = new Pane(f.face, Promise.resolve({} as never), 'submitting-pane')
  t.after(() => pane.dispose())
  let state: HistoryViewSnapshotV1 = { revision: 1, phase: 'ready', failure: null, busy: false, hasBefore: false, hasAfter: false,
    headChanged: false, version: 'original-body-window', entries: [], correction: 'applied', correctionError: null }
  const listeners = new Set<() => void>()
  pane.attach({ reads: { get: () => chat.assembler.snapshot('chat') }, snapshot: { getSnapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } } } as unknown as ConversationHistoryViewV1)
  let accepted = 0, retired = 0
  const text = 'Keep this visible until the original native body publishes'
  const pending = pane.beginSubmission({ mode: 'queue', text, attachments: [], onAccept: () => accepted++, onRetire: () => retired++ })
  assert.equal((await pane.prompt([{ type: 'text', text }], 'queue', undefined, pending.requestId)).ok, true)
  assert.equal(accepted, 1)
  assert.notEqual(f.face.projections.faceOf('queueActions').getSnapshot()?.[pending.requestId]?.delivery, 'confirming')
  await f.observe('another-message')
  assert.equal(pane.getSnapshot().pendingSubmissions[0]?.placement, 'queued')
  await f.observe(pending.requestId)
  assert.equal(retired, 0)
  assert.equal(pane.getSnapshot().pendingSubmissions[0]?.placement, 'transcript')
  assert.equal(pane.getSnapshot().pendingSubmissions[0]?.text, text, 'canonical delivery is not an official Pane publication')
  state = { ...state, revision: 2, version: 'committed-native-body-window', entries: f.entries() }
  for (const listener of [...listeners]) listener()
  assert.equal(retired, 0, 'a reading-page entry without the official exact node payload cannot retire the dock')
  chat.assembler.replaceWindow(f.entries(), false); chat.assembler.flush()
  for (const listener of [...listeners]) listener()
  assert.equal(retired, 1)
  assert.equal(pane.getSnapshot().pendingSubmissions.length, 0)
})

test('a consumed native input refreshes the head before any assistant notification', async t => {
  const f = await fixture(t, async request => {
    const rpcId = request.params?.clientUserMessageId
    const event = { type: 'user/message', seq: 1, time: 1234, surfaceOp: 'append', data: {
      id: 'native-input', role: 'user', source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'first' }] } }
    f.setSource({ status: 'running', activeTurnId: 'live-turn' }, [{ type: 'event', event } as SourceEntry])
    return { status: 'accepted', message: 'accepted' }
  }, undefined, { queuedStart: true })
  const first = f.face.beginSubmission({ mode: 'queue', text: 'first', attachments: [] })
  assert.equal((await f.face.prompt([{ type: 'text', text: 'first' }], 'queue', undefined, first.requestId)).ok, true)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(f.face.getSnapshot().running, true)
  assert.equal(f.face.metadata.getSnapshot().activeTurnId, 'live-turn')
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
})

for (const state of ['running', 'completed', 'aborted'] as const) {
  test(`idle composer checks the latest native turn before starting its queued row: ${state}`, async t => {
    const writes: CodexCall[] = []
    const f = await fixture(t, async request => {
      writes.push(request)
      if (request.method === 'thread/queue/add') {
        const event = { type: 'turn/end', seq: 1, time: 1234, surfaceOp: 'append',
          data: { turn: 1, reason: state === 'completed' ? { kind: 'completed' } : { kind: 'aborted', reason: { kind: 'user' } } } }
        f.setSource(state === 'running' ? { status: 'running', activeTurnId: 'live-turn' } : { status: 'idle' },
          [{ type: 'event', event } as SourceEntry])
        await f.setQueue([{ id: 'second-row', clientUserMessageId: String(request.params?.clientUserMessageId),
          input: [{ type: 'text', text: 'second', text_elements: [] }] }])
      }
      return { status: 'accepted', message: 'accepted' }
    }, undefined, { queuedStart: true })
    const second = f.face.beginSubmission({ mode: 'queue', text: 'second', attachments: [] })
    assert.equal((await f.face.prompt([{ type: 'text', text: 'second' }], 'queue', undefined, second.requestId)).ok, true)
    assert.deepEqual(writes.map(x => x.method), state === 'aborted' ? ['thread/queue/add', 'thread/queue/start'] : ['thread/queue/add'])
    if (state === 'aborted') assert.equal(writes[1]?.params?.queuedSubmissionId, 'second-row')
  })
}

test('restored owner admission occupies one native queue row until the exact official body takes over', async t => {
  let writes = 0, nativeWrites = 0
  const outbox = new RemoteOutbox(async operation => {
    writes++
    return { sessionId: operation.sessionId, operationId: operation.operationId, status: 'accepted', message: 'Internal owner receipt',
      ownerAdmission: { localId: operation.operationId, state: 'queued' } }
  }, undefined, undefined, memoryOperations)
  t.after(() => outbox.dispose())
  outbox.setStorage({ storage: new BrowserStorage(), scope: 'restored-owner-delivery' })
  const image = { mediaType: 'image/png' as const, data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVwAAAABJRU5ErkJggg==' }
  const saved = { sessionId: 'hhpi:machine:source:codex:thread', operationId: 'previously-admitted-native-input', kind: 'send' as const, text: 'Keep the original text in native Queue', images: [image] }
  const f = await fixture(t, async () => { nativeWrites++; throw new Error('Restored input must never use another carrier') }, undefined, { outbox })
  outbox.acceptCatalog([f.session]); await outbox.admit(saved); outbox.start(saved.operationId)
  const view = outbox.view(saved.sessionId)
  await new Promise<void>(resolve => { const stop = view.subscribe(() => { if (outbox.get(saved.operationId)?.state === 'owner-accepted') { stop(); resolve() } }) })

  // Construct another real Session face from the same persisted owner receipt.
  const restored = await fixture(t, async () => { nativeWrites++; throw new Error('Restored input must never use another carrier') }, undefined, { outbox })
  const chat = officialChat(); t.after(() => chat.close())
  chat.assembler.replaceWindow([], false); chat.assembler.activateTarget('chat'); chat.assembler.flush()
  const pane = new Pane(restored.face, Promise.resolve({} as never), 'restored-delivery-pane'); t.after(() => pane.dispose())
  let state: HistoryViewSnapshotV1 = { revision: 1, phase: 'ready', failure: null, busy: false, hasBefore: false, hasAfter: false,
    headChanged: false, version: 'restored-body-window', entries: [], correction: 'applied', correctionError: null }
  const listeners = new Set<() => void>()
  pane.attach({ reads: { get: () => chat.assembler.snapshot('chat') }, snapshot: { getSnapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } } } as unknown as ConversationHistoryViewV1)
  assert.equal(pane.getSnapshot().pendingSubmissions[0]?.text, saved.text)
  assert.equal(pane.getSnapshot().pendingSubmissions[0]?.placement, 'queued')
  assert.deepEqual(pane.getSnapshot().pendingSubmissions[0]?.attachments, [{ type: 'image', value: { previewUrl: `data:${image.mediaType};base64,${image.data}` } }], 'a restored image keeps its actual retained bytes in the native pending row')
  const row = { id: 'native-owner-queue-id', clientUserMessageId: saved.operationId, input: [{ type: 'text', text: saved.text, text_elements: [] as never[] }] }
  await restored.setQueue([row])
  assert.equal(queueInbox(restored.face)?.['next-turn'][0]?.source.rpcId, saved.operationId)
  await restored.setQueue([])
  assert.equal(pane.getSnapshot().pendingSubmissions[0]?.text, saved.text)
  await restored.observe(saved.operationId)
  outbox.observe(saved.sessionId, restored.entries())
  assert.equal(pane.getSnapshot().pendingSubmissions[0]?.text, saved.text, 'receipt retirement cannot remove the only visible occurrence')
  state = { ...state, revision: 2, entries: restored.entries() }
  for (const listener of [...listeners]) listener()
  assert.equal(pane.getSnapshot().pendingSubmissions.length, 1, 'source page arrival is not official body publication')
  chat.assembler.replaceWindow(restored.entries(), false); chat.assembler.flush()
  for (const listener of [...listeners]) listener()
  assert.equal(pane.getSnapshot().pendingSubmissions.length, 0)
  assert.equal(queueInbox(restored.face)?.['next-turn'].length, 0)
  assert.equal(writes, 1); assert.equal(nativeWrites, 0)
})

test('restored consumed admission retires before the current committed window only in its confirmed source epoch', async t => {
  let writes = 0, lookups = 0, disconnected = true
  let proof: SourceReceipt['observed'] | undefined
  const saved = { sessionId: 'hhpi:machine:source:codex:thread', operationId: 'old-consumed-admission', kind: 'send' as const, text: 'Old already-consumed input' }
  const outbox = new RemoteOutbox(async operation => {
    writes++
    return { sessionId: operation.sessionId, operationId: operation.operationId, status: 'accepted', message: 'Owner receipt',
      ownerAdmission: { localId: operation.operationId, state: 'queued' } }
  }, async operation => {
    lookups++
    if (disconnected) throw new Error('Original receipt connection interrupted')
    return proof ? { sessionId: operation.sessionId, operationId: operation.operationId, status: 'accepted', message: 'Consumed', observed: proof } : null
  }, undefined, memoryOperations)
  t.after(() => outbox.dispose())
  outbox.setStorage({ storage: new BrowserStorage(), scope: 'old-consumed-admission' })
  const original = await fixture(t, async () => { throw new Error('No native submission is allowed') }, undefined, { outbox })
  outbox.acceptCatalog([original.session]); await outbox.admit(saved); outbox.start(saved.operationId)
  const delivery = outbox.view(saved.sessionId)
  await new Promise<void>(resolve => { const stop = delivery.subscribe(() => {
    if (outbox.get(saved.operationId)?.state === 'owner-accepted') { stop(); resolve() }
  }) })
  original.face.dispose()
  const restored = await fixture(t, async () => { throw new Error('Restoring must never replay input') }, undefined, { outbox })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(lookups, 1, 'reopening performs one coalesced read-only receipt check')
  assert.equal(restored.face.getSnapshot().pendingSubmissions[0]?.text, saved.text, 'unknown consumption retains the original pending content')
  await restored.observe('earlier-unrelated-input')
  await restored.observe('current-official-input')
  const feed = await restored.history.openView('old-admission-pane', { events: 100, bytes: 100000, nodes: 100 }, undefined,
    'old-admission-pane', { kind: 'around', seq: 1 })
  const chat = officialChat(); t.after(() => chat.close())
  chat.assembler.replaceWindow(feed.initial.entries, false); chat.assembler.activateTarget('chat'); chat.assembler.flush()
  assert.equal(feed.initial.entries[0]?.event.seq, 1)
  const pane = new Pane(restored.face, Promise.resolve({} as never), 'old-admission-pane'); t.after(() => pane.dispose())
  const state: HistoryViewSnapshotV1 = { revision: 1, phase: 'ready', failure: null, busy: false, hasBefore: false, hasAfter: false,
    headChanged: false, version: feed.initial.version, entries: feed.initial.entries, correction: 'applied', correctionError: null }
  const listeners = new Set<() => void>()
  pane.attach({ viewId: feed.viewId, reads: { get: () => chat.assembler.snapshot('chat') },
    snapshot: { getSnapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } } } as unknown as ConversationHistoryViewV1)
  disconnected = false; proof = { epoch: 'epoch', seq: 0 }
  restored.face.update({ ...restored.face.metadata.getSnapshot(), updatedAt: restored.face.metadata.getSnapshot().updatedAt + 1 })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(lookups, 2, 'the existing successful metadata refresh rechecks the original receipt after a disconnected lookup without reopening')
  assert.equal(pane.getSnapshot().pendingSubmissions.length, 1, 'an arrived body page and assembled nodes without official publication cannot retire the old item')
  proof = { epoch: 'different-epoch', seq: 0 }; await outbox.checkOwnerAdmission(saved.operationId)
  feed.publication!.accept(feed.initial.version)
  for (const listener of [...listeners]) listener()
  assert.equal(pane.getSnapshot().pendingSubmissions.length, 1, 'a position from another source epoch cannot settle the restored input')
  proof = { epoch: 'epoch', seq: 0 }; await outbox.checkOwnerAdmission(saved.operationId)
  assert.equal(pane.getSnapshot().pendingSubmissions.length, 0, 'the same source consumed this old item before the current official committed window')
  assert.equal(outbox.get(saved.operationId), undefined, 'the settled old receipt cannot resurrect on the next reopen')
  assert.equal(writes, 1, 'only the original admission dispatched input; all recovery checks were read-only')
})

test('native dock edit and remove mutate only the original source row and update the handoff fallback', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => {
    calls.push(request)
    if (request.method === 'thread/queue/update') await f.setQueue([{ ...row, input: request.params?.input as typeof row.input }])
    return { status: 'accepted', message: 'Native item updated' }
  })
  const original = 'Original queued input', edited = 'Edited original queued input'
  const pending = f.face.beginSubmission({ mode: 'queue', text: original, content: [{ type: 'text', text: original }], attachments: [] })
  await f.face.prompt([{ type: 'text', text: original }], 'queue', undefined, pending.requestId)
  const row = { id: 'native-item-edit-remove', clientUserMessageId: pending.requestId,
    input: [{ type: 'text', text: original, text_elements: [] as never[] }] }
  await f.setQueue([row])
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'steer' })).ok, false)
  assert.equal(calls.length, 1, 'queue/start is never substituted for running-turn steer')
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'edit', content: [{ type: 'text', text: edited }] })).ok, true)
  assert.deepEqual(calls[1]?.params, { threadId: 'thread', queuedSubmissionId: row.id, input: [{ type: 'text', text: edited, text_elements: [] }] })
  assert.equal(calls[1]?.method, 'thread/queue/update')
  assert.equal(f.face.getSnapshot().pendingSubmissions[0]?.text, edited)
  await f.setQueue([{ ...row, input: [{ type: 'text', text: edited, text_elements: [] }] }])
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'remove' })).ok, true)
  assert.equal(calls[2]?.method, 'thread/queue/delete')
  assert.deepEqual(calls[2]?.params, { threadId: 'thread', queuedSubmissionId: row.id })
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
  assert.equal(queueInbox(f.face)?.['next-turn'].length, 0, 'late queue reads cannot resurrect an explicitly removed original')
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 1)
})

test('native dock edits attachment text without dropping or flattening original native parts', async t => {
  const calls: CodexCall[] = []
  let sourceRow: NativeQueueItem
  const f = await fixture(t, async request => {
    calls.push(request)
    if (request.method === 'thread/queue/update') {
      sourceRow = { ...sourceRow, input: request.params!.input as NativeQueueItem['input'] }
      await f.setQueue([sourceRow])
    }
    return { status: 'accepted', message: 'Native item updated' }
  })
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'before', attachments: [
    { type: 'file', value: { attachmentId: 'original-file' as never, name: 'owned.txt', bytes: 12 } },
  ] })
  await f.face.prompt([{ type: 'text', text: 'before' }], 'queue', undefined, pending.requestId)
  const image = { type: 'localImage', path: '/source/original.png', detail: 'original' }
  const skill = { type: 'skill', name: 'Review', path: '/source/SKILL.md' }
  const mention = { type: 'mention', name: 'Original file', path: '/source/owned.txt' }
  sourceRow = { id: 'native-mixed', clientUserMessageId: pending.requestId,
    input: [image, { type: 'text', text: 'before', text_elements: [] }, skill, mention] }
  await f.setQueue([sourceRow])
  const availability = f.face.projections.faceOf('queueActions').getSnapshot()?.[sourceRow.id]
  assert.equal(availability?.edit, true, 'attachments do not blanket-disable native queue editing')
  assert.equal(availability?.editText, 'before', 'display labels are not editable native text')
  assert.equal((await f.face.updateQueue(sourceRow.id as never, { kind: 'edit', content: [{ type: 'text', text: 'after' }] })).ok, true)
  assert.deepEqual(calls.at(-1)?.params?.input, [image, { type: 'text', text: 'after', text_elements: [] }, skill, mention])
  assert.equal(calls.at(-1)?.params?.queuedSubmissionId, 'native-mixed')
  assert.equal(f.face.getSnapshot().pendingSubmissions[0]?.attachments[0]?.type, 'file')
  assert.equal((await f.face.updateQueue(sourceRow.id as never, { kind: 'remove' })).ok, true)
  assert.equal(calls.at(-1)?.method, 'thread/queue/delete')
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 1)
})

test('native dock edits image-only input by preserving the image and appending the new text', async t => {
  const calls: CodexCall[] = []
  const image = { type: 'localImage', path: '/source/original-only.png', detail: 'original' }
  let row: NativeQueueItem = { id: 'native-image-only', clientUserMessageId: 'original-image-client', input: [image] }
  const f = await fixture(t, async request => {
    calls.push(request)
    if (request.method === 'thread/queue/update') {
      row = { ...row, input: request.params!.input as NativeQueueItem['input'] }
      await f.setQueue([row])
    }
    return { status: 'accepted', message: 'Original image input updated' }
  })
  await f.setQueue([row])
  assert.equal(f.face.projections.faceOf('queueActions').getSnapshot()?.[row.id]?.edit, true)
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'edit', content: [{ type: 'text', text: 'Describe this image' }] })).ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.method, 'thread/queue/update')
  assert.deepEqual(calls[0]?.params, { threadId: 'thread', queuedSubmissionId: row.id,
    input: [image, { type: 'text', text: 'Describe this image', text_elements: [] }] })
  const expectedImageLabel = (globalThis.document?.documentElement.lang || 'zh').toLowerCase().startsWith('zh') ? '[图片]' : '[Image]'
  assert.deepEqual(queueInbox(f.face)?.['next-turn'][0]?.content, [{ type: 'text', text: expectedImageLabel }, { type: 'text', text: 'Describe this image' }])
})

for (const state of ['queued', 'rejected'] as const) test(`native dock dismisses a ${state} local delivery without a source queue write`, async t => {
  let nativeWrites = 0, deliveryWrites = 0
  const outbox = new RemoteOutbox(async operation => {
    deliveryWrites++
    return { sessionId: operation.sessionId, operationId: operation.operationId, status: 'rejected', message: 'Source rejected input' }
  }, undefined, undefined, memoryOperations)
  outbox.setStorage({ storage: new BrowserStorage(), scope: `dismiss-${state}` })
  t.after(() => outbox.dispose())
  const f = await fixture(t, async () => { nativeWrites++; throw new Error('Local dismissal must never write to the source') }, undefined, { outbox })
  const saved = { sessionId: f.session.id, operationId: `local-${state}`, kind: 'send' as const, text: 'Dismiss this local input' }
  outbox.acceptCatalog([f.session])
  await outbox.admit(saved)
  if (state === 'rejected') {
    const rejected = new Promise<void>(resolve => {
      const stop = outbox.view(saved.sessionId).subscribe(() => {
        if (outbox.get(saved.operationId)?.state === 'rejected') { stop(); resolve() }
      })
    })
    outbox.start(saved.operationId)
    await rejected
  }
  assert.equal(outbox.get(saved.operationId)?.state, state)
  assert.equal(f.face.getSnapshot().pendingSubmissions[0]?.requestId, saved.operationId)
  assert.equal(f.face.projections.faceOf('queueActions').getSnapshot()?.[saved.operationId]?.remove, true)
  assert.equal((await f.face.updateQueue(saved.operationId as never, { kind: 'remove' })).ok, true)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(outbox.get(saved.operationId), undefined)
  assert.equal(f.face.deliveries.getSnapshot().length, 0)
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
  assert.equal(f.face.projections.faceOf('queueActions').getSnapshot()?.[saved.operationId], undefined)
  assert.equal(nativeWrites, 0)
  assert.equal(deliveryWrites, state === 'rejected' ? 1 : 0)
})

test('source-owned queued steering uses original queue identity and keeps the native dock until exact body handoff', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => {
    calls.push(request)
    if (request.method === 'hhpi/queue/steer') await f.setQueue([{ ...row, hhpiDelivery: 'sending' } as unknown as NativeQueueItem])
    return { status: 'accepted', message: 'Native transfer accepted' }
  }, undefined, { queuedSteer: true })
  const pending = f.face.beginSubmission({ mode: 'queue', text: 'Steer original', attachments: [] })
  assert.equal(f.face.projections.faceOf('queueActions').getSnapshot()?.[pending.requestId]?.delivery, 'sending')
  await f.face.prompt([{ type: 'text', text: 'Steer original' }], 'queue', undefined, pending.requestId)
  const row = { id: 'native-steer-original', clientUserMessageId: pending.requestId, input: [{ type: 'text', text: 'Steer original', text_elements: [] }] }
  await f.setQueue([row])
  assert.equal(f.face.projections.faceOf('queueActions').getSnapshot()?.[row.id]?.steer, true)
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'steer' })).ok, true)
  assert.deepEqual(calls.at(-1)?.params, { threadId: 'thread', expectedTurnId: 'exact-active-turn', queuedSubmissionId: row.id,
    clientUserMessageId: pending.requestId, input: row.input })
  assert.equal(queueInbox(f.face)?.['next-turn'][0]?.id, row.id)
  assert.equal(f.face.projections.faceOf('queueActions').getSnapshot()?.[row.id]?.delivery, 'sending')
  assert.equal(f.face.projections.faceOf('queueActions').getSnapshot()?.[row.id]?.steer, false)
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'remove' })).ok, false, 'an in-flight transfer is not a second queue write')
  await f.observe(pending.requestId)
  assert.equal(queueInbox(f.face)?.['next-turn'].length, 0)
  assert.equal(f.face.getSnapshot().pendingSubmissions.length, 0)
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 1)
  assert.equal(calls.filter(call => call.method === 'hhpi/queue/steer').length, 1)
})

test('an original source transfer can continue its never-attempted step after the captured turn becomes idle', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'accepted', message: 'Original transfer continued' } }, undefined, { queuedSteer: true })
  const row = { id: 'resume-original-item', clientUserMessageId: 'original-client', input: [{ type: 'text', text: 'Original transfer input', text_elements: [] }],
    hhpiResumeOperationId: 'source-retained-transfer', hhpiResumeTurnId: 'original-captured-turn', hhpiTransferHeld: true }
  f.face.update({ ...f.face.metadata.getSnapshot(), status: 'idle', activeTurnId: null,
    capabilities: { ...f.face.metadata.getSnapshot().capabilities, steer: false } })
  await f.setQueue([row])
  assert.equal(f.face.getSnapshot().running, false)
  const actions = f.face.projections.faceOf('queueActions').getSnapshot()?.[row.id]
  assert.equal(actions?.steer, true)
  assert.equal(actions?.edit, false); assert.equal(actions?.remove, false)
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'steer' })).ok, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.params, { threadId: 'thread', queuedSubmissionId: row.id, expectedTurnId: 'original-captured-turn',
    clientUserMessageId: 'original-client', input: row.input, resumeOperationId: 'source-retained-transfer' })
})

test('a failed fresh queue read keeps confirmed text visible and prevents a stale write', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'accepted', message: 'Unexpected mutation' } })
  const row = { id: 'source-existing', clientUserMessageId: 'foreign-original-id', input: [{ type: 'text', text: 'Existing queue text', text_elements: [] as never[] }] }
  await f.setQueue([row])
  f.failQueueReads(new Error('Queue read transport interrupted'))
  const result = await f.face.updateQueue(row.id as never, { kind: 'remove' })
  assert.equal(result.ok, false)
  assert.equal(queueInbox(f.face)?.['next-turn'][0]?.id, row.id)
  assert.equal(calls.length, 0)
})

test('source queue reconstruction and reconnect only read and uncertain native removal is never retried', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'indeterminate', message: 'Original outcome unknown' } })
  const row = { id: 'source-owned-before-mount', clientUserMessageId: 'original-before-mount', input: [{ type: 'text', text: 'Already queued', text_elements: [] as never[] }] }
  await f.setQueue([row])
  f.face.update({ ...f.face.metadata.getSnapshot(), status: 'offline' })
  await f.setQueue([row])
  f.face.update({ ...f.face.metadata.getSnapshot(), status: 'idle' })
  await f.setQueue([row])
  assert.equal(calls.length, 0)
  assert.equal(queueInbox(f.face)?.['next-turn'][0]?.id, row.id)
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'remove' })).ok, false)
  assert.equal((await f.face.updateQueue(row.id as never, { kind: 'remove' })).ok, false)
  assert.equal(calls.length, 1)
  assert.equal(queueInbox(f.face)?.['next-turn'][0]?.id, row.id)
})

for (const settlement of ['remove', 'body'] as const) test(`same-draft unknown retry keeps one native identity through edit and ${settlement}`, async t => {
  const calls: CodexCall[] = [], receipts: CodexCall[] = []
  let queued: { id: string; clientUserMessageId: string; input: Array<{ type: string; text: string; text_elements: never[] }> }
  const f = await fixture(t, async request => {
    calls.push(request)
    if (request.method === 'thread/queue/add') return { status: 'indeterminate', message: 'Original receipt lost' }
    if (request.method === 'thread/queue/update') {
      queued = { ...queued, input: request.params?.input as typeof queued.input }
      await f.setQueue([queued])
    }
    return { status: 'accepted', message: 'Original queue item changed' }
  }, undefined, { receipt: async request => { receipts.push(request); return { status: 'accepted', message: 'Original admission confirmed' } } })
  const chat = officialChat(), pane = new Pane(f.face, Promise.resolve({} as never), 'retrying-pane')
  t.after(() => { pane.dispose(); return chat.close() })
  chat.assembler.replaceWindow([], false); chat.assembler.activateTarget('chat'); chat.assembler.flush()
  let window: HistoryViewSnapshotV1 = { revision: 1, phase: 'ready', failure: null, busy: false, hasBefore: false, hasAfter: false,
    headChanged: false, version: 'before-retried-body', entries: [], correction: 'applied', correctionError: null }
  const listeners = new Set<() => void>()
  pane.attach({ reads: { get: () => chat.assembler.snapshot('chat') }, snapshot: { getSnapshot: () => window,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } } } as unknown as ConversationHistoryViewV1)
  const text = 'Same retained draft after an unknown send', prompt: SessionPromptContentPart[] = [{ type: 'text', text }]
  const accepted: string[] = [], retired: string[] = []
  const original = pane.beginSubmission({ mode: 'queue', text, content: prompt, attachments: [], onAccept: () => accepted.push('A'), onRetire: () => retired.push('A') })
  assert.equal((await pane.prompt(prompt, 'queue', undefined, original.requestId)).ok, false)
  assert.equal((await pane.prompt(prompt, 'queue', undefined, original.requestId)).ok, true)
  assert.deepEqual(accepted, ['A'])
  assert.deepEqual(receipts, [calls[0]], 'retry only checks the original immutable operation')
  assert.deepEqual(pane.getSnapshot().pendingSubmissions.map(item => item.requestId), [original.requestId], 'rechecking the same id keeps one row')
  queued = { id: 'native-original-after-unknown', clientUserMessageId: original.requestId, input: [{ type: 'text', text, text_elements: [] }] }
  await f.setQueue([queued])
  assert.equal(queueInbox(f.face)?.['next-turn'].length, 1)
  assert.equal(queueInbox(f.face)?.['next-turn'][0]?.source.kind === 'user' && 'rpcId' in queueInbox(f.face)!['next-turn'][0]!.source
    ? (queueInbox(f.face)!['next-turn'][0]!.source as { rpcId: string }).rpcId : undefined, original.requestId)
  assert.deepEqual(pane.getSnapshot().pendingSubmissions.map(item => item.requestId), [original.requestId], 'the native source row deduplicates every local retry')
  assert.equal((await pane.prompt(prompt, 'queue', undefined, original.requestId)).ok, true)
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 1, 'rechecking the same handle preserves its original identity')
  const edited = 'Edited the one original native item'
  assert.equal((await pane.updateQueue(queued.id as never, { kind: 'edit', content: [{ type: 'text', text: edited }] })).ok, true)
  assert.equal(calls.at(-1)?.params?.queuedSubmissionId, queued.id)
  assert.equal(pane.getSnapshot().pendingSubmissions[0]?.text, edited)
  if (settlement === 'remove') {
    assert.equal((await pane.updateQueue(queued.id as never, { kind: 'remove' })).ok, true)
    assert.equal(calls.at(-1)?.params?.queuedSubmissionId, queued.id)
    assert.equal(queueInbox(f.face)?.['next-turn'].length, 0)
  } else {
    await f.setQueue([])
    await f.observe(original.requestId)
    assert.deepEqual(retired, [])
    assert.equal(pane.getSnapshot().pendingSubmissions[0]?.text, edited)
    window = { ...window, entries: f.entries(), revision: 2, version: 'retried-native-body-committed' }
    for (const listener of [...listeners]) listener()
    assert.deepEqual(retired, [], 'raw body delivery cannot retire a pending submission')
    chat.assembler.replaceWindow(f.entries(), false); chat.assembler.flush()
    for (const listener of [...listeners]) listener()
  }
  assert.deepEqual(retired, ['A'], 'the original removal/body settles the submitting callback exactly once')
  assert.deepEqual(pane.getSnapshot().pendingSubmissions, [])
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 1)
})


test('an interrupted idle source queue starts only by explicit native action and keeps images and the queued question reply', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'accepted', message: 'Original native queued turn started' } }, undefined, { queuedStart: true })
  const images = { id: 'original-images', clientUserMessageId: 'original-image-client', input: [{ type: 'image', url: 'data:image/png;base64,AQID', detail: 'original' }, { type: 'image', url: 'data:image/png;base64,BAUG', detail: 'original' }] }
  const reply = { id: 'original-reply', clientUserMessageId: 'hhpi-control:original-question', input: [{ type: 'text', text: '<send_user_message_question_reply>\n[{"questionItemId":"original-question","question":"Owned question","answer":"Owned answer"}]\n</send_user_message_question_reply>', text_elements: [] }] }
  await f.setQueue([images, reply])
  assert.equal(calls.length, 0, 'mount/reconnect and interrupted metadata do not resume native execution')
  const actions = f.face.projections.faceOf('queueActions').getSnapshot()!
  assert.equal(actions[images.id]?.start, true); assert.equal(actions[images.id]?.steer, false)
  assert.equal(actions[reply.id]?.edit, false, 'the typed question owner retains its native answer structure')
  assert.doesNotMatch(JSON.stringify(queueInbox(f.face)), /send_user_message_question_reply/)
  assert.match(JSON.stringify(queueInbox(f.face)), /Owned answer/)
  assert.equal((await f.face.updateQueue(images.id as never, { kind: 'start' })).ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.method, 'thread/queue/start')
  assert.deepEqual(calls[0]?.params, { threadId: 'thread', queuedSubmissionId: images.id })
  assert.deepEqual(queueInbox(f.face)?.['next-turn'].map(row => row.source.kind === 'user' && 'rpcId' in row.source ? row.source.rpcId : null), [images.clientUserMessageId, reply.clientUserMessageId])
  await f.setQueue([reply])
  assert.ok(queueInbox(f.face)?.['next-turn'].some(row => row.id === images.id), 'native removal cannot create a gap before the same client message body arrives')
  await f.observe(images.clientUserMessageId)
  assert.deepEqual(queueInbox(f.face)?.['next-turn'].map(row => row.id), [reply.id])
  f.face.update({ ...f.face.metadata.getSnapshot(), status: 'running', activeTurnId: 'new-native-turn' })
  await f.setQueue([reply])
  assert.equal(f.face.projections.faceOf('queueActions').getSnapshot()?.[reply.id]?.start, false)
  assert.equal((await f.face.updateQueue(reply.id as never, { kind: 'start' })).ok, false)
  assert.equal(calls.length, 1, 'a turn that started before click never receives an idle start')
  await f.observe(reply.clientUserMessageId, 'user-question-reply')
  assert.deepEqual(queueInbox(f.face)?.['next-turn'], [], 'the typed native question reply also hands off by its exact client ID')
})

test('unknown idle queue start is retained and an explicit retry or reconnect cannot dispatch it twice', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'indeterminate', message: 'Lost original start acknowledgement' } }, undefined, { queuedStart: true })
  const original = { id: 'original-stopped', clientUserMessageId: 'original-client', input: [{ type: 'text', text: 'Kept original', text_elements: [] }] }
  await f.setQueue([original])
  assert.equal((await f.face.updateQueue(original.id as never, { kind: 'start' })).ok, false)
  await f.setQueue([original])
  assert.equal((await f.face.updateQueue(original.id as never, { kind: 'start' })).ok, false)
  assert.equal(calls.length, 1)
  assert.equal(queueInbox(f.face)?.['next-turn'][0]?.id, original.id)
  await f.setQueue([])
  assert.equal((await f.face.updateQueue(original.id as never, { kind: 'start' })).ok, false)
  assert.equal(calls.length, 1, 'native consumption never causes an original item to be added or started again')
})


test('exact queued replies carry the official question Inbox identity while native pending survives cancellation and revisions', async t => {
  const calls: CodexCall[] = []
  const f = await fixture(t, async request => { calls.push(request); return { status: 'accepted', message: 'Unexpected source write' } }, undefined, { queuedStart: true })
  const question = { id: questionItemId('owned-question', 0), method: 'request_user_input_async', itemId: 'owned-question', turnId: 'interrupted-turn', params: { index: 0, question: { title: 'Owned native question' }, revision: 36 } }
  const callId = sourceQuestionCallId(question)
  const clientId = await sourceControlOperationId(f.face.sessionId, 'approve', callId)
  f.face.update({ ...f.face.metadata.getSnapshot(), pendingRequests: [question] })
  const row = { id: 'native-original-question-reply', clientUserMessageId: clientId, input: [{ type: 'text', text: nativeQuestionReply(question, { answers: [{ id: question.id, selected: [], custom: 'Owned queued answer' }] }), text_elements: [] }] }
  const active = () => f.face.projections.faceOf('userQuestions').getSnapshot()!.active
  const inboxSource = () => queueInbox(f.face)?.['next-turn'][0]?.source
  const until = async (read: () => boolean) => {
    if (read()) return
    await new Promise<void>((resolve, reject) => {
      const signal = AbortSignal.timeout(1000)
      const stop = f.face.projections.faceOf('inbox').subscribe(() => { if (read()) { stop(); signal.removeEventListener('abort', abort); resolve() } })
      const abort = () => { stop(); reject(new Error('Expected source Inbox projection did not arrive')) }
      signal.addEventListener('abort', abort, { once: true })
    })
  }
  assert.equal(active().length, 1)
  await f.setQueue([{ ...row, clientUserMessageId: 'another-client' }])
  await until(() => { const source = inboxSource(); return !!source && 'rpcId' in source && source.rpcId === 'another-client' })
  assert.equal(inboxSource()?.kind, 'user', 'same wrapper text with a different native rpcId cannot suppress this question')
  await f.setQueue([row])
  await until(() => inboxSource()?.kind === 'user-question-reply')
  assert.deepEqual(inboxSource(), { kind: 'user-question-reply', callId, outcome: 'answered', rpcId: clientId }, 'the original official consumer can match the typed queued reply')
  assert.equal(active().length, 1, 'HHPI does not hide/filter native pending; the official Inbox consumer owns card presentation')
  assert.equal(f.face.metadata.getSnapshot().pendingRequests.length, 1)
  assert.equal(queueInbox(f.face)?.['next-turn'][0]?.id, row.id)
  f.face.update({ ...f.face.metadata.getSnapshot(), pendingRequests: [{ ...question, params: { ...question.params, revision: 37 } }] })
  assert.notEqual(active()[0]!.callId, callId, 'the older admitted reply cannot match the new question revision')
  f.face.update({ ...f.face.metadata.getSnapshot(), pendingRequests: [question] })
  await f.setQueue([])
  await until(() => !inboxSource())
  assert.equal(active().length, 1, 'source-confirmed cancellation leaves the original question available to its official consumer')
  assert.equal(calls.length, 0, 'projection and cancellation reconciliation never send or resume anything')
})

test('native question presentation follows the accepted tail and is not revived by older reading pages', async t => {
  const question = { id: questionItemId('question-item', 0), method: 'request_user_input_async', itemId: 'question-item', turnId: 'turn-one', params: { index: 0, question: { title: 'Original question' }, revision: 36 } }
  const session: SourceSession = { id: 'hhpi:machine:source:codex:thread', machineId: 'machine', sourceId: 'source', nativeId: 'thread', engine: 'codex', title: 'Fixture', cwd: '/', updatedAt: 1,
    status: 'idle', activeTurnId: null, capabilities: { send: true, steer: true, cancel: true, approve: true, files: true }, codex: { model: 'fixture' } as SourceSession['codex'], pendingRequests: [question] }
  const user = (seq: number, turn: string, item: string) => ({ type: 'event', event: { type: 'user/message', seq, time: seq, data: {
    id: `codex:thread:${turn}:${item}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue' }] } } }) as SourceEntry
  const assistant = (seq: number) => ({ type: 'event', event: { type: 'assistant/message', seq, time: seq, data: {
    message: { id: 'codex:thread:turn-one:question-item', role: 'assistant', source: { kind: 'model' }, content: [] }, turn: 1, step: 1, stream: [] } } }) as SourceEntry
  let page: SourcePage = { session, epoch: 'epoch', version: 1, entries: [user(10, 'turn-one', 'user'), assistant(20)], before: 10, after: 20, hasBefore: true, hasAfter: false, context: [] }
  const history = new RemoteSourceHistory(session.id, { read: async () => page, async *changes() { throw new Error('No mounted reading view') } })
  const face = new Session(session.id as SessionId, session, history, {} as HhpiRemoteApi)
  t.after(() => { face.dispose(); history.dispose() })
  await face.ready
  assert.equal(face.questionPresentationHead().turnId, 'turn-one')
  assert.equal(face.questionPresentationHead().positions.get('question-item'), 20)
  assert.equal(face.questionPresentationHead().lastUserSeq, 10)
  page = { ...page, version: 2, entries: [user(30, 'turn-two', 'new-user')], before: 30, after: 30 }
  await history.page({ around: 30 }, new AbortController().signal)
  assert.equal(face.questionPresentationHead().turnId, 'turn-two')
  assert.equal(face.questionPresentationHead().lastUserSeq, 30)
  page = { ...page, entries: [assistant(20)], before: 20, after: 20 }
  await history.page({ around: 20 }, new AbortController().signal)
  assert.equal(face.questionPresentationHead().turnId, 'turn-two', 'reading an older page must not revive its question')
})

test('client queue edits and removes locally, retires each Enter acknowledgement, and gates the next send on fresh idle', async t => {
  const operations: import('../src/remote/protocol.ts').SourceOperation[] = []
  const options = { engine: 'antigravity', queueOwner: 'client' as const, imageDelivery: 'remote-path' as const, queuedSteer: true,
    operate: async (op: import('../src/remote/protocol.ts').SourceOperation) => {
      operations.push(op)
      f.setSource({ status: 'running', activeTurnId: operations.length === 1 ? 'native-turn-A' : 'native-turn-B' })
      return { ok: true as const, value: { status: 'accepted' as const, operationId: op.operationId, sessionId: op.sessionId, message: 'accepted' } }
    } }
  const f = await fixture(t, async () => assert.fail('unexpected native write'), async req => {
    assert.deepEqual(req.receiptIds, ['photo-receipt'])
    return { ok: true, value: { input: [{ type: 'localImage', path: '/source/upload/one photo.png' }] } }
  }, options)
  const send = async (text: string, image = false) => {
    const parts: SessionPromptContentPart[] = [{ type: 'text', text }]
    if (image) parts.push({ type: 'file', receiptId: 'photo-receipt' as never })
    const submission = f.face.beginSubmission({ mode: 'queue', text, attachments: [] })
    assert.equal((await f.face.prompt(parts, 'queue', undefined, submission.requestId)).ok, true)
    return submission.requestId
  }
  const first = await send('first'), photo = await send('describe', true), removed = await send('remove')
  assert.equal((await f.face.updateQueue(removed as never, { kind: 'remove' })).ok, true)
  assert.equal((await f.face.updateQueue(photo as never, { kind: 'edit', content: [{ type: 'text', text: 'edited' }] })).ok, true)
  f.face.update({ ...f.session, status: 'idle', activeTurnId: null })
  assert.deepEqual(operations, [], 'a catalog reconnect cannot dispatch')
  await f.live({ status: 'idle', activeTurnId: null })
  await f.refreshHead()
  f.face.update({ ...f.session, status: 'idle', activeTurnId: null })
  await f.refreshHead()
  assert.deepEqual(operations.map(op => op.operationId), [first])
  assert.deepEqual(queueInbox(f.face)?.['next-turn'].map(row => row.id), [photo])
  assert.deepEqual(f.face.getSnapshot().pendingSubmissions.map(row => row.requestId), [photo])
  assert.deepEqual(f.entries(), [], 'Enter acceptance does not invent a native history entry')
  await f.live({ status: 'idle', activeTurnId: null })
  assert.deepEqual(operations.map(op => [op.kind, op.text, op.images]), [['send', 'first', undefined], ['send', 'edited\n/source/upload/one photo.png', undefined]])
  assert.deepEqual(f.nativeReads, [])
  assert.deepEqual(operations.map(op => op.operationId), [first, photo])
  assert.deepEqual(queueInbox(f.face)?.['next-turn'], [])
  assert.deepEqual(f.face.getSnapshot().pendingSubmissions, [])
})

test('the same pre-Enter idle page cannot release a second terminal submission', async t => {
  const writes: string[] = []
  const f = await fixture(t, async () => assert.fail('unexpected native queue write'), undefined, {
    engine: 'antigravity', queueOwner: 'client', queuedSteer: true,
    operate: async op => {
      writes.push(op.text!)
      return { ok: true, value: { status: 'accepted', operationId: op.operationId, sessionId: op.sessionId, message: 'Enter acknowledged' } }
    },
  })
  for (const text of ['one', 'two']) await f.face.prompt([{ type: 'text', text }], 'queue')
  await f.live({ status: 'idle', activeTurnId: null })
  await f.refreshHead()
  await f.refreshHead()
  assert.deepEqual(writes, ['one'])
  assert.equal(queueInbox(f.face)?.['next-turn'].length, 1)
  await f.live({ status: 'idle', activeTurnId: null })
  assert.deepEqual(writes, ['one', 'two'], 'a newer confirmed idle also covers a short turn between observations')
  assert.deepEqual(f.nativeReads, [])
})

test('client steer interrupts the observed turn and waits for fresh idle before one priority send', async t => {
  const calls: import('../src/remote/protocol.ts').SourceOperation[] = []
  const f = await fixture(t, async () => assert.fail('unexpected native queue call'), undefined, { engine: 'pi', queueOwner: 'client', queuedSteer: true,
    operate: async op => {
      calls.push(op)
      if (op.kind === 'send') f.setSource({ status: 'running', activeTurnId: 'native-priority-turn' })
      return { ok: true, value: { status: 'accepted', operationId: op.operationId, sessionId: op.sessionId, message: 'ok' } }
    } })
  for (const text of ['first', 'priority']) await f.face.prompt([{ type: 'text', text }], 'queue')
  const id = queueInbox(f.face)!['next-turn'][1]!.id
  await f.face.updateQueue(id, { kind: 'steer' })
  assert.deepEqual(calls.map(op => [op.kind, op.turnId]), [['cancel', 'exact-active-turn']])
  await f.live({ status: 'waiting', pendingRequests: [{ id: 'approval', method: 'allow', params: {}, itemId: null, turnId: 'exact-active-turn' }] })
  assert.equal(calls.length, 1)
  await f.live({ status: 'idle', activeTurnId: null, pendingRequests: [] })
  await f.refreshHead()
  assert.deepEqual(calls.map(op => op.kind), ['cancel', 'send'])
  assert.equal(calls[1]?.operationId, id)
  assert.equal(calls[1]?.text, 'priority')
  assert.equal(f.face.metadata.getSnapshot().activeTurnId, 'native-priority-turn')
  assert.equal(queueInbox(f.face)?.['next-turn'].length, 1)
  assert.deepEqual(f.nativeReads, [])
})

test('client-owned idle image waits for upload resolution and native Enter acknowledgement before accepting the draft', async t => {
  const upload = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>(), dispatched = Promise.withResolvers<void>()
  const ops: import('../src/remote/protocol.ts').SourceOperation[] = []
  const f = await fixture(t, async () => assert.fail('unexpected native queue call'), async () => {
    await upload.promise
    return { ok: true, value: { input: [{ type: 'localImage', path: '/remote/preview.png' }] } }
  }, { engine: 'pi', queueOwner: 'client', imageDelivery: 'remote-path', operate: async op => {
    ops.push(op); dispatched.resolve(); await ack.promise
    return { ok: true, value: { operationId: op.operationId, sessionId: op.sessionId, status: 'accepted', message: 'acknowledged' } }
  } })
  let accepted = 0, retired = 0
  const submission = f.face.beginSubmission({ mode: 'queue', text: '', attachments: [{ type: 'image', value: { previewUrl: 'blob:fixture' } }],
    onAccept: () => accepted++, onRetire: () => retired++ })
  const pending = f.face.prompt([{ type: 'file', receiptId: 'image-receipt' as never }], 'queue', undefined, submission.requestId)
  await Promise.resolve()
  assert.equal(ops.length, 0)
  upload.resolve(); await dispatched.promise
  await f.observe('native-history-id')
  assert.equal(accepted, 0)
  assert.equal(retired, 0)
  assert.equal(f.face.getSnapshot().pendingSubmissions[0]?.requestId, submission.requestId)
  ack.resolve()
  assert.equal((await pending).ok, true)
  assert.deepEqual(ops, [{ sessionId: f.session.id, operationId: submission.requestId, kind: 'send', text: '/remote/preview.png' }])
  assert.equal(accepted, 1)
  assert.equal(retired, 1)
  assert.deepEqual(f.face.getSnapshot().pendingSubmissions, [])
  assert.deepEqual(queueInbox(f.face)?.['next-turn'], [])
  assert.deepEqual(f.nativeReads, [])
})

test('terminal session keeps the refused draft without claiming that it may have been dispatched', async t => {
  const f = await fixture(t, async () => assert.fail('unexpected queue operation'), undefined, {
    engine: 'antigravity', queueOwner: 'client', queuedSteer: true,
    operate: async op => ({ ok: true, value: { status: 'rejected', operationId: op.operationId,
      sessionId: op.sessionId, retryable: true, message: 'terminal busy' } }),
  })
  await f.live({ status: 'idle', activeTurnId: null })
  const reply = await f.face.prompt([{ type: 'text', text: 'keep me' }], 'queue')
  assert.equal(reply.ok, false)
  if (!reply.ok) assert.equal((reply.error.details as { outcome?: string }).outcome, 'rejected')
  assert.equal(queueInbox(f.face)?.['next-turn'].length, 1)
})

test('a local queue start distinguishes a retained refusal from a lost Enter receipt', async t => {
  const sent: string[] = []
  const f = await fixture(t, async () => assert.fail('unexpected native queue operation'), undefined, {
    engine: 'antigravity', queueOwner: 'client', queuedSteer: true,
    operate: async op => {
      sent.push(op.operationId)
      return { ok: true, value: { operationId: op.operationId, sessionId: op.sessionId, message: 'private source context',
        ...(sent.length <= 2 ? { status: 'rejected' as const, retryable: true as const } : { status: 'indeterminate' as const }) } }
    },
  })
  await f.live({ status: 'idle', activeTurnId: null })
  const current = () => queueInbox(f.face)!['next-turn'][0]!
  assert.equal((await f.face.prompt([{ type: 'text', text: 'keep me' }], 'queue')).ok, false)
  const first = current()
  assert.equal((await f.face.updateQueue(first.id as never, { kind: 'start' })).ok, true)
  assert.equal(f.face.controlStatus.getSnapshot(), 'Queue item retained before dispatch')
  assert.deepEqual(current().content, first.content)
  assert.notEqual(current().id, first.id)
  assert.equal(sent.length, 2)
  assert.equal((await f.face.updateQueue(current().id as never, { kind: 'edit', content: [{ type: 'text', text: 'edited' }] })).ok, true)
  assert.equal(f.face.controlStatus.getSnapshot(), null)
  const uncertain = await f.face.updateQueue(current().id as never, { kind: 'start' })
  assert.equal(uncertain.ok, false)
  if (!uncertain.ok) assert.equal((uncertain.error.details as { outcome?: string }).outcome, 'indeterminate')
  await f.live({ status: 'idle', activeTurnId: null })
  assert.equal((await f.face.updateQueue(current().id as never, { kind: 'start' })).ok, false)
  assert.equal(sent.length, 3)
})
