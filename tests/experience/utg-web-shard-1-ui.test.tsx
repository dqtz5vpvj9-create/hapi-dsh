import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkspaceController, sessionResourceId, type WorkspaceHost, type WorkspaceOptions } from '../../src/client/controller.ts'
import { initialWorkspace } from '../../src/client/model.ts'
import { Dialog, SessionSidebar, WorkspaceRoot } from '../../src/client/ui.tsx'
import { en, zh, type WorkspaceKey } from '../../src/client/locales.ts'
import type { SessionSidebarProps, WorkspaceRootProps } from '../../src/client/slots.ts'
import { sourceSessionId, type SourceSession } from '../../src/remote/protocol.ts'

vi.mock('@deepseek-ai/dsh-api-session-controller/client', () => import('../fixtures/client-session-contract.ts'))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives)

const tZh = (key: WorkspaceKey, params?: Record<string, unknown>) =>
    zh[key].replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? ''))
const tEn = (key: WorkspaceKey, params?: Record<string, unknown>) =>
    en[key].replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? ''))

function installDomPolyfills(narrow = false) {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: narrow,
        media: query,
        addEventListener() {},
        removeEventListener() {},
    }))
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
    })
    const prevScroll = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = vi.fn()
    onTestFinished(() => { Element.prototype.scrollIntoView = prevScroll })
    for (const method of ['showModal', 'close'] as const) {
        const previous = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, method)
        Object.defineProperty(HTMLDialogElement.prototype, method, {
            configurable: true,
            value(this: HTMLDialogElement) { this.open = method === 'showModal' },
        })
        onTestFinished(() => {
            if (previous) Object.defineProperty(HTMLDialogElement.prototype, method, previous)
            else Reflect.deleteProperty(HTMLDialogElement.prototype, method)
        })
    }
}

function makeSummary(id: string, title: string, cwd: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: id as SessionId,
        displayTitle: title,
        title,
        cwd,
        updatedAt,
        running: false,
        blank: false,
        retainedBy: {},
        ...extra,
    }
}

function makeSourceSummary(
    nativeId: string,
    title: string,
    cwd: string,
    updatedAt: number,
    opts: { engine?: string; machineId?: string; sourceId?: string; status?: SourceSession['status']; codex?: boolean; parentNativeId?: string; agentRole?: string } = {},
): SessionSummary {
    const engine = opts.engine ?? 'codex'
    const machineId = opts.machineId ?? 'mach-1'
    const sourceId = opts.sourceId ?? 'src-1'
    const id = sourceSessionId({ machineId, sourceId, engine, nativeId })
    const source: SourceSession = {
        id,
        machineId,
        sourceId,
        engine,
        nativeId,
        cwd,
        title,
        updatedAt,
        status: opts.status ?? 'idle',
        activeTurnId: null,
        pendingRequests: [],
        capabilities: { send: true, cancel: false, approve: false, files: false, steer: false },
        ...(opts.codex ? { codex: { model: 'gpt-5', effort: 'medium' } } : {}),
        ...(opts.parentNativeId ? { agent: { provider: engine, model: 'm', parentNativeId: opts.parentNativeId, agentRole: opts.agentRole } } : {}),
    }
    return {
        id: id as SessionId,
        displayTitle: title,
        title,
        cwd,
        updatedAt,
        running: opts.status === 'running',
        blank: false,
        retainedBy: {},
        ...(opts.parentNativeId ? { parentId: sourceSessionId({ machineId, sourceId, engine, nativeId: opts.parentNativeId }) as SessionId } : {}),
        projectionValues: { hhpiSource: source } as unknown as SessionSummary['projectionValues'],
    }
}

function makeListState(summaries: SessionSummary[], phase: SessionListState['phase'] = 'ready'): SessionListState {
    const byId = Object.fromEntries(summaries.map(s => [s.id, s]))
    return { byId, ids: summaries.map(s => s.id), phase, projectionsBySession: {} }
}

function createController(opts: {
    summaries?: SessionSummary[]
    phase?: SessionListState['phase']
    storageData?: Record<string, string>
    sourceActions?: WorkspaceOptions['sourceActions']
    navigation?: Partial<WorkspaceOptions['navigation']>
    refresh?: () => Promise<void>
    retain?: WorkspaceOptions['sessions']['retain']
    beforeRemove?: WorkspaceOptions['beforeRemove']
} = {}) {
    let state = makeListState(opts.summaries ?? [], opts.phase ?? 'ready')
    const listeners = new Set<() => void>()
    const storeMap = new Map<string, string>(Object.entries(opts.storageData ?? {}))
    const storage: Pick<Storage, 'getItem' | 'setItem'> = {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storeMap.set(k, v) },
    }
    const refresh = opts.refresh ?? vi.fn(async () => {})
    const retain = opts.retain ?? vi.fn(() => ({ ready: new Promise<void>(() => {}), release() {} }))
    const sessions = {
        list: {
            getSnapshot: () => state,
            subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) },
        },
        refresh,
        retain,
        using: vi.fn(async () => ({ ok: true as const, value: undefined })),
        search: vi.fn(async () => []),
        create: vi.fn(async () => 'new-session' as SessionId),
    } as unknown as WorkspaceOptions['sessions']
    const navigation = {
        openSession: vi.fn(),
        startSession: vi.fn(),
        archiveSession: vi.fn(async () => {}),
        unarchiveSession: vi.fn(async () => {}),
        pinSession: vi.fn(async () => {}),
        unpinSession: vi.fn(async () => {}),
        forkSession: vi.fn(async () => 'forked-1' as SessionId),
        deleteSession: vi.fn(async () => {}),
        ...opts.navigation,
    } as unknown as WorkspaceOptions['navigation']

    const controller = new WorkspaceController({
        sessions,
        navigation,
        storage,
        storageKey: 'shard1-test-workspace',
        ...(opts.sourceActions ? { sourceActions: opts.sourceActions } : {}),
        ...(opts.beforeRemove ? { beforeRemove: opts.beforeRemove } : {}),
    })
    onTestFinished(() => controller.dispose())
    return {
        controller,
        navigation,
        refresh,
        updateList(next: SessionSummary[], phase: SessionListState['phase'] = 'ready') {
            state = makeListState(next, phase)
            act(() => { for (const fn of listeners) fn() })
        },
    }
}

function renderWorkspace(controller: WorkspaceController, narrow = false) {
    installDomPolyfills(narrow)
    const props = {
        controller,
        language: 'zh',
        t: tZh,
    } as unknown as WorkspaceRootProps
    const view = render(<WorkspaceRoot {...props} />)
    onTestFinished(() => view.unmount())
    return view
}

function renderSidebar(
    controller: WorkspaceController,
    opts: { wide?: boolean; narrow?: boolean; expandSidebar?: () => void; pinnedSessionIds?: string[]; archivedSessionIds?: string[] } = {},
) {
    installDomPolyfills(opts.narrow ?? false)
    const expandSidebar = opts.expandSidebar ?? vi.fn()
    const props = {
        controller,
        wide: opts.wide ?? true,
        expandSidebar,
        t: tZh,
        useWorkspaces: (select: (s: { pinnedSessionIds: string[]; archivedSessionIds: string[] }) => unknown) =>
            select({ pinnedSessionIds: opts.pinnedSessionIds ?? [], archivedSessionIds: opts.archivedSessionIds ?? [] }),
    } as unknown as SessionSidebarProps
    const view = render(<SessionSidebar {...props} />)
    onTestFinished(() => view.unmount())
    return { view, expandSidebar }
}

function stubClipboard(writeText?: (text: string) => Promise<void>) {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: writeText ? { writeText } : undefined,
    })
    onTestFinished(() => {
        if (previous) Object.defineProperty(navigator, 'clipboard', previous)
        else Reflect.deleteProperty(navigator, 'clipboard')
    })
}

test('Dialog & RenameDialog: blocks empty/duplicate submit, clears stale error on edit/retry, cancels cleanly', async () => {
    installDomPolyfills(false)
    const closeSpy = vi.fn()
    const { rerender } = render(<Dialog title="测试弹窗" close={closeSpy} t={tZh}><p>body</p></Dialog>)
    fireEvent.click(screen.getByRole('button', { name: zh.dismiss }))
    expect(closeSpy).toHaveBeenCalledTimes(1)
    rerender(<div />)

    // Mount WorkspaceRoot and open RenameDialog via window double-click
    const { controller } = createController({ summaries: [makeSummary('s1', 'Alpha', '/repo', 100)] })
    renderWorkspace(controller, false)

    const renameSpy = vi.spyOn(controller.store, 'renameWindow')
    let rejectFirst = true
    let resolveDeferred: (() => void) | undefined
    renameSpy.mockImplementation((_id, name) => {
        if (rejectFirst) {
            rejectFirst = false
            throw new Error('Rename rejected by server')
        }
        return new Promise<void>(resolve => { resolveDeferred = resolve }) as unknown as void
    })

    const windowTab = screen.getByRole('tab')
    fireEvent.doubleClick(windowTab)
    const dialog = screen.getByRole('dialog', { name: zh.renameWindow })
    const input = within(dialog).getByLabelText(zh.name) as HTMLInputElement
    const saveBtn = within(dialog).getByRole('button', { name: zh.save })
    const cancelBtn = within(dialog).getByRole('button', { name: zh.cancel })

    // Adversarial: whitespace-only input disables save and blocks form submit
    fireEvent.change(input, { target: { value: '   ' } })
    expect(saveBtn).toBeDisabled()
    fireEvent.submit(dialog.querySelector('form')!)
    expect(renameSpy).not.toHaveBeenCalled()

    // Submit valid name -> rejects -> error alert appears and dialog remains open
    fireEvent.change(input, { target: { value: 'New Window Name' } })
    expect(saveBtn).toBeEnabled()
    fireEvent.submit(dialog.querySelector('form')!)
    await waitFor(() => expect(within(dialog).getByRole('alert')).toBeInTheDocument())
    expect(renameSpy).toHaveBeenCalledTimes(1)

    // Bug 1 regression check: editing input clears the stale error banner
    fireEvent.change(input, { target: { value: 'Retry Name' } })
    expect(within(dialog).queryByRole('alert')).toBeNull()

    // Adversarial: rapid double submit while pending only triggers save once
    fireEvent.submit(dialog.querySelector('form')!)
    expect(saveBtn).toBeDisabled()
    fireEvent.submit(dialog.querySelector('form')!)
    await waitFor(() => expect(renameSpy).toHaveBeenCalledTimes(2))
    act(() => resolveDeferred?.())
    await waitFor(() => expect(screen.queryByRole('dialog', { name: zh.renameWindow })).toBeNull())

    // Re-open and test Cancel button closes without saving
    fireEvent.doubleClick(windowTab)
    const dialog2 = screen.getByRole('dialog', { name: zh.renameWindow })
    expect(dialog2).toBeInTheDocument()
    const input2 = within(dialog2).getByLabelText(zh.name)
    fireEvent.change(input2, { target: { value: 'Unsaved' } })
    expect(input2).toHaveValue('Unsaved')
    fireEvent.click(within(dialog2).getByRole('button', { name: zh.cancel }))
    expect(screen.queryByRole('dialog', { name: zh.renameWindow })).toBeNull()
    expect(renameSpy).toHaveBeenCalledTimes(2)
    expect(cancelBtn).not.toBeInTheDocument()
})

