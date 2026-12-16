/**
 * Deep adversarial bug-hunt audit for hapi-dsh/src/client/ pure .ts engines.
 * Every test reproduces an independent root-cause failure mode before fixing.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { RemoteRecovery } from '../src/client/remote-recovery.ts'
import { InterruptedPrependAnchor, INTERRUPTED_PREPEND_ATTRIBUTE } from '../src/client/seamless/interrupted-anchor.ts'
import { WorkspaceShareInbox } from '../src/client/share-inbox-state.ts'
import type { SharePayload, ShareRecord, ShareTarget, ShareTransfers } from '../src/client/share-transfer.ts'
import { installRemoteFileUpload } from '../src/client/remote-file-upload.ts'
import { sourceFileContains } from '../src/client/source-file-management.ts'
import { formatNativeAnswers, type NativeQuestion } from '../src/client/native-input.ts'
import { nativePermissionDescriptions } from '../src/client/native-tool-admission.ts'
import { RemoteOperationLedger } from '../src/client/remote-operation-ledger.ts'
import { NativeActionOwner } from '../src/client/remote-native-actions.ts'
import { nativeActionStoragePrefix } from '../src/client/remote-storage.ts'
import { isPluginEventsRequest, SharedPluginEvents } from '../src/client/plugin-events.ts'
import { BROWSER_LOCAL_AVAILABILITY_TIMEOUT_MS, startBrowserLocalTranscription } from '../src/client/source-voice/realtime-transcription.ts'
import { captureShareTurn, hasShareTurnDom } from '../src/client/turn-share-dom.ts'
import { HostBootQueue } from '../src/client/surface/host-boot-queue.ts'
import { initialWorkspace, parseWorkspaceState, WorkspaceStore } from '../src/client/model.ts'
import { RemoteNativeServices } from '../src/client/remote-native-services-state.ts'
import { prepareSourceImageBlob } from '../src/client/source-image-preparation.ts'
import { nativeServicesFixture } from './fixtures/native-services.ts'

function memoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() { return data.size },
    clear() { data.clear() },
    getItem(key: string) { return data.has(key) ? data.get(key)! : null },
    key(index: number) { return [...data.keys()][index] ?? null },
    removeItem(key: string) { data.delete(key) },
    setItem(key: string, value: string) { data.set(key, String(value)) },
  }
}

function patchGlobals(entries: Record<string, unknown>): () => void {
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(entries)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

// ─── Bug 1: RemoteRecovery stale perform closure & synchronous re-entry ──────
test('Bug 1: RemoteRecovery executes replacement perform handler when target changes mid-flight', async () => {
  const recovery = new RemoteRecovery()
  const gate = Promise.withResolvers<void>()
  const log: string[] = []

  const first = recovery.request('target-A', async () => {
    log.push('perform-A')
    await gate.promise
  })
  const second = recovery.request('target-B', async () => {
    log.push('perform-B')
  })

  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(log, ['perform-A', 'perform-B'])
})

// ─── Bug 2: InterruptedPrependAnchor leaked refcount on first-rAF disconnect ─
test('Bug 2: InterruptedPrependAnchor releases port attribute and refcount if port disconnects before first rAF', () => {
  const frames: FrameRequestCallback[] = []
  const attrs = new Map<string, string>()
  const row = {
    id: 'r1',
    isConnected: true,
    getAttribute: (n: string) => (n === 'data-chat-node-key' ? 'msg-1' : null),
    closest: () => null,
    getBoundingClientRect: () => ({ top: 100 }),
  }
  const port = {
    isConnected: true,
    scrollTop: 200,
    scrollHeight: 2000,
    clientHeight: 600,
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
    contains: () => true,
    querySelectorAll: () => [row],
    getBoundingClientRect: () => ({ top: 0 }),
    ownerDocument: {
      defaultView: {
        requestAnimationFrame: (cb: FrameRequestCallback) => { frames.push(cb); return frames.length },
      },
    },
  }

  const anchor = new InterruptedPrependAnchor(
    row as unknown as HTMLElement,
    port as unknown as HTMLElement,
    { key: 'msg-1', offset: 100 },
  )
  assert.equal(attrs.has(INTERRUPTED_PREPEND_ATTRIBUTE), true)
  anchor.commit()
  // Port disconnects before the first rAF fires
  port.isConnected = false
  frames.shift()!(0)

  // Attribute must be released and subsequent release() must not stay blocked
  assert.equal(attrs.has(INTERRUPTED_PREPEND_ATTRIBUTE), false)
  anchor.release()
  assert.equal(attrs.has(INTERRUPTED_PREPEND_ATTRIBUTE), false)
})

// ─── Bug 3: WorkspaceShareInbox cross-account select race & unhandled apply ──
test('Bug 3: WorkspaceShareInbox ignores stale aborted select on account switch and does not emit unhandled rejection on scope clear', async () => {
  const updateGate = Promise.withResolvers<void>()
  const rows = new Map<string, ShareRecord>()
  const transfers: ShareTransfers = {
    async read(id) { return rows.get(id) ?? null },
    async put(payload) { rows.set('s1', { ...payload, id: 's1' }); return 's1' },
    async delete(id) { rows.delete(id) },
    async update(id, change) {
      await updateGate.promise
      const row = rows.get(id)!
      const next = change(row)
      rows.set(id, next)
      return next
    },
  }
  const scopeA = { accountId: 'acct-a', origin: 'https://a.example' }
  const scopeB = { accountId: 'acct-b', origin: 'https://b.example' }
  const target: ShareTarget = { kind: 'local-dsh', hostId: 'local', sessionId: 'sess-1' }
  const payload: SharePayload = { title: 't', text: 'hello', url: '', files: [], createdAt: Date.now() }

  const inbox = new WorkspaceShareInbox(transfers, { getItem: () => 'win-1', setItem() {} }, scopeA)
  await inbox.ingest(payload)
  const selecting = inbox.select(target)
  // Switch account while select() is awaiting transfers.update
  inbox.setScope(scopeB)
  updateGate.resolve()
  await selecting

  // New account must not be polluted with stale account's error phase
  assert.notEqual(inbox.getSnapshot().phase, 'error')
  assert.equal(inbox.getSnapshot().error, null)

  // Now test apply() when scope is cleared before microtask wake fires
  let unhandled: unknown = null
  const onUnhandled = (err: unknown) => { unhandled = err }
  process.once('unhandledRejection', onUnhandled)
  try {
    const fastRows = new Map<string, ShareRecord>()
    const fastTransfers: ShareTransfers = {
      async read(id) { return fastRows.get(id) ?? null },
      async put(p) { fastRows.set('s2', { ...p, id: 's2' }); return 's2' },
      async delete(id) { fastRows.delete(id) },
      async update(id, change) { const n = change(fastRows.get(id)!); fastRows.set(id, n); return n },
    }
    const inbox2 = new WorkspaceShareInbox(fastTransfers, { getItem: () => 'win-2', setItem() {} }, scopeA)
    await inbox2.ingest(payload)
    await inbox2.select(target)
    // Clear scope synchronously before wake()'s microtask calls apply()
    inbox2.setScope(undefined)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(unhandled, null)
    inbox2.dispose()
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    inbox.dispose()
  }
})

// ─── Bug 4: remote-file-upload infinite loop on bad chunk/offset & stream error
test('Bug 4: installRemoteFileUpload rejects stalled/zero chunkBytes instead of looping forever and preserves stream errors', async () => {
  let provider: { upload: (...args: unknown[]) => Promise<unknown> } | undefined
  let appendCalls = 0
  const ctx = {
    get: () => undefined,
    locale: { getSnapshot: () => ({ active: 'en' }) },
    logger: { warn() {} },
    fileUpload: {
      registerProvider(p: typeof provider) { provider = p; return () => {} },
    },
  }
  const binding = {
    target: { kind: 'hhpi', hostId: 'local', sessionId: 'hhpi:m:s:codex:t', identity: { machineId: 'm', sourceId: 's', engine: 'codex', nativeId: 't' } },
    machineId: 'm',
    workspaceId: 'w',
    pathStyle: 'posix',
  }
  const client = {
    async resolve() {
      return {
        owner: { scope: 'acct', binding },
        services: {
          binding,
          uploads: {
            async begin() { return { uploadId: 'u1', operationId: 'op1', target: binding.target, destination: { kind: 'attachment', name: 'a.txt' }, bytes: 10, receivedBytes: 0, chunkBytes: 0 } },
            async status() { return { state: 'uploading', transfer: { uploadId: 'u1', operationId: 'op1', target: binding.target, destination: { kind: 'attachment', name: 'a.txt' }, bytes: 10, receivedBytes: 0, chunkBytes: 0 } } },
            async append() {
              appendCalls++
              if (appendCalls > 5) throw new Error('INFINITE_LOOP_DETECTED')
              return { receivedBytes: 0 }
            },
            async finish() { throw new Error('should not reach finish') },
            async cancel() { return { state: 'cancelled' } },
          },
        },
      }
    },
  }

  installRemoteFileUpload(ctx as never, client as never)
  assert.ok(provider)

  await assert.rejects(
    provider!.upload('hhpi:m:s:codex:t', new Uint8Array(10), 'a.txt', new AbortController().signal),
    (err: Error) => !/INFINITE_LOOP_DETECTED/.test(err.message),
  )
  assert.equal(appendCalls, 0)

  // Also verify inputBlob preserves original STREAM_LIMIT / read error even if reader.cancel rejects
  const failingCancelStream = new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(new Error('ORIGINAL_READ_FAILURE')) },
    cancel() { throw new Error('CANCEL_MASKING_ERROR') },
  })
  await assert.rejects(
    provider!.upload('hhpi:m:s:codex:t', failingCancelStream, 's.bin', new AbortController().signal),
    /ORIGINAL_READ_FAILURE/,
  )
})

// ─── Bug 5: sourceFileContains Windows drive root & empty parent ─────────────
test('Bug 5: sourceFileContains handles Windows drive roots and rejects empty parents', () => {
  assert.equal(sourceFileContains('C:\\', 'C:\\Users\\test'), true)
  assert.equal(sourceFileContains('C:\\', 'c:\\Users\\test'), true)
  assert.equal(sourceFileContains('C:\\', 'c:\\'), true)
  assert.equal(sourceFileContains('', '/etc/passwd'), false)
  assert.equal(sourceFileContains('/', '/etc/passwd'), true)
})

// ─── Bug 6: Prototype property lookup crashes / leaks in native-input & tool-admission
test('Bug 6: formatNativeAnswers and nativePermissionDescriptions are safe against prototype keys', () => {
  const questions: NativeQuestion[] = [
    { id: 'toString', question: 'Q1', required: false, multiple: false, isOther: false, options: [] },
    { id: '__proto__', question: 'Q2', required: false, multiple: false, isOther: false, options: [] },
  ]
  const formatted = formatNativeAnswers(questions, {
    ['__proto__' as string]: { selected: ['optA'], userNote: '' },
  })
  assert.deepEqual(formatted.toString, { answers: [] })
  // Must have own property '__proto__' rather than mutating prototype
  const protoValues: Record<string, { selected: string[]; userNote: string }> = Object.create(null)
  protoValues['__proto__'] = { selected: ['optA'], userNote: '' }
  const formatted2 = formatNativeAnswers(questions, protoValues)
  assert.equal(Object.hasOwn(formatted2, '__proto__'), true)
  assert.deepEqual(Object.getOwnPropertyDescriptor(formatted2, '__proto__')?.value, { answers: ['optA'] })

  const descriptions = nativePermissionDescriptions({
    fileSystem: {
      entries: [{ access: 'read', path: { value: { kind: 'toString' } } }],
    },
  }, false)
  assert.equal(descriptions.length, 1)
  assert.doesNotMatch(descriptions[0]!, /\[native code\]|function/)
})

// ─── Bug 7: RemoteOperationLedger poisoned IDB singleton on sync throw / close
test('Bug 7: RemoteOperationLedger recovers from synchronous indexedDB.open throw and closed DB connection', async () => {
  let openCalls = 0
  let closed = false
  let fakeDb: Record<string, unknown> | undefined
  const fakeIndexedDB = {
    open() {
      openCalls++
      if (openCalls === 1) throw new DOMException('Blocked temporarily', 'SecurityError')
      const req: Record<string, unknown> = {}
      const storeMap = new Map<string, unknown>()
      const db: Record<string, unknown> = {
        createObjectStore() {},
        close() { closed = true; if (typeof db.onclose === 'function') (db.onclose as () => void)() },
        transaction() {
          if (closed) throw new DOMException('The database connection is closing', 'InvalidStateError')
          const tx: Record<string, unknown> = {
            objectStore() {
              return {
                get(k: string) {
                  const r: Record<string, unknown> = {}
                  queueMicrotask(() => { r.result = storeMap.get(k); (r.onsuccess as (() => void) | undefined)?.() })
                  return r
                },
                put(v: { key: string }) {
                  storeMap.set(v.key, v)
                  queueMicrotask(() => { (tx.oncomplete as (() => void) | undefined)?.() })
                },
              }
            },
            abort() {},
          }
          return tx
        },
      }
      fakeDb = db
      closed = false
      queueMicrotask(() => { req.result = db; (req.onsuccess as (() => void) | undefined)?.() })
      return req
    },
  }
  const restore = patchGlobals({ indexedDB: fakeIndexedDB })
  try {
    const ledger = new RemoteOperationLedger({ storage: memoryStorage(), scope: 'test-scope' })
    // 1. First open throws synchronously — must NOT poison subsequent calls
    await assert.rejects(ledger.read('op-1'), /Blocked temporarily/)
    // 2. Second open succeeds
    const val = await ledger.read('op-1')
    assert.equal(val, undefined)
    // 3. Browser closes DB unexpectedly — next call must reopen instead of failing with InvalidStateError
    assert.ok(fakeDb)
    ;(fakeDb!.close as () => void)()
    const valAfterClose = await ledger.read('op-1')
    assert.equal(valAfterClose, undefined)
    assert.equal(openCalls, 3)
  } finally {
    restore()
  }
})

// ─── Bug 8: NativeActionOwner revokeSession / restore crash on corrupt/vanished key
test('Bug 8: NativeActionOwner revokeSession revokes target keys even when another key is corrupt, and restore ignores vanished keys', async () => {
  const storage = memoryStorage()
  const scope = 'acct-1'
  const prefix = nativeActionStoragePrefix(scope)
  const targetSession = 'hhpi:m1:s1:codex:t1'
  const targetKey = prefix + encodeURIComponent(JSON.stringify(['native-action', targetSession, 'rename']))
  const corruptKey = prefix + 'corrupt-entry'
  // Put corrupt key BEFORE target key
  storage.setItem(corruptKey, '{not valid json')
  storage.setItem(targetKey, JSON.stringify({ version: 1, sessionId: targetSession, intent: 'rename' }))

  const retiredIds: string[] = []
  const owner = new NativeActionOwner(
    { call: async () => ({ status: 'accepted', message: 'ok' }), receipt: async () => ({ status: 'accepted', message: 'ok' }) },
    {
      createLedger: () => ({
        async read() { return null },
        async transition(id, update, mirror) {
          const next = update(undefined, false)
          mirror(next)
          if (next === null) retiredIds.push(id)
          return next
        },
      }),
    },
  )
  owner.setStorage({ storage, scope })
  // Must NOT crash on corruptKey and MUST remove targetKey + retire ledger entry
  await owner.revokeSession(targetSession)
  assert.equal(storage.getItem(targetKey), null)
  assert.equal(retiredIds.length, 1)

  // Also test multi-tab race in restore(): key exists during storage.key(i), vanishes before storage.getItem(key)
  let vanishedOnce = false
  const racingStorage: Storage = {
    get length() { return 1 },
    clear() {},
    key(i: number) { return i === 0 ? targetKey : null },
    getItem() { vanishedOnce = true; return null },
    removeItem() {},
    setItem() {},
  }
  const owner2 = new NativeActionOwner(
    { call: async () => ({ status: 'accepted', message: 'ok' }), receipt: async () => ({ status: 'accepted', message: 'ok' }) },
    { createLedger: () => ({ async read() { return null }, async transition() { return null } }) },
  )
  owner2.setStorage({ storage: racingStorage, scope })
  await owner2.restore()
  assert.equal(vanishedOnce, true)
  owner.dispose()
  owner2.dispose()
})

// ─── Bug 9: SharedPluginEvents abort hang during open, listener leak, invalid URL
test('Bug 9: SharedPluginEvents.response aborts during slow open, stop removes parent listener, isPluginEventsRequest handles invalid URL', async () => {
  // 1. Malformed URL must return false, not throw TypeError
  assert.equal(isPluginEventsRequest('http://[::1'), false)

  // 2. response(paneSignal) must reject immediately when paneSignal aborts during slow fetch
  const neverFetch = (() => new Promise<Response>(() => {})) as typeof fetch
  let addedListeners = 0
  let removedListeners = 0
  const hostAbort = new AbortController()
  const origAdd = hostAbort.signal.addEventListener.bind(hostAbort.signal)
  const origRem = hostAbort.signal.removeEventListener.bind(hostAbort.signal)
  hostAbort.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
    addedListeners++; return origAdd(...args)
  }) as AbortSignal['addEventListener']
  hostAbort.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
    removedListeners++; return origRem(...args)
  }) as AbortSignal['removeEventListener']

  const shared = new SharedPluginEvents(neverFetch, 'http://host.invalid/plugins/events', hostAbort.signal)
  const paneAbort = new AbortController()
  const pending = shared.response(paneAbort.signal)
  paneAbort.abort(new DOMException('Pane closed', 'AbortError'))

  const outcome = await Promise.race([
    pending.then(() => 'resolved', (err: unknown) => err),
    new Promise(resolve => setTimeout(() => resolve('HUNG'), 100)),
  ])
  assert.notEqual(outcome, 'HUNG', 'response() must not hang when caller signal aborts during slow open')
  assert.equal((outcome as Error)?.name, 'AbortError')

  // 3. stop() must remove the constructor's abort listener on hostAbort.signal
  shared.stop()
  assert.equal(removedListeners, addedListeners)
})

// ─── Bug 11: realtime-transcription poisoned probe after timeout & stop() throw
test('Bug 11: realtime-transcription evicts timed-out availability probe and cleans up when recognition.stop throws', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let availableCalls = 0
  let stopShouldThrow = false
  let recognitionAborts = 0

  class FakeSpeechRecognition extends EventTarget {
    continuous = false
    interimResults = false
    lang = ''
    processLocally = false
    onresult: unknown = null
    onerror: unknown = null
    onend: unknown = null
    static available() {
      availableCalls++
      if (availableCalls === 1) return new Promise<string>(() => {}) // hangs forever
      return Promise.resolve('available')
    }
    start() {}
    stop() { if (stopShouldThrow) throw new Error('InvalidStateError') }
    abort() { recognitionAborts++ }
  }
  Object.defineProperty(FakeSpeechRecognition.prototype, 'processLocally', {
    value: false,
    configurable: true,
    writable: true,
  })

  const restore = patchGlobals({
    navigator: { userAgent: 'Mozilla/5.0', language: 'en-US', userAgentData: { platform: 'Linux', mobile: false } },
    SpeechRecognition: FakeSpeechRecognition,
  })
  try {
    const callbacks = { onConnected() {}, onPartial() {}, onFinal() {}, onError() {} }
    // 1. First call hangs until timeout
    const p1 = startBrowserLocalTranscription({ language: 'en-US', callbacks })
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(BROWSER_LOCAL_AVAILABILITY_TIMEOUT_MS + 10)
    await assert.rejects(p1, /timed out/)
    assert.equal(availableCalls, 1)

    // 2. Retry MUST invoke available() fresh rather than joining the dead probe
    const p2 = startBrowserLocalTranscription({ language: 'en-US', callbacks })
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(BROWSER_LOCAL_AVAILABILITY_TIMEOUT_MS + 10)
    const session = await p2
    assert.equal(availableCalls, 2)

    // 3. Throwing recognition.stop() must still clean up handlers / release recognition
    stopShouldThrow = true
    await session.stop().catch(() => {})
    assert.equal(recognitionAborts, 1)
  } finally {
    restore()
  }
})

// ─── Bug 12: turn-share-dom empty data-chat-turn="" matches turn 0 & FileReader abort hang
test('Bug 12: turn-share-dom ignores empty data-chat-turn for turn 0 and rejects immediately on abort during FileReader', async () => {
  const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
  }
  const dom = new JSDOM(
    `<main>
      <div data-chat-turn="" data-chat-node-key="unrelated"><p>Unrelated empty turn attr</p></div>
      <div data-chat-turn="0" data-chat-node-key="msg-0"><p>Actual turn zero</p></div>
    </main>`,
    { url: 'https://display.invalid' },
  )

  const selection = { turn: 0, startSeq: 0, endSeq: 1, time: 1, keys: ['msg-0'] }
  // Empty data-chat-turn="" alone must NOT satisfy turn 0
  const emptyOnly = new JSDOM(`<main><div data-chat-turn="" data-chat-node-key="msg-0"><p>Wrong</p></div></main>`, { url: 'https://display.invalid' })
  assert.equal(hasShareTurnDom(emptyOnly.window.document.querySelector('main')!, selection), false)
  emptyOnly.window.close()

  const restore = patchGlobals({
    document: dom.window.document,
    location: dom.window.location,
    FileReader: dom.window.FileReader,
    getComputedStyle: () => Object.assign([], { getPropertyValue: () => '' }),
  })
  try {
    const captured = await captureShareTurn(dom.window.document.querySelector('main')!, selection, new AbortController().signal)
    assert.match(captured.html, /Actual turn zero/)
    assert.doesNotMatch(captured.html, /Unrelated empty turn attr/)
  } finally {
    restore()
    dom.window.close()
  }

  // Verify FileReader abort settles promptly instead of hanging forever
  const imgDom = new JSDOM(
    `<main><div data-chat-turn="1" data-chat-node-key="k1"><img src="https://display.invalid/pic.png"></div></main>`,
    { url: 'https://display.invalid' },
  )
  let readerAborted = false
  class SlowFileReader {
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    onabort: (() => void) | null = null
    result: unknown = null
    error: unknown = null
    readAsDataURL() { /* intentionally hangs until aborted */ }
    abort() { readerAborted = true; this.onabort?.() }
  }
  const restore2 = patchGlobals({
    document: imgDom.window.document,
    location: imgDom.window.location,
    FileReader: SlowFileReader,
    getComputedStyle: () => Object.assign([], { getPropertyValue: () => '' }),
  })
  try {
    const abort = new AbortController()
    const promise = captureShareTurn(
      imgDom.window.document.querySelector('main')!,
      { turn: 1, startSeq: 1, endSeq: 2, time: 1, keys: ['k1'] },
      abort.signal,
      async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    )
    await new Promise(resolve => setImmediate(resolve))
    abort.abort(new DOMException('Cancelled', 'AbortError'))
    const result = await Promise.race([
      promise.then(() => 'RESOLVED', (e: unknown) => e),
      new Promise(resolve => setTimeout(() => resolve('HUNG'), 100)),
    ])
    assert.notEqual(result, 'HUNG', 'captureShareTurn must not hang when signal aborts during FileReader')
    assert.equal(readerAborted, true)
  } finally {
    restore2()
    imgDom.window.close()
  }
})

