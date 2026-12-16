/**
 * Agent-First Web Control Surface: W3C WebMCP (`modelContext.registerTool`) +
 * `window.dshAgentFunctions` + deterministic upstream slot accessibility attributes.
 *
 * Push-Completion Contract (Zero Sleep / Zero External Polling):
 * Every action tool subscribes directly to internal application stores
 * (`WorkspaceController`, `RemoteSourceSession`, `RemoteSourceHistory`,
 * `RemoteNativeQueue`, `sessionInput.state`, `mountedChatControl`, `MutationObserver`)
 * and waits for both business-state convergence AND visual frame commit (`2×rAF`)
 * before resolving with a structured completion receipt.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
    filterSessions,
    parseSessionResourceId,
    sessionLocation,
    sessionResourceId,
    type WorkspaceCatalogRow,
    type WorkspaceController,
} from './controller.ts'
import { panes, type PaneNode } from './model.ts'
import {
    requestOlderThroughMountedChat,
    resolveMountedChatForPane,
    resolveMountedChatLatestForPane,
    subscribePaneMountedChat,
    toLatestThroughMountedChat,
} from './mounted-chat-control.ts'
import { causalTraceRuntime } from './diagnostics/causal-runtime.ts'

export interface AgentFunctionDescriptor {
    readonly name: string
    readonly title: string
    readonly description: string
    readonly inputSchema: Readonly<Record<string, unknown>>
}

interface WebModelContextTool extends AgentFunctionDescriptor {
    execute(input: Record<string, unknown>): Promise<unknown>
}

interface WebModelContext {
    registerTool?(tool: WebModelContextTool): (() => void) | { unregister?: () => void } | void
    unregisterTool?(name: string): void
}

export interface WebAgentSessionItem {
    readonly id: string
    readonly sourceSessionId: string
    readonly title: string
    readonly hostId: string
    readonly hostLabel: string
    readonly hostOnline: boolean
    readonly engine: string
    readonly cwd: string | undefined
    readonly updatedAt: number
    readonly running: boolean
    readonly unread: boolean
    readonly pinned: boolean
    readonly archived: boolean
}

export interface AwaitStateInput {
    paneId?: string
    sessionId?: string
    running?: boolean
    minQueueCount?: number
    maxQueueCount?: number
    minConfirmedQueueCount?: number
    maxConfirmedQueueCount?: number
    steerButtonEnabled?: boolean
    flowIncludes?: string
    dockIncludes?: string
    stopButtonVisible?: boolean
    composerMounted?: boolean
    mountedChatReady?: boolean
    timeoutMs?: number
}

export interface DshWebAgentFunctions {
    readonly version: 1
    getTools(): readonly AgentFunctionDescriptor[]
    executeTool(name: string, input?: Record<string, unknown>): Promise<unknown>
    awaitBootstrap(input?: { timeoutMs?: number; minOnlineMachines?: number; minTotalSessions?: number }): Promise<Record<string, unknown>>
    awaitState(input?: AwaitStateInput): Promise<Record<string, unknown>>
    getState(input?: { paneId?: string }): Promise<Record<string, unknown>>
    listSessions(input?: {
        query?: string
        engine?: string
        machine?: string
        status?: 'all' | 'running' | 'unread'
        limit?: number
    }): Promise<{ total: number; sessions: WebAgentSessionItem[] }>
    openSession(input: {
        sessionId: string
        beside?: 'horizontal' | 'vertical'
        waitReadyMs?: number
    }): Promise<Record<string, unknown>>
    createSession(input?: {
        hostId?: string
        engine?: string
        sourceId?: string
        cwd?: string
        timeoutMs?: number
    }): Promise<Record<string, unknown>>
    deleteSession(input: { sessionId: string; timeoutMs?: number }): Promise<Record<string, unknown>>
    scrollHistory(input?: {
        direction?: 'older' | 'latest'
        pages?: number
        paneId?: string
    }): Promise<Record<string, unknown>>
    sendMessage(input: {
        text: string
        sessionId?: string
        awaitPhase?: 'none' | 'running' | 'settled'
        expectedToken?: string
        timeoutMs?: number
    }): Promise<Record<string, unknown>>
    enqueueMessage(input: {
        text: string
        sessionId?: string
        awaitPhase?: 'none' | 'queued' | 'drained'
        expectedToken?: string
        timeoutMs?: number
    }): Promise<Record<string, unknown>>
    steerTurn(input: {
        text: string
        sessionId?: string
        awaitPhase?: 'none' | 'accepted' | 'settled'
        expectedToken?: string
        timeoutMs?: number
    }): Promise<Record<string, unknown>>
    cancelTurn(input?: { sessionId?: string; timeoutMs?: number }): Promise<Record<string, unknown>>
    createTurnGate(input?: { label?: string }): Promise<Record<string, unknown>>
    awaitGateEntered(input: { gateId: string; timeoutMs?: number }): Promise<Record<string, unknown>>
    releaseTurnGate(input: { gateId: string; output?: string }): Promise<Record<string, unknown>>
    flushTraces(): Promise<Record<string, unknown>>
}

declare global {
    interface Window {
        dshAgentFunctions?: DshWebAgentFunctions
    }
}

const TOOL_DESCRIPTORS: readonly AgentFunctionDescriptor[] = Object.freeze([
    {
        name: 'awaitBootstrap',
        title: 'Await Workspace Bootstrap Ready',
        description: 'Wait via internal store and DOM subscriptions until the workspace catalog, machines, and accessibility roots are mounted and painted.',
        inputSchema: { type: 'object', properties: { timeoutMs: { type: 'number', default: 25000 } } },
    },
    {
        name: 'awaitState',
        title: 'Await Push State & Frame Fence',
        description: 'Subscribe to internal session, queue, history, and DOM stores and resolve with a painted frame receipt the instant target conditions hold.',
        inputSchema: {
            type: 'object',
            properties: {
                paneId: { type: 'string' },
                sessionId: { type: 'string' },
                running: { type: 'boolean' },
                minQueueCount: { type: 'number' },
                maxQueueCount: { type: 'number' },
                minConfirmedQueueCount: { type: 'number' },
                maxConfirmedQueueCount: { type: 'number' },
                steerButtonEnabled: { type: 'boolean' },
                flowIncludes: { type: 'string' },
                dockIncludes: { type: 'string' },
                stopButtonVisible: { type: 'boolean' },
                composerMounted: { type: 'boolean' },
                mountedChatReady: { type: 'boolean' },
                timeoutMs: { type: 'number', default: 30000 },
            },
        },
    },
    {
        name: 'getState',
        title: 'Get Active Workspace State',
        description: 'Return active window, focused pane, open session metadata, draft/queue state, mounted chat pagination state, and connected machines.',
        inputSchema: {
            type: 'object',
            properties: {
                paneId: { type: 'string', description: 'Optional pane ID; defaults to the focused pane.' },
            },
        },
    },
    {
        name: 'listSessions',
        title: 'List Agent Conversations',
        description: 'List and filter conversations across local and remote machines by search query, engine, machine, or running/unread status.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                engine: { type: 'string', description: 'Engine filter such as codex, antigravity, claude, or dsh.' },
                machine: { type: 'string', description: 'Machine ID or host label.' },
                status: { type: 'string', enum: ['all', 'running', 'unread'] },
                limit: { type: 'number', default: 50 },
            },
        },
    },
    {
        name: 'openSession',
        title: 'Open Conversation',
        description: 'Open a conversation by resource ID, sourceSessionId, or unique substring and wait until transcript DOM, pagination control, and frame commit settle.',
        inputSchema: {
            type: 'object',
            required: ['sessionId'],
            properties: {
                sessionId: { type: 'string' },
                beside: { type: 'string', enum: ['horizontal', 'vertical'] },
                waitReadyMs: { type: 'number', default: 15000 },
            },
        },
    },
    {
        name: 'createSession',
        title: 'Create New Conversation',
        description: 'Create and open a new agent conversation and wait until its composer input is mounted and painted.',
        inputSchema: {
            type: 'object',
            properties: {
                hostId: { type: 'string', default: 'local' },
                engine: { type: 'string', description: 'Preferred engine (e.g. codex, antigravity, claude, dsh).' },
                sourceId: { type: 'string' },
                cwd: { type: 'string', description: 'Working directory on the target machine.' },
                timeoutMs: { type: 'number', default: 20000 },
            },
        },
    },
    {
        name: 'deleteSession',
        title: 'Delete Conversation',
        description: 'Permanently delete a conversation by session ID and wait until UI teardown paints.',
        inputSchema: {
            type: 'object',
            required: ['sessionId'],
            properties: {
                sessionId: { type: 'string' },
                timeoutMs: { type: 'number', default: 15000 },
            },
        },
    },
    {
        name: 'scrollHistory',
        title: 'Scroll Conversation History',
        description: 'Load older history pages or jump back to the latest live tail and wait until entries and frame paint commit.',
        inputSchema: {
            type: 'object',
            properties: {
                direction: { type: 'string', enum: ['older', 'latest'], default: 'older' },
                pages: { type: 'number', default: 1 },
                paneId: { type: 'string' },
            },
        },
    },
    {
        name: 'sendMessage',
        title: 'Send Message',
        description: 'Send a prompt and wait via store subscriptions until the requested phase (running/settled) and visual frame commit.',
        inputSchema: {
            type: 'object',
            required: ['text'],
            properties: {
                text: { type: 'string' },
                sessionId: { type: 'string' },
                awaitPhase: { type: 'string', enum: ['none', 'running', 'settled'], default: 'running' },
                expectedToken: { type: 'string' },
                timeoutMs: { type: 'number', default: 30000 },
            },
        },
    },
    {
        name: 'enqueueMessage',
        title: 'Enqueue Next-Turn Message',
        description: 'Queue a follow-up message while busy and wait until queue state and queue dock (or drain completion) commit and paint.',
        inputSchema: {
            type: 'object',
            required: ['text'],
            properties: {
                text: { type: 'string' },
                sessionId: { type: 'string' },
                awaitPhase: { type: 'string', enum: ['none', 'queued', 'drained'], default: 'queued' },
                expectedToken: { type: 'string' },
                timeoutMs: { type: 'number', default: 30000 },
            },
        },
    },
    {
        name: 'steerTurn',
        title: 'Steer Running Turn',
        description: 'Steer the running turn immediately and wait until accepted or settled with painted frame.',
        inputSchema: {
            type: 'object',
            required: ['text'],
            properties: {
                text: { type: 'string' },
                sessionId: { type: 'string' },
                awaitPhase: { type: 'string', enum: ['none', 'accepted', 'settled'], default: 'accepted' },
                expectedToken: { type: 'string' },
                timeoutMs: { type: 'number', default: 45000 },
            },
        },
    },
    {
        name: 'cancelTurn',
        title: 'Cancel Running Turn',
        description: 'Stop the in-flight turn and wait until running becomes false and the UI settles and paints.',
        inputSchema: {
            type: 'object',
            properties: {
                sessionId: { type: 'string' },
                timeoutMs: { type: 'number', default: 25000 },
            },
        },
    },
    {
        name: 'createTurnGate',
        title: 'Create Zero-Sleep Test Turn Gate',
        description: 'Allocate an event-driven server turn gate for deterministic zero-sleep E2E testing.',
        inputSchema: { type: 'object', properties: { label: { type: 'string' } } },
    },
    {
        name: 'awaitGateEntered',
        title: 'Await Test Turn Gate Entry',
        description: 'Block on server push notification until the test turn executes and enters the allocated gate.',
        inputSchema: {
            type: 'object',
            required: ['gateId'],
            properties: { gateId: { type: 'string' }, timeoutMs: { type: 'number', default: 45000 } },
        },
    },
    {
        name: 'releaseTurnGate',
        title: 'Release Test Turn Gate',
        description: 'Immediately release a held test turn gate so the active tool finishes in milliseconds.',
        inputSchema: {
            type: 'object',
            required: ['gateId'],
            properties: { gateId: { type: 'string' }, output: { type: 'string' } },
        },
    },
])

function activePaneOf(controller: WorkspaceController, requestedPaneId?: string): PaneNode | undefined {
    const { layout } = controller.getSnapshot()
    if (requestedPaneId) return layout.windows.flatMap(w => panes(w.root)).find(p => p.id === requestedPaneId)
    const activeWin = layout.windows.find(w => w.id === layout.activeWindowId) ?? layout.windows[0]
    if (!activeWin) return undefined
    const focusedId = layout.focused[activeWin.id]
    return panes(activeWin.root).find(p => p.id === focusedId) ?? panes(activeWin.root)[0]
}

function findMatchingCatalogSessionId(controller: WorkspaceController, rawId: string): string | null {
    const trimmed = rawId.trim()
    const { catalog } = controller.getSnapshot()
    if (catalog.byId[trimmed]) return trimmed
    for (const id of catalog.ids) {
        const row = catalog.byId[id]
        if (!row) continue
        if (row.sourceSessionId === trimmed || id.endsWith(`:${trimmed}`) || row.sourceSessionId.endsWith(`:${trimmed}`) || id.includes(trimmed) || row.sourceSessionId.includes(trimmed)) {
            return id
        }
    }
    return null
}

function resolveCatalogSessionId(controller: WorkspaceController, rawId: string): string {
    return findMatchingCatalogSessionId(controller, rawId) ?? rawId.trim()
}

function awaitVisualFrame(): Promise<void> {
    if (typeof requestAnimationFrame !== 'function') {
        return Promise.resolve()
    }
    return new Promise<void>(resolve => {
        let done = false
        const sig = AbortSignal.timeout(2_000)
        const finish = () => {
            if (done) return
            done = true
            sig.removeEventListener('abort', finish)
            resolve()
        }
        sig.addEventListener('abort', finish, { once: true })
        requestAnimationFrame(() => {
            requestAnimationFrame(finish)
        })
    })
}

type Unsubscribe = () => void
type Subscriber = (notify: () => void) => Unsubscribe | void

function awaitPushCondition<T>(options: {
    read: () => T
    predicate: (value: T) => boolean
    subscribers: readonly Subscriber[]
    label: string
    timeoutMs: number
}): Promise<T> {
    const initial = options.read()
    if (options.predicate(initial)) return Promise.resolve(initial)
    return new Promise<T>((resolve, reject) => {
        let settled = false
        const cleanups: Unsubscribe[] = []
        const sig = AbortSignal.timeout(Math.max(50, options.timeoutMs))
        const cleanup = () => {
            sig.removeEventListener('abort', onTimeout)
            for (const fn of cleanups.splice(0)) {
                try { fn() } catch { /* ignore */ }
            }
        }
        const check = () => {
            if (settled) return
            try {
                const value = options.read()
                if (options.predicate(value)) {
                    settled = true
                    cleanup()
                    resolve(value)
                }
            } catch (err) {
                settled = true
                cleanup()
                reject(err)
            }
        }
        const onTimeout = () => {
            if (settled) return
            settled = true
            cleanup()
            reject(new Error(`Timed out after ${options.timeoutMs}ms waiting for: ${options.label}`))
        }
        sig.addEventListener('abort', onTimeout, { once: true })
        for (const sub of options.subscribers) {
            try {
                const unsub = sub(check)
                if (typeof unsub === 'function') cleanups.push(unsub)
            } catch { /* optional subscriber */ }
        }
        // Re-check once after attaching subscribers so no transition between initial read and subscribe is missed
        check()
    })
}