test('ResizeHandle keyboard resizing: horizontal & vertical arrows, Shift step, clamping, and irrelevant keys', () => {
    const { controller } = createController({
        summaries: [makeSummary('s1', 'One', '/a', 10), makeSummary('s2', 'Two', '/b', 20)],
    })
    controller.openSession(sessionResourceId('local', 's1'))
    controller.openSession(sessionResourceId('local', 's2'), 'horizontal')
    renderWorkspace(controller, false)

    const hSep = screen.getByRole('separator', { name: zh.resize })
    expect(hSep).toHaveAttribute('aria-orientation', 'vertical')
    const beforeVal = Number(hSep.getAttribute('aria-valuenow'))
    // Irrelevant key does nothing
    fireEvent.keyDown(hSep, { key: 'Enter' })
    expect(Number(hSep.getAttribute('aria-valuenow'))).toBe(beforeVal)
    fireEvent.keyDown(hSep, { key: 'ArrowUp' })
    expect(Number(hSep.getAttribute('aria-valuenow'))).toBe(beforeVal)
    // ArrowRight increases, Shift+ArrowLeft decreases by 10%
    fireEvent.keyDown(hSep, { key: 'ArrowRight' })
    expect(Number(hSep.getAttribute('aria-valuenow'))).toBeGreaterThan(beforeVal)
    fireEvent.keyDown(hSep, { key: 'ArrowLeft', shiftKey: true })
    expect(Number(hSep.getAttribute('aria-valuenow'))).toBeLessThan(beforeVal)

    // Vertical split separator
    act(() => { controller.store.split('vertical', { kind: 'chat', sessionId: sessionResourceId('local', 's1') }) })
    const separators = screen.getAllByRole('separator', { name: zh.resize })
    const vSep = separators.find(el => el.getAttribute('aria-orientation') === 'horizontal')!
    const vBefore = Number(vSep.getAttribute('aria-valuenow'))
    fireEvent.keyDown(vSep, { key: 'ArrowDown', shiftKey: true })
    expect(Number(vSep.getAttribute('aria-valuenow'))).toBeGreaterThan(vBefore)
    fireEvent.keyDown(vSep, { key: 'ArrowUp' })
    expect(Number(vSep.getAttribute('aria-valuenow'))).toBeLessThan(vBefore + 10)
})

test('WorkspacePane toolbar, empty pane actions, and offline retry error handling', async () => {
    const offlineSource = makeSourceSummary('off-1', 'OfflineChat', '/repo', 100, { status: 'offline' })
    const onlineSummary = makeSummary('on-1', 'OnlineChat', '/repo', 200)
    const refreshMock = vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Network down'))
    const { controller } = createController({
        summaries: [offlineSource, onlineSummary],
        refresh: refreshMock,
    })
    renderWorkspace(controller, false)

    // Empty pane state: files button is disabled and no-ops; open conversation & new session work
    const filesBtn = document.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.pane.files"]')!
    expect(filesBtn).toBeDisabled()
    const openTabSpy = vi.spyOn(controller, 'openTab')
    fireEvent.click(filesBtn)
    expect(openTabSpy).not.toHaveBeenCalled()

    const newSessionSpy = vi.spyOn(controller, 'requestNewSession')
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.pane.open-conversation"]')!)
    expect(controller.getSnapshot().pickingSession).toBe(true)
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.pane.new-session"]')!)
    expect(newSessionSpy).toHaveBeenCalledTimes(1)
    act(() => { controller.closeSessionPicker(); controller.closeNewSession() })

    // Open offline session -> offline retry banner appears -> click retry (success then rejected)
    act(() => controller.openSession(sessionResourceId('local', offlineSource.id)))
    const retryBtn = document.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.pane.retry"]')!
    expect(retryBtn).toBeInTheDocument()
    const reportSpy = vi.spyOn(controller, 'report')
    fireEvent.click(retryBtn)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    // Force controller.refresh itself to reject to verify .catch(controller.report)
    const refreshSpy = vi.spyOn(controller, 'refresh').mockRejectedValueOnce(new Error('Hard refresh failure'))
    fireEvent.click(retryBtn)
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.any(Error)))
    refreshSpy.mockRestore()

    // Toolbar actions on populated chat pane (keep 2 non-empty panes so zoom is meaningful)
    act(() => {
        controller.openSession(sessionResourceId('local', 'on-1'))
        controller.openSession(sessionResourceId('local', offlineSource.id), 'horizontal')
    })
    const pane = document.querySelector<HTMLElement>('[data-agent-id="dsh.web.pane"]')!
    const splitSpy = vi.spyOn(controller, 'splitForPicker')
    fireEvent.click(within(pane).getByRole('button', { name: zh.newPane }))
    expect(splitSpy).toHaveBeenCalledWith('horizontal')
    act(() => controller.closeSessionPicker())

    const zoomBtn = pane.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.pane.zoom"]')!
    fireEvent.click(zoomBtn)
    expect(controller.getSnapshot().layout.zoomed[controller.store.active().id]).toBe(true)
    fireEvent.click(zoomBtn)
    expect(controller.getSnapshot().layout.zoomed[controller.store.active().id]).toBe(false)

    const enabledFilesBtn = pane.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.pane.files"]')!
    expect(enabledFilesBtn).toBeEnabled()
    fireEvent.click(enabledFilesBtn)
    expect(openTabSpy).toHaveBeenCalledWith('files', expect.objectContaining({ beside: 'horizontal' }))

    const git = document.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.pane.git"]')!
    expect(git).toBeEnabled()
    const official = vi.spyOn(controller,'openResource')
    fireEvent.click(git)
    expect(official).toHaveBeenCalledWith('dsh-resource://forge-changes/'+encodeURIComponent(offlineSource.id)+'/local', expect.objectContaining({ beside: 'horizontal', sessionId:sessionResourceId('local',offlineSource.id) }))

    const panesBeforeClose = document.querySelectorAll('[data-agent-id="dsh.web.pane"]').length
    const closeBtn = pane.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.pane.close"]')!
    fireEvent.click(closeBtn)
    expect(document.querySelectorAll('[data-agent-id="dsh.web.pane"]').length).toBeLessThanOrEqual(panesBeforeClose)
})

test('PaneMenuItems: all 11 actions + layout recovery + empty negative invariant + 64-window fault', () => {
    let seq = 0
    const nextId = () => `rec-${++seq}`
    const recovery = initialWorkspace(nextId)
    const initial = initialWorkspace(nextId)
    const { controller } = createController({
        summaries: [makeSummary('s1', 'Main', '/repo', 100)],
        storageData: {
            'shard1-test-workspace': JSON.stringify({ ...initial, layoutRecovery: recovery }),
        },
    })
    const restoreSpy = vi.spyOn(controller, 'restoreLayoutRecovery')
    renderWorkspace(controller, false)

    // Empty pane negative invariant: pluginViewsBeside / projectFiles / terminal are absent
    const paneMenu = () => document.querySelector<HTMLElement>('.hapi-window-active .hapi-pane-menu .hapi-menu-content')!
    expect(within(paneMenu()).queryByRole('button', { name: zh.pluginViewsBeside })).toBeNull()
    expect(within(paneMenu()).queryByRole('button', { name: zh.projectFiles })).toBeNull()
    expect(within(paneMenu()).queryByRole('button', { name: zh.terminal })).toBeNull()

    // Populate chat pane and create second non-empty window so "moveTo · W2" appears
    act(() => {
        controller.openSession(sessionResourceId('local', 's1'))
        controller.store.createWindow('SecondWin')
        controller.openSession(sessionResourceId('local', 's1'), undefined, undefined, false, 'replace')
        controller.store.selectWindow(controller.getSnapshot().layout.windows[0]!.id)
    })

    const openTabSpy = vi.spyOn(controller, 'openTab').mockImplementation(() => {})
    const pickerSpy = vi.spyOn(controller, 'requestSessionPicker')
    const splitSpy = vi.spyOn(controller, 'splitForPicker').mockImplementation(() => {})
    const movePaneSpy = vi.spyOn(controller.store, 'movePane')
    const moveNewWinSpy = vi.spyOn(controller.store, 'movePaneToNewWindow')
    const closePaneSpy = vi.spyOn(controller.store, 'closePane')

    const menu = paneMenu()
    fireEvent.click(within(menu).getByRole('button', { name: zh.pluginViewsBeside }))
    expect(openTabSpy).toHaveBeenLastCalledWith('guide', expect.anything())
    fireEvent.click(within(menu).getByRole('button', { name: zh.projectFiles }))
    expect(openTabSpy).toHaveBeenLastCalledWith('files', expect.anything())
    fireEvent.click(within(menu).getByRole('button', { name: zh.terminal }))
    expect(openTabSpy.mock.calls.map(c => c[0])).toEqual(['guide', 'files', 'terminal'])

    fireEvent.click(within(menu).getByRole('button', { name: zh.openConversation }))
    expect(pickerSpy).toHaveBeenCalledTimes(1)
    act(() => controller.closeSessionPicker())

    fireEvent.click(within(menu).getByRole('button', { name: zh.splitHorizontal }))
    expect(splitSpy).toHaveBeenLastCalledWith('horizontal')
    fireEvent.click(within(menu).getByRole('button', { name: zh.splitVertical }))
    expect(splitSpy.mock.calls).toEqual([['horizontal'], ['vertical']])

    fireEvent.click(within(menu).getByRole('button', { name: zh.zoom }))
    expect(controller.getSnapshot().layout.zoomed[controller.store.active().id]).toBe(true)

    fireEvent.click(within(menu).getByRole('button', { name: new RegExp(zh.moveTo) }))
    expect(movePaneSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(within(paneMenu()).getByRole('button', { name: zh.moveToNewWindow }))
    expect(moveNewWinSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(within(paneMenu()).getByRole('button', { name: zh.restoreBrowserLayout }))
    expect(restoreSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(within(paneMenu()).getByRole('button', { name: zh.closePane }))
    expect(closePaneSpy).toHaveBeenCalledTimes(1)

    // Bug 4 regression check: movePaneToNewWindow throwing at 64-window limit reports via controller.report
    const reportSpy = vi.spyOn(controller, 'report')
    moveNewWinSpy.mockImplementationOnce(() => { throw new Error('The workspace has reached its window limit') })
    fireEvent.click(within(paneMenu()).getByRole('button', { name: zh.moveToNewWindow }))
    expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'The workspace has reached its window limit' }))
})

