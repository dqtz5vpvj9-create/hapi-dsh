import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkspaceController, sessionResourceId, type WorkspaceOptions } from '../../src/client/controller.ts'
import { SessionSidebar } from '../../src/client/ui.tsx'
import { RemoteSessions } from '../../src/client/remote-sessions.ts'
import { createWorkspaceNotifications } from '../../src/workspace/notifications.ts'
import { zh } from '../../src/client/locales.ts'
import type { SessionSidebarProps } from '../../src/client/slots.ts'
import { sourceSessionId, type SourceSession } from '../../src/remote/protocol.ts'
import type { HhpiRemoteApi } from '../../src/hhpi-api.ts'

vi.mock('@deepseek-ai/dsh-api-session-controller/client', () => import('../fixtures/client-session-contract.ts'))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives)

function list(rows: [string, string, number][]): SessionListState {
    const byId = Object.fromEntries(rows.map(([name, cwd, updatedAt]) => [name, { id: name as SessionId, displayTitle: name,
        cwd, updatedAt, running: false, blank: false, retainedBy: {} }]))
    return { byId, ids: Object.keys(byId) as SessionId[], phase: 'ready', projectionsBySession: {} }
}

function sidebar(sessions: WorkspaceOptions['sessions'], pinnedSessionIds: string[] = [], archivedSessionIds: string[] = []) {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const controller = new WorkspaceController({ sessions, navigation: {} as WorkspaceOptions['navigation'], storageKey: 'directory-experience' })
    const props = { controller, wide: true, expandSidebar() {}, t: (key: keyof typeof zh) => zh[key],
        useWorkspaces: (select: Function) => select({ pinnedSessionIds, archivedSessionIds }) } as unknown as SessionSidebarProps
    const view = render(<SessionSidebar {...props}/>)
    onTestFinished(() => { view.unmount(); controller.dispose() })
    return controller
}
const localId = (name: string) => sessionResourceId('local', name)
const row = (name: string) => within(document.querySelector<HTMLElement>(`[data-session-row="${localId(name)}"]`)!)

test('刚刚 keeps live rows still until a new arrival or unread transition, then expires by source time', () => {
    vi.useFakeTimers({ now: new Date(2026, 9, 20, 12, 0, 10) })
    onTestFinished(() => { vi.useRealTimers() })
    const now = Date.now()
    const catalog = (a: number, b: number, c: number) => list([
        ['MPT', '/a', now - a], ['PWSH', '/b', now - b], ['C', '/c', now - c], ['Pin', '/p', now - 120_000],
    ])
    let state = catalog(40_000, 30_000, 90_000)
    const listeners = new Set<() => void>()
    const sessions = { list: { getSnapshot: () => state, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } } }
    const controller = sidebar(sessions as unknown as WorkspaceOptions['sessions'], [localId('Pin')])
    controller.sidebar.installReadActions({ canMarkSeen: () => true, markSeen() {} })
    const update = (next: SessionListState) => act(() => {
        state = next
        for (const fn of listeners) fn()
    })
    const order = (...ids: string[]) => expect([...document.querySelectorAll('[data-session-row]')]
        .map(el => el.getAttribute('data-session-row'))).toEqual(['Pin', ...ids].map(localId))
    expect(row('MPT').queryByText('💬')).toBeNull()
    expect(row('PWSH').getByText('🖥️')).toBeTruthy()
    order('PWSH', 'MPT', 'C')
    update(catalog(20_000, 30_000, 90_000))
    order('PWSH', 'MPT', 'C')
    update(catalog(20_000, 30_000, 25_000))
    order('C', 'PWSH', 'MPT')
    const unread = (age: number, unread: boolean) => act(() =>
        controller.sidebar.setSourceUnread([{ id: localId('PWSH'), updatedAt: now - age, unread }]))
    unread(30_000, true)
    order('PWSH', 'C', 'MPT')
    act(() => controller.sidebar.markUnread(localId('MPT'), now - 20_000))
    order('MPT', 'PWSH', 'C')
    // The catalog refresh and confirmation of the same unread arrive separately.
    update(catalog(20_000, 29_000, 5_000))
    order('MPT', 'PWSH', 'C')
    unread(29_000, true)
    order('MPT', 'PWSH', 'C')
    unread(29_000, false)
    order('MPT', 'PWSH', 'C')
    unread(29_000, true)
    order('PWSH', 'MPT', 'C')
    act(() => vi.advanceTimersByTime(31_000))
    order('MPT', 'C', 'PWSH')
    expect(row('PWSH').queryByText('刚刚')).toBeNull()
    update(catalog(20_000, -30_000, 5_000))
    order('PWSH', 'MPT', 'C')
})

