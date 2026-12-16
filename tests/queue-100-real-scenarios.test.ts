/**
 * Queue reliability, proxy forwarding and self-perception tests.
 *
 * The suite covers these ten families:
 * 1. FIFO ordering, burst draining & payload integrity (SQLite SessionExecutor)
 * 2. Cancel / Error / Interrupt / Pause / Resume state machine
 * 3. Steer (`↑` 插队) under race conditions
 * 4. Edit / Delete / Reorder / Priority-Next / Start-while-idle
 * 5. Crash recovery, Broker lease fencing, DB migration & unverified head resolution
 * 6. Background task (`waiting_background`) holding & completion draining
 * 7. Engine ownership and queue controls
 * 8. Real `RemotePaneSession` wrapper forwarding & `RemoteNativeQueue` UI projection
 * 9. Zero poll storms, coalescing & multi-tab `NativeActionOwner` isolation
 * 10. 5-layer Self-Perception contradiction detection (`queue-self-perception.mjs`)
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { before } from 'node:test'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { DatabaseSync } from 'node:sqlite'
import { createSessionExecutor, materializePromptBlocksForDispatch } from '../scripts/session-executor.mjs'
import { createEngineReceiptStore } from '../scripts/engine-receipts.mjs'
import {
  evaluateHostInvariants,
  evaluateVisualContradictions,
  verifyTokenInAssistantTranscript,
} from '../scripts/queue-self-perception.mjs'
import { NativeActionOwner } from '../src/client/remote-native-actions.ts'
import { RemoteNativeQueue, type SourceQueueSnapshot } from '../src/client/remote-native-queue.ts'
import type { RemotePaneSession } from '../src/client/remote-reading-session.ts'
import { SourceDirectory } from '../src/client/source-capabilities.ts'
import type { HhpiRemoteApi } from '../src/hhpi-api.ts'
import type { RemoteSourceSession } from '../src/client/remote-sessions.ts'

let Pane: typeof RemotePaneSession
before(async () => {
  const root = path.resolve(import.meta.dirname, '..')
  const req = createRequire(import.meta.url)
  const output = await build({
    stdin: { contents: `export { RemotePaneSession } from './src/client/remote-reading-session.ts'`, resolveDir: root },
    alias: { '@deepseek-ai/dsh-api-session-controller/client': path.resolve(root, 'tests/fixtures/client-session-contract.ts') },
    external: ['@deepseek-ai/cordis'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    write: false,
    logLevel: 'silent',
  })
  const mod = { exports: {} as { RemotePaneSession: typeof RemotePaneSession } }
  new Function('require', 'module', 'exports', output.outputFiles[0]!.text)(req, mod, mod.exports)
  Pane = mod.exports.RemotePaneSession
})

function withExec(fn: (ctx: {
  dir: string
  dbPath: string
  exec: ReturnType<typeof createSessionExecutor>
  receipts: ReturnType<typeof createEngineReceiptStore>
  dispatchAndSettle: (sid: string, res: any, opts?: { stopReason?: string; error?: any; oversized?: boolean; wireId?: number; gen?: string; observedBg?: any }) => any
}) => void | Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q100-'))
    const dbPath = path.join(dir, 'executor.sqlite')
    const sharedDb = new DatabaseSync(dbPath)
    const receipts = createEngineReceiptStore(dbPath, { db: sharedDb })
    const exec = createSessionExecutor(dbPath, { db: sharedDb, brokerId: 'broker-main' })
    let nextWire = 1
    const dispatchAndSettle = (sid: string, res: any, opts: { stopReason?: string; error?: any; oversized?: boolean; wireId?: number; gen?: string; observedBg?: any } = {}) => {
      const wireId = opts.wireId ?? nextWire++
      const gen = opts.gen ?? '9001:1700000000000'
      exec.claimAndBindDispatch({
        sourceSessionId: sid,
        itemId: res.item.itemId,
        runId: res.runId,
        expectedWriterGeneration: res.writerGeneration,
        expectedItemVersion: res.itemVersion,
        engineGeneration: gen,
        wireId,
      })
      return exec.onPromptSettled({
        sourceSessionId: sid,
        operationId: res.item.operationId,
        engineGeneration: gen,
        wireId,
        stopReason: opts.stopReason ?? 'end_turn',
        error: opts.error ?? null,
        oversized: opts.oversized ?? false,
        observedBg: opts.observedBg ?? null,
      })
    }
    try {
      await fn({ dir, dbPath, exec, receipts, dispatchAndSettle })
    } finally {
      try { exec.close() } catch {}
      try { receipts.close() } catch {}
      try { sharedDb.close() } catch {}
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

class MemoryStorage {
  private map = new Map<string, string>()
  get length() { return this.map.size }
  key(index: number) { return [...this.map.keys()][index] ?? null }
  getItem(k: string) { return this.map.get(k) ?? null }
  setItem(k: string, v: string) { this.map.set(k, v) }
  removeItem(k: string) { this.map.delete(k) }
  clear() { this.map.clear() }
}

function makeQueueHarness(opts: {
  sessionId?: string
  status?: 'idle' | 'running' | 'waiting' | 'offline'
  queuePaused?: boolean
  pauseReason?: string | null
  honestStatus?: string | null
  executorRevision?: number
  rows?: Array<Record<string, unknown>>
  unverifiedItem?: Record<string, unknown> | null
  hasConfirmedReceived?: boolean
  lastFailedItem?: Record<string, unknown> | null
  storage?: MemoryStorage
  scope?: string
  deliveries?: Array<Record<string, unknown>>
  pendingSubmissions?: Array<Record<string, unknown>>
} = {}) {
  const sessionId = opts.sessionId ?? 'hhpi:m1:src:opencode:sess-1'
  const nativeId = sessionId.split(':').pop()!
  let currentRows = opts.rows ?? []
  let currentPaused = opts.queuePaused ?? false
  let currentPauseReason = opts.pauseReason ?? null
  let currentUnverified = opts.unverifiedItem ?? null
  const currentHasConfirmedReceived = opts.hasConfirmedReceived ?? false
  const currentLastFailedItem = opts.lastFailedItem ?? null
  let listCalls = 0
  const retired: string[] = []
  const discarded: string[] = []
  const submittedRequests: any[] = []
  const metadata: any = {
    id: sessionId,
    sourceId: 'src',
    nativeId,
    engine: 'opencode',
    codex: false,
    status: opts.status ?? 'idle',
    activeTurnId: opts.status === 'running' ? 'turn-1' : null,
    pendingRequests: [],
    connection: opts.status === 'offline' ? { state: 'offline' } : { state: 'online' },
    capabilities: { send: true, steer: true, queueOwner: 'source' },
  }
  const api = {
    async nativeCall(req: any) {
      if (req.method === 'hhpi/queue/list' || req.method === 'thread/queue/list') {
        listCalls++
        return {
          ok: true,
          value: {
            status: 'accepted',
            result: {
              data: currentRows,
              nextCursor: null,
              executorRevision: opts.executorRevision ?? 10,
              queuePaused: currentPaused,
              pauseReason: currentPauseReason,
              honestStatus: opts.honestStatus ?? '空闲',
              evidenceUnreadable: false,
              hasConfirmedReceived: currentHasConfirmedReceived,
              ...(currentLastFailedItem ? { lastFailedItem: currentLastFailedItem } : {}),
              unverifiedItem: currentUnverified,
            },
          },
        }
      }
      return { ok: true, value: { status: 'accepted', result: { ok: true, deleted: true, steered: true } } }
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
            'hhpi/queue/steer': 'write',
            'hhpi/queue/pause': 'write',
            'hhpi/queue/resume': 'write',
            'hhpi/queue/resolveUnverified': 'write',
          },
          unavailable: {},
        },
      }
    },
  } as unknown as HhpiRemoteApi
  const storage = opts.storage ?? new MemoryStorage()
  const directory = new SourceDirectory(api, 'src')
  const actions = new NativeActionOwner({
    async call(request) {
      submittedRequests.push(request)
      return { status: 'accepted', message: 'ok', result: { deleted: true } }
    },
    async receipt() { return { status: 'accepted', message: 'ok' } },
  })
  actions.setStorage({ storage: storage as unknown as Storage, scope: opts.scope ?? `scope-${nativeId}` })
  const pendingSubmissions = [...(opts.pendingSubmissions ?? [])]
  const session = {
    sessionId,
    metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    deliveries: { getSnapshot: () => opts.deliveries ?? [], subscribe: () => () => {} },
    getSnapshot: () => ({ pendingSubmissions }),
    nativeActions: actions,
    sourceDirectory: () => directory,
    updateQueuedSubmissionText: () => {},
    retireQueuedSubmission: (id: string) => {
      retired.push(id)
      const idx = pendingSubmissions.findIndex((p: any) => String(p.requestId) === id)
      if (idx >= 0) pendingSubmissions.splice(idx, 1)
    },
    discardSubmission: async (id: string) => { discarded.push(id) },
  } as unknown as RemoteSourceSession
  let latest: SourceQueueSnapshot | undefined
  const queue = new RemoteNativeQueue(session, api, s => { latest = s })
  return {
    queue,
    actions,
    storage,
    submittedRequests,
    directory,
    metadata,
    retired,
    discarded,
    getLatest: () => latest,
    getListCalls: () => listCalls,
    setRows: (r: Array<Record<string, unknown>>) => { currentRows = r },
    setPaused: (p: boolean, reason: string | null = null) => { currentPaused = p; currentPauseReason = reason },
    setUnverified: (u: Record<string, unknown> | null) => { currentUnverified = u },
    dispose: () => { queue.dispose(); actions.dispose(); directory.dispose() },
  }
}

// ============================================================================
// FAMILY 1 (1–10): FIFO Ordering, Burst Draining & Payload Integrity
// ============================================================================

test('001: single enqueue on idle session reserves immediately and settles cleanly', withExec(({ exec, dispatchAndSettle }) => {
  const r = exec.enqueue({ operationId: 'op-1', sourceSessionId: 's1', payload: { prompt: [{ type: 'text', text: 'hello' }] } })
  assert.ok(r.reservedForDispatch)
  const s = dispatchAndSettle('s1', r.reservedForDispatch)
  assert.equal(s.terminalKind, 'completed')
  assert.equal(s.nextReservedForDispatch, null)
  assert.equal(exec.getSnapshot('s1').queue.length, 0)
}))

test('002: 3 queued items drain in strict FIFO order without dropping or reordering', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'f1', sourceSessionId: 's2', payload: { prompt: [{ type: 'text', text: 'one' }] } })
  const e2 = exec.enqueue({ operationId: 'f2', sourceSessionId: 's2', payload: { prompt: [{ type: 'text', text: 'two' }] } })
  const e3 = exec.enqueue({ operationId: 'f3', sourceSessionId: 's2', payload: { prompt: [{ type: 'text', text: 'three' }] } })
  assert.equal(e2.reservedForDispatch, null)
  assert.equal(e3.reservedForDispatch, null)
  const order: string[] = [e1.reservedForDispatch!.item.operationId]
  let next = dispatchAndSettle('s2', e1.reservedForDispatch).nextReservedForDispatch
  while (next) {
    order.push(next.item.operationId)
    next = dispatchAndSettle('s2', next).nextReservedForDispatch
  }
  assert.deepEqual(order, ['f1', 'f2', 'f3'])
}))

test('003: 8-item rapid burst enqueue drains all 8 items in exact sequence', withExec(({ exec, dispatchAndSettle }) => {
  const first = exec.enqueue({ operationId: 'b0', sourceSessionId: 's3', payload: { prompt: [{ type: 'text', text: 'm0' }] } })
  for (let i = 1; i < 8; i++) {
    const r = exec.enqueue({ operationId: `b${i}`, sourceSessionId: 's3', payload: { prompt: [{ type: 'text', text: `m${i}` }] } })
    assert.equal(r.reservedForDispatch, null)
  }
  const seen: string[] = [first.reservedForDispatch!.item.operationId]
  let cur = dispatchAndSettle('s3', first.reservedForDispatch).nextReservedForDispatch
  while (cur) {
    seen.push(cur.item.operationId)
    cur = dispatchAndSettle('s3', cur).nextReservedForDispatch
  }
  assert.deepEqual(seen, ['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'])
}))

test('004: idempotent replay of same operationId never creates duplicate queue rows or double-dispatches', withExec(({ exec }) => {
  const a = exec.enqueue({ operationId: 'idem-1', sourceSessionId: 's4', payload: { prompt: [{ type: 'text', text: 'same' }] } })
  const b = exec.enqueue({ operationId: 'idem-1', sourceSessionId: 's4', payload: { prompt: [{ type: 'text', text: 'same' }] } })
  assert.equal(b.replayed, true)
  assert.equal(b.reservedForDispatch, null)
  assert.equal(b.item.itemId, a.item.itemId)
}))

test('005: reusing operationId with different payload throws OPERATION_ID_CONFLICT', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'idem-conflict', sourceSessionId: 's5', payload: { prompt: [{ type: 'text', text: 'original' }] } })
  assert.throws(() => {
    exec.enqueue({ operationId: 'idem-conflict', sourceSessionId: 's5', payload: { prompt: [{ type: 'text', text: 'tampered' }] } })
  }, (err: any) => err?.code === 'OPERATION_ID_CONFLICT')
}))

test('006: inline image blocks spill to disk image_ref in SQLite and materialize verbatim on dispatch', withExec(({ exec }) => {
  const r = exec.enqueue({
    operationId: 'img-1',
    sourceSessionId: 's6',
    payload: { prompt: [{ type: 'text', text: 'inspect' }, { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }] },
  })
  assert.equal(r.reservedForDispatch!.item.payload.prompt.length, 2)
  assert.equal(r.reservedForDispatch!.item.payload.prompt[1].type, 'image_ref')
  assert.equal(r.reservedForDispatch!.item.payload.prompt[1].data, undefined)
  assert.equal(r.reservedForDispatch!.item.payload.hasAttachments, true)
  const dispatchedPrompt = materializePromptBlocksForDispatch(r.reservedForDispatch!.item.payload.prompt)
  assert.equal(dispatchedPrompt[1].type, 'image')
  assert.equal(dispatchedPrompt[1].data, 'iVBORw0KGgo=')
}))

test('007: top-level images array is normalized into disk image_ref blocks and materializes on dispatch', withExec(({ exec }) => {
  const r = exec.enqueue({
    operationId: 'img-top',
    sourceSessionId: 's7',
    payload: { text: 'look', images: [{ mimeType: 'image/webp', data: 'UklGRg==' }] },
  })
  assert.equal(r.reservedForDispatch!.item.payload.prompt.some((b: any) => b.type === 'image_ref' && b.mimeType === 'image/webp'), true)
  assert.equal(r.reservedForDispatch!.item.payload.images, undefined)
  const dispatchedPrompt = materializePromptBlocksForDispatch(r.reservedForDispatch!.item.payload.prompt)
  assert.equal(dispatchedPrompt.some((b: any) => b.type === 'image' && b.mimeType === 'image/webp' && b.data === 'UklGRg=='), true)
}))

test('008: top-level non-wire-dispatchable attachments array is rejected fail-closed', withExec(({ exec }) => {
  assert.throws(() => {
    exec.enqueue({ operationId: 'bad-att', sourceSessionId: 's8', payload: { text: 'hi', attachments: [{ id: 'a1' }] } })
  }, (err: any) => err?.code === 'UNSUPPORTED_PAYLOAD_ATTACHMENTS')
}))

test('009: queue seq strictly increases across sequential turns', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'seq-1', sourceSessionId: 's9', payload: { text: 'a' } })
  dispatchAndSettle('s9', e1.reservedForDispatch)
  const e2 = exec.enqueue({ operationId: 'seq-2', sourceSessionId: 's9', payload: { text: 'b' } })
  assert.ok(e2.item.seq > e1.item.seq)
}))

test('010: session revision increments monotonically on every visible queue mutation', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'rev-1', sourceSessionId: 's10', payload: { text: 'first' } })
  const e2 = exec.enqueue({ operationId: 'rev-2', sourceSessionId: 's10', payload: { text: 'second' } })
  assert.ok(e2.revision > e1.revision)
  const ed = exec.operate({ operationId: 'rev-edit', sourceSessionId: 's10', action: 'edit', itemId: e2.item.itemId, expectedVersion: e2.item.version, patch: { text: 'second edited' } })
  assert.ok(ed.session.revision > e2.revision)
}))

// ============================================================================
// FAMILY 2 (11–20): Cancel, Error, Interrupt, Pause & Resume State Machine
// ============================================================================

test('011: cancelling active run sets auto_drain_paused=1 with explicit pause_reason=user_cancel', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'c1', sourceSessionId: 's11', payload: { text: 'long' } })
  exec.enqueue({ operationId: 'c2', sourceSessionId: 's11', payload: { text: 'queued' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's11', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '1:1700000000000', wireId: 1 })
  exec.operate({ operationId: 'cancel-1', sourceSessionId: 's11', action: 'cancel_run', expectedRunId: e1.reservedForDispatch!.runId })
  const settled = exec.onPromptSettled({ sourceSessionId: 's11', operationId: 'c1', engineGeneration: '1:1700000000000', wireId: 1, stopReason: 'cancelled' })
  assert.equal(settled.nextReservedForDispatch, null)
  assert.equal(settled.session.autoDrainPaused, true)
  assert.equal(settled.session.pauseReason, 'user_cancel')
}))

test('012: turn error sets auto_drain_paused=1 with explicit pause_reason=turn_error (never NULL)', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'err1', sourceSessionId: 's12', payload: { text: 'fail' } })
  exec.enqueue({ operationId: 'err2', sourceSessionId: 's12', payload: { text: 'hold' } })
  const settled = dispatchAndSettle('s12', e1.reservedForDispatch, { stopReason: 'error', error: { message: 'boom' } })
  assert.equal(settled.nextReservedForDispatch, null)
  assert.equal(settled.session.autoDrainPaused, true)
  assert.equal(settled.session.pauseReason, 'turn_error')
}))

test('013: oversized response error pauses queue with pause_reason=turn_error', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'ov1', sourceSessionId: 's13', payload: { text: 'huge' } })
  const settled = dispatchAndSettle('s13', e1.reservedForDispatch, { oversized: true })
  assert.equal(settled.terminalKind, 'error')
  assert.equal(settled.session.autoDrainPaused, true)
  assert.equal(settled.session.pauseReason, 'turn_error')
}))

test('014: engine exit sets terminal_kind=interrupted and explicit pause_reason=broker_engine_exit', withExec(({ exec }) => {
  const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'ex1', sourceSessionId: 'opencode:s14', payload: { text: 'crash' } })
  exec.claimAndBindDispatch({ sourceSessionId: 'opencode:s14', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '2:1700000000000', wireId: 1 })
  exec.onEngineExited({ engineGeneration: '2:1700000000000', resolveOperationState: () => ({ verdict: 'confirmed_received' }) })
  const snap = exec.getSnapshot('opencode:s14')
  assert.equal(snap.session.terminalKind, 'interrupted')
  assert.equal(snap.session.autoDrainPaused, true)
  assert.equal(snap.session.pauseReason, 'broker_engine_exit')
}))

test('015: fresh enqueue on idle EMPTY queue after user_cancel clears stale pause and dispatches immediately', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'fc1', sourceSessionId: 's15', payload: { text: 'cancel me' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's15', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '3:1700000000000', wireId: 1 })
  exec.operate({ operationId: 'fc-cancel', sourceSessionId: 's15', action: 'cancel_run', expectedRunId: e1.reservedForDispatch!.runId })
  exec.onPromptSettled({ sourceSessionId: 's15', operationId: 'fc1', engineGeneration: '3:1700000000000', wireId: 1, stopReason: 'cancelled' })
  const e2 = exec.enqueue({ operationId: 'fc2', sourceSessionId: 's15', payload: { text: 'fresh prompt' } })
  assert.ok(e2.reservedForDispatch, 'fresh prompt on idle empty queue must not deadlock behind stale user_cancel')
  assert.equal(e2.session.autoDrainPaused, false)
  assert.equal(e2.session.pauseReason, null)
}))

test('016: fresh enqueue on idle EMPTY queue after turn_error clears stale pause and dispatches immediately', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'fe1', sourceSessionId: 's16', payload: { text: 'err' } })
  dispatchAndSettle('s16', e1.reservedForDispatch, { stopReason: 'error', error: { message: 'fail' } })
  const e2 = exec.enqueue({ operationId: 'fe2', sourceSessionId: 's16', payload: { text: 'retry fresh' } })
  assert.ok(e2.reservedForDispatch)
  assert.equal(e2.session.autoDrainPaused, false)
}))

test('017: enqueue when idle queue ALREADY has paused items preserves pause so older items do not drain unexpectedly', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'kp1', sourceSessionId: 's17', payload: { text: 'err' } })
  exec.enqueue({ operationId: 'kp2', sourceSessionId: 's17', payload: { text: 'older queued' } })
  dispatchAndSettle('s17', e1.reservedForDispatch, { stopReason: 'error', error: { message: 'fail' } })
  const e3 = exec.enqueue({ operationId: 'kp3', sourceSessionId: 's17', payload: { text: 'newer queued' } })
  assert.equal(e3.reservedForDispatch, null)
  assert.equal(e3.session.autoDrainPaused, true)
  assert.equal(exec.getSnapshot('s17').queue.length, 2)
}))

test('018: explicit user_paused=1 NEVER auto-clears on fresh enqueue even when queue is empty', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'up1', sourceSessionId: 's18', payload: { text: 'done' } })
  dispatchAndSettle('s18', e1.reservedForDispatch)
  exec.operate({ operationId: 'up-pause', sourceSessionId: 's18', action: 'pause' })
  const e2 = exec.enqueue({ operationId: 'up2', sourceSessionId: 's18', payload: { text: 'hold me' } })
  assert.equal(e2.reservedForDispatch, null)
  assert.equal(e2.session.userPaused, true)
  assert.equal(e2.session.pauseReason, 'user_paused')
}))

test('019: operate(resume) clears pause and immediately reserves FIFO head for dispatch', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'rs1', sourceSessionId: 's19', payload: { text: 'err' } })
  const e2 = exec.enqueue({ operationId: 'rs2', sourceSessionId: 's19', payload: { text: 'resume me' } })
  const settled = dispatchAndSettle('s19', e1.reservedForDispatch, { stopReason: 'error', error: { message: 'fail' } })
  const resumed = exec.operate({ operationId: 'rs-op', sourceSessionId: 's19', action: 'resume', expectedRevision: settled.session.revision })
  assert.equal(resumed.autoDrainPaused, false)
  assert.equal(resumed.reservedForDispatch?.item.itemId, e2.item.itemId)
}))

test('020: operate(resume) rejects stale expectedRevision with VERSION_CONFLICT', withExec(({ exec, dispatchAndSettle }) => {
  const e1 = exec.enqueue({ operationId: 'rv1', sourceSessionId: 's20', payload: { text: 'err' } })
  exec.enqueue({ operationId: 'rv2', sourceSessionId: 's20', payload: { text: 'q' } })
  const settled = dispatchAndSettle('s20', e1.reservedForDispatch, { stopReason: 'error', error: { message: 'fail' } })
  assert.throws(() => {
    exec.operate({ operationId: 'rv-stale', sourceSessionId: 's20', action: 'resume', expectedRevision: settled.session.revision - 1 })
  }, (err: any) => err?.code === 'VERSION_CONFLICT')
}))

// ============================================================================
// FAMILY 3 (21–30): Steer (`↑` 插队) Under Race Conditions
// ============================================================================

test('021: steer_item on running turn requests cancel and sets steer_resume_after_cancel', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'st1', sourceSessionId: 's21', payload: { text: 'active' } })
  const e2 = exec.enqueue({ operationId: 'st2', sourceSessionId: 's21', payload: { text: 'steer me' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's21', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '4:1700000000000', wireId: 1 })
  const st = exec.operate({ operationId: 'st-op', sourceSessionId: 's21', action: 'steer_item', itemId: e2.item.itemId, expectedVersion: e2.item.version })
  assert.equal(st.sendEngineCancel, true)
  assert.equal(st.session.pauseReason, 'steer_resume_after_cancel')
  assert.equal(st.session.steerTargetItemId, e2.item.itemId)
}))

test('022: steer_item on item #3 of 4 jumps #3 to head and preserves #1,#2,#4 relative order', withExec(({ exec }) => {
  const e0 = exec.enqueue({ operationId: 'm0', sourceSessionId: 's22', payload: { text: 'run' } })
  const q1 = exec.enqueue({ operationId: 'm1', sourceSessionId: 's22', payload: { text: 'q1' } })
  const q2 = exec.enqueue({ operationId: 'm2', sourceSessionId: 's22', payload: { text: 'q2' } })
  const q3 = exec.enqueue({ operationId: 'm3', sourceSessionId: 's22', payload: { text: 'q3' } })
  const q4 = exec.enqueue({ operationId: 'm4', sourceSessionId: 's22', payload: { text: 'q4' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's22', itemId: e0.reservedForDispatch!.item.itemId, runId: e0.reservedForDispatch!.runId, expectedWriterGeneration: e0.reservedForDispatch!.writerGeneration, expectedItemVersion: e0.reservedForDispatch!.itemVersion, engineGeneration: '5:1700000000000', wireId: 1 })
  exec.operate({ operationId: 'st-q3', sourceSessionId: 's22', action: 'steer_item', itemId: q3.item.itemId, expectedVersion: q3.item.version })
  const queuedIds = exec.getSnapshot('s22').queue.filter((x: any) => x.state === 'queued').map((x: any) => x.itemId)
  assert.deepEqual(queuedIds, [q3.item.itemId, q1.item.itemId, q2.item.itemId, q4.item.itemId])
}))

test('023: cancelled turn after steer_item automatically clears pause and dispatches steerTargetItemId', withExec(({ exec }) => {
  const e0 = exec.enqueue({ operationId: 'sc0', sourceSessionId: 's23', payload: { text: 'run' } })
  const q1 = exec.enqueue({ operationId: 'sc1', sourceSessionId: 's23', payload: { text: 'q1' } })
  const q2 = exec.enqueue({ operationId: 'sc2', sourceSessionId: 's23', payload: { text: 'q2' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's23', itemId: e0.reservedForDispatch!.item.itemId, runId: e0.reservedForDispatch!.runId, expectedWriterGeneration: e0.reservedForDispatch!.writerGeneration, expectedItemVersion: e0.reservedForDispatch!.itemVersion, engineGeneration: '6:1700000000000', wireId: 1 })
  exec.operate({ operationId: 'st-sc2', sourceSessionId: 's23', action: 'steer_item', itemId: q2.item.itemId, expectedVersion: q2.item.version })
  const settled = exec.onPromptSettled({ sourceSessionId: 's23', operationId: 'sc0', engineGeneration: '6:1700000000000', wireId: 1, stopReason: 'cancelled' })
  assert.equal(settled.nextReservedForDispatch?.item.itemId, q2.item.itemId)
  assert.equal(settled.session.autoDrainPaused, false)
  assert.equal(q1.item.state, 'queued')
}))

test('024: steer_item while active item is still reserved cancels pre-write and dispatches immediately without engine cancel', withExec(({ exec }) => {
  const e0 = exec.enqueue({ operationId: 'sp0', sourceSessionId: 's24', payload: { text: 'reserved' } })
  const q1 = exec.enqueue({ operationId: 'sp1', sourceSessionId: 's24', payload: { text: 'urgent' } })
  const res = exec.operate({ operationId: 'st-pre', sourceSessionId: 's24', action: 'steer_item', itemId: q1.item.itemId, expectedVersion: q1.item.version })
  assert.equal(res.sendEngineCancel, false)
  assert.equal(res.cancelledPreWrite, true)
  assert.equal(res.reservedForDispatch?.item.itemId, q1.item.itemId)
  assert.ok(e0.item.itemId)
}))

test('025: steer_item when session already settled idle clears pause and dispatches immediately', withExec(({ exec, dispatchAndSettle }) => {
  const e0 = exec.enqueue({ operationId: 'si0', sourceSessionId: 's25', payload: { text: 'err' } })
  const q1 = exec.enqueue({ operationId: 'si1', sourceSessionId: 's25', payload: { text: 'steer idle' } })
  dispatchAndSettle('s25', e0.reservedForDispatch, { stopReason: 'error', error: { message: 'fail' } })
  const res = exec.operate({ operationId: 'st-idle', sourceSessionId: 's25', action: 'steer_item', itemId: q1.item.itemId, expectedVersion: q1.item.version })
  assert.equal(res.alreadyEnded, true)
  assert.equal(res.reservedForDispatch?.item.itemId, q1.item.itemId)
}))

test('026: steer_item rejects stale expectedVersion with VERSION_CONFLICT', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'sv0', sourceSessionId: 's26', payload: { text: 'run' } })
  const q1 = exec.enqueue({ operationId: 'sv1', sourceSessionId: 's26', payload: { text: 'q1' } })
  assert.throws(() => {
    exec.operate({ operationId: 'st-ver', sourceSessionId: 's26', action: 'steer_item', itemId: q1.item.itemId, expectedVersion: q1.item.version + 99 })
  }, (err: any) => err?.code === 'VERSION_CONFLICT')
}))

test('027: steer_item rejects wrong expectedRunId with RUN_ID_MISMATCH', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'sr0', sourceSessionId: 's27', payload: { text: 'run' } })
  const q1 = exec.enqueue({ operationId: 'sr1', sourceSessionId: 's27', payload: { text: 'q1' } })
  assert.throws(() => {
    exec.operate({ operationId: 'st-run', sourceSessionId: 's27', action: 'steer_item', itemId: q1.item.itemId, expectedVersion: q1.item.version, expectedRunId: 'run:wrong' })
  }, (err: any) => err?.code === 'RUN_ID_MISMATCH')
}))

test('028: steer_item is blocked when unverified head exists', withExec(({ exec }) => {
  const e0 = exec.enqueue({ engineKey: 'opencode', operationId: 'su0', sourceSessionId: 'opencode:s28', payload: { text: 'lost' } })
  const q1 = exec.enqueue({ engineKey: 'opencode', operationId: 'su1', sourceSessionId: 'opencode:s28', payload: { text: 'q1' } })
  exec.claimAndBindDispatch({ sourceSessionId: 'opencode:s28', itemId: e0.reservedForDispatch!.item.itemId, runId: e0.reservedForDispatch!.runId, expectedWriterGeneration: e0.reservedForDispatch!.writerGeneration, expectedItemVersion: e0.reservedForDispatch!.itemVersion, engineGeneration: '7:1700000000000', wireId: 1 })
  exec.onEngineExited({ engineGeneration: '7:1700000000000', resolveOperationState: () => ({ verdict: 'engine_exited_unverified' }) })
  assert.throws(() => {
    exec.operate({ operationId: 'st-uv', sourceSessionId: 'opencode:s28', action: 'steer_item', itemId: q1.item.itemId, expectedVersion: q1.item.version })
  }, (err: any) => err?.code === 'UNVERIFIED_HEAD_BLOCKING')
}))

test('029: steer_item is blocked when session pause_reason is confirmed_received_still_running', withExec(({ exec }) => {
  const e0 = exec.enqueue({ engineKey: 'opencode', operationId: 'scr0', sourceSessionId: 'opencode:s29', payload: { text: 'in-flight' } })
  const q1 = exec.enqueue({ engineKey: 'opencode', operationId: 'scr1', sourceSessionId: 'opencode:s29', payload: { text: 'q1' } })
  const liveGen = `${process.pid}:${Date.now()}`
  exec.claimAndBindDispatch({ sourceSessionId: 'opencode:s29', itemId: e0.reservedForDispatch!.item.itemId, runId: e0.reservedForDispatch!.runId, expectedWriterGeneration: e0.reservedForDispatch!.writerGeneration, expectedItemVersion: e0.reservedForDispatch!.itemVersion, engineGeneration: liveGen, wireId: 1 })
  exec.recoverOnBrokerStart({ liveEngineGenerations: new Set([liveGen]), liveWireKeys: new Set(), resolveOperationState: () => ({ verdict: 'confirmed_received', operation: { engineGeneration: liveGen } }), reserveReady: false })
  assert.throws(() => {
    exec.operate({ operationId: 'st-cr', sourceSessionId: 'opencode:s29', action: 'steer_item', itemId: q1.item.itemId, expectedVersion: q1.item.version })
  }, (err: any) => err?.code === 'CONFIRMED_RECEIVED_STILL_RUNNING')
}))

test('030: enqueue_and_steer atomically inserts at head and requests cancel in one transaction', withExec(({ exec }) => {
  const e0 = exec.enqueue({ operationId: 'es0', sourceSessionId: 's30', payload: { text: 'run' } })
  const q1 = exec.enqueue({ operationId: 'es1', sourceSessionId: 's30', payload: { text: 'normal' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's30', itemId: e0.reservedForDispatch!.item.itemId, runId: e0.reservedForDispatch!.runId, expectedWriterGeneration: e0.reservedForDispatch!.writerGeneration, expectedItemVersion: e0.reservedForDispatch!.itemVersion, engineGeneration: '9:1700000000000', wireId: 1 })
  const res = exec.operate({ operationId: 'es-urgent', sourceSessionId: 's30', action: 'enqueue_and_steer', itemId: 'queue:es-urgent', payload: { text: 'urgent direct steer' }, expectedRunId: e0.reservedForDispatch!.runId })
  assert.equal(res.sendEngineCancel, true)
  const queued = exec.getSnapshot('s30').queue.filter((x: any) => x.state === 'queued').map((x: any) => x.itemId)
  assert.deepEqual(queued, ['queue:es-urgent', q1.item.itemId])
}))

// ============================================================================
// FAMILY 4 (31–40): Edit, Delete, Reorder, Priority-Next & Start-While-Idle
// ============================================================================

test('031: edit updates queued text and increments item version and session revision', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'ed0', sourceSessionId: 's31', payload: { text: 'run' } })
  const q = exec.enqueue({ operationId: 'ed1', sourceSessionId: 's31', payload: { text: 'old' } })
  const res = exec.operate({ operationId: 'ed-op', sourceSessionId: 's31', action: 'edit', itemId: q.item.itemId, expectedVersion: q.item.version, patch: { text: 'new text' } })
  assert.equal(res.item.payload.normalizedText, 'new text')
  assert.equal(res.item.version, q.item.version + 1)
}))

test('032: text-only edit preserves image_ref blocks inside payload.prompt and materializes verbatim on dispatch', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'ei0', sourceSessionId: 's32', payload: { text: 'run' } })
  const q = exec.enqueue({ operationId: 'ei1', sourceSessionId: 's32', payload: { prompt: [{ type: 'text', text: 'old' }, { type: 'image', mimeType: 'image/png', data: 'QUJD' }] } })
  const res = exec.operate({ operationId: 'ei-op', sourceSessionId: 's32', action: 'edit', itemId: q.item.itemId, expectedVersion: q.item.version, patch: { text: 'updated' } })
  assert.equal(res.item.payload.prompt.length, 2)
  assert.equal(res.item.payload.prompt[0].text, 'updated')
  assert.equal(res.item.payload.prompt[1].type, 'image_ref')
  assert.equal(res.item.payload.prompt[1].data, undefined)
  const dispatchedPrompt = materializePromptBlocksForDispatch(res.item.payload.prompt)
  assert.equal(dispatchedPrompt[1].type, 'image')
  assert.equal(dispatchedPrompt[1].data, 'QUJD')
}))

test('033: edit preserves structuredInput attached-file receipt text while updating user text', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'ef0', sourceSessionId: 's33', payload: { text: 'run' } })
  const q = exec.enqueue({
    operationId: 'ef1',
    sourceSessionId: 's33',
    payload: {
      text: 'before',
      structuredInput: [
        { type: 'text', text: 'before' },
        { type: 'text', text: 'Attached file "spec.pdf": "/tmp/spec.pdf"' },
      ],
    },
  })
  const res = exec.operate({ operationId: 'ef-op', sourceSessionId: 's33', action: 'edit', itemId: q.item.itemId, expectedVersion: q.item.version, patch: { text: 'after' } })
  assert.equal(res.item.payload.structuredInput[0].text, 'after')
  assert.equal(res.item.payload.structuredInput[1].text, 'Attached file "spec.pdf": "/tmp/spec.pdf"')
}))

test('034: edit rejects stale expectedVersion with VERSION_CONFLICT', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'ev0', sourceSessionId: 's34', payload: { text: 'run' } })
  const q = exec.enqueue({ operationId: 'ev1', sourceSessionId: 's34', payload: { text: 'v1' } })
  exec.operate({ operationId: 'ev-op1', sourceSessionId: 's34', action: 'edit', itemId: q.item.itemId, expectedVersion: q.item.version, patch: { text: 'v2' } })
  assert.throws(() => {
    exec.operate({ operationId: 'ev-op2', sourceSessionId: 's34', action: 'edit', itemId: q.item.itemId, expectedVersion: q.item.version, patch: { text: 'v3' } })
  }, (err: any) => err?.code === 'VERSION_CONFLICT')
}))

test('035: edit rejects dispatching item with ITEM_NOT_EDITABLE', withExec(({ exec }) => {
  const e0 = exec.enqueue({ operationId: 'en0', sourceSessionId: 's35', payload: { text: 'run' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's35', itemId: e0.reservedForDispatch!.item.itemId, runId: e0.reservedForDispatch!.runId, expectedWriterGeneration: e0.reservedForDispatch!.writerGeneration, expectedItemVersion: e0.reservedForDispatch!.itemVersion, engineGeneration: '10:1700000000000', wireId: 1 })
  assert.throws(() => {
    exec.operate({ operationId: 'en-op', sourceSessionId: 's35', action: 'edit', itemId: e0.item.itemId, expectedVersion: 3, patch: { text: 'nope' } })
  }, (err: any) => err?.code === 'ITEM_NOT_EDITABLE')
}))

test('036: remove deletes middle queued item without disturbing head or tail', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'rm0', sourceSessionId: 's36', payload: { text: 'run' } })
  const q1 = exec.enqueue({ operationId: 'rm1', sourceSessionId: 's36', payload: { text: 'q1' } })
  const q2 = exec.enqueue({ operationId: 'rm2', sourceSessionId: 's36', payload: { text: 'q2' } })
  const q3 = exec.enqueue({ operationId: 'rm3', sourceSessionId: 's36', payload: { text: 'q3' } })
  exec.operate({ operationId: 'rm-op', sourceSessionId: 's36', action: 'remove', itemId: q2.item.itemId, expectedVersion: q2.item.version })
  const ids = exec.getSnapshot('s36').queue.filter((x: any) => x.state === 'queued').map((x: any) => x.itemId)
  assert.deepEqual(ids, [q1.item.itemId, q3.item.itemId])
}))

test('037: remove rejects stale expectedVersion with VERSION_CONFLICT', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'rv0', sourceSessionId: 's37', payload: { text: 'run' } })
  const q = exec.enqueue({ operationId: 'rv1', sourceSessionId: 's37', payload: { text: 'q' } })
  assert.throws(() => {
    exec.operate({ operationId: 'rv-rm', sourceSessionId: 's37', action: 'remove', itemId: q.item.itemId, expectedVersion: q.item.version + 5 })
  }, (err: any) => err?.code === 'VERSION_CONFLICT')
}))

test('038: reorder resequences 4 queued items atomically and rejects mismatched/duplicate lists', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'ro0', sourceSessionId: 's38', payload: { text: 'run' } })
  const q1 = exec.enqueue({ operationId: 'ro1', sourceSessionId: 's38', payload: { text: '1' } })
  const q2 = exec.enqueue({ operationId: 'ro2', sourceSessionId: 's38', payload: { text: '2' } })
  const q3 = exec.enqueue({ operationId: 'ro3', sourceSessionId: 's38', payload: { text: '3' } })
  const q4 = exec.enqueue({ operationId: 'ro4', sourceSessionId: 's38', payload: { text: '4' } })
  const rev = exec.getSnapshot('s38').revision
  assert.throws(() => {
    exec.operate({ operationId: 'ro-bad', sourceSessionId: 's38', action: 'reorder', expectedRevision: rev, orderedItemIds: [q1.item.itemId, q1.item.itemId] })
  }, (err: any) => err?.code === 'INVALID_REORDER')
  exec.operate({ operationId: 'ro-ok', sourceSessionId: 's38', action: 'reorder', expectedRevision: rev, orderedItemIds: [q4.item.itemId, q2.item.itemId, q1.item.itemId, q3.item.itemId] })
  const ids = exec.getSnapshot('s38').queue.filter((x: any) => x.state === 'queued').map((x: any) => x.itemId)
  assert.deepEqual(ids, [q4.item.itemId, q2.item.itemId, q1.item.itemId, q3.item.itemId])
}))

test('039: start_item on paused idle session jumps item #2 ahead of #1 and clears pause', withExec(({ exec, dispatchAndSettle }) => {
  const e0 = exec.enqueue({ operationId: 'si0', sourceSessionId: 's39', payload: { text: 'err' } })
  const q1 = exec.enqueue({ operationId: 'si1', sourceSessionId: 's39', payload: { text: 'first' } })
  const q2 = exec.enqueue({ operationId: 'si2', sourceSessionId: 's39', payload: { text: 'second' } })
  dispatchAndSettle('s39', e0.reservedForDispatch, { stopReason: 'error', error: { message: 'fail' } })
  const started = exec.operate({ operationId: 'start-2', sourceSessionId: 's39', action: 'start_item', itemId: q2.item.itemId, expectedVersion: q2.item.version })
  assert.equal(started.reservedForDispatch?.item.itemId, q2.item.itemId)
  assert.equal(started.session.autoDrainPaused, false)
  const remaining = exec.getSnapshot('s39').queue.filter((x: any) => x.state === 'queued').map((x: any) => x.itemId)
  assert.deepEqual(remaining, [q1.item.itemId])
}))

test('040: start_item rejects SESSION_BUSY when another turn is running without cancelling it', withExec(({ exec }) => {
  const e0 = exec.enqueue({ operationId: 'sb0', sourceSessionId: 's40', payload: { text: 'run' } })
  const q1 = exec.enqueue({ operationId: 'sb1', sourceSessionId: 's40', payload: { text: 'wait' } })
  assert.throws(() => {
    exec.operate({ operationId: 'start-busy', sourceSessionId: 's40', action: 'start_item', itemId: q1.item.itemId, expectedVersion: q1.item.version })
  }, (err: any) => err?.code === 'SESSION_BUSY')
  assert.equal(exec.getSnapshot('s40').session.activeRunId, e0.reservedForDispatch!.runId)
}))

// ============================================================================
// FAMILY 5 (41–50): Crash Recovery, Fencing, DB Migration & Unverified Resolution
// ============================================================================

test('041: startup migration heals orphaned terminal(completed)+auto_drain_paused=1+user_paused=0+pause_reason=NULL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q100-m41-'))
  try {
    const dbPath = path.join(dir, 'ex.sqlite')
    const ex1 = createSessionExecutor(dbPath, { brokerId: 'b1' })
    ex1.close()
    const raw = new DatabaseSync(dbPath)
    raw.prepare(`INSERT INTO executor_sessions (source_session_id, engine_key, access_mode, owner_broker_id, writer_generation, phase, terminal_kind, auto_drain_paused, user_paused, pause_reason, foreground_settled, revision, created_at, updated_at) VALUES ('opencode:s41', 'opencode', 'managed', 'b1', 1, 'terminal', 'completed', 1, 0, NULL, 1, 3, 1000, 1000)`).run()
    raw.close()
    const ex2 = createSessionExecutor(dbPath, { brokerId: 'b2' })
    assert.equal(ex2.getSnapshot('opencode:s41').session.autoDrainPaused, false)
    ex2.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('042: startup migration backfills explicit pause_reason for aborted/error/interrupted NULL-reason rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q100-m42-'))
  try {
    const dbPath = path.join(dir, 'ex.sqlite')
    const ex1 = createSessionExecutor(dbPath, { brokerId: 'b1' })
    ex1.close()
    const raw = new DatabaseSync(dbPath)
    for (const [sid, tk] of [['opencode:sa', 'aborted'], ['opencode:se', 'error'], ['opencode:si', 'interrupted']]) {
      raw.prepare(`INSERT INTO executor_sessions (source_session_id, engine_key, access_mode, owner_broker_id, writer_generation, phase, terminal_kind, auto_drain_paused, user_paused, pause_reason, foreground_settled, revision, created_at, updated_at) VALUES (?, 'opencode', 'managed', 'b1', 1, 'terminal', ?, 1, 0, NULL, 1, 3, 1000, 1000)`).run(sid, tk)
    }
    raw.close()
    const ex2 = createSessionExecutor(dbPath, { brokerId: 'b2' })
    assert.equal(ex2.getSnapshot('opencode:sa').session.pauseReason, 'user_cancel')
    assert.equal(ex2.getSnapshot('opencode:se').session.pauseReason, 'turn_error')
    assert.equal(ex2.getSnapshot('opencode:si').session.pauseReason, 'broker_engine_exit')
    ex2.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('043: startup preserves historical Antigravity Desktop access mode for explicit migration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q100-m43-'))
  try {
    const dbPath = path.join(dir, 'ex.sqlite')
    const ex1 = createSessionExecutor(dbPath, { brokerId: 'b1' })
    ex1.close()
    const raw = new DatabaseSync(dbPath)
    raw.prepare(`INSERT INTO executor_sessions (source_session_id, engine_key, access_mode, owner_broker_id, writer_generation, phase, foreground_settled, revision, created_at, updated_at) VALUES ('s43', 'antigravity-desktop', 'external_desktop', 'b1', 1, 'idle', 1, 1, 1000, 1000)`).run()
    raw.close()
    const ex2 = createSessionExecutor(dbPath, { brokerId: 'b2' })
    const row = ex2.db.prepare('SELECT access_mode FROM executor_sessions WHERE source_session_id = ?').get('s43')
    assert.equal(row?.access_mode, 'external_desktop')
    ex2.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('044: cold recovery requeues guaranteed pre-write reserved item and reserves it cleanly', withExec(({ exec }) => {
  const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'pre-rec', sourceSessionId: 'opencode:s44', payload: { text: 'never sent' } })
  const rec = exec.recoverOnBrokerStart({ liveEngineGenerations: new Set(), liveWireKeys: new Set(), resolveOperationState: () => ({ verdict: 'confirmed_not_sent' }), reserveReady: true })
  assert.equal(rec.readyToDispatch.length, 1)
  assert.equal(rec.readyToDispatch[0].item.itemId, e1.item.itemId)
}))

test('045: cold recovery with zero receipt marks dispatching head unverified and pauses queue', withExec(({ exec }) => {
  const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'uv-rec', sourceSessionId: 'opencode:s45', payload: { text: 'maybe sent' } })
  exec.claimAndBindDispatch({ sourceSessionId: 'opencode:s45', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '11:1700000000000', wireId: 1 })
  exec.recoverOnBrokerStart({ liveEngineGenerations: new Set(), liveWireKeys: new Set(), resolveOperationState: () => ({ verdict: 'broker_tracking_lost' }), reserveReady: true })
  const snap = exec.getSnapshot('opencode:s45')
  assert.equal(snap.session.autoDrainPaused, true)
  assert.equal(snap.session.pauseReason, 'broker_tracking_lost')
  assert.equal(snap.queue[0].state, 'unverified')
}))

test('046: resolve_unverified(skip_and_continue) skips unverified head and drains next queued item', withExec(({ exec, receipts }) => {
  const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'uv-skip-1', sourceSessionId: 'opencode:s46', payload: { text: 'lost' } })
  const e2 = exec.enqueue({ engineKey: 'opencode', operationId: 'uv-skip-2', sourceSessionId: 'opencode:s46', payload: { text: 'next' } })
  exec.claimAndBindDispatch({
    sourceSessionId: 'opencode:s46',
    itemId: e1.reservedForDispatch!.item.itemId,
    runId: e1.reservedForDispatch!.runId,
    expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration,
    expectedItemVersion: e1.reservedForDispatch!.itemVersion,
    engineGeneration: '12:1700000000000',
    wireId: 1,
    receiptStore: receipts,
    receiptPrepareArgs: { operationId: 'uv-skip-1', sourceSessionId: 'opencode:s46', engineKey: 'opencode', engineGeneration: '12:1700000000000', wireId: 1, prompt: [{ type: 'text', text: 'lost' }] },
  })
  receipts.recordEngineExit({ engineGeneration: '12:1700000000000', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' })
  const probeFn = (opId: string) => receipts.recoverOperation({ operationId: opId, engineAlive: false, wireInFlight: false, probeEvidence: () => ({ kind: 'absent', rotated: false, hasPartialTail: false, reason: 'not_found' }) })
  exec.recoverOnBrokerStart({ liveEngineGenerations: new Set(), liveWireKeys: new Set(), receiptStore: receipts, resolveOperationState: probeFn, reserveReady: false })
  const uv = exec.getSnapshot('opencode:s46').queue.find((q: any) => q.state === 'unverified')
  const res = exec.operate({
    operationId: 'res-skip',
    sourceSessionId: 'opencode:s46',
    action: 'resolve_unverified',
    itemId: uv.itemId,
    expectedVersion: uv.version,
    choice: 'skip_and_continue',
    receiptStore: receipts,
    resolveOperationState: probeFn,
  })
  assert.equal(res.reservedForDispatch?.item.itemId, e2.item.itemId)
}))

test('047: resolve_unverified(resend_copy) creates fresh copy with new operationId and reserves it', withExec(({ exec, receipts }) => {
  const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'uv-rs-1', sourceSessionId: 'opencode:s47', payload: { text: 'resend me' } })
  exec.claimAndBindDispatch({
    sourceSessionId: 'opencode:s47',
    itemId: e1.reservedForDispatch!.item.itemId,
    runId: e1.reservedForDispatch!.runId,
    expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration,
    expectedItemVersion: e1.reservedForDispatch!.itemVersion,
    engineGeneration: '13:1700000000000',
    wireId: 1,
    receiptStore: receipts,
    receiptPrepareArgs: { operationId: 'uv-rs-1', sourceSessionId: 'opencode:s47', engineKey: 'opencode', engineGeneration: '13:1700000000000', wireId: 1, prompt: [{ type: 'text', text: 'resend me' }] },
  })
  receipts.recordEngineExit({ engineGeneration: '13:1700000000000', engineKey: 'opencode', exitCode: 1, signal: 'SIGKILL' })
  const probeFn = (opId: string) => receipts.recoverOperation({ operationId: opId, engineAlive: false, wireInFlight: false, probeEvidence: () => ({ kind: 'absent', rotated: false, hasPartialTail: false, reason: 'not_found' }) })
  exec.recoverOnBrokerStart({ liveEngineGenerations: new Set(), liveWireKeys: new Set(), receiptStore: receipts, resolveOperationState: probeFn, reserveReady: false })
  const uv = exec.getSnapshot('opencode:s47').queue.find((q: any) => q.state === 'unverified')
  const res = exec.operate({
    operationId: 'res-copy',
    sourceSessionId: 'opencode:s47',
    action: 'resolve_unverified',
    itemId: uv.itemId,
    expectedVersion: uv.version,
    choice: 'resend_copy',
    receiptStore: receipts,
    resolveOperationState: probeFn,
  })
  assert.ok(res.reservedForDispatch)
  assert.notEqual(res.reservedForDispatch.item.operationId, 'uv-rs-1')
  assert.equal(res.reservedForDispatch.item.payload.normalizedText, 'resend me')
}))

test('048: resolve_unverified refuses resend_copy when live evidence proves settled receipt', withExec(({ exec, receipts }) => {
  const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'uv-pos-1', sourceSessionId: 'opencode:s48', payload: { text: 'actually settled' } })
  exec.claimAndBindDispatch({
    sourceSessionId: 'opencode:s48',
    itemId: e1.reservedForDispatch!.item.itemId,
    runId: e1.reservedForDispatch!.runId,
    expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration,
    expectedItemVersion: e1.reservedForDispatch!.itemVersion,
    engineGeneration: '14:1700000000000',
    wireId: 1,
    receiptStore: receipts,
    receiptPrepareArgs: { operationId: 'uv-pos-1', sourceSessionId: 'opencode:s48', engineKey: 'opencode', method: 'session/prompt', payload: { prompt: [{ type: 'text', text: 'actually settled' }] } },
  })
  exec.recoverOnBrokerStart({ liveEngineGenerations: new Set(), liveWireKeys: new Set(), resolveOperationState: () => ({ verdict: 'broker_tracking_lost' }), reserveReady: false })
  const uv = exec.getSnapshot('opencode:s48').queue.find((q: any) => q.state === 'unverified')
  receipts.recordNativeResponse({ operationId: 'uv-pos-1', engineGeneration: '14:1700000000000', wireId: 1, result: { stopReason: 'end_turn' }, stopReason: 'end_turn' })
  const res = exec.operate({
    operationId: 'res-pos',
    sourceSessionId: 'opencode:s48',
    action: 'resolve_unverified',
    itemId: uv.itemId,
    expectedVersion: uv.version,
    choice: 'resend_copy',
    receiptStore: receipts,
    resolveOperationState: () => ({ verdict: 'settled', stopReason: 'end_turn' }),
  })
  assert.equal(res.autoUnlockedByReceipt, true)
  assert.equal(res.copyItem, null)
  assert.equal(exec.getSnapshot('opencode:s48').queue.length, 0)
}))

test('049: live foreign broker lease prevents second broker from stealing active session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q100-m49-'))
  try {
    const dbPath = path.join(dir, 'ex.sqlite')
    const b1 = createSessionExecutor(dbPath, { brokerId: 'broker-alive-1' })
    const b2 = createSessionExecutor(dbPath, { brokerId: 'broker-challenger-2' })
    try {
      b1.enqueue({ operationId: 'f-1', sourceSessionId: 's49', payload: { text: 'owned by b1' } })
      assert.throws(() => {
        b2.acquireSessionOwnership({ sourceSessionId: 's49' })
      }, (err: any) => err?.code === 'SESSION_OWNED_BY_LIVE_BROKER')
    } finally { b1.close(); b2.close() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('050: dead foreign broker lease allows immediate takeover by new broker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q100-m50-'))
  try {
    const dbPath = path.join(dir, 'ex.sqlite')
    const b1 = createSessionExecutor(dbPath, { brokerId: 'broker-dead-1' })
    b1.enqueue({ operationId: 'f-2', sourceSessionId: 's50', payload: { text: 'owned by dead' } })
    b1.close()
    const b2 = createSessionExecutor(dbPath, { brokerId: 'broker-new-2' })
    try {
      const owned = b2.acquireSessionOwnership({ sourceSessionId: 's50' })
      assert.equal(owned.ownerBrokerId, 'broker-new-2')
    } finally { b2.close() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ============================================================================
// FAMILY 6 (51–60): Background Tasks (`waiting_background`) & Queue Holding
// ============================================================================

test('051: foreground settle with active background task enters waiting_background and holds queue', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'bg1', sourceSessionId: 's51', payload: { text: 'spawn bg' } })
  exec.enqueue({ operationId: 'bg2', sourceSessionId: 's51', payload: { text: 'wait behind bg' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's51', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '15:1700000000000', wireId: 1 })
  exec.updateBackgroundTasks({ sourceSessionId: 's51', runId: e1.reservedForDispatch!.runId, observationSeq: 1, tasks: [{ id: 't1', status: 'running' }] })
  const settled = exec.onPromptSettled({ sourceSessionId: 's51', operationId: 'bg1', engineGeneration: '15:1700000000000', wireId: 1, stopReason: 'end_turn' })
  assert.equal(settled.waitingBackground, true)
  assert.equal(settled.nextReservedForDispatch, null)
  assert.equal(exec.getSnapshot('s51').session.phase, 'waiting_background')
}))

test('052: clearing background tasks transitions waiting_background -> completed and auto-drains queued item', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'bgc1', sourceSessionId: 's52', payload: { text: 'spawn bg' } })
  const e2 = exec.enqueue({ operationId: 'bgc2', sourceSessionId: 's52', payload: { text: 'auto drain' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's52', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '16:1700000000000', wireId: 1 })
  exec.updateBackgroundTasks({ sourceSessionId: 's52', runId: e1.reservedForDispatch!.runId, observationSeq: 1, tasks: [{ id: 't1', status: 'running' }] })
  exec.onPromptSettled({ sourceSessionId: 's52', operationId: 'bgc1', engineGeneration: '16:1700000000000', wireId: 1, stopReason: 'end_turn' })
  const cleared = exec.updateBackgroundTasks({ sourceSessionId: 's52', runId: e1.reservedForDispatch!.runId, observationSeq: 2, tasks: [], detachedWithoutNotice: false, dbNotFullyIdle: false })
  assert.equal(cleared.completedAfterWait, true)
  assert.equal(cleared.nextReservedForDispatch?.item.itemId, e2.item.itemId)
}))

test('053: stale out-of-order observationSeq in updateBackgroundTasks is ignored', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'bgs1', sourceSessionId: 's53', payload: { text: 'bg' } })
  exec.updateBackgroundTasks({ sourceSessionId: 's53', runId: e1.reservedForDispatch!.runId, observationSeq: 5, tasks: [{ id: 't1', status: 'running' }] })
  const stale = exec.updateBackgroundTasks({ sourceSessionId: 's53', runId: e1.reservedForDispatch!.runId, observationSeq: 3, tasks: [] })
  assert.equal(stale.applied, false)
  assert.equal(stale.reason, 'stale_observation_seq')
}))

test('054: stopReasonMissing with active source DB holds waiting_background', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'bga1', sourceSessionId: 's54', payload: { text: 'bg' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's54', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '17:1700000000000', wireId: 1 })
  const settled = exec.onPromptSettled({ sourceSessionId: 's54', operationId: 'bga1', engineGeneration: '17:1700000000000', wireId: 1, stopReasonMissing: true, observedBg: { state: 'active' } })
  assert.equal(settled.waitingBackground, true)
  assert.equal(settled.dbProbeState, 'active')
}))

test('055: stopReasonMissing with unreadable source DB fails closed into waiting_background', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'bgu1', sourceSessionId: 's55', payload: { text: 'bg' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's55', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '18:1700000000000', wireId: 1 })
  const settled = exec.onPromptSettled({ sourceSessionId: 's55', operationId: 'bgu1', engineGeneration: '18:1700000000000', wireId: 1, stopReasonMissing: true, observedBg: { state: 'unreadable' } })
  assert.equal(settled.waitingBackground, true)
  assert.equal(settled.dbProbeState, 'unreadable')
}))

test('056: onSourceBackgroundObserved(idle) completes waiting_background and drains queued item with 0 clients', withExec(({ exec }) => {
  const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'bgo1', sourceSessionId: 'opencode:s56', payload: { text: 'bg' } })
  const e2 = exec.enqueue({ engineKey: 'opencode', operationId: 'bgo2', sourceSessionId: 'opencode:s56', payload: { text: 'next' } })
  exec.claimAndBindDispatch({ sourceSessionId: 'opencode:s56', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '19:1700000000000', wireId: 1 })
  exec.onPromptSettled({ sourceSessionId: 'opencode:s56', operationId: 'bgo1', engineGeneration: '19:1700000000000', wireId: 1, stopReasonMissing: true, observedBg: { state: 'active' } })
  const obs = exec.onSourceBackgroundObserved({ sourceSessionId: 'opencode:s56', runId: e1.reservedForDispatch!.runId, probeState: 'idle' })
  assert.equal(obs.completed, true)
  assert.equal(obs.terminalKind, 'completed')
  assert.equal(obs.nextReservedForDispatch?.item.itemId, e2.item.itemId)
}))

test('057: onSourceBackgroundObserved refuses completed when engine exit was recorded', withExec(({ exec, receipts }) => {
  const e1 = exec.enqueue({ engineKey: 'opencode', operationId: 'bgx1', sourceSessionId: 'opencode:s57', payload: { text: 'bg' } })
  exec.enqueue({ engineKey: 'opencode', operationId: 'bgx2', sourceSessionId: 'opencode:s57', payload: { text: 'hold' } })
  exec.claimAndBindDispatch({ sourceSessionId: 'opencode:s57', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '20:1700000000000', wireId: 1 })
  exec.onPromptSettled({ sourceSessionId: 'opencode:s57', operationId: 'bgx1', engineGeneration: '20:1700000000000', wireId: 1, stopReasonMissing: true, observedBg: { state: 'active' } })
  receipts.recordEngineExit({ engineGeneration: '20:1700000000000', engineKey: 'opencode', code: 1, signal: null })
  const obs = exec.onSourceBackgroundObserved({ sourceSessionId: 'opencode:s57', runId: e1.reservedForDispatch!.runId, probeState: 'idle', receiptStore: receipts })
  assert.equal(obs.terminalKind, 'interrupted')
  assert.equal(obs.nextReservedForDispatch, null)
  assert.equal(obs.session.pauseReason, 'broker_engine_exit')
}))

test('058: cancel_run during waiting_background requests engine cancel and pauses queue', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'bgk1', sourceSessionId: 's58', payload: { text: 'bg' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's58', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '21:1700000000000', wireId: 1 })
  exec.onPromptSettled({ sourceSessionId: 's58', operationId: 'bgk1', engineGeneration: '21:1700000000000', wireId: 1, stopReasonMissing: true, observedBg: { state: 'active' } })
  const c = exec.operate({ operationId: 'bg-cancel', sourceSessionId: 's58', action: 'cancel_run', expectedRunId: e1.reservedForDispatch!.runId })
  assert.equal(c.sendEngineCancel, true)
  assert.equal(c.session.pauseReason, 'user_cancel')
}))

test('059: steer_item during waiting_background promotes item and sets steer_resume_after_cancel', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'bgst1', sourceSessionId: 's59', payload: { text: 'bg' } })
  const e2 = exec.enqueue({ operationId: 'bgst2', sourceSessionId: 's59', payload: { text: 'steer bg' } })
  exec.claimAndBindDispatch({ sourceSessionId: 's59', itemId: e1.reservedForDispatch!.item.itemId, runId: e1.reservedForDispatch!.runId, expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration, expectedItemVersion: e1.reservedForDispatch!.itemVersion, engineGeneration: '22:1700000000000', wireId: 1 })
  exec.onPromptSettled({ sourceSessionId: 's59', operationId: 'bgst1', engineGeneration: '22:1700000000000', wireId: 1, stopReasonMissing: true, observedBg: { state: 'active' } })
  const st = exec.operate({ operationId: 'bg-steer', sourceSessionId: 's59', action: 'steer_item', itemId: e2.item.itemId, expectedVersion: e2.item.version })
  assert.equal(st.sendEngineCancel, true)
  assert.equal(st.session.pauseReason, 'steer_resume_after_cancel')
}))

test('060: updateBackgroundTasks rejects non-owner broker attempt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q100-m60-'))
  try {
    const dbPath = path.join(dir, 'ex.sqlite')
    const b1 = createSessionExecutor(dbPath, { brokerId: 'owner-1' })
    const b2 = createSessionExecutor(dbPath, { brokerId: 'other-2' })
    try {
      const e1 = b1.enqueue({ operationId: 'bgf1', sourceSessionId: 's60', payload: { text: 'bg' } })
      const r = b2.updateBackgroundTasks({ sourceSessionId: 's60', runId: e1.reservedForDispatch!.runId, observationSeq: 1, tasks: [] })
      assert.equal(r.applied, false)
      assert.equal(r.reason, 'owned_by_other_broker')
    } finally { b1.close(); b2.close() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ============================================================================
// FAMILY 7 (61–70): Engine ownership and queue controls
// ============================================================================

test('063: a stale Cursor binding cannot enqueue into another isolated Cursor session', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'dm1', sourceSessionId: 'cursor:sd63', engineKey: 'cursor:sd63', payload: { text: 'first' } })
  assert.throws(() => {
    exec.enqueue({ operationId: 'dm2', sourceSessionId: 'cursor:sd63', engineKey: 'cursor:other', payload: { text: 'wrong engine' } })
  }, (err: any) => err?.code === 'ENGINE_KEY_MISMATCH')
}))

test('067: reserveReadyForEngine(opencode) wakes ONLY unpaused OpenCode sessions after cold-start release, leaving Claude queued', withExec(({ exec }) => {
  const c1 = exec.enqueue({ operationId: 'rc1', sourceSessionId: 'claude:shared', engineKey: 'claude', payload: { text: 'c1' } })
  const d1 = exec.enqueue({ operationId: 'rd1', sourceSessionId: 'opencode:shared', engineKey: 'opencode', payload: { text: 'd1' } })
  // Simulate cold-start Broker releasing both reservations back to `queued` because engines were not yet live
  exec.releaseReservedBeforeWrite({
    sourceSessionId: 'claude:shared',
    itemId: c1.reservedForDispatch!.item.itemId,
    runId: c1.reservedForDispatch!.runId,
    expectedWriterGeneration: c1.reservedForDispatch!.writerGeneration,
    expectedItemVersion: c1.reservedForDispatch!.itemVersion,
    retryable: true,
    errorCode: 'ENGINE_NOT_READY',
    errorMessage: 'cold start',
  })
  exec.releaseReservedBeforeWrite({
    sourceSessionId: 'opencode:shared',
    itemId: d1.reservedForDispatch!.item.itemId,
    runId: d1.reservedForDispatch!.runId,
    expectedWriterGeneration: d1.reservedForDispatch!.writerGeneration,
    expectedItemVersion: d1.reservedForDispatch!.itemVersion,
    retryable: true,
    errorCode: 'ENGINE_NOT_READY',
    errorMessage: 'cold start',
  })
  const readyOpenCode = exec.reserveReadyForEngine('opencode')
  assert.deepEqual(readyOpenCode.map((r: any) => r.item.sourceSessionId), ['opencode:shared'])
  assert.equal(exec.getSnapshot('claude:shared').queue[0].state, 'queued')
  const readyClaude = exec.reserveReadyForEngine('claude')
  assert.deepEqual(readyClaude.map((r: any) => r.item.sourceSessionId), ['claude:shared'])
}))

test('068: listRunningSessionDetails isolates opencode vs claude', withExec(({ exec }) => {
  exec.enqueue({ operationId: 'lr1', sourceSessionId: 'claude:shared', engineKey: 'claude', payload: { text: 'c' } })
  exec.enqueue({ operationId: 'lr2', sourceSessionId: 'opencode:shared', engineKey: 'opencode', payload: { text: 'd' } })
  const openCode = exec.listRunningSessionDetails('opencode').map((r: any) => r.sourceSessionId)
  const claude = exec.listRunningSessionDetails('claude').map((r: any) => r.sourceSessionId)
  assert.deepEqual(openCode, ['opencode:shared'])
  assert.deepEqual(claude, ['claude:shared'])
}))

test('069: claimDirectPrompt rejects QUEUE_PAUSED on paused OpenCode session and QUEUE_NON_EMPTY on unpaused OpenCode session with queued head', withExec(({ exec, dispatchAndSettle }) => {
  // Part A: paused OpenCode session with queued head -> QUEUE_PAUSED
  const e1 = exec.enqueue({ operationId: 'dn1', sourceSessionId: 'opencode:sd69', engineKey: 'opencode', payload: { text: 'err' } })
  exec.enqueue({ operationId: 'dn2', sourceSessionId: 'opencode:sd69', engineKey: 'opencode', payload: { text: 'q' } })
  dispatchAndSettle('opencode:sd69', e1.reservedForDispatch, { stopReason: 'error', error: { message: 'e' } })
  const cPaused = exec.claimDirectPrompt({ sourceSessionId: 'opencode:sd69', engineKey: 'opencode', operationId: 'dn3', payload: { text: 'bypass' } })
  assert.equal(cPaused.outcome, 'conflict')
  assert.equal(cPaused.code, 'QUEUE_PAUSED')

  // Part B: unpaused idle OpenCode session with queued head (after cold-start release) -> QUEUE_NON_EMPTY
  const u1 = exec.enqueue({ operationId: 'dn4', sourceSessionId: 'opencode:sd69b', engineKey: 'opencode', payload: { text: 'q-unpaused' } })
  exec.releaseReservedBeforeWrite({
    sourceSessionId: 'opencode:sd69b',
    itemId: u1.reservedForDispatch!.item.itemId,
    runId: u1.reservedForDispatch!.runId,
    expectedWriterGeneration: u1.reservedForDispatch!.writerGeneration,
    expectedItemVersion: u1.reservedForDispatch!.itemVersion,
    retryable: true,
    errorCode: 'ENGINE_NOT_READY',
    errorMessage: 'cold start',
  })
  const cNonEmpty = exec.claimDirectPrompt({ sourceSessionId: 'opencode:sd69b', engineKey: 'opencode', operationId: 'dn5', payload: { text: 'bypass2' } })
  assert.equal(cNonEmpty.outcome, 'conflict')
  assert.equal(cNonEmpty.code, 'QUEUE_NON_EMPTY')
}))

test('070: claimDirectPrompt attaches idempotently to existing active OpenCode run', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'da1', sourceSessionId: 'opencode:sd70', engineKey: 'opencode', payload: { text: 'open turn' } })
  const c = exec.claimDirectPrompt({ sourceSessionId: 'opencode:sd70', engineKey: 'opencode', operationId: 'da1', payload: { text: 'open turn' } })
  assert.equal(c.outcome, 'attach_existing')
  assert.equal(c.item.itemId, e1.item.itemId)
}))

// ============================================================================
// FAMILY 8 (71–80): Real RemotePaneSession Proxy + RemoteNativeQueue Projection
// ============================================================================

function makePaneWrapper(ownerOverrides: Record<string, any> = {}) {
  const calls: Array<{ fn: string; args: unknown[] }> = []
  const owner: any = {
    sessionId: 'hhpi:m1:src:opencode:pane-1',
    history: { sourceEpoch: 'ep-1', turnDirectory: null, persist() {}, savedAnchor() { return undefined } },
    projections: { faceOf: () => ({ getSnapshot: () => null, subscribe: () => () => {} }) },
    historyRead: { version: 1, openView: async () => ({}) },
    metadata: { getSnapshot: () => ({}), subscribe: () => () => {} },
    deliveries: { getSnapshot: () => [], subscribe: () => () => {} },
    controlStatus: { getSnapshot: () => null, subscribe: () => () => {} },
    nativeActions: undefined,
    getSnapshot: () => ({ sessionId: 'hhpi:m1:src:opencode:pane-1', pendingSubmissions: [], running: false, subagent: null, openState: 'open', hasMore: false, loadingOlder: false }),
    subscribe: () => () => {},
    registerDeliveryReader: () => () => {},
    reconcilePublishedSubmissions: () => {},
    resolveUnverifiedQueueItem: async (...args: unknown[]) => { calls.push({ fn: 'resolveUnverifiedQueueItem', args }) },
    resumePausedQueue: async (...args: unknown[]) => { calls.push({ fn: 'resumePausedQueue', args }) },
    readQueue: async (...args: unknown[]) => { calls.push({ fn: 'readQueue', args }); return { data: [] } },
    answerQuestion: async (...args: unknown[]) => { calls.push({ fn: 'answerQuestion', args }); return true },
    operate: async (...args: unknown[]) => { calls.push({ fn: 'operate', args }); return { status: 'accepted' } },
    ...ownerOverrides,
  }
  const pane = new Pane(owner as RemoteSourceSession, Promise.resolve({} as any), 'view-1')
  return { pane, calls }
}

test('071: RemotePaneSession forwards resumePausedQueue(expectedRevision) to RemoteSourceSession owner', async () => {
  const { pane, calls } = makePaneWrapper()
  try {
    await pane.resumePausedQueue(42)
    assert.deepEqual(calls, [{ fn: 'resumePausedQueue', args: [42] }])
  } finally { pane.dispose() }
})

test('072: RemotePaneSession forwards resolveUnverifiedQueueItem to RemoteSourceSession owner', async () => {
  const { pane, calls } = makePaneWrapper()
  try {
    await pane.resolveUnverifiedQueueItem('item-1', 3, 'skip_and_continue')
    assert.deepEqual(calls, [{ fn: 'resolveUnverifiedQueueItem', args: ['item-1', 3, 'skip_and_continue'] }])
  } finally { pane.dispose() }
})

test('073: RemotePaneSession forwards readQueue and answerQuestion to owner', async () => {
  const { pane, calls } = makePaneWrapper()
  try {
    await pane.readQueue('thread-9')
    const ok = await pane.answerQuestion('call-1' as any, { answers: [] } as any)
    assert.equal(ok, true)
    assert.equal(calls.length, 2)
    assert.equal(calls[0]!.fn, 'readQueue')
    assert.equal(calls[1]!.fn, 'answerQuestion')
  } finally { pane.dispose() }
})

test('074: disposed RemotePaneSession throws cleanly on resumePausedQueue and resolveUnverifiedQueueItem', async () => {
  const { pane } = makePaneWrapper()
  pane.dispose()
  await assert.rejects(async () => pane.resumePausedQueue(1), /released/i)
  await assert.rejects(async () => pane.resolveUnverifiedQueueItem('i', 1, 'resend_copy'), /released/i)
})

test('075: RemoteNativeQueue projects queueRecovery for user_cancel paused queue without unverified item', async () => {
  const h = makeQueueHarness({
    queuePaused: true,
    pauseReason: 'user_cancel',
    executorRevision: 19,
    rows: [{ id: 'q1', clientUserMessageId: 'op1', version: 1, state: 'queued', input: [{ type: 'text', text: 'after cancel' }] }],
  })
  try {
    await h.queue.refresh()
    const snap = h.getLatest()
    assert.equal(snap?.queueRecovery?.hasUnverified, false)
    assert.equal(snap?.queueRecovery?.queuePaused, true)
    assert.equal(snap?.queueRecovery?.pauseReason, 'user_cancel')
    assert.equal(snap?.queueRecovery?.executorRevision, 19)
  } finally { h.dispose() }
})

test('076: RemoteNativeQueue projects queueRecovery for all 4 non-unverified pause reasons', async () => {
  for (const reason of ['turn_error', 'broker_engine_exit', 'user_paused', 'confirmed_received_still_running']) {
    const h = makeQueueHarness({
      queuePaused: true,
      pauseReason: reason,
      rows: [{ id: 'q1', clientUserMessageId: 'op1', version: 1, state: 'queued', input: [{ type: 'text', text: 'held' }] }],
    })
    try {
      await h.queue.refresh()
      assert.equal(h.getLatest()?.queueRecovery?.pauseReason, reason)
      assert.equal(h.getLatest()?.queueRecovery?.queuePaused, true)
    } finally { h.dispose() }
  }
})

test('077: RemoteNativeQueue sets queueRecovery to null when queue drains empty', async () => {
  const h = makeQueueHarness({
    queuePaused: true,
    pauseReason: 'user_cancel',
    rows: [{ id: 'q1', clientUserMessageId: 'op1', version: 1, state: 'queued', input: [{ type: 'text', text: 'held' }] }],
  })
  try {
    await h.queue.refresh()
    assert.ok(h.getLatest()?.queueRecovery)
    h.setRows([])
    h.setPaused(false, null)
    await h.queue.refresh()
    assert.equal(h.getLatest()?.queueRecovery, null)
  } finally { h.dispose() }
})

test('078: RemoteNativeQueue strips AGY_REMOTE_IMAGES tags from both queue input and unverified preview', async () => {
  const rawTag = '\n<AGY_REMOTE_IMAGES>\nUser attached images. Use view_file to inspect these images before answering.\n["/tmp/a.png"]\n</AGY_REMOTE_IMAGES>'
  const h = makeQueueHarness({
    queuePaused: true,
    pauseReason: 'broker_tracking_lost',
    rows: [{ id: 'u1', clientUserMessageId: 'opu1', version: 2, state: 'unverified', input: [{ type: 'text', text: `hello${rawTag}` }] }],
    unverifiedItem: { itemId: 'u1', operationId: 'opu1', version: 2, previewText: rawTag.trim(), reason: 'lost' },
  })
  try {
    await h.queue.refresh()
    const snap = h.getLatest()!
    assert.equal(JSON.stringify(snap.inbox['next-turn']).includes('AGY_REMOTE_IMAGES'), false)
    assert.equal(snap.queueRecovery?.unverifiedItem?.previewText, '[图片]')
  } finally { h.dispose() }
})

test('079: a source queue removal alone cannot retire a pending submission before the native body handoff', async () => {
  const h = makeQueueHarness({
    rows: [{ id: 'q1', clientUserMessageId: 'op-ghost', version: 1, state: 'queued', input: [{ type: 'text', text: 'queued' }] }],
    deliveries: [{ operation: { operationId: 'op-ghost' }, state: 'owner-accepted' }],
    pendingSubmissions: [{ requestId: 'op-ghost', placement: 'queued', text: 'queued', time: 1, attachments: [] }],
  })
  try {
    await h.queue.refresh()
    assert.deepEqual(h.retired, [])
    h.setRows([])
    await h.queue.refresh()
    const snapshot = h.getLatest()!
    assert.deepEqual(snapshot.inbox['next-turn'], [])
    assert.equal(snapshot.actions['op-ghost']?.delivery, 'confirming')
    assert.deepEqual(h.retired, [])
    assert.deepEqual(h.submittedRequests, [])
  } finally { h.dispose() }
})

test('080: accepted steer preserves local handoff through dequeue and an acknowledged explicit delete retires its exact item', async () => {
  const h = makeQueueHarness({
    status: 'running',
    rows: [
      { id: 'q-st', clientUserMessageId: 'op-st', version: 1, state: 'queued', input: [{ type: 'text', text: 'steer me' }] },
      { id: 'q-rm', clientUserMessageId: 'op-rm', version: 1, state: 'queued', input: [{ type: 'text', text: 'remove me' }] },
    ],
    deliveries: [{ operation: { operationId: 'op-st' }, state: 'owner-accepted' }],
    pendingSubmissions: [{ requestId: 'op-st', placement: 'queued', text: 'steer me', time: 1, attachments: [] }],
  })
  try {
    await h.queue.refresh()
    // Source turn A is still cancelling, so `q-st` remains in server rows after steer
    await h.queue.update('q-st' as any, { kind: 'steer' } as any)
    assert.deepEqual(h.retired, [], 'must NOT retire/hide q-st while source still holds it in queued state')
    assert.equal(h.getLatest()!.inbox['next-turn'].some(m => m.id === 'q-st'), true)
    // Dequeue can precede publication of the native body.
    h.setRows([{ id: 'q-rm', clientUserMessageId: 'op-rm', version: 1, state: 'queued', input: [{ type: 'text', text: 'remove me' }] }])
    await h.queue.refresh()
    assert.deepEqual(h.getLatest()!.inbox['next-turn'].map(row => row.id), ['q-rm'])
    assert.equal(h.getLatest()!.actions['op-st']?.delivery, 'confirming')
    assert.deepEqual(h.retired, [])
    // Explicit remove DOES retire immediately upon accepted deletion
    await h.queue.update('q-rm' as any, { kind: 'remove' } as any)
    assert.deepEqual(h.retired, ['op-rm'])
    assert.deepEqual(h.submittedRequests.map(request => request.method), ['hhpi/queue/steer', 'thread/queue/delete'])
  } finally { h.dispose() }
})

// ============================================================================
// FAMILY 9 (81–90): Zero Poll Storms, Coalescing & Multi-Tab Isolation
// ============================================================================

test('081: NativeActionOwner.publish does NOT notify session B when session A mutates', async () => {
  const actions = new NativeActionOwner({ async call() { return { status: 'accepted', message: 'ok' } }, async receipt() { return { status: 'accepted', message: 'ok' } } })
  actions.setStorage({ storage: new MemoryStorage() as unknown as Storage, scope: 'iso-81' })
  let bNotified = 0
  actions.view('hhpi:m1:src:opencode:sess-B').subscribe(() => { bNotified++ })
  await actions.submit({ sessionId: 'hhpi:m1:src:opencode:sess-A', intent: 'queue:a', kind: 'queue', request: { sourceId: 'src', method: 'hhpi/queue/pause', params: { threadId: 'sess-A' } } })
  assert.equal(bNotified, 0)
  actions.dispose()
})

test('082: NativeActionOwner.publish DOES notify session A when session A mutates', async () => {
  const actions = new NativeActionOwner({ async call() { return { status: 'accepted', message: 'ok' } }, async receipt() { return { status: 'accepted', message: 'ok' } } })
  actions.setStorage({ storage: new MemoryStorage() as unknown as Storage, scope: 'iso-82' })
  let aNotified = 0
  actions.view('hhpi:m1:src:opencode:sess-A').subscribe(() => { aNotified++ })
  await actions.submit({ sessionId: 'hhpi:m1:src:opencode:sess-A', intent: 'queue:a', kind: 'queue', request: { sourceId: 'src', method: 'hhpi/queue/pause', params: { threadId: 'sess-A' } } })
  assert.ok(aNotified >= 1)
  actions.dispose()
})

test('083: true cross-tab storage restore from Tab B writing Session OTHER triggers ZERO notifications or queue/list calls on Tab A Session B', async () => {
  const sharedStorage = new MemoryStorage()
  const h = makeQueueHarness({ sessionId: 'hhpi:m1:src:opencode:sess-B', storage: sharedStorage, scope: 'shared-tabs' })
  const tabBActions = new NativeActionOwner({
    async call() { return { status: 'accepted', message: 'ok' } },
    async receipt() { return { status: 'accepted', message: 'ok' } },
  })
  tabBActions.setStorage({ storage: sharedStorage as unknown as Storage, scope: 'shared-tabs' })
  try {
    // Seed an existing action on sess-B in Tab A so restore() must preserve its exact object identity
    await h.actions.submit({
      sessionId: 'hhpi:m1:src:opencode:sess-B',
      intent: 'queue:seed-b',
      kind: 'queue',
      request: { sourceId: 'src', method: 'hhpi/queue/pause', params: { threadId: 'sess-B' } },
    })
    await h.queue.refresh()
    const listBefore = h.getListCalls()
    let bListenerFired = 0
    const unsub = h.actions.view('hhpi:m1:src:opencode:sess-B').subscribe(() => { bListenerFired++ })
    // Tab B mutates another session in the SAME shared storage, then Tab A handles the cross-tab storage restore
    for (let i = 0; i < 10; i++) {
      await tabBActions.submit({
        sessionId: 'hhpi:m1:src:opencode:sess-OTHER',
        intent: `queue:other-${i}`,
        kind: 'queue',
        request: { sourceId: 'src', method: 'hhpi/queue/pause', params: { threadId: 'sess-OTHER' } },
      })
      await h.actions.restore()
    }
    unsub()
    assert.equal(bListenerFired, 0, 'cross-tab storage restore must preserve unchanged session object identity')
    assert.equal(h.getListCalls(), listBefore)
  } finally {
    tabBActions.dispose()
    h.dispose()
  }
})

test('084: 10 concurrent RemoteNativeQueue.refresh calls coalesce to at most 2 RPCs', async () => {
  const h = makeQueueHarness()
  try {
    await Promise.all(Array.from({ length: 10 }, () => h.queue.refresh()))
    assert.ok(h.getListCalls() <= 2, `expected <=2 coalesced calls, got ${h.getListCalls()}`)
  } finally { h.dispose() }
})

test('085: RemoteNativeQueue.refresh short-circuits with 0 RPCs when source is offline', async () => {
  const h = makeQueueHarness({ status: 'offline' })
  try {
    await h.queue.refresh()
    assert.equal(h.getListCalls(), 0)
  } finally { h.dispose() }
})

test('086: RemoteNativeQueue.observe ignores duplicate already-seen seq boundaries', async () => {
  const h = makeQueueHarness()
  try {
    await h.queue.refresh()
    const before = h.getListCalls()
    h.queue.observe([{ event: { seq: 10, type: 'turn/end', data: {} } } as any])
    await new Promise(r => setTimeout(r, 15))
    const after1 = h.getListCalls()
    h.queue.observe([{ event: { seq: 10, type: 'turn/end', data: {} } } as any])
    await new Promise(r => setTimeout(r, 15))
    assert.equal(after1, before + 1)
    assert.equal(h.getListCalls(), after1)
  } finally { h.dispose() }
})

test('087: RemoteNativeQueue.observe marks user/message rpcId consumed and filters it out of inbox immediately', async () => {
  const h = makeQueueHarness({
    rows: [{ id: 'q-c', clientUserMessageId: 'rpc-99', version: 1, state: 'queued', input: [{ type: 'text', text: 'just sent' }] }],
  })
  try {
    await h.queue.refresh()
    assert.equal(h.getLatest()?.inbox['next-turn'].length, 1)
    h.queue.observe([{ event: { seq: 11, type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-99' } } } } as any])
    assert.equal(h.getLatest()?.inbox['next-turn'].length, 0)
  } finally { h.dispose() }
})

test('088: RemoteNativeQueue.update(edit) preserves image part in submitted thread/queue/update payload while updating text', async () => {
  const h = makeQueueHarness({
    rows: [{ id: 'q-ed', clientUserMessageId: 'op-ed', version: 1, state: 'queued', input: [{ type: 'text', text: 'old' }, { type: 'image', url: 'data:image/png;base64,AA==' }] }],
  })
  try {
    await h.queue.refresh()
    await h.queue.update('q-ed' as any, { kind: 'edit', content: [{ type: 'text', text: 'edited' }] } as any)
    const editReq = h.submittedRequests.find(r => r.method === 'thread/queue/update')
    assert.ok(editReq, 'expected thread/queue/update submission')
    const submittedInput = editReq.params.input
    assert.equal(submittedInput.length, 2)
    assert.equal(submittedInput[0].type, 'text')
    assert.equal(submittedInput[0].text, 'edited')
    assert.equal(submittedInput[1].type, 'image')
    assert.equal(submittedInput[1].url, 'data:image/png;base64,AA==')
  } finally { h.dispose() }
})

test('089: RemoteNativeQueue.update(start) rejects when unverified head blocks the queue', async () => {
  const h = makeQueueHarness({
    rows: [
      { id: 'u1', clientUserMessageId: 'op-u1', version: 1, state: 'unverified', input: [{ type: 'text', text: 'uv' }] },
      { id: 'q2', clientUserMessageId: 'op-q2', version: 1, state: 'queued', input: [{ type: 'text', text: 'behind' }] },
    ],
  })
  try {
    await h.queue.refresh()
    await assert.rejects(() => h.queue.update('q2' as any, { kind: 'start' } as any), /unverified/i)
  } finally { h.dispose() }
})

test('090: RemoteNativeQueue.update(remove) discards local-only pending submission cleanly', async () => {
  const h = makeQueueHarness({
    rows: [],
    deliveries: [{ operation: { operationId: 'local-only-1' }, state: 'confirming' }],
    pendingSubmissions: [{ requestId: 'local-only-1', placement: 'queued', text: 'local', time: 1, attachments: [] }],
  })
  try {
    await h.queue.refresh()
    await h.queue.update('local-only-1' as any, { kind: 'remove' } as any)
    assert.deepEqual(h.discarded, ['local-only-1'])
  } finally { h.dispose() }
})

// ============================================================================
// FAMILY 10 (91–100): 5-Layer Self-Perception & Contradiction Detection
// ============================================================================

test('091: observer detects STUCK_QUEUED_ON_IDLE on managed idle session with unpaused queued item', () => {
  const res = evaluateHostInvariants('linux', { ok: true, engines: [] }, {
    ok: true,
    now: 200_000,
    sessions: [{ source_session_id: 's91', engine_key: 'antigravity', access_mode: 'managed', phase: 'terminal', terminal_kind: 'completed', auto_drain_paused: 0, user_paused: 0, pause_reason: null, updated_at: 100_000 }],
    activeItems: [{ source_session_id: 's91', state: 'queued', item_id: 'q1' }],
  })
  assert.ok(res.issues.some((i: any) => i.code === 'STUCK_QUEUED_ON_IDLE'))
})

test('092: observer detects ORPHANED_SILENT_PAUSE when auto_drain_paused=1 and pause_reason is NULL', () => {
  const res = evaluateHostInvariants('linux', { ok: true, engines: [] }, {
    ok: true,
    now: 200_000,
    sessions: [{ source_session_id: 's92', engine_key: 'antigravity', access_mode: 'managed', phase: 'terminal', terminal_kind: 'completed', auto_drain_paused: 1, user_paused: 0, pause_reason: null, updated_at: 100_000 }],
    activeItems: [{ source_session_id: 's92', state: 'queued', item_id: 'q1' }],
  })
  assert.ok(res.issues.some((i: any) => i.code === 'ORPHANED_SILENT_PAUSE'))
})

test('093: observer detects DETACHED_ENGINE_WITH_BACKLOG when antigravity-desktop has attached=false & bufferedCount>0', () => {
  const res = evaluateHostInvariants('windows', {
    ok: true,
    engines: [{ key: 'antigravity-desktop', pid: 69596, alive: true, attached: false, inFlightCount: 0, bufferedCount: 133, inFlightSessionIds: [] }],
  }, { ok: true, now: 200_000, sessions: [], activeItems: [] })
  assert.ok(res.issues.some((i: any) => i.code === 'DETACHED_ENGINE_WITH_BACKLOG'))
})

test('094: observer detects STALE_DISPATCHING_MISMATCH when SQLite says running/dispatching but Broker inFlight is empty', () => {
  const res = evaluateHostInvariants('linux', { ok: true, engines: [{ key: 'antigravity', alive: true, attached: true, inFlightCount: 0, bufferedCount: 0, inFlightSessionIds: [] }] }, {
    ok: true,
    now: 200_000,
    sessions: [{ source_session_id: 's94', engine_key: 'antigravity', access_mode: 'managed', phase: 'running', auto_drain_paused: 0, updated_at: 100_000 }],
    activeItems: [{ source_session_id: 's94', state: 'dispatching', item_id: 'q1' }],
  })
  assert.ok(res.issues.some((i: any) => i.code === 'STALE_DISPATCHING_MISMATCH'))
})

test('095: visual observer detects SILENT_IDLE_QUEUED_UI when paused queue renders without paused_card', () => {
  const d = evaluateVisualContradictions({
    truth: { phase: 'terminal', autoDrainPaused: true, pauseReason: 'user_cancel', queuedCount: 1, unverifiedCount: 0 },
    dom: { pausedCard: '', resumeBtn: false, unverifiedCard: '', dockAlertText: '', ghostSendingText: '', stopBtn: false, transcriptText: '' },
  })
  assert.ok(d.some((x: string) => x.startsWith('SILENT_IDLE_QUEUED_UI')))
})

test('096: visual observer detects MISSING_RESUME_BUTTON_UI and RESUME_BUTTON_DISABLED_UI', () => {
  const dMissing = evaluateVisualContradictions({
    truth: { phase: 'terminal', autoDrainPaused: true, pauseReason: 'user_cancel', queuedCount: 1, unverifiedCount: 0 },
    dom: { pausedCard: 'Paused', resumeBtn: false, unverifiedCard: '', dockAlertText: '', ghostSendingText: '', stopBtn: false, transcriptText: '' },
  })
  assert.ok(dMissing.some((x: string) => x.startsWith('MISSING_RESUME_BUTTON_UI')))
  const dDisabled = evaluateVisualContradictions({
    truth: { phase: 'terminal', autoDrainPaused: true, pauseReason: 'user_cancel', queuedCount: 1, unverifiedCount: 0 },
    dom: { pausedCard: 'Paused', resumeBtn: true, resumeBtnDisabled: true, unverifiedCard: '', dockAlertText: '', ghostSendingText: '', stopBtn: false, transcriptText: '' },
  })
  assert.ok(dDisabled.some((x: string) => x.startsWith('RESUME_BUTTON_DISABLED_UI')))
})

test('097: visual observer detects RED_ALERT_ERROR_IN_UI and QUEUE_HTTP_ERROR', () => {
  const d = evaluateVisualContradictions({
    truth: { phase: 'terminal', autoDrainPaused: true, pauseReason: 'user_cancel', queuedCount: 1, unverifiedCount: 0 },
    dom: { pausedCard: 'Paused', resumeBtn: true, unverifiedCard: '', dockAlertText: 't.resumePausedQueue is not a function', ghostSendingText: '', stopBtn: false, transcriptText: '' },
    httpErrors: ['HTTP 500 /api/hhpi/nativeCall'],
  })
  assert.ok(d.some((x: string) => x.startsWith('RED_ALERT_ERROR_IN_UI')))
  assert.ok(d.some((x: string) => x.startsWith('QUEUE_HTTP_ERROR')))
})

test('098: visual observer detects GHOST_PENDING_SUBMISSION_UI and MISSING_QUEUED_ITEM_IN_UI', () => {
  const dGhost = evaluateVisualContradictions({
    truth: { phase: 'terminal', autoDrainPaused: false, pauseReason: null, queuedCount: 0, unverifiedCount: 0 },
    dom: { pausedCard: '', resumeBtn: false, unverifiedCard: '', dockAlertText: '', ghostSendingText: '2 条排队消息发送中…', stopBtn: false, transcriptText: '' },
  })
  assert.ok(dGhost.some((x: string) => x.startsWith('GHOST_PENDING_SUBMISSION_UI')))
  const dHidden = evaluateVisualContradictions({
    truth: { phase: 'running', autoDrainPaused: false, pauseReason: null, queuedCount: 1, queuedPreviews: ['Important follow-up B'], unverifiedCount: 0 },
    dom: { pausedCard: '', resumeBtn: false, unverifiedCard: '', dockAlertText: '', ghostSendingText: '', stopBtn: true, queueDockText: [], transcriptText: '' },
  })
  assert.ok(dHidden.some((x: string) => x.startsWith('MISSING_QUEUED_ITEM_IN_UI')))
})

test('099: visual observer detects TRANSCRIPT_UI_STALE_DRIFT even when rendered DOM transcript is blank', () => {
  const d = evaluateVisualContradictions({
    truth: { phase: 'terminal', autoDrainPaused: false, pauseReason: null, queuedCount: 0, unverifiedCount: 0 },
    dom: { pausedCard: '', resumeBtn: false, unverifiedCard: '', dockAlertText: '', ghostSendingText: '', stopBtn: false, transcriptText: '', assistantTranscriptText: '' },
    diskTranscript: { exists: true, ageSec: 45, lastStepHasTools: false, lastAssistantText: 'Fresh turn 158 answer written to disk' },
  })
  assert.ok(d.some((x: string) => x.startsWith('TRANSCRIPT_UI_STALE_DRIFT')))
})

test('100: verifyTokenInAssistantTranscript rejects token sitting ONLY in QueueDock OR ONLY in user prompt bubble', () => {
  const resDock = verifyTokenInAssistantTranscript({
    assistantTranscriptText: 'Earlier assistant reply without token',
    transcriptText: 'Earlier assistant reply without token',
    queueDockText: ['Do not run any tools. Reply with exact token QUEUE_PERCEPTION_RESUMED_60394.'],
  }, 'QUEUE_PERCEPTION_RESUMED_60394')
  assert.equal(resDock.inTranscript, false)
  assert.equal(resDock.onlyInQueueDock, true)
  const resUser = verifyTokenInAssistantTranscript({
    assistantTranscriptText: '',
    transcriptText: 'Do not run any tools. Reply with exact token QUEUE_PERCEPTION_RESUMED_60394.',
    queueDockText: [],
  }, 'QUEUE_PERCEPTION_RESUMED_60394')
  assert.equal(resUser.inTranscript, false)
  assert.equal(resUser.onlyInUserBubble, true)
})

test('101: observer fails closed on HOST_BROKER_UNREACHABLE and HOST_SQLITE_UNREADABLE', () => {
  const res = evaluateHostInvariants('windows', { ok: false, error: 'pipe_timeout', engines: [] }, { ok: false, error: 'win_exec_failed', sessions: [], activeItems: [] })
  assert.ok(res.issues.some((i: any) => i.code === 'HOST_BROKER_UNREACHABLE'))
  assert.ok(res.issues.some((i: any) => i.code === 'HOST_SQLITE_UNREADABLE'))
})

test('102: fresh enqueue on empty queue does NOT auto-clear pre_admission_retry_exhausted pause', withExec(({ exec }) => {
  const e1 = exec.enqueue({ operationId: 'pr1', sourceSessionId: 'opencode:s102', engineKey: 'opencode', payload: { text: 'failed-prev' } })
  exec.claimAndBindDispatch({
    sourceSessionId: 'opencode:s102',
    itemId: e1.reservedForDispatch!.item.itemId,
    runId: e1.reservedForDispatch!.runId,
    expectedWriterGeneration: e1.reservedForDispatch!.writerGeneration,
    expectedItemVersion: e1.reservedForDispatch!.itemVersion,
    engineGeneration: '102:1700000000000',
    wireId: 1,
  })
  const rel = exec.releaseOnPreAdmissionRejection({
    sourceSessionId: 'opencode:s102',
    operationId: 'pr1',
    engineGeneration: '102:1700000000000',
    wireId: 1,
    retryExhausted: true,
  })
  assert.equal(rel.retryExhausted, true)
  assert.equal(exec.getSnapshot('opencode:s102').session?.pauseReason, 'pre_admission_retry_exhausted')
  const e2 = exec.enqueue({ operationId: 'pr2', sourceSessionId: 'opencode:s102', engineKey: 'opencode', payload: { text: 'new-msg' } })
  assert.equal(e2.reservedForDispatch, null, 'must keep pause so user sees pre_admission_retry_exhausted failure')
  assert.equal(exec.getSnapshot('opencode:s102').session?.pauseReason, 'pre_admission_retry_exhausted')
}))

test('103: RemoteNativeQueue surfaces queueRecovery notice even when visible rows=0 for confirmed_received_still_running and pre_admission_retry_exhausted', async () => {
  const h1 = makeQueueHarness({
    rows: [],
    queuePaused: true,
    pauseReason: 'confirmed_received_still_running',
    hasConfirmedReceived: true,
  })
  const h2 = makeQueueHarness({
    rows: [],
    queuePaused: true,
    pauseReason: 'pre_admission_retry_exhausted',
    lastFailedItem: { itemId: 'q-fail', previewText: 'lost prompt', errorCode: 'PRE_ADMISSION_RETRY_EXHAUSTED', errorMessage: 'retries exhausted' },
  })
  try {
    await h1.queue.refresh()
    assert.equal(h1.getLatest()?.queueRecovery?.pauseReason, 'confirmed_received_still_running')
    await h2.queue.refresh()
    assert.equal(h2.getLatest()?.queueRecovery?.pauseReason, 'pre_admission_retry_exhausted')
    assert.equal(h2.getLatest()?.queueRecovery?.lastFailedItem?.previewText, 'lost prompt')
  } finally {
    h1.dispose()
    h2.dispose()
  }
})