test('WorkspaceRoot: notice dismiss, mobile pane controls, window tabs, context menu keyboard/focus/actions, switcher & 64-window fault', () => {
    // Part 1: Mobile viewport controls (back button, P1/P2 pane tabs, P+ add)
    const { controller: mobileCtrl } = createController({
        summaries: [makeSummary('m1', 'Mob1', '/m', 10), makeSummary('m2', 'Mob2', '/m', 20)],
    })
    mobileCtrl.openSession(sessionResourceId('local', 'm1'))
    mobileCtrl.openSession(sessionResourceId('local', 'm2'), 'horizontal')
    const mobileView = renderWorkspace(mobileCtrl, true)

    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.mobile.back"]')!)
    expect(mobileCtrl.getSnapshot().pickingSession).toBe(true)
    act(() => mobileCtrl.closeSessionPicker())

    const focusSpy = vi.spyOn(mobileCtrl, 'focusPane')
    const paneTabsNav = screen.getByRole('navigation', { name: zh.pane })
    const pTabs = within(paneTabsNav).getAllByRole('tab')
    fireEvent.click(pTabs[0]!)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    const mobileSplitSpy = vi.spyOn(mobileCtrl, 'splitForPicker')
    fireEvent.click(within(paneTabsNav).getByRole('button', { name: zh.newPane }))
    expect(mobileSplitSpy).toHaveBeenCalledWith('horizontal')
    mobileView.unmount()

    // Part 2: Desktop viewport — notice, statusbar, window tabs, window context menu, switcher
    const { controller } = createController({
        summaries: [makeSummary('w1', 'WinChat1', '/a', 100), makeSummary('w2', 'WinChat2', '/b', 200)],
    })
    controller.openSession(sessionResourceId('local', 'w1'))
    controller.store.createWindow('Second')
    controller.openSession(sessionResourceId('local', 'w2'))
    renderWorkspace(controller, false)

    // Notice dismiss
    act(() => controller.report(new Error('Visible notice')))
    const alert = document.querySelector<HTMLElement>('.hapi-notice')!
    fireEvent.click(within(alert).getByRole('button', { name: zh.dismiss }))
    expect(controller.getSnapshot().notice).toBeNull()

    // Statusbar: select window tab, new window, prefix help
    const winTabList = screen.getByRole('tablist', { name: zh.window })
    const tabs = within(winTabList).getAllByRole('tab')
    fireEvent.click(tabs[0]!)
    expect(controller.store.active().id).toBe(controller.getSnapshot().layout.windows[0]!.id)

    const footer = document.querySelector('footer.hapi-statusbar') as HTMLElement
    fireEvent.click(within(footer).getByRole('button', { name: zh.newWindow }))
    expect(controller.getSnapshot().layout.windows).toHaveLength(3)
    act(() => controller.closeSessionPicker())

    // Per-tab close button (VS Code style) closes that tab without throwing or leaving extra tabs
    const closeButtons = footer.querySelectorAll<HTMLButtonElement>('.hapi-window-tab-close')
    expect(closeButtons.length).toBe(3)
    fireEvent.click(closeButtons[2]!)
    expect(controller.getSnapshot().layout.windows).toHaveLength(2)
    expect(footer.querySelector('.hapi-window-tabs-shell')).toBeTruthy()
    expect(footer.querySelector('.hapi-tabs-scrollbar-thumb')).toBeTruthy()
    fireEvent.click(within(footer).getByRole('button', { name: zh.newWindow }))
    expect(controller.getSnapshot().layout.windows).toHaveLength(3)
    act(() => controller.closeSessionPicker())

    fireEvent.click(within(footer).getByRole('button', { name: zh.prefix }))
    expect(screen.getByRole('dialog', { name: zh.shortcuts })).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.shortcuts })).getByRole('button', { name: zh.dismiss }))
    expect(screen.queryByRole('dialog', { name: zh.shortcuts })).toBeNull()

    // Open window context menu on first window tab
    const openContextMenu = (tabIdx = 0) => {
        const currentTabs = within(screen.getByRole('tablist', { name: zh.window })).getAllByRole('tab')
        fireEvent.contextMenu(currentTabs[tabIdx]!, { clientX: 50, clientY: 50 })
        const menu = screen.getByRole('menu', { name: zh.windowActions })
        expect(menu).toBeInTheDocument()
        return menu
    }

    // Menu container onClick (heading click does NOT close) + keyboard nav (Bug 3: ArrowUp unfocused -> last, Escape -> closes)
    const menu1 = openContextMenu(0)
    fireEvent.click(menu1.querySelector('.hapi-session-menu-heading')!)
    expect(screen.getByRole('menu', { name: zh.windowActions })).toBeInTheDocument()

    // Blur activeElement to test ArrowUp from index === -1 focuses LAST item (Bug 3 fix)
    ;(document.activeElement as HTMLElement | null)?.blur()
    const menuItems = within(menu1).getAllByRole('menuitem')
    fireEvent.keyDown(menu1, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(menuItems[menuItems.length - 1])
    fireEvent.keyDown(menu1, { key: 'Home' })
    expect(document.activeElement).toBe(menuItems[0])
    fireEvent.keyDown(menu1, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(menuItems[1])
    fireEvent.keyDown(menu1, { key: 'End' })
    expect(document.activeElement).toBe(menuItems[menuItems.length - 1])
    fireEvent.keyDown(menu1, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: zh.windowActions })).toBeNull()

    // Menuitem: renameWindow
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.renameWindow }))
    expect(screen.getByRole('dialog', { name: zh.renameWindow })).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.renameWindow })).getByRole('button', { name: zh.cancel }))
    expect(screen.queryByRole('dialog', { name: zh.renameWindow })).toBeNull()

    // Menuitem: newWindow
    const countBefore = controller.getSnapshot().layout.windows.length
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.newWindow }))
    expect(controller.getSnapshot().layout.windows).toHaveLength(countBefore + 1)
    act(() => controller.closeSessionPicker())

    // Menuitem: closeWindow -> then restoreWindow
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.closeWindow }))
    expect(controller.store.canRestoreWindow()).toBe(true)
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.restoreWindow }))
    expect(controller.store.canRestoreWindow()).toBe(false)

    // Bug 4 regression: restoreWindow & movePaneToNewWindow throw at window limit -> caught by action() -> reported as notice
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.closeWindow }))
    expect(controller.store.canRestoreWindow()).toBe(true)
    const reportSpy = vi.spyOn(controller, 'report')
    const restoreThrow = vi.spyOn(controller.store, 'restoreWindow').mockImplementationOnce(() => { throw new Error('window limit') })
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.restoreWindow }))
    expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'window limit' }))
    restoreThrow.mockRestore()
    // Restore closed window so at least 2 windows exist for switcher & moveTo
    act(() => controller.store.restoreWindow())

    // Menuitem: windowList -> opens switcher -> click window button selects & closes
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.windowList }))
    const switcher = screen.getByRole('dialog', { name: zh.windowList })
    expect(switcher).toBeInTheDocument()
    const switcherBtns = within(switcher).getAllByRole('button').filter(b => b.textContent?.includes('W'))
    fireEvent.click(switcherBtns[1]!)
    expect(screen.queryByRole('dialog', { name: zh.windowList })).toBeNull()

    // Menuitem: moveTo other window
    const moveSpy = vi.spyOn(controller.store, 'movePane')
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: new RegExp(zh.moveTo) }))
    expect(moveSpy).toHaveBeenCalledTimes(1)

    // Menuitem: moveToNewWindow (success + fault)
    const moveNewSpy = vi.spyOn(controller.store, 'movePaneToNewWindow')
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.moveToNewWindow }))
    expect(moveNewSpy).toHaveBeenCalledTimes(1)
    moveNewSpy.mockImplementationOnce(() => { throw new Error('window limit move') })
    fireEvent.click(within(openContextMenu(0)).getByRole('menuitem', { name: zh.moveToNewWindow }))
    expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'window limit move' }))
})

