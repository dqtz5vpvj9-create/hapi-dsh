import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ClientQueueStorage, RemoteClientQueue } from '../src/client/remote-client-queue.ts'
import type { SourceOperation, SourceReceipt, SourceSession } from '../src/remote/protocol.ts'
import { BrowserStorage } from './fixtures/browser-storage.ts'

function fixture(send: (op: SourceOperation) => Promise<SourceReceipt>, store = new BrowserStorage()) {
  let turn = 1
  let source = { id: 'terminal', status: 'running', activeTurnId: 'turn-1', capabilities: { send: true, steer: true, cancel: true, queueOwner: 'client' }, pendingRequests: [] } as unknown as SourceSession
  const queue: RemoteClientQueue = new RemoteClientQueue(source.id, new ClientQueueStorage('account', store), () => source, async op => {
      const receipt = await send(op)
      if (receipt.status === 'accepted' && !receipt.ownerAdmission && op.kind === 'send')
        source = { ...source, status: 'running', activeTurnId: `turn-${++turn}` }
      return receipt
    },
    async () => source, () => {}, () => {})
  const live = (status: 'running' | 'idle') => {
    source = { ...source, status, activeTurnId: status === 'running' ? source.activeTurnId ?? `turn-${++turn}` : null }
    queue.observeLive(source)
  }
  return { queue, live, enqueue: (id: string) => queue.enqueue(id, { text: id, paths: [] }, false) }
}
const settle = () => new Promise(resolve => setImmediate(resolve))
test('repeated idle notifications while the source still owns a running turn cannot drain the next item', async () => {
  const idle = { id: 'terminal', capabilities: { send: true, queueOwner: 'client' }, pendingRequests: [],
    status: 'idle', activeTurnId: null } as unknown as SourceSession
  let source: SourceSession = { ...idle, status: 'running', activeTurnId: 'native-turn-A' }
  let metadata = source
  const writes: string[] = []
  const queue = new RemoteClientQueue(idle.id, new ClientQueueStorage(), () => metadata, async op => {
    writes.push(op.operationId)
    source = { ...idle, status: 'running', activeTurnId: writes.length === 1 ? 'native-turn-B' : 'native-turn-C' }
    return { sessionId: idle.id, operationId: op.operationId, status: 'accepted', message: 'Enter acknowledged' }
  }, async () => source, () => {}, () => {})
  await queue.enqueue('one', { text: 'one', paths: [] }, false)
  await queue.enqueue('two', { text: 'two', paths: [] }, false)
  source = metadata = idle
  queue.observeLive(metadata); await settle()
  queue.observeLive(metadata); await settle()
  queue.observeLive(metadata); await settle()
  assert.deepEqual(writes, ['one'])
  assert.deepEqual(queue.getSnapshot().queue.map(row => row.id), ['two'])
  source = idle
  queue.observeLive(metadata); await settle()
  assert.deepEqual(writes, ['one', 'two'])
  queue.dispose()
})

test('a source queue admission cannot confirm Enter for a client-owned item', async () => {
  const writes: string[] = []
  const f = fixture(async op => {
    writes.push(op.operationId)
    return { sessionId: op.sessionId, operationId: op.operationId, status: 'accepted', message: 'Queued at source',
      ownerAdmission: { state: 'queued', localId: op.operationId } }
  })
  await f.enqueue('first'); await f.enqueue('second')
  f.live('idle'); await settle()
  f.live('running'); f.live('idle'); await settle()
  assert.deepEqual(writes, ['first'])
  assert.equal(f.queue.getSnapshot().unverifiedItem?.itemId, 'first')
  assert.equal(f.queue.getSnapshot().queuePaused, true)
  assert.deepEqual(f.queue.getSnapshot().queue.map(row => row.id), ['first', 'second'])
  f.queue.dispose()
})

