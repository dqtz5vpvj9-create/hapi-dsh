import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, onTestFinished, test, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SourceEntry, SourcePage } from '../../src/remote/protocol.ts'
import { RemoteSourceHistory } from '../../src/client/remote-history.ts'
import { RemotePaneSession } from '../../src/client/remote-reading-session.ts'
import { RemoteSessionState } from '../../src/client/remote-session-state.ts'
import { TurnTimelineScrubber } from '../../src/client/turn-timeline-scrubber.tsx'
import { publishPaneMountedChat } from '../../src/client/mounted-chat-control.ts'
import { zh, type WorkspaceTranslate } from '../../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-api-session-controller/client', () => import('../fixtures/client-session-contract.ts'))

const budget = { events: 200, bytes: 1024 * 1024, nodes: 200 }
const source = { id: 'hhpi:m:s:codex:t' } as SourcePage['session']
const row = (seq: number, type: string, data: object): SourceEntry => ({
    type: 'event', event: { type, seq, time: seq, surfaceOp: 'append', data },
} as SourceEntry)
const user = (seq: number, title: string) => row(seq, 'user/message', { content: [{ type: 'text', text: title }] })
const start = (seq: number, turn: number) => row(seq, 'turn/start', { turn })
function page(entries: SourceEntry[], context: number[], before: number, after: number): SourcePage {
    return { session: source, epoch: 'epoch', version: 1, entries, context, before, after, hasBefore: true, hasAfter: false }
}
const initial = page([start(1, 1), user(3, '第一问'), start(4, 2), user(5, '第二问'),
    row(6, 'tool/call', { turn: 2, name: 'read_file', callId: 'r' })], [1, 4], 3, 6)
const signal = new AbortController().signal
const idle = () => () => {}
function history(read: (request: import('../../src/remote/protocol.ts').SourceReadRequest) => Promise<SourcePage>) {
    const result = new RemoteSourceHistory(source.id, { read, async *changes() {} })
    onTestFinished(() => result.dispose())
    return result
}

test('page extension and recovery merge preserve a body row from either side', async () => {
    const adjacent = page([start(1, 1), user(2, '开头'), user(3, '第一问'), start(4, 2)], [1, 3], 2, 4)
    const owner = history(async request => request.before ? adjacent : initial)
    const feed = await owner.openView('a', budget)
    feed.publication!.accept(feed.initial.version)
    expect(owner.isWindowBodySeq('a', feed.initial.version, 4)).toBe(false)
    const next = await feed.read({ kind: 'before', cursor: feed.initial.before! }, budget, signal)
    expect(owner.isWindowBodySeq('a', next.version, 4)).toBe(false)
    feed.publication!.accept(next.version)
    for (const seq of [3, 4]) expect(owner.isWindowBodySeq('a', next.version, seq)).toBe(true)
    expect(owner.isWindowBodySeq('a', next.version, 1)).toBe(false)
    expect(owner.isWindowBodySeq('a', feed.initial.version, 3)).toBe(false)
    for (const pages of [[initial, adjacent], [adjacent, initial]])
        expect(new RemoteSessionState().merge(pages, 'epoch', 1, source).context).toEqual([1])
})

test('a resident click cancels a delayed seek and older page; context-only and foreign panes cannot satisfy the click', async () => {
    const owner = history(async () => initial)
    const feed = await owner.openView('pane', budget)
    feed.publication!.accept(feed.initial.version)
    const snapshot = { ...feed.initial, phase: 'ready' }
    const release = Promise.withResolvers<void>()
    let landed = 5
    // Only the official reader transaction is controlled. Its final commit checks the supplied signal.
    const read = vi.fn(async (request, abort: AbortSignal) => {
        await release.promise
        abort.throwIfAborted()
        landed = request.target?.seq ?? 5
        return snapshot
    })
    const pane = new RemotePaneSession({ sessionId: source.id, history: owner, subscribe: idle, getSnapshot: () => ({}),
        registerDeliveryReader: idle, reconcilePublishedSubmissions() {} } as never, Promise.resolve({} as never), 'pane')
    onTestFinished(() => pane.dispose())
    pane.attach({ viewId: 'pane', snapshot: { getSnapshot: () => snapshot, subscribe: idle }, read } as never)
    const older = pane.loadOlder(), a = pane.loadThrough(SessionSeq(30))
    await pane.loadThrough(SessionSeq(3))
    expect(read).toHaveBeenCalledTimes(2)
    expect(read.mock.calls.every(([, abort]) => abort.aborted)).toBe(true)
    const context = pane.loadThrough(SessionSeq(1))
    expect(read.mock.lastCall![0]).toEqual({ kind: 'around', target: { key: '1', seq: 1 } })
    const latest = pane.returnToLive()
    expect(read.mock.calls[2]![1].aborted).toBe(true)
    release.resolve()
    expect((await Promise.allSettled([older, a, context])).map(x => x.status)).toEqual(['rejected', 'rejected', 'rejected'])
    await latest
    expect(landed).toBe(5)
    expect(owner.isWindowBodySeq('other-pane', snapshot.version, 3)).toBe(false)
})

test('resident summaries prefer the first body user message, and a supplied directory adds nonresident turns', async () => {
    const extended = { ...page([start(1, 1), user(2, 'context title'),
        row(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '回答' }] } }),
        user(4, '问'.repeat(120)), row(5, 'tool/call', { turn: 1 }), start(6, 2),
        row(7, 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '第二回合' }] } })], [1, 2, 6], 3, 7) }
    const supplied = { turn: 3, anchorSeq: 90, title: '远端', toolCount: 8, time: 12 }
    const owner = history(async request => request.around ? { ...extended, turns: [supplied] } : extended)
    await owner.openView('pane', budget)
    expect(owner.turnDirectory.getSnapshot()).toEqual([
        { turn: 1, anchorSeq: 4, time: 4, title: '问'.repeat(80), toolCount: 1 },
        { turn: 2, anchorSeq: 7, time: 7, title: '第二回合', toolCount: 0 },
    ])
    await owner.page({ around: 90 }, signal)
    expect(owner.turnDirectory.getSnapshot().at(-1)).toEqual(supplied)
})