test('directory mode follows live folder and child times, preserves manual order and updates Recent immediately', () => {
    let state = list([['A', '/first', 5], ['B', '/second', 2], ['C', '/second', 1], ['D', '/manual', 0]])
    const listeners = new Set<() => void>()
    const sessions = { list: { getSnapshot: () => state, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } } }
    const controller = sidebar(sessions as unknown as WorkspaceOptions['sessions'])
    act(() => controller.sidebar.change({ folderOrder: [JSON.stringify(['local', '/manual'])] }))
    const toggle = within(screen.getByRole('group', { name: '会话分组方式' }))
    expect(toggle.getByRole('button', { name: '时间' })).toHaveAttribute('aria-pressed', 'true')
    act(() => {
        state = list([['A', '/first', 5], ['B', '/second', 2], ['C', '/second', 10], ['D', '/manual', 0]])
        for (const fn of listeners) fn()
    })
    expect(document.querySelector('[data-session-row]')).toHaveAttribute('data-session-row', localId('C'))
    fireEvent.click(toggle.getByRole('button', { name: '目录' }))
    expect(toggle.getByRole('button', { name: '目录' })).toHaveAttribute('aria-pressed', 'true')
    expect([...document.querySelectorAll('.hapi-folder-name')].map(el => el.textContent)).toEqual(['manual', 'second', 'first'])
    expect([...document.querySelectorAll('.hapi-folder:nth-of-type(2) [data-session-row]')].map(el => el.getAttribute('data-session-row'))).toEqual(['C', 'B'].map(localId))
    fireEvent.click(toggle.getByRole('button', { name: '时间' }))
    expect(document.querySelector('[data-session-row]')).toHaveAttribute('data-session-row', localId('C'))
})

test('quick actions use the selected row and leave the current pane and context menu intact', () => {
    const state = list([['A', '/repo', 1], ['B', '/repo', 2], ['Archived', '/repo', 3]])
    const controller = sidebar({ list: { getSnapshot: () => state, subscribe: () => () => {} } } as unknown as WorkspaceOptions['sessions'], [localId('B')], [localId('Archived')])
    const open = vi.spyOn(controller, 'openSession').mockImplementation(() => {})
    const action = vi.spyOn(controller, 'sessionAction').mockResolvedValue()
    const outer = vi.fn()
    document.body.addEventListener('click', outer)
    onTestFinished(() => document.body.removeEventListener('click', outer))
    fireEvent.click(row('A').getByRole('button', { name: '分屏打开' }))
    expect(open.mock.calls).toEqual([[localId('A'), 'horizontal']])
    fireEvent.click(row('A').getByRole('button', { name: '置顶' }))
    expect(action).toHaveBeenLastCalledWith(localId('A'), 'pin')
    fireEvent.click(row('B').getByRole('button', { name: '取消置顶' }))
    expect(action).toHaveBeenLastCalledWith(localId('B'), 'unpin')
    fireEvent.click(row('B').getByRole('button', { name: '归档' }))
    expect(outer).not.toHaveBeenCalled()
    fireEvent.contextMenu(row('B').getByRole('button', { name: /B.*repo/ }))
    expect(screen.getByRole('menuitem', { name: '分屏打开' })).toBeInTheDocument()
    act(() => {
        controller.sidebar.markUnread(localId('B'), 2)
        controller.sidebar.setReadStatus(localId('B'), 'unavailable')
        controller.sidebar.setReadStatus(localId('A'), 'pending')
    })
    expect(document.querySelector('.hapi-session-read-state')).toBeNull()
    act(() => controller.sidebar.setReadStatus(localId('A'), 'error'))
    expect(row('A').getByRole('status', { name: /Read sync delayed|阅读状态同步延迟/ })).toHaveTextContent('·')
    const markRead = screen.getByRole('menuitem', { name: zh.markRead })
    expect(markRead).toBeEnabled()
    fireEvent.click(markRead)
    expect(controller.sidebar.isUnread(localId('B'), 2)).toBe(false)
    expect(screen.queryByRole('menu')).toBeNull()
    act(() => controller.sidebar.markUnread(localId('A'), 1))
    // jsdom lacks modal lifecycle methods. Keep the production dialog DOM.
    for (const method of ['showModal', 'close'] as const) {
        const previous = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, method)
        Object.defineProperty(HTMLDialogElement.prototype, method, { configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal' } })
        onTestFinished(() => {
            if (previous) Object.defineProperty(HTMLDialogElement.prototype, method, previous)
            else Reflect.deleteProperty(HTMLDialogElement.prototype, method)
        })
    }
    fireEvent.click(screen.getByRole('button', { name: zh.sidebarOptions }))
    const markAll = document.querySelector<HTMLButtonElement>('.hapi-mark-all')!
    expect(markAll).toBeEnabled()
    fireEvent.click(markAll)
    expect(controller.sidebar.isUnread(localId('A'), 1)).toBe(false)
    expect(markAll).toBeDisabled()
    const showArchived = screen.getByLabelText(zh.showArchived)
    fireEvent.click(showArchived)
    expect(showArchived).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: zh.dismiss }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(row('Archived').getByRole('button', { name: '取消归档' }))
    expect(action.mock.calls).toEqual([[localId('A'), 'pin'], [localId('B'), 'unpin'], [localId('B'), 'archive'], [localId('Archived'), 'unarchive']])
})

