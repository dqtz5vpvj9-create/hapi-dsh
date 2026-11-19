import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act, useSyncExternalStore, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createRequire, registerHooks } from 'node:module'
import type { SourceComposerBridge } from '../src/client/source-composer.tsx'
import type { ShareReceiver, ShareInboxSnapshot } from '../src/client/share-inbox-state.ts'
import type { ShareRecord } from '../src/client/share-transfer.ts'

test('the mounted share receiver waits for handoff and read-only blocks, and dismisses inserted notices locally', async () => {
    // Node does not load the browser's independent composer settings UI bundle.
    const hooks = registerHooks({ resolve(name, context, next) {
        return name === './composer-enter/index.tsx' && context.parentURL?.endsWith('/share-receiver.tsx')
            ? { shortCircuit: true, url: 'data:text/javascript,export const installComposerEnter = () => () => {}' } : next(name, context)
    } })
    const { installShareReceiver } = await import('../src/client/share-receiver.tsx').finally(() => hooks.deregister())
    const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }
    const dom = new JSDOM('<main></main>')
    const previous: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(globalThis)
    const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
    Object.assign(globalThis, globals)
    const root = createRoot(dom.window.document.querySelector('main')!)
    const address = { kind: 'local-dsh' as const, hostId: 'local', sessionId: 'target' }, account = { scope: 'account' }
    const pane = { paneId: 'pane', hostId: address.hostId, state: createSnapshotStore({ visible: true, focused: true }) }
    const handoff = createSnapshotStore(true), blocks = createSnapshotStore<string | undefined>('read only')
    const state = createSnapshotStore({ draft: 'shared', draftRev: 1, phase: 'plain', attachmentIds: [] })
    const binding = { ctx: { state } }
    const record: ShareRecord = { id: 'first', createdAt: 1, text: 'shared', url: '', title: '', files: [],
        hapiDshDelivery: { target: address, status: 'inserted', scope: { accountId: 'account', origin: 'https://example.test' }, owner: 'owner', afterText: 'shared' } }
    const inbox = createSnapshotStore<ShareInboxSnapshot>({ record, phase: 'inserted', error: null, opened: false })
    let receiver!: ShareReceiver, wakes = 0
    type Props = PropsRuntime<'conversation.input.dock'>
    let Receiver!: ComponentType<Props>
    const ctx = { slots: { register(options: { id: string }, component: ComponentType<Props>) {
        if (options.id === 'hapi.share-receiver') Receiver = component
        return () => {}
    }, inject(_name: string, register: () => () => void) { return register() } },
    get: (name: string) => name === 'hapiWorkspacePane' ? pane : undefined,
    inject(_names: string[], fn: (ctx: unknown) => () => void) { return { dispose: fn(ctx) } },
    sessions: { binding: () => binding }, conversation: { input: { for: () => binding.ctx }, blocks: { storeFor: () => blocks } },
    locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }) },
    hapiWorkspaceUi: { application: { getSnapshot: () => account, subscribe: () => () => {} },
        handoffs: { subscribe: handoff.subscribe, blocksSource(value: { hubId: string; sessionId: string }) {
            assert.deepEqual(value, { hubId: JSON.stringify(['account', 'local']), sessionId: address.sessionId }); return handoff.getSnapshot()
        } }, shareInbox: { ...inbox, wake: () => { wakes++ }, register(_target: unknown, value: ShareReceiver) { receiver = value; return () => {} } } } }
    const stop = installShareReceiver(ctx as unknown as Context, {} as SourceComposerBridge)
    try {
        const props = { sessionId: address.sessionId, inputActions: {}, useInput: () => useSyncExternalStore(state.subscribe, state.getSnapshot) }
        await act(async () => { root.render(createElement(Receiver, props as unknown as Props)) })
        assert.equal(receiver.ready(), false)
        const before = wakes
        blocks.set(undefined); assert.equal(receiver.ready(), false)
        handoff.set(false); assert.equal(receiver.ready(), true); assert.ok(wakes >= before + 2)
        const dismiss = () => dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Dismiss notice"]')
        assert.ok(dismiss()); await act(async () => dismiss()!.click()); assert.equal(dismiss(), null)
        await act(async () => inbox.set({ ...inbox.getSnapshot(), record: { ...record, id: 'next' } }))
        assert.ok(dismiss())
        await act(async () => state.set({ ...state.getSnapshot(), draft: '', draftRev: 2 })); assert.equal(dismiss(), null)
        await act(async () => state.set({ ...state.getSnapshot(), draft: 'another draft', draftRev: 3 })); assert.equal(dismiss(), null)
        assert.equal(inbox.getSnapshot().record?.id, 'next')
    } finally {
        await act(async () => root.unmount()); stop(); dom.window.close()
        for (const key of Object.keys(globals)) {
            const descriptor = previous[key]
            if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key)
        }
    }
})