test('an acknowledged Enter remains accepted when the following source observation fails', async () => {
  const idle = { id: 'terminal', capabilities: { send: true, queueOwner: 'client' }, pendingRequests: [],
    status: 'idle', activeTurnId: null } as unknown as SourceSession
  const writes: string[] = [], accepted: string[] = []
  const probe = Promise.withResolvers<SourceSession>()
  const queue = new RemoteClientQueue(idle.id, new ClientQueueStorage(), () => idle, async op => {
    writes.push(op.operationId)
    return { sessionId: idle.id, operationId: op.operationId, status: 'accepted', message: 'Enter acknowledged' }
  }, () => writes.length ? probe.promise : Promise.resolve(idle), () => {}, (id, ok) => { if (ok) accepted.push(id) })
  queue.observeLive(idle)
  const admission = queue.enqueue('original', { text: 'hello', paths: [] }, false)
  await settle()
  assert.deepEqual(accepted, ['original'])
  assert.deepEqual(queue.getSnapshot().queue, [])
  probe.reject(new Error('source temporarily unavailable'))
  await admission
  await settle()
  assert.equal(queue.getSnapshot().unverifiedItem, null)
  assert.deepEqual(writes, ['original'])
  queue.dispose()
})

test('offers recovery only after the in-flight request finishes without a receipt', async () => {
  let fail!: (error: Error) => void
  const f = fixture(async () => new Promise<SourceReceipt>((_, reject) => { fail = reject }))
  await f.enqueue('pending')
  f.live('idle'); await settle()
  assert.equal(f.queue.getSnapshot().unverifiedItem, null)
  assert.equal(f.queue.getSnapshot().queue[0]?.delivery, 'sending')
  fail(Error('lost acknowledgement')); await settle()
  assert.equal(f.queue.getSnapshot().queue[0]?.delivery, 'confirming')
  assert.equal(f.queue.getSnapshot().unverifiedItem?.itemId, 'pending')
  f.queue.dispose()
})
test('an indeterminate interrupt is never retried and idle alone cannot submit its priority item', async () => {
  const calls: SourceOperation[] = []
  const f = fixture(async op => {
    calls.push(op)
    return { sessionId: op.sessionId, operationId: op.operationId, status: 'indeterminate', message: 'unknown' }
  })
  await f.enqueue('priority')
  await assert.rejects(f.queue.update('priority', { kind: 'steer' }), /unknown/)
  await assert.rejects(f.queue.update('priority', { kind: 'steer' }))
  f.live('idle')
  await settle()
  assert.deepEqual(calls.map(op => [op.kind, op.turnId]), [['cancel', 'turn-1']])
  assert.equal(f.queue.getSnapshot().queuePaused, true)
  await f.queue.update('priority', { kind: 'remove' })
  assert.equal(f.queue.getSnapshot().queuePaused, false)
  f.queue.dispose()
})

test('explicitly starting a paused item leaves the rest paused after the turn ends', async () => {
  const calls: SourceOperation[] = []
  const f = fixture(async op => {
    calls.push(op)
    return { sessionId: op.sessionId, operationId: op.operationId, status: 'accepted', message: 'ok' }
  })
  await f.queue.pause(true)
  await f.enqueue('later')
  await f.enqueue('now')
  f.live('idle')
  await f.queue.update('now', { kind: 'start' })
  f.live('running'); f.live('idle')
  await settle()
  assert.deepEqual(calls.map(op => op.operationId), ['now'])
  assert.equal(f.queue.getSnapshot().queuePaused, true)
  f.queue.dispose()
})

test('a lost send receipt holds the original and never replays on repeated live idle or tab restore', async () => {
  const storage = new BrowserStorage(), calls: SourceOperation[] = []
  const send = async (op: SourceOperation) => { calls.push(op); throw Error('lost acknowledgement') }
  const first = fixture(send, storage)
  await first.enqueue('original')
  await first.enqueue('later')
  first.live('idle')
  await settle()
  first.live('running'); first.live('idle')
  first.queue.dispose()
  const next = fixture(send, storage)
  next.live('idle'); next.live('idle')
  await settle()
  assert.deepEqual(calls.map(call => call.operationId), ['original'])
  assert.deepEqual(next.queue.getSnapshot().queue.map(row => row.id), ['original', 'later'])
  next.queue.dispose()
})