test('a remote Antigravity parent expands its original children with role and custom titles', async () => {
    const state = list([])
    const original = { list: { getSnapshot: () => state, subscribe: () => () => {} }, refresh: vi.fn() } as unknown as import('@deepseek-ai/dsh-api-session-controller/client').ISessions
    const source = (nativeId: string, title: string, agentRole?: string) => {
        const identity = { nativeId, sourceId: 'source', machineId: 'machine', engine: 'antigravity' }
        return { ...identity, id: sourceSessionId(identity), cwd: '/repo', title, updatedAt: 10, status: 'idle', activeTurnId: null, pendingRequests: [],
            capabilities: { send: true, cancel: false, approve: false, files: false, steer: false },
            agent: { provider: 'agy', model: 'model', ...(agentRole ? { parentNativeId: 'parent', agentRole } : {}) } } satisfies SourceSession
    }
    const parent = source('parent', '调度'), one = source('one', 'Antigravity', '" 文档审阅 "'), two = source('two', '已命名', '助手')
    const three = source('three', '"Frontend & UX Auditor"', 'Frontend & UX Auditor')
    const remote = new RemoteSessions({} as Context, original, { catalog: async () => ({ ok: true, value: {
        protocol: 1, legacyHapi: false, sources: [], sessions: structuredClone([one, parent, two, three]) } }) } as unknown as HhpiRemoteApi)
    onTestFinished(() => remote.dispose())
    await remote.refresh()
    const catalog = remote.list.getSnapshot().byId[parent.id as SessionId]?.projectionValues?.subagentCatalog
    expect(catalog?.map(entry => entry.label)).toEqual(['文档审阅', '已命名', 'Frontend & UX Auditor'])
    const parentRow = remote.list.getSnapshot().byId[parent.id as SessionId]
    await remote.refresh()
    expect(remote.list.getSnapshot().byId[parent.id as SessionId]).toBe(parentRow)
    three.title = 'Auditor'
    await remote.refresh()
    expect(remote.list.getSnapshot().byId[parent.id as SessionId]?.projectionValues?.subagentCatalog?.[2]?.label).toBe('Auditor')
    const controller = sidebar(remote)
    act(() => controller.sidebar.setSourceUnread([one, two, three].map(child => ({
        id: child.id, updatedAt: child.updatedAt, unread: true,
    }))))
    expect(screen.getByRole('button', { name: '0 未读' })).toBeVisible()
    const toggle = screen.getByRole('button', { name: /调度/, expanded: false })
    expect(toggle).toHaveTextContent('3')
    expect(screen.queryByText('文档审阅')).toBeNull()
    fireEvent.click(toggle)
    expect(screen.getByText('文档审阅')).toBeVisible()
    expect(screen.getByText('已命名')).toBeVisible()
})