function subscribeDom(doc: Document | undefined, root?: Node | null): Subscriber {
    return notify => {
        const target = root ?? doc?.body
        if (!target || typeof MutationObserver === 'undefined') return undefined
        const observer = new MutationObserver(notify)
        observer.observe(target, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-label', 'title', 'disabled', 'data-state'] })
        return () => observer.disconnect()
    }
}

async function waitForCatalogMatch(controller: WorkspaceController, rawId: string, timeoutMs = 15_000): Promise<string> {
    const immediate = findMatchingCatalogSessionId(controller, rawId)
    if (immediate) return immediate
    if (rawId.includes(':')) return rawId.trim()
    const matched = await awaitPushCondition({
        read: () => findMatchingCatalogSessionId(controller, rawId),
        predicate: (value): value is string => value !== null,
        subscribers: [notify => controller.subscribe(notify)],
        label: `catalog match for "${rawId}"`,
        timeoutMs,
    })
    return matched!
}

function escapeCssAttr(value: string): string {
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(value)
        : value.replace(/["\\]/g, '\\$&')
}

function finiteOr(value: unknown, fallback: number): number {
    if (value === undefined || value === null || value === '') return fallback
    const n = Number(value)
    return Number.isFinite(n) ? n : fallback
}

function findPaneElement(doc: Document | undefined, paneId: string): HTMLElement | null {
    if (!doc) return null
    return doc.querySelector<HTMLElement>(`[data-pane-id="${escapeCssAttr(paneId)}"]`)
}

function findMountedChatLookupTarget(paneEl: HTMLElement | null): HTMLElement | null {
    if (!paneEl) return null
    if (typeof paneEl.querySelector === 'function') {
        const inner = paneEl.querySelector<HTMLElement>('[data-hapi-mounted-chat]')
        if (inner) return inner
    }
    return paneEl
}

function stampUpstreamAccessibility(root: ParentNode): void {
    if (typeof root.querySelectorAll !== 'function') return
    for (const flow of root.querySelectorAll<HTMLElement>('[data-slot="conversation.chat.flow"]')) {
        if (!flow.hasAttribute('data-agent-id')) flow.setAttribute('data-agent-id', 'dsh.web.chat.flow')
        if (!flow.hasAttribute('role')) flow.setAttribute('role', 'log')
    }
    for (const dock of root.querySelectorAll<HTMLElement>('[data-slot="conversation.input.dock"]')) {
        if (!dock.hasAttribute('data-agent-id')) dock.setAttribute('data-agent-id', 'dsh.web.queue.dock')
        const queueDock = dock.querySelector<HTMLElement>('[data-queue-dock]') ?? dock
        for (const li of queueDock.querySelectorAll<HTMLElement>('ul > li')) {
            if (li.hasAttribute('data-submission-echo')) {
                if (li.getAttribute('data-agent-id') !== 'dsh.web.queue.pending') li.setAttribute('data-agent-id', 'dsh.web.queue.pending')
                continue
            }
            if (li.getAttribute('data-agent-id') !== 'dsh.web.queue.item') li.setAttribute('data-agent-id', 'dsh.web.queue.item')
            const actionBtns = [...li.querySelectorAll<HTMLButtonElement>('button')]
            for (let idx = 0; idx < actionBtns.length; idx++) {
                const btn = actionBtns[idx]!
                const label = `${btn.getAttribute('aria-label') ?? ''} ${btn.getAttribute('title') ?? ''}`.trim()
                let nextId: string | null = null
                if (/插队|立即发送|Steer|Send now|Interrupt/i.test(label)) nextId = 'dsh.web.queue.steer'
                else if (/删除|移除|撤回|Remove|Delete/i.test(label)) nextId = 'dsh.web.queue.remove'
                else if (/编辑|Edit/i.test(label)) nextId = 'dsh.web.queue.edit'
                else if (/保存|Save/i.test(label)) nextId = 'dsh.web.queue.save'
                else if (/取消|Cancel/i.test(label)) nextId = 'dsh.web.queue.cancel-edit'
                else if (actionBtns.length === 3) {
                    nextId = idx === 0 ? 'dsh.web.queue.edit' : idx === 1 ? 'dsh.web.queue.remove' : 'dsh.web.queue.steer'
                }
                if (nextId && btn.getAttribute('data-agent-id') !== nextId) btn.setAttribute('data-agent-id', nextId)
            }
        }
    }
    for (const card of root.querySelectorAll<HTMLElement>('[data-composer-card]')) {
        if (!card.hasAttribute('data-agent-id')) card.setAttribute('data-agent-id', 'dsh.web.composer.card')
        if (!card.hasAttribute('toolname')) {
            card.setAttribute('toolname', 'sendMessage')
            card.setAttribute('tooldescription', 'Compose and send, steer, or queue a message to the active agent conversation')
        }
        const editor = card.querySelector<HTMLElement>('[data-composer-input]')
        if (editor) {
            if (!editor.hasAttribute('data-agent-id')) editor.setAttribute('data-agent-id', 'dsh.web.composer.input')
            if (!editor.hasAttribute('aria-label')) editor.setAttribute('aria-label', 'Message input')
        }
        const buttons = [...card.querySelectorAll<HTMLButtonElement>('button')]
        for (const btn of buttons) {
            const existing = btn.getAttribute('data-agent-id')
            const isManagedComposerBtn = !existing
                || existing === 'dsh.web.composer.send'
                || existing === 'dsh.web.composer.stop'
                || existing.startsWith('dsh.web.composer.auto.')
            if (!isManagedComposerBtn) continue
            const label = `${btn.getAttribute('aria-label') ?? ''} ${btn.getAttribute('title') ?? ''} ${btn.textContent ?? ''}`.trim()
            if (/停止|取消生成|Stop|Cancel turn|Interrupt|Abort/i.test(label)) {
                if (existing !== 'dsh.web.composer.stop') btn.setAttribute('data-agent-id', 'dsh.web.composer.stop')
            } else if (/发送|Send/i.test(label) && !/插话|Steer|interruption|Goal|目标|Persistent/i.test(label)) {
                if (existing !== 'dsh.web.composer.send') btn.setAttribute('data-agent-id', 'dsh.web.composer.send')
            }
        }
    }
}

function installDomAccessibilityObserver(doc: Document | undefined) {
    const stamp = () => {
        if (doc?.body) {
            try { stampUpstreamAccessibility(doc) } catch { /* additive DOM attributes */ }
        }
    }
    stamp()
    if (!doc?.body || typeof MutationObserver === 'undefined') return { flush: stamp, dispose() {} }
    const affectsStamp = (record: MutationRecord) => record.type !== 'characterData'
        || Boolean(record.target.parentElement?.closest('[data-composer-card] button'))
    let dirty = false
    let scheduled = false
    const flush = () => {
        if (!observer.takeRecords().some(affectsStamp) && !dirty) return
        dirty = false
        stamp()
    }
    const observer = new MutationObserver(records => {
        if (!records.some(affectsStamp)) return
        dirty = true
        if (scheduled) return
        scheduled = true
        const run = () => { scheduled = false; flush() }
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
        else queueMicrotask(run)
    })
    observer.observe(doc.body, {
        childList: true, subtree: true, attributes: true, characterData: true,
        attributeFilter: ['aria-label', 'title', 'data-slot', 'data-queue-dock', 'data-submission-echo', 'data-composer-card', 'data-composer-input'],
    })
    return { flush, dispose() { dirty = false; observer.disconnect() } }
}

async function waitForReadyBinding(
    controller: WorkspaceController,
    paneId: string,
    timeoutMs = 15_000,
): Promise<{ paneId: string; sessionId: string; binding: SessionBinding }> {
    const lease = await awaitPushCondition({
        read: () => {
            const snap = controller.getSnapshot()
            const current = snap.leases.get(paneId)
            if (current?.status === 'failed') {
                throw new Error(current.error || 'Conversation failed to open.')
            }
            return current
        },
        predicate: current => Boolean(current?.reference),
        subscribers: [notify => controller.subscribe(notify)],
        label: `pane ${paneId} session reference`,
        timeoutMs,
    })
    const sig = AbortSignal.timeout(Math.max(500, timeoutMs))
    const binding = await new Promise<SessionBinding>((resolve, reject) => {
        const onAbort = () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for session reference ready`))
        sig.addEventListener('abort', onAbort, { once: true })
        lease!.reference!.ready.then(
            b => { sig.removeEventListener('abort', onAbort); resolve(b) },
            err => { sig.removeEventListener('abort', onAbort); reject(err) },
        )
    })
    const pane = activePaneOf(controller, paneId)
    return {
        paneId,
        sessionId: pane?.resource.kind === 'chat' ? pane.resource.sessionId : lease!.sessionId,
        binding,
    }
}

function bindingSubscribers(
    controller: WorkspaceController,
    binding: SessionBinding | undefined,
    doc: Document | undefined,
    paneEl?: HTMLElement | null,
): Subscriber[] {
    const subs: Subscriber[] = [notify => controller.subscribe(notify)]
    if (binding) {
        const sessionSub = (binding.session as { subscribe?: (fn: () => void) => () => void }).subscribe
        if (typeof sessionSub === 'function') subs.push(notify => sessionSub.call(binding.session, notify))
        const historyObj = (binding as { history?: { subscribeEntries?: (fn: () => void) => () => void } }).history
            ?? (binding.session as { history?: { subscribeEntries?: (fn: () => void) => () => void } }).history
        if (typeof historyObj?.subscribeEntries === 'function') subs.push(notify => historyObj.subscribeEntries!(notify))
        const nativeQueue = (binding as { nativeQueue?: { subscribe?: (fn: () => void) => () => void } }).nativeQueue
        if (typeof nativeQueue?.subscribe === 'function') subs.push(notify => nativeQueue.subscribe!(notify))
    }
    if (doc?.body) subs.push(subscribeDom(doc, paneEl ?? doc.body))
    if (paneEl && 'dataset' in paneEl) subs.push(notify => subscribePaneMountedChat(paneEl, notify))
    return subs
}

function isElementVisible(el: Element | null): boolean {
    if (!el) return false
    const htmlEl = el as HTMLElement
    if (typeof htmlEl.getBoundingClientRect === 'function') {
        const rect = htmlEl.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) return false
    }
    return true
}

function confirmedQueueCountOf(binding: SessionBinding | undefined, doc: Document | undefined, paneEl?: HTMLElement | null): number {
    const dock = (paneEl ?? doc)?.querySelector?.('[data-agent-id="dsh.web.queue.dock"], [data-slot="conversation.input.dock"]')
    if (dock) {
        const confirmedDom = dock.querySelectorAll('[data-agent-id="dsh.web.queue.item"], [data-queue-dock] ul > li:not([data-submission-echo])').length
        if (confirmedDom > 0) return confirmedDom
    }
    const inboxFace = (binding?.session as { projections?: { faceOf?: (name: string) => { getSnapshot?: () => { 'next-turn'?: unknown[] } | undefined } } } | undefined)
        ?.projections?.faceOf?.('inbox')?.getSnapshot?.()
    return inboxFace?.['next-turn']?.length ?? 0
}

function queueCountOf(binding: SessionBinding | undefined, doc: Document | undefined, paneEl?: HTMLElement | null): number {
    const snap = binding?.session?.getSnapshot?.()
    const pending = snap?.pendingSubmissions?.filter(item => item.placement === 'queued').length ?? 0
    const confirmed = confirmedQueueCountOf(binding, doc, paneEl)
    const dock = (paneEl ?? doc)?.querySelector?.('[data-agent-id="dsh.web.queue.dock"]')
    const domItems = dock ? dock.querySelectorAll('[data-queue-item], li, button').length : 0
    return Math.max(pending, confirmed, domItems > 0 && (dock?.textContent?.trim().length ?? 0) > 0 ? 1 : 0)
}

export function installWebAgentFunctions(ctx: Context, controller: WorkspaceController): () => void {
    const doc = typeof document !== 'undefined' ? document : undefined
    const accessibility = installDomAccessibilityObserver(doc)

    const resolveSessionInput = (binding: SessionBinding) => {
        const scopedConv = (binding.ctx as unknown as { get?: (name: string) => unknown }).get?.('conversation') as Context['conversation'] | undefined
        const conv = scopedConv ?? ctx.conversation
        return conv?.input?.for(binding.ctx)
    }

    const readSessionState = (paneId?: string) => {
        const snap = controller.getSnapshot()
        const pane = activePaneOf(controller, paneId)
        const lease = pane ? snap.leases.get(pane.id) : undefined
        const binding = lease?.reference?.binding
        const sessionSnap = binding?.session?.getSnapshot?.()
        const row = pane?.resource.kind === 'chat' ? snap.catalog.byId[pane.resource.sessionId] : undefined
        const running = Boolean(sessionSnap?.running ?? row?.running)
        return { snap, pane, lease, binding, row, running }
    }

    const readLiveSnapshot = (paneId?: string, sessionState = readSessionState(paneId)) => {
        accessibility.flush()
        const { snap, pane, lease, binding, row, running } = sessionState
        const sessionInput = binding ? resolveSessionInput(binding) : undefined
        const inputSnap = sessionInput?.state?.getSnapshot?.()
        const paneEl = pane ? findPaneElement(doc, pane.id) : null
        const chatLookup = findMountedChatLookupTarget(paneEl)
        const mountedChat = chatLookup ? resolveMountedChatForPane(chatLookup) : undefined
        const flowEl = (paneEl ?? doc)?.querySelector?.('[data-agent-id="dsh.web.chat.flow"], [data-slot="conversation.chat.flow"]') ?? null
        const dockEl = (paneEl ?? doc)?.querySelector?.('[data-agent-id="dsh.web.queue.dock"], [data-slot="conversation.input.dock"]') ?? null
        const stopEl = (paneEl ?? doc)?.querySelector?.('[data-agent-id="dsh.web.composer.stop"]') ?? null
        const composerEl = (paneEl ?? doc)?.querySelector?.('[data-agent-id="dsh.web.composer.input"]') ?? null
        const steerBtnEl = (dockEl ?? paneEl ?? doc)?.querySelector?.<HTMLButtonElement>('[data-agent-id="dsh.web.queue.steer"]') ?? null
        const alertEls = [...((paneEl ?? doc)?.querySelectorAll?.('[role="alert"]') ?? [])].filter(isElementVisible)
        const alertText = alertEls.map(el => el.textContent?.trim() ?? '').filter(Boolean).join(' | ')
        const flowText = flowEl?.textContent ?? ''
        const dockText = dockEl?.textContent ?? ''
        const entries = (binding as { history?: { getEntries?: () => readonly unknown[] } } | undefined)?.history?.getEntries?.()
        const queueCount = queueCountOf(binding, doc, paneEl)
        const confirmedQueueCount = confirmedQueueCountOf(binding, doc, paneEl)
        const steerButtonEnabled = Boolean(steerBtnEl && isElementVisible(steerBtnEl) && !steerBtnEl.disabled)
        const queueSteerTitle = steerBtnEl?.getAttribute('title') ?? null
        const sourceMeta = (binding?.session as {
            metadata?: { getSnapshot?: () => { status?: string; activeTurnId?: string | null; capabilities?: { steer?: boolean; cancel?: boolean; send?: boolean } } }
        } | undefined)?.metadata?.getSnapshot?.()
        const metadataCapabilities = sourceMeta ? {
            status: sourceMeta.status ?? null,
            activeTurnId: sourceMeta.activeTurnId ?? null,
            send: Boolean(sourceMeta.capabilities?.send),
            steer: Boolean(sourceMeta.capabilities?.steer),
            cancel: Boolean(sourceMeta.capabilities?.cancel),
        } : null
        const stopButtonVisible = isElementVisible(stopEl)
        const composerEditable = Boolean(
            composerEl
            && isElementVisible(composerEl)
            && composerEl.getAttribute('contenteditable') === 'true'
            && composerEl.getAttribute('aria-disabled') !== 'true',
        )
        const composerPlaceholder = composerEl?.getAttribute('aria-placeholder')
            ?? composerEl?.getAttribute('data-placeholder')
            ?? composerEl?.getAttribute('placeholder')
            ?? null
        return {
            pane,
            paneEl,
            binding,
            mountedChat,
            flowText,
            dockText,
            alertText,
            stopButtonVisible,
            steerButtonEnabled,
            composerMounted: Boolean(composerEl),
            entryCount: entries?.length ?? 0,
            running,
            queueCount,
            confirmedQueueCount,
            state: {
                clientInstanceId: causalTraceRuntime()?.getClientInstanceId?.() ?? null,
                activeWindowId: snap.layout.activeWindowId,
                paneId: pane?.id ?? null,
                resourceKind: pane?.resource.kind ?? null,
                sessionId: pane?.resource.kind === 'chat' ? pane.resource.sessionId : null,
                title: row?.displayTitle ?? row?.title ?? null,
                hostId: row?.hostId ?? null,
                hostOnline: row?.hostOnline ?? null,
                engine: row ? sessionLocation(row).engine : null,
                leaseStatus: lease?.status ?? null,
                running,
                draft: inputSnap?.draft ?? '',
                draftPhase: inputSnap?.phase ?? null,
                queueCount,
                confirmedQueueCount,
                steerButtonEnabled,
                queueSteerDisabled: Boolean(steerBtnEl && steerBtnEl.disabled),
                queueSteerTitle,
                metadataCapabilities,
                alertText,
                entryCount: entries?.length ?? 0,
                stopButtonVisible,
                composerMounted: Boolean(composerEl),
                composerEditable,
                composerPlaceholder,
                mountedChat: mountedChat ? mountedChat.read() : null,
                machines: snap.machines.map(m => ({ id: m.id, label: m.label, online: m.online })),
            },
        }
    }

    const submitThroughComposer = async (
        mode: 'queue' | 'steer' | undefined,
        text: string,
        opts: {
            sessionId?: string
            awaitPhase?: 'none' | 'running' | 'settled' | 'queued' | 'drained' | 'accepted'
            expectedToken?: string
            timeoutMs?: number
        } = {},
    ): Promise<Record<string, unknown>> => {
        const trimmed = text.trim()
        if (!trimmed) throw new Error('Message text must not be empty.')
        let pane = activePaneOf(controller)
        if (opts.sessionId) {
            const resolvedId = resolveCatalogSessionId(controller, opts.sessionId)
            if (!pane || pane.resource.kind !== 'chat' || pane.resource.sessionId !== resolvedId) {
                await api.openSession({ sessionId: resolvedId })
                pane = activePaneOf(controller)
            }
        }
        if (!pane || pane.resource.kind !== 'chat') {
            throw new Error('No active conversation pane is open.')
        }
        const { binding, sessionId } = await waitForReadyBinding(controller, pane.id)
        const runningBefore = Boolean(binding.session.getSnapshot?.()?.running)
        const sessionInput = resolveSessionInput(binding)
        const timeoutMs = Math.max(2_000, Number(opts.timeoutMs ?? 30_000))
        let via: 'composerInput' | 'sessionPrompt' = 'sessionPrompt'

        if (sessionInput) {
            // Pure event-driven wait on sessionInput.state.subscribe (zero setTimeout polling)
            await awaitPushCondition({
                read: () => sessionInput.state.getSnapshot().phase,
                predicate: phase => phase === 'plain' || phase === 'claimed',
                subscribers: [notify => sessionInput.state.subscribe(notify)],
                label: 'composer input phase plain/claimed',
                timeoutMs: 5_000,
            })
            sessionInput.setDraft(text)
            const syncedDraft = await awaitPushCondition({
                read: () => sessionInput.state.getSnapshot().draft.trim(),
                predicate: d => d === trimmed,
                subscribers: [notify => sessionInput.state.subscribe(notify)],
                label: 'composer draft synced',
                timeoutMs: 2_000,
            }).catch(() => sessionInput.state.getSnapshot().draft.trim())

            if (syncedDraft === trimmed) {
                sessionInput.submit(mode, 'click')
                via = 'composerInput'
            }
        }

        if (via === 'sessionPrompt') {
            const promptRes = await binding.session.prompt([{ type: 'text', text }], mode ?? 'queue')
            if (promptRes && typeof promptRes === 'object' && 'ok' in promptRes && promptRes.ok === false) {
                const err = (promptRes as { error?: { message?: string } }).error
                throw new Error(err?.message || 'Session prompt rejected.')
            }
        }

        const hasReactiveSession = typeof (binding.session as { subscribe?: unknown }).subscribe === 'function'
        const defaultPhase = mode === 'queue' ? 'queued' : mode === 'steer' ? 'accepted' : 'running'
        const targetPhase = opts.awaitPhase ?? (hasReactiveSession ? defaultPhase : 'none')
        const paneEl = findPaneElement(doc, pane.id)

        if (targetPhase !== 'none' && hasReactiveSession) {
            const subs = bindingSubscribers(controller, binding, doc, paneEl)
            if (targetPhase === 'running') {
                await awaitPushCondition({
                    read: () => readLiveSnapshot(pane!.id),
                    predicate: snap => snap.running && (!doc?.body || snap.stopButtonVisible),
                    subscribers: subs,
                    label: 'turn running with stop button painted',
                    timeoutMs,
                })
            } else if (targetPhase === 'queued') {
                const snippet = trimmed.slice(0, 24)
                await awaitPushCondition({
                    read: () => readLiveSnapshot(pane!.id),
                    predicate: snap => snap.queueCount > 0 || snap.dockText.includes(snippet),
                    subscribers: subs,
                    label: 'queued message visible in queue state or dock',
                    timeoutMs,
                })
            } else if (targetPhase === 'drained') {
                const token = opts.expectedToken
                await awaitPushCondition({
                    read: () => readLiveSnapshot(pane!.id),
                    predicate: snap => !snap.running && snap.queueCount === 0 && (!token || snap.flowText.includes(token)),
                    subscribers: subs,
                    label: `queued message drained${token ? ` with "${token}"` : ''}`,
                    timeoutMs,
                })
            } else if (targetPhase === 'accepted') {
                const snippet = trimmed.slice(0, 24)
                await awaitPushCondition({
                    read: () => readLiveSnapshot(pane!.id),
                    predicate: snap => snap.flowText.includes(snippet),
                    subscribers: subs,
                    label: `steer input "${snippet}" visible in conversation flow`,
                    timeoutMs,
                })
            } else if (targetPhase === 'settled') {
                const token = opts.expectedToken
                await awaitPushCondition({
                    read: () => readLiveSnapshot(pane!.id),
                    predicate: snap => !snap.running && (!token || snap.flowText.includes(token)),
                    subscribers: subs,
                    label: `turn settled${token ? ` with "${token}"` : ''}`,
                    timeoutMs,
                })
            }
        }

        await awaitVisualFrame()
        const post = readLiveSnapshot(pane.id)
        return {
            ok: true,
            mode: mode ?? 'send',
            phase: targetPhase,
            sessionId,
            paneId: pane.id,
            runningBefore,
            running: post.running,
            queueCount: post.queueCount,
            stopButtonVisible: post.stopButtonVisible,
            via,
            frameCommitted: true,
        }
    }

    const emitAgentAction = (name: string): void => {
        if (doc && name !== 'getState' && name !== 'listSessions' && name !== 'flushTraces') {
            try { doc.dispatchEvent(new CustomEvent('dsh:agent-action', { detail: { name } })) } catch { /* optional */ }
        }
    }

    const callGateApi = async (path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const res = await fetch(`/hapi-dsh/test-gate/${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {}),
        })
        const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` })) as Record<string, unknown>
        if (!res.ok || data.ok === false) {
            throw new Error(String(data.error || `Turn gate API ${path} failed (${res.status})`))
        }
        return data
    }

    const api: DshWebAgentFunctions = {
        version: 1,
        getTools: () => TOOL_DESCRIPTORS,
        async executeTool(name: string, input: Record<string, unknown> = {}): Promise<unknown> {
            switch (name) {
                case 'awaitBootstrap':
                    return api.awaitBootstrap(input as { timeoutMs?: number })
                case 'awaitState':
                    return api.awaitState(input as AwaitStateInput)
                case 'getState':
                    return api.getState(input as { paneId?: string })
                case 'listSessions':
                    return api.listSessions(input as Parameters<DshWebAgentFunctions['listSessions']>[0])
                case 'openSession':
                    return api.openSession(input as Parameters<DshWebAgentFunctions['openSession']>[0])
                case 'createSession':
                    return api.createSession(input as Parameters<DshWebAgentFunctions['createSession']>[0])
                case 'deleteSession':
                    return api.deleteSession(input as Parameters<DshWebAgentFunctions['deleteSession']>[0])
                case 'scrollHistory':
                    return api.scrollHistory(input as Parameters<DshWebAgentFunctions['scrollHistory']>[0])
                case 'sendMessage':
                    return api.sendMessage(input as Parameters<DshWebAgentFunctions['sendMessage']>[0])
                case 'enqueueMessage':
                    return api.enqueueMessage(input as Parameters<DshWebAgentFunctions['enqueueMessage']>[0])
                case 'steerTurn':
                    return api.steerTurn(input as Parameters<DshWebAgentFunctions['steerTurn']>[0])
                case 'cancelTurn':
                    return api.cancelTurn(input as Parameters<DshWebAgentFunctions['cancelTurn']>[0])
                case 'createTurnGate':
                    return api.createTurnGate(input as { label?: string })
                case 'awaitGateEntered':
                    return api.awaitGateEntered(input as { gateId: string; timeoutMs?: number })
                case 'releaseTurnGate':
                    return api.releaseTurnGate(input as { gateId: string; output?: string })
                case 'flushTraces':
                    return api.flushTraces()
                default:
                    throw new Error(`Unknown AgentFunction "${name}".`)
            }
        },
        async awaitBootstrap(input = {}) {
            const timeoutMs = Math.max(1_000, finiteOr(input.timeoutMs, 25_000))
            const reqMinOnline = Math.max(0, Math.trunc(finiteOr(input.minOnlineMachines, 1)))
            const reqMinSessions = Math.max(1, Math.trunc(finiteOr(input.minTotalSessions, 1)))
            let expandedOnce = false
            const result = await awaitPushCondition({
                read: () => {
                    if (doc?.body) {
                        accessibility.flush()
                        if (!expandedOnce) {
                            const expandBtn = doc.querySelector<HTMLElement>('[data-agent-id="dsh.web.sidebar.expand"]')
                            if (expandBtn) { expandedOnce = true; expandBtn.click() }
                        }
                    }
                    const snap = controller.getSnapshot()
                    const totalSessions = snap.catalog.ids.length
                    const catalogCalm = snap.catalog.phase !== 'pending'
                    const onlineMachines = snap.machines.filter(m => m.online).length
                    const effectiveMinOnline = snap.machines.length === 0 ? 0 : Math.min(reqMinOnline, snap.machines.length)
                    const machinesReady = (snap.machines.length === 0 || snap.machines.some(m => m.online)) && onlineMachines >= effectiveMinOnline
                    const hasWorkspaceId = !doc?.body || Boolean(doc.querySelector('[data-agent-id="dsh.web.workspace"]'))
                    const hasSidebarId = !doc?.body || Boolean(doc.querySelector('[data-agent-id="dsh.web.sidebar"]'))
                    const hasSearchId = !doc?.body || Boolean(doc.querySelector('[data-agent-id="dsh.web.sidebar.search"]'))
                    const hasNewChatId = !doc?.body || Boolean(doc.querySelector('[data-agent-id="dsh.web.sidebar.new-chat"]'))
                    return {
                        totalSessions,
                        catalogCalm,
                        machinesReady,
                        onlineMachines,
                        hasWorkspaceId,
                        hasSidebarId,
                        hasSearchId,
                        hasNewChatId,
                    }
                },
                predicate: r => r.catalogCalm && r.totalSessions >= reqMinSessions && r.machinesReady && r.hasWorkspaceId && r.hasNewChatId,
                subscribers: [notify => controller.subscribe(notify), subscribeDom(doc)],
                label: 'workspace bootstrap ready',
                timeoutMs,
            })
            await awaitVisualFrame()
            return {
                ok: true,
                clientInstanceId: causalTraceRuntime()?.getClientInstanceId?.() ?? null,
                toolsCount: TOOL_DESCRIPTORS.length,
                ...result,
                frameCommitted: true,
            }
        },
        async awaitState(input = {}) {
            const timeoutMs = Math.max(500, finiteOr(input.timeoutMs, 30_000))
            const pane = activePaneOf(controller, input.paneId)
            const snapBefore = controller.getSnapshot()
            const lease = pane ? snapBefore.leases.get(pane.id) : undefined
            const binding = lease?.reference?.binding
            const paneEl = pane ? findPaneElement(doc, pane.id) : null
            const matched = await awaitPushCondition({
                read: () => {
                    const state = readSessionState(input.paneId)
                    if (typeof input.running === 'boolean' && state.running !== input.running) return null
                    return readLiveSnapshot(input.paneId, state)
                },
                predicate: cur => {
                    if (!cur) return false
                    if (input.sessionId) {
                        const curId = String(cur.state.sessionId ?? '')
                        const target = input.sessionId
                        const lastSeg = curId.split(':').at(-1) ?? curId
                        const exactOrSuffix = curId === target
                            || curId.endsWith(':' + target)
                            || curId.endsWith('/' + target)
                            || (target.length >= 6 && (lastSeg === target || lastSeg.startsWith(target)))
                        if (!exactOrSuffix) return false
                    }
                    if (typeof input.minQueueCount === 'number' && cur.queueCount < input.minQueueCount) return false
                    if (typeof input.maxQueueCount === 'number' && cur.queueCount > input.maxQueueCount) return false
                    if (typeof input.minConfirmedQueueCount === 'number' && cur.confirmedQueueCount < input.minConfirmedQueueCount) return false
                    if (typeof input.maxConfirmedQueueCount === 'number' && cur.confirmedQueueCount > input.maxConfirmedQueueCount) return false
                    if (typeof input.steerButtonEnabled === 'boolean' && cur.steerButtonEnabled !== input.steerButtonEnabled) return false
                    if (typeof input.flowIncludes === 'string' && !cur.flowText.includes(input.flowIncludes)) return false
                    if (typeof input.dockIncludes === 'string' && !cur.dockText.includes(input.dockIncludes)) return false
                    if (typeof input.stopButtonVisible === 'boolean' && cur.stopButtonVisible !== input.stopButtonVisible) return false
                    if (typeof input.composerMounted === 'boolean' && cur.composerMounted !== input.composerMounted) return false
                    if (input.mountedChatReady === true && !cur.mountedChat) return false
                    return true
                },
                subscribers: bindingSubscribers(controller, binding, doc, paneEl),
                label: `state predicate ${JSON.stringify({ running: input.running, flowIncludes: input.flowIncludes, minQueueCount: input.minQueueCount, maxQueueCount: input.maxQueueCount })}`,
                timeoutMs,
            })
            await awaitVisualFrame()
            return { ok: true, ...matched!.state, frameCommitted: true }
        },
        async getState(input = {}) {
            return readLiveSnapshot(input.paneId).state
        },
        async listSessions(input = {}) {
            const { catalog } = controller.getSnapshot()
            const rows: WorkspaceCatalogRow[] = catalog.ids.map(id => catalog.byId[id]).filter((r): r is WorkspaceCatalogRow => Boolean(r))
            let filtered = filterSessions(rows, input.query ?? '', input.engine ?? '', input.machine ?? '')
            if (input.status === 'running') {
                filtered = filtered.filter(row => Boolean(row.running))
            } else if (input.status === 'unread') {
                filtered = filtered.filter(row => controller.sidebar.isUnread(row.id, row.updatedAt))
            }
            const limit = Math.max(1, Math.min(300, Math.floor(finiteOr(input.limit, 50))))
            return {
                total: filtered.length,
                sessions: filtered.slice(0, limit).map(row => ({
                    id: row.id,
                    sourceSessionId: row.sourceSessionId,
                    title: row.displayTitle || row.title || '',
                    hostId: row.hostId,
                    hostLabel: row.hostLabel,
                    hostOnline: row.hostOnline,
                    engine: sessionLocation(row).engine,
                    cwd: row.cwd,
                    updatedAt: row.updatedAt,
                    running: Boolean(row.running),
                    unread: controller.sidebar.isUnread(row.id, row.updatedAt),
                    pinned: row.pinned,
                    archived: row.archived,
                })),
            }
        },
        async openSession(input) {
            emitAgentAction('openSession')
            if (!input?.sessionId) throw new Error('sessionId is required.')
            const waitMs = Math.max(0, finiteOr(input.waitReadyMs, 15_000))
            const targetId = await waitForCatalogMatch(controller, input.sessionId, Math.max(2_000, waitMs || 15_000))
            controller.openSession(targetId, input.beside)
            const pane = activePaneOf(controller)
            if (!pane) throw new Error('No active pane available after openSession.')
            let binding: SessionBinding | undefined
            if (waitMs > 0) {
                binding = (await waitForReadyBinding(controller, pane.id, waitMs)).binding
            }
            if (doc?.body && waitMs > 0) {
                const paneEl = findPaneElement(doc, pane.id)
                await awaitPushCondition({
                    read: () => readLiveSnapshot(pane.id),
                    predicate: cur => {
                        const hasFlow = cur.flowText.trim().length > 40 || cur.entryCount === 0
                        const hasPagination = Boolean(cur.mountedChat) || [...(cur.paneEl ?? doc).querySelectorAll('button')].some(b => /Load earlier|加载更早/i.test(b.textContent ?? ''))
                        return cur.state.sessionId === targetId && hasFlow && (hasPagination || cur.entryCount === 0)
                    },
                    subscribers: bindingSubscribers(controller, binding, doc, paneEl),
                    label: `openSession transcript & mountedChat for ${targetId}`,
                    timeoutMs: waitMs,
                })
            }
            await awaitVisualFrame()
            const post = readLiveSnapshot(pane.id)
            return {
                ok: true,
                paneId: pane.id,
                sessionId: targetId,
                status: post.state.leaseStatus ?? 'ready',
                running: post.running,
                entryCount: post.entryCount,
                hasMountedChat: Boolean(post.mountedChat),
                frameCommitted: true,
            }
        },
        async createSession(input = {}) {
            emitAgentAction('createSession')
            const timeoutMs = Math.max(4_000, Number(input.timeoutMs ?? 20_000))
            const requestedHost = input.hostId ?? 'local'
            const hosts = controller.availableHosts()
            const matchedHost = hosts.find(h => h.id.startsWith(requestedHost) || h.label.toLowerCase().includes(requestedHost.toLowerCase()))
            const host = controller.host(requestedHost)
                ?? (matchedHost ? controller.host(matchedHost.id) : undefined)
                ?? controller.host('local')
            if (!host) {
                throw new Error(`Host "${requestedHost}" is not available.`)
            }
            if (input.engine === 'dsh') {
                const cwd = input.cwd?.trim() || ''
                const requestedId = `agent-dsh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
                const resourceId = await controller.createSession(host.id, cwd, requestedId)
                const pane = activePaneOf(controller)
                let binding: SessionBinding | undefined
                if (pane) {
                    binding = (await waitForReadyBinding(controller, pane.id, timeoutMs)).binding
                }
                if (doc?.body && pane) {
                    const paneEl = findPaneElement(doc, pane.id)
                    await awaitPushCondition({
                        read: () => readLiveSnapshot(pane.id),
                        predicate: cur => cur.state.sessionId === resourceId && cur.composerMounted,
                        subscribers: bindingSubscribers(controller, binding, doc, paneEl),
                        label: `composer input mounted on ${resourceId}`,
                        timeoutMs,
                    })
                }
                await awaitVisualFrame()
                return {
                    ok: true,
                    sessionId: resourceId,
                    sourceSessionId: parseSessionResourceId(resourceId).sessionId,
                    hostId: host.id,
                    engine: 'dsh',
                    cwd,
                    composerMounted: true,
                    frameCommitted: true,
                }
            }
            if (!host.sourceCreation) {
                throw new Error(`Host "${requestedHost}" does not expose sourceCreation.`)
            }
            const catRes = await host.sourceCreation.api.catalog(AbortSignal.timeout(10_000))
            if (!catRes.ok) throw new Error('Failed to load source catalog for session creation.')
            const onlineSources = catRes.value.sources.filter(s => s.online && s.create)
            const source = onlineSources.find(s =>
                (input.sourceId ? s.id === input.sourceId : true)
                && (input.engine ? s.engine === input.engine : true),
            ) ?? (input.sourceId || input.engine ? undefined : onlineSources[0])
            if (!source) {
                throw new Error(`No online creatable source matched engine="${input.engine ?? '*'}" sourceId="${input.sourceId ?? '*'}" on host "${host.id}".`)
            }
            const recentCwd = catRes.value.sessions
                .filter(s => s.machineId === source.machineId && s.sourceId === source.id && s.cwd?.trim())
                .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.cwd
            let cwd = input.cwd?.trim() || recentCwd || ''
            if (!cwd) {
                const dirRes = await controller.listSourceDirectories(
                    host.id,
                    { machineId: source.machineId, sourceId: source.id, engine: source.engine },
                    undefined,
                    AbortSignal.timeout(8_000),
                )
                cwd = dirRes.listing.path
            }
            const creation = host.sourceCreation.createController(`agent-create:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`)
            try {
                await creation.ready()
                const record = await creation.start(source, cwd, true)
                if (!record || record.phase !== 'accepted') {
                    throw new Error(creation.getSnapshot().error || record?.message || 'Native session creation was not accepted.')
                }
                const session = await creation.resolveTarget()
                const sessionsOwner = host.sourceWorkspaceAuthority?.resolveSession ? host.sourceWorkspaceAuthority : host.sessions
                await sessionsOwner.resolveSession?.(session.id as SessionId, AbortSignal.timeout(10_000), true)
                const resourceId = sessionResourceId(host.id, session.id)
                controller.openCreatedSession(resourceId)
                if (record.request.operationId) {
                    await creation.completeOpened(record.request.operationId, session.id).catch(() => {})
                }
                const pane = activePaneOf(controller)
                let binding: SessionBinding | undefined
                if (pane) {
                    binding = (await waitForReadyBinding(controller, pane.id, timeoutMs)).binding
                }
                if (doc?.body && pane) {
                    const paneEl = findPaneElement(doc, pane.id)
                    await awaitPushCondition({
                        read: () => readLiveSnapshot(pane.id),
                        predicate: cur => cur.state.sessionId === resourceId && cur.composerMounted,
                        subscribers: bindingSubscribers(controller, binding, doc, paneEl),
                        label: `composer input mounted on ${resourceId}`,
                        timeoutMs,
                    })
                }
                await awaitVisualFrame()
                return {
                    ok: true,
                    sessionId: resourceId,
                    sourceSessionId: session.id,
                    hostId: host.id,
                    engine: source.engine,
                    sourceId: source.id,
                    cwd,
                    composerMounted: true,
                    frameCommitted: true,
                }
            } finally {
                creation.dispose()
            }
        },
        async deleteSession(input) {
            emitAgentAction('deleteSession')
            if (!input?.sessionId) throw new Error('sessionId is required.')
            const resolved = resolveCatalogSessionId(controller, input.sessionId)
            const snapBefore = controller.getSnapshot()
            const singlePaneIds = new Set<string>()
            for (const win of snapBefore.layout.windows) {
                const winPanes = panes(win.root)
                if (winPanes.length === 1) {
                    const only = winPanes[0]!
                    if (only.resource.kind === 'chat' && only.resource.sessionId === resolved) {
                        singlePaneIds.add(only.id)
                    }
                }
            }
            if (typeof (controller as { sessionAction?: unknown }).sessionAction === 'function') {
                await controller.sessionAction(resolved, 'delete')
            } else {
                const parsed = parseSessionResourceId(resolved)
                const host = controller.host(parsed.hostId) ?? controller.host('local')
                if (!host) throw new Error(`Host "${parsed.hostId}" is not available.`)
                if (host.sourceActions?.delete) {
                    await host.sourceActions.delete(parsed.sessionId as SessionId)
                } else if (host.navigation.deleteSession) {
                    await host.navigation.deleteSession(parsed.sessionId as SessionId)
                } else {
                    throw new Error(`Delete is not supported on host "${host.id}".`)
                }
            }
            const snapAfter = controller.getSnapshot()
            for (const win of snapAfter.layout.windows) {
                const winPanes = panes(win.root)
                for (const p of winPanes) {
                    const stillResolved = p.resource.kind === 'chat' && p.resource.sessionId === resolved
                    const emptiedSingle = winPanes.length === 1 && p.resource.kind === 'empty' && singlePaneIds.has(p.id)
                    if (!stillResolved && !emptiedSingle) continue
                    if (winPanes.length > 1) {
                        controller.store?.closePane?.(p.id)
                    } else {
                        const fallbackId = snapAfter.catalog.ids.find(id => id !== resolved && snapAfter.catalog.byId[id]?.hostOnline)
                        if (fallbackId) {
                            controller.store?.focus?.(p.id)
                            controller.openSession(fallbackId)
                        } else if (stillResolved) {
                            controller.store?.closePane?.(p.id)
                        }
                    }
                }
            }
            await awaitVisualFrame()
            return { ok: true, deletedSessionId: resolved, frameCommitted: true }
        },
        async scrollHistory(input = {}) {
            emitAgentAction('scrollHistory')
            const pane = activePaneOf(controller, input.paneId)
            if (!pane) throw new Error('No active pane found.')
            const paneEl = findPaneElement(doc, pane.id)
            if (!paneEl) throw new Error(`Pane DOM element not found for ${pane.id}.`)
            const chatLookup = findMountedChatLookupTarget(paneEl)
            const control = chatLookup ? resolveMountedChatForPane(chatLookup) : undefined
            const direction = input.direction ?? 'older'
            if (!control) {
                if (direction === 'older') {
                    const pages = Math.max(1, Math.min(20, Math.floor(finiteOr(input.pages, 1))))
                    const lease = controller.getSnapshot().leases.get(pane.id)
                    const binding = lease?.reference?.binding
                    let pagesLoaded = 0
                    for (let i = 0; i < pages; i++) {
                        const btn = [...paneEl.querySelectorAll<HTMLButtonElement>('button')]
                            .find(b => !b.disabled && /Load earlier|加载更早/i.test(b.textContent ?? ''))
                        if (!btn) break
                        const beforeLen = readLiveSnapshot(pane.id).flowText.length
                        btn.click()
                        const expanded = await awaitPushCondition({
                            read: () => readLiveSnapshot(pane.id).flowText.length,
                            predicate: len => len > beforeLen,
                            subscribers: bindingSubscribers(controller, binding, doc, paneEl),
                            label: 'older page DOM expansion',
                            timeoutMs: 10_000,
                        }).then(() => true, () => false)
                        if (!expanded) break
                        pagesLoaded += 1
                    }
                    await awaitVisualFrame()
                    return { ok: pagesLoaded > 0, direction, pagesLoaded, via: 'loadEarlierButton', frameCommitted: true }
                }
                const flow = paneEl.querySelector<HTMLElement>('[data-slot="conversation.chat.flow"]')
                if (flow) flow.scrollTop = flow.scrollHeight
                await awaitVisualFrame()
                return { ok: Boolean(flow), direction, via: 'scrollContainer', frameCommitted: true }
            }
            const before = control.read()
            if (direction === 'latest') {
                const latestControl = (chatLookup ? resolveMountedChatLatestForPane(chatLookup) : undefined) ?? control
                const ok = await toLatestThroughMountedChat(latestControl, AbortSignal.timeout(10_000))
                await awaitVisualFrame()
                return { ok, direction, before, after: control.read(), frameCommitted: true }
            }
            const pages = Math.max(1, Math.min(20, Math.floor(finiteOr(input.pages, 1))))
            let pagesLoaded = 0
            for (let i = 0; i < pages; i++) {
                if (!control.read().hasOlder && i > 0) break
                const accepted = await requestOlderThroughMountedChat(control, AbortSignal.timeout(10_000))
                if (!accepted) break
                pagesLoaded += 1
            }
            await awaitVisualFrame()
            return { ok: pagesLoaded > 0, direction, pagesLoaded, before, after: control.read(), frameCommitted: true }
        },
        sendMessage: input => {
            emitAgentAction('sendMessage')
            return submitThroughComposer(undefined, input.text, input)
        },
        enqueueMessage: input => {
            emitAgentAction('enqueueMessage')
            return submitThroughComposer('queue', input.text, input)
        },
        steerTurn: input => {
            emitAgentAction('steerTurn')
            return submitThroughComposer('steer', input.text, input)
        },
        async cancelTurn(input = {}) {
            emitAgentAction('cancelTurn')
            let pane = activePaneOf(controller)
            if (input.sessionId) {
                const resolvedId = resolveCatalogSessionId(controller, input.sessionId)
                if (!pane || pane.resource.kind !== 'chat' || pane.resource.sessionId !== resolvedId) {
                    await api.openSession({ sessionId: resolvedId })
                    pane = activePaneOf(controller)
                }
            }
            if (!pane || pane.resource.kind !== 'chat') throw new Error('No active conversation pane to cancel.')
            const { binding, sessionId } = await waitForReadyBinding(controller, pane.id)
            const cancelResult = await binding.session.cancel()
            if (cancelResult && typeof cancelResult === 'object' && 'ok' in cancelResult && cancelResult.ok === false) {
                const err = (cancelResult as { error?: unknown }).error
                throw err instanceof Error ? err : new Error(String(err ?? 'Cancel turn was rejected.'))
            }
            const hasReactiveSession = typeof (binding.session as { subscribe?: unknown }).subscribe === 'function'
            if (hasReactiveSession) {
                const paneEl = findPaneElement(doc, pane.id)
                await awaitPushCondition({
                    read: () => readLiveSnapshot(pane!.id),
                    predicate: cur => !cur.running && (!doc?.body || !cur.stopButtonVisible),
                    subscribers: bindingSubscribers(controller, binding, doc, paneEl),
                    label: 'turn idle after cancelTurn',
                    timeoutMs: Math.max(2_000, finiteOr(input.timeoutMs, 25_000)),
                })
            }
            await awaitVisualFrame()
            return { ok: true, sessionId, paneId: pane.id, running: false, frameCommitted: true }
        },
        async createTurnGate(input = {}) {
            return callGateApi('create', { label: input.label ?? 'web-e2e' })
        },
        async awaitGateEntered(input) {
            if (!input?.gateId) throw new Error('gateId is required.')
            return callGateApi(`${encodeURIComponent(input.gateId)}/wait-entered`, { timeoutMs: input.timeoutMs ?? 45_000 })
        },
        async releaseTurnGate(input) {
            if (!input?.gateId) throw new Error('gateId is required.')
            return callGateApi(`${encodeURIComponent(input.gateId)}/release`, { output: input.output })
        },
        async flushTraces() {
            const rt = causalTraceRuntime()
            if (!rt || typeof rt.flush !== 'function') {
                return {
                    ok: true,
                    clientInstanceId: rt?.getClientInstanceId?.() ?? null,
                    pending: 0,
                    runtimeInstalled: false,
                }
            }
            const res = await rt.flush()
            return {
                ...res,
                runtimeInstalled: true,
            }
        },
    }

    // Register on W3C WebMCP (`document.modelContext` and/or `navigator.modelContext`) when supported
    const unregisterCallbacks: Array<() => void> = []
    const modelContexts = new Set<WebModelContext>()
    if (doc && typeof Reflect.get(doc, 'modelContext') === 'object' && Reflect.get(doc, 'modelContext') !== null) {
        modelContexts.add(Reflect.get(doc, 'modelContext') as WebModelContext)
    }
    if (typeof navigator !== 'undefined' && typeof Reflect.get(navigator, 'modelContext') === 'object' && Reflect.get(navigator, 'modelContext') !== null) {
        modelContexts.add(Reflect.get(navigator, 'modelContext') as WebModelContext)
    }
    for (const mc of modelContexts) {
        if (typeof mc.registerTool !== 'function') continue
        for (const desc of TOOL_DESCRIPTORS) {
            try {
                const handle = mc.registerTool({
                    ...desc,
                    execute: (toolInput = {}) => api.executeTool(desc.name, toolInput),
                })
                if (typeof handle === 'function') {
                    unregisterCallbacks.push(handle)
                } else if (handle && typeof handle === 'object' && typeof handle.unregister === 'function') {
                    unregisterCallbacks.push(() => handle.unregister!())
                } else if (typeof mc.unregisterTool === 'function') {
                    unregisterCallbacks.push(() => { try { mc.unregisterTool!(desc.name) } catch { /* ignore */ } })
                }
            } catch { /* ignore duplicate or browser-specific modelContext constraints */ }
        }
    }

    if (typeof window !== 'undefined') {
        window.dshAgentFunctions = api
    }
    Reflect.set(globalThis, 'dshAgentFunctions', api)

    return () => {
        accessibility.dispose()
        for (const unreg of unregisterCallbacks.splice(0).reverse()) {
            try { unreg() } catch { /* ignore */ }
        }
        if (typeof window !== 'undefined' && window.dshAgentFunctions === api) {
            delete window.dshAgentFunctions
        }
        if (Reflect.get(globalThis, 'dshAgentFunctions') === api) {
            Reflect.deleteProperty(globalThis, 'dshAgentFunctions')
        }
    }
}
