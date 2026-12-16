import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Context } from '@deepseek-ai/cordis'
import type { HhpiRemoteApi } from '../src/hhpi-api.ts'
import type { SourceSession } from '../src/remote/protocol.ts'
import type { CodexCall } from '../src/remote/codex-access.ts'
import { NativeActionOwner } from '../src/client/remote-native-actions.ts'
import { SourceDirectory } from '../src/client/source-capabilities.ts'
import type { RemoteSourceSession } from '../src/client/remote-sessions.ts'
import { BrowserStorage } from './fixtures/browser-storage.ts'
import { codexInputSources } from '../src/client/remote-input-triggers.ts'
const id = 'hhpi:machine:source:codex:thread' as SessionId
const source: SourceSession = { id, machineId: 'machine', sourceId: 'source', engine: 'codex', nativeId: 'thread', cwd: '/workspace',
  title: 'Fixture input', updatedAt: 1, status: 'idle', activeTurnId: null, pendingRequests: [],
  capabilities: { send: true, steer: false, cancel: false, approve: false, files: true },
  codex: { model: 'fixture', reasoningEffort: 'medium', parentThreadId: null, agentNickname: null } }
const signal = new AbortController().signal
const session = { sessionId: id }

test('native slash submission preserves the original request after a lost reply and never blindly resends', async t => {
  const calls: CodexCall[] = [], receipts: CodexCall[] = []
  const api = { async nativeCapabilities() { return { ok: true, value: { methods: { 'thread/compact/start': 'write' }, unavailable: {} } } }, async nativeCall(request: CodexCall) { calls.push(request); throw new Error('lost reply') },
    async nativeReceipt(request: CodexCall) { receipts.push(request); return { ok: true, value: { status: 'accepted', message: 'confirmed' } } } } as unknown as HhpiRemoteApi
  const owner = new NativeActionOwner({ call: async request => { const result = await api.nativeCall!(request); if (!result.ok) throw result.error; return result.value }, receipt: async request => { const result = await api.nativeReceipt!(request); if (!result.ok) throw result.error; return result.value } })
  owner.setStorage({ storage: new BrowserStorage(), scope: 'commands' })
  const directory = new SourceDirectory(api, 'source')
  t.after(() => { owner.dispose(); directory.dispose() })
  const sessionOwner = { nativeActions: owner, sourceDirectory: () => directory } as unknown as RemoteSourceSession
  const [slash] = codexInputSources(api, value => value === id ? source : undefined, () => true, () => sessionOwner)
  const picked = slash!.onPick({ session, candidate: { name: 'compact' }, position: 'leading', via: 'menu', action: 'pick', span: { start: 0, end: 1, draftRev: 0 } })
  assert.ok(picked && picked !== 'handled' && 'claim' in picked)
  const ctx = {} as Context
  assert.equal((await picked.claim.submit('', ctx, [])).kind, 'error')
  assert.equal((await picked.claim.submit('changed', ctx, []))?.kind, 'error')
  assert.equal((await picked.claim.submit('', ctx, []))?.kind, 'success')
  assert.equal(calls.length, 1); assert.deepEqual(receipts, calls)
  assert.equal(calls[0]?.params?.threadId, 'thread')
  assert.deepEqual(await slash!.candidates({ sessionId: 'ordinary' as SessionId }, { query: '', position: 'leading', drilled: false, signal }), [])
})

test('at-reference candidates read the native workspace and serialize the selected path through the official codec', async () => {
  const calls: CodexCall[] = []
  const api = { async nativeCall(request: CodexCall) { calls.push(request); return { ok: true, value: { status: 'accepted', result: request.method === 'fs/readDirectory'
    ? { entries: [{ fileName: 'hello world.txt', isFile: true, isDirectory: false }] }
    : { files: [{ path: 'src/index.ts', root: '/workspace' }] } } } } } as unknown as HhpiRemoteApi
  const [, at] = codexInputSources(api, () => source, () => true)
  const rows = await at!.candidates(session, { query: '', position: 'inline', drilled: false, signal })
  const pick = at!.onPick({ session, candidate: rows[0]!, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 1, draftRev: 0 } })
  assert.ok(pick && pick !== 'handled' && 'insert' in pick)
  assert.equal(pick.insert.ref, '/workspace/hello world.txt')
  assert.equal(await at!.codec!.serialize(pick.insert.ref, signal), 'Referenced workspace path: "/workspace/hello world.txt"')
  await at!.candidates(session, { query: 'index', position: 'inline', drilled: false, signal })
  assert.deepEqual(calls.map(call => [call.method, call.params]), [['fs/readDirectory', { path: '/workspace' }], ['fuzzyFileSearch', { query: 'index', roots: ['/workspace'] }]])
})


