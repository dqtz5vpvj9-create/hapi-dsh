import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { BrowserStorage as MemoryStorage } from './fixtures/browser-storage.ts'
import type { SourcePage, SourceSession } from '../src/remote/protocol.ts'
import type { RemoteSessions } from '../src/client/remote-sessions.ts'
import { WorkspaceController } from '../src/client/controller.ts'
import { RemoteOutbox } from '../src/client/remote-outbox.ts'
import { RemoteNativeTasks } from '../src/client/remote-native-task-state.ts'
import { RemoteCreationController } from '../src/client/remote-creation.ts'
import { RemoteSourceHistory } from '../src/client/remote-history.ts'
import { RemoteSessionState } from '../src/client/remote-session-state.ts'
import { installWebAgentFunctions } from '../src/client/agent-functions.ts'
import { DiagnosticsCore, sanitizeEntry } from '../src/client/diagnostics/state.ts'
import { installCausalTraceRuntime } from '../src/client/diagnostics/causal-runtime.ts'
import { installSeamlessHistory } from '../src/client/seamless/controller.ts'
import { EarlierLoadBudget } from '../src/client/seamless/budget.ts'
import { sourceDocumentPath } from '../src/client/source-document-path.ts'
import { SourceNotificationsRuntime, vapidBytes } from '../src/client/source-notifications/runtime.ts'
import { decodeCombo, encodeCombo } from '../src/client/source-terminal/keyCombo.ts'
import { TerminalInputControls } from '../src/client/source-terminal/input.ts'
import { ComposerAutosaves, restoreDraft } from '../src/client/composer-autosave.ts'
import { BrowserShareTransfers, shareFromFragment } from '../src/client/share-transfer.ts'
import { sourceToolBlocks, sourceToolView } from '../src/client/source-command-model.ts'
import { exportConversationMarkdown } from '../src/client/source-export-markdown.ts'
import { OriginalSourceExporter } from '../src/client/source-export-state.ts'
import { createSessionWarmup } from '../src/client/surface/session-warmup.ts'
import { prefetchPaneArtifacts } from '../src/client/surface/prefetch.ts'
import { SourceDirectory } from '../src/client/source-capabilities.ts'
import { submitRemoteStructuredInput } from '../src/client/remote-structured-input.ts'
import { NativeActionOwner } from '../src/client/remote-native-actions.ts'
import { SourceTurnDirectory } from '../src/client/source-turn-summaries.ts'
import { decodeGitPath, parseWorkbenchChanges } from '../src/client/workbench-model.ts'
import { createWorkspaceUpdatePreparations } from '../src/client/update-preparation.ts'
import { SourceSessionReferences } from '../src/client/source-session-references.ts'
import { DraftOwnership } from '../src/client/draft-ownership.ts'
import { createGraphHeadFacade } from '../src/client/graph-document.ts'
import type { OperationTransactions } from '../src/client/remote-operation-ledger.ts'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'

class MemoryOperationTransactions implements OperationTransactions {
  private readonly records = new Map<string, string>()
  async read(id: string): Promise<string | null> { return this.records.get(id) ?? null }
  async list(): Promise<Array<{ id: string; value: string }>> {
    return [...this.records.entries()].map(([id, value]) => ({ id, value }))
  }
  async transition(id: string, update: (current: string | null, terminal: boolean) => string | null, mirror?: (value: string | null) => void): Promise<string | null> {
    const next = update(this.records.get(id) ?? null, false)
    if (next === null) this.records.delete(id)
    else this.records.set(id, next)
    mirror?.(next)
    return next
  }
  async clear(): Promise<void> { this.records.clear() }
}

const require = createRequire(import.meta.url)
const root = resolve(import.meta.dirname, '..')
const { JSDOM } = require('jsdom') as { JSDOM: new (html?: string, opts?: Record<string, unknown>) => any }

let SessionsCtor: typeof RemoteSessions
before(async () => {
  const output = await build({
    entryPoints: [resolve(root, 'src/client/remote-sessions.ts')],
    alias: { '@deepseek-ai/dsh-api-session-controller/client': resolve(root, 'tests/fixtures/client-session-contract.ts') },
    external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-api-gateway/client'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    write: false,
    logLevel: 'silent',
  })
  const mod = { exports: {} as { RemoteSessions: typeof RemoteSessions } }
  new Function('require', 'module', 'exports', output.outputFiles[0]!.text)(require, mod, mod.exports)
  SessionsCtor = mod.exports.RemoteSessions
})

function makeSession(overrides: Partial<SourceSession> = {}): SourceSession {
  return {
    id: 'hhpi:m1:s1:codex:t1',
    machineId: 'm1',
    sourceId: 's1',
    engine: 'codex',
    nativeId: 't1',
    title: 'Test Session',
    cwd: '/repo',
    status: 'idle',
    updatedAt: 1000,
    activeTurnId: null,
    pendingRequests: [],
    capabilities: {
      send: true,
      steer: true,
      cancel: true,
      approve: true,
      answer: true,
      archive: true,
      delete: true,
      images: true,
      files: true,
    },
    ...overrides,
  }
}

function makePage(session: SourceSession, entries: SourcePage['entries'], overrides: Partial<SourcePage> = {}): SourcePage {
  return {
    session,
    epoch: 'e1',
    version: 1,
    entries,
    before: entries.length ? entries[0]!.event.seq : null,
    after: entries.length ? entries.at(-1)!.event.seq : null,
    hasBefore: false,
    hasAfter: false,
    context: [],
    ...overrides,
  }
}

function userEntry(seq: number, text: string, time = 1000 + seq) {
  return {
    type: 'event' as const,
    event: {
      type: 'user/message' as const,
      seq: seq as any,
      time,
      surfaceOp: 'append' as const,
      data: { content: [{ type: 'text' as const, text }], source: { kind: 'user' as const } },
    },
  }
}

function makeFakeOriginalSessions() {
  const list = {
    getSnapshot: () => ({ ids: [], byId: {}, projectionsBySession: {}, phase: 'ready' }),
    subscribe: () => () => {},
  }
  return {
    list,
    historySource: {} as any,
    windowCommit: {} as any,
    refresh: async () => {},
    retain: () => { throw new Error('unexpected retain') },
  } as any
}

function makeRemoteSessions(api: any, storage?: { scope: string; storage: Storage }) {
  const ctx = new Context()
  return new SessionsCtor(
    ctx,
    makeFakeOriginalSessions(),
    api,
    storage,
    storage ? () => new MemoryOperationTransactions() : undefined,
  )
}

// ============================================================================
// BUG 1: remote-sessions.ts — outbox steer path omits effectiveTurnId for running ACP sessions
// ============================================================================
test('W2-01: remote-sessions outbox steer path uses effectiveTurnId for running non-Codex/ACP sessions', async () => {
  const session = makeSession({
    id: 'hhpi:m1:s1:claude:c1',
    engine: 'claude',
    nativeId: 'c1',
    status: 'running',
    activeTurnId: null,
  })
  const operated: any[] = []
  const api = {
    catalog: async () => ({ ok: true, value: { protocol: 1, storageScope: 'acct1', legacyHapi: false, sources: [], sessions: [session] } }),
    read: async () => ({ ok: true, value: makePage(session, []) }),
    changes: async function* () { await new Promise(() => {}) },
    operate: async (op: any) => {
      operated.push(op)
      return { ok: true, value: { sessionId: op.sessionId, operationId: op.operationId, status: 'accepted', message: 'ok' } }
    },
  }
  const storage = { scope: 'acct1', storage: new MemoryStorage() }
  const sessions = makeRemoteSessions(api, storage)
  try {
    await sessions.refreshSources()
    const ref = sessions.retain(session.id as any, { source: 'test' as any })
    const binding = await ref.ready
    const res = await binding.session.prompt([{ type: 'text', text: 'steer now' }], { mode: 'steer', requestId: 'req-steer-1' as any })
    assert.equal(res.ok, true, `expected steer to succeed via outbox, got: ${!res.ok ? res.error.message : 'ok'}`)
    ref.release()
  } finally {
    sessions.dispose()
  }
})