test('SessionSidebar: collapsed rail, picker back, new-chat, row context menu, clipboard faults, row open, quick actions & delete confirm', async () => {
    const parentSource = makeSourceSummary('nat-1', 'CodexParent', '/work/alpha', 500, { engine: 'codex', codex: true })
    const childSource = makeSourceSummary('nat-2', 'SubWorker', '/work/alpha', 400, { engine: 'codex', parentNativeId: 'nat-1', agentRole: 'Worker' })
    const dshSession = makeSummary('dsh-1', 'LocalChat', '/work/beta', 300)
    const sourceActions = {
        rename: vi.fn(async () => {}),
        archive: vi.fn(async () => {}),
        delete: vi.fn(async () => {}),
    }
    const { controller, navigation } = createController({
        summaries: [parentSource, childSource, dshSession],
        sourceActions,
    })

    // 1. Collapsed rail expand button
    const expandFn = vi.fn()
    const rail = renderSidebar(controller, { wide: false, narrow: false, expandSidebar: expandFn })
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.expand"]')!)
    expect(expandFn).toHaveBeenCalledTimes(1)
    rail.view.unmount()

    // 2. Expanded sidebar with picker back & new-chat
    act(() => controller.requestSessionPicker())
    renderSidebar(controller, { wide: true, narrow: false })
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.back"]')!)
    expect(controller.getSnapshot().pickingSession).toBe(false)

    const newSessSpy = vi.spyOn(controller, 'requestNewSession')
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.new-chat"]')!)
    expect(newSessSpy).toHaveBeenCalledTimes(1)
    act(() => controller.closeNewSession())

    const sourceRowId = sessionResourceId('local', parentSource.id)
    const dshRowId = sessionResourceId('local', 'dsh-1')
    const getRow = (id: string) => document.querySelector<HTMLElement>(`[data-session-row="${id}"]`)!

    // Subagents tree toggle
    const treeToggle = within(getRow(sourceRowId)).getByRole('button', { name: new RegExp(zh.subagents) })
    expect(treeToggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(treeToggle)
    expect(treeToggle).toHaveAttribute('aria-expanded', 'true')

    // Row open button: normal click & Shift+click
    const openSpy = vi.spyOn(controller, 'openSession')
    fireEvent.click(within(getRow(dshRowId)).getByRole('button', { name: /LocalChat/ }))
    expect(openSpy).toHaveBeenLastCalledWith(dshRowId, undefined, undefined, true)
    fireEvent.click(within(getRow(dshRowId)).getByRole('button', { name: /LocalChat/ }), { shiftKey: true })
    expect(openSpy).toHaveBeenLastCalledWith(dshRowId, 'horizontal', undefined, true)

    // Article onContextMenu forwarding -> opens menu
    const openRowMenu = (id: string) => {
        fireEvent.contextMenu(getRow(id), { clientX: 20, clientY: 20 })
        const menu = screen.getByRole('menu')
        expect(menu).toBeInTheDocument()
        return menu
    }

    const actionSpy = vi.spyOn(controller, 'sessionAction')
    const reportSpy = vi.spyOn(controller, 'report')

    // Context menu navigation items: openCurrent, openBeside, openBelow
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.openCurrent }))
    expect(openSpy).toHaveBeenLastCalledWith(sourceRowId, undefined, undefined, false, 'replace')
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.openBeside }))
    expect(openSpy).toHaveBeenLastCalledWith(sourceRowId, 'horizontal')
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.openBelow }))
    expect(openSpy).toHaveBeenLastCalledWith(sourceRowId, 'vertical')

    // Rename from context menu
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.rename }))
    const renameDlg = screen.getByRole('dialog', { name: zh.rename })
    expect(renameDlg).toBeInTheDocument()
    const renameInput = within(renameDlg).getByLabelText(zh.name)
    fireEvent.change(renameInput, { target: { value: 'RenamedCodex' } })
    expect(renameInput).toHaveValue('RenamedCodex')
    fireEvent.submit(renameDlg.querySelector('form')!)
    await waitFor(() => expect(sourceActions.rename).toHaveBeenCalledWith(parentSource.id, 'RenamedCodex'))

    // Mark unread / mark read toggle
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.markUnread }))
    expect(controller.sidebar.isUnread(sourceRowId, 500)).toBe(true)
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.markRead }))
    expect(controller.sidebar.isUnread(sourceRowId, 500)).toBe(false)

    // Pin, Fork (success + failure reported), Export, Archive
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.pin }))
    await waitFor(() => expect(actionSpy).toHaveBeenCalledWith(sourceRowId, 'pin'))

    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.fork }))
    await waitFor(() => expect(navigation.forkSession).toHaveBeenCalledWith('dsh-1'))
    vi.mocked(navigation.forkSession).mockRejectedValueOnce(new Error('Fork blocked'))
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.fork }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'Fork blocked' })))

    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.exportSession }))
    const exportDlg = screen.getByRole('dialog', { name: zh.exportSession })
    expect(exportDlg).toBeInTheDocument()
    fireEvent.click(within(exportDlg).getByRole('button', { name: zh.dismiss }))
    expect(screen.queryByRole('dialog', { name: zh.exportSession })).toBeNull()

    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.archive }))
    await waitFor(() => expect(navigation.archiveSession).toHaveBeenCalledWith('dsh-1'))

    // Clipboard copy actions: success + Bug 2 regression when navigator.clipboard is undefined
    const writeText = vi.fn(async () => {})
    stubClipboard(writeText)
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.copySourceId }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.copyNativeId }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.copyDisplayId }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(3))
    expect(writeText.mock.calls).toEqual([['src-1'], ['nat-1'], [parentSource.id]])

    // Adversarial: missing navigator.clipboard reports copyFailed instead of throwing TypeError
    stubClipboard(undefined)
    reportSpy.mockClear()
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.copySourceId }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledTimes(1))
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.copyNativeId }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledTimes(2))
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.copyDisplayId }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledTimes(3))

    // Delete confirm dialog: Cancel does NOT delete; Confirm invokes delete (and handles rejection)
    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.deleteSession }))
    const delDlg1 = screen.getByRole('dialog', { name: zh.deleteSession })
    expect(delDlg1).toBeInTheDocument()
    fireEvent.click(within(delDlg1).getByRole('button', { name: zh.cancel }))
    expect(screen.queryByRole('dialog', { name: zh.deleteSession })).toBeNull()
    expect(sourceActions.delete).not.toHaveBeenCalled()

    fireEvent.click(within(openRowMenu(sourceRowId)).getByRole('menuitem', { name: zh.deleteSession }))
    const delDlg2 = screen.getByRole('dialog', { name: zh.deleteSession })
    expect(delDlg2).toBeInTheDocument()
    fireEvent.click(within(delDlg2).getByRole('button', { name: zh.deleteSession }))
    await waitFor(() => expect(sourceActions.delete).toHaveBeenCalledWith(parentSource.id))

    // Desktop quick actions (openBeside, pin/unpin, archive)
    fireEvent.click(within(getRow(dshRowId)).getByRole('button', { name: zh.openBeside }))
    expect(openSpy).toHaveBeenLastCalledWith(dshRowId, 'horizontal')
})

test('SessionSidebar: mobile picker click on focused session closes picker without re-opening', () => {
    const { controller } = createController({ summaries: [makeSummary('s1', 'SameChat', '/repo', 100)] })
    const rowId = sessionResourceId('local', 's1')
    controller.openSession(rowId)
    controller.requestSessionPicker()
    renderSidebar(controller, { wide: false, narrow: true })

    const openSpy = vi.spyOn(controller, 'openSession')
    const closePickerSpy = vi.spyOn(controller, 'closeSessionPicker')
    fireEvent.click(screen.getByRole('button', { name: /SameChat/ }))
    expect(closePickerSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).not.toHaveBeenCalled()
})

test('SessionSidebar: folders mode sections, folder menu, preview pagination, empty error refresh & options dialog controls', async () => {
    // Part 1: Empty catalog with discovery error -> empty-list refresh + Bug 5 rejection handling
    const { controller: emptyCtrl } = createController({ summaries: [] })
    emptyCtrl.catalogDiscoveryFailed('Discovery failed')
    const emptyView = renderSidebar(emptyCtrl, { wide: true })
    const emptyReportSpy = vi.spyOn(emptyCtrl, 'report')
    const emptyRefreshSpy = vi.spyOn(emptyCtrl, 'refresh').mockRejectedValueOnce(new Error('Empty refresh failed'))
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: zh.refresh }))
    await waitFor(() => expect(emptyRefreshSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(emptyReportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'Empty refresh failed' })))
    emptyView.view.unmount()

    // Part 2: Folders mode with pinned section, 2 folders (one with 10 sessions for showMore/showFewer), remote host
    const manyInAlpha = Array.from({ length: 10 }, (_, i) => makeSummary(`a-${i}`, `Alpha-${i}`, '/proj/alpha', 1000 - i))
    const betaSource = makeSourceSummary('b-1', 'BetaCodex', '/proj/beta', 500, { engine: 'codex', machineId: 'mach-2' })
    const pinnedRow = makeSummary('pin-1', 'PinnedOne', '/proj/gamma', 2000)
    const archivedRow = makeSummary('arch-1', 'ArchivedOne', '/proj/gamma', 1500)
    const { controller } = createController({
        summaries: [pinnedRow, ...manyInAlpha, betaSource, archivedRow],
    })
    controller.sidebar.change({ mode: 'folders', sessionPreviewLimit: 3 })
    controller.catalogDiscoveryFailed('Partial host error')
    renderSidebar(controller, {
        wide: true,
        pinnedSessionIds: [sessionResourceId('local', 'pin-1')],
        archivedSessionIds: [sessionResourceId('local', 'arch-1')],
    })

    // Section collapse/expand toggle (Pinned section)
    const pinnedSection = document.querySelector<HTMLElement>('[data-sidebar-section="global-pinned"]')!
    const sectionToggle = pinnedSection.querySelector<HTMLButtonElement>('button')!
    expect(sectionToggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(sectionToggle)
    expect(sectionToggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(sectionToggle)
    expect(sectionToggle).toHaveAttribute('aria-expanded', 'true')

    // Folder header collapse/expand toggle & folder menu actions
    const folders = [...document.querySelectorAll<HTMLElement>('section.hapi-folder')]
    expect(folders.length).toBeGreaterThanOrEqual(2)
    const alphaFolder = folders.find(f => f.textContent?.includes('alpha'))!
    const alphaToggle = alphaFolder.querySelector<HTMLButtonElement>('header > button')!
    fireEvent.click(alphaToggle)
    expect(alphaToggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(alphaToggle)
    expect(alphaToggle).toHaveAttribute('aria-expanded', 'true')

    // Preview pagination: Show more & Show fewer
    const showMoreBtn = within(alphaFolder).getByRole('button', { name: new RegExp(zh.showMoreSessions) })
    fireEvent.click(showMoreBtn)
    const showFewerBtn = within(alphaFolder).getByRole('button', { name: new RegExp(zh.showFewerSessions) })
    expect(showFewerBtn).toBeInTheDocument()
    fireEvent.click(showFewerBtn)
    expect(within(alphaFolder).queryByRole('button', { name: new RegExp(zh.showFewerSessions) })).toBeNull()

    // Folder menu: newHere, copyDirectory (success + missing clipboard fallback), folderDown, folderUp
    const newDirSpy = vi.spyOn(controller, 'requestNewSessionInDirectory')
    const writeText = vi.fn(async () => {})
    stubClipboard(writeText)
    fireEvent.click(within(alphaFolder).getByRole('button', { name: zh.newHere }))
    expect(newDirSpy).toHaveBeenCalledWith(expect.any(String), '/proj/alpha')
    act(() => controller.closeNewSession())

    fireEvent.click(within(alphaFolder).getByRole('button', { name: zh.copyDirectory }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/proj/alpha'))

    // Bug 2 regression check on copyDirectory with missing navigator.clipboard
    const reportSpy = vi.spyOn(controller, 'report')
    stubClipboard(undefined)
    fireEvent.click(within(alphaFolder).getByRole('button', { name: zh.copyDirectory }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: zh.copyFailed })))

    // Move folder down (on first folder) and move folder up (on second folder)
    const currentFolders = [...document.querySelectorAll<HTMLElement>('section.hapi-folder')]
    const firstFolderKey = currentFolders[0]!.getAttribute('data-folder')
    expect(within(currentFolders[0]!).getByRole('button', { name: zh.folderUp })).toBeDisabled()
    expect(within(currentFolders[currentFolders.length - 1]!).getByRole('button', { name: zh.folderDown })).toBeDisabled()
    fireEvent.click(within(currentFolders[0]!).getByRole('button', { name: zh.folderDown }))
    const reordered = [...document.querySelectorAll<HTMLElement>('section.hapi-folder')]
    expect(reordered[1]!.getAttribute('data-folder')).toBe(firstFolderKey)
    fireEvent.click(within(reordered[1]!).getByRole('button', { name: zh.folderUp }))
    expect(document.querySelectorAll<HTMLElement>('section.hapi-folder')[0]!.getAttribute('data-folder')).toBe(firstFolderKey)

    // Options dialog: all controls + Bug 5 (refresh rejection) + Bug 6 (invalid number input guard)
    act(() => controller.sidebar.markUnread(sessionResourceId('local', 'a-0'), 1000))
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.options"]')!)
    const optDlg = screen.getByRole('dialog', { name: zh.sidebarOptions })
    expect(optDlg).toBeInTheDocument()

    // Toolbar refresh (tests rejection caught via controller.report)
    const refreshSpy = vi.spyOn(controller, 'refresh').mockRejectedValueOnce(new Error('Toolbar refresh failed'))
    const toolbarRefresh = within(optDlg.querySelector('.hapi-sidebar-toolbar') as HTMLElement).getByRole('button', { name: zh.refresh })
    fireEvent.click(toolbarRefresh)
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'Toolbar refresh failed' })))
    refreshSpy.mockRestore()

    // Mark all read
    const markAll = optDlg.querySelector<HTMLButtonElement>('.hapi-mark-all')!
    expect(markAll).toBeEnabled()
    fireEvent.click(markAll)
    expect(markAll).toBeDisabled()

    // Engine & Machine selects
    fireEvent.change(within(optDlg).getByLabelText(zh.engine), { target: { value: 'codex' } })
    expect(controller.sidebar.getSnapshot().preferences.engine).toBe('codex')
    fireEvent.change(within(optDlg).getByLabelText(zh.engine), { target: { value: '' } })
    expect(controller.sidebar.getSnapshot().preferences.engine).toBe('')

    fireEvent.change(within(optDlg).getByLabelText(zh.machine), { target: { value: 'mach-2' } })
    expect(controller.sidebar.getSnapshot().preferences.machine).toBe('mach-2')
    fireEvent.change(within(optDlg).getByLabelText(zh.machine), { target: { value: '' } })
    expect(controller.sidebar.getSnapshot().preferences.machine).toBe('')

    // Checkboxes: floatActiveSessions, activeSessionsOnly, showArchived
    fireEvent.click(within(optDlg).getByLabelText(zh.floatActiveSessions))
    expect(controller.sidebar.getSnapshot().preferences.pinInProgressSessions).toBe(true)
    fireEvent.click(within(optDlg).getByLabelText(zh.activeSessionsOnly))
    expect(controller.sidebar.getSnapshot().preferences.showActiveSessionsOnly).toBe(true)
    const showArchivedBox = within(optDlg).getByLabelText(zh.showArchived)
    fireEvent.click(showArchivedBox)
    expect(showArchivedBox).toBeChecked()

    // Preview limit number input: valid integer updates; invalid float/empty does NOT reset to default 8 (Bug 6 fix)
    const limitInput = within(optDlg).getByLabelText(zh.sessionPreviewLimit) as HTMLInputElement
    fireEvent.change(limitInput, { target: { value: '5' } })
    expect(controller.sidebar.getSnapshot().preferences.sessionPreviewLimit).toBe(5)
    fireEvent.change(limitInput, { target: { value: '2.5' } })
    expect(controller.sidebar.getSnapshot().preferences.sessionPreviewLimit).toBe(5)
    fireEvent.change(limitInput, { target: { value: '' } })
    expect(controller.sidebar.getSnapshot().preferences.sessionPreviewLimit).toBe(5)

    // Machines discovery error refresh button inside options dialog (Bug 5 fix)
    const nativeRefreshSpy = vi.spyOn(controller, 'refresh').mockRejectedValueOnce(new Error('Machines refresh failed'))
    const nativeSection = optDlg.querySelector('.hapi-sidebar-native') as HTMLElement
    fireEvent.click(within(nativeSection).getByRole('button', { name: zh.refresh }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'Machines refresh failed' })))
    nativeRefreshSpy.mockRestore()

    // Ensure tEn helper is referenced cleanly (typecheck hygiene)
    expect(tEn('save')).toBe('Save')
})

