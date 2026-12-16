/** Production task controller/operation owner; native RPC and source state are explicit fixtures. */
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { HhpiRemoteApi } from '../src/hhpi-api.ts'
import type { CodexCall, CodexCallResult } from '../src/remote/codex-access.ts'
import type { SourceSession } from '../src/remote/protocol.ts'
import type { RemoteSourceSession } from '../src/client/remote-sessions.ts'
import { NativeActionOwner } from '../src/client/remote-native-actions.ts'
import { SourceDirectory } from '../src/client/source-capabilities.ts'
import { RemoteNativeTasks, goalOf, remoteNativeTasks } from '../src/client/remote-native-task-state.ts'
import { BrowserStorage } from './fixtures/browser-storage.ts'
const metadata = { id: 'hhpi:machine:source:codex:thread', sourceId: 'source', nativeId: 'thread', engine: 'codex', status: 'idle', codex: { model: 'fixture' } } as SourceSession
const row = (id: string) => ({ id, clientUserMessageId: `client-${id}`, input: [{ type: 'text', text: 'Original', text_elements: [] }, { type: 'skill', name: 'review', path: '/skills/SKILL.md' }, { type: 'localImage', path: '/native/exact.png' }] })
function fixture(t: TestContext) {
  let rows = [row('first'), row('second')], goal: unknown = { threadId: 'thread', objective: 'Current goal', status: 'active', tokenBudget: 100, tokensUsed: 5, timeUsedSeconds: 2 }
  const reads: CodexCall[] = [], writes: CodexCall[] = [], receipts: CodexCall[] = []
  let write: (request: CodexCall) => Promise<CodexCallResult> = async () => ({ status: 'accepted', message: 'source accepted' })
  const api = { async nativeCapabilities() { return { ok: true, value: { methods: Object.fromEntries(['thread/queue/list', 'thread/goal/get', 'thread/queue/update', 'thread/queue/delete', 'thread/queue/start', 'thread/queue/reorder', 'thread/goal/set', 'thread/goal/clear'].map(method => [method, method.endsWith('/list') || method.endsWith('/get') ? 'read' : 'write'])), unavailable: {} } } },
    async nativeCall(request: CodexCall) { reads.push(request); return { ok: true, value: { status: 'accepted', result: request.method === 'thread/queue/list' ? { data: rows, nextCursor: null } : { goal } } } } } as unknown as HhpiRemoteApi
  const storage = new BrowserStorage(), directory = new SourceDirectory(api, 'source')
  const actions = new NativeActionOwner({ async call(request) { writes.push(request); return write(request) }, async receipt(request) { receipts.push(request); return { status: 'accepted', message: 'original receipt' } } })
  actions.setStorage({ storage, scope: 'tasks' })
  const session = { sessionId: metadata.id, metadata: { getSnapshot: () => metadata, subscribe: () => () => {} }, nativeActions: actions, sourceDirectory: () => directory } as unknown as RemoteSourceSession
  const controller = new RemoteNativeTasks(session, api)
  t.after(() => { actions.dispose(); directory.dispose() })
  return { controller, actions, session, api, reads, writes, receipts, storage, change: (next: typeof rows) => { rows = next }, setGoal: (next: unknown) => { goal = next }, onWrite: (next: typeof write) => { write = next } }
}

test('task refresh reads native queue and Goal without writing or replaying a restored action', async t => {
  const f = fixture(t)
  await f.controller.refresh()
  assert.deepEqual(f.controller.getSnapshot().queue?.map(row => row.id), ['first', 'second'])
  assert.deepEqual(f.controller.getSnapshot().goal, { objective: 'Current goal', status: 'active', tokenBudget: 100, tokensUsed: 5, tokensEstimated: false, timeUsedSeconds: 2, roundsStarted: null, maxGoalRounds: null })
  assert.equal(f.writes.length, 0); assert.equal(f.receipts.length, 0)
  assert.deepEqual(f.reads.filter(call => call.method === 'thread/queue/list').map(call => call.params?.limit), [100])
  assert.ok(f.reads.every(request => request.params?.threadId === 'thread' && request.sourceId === 'source'))
  assert.equal(remoteNativeTasks(f.session, f.api), remoteNativeTasks({ ...f.session } as RemoteSourceSession, f.api), 'Pane faces share the canonical metadata store and task controller')
})