test('sparse turns preview as 1/2 and 2/2; only the last committed turn reaches the mounted Chat', async () => {
    const owner = history(async () => page([start(1, 11775), user(3, '第一问'), start(4, 11777), user(5, '第二问'),
        row(6, 'tool/call', { turn: 11777, name: 'read_file', callId: 'r' })], [1, 4], 3, 6))
    const first = await owner.openView('pane', budget)
    const root = document.createElement('div')
    document.body.append(root)
    onTestFinished(() => { publishPaneMountedChat(root, null); root.remove() })
    const reveal = vi.fn(), toLatest = vi.fn()
    publishPaneMountedChat(root, { read: () => ({ following: true }), subscribe: idle, reveal, toLatest } as never)
    const pending = Promise.withResolvers<void>()
    const session = { sourceEpoch: 'epoch', turnDirectory: owner.turnDirectory, loadThrough: vi.fn()
        .mockReturnValueOnce(pending.promise).mockResolvedValue(undefined), returnToLive: vi.fn().mockResolvedValue(true),
        readingView: { snapshot: { getSnapshot: () => first.initial }, reads: { get: () => ({ nodes: {
            values: () => [3, 5].map(seq => ({ kind: 'user', key: 'message-' + seq, anchorSeq: seq })),
        } }) } } }
    const t: WorkspaceTranslate = (key, args = {}) => zh[key].replace(/\{(\w+)\}/g, (_, name) => String(args[name]))
    render(<TurnTimelineScrubber session={session as never} t={t} owner={root} language="zh-CN"/>, { container: root })
    fireEvent.click(screen.getByRole('button', { name: /回合 2\/2/ }))
    const slider = screen.getByRole('slider')
    const list = within(screen.getByRole('list'))
    fireEvent.pointerEnter(list.getByRole('button', { name: /第二问/ }))
    expect(screen.getByText('✦ 1 次工具调用')).toBeVisible()
    fireEvent.change(slider, { target: { value: '0' } })
    expect(screen.getByRole('button', { name: /回合 1\/2/ })).toBeVisible()
    expect(slider).toHaveAttribute('aria-valuetext', '回合 1')
    expect(root.textContent).not.toMatch(/11775|11777/)
    expect(screen.getByText('✦ 0 次工具调用')).toBeVisible()
    expect(session.loadThrough).not.toHaveBeenCalled()
    fireEvent.pointerUp(slider)
    expect(session.loadThrough.mock.calls[0]![0]).toBe(3)
    fireEvent.click(list.getByRole('button', { name: /第二问/ }))
    await waitFor(() => expect(reveal).toHaveBeenCalledWith({ key: 'message-5', seq: 5 }, expect.anything()))
    await act(async () => pending.resolve())
    expect(reveal).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /回合 2\/2/ }))
    const toLatestBtn = screen.getByRole('button', { name: /回到最新/ })
    expect(toLatestBtn).toBeVisible()
    fireEvent.click(toLatestBtn)
    await waitFor(() => expect(toLatest).toHaveBeenCalledOnce())
    expect(session.returnToLive).toHaveBeenCalledOnce()
})

test('a single known turn has no scrubber; a second turn makes navigation available', async () => {
    const one = page([start(1, 1), user(3, '第一问')], [1], 3, 3)
    const owner = history(async request => request.around ? initial : one)
    await owner.openView('pane', budget)
    const session = { turnDirectory: owner.turnDirectory, sourceEpoch: 'epoch' }
    const root = document.createElement('div')
    render(<TurnTimelineScrubber session={session as never} owner={root} t={(key, args = {}) => zh[key].replace(/\{(\w+)\}/g, (_, name) => String(args[name]))} language="zh-CN"/>)
    expect(screen.queryByRole('navigation')).toBeNull()
    await act(() => owner.page({ around: 5 }, signal))
    expect(screen.getByRole('button', { name: /回合 1\/2/ })).toBeVisible()
})

test('a long directory filters by original ordinal and jumps to an artifact outside the mounted rows', () => {
    const turns = Array.from({ length: 190 }, (_, i) => ({ turn: i + 22, title: 'subject ' + i, anchorSeq: i + 100, time: i, toolCount: 0 }))
    const entries = [row(101, 'tool/call', { turn: 23, name: 'write_file', callId: 'artifact',
        arguments: JSON.stringify({ Path: '/u/.gemini/antigravity-cli/brain/thread/outline.json' }) })]
    const loadThrough = vi.fn(() => new Promise<void>(() => {}))
    const session = { sourceEpoch: 'a', turnDirectory: { subscribe: idle, getSnapshot: () => turns }, loadThrough,
        readingView: { snapshot: { subscribe: idle, getSnapshot: () => ({ entries }) } } }
    render(<TurnTimelineScrubber owner={document.body} t={(key, args = {}) => zh[key].replace(/\{(\w+)\}/g, (_, name) => String(args[name]))}
        session={session as never} language="zh"/>)
    fireEvent.click(screen.getByRole('button', { name: /1\/190/ }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'subject 188' } })
    expect(within(screen.getByRole('list')).getAllByRole('button')).toHaveLength(1)
    expect(screen.getByRole('button', { name: /回合 189/ })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'outline.json' }))
    expect(loadThrough).toHaveBeenCalledWith(101, expect.any(AbortSignal))
})