// ─── 3-Step Recoverability Round-Trip Tests (healthy → transientFault → recovered) ───

test('Recoverability 3-step: RenameDialog submit/input unlocks after 503 and stale settlement after cancel/reopen never hijacks new dialog', async () => {
    const rename = vi.fn<(_id: SessionId, _title: string) => Promise<void>>()
    const src1 = makeSourceSummary('ren-1', 'Alpha', '/repo', 200, { engine: 'codex' })
    const src2 = makeSourceSummary('ren-2', 'Beta', '/repo', 100, { engine: 'codex' })
    const { controller } = createController({
        summaries: [src1, src2],
        sourceActions: { rename, archive: vi.fn(async () => {}), delete: vi.fn(async () => {}) },
    })
    renderSidebar(controller, { wide: true })

    const openRename = (summary: SessionSummary) => {
        const rowId = sessionResourceId('local', summary.id)
        const rowEl = document.querySelector<HTMLElement>(`[data-session-row="${rowId}"]`)!
        fireEvent.contextMenu(rowEl, { clientX: 20, clientY: 20 })
        const menu = screen.getByRole('menu')
        expect(menu).toBeInTheDocument()
        fireEvent.click(within(menu).getByRole('menuitem', { name: zh.rename }))
        const dlg = screen.getByRole('dialog', { name: zh.rename })
        expect(dlg).toBeInTheDocument()
        return dlg
    }

    // Step 1 (healthy): rename succeeds and closes dialog
    rename.mockResolvedValueOnce(undefined)
    const dlgHealthy = openRename(src1)
    const inputHealthy = within(dlgHealthy).getByLabelText(zh.name)
    fireEvent.change(inputHealthy, { target: { value: 'Alpha Healthy' } })
    expect(inputHealthy).toHaveValue('Alpha Healthy')
    fireEvent.submit(dlgHealthy.querySelector('form')!)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: zh.rename })).toBeNull())
    expect(rename).toHaveBeenCalledWith(src1.id, 'Alpha Healthy')

    // Step 2 (transientFault): 503 rejection unlocks input/save and shows alert; typing clears alert
    rename.mockRejectedValueOnce(new Error('503 Service Unavailable'))
    const dlgFault = openRename(src1)
    const inputFault = within(dlgFault).getByLabelText(zh.name) as HTMLInputElement
    fireEvent.change(inputFault, { target: { value: 'Alpha Fault' } })
    expect(inputFault).toHaveValue('Alpha Fault')
    fireEvent.submit(dlgFault.querySelector('form')!)
    await waitFor(() => expect(within(dlgFault).getByRole('alert')).toBeInTheDocument())
    expect(inputFault).toBeEnabled()
    expect(within(dlgFault).getByRole('button', { name: zh.save })).toBeEnabled()
    // Editing clears stale error alert
    fireEvent.change(inputFault, { target: { value: 'Alpha Recovered' } })
    expect(within(dlgFault).queryByRole('alert')).toBeNull()

    // Step 3 (recovered): retrying submit after fault succeeds and closes dialog
    rename.mockResolvedValueOnce(undefined)
    fireEvent.submit(dlgFault.querySelector('form')!)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: zh.rename })).toBeNull())
    expect(rename).toHaveBeenLastCalledWith(src1.id, 'Alpha Recovered')

    // Bug 1 regression: stale slow RPC resolving after cancel & reopen must NOT close the newly opened dialog
    let resolveStale!: () => void
    rename.mockImplementationOnce(() => new Promise<void>(resolve => { resolveStale = resolve }))
    const dlgSlow = openRename(src1)
    const inputSlow = within(dlgSlow).getByLabelText(zh.name)
    fireEvent.change(inputSlow, { target: { value: 'Slow Rename' } })
    expect(inputSlow).toHaveValue('Slow Rename')
    fireEvent.submit(dlgSlow.querySelector('form')!)
    await waitFor(() => expect(within(dlgSlow).getByLabelText(zh.name)).toBeDisabled())
    fireEvent.click(within(dlgSlow).getByRole('button', { name: zh.cancel }))
    expect(screen.queryByRole('dialog', { name: zh.rename })).toBeNull()

    const dlgNew = openRename(src2)
    act(() => resolveStale())
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('dialog', { name: zh.rename })).toBe(dlgNew)
    rename.mockResolvedValueOnce(undefined)
    const inputNew = within(dlgNew).getByLabelText(zh.name)
    fireEvent.change(inputNew, { target: { value: 'Beta Final' } })
    expect(inputNew).toHaveValue('Beta Final')
    fireEvent.submit(dlgNew.querySelector('form')!)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: zh.rename })).toBeNull())
    expect(rename).toHaveBeenLastCalledWith(src2.id, 'Beta Final')
})