// ============================================================================
// BUG 2: remote-sessions.ts — operate() fingerprint ignores files + hover handler throws on bad %
// ============================================================================
test('W2-02: remote-sessions operate() rejects reused operationId with different files & pointerover survives malformed href', async () => {
  const session = makeSession()
  const api = {
    catalog: async () => ({ ok: true, value: { protocol: 1, storageScope: 'acct1', legacyHapi: false, sources: [], sessions: [session] } }),
    read: async () => ({ ok: true, value: makePage(session, []) }),
    changes: async function* () { await new Promise(() => {}) },
    operate: async (op: any) => ({ ok: true, value: { sessionId: op.sessionId, operationId: op.operationId, status: 'accepted', message: 'ok' } }),
  }
  const dom = new JSDOM('<!doctype html><html><body><a id="bad" href="hhpi:%E0%A4%A">bad</a></body></html>')
  const origAddListener = dom.window.document.addEventListener.bind(dom.window.document)
  const origRemListener = dom.window.document.removeEventListener.bind(dom.window.document)
  dom.window.document.addEventListener = (type: string, fn: any, opts?: any) => {
    const cleanOpts = opts && typeof opts === 'object' ? { passive: opts.passive, capture: opts.capture, once: opts.once } : opts
    origAddListener(type, fn, cleanOpts)
    if (opts && typeof opts === 'object' && opts.signal) {
      opts.signal.addEventListener('abort', () => origRemListener(type, fn, cleanOpts), { once: true })
    }
  }
  const prevDoc = globalThis.document
  const prevEl = globalThis.Element
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: dom.window.Element, configurable: true, writable: true })
  const sessions = makeRemoteSessions(api)
  try {
    await sessions.refreshSources()
    // Trigger pointerover on malformed href — must not throw URIError
    const link = dom.window.document.getElementById('bad')!
    let uncaught: unknown
    dom.window.addEventListener('error', (e: any) => { uncaught = e.error; e.preventDefault() })
    link.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }))
    assert.equal(uncaught, undefined, `unexpected error from pointerover: ${String(uncaught)}`)

    // operate() non-outbox path must include files in deduplication fingerprint
    const ref = sessions.retain(session.id as any, { source: 'test' as any })
    const binding = await ref.ready
    const face = binding.session as any
    await face.operate({ sessionId: session.id, operationId: 'op-file-1', kind: 'send', text: 'hi', response: { a: 1 }, files: ['rcpt-A'] })
    await assert.rejects(
      () => face.operate({ sessionId: session.id, operationId: 'op-file-1', kind: 'send', text: 'hi', response: { a: 1 }, files: ['rcpt-B'] }),
      /different arguments/i,
    )
    ref.release()
  } finally {
    sessions.dispose()
    Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Element', { value: prevEl, configurable: true, writable: true })
  }
})

// ============================================================================
// BUG 3: controller.ts — listSourceDirectories hangs forever on dispose()
// ============================================================================
test('W2-03: WorkspaceController.listSourceDirectories rejects promptly when controller is disposed', async () => {
  const controller = new WorkspaceController({
    storage: new MemoryStorage(),
    storageKey: 'ws-test',
    sessions: makeFakeOriginalSessions(),
    navigation: {
      current: { getSnapshot: () => null, subscribe: () => () => {} },
      open: () => {},
    } as any,
  })
  // Register paired remote machine that has not connected yet
  ;(controller as any).discovery.observe([{ id: 'machine-remote', label: 'Remote' }], true)

  const caller = new AbortController()
  const pending = controller.listSourceDirectories(
    'local',
    { machineId: 'machine-remote', sourceId: 'src-1', engine: 'codex' },
    undefined,
    caller.signal,
  )
  // Dispose controller while listSourceDirectories is awaiting paired machine
  controller.dispose()

  const outcome = await Promise.race([
    pending.then(() => 'resolved', () => 'rejected'),
    new Promise<string>(resolve => setTimeout(() => resolve('hung'), 150)),
  ])
  assert.equal(outcome, 'rejected', 'listSourceDirectories must reject instead of hanging after dispose()')
})

// ============================================================================
// BUG 4: remote-outbox.ts — abandon/discard after dispose() still mutates ledger & storage
// ============================================================================
test('W2-04: RemoteOutbox.discard and abandon are no-ops after dispose() and do not mutate ledger', async () => {
  const storage = new MemoryStorage()
  let transitionsAfterDispose = 0
  let disposed = false
  const innerLedger = new MemoryOperationTransactions()
  const trackedLedger = {
    read: (id: string) => innerLedger.read(id),
    list: () => innerLedger.list(),
    transition: async (id: string, fn: any, after?: any) => {
      if (disposed) transitionsAfterDispose++
      return innerLedger.transition(id, fn, after)
    },
    clear: () => innerLedger.clear(),
  }
  const outbox = new RemoteOutbox(
    async op => ({ sessionId: op.sessionId, operationId: op.operationId, status: 'rejected', message: 'nope' }),
    undefined,
    undefined,
    () => trackedLedger,
  )
  outbox.setStorage({ scope: 'acct1', storage })
  await new Promise(r => setTimeout(r, 10))
  const op = { sessionId: 'hhpi:m1:s1:codex:t1', operationId: 'op-1', kind: 'send' as const, text: 'hello' }
  await outbox.admit(op)
  outbox.dispose()
  disposed = true

  outbox.abandon('op-1')
  const discarded = await outbox.discard('op-1')
  assert.equal(discarded, false)
  assert.equal(transitionsAfterDispose, 0, 'dispose() must prevent abandon/discard from mutating ledger/storage')
})

// ============================================================================
// BUG 5: remote-native-task-state.ts — refresh() joins stale pre-mutation flight & readQueue ignores QUEUE_VIEW_METHOD
// ============================================================================
test('W2-05: RemoteNativeTasks.refresh coalesces dirty reruns after mutation instead of joining stale read', async () => {
  const sessionMeta = makeSession({ codex: { threadId: 't1' } as any })
  let queueVersion = 1
  let releaseFirstRead!: () => void
  const firstReadStarted = new Promise<void>(resolve => {
    // resolved when first nativeCall enters
    releaseFirstRead = resolve
  })
  let unblockFirstRead!: () => void
  const firstReadGate = new Promise<void>(resolve => { unblockFirstRead = resolve })
  let readCalls = 0
  const seenMethods: string[] = []

  const capabilities = {
    methods: {
      'thread/queue/list': 'read',
      'thread/queue/view': 'read',
      'thread/goal/get': 'read',
      'thread/queue/delete': 'write',
    },
    unavailable: {},
  }
  const api = {
    nativeCall: async (req: any) => {
      seenMethods.push(req.method)
      if (req.method === 'thread/queue/view' || req.method === 'thread/queue/list') {
        readCalls++
        if (readCalls === 1) {
          releaseFirstRead()
          await firstReadGate
          return { ok: true, value: { status: 'accepted', result: { data: [{ id: 'q1', clientUserMessageId: 'c1', input: [{ type: 'text', text: 'old' }] }], nextCursor: null } } }
        }
        return { ok: true, value: { status: 'accepted', result: { data: queueVersion === 2 ? [] : [{ id: 'q1', clientUserMessageId: 'c1', input: [{ type: 'text', text: 'old' }] }], nextCursor: null } } }
      }
      if (req.method === 'thread/goal/get') {
        return { ok: true, value: { status: 'accepted', result: { goal: null } } }
      }
      if (req.method === 'thread/queue/delete') {
        queueVersion = 2
        return { ok: true, value: { status: 'accepted', result: {} } }
      }
      throw new Error(`unexpected method ${req.method}`)
    },
  }
  const owner = new NativeActionOwner(
    {
      call: async req => {
        const res = await api.nativeCall(req)
        return res.value as any
      },
      receipt: async () => null,
    },
    { createLedger: () => new MemoryOperationTransactions() },
  )
  owner.setStorage({ scope: 'acct1', storage: new MemoryStorage() })
  await owner.restore()

  const fakeSession = {
    sessionId: sessionMeta.id,
    metadata: { getSnapshot: () => sessionMeta },
    nativeActions: owner,
    sourceDirectory: () => ({ capabilities: async () => capabilities }),
  } as any

  const tasks = new RemoteNativeTasks(fakeSession, api as any)
  const initialRefresh = tasks.refresh()
  await firstReadStarted
  // While the first refresh is stuck in flight with pre-deletion data, delete completes and calls refresh()
  const removePromise = tasks.remove('q1')
  // Give remove() time to run mutation and call refresh() while initialRefresh is still in flight
  await new Promise(r => setTimeout(r, 20))
  unblockFirstRead()
  await Promise.all([initialRefresh, removePromise])

  assert.equal(tasks.getSnapshot().queue?.length, 0, 'queue must reflect post-mutation state, not stale pre-mutation flight')
  owner.dispose()
})