test('retained Pane command candidates use their bound source even without a canonical owner in the installer context', async () => {
  const [slash] = codexInputSources({} as HhpiRemoteApi, () => undefined, () => true)
  const binding = { session: { metadata: { getSnapshot: () => source } } } as unknown as import('@deepseek-ai/dsh-api-session-controller/client').SessionBinding
  const rows = await slash!.candidates({ sessionId: id, binding }, { query: 'compact', position: 'leading', drilled: false, signal })
  assert.deepEqual(rows.map(row => row.name), ['compact'])
})

test('native commands respect capabilities.methods, fail closed on capability errors, gate /plan by engine, merge availableCommands, and stay hidden for ordinary DSH', async t => {
  const mkDirectory = (methods: Record<string, 'read' | 'write'>, modes: Array<{ mode: string; id: string }> = [{ mode: 'default', id: 'default' }]) => {
    const api = {
      async nativeCapabilities() { return { ok: true, value: { methods, unavailable: {} } } },
      async nativeCall(req: CodexCall) {
        if (req.method === 'collaborationMode/list') return { ok: true, value: { status: 'accepted', result: { data: modes, nextCursor: null } } }
        return { ok: true, value: { status: 'accepted', result: { data: [], nextCursor: null } } }
      },
    } as unknown as HhpiRemoteApi
    const dir = new SourceDirectory(api, 'source')
    t.after(() => dir.dispose())
    return dir
  }
  const commonWrites = { 'thread/fork': 'write', 'thread/name/set': 'write', 'thread/settings/update': 'write', 'collaborationMode/list': 'read' } as const
  const agyDir = mkDirectory({ ...commonWrites, 'thread/compact/start': 'write' }, [{ mode: 'default', id: 'default' }, { mode: 'plan', id: 'plan' }])
  const claudeDir = mkDirectory({ ...commonWrites }, [{ mode: 'default', id: 'default' }])
  const hermesDir = mkDirectory({ ...commonWrites }, [{ mode: 'default', id: 'default' }])

  const agySource: SourceSession = { ...source, engine: 'antigravity', codex: undefined,
    agent: { provider: 'antigravity', model: 'gemini-4', availableCommands: [
      { name: '/compact', description: 'Duplicate built-in' },
      { name: 'goal', description: 'Run persistent goal' },
    ] } }
  const [agySlash] = codexInputSources({} as HhpiRemoteApi, () => agySource, () => false, () => ({ sourceDirectory: () => agyDir }) as unknown as RemoteSourceSession)
  const agyRows = await agySlash!.candidates(session, { query: '', position: 'leading', drilled: false, signal })
  assert.ok(agyRows.some(r => r.name === 'compact'), 'antigravity gets /compact')
  assert.ok(agyRows.some(r => r.name === 'plan'), 'antigravity gets /plan when collaborationMode/list includes plan')
  assert.ok(!agyRows.some(r => r.name === 'review'), 'antigravity hides /review when not advertised')
  assert.equal(agyRows.filter(r => r.name === 'compact').length, 1, 'dedupes backend /compact against built-in')
  assert.ok(agyRows.some(r => r.name === 'goal' && r.description === 'Run persistent goal'), 'merges backend availableCommands')
  const goalCandidate = agyRows.find(r => r.name === 'goal')!
  const goalPick = agySlash!.onPick({ session, candidate: goalCandidate, position: 'leading', via: 'menu', action: 'pick', span: { start: 0, end: 5, draftRev: 0 } })
  assert.deepEqual(goalPick, { text: '/goal ' })

  for (const [engine, dir] of [['claude', claudeDir], ['hermes', hermesDir]] as const) {
    const owner = new NativeActionOwner({ async call() { throw new Error('must not dispatch unsupported plan') }, async receipt() { throw new Error('unused') } })
    owner.setStorage({ storage: new BrowserStorage(), scope: `plan-${engine}` })
    t.after(() => owner.dispose())
    const [slash] = codexInputSources({ nativeCall: async () => { throw new Error('unused') } } as unknown as HhpiRemoteApi,
      () => ({ ...source, engine, codex: undefined }), () => false,
      () => ({ nativeActions: owner, sourceDirectory: () => dir }) as unknown as RemoteSourceSession)
    const rows = await slash!.candidates(session, { query: '', position: 'leading', drilled: false, signal })
    assert.ok(!rows.some(r => r.name === 'compact'), `${engine} hides /compact when not write-capable`)
    assert.ok(!rows.some(r => r.name === 'review'), `${engine} hides /review when not write-capable`)
    assert.ok(!rows.some(r => r.name === 'plan'), `${engine} hides /plan even when thread/settings/update is write-capable`)
    assert.ok(rows.some(r => r.name === 'fork'), `${engine} retains advertised /fork`)
    const planClaim = await slash!.matchClaim!(session, '/plan', signal)
    assert.ok(planClaim)
    const outcome = await planClaim.submit('', {} as Context, [])
    assert.equal(outcome.kind, 'error', `${engine} rejects direct /plan submit`)
  }

  // Capability read error must fail closed (return []), never expose all built-ins.
  const failingDir = new SourceDirectory({
    async nativeCapabilities() { throw new Error('capability network timeout') },
  } as unknown as HhpiRemoteApi, 'source')
  t.after(() => failingDir.dispose())
  const [failingSlash] = codexInputSources({} as HhpiRemoteApi, () => agySource, () => false, () => ({ sourceDirectory: () => failingDir }) as unknown as RemoteSourceSession)
  assert.deepEqual(await failingSlash!.candidates(session, { query: '', position: 'leading', drilled: false, signal }), [])

  const [dshSlash] = codexInputSources({} as HhpiRemoteApi, () => ({ ...source, engine: 'dsh', codex: undefined }), () => false)
  assert.deepEqual(await dshSlash!.candidates(session, { query: '', position: 'leading', drilled: false, signal }), [])
})

