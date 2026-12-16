import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { installWebAgentFunctions, type DshWebAgentFunctions } from '../src/client/agent-functions.ts'
import { publishPaneMountedChat } from '../src/client/mounted-chat-control.ts'

test('Web AgentFunctions & W3C WebMCP integration registers tools, executes Must-6 primitives, and cleans up', async () => {
    const registeredTools = new Map<string, { execute: (input: Record<string, unknown>) => Promise<unknown> }>()
    const unregistered: string[] = []
    const fakeModelContext = {
        registerTool(tool: { name: string; execute: (input: Record<string, unknown>) => Promise<unknown> }) {
            registeredTools.set(tool.name, tool)
        },
        unregisterTool(name: string) {
            unregistered.push(name)
            registeredTools.delete(name)
        },
    }
    Object.defineProperty(globalThis, 'navigator', {
        value: { modelContext: fakeModelContext },
        configurable: true,
        writable: true,
    })

    let draftText = ''
    const submitted: Array<{ mode?: string; source?: string; text: string }> = []
    const cancelled: string[] = []
    let loadOlderCalls = 0
    let toLatestCalls = 0

    const fakeSessionInput = {
        setDraft(text: string) { draftText = text },
        submit(mode?: string, source?: string) { submitted.push({ mode, source, text: draftText }); draftText = '' },
        focus() {},
        state: {
            getSnapshot: () => ({ draft: draftText, phase: 'plain' as const, attachmentIds: [], draftRev: 1, occurrences: [], queue: [] }),
            subscribe: () => () => {},
        },
    }

    const sessionId = 'hhpi:eb3551ef:win-codex:codex:01a1f1c6'
    const pendingSubmissions = [{ placement: 'transcript' }, { placement: 'queued' }]
    const fakeBinding = {
        ctx: {
            get: (key: string) => key === 'conversation' ? { input: { for: () => fakeSessionInput } } : undefined,
        },
        session: {
            getSnapshot: () => ({ running: true, pendingSubmissions }),
            prompt: async () => ({ ok: true }),
            cancel: async () => { cancelled.push(sessionId); return { ok: true } },
        },
    }

    const paneEl = {
        dataset: {} as Record<string, string | undefined>,
        closest(selector: string) {
            return selector.includes('data-hapi-mounted-chat') ? paneEl : null
        },
    }
    publishPaneMountedChat(paneEl, {
        version: 1,
        read: () => ({ revision: 1 + loadOlderCalls, anchor: null, following: loadOlderCalls === 0, hasOlder: loadOlderCalls < 2, busy: false }),
        subscribe: () => () => {},
        loadOlder: async () => { loadOlderCalls += 1 },
        reveal: async () => {},
        toLatest: async () => { toLatestCalls += 1 },
    }, true)

    Object.defineProperty(globalThis, 'CSS', {
        value: { escape: (s: string) => s },
        configurable: true,
        writable: true,
    })
    Object.defineProperty(globalThis, 'document', {
        value: {
            modelContext: fakeModelContext,
            querySelector: (sel: string) => sel.includes('pane-1') ? paneEl : null,
        },
        configurable: true,
        writable: true,
    })

    const opened: Array<{ id: string; beside?: string }> = []
    const deleted: string[] = []
    const fakeController = {
        getSnapshot: () => ({
            layout: {
                activeWindowId: 'win-1',
                focused: { 'win-1': 'pane-1' },
                zoomed: {},
                windows: [{
                    id: 'win-1',
                    name: 'Main',
                    root: { type: 'pane' as const, id: 'pane-1', resource: { kind: 'chat' as const, sessionId } },
                }],
            },
            catalog: {
                phase: 'ready' as const,
                ids: [sessionId],
                byId: {
                    [sessionId]: {
                        id: sessionId,
                        sourceSessionId: sessionId,
                        title: 'Large Paper Session',
                        displayTitle: 'Large Paper Session',
                        hostId: 'local',
                        hostLabel: 'Linux Host',
                        hostOnline: true,
                        cwd: '/mnt/cache/src',
                        updatedAt: 1700000000000,
                        running: true,
                        archived: false,
                        pinned: true,
                        projectionValues: {},
                    },
                },
            },
            leases: new Map([
                ['pane-1', {
                    hostId: 'local',
                    sessionId,
                    status: 'ready' as const,
                    reference: {
                        sessionId,
                        binding: fakeBinding,
                        ready: Promise.resolve(fakeBinding),
                        release() {},
                        [Symbol.dispose]() {},
                    },
                }],
            ]),
            machines: [{ id: 'eb3551ef', label: 'Win Desktop', online: true }],
        }),
        subscribe: () => () => {},
        sidebar: { isUnread: () => false },
        openSession: (id: string, beside?: string) => { opened.push({ id, beside }) },
        availableHosts: () => [],
        host: () => ({
            id: 'local',
            sourceActions: { delete: async (id: string) => { deleted.push(id) } },
            navigation: {},
        }),
    }

    const fakeCtx = {
        conversation: { input: { for: () => fakeSessionInput } },
    }

    const dispose = installWebAgentFunctions(fakeCtx as never, fakeController as never)
    const fns = (globalThis as unknown as { dshAgentFunctions?: DshWebAgentFunctions }).dshAgentFunctions!
    assert.ok(fns)
    assert.equal(fns.getTools().length, 15)
    const awaitStateProps = (fns.getTools()[1]!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
    assert.ok('minConfirmedQueueCount' in awaitStateProps)
    assert.ok('maxConfirmedQueueCount' in awaitStateProps)
    assert.ok('steerButtonEnabled' in awaitStateProps)
    assert.equal(registeredTools.has('awaitBootstrap'), true)
    assert.equal(registeredTools.has('awaitState'), true)
    assert.equal(registeredTools.has('sendMessage'), true)
    assert.equal(registeredTools.has('steerTurn'), true)
    assert.equal(registeredTools.has('createTurnGate'), true)

    const boot = await fns.awaitBootstrap()
    assert.equal(boot.ok, true)
    assert.equal(boot.frameCommitted, true)

    const state = await fns.getState()
    assert.equal(state.sessionId, sessionId)
    assert.equal(state.running, true)
    assert.equal(state.queueCount, 1, 'a user message awaiting body publication is not another queued input')
    pendingSubmissions.pop()
    assert.equal((await fns.getState()).queueCount, 0)

    const waited = await fns.awaitState({ running: true })
    assert.equal(waited.ok, true)
    assert.equal(waited.frameCommitted, true)

    const listed = await registeredTools.get('listSessions')!.execute({ engine: 'codex' }) as { total: number }
    assert.equal(listed.total, 1)

    await fns.openSession({ sessionId: '01a1f1c6' })
    assert.equal(opened[0]?.id, sessionId)

    const scrolled = await fns.scrollHistory({ direction: 'older', pages: 2 })
    assert.equal(scrolled.pagesLoaded, 2)
    assert.equal(loadOlderCalls, 2)

    await fns.scrollHistory({ direction: 'latest' })
    assert.equal(toLatestCalls, 1)

    await fns.sendMessage({ text: 'plain send' })
    assert.deepEqual(submitted.at(-1), { mode: undefined, source: 'click', text: 'plain send' })

    await fns.enqueueMessage({ text: 'queued follow-up' })
    assert.deepEqual(submitted.at(-1), { mode: 'queue', source: 'click', text: 'queued follow-up' })

    await fns.steerTurn({ text: 'steer right now' })
    assert.deepEqual(submitted.at(-1), { mode: 'steer', source: 'click', text: 'steer right now' })

    await fns.cancelTurn()
    assert.deepEqual(cancelled, [sessionId])

    await fns.deleteSession({ sessionId: '01a1f1c6' })
    assert.deepEqual(deleted, [sessionId])

    dispose()
    assert.equal((globalThis as unknown as { dshAgentFunctions?: unknown }).dshAgentFunctions, undefined)
    assert.ok(unregistered.length >= 10)
})

test('agent-functions deleteSession preserves panes on failure and createSession supports engine=dsh', async () => {
    const sessionId = 'dsh-live-1'
    let closedPanes = 0
    const createdCalls: Array<{ hostId: string; cwd: string; requestedId: string }> = []
    let deleteShouldFail = true
    const fakeBinding = {
        ctx: { get: () => undefined },
        session: { getSnapshot: () => ({ running: false, pendingSubmissions: [] }) },
    }
    const fakeController = {
        getSnapshot: () => ({
            layout: {
                activeWindowId: 'win-1',
                focused: { 'win-1': 'pane-1' },
                zoomed: {},
                windows: [{
                    id: 'win-1',
                    name: 'Main',
                    root: { type: 'pane' as const, id: 'pane-1', resource: { kind: 'chat' as const, sessionId } },
                }],
            },
            catalog: {
                phase: 'ready' as const,
                ids: [sessionId],
                byId: {
                    [sessionId]: {
                        id: sessionId,
                        sourceSessionId: sessionId,
                        title: 'DSH Session',
                        displayTitle: 'DSH Session',
                        hostId: 'local',
                        hostLabel: 'DSH',
                        hostOnline: true,
                        cwd: '/repo',
                        updatedAt: 1700000000000,
                        running: false,
                        archived: false,
                        pinned: false,
                        projectionValues: {},
                    },
                },
            },
            leases: new Map([
                ['pane-1', {
                    hostId: 'local',
                    sessionId,
                    status: 'ready' as const,
                    reference: { sessionId, binding: fakeBinding, ready: Promise.resolve(fakeBinding), release() {}, [Symbol.dispose]() {} },
                }],
            ]),
            machines: [{ id: 'local', label: 'DSH', online: true }],
        }),
        subscribe: () => () => {},
        sidebar: { isUnread: () => false },
        store: { closePane: () => { closedPanes += 1 }, focus: () => {} },
        openSession: () => {},
        availableHosts: () => [{ id: 'local', label: 'DSH' }],
        host: (id: string) => id === 'local' ? { id: 'local', label: 'DSH', navigation: {} } : undefined,
        createSession: async (hostId: string, cwd: string, requestedId: string) => {
            createdCalls.push({ hostId, cwd, requestedId })
            return requestedId
        },
        sessionAction: async () => {
            if (deleteShouldFail) throw new Error('Delete failed')
        },
    }
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', { value: {}, configurable: true, writable: true })
    const dispose = installWebAgentFunctions({} as never, fakeController as never)
    try {
        const fns = (globalThis as unknown as { dshAgentFunctions?: DshWebAgentFunctions }).dshAgentFunctions!
        await assert.rejects(() => fns.deleteSession({ sessionId }), /Delete failed/)
        assert.equal(closedPanes, 0, 'pane must not close when delete fails')

        deleteShouldFail = false
        await fns.deleteSession({ sessionId })
        assert.equal(closedPanes, 1, 'pane closes only after delete succeeds')

        const created = await fns.createSession({ engine: 'dsh', cwd: '/repo' })
        assert.equal(created.ok, true)
        assert.equal(created.engine, 'dsh')
        assert.equal(created.hostId, 'local')
        assert.equal(created.cwd, '/repo')
        assert.equal(createdCalls.length, 1)
        assert.equal(createdCalls[0]?.cwd, '/repo')
    } finally {
        dispose()
        if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc)
        else Reflect.deleteProperty(globalThis, 'document')
    }
})

