/** Real native action owner and source directory; only authenticated RPC/receipt and upload IO are fixtures. */
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { SessionPromptContentPart } from '@deepseek-ai/dsh-api-session-controller/client'
import type { HhpiRemoteApi } from '../src/hhpi-api.ts'
import type { SourceSession } from '../src/remote/protocol.ts'
import type { CodexCall, CodexCallResult } from '../src/remote/codex-access.ts'
import { NativeActionOwner } from '../src/client/remote-native-actions.ts'
import { SourceDirectory } from '../src/client/source-capabilities.ts'
import { CODEX_SKILL_REFERENCE, CODEX_PLUGIN_REFERENCE, pluginReferences, submitRemoteStructuredInput, type NativeComposerInput } from '../src/client/remote-structured-input.ts'
import { RemoteNativeQueue, type SourceQueueSnapshot } from '../src/client/remote-native-queue.ts'
import type { RemoteSourceSession } from '../src/client/remote-sessions.ts'
import { BrowserStorage } from './fixtures/browser-storage.ts'

const metadata = { id: 'hhpi:machine:source:codex:thread', machineId: 'machine', sourceId: 'source', nativeId: 'thread', cwd: '/workspace', engine: 'codex', status: 'running',
  activeTurnId: 'exact-turn', codex: { model: 'fixture' } } as SourceSession
const content = (): SessionPromptContentPart[] => [{ type: 'text', text: 'Use ' }, { type: 'reference', source: CODEX_SKILL_REFERENCE, ref: '/skills/review/SKILL.md', label: 'Review' },
  { type: 'reference', source: CODEX_PLUGIN_REFERENCE, ref: 'plugin://mail@team', label: 'Mail' }, { type: 'image', mediaType: 'image/png', data: 'YQ==' }]
const catalog = (method: string): unknown => method === 'skills/list' ? { data: [{ cwd: '/workspace', skills: [{ name: 'review', path: '/skills/review/SKILL.md', enabled: true, description: 'Review code' }] }] }
  : { marketplaces: [{ name: 'team', plugins: [{ name: 'mail', enabled: true, installed: true, availability: 'AVAILABLE', interface: { displayName: 'Mail' } }] }] }
function fixture(t: TestContext, call: (request: CodexCall) => Promise<CodexCallResult> = async () => ({ status: 'accepted', message: 'native queue accepted' })) {
  const calls: CodexCall[] = [], receipts: CodexCall[] = [], storage = new BrowserStorage()
  const api = { async nativeCapabilities() { return { ok: true, value: { methods: { 'skills/list': 'read', 'plugin/installed': 'read', 'thread/queue/add': 'write', 'turn/steer': 'write' }, unavailable: {} } } },
    async nativeCall(request: CodexCall) { return { ok: true, value: { status: 'accepted', result: catalog(request.method) } } } } as unknown as HhpiRemoteApi
  const directory = new SourceDirectory(api, 'source')
  const transport = { async call(request: CodexCall) { calls.push(request); return call(request) }, async receipt(request: CodexCall) { receipts.push(request); return { status: 'accepted' as const, message: 'Original confirmed' } } }
  const actions = new NativeActionOwner(transport)
  actions.setStorage({ storage, scope: 'structured' })
  t.after(() => { actions.dispose(); directory.dispose() })
  return { actions, directory, calls, receipts, storage, transport, owner: { nativeActions: actions, sourceDirectory: () => directory } }
}