test('queue edits preserve structured inputs and images while updating only the exact native item', async t => {
  const f = fixture(t); await f.controller.refresh()
  const original = f.controller.getSnapshot().queue![0]!
  const outcome = await f.controller.edit(original, ['Changed'])
  assert.equal(outcome.phase, 'accepted')
  assert.deepEqual(f.writes[0]?.params, { threadId: 'thread', queuedSubmissionId: 'first', input: [
    { type: 'text', text: 'Changed', text_elements: [] }, { type: 'skill', name: 'review', path: '/skills/SKILL.md' }, { type: 'localImage', path: '/native/exact.png' },
  ] })
  assert.equal(f.writes[0]?.method, 'thread/queue/update')
})

test('a queue item that started during editing is never restored or added again', async t => {
  const f = fixture(t); await f.controller.refresh()
  const original = f.controller.getSnapshot().queue![0]!
  f.change([])
  await assert.rejects(f.controller.edit(original, ['Keep my edit']), /started or left/)
  assert.equal(f.writes.length, 0)
  f.change([row('first')])
  f.onWrite(async () => { f.change([]); return { status: 'rejected', message: 'Native queue item was already consumed' } })
  const rejected = await f.controller.edit(original, ['Keep my edit'])
  assert.equal(rejected.phase, 'rejected'); assert.equal(f.writes.length, 1)
  assert.equal(f.writes[0]?.method, 'thread/queue/update'); assert.deepEqual(f.controller.getSnapshot().queue, [])
})

test('unknown queue cancellation restores one original receipt across controllers and never resends it', async t => {
  const f = fixture(t); f.onWrite(async () => { throw new Error('lost native acknowledgement') })
  const pending = await f.controller.remove('first')
  assert.equal(pending.phase, 'confirming')
  const remount = new RemoteNativeTasks(f.session, f.api)
  f.change([]); await remount.refresh()
  assert.equal(f.writes.length, 1); assert.equal(f.receipts.length, 0)
  await remount.check('queue:first')
  assert.deepEqual(f.receipts, f.writes); assert.equal(f.writes.length, 1)
})

test('queue order and start preserve exact native queue IDs', async t => {
  const f = fixture(t); await f.controller.refresh()
  await f.controller.move('second', -1)
  assert.deepEqual(f.writes[0]?.params, { threadId: 'thread', queuedSubmissionIds: ['second', 'first'] })
  await f.controller.start('second')
  assert.deepEqual(f.writes[1]?.params, { threadId: 'thread', queuedSubmissionId: 'second' })
})

test('Goal changes carry explicit user provenance, real native status and token budget without a synthetic prompt', async t => {
  const f = fixture(t); await f.controller.refresh()
  await f.controller.setGoal('Explicit objective', 250, 'paused')
  assert.deepEqual(f.writes[0]?.params, { threadId: 'thread', objective: 'Explicit objective', tokenBudget: 250, status: 'paused', origin: 'user' })
  await f.controller.clearGoal()
  assert.deepEqual(f.writes[1]?.params, { threadId: 'thread', origin: 'user' })
  assert.deepEqual(f.writes.map(request => request.method), ['thread/goal/set', 'thread/goal/clear'])
  assert.throws(() => f.controller.setGoal('Bad budget', -1), /positive/)
})

test('account replacement invalidates old task controllers and their subsequent source writes', async t => {
  const f = fixture(t); await f.controller.refresh()
  f.actions.setStorage({ storage: f.storage, scope: 'another-account' })
  assert.equal(f.controller.current(), false)
  await assert.rejects(f.controller.remove('first'), /scope changed/)
  const next = remoteNativeTasks(f.session, f.api)
  assert.notEqual(next, f.controller); assert.equal(next?.getSnapshot().queue, undefined)
  assert.equal(f.writes.length, 0)
})