test('Recoverability 3-step: WorkspacePane offline retry and files/terminal/guide view tabs recover from transient retain failure', async () => {
    let retainShouldFail = false
    const retain = vi.fn(() => ({
        ready: retainShouldFail ? Promise.reject(new Error('503 retain failed')) : Promise.resolve(),
        release() {},
    }))
    let refreshShouldFail = false
    const onlineSrc = makeSourceSummary('off-rt', 'NetChat', '/repo', 200, { status: 'idle' })
    const offlineSrc = makeSourceSummary('off-rt', 'NetChat', '/repo', 200, { status: 'offline' })
    const chat2 = makeSummary('chat-2', 'ViewHost', '/repo', 300)
    const refresh = vi.fn(async () => {
        if (refreshShouldFail) throw new Error('503 refresh timeout')
    })
    const { controller, updateList } = createController({
        summaries: [onlineSrc, chat2],
        retain: retain as unknown as WorkspaceOptions['sessions']['retain'],
        refresh,
    })
    renderWorkspace(controller, false)

    // --- Offline retry banner 3-step round-trip (WorkspacePane::button::onClick@0) ---
    // Step 1 (healthy): online session shows no offline banner
    const hangingRetain = vi.fn(() => ({ ready: new Promise<void>(() => {}), release() {} }))
    const origRetain = controller.host('local')!.sessions.retain
    controller.host('local')!.sessions.retain = hangingRetain as unknown as WorkspaceOptions['sessions']['retain']
    act(() => controller.openSession(sessionResourceId('local', onlineSrc.id)))
    expect(document.querySelector('[data-agent-id="dsh.web.pane.retry"]')).toBeNull()

    // Step 2 (transientFault): host goes offline -> banner appears; retry while refresh rejects reports error & stays clickable
    updateList([offlineSrc, chat2])
    const retryBtn = document.querySelector<HTMLButtonElement>('[data-agent-id="dsh.web.pane.retry"]')!
    expect(retryBtn).toBeInTheDocument()
    const reportSpy = vi.spyOn(controller, 'report')
    refreshShouldFail = true
    fireEvent.click(retryBtn)
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: '503 refresh timeout' })))
    expect(retryBtn).toBeEnabled()

    // Step 3 (recovered): network returns -> clicking retry refreshes and host comes online -> banner disappears
    refreshShouldFail = false
    refresh.mockImplementationOnce(async () => { updateList([onlineSrc, chat2]) })
    fireEvent.click(retryBtn)
    await waitFor(() => expect(document.querySelector('[data-agent-id="dsh.web.pane.retry"]')).toBeNull())

    // --- Utility tabs (toolbar files + PaneMenu files/terminal/guide) 3-step round-trip & Bug 2 regression ---
    controller.host('local')!.sessions.retain = origRetain
    act(() => controller.openSession(sessionResourceId('local', 'chat-2')))
    const chatPaneId = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(chatPaneId)?.status).toBe('ready'))

    const chatPaneEl = () => document.querySelector<HTMLElement>(`[data-pane-id="${chatPaneId}"]`)!
    const paneMenuEl = () => chatPaneEl().querySelector<HTMLElement>('.hapi-pane-menu .hapi-menu-content')!

    // Step 1 (healthy): files, terminal, guide open and bind to ready
    retainShouldFail = false
    fireEvent.click(chatPaneEl().querySelector('[data-agent-id="dsh.web.pane.files"]')!)
    const filesPaneHealthy = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(filesPaneHealthy)?.status).toBe('ready'))
    act(() => controller.store.closePane(filesPaneHealthy))

    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.terminal }))
    const termPaneHealthy = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(termPaneHealthy)?.status).toBe('ready'))
    const split = controller.store.active().root
    expect(split).toMatchObject({ type: 'split', axis: 'vertical', weights: [2, 1] })
    if (split.type !== 'split') throw new Error('Terminal did not split the chat')
    act(() => controller.store.resize(split.id, 0, 3, 2))
    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.terminal }))
    expect(controller.store.focusedPane().id).toBe(termPaneHealthy)
    expect(controller.store.active().root).toMatchObject({ type: 'split', axis: 'vertical', weights: [3, 2] })
    act(() => controller.store.closePane(termPaneHealthy))

    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.pluginViewsBeside }))
    const guidePaneHealthy = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(guidePaneHealthy)?.status).toBe('ready'))
    act(() => controller.store.closePane(guidePaneHealthy))

    // Step 2 (transientFault): retain rejects -> files, terminal, guide enter failed state
    retainShouldFail = true
    fireEvent.click(chatPaneEl().querySelector('[data-agent-id="dsh.web.pane.files"]')!)
    const filesPaneFailed = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(filesPaneFailed)?.status).toBe('failed'))

    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.terminal }))
    const termPaneFailed = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(termPaneFailed)?.status).toBe('failed'))

    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.pluginViewsBeside }))
    const guidePaneFailed = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(guidePaneFailed)?.status).toBe('failed'))

    // Step 3 (recovered): retain recovers -> re-clicking toolbar files, PaneMenu files/terminal/guide heals to ready (Bug 2 fix)
    retainShouldFail = false
    fireEvent.click(chatPaneEl().querySelector('[data-agent-id="dsh.web.pane.files"]')!)
    await waitFor(() => expect(controller.getSnapshot().leases.get(filesPaneFailed)?.status).toBe('ready'))

    // Re-trigger via PaneMenu files as well after another transient failure
    act(() => controller.store.closePane(filesPaneFailed))
    retainShouldFail = true
    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.projectFiles }))
    const filesPaneMenuFailed = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(filesPaneMenuFailed)?.status).toBe('failed'))
    retainShouldFail = false
    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.projectFiles }))
    await waitFor(() => expect(controller.getSnapshot().leases.get(filesPaneMenuFailed)?.status).toBe('ready'))

    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.terminal }))
    await waitFor(() => expect(controller.getSnapshot().leases.get(termPaneFailed)?.status).toBe('ready'))

    fireEvent.click(within(paneMenuEl()).getByRole('button', { name: zh.pluginViewsBeside }))
    const guidePaneRecovered = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(guidePaneRecovered)?.status).toBe('ready'))
})

test('Recoverability 3-step: layout recovery veto and 64-window capacity ceiling recover across toolbar, pane menu, and window menu', () => {
    let seq = 0
    const nextId = () => `cap-${++seq}`
    const recovery = initialWorkspace(nextId)
    recovery.windows[0]!.name = 'SavedBrowserWin'
    const initial = initialWorkspace(nextId)
    let veto = false
    const { controller } = createController({
        summaries: [makeSummary('s1', 'CapChat', '/repo', 100), makeSummary('s2', 'SplitChat', '/repo', 101)],
        storageData: { 'shard1-test-workspace': JSON.stringify({ ...initial, layoutRecovery: recovery }) },
        beforeRemove: () => !veto,
    })
    controller.openSession(sessionResourceId('local', 's1'))
    renderWorkspace(controller, false)

    const activePaneMenu = () => document.querySelector<HTMLElement>('.hapi-window-active .hapi-pane-menu .hapi-menu-content')!
    const footer = () => document.querySelector<HTMLElement>('footer.hapi-statusbar')!
    const openWinMenu = () => {
        const tabs = within(screen.getByRole('tablist', { name: zh.window })).getAllByRole('tab')
        fireEvent.contextMenu(tabs[0]!, { clientX: 40, clientY: 40 })
        const menu = screen.getByRole('menu', { name: zh.windowActions })
        expect(menu).toBeInTheDocument()
        return menu
    }

    // --- Layout recovery 3-step (PaneMenuItems::button::onClick@10) ---
    // Step 1 (healthy baseline): recovery available
    expect(controller.getSnapshot().hasLayoutRecovery).toBe(true)
    // Step 2 (transientFault): dirty pane guard vetoes replacement -> recovery snapshot MUST stay preserved
    veto = true
    fireEvent.click(within(activePaneMenu()).getByRole('button', { name: zh.restoreBrowserLayout }))
    expect(controller.getSnapshot().hasLayoutRecovery).toBe(true)
    // Step 3 (recovered): dirty guard clears -> retry succeeds and clears hasLayoutRecovery
    veto = false
    fireEvent.click(within(activePaneMenu()).getByRole('button', { name: zh.restoreBrowserLayout }))
    expect(controller.getSnapshot().hasLayoutRecovery).toBe(false)

    // --- 64-window limit 3-step across all 5 window-allocating controls ---
    const reportSpy = vi.spyOn(controller, 'report')
    const createSpy = vi.spyOn(controller.store, 'createWindow')
    const moveNewSpy = vi.spyOn(controller.store, 'movePaneToNewWindow')
    const restoreSpy = vi.spyOn(controller.store, 'restoreWindow')

    // Prepare a closed window so restoreWindow is available in window menu
    act(() => {
        controller.store.createWindow('TempClose')
        controller.store.closeWindow(controller.store.active().id)
    })
    expect(controller.store.canRestoreWindow()).toBe(true)

    // Step 1 (healthy): all controls succeed below limit
    const beforeFooterNew = controller.getSnapshot().layout.windows.length
    fireEvent.click(within(footer()).getByRole('button', { name: zh.newWindow }))
    expect(controller.getSnapshot().layout.windows.length).toBe(beforeFooterNew + 1)
    act(() => controller.closeSessionPicker())

    const beforeMenuNew = controller.getSnapshot().layout.windows.length
    fireEvent.click(within(openWinMenu()).getByRole('menuitem', { name: zh.newWindow }))
    expect(controller.getSnapshot().layout.windows.length).toBe(beforeMenuNew + 1)
    act(() => controller.closeSessionPicker())

    // Step 2 (transientFault): simulate 64-window ceiling on all 5 controls -> reported cleanly, menus close, state intact
    createSpy.mockImplementation(() => { throw new Error('window limit reached') })
    moveNewSpy.mockImplementation(() => { throw new Error('window limit reached') })
    restoreSpy.mockImplementation(() => { throw new Error('window limit reached') })

    fireEvent.click(within(footer()).getByRole('button', { name: zh.newWindow }))
    expect(reportSpy).toHaveBeenCalledTimes(1)
    fireEvent.click(within(activePaneMenu()).getByRole('button', { name: zh.moveToNewWindow }))
    expect(reportSpy).toHaveBeenCalledTimes(2)
    fireEvent.click(within(openWinMenu()).getByRole('menuitem', { name: zh.newWindow }))
    expect(screen.queryByRole('menu', { name: zh.windowActions })).toBeNull()
    fireEvent.click(within(openWinMenu()).getByRole('menuitem', { name: zh.restoreWindow }))
    expect(screen.queryByRole('menu', { name: zh.windowActions })).toBeNull()
    expect(controller.store.canRestoreWindow()).toBe(true)
    fireEvent.click(within(openWinMenu()).getByRole('menuitem', { name: zh.moveToNewWindow }))
    expect(screen.queryByRole('menu', { name: zh.windowActions })).toBeNull()
    expect(reportSpy).toHaveBeenCalledTimes(5)

    // Step 3 (recovered): capacity freed -> all 5 controls succeed on retry
    createSpy.mockRestore()
    moveNewSpy.mockRestore()
    restoreSpy.mockRestore()
    // Use distinct sessions: a second single-chat tab for the same session is deduplicated.
    const c1 = controller.getSnapshot().layout.windows.length
    fireEvent.click(within(footer()).getByRole('button', { name: zh.newWindow }))
    expect(controller.getSnapshot().layout.windows.length).toBe(c1 + 1)
    act(() => {
        controller.openSession(sessionResourceId('local', 's1'))
        controller.openSession(sessionResourceId('local', 's2'), 'horizontal')
    })
    const c2 = controller.getSnapshot().layout.windows.length
    fireEvent.click(within(activePaneMenu()).getByRole('button', { name: zh.moveToNewWindow }))
    expect(controller.getSnapshot().layout.windows.length).toBe(c2 + 1)
    const c3 = controller.getSnapshot().layout.windows.length
    fireEvent.click(within(openWinMenu()).getByRole('menuitem', { name: zh.newWindow }))
    expect(controller.getSnapshot().layout.windows.length).toBe(c3 + 1)
    act(() => {
        controller.openSession(sessionResourceId('local', 's1'))
        controller.openSession(sessionResourceId('local', 's2'), 'horizontal')
    })
    const c4 = controller.getSnapshot().layout.windows.length
    fireEvent.click(within(openWinMenu()).getByRole('menuitem', { name: zh.restoreWindow }))
    expect(controller.store.canRestoreWindow()).toBe(false)
    expect(controller.getSnapshot().layout.windows.length).toBe(c4 + 1)
    const moveNewWinSpy2 = vi.spyOn(controller.store, 'movePaneToNewWindow')
    fireEvent.click(within(openWinMenu()).getByRole('menuitem', { name: zh.moveToNewWindow }))
    expect(moveNewWinSpy2).toHaveBeenCalledTimes(1)
})