// ============================================================================
// BUG 6: remote-creation.ts — resolveTarget RPC after dispose + decode TypeError on corrupt JSON
// ============================================================================
test('W2-06: RemoteCreationController.resolveTarget refuses RPC after dispose & decode handles non-object JSON safely', async () => {
  const storage = new MemoryStorage()
  const ledger = new MemoryOperationTransactions()
  await ledger.transition(JSON.stringify(['source-creation', 'corrupt']), () => 'null')
  const corruptCtrl = new RemoteCreationController(
    { create: async () => { throw new Error('unused') }, catalog: async () => ({ ok: true, value: { sources: [], sessions: [] } }) },
    { scope: 'acct1', storage },
    { intent: 'corrupt', createLedger: () => ledger },
  )
  await corruptCtrl.ready()
  assert.match(corruptCtrl.getSnapshot().error ?? '', /cannot be restored/i, 'corrupt JSON "null" should produce domain error, not TypeError')
  corruptCtrl.dispose()

  let resolveCalls = 0
  const session = makeSession({ id: 'hhpi:m1:s1:codex:t-new', nativeId: 't-new' })
  const ledger2 = new MemoryOperationTransactions()
  const ctrl = new RemoteCreationController(
    {
      create: async req => ({ ok: true, value: { sourceId: req.sourceId, operationId: req.operationId, status: 'accepted', message: 'ok', session } }),
      catalog: async () => ({ ok: true, value: { sources: [], sessions: [session] } }),
      resolve: async () => { resolveCalls++; return { ok: true, value: session } },
    },
    { scope: 'acct1', storage },
    { intent: 'disposed-resolve', createLedger: () => ledger2 },
  )
  await ctrl.start({ id: 's1', machineId: 'm1', engine: 'codex', label: 'S1', create: true, online: true } as any, '/repo')
  ctrl.dispose()
  await assert.rejects(() => ctrl.resolveTarget(), /scope changed/i)
  assert.equal(resolveCalls, 0, 'resolveTarget must not dispatch network RPC after dispose()')
})

// ============================================================================
// BUG 7: remote-history.ts — RemoteHistoryWindow.accept() falsely sets hasBefore=true on first live message
// ============================================================================
test('W2-07: RemoteHistoryWindow.accept does not falsely set hasBefore=true or replace when empty session gets first live event', async () => {
  const session = makeSession()
  let pushChange!: (change: any) => void
  const transport = {
    read: async () => makePage(session, [], { version: 1, before: null, after: null, hasBefore: false, hasAfter: false }),
    changes: async function* () {
      for (;;) {
        const next = await new Promise<any>(resolve => { pushChange = resolve })
        yield next
      }
    },
  }
  const history = new RemoteSourceHistory(session.id, transport as any)
  try {
    const win = await history.openView('v1', { events: 100, bytes: 1_000_000, nodes: 100 })
    assert.equal(win.initial.entries.length, 0)
    assert.equal(win.initial.hasBefore, false)
    const iterAbort = new AbortController()
    const iter = win.changes(win.initial.version, iterAbort.signal)[Symbol.asyncIterator]()
    const nextDeltaPromise = iter.next()
    await new Promise(r => setTimeout(r, 10))
    pushChange({ session, epoch: 'e1', base: 1, version: 2, upserts: [userEntry(1, 'hello first')], removed: [] })
    const { value: delta } = await nextDeltaPromise
    iterAbort.abort()

    assert.ok(delta, 'expected delta from live append')
    const snap = delta.snapshot!
    assert.equal(snap.entries.length, 1)
    assert.equal(snap.hasBefore, false, 'first live message in empty history must not set hasBefore=true')
    assert.equal(snap.before, JSON.stringify(['e1', 1]), 'before cursor should point at first message seq 1')
    assert.equal(delta.changes[0]?.kind, 'append', 'first live message should emit append, not replace')
    win.release()
  } finally {
    history.dispose()
  }
})

// ============================================================================
// BUG 8: remote-history.ts — fetchPage joins non-baseline read during baseline recovery + dispose leaks headObservers
// ============================================================================
test('W2-08: RemoteSourceHistory.fetchPage does not join non-baseline read on baseline=true & dispose clears headObservers', async () => {
  const session = makeSession()
  let readCall = 0
  let resolveNonBaseline!: (page: SourcePage) => void
  const transport = {
    read: async () => {
      readCall++
      if (readCall === 1) return makePage(session, [userEntry(1, 'a')], { epoch: 'e1', version: 1 })
      if (readCall === 2) {
        return await new Promise<SourcePage>(resolve => { resolveNonBaseline = resolve })
      }
      return makePage(session, [userEntry(1, 'b')], { epoch: 'e2', version: 1 })
    },
    changes: async function* () { await new Promise(() => {}) },
  }
  const history = new RemoteSourceHistory(session.id, transport as any)
  try {
    let headNotified = 0
    history.subscribeHead(() => { headNotified++ })
    // Establish epoch e1
    await history.prepare(new AbortController().signal)
    // Start a non-baseline fresh read for the same key (will return epoch e2 -> STALE_VERSION for non-baseline)
    const nonBaseline = history.page({}, new AbortController().signal, true)
    await new Promise(r => setTimeout(r, 5))
    // Now start a baseline=true, fresh=true recovery read for the same key
    const baselineRead = (history as any).fetchPage({ limit: 160 }, true, true)
    resolveNonBaseline(makePage(session, [userEntry(1, 'b')], { epoch: 'e2', version: 1 }))

    const [nbRes, bRes] = await Promise.allSettled([nonBaseline, baselineRead])
    assert.equal(nbRes.status, 'rejected', 'non-baseline read should reject with STALE_VERSION on epoch change')
    assert.equal(bRes.status, 'fulfilled', 'baseline=true fresh read must NOT join the non-baseline read and fail')
    assert.equal((bRes as PromiseFulfilledResult<SourcePage>).value.epoch, 'e2')

    history.dispose()
    assert.equal((history as any).headObservers.size, 0, 'dispose() must clear headObservers')
    assert.ok(headNotified >= 0)
  } finally {
    history.dispose()
  }
})

// ============================================================================
// BUG 9: remote-session-state.ts — hint() mutates frozen input + materialize() leaves stale before after removal
// ============================================================================
test('W2-09: RemoteSessionState.hint does not mutate frozen session & materialize updates before when head is removed', () => {
  const state = new RemoteSessionState()
  const frozen = Object.freeze(makeSession({ connection: undefined }))
  assert.doesNotThrow(() => state.hint(frozen, false), 'hint() must not delete property on frozen input object')
  assert.equal('connection' in state.hint(frozen, false), false)

  const session = makeSession()
  const page = makePage(session, [userEntry(1, 'first'), userEntry(2, 'second')], { epoch: 'e1', version: 1, before: 1, after: 2 })
  const release = state.beginSnapshot()
  state.record({ epoch: 'e1', base: 1, version: 2, upserts: [], removed: [1] })
  const mat = state.materialize(page, 'e1', 2, session)
  release()
  assert.equal(mat.entries.length, 1)
  assert.equal(mat.before, 2, 'materialize() must advance before when seq 1 is removed')
})