test('an account change clears visible task data and releases an in-flight read without a late publication or replay', async t => {
  const f = fixture(t); await f.controller.refresh()
  let begin!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { begin = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  f.api.nativeCall = async () => { begin(); await held; return { ok: true, value: { status: 'accepted', message: 'late previous account', result: { data: [row('private-old-item')], nextCursor: null } } } }
  const pending = f.controller.refresh(); await started
  try {
    f.actions.setStorage({ storage: f.storage, scope: 'another-account' })
    assert.equal(f.controller.getSnapshot().queue, undefined, 'an open old-account task panel must immediately drop its rows')
    assert.equal(f.controller.getSnapshot().goal, undefined)
    assert.equal(f.controller.getSnapshot().loading, false)
    await pending
    await assert.doesNotReject(f.controller.refresh())
  } finally { release(); await pending }
  assert.equal(f.controller.getSnapshot().queue, undefined)
  assert.equal(f.writes.length, 0); assert.equal(f.receipts.length, 0)
})

test('goalOf preserves effectiveMaxGoalRounds, maxGoalRounds, roundsStarted and tokensEstimated', async t => {
  const f = fixture(t)
  f.setGoal({
    threadId: 'thread',
    objective: 'Run bounded rounds',
    status: 'active',
    tokenBudget: 5000,
    tokensUsed: 1200,
    tokensEstimated: true,
    timeUsedSeconds: 42,
    roundsStarted: 3,
    maxGoalRounds: 25,
    revision: 4,
  })
  await f.controller.refresh()
  assert.deepEqual(f.controller.getSnapshot().goal, {
    objective: 'Run bounded rounds',
    status: 'active',
    tokenBudget: 5000,
    tokensUsed: 1200,
    tokensEstimated: true,
    timeUsedSeconds: 42,
    roundsStarted: 3,
    maxGoalRounds: 25,
    revision: 4,
  })

  const effectiveOverride = goalOf({
    goal: {
      threadId: 'thread',
      objective: 'Effective override',
      status: 'active',
      tokenBudget: null,
      tokensUsed: 80,
      tokensEstimated: false,
      timeUsedSeconds: 10,
      roundsStarted: 2,
      maxGoalRounds: 10,
      effectiveMaxGoalRounds: 25,
    },
  }, 'thread')
  assert.equal(effectiveOverride?.maxGoalRounds, 25)
  assert.equal(effectiveOverride?.roundsStarted, 2)
  assert.equal(effectiveOverride?.tokensEstimated, false)

  const unlimited = goalOf({
    goal: {
      threadId: 'thread',
      objective: 'Unlimited rounds',
      status: 'active',
      tokenBudget: null,
      tokensUsed: 10,
      timeUsedSeconds: 1,
      roundsStarted: 1,
      maxGoalRounds: 0,
    },
  }, 'thread')
  assert.equal(unlimited?.maxGoalRounds, 0)
  assert.equal(unlimited?.tokensEstimated, false)
})

test('P3 broker projection exposes honestStatus, queuePaused, unverifiedItem, and delegates pause/resume/resolveUnverified with expectedVersion', async t => {
  const reads: CodexCall[] = []
  const writes: CodexCall[] = []
  let paused = true
  let unverifiedItem: Record<string, unknown> | null = {
    itemId: 'uv-1',
    operationId: 'op-uv-1',
    version: 3,
    previewText: 'Crash item',
    reason: 'crash_after_wire_write_no_receipt',
  }
  const api = {
    async nativeCapabilities() {
      return {
        ok: true,
        value: {
          methods: Object.fromEntries([
            'hhpi/queue/list',
            'hhpi/queue/pause',
            'hhpi/queue/resume',
            'hhpi/queue/resolveUnverified',
            'thread/queue/update',
            'thread/queue/delete',
            'thread/queue/start',
            'thread/queue/reorder',
          ].map(m => [m, m.endsWith('/list') ? 'read' : 'write'])),
          unavailable: {},
        },
      }
    },
    async nativeCall(request: CodexCall) {
      reads.push(request)
      return {
        ok: true,
        value: {
          status: 'accepted',
          result: {
            data: unverifiedItem
              ? [
                  { id: 'uv-1', clientUserMessageId: 'op-uv-1', version: 3, state: 'unverified', unverifiedReason: 'crash_after_wire_write_no_receipt', hhpiDelivery: 'unverified', input: [{ type: 'text', text: 'Crash item' }] },
                  { id: 'q-2', clientUserMessageId: 'op-q-2', version: 2, state: 'queued', input: [{ type: 'text', text: 'Next item' }] },
                ]
              : [{ id: 'q-2', clientUserMessageId: 'op-q-2', version: 2, state: 'queued', input: [{ type: 'text', text: 'Next item' }] }],
            nextCursor: null,
            brokerManaged: true,
            executorRevision: 9,
            queuePaused: paused,
            pauseReason: paused ? 'unverified_head' : null,
            honestStatus: paused ? '有未确认回执，队列已暂停' : '空闲',
            unverifiedItem,
          },
        },
      }
    },
  } as unknown as HhpiRemoteApi
  const storage = new BrowserStorage()
  const directory = new SourceDirectory(api, 'source')
  const actions = new NativeActionOwner({
    async call(request) {
      writes.push(request)
      if (request.method === 'hhpi/queue/resolveUnverified') {
        unverifiedItem = null
        paused = false
      } else if (request.method === 'hhpi/queue/pause') {
        paused = true
      } else if (request.method === 'hhpi/queue/resume') {
        paused = false
      }
      return { status: 'accepted', message: 'ok' }
    },
    async receipt() { return { status: 'accepted', message: 'ok' } },
  })
  actions.setStorage({ storage, scope: 'tasks-p3' })
  const session = {
    sessionId: metadata.id,
    metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    nativeActions: actions,
    sourceDirectory: () => directory,
  } as unknown as RemoteSourceSession
  const controller = new RemoteNativeTasks(session, api)
  t.after(() => { actions.dispose(); directory.dispose() })

  await controller.refresh()
  const snap1 = controller.getSnapshot()
  assert.equal(snap1.honestStatus, '有未确认回执，队列已暂停')
  assert.equal(snap1.queuePaused, true)
  assert.equal(snap1.pauseReason, 'unverified_head')
  assert.equal(snap1.executorRevision, 9)
  assert.equal(snap1.unverifiedItem?.itemId, 'uv-1')
  assert.equal(snap1.unverifiedItem?.version, 3)

  await controller.resolveUnverified('uv-1', 3, 'resend_copy')
  assert.equal(writes[0]?.method, 'hhpi/queue/resolveUnverified')
  assert.equal(writes[0]?.params?.itemId, 'uv-1')
  assert.equal(writes[0]?.params?.expectedVersion, 3)
  assert.equal(writes[0]?.params?.choice, 'resend_copy')
  assert.equal(controller.getSnapshot().queuePaused, false)
  assert.equal(controller.getSnapshot().unverifiedItem, null)

  await controller.pauseQueue()
  assert.equal(writes[1]?.method, 'hhpi/queue/pause')
  assert.equal(controller.getSnapshot().queuePaused, true)

  await controller.resumeQueue()
  assert.equal(writes[2]?.method, 'hhpi/queue/resume')
  assert.equal(controller.getSnapshot().queuePaused, false)

  const q2Row = controller.getSnapshot().queue!.find(row => row.id === 'q-2')!
  await controller.edit(q2Row, ['Edited next'])
  assert.equal(writes[3]?.method, 'thread/queue/update')
  assert.equal(writes[3]?.params?.expectedVersion, 2)
})

test('RemoteNativeQueue strips AGY_REMOTE_IMAGES tags, disables start while unverified head blocks, and publishes queueRecovery', async t => {
  const { RemoteNativeQueue } = await import('../src/client/remote-native-queue.ts')
  const rawImgTag = '\n<AGY_REMOTE_IMAGES>\nUser attached images. Use view_file to inspect these images before answering.\n["/mnt/cache/data-cache/dsh-remote-agy-images-1002/21f2add5278dae384bc78b8b05f5e4e4ed6f308c62838d618c815d614ee50d89/190d4c6301654fcb161da90441cb1952.png"]\n</AGY_REMOTE_IMAGES>'
  const metadata = {
    id: 'hhpi:source:antigravity:sess-img-uv',
    sourceId: 'source',
    nativeId: 'sess-img-uv',
    engine: 'antigravity',
    codex: false,
    status: 'idle',
    activeTurnId: null,
    pendingRequests: [],
    capabilities: { send: true, steer: true },
  }
  const api = {
    async nativeCall() {
      return {
        ok: true,
        value: {
          status: 'accepted',
          result: {
            data: [
              {
                id: 'uv-img-1',
                clientUserMessageId: 'op-uv-img-1',
                version: 3,
                state: 'unverified',
                hhpiDelivery: 'unverified',
                input: [
                  { type: 'text', text: rawImgTag, text_elements: [] },
                  { type: 'image', url: 'data:image/png;base64,AA==' },
                ],
                presentationContent: [
                  { type: 'text', text: rawImgTag.trim() },
                ],
              },
              {
                id: 'q-after-uv',
                clientUserMessageId: 'op-q-after-uv',
                version: 1,
                state: 'queued',
                input: [{ type: 'text', text: 'Resume after restart', text_elements: [] }],
              },
            ],
            nextCursor: null,
            queuePaused: true,
            pauseReason: 'broker_tracking_lost',
            honestStatus: '空闲',
            evidenceUnreadable: false,
            unverifiedItem: {
              itemId: 'uv-img-1',
              operationId: 'op-uv-img-1',
              version: 3,
              previewText: rawImgTag.trim(),
              reason: 'Broker tracking lost',
            },
          },
        },
      }
    },
    async nativeCapabilities() {
      return {
        ok: true,
        value: {
          methods: {
            'thread/queue/list': 'read',
            'hhpi/queue/list': 'read',
            'thread/queue/start': 'write',
            'thread/queue/update': 'write',
            'thread/queue/delete': 'write',
            'hhpi/queue/resolveUnverified': 'write',
          },
          unavailable: {},
        },
      }
    },
  } as unknown as HhpiRemoteApi
  const storage = new BrowserStorage()
  const directory = new SourceDirectory(api, 'source')
  const actions = new NativeActionOwner({
    async call() { return { status: 'accepted', message: 'ok' } },
    async receipt() { return { status: 'accepted', message: 'ok' } },
  })
  actions.setStorage({ storage, scope: 'queue-uv-guard' })
  const session = {
    sessionId: metadata.id,
    metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    deliveries: { getSnapshot: () => [], subscribe: () => () => {} },
    getSnapshot: () => ({ pendingSubmissions: [] }),
    nativeActions: actions,
    sourceDirectory: () => directory,
    updateQueuedSubmissionText: () => {},
  } as unknown as RemoteSourceSession

  let published: import('../src/client/remote-native-queue.ts').SourceQueueSnapshot | undefined
  const queue = new RemoteNativeQueue(session, api, snapshot => { published = snapshot })
  t.after(() => { queue.dispose(); actions.dispose(); directory.dispose() })

  await queue.refresh()
  assert.ok(published)
  assert.equal(published!.actions['q-after-uv']?.start, false, 'start must be disabled while an unverified head blocks the queue')
  assert.equal(published!.queueRecovery?.hasUnverified, true)
  assert.equal(published!.queueRecovery?.unverifiedItem?.previewText, '[图片]')
  const firstMsg = published!.inbox['next-turn'][0]!
  assert.equal(JSON.stringify(firstMsg.content).includes('AGY_REMOTE_IMAGES'), false, 'raw AGY_REMOTE_IMAGES wrapper must not leak into QueueDock')
  await assert.rejects(() => queue.update('q-after-uv' as never, { kind: 'start' } as never), /unverified/i)
})

test('RemoteNativeQueue surfaces paused queueRecovery without unverified head, scopes nativeActions to session, and retires ghost owner-accepted submissions', async t => {
  const { RemoteNativeQueue } = await import('../src/client/remote-native-queue.ts')
  const metadata = {
    id: 'hhpi:machine-1:source:antigravity:sess-paused-only',
    sourceId: 'source',
    nativeId: 'sess-paused-only',
    engine: 'antigravity',
    codex: false,
    status: 'idle',
    activeTurnId: null,
    pendingRequests: [],
    capabilities: { send: true, steer: true },
  }
  let listCalls = 0
  let serverRows: Array<Record<string, unknown>> = [
    {
      id: 'q-paused-1',
      clientUserMessageId: 'op-paused-1',
      version: 2,
      state: 'queued',
      input: [{ type: 'text', text: 'Wait after cancel', text_elements: [] }],
    },
  ]
  const api = {
    async nativeCall() {
      listCalls++
      return {
        ok: true,
        value: {
          status: 'accepted',
          result: {
            data: serverRows,
            nextCursor: null,
            executorRevision: 42,
            queuePaused: serverRows.length > 0,
            pauseReason: serverRows.length > 0 ? 'user_cancel' : null,
            honestStatus: '已取消',
            evidenceUnreadable: false,
            unverifiedItem: null,
          },
        },
      }
    },
    async nativeCapabilities() {
      return {
        ok: true,
        value: {
          methods: {
            'thread/queue/list': 'read',
            'hhpi/queue/list': 'read',
            'thread/queue/start': 'write',
            'thread/queue/update': 'write',
            'thread/queue/delete': 'write',
            'hhpi/queue/resume': 'write',
          },
          unavailable: {},
        },
      }
    },
  } as unknown as HhpiRemoteApi
  const storage = new BrowserStorage()
  const directory = new SourceDirectory(api, 'source')
  const actions = new NativeActionOwner({
    async call() { return { status: 'accepted', message: 'ok' } },
    async receipt() { return { status: 'accepted', message: 'ok' } },
  })
  actions.setStorage({ storage, scope: 'queue-paused-only' })
  const retired: string[] = []
  const session = {
    sessionId: metadata.id,
    metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    deliveries: { getSnapshot: () => [{ operation: { operationId: 'op-paused-1' }, state: 'owner-accepted' }], subscribe: () => () => {} },
    getSnapshot: () => ({ pendingSubmissions: [{ requestId: 'op-paused-1', placement: 'queued', text: 'Wait after cancel', time: 1, attachments: [] }] }),
    nativeActions: actions,
    sourceDirectory: () => directory,
    updateQueuedSubmissionText: () => {},
    retireQueuedSubmission: (id: string) => { retired.push(id) },
  } as unknown as RemoteSourceSession

  let published: import('../src/client/remote-native-queue.ts').SourceQueueSnapshot | undefined
  const queue = new RemoteNativeQueue(session, api, snapshot => { published = snapshot })
  t.after(() => { queue.dispose(); actions.dispose(); directory.dispose() })

  await queue.refresh()
  assert.equal(listCalls, 1)
  assert.equal(published?.queueRecovery?.hasUnverified, false)
  assert.equal(published?.queueRecovery?.queuePaused, true)
  assert.equal(published?.queueRecovery?.pauseReason, 'user_cancel')
  assert.equal(published?.queueRecovery?.executorRevision, 42)
  assert.deepEqual(retired, [])

  // Action on a DIFFERENT session must NOT trigger hhpi/queue/list on this session!
  await actions.submit({
    sessionId: 'hhpi:machine-1:source:antigravity:other-session',
    intent: 'queue:other',
    kind: 'queue',
    request: { sourceId: 'source', method: 'hhpi/queue/pause', params: { threadId: 'other-session' } },
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(listCalls, 1, 'actions on another session must not fan out queue/list refreshes')

  // Once the server queue drains/removes op-paused-1, ghost owner-accepted pending submission is retired!
  serverRows = []
  await queue.refresh()
  assert.deepEqual(retired, ['op-paused-1'])
  assert.equal(published?.queueRecovery, null)
})