test('structured references, exact upload inputs and images enter one native queue request without text downgrades', async t => {
  const f = fixture(t), requests: Array<{receipts: string[]; operationId?: string}> = []
  const parts = [...content(), { type: 'file' as const, receiptId: '00000000-0000-4000-8000-000000000001' as never }]
  await submitRemoteStructuredInput(f.owner, metadata, parts, 'queue', 'composer-1', async (receipts, _signal, operationId) => {
    requests.push({ receipts: [...receipts], ...(operationId ? { operationId } : {}) }); return [{ type: 'localImage', path: '/native/uploads/exact.png' }]
  })
  assert.deepEqual(requests, [{ receipts: ['00000000-0000-4000-8000-000000000001'], operationId: 'composer-1' }])
  assert.deepEqual(f.calls, [{ sourceId: 'source', operationId: 'composer-1', method: 'thread/queue/add', params: { threadId: 'thread', clientUserMessageId: 'composer-1', input: [
    { type: 'text', text: 'Use ', text_elements: [] }, { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' },
    { type: 'mention', name: 'mail', path: 'plugin://mail@team' }, { type: 'image', url: 'data:image/png;base64,YQ==' }, { type: 'localImage', path: '/native/uploads/exact.png' },
  ] } }])
})

test('lost acknowledgement survives owner restart with image bytes in the transaction ledger and only original receipt recovery', async t => {
  const f = fixture(t, async () => { throw new Error('lost response') }), parts = content()
  ;(parts[3] as { data: string }).data = 'YQ=='.repeat(65_536)
  await assert.rejects(submitRemoteStructuredInput(f.owner, metadata, parts, 'queue', 'original-id', async () => []), /unknown/)
  const before = f.calls[0]!
  for (let i = 0; i < f.storage.length; i++) assert.ok(f.storage.getItem(f.storage.key(i)!)!.length < 300, 'localStorage holds pointers, not the image payload')
  f.actions.dispose()
  const restored = new NativeActionOwner(f.transport)
  restored.setStorage({ storage: f.storage, scope: 'structured' }); await restored.restore()
  t.after(() => restored.dispose())
  assert.equal(f.calls.length, 1); assert.equal(f.receipts.length, 0, 'restore must never send or reconcile by itself')
  assert.deepEqual(restored.get(metadata.id, 'composer:original-id')?.request, before)
  await submitRemoteStructuredInput({ ...f.owner, nativeActions: restored }, metadata, parts, 'queue', 'original-id', async () => [])
  assert.equal(f.calls.length, 1); assert.deepEqual(f.receipts, [before]); assert.equal(restored.get(metadata.id, 'composer:original-id')?.phase, 'accepted')
})

test('a changed draft cannot replace uncertain native input, even when source metadata looks equal', async t => {
  const f = fixture(t, async () => ({ status: 'indeterminate', message: 'uncertain' }))
  await assert.rejects(submitRemoteStructuredInput(f.owner, metadata, content(), 'queue', 'original', async () => []), /uncertain/)
  const changed = content(); changed[0] = { type: 'text', text: 'Different instructions ' }
  await assert.rejects(submitRemoteStructuredInput(f.owner, { ...metadata }, changed, 'queue', 'original', async () => []), /original result/)
  assert.equal(f.calls.length, 1); assert.equal(f.receipts.length, 0); assert.equal(f.actions.get(metadata.id, 'composer:original')?.phase, 'confirming')
})

test('upload resolution failure or source revocation during resolution never dispatches the native write', async t => {
  const f = fixture(t), parts = [...content(), { type: 'file' as const, receiptId: '00000000-0000-4000-8000-000000000002' as never }]
  await assert.rejects(submitRemoteStructuredInput(f.owner, metadata, parts, 'queue', 'unresolved', async () => { throw new Error('receipt belongs to another session') }), /another session/)
  assert.equal(f.calls.length, 0); assert.equal(f.actions.get(metadata.id, 'composer:unresolved'), undefined)
  const waiting = Promise.withResolvers<NativeComposerInput[]>(), entered = Promise.withResolvers<void>()
  const pending = submitRemoteStructuredInput(f.owner, metadata, parts, 'queue', 'revoked', async () => { entered.resolve(); return waiting.promise })
  await entered.promise; await f.actions.revokeSession(metadata.id); waiting.resolve([{ type: 'localImage', path: '/old/path' }])
  await assert.rejects(pending, /revoked/)
  assert.equal(f.calls.length, 0); assert.equal(f.actions.get(metadata.id, 'composer:revoked'), undefined)
})

test('native steering keeps the exact active turn and refuses a different delivery intent after uncertainty', async t => {
  const f = fixture(t, async () => ({ status: 'indeterminate', message: 'uncertain' }))
  await assert.rejects(submitRemoteStructuredInput(f.owner, metadata, content(), 'steer', 'steer-1', async () => []), /uncertain/)
  assert.equal(f.calls[0]?.method, 'turn/steer'); assert.equal(f.calls[0]?.params?.expectedTurnId, 'exact-turn')
  await assert.rejects(submitRemoteStructuredInput(f.owner, metadata, content(), 'queue', 'steer-1', async () => []), /different delivery mode/)
  assert.equal(f.calls.length, 1)
})

test('an account switch during upload resolution cannot admit the old draft into the new scope', async t => {
  const f = fixture(t), gate = Promise.withResolvers<NativeComposerInput[]>(), entered = Promise.withResolvers<void>()
  const pending = submitRemoteStructuredInput(f.owner, metadata, content(), 'queue', 'old-account', async () => { entered.resolve(); return gate.promise })
  await entered.promise
  f.actions.setStorage({ storage: f.storage, scope: 'another-account' })
  gate.resolve([])
  await assert.rejects(pending, /scope changed/)
  assert.equal(f.calls.length, 0); assert.equal(f.actions.get(metadata.id, 'composer:old-account'), undefined)
})


test('identical sends retain independent composer identities and can dismiss one uncertain action', async t => {
  const f = fixture(t, async () => ({ status: 'indeterminate', message: 'uncertain' }))
  await Promise.all(['first', 'second'].map(id => assert.rejects(submitRemoteStructuredInput(f.owner, metadata,
    [{ type: 'text', text: 'continue' }], 'queue', id, async () => []), /uncertain/)))
  assert.deepEqual(new Set(f.calls.map(call => call.operationId)), new Set(['first', 'second']))
  await f.actions.abandon(metadata.id, 'composer:first')
  await f.actions.restore()
  assert.equal(f.actions.composer(metadata.id, 'first'), undefined)
  assert.equal(f.actions.composer(metadata.id, 'second')?.phase, 'confirming')
  await assert.rejects(submitRemoteStructuredInput(f.owner, metadata, [{ type: 'text', text: 'continue' }], 'queue', 'first', async () => []), /revoked/)
  assert.equal(f.calls.length, 2)
})

test('restored singleton composer records apply only to their original request ID', async t => {
  const f = fixture(t, async () => ({ status: 'indeterminate', message: 'uncertain' }))
  const part = { type: 'text' as const, text: 'ok' }
  const request = { sourceId: metadata.sourceId, method: 'thread/queue/add', operationId: 'legacy',
    params: { threadId: metadata.nativeId, clientUserMessageId: 'legacy', input: [{ ...part, text_elements: [] }] } }
  await f.actions.submit({ sessionId: metadata.id, kind: 'queue', intent: 'composer', request })
  await submitRemoteStructuredInput(f.owner, metadata, [part], 'queue', 'legacy', async () => [])
  await assert.rejects(submitRemoteStructuredInput(f.owner, metadata, [part], 'queue', 'separate', async () => []), /uncertain/)
  assert.deepEqual(f.calls.map(call => call.operationId), ['legacy', 'separate'])
  assert.deepEqual(f.receipts, [request])
})

test('settled composer history makes room at the index limit while expired identities cannot send again', async t => {
  const f = fixture(t)
  const submit = (id: number) => f.actions.submit({ sessionId: metadata.id, intent: `composer:${id}`, kind: 'queue',
    request: { sourceId: metadata.sourceId, method: 'thread/queue/add', operationId: String(id),
      params: { threadId: metadata.nativeId, clientUserMessageId: String(id), input: [{ type: 'text', text: 'continue', text_elements: [] }] } } })
  for (let id = 0; id <= 256; ++id) await submit(id)
  assert.equal(f.storage.length, 256)
  await assert.rejects(submit(0), /revoked/)
  assert.equal(f.calls.length, 257)
})

test('ACP (antigravity) sessions accept skill references and submit via structured input for both queue and steer', async t => {
  const acpMeta = {
    id: 'hhpi:machine:source:antigravity:session-1',
    machineId: 'machine',
    sourceId: 'source',
    nativeId: 'session-1',
    cwd: '/workspace',
    engine: 'antigravity',
    status: 'running',
    activeTurnId: null,
    agent: { model: 'gemini-4' },
  } as unknown as SourceSession
  const f = fixture(t)
  const parts: SessionPromptContentPart[] = [
    { type: 'reference', source: CODEX_SKILL_REFERENCE, ref: '/skills/review/SKILL.md', label: 'Review' },
    { type: 'text', text: 'test skill from web' },
  ]
  await submitRemoteStructuredInput(f.owner, acpMeta, parts, 'queue', 'acp-skill-queue', async () => [])
  await submitRemoteStructuredInput(f.owner, acpMeta, parts, 'steer', 'acp-skill-steer', async () => [])
  assert.deepEqual(f.calls, [
    {
      sourceId: 'source',
      operationId: 'acp-skill-queue',
      method: 'thread/queue/add',
      params: {
        threadId: 'session-1',
        clientUserMessageId: 'acp-skill-queue',
        input: [
          { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' },
          { type: 'text', text: 'test skill from web', text_elements: [] },
        ],
      },
    },
    {
      sourceId: 'source',
      operationId: 'acp-skill-steer',
      method: 'turn/steer',
      params: {
        threadId: 'session-1',
        clientUserMessageId: 'acp-skill-steer',
        expectedTurnId: 'session-1',
        input: [
          { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' },
          { type: 'text', text: 'test skill from web', text_elements: [] },
        ],
      },
    },
  ])
})

test('pluginReferences decodes ACP flat data[] plugins, dedupes against marketplaces, and submits ACP skill + plugin + file receipt', async t => {
  const decoded = pluginReferences({
    marketplaces: [{ name: 'team', plugins: [{ name: 'mail', installed: true, enabled: true, availability: 'AVAILABLE' }] }],
    data: [
      { id: 'mail', name: 'mail', path: '/plugins/mail', enabled: true, description: 'Duplicate by name' },
      { id: 'superpowers', name: 'superpowers', path: '/home/.gemini/plugins/superpowers', enabled: true, description: 'ACP plugin' },
      { id: 'disabled-one', name: 'disabled-one', path: '/plugins/disabled', enabled: false },
    ],
  })
  assert.deepEqual(decoded.map(row => ({ name: row.name, ref: row.ref, description: row.description })), [
    { name: 'mail', ref: 'plugin://mail@team', description: '' },
    { name: 'superpowers', ref: '/home/.gemini/plugins/superpowers', description: 'ACP plugin' },
  ])
  const acpOnly = pluginReferences({
    marketplaces: [],
    data: [{ id: 'agy-plugin', name: 'agy-plugin', path: '/plugins/agy', enabled: true, description: 'Flat ACP plugin' }],
  })
  assert.equal(acpOnly.length, 1)
  assert.equal(acpOnly[0]?.ref, '/plugins/agy')

  const calls: CodexCall[] = []
  const api = {
    async nativeCapabilities() {
      return { ok: true, value: { methods: { 'skills/list': 'read', 'plugin/installed': 'read', 'thread/queue/add': 'write' }, unavailable: {} } }
    },
    async nativeCall(request: CodexCall) {
      return {
        ok: true,
        value: {
          status: 'accepted',
          result: request.method === 'skills/list'
            ? { data: [{ cwd: '/workspace', skills: [{ name: 'review', path: '/skills/review/SKILL.md', enabled: true }] }] }
            : { marketplaces: [], data: [{ id: 'agy-plugin', name: 'agy-plugin', path: '/plugins/agy', enabled: true }] },
        },
      }
    },
  } as unknown as HhpiRemoteApi
  const directory = new SourceDirectory(api, 'source')
  const actions = new NativeActionOwner({
    async call(request) { calls.push(request); return { status: 'accepted', message: 'ok' } },
    async receipt() { return { status: 'accepted', message: 'ok' } },
  })
  actions.setStorage({ storage: new BrowserStorage(), scope: 'acp-flat-plugin' })
  t.after(() => { actions.dispose(); directory.dispose() })
  const acpMeta = {
    id: 'hhpi:machine:source:antigravity:session-2',
    machineId: 'machine', sourceId: 'source', nativeId: 'session-2', cwd: '/workspace', engine: 'antigravity',
    status: 'running', activeTurnId: null, agent: { provider: 'antigravity', model: 'gemini-4' },
  } as unknown as SourceSession
  const parts: SessionPromptContentPart[] = [
    { type: 'reference', source: CODEX_SKILL_REFERENCE, ref: '/skills/review/SKILL.md', label: 'review' },
    { type: 'reference', source: CODEX_PLUGIN_REFERENCE, ref: '/plugins/agy', label: 'agy-plugin' },
    { type: 'file', receiptId: '00000000-0000-4000-8000-000000000099' as never },
  ]
  const resolvedReceipts: string[] = []
  await submitRemoteStructuredInput({ nativeActions: actions, sourceDirectory: () => directory }, acpMeta, parts, 'queue', 'acp-combo-1', async receipts => {
    resolvedReceipts.push(...receipts)
    return [{ type: 'text', text: '[Attachment: notes.txt]', text_elements: [] }]
  })
  assert.deepEqual(resolvedReceipts, ['00000000-0000-4000-8000-000000000099'])
  assert.deepEqual(calls[0]?.params?.input, [
    { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' },
    { type: 'mention', name: 'agy-plugin', path: '/plugins/agy' },
    { type: 'text', text: '[Attachment: notes.txt]', text_elements: [] },
  ])
})

test('RemoteNativeQueue edit preserves structured file and text-encoded uploaded document attachments', async t => {
  const acpMeta = {
    id: 'hhpi:machine:source:antigravity:session-q',
    machineId: 'machine', sourceId: 'source', nativeId: 'session-q', cwd: '/workspace', engine: 'antigravity',
    status: 'running', activeTurnId: null, pendingRequests: [],
    capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
    agent: { provider: 'antigravity', model: 'gemini-4' },
  } as unknown as SourceSession
  let queueRows = [{
    id: 'queue:doc-1',
    clientUserMessageId: 'client-doc-1',
    input: [
      { type: 'text', text: 'Summarize original draft', text_elements: [] },
      { type: 'file', path: '/uploads/spec.pdf', name: 'spec.pdf' },
      { type: 'text', text: 'Attached file "notes.txt": "/uploads/notes.txt"', text_elements: [] },
    ],
  }]
  const writeCalls: CodexCall[] = []
  const api = {
    async nativeCapabilities() {
      return {
        ok: true,
        value: {
          methods: { 'thread/queue/list': 'read', 'thread/queue/update': 'write', 'thread/queue/delete': 'write' },
          unavailable: {},
        },
      }
    },
    async nativeCall(request: CodexCall) {
      if (request.method === 'thread/queue/list') {
        return { ok: true, value: { status: 'accepted', result: { data: queueRows, nextCursor: null } } }
      }
      return { ok: true, value: { status: 'accepted', result: {} } }
    },
  } as unknown as HhpiRemoteApi
  const directory = new SourceDirectory(api, 'source')
  const actions = new NativeActionOwner({
    async call(request) {
      writeCalls.push(request)
      if (request.method === 'thread/queue/update' && Array.isArray(request.params?.input)) {
        queueRows = [{ ...queueRows[0]!, input: request.params.input as typeof queueRows[0]['input'] }]
      }
      return { status: 'accepted', message: 'updated' }
    },
    async receipt() { return { status: 'accepted', message: 'updated' } },
  })
  actions.setStorage({ storage: new BrowserStorage(), scope: 'queue-doc-edit' })
  let published: SourceQueueSnapshot | undefined
  const session = {
    sessionId: acpMeta.id,
    metadata: { getSnapshot: () => acpMeta, subscribe: () => () => {} },
    nativeActions: actions,
    sourceDirectory: () => directory,
    getSnapshot: () => ({ pendingSubmissions: [] }),
    deliveries: { getSnapshot: () => [] },
    updateQueuedSubmissionText: () => {},
    retireQueuedSubmission: () => {},
  } as unknown as RemoteSourceSession
  const queue = new RemoteNativeQueue(session, api, snapshot => { published = snapshot })
  t.after(() => { queue.dispose(); actions.dispose(); directory.dispose() })

  await queue.refresh()
  assert.equal(published?.actions['queue:doc-1']?.editText, 'Summarize original draft')
  const renderedText = published?.inbox['next-turn'][0]?.content.map(part => part.type === 'text' ? part.text : '').join('') ?? ''
  assert.match(renderedText, /\[spec\.pdf\]/)

  await queue.update('queue:doc-1' as never, { kind: 'edit', content: [{ type: 'text', text: 'Updated prompt only' }] })
  assert.equal(writeCalls.length, 1)
  assert.deepEqual(writeCalls[0]?.params?.input, [
    { type: 'text', text: 'Updated prompt only', text_elements: [] },
    { type: 'file', path: '/uploads/spec.pdf', name: 'spec.pdf' },
    { type: 'text', text: 'Attached file "notes.txt": "/uploads/notes.txt"', text_elements: [] },
  ])
})

test('a lost action in the same account does not prevent a new composer submission or authorize replay', async t => {
  const f = fixture(t)
  const { nativeActionStoragePrefix } = await import('../src/client/remote-storage.ts')
  const { nativeActionKey } = await import('../src/client/remote-operation-contracts.ts')
  const pointer = (sessionId: string, intent: string) => {
    const key = nativeActionStoragePrefix('structured') + encodeURIComponent(nativeActionKey(sessionId, intent))
    f.storage.setItem(key, JSON.stringify({ version: 1, sessionId, intent }))
    return key
  }
  const other = pointer('hhpi:machine:source:codex:another', 'composer:expired')
  const lost = pointer(metadata.id, 'composer:lost')
  const malformed = nativeActionStoragePrefix('structured') + 'unrelated'
  f.storage.setItem(malformed, '{')
  const send = (id: string) => submitRemoteStructuredInput(f.owner, metadata, [{ type: 'text', text: 'synthetic' }], 'queue', id, async () => [])
  await send('fresh')
  assert.equal(f.storage.getItem(other), null)
  assert.equal(f.storage.getItem(lost), null)
  assert.equal(f.storage.getItem(malformed), '{')
  await assert.rejects(send('lost'), /revoked/)
  await send('fresh')
  assert.deepEqual(f.calls.map(x => x.operationId), ['fresh'])
  assert.equal(f.receipts.length, 0)
})