test('ACP sessions support @file via sourceWorkspace search/list and @conversation references', async () => {
  const acpId = 'hhpi:machine:source:antigravity:acp-thread' as SessionId
  const acpSession = { sessionId: acpId }
  const acpSource: SourceSession = { ...source, id: acpId, engine: 'antigravity', nativeId: 'acp-thread', codex: undefined,
    agent: { provider: 'antigravity', model: 'gemini-4' } }
  const searchCalls: unknown[] = [], listCalls: unknown[] = [], serializeCalls: unknown[] = []
  const workspaceFiles = {
    async search(req: { sessionId: string; query: string; limit: number }) {
      searchCalls.push(req)
      return { ok: true as const, value: [{ absolutePath: '/workspace/src/app.ts', name: 'app.ts', type: 'file' as const, version: '1', bytes: 42 }] }
    },
    async list(sessionId: SessionId, path: string) {
      listCalls.push([sessionId, path])
      return { ok: true as const, value: { entries: [{ name: 'README.md', type: 'file' as const, size: 10, modifiedAt: 1 }] } }
    },
  }
  const fakeReferences = {
    candidates: (_id: string, query: string) => [{ name: 'Prior chat', label: 'Prior chat', value: '{"kind":"hhpi","sessionId":"other"}', description: `matched:${query}` }],
    serialize: async (_id: string, ref: string) => { serializeCalls.push(ref); return `serialized:${ref}` },
  } as unknown as import('../src/client/source-session-references.ts').SourceSessionReferences
  const sources = codexInputSources({} as HhpiRemoteApi, () => acpSource, () => false, () => undefined, fakeReferences, workspaceFiles as never)
  const fileSource = sources.find(s => s.name === 'codex-files')!
  const listed = await fileSource.candidates(acpSession, { query: '', position: 'inline', drilled: false, signal })
  assert.equal(listed[0]?.name, 'README.md')
  assert.equal(listed[0]?.value, '/workspace/README.md')
  const searched = await fileSource.candidates(acpSession, { query: 'app', position: 'inline', drilled: false, signal })
  assert.equal(searched[0]?.name, 'src/app.ts')
  assert.equal(searched[0]?.value, '/workspace/src/app.ts')
  assert.equal(searchCalls.length, 1)
  assert.equal(listCalls.length, 1)

  const convSource = sources.find(s => s.name === 'source-sessions')!
  const convRows = await convSource.candidates(acpSession, { query: 'prior', position: 'inline', drilled: false, signal })
  assert.equal(convRows.length, 1)
  assert.equal(convRows[0]?.name, 'Prior chat')
  assert.equal(await convSource.codec!.serialize(convRows[0]!.value!, signal, acpSession), 'serialized:{"kind":"hhpi","sessionId":"other"}')
  assert.equal(serializeCalls.length, 1)
})