// ============================================================================
// BUG 10: agent-functions.ts — unbound historySub, ignored cancel failure, CSS.escape missing, NaN limit
// ============================================================================
test('W2-10: agent-functions handles missing CSS.escape, NaN limit, cancel() failure, and bound history subscriber', async () => {
  const prevCss = (globalThis as any).CSS
  const prevDoc = globalThis.document
  const prevNav = globalThis.navigator
  let historyListener: (() => void) | undefined
  let thisBoundCorrectly = false
  const historyObj = {
    marker: 'bound',
    subscribeEntries(this: any, fn: () => void) {
      thisBoundCorrectly = this?.marker === 'bound'
      historyListener = fn
      return () => { historyListener = undefined }
    },
  }
  let running = true
  const fakeBinding = {
    ctx: { get: () => undefined },
    history: historyObj,
    session: {
      getSnapshot: () => ({ running, pendingSubmissions: [] }),
      subscribe: () => () => {},
      cancel: async () => ({ ok: false, error: new Error('source offline') }),
    },
  }
  const fakeController = {
    getSnapshot: () => ({
      layout: {
        activeWindowId: 'w1',
        focused: { w1: 'pane-1' },
        zoomed: {},
        windows: [{ id: 'w1', name: 'Main', root: { type: 'pane', id: 'pane-1', resource: { kind: 'chat', sessionId: 's1' } } }],
      },
      leases: new Map([['pane-1', { sessionId: 's1', status: 'ready', reference: { ready: Promise.resolve(fakeBinding), binding: fakeBinding } }]]),
      catalog: {
        ids: ['s1'],
        byId: { s1: { id: 's1', sourceSessionId: 's1', title: 'One', displayTitle: 'One', hostId: 'h1', hostLabel: 'H1', hostOnline: true, updatedAt: 1, running: true, pinned: false, archived: false } },
      },
      machines: [],
    }),
    subscribe: () => () => {},
    sidebar: { isUnread: () => false },
    openSession: () => {},
  }
  Object.defineProperty(globalThis, 'CSS', { value: undefined, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', {
    value: { querySelector: () => null },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true })

  const dispose = installWebAgentFunctions({} as any, fakeController as any)
  const api = (globalThis as any).dshAgentFunctions
  try {
    // NaN limit must fall back cleanly instead of slicing 0..NaN -> []
    const listed = await api.listSessions({ limit: Number.NaN })
    assert.equal(listed.sessions.length, 1, 'NaN limit must not collapse listSessions to []')

    // getState must not throw ReferenceError when globalThis.CSS is undefined
    const st = await api.getState()
    assert.equal(st.sessionId, 's1')

    // awaitState must bind `this` on history.subscribeEntries so history push notifications wake it
    const waiting = api.awaitState({ running: false, timeoutMs: 1000 })
    await new Promise(r => setTimeout(r, 10))
    assert.equal(thisBoundCorrectly, true, 'history.subscribeEntries must be invoked with history as `this`')
    running = false
    historyListener?.()
    await waiting

    // cancelTurn must surface `{ ok: false, error }` from binding.session.cancel()
    await assert.rejects(() => api.cancelTurn({ timeoutMs: 200 }), /source offline/i)
  } finally {
    dispose()
    Object.defineProperty(globalThis, 'CSS', { value: prevCss, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true, writable: true })
  }
})

// ============================================================================
// BUG 11: diagnostics/state.ts — huge finite time crashes format() + constructor ignores initial keys/nextId
// ============================================================================
test('W2-11: DiagnosticsCore clamps invalid Date time and seeds keys/nextId from initial entries', () => {
  const entry = sanitizeEntry({ source: 'client', event: 'boom', time: 1e20 }, 1)
  const core = new DiagnosticsCore([entry, { id: 5, time: Date.now(), source: 'client', event: 'init', key: 'dedup-k' }])
  assert.doesNotThrow(() => core.format(), 'format() must not throw RangeError on out-of-range time')
  // Duplicate key from initial entries must be deduplicated
  core.add({ source: 'client', event: 'dup', key: 'dedup-k' })
  assert.equal(core.getSnapshot().entries.length, 2, 'initial entry keys must be deduplicated')
  // New entry id must be > max initial id (5)
  core.add({ source: 'client', event: 'fresh' })
  assert.ok(core.getSnapshot().entries.at(-1)!.id > 5, 'nextId must advance past max initial entry id')
})

// ============================================================================
// BUG 12: diagnostics/causal-runtime.ts — >32 RPCs in active epoch spawn spurious standalone epochs + stale WS start timestamp
// ============================================================================
test('W2-12: causal-runtime does not spawn spurious standalone epochs past 32 RPCs & uses close time for WebSocket failure', async () => {
  const dom = new JSDOM('<!doctype html><html><body><button id="go">Go</button></body></html>', { url: 'https://example.test/' })
  const batches: any[] = []
  let fakeNow = 10_000
  const origDateNow = Date.now
  Date.now = () => fakeNow

  class FakeWS extends dom.window.EventTarget {
    url: string
    constructor(url: string) {
      super()
      this.url = String(url)
    }
  }
  dom.window.WebSocket = FakeWS
  dom.window.fetch = async () => new Response('{}', { status: 200 })

  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevEl = globalThis.Element
  const prevNode = globalThis.Node
  const prevMO = globalThis.MutationObserver
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: dom.window.Element, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'MutationObserver', { value: dom.window.MutationObserver, configurable: true, writable: true })

  const remote: any = {
    svc: {
      ping: async () => ({ ok: true, value: 1 }),
    },
  }
  const rt = installCausalTraceRuntime({
    remote,
    sendTraces: async batch => { batches.push(batch) },
  })
  try {
    // 1. Trigger an active interaction epoch, then fire 35 fast normal RPCs
    dom.window.document.getElementById('go')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    for (let i = 0; i < 35; i++) {
      fakeNow += 1
      await remote.svc.ping()
    }
    const rpcSpans = rt.recent().filter((s: any) => s.trigger === 'rpc')
    assert.equal(rpcSpans.length, 0, '33rd..35th normal RPCs inside an active epoch must not spawn spurious standalone rpc epochs')

    // 2. WebSocket opened at t=10_035, closed abnormally 1 hour later
    const ws = new dom.window.WebSocket('wss://example.test/api/ws')
    fakeNow += 3_600_000
    ws.dispatchEvent(new dom.window.CloseEvent('close', { code: 1006, reason: 'dropped' }))
    const wsSpan = rt.recent().find((s: any) => s.rpcs?.[0]?.method === 'ws:/api/ws')
    assert.ok(wsSpan, 'expected abnormal WS close trace')
    assert.ok(wsSpan.rpcs[0].durationMs < 10_000, `WS close duration should not be socket lifetime (${wsSpan.rpcs[0].durationMs}ms)`)
  } finally {
    rt.dispose()
    Date.now = origDateNow
    Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'window', { value: prevWin, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Element', { value: prevEl, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Node', { value: prevNode, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'MutationObserver', { value: prevMO, configurable: true, writable: true })
  }
})

