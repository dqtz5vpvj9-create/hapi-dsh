import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import { bindRemoteReadingOwner } from '../src/client/remote-reading-owner.ts'
import { installSeamlessHistory, type SeamlessHistoryEvent } from '../src/client/seamless/controller.ts'
import { installSharedMountedChatConsumer, resolveMountedChatLatestForPane,
    type MountedChatConsumerV1, type MountedChatControlV1 } from '../src/client/mounted-chat-control.ts'

const sourceId = 'hhpi:machine:source:codex:thread'

test('shared Chat routes simultaneous latest reads to their own source panes and leaves ordinary navigation alone', async t => {
    const dom = new JSDOM('<main></main>')
    t.after(() => dom.window.close())
    const doc = dom.window.document
    let consumer!: MountedChatConsumerV1
    const ctx = { reflect: { provide(_key: string, service: MountedChatConsumerV1) { consumer = service } } } as unknown as Context
    const dispose = installSharedMountedChatConsumer(ctx, element => element.closest('section') ?? undefined,
        async () => { throw new Error('Unexpected canonical navigation') })
    t.after(dispose)
    const visits: string[] = []
    function mount(id: string, paneId: string) {
        const pane = doc.createElement('section'), chat = doc.createElement('div')
        chat.dataset.conversationSession = id
        pane.append(chat); doc.body.append(pane)
        if (id === sourceId) t.after(bindRemoteReadingOwner(pane, { binding: { session: { sessionId: id, readingView: {},
            returnToLive: async () => { visits.push(paneId); return true } } } } as unknown as SessionReference))
        const control: MountedChatControlV1 = {
            version: 1, subscribe: () => () => {}, read: () => ({ revision: 1, anchor: null, following: false, hasOlder: true, busy: false }),
            loadOlder: async () => {}, reveal: async () => {}, toLatest: signal => consumer.readLatest!(id, signal!),
        }
        consumer.onMountedChat!(control, chat)
        return resolveMountedChatLatestForPane(chat)
    }
    assert.equal(mount('ordinary', 'main'), undefined)
    await consumer.readLatest!('ordinary', new AbortController().signal)
    const left = mount(sourceId, 'left'), right = mount(sourceId, 'right')
    assert.ok(left && right)
    await Promise.all([right.toLatest(), left.toLatest()])
    assert.deepEqual(visits, ['right', 'left'])
})

test('bounded source paging honours burst and error cooldown even after crossing the ordinary session limit', async t => {
    const dom = new JSDOM(`<section class="hapi-pane" data-pane-id="main"><div data-conversation-content data-conversation-session="${sourceId}">
        <div data-conversation-scroll><div data-chat-flow><div data-chat-anchor-key="one"></div><div><button>Load earlier</button></div></div></div>
        </div></section>`, { pretendToBeVisual: true })
    t.after(() => dom.window.close())
    for (const key of ['MutationObserver', 'Element', 'HTMLElement', 'HTMLButtonElement'] as const) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key)
        Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] })
        t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key) })
    }
    const doc = dom.window.document, port = doc.querySelector<HTMLElement>('[data-conversation-scroll]')!
    Object.defineProperties(port, { clientHeight: { value: 500 }, scrollHeight: { value: 2000 } })
    let now = 10000, cursor = 100, count = 0
    const content = port.parentElement!, bottom = doc.createElement('button')
    bottom.className = 'toBottom'; content.append(bottom)
    let click!: EventListener
    const add = content.addEventListener.bind(content)
    t.mock.method(content, 'addEventListener', (type: string, listener: EventListener, options?: AddEventListenerOptions) => {
        if (type === 'click') click = listener
        add(type, listener, options)
    })
    const events: SeamlessHistoryEvent[] = []
    const first = Promise.withResolvers<void>(), frames: FrameRequestCallback[] = []
    dom.window.requestAnimationFrame = callback => frames.push(callback)
    const dispose = installSeamlessHistory(doc, { now: () => now,
        onEvent: event => events.push(event), maxAutomaticPagesPerSession: 1, budget: { maxRequestsPerBurst: 1, burstWindowMs: 100, failureCooldownMs: 900 },
        sourceWindowProgress: id => id === sourceId ? { before: { at: cursor, seq: 0 }, historyId: 'history', historyVersion: 1 } : undefined,
        returnToLive: () => { throw new Error('An ordinary click must reach the original Chat action') },
        loadOlderProgrammatically: async () => {
            count++
            if (count === 1) await first.promise
            if (count === 2) throw new Error('Temporary page error')
            if (count === 3) {
                const row = doc.createElement('div')
                row.dataset.chatAnchorKey = 'earlier'
                port.querySelector('[data-chat-flow]')!.prepend(row)
            }
            cursor--; return true
        },
    })
    try {
        const wheel = async () => {
            port.dispatchEvent(new dom.window.WheelEvent('wheel', { bubbles: true, deltaY: -120 }))
            await new Promise(resolve => setImmediate(resolve))
        }
        await wheel(); await wheel(); assert.equal(count, 1)
        assert.equal(events.some(event => event.type === 'committed'), false)
        first.resolve(); await new Promise(resolve => setImmediate(resolve))
        for (const frame of frames.splice(0)) frame(now)
        await wheel(); assert.equal(count, 1)
        now += 150; await wheel(); assert.equal(count, 2)
        now += 200; await wheel(); assert.equal(count, 2)
        now += 800; await wheel(); assert.equal(count, 3)
        assert.equal(events.filter(event => event.type === 'committed').length, 2)
        assert.equal(port.querySelector('[data-chat-flow]')?.firstElementChild?.getAttribute('data-chat-anchor-key'), 'earlier')
        content.dataset.conversationSession = 'ordinary'
        // jsdom cannot construct a trusted click. Exercise the installed capture listener.
        let intercepted = false
        click({ target: bottom, isTrusted: true, preventDefault() { intercepted = true }, stopPropagation() { intercepted = true } } as unknown as MouseEvent)
        assert.equal(intercepted, false)
    } finally { dispose() }
})