test('effort slash command uses the native effort field through the shared settings intent', async t => {
  const calls: CodexCall[] = []
  const api = { async nativeCapabilities() { return { ok: true, value: { methods: { 'thread/settings/update': 'write' }, unavailable: {} } } } } as unknown as HhpiRemoteApi
  const actions = new NativeActionOwner({ async call(request) { calls.push(request); return { status: 'accepted', message: 'updated' } }, async receipt() { throw new Error('unused') } })
  actions.setStorage({ storage: new BrowserStorage(), scope: 'effort' })
  const directory = new SourceDirectory(api, 'source')
  t.after(() => { actions.dispose(); directory.dispose() })
  const [slash] = codexInputSources(api, () => source, () => true, () => ({ nativeActions: actions, sourceDirectory: () => directory }) as unknown as RemoteSourceSession)
  // nativeCall is supplied by the canonical action owner, not by the command surface.
  api.nativeCall = async () => { throw new Error('The command must not bypass its operation owner') }
  const pick = slash!.onPick({ session, candidate: { name: 'effort' }, position: 'leading', via: 'menu', action: 'pick', span: { start: 0, end: 1, draftRev: 0 } })
  assert.ok(pick && pick !== 'handled' && 'claim' in pick)
  assert.equal((await pick.claim.submit('xhigh', {} as Context, [])).kind, 'success')
  assert.deepEqual(calls[0]?.params, { threadId: 'thread', effort: 'xhigh' })
  assert.equal(actions.get(id, 'settings')?.request.operationId, calls[0]?.operationId)
})

test('skill and plugin picks keep typed references bound to their own Pane and exclude disabled entries', async t => {
  const calls: CodexCall[] = []
  const api = { async nativeCapabilities() { return { ok: true, value: { methods: { 'skills/list': 'read', 'plugin/installed': 'read' }, unavailable: {} } } },
    async nativeCall(request: CodexCall) { calls.push(request); return { ok: true, value: { status: 'accepted', result: request.method === 'skills/list'
      ? { data: [{ cwd: '/workspace', skills: [{ name: 'review', path: '/skills/exact/SKILL.md', enabled: true, description: 'Review source' }, { name: 'disabled', path: '/skills/disabled/SKILL.md', enabled: false }] }] }
      : { marketplaces: [{ name: 'team', plugins: [{ name: 'mail', installed: true, enabled: true, availability: 'AVAILABLE' }, { name: 'off', installed: true, enabled: false, availability: 'AVAILABLE' }] }] } } } } } as unknown as HhpiRemoteApi
  const directory = new SourceDirectory(api, 'source')
  t.after(() => directory.dispose())
  let metadata = source
  const binding = { session: { metadata: { getSnapshot: () => metadata }, sourceDirectory: () => directory } } as unknown as import('@deepseek-ai/dsh-api-session-controller/client').SessionBinding
  const bound = { sessionId: id, binding }
  const sources = codexInputSources(api, () => { throw new Error('A Pane must not use the canonical source') }, () => true)
  for (const [name, expected] of [['codex-skills', { type: 'reference', source: 'hhpi:codex:skill', ref: '/skills/exact/SKILL.md', label: 'review' }],
    ['codex-plugins', { type: 'reference', source: 'hhpi:codex:plugin', ref: 'plugin://mail@team', label: 'mail' }]] as const) {
    const provider = sources.find(value => value.name === name)!
    const rows = await provider.candidates(bound, { query: '', position: 'inline', drilled: false, signal })
    assert.equal(rows.length, 1)
    const pick = provider.onPick({ session: bound, candidate: rows[0]!, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 1, draftRev: 0 } })
    assert.ok(pick && pick !== 'handled' && 'insert' in pick)
    assert.deepEqual(await provider.codec!.serialize(pick.insert.ref, signal, bound), expected)
  }
  assert.deepEqual(calls.map(call => [call.method, call.params]), [['skills/list', { cwds: ['/workspace'] }], ['plugin/installed', { cwds: ['/workspace'] }]])
  metadata = { ...source, engine: 'cursor', codex: undefined }
  const acpSkills = await sources.find(value => value.name === 'codex-skills')!.candidates(bound, { query: '', position: 'inline', drilled: false, signal })
  assert.deepEqual(acpSkills.map(row => row.name), ['review'])
})


test('local trigger errors follow the active locale and native file picks preserve Windows separators', async () => {
  let chinese = false
  const api = { async nativeCall() { return { ok: true, value: { status: 'accepted', result: { entries: [{ fileName: 'notes.md' }] } } } } } as unknown as HhpiRemoteApi
  const sources = codexInputSources(api, () => ({ ...source, cwd: 'C:\\work' }), () => chinese)
  const claim = await sources[0]!.matchClaim!(session, '/compact', signal)
  assert.ok(claim)
  assert.match((await claim.submit('', {} as Context, [])).text ?? '', /action is temporarily unavailable/i)
  chinese = true
  assert.match((await claim.submit('', {} as Context, [])).text ?? '', /暂时无法执行此操作/)
  const skill = sources.find(row => row.name === 'codex-skills')!
  await assert.rejects(Promise.resolve().then(() => skill.codec!.serialize('missing', signal)), /引用所属的会话/)
  const rows = await sources[1]!.candidates(session, { query: '', position: 'inline', drilled: false, signal })
  assert.equal(rows[0]?.value, 'C:\\work\\notes.md')
})