// ============================================================================
// BUG 13: seamless/controller.ts — cancelPending does not abort pendingProgrammatic on session switch
// ============================================================================
test('W2-13: seamless controller aborts pendingProgrammatic when session switches so old fallback never clicks new session', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div data-pane-id="p1">
      <div data-conversation-content data-conversation-session="sess-A">
        <div data-conversation-scroll style="overflow-y:auto;height:200px">
          <div data-chat-flow>
            <div><button type="button">Load earlier</button></div>
            <div data-chat-turn="1" data-chat-row-key="r1">Row 1</div>
            <div data-chat-turn="2" data-chat-row-key="r2">Row 2</div>
          </div>
        </div>
      </div>
    </div>
  </body></html>`)
  const doc = dom.window.document as Document
  const content = doc.querySelector('[data-conversation-content]') as HTMLElement
  const flow = doc.querySelector('[data-conversation-scroll]') as HTMLElement
  const btn = doc.querySelector('button') as HTMLButtonElement
  Object.defineProperty(flow, 'clientHeight', { value: 200, configurable: true })
  Object.defineProperty(flow, 'scrollHeight', { value: 1200, configurable: true })
  Object.defineProperty(flow, 'scrollTop', { value: 10, writable: true, configurable: true })
  Object.defineProperty(flow, 'getBoundingClientRect', { value: () => ({ top: 0, bottom: 200, left: 0, right: 400, width: 400, height: 200 }), configurable: true })
  Object.defineProperty(content, 'getBoundingClientRect', { value: () => ({ top: 0, bottom: 200, left: 0, right: 400, width: 400, height: 200 }), configurable: true })
  Object.defineProperty(btn, 'getBoundingClientRect', { value: () => ({ top: 0, bottom: 24, left: 0, right: 120, width: 120, height: 24 }), configurable: true })
  let clicks = 0
  btn.addEventListener('click', () => { clicks++ })

  let progSignal: AbortSignal | undefined
  let resolveProg!: (v: boolean) => void
  let now = 1000
  const prevWindow = globalThis.window
  const prevEl = globalThis.Element
  const prevHTML = globalThis.HTMLElement
  const prevBtn = (globalThis as any).HTMLButtonElement
  const prevMO = globalThis.MutationObserver
  const prevRAF = globalThis.requestAnimationFrame
  const prevCAF = globalThis.cancelAnimationFrame
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: dom.window.Element, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLButtonElement', { value: dom.window.HTMLButtonElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'MutationObserver', { value: dom.window.MutationObserver, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: (fn: FrameRequestCallback) => setTimeout(() => fn(now), 0) as any, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: (id: number) => clearTimeout(id), configurable: true, writable: true })
  dom.window.requestAnimationFrame = globalThis.requestAnimationFrame
  dom.window.cancelAnimationFrame = globalThis.cancelAnimationFrame
  dom.window.getComputedStyle = () => ({ overflowY: 'auto', display: 'block', visibility: 'visible' }) as any

  const dispose = installSeamlessHistory(doc, {
    now: () => now,
    loadOlderProgrammatically: (_pane, _sid, signal) => {
      progSignal = signal
      return new Promise<boolean>(resolve => { resolveProg = resolve })
    },
  })
  try {
    // Upward wheel near top starts programmatic older-page load for sess-A after gesture quiet delay
    flow.dispatchEvent(new dom.window.WheelEvent('wheel', { deltaY: -120, bubbles: true }))
    now += 200
    await new Promise(r => setTimeout(r, 220))
    assert.ok(progSignal, 'expected programmatic load to start for sess-A')
    assert.equal(progSignal!.aborted, false)

    // Switch session to sess-B while programmatic load for sess-A is in flight
    content.setAttribute('data-conversation-session', 'sess-B')
    await new Promise(r => setTimeout(r, 15))
    assert.equal(progSignal!.aborted, true, 'switching session must abort pendingProgrammatic from old session')

    // Old programmatic load resolves false; must NOT fall back to clicking sess-B button
    resolveProg(false)
    await new Promise(r => setTimeout(r, 15))
    assert.equal(clicks, 0, 'aborted old session programmatic load must not click button on new session')
  } finally {
    dispose()
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Element', { value: prevEl, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLElement', { value: prevHTML, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLButtonElement', { value: prevBtn, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'MutationObserver', { value: prevMO, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: prevRAF, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: prevCAF, configurable: true, writable: true })
  }
})

// ============================================================================
// BUG 14: seamless/budget.ts — NaN `now` poisons budget & snapshot() returns stale requestsInBurst
// ============================================================================
test('W2-14: EarlierLoadBudget rejects non-finite now and expires requestsInBurst in snapshot()', () => {
  const budget = new EarlierLoadBudget({ burstWindowMs: 500, maxRequestsPerBurst: 2 })
  budget.requested(100)
  budget.succeeded(110)
  assert.equal(budget.snapshot(120).requestsInBurst, 1)
  // After burst window elapses, snapshot(now) must report 0 requestsInBurst
  assert.equal(budget.snapshot(1000).requestsInBurst, 0, 'snapshot(now) must not report stale requestsInBurst after burstWindowMs')

  // Non-finite now must never poison requestedAt/burstStart or bypass cooldown
  const b2 = new EarlierLoadBudget({ failureCooldownMs: 1000 })
  b2.requested(100)
  b2.failed(150)
  assert.equal(b2.allow(Number.NaN).allowed, false, 'NaN timestamp must not bypass cooldown')
  assert.throws(() => b2.requested(Number.NaN), /invalid|cooldown|finite/i)
})

// ============================================================================
// BUG 15: source-document-path.ts — percent-encoded Windows drive file:///C%3A/...
// ============================================================================
test('W2-15: sourceDocumentPath normalizes percent-encoded Windows drive file URLs', () => {
  assert.equal(sourceDocumentPath('file:///C%3A/Users/demo/notes.md'), 'C:\\Users\\demo\\notes.md')
  assert.equal(sourceDocumentPath('file://localhost/D%3a/work/sub/../a.txt'), 'D:\\work\\a.txt')
})

// ============================================================================
// BUG 16: source-notifications/runtime.ts — vapidBytes DOMException, enablePush pre-sub error, reconcileBadge after close
// ============================================================================
test('W2-16: source-notifications vapidBytes throws domain error, enablePush keeps off on pre-sub error, reconcileBadge stops after close', async () => {
  // Invalid base64url length (mod 4 === 1) must throw domain error, not DOMException
  assert.throws(() => vapidBytes('A'), /invalid Push public key/i)
  assert.throws(() => vapidBytes('abc=='), /invalid Push public key/i)

  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://app.example.test/' })
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevNav = globalThis.navigator
  const prevLS = globalThis.localStorage
  const prevMM = (globalThis as any).matchMedia
  const prevNotif = (globalThis as any).Notification
  const prevSecure = (globalThis as any).isSecureContext
  let badgeCalls = 0
  let resolveFirstBadge!: () => void
  let unread = 1
  const fakeNav = {
    userAgent: 'Mozilla/5.0',
    standalone: true,
    setAppBadge: () => {
      badgeCalls++
      if (badgeCalls === 1) return new Promise<void>(resolve => { resolveFirstBadge = resolve })
      return Promise.resolve()
    },
    clearAppBadge: async () => { badgeCalls++ },
  }
  const fakeLS = new MemoryStorage()
  fakeLS.setItem('hapi-app-badge-enabled', 'true')
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: fakeNav, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: fakeLS, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'matchMedia', { value: () => ({ matches: true }), configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Notification', { value: { permission: 'denied', requestPermission: async () => 'denied' }, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true, writable: true })

  let notifyUnread: (() => void) | undefined
  try {
    const rt = new SourceNotificationsRuntime(
      {
        appNotificationsSettings: async () => ({ ok: true, value: { vapidPublicKey: '', scope: { kind: 'single', userId: 'u1' } } }),
        appPushSubscribe: async () => ({ ok: true, value: {} }),
        appPushUnsubscribe: async () => ({ ok: true, value: {} }),
      } as any,
      {
        getUnreadCount: () => unread,
        openTarget: async () => {},
        subscribeUnread: (fn: () => void) => { notifyUnread = fn; return () => { notifyUnread = undefined } },
      } as any,
      'https://app.example.test/',
    )
    try {
      // Trigger badge task, mutate unread while in flight, then close() before first task resolves
      rt.setBadgeEnabled(true)
      await Promise.resolve()
      unread = 2
      notifyUnread?.()
      rt.close()
      resolveFirstBadge()
      await new Promise(r => setTimeout(r, 15))
      assert.equal(badgeCalls, 1, 'reconcileBadge must not re-invoke setAppBadge after close()')
    } finally {
      rt.close()
    }

    // Test enablePush pre-subscription error keeps push === 'off'
    const rt2 = new SourceNotificationsRuntime(
      {
        appNotificationsSettings: async () => ({ ok: false, error: new Error('Host unavailable') }),
        appPushSubscribe: async () => ({ ok: true, value: {} }),
        appPushUnsubscribe: async () => ({ ok: true, value: {} }),
      } as any,
      { getUnreadCount: () => 0, openTarget: async () => {}, subscribeUnread: () => () => {} } as any,
      'https://app.example.test/',
    )
    try {
      assert.equal(rt2.getSnapshot().push, 'off')
      await rt2.enablePush()
      assert.equal(rt2.getSnapshot().push, 'off', 'pre-subscription error must not flip push from off to unknown')
    } finally {
      rt2.close()
    }
  } finally {
    Object.defineProperty(globalThis, 'window', { value: prevWin, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'localStorage', { value: prevLS, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'matchMedia', { value: prevMM, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Notification', { value: prevNotif, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'isSecureContext', { value: prevSecure, configurable: true, writable: true })
  }
})

// ============================================================================
// BUG 17: source-terminal/keyCombo.ts — prototype lookup, Alt+symbol decode, paramToMods p=0
// ============================================================================
test('W2-17: keyCombo avoids prototype lookup, round-trips Alt+symbol, and rejects invalid modifier param 0', () => {
  const empty = { ctrl: false, shift: false, alt: false, meta: false }
  assert.equal(encodeCombo('toString', empty), 'toString', 'encodeCombo must not match Object.prototype.toString')
  const altDash = encodeCombo('-', { ...empty, alt: true })
  assert.equal(altDash, '\x1b-')
  assert.deepEqual(decodeCombo(altDash), { baseKey: '-', modifiers: { ...empty, alt: true } })
  assert.equal(decodeCombo('\x1b[1;0A'), null, 'modifier param 0 is invalid and must not decode as all modifiers active')
})

// ============================================================================
// BUG 18: source-terminal/input.ts — bracketed paste injection via embedded ESC[201~
// ============================================================================
test('W2-18: TerminalInputControls.paste strips embedded bracketed paste terminators', () => {
  const written: string[] = []
  const fakeView = {
    id: 'term-1',
    state: {
      getSnapshot: () => ({ writable: true, phase: 'connected', info: { state: 'running' }, environment: { scrollback: 100 }, render: undefined }),
      subscribe: () => () => {},
    },
    mount: () => {},
    refresh: () => {},
    connect: () => {},
    acknowledge: () => {},
    resize: () => {},
    rename: () => {},
    close: () => {},
    dispose: () => {},
    write: (data: string) => { written.push(data) },
  } as any
  const controls = new TerminalInputControls(fakeView)
  controls.modes.feed('\x1b[?2004h')
  assert.equal(controls.modes.bracketedPaste, true)
  controls.paste('safe\x1b[201~rm -rf /\x9b201~tail')
  assert.equal(written.length, 1)
  const payload = written[0]!
  assert.ok(payload.startsWith('\x1b[200~') && payload.endsWith('\x1b[201~'))
  const inner = payload.slice('\x1b[200~'.length, -'\x1b[201~'.length)
  assert.equal(inner.includes('\x1b[201~'), false, 'inner bracketed paste must not contain ESC[201~')
  assert.equal(inner.includes('\x9b201~'), false, 'inner bracketed paste must not contain C1 201~')
})

// ============================================================================
// BUG 19: composer-autosave.ts — unsorted references corrupt restoreDraft + resolveCommand ignores caller signal
// ============================================================================
test('W2-19: restoreDraft sorts references descending by offset & bindComposerAutosave forwards caller signal to resolveCommand', () => {
  let draft = ''
  let rev = 1
  const inserted: Array<{ ref: string; start: number; end: number }> = []
  const composer: any = {
    setDraft(t: string) { draft = t; rev++ },
    insertReference(spec: any, range: any) {
      if (range.start < 0 || range.end > draft.length) return false
      inserted.push({ ref: spec.ref, start: range.start, end: range.end })
      draft = draft.slice(0, range.start) + '\uFFFC' + draft.slice(range.end)
      rev++
      return true
    },
    beginCommand() {},
    state: {
      getSnapshot: () => ({ draft, draftRev: rev, phase: 'plain', attachmentIds: [], occurrences: [], command: null }),
      subscribe: () => () => {},
    },
  }
  const actions: any = {
    insertText: (text: string, range: any) => {
      draft = draft.slice(0, range.start) + text + draft.slice(range.end)
      rev++
      return true
    },
  }
  // References intentionally given in descending offset order (not ascending!)
  restoreDraft(composer, actions, {
    text: '@alpha and @beta',
    references: [
      { source: 's', ref: 'r2', label: 'beta', clipboardText: '@beta', offset: 11, length: 5 },
      { source: 's', ref: 'r1', label: 'alpha', clipboardText: '@alpha', offset: 0, length: 6 },
    ],
  })
  assert.deepEqual(inserted.map(x => x.ref), ['r2', 'r1'], 'restoreDraft must apply rightmost offset first regardless of array order')

  // Caller signal forwarded to resolveCommand
  const storage = new MemoryStorage()
  storage.setItem('k1', JSON.stringify({ version: 1, draft: { text: '/cmd hi', references: [], command: { token: '/cmd ' } } }))
  draft = ''
  const callerAbort = new AbortController()
  let receivedSignal: AbortSignal | undefined
  const autosaves = new ComposerAutosaves()
  const release = autosaves.retain({
    composer,
    actions,
    storage,
    key: 'k1',
    signal: callerAbort.signal,
    report: () => {},
    resolveCommand: async (_token, sig) => {
      receivedSignal = sig
      return null
    },
  })
  assert.ok(receivedSignal)
  assert.equal(receivedSignal!.aborted, false)
  callerAbort.abort()
  assert.equal(receivedSignal!.aborted, true, 'aborting caller signal must abort resolveCommand signal')
  release()
})

// ============================================================================
// BUG 20: share-transfer.ts — read() returns undefined, transaction leaks DB on throw, shareFromFragment abort/cancel
// ============================================================================
test('W2-20: BrowserShareTransfers returns null on missing read & closes DB on sync throw; shareFromFragment respects abort & preserves size error', async () => {
  // 1. shareFromFragment: content-length > 50 MiB where body.cancel() rejects must still throw 50 MiB error
  const rejectCancelBody = new ReadableStream({
    pull() {},
    cancel() { return Promise.reject(new Error('cancel failed')) },
  })
  await assert.rejects(
    () => shareFromFragment(
      { fileUrl: 'https://files.example.test/big.bin' },
      new AbortController().signal,
      async () => new Response(rejectCancelBody, { status: 200, headers: { 'content-length': String(60 * 1024 * 1024) } }),
    ),
    /50 MiB/i,
  )

  // 2. shareFromFragment: aborting while reader.read() is pending must reject promptly
  const ac = new AbortController()
  const hangingStream = new ReadableStream({
    pull() { return new Promise(() => {}) },
  })
  const pendingRead = shareFromFragment(
    { fileUrl: 'https://files.example.test/slow.bin' },
    ac.signal,
    async () => new Response(hangingStream, { status: 200 }),
  )
  setTimeout(() => ac.abort(new Error('user cancelled')), 15)
  const outcome = await Promise.race([
    pendingRead.then(() => 'resolved', () => 'rejected'),
    new Promise<string>(r => setTimeout(() => r('hung'), 200)),
  ])
  assert.equal(outcome, 'rejected', 'shareFromFragment must abort promptly while awaiting reader.read()')

  // 3. BrowserShareTransfers with mocked indexedDB
  const prevIDB = (globalThis as any).indexedDB
  let closedCount = 0
  let throwOnTx = false
  Object.defineProperty(globalThis, 'indexedDB', {
    value: {
      open: () => {
        const req: any = {}
        queueMicrotask(() => {
          req.result = {
            close: () => { closedCount++ },
            transaction: () => {
              if (throwOnTx) throw new Error('tx boom')
              const tx: any = {
                objectStore: () => ({
                  get: () => ({ result: undefined }),
                }),
              }
              queueMicrotask(() => tx.oncomplete?.())
              return tx
            },
          }
          req.onsuccess?.()
        })
        return req
      },
    },
    configurable: true,
    writable: true,
  })
  try {
    const transfers = new BrowserShareTransfers()
    const missing = await transfers.read('nonexistent')
    assert.equal(missing, null, 'BrowserShareTransfers.read must return null (not undefined) when key is missing')
    throwOnTx = true
    const beforeClose = closedCount
    await assert.rejects(() => transfers.read('x'), /tx boom/)
    assert.equal(closedCount, beforeClose + 1, 'db.close() must run even if db.transaction() throws synchronously')
  } finally {
    Object.defineProperty(globalThis, 'indexedDB', { value: prevIDB, configurable: true, writable: true })
  }
})

// ============================================================================
// BUG 21: source-command-model.ts — prototype property on collabAgentToolCall + CRLF diffs in nativeDiffHunks
// ============================================================================
test('W2-21: sourceToolView avoids Object.prototype lookup & sourceCommandBlocks parses CRLF unified diffs', () => {
  const view = sourceToolView({
    kind: 'tool-call',
    id: '1' as any,
    name: 'codex.collabAgentToolCall',
    args: PartialArguments.fromText(JSON.stringify({ tool: 'toString' })),
    call: { name: 'codex.collabAgentToolCall', argsRaw: JSON.stringify({ tool: 'toString' }) },
  } as any, 'subagent')
  assert.equal(view.toolName, 'subagent', 'tool="toString" must not return Object.prototype.toString')

  const crlfDiff = '@@ -1,1 +1,1 @@\r\n-old\r\n\\ No newline at end of file\r\n+new\r\n\\ No newline at end of file\r\n'
  const blocks = sourceToolBlocks({
    kind: 'tool-call',
    id: '2' as any,
    name: 'codex.fileChange',
    args: PartialArguments.fromText(JSON.stringify({ changes: [{ path: 'a.txt', kind: { type: 'update' }, diff: crlfDiff }] })),
    call: { name: 'codex.fileChange', argsRaw: JSON.stringify({ changes: [{ path: 'a.txt', kind: { type: 'update' }, diff: crlfDiff }] }) },
  } as any, 'edit')
  assert.equal(blocks.length, 1)
  const parsed = JSON.parse((blocks[0] as any).call.argsRaw)
  assert.equal(parsed.old_string, 'old', 'CRLF diff must strip \\r and honor No newline marker')
  assert.equal(parsed.new_string, 'new', 'CRLF diff must strip \\r and honor No newline marker')
})

// ============================================================================
// BUG 22: source-export-markdown.ts — object arguments dropped on tool/call & tool-call parts
// ============================================================================
test('W2-22: exportConversationMarkdown serializes structured object arguments on tool/call and tool-call parts', () => {
  const md = exportConversationMarkdown('Demo', { kind: 'local', hostId: 'h1', sessionId: 's1' }, [
    {
      type: 'assistant/message',
      seq: 1,
      time: 1000,
      data: {
        message: {
          content: [{ type: 'tool-call', id: 'c1', name: 'search', arguments: { query: 'needle' } }],
        },
      },
    },
    {
      type: 'tool/call',
      seq: 2,
      time: 1001,
      data: { callId: 'c2', name: 'readFile', arguments: { path: '/etc/hosts' } },
    },
  ])
  assert.match(md, /"query": "needle"/, 'assistant tool-call object arguments must be serialized')
  assert.match(md, /"path": "\/etc\/hosts"/, 'tool/call event object arguments must be serialized')
})

// ============================================================================
// BUG 23: source-export-state.ts — materializesHistory verification fails on transient entries
// ============================================================================
test('W2-23: OriginalSourceExporter succeeds when materializesHistory page contains transient entries', async () => {
  const pageEntries = [
    { type: 'transient' as const, event: { type: 'status', seq: 0, time: 999, data: {} } },
    { type: 'event' as const, event: { type: 'user/message', seq: 1, time: 1000, data: { content: [{ type: 'text', text: 'hi' }] } } },
  ]
  let reads = 0
  const exporter = new OriginalSourceExporter(async () => ({
    title: 'With Transient',
    materializesHistory: true,
    assertCurrent() {},
    release() {},
    feed: {
      initial: { version: '["e1",1]', entries: pageEntries, before: '1', after: '1', hasBefore: false, hasAfter: false },
      async read() {
        reads++
        // Version advances during cold index materialization while content stays identical
        return { version: '["e1",2]', entries: pageEntries, before: '1', after: '1', hasBefore: false, hasAfter: false }
      },
    },
  }))
  const res = await exporter.sourceExport({
    source: {
      kind: 'hhpi',
      hostId: 'h1',
      sessionId: 'hhpi:m1:s1:codex:t1',
      identity: { machineId: 'm1', sourceId: 's1', engine: 'codex', nativeId: 't1' },
    },
    format: 'json',
  }, new AbortController().signal)
  assert.equal(res.type, 'ready', 'transient entries must not cause materializesHistory verification to fail')
  assert.ok(reads >= 2)
})

// ============================================================================
// BUG 24: surface/session-warmup.ts — double lease.release when retain() synchronously evicts entry
// ============================================================================
test('W2-24: createSessionWarmup does not double-release lease on reentrant eviction during retain()', () => {
  let acquired = 0
  let released = 0
  let warmup!: ReturnType<typeof createSessionWarmup>
  warmup = createSessionWarmup(
    {
      retain: (id: any) => {
        if (id === 's1') {
          // Synchronously evict s1 and replace with s2 during retain()
          warmup.update(['s2' as any])
        }
        return {
          ready: new Promise(() => {}),
          release() {},
        } as any
      },
    },
    {
      concurrency: 1,
      lease: {
        acquire: () => { acquired++ },
        release: () => { released++ },
      },
    },
  )
  warmup.update(['s1' as any])
  // s1 was acquired once and evicted once -> released must be 1, and s2 should now be opening (acquired=2)
  assert.equal(released, 1, 's1 lease must be released exactly once, not twice')
  assert.equal(acquired, 2, 'queued replacement s2 must be pumped after reentrant update()')
  warmup.dispose()
})

// ============================================================================
// BUG 25: surface/prefetch.ts — sync throw from load() escapes & concurrency: NaN prefetches nothing
// ============================================================================
test('W2-25: prefetchPaneArtifacts catches synchronous load() throws and handles NaN concurrency', async () => {
  const artifacts = new Map<string, Promise<string>>()
  const loaded: string[] = []
  await assert.doesNotReject(() => prefetchPaneArtifacts({
    entries: [{ url: '/a.js' }, { url: '/b.js' }],
    baseUrl: 'https://example.test/',
    artifacts,
    concurrency: Number.NaN,
    load: url => {
      loaded.push(url)
      if (url.endsWith('/a.js')) throw new Error('sync boom')
      return Promise.resolve('ok')
    },
  }))
  assert.equal(loaded.length, 2, 'NaN concurrency must fall back and still prefetch all entries')
  assert.equal(artifacts.has('https://example.test/a.js'), false, 'failed sync load must not poison artifacts map')
  assert.equal(await artifacts.get('https://example.test/b.js'), 'ok')
})

// ============================================================================
// BUG 26: source-capabilities.ts — capabilities/read throw synchronously after dispose + waitFor hangs after dispose
// ============================================================================
test('W2-26: SourceDirectory rejects asynchronously after dispose and aborts in-flight waitFor on dispose', async () => {
  const hangingApi = {
    nativeCapabilities: () => new Promise<any>(() => {}),
    nativeCall: () => new Promise<any>(() => {}),
  }
  const dir = new SourceDirectory(hangingApi as any, 'src-1')
  const inflight = dir.capabilities()
  dir.dispose()

  // In-flight caller must reject promptly on dispose even if transport ignores signal
  const outcome = await Promise.race([
    inflight.then(() => 'resolved', () => 'rejected'),
    new Promise<string>(r => setTimeout(() => r('hung'), 150)),
  ])
  assert.equal(outcome, 'rejected', 'in-flight capabilities() must reject when directory is disposed')

  // Post-dispose call must return a rejected Promise, NOT throw synchronously
  let syncThrew = false
  let p: Promise<unknown> | undefined
  try { p = dir.capabilities() } catch { syncThrew = true }
  assert.equal(syncThrew, false, 'capabilities() after dispose must return a rejected promise, not throw synchronously')
  await assert.rejects(() => p!)
})

// ============================================================================
// BUG 27: remote-structured-input.ts — dispatches thread/queue/start after signal aborted during readQueue
// ============================================================================
test('W2-27: submitRemoteStructuredInput does not dispatch thread/queue/start if aborted while awaiting readQueue', async () => {
  const session = makeSession({ status: 'idle', activeTurnId: null, codex: { threadId: 't1' } as any })
  const calls: string[] = []
  const ac = new AbortController()
  const owner = new NativeActionOwner(
    {
      call: async req => {
        calls.push(req.method)
        return { status: 'accepted', message: 'ok', result: { queuedSubmissionId: 'q-99' } }
      },
      receipt: async () => null,
    },
    { createLedger: () => new MemoryOperationTransactions() },
  )
  owner.setStorage({ scope: 'acct1', storage: new MemoryStorage() })
  await owner.restore()

  const structuredOwner = {
    nativeActions: owner,
    sourceDirectory: () => ({
      capabilities: async () => ({
        methods: { 'thread/queue/add': 'write', 'thread/queue/start': 'write' },
        unavailable: {},
      }),
    }) as any,
    readQueue: async () => {
      ac.abort(new Error('aborted during readQueue'))
      return { data: [{ id: 'q-99', clientUserMessageId: 'req-1' }] }
    },
  }
  try {
    await submitRemoteStructuredInput(
      structuredOwner,
      session,
      [{ type: 'text', text: 'hello' }],
      'queue',
      'req-1',
      async () => [],
      ac.signal,
    )
    assert.deepEqual(calls, ['thread/queue/add'], 'thread/queue/start must not be dispatched after caller signal aborts')
  } finally {
    owner.dispose()
  }
})

// ============================================================================
// BUG 28: source-turn-summaries.ts — accept() fails to invalidate cached snapshot + non-string block.text crash
// ============================================================================
test('W2-28: SourceTurnDirectory.accept invalidates cached snapshot & residentTurns tolerates non-string text', () => {
  const resident = [
    {
      body: true,
      entry: {
        type: 'event' as const,
        event: {
          type: 'user/message' as const,
          seq: 1 as any,
          time: 1000,
          surfaceOp: 'append' as const,
          data: { turn: 0, content: [{ type: 'text', text: null as any }, { type: 'text', text: 'real title' }] },
        },
      },
    },
  ]
  const dir = new SourceTurnDirectory(() => resident as any)
  const initial = dir.getSnapshot()
  assert.equal(initial.length, 1)
  assert.equal(initial[0]!.title, 'real title')

  const page = {
    ...makePage(makeSession(), [], { version: 2 }),
    turns: [{ turn: 1, anchorSeq: 5, title: 'Supplied turn', toolCount: 2, time: 2000 }],
  }
  dir.accept(page as any)
  const updated = dir.getSnapshot()
  assert.equal(updated.length, 2, 'accept() must invalidate cached snapshot so supplied turns appear immediately')
  assert.equal(updated[1]!.title, 'Supplied turn')
})

// ============================================================================
// BUG 29: workbench-model.ts — decodeGitPath('"') returns '' + CRLF breaks parseWorkbenchChanges
// ============================================================================
test('W2-29: decodeGitPath handles single quote & parseWorkbenchChanges strips Windows CRLF', () => {
  assert.equal(decodeGitPath('"'), '"', 'single quote is not a quoted git path')
  const status = '# branch.head main\r\n1 M. N... 100644 100644 100644 aaa bbb "a b.txt"\r\n? untracked.txt\r\n'
  const staged = '3\t1\t"a b.txt"\r\n'
  const parsed = parseWorkbenchChanges(status, staged)
  assert.equal(parsed.branch, 'main')
  assert.equal(parsed.changes.length, 2)
  assert.equal(parsed.changes[0]!.path, 'a b.txt')
  assert.equal(parsed.changes[0]!.added, 3)
  assert.equal(parsed.changes[1]!.path, 'untracked.txt')
})

// ============================================================================
// BUG 30: update-preparation.ts — checkpoint() hangs on dispose() when participant ignores signal
// ============================================================================
test('W2-30: WorkspaceUpdatePreparations.checkpoint rejects promptly on dispose even if participant ignores signal', async () => {
  const prep = createWorkspaceUpdatePreparations({ timeoutMs: 800 })
  prep.register('slow-editor', () => new Promise(() => {}))
  const cp = prep.checkpoint()
  setTimeout(() => prep.dispose(), 15)
  const outcome = await Promise.race([
    cp.then(() => 'resolved', () => 'rejected'),
    new Promise<string>(r => setTimeout(() => r('hung'), 200)),
  ])
  assert.equal(outcome, 'rejected', 'checkpoint() must reject immediately on dispose(), not wait for timeout')
})

// ============================================================================
// BUG 32: source-session-references.ts — truncation leaving empty text or exceeding MAX_BYTES
// ============================================================================
test('W2-32: SourceSessionReferences.serialize drops empty truncated stub and never exceeds 32 KiB', async () => {
  // Construct a large previous message (~32 KiB) plus an older message whose text consists of characters
  // that expand heavily under JSON escaping (control chars \u0000 -> 6 bytes each) so remaining > 0 initially
  // but truncation shrinks it to empty string.
  const hugeFiller = 'a'.repeat(32_200)
  const ctrlOnly = '\u0001'.repeat(50)
  const route = { kind: 'local-dsh' as const, hostId: 'local', sessionId: 'other' }
  const row = {
    id: 'other',
    hostId: 'local',
    sourceSessionId: 'other',
    displayTitle: 'Other',
    hostLabel: 'Host',
    hostOnline: true,
    archived: false,
    updatedAt: 100,
    pinned: false,
  }
  const appIdentity = { signal: new AbortController().signal } as any
  const fakeHost = {
    sourceExporter: {
      sourceReference: async () => ({
        title: 'T',
        version: 'v1',
        before: null,
        after: null,
        hasBefore: false,
        hasAfter: false,
        latestSourceSeq: 2,
        searchedPages: 1,
        entries: [
          userEntry(1, ctrlOnly),
          userEntry(2, hugeFiller),
        ],
      }),
    } as any,
  }
  const refs = new SourceSessionReferences({
    hostId: 'local',
    application: { getSnapshot: () => appIdentity },
    capture: () => ({ signal: new AbortController().signal, assertCurrent() {} }),
    workspace: {
      getSnapshot: () => ({ catalog: { ids: ['other'], byId: { other: row } } as any }),
      host: () => fakeHost,
    },
  })
  const out = await refs.serialize('self', JSON.stringify(route), new AbortController().signal)
  const totalBytes = new TextEncoder().encode(out).length
  assert.ok(totalBytes <= 32 * 1024, `serialized reference exceeded 32 KiB (${totalBytes} bytes)`)
  const jsonStart = out.indexOf('{')
  const parsed = JSON.parse(out.slice(jsonStart))
  assert.equal(parsed.messages.some((m: any) => !m.text.trim()), false, 'must not retain empty-text stub after truncation')
})

// ============================================================================
// BUG 33: draft-ownership.ts — double-disposing old seat deletes newer owner's set
// ============================================================================
test('W2-33: DraftOwnership disposer is idempotent and never deletes a newer active owner', () => {
  const ownership = new DraftOwnership()
  const first = { name: 'first' }
  const second = { name: 'second' }
  const releaseFirst = ownership.retain('draft-1', first)
  releaseFirst()
  const releaseSecond = ownership.retain('draft-1', second)
  // Calling first disposer a second time must NOT wipe out second owner
  releaseFirst()
  assert.equal(ownership.owner('draft-1'), second, 'duplicate call to old disposer must not delete newer owner')
  releaseSecond()
  assert.equal(ownership.owner('draft-1'), undefined)
})

// ============================================================================
// BUG 34: graph-document.ts — head facade breaks removeChild/insertBefore/contains for deduplicated style nodes
// ============================================================================
test('W2-34: createGraphHeadFacade supports removeChild, insertBefore, and contains for deduplicated styles', () => {
  const dom = new JSDOM('<!doctype html><html><head><style>.shared { color: red; }</style></head><body><div id="surf"></div></body></html>')
  const doc = dom.window.document as Document
  const surface = doc.getElementById('surf') as HTMLElement
  const { head, shadowStyles } = createGraphHeadFacade(doc, surface)

  const dup = doc.createElement('style')
  dup.textContent = '.shared { color: red; }'
  head.appendChild(dup)
  assert.equal(shadowStyles.contains(dup), true)
  assert.equal(head.contains(dup), true, 'head.contains() must see deduplicated styles in shadowStyles')

  // insertBefore referencing a deduplicated style node must not throw NotFoundError
  const unique = doc.createElement('style')
  unique.textContent = '.unique { color: blue; }'
  assert.doesNotThrow(() => head.insertBefore(unique, dup))
  assert.equal(surface.contains(unique), true)

  // removeChild on a deduplicated style node must remove it from shadowStyles without throwing NotFoundError
  assert.doesNotThrow(() => head.removeChild(dup))
  assert.equal(shadowStyles.contains(dup), false)
})