test('paused order and edited input survive a pane replacement and resume consumes only the chosen head', async () => {
  const storage = new BrowserStorage(), calls: SourceOperation[] = []
  const send = async (op: SourceOperation) => {
    calls.push(op)
    return { sessionId: op.sessionId, operationId: op.operationId, status: 'accepted' as const, message: 'ok' }
  }
  const first = fixture(send, storage)
  await first.enqueue('one'); await first.enqueue('two')
  await first.queue.pause(true)
  first.queue.move('two', -1)
  await first.queue.update('two', { kind: 'edit', content: [{ text: 'changed' }] })
  first.queue.dispose()
  const second = fixture(send, storage)
  second.live('idle')
  assert.equal(calls.length, 0)
  assert.deepEqual(second.queue.getSnapshot().queue.map(row => row.id), ['two', 'one'])
  await second.queue.pause(false)
  second.live('idle')
  assert.deepEqual(calls.map(op => op.text), ['changed'])
  second.live('running'); second.live('idle')
  await settle()
  assert.deepEqual(calls.map(op => op.text), ['changed', 'one'])
  second.queue.dispose()
})

test('uncertain delivery exposes manual recovery and a copy gets a new identity', async () => {
  const disk = new BrowserStorage(), calls: SourceOperation[] = []
  const f = fixture(async op => {
    calls.push(op)
    if (calls.length === 1) throw Error('lost acknowledgement')
    return { sessionId: op.sessionId, operationId: op.operationId, status: 'accepted', message: 'ok' }
  }, disk)
  await f.enqueue('original'); await f.enqueue('later')
  f.live('idle'); await settle()
  assert.equal(f.queue.getSnapshot().unverifiedItem?.itemId, 'original')
  assert.equal(f.queue.getSnapshot().queuePaused, true)
  await f.queue.resolveUnverified('original', 0, 'resend_copy')
  assert.equal(calls.length, 2)
  assert.notEqual(calls[1]!.operationId, 'original')
  assert.equal(calls[1]!.text, 'original')
  await assert.rejects(f.enqueue('original'), /cannot be replayed/)
  f.queue.dispose()
  const restored = fixture(async op => ({ sessionId: op.sessionId, operationId: op.operationId, status: 'accepted', message: 'ok' }), disk)
  await assert.rejects(restored.enqueue('original'), /cannot be replayed/)
  restored.queue.dispose()
})

test('manual skip advances later messages without resending the uncertain original', async () => {
  const calls: SourceOperation[] = []
  const f = fixture(async op => {
    calls.push(op)
    if (calls.length === 1) throw Error('lost acknowledgement')
    return { sessionId: op.sessionId, operationId: op.operationId, status: 'accepted', message: 'ok' }
  })
  await f.enqueue('original'); await f.enqueue('later')
  f.live('idle'); await settle()
  await f.queue.resolveUnverified('original', 0, 'skip_and_continue')
  assert.deepEqual(calls.map(op => op.operationId), ['original', 'later'])
  f.queue.dispose()
})

test('fence releases after running -> idle even when sourcePosition version did not advance (cancelled turn)', async () => {
  const samePos = { epoch: 'e1', version: 5 }
  let source = { id: 'terminal', status: 'idle', activeTurnId: null, capabilities: { send: true, steer: true, cancel: true, queueOwner: 'client' }, pendingRequests: [] } as unknown as SourceSession
  const writes: string[] = []
  const queue = new RemoteClientQueue(source.id, new ClientQueueStorage(), () => source, async op => {
    writes.push(op.operationId)
    return { sessionId: source.id, operationId: op.operationId, status: 'accepted', message: 'ok' }
  }, async () => ({ ...source, sourcePosition: samePos }), () => {}, () => {})
  queue.observeLive({ ...source, sourcePosition: samePos })
  await queue.enqueue('first', { text: 'first', paths: [] }, false)
  await queue.enqueue('second', { text: 'second', paths: [] }, false)
  assert.deepEqual(writes, ['first'])
  // Turn ran, then cancelled before writing any transcript event (same version 5).
  source = { ...source, status: 'running', activeTurnId: null }
  queue.observeLive({ ...source, sourcePosition: samePos })
  source = { ...source, status: 'idle', activeTurnId: null }
  queue.observeLive({ ...source, sourcePosition: samePos })
  await settle()
  assert.deepEqual(writes, ['first', 'second'])
  queue.dispose()
})

