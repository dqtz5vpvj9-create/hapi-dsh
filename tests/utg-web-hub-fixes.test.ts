import assert from 'node:assert/strict'
import test from 'node:test'
import { IncomingMessage, ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { Tunnel } from '../src/runner/tunnel.ts'
import { encodeDataFrame } from '../src/runner/protocol.ts'
import { RemoteOutbox } from '../src/client/remote-outbox.ts'
import { BrowserStorage } from './fixtures/browser-storage.ts'
import { Socket } from 'node:net'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { HostBootQueue } from '../src/client/surface/host-boot-queue.ts'
import { TerminalInputControls, type TerminalPublicView } from '../src/client/source-terminal/input.ts'
import { AggregateLoadGate } from '../src/client/seamless/concurrency.ts'
import { parseSessionResourceId } from '../src/shared/session-resource-id.ts'
import { hasStoredComposerDraft } from '../src/client/composer-autosave.ts'
import { FederationHub } from '../src/hub/federation.ts'
import { ForeignSourceNotifications } from '../src/workspace/foreign-attention.ts'
import { SourceNotificationObserver } from '../src/workspace/notification-events.ts'
import { ReadStateService } from '../src/workspace/read-state-service.ts'
import { createWebPushTransport, PushTransportError } from '../src/workspace/notification-service.ts'
import { sessionFolder } from '../src/workspace/presentation.ts'
import { sourceSessionId } from '../src/remote/protocol.ts'

const context = { scope: { accountId: 'fixture', origin: 'https://workspace.example' }, authorizeSource() {} }

test('preferred host boots before overdue work and a failed boot releases its slot', async t => {
    const clock = t.mock.timers
    clock.enable({ apis: ['Date', 'setTimeout'] })
    const queue = new HostBootQueue(() => 'selected'), order: string[] = []
    t.after(() => queue.dispose())
    queue.add('background', async () => { order.push('background') })
    clock.setTime(7_000)
    queue.add('selected', async () => { order.push('selected'); throw new Error('offline') })
    clock.tick(1)
    await Promise.resolve()
    clock.tick(1)
    assert.deepEqual(order, ['selected', 'background'])
})

test('terminal gestures resume after acknowledging a lower-revision snapshot', () => {
    let render = { revision: 8, frame: { type: 'snapshot', screen: '\x1b[?1049h' } }
    let observe = () => {}
    const original = { state: { getSnapshot: () => ({ render, writable: true, phase: 'connected',
        info: { state: 'running' }, environment: { scrollback: 100 } }),
        subscribe(listener: () => void) { observe = listener; return () => {} } }, acknowledge() {} } as unknown as TerminalPublicView
    const controls = new TerminalInputControls(original)
    controls.view.acknowledge(8); assert.equal(controls.gestureMode, 'alternate')
    render = { revision: 1, frame: { type: 'snapshot', screen: '' } }
    observe(); assert.equal(controls.gestureMode, 'blocked')
    controls.view.acknowledge(1); assert.equal(controls.gestureMode, 'normal')
})

test('release wakes a waiting pane after another listener throws', () => {
    const gate = new AggregateLoadGate({ maxConcurrent: 1 })
    assert.ok(gate.tryStart(0).allowed)
    let resumed = false
    gate.subscribe(() => { throw new Error('retired pane') })
    gate.subscribe(() => { resumed = gate.tryStart(1).allowed })
    gate.release()
    assert.ok(resumed)
})

test('invalid escapes use the invalid remote address contract', () => {
    for (const id of ['hapi-remote:%:valid', 'hapi-remote:valid:%']) {
        assert.throws(() => parseSessionResourceId(id), { name: 'Error', message: 'Invalid remote conversation address' })
    }
})

test('unreadable composer records protect the original session from automatic cleanup', () => {
    for (const raw of ['{', '[123]']) assert.equal(hasStoredComposerDraft({ getItem: () => raw, setItem() {} }, 'draft'), true)
})

test('HTTP proxy ends a malformed upstream path with 400', async () => {
    const hub = new FederationHub({ credentialsFile: 'unused' })
    const request = new IncomingMessage(new Socket())
    request.url = '/hapi-dsh/machine/runner//bad'
    const response = new ServerResponse(request)
    await hub['proxyHttp'](request, response)
    assert.equal(response.statusCode, 400)
    assert.ok(response.writableEnded)
})

test('foreign discovery retries a transient error without a pairing update', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let calls = 0
    const states: (string | null)[] = []
    const observer = new SourceNotificationObserver(async () => {})
    const manager = new ForeignSourceNotifications({ context, observer, status: (_, state) => states.push(state),
        catalog: { machines: () => [{ id: 'runner', online: true }], subscribe: () => () => {},
            async listSources() { if (++calls === 1) throw new Error('503'); return [] },
            feed: () => assert.fail('empty catalog') } })
    t.after(async () => { await manager.close(); await observer.close() })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(states.at(-1), 'recovering')
    t.mock.timers.tick(2_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(calls, 2); assert.equal(states.at(-1), null)
})

test('cross-epoch receipts respect both the latest seen time and manual unread time', async t => {
    const service = new ReadStateService({ path: ':memory:' }); t.after(() => service.close())
    const identity = { machineId: 'machine', sourceId: 'source', engine: 'codex', nativeId: 'thread' }
    const source = { kind: 'hhpi' as const, hostId: 'local', sessionId: sourceSessionId(identity), identity }
    let revision = 0, opSeq = 0
    const seen = async (epoch: string, at: number) => {
        const res = await service.appReadStateWrite(context, { source, deviceId: 'device',
            operationId: String(++opSeq), expectedRevision: revision, intent: { kind: 'seen', position: { kind: 'hhpi', epoch, seq: 1 }, at } })
        revision = res.state.revision
        return res
    }
    const first = await seen('current', 100)
    assert.deepEqual((await seen('old', 90)).state.seen, first.state.seen)
    const marked = await service.appReadStateWrite(context, { source, deviceId: 'device', operationId: 'mark', expectedRevision: revision, intent: { kind: 'unread', at: 120 } })
    revision = marked.state.revision
    const stale = await seen('old', 110)
    assert.deepEqual(stale.state.seen, first.state.seen); assert.equal(stale.state.manualUnreadAt, 120)
    const accepted = await seen('new', 120)
    assert.equal(accepted.state.manualUnreadAt, null); assert.equal(accepted.state.seen?.at, 120)
})

test('empty Retry-After leaves retry delay unspecified, explicit zero is preserved', async () => {
    for (const [header, expected] of [['', undefined], [' ', undefined], ['0', 0]] as const) {
        const push = createWebPushTransport(async () => { throw { statusCode: 429, headers: { 'retry-after': header } } },
            { subject: 'fixture', publicKey: 'fixture', privateKey: 'fixture' })
        await assert.rejects(push.send({ endpoint: 'https://push.example', keys: { auth: 'fixture', p256dh: 'fixture' } },
            { tag: 'fixture', title: '', body: '', data: { type: 'app-notification', notificationId: 'fixture', scope: context.scope, deviceId: 'fixture' } },
            { ttlSeconds: 1, timeoutMs: 1, signal: new AbortController().signal }),
            error => error instanceof PushTransportError && error.statusCode === 429 && error.retryAfterMs === expected)
    }
})

test('drive letter case shares a folder key while preserving the source spelling', () => {
    const folder = (cwd: string) => sessionFolder({ id: 's' as SessionId, sourceSessionId: 's', hostId: 'local', hostLabel: 'Primary',
        displayTitle: 's', hostOnline: true, archived: false, pinned: false, blank: false, running: false, updatedAt: 1, retainedBy: {}, cwd })
    const lower = folder('c:\\Repo')
    assert.equal(lower.key, folder('C:\\Repo').key)
    assert.equal(lower.path, 'c:\\Repo')
    assert.notEqual(lower.key, folder('C:\\repo').key)
})

test('tunnel processes binary body only after its asynchronous response head completes', async t => {
    const sent: string[] = [], received: string[] = []
    const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0,
        send(text: string, done: () => void) { sent.push(JSON.parse(text).type); done() }, close() {} })
    const head = Promise.withResolvers<void>()
    const tunnel = new Tunnel(socket as unknown as WebSocket, async frame => {
        received.push(frame.type)
        if (frame.type === 'http-head') await head.promise
    }, () => {})
    t.after(() => tunnel.close())
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'http-head', id: 'channel', status: 200, headers: [] })), false)
    socket.emit('message', encodeDataFrame({ type: 'data', id: 'channel', ticket: 'ticket', lane: 'response', data: Buffer.from('body') }), true)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(received, ['http-head']); assert.deepEqual(sent, [])
    head.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(received, ['http-head', 'data']); assert.deepEqual(sent, ['ack'])
})

test('closing an outbox rejects its waiting submit and retains the durable draft', async () => {
    const storage = new BrowserStorage()
    const outbox = new RemoteOutbox(async () => assert.fail('offline catalog cannot send'))
    outbox.setStorage({ storage, scope: 'fixture' })
    const delivery = outbox.submit({ kind: 'send', sessionId: 'hhpi:source:fixture:codex:thread', operationId: 'fixture-id', text: 'draft' })
    await new Promise<void>(resolve => setImmediate(resolve))
    outbox.dispose()
    await assert.rejects(delivery, { name: 'AbortError' })
    assert.equal(storage.length, 1)
})
