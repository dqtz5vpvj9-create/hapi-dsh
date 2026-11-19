/**
 * Restore and error-state classifiers with explicit catalog fakes. These tests
 * prove the decision logic only; they do not claim coverage of a real Host,
 * Hub or Runner.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../src/client/locales.ts'
import { PaneOpenError } from '../src/client/pane-open-error.tsx'
import type { SessionBinding, SessionListState, SessionReference, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceState } from '../src/client/model.ts'
import { panes, parseWorkspaceState } from '../src/client/model.ts'
import {
    bindingFailureState, displaySessionBaseId, displaySessionRevision, invalidPaneAddressState, isSourceDisplaySessionId,
    paneOpenState, waitForCatalogSession, type PaneOpenContext,
} from '../src/client/catalog-readiness.ts'
import { WorkspaceController, type WorkspaceOptions } from '../src/client/controller.ts'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { bindSourceAliases, legacyPaneReference } from '../src/workspace/legacy.ts'

const HASH_A = '0123456789abcdef0123456789abcdef'
const HASH_B = 'fedcba9876543210fedcba9876543210'

function context(patch: Partial<PaneOpenContext> = {}): PaneOpenContext {
    return { kind: 'display', label: 'Lab', hostId: 'local', sessionId: 'display', currentHubId: 'hub',
        sourcePhase: 'ready', localPhase: 'ready', hostRegistered: true, hostOnline: true, settled: true, ...patch }
}

test('display session generation helpers only treat a revision suffix as a generation', () => {
    assert.equal(isSourceDisplaySessionId(`hapi-observed-${HASH_A}`), true)
    assert.equal(isSourceDisplaySessionId(`hapi-codex-${HASH_A}-r3`), true)
    assert.equal(isSourceDisplaySessionId('hapi-observed-not-a-hash'), false)
    assert.equal(displaySessionBaseId(`hapi-observed-${HASH_A}-r12`), `hapi-observed-${HASH_A}`)
    assert.equal(displaySessionRevision(`hapi-observed-${HASH_A}-r12`), 12)
    assert.equal(displaySessionRevision(`hapi-observed-${HASH_A}`), undefined)
})

test('a busy catalog is transient, never a reported missing session', () => {
    for (const state of [
        paneOpenState(context({ localPhase: 'pending' })),
        paneOpenState(context({ settled: false })),
        paneOpenState(context({ kind: 'source', sourceSessionId: 's', sourcePhase: 'pending' })),
    ]) {
        assert.equal(state.reason, 'catalog-loading')
        assert.equal(state.transient, true)
        assert.match(state.message, /still loading/i)
        assert.match(state.nextStep, /automatically/i)
    }
    const ordinary = paneOpenState(context({ kind: 'display', sourcePhase: 'unavailable' }))
    assert.notEqual(ordinary.reason, 'source-offline', 'an ordinary DSH session never depends on the HAPI Hub')
    assert.equal(ordinary.reason, 'session-not-listed')
})

test('source offline keeps the pane waiting and says execution is not interrupted', () => {
    const state = paneOpenState(context({ kind: 'source', sourceSessionId: 'orig', sourcePhase: 'unavailable', machineLabel: 'Laptop' }))
    assert.equal(state.reason, 'source-offline')
    assert.equal(state.transient, true)
    assert.match(state.message, /Laptop/)
    assert.match(state.message, /unreachable/i)
    assert.match(state.nextStep, /reopens by itself/i)
    assert.doesNotMatch(state.message, /source=/)
})

test('offline and unregistered Hosts are distinguished from a missing session', () => {
    const offline = paneOpenState(context({ label: 'Lab machine', hostOnline: false }))
    assert.equal(offline.reason, 'host-offline')
    assert.equal(offline.transient, true)
    assert.match(offline.message, /Lab machine is offline/)
    const unregistered = paneOpenState(context({ label: '', hostRegistered: false, hostId: 'hapi-remote:x:y' }))
    assert.equal(unregistered.reason, 'host-offline')
    assert.match(unregistered.message, /machine that owns this pane/)
    assert.doesNotMatch(unregistered.message, /hapi-remote/)
})

test('a calm catalog turns an absence into a specific cause and a next step', () => {
    const archived = paneOpenState(context({ archived: true }))
    assert.equal(archived.reason, 'session-archived')
    assert.equal(archived.transient, false)
    assert.equal(archived.retryable, true)
    assert.match(archived.nextStep, /unarchive/i)

    const archivedSource = paneOpenState(context({ kind: 'source', sourceSessionId: 'orig', sourceLifecycle: 'archived' }))
    assert.equal(archivedSource.reason, 'source-archived')
    assert.match(archivedSource.message, /original HAPI session is archived/i)

    const deleted = paneOpenState(context({ kind: 'source', sourceSessionId: 'orig', savedHubId: 'old-hub', currentHubId: 'new-hub' }))
    assert.equal(deleted.reason, 'source-hub-changed')
    assert.equal(deleted.transient, false)
    assert.match(deleted.message, /no longer listed/i)
    assert.match(deleted.message, /different HAPI Hub identity/)
    assert.doesNotMatch(deleted.message, /old-hub|new-hub/)
    assert.match(deleted.detail, /savedHub=old-hub/)
    assert.match(deleted.nextStep, /sidebar/i)

    const unlisted = paneOpenState(context({ sessionId: 'ordinary-display' }))
    assert.equal(unlisted.reason, 'session-not-listed')
    assert.match(unlisted.nextStep, /sidebar/i)
})

test('binding, permission and address failures retain their specific reason and diagnostics', () => {
    const denied = bindingFailureState({ ...context({ kind: 'source', sourceSessionId: 'orig' }), error: '403 Forbidden: unauthorized session' })
    assert.equal(denied.reason, 'binding-denied')
    assert.equal(denied.retryable, true)
    assert.match(denied.message, /403 Forbidden/)
    assert.match(denied.detail, /403 Forbidden/)
    const failed = bindingFailureState({ ...context({}), error: 'transport closed while attaching' })
    assert.equal(failed.reason, 'binding-failed')
    assert.equal(failed.message, 'transport closed while attaching')
    assert.match(failed.detail, /transport closed/)
    const invalid = invalidPaneAddressState('hapi-remote:bad%encoding:source', new Error('URI malformed'))
    assert.equal(invalid.reason, 'address-invalid')
    assert.equal(invalid.retryable, false)
    assert.match(invalid.nextStep, /Close the pane/)
})

test('the failed pane shows the specific backend explanation and keeps routing diagnostics inside the disclosure', () => {
    const state = bindingFailureState(context({ error: 'transport closed while attaching' }))
    const lease = { hostId: 'local', sessionId: 'display', status: 'failed' as const, reason: state.reason, causeMessage: state.causeMessage,
        error: `${state.message} ${state.nextStep}`, detail: state.detail }
    const render = (language: string) => renderToStaticMarkup(createElement(PaneOpenError, {
        lease, language, t: key => (language.startsWith('zh') ? zh : en)[key], retry: () => {},
    }))
    for (const language of ['zh', 'zh-CN', 'zh-Hans']) {
        const html = render(language)
        assert.match(html, /<p>transport closed while attaching<\/p>/)
        assert.match(html, /<button[^>]*>重试<\/button>/)
        assert.equal(html.match(/<button\b/g)?.length, 1)
        assert.match(html, /<details><summary>技术详情<\/summary><pre>[^<]*transport closed while attaching<\/pre><\/details>/)
        assert.doesNotMatch(html, /The Host could not attach|导出已保存的引用/)
    }
    assert.ok(render('en').includes(state.message))
})

test('the Chinese error screen gives the action for the specific pane failure', () => {
    for (const [state, action] of [
        [invalidPaneAddressState('invalid', new Error('URI malformed')), '会话地址无效'],
        [bindingFailureState(context({ error: '403 Forbidden' })), '403 Forbidden'],
        [paneOpenState(context({ archived: true })), '请先取消归档'],
    ] as const) {
        const html = renderToStaticMarkup(createElement(PaneOpenError, {
            lease: { hostId: 'local', sessionId: 'display', status: 'failed', ...state, error: state.message },
            language: 'zh-CN', t: key => zh[key], retry: () => {},
        }))
        assert.ok(html.includes(action))
        if (state.retryable === false) assert.doesNotMatch(html, /<button/)
        if (!state.causeMessage) assert.ok(!html.includes(state.message))
    }
})

test('an exhausted catalog wait names the retry path instead of exposing an internal id', async () => {
    const id = 'hapi-observed-x' as SessionId
    const list = { getSnapshot: () => ({ ids: [], byId: {}, phase: 'pending', projectionsBySession: {} }) as SessionListState,
        subscribe: () => () => {} }
    await assert.rejects(waitForCatalogSession({ list, async refresh() {} }, id, new AbortController().signal, { timeoutMs: 5, retryMs: 1 }),
        (error: unknown) => error instanceof Error && error.name === 'SessionCatalogTimeout'
            && /Retry after the source finishes connecting/.test(error.message) && !/hapi-observed-x/.test(error.message))
})

function fixture() {
    const listeners = new Set<() => void>()
    const refs: Array<SessionReference & { source: string; released: boolean }> = []
    let snapshot: SessionListState = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
    const publish = (): void => { for (const listener of [...listeners]) listener() }
    const project = (id: string, projectionValues: SessionSummary['projectionValues']): void => {
        const row = snapshot.byId[id as SessionId]
        if (!row) throw new Error('Missing fake row')
        snapshot = { ...snapshot, byId: { ...snapshot.byId, [id]: { ...row, projectionValues } as SessionSummary } }
        publish()
    }
    const add = (id: string, projectionValues?: SessionSummary['projectionValues']): void => {
        snapshot = { ...snapshot, ids: [...new Set([...snapshot.ids, id as SessionId])], byId: { ...snapshot.byId,
            [id]: { id: id as SessionId, displayTitle: id, running: false, blank: false, updatedAt: 1, retainedBy: {},
                ...(projectionValues ? { projectionValues } : {}) },
        } }
        publish()
    }
    const sessions: WorkspaceOptions['sessions'] = {
        list: { getSnapshot: () => snapshot, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } } },
        retain(target, options) {
            const id = typeof target === 'string' ? target : target.childSessionId
            const binding = { sessionId: id, session: { rename: async () => ({ ok: true, value: undefined }) } } as unknown as SessionBinding
            const reference: SessionReference & { source: string; released: boolean } = {
                sessionId: id, binding, ready: Promise.resolve(binding), source: options.source, released: false,
                release() { reference.released = true },
                [Symbol.dispose]() { reference.release() },
            }
            refs.push(reference)
            return reference
        },
        async using(target, options, operation) {
            const reference = sessions.retain(target, options)
            try { return await operation(reference) } finally { reference.release() }
        },
        refresh: async () => { publish() },
        create: async request => (request?.sessionId ?? 'created') as SessionId,
        search: async () => ({ ok: true, value: { items: [], hasMore: false } }),
    }
    const navigation: WorkspaceOptions['navigation'] = {
        openSession: () => {},
        startSession: () => {},
        archiveSession: async () => {},
        unarchiveSession: async () => {},
        pinSession: async () => {},
        unpinSession: async () => {},
        forkSession: async id => `${id}-fork` as SessionId,
    }
    const memory = new Map<string, string>()
    const options: WorkspaceOptions = {
        sessions, navigation, storageKey: 'workspace-test',
        storage: { getItem: key => memory.get(key) ?? null, setItem: (key, value) => { memory.set(key, value) } },
        nextId: (() => { let sequence = 0; return () => `test-${++sequence}` })(),
    }
    return { sessions, options, refs, add, project, memory, publish }
}

const savedLayout = (resource: Record<string, unknown>): WorkspaceState => parseWorkspaceState({
    schemaVersion: 1, revision: 1,
    windows: [{ id: 'w1', name: 'W1', autoName: true, root: { type: 'pane', id: 'p1', resource } }],
    activeWindowId: 'w1', focused: { w1: 'p1' }, zoomed: {},
})
const savedChat = (resource: Record<string, unknown>): string => JSON.stringify(savedLayout(resource))
const wait = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })
const focusedResource = (controller: WorkspaceController) => controller.store.focusedPane().resource

test('a restored legacy source never adopts a newer display generation from projection metadata', async () => {
    const source = fixture()
    const oldId = `hapi-observed-${HASH_A}-r1`, nextId = `hapi-observed-${HASH_A}-r2`
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: oldId, sourceSessionId: 'orig-native', sourceHubId: 'hub' }))
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 5 })
    const paneId = panes(controller.store.getSnapshot().windows[0]!.root)[0]!.id
    assert.equal(controller.getSnapshot().leases.get(paneId)!.status, 'failed')
    assert.equal(controller.getSnapshot().leases.get(paneId)!.reason, 'source-not-found')
    source.add(nextId, { hapiObserved: { ownership: 'hapi-runner', hubId: 'hub', hapiSessionId: 'orig-native' } } as never)
    await wait(1)
    const lease = controller.getSnapshot().leases.get(paneId)!
    assert.notEqual(lease.status, 'ready')
    assert.equal(lease.reference, undefined)
    assert.deepEqual(focusedResource(controller), { kind: 'chat', sessionId: oldId, sourceSessionId: 'orig-native', sourceHubId: 'hub' })
    controller.dispose()
})

test('a saved legacy display keeps its exact original reference until a finite alias is installed', async () => {
    const source = fixture()
    const oldId = `hapi-codex-${HASH_B}-r1`, nextId = `hapi-codex-${HASH_B}-r2`
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: oldId }))
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 5 })
    source.add(nextId, { hapi: { engine: 'codex', hubId: 'hub', hapiSessionId: 'native-source' } } as never)
    await wait(1)
    assert.deepEqual(focusedResource(controller), { kind: 'chat', sessionId: oldId })
    assert.equal(source.refs.length, 0)
    controller.dispose()
})

test('a calm missing target reports the typed cause and reopens automatically when the identity appears', async () => {
    const source = fixture()
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: 'gone-display' }))
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 5 })
    const paneId = panes(controller.store.getSnapshot().windows[0]!.root)[0]!.id
    const waiting = controller.getSnapshot().leases.get(paneId)!
    assert.equal(waiting.status, 'opening')
    assert.equal(waiting.reason, 'catalog-loading')
    await wait(40)
    const failed = controller.getSnapshot().leases.get(paneId)!
    assert.equal(failed.status, 'failed')
    assert.equal(failed.reason, 'session-not-listed')
    assert.match(failed.error!, /sidebar/)
    assert.equal(failed.waitingForCatalog, true)
    assert.equal(source.refs.length, 0, 'no guessed retain target')
    source.add('gone-display')
    await wait(1)
    assert.equal(controller.getSnapshot().leases.get(paneId)!.status, 'ready')
    controller.dispose()
})

test('unrelated row updates do not turn a settled missing pane back into loading', async () => {
    const source = fixture()
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: 'missing-display' }))
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 5 })
    const paneId = panes(controller.store.getSnapshot().windows[0]!.root)[0]!.id
    source.add('other-display')
    await wait(40)
    assert.equal(controller.getSnapshot().leases.get(paneId)!.status, 'failed')
    // A title/token/projection update on another row is not catalog progress.
    source.project('other-display', { hapiObserved: { ownership: 'hapi-runner', hubId: 'hub', hapiSessionId: 'other-source' } } as never)
    await wait(5)
    const lease = controller.getSnapshot().leases.get(paneId)!
    assert.equal(lease.status, 'failed')
    assert.equal(lease.reason, 'session-not-listed')
    controller.dispose()
})

test('an unmapped original session keeps its saved reference without adopting newer display rows', async () => {
    const source = fixture()
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: `hapi-observed-${HASH_A}-r1`, sourceSessionId: 'deleted-source', sourceHubId: 'hub' }))
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 5 })
    const paneId = panes(controller.store.getSnapshot().windows[0]!.root)[0]!.id
    await wait(40)
    const failed = controller.getSnapshot().leases.get(paneId)!
    assert.equal(failed.status, 'failed')
    assert.equal(failed.reason, 'source-not-found')
    assert.doesNotMatch(failed.error!, /deleted-source/)
    assert.match(failed.detail!, /source=deleted-source/)
    source.add(`hapi-observed-${HASH_A}-r2`, { hapiObserved: { ownership: 'hapi-runner', hubId: 'hub', hapiSessionId: 'deleted-source' } } as never)
    await wait(1)
    assert.notEqual(controller.getSnapshot().leases.get(paneId)!.status, 'ready')
    assert.equal(source.refs.length, 0)
    controller.dispose()
})

test('a same session id on another Hub is never substituted for the saved source identity', async () => {
    const source = fixture()
    const saved = { kind: 'chat', sessionId: `hapi-observed-${HASH_A}-r1`, sourceSessionId: 'orig-source', sourceHubId: 'old-hub' }
    source.memory.set('workspace-test', savedChat(saved))
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 5 })
    const paneId = panes(controller.store.getSnapshot().windows[0]!.root)[0]!.id
    // The current Hub lists a different session that happens to share the
    // original source id (and even looks like a display generation of it).
    source.add(`hapi-observed-${HASH_A}-r2`, { hapiObserved: { ownership: 'hapi-runner', hubId: 'new-hub', hapiSessionId: 'orig-source' } } as never)
    await wait(40)
    const lease = controller.getSnapshot().leases.get(paneId)!
    assert.equal(lease.status, 'failed')
    assert.equal(lease.reason, 'source-not-found')
    assert.equal(lease.reference, undefined)
    assert.equal(source.refs.length, 0, 'another Hub\'s session must never be retained')
    assert.deepEqual(focusedResource(controller), saved, 'the saved Hub identity and display id stay untouched')
    assert.match(lease.nextStep!, /original/i)
    controller.dispose()
})

test('a saved document target on another Hub is never re-bound or rewritten', async () => {
    const source = fixture()
    const oldDisplay = `hapi-observed-${HASH_A}-r1`
    const saved = { kind: 'document', sessionId: oldDisplay, sourceSessionId: 'orig-source', sourceHubId: 'old-hub',
        document: { kind: 'file', path: '/repo/review.md' },
        target: { type: 'resource', address: sessionFileAddress(oldDisplay, '/repo/review.md') } }
    source.memory.set('workspace-test', savedChat(saved))
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 5 })
    const paneId = panes(controller.store.getSnapshot().windows[0]!.root)[0]!.id
    // The other Hub exposes the same original session id under the next display
    // generation; the restore must not adopt it or rewrite the file target.
    source.add(`hapi-observed-${HASH_A}-r2`, { hapiObserved: { ownership: 'hapi-runner', hubId: 'new-hub', hapiSessionId: 'orig-source' } } as never)
    await wait(40)
    const lease = controller.getSnapshot().leases.get(paneId)!
    assert.equal(lease.status, 'failed')
    assert.equal(lease.reason, 'resource-migration-required')
    assert.equal(source.refs.length, 0)
    assert.deepEqual(focusedResource(controller), saved, 'display id, Hub identity, document and target are untouched')
    controller.dispose()
})

test('an archived display conversation is classified as archived so the user can restore it', async () => {
    const source = fixture()
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: 'archived-display' }))
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 5,
        workspaceState: { getSnapshot: () => ({ archivedSessionIds: ['archived-display'], pinnedSessionIds: [] as string[] }), subscribe: () => () => {} },
    })
    const paneId = panes(controller.store.getSnapshot().windows[0]!.root)[0]!.id
    await wait(40)
    const failed = controller.getSnapshot().leases.get(paneId)!
    assert.equal(failed.status, 'failed')
    assert.equal(failed.reason, 'session-archived')
    assert.match(failed.nextStep!, /unarchive/i)
    controller.dispose()
})

test('saved legacy displays need an explicit offline alias and never choose a newer-looking suffix', () => {
    const display = `hapi-observed-${HASH_A}-r1`, state = savedLayout({ kind: 'chat', sessionId: display })
    assert.equal(bindSourceAliases(state, () => undefined), state)
    assert.deepEqual(legacyPaneReference({ kind: 'chat', sessionId: display }), { kind: 'hapi-display', hostId: 'local', displayId: display })
    const bound = bindSourceAliases(state, reference => {
        assert.deepEqual(reference, { kind: 'hapi-display', hostId: 'local', displayId: display })
        return { kind: 'federated-dsh', hostId: 'original-host', sessionId: 'original-native' }
    })
    const pane = panes(bound.windows[0]!.root)[0]!
    assert.deepEqual(pane.resource, { kind: 'chat', sessionId: 'hapi-remote:original-host:original-native', draftOrigin: { sessionId: display } })
    assert.equal(bindSourceAliases(bound, () => undefined), bound)
})

test('a restored HHPI pane resolves its exact identity despite a settled empty directory', async () => {
    const source = fixture(), pending = Promise.withResolvers<void>()
    const id = 'hhpi:machine:source:codex:saved-thread'
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: id }))
    let reads = 0
    source.sessions.resolveSession = async (target, signal) => { assert.equal(target, id); reads++; await pending.promise; signal.throwIfAborted(); source.add(id) }
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 0 })
    const paneId = controller.store.focusedPane().id
    await Promise.resolve()
    assert.equal(controller.getSnapshot().leases.get(paneId)?.status, 'opening')
    source.publish(); source.publish()
    assert.equal(reads, 1, 'catalog notifications join the same exact-target request')
    pending.resolve(); await wait(0)
    assert.equal(controller.getSnapshot().leases.get(paneId)?.status, 'ready')
    assert.equal(source.refs.length, 1)
    controller.dispose()
})

test('an HHPI source refusal remains visible and only explicit retry starts another resolution', async () => {
    const source = fixture(), id = 'hhpi:machine:source:codex:restricted-thread'
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: id }))
    let reads = 0
    source.sessions.resolveSession = async () => { reads++; if (reads === 1) throw new Error('Source access denied'); source.add(id) }
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 0 })
    await wait(0)
    const paneId = controller.store.focusedPane().id, failed = controller.getSnapshot().leases.get(paneId)
    assert.equal(failed?.reason, 'binding-denied')
    assert.match(failed?.detail ?? '', /Source access denied/)
    source.publish(); assert.equal(reads, 1)
    controller.retryPane(paneId); await wait(0)
    assert.equal(reads, 2); assert.equal(controller.getSnapshot().leases.get(paneId)?.status, 'ready')
    controller.dispose()
})

test('closing the last restored HHPI pane cancels acquisition and ignores a late completion', async () => {
    const source = fixture(), id = 'hhpi:machine:source:codex:closed-thread', pending = Promise.withResolvers<void>()
    source.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: id }))
    let signal: AbortSignal | undefined
    source.sessions.resolveSession = async (_target, abort) => { signal = abort; await pending.promise }
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 0 })
    await Promise.resolve(); assert.ok(signal)
    const paneId = controller.store.focusedPane().id
    controller.store.closePane(paneId)
    assert.equal(signal.aborted, true)
    pending.resolve(); await wait(0)
    assert.equal(controller.getSnapshot().leases.has(paneId), false)
    assert.equal(source.refs.length, 0)
    controller.dispose()
})

test('two restored HHPI panes share resolution until their last reference closes', async () => {
    const source = fixture(), id = 'hhpi:machine:source:codex:shared-thread', pending = Promise.withResolvers<void>()
    const layout = savedLayout({ kind: 'chat', sessionId: id })
    layout.windows[0]!.root = { type: 'split', id: 'split', axis: 'horizontal', weights: [1, 1], children: [
        { type: 'pane', id: 'p1', resource: { kind: 'chat', sessionId: id } },
        { type: 'pane', id: 'p2', resource: { kind: 'chat', sessionId: id } } ] }
    source.memory.set('workspace-test', JSON.stringify(layout))
    let reads = 0, signal: AbortSignal | undefined
    source.sessions.resolveSession = async (_target, abort) => { reads++; signal = abort; await pending.promise; abort.throwIfAborted(); source.add(id) }
    const controller = new WorkspaceController({ ...source.options, catalogSettleMs: 0 })
    await Promise.resolve()
    assert.equal(reads, 1)
    controller.store.closePane('p1'); assert.equal(signal?.aborted, false)
    pending.resolve(); await wait(0)
    assert.equal(controller.getSnapshot().leases.get('p2')?.status, 'ready')
    assert.equal(source.refs.length, 1)
    controller.dispose()
})

test('a replaced Host cancels the old HHPI acquisition and ignores its late failure', async () => {
    const root = fixture(), old = fixture(), next = fixture(), pending = Promise.withResolvers<void>()
    const id = 'hhpi:machine:source:codex:reconnected-thread', resourceId = `hapi-remote:remote:${encodeURIComponent(id)}`
    root.memory.set('workspace-test', savedChat({ kind: 'chat', sessionId: resourceId }))
    let signal: AbortSignal | undefined
    old.sessions.resolveSession = async (_target, abort) => { signal = abort; await pending.promise; throw new Error('Old transport failed') }
    next.sessions.resolveSession = async () => { next.add(id) }
    const controller = new WorkspaceController({ ...root.options, catalogSettleMs: 0 })
    const remove = controller.addHost({ id: 'remote', label: 'Remote', sessions: old.sessions, navigation: old.options.navigation, renderConversation: () => null })
    await Promise.resolve(); assert.ok(signal)
    remove(); assert.equal(signal.aborted, true)
    controller.addHost({ id: 'remote', label: 'Remote', sessions: next.sessions, navigation: next.options.navigation, renderConversation: () => null })
    await wait(0)
    const paneId = controller.store.focusedPane().id
    assert.equal(controller.getSnapshot().leases.get(paneId)?.status, 'ready')
    pending.resolve(); await wait(0)
    assert.equal(controller.getSnapshot().leases.get(paneId)?.status, 'ready')
    assert.equal(old.refs.length, 0); assert.equal(next.refs.length, 1)
    controller.dispose()
})