// ─── Bug 13: HostBootQueue concurrent duplicate boot for same host ID ─────────
test('Bug 13: HostBootQueue does not run two concurrent boots for the same host ID', async () => {
  const queue = new HostBootQueue(() => 'host-A')
  let activeForA = 0
  let maxActiveForA = 0
  const gate1 = Promise.withResolvers<void>()
  const gate2 = Promise.withResolvers<void>()

  queue.add('host-A', async () => {
    activeForA++; maxActiveForA = Math.max(maxActiveForA, activeForA)
    await gate1.promise
    activeForA--
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activeForA, 1)

  // Re-add the same host while its first boot is still active
  queue.add('host-A', async () => {
    activeForA++; maxActiveForA = Math.max(maxActiveForA, activeForA)
    await gate2.promise
    activeForA--
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(maxActiveForA, 1, 'same host must never boot twice concurrently')

  gate1.resolve()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activeForA, 1)
  gate2.resolve()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activeForA, 0)
  queue.dispose()
})

// ─── Bug 14: model.ts __proto__ window ID corruption & resize() invalid args ─
test('Bug 14: parseWorkspaceState rejects __proto__ IDs and WorkspaceStore.resize ignores non-integer boundary or overflowing weights', () => {
  // 1. __proto__ as window ID must not silently drop focused/zoomed own properties
  assert.throws(() => parseWorkspaceState({
    schemaVersion: 1,
    revision: 0,
    windows: [{ id: '__proto__', name: 'W1', root: { type: 'pane', id: 'p1', resource: { kind: 'empty' } } }],
    activeWindowId: '__proto__',
    focused: {},
    zoomed: {},
  }))

  // 2. resize() with non-integer boundary or overflowing weights must not crash
  let seq = 0
  const store = new WorkspaceStore(initialWorkspace(() => `id-${++seq}`), () => `id-${++seq}`)
  store.split('horizontal')
  const split = store.active().root
  assert.equal(split.type, 'split')
  const beforeRev = store.getSnapshot().revision
  assert.doesNotThrow(() => store.resize(split.id, 0.5, 1, 1))
  assert.doesNotThrow(() => store.resize(split.id, Number.NaN, 1, 1))
  assert.doesNotThrow(() => store.resize(split.id, 0, 1e308, 1e308))
  assert.equal(store.getSnapshot().revision, beforeRev)
})

// ─── Bug 15: RemoteNativeServices.terminate() joins stale pre-termination read
test('Bug 15: RemoteNativeServices.terminate refreshes fresh post-termination rows even when a read was already in flight', async t => {
  const f = nativeServicesFixture()
  const controller = new RemoteNativeServices(f.session, f.api, f.captureAccess)
  t.after(() => { controller.dispose(); f.close() })

  const staleReadGate = Promise.withResolvers<void>()
  let bgReadCount = 0
  let terminated = false
  f.api.nativeCall = async (request) => {
    if (request.method === 'thread/backgroundTerminals/terminate') {
      terminated = true
      return { ok: true, value: { status: 'accepted', message: 'terminated', result: {} } }
    }
    if (request.method === 'thread/backgroundTerminals/list') {
      bgReadCount++
      if (bgReadCount === 1) {
        await staleReadGate.promise
        return {
          ok: true,
          value: {
            status: 'accepted',
            message: 'ok',
            result: {
              data: [{ processId: 'proc-1', itemId: 'item-1', command: 'sleep 99', cwd: '/tmp' }],
              nextCursor: null,
            },
          },
        }
      }
      return {
        ok: true,
        value: {
          status: 'accepted',
          message: 'ok',
          result: { data: terminated ? [] : [{ processId: 'proc-1', itemId: 'item-1', command: 'sleep 99', cwd: '/tmp' }], nextCursor: null },
        },
      }
    }
    return { ok: true, value: { status: 'accepted', message: 'ok', result: { data: [], nextCursor: null } } }
  }

  // Start background read (in flight)
  const inFlight = controller.read('background')
  await new Promise(resolve => setImmediate(resolve))
  // Terminate proc-1 while first read is still in flight
  const terminating = controller.terminate('proc-1')
  await new Promise(resolve => setImmediate(resolve))
  staleReadGate.resolve()
  await Promise.all([inFlight, terminating])

  // Snapshot MUST reflect the post-termination empty list, not the stale pre-termination list
  assert.equal(bgReadCount, 2)
  assert.deepEqual(controller.getSnapshot().background.rows, [])
})

// ─── Bug 16: prepareSourceImageBlob infinite loop on non-positive / NaN budget
test('Bug 16: prepareSourceImageBlob rejects non-positive or NaN byteBudget instead of infinite looping', async () => {
  let toBlobCalls = 0
  const restore = patchGlobals({
    createImageBitmap: async () => ({ width: 100, height: 100, close() {} }),
    document: {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ clearRect() {}, drawImage() {} }),
          toBlob(cb: (blob: Blob | null) => void, type: string) {
            toBlobCalls++
            if (toBlobCalls > 10) throw new Error('INFINITE_LOOP_DETECTED')
            cb(new Blob([new Uint8Array(50)], { type }))
          },
        }
      },
    },
  })
  try {
    const input = new Blob([new Uint8Array(50)], { type: 'image/png' })
    await assert.rejects(
      prepareSourceImageBlob(input, new AbortController().signal, -1),
      (err: Error) => !/INFINITE_LOOP_DETECTED/.test(err.message),
    )
    await assert.rejects(
      prepareSourceImageBlob(input, new AbortController().signal, 0),
      (err: Error) => !/INFINITE_LOOP_DETECTED/.test(err.message),
    )
    await assert.rejects(
      prepareSourceImageBlob(input, new AbortController().signal, Number.NaN),
      (err: Error) => !/INFINITE_LOOP_DETECTED/.test(err.message),
    )
    assert.equal(toBlobCalls, 0)
  } finally {
    restore()
  }
})
