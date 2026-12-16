/** Real public Cordis/Loader lifecycle; Session services and UI consumers are protocol fixtures. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SOURCE_SESSIONS_REALM, prepareSourceSession, sourceInitialNavigation, sourceSessionsContext, sourceSessionsLoader } from '../src/client/source-sessions-composition.ts'

const sessionConsumer = '@deepseek-ai/dsh-client-ui-session'
const workspaceConsumer = '@deepseek-ai/dsh-client-ui-workspace'
const chatConsumer = '@deepseek-ai/dsh-client-ui-chat'

async function graph(original: object, imports: (name: string) => unknown | Promise<unknown>) {
  const ctx = new Context()
  await ctx.plugin(sourceSessionsLoader(Loader))
  ctx.reflect.provide('sessions', original as Context['sessions'])
  ctx.loader.internal = { version: 'client', import: imports } as unknown as NonNullable<Loader['internal']>
  return ctx
}

async function provideFacade(ctx: Context, symbol: symbol, facade: object) {
  return await ctx.isolate('sessions', symbol).plugin({ apply(owner: Context) {
    owner.reflect.provide('sessions', facade as Context['sessions'])
  } })
}

test('the host-managed Workspace disables only automatic restore and preserves its other public config', async () => {
  const original = { kind: 'original' }, facade = { kind: 'facade' }
  const seen: unknown[] = []
  const ctx = await graph(original, () => ({ inject: ['sessions'], apply(_owner: Context, config: unknown) { seen.push(config) } }))
  try {
    const entry = ctx.loader.resolve(await ctx.loader.create({ name: workspaceConsumer, config: { marker: 7, restoreSelection: true } }))
    assert.deepEqual(entry.options.config, { marker: 7, restoreSelection: false })
    await provideFacade(ctx, entry.context[Context.isolate].sessions!, facade)
    await entry.fiber
    assert.deepEqual(seen, [{ marker: 7, restoreSelection: false }])
    const ordinary = ctx.loader.resolve(await ctx.loader.create({ name: 'fixture-ordinary', config: { restoreSelection: true } }))
    await ordinary.fiber
    assert.deepEqual(ordinary.options.config, { restoreSelection: true })
  } finally { await ctx.fiber.dispose() }
})

test('initial and later consumers start once in the facade realm while ordinary entries retain the owner', async () => {
  const original = { kind: 'original' }, facade = { kind: 'facade' }
  const started: Array<{ name: string; sessions: unknown; config: unknown }> = [], stopped: string[] = []
  const ctx = await graph(original, name => ({ inject: ['sessions'], apply(owner: Context, config: unknown) {
    started.push({ name, sessions: owner.sessions, config })
    return () => { stopped.push(name) }
  } }))
  try {
    const id = await ctx.loader.create({ name: sessionConsumer, isolate: { quota: 'existing-quota' }, config: { marker: 7 } })
    const consumer = ctx.loader.resolve(id)
    assert.deepEqual(consumer.options.isolate, { quota: 'existing-quota', sessions: SOURCE_SESSIONS_REALM })
    assert.equal(started.length, 0)
    const ordinaryId = await ctx.loader.create({ name: 'fixture-ordinary' })
    await ctx.loader.resolve(ordinaryId).fiber
    assert.equal(started[0]?.sessions, original)
    assert.equal(ctx.sessions, original)

    await provideFacade(ctx, consumer.context[Context.isolate].sessions!, facade)
    await consumer.fiber
    assert.deepEqual(started.filter(item => item.name === sessionConsumer), [{ name: sessionConsumer, sessions: facade, config: { marker: 7 } }])
    assert.deepEqual(stopped, [])

    const laterId = await ctx.loader.create({ name: chatConsumer })
    const later = ctx.loader.resolve(laterId)
    await later.fiber
    assert.equal(later.context[Context.isolate].sessions, consumer.context[Context.isolate].sessions)
    assert.equal(started.filter(item => item.name === chatConsumer).length, 1)
    assert.equal(started.at(-1)?.sessions, facade)
    assert.deepEqual(stopped, [])
  } finally { await ctx.fiber.dispose() }
})

test('public refresh completes a pending consumer import without activating it against the original sessions', async () => {
  let release!: (value: unknown) => void
  const imported = new Promise<unknown>(resolve => { release = resolve })
  let starts = 0
  const ctx = await graph({ kind: 'original' }, () => imported)
  try {
    const creation = ctx.loader.create({ name: sessionConsumer })
    const entry = [...ctx.loader.entries()][0]!
    assert.equal(entry.options.isolate?.sessions, SOURCE_SESSIONS_REALM)
    assert.equal(entry.context[Context.isolate].sessions, ctx[Context.isolate].sessions, 'unfinished imports still inherit the owner realm')
    const refreshed = entry.refresh()
    release({ inject: ['sessions'], apply() { starts++ } })
    await Promise.all([creation, refreshed])
    assert.equal(starts, 0)
    assert.equal(typeof entry.context[Context.isolate].sessions, 'symbol')
    assert.notEqual(entry.context[Context.isolate].sessions, ctx[Context.isolate].sessions)
    await provideFacade(ctx, entry.context[Context.isolate].sessions!, { kind: 'facade' })
    await entry.fiber
    assert.equal(starts, 1)
  } finally { await ctx.fiber.dispose() }
})

test('the same configuration label creates separate realms and owners for separate Host graphs', async () => {
  const owners = [{ host: 'one' }, { host: 'two' }], facades = [{ source: 'one' }, { source: 'two' }]
  const seen: unknown[][] = [[], []]
  const graphs = await Promise.all(owners.map((owner, index) => graph(owner, () => ({ inject: ['sessions'], apply(ctx: Context) {
    seen[index]!.push(ctx.sessions)
  } }))))
  try {
    const entries = await Promise.all(graphs.map(async ctx => ctx.loader.resolve(await ctx.loader.create({ name: sessionConsumer }))))
    assert.notEqual(entries[0]!.context[Context.isolate].sessions, entries[1]!.context[Context.isolate].sessions)
    await Promise.all(entries.map((entry, index) => provideFacade(graphs[index]!, entry.context[Context.isolate].sessions!, facades[index]!)))
    await Promise.all(entries.map(entry => entry.fiber))
    assert.deepEqual(seen, [[facades[0]], [facades[1]]])
    assert.equal(graphs[0]!.sessions, owners[0]); assert.equal(graphs[1]!.sessions, owners[1])
    await graphs[0]!.fiber.dispose()
    assert.equal(entries[1]!.fiber!.ctx.sessions, facades[1])
  } finally { await Promise.all(graphs.map(ctx => ctx.fiber.dispose())) }
})

test('initial navigation waits for the same facade as Workspace without hiding the root Session owner', async () => {
  const id = 'hapi-codex-composition-fixture' as SessionId
  let originalReads = 0, facadeReads = 0, ready = 0
  const original = { list: { getSnapshot() { originalReads++; return { byId: {} } } }, refresh() { throw new Error('Navigation used the original owner catalog') } }
  const facade = { list: { getSnapshot() { facadeReads++; return { byId: { [id]: { sessionId: id } } } } }, refresh() { throw new Error('The fixture facade catalog is already ready') } }
  const opened: SessionId[] = []
  const ctx = await graph(original, () => ({ inject: ['sessions'], apply(owner: Context) {
    assert.equal(owner.sessions, facade)
    owner.reflect.provide('uiWorkspace', { openSession(target: SessionId) { opened.push(target) } } as Context['uiWorkspace'])
  } }))
  try {
    const navigation = sourceInitialNavigation(ctx, id, new AbortController().signal, () => { ready++ })
    const entry = ctx.loader.resolve(await ctx.loader.create({ name: workspaceConsumer }))
    assert.deepEqual(opened, [])
    ctx.reflect.provide('hapiSourceSessions', facade as unknown as Context['hapiSourceSessions'])
    assert.deepEqual(opened, [])
    await provideFacade(ctx, entry.context[Context.isolate].sessions!, facade)
    await navigation
    assert.deepEqual(opened, [id]); assert.equal(ready, 1)
    assert.equal(originalReads, 0); assert.equal(facadeReads, 1)
    assert.equal(ctx.sessions, original)
  } finally { await ctx.fiber.dispose() }
})

test('shared Host view context resolves the consumer facade and retains the original graph owner', async () => {
  const original = { kind: 'original' }, facade = { kind: 'facade' }, workspace = { kind: 'workspace' }
  const ctx = await graph(original, () => ({ inject: ['sessions'], apply(owner: Context) {
    assert.equal(owner.sessions, facade)
    owner.reflect.provide('uiWorkspace', workspace as unknown as Context['uiWorkspace'])
  } }))
  try {
    const entry = ctx.loader.resolve(await ctx.loader.create({ name: sessionConsumer }))
    const scope = await sourceSessionsContext(ctx)
    await scope.plugin({ apply(owner: Context) { owner.reflect.provide('sessions', facade as unknown as Context['sessions']) } })
    await entry.fiber
    const sharedHost = await sourceSessionsContext(ctx)
    assert.equal(sharedHost.sessions, facade)
    assert.equal(sharedHost.get('sessions'), facade)
    assert.equal(sharedHost.uiWorkspace, workspace)
    assert.equal([...sharedHost.loader.entries()][0]?.options.id, entry.options.id)
    assert.equal(ctx.sessions, original)
    assert.equal(entry.fiber!.ctx.sessions, sharedHost.sessions)
  } finally { await ctx.fiber.dispose() }
})

test('paired ordinary graphs suppress automatic restore while retaining original sessions and explicit navigation', async () => {
  const id = 'hapi-codex-compatibility-fixture' as SessionId
  const original = { list: { getSnapshot() { return { byId: { [id]: { sessionId: id } } } } } }
  const opened: SessionId[] = []
  let ready = 0
  const ctx = new Context()
  try {
    await ctx.plugin(sourceSessionsLoader(Loader, false))
    ctx.reflect.provide('sessions', original as unknown as Context['sessions'])
    ctx.loader.internal = { version: 'client', import: () => ({ inject: ['sessions'], apply(owner: Context) {
      assert.equal(owner.sessions, original)
      owner.reflect.provide('uiWorkspace', { openSession(target: SessionId) { opened.push(target) } } as Context['uiWorkspace'])
    } }) } as unknown as NonNullable<Loader['internal']>
    const navigation = sourceInitialNavigation(ctx, id, new AbortController().signal, () => { ready++ }, false)
    const entry = ctx.loader.resolve(await ctx.loader.create({ name: workspaceConsumer }))
    assert.deepEqual(entry.options.config, { restoreSelection: false })
    await navigation
    assert.deepEqual(opened, [id]); assert.equal(ready, 1)
    assert.equal(entry.options.isolate?.sessions, undefined)
    assert.equal(ctx.sessions, original)
    assert.equal(ctx.get('hapiSourceSessions'), undefined)
  } finally { await ctx.fiber.dispose() }
})


test('exact foreground source preparation reads on real service arrival before unrelated UI activation and hands off one binding', async () => {
  const ctx = new Context(), lifetime = new AbortController()
  let selected = 'hhpi:windows:source:codex:first' as SessionId
  const listeners = new Set<() => void>(), rows: Record<string, { id: SessionId }> = {}
  const reads: string[] = [], retained: string[] = [], released: string[] = []
  const binding = { exact: true }
  const sessions = {
    list: { getSnapshot: () => ({ byId: rows, phase: 'loading' }), subscribe: () => () => {} },
    async resolveSession(id: SessionId) { reads.push(id); rows[id] = { id } },
    retain(id: SessionId) { retained.push(id); return { binding, ready: Promise.resolve(binding), release() { released.push(id) } } },
  }
  const prepared = prepareSourceSession(ctx, { current: () => selected,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } }, lifetime.signal)
  let unblock!: () => void
  const slowUI = ctx.plugin({ async apply() { await new Promise<void>(resolve => { unblock = resolve }) } })
  try {
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(reads, [], 'no source read or substitute service before the real provider')
    const unprovide = ctx.reflect.provide('hhpiSessions', sessions as unknown as Context['hhpiSessions'])
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(reads, [selected]); assert.deepEqual(retained, [selected])
    // An actual Pane has now retained the same provider/binding.
    const pane = sessions.retain(selected)
    assert.equal(pane.binding, binding)
    prepared.release(selected)
    assert.deepEqual(released, [selected]); assert.deepEqual(retained, [selected, selected])
    for (const listener of listeners) listener()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(reads.length, 1, 'catalog updates do not restart a handed-off preparation')
    selected = 'hhpi:windows:source:codex:second' as SessionId
    for (const listener of listeners) listener()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(reads.at(-1), selected); assert.equal(retained.at(-1), selected)
    lifetime.abort()
    assert.equal(released.at(-1), selected)
    unprovide(); pane.release()
  } finally { prepared.dispose(); unblock(); await slowUI; await ctx.fiber.dispose() }
})

test('shared Host starts on the current explicit source when the selection changes during opening', async () => {
  const first = 'hhpi:host:src:codex:first' as SessionId
  const next = 'hhpi:host:src:codex:next' as SessionId
  let selected: SessionId | undefined = first
  const resolving = Promise.withResolvers<void>()
  const listeners = new Set<() => void>()
  const sideload = new Set<() => void>()
  const opened: SessionId[] = []
  const ctx = new Context()
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: { [next]: {} } }),
      subscribe(notify: () => void) { sideload.add(notify); return () => { sideload.delete(notify) } },
    },
    async resolveSession(_id: SessionId, signal: AbortSignal) {
      resolving.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    },
  }
  ctx.reflect.provide('hapiSourceSessions', sessions as unknown as Context['hapiSourceSessions'])
  ctx.reflect.provide('uiWorkspace', { openSession(id: SessionId) { opened.push(id) } } as Context['uiWorkspace'])
  let onRestore: SessionId[] | undefined
  try {
    const navigation = sourceInitialNavigation(ctx, {
      current: () => selected,
      subscribe(notify) { listeners.add(notify); return () => { listeners.delete(notify) } },
    }, new AbortController().signal, () => { onRestore = [...opened] })
    await resolving.promise
    assert.equal(onRestore, undefined)
    selected = next
    for (const notify of listeners) notify()
    await navigation
    assert.deepEqual(onRestore, [next])
    assert.equal(listeners.size, 0)
    assert.equal(sideload.size, 0)
  } finally { await ctx.fiber.dispose() }
})

test('shared Host with no foreground source hands control back to the default Workspace without selecting a session', async () => {
  const ctx = new Context()
  const opened: SessionId[] = []
  ctx.reflect.provide('hapiSourceSessions', {} as Context['hapiSourceSessions'])
  ctx.reflect.provide('uiWorkspace', { openSession(id: SessionId) { opened.push(id) } } as Context['uiWorkspace'])
  let restored = false
  try {
    await sourceInitialNavigation(ctx, { current: () => undefined, subscribe: () => () => {} },
      new AbortController().signal, () => { restored = true })
    assert.equal(restored, true)
    assert.deepEqual(opened, [])
  } finally { await ctx.fiber.dispose() }
})

test('tool, forge, quotes, stats, agent-team and session-inspector consumers join the facade sessions realm', async () => {
  const original = { kind: 'original' }, facade = { kind: 'facade' }
  const seen = new Map<string, unknown>()
  const targets = [
    '@deepseek-ai/dsh-client-ui-tool',
    '@deepseek-ai/dsh-experimental-client-ui-forge',
    '@deepseek-ai/dsh-message-quotes',
    '@deepseek-ai/dsh-experimental-client-ui-agent-team',
    '@deepseek-ai/dsh-experimental-client-ui-stats',
    '@deepseek-ai/dsh-experimental-session-inspector',
  ]
  const ctx = await graph(original, name => ({ inject: ['sessions'], apply(owner: Context) {
    seen.set(name, owner.sessions)
  } }))
  try {
    const entries = await Promise.all(targets.map(async name => ctx.loader.resolve(await ctx.loader.create({ name }))))
    for (const entry of entries) {
      assert.equal(entry.options.isolate?.sessions, SOURCE_SESSIONS_REALM)
    }
    await provideFacade(ctx, entries[0]!.context[Context.isolate].sessions!, facade)
    await Promise.all(entries.map(entry => entry.fiber))
    for (const name of targets) {
      assert.equal(seen.get(name), facade, `${name} should receive the facade sessions service`)
    }
  } finally { await ctx.fiber.dispose() }
})