test('steer succeeds while running with pending (null) activeTurnId without fabricating turnId', async () => {
  let source = { id: 'terminal', status: 'running', activeTurnId: null, capabilities: { send: true, steer: true, cancel: true, queueOwner: 'client' }, pendingRequests: [] } as unknown as SourceSession
  const calls: SourceOperation[] = []
  const queue = new RemoteClientQueue(source.id, new ClientQueueStorage(), () => source, async op => {
    calls.push(op)
    if (op.kind === 'cancel') source = { ...source, status: 'idle', activeTurnId: null }
    return { sessionId: source.id, operationId: op.operationId, status: 'accepted', message: 'ok' }
  }, async () => source, () => {}, () => {})
  await queue.enqueue('priority', { text: 'priority', paths: [] }, true)
  assert.deepEqual(calls.map(c => [c.kind, c.turnId]), [['cancel', undefined], ['send', undefined]])
  queue.dispose()
})

test('the dock distinguishes a pending write from lost acknowledgement and exposes recovery after restore', async () => {
  const store = new BrowserStorage()
  const snap: import('../src/client/remote-native-queue.ts').SourceQueueSnapshot[] = []
  let resolve!: (receipt: SourceReceipt) => void
  const idle = { id: 'terminal', status: 'idle', pendingRequests: [], capabilities: { send: true, queueOwner: 'client' } } as unknown as SourceSession
  const open = () => new RemoteClientQueue('terminal', new ClientQueueStorage('account', store), () => idle,
    async () => new Promise(done => { resolve = done }), async () => idle, s => snap.push(s), () => {})
  const q = open()
  const send = q.enqueue('op', { text: 'pending', paths: [] }, false)
  await settle()
  assert.equal(snap.at(-1)?.actions.op?.delivery, 'sending')
  assert.equal(snap.at(-1)?.queueRecovery?.hasUnverified ?? false, false)
  resolve({ operationId: 'op', sessionId: 'terminal', status: 'indeterminate', message: 'uncertain' })
  await assert.rejects(send)
  q.dispose()
  const restored = open()
  assert.equal(snap.at(-1)?.actions.op?.delivery, 'confirming')
  assert.equal(snap.at(-1)?.queueRecovery?.unverifiedItem?.itemId, 'op')
  await restored.resolveUnverified('op', 0, 'skip_and_continue')
  assert.equal(snap.at(-1)?.queueRecovery ?? null, null)
  restored.dispose()
})

test('a pre-Enter refusal keeps a manually editable draft and never auto-replays it or blocks a later send', async () => {
  const calls: SourceOperation[] = []
  const f = fixture(async op => {
    calls.push(op)
    return { operationId: op.operationId, sessionId: op.sessionId, status: calls.length === 1 ? 'rejected' : 'accepted', message: 'terminal busy' }
  })
  f.live('idle')
  await assert.rejects(f.enqueue('before'), /terminal busy/)
  f.live('idle')
  await settle()
  assert.equal(calls.length, 1)
  assert.equal(f.queue.getSnapshot().queuePaused, false)
  assert.equal(f.queue.getSnapshot().unverifiedItem, null)
  await f.queue.update('before', { kind: 'edit', content: [{ text: 'changed' }] })
  await f.enqueue('next')
  assert.equal(calls[1]?.text, 'next')
  f.live('running')
  f.live('idle')
  await settle()
  const row = f.queue.getSnapshot().queue[0]
  assert.ok(row)
  await f.queue.update(row.id, { kind: 'start' })
  assert.equal(calls[2]?.text, 'changed')
  assert.notEqual(calls[2]?.operationId, 'before')
  f.queue.dispose()
})