test('queue drain waits for idle before measuring the pane and refreshes accessibility stamps only after a mutation', async t => {
    const require = createRequire(import.meta.url)
    const { JSDOM } = require('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }
    const dom = new JSDOM('<main data-pane-id="p"><div data-slot="conversation.chat.flow">answer</div><button data-agent-id="dsh.web.composer.stop"></button></main>')
    const doc = dom.window.document
    const priorDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true })
    const priorObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
    Object.defineProperty(globalThis, 'MutationObserver', { value: dom.window.MutationObserver, configurable: true })
    t.after(() => {
        if (priorDocument) Object.defineProperty(globalThis, 'document', priorDocument)
        else Reflect.deleteProperty(globalThis, 'document')
        if (priorObserver) Object.defineProperty(globalThis, 'MutationObserver', priorObserver)
        else Reflect.deleteProperty(globalThis, 'MutationObserver')
        dom.window.close()
    })
    let running = true
    let push = () => {}
    const binding = { ctx: {}, session: { getSnapshot: () => ({ running }) } }
    const controller = {
        subscribe(notify: () => void) { push = notify; return () => {} },
        getSnapshot: () => ({
            catalog: { ids: ['s'], byId: { s: { id: 's', engine: 'codex', sourceSessionId: 's' } } },
            layout: { activeWindowId: 'w', focused: { w: 'p' }, windows: [{ id: 'w', root: { type: 'pane', id: 'p', resource: { kind: 'chat', sessionId: 's' } } }] },
            leases: new Map([['p', { reference: { binding } }]]),
            machines: [],
        }),
    }
    const dispose = installWebAgentFunctions({} as never, controller as never)
    t.after(dispose)
    const api = (globalThis as typeof globalThis & { dshAgentFunctions: DshWebAgentFunctions }).dshAgentFunctions
    const scans = t.mock.method(doc, 'querySelectorAll')
    const measure = t.mock.method(doc.querySelector('button')!, 'getBoundingClientRect')
    const wait = api.awaitState({ sessionId: 's', running: false, flowIncludes: 'answer', timeoutMs: 1000 })
    push(); push()
    assert.equal(measure.mock.callCount(), 0)
    assert.equal(scans.mock.callCount(), 0)
    running = false
    push()
    assert.equal((await wait).running, false)
    assert.ok(measure.mock.callCount() > 0)

    const newFlow = doc.createElement('div')
    doc.body.append(newFlow)
    await api.getState()
    assert.equal(newFlow.getAttribute('role'), null)
    newFlow.setAttribute('data-slot', 'conversation.chat.flow')
    await api.getState()
    assert.equal(newFlow.getAttribute('role'), 'log')
    const afterMutation = scans.mock.callCount()
    assert.ok(afterMutation > 0)
    await api.getState()
    assert.equal(scans.mock.callCount(), afterMutation)
})