test('Recoverability 3-step: row open (desktop + mobile picker Bug 3), split opens, quick actions, pin/fork/archive/delete recover after transient faults', async () => {
    let retainShouldFail = false
    const retain = vi.fn(() => ({
        ready: retainShouldFail ? Promise.reject(new Error('503 retain down')) : Promise.resolve(),
        release() {},
    }))
    const sourceActions = {
        rename: vi.fn(async () => {}),
        archive: vi.fn(async () => {}),
        delete: vi.fn(async () => {}),
    }
    const src = makeSourceSummary('act-1', 'SrcChat', '/work/a', 500, { engine: 'codex', codex: true })
    const dsh = makeSummary('dsh-rt', 'LocalRt', '/work/b', 400)
    const { controller, navigation } = createController({
        summaries: [src, dsh],
        retain: retain as unknown as WorkspaceOptions['sessions']['retain'],
        sourceActions,
    })

    // --- Mobile picker Bug 3 regression (renderRow::button::onClick@14) ---
    const dshRowId = sessionResourceId('local', 'dsh-rt')
    const srcRowId = sessionResourceId('local', src.id)
    // Step 1 (healthy): open session -> lease ready
    act(() => controller.openSession(dshRowId))
    const mobilePaneId = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(mobilePaneId)?.status).toBe('ready'))

    // Step 2 (transientFault): open src while retain fails -> lease failed -> open mobile picker
    retainShouldFail = true
    act(() => controller.openSession(srcRowId))
    await waitFor(() => expect(controller.getSnapshot().leases.get(mobilePaneId)?.status).toBe('failed'))
    act(() => controller.requestSessionPicker())
    const mobView = renderSidebar(controller, { wide: false, narrow: true })

    // Step 3 (recovered): retain heals -> tapping the already-focused failed session in mobile picker MUST recover lease to ready!
    retainShouldFail = false
    fireEvent.click(screen.getByRole('button', { name: /SrcChat/ }))
    expect(controller.getSnapshot().pickingSession).toBe(false)
    await waitFor(() => expect(controller.getSnapshot().leases.get(mobilePaneId)?.status).toBe('ready'))
    mobView.view.unmount()

    // --- Desktop sidebar: openCurrent/openBeside/openBelow, quick actions, pin/fork/archive/delete 3-step ---
    renderSidebar(controller, { wide: true })
    const getRow = (id: string) => document.querySelector<HTMLElement>(`[data-session-row="${id}"]`)!
    const openRowMenu = (id: string) => {
        fireEvent.contextMenu(getRow(id), { clientX: 20, clientY: 20 })
        const menu = screen.getByRole('menu')
        expect(menu).toBeInTheDocument()
        return menu
    }
    const reportSpy = vi.spyOn(controller, 'report')

    // Row menu openCurrent (@1), openBeside (@2), openBelow (@3), desktop quick openBeside (@15): fault -> recover
    retainShouldFail = true
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.openCurrent }))
    const curPaneId = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(curPaneId)?.status).toBe('failed'))
    retainShouldFail = false
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.openCurrent }))
    await waitFor(() => expect(controller.getSnapshot().leases.get(curPaneId)?.status).toBe('ready'))

    retainShouldFail = true
    fireEvent.click(within(openRowMenu(srcRowId)).getByRole('menuitem', { name: zh.openBeside }))
    const besidePaneId = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(besidePaneId)?.status).toBe('failed'))
    retainShouldFail = false
    fireEvent.click(within(openRowMenu(srcRowId)).getByRole('menuitem', { name: zh.openBeside }))
    await waitFor(() => expect(controller.getSnapshot().leases.get(controller.store.focusedPane().id)?.status).toBe('ready'))

    retainShouldFail = true
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.openBelow }))
    const belowPaneId = controller.store.focusedPane().id
    await waitFor(() => expect(controller.getSnapshot().leases.get(belowPaneId)?.status).toBe('failed'))
    retainShouldFail = false
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.openBelow }))
    await waitFor(() => expect(controller.getSnapshot().leases.get(controller.store.focusedPane().id)?.status).toBe('ready'))

    // Pin (@6) & Quick-action Pin (@15): healthy -> 503 -> recovered
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.pin }))
    await waitFor(() => expect(navigation.pinSession).toHaveBeenCalledTimes(1))
    vi.mocked(navigation.pinSession).mockRejectedValueOnce(new Error('503 pin failed'))
    fireEvent.click(within(getRow(dshRowId)).getByRole('button', { name: zh.pin }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: '503 pin failed' })))
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.pin }))
    await waitFor(() => expect(navigation.pinSession).toHaveBeenCalledTimes(3))

    // Fork (@7): healthy -> 503 -> recovered
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.fork }))
    await waitFor(() => expect(navigation.forkSession).toHaveBeenCalledTimes(1))
    vi.mocked(navigation.forkSession).mockRejectedValueOnce(new Error('503 fork failed'))
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.fork }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: '503 fork failed' })))
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.fork }))
    await waitFor(() => expect(navigation.forkSession).toHaveBeenCalledTimes(3))

    // Archive (@9 & @15) with optimistic rollback on source row: healthy -> 503 rollback -> recovered
    act(() => controller.openSession(srcRowId))
    sourceActions.archive.mockRejectedValueOnce(new Error('503 archive failed'))
    fireEvent.click(within(getRow(srcRowId)).getByRole('button', { name: zh.archive }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: '503 archive failed' })))
    expect(controller.getSnapshot().catalog.byId[srcRowId]?.archived).toBeFalsy()
    expect(controller.store.focusedPane().resource).toEqual(expect.objectContaining({ kind: 'chat', sessionId: srcRowId }))
    fireEvent.click(within(openRowMenu(srcRowId)).getByRole('menuitem', { name: zh.archive }))
    await waitFor(() => expect(sourceActions.archive).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(controller.getSnapshot().layout.windows.flatMap(w => w.root.kind === 'pane' ? [w.root] : []).some(p => p.resource.kind === 'chat' && p.resource.sessionId === srcRowId)).toBe(false))

    // Delete confirmation confirm (@11): 503 preserves open pane -> recovered deletes and closes pane
    act(() => controller.openSession(dshRowId))
    vi.mocked(navigation.deleteSession!).mockRejectedValueOnce(new Error('503 delete failed'))
    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.deleteSession }))
    const delDlgFail = screen.getByRole('dialog', { name: zh.deleteSession })
    expect(delDlgFail).toBeInTheDocument()
    fireEvent.click(within(delDlgFail).getByRole('button', { name: zh.deleteSession }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: '503 delete failed' })))
    // Pane stays bound to dshRowId because delete failed
    expect(controller.store.focusedPane().resource).toEqual(expect.objectContaining({ kind: 'chat', sessionId: dshRowId }))

    fireEvent.click(within(openRowMenu(dshRowId)).getByRole('menuitem', { name: zh.deleteSession }))
    const delDlgOk = screen.getByRole('dialog', { name: zh.deleteSession })
    expect(delDlgOk).toBeInTheDocument()
    fireEvent.click(within(delDlgOk).getByRole('button', { name: zh.deleteSession }))
    await waitFor(() => expect(navigation.deleteSession).toHaveBeenCalledTimes(2))
    expect(controller.store.focusedPane().resource.kind).toBe('empty')
})

