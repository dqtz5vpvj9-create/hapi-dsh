/**
 * Real Cross-Layer ACP Producer <-> Gateway <-> DirectAcpAdapter <-> Web/Flutter Consumer Contract Tests.
 *
 * Exercises REAL production modules end-to-end across all three layers:
 *   - Plugin/ACP layer: `AcpVirtualHarness`, `AcpEventCarrier`, `dispatchAcpPrimitive`,
 *     `parseInputToContent`, `resolveAcpUnavailableMethods`, `scanInstalledPlugins`,
 *     `scanMcpServerStatus`, `scanSkillsForBackend`
 *   - Native-runtime/Hub layer: `DirectAcpAdapter` (`uploadFile`, `uploadInputs`, `locatePosition`,
 *     `operate`, `nativeAccess`), `SourceGateway` (`nativeCall`, `operate`, `locatePosition`, `resolve`, `read`)
 *   - Client layer: `pluginReferences`, `skillReferences`, `submitRemoteStructuredInput`,
 *     `RemoteNativeServices`, `NativeSourceSearch`, `codexInputSources`, `NativeActionOwner`
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { SessionPromptContentPart } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'

// REAL ACP Producers from ds-harness-remote/packages/plugin
import {
  scanInstalledPlugins,
  scanMcpServerStatus,
  scanSkillsForBackend,
} from '../../ds-harness-remote/packages/plugin/src/acp/adapters/ecosystem-discovery.ts'
import { resolveAcpUnavailableMethods } from '../../ds-harness-remote/packages/plugin/src/acp/virtual-state-machine.ts'
import { parseInputToContent } from '../../ds-harness-remote/packages/plugin/src/acp/virtual-primitives.ts'
import { AcpVirtualHarness } from '../../ds-harness-remote/packages/plugin/src/acp/virtual-harness.ts'
import { AcpEventCarrier } from '../../ds-harness-remote/packages/plugin/src/acp/virtual-event-carrier.ts'
import { AntigravityEngineHost } from '../../ds-harness-remote/packages/plugin/src/acp/antigravity-engine-host.ts'
import type { AcpProcessLike } from '../../ds-harness-remote/packages/plugin/src/acp/adapters/acp-json-lines.ts'
import type { SafeLogger } from '../../ds-harness-remote/packages/plugin/src/logging.ts'
import type { AgentAcpFrameData } from '@dsh-remote/protocol'
import type { AcpClientLike, AcpEvent, PendingApproval } from '../../ds-harness-remote/packages/plugin/src/acp/virtual-contract.ts'
import type { AcpCatalogBackend } from '../../ds-harness-remote/packages/plugin/src/acp/virtual-catalog.ts'

// REAL Hub / Native-runtime Adapter & Gateway from ds-harness-remote/packages/native-runtime
import { DirectAcpAdapter, type AcpSourcePort } from '../../ds-harness-remote/packages/native-runtime/src/remote/acp-adapter.ts'
import { SourceGateway } from '../../ds-harness-remote/packages/native-runtime/src/remote/gateway.ts'
import { sourceSessionId } from '../../ds-harness-remote/packages/native-runtime/src/remote/protocol.ts'

// REAL Web Consumers from hapi-dsh/src/client
import type { HhpiRemoteApi } from '../src/hhpi-api.ts'
import type { SourceSession } from '../src/remote/protocol.ts'
import type { CodexCall, CodexCallResult } from '../src/remote/codex-access.ts'
import { NativeActionOwner } from '../src/client/remote-native-actions.ts'
import { SourceDirectory } from '../src/client/source-capabilities.ts'
import {
  CODEX_PLUGIN_REFERENCE,
  CODEX_SKILL_REFERENCE,
  pluginReferences,
  skillReferences,
  submitRemoteStructuredInput,
} from '../src/client/remote-structured-input.ts'
import { RemoteNativeServices } from '../src/client/remote-native-services-state.ts'
import { NativeSourceSearch, type NativeHistoryTarget, type NativeSourceQueryApi } from '../src/client/sidebar-search-query.ts'
import { codexInputSources } from '../src/client/remote-input-triggers.ts'
import type { RemoteSourceSession } from '../src/client/remote-sessions.ts'
import { BrowserStorage } from './fixtures/browser-storage.ts'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function createTempFixtureDir(t: TestContext): { root: string; cwd: string; homeDir: string; adapterDir: string; stateFile: string } {
  const base = '/mnt/cache/data-cache'
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, 'acp-cross-layer-'))
  const cwd = join(root, 'workspace')
  const homeDir = join(root, 'home')
  const adapterDir = join(root, 'adapter')
  const stateFile = join(root, 'virtual-state.json')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(adapterDir, { recursive: true })
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  return { root, cwd, homeDir, adapterDir, stateFile }
}

interface StubAcpEngineOptions {
  cwd: string
  sessions?: Array<{ sessionId: string; cwd: string; title?: string; createdAt?: number; updatedAt?: number; events?: AcpEvent[] }>
  onPrompt?: (sessionId: string, text: string, images: Array<{ mimeType: string; data: string }>) => Promise<void>
}

function createStubAcpClient(opts: StubAcpEngineOptions) {
  const sessionList = [...(opts.sessions ?? [])]
  const historyBySession = new Map<string, AcpEvent[]>()
  for (const s of sessionList) {
    historyBySession.set(s.sessionId, [...(s.events ?? [])])
  }
  const receivedPrompts: Array<{ sessionId: string; text: string; images: Array<{ mimeType: string; data: string }> }> = []
  let createdSeq = 0

  const client: AcpClientLike = {
    async listWorkspaces() {
      return [{ path: opts.cwd, title: 'Workspace', sessionCount: sessionList.length }]
    },
    async listSessions() {
      return sessionList.map(s => ({
        conversationId: s.sessionId,
        cwd: s.cwd,
        title: s.title ?? 'Session',
        createdAt: s.createdAt ?? 1000,
        updatedAt: s.updatedAt ?? 2000,
      }))
    },
    async createSession(cwd: string) {
      const id = `created-native-${++createdSeq}`
      const row = { sessionId: id, cwd, title: `Session ${createdSeq}`, createdAt: Date.now(), updatedAt: Date.now() }
      sessionList.push(row)
      historyBySession.set(id, [])
      return { sessionId: id, cwd }
    },
    async loadSessionHistory(sessionId: string) {
      const rows = historyBySession.get(sessionId) ?? historyBySession.get(sessionId.replace(/^[^:]+:/, '')) ?? []
      return rows.map(ev =>
        'event' in (ev as Record<string, unknown>) ? ev : ({ type: 'event', event: ev } as unknown as AcpEvent),
      )
    },
    async openStream() {
      return { close: async () => {} }
    },
    async listDirectory() {
      return {}
    },
    async prompt(sessionId: string, text: string, _signal?: AbortSignal, images?: Array<{ mimeType: string; data: string }>) {
      const imgs = Array.isArray(images) ? images : []
      receivedPrompts.push({ sessionId, text, images: imgs })
      if (opts.onPrompt) {
        await opts.onPrompt(sessionId, text, imgs)
        return { accepted: true, stopReason: 'end_turn' }
      }
      const events = historyBySession.get(sessionId) ?? []
      const nextSeq = events.length + 1
      const content: Array<Record<string, unknown>> = [{ type: 'text', text }]
      for (const img of imgs) content.push({ type: 'image', mimeType: img.mimeType, data: img.data })
      events.push({
        seq: nextSeq,
        time: Date.now(),
        type: 'user/message',
        data: { id: `user-${nextSeq}`, role: 'user', turn: 1, source: { kind: 'user' }, content },
      })
      events.push({
        seq: nextSeq + 1,
        time: Date.now() + 1,
        type: 'assistant/message',
        data: { turn: 1, message: { id: `msg-${nextSeq + 1}`, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'Acknowledged.' }] } },
      })
      historyBySession.set(sessionId, events)
      return { accepted: true, stopReason: 'end_turn' }
    },
    async cancel() { return { cancelled: true } },
    async respond() { return {} },
    async sessionModels() {
      return {
        current: { provider: 'antigravity', model: 'gemini-4' },
        routable: true,
        groups: [{ id: 'antigravity', name: 'Antigravity', models: [{ id: 'gemini-4', name: 'Gemini 4' }] }],
        failures: [],
      }
    },
    async selectModel() {
      return { provider: 'antigravity', model: 'gemini-4' }
    },
    supportsArchive() { return false },
  } as unknown as AcpClientLike

  return { client, receivedPrompts, historyBySession, sessionList }
}

function wrapHarnessAsPort(harness: AcpVirtualHarness): AcpSourcePort {
  return {
    canCreate: () => true,
    capabilities: () => harness.sourceCapabilities(),
    list: () => harness.sourceCatalog(),
    resolve: (nativeId: string) => harness.sourceMetadata(nativeId),
    read: (nativeId: string, options?: { knownCount?: number; anchorEvent?: object }) => harness.sourceSnapshot(nativeId, options),
    create: (cwd: string, signal: AbortSignal) => harness.sourceCreate(cwd, signal),
    call: (nativeId: string, endpoint: string, args: Record<string, unknown>, signal: AbortSignal) =>
      harness.sourceCall(nativeId, endpoint, args, signal),
    approve: (nativeId: string, requestId: string, decision, signal: AbortSignal, response?: Record<string, unknown>) =>
      harness.sourceApprove(nativeId, requestId, decision, signal, response),
    close: async () => { harness.close() },
  }
}

async function createFullStack(
  t: TestContext,
  backend: AcpCatalogBackend,
  opts: StubAcpEngineOptions & { adapterDir: string; stateFile: string; sourceId?: string; machineId?: string },
) {
  const sourceId = opts.sourceId ?? `src-${backend}`
  const machineId = opts.machineId ?? 'machine-a'
  const stub = createStubAcpClient(opts)
  const harness = new AcpVirtualHarness(stub.client, { deviceId: machineId, name: 'Local' }, backend, undefined, undefined, opts.stateFile)
  const port = wrapHarnessAsPort(harness)
  const adapter = new DirectAcpAdapter({ id: sourceId, machineId, engine: backend, cwd: opts.cwd }, opts.adapterDir, () => port, false)
  const gateway = new SourceGateway([adapter])
  t.after(async () => {
    await gateway.dispose()
    harness.close()
  })
  return { stub, harness, port, adapter, gateway, sourceId, machineId }
}

function makeAcpMetadata(overrides: Partial<SourceSession> = {}): SourceSession {
  return {
    id: 'hhpi:machine-a:source-a:antigravity:agy-session-1',
    machineId: 'machine-a',
    sourceId: 'source-a',
    nativeId: 'agy-session-1',
    cwd: '/workspace',
    engine: 'antigravity',
    status: 'idle',
    activeTurnId: null,
    agent: { model: 'gemini-4' },
    ...overrides,
  } as unknown as SourceSession
}

// ── 1. ACP Plugins -> Web pluginReferences ────────────────────────────────────
test('ACP scanInstalledPlugins output is accepted directly by Web pluginReferences (flat + nested parity)', async t => {
  const { cwd, homeDir } = createTempFixtureDir(t)
  const pluginDir = join(cwd, '.agents', 'plugins', 'fast-io')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ id: 'fast-io', name: 'fast-io', enabled: true, description: 'Fast IO rules' }),
  )
  writeFileSync(
    join(cwd, 'plugins.json'),
    JSON.stringify({ plugins: { 'workspace-lint': { enabled: true, description: 'Lint helper' } } }),
  )

  const produced = await scanInstalledPlugins('antigravity', [cwd], homeDir)
  assert.ok(Array.isArray(produced.data) && produced.data.length >= 2, 'ACP producer must return flat data[] rows')

  const refs = pluginReferences(produced)
  const names = refs.map(r => r.name)
  assert.ok(names.includes('fast-io'), `Web pluginReferences dropped ACP plugin fast-io: ${JSON.stringify(names)}`)
  assert.ok(names.includes('workspace-lint'), `Web pluginReferences dropped ACP plugin workspace-lint: ${JSON.stringify(names)}`)
  assert.ok(refs.every(r => r.source === CODEX_PLUGIN_REFERENCE && r.ref.length > 0))

  const merged = pluginReferences({
    ...produced,
    marketplaces: [
      {
        name: 'codex-team',
        plugins: [
          { name: 'mail', installed: true, enabled: true, availability: 'AVAILABLE', interface: { displayName: 'Mail' } },
          { name: 'fast-io', installed: true, enabled: true, availability: 'AVAILABLE', interface: { displayName: 'Fast IO' } },
        ],
      },
    ],
  })
  const mergedNames = merged.map(r => r.name)
  assert.ok(mergedNames.includes('mail'))
  assert.ok(mergedNames.includes('fast-io'))
  assert.equal(mergedNames.filter(n => n.toLowerCase() === 'fast-io').length, 1, 'duplicate plugin names must be deduplicated')
})

// ── 2. ACP MCP Configured Rows -> Web RemoteNativeServices ───────────────────
test('ACP scanMcpServerStatus configured rows are accepted directly by Web RemoteNativeServices without invalid issue', async t => {
  const { cwd, homeDir } = createTempFixtureDir(t)
  writeFileSync(
    join(cwd, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        'local-docs': { command: 'npx', args: ['-y', '@example/docs-mcp'] },
        'remote-search': { url: 'https://mcp.example.com/sse', type: 'sse' },
      },
    }),
  )

  const produced = await scanMcpServerStatus('antigravity', [cwd], homeDir)
  assert.equal(produced.data.length, 2)
  assert.ok(produced.data.every(row => row.status === 'configured' && row.configuredOnly === true && row.runtimeStatus === null))

  const metadata = makeAcpMetadata({ cwd })
  const api = {
    async nativeCapabilities() {
      return { ok: true, value: { methods: { 'mcpServerStatus/list': 'read' }, unavailable: {} } }
    },
    async nativeCall(request: CodexCall) {
      assert.equal(request.method, 'mcpServerStatus/list')
      return { ok: true, value: { status: 'accepted', message: '', result: produced } }
    },
  } as unknown as HhpiRemoteApi
  const directory = new SourceDirectory(api, metadata.sourceId)
  t.after(() => { directory.dispose() })

  const abort = new AbortController()
  const session = {
    sessionId: metadata.id,
    metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    sourceDirectory: () => directory,
  } as unknown as RemoteSourceSession

  const services = new RemoteNativeServices(session, api, () => ({ signal: abort.signal, assertCurrent: () => {} }))
  t.after(() => { services.dispose() })

  await services.read('mcp')
  const snap = services.getSnapshot().mcp
  assert.equal(snap.issue, null, `Web RemoteNativeServices rejected ACP MCP rows with issue=${snap.issue}`)
  assert.equal(snap.loaded, true)
  assert.deepEqual(snap.rows.map(r => r.name).sort(), ['local-docs', 'remote-search'])
  assert.ok(snap.rows.every(r => r.runtimeStatus === null && r.configuredOnly === true && r.authStatus === 'unknown' && r.toolCount === 0))
})

// ── 3. Real Web submitRemoteStructuredInput + DirectAcpAdapter.uploadInputs + Idle Auto-Start -> ACP Engine ─
test('Web submitRemoteStructuredInput + real DirectAcpAdapter.uploadInputs + idle queue/start delivers skill & image to ACP engine', async t => {
  const { cwd, homeDir, adapterDir, stateFile } = createTempFixtureDir(t)
  const skillDir = join(cwd, '.agents', 'skills', 'lit-method-survey')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: lit-method-survey\ndescription: Deep literature survey\n---\n# Body\n')

  const nativeId = 'agy-upload-1'
  const stack = await createFullStack(t, 'antigravity', {
    cwd,
    adapterDir,
    stateFile,
    sessions: [{ sessionId: nativeId, cwd, title: 'Upload + Skill Session', events: [] }],
  })
  const sessionId = sourceSessionId({ machineId: stack.machineId, sourceId: stack.sourceId, engine: 'antigravity', nativeId })
  const resolved = await stack.gateway.resolve(sessionId, () => true)

  // Real upload via DirectAcpAdapter.upload -> real receiptId
  const receiptId = '00000000-0000-4000-8000-000000000099'
  const uploaded = await stack.adapter.upload({
    sessionId,
    operationId: receiptId,
    name: 'diagram.png',
    mediaType: 'image/png',
    data: TINY_PNG.toString('base64'),
  }, new AbortController().signal)
  assert.equal(uploaded.receiptId, receiptId)

  // Real skill scan -> Web skillReferences
  const rawSkills = { data: await scanSkillsForBackend('antigravity', [cwd], homeDir), nextCursor: null }
  const parsedSkills = skillReferences(rawSkills)
  const targetSkill = parsedSkills.find(s => s.name === 'lit-method-survey')
  assert.ok(targetSkill)

  const api = {
    async nativeCapabilities() {
      const caps = await stack.gateway.nativeCapabilities(stack.sourceId, () => true)
      return { ok: true, value: caps }
    },
    async nativeCall(request: CodexCall) {
      if (request.method === 'skills/list') {
        return { ok: true, value: { status: 'accepted', message: '', result: rawSkills } }
      }
      const res = await stack.gateway.nativeCall(request, () => true, new AbortController().signal)
      return { ok: true, value: res }
    },
  } as unknown as HhpiRemoteApi

  const directory = new SourceDirectory(api, stack.sourceId)
  const actions = new NativeActionOwner({
    call: (request) => stack.gateway.nativeCall(request, () => true, new AbortController().signal),
    receipt: (request) => stack.gateway.nativeReceipt(request, () => true, new AbortController().signal),
  })
  const storage = new BrowserStorage()
  actions.setStorage({ storage, scope: 'cross-layer-upload' })
  t.after(() => { actions.dispose(); directory.dispose() })

  const parts: SessionPromptContentPart[] = [
    { type: 'reference', source: CODEX_SKILL_REFERENCE, ref: targetSkill.ref, label: targetSkill.label },
    { type: 'text', text: 'compare method tables' },
    { type: 'file', receiptId: receiptId as never },
  ]

  // Submit on IDLE session using REAL DirectAcpAdapter.uploadInputs + real readQueue -> auto-triggers thread/queue/start!
  await submitRemoteStructuredInput(
    {
      nativeActions: actions,
      sourceDirectory: () => directory,
      readQueue: async (threadId, sig) => {
        const res = await stack.gateway.nativeCall({ sourceId: stack.sourceId, method: 'thread/queue/list', params: { threadId } }, () => true, sig ?? new AbortController().signal)
        return res.result
      },
    },
    resolved as unknown as SourceSession,
    parts,
    'queue',
    'req-skill-upload-idle-1',
    (receiptIds, sig, opId) => stack.adapter.uploadInputs(sessionId, receiptIds, sig, opId),
  )

  // Verify the REAL ACP engine received BOTH the `/lit-method-survey compare method tables` text AND base64 PNG!
  assert.ok(stack.stub.receivedPrompts.length >= 1, 'Idle structured submit must auto-start and deliver prompt to ACP engine')
  const delivered = stack.stub.receivedPrompts.at(-1)!
  assert.equal(delivered.sessionId, nativeId)
  assert.equal(delivered.text, '/lit-method-survey compare method tables')
  const imgPart = delivered.images[0]
  assert.ok(imgPart, 'ACP engine must receive uploaded PNG image block alongside skill command')
  assert.equal(imgPart.mimeType, 'image/png')
  assert.equal(imgPart.data, TINY_PNG.toString('base64'))

  // Also verify parseInputToContent directly for Claude (text path fallback without silent drop)
  const resolvedInputs = await stack.adapter.uploadInputs(sessionId, [receiptId])
  const claudeParsed = await parseInputToContent([
    { type: 'skill', name: 'lit-method-survey', path: targetSkill.ref },
    { type: 'text', text: 'compare method tables', text_elements: [] },
    ...resolvedInputs,
  ], 'claude')
  assert.equal(claudeParsed.ok, true)
  if (claudeParsed.ok) {
    const joined = claudeParsed.content.map(p => String(p.text ?? '')).join('')
    assert.ok(joined.includes('/lit-method-survey compare method tables'))
    assert.ok(joined.includes('Attached image file:'))
  }
})

// ── 4. Real Hub SourceGateway -> DirectAcpAdapter -> AcpVirtualHarness Engine-Effect Contract ─
test('Hub SourceGateway nativeCall and operate drive real ACP engine state transitions (not fixture receipts)', async t => {
  const { cwd, adapterDir, stateFile } = createTempFixtureDir(t)
  const nativeId = 'agy-hub-effect-1'
  const stack = await createFullStack(t, 'antigravity', {
    cwd,
    adapterDir,
    stateFile,
    sessions: [{ sessionId: nativeId, cwd, title: 'Original Hub Title', events: [] }],
  })
  const sessionId = sourceSessionId({ machineId: stack.machineId, sourceId: stack.sourceId, engine: 'antigravity', nativeId })
  const sig = new AbortController().signal

  // 1) Routed Hub nativeCall thread/name/set mutates real ACP session title
  const renamed = await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    operationId: 'hub-rename-1',
    method: 'thread/name/set',
    params: { threadId: nativeId, name: 'Renamed Via Real Hub' },
  }, () => true, sig)
  assert.equal(renamed.status, 'accepted')
  const metaAfterRename = await stack.gateway.resolve(sessionId, () => true)
  assert.equal(metaAfterRename.title, 'Renamed Via Real Hub')

  // 2) Routed Hub nativeCall thread/goal/set mutates real ACP goal state
  const goalSet = await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    operationId: 'hub-goal-1',
    method: 'thread/goal/set',
    params: { threadId: nativeId, objective: 'Verify hub-to-ACP effect', autoDispatch: false },
  }, () => true, sig)
  assert.equal(goalSet.status, 'accepted')
  const goalRead = await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    method: 'thread/goal/get',
    params: { threadId: nativeId },
  }, () => true, sig)
  assert.equal((goalRead.result as { goal?: { objective?: string } })?.goal?.objective, 'Verify hub-to-ACP effect')

  // AGY now delivers through the terminal RPC. Use the same synthetic engine
  // as the other ACP paths, and only acknowledge after it records the prompt.
  const terminalCalls: string[] = []
  stack.stub.client.call = async (method, params, signal) => {
    assert.equal(method, 'session/prompt')
    const request = params as { sessionId: string; prompt: Array<{ type: string; text: string }> }
    assert.equal(request.sessionId, nativeId)
    assert.deepEqual(request.prompt, [{ type: 'text', text: 'Hub routed ACP prompt' }])
    terminalCalls.push(method)
    return stack.stub.client.prompt(request.sessionId, request.prompt[0]!.text, signal)
  }
  // 3) Routed Hub operate(send) invokes the real ACP engine prompt
  const sent = await stack.gateway.operate({
    sessionId,
    operationId: 'hub-send-1',
    kind: 'send',
    text: 'Hub routed ACP prompt',
  }, () => true)
  assert.equal(sent.status, 'accepted')
  assert.deepEqual(terminalCalls, ['session/prompt'])
  assert.ok(stack.stub.receivedPrompts.some(p => p.sessionId === nativeId && p.text === 'Hub routed ACP prompt'))
})

// ── 5. Real session/search + thread/searchOccurrences -> Web NativeSourceSearch -> DirectAcpAdapter.locatePosition ─
test('ACP session/search + thread/searchOccurrences -> Web NativeSourceSearch -> real DirectAcpAdapter.locatePosition', async t => {
  const { cwd, adapterDir, stateFile } = createTempFixtureDir(t)
  const nativeId = 'agy-search-locate-1'
  const stack = await createFullStack(t, 'antigravity', {
    cwd,
    adapterDir,
    stateFile,
    sessions: [{
      sessionId: nativeId,
      cwd,
      title: 'Search Locate Session',
      events: [
        {
          seq: 1,
          time: 1001,
          type: 'user/message',
          surfaceOp: 'append',
          data: { id: 'user-1', role: 'user', turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Please audit alpha_needle_token in gateway' }] },
        },
        {
          seq: 2,
          time: 1002,
          type: 'assistant/message',
          surfaceOp: 'append',
          data: {
            turn: 1,
            message: { id: 'msg-2', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'Located alpha_needle_token in handler.ts' }] },
          },
        },
      ],
    }],
  })
  const sessionId = sourceSessionId({ machineId: stack.machineId, sourceId: stack.sourceId, engine: 'antigravity', nativeId })
  await stack.gateway.read({ sessionId, limit: 20 }, () => true)

  // A. Real harness dispatch('session/search') returns real matches { items, data, nextCursor, hasMore } (never empty stub!)
  const rawSessionSearch = await stack.harness.dispatch('session/search', {
    args: { request: { searchTerm: 'alpha_needle_token' } },
  }, new AbortController().signal) as { ok: boolean; value: { items: unknown[]; data: unknown[]; nextCursor: string | null; hasMore: boolean } }
  assert.equal(rawSessionSearch.ok, true)
  assert.equal(rawSessionSearch.value.items.length, 1)
  assert.equal(rawSessionSearch.value.data.length, 1)
  assert.equal((rawSessionSearch.value.items[0] as { sessionId?: string }).sessionId, `acp:${nativeId}`)
  assert.equal((rawSessionSearch.value.data[0] as { threadId?: string }).threadId, nativeId)
  assert.equal(rawSessionSearch.value.hasMore, false)

  // B. Real Web NativeSourceSearch wired through real SourceGateway -> DirectAcpAdapter -> AcpVirtualHarness
  const route = { hostId: 'host-a', machineId: stack.machineId, sourceId: stack.sourceId, engine: 'antigravity' }
  const api: NativeSourceQueryApi = {
    nativeCapabilities: async () => ({ ok: true, value: await stack.gateway.nativeCapabilities(stack.sourceId, () => true) }),
    nativeCall: async (request) => ({ ok: true, value: await stack.gateway.nativeCall(request, () => true, new AbortController().signal) }),
  }

  const controller = new NativeSourceSearch(route, api, () => true)
  try {
    await controller.search('alpha_needle_token')
    const afterSearch = controller.getSnapshot()
    assert.equal(afterSearch.error, '', `NativeSourceSearch failed: ${afterSearch.error}`)
    assert.equal(afterSearch.rows.length, 1)
    assert.equal(afterSearch.rows[0]!.nativeId, nativeId)

    await controller.select(afterSearch.rows[0]!)
    const afterOcc = controller.getSnapshot()
    assert.equal(afterOcc.occurrenceError, '', `NativeSourceSearch occurrences failed: ${afterOcc.occurrenceError}`)
    assert.ok(afterOcc.occurrences.length >= 2, 'Expected user & assistant occurrences')

    const opened: NativeHistoryTarget[] = []
    await controller.open(afterSearch.rows[0]!, afterOcc.occurrences[1]!, target => { opened.push(target) })
    assert.equal(opened.length, 1)
    assert.equal(opened[0]!.position?.kind, 'native')

    // C. Pass the EXACT Web navigation target into REAL DirectAcpAdapter.locatePosition & SourceGateway.locatePosition!
    const pos = opened[0]!.position!
    assert.equal(pos.kind, 'native')
    const locatedAdapter = await stack.adapter.locatePosition(
      sessionId,
      { turnId: pos.turnId, itemId: pos.itemId },
      new AbortController().signal,
    )
    const locatedGateway = await stack.gateway.locatePosition(
      { sessionId, position: { turnId: pos.turnId, itemId: pos.itemId } },
      () => true,
      new AbortController().signal,
    )
    assert.equal(typeof locatedAdapter.epoch, 'string')
    assert.ok(locatedAdapter.epoch.length > 0)
    assert.ok(Number.isInteger(locatedAdapter.seq) && locatedAdapter.seq >= 1)
    assert.deepEqual(locatedGateway, locatedAdapter)

    // Verify located seq actually points to the matching event in SourceGateway.read!
    const readBack = await stack.gateway.read({ sessionId, before: locatedGateway.seq + 1, limit: 10 }, () => true)
    const matchedEntry = readBack.entries.find(e => e.event.seq === locatedGateway.seq)
    assert.ok(matchedEntry, `Located seq=${locatedGateway.seq} must exist in hhpi/read page`)
    assert.ok(JSON.stringify(matchedEntry.event).includes('alpha_needle_token'))
  } finally {
    controller.dispose()
  }
})

// ── 6. Real Bidirectional Cross-Client Web <-> Flutter Sync on Shared ACP Session ─
test('Cross-client bidirectional sync: Web write -> Flutter read AND Flutter write -> Web read converge on shared ACP session', async t => {
  const { cwd, homeDir, adapterDir, stateFile } = createTempFixtureDir(t)
  const skillDir = join(cwd, '.agents', 'skills', 'lit-method-survey')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: lit-method-survey\ndescription: Survey skill\n---\n# Body\n')

  const nativeId = 'agy-bidir-sync-1'
  let holdFirstPrompt: (() => void) | undefined
  let markFirstPromptEntered: (() => void) | undefined
  const firstPromptEntered = new Promise<void>(resolve => { markFirstPromptEntered = resolve })

  let promptCount = 0
  const stack = await createFullStack(t, 'antigravity', {
    cwd,
    adapterDir,
    stateFile,
    sessions: [{ sessionId: nativeId, cwd, title: 'Shared Web+Flutter Session', events: [] }],
    onPrompt: async (sid, text, imgs) => {
      promptCount++
      if (promptCount === 1) {
        markFirstPromptEntered?.()
        await new Promise<void>(resolve => { holdFirstPrompt = resolve })
      }
      const list = stack.stub.historyBySession.get(sid) ?? []
      const blocks: Array<Record<string, unknown>> = [{ type: 'text', text }]
      for (const img of imgs) blocks.push({ type: 'image', mimeType: img.mimeType, data: img.data })
      list.push({ seq: list.length + 1, time: Date.now(), type: 'user/message', data: { id: `user-${promptCount}`, role: 'user', turn: promptCount, source: { kind: 'user' }, content: blocks } })
      stack.stub.historyBySession.set(sid, list)
    },
  })
  const sessionId = sourceSessionId({ machineId: stack.machineId, sourceId: stack.sourceId, engine: 'antigravity', nativeId })
  const sig = new AbortController().signal

  // Put session into running state so both Web and Flutter share a live durable queue
  const runningSend = stack.gateway.operate({ sessionId, operationId: 'busy-turn-1', kind: 'send', text: 'Long running turn' }, () => true)
  runningSend.catch(() => {})
  await firstPromptEntered

  // Direction A: Web writes queued structured skill reference -> Flutter reads shared queue & sees exact item
  const rawSkills = { data: await scanSkillsForBackend('antigravity', [cwd], homeDir), nextCursor: null }
  const targetSkill = skillReferences(rawSkills).find(s => s.name === 'lit-method-survey')!
  const webApi = {
    nativeCapabilities: async () => ({ ok: true, value: await stack.gateway.nativeCapabilities(stack.sourceId, () => true) }),
    nativeCall: async (request: CodexCall) => request.method === 'skills/list'
      ? { ok: true, value: { status: 'accepted', message: '', result: rawSkills } }
      : { ok: true, value: await stack.gateway.nativeCall(request, () => true, sig) },
  } as unknown as HhpiRemoteApi
  const webDir = new SourceDirectory(webApi, stack.sourceId)
  const webActions = new NativeActionOwner({
    call: (req) => stack.gateway.nativeCall(req, () => true, sig),
    receipt: (req) => stack.gateway.nativeReceipt(req, () => true, sig),
  })
  webActions.setStorage({ storage: new BrowserStorage(), scope: 'web-sync' })
  t.after(() => { webActions.dispose(); webDir.dispose() })

  const webMeta = await stack.gateway.resolve(sessionId, () => true)
  await submitRemoteStructuredInput(
    { nativeActions: webActions, sourceDirectory: () => webDir },
    webMeta as unknown as SourceSession,
    [
      { type: 'reference', source: CODEX_SKILL_REFERENCE, ref: targetSkill.ref, label: targetSkill.label },
      { type: 'text', text: 'queued from web' },
    ],
    'queue',
    'web-q-1',
    async () => [],
  )

  // Peer client reads queue via hhpi/nativeCall(thread/queue/list) from the SAME SourceGateway.
  // (Live cross-process TypeScript Web <-> real Dart HhpiClient bidirectional HTTP verification against
  // the same SourceGateway is executed by `scripts/cross-platform-bidirectional-sync.mjs` inside `cross-platform-contract-gate.mjs`.)
  const flutterQueueAfterWeb = await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    method: 'thread/queue/list',
    params: { threadId: nativeId },
  }, () => true, sig)
  const flutterItems = (flutterQueueAfterWeb.result as { data: Array<{ id: string; input: Array<{ type: string; name?: string; text?: string }> }> }).data
  assert.equal(flutterItems.length, 1)
  assert.ok(flutterItems[0]!.input.some(p => p.type === 'skill' && p.name === 'lit-method-survey'), `Flutter missed Web structured skill part: ${JSON.stringify(flutterItems[0]!.input)}`)
  assert.ok(flutterItems[0]!.input.some(p => p.type === 'text' && p.text?.includes('queued from web')), `Flutter missed Web queued text: ${JSON.stringify(flutterItems[0]!.input)}`)

  // Direction B: Flutter enqueues a second item, edits the first, and reorders -> Web reads shared queue and sees converged state
  const flutterAdd = await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    operationId: 'flutter-q-2',
    method: 'thread/queue/add',
    params: { threadId: nativeId, clientUserMessageId: 'flutter-q-2', input: [{ type: 'text', text: 'queued from flutter' }] },
  }, () => true, sig)
  assert.equal(flutterAdd.status, 'accepted')

  const firstId = flutterItems[0]!.id
  const flutterEdit = await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    operationId: 'flutter-edit-1',
    method: 'thread/queue/update',
    params: { threadId: nativeId, queuedSubmissionId: firstId, input: [{ type: 'text', text: '/lit-method-survey edited on flutter' }] },
  }, () => true, sig)
  assert.equal(flutterEdit.status, 'accepted')

  const flutterList2 = ((await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    method: 'thread/queue/list',
    params: { threadId: nativeId },
  }, () => true, sig)).result as { data: Array<{ id: string; text: string }> }).data
  const secondId = flutterList2[1]!.id

  const flutterReorder = await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    operationId: 'flutter-reorder-1',
    method: 'thread/queue/reorder',
    params: { threadId: nativeId, queuedSubmissionIds: [secondId, firstId] },
  }, () => true, sig)
  assert.equal(flutterReorder.status, 'accepted')

  // Web observes exact converged queue order & edited text from the shared SourceGateway!
  const webQueueAfterFlutter = ((await stack.gateway.nativeCall({
    sourceId: stack.sourceId,
    method: 'thread/queue/list',
    params: { threadId: nativeId },
  }, () => true, sig)).result as { data: Array<{ id: string; input: Array<{ type: string; text?: string; name?: string }> }> }).data
  assert.deepEqual(webQueueAfterFlutter.map(r => r.id), [secondId, firstId])
  assert.ok(webQueueAfterFlutter[1]!.input.some(p => p.type === 'text' && p.text?.includes('edited on flutter')))

  holdFirstPrompt?.()
  await runningSend
})

// ── 7. ACP resolveAcpUnavailableMethods -> Web codexInputSources slash menu ──
test('ACP resolveAcpUnavailableMethods drives Web codexInputSources slash menu without leaking unsupported /review or /compact', async t => {
  const buildMenu = async (engine: 'antigravity' | 'claude' | 'hermes') => {
    const unavailable = resolveAcpUnavailableMethods(engine)
    const methods: Record<string, 'read' | 'write'> = {
      'thread/fork': 'write',
      'thread/name/set': 'write',
      'thread/settings/update': 'write',
    }
    if (!unavailable['thread/compact/start']) methods['thread/compact/start'] = 'write'
    if (!unavailable['review/start']) methods['review/start'] = 'write'

    const metadata = makeAcpMetadata({
      id: `hhpi:m:s:${engine}:sess-1`,
      engine,
      nativeId: 'sess-1',
      agent: { model: 'm', availableCommands: [{ name: 'goal', description: 'Run goal loop' }] },
    })
    const api = {
      async nativeCapabilities() { return { ok: true, value: { methods, unavailable } } },
    } as unknown as HhpiRemoteApi
    const directory = new SourceDirectory(api, metadata.sourceId)
    t.after(() => { directory.dispose() })
    const sessionOwner = {
      metadata: { getSnapshot: () => metadata },
      sourceDirectory: () => directory,
    } as unknown as RemoteSourceSession
    const sources = codexInputSources(api, () => metadata, () => false, () => sessionOwner)
    const slashSource = sources.find(s => s.name === 'codex-native')!
    const ctxSession = { sessionId: metadata.id } as unknown as ClientSessionContext
    const items = await slashSource.candidates!(ctxSession, {
      query: '',
      position: 'leading',
      signal: new AbortController().signal,
    } as never)
    return items.map(i => i.name)
  }

  const agyNames = await buildMenu('antigravity')
  assert.ok(agyNames.includes('compact'), 'Antigravity should advertise /compact')
  assert.ok(!agyNames.includes('review'), 'Antigravity must NOT leak unsupported /review')
  assert.ok(agyNames.includes('goal'), 'Web slash menu must merge backend agent.availableCommands')

  for (const engine of ['claude', 'hermes'] as const) {
    const names = await buildMenu(engine)
    assert.ok(!names.includes('compact'), `${engine} must NOT leak unsupported /compact`)
    assert.ok(!names.includes('review'), `${engine} must NOT leak unsupported /review`)
    assert.ok(names.includes('fork') && names.includes('rename'))
  }
})

// ── 8. C9: REAL AcpRemoteGateway + AcpVirtualHarness delayed pre-admission failure recovery ─
test('C9: failed thread/queue/start preserves queued item durability contract', async t => {
  const { root, cwd, stateFile } = createTempFixtureDir(t)
  const nativeId = 'agy-queue-c9'
  let failPrompt = true
  let promptCalls = 0
  const dispatchedPromptTexts: string[] = []
  let onPromptFailedFrame: (() => void) | undefined
  const promptFailedDelivered = new Promise<void>(resolve => { onPromptFailedFrame = resolve })
  let onPromptCompletedFrame: (() => void) | undefined
  const promptCompletedDelivered = new Promise<void>(resolve => { onPromptCompletedFrame = resolve })

  const silentLogger: SafeLogger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
  } as unknown as SafeLogger

  // Upstream ACP backend behind REAL AntigravityEngineHost: holds session/prompt pending for 25ms
  // (well beyond startPromptTask's 4-microtask race!) then rejects BEFORE emitting any output.
  const backendClient: AcpProcessLike = {
    async start() {},
    isReady: () => true,
    async call(method: string, params?: unknown) {
      if (method === 'session/load' || method === 'session/new') {
        return { sessionId: nativeId }
      }
      if (method === 'session/prompt') {
        promptCalls += 1
        const parts = Array.isArray((params as Record<string, unknown> | undefined)?.prompt)
          ? ((params as Record<string, unknown>).prompt as Array<Record<string, unknown>>)
          : []
        dispatchedPromptTexts.push(parts.map(p => String(p.text ?? '')).join('\n'))
        if (failPrompt) {
          await new Promise(resolve => setTimeout(resolve, 25))
          throw new Error('upstream prompt transport dropped after microtask window')
        }
        return { stopReason: 'end_turn' }
      }
      return {}
    },
    async respond() {},
    async respondError() {},
    onInbound: () => () => undefined,
    onUnavailable: () => () => undefined,
    async close() {},
  }

  const prevDisableBroker = process.env.HAPI_DSH_DISABLE_ENGINE_BROKER
  process.env.HAPI_DSH_DISABLE_ENGINE_BROKER = '1'
  t.after(() => {
    if (prevDisableBroker === undefined) delete process.env.HAPI_DSH_DISABLE_ENGINE_BROKER
    else process.env.HAPI_DSH_DISABLE_ENGINE_BROKER = prevDisableBroker
  })

  const engineHost = new AntigravityEngineHost(
    { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'fixture', args: [] }] },
    silentLogger,
    () => backendClient as never,
  )
  await engineHost.start()
  t.after(async () => { await engineHost.close() })

  const directClient = engineHost.createDirectClient()
  t.after(async () => { await directClient.closeAll() })
  await directClient.call('session/new', { cwd, backend: 'antigravity' })

  const gatewayBackedClient: AcpClientLike = {
    async listWorkspaces() {
      return [{ path: cwd, title: 'Workspace', sessionCount: 1 }]
    },
    async listSessions() {
      return [{ conversationId: nativeId, cwd, title: 'Queue C9', createdAt: 1000, updatedAt: 2000 }]
    },
    async createSession(dir: string) {
      return { sessionId: nativeId, cwd: dir }
    },
    async loadSessionHistory() {
      return []
    },
    async openStream(sessionId: string, onFrame: (frame: AgentAcpFrameData) => void, onClosed) {
      const bareId = sessionId.replace(/^[^:]+:/, '')
      return directClient.openStream(bareId, frameData => {
        onFrame(frameData)
        const params = frameData.frame.params as Record<string, unknown> | undefined
        const update = params?.update as Record<string, unknown> | undefined
        if (update?.sessionUpdate === 'prompt_failed') onPromptFailedFrame?.()
        if (update?.sessionUpdate === 'prompt_completed') onPromptCompletedFrame?.()
      }, onClosed)
    },
    async listDirectory() { return {} },
    async prompt(sessionId: string, text: string) {
      return directClient.call('session/prompt', {
        sessionId: sessionId.replace(/^[^:]+:/, ''),
        backend: 'antigravity',
        prompt: [{ type: 'text', text }],
      })
    },
    async cancel() { return { cancelled: true } },
    async respond() { return {} },
    async sessionModels() {
      return {
        current: { provider: 'antigravity', model: 'gemini-4' },
        routable: true,
        groups: [{ id: 'antigravity', name: 'Antigravity', models: [{ id: 'gemini-4', name: 'Gemini 4' }] }],
        failures: [],
      }
    },
    async selectModel() { return { provider: 'antigravity', model: 'gemini-4' } },
    supportsArchive() { return false },
  } as unknown as AcpClientLike

  const harness = new AcpVirtualHarness(gatewayBackedClient, { deviceId: 'm1', name: 'Local' }, 'antigravity', undefined, undefined, stateFile)
  await harness.sourceCatalog()
  const sig = new AbortController().signal

  // Queue TWO items so we assert preservation of EXACT original index (index 1), ID, and structured input!
  const added0 = await harness.sourceCall(nativeId, 'thread/queue/add', {
    threadId: nativeId,
    clientUserMessageId: 'req-c9-first',
    input: [{ type: 'text', text: 'first queued item stays at index 0' }],
  }, sig) as { queuedSubmission: { id: string } }
  const added1 = await harness.sourceCall(nativeId, 'thread/queue/add', {
    threadId: nativeId,
    clientUserMessageId: 'req-c9-second',
    input: [{ type: 'skill', name: 'lit-method-survey', path: '/s/SKILL.md' }, { type: 'text', text: 'verify rollback' }],
  }, sig) as { queuedSubmission: { id: string } }
  const firstId = added0.queuedSubmission.id
  const queuedId = added1.queuedSubmission.id
  assert.ok(firstId && queuedId)

  const listQueue = (h: AcpVirtualHarness) => h.sourceCall(nativeId, 'thread/queue/list', { threadId: nativeId }, sig) as Promise<{
    data: Array<{ id: string; input: Array<Record<string, unknown>> }>
  }>
  const before = await listQueue(harness)
  assert.deepEqual(before.data.map(r => r.id), [firstId, queuedId])
  assert.ok(before.data[1]?.input.some(part => part.type === 'skill' && part.name === 'lit-method-survey'))
  assert.ok(before.data[1]?.input.some(part => part.type === 'text' && part.text === 'verify rollback'))

  // Start item at index 1 through REAL AcpRemoteGateway. Because backendClient holds 25ms before
  // rejecting, AcpRemoteGateway.startPromptTask returns `{ accepted: true, stopReason: 'in_progress' }`
  // past the microtask race, then runPromptInBackground emits `prompt_failed` (`preAdmissionFailure: true`).
  const startRes = await harness.sourceCall(nativeId, 'thread/queue/start', { threadId: nativeId, queuedSubmissionId: queuedId }, sig) as {
    started: boolean
  }
  assert.equal(startRes.started, true, 'Real AcpRemoteGateway should acknowledge beyond-microtask dispatch with in_progress')
  await promptFailedDelivered
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(promptCalls, 1)

  // Live harness must have restored the item to its exact original index 1 AND persisted it durably.
  const withoutVersion = (rows: Array<Record<string, unknown>>) => rows.map(({ version: _v, ...rest }) => rest)
  const afterFailure = await listQueue(harness)
  assert.deepEqual(
    withoutVersion(afterFailure.data),
    withoutVersion(before.data),
    'Delayed pre-admission failure via real AntigravityEngineHost must restore queued item at exact original index',
  )
  await harness.close()
  const execSqlite = join(root, 'session-executor.sqlite')
  assert.ok(
    readFileSync(stateFile, 'utf8').includes(queuedId)
      || readFileSync(`${stateFile}.sqlite`).includes(Buffer.from(queuedId))
      || readFileSync(execSqlite).includes(Buffer.from(queuedId)),
    'Restored queued item must be durably persisted on disk after close',
  )

  // Cold reopen a brand new AcpVirtualHarness from durable state and verify EXACT ID, content, version, and index survive!
  const reopened = new AcpVirtualHarness(gatewayBackedClient, { deviceId: 'm1', name: 'Local' }, 'antigravity', undefined, undefined, stateFile)
  t.after(() => { reopened.close() })
  await reopened.sourceCatalog()
  const afterColdReopen = await listQueue(reopened)
  assert.deepEqual(afterColdReopen.data, afterFailure.data, 'Cold reopen must preserve exact queued ID, structured input, CAS version, and original index 1 for retry')

  // Retry succeeds cleanly once upstream recovers: dispatches retried item 1 first,
  // then auto-drains remaining item 0 cleanly on turn completion.
  failPrompt = false
  const started = await reopened.sourceCall(nativeId, 'thread/queue/start', { threadId: nativeId, queuedSubmissionId: queuedId }, sig) as {
    started: boolean
  }
  assert.equal(started.started, true)
  await promptCompletedDelivered
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.ok(
    dispatchedPromptTexts[1]?.includes('verify rollback'),
    `Retried item 1 should dispatch first on recovery, got: ${JSON.stringify(dispatchedPromptTexts)}`,
  )
  const afterRecover = await listQueue(reopened)
  assert.equal(afterRecover.data.length, 0, 'Queue should drain cleanly after retry and auto-drain complete')
})

// ── 9. C10: REAL AcpVirtualHarness cleared Antigravity goal survives reload ──
test('C10: cleared Antigravity goal honors expectedRevision and stays cleared after transcript reload', async t => {
  const { cwd, stateFile } = createTempFixtureDir(t)
  const nativeId = 'agy-goal-c10'
  const historicalEvents: AcpEvent[] = [
    {
      seq: 1,
      time: 1001,
      type: 'user/message',
      data: { id: 'user-1', role: 'user', turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '/goal finish paper audit' }] },
    },
  ]
  const stub = createStubAcpClient({
    cwd,
    sessions: [{ sessionId: nativeId, cwd, title: 'Goal C10', events: historicalEvents }],
  })
  const harness = new AcpVirtualHarness(stub.client, { deviceId: 'm1', name: 'Local' }, 'antigravity', undefined, undefined, stateFile)
  await harness.sourceCatalog()
  await harness.sourceSnapshot(nativeId)
  const sig = new AbortController().signal

  const setRes = await harness.sourceCall(nativeId, 'thread/goal/set', {
    threadId: nativeId,
    objective: 'finish paper audit',
    autoDispatch: false,
  }, sig) as { goal: { revision: number } }
  const currentRev = setRes.goal.revision

  // Stale expectedRevision MUST fail with conflict without deleting goal
  await assert.rejects(
    harness.sourceCall(nativeId, 'thread/goal/clear', { threadId: nativeId, expectedRevision: currentRev - 1 }, sig),
    /revision|conflict/i,
  )
  const stillActive = await harness.sourceCall(nativeId, 'thread/goal/get', { threadId: nativeId }, sig) as { goal: { revision: number } | null }
  assert.equal(stillActive.goal?.revision, currentRev)

  // Matching expectedRevision clears goal and persists durable cleared watermark
  const cleared = await harness.sourceCall(nativeId, 'thread/goal/clear', { threadId: nativeId, expectedRevision: currentRev }, sig) as { goal: null }
  assert.equal(cleared.goal, null)
  harness.close()

  // Cold reopen a FRESH AcpVirtualHarness reloading the same transcript containing historical '/goal'!
  const reopened = new AcpVirtualHarness(stub.client, { deviceId: 'm1', name: 'Local' }, 'antigravity', undefined, undefined, stateFile)
  t.after(() => { reopened.close() })
  await reopened.sourceCatalog()
  await reopened.sourceSnapshot(nativeId)
  const afterReload = await reopened.sourceCall(nativeId, 'thread/goal/get', { threadId: nativeId }, sig) as { goal: unknown }
  assert.equal(afterReload.goal, null, 'Reloading transcript with historical /goal MUST NOT resurrect a cleared goal')
})

// ── 10. C11: REAL AcpVirtualHarness cold-reopened fork (>500 events) delivers full history & context prelude ─
test('C11: reopened ACP fork preserves forkedFromNativeId and forkContextPrelude across cold reopen', async t => {
  const { cwd, stateFile } = createTempFixtureDir(t)
  const parentNativeId = 'parent-c11'
  // Construct 520 parent events (260 turns) exceeding the old 500-event snapshot truncation ceiling:
  // event 1 carries ORION-EARLY-1, intermediate turns carry filler context, event 520 carries ORION-LATE-520.
  const parentEvents: Array<Record<string, unknown>> = []
  for (let turn = 1; turn <= 260; turn++) {
    const userSeq = (turn - 1) * 2 + 1
    const asstSeq = userSeq + 1
    const userText = turn === 1
      ? 'Remember earliest secret code ORION-EARLY-1 before anything else.'
      : `Intermediate parent turn ${turn} discussion note.`
    const asstText = turn === 260
      ? 'Acknowledged latest secret code ORION-LATE-520 at final turn.'
      : `Acknowledged parent turn ${turn}.`
    parentEvents.push(
      { seq: userSeq, time: 1000 + userSeq, type: 'user/message', data: { id: `user-${userSeq}`, role: 'user', turn, source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } },
      { seq: asstSeq, time: 1000 + asstSeq, type: 'assistant/message', data: { turn, message: { id: `msg-${asstSeq}`, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: asstText }] } } },
    )
  }
  assert.equal(parentEvents.length, 520)

  const stub = createStubAcpClient({
    cwd,
    sessions: [{
      sessionId: parentNativeId,
      cwd,
      title: 'Parent Thread (>500 events)',
      events: parentEvents,
    }],
  })
  const harness = new AcpVirtualHarness(stub.client, { deviceId: 'm1', name: 'Local' }, 'antigravity', undefined, undefined, stateFile)
  await harness.sourceCatalog()
  await harness.sourceSnapshot(parentNativeId)
  const sig = new AbortController().signal

  const forked = await harness.sourceCall(parentNativeId, 'thread/fork', { threadId: parentNativeId }, sig) as {
    sessionId: string
    forkedFrom: string
    thread: { id: string; forkedFrom?: string }
  }
  assert.equal(forked.forkedFrom, parentNativeId)
  const childNativeId = forked.thread.id
  harness.close()

  // Cold reopen a brand new AcpVirtualHarness from virtual-state.json:
  // 1) Verify sourceSnapshot retains >500 cloned events including earliest marker ORION-EARLY-1 AND latest ORION-LATE-520!
  const reopened = new AcpVirtualHarness(stub.client, { deviceId: 'm1', name: 'Local' }, 'antigravity', undefined, undefined, stateFile)
  t.after(() => { reopened.close() })
  await reopened.sourceCatalog()
  const reopenedSnap = await reopened.sourceSnapshot(childNativeId) as {
    entries?: Array<{ event?: Record<string, unknown> } | Record<string, unknown>>
    events?: Array<{ event?: Record<string, unknown> } | Record<string, unknown>>
  }
  const snapEvents = reopenedSnap.entries ?? reopenedSnap.events ?? []
  assert.ok(snapEvents.length >= 520, `Expected cold-reopened fork sourceSnapshot to retain >= 520 events, got ${snapEvents.length}`)
  const serializedSnap = JSON.stringify(snapEvents)
  assert.ok(serializedSnap.includes('ORION-EARLY-1'), 'Cold-reopened fork sourceSnapshot lost earliest selected history (ORION-EARLY-1)')
  assert.ok(serializedSnap.includes('ORION-LATE-520'), 'Cold-reopened fork sourceSnapshot lost latest selected history (ORION-LATE-520)')

  // 2) Send child's first prompt and verify it receives BOTH earliest and latest inherited context!
  await reopened.sourceCall(childNativeId, 'turn/start', {
    threadId: childNativeId,
    input: [{ type: 'text', text: 'What were the earliest and latest secret codes?' }],
  }, sig)

  const childPrompt = stub.receivedPrompts.find(p => p.sessionId === childNativeId)
  assert.ok(childPrompt, 'Reopened forked child must dispatch its first prompt to engine')
  const promptText = childPrompt.text
  assert.ok(promptText.includes('ORION-EARLY-1'), `Child engine's first prompt after cold reopen missed earliest inherited context ORION-EARLY-1: ${promptText.slice(0, 400)}`)
  assert.ok(promptText.includes('ORION-LATE-520'), `Child engine's first prompt after cold reopen missed latest inherited context ORION-LATE-520: ${promptText.slice(-400)}`)
  assert.ok(promptText.includes('What were the earliest and latest secret codes?'))
})

// ── 10b. C11b: REAL AcpVirtualHarness cold reopen of truncated fork snapshot (`forkedEventsTruncated: true`) ─
test('C11b: cold-reopened partial fork snapshot (forkedEventsTruncated: true) recovers full parent history', async t => {
  const { cwd, stateFile } = createTempFixtureDir(t)
  const parentNativeId = 'parent-c11b'
  const childNativeId = 'child-c11b'
  const parentEvents: Array<Record<string, unknown>> = []
  for (let turn = 1; turn <= 6; turn++) {
    const userSeq = (turn - 1) * 2 + 1
    const asstSeq = userSeq + 1
    const userText = turn === 1
      ? 'Earliest truncated parent secret ORION-TRUNCATED-1.'
      : `Parent turn ${turn} discussion note.`
    const asstText = turn === 6
      ? 'Latest truncated parent secret ORION-TRUNCATED-LAST.'
      : `Acknowledged parent turn ${turn}.`
    parentEvents.push(
      { seq: userSeq, time: 2000 + userSeq, type: 'user/message', data: { id: `user-${userSeq}`, role: 'user', turn, source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } },
      { seq: asstSeq, time: 2000 + asstSeq, type: 'assistant/message', data: { turn, message: { id: `msg-${asstSeq}`, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: asstText }] } } },
    )
  }

  // Persist a partial tail-only fork snapshot on disk simulating a >50,000-event fork that hit
  // MAX_PERSISTED_FORK_EVENTS and wrote only the tail with `forkedEventsTruncated: true`.
  const partialTail = parentEvents.slice(-2).map(ev => ({ type: 'event', event: ev }))
  writeFileSync(stateFile, JSON.stringify({
    version: 1,
    archivedSessionIds: [],
    deletedSessionIds: [],
    sessions: {
      [`acp:${childNativeId}`]: {
        cwd,
        createdAt: 3000,
        updatedAt: 4000,
        blank: false,
        forkedFromNativeId: parentNativeId,
        forkBoundaryTurn: 6,
        forkContextPrelude: '[Forked conversation context]\nORION-TRUNCATED-1\nORION-TRUNCATED-LAST',
        forkedEvents: partialTail,
        forkedEventsTruncated: true,
      },
    },
  }))

  const stub = createStubAcpClient({
    cwd,
    sessions: [
      { sessionId: parentNativeId, cwd, title: 'Parent C11b', events: parentEvents as unknown as AcpEvent[] },
      { sessionId: childNativeId, cwd, title: 'Child C11b (Truncated Fork)', events: [] },
    ],
  })

  // Cold reopen a fresh AcpVirtualHarness: ensureForkedEventsRehydrated MUST distinguish
  // `forkedEventsTruncated: true` from a complete snapshot and recover BOTH earliest and latest parent events!
  const reopened = new AcpVirtualHarness(stub.client, { deviceId: 'm1', name: 'Local' }, 'antigravity', undefined, undefined, stateFile)
  t.after(() => { reopened.close() })
  await reopened.sourceCatalog()
  const reopenedSnap = await reopened.sourceSnapshot(childNativeId) as {
    entries?: Array<{ event?: Record<string, unknown> } | Record<string, unknown>>
    events?: Array<{ event?: Record<string, unknown> } | Record<string, unknown>>
  }
  const snapEvents = reopenedSnap.entries ?? reopenedSnap.events ?? []
  assert.ok(snapEvents.length >= parentEvents.length, `Expected truncated fork cold reopen to recover all ${parentEvents.length} parent events, got ${snapEvents.length}`)
  const serialized = JSON.stringify(snapEvents)
  assert.ok(serialized.includes('ORION-TRUNCATED-1'), 'Cold reopen of forkedEventsTruncated:true snapshot lost earliest parent event ORION-TRUNCATED-1')
  assert.ok(serialized.includes('ORION-TRUNCATED-LAST'), 'Cold reopen of forkedEventsTruncated:true snapshot lost latest parent event ORION-TRUNCATED-LAST')
})

// ── 11. C12: REAL AcpEventCarrier preserves pending approval handle on failure ─
test('C12: failed ACP approval reply preserves pending approval handle for retry', async () => {
  const pending: PendingApproval = {
    eventId: 'ev-approval-c12',
    sessionId: 'claude:sess-c12',
    requestHandle: 'handle-c12',
  } as unknown as PendingApproval
  const pendingApprovals = new Map<string, PendingApproval>([[pending.eventId, pending]])

  let attempts = 0
  const carrier = new AcpEventCarrier({
    workspaceStreams: new Set(),
    visibleWorkspaces: () => [],
    controlStreams: new Set(),
    eventStreams: new Map(),
    selectedWorkspaceId: undefined,
    workspaceById: new Map(),
    backendLabel: () => 'Claude',
    pendingApprovals,
    client: {
      async respond() {
        attempts++
        if (attempts === 1) throw new Error('transient upstream rpc disconnect')
      },
    } as never,
    sessions: new Map(),
    nextProjectionSeq: () => 1,
    archivedSessionIds: new Set(),
  })

  await assert.rejects(
    carrier.answerRemoteEvent({ eventId: pending.eventId, outcome: { kind: 'result', value: 'allowed-once' } }, new AbortController().signal),
    /transient upstream rpc disconnect/,
  )
  assert.equal(pendingApprovals.get(pending.eventId), pending, 'Failed approval reply MUST preserve pending handle for retry')

  await carrier.answerRemoteEvent({ eventId: pending.eventId, outcome: { kind: 'result', value: 'allowed-once' } }, new AbortController().signal)
  assert.equal(pendingApprovals.has(pending.eventId), false, 'Successful retry clears pending approval handle')
  assert.equal(attempts, 2)
})

// ── 12. C13: REAL NativeActionOwner confirming settings write survives refresh ─
test('C13: model picker refresh preserves in-flight confirming settings write', async t => {
  const storage = new BrowserStorage()
  const metadata = makeAcpMetadata()
  let callPhase: 'indeterminate' | 'rejected' = 'indeterminate'
  const actions = new NativeActionOwner({
    async call(): Promise<CodexCallResult> {
      return callPhase === 'indeterminate'
        ? { status: 'indeterminate', message: 'waiting for confirmation' }
        : { status: 'rejected', message: 'bad model' }
    },
    async receipt(): Promise<CodexCallResult> {
      return { status: 'accepted', message: 'confirmed' }
    },
  })
  actions.setStorage({ storage, scope: 'c13' })
  t.after(() => { actions.dispose() })

  const submitted = await actions.submit({
    sessionId: metadata.id,
    intent: 'settings',
    kind: 'settings',
    request: {
      sourceId: metadata.sourceId,
      operationId: 'settings-op-c13',
      method: 'thread/settings/update',
      params: { threadId: metadata.nativeId, model: 'gemini-4-pro' },
    },
  })
  assert.equal(submitted.phase, 'confirming')

  // Verify real AcpControls source enforces the exact rejected-only cleanup rule and confirm NativeActionOwner behavior
  const controlsSrc = readFileSync(join(import.meta.dirname, '../src/client/remote-codex-controls.tsx'), 'utf8')
  assert.match(controlsSrc, /if\s*\(existingSettings\s*&&\s*existingSettings\.phase\s*===\s*'rejected'\)/)
  assert.doesNotMatch(controlsSrc, /try\s*\{\s*\/\/[^\n]*\n\s*await actions\.abandon\(metadata\.id,\s*'settings'\)/)

  // Confirming record stays untouched until recovered
  const current = actions.get(metadata.id, 'settings')
  assert.equal(current?.phase, 'confirming')
  const recovered = await actions.recover(metadata.id, 'settings')
  assert.equal(recovered?.phase, 'accepted', 'Preserved confirming settings handle must remain recoverable')

  // Terminal rejected record CAN be abandoned cleanly
  callPhase = 'rejected'
  const rej = await actions.submit({
    sessionId: metadata.id,
    intent: 'settings',
    kind: 'settings',
    replaceSettled: true,
    newAttempt: true,
    request: {
      sourceId: metadata.sourceId,
      operationId: 'settings-op-c13-rej',
      method: 'thread/settings/update',
      params: { threadId: metadata.nativeId, model: 'bad-model' },
    },
  })
  assert.equal(rej.phase, 'rejected')
  await actions.abandon(metadata.id, 'settings')
  assert.equal(actions.get(metadata.id, 'settings'), undefined)
})