test('switching grouping preserves the selected engine and unread sessions', () => {
    const first = 'hhpi:machine:source:antigravity:first', second = 'hhpi:machine:source:antigravity:second'
    const state = list([[first, '/project', 3], [second, '/project', 2], ['ordinary', '/project', 1]])
    const controller = sidebar({ list: { subscribe: () => () => {}, getSnapshot: () => state } } as unknown as WorkspaceOptions['sessions'])
    act(() => { controller.sidebar.markUnread(first, 3); controller.sidebar.markUnread('ordinary', 1) })
    const agyBtn = screen.getByRole('button', { name: 'Antigravity' })
    fireEvent.click(agyBtn)
    expect(agyBtn).toHaveAttribute('aria-pressed', 'true')
    const unreadBtn = screen.getByRole('button', { name: '1 未读' })
    fireEvent.click(unreadBtn)
    expect(unreadBtn).toHaveAttribute('aria-pressed', 'true')
    for (const mode of ['目录', '时间']) {
        fireEvent.click(screen.getByRole('button', { name: mode }))
        expect(screen.getByRole('button', { name: 'Antigravity' })).toHaveAttribute('aria-pressed', 'true')
        expect([...document.querySelectorAll('[data-session-row]')].map(el => el.getAttribute('data-session-row'))).toEqual([first])
    }
})

test('a user-created side conversation remains distinct from subagent work', () => {
    const state = list([['Parent', '/project', 1], ['Child', '/project', 2], ['Other', '/project', 3]])
    Object.assign(state.byId['Child' as SessionId]!, { parentId: 'Parent', origin: 'side' })
    const controller = sidebar({ list: { subscribe: () => () => {}, getSnapshot: () => state } } as unknown as WorkspaceOptions['sessions'])
    act(() => { controller.sidebar.markUnread(localId('Child'), 2); controller.sidebar.markUnread(localId('Parent'), 1) })
    fireEvent.click(screen.getByRole('button', { name: '1 未读' }))
    expect([...document.querySelectorAll('[data-session-row]')].map(el => el.getAttribute('data-session-row'))).toEqual([localId('Parent'), localId('Child')])
})


test('subagent replies cannot light up the parent, a pinned row, the unread filter or the app badge', () => {
    const state = list(['Parent', 'Child', 'Pinned', 'Orphan', 'Legacy'].map(name => [name, '/project', 5]))
    Object.assign(state.byId['Child' as SessionId]!, { parentId: 'Parent', origin: 'subagent' })
    Object.assign(state.byId['Pinned' as SessionId]!, { parentId: 'Parent', origin: 'subagent' })
    Object.assign(state.byId['Orphan' as SessionId]!, { origin: 'subagent' })
    Object.assign(state.byId['Legacy' as SessionId]!, { parentId: 'Missing' })
    const controller = sidebar({ list: { subscribe: () => () => {}, getSnapshot: () => state } } as unknown as WorkspaceOptions['sessions'], [localId('Pinned')])
    const bridge = createWorkspaceNotifications(controller)
    onTestFinished(() => bridge.dispose())
    bridge.readStatus('ready')
    const update = (parent: boolean) => act(() => controller.sidebar.setSourceUnread(state.ids.map(name => ({
        id: localId(name), updatedAt: 5, unread: name !== 'Parent' || parent,
    }))))
    update(false)
    expect(screen.getByRole('button', { name: '0 未读' })).toBeVisible()
    expect(bridge.getUnreadCount()).toBe(0)
    expect(document.querySelector('[data-unread]')).toBeNull()
    expect(controller.sidebar.unreadState(localId('Pinned'), 5)).toBe(false)
    expect(screen.queryByRole('button', { name: '全部已读' })).toBeNull()
    update(true)
    expect(bridge.getUnreadCount()).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: '1 未读' }))
    expect([...document.querySelectorAll('[data-session-row]')].map(el => el.getAttribute('data-session-row'))).toEqual([localId('Parent')])
    update(false)
    expect(bridge.getUnreadCount()).toBe(0)
})