test('Recoverability 3-step: host capability loss, remote read-sync failure, clipboard denial, and discovery refresh recover cleanly', async () => {
    const remoteSummary = makeSourceSummary('cap-1', 'RemoteCap', '/remote/dir', 800, { engine: 'codex', machineId: 'rem-host' })
    const remoteListState = makeListState([remoteSummary], 'ready')
    const makeRemoteHost = (withActions: boolean): WorkspaceHost => ({
        id: 'rem-host',
        label: 'Remote Box',
        sessions: {
            list: { getSnapshot: () => remoteListState, subscribe: () => () => {} },
            refresh: vi.fn(async () => {}),
            retain: vi.fn(() => ({ ready: Promise.resolve(), release() {} })),
            using: vi.fn(async () => ({ ok: true as const, value: undefined })),
            search: vi.fn(async () => []),
            create: vi.fn(async () => 'r-new' as SessionId),
        } as unknown as WorkspaceHost['sessions'],
        navigation: {
            openSession: vi.fn(), startSession: vi.fn(),
            archiveSession: vi.fn(async () => {}), unarchiveSession: vi.fn(async () => {}),
            pinSession: vi.fn(async () => {}), unpinSession: vi.fn(async () => {}),
            forkSession: vi.fn(async () => 'r-fork' as SessionId),
        } as unknown as WorkspaceHost['navigation'],
        renderConversation: () => null,
        ...(withActions ? { sourceActions: { rename: vi.fn(async () => {}), archive: vi.fn(async () => {}), delete: vi.fn(async () => {}) } } : {}),
    })

    const localSrc = makeSourceSummary('loc-1', 'LocalSource', '/local/dir', 900, { engine: 'codex' })
    const { controller } = createController({
        summaries: [localSrc],
        sourceActions: { rename: vi.fn(async () => {}), archive: vi.fn(async () => {}), delete: vi.fn(async () => {}) },
    })
    controller.sidebar.change({ mode: 'folders' })
    let detachRemote = controller.addHost(makeRemoteHost(true))
    renderSidebar(controller, { wide: true })

    const remoteRowId = sessionResourceId('rem-host', remoteSummary.id)
    const localRowId = sessionResourceId('local', localSrc.id)
    const openRowMenu = (id: string) => {
        const el = document.querySelector<HTMLElement>(`[data-session-row="${id}"]`)!
        fireEvent.contextMenu(el, { clientX: 20, clientY: 20 })
        const menu = screen.getByRole('menu')
        expect(menu).toBeInTheDocument()
        return menu
    }

    // --- 1. Host capability bits 3-step (renderRow::button::onClick@4 Rename & @10 Delete) ---
    // Step 1 (healthy): both Rename and Delete appear
    const mHealthy = openRowMenu(remoteRowId)
    expect(within(mHealthy).getByRole('menuitem', { name: zh.rename })).toBeInTheDocument()
    expect(within(mHealthy).getByRole('menuitem', { name: zh.deleteSession })).toBeInTheDocument()
    fireEvent.keyDown(mHealthy, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()

    // Step 2 (transientFault): host drops sourceActions -> Rename and Delete hide cleanly
    act(() => { detachRemote(); detachRemote = controller.addHost(makeRemoteHost(false)) })
    const mDegraded = openRowMenu(remoteRowId)
    expect(within(mDegraded).queryByRole('menuitem', { name: zh.rename })).toBeNull()
    expect(within(mDegraded).queryByRole('menuitem', { name: zh.deleteSession })).toBeNull()
    fireEvent.keyDown(mDegraded, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()

    // Step 3 (recovered): host reconnects with sourceActions -> Rename and Delete reappear and open dialogs
    act(() => { detachRemote(); detachRemote = controller.addHost(makeRemoteHost(true)) })
    fireEvent.click(within(openRowMenu(remoteRowId)).getByRole('menuitem', { name: zh.rename }))
    expect(screen.getByRole('dialog', { name: zh.rename })).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.rename })).getByRole('button', { name: zh.cancel }))
    expect(screen.queryByRole('dialog', { name: zh.rename })).toBeNull()
    fireEvent.click(within(openRowMenu(remoteRowId)).getByRole('menuitem', { name: zh.deleteSession }))
    expect(screen.getByRole('dialog', { name: zh.deleteSession })).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: zh.deleteSession })).getByRole('button', { name: zh.cancel }))
    expect(screen.queryByRole('dialog', { name: zh.deleteSession })).toBeNull()

    // --- 2. Remote read-sync 3-step (renderRow::button::onClick@5 & SessionSidebar::button::onClick@9) ---
    let readSyncFail = false
    const markSeenCalls: string[] = []
    controller.sidebar.installReadActions({
        canMarkSeen: () => true,
        markSeen(id: string) {
            markSeenCalls.push(id)
            if (readSyncFail) {
                controller.sidebar.setReadStatus(id, 'error')
                controller.sidebar.setSourceUnread([{ id: localRowId, updatedAt: 900, unread: true }])
            } else {
                controller.sidebar.setReadStatus(id, 'ready')
                controller.sidebar.setSourceUnread([{ id: localRowId, updatedAt: 900, unread: false }])
            }
        },
    })
    // Step 1 (healthy): unread -> markRead succeeds -> ready
    act(() => controller.sidebar.setSourceUnread([{ id: localRowId, updatedAt: 900, unread: true }]))
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.markRead }))
    expect(controller.sidebar.getSnapshot().readStatus[localRowId]).toBe('ready')
    expect(controller.sidebar.isUnread(localRowId, 900)).toBe(false)

    // Step 2 (transientFault): unread again, remote sync fails -> readStatus='error', row stays unread, Mark all read stays enabled
    readSyncFail = true
    act(() => controller.sidebar.setSourceUnread([{ id: localRowId, updatedAt: 900, unread: true }]))
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.markRead }))
    expect(controller.sidebar.getSnapshot().readStatus[localRowId]).toBe('error')
    expect(controller.sidebar.isUnread(localRowId, 900)).toBe(true)

    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.options"]')!)
    const optDlg = screen.getByRole('dialog', { name: zh.sidebarOptions })
    const markAllBtn = optDlg.querySelector<HTMLButtonElement>('.hapi-mark-all')!
    expect(markAllBtn).toBeEnabled()
    fireEvent.click(markAllBtn)
    await waitFor(() => expect(controller.sidebar.getSnapshot().readStatus[localRowId]).toBe('error'))
    // Bug 4 regression: button MUST stay enabled while readStatus === 'error' so user can retry Mark all read
    expect(markAllBtn).toBeEnabled()

    // Step 3 (recovered): remote sync recovers -> Mark all read retries the failed row -> ready & button disables
    readSyncFail = false
    fireEvent.click(markAllBtn)
    await waitFor(() => expect(controller.sidebar.getSnapshot().readStatus[localRowId]).toBe('ready'))
    await waitFor(() => expect(markAllBtn).toBeDisabled())
    fireEvent.click(within(optDlg).getByRole('button', { name: zh.dismiss }))
    expect(screen.queryByRole('dialog', { name: zh.sidebarOptions })).toBeNull()

    // --- 3. Clipboard 3-step (@11, @12, @13, folder copyDirectory @4) ---
    const reportSpy = vi.spyOn(controller, 'report')
    const writeHealthy = vi.fn(async () => {})
    stubClipboard(writeHealthy)
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copySourceId }))
    await waitFor(() => expect(writeHealthy).toHaveBeenCalledTimes(1))
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copyNativeId }))
    await waitFor(() => expect(writeHealthy).toHaveBeenCalledTimes(2))
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copyDisplayId }))
    await waitFor(() => expect(writeHealthy).toHaveBeenCalledTimes(3))
    const localFolder = [...document.querySelectorAll<HTMLElement>('section.hapi-folder')].find(f => f.textContent?.includes('dir'))!
    fireEvent.click(within(localFolder).getByRole('button', { name: zh.copyDirectory }))
    await waitFor(() => expect(writeHealthy).toHaveBeenCalledTimes(4))

    // Step 2 (transientFault): writeText rejects with NotAllowedError across all 4 copy actions
    const writeDenied = vi.fn(async () => { throw new Error('NotAllowedError') })
    stubClipboard(writeDenied)
    reportSpy.mockClear()
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copySourceId }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledTimes(1))
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copyNativeId }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledTimes(2))
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copyDisplayId }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledTimes(3))
    fireEvent.click(within(localFolder).getByRole('button', { name: zh.copyDirectory }))
    await waitFor(() => expect(reportSpy).toHaveBeenCalledTimes(4))

    // Step 3 (recovered): clipboard permission returns -> all 4 copy actions succeed again
    const writeRecovered = vi.fn(async () => {})
    stubClipboard(writeRecovered)
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copySourceId }))
    await waitFor(() => expect(writeRecovered).toHaveBeenCalledTimes(1))
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copyNativeId }))
    await waitFor(() => expect(writeRecovered).toHaveBeenCalledTimes(2))
    fireEvent.click(within(openRowMenu(localRowId)).getByRole('menuitem', { name: zh.copyDisplayId }))
    await waitFor(() => expect(writeRecovered).toHaveBeenCalledTimes(3))
    fireEvent.click(within(localFolder).getByRole('button', { name: zh.copyDirectory }))
    await waitFor(() => expect(writeRecovered).toHaveBeenCalledTimes(4))

    // --- 4. Options toolbar refresh (@3) & Machines discovery refresh (@4) 3-step ---
    fireEvent.click(document.querySelector('[data-agent-id="dsh.web.sidebar.options"]')!)
    const optDlg2 = screen.getByRole('dialog', { name: zh.sidebarOptions })
    const nativeBox = optDlg2.querySelector('.hapi-sidebar-native') as HTMLElement
    // Step 1 (healthy): no discovery refresh button in Machines section
    expect(within(nativeBox).queryByRole('button', { name: zh.refresh })).toBeNull()

    // Step 2 (transientFault): host discovery fails + refresh rejects -> Machines & toolbar refresh report error & stay clickable
    act(() => controller.catalogHostFailed('rem-host', 'Remote Box', new Error('503 host down')))
    const machRefresh = within(nativeBox).getByRole('button', { name: zh.refresh })
    const tbRefresh = within(optDlg2.querySelector('.hapi-sidebar-toolbar') as HTMLElement).getByRole('button', { name: zh.refresh })
    const refSpy = vi.spyOn(controller, 'refresh')
    refSpy.mockRejectedValueOnce(new Error('503 toolbar down'))
    fireEvent.click(tbRefresh)
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: '503 toolbar down' })))
    refSpy.mockRejectedValueOnce(new Error('503 machines down'))
    fireEvent.click(machRefresh)
    await waitFor(() => expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ message: '503 machines down' })))

    // Step 3 (recovered): refresh succeeds & host reports ready -> Machines error & error-only Refresh disappear
    refSpy.mockImplementationOnce(async () => { act(() => controller.catalogHostReady('rem-host', 'Remote Box')) })
    fireEvent.click(machRefresh)
    await waitFor(() => expect(within(nativeBox).queryByRole('button', { name: zh.refresh })).toBeNull())
    refSpy.mockResolvedValueOnce(undefined)
    fireEvent.click(tbRefresh)
    await waitFor(() => expect(refSpy).toHaveBeenCalledTimes(4))
    refSpy.mockRestore()
    fireEvent.click(within(optDlg2).getByRole('button', { name: zh.dismiss }))

    // --- 5. Empty-list discovery error Refresh (@2) 3-step ---
    const { controller: emptyCtrl, updateList: updateEmpty } = createController({ summaries: [makeSummary('e1', 'Loaded', '/e', 100)] })
    const emptyView = renderSidebar(emptyCtrl, { wide: true })
    // Step 1 (healthy): sessions present -> no empty-list error status
    expect(within(emptyView.view.container).queryByRole('status')).toBeNull()
    // Step 2 (transientFault): catalog empty + sourceError -> Refresh appears & survives rejection
    updateEmpty([])
    act(() => emptyCtrl.catalogDiscoveryFailed('Discovery 503'))
    const emptyErrReport = vi.spyOn(emptyCtrl, 'report')
    const emptyRefSpy = vi.spyOn(emptyCtrl, 'refresh').mockRejectedValueOnce(new Error('Retry 503'))
    const emptyRefreshBtn = within(within(emptyView.view.container).getByRole('status')).getByRole('button', { name: zh.refresh })
    fireEvent.click(emptyRefreshBtn)
    await waitFor(() => expect(emptyErrReport).toHaveBeenCalledWith(expect.objectContaining({ message: 'Retry 503' })))
    expect(emptyRefreshBtn).toBeEnabled()
    // Step 3 (recovered): discovery heals & populates sessions -> empty error block disappears
    emptyRefSpy.mockImplementationOnce(async () => {
        act(() => emptyCtrl.setHostDiscovery([{ id: 'local', label: 'DSH', online: true }]))
        updateEmpty([makeSummary('e1', 'Loaded', '/e', 100)])
    })
    fireEvent.click(emptyRefreshBtn)
    await waitFor(() => expect(within(emptyView.view.container).queryByRole('status')).toBeNull())
    emptyView.view.unmount()
    detachRemote()
})
