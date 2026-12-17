import { forgeAddress } from './source-forge.ts'
import { PaneFilesState } from './pane-files-state.tsx'
import { userErrorText } from './error-policy.ts'
import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { MIN_PANE_WIDTH, filterSessions, sessionLocation, type WorkspaceController } from './controller.ts'
import { isSourceSessionId } from '../remote/protocol.ts'
import { browserWorkspaceLanguage, isInternalIdentifier, readableEngine, readableHost, stableLabel } from './locales.ts'
import type { WorkspaceKey, WorkspaceTranslate } from './locales.ts'
import { paneRectangles, panes, splitBoundaries, type PaneNode, type SplitBoundary, type WorkspaceWindow } from './model.ts'
import { PrefixKeys, runWorkspaceCommand, WORKSPACE_PREFIX_TIMEOUT_MS } from './shortcuts.ts'
import type { SessionSidebarProps, WorkspaceRootProps } from './slots.ts'
import { SourceCreateDialog } from './source-create-dialog.tsx'
import { needsAttention as activityNeedsAttention, sourceProjection, paneTitle, sessionActivity, sessionDestinations, sessionFolder, windowActivity, windowAlias, windowTitle } from '../workspace/presentation.ts'
import { useNarrowViewport, useWorkspaceViewport } from '../workspace/viewport.ts'
import { workspaceFocusesSinglePane } from '../shared/workspace-presentation.ts'
import { useDebouncedSidebarQuery } from './sidebar-search-query.ts'
import { pendingTarget } from '../workspace/pending-target.ts'
import { SourceResumeMenu } from './source-resume-menu.tsx'
import { sourceResumeIdentity } from './source-resume-command.ts'
import type { WorkspaceCatalogRow } from './controller.ts'
import { PaneOpenError } from './pane-open-error.tsx'
import type { SidebarFilter } from '../workspace/sidebar-state.ts'
import { isSubagentRow } from '../workspace/sidebar-row.ts'
import { branchUnread, projectSidebarRows, sidebarTree, type SidebarBranch, type SidebarTreeRow } from '../workspace/sidebar-tree.ts'
import { SidebarActionSurface } from './sidebar-action-surface.tsx'
import { sidebarActionFacts, sidebarMenuPosition, SidebarPress } from '../workspace/sidebar-actions.ts'
import { WorkspaceSourceExportPanel } from './source-export.tsx'
import { MachineHealthRow } from './machine-health-view.tsx'
import { useWorkspacePaneDrop, dropOnWorkspaceWindow } from './workspace-drag.tsx'
import { useWorkspaceLinks, WorkspaceLinkNotice } from './workspace-links.tsx'
import { useDebouncedOffline } from './lifecycle-resilience.ts'
import { acceptsWorkspaceDrag, writeWorkspaceDrag } from '../workspace/drag.ts'
import { SidebarScrollAnchor } from './sidebar-scroll.tsx'
import { SidebarWindow, type SidebarScrollObserver } from './sidebar-window.tsx'
const estimateRecentRowSize = (item: { heading?: string | null | undefined; followingDay?: boolean | undefined }, base: number): number =>
    base + (item.heading ? item.followingDay ? 37 : 26 : 0)
import { SidebarScope } from './sidebar-scope.tsx'
import { SidebarSearchControls } from './sidebar-search-controls.tsx'
import { ReadStateIndicator, SessionRowState, SessionTime } from './sidebar-row-state.tsx'
import { buildSidebarSearchIndex, compareSidebarSearch } from '../workspace/sidebar-search.ts'
import { SidebarBookmarks } from '../workspace/sidebar-bookmarks.ts'
import { justNowOrder, type JustNowOrder, localDayKey, matchesSidebarTime, newestFirst, sidebarTime, sidebarDayLabel, sidebarTimeRange } from '../workspace/sidebar-time.ts'
import { nextSidebarPreview, previousSidebarPreview, sidebarActiveRoots, sidebarActivityBuckets, sidebarBranchFacts, sidebarPreview, sidebarSessionActive, type SidebarActivityBucket } from '../workspace/sidebar-sections.ts'

import { ActivityIcon, activityTitle, TopicIcon, UnreadIcon } from './session-icons.tsx'

/** One readable label for a conversation; identifiers never stand in for titles. */
function readableTitle(raw: string | null | undefined, t: WorkspaceTranslate, max = 48): string {
    const label = stableLabel(raw, max)
    return !label || isInternalIdentifier(raw) ? t('untitledConversation') : label
}

export function WorkspaceIcon({ kind, size = 16 }: { kind: 'horizontal' | 'vertical' | 'add' | 'close' | 'zoom' | 'grid' | 'restore' | 'more' | 'search' | 'refresh' | 'sidebar' | 'help' | 'folder' | 'git' | 'back' | 'pin' | 'unpin' | 'archive' | 'unarchive'; size?: number }) {
    const paths = {
        horizontal: 'M3 3h18v18H3zM12 3v18', vertical: 'M3 3h18v18H3zM3 12h18',
        add: 'M12 5v14M5 12h14', close: 'm6 6 12 12M6 18 18 6', zoom: 'M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5',
        grid: 'M3 3h18v18H3zM12 3v18M3 12h18', restore: 'M3 10a9 9 0 1 1 2 9M3 3v7h7',
        more: 'M5 12h.01M12 12h.01M19 12h.01', search: 'M20 20l-5-5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
        refresh: 'M20 7a9 9 0 0 0-16 2M20 3v5h-5M4 17a9 9 0 0 0 16-2M4 21v-5h5',
        sidebar: 'M3 3h18v18H3zM9 3v18', help: 'M9 9a3 3 0 0 1 6 0c0 2-3 2-3 5M12 18h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
        pin: 'M8 3h8l-1 7 3 3v2H6v-2l3-3zM12 15v6', unpin: 'm3 3 18 18M9 3h7l-1 7M7 12l-1 1v2h9M12 15v6',
        archive: 'M3 4h18v4H3zM5 8v12h14V8M9 12h6', unarchive: 'M3 4h18v4H3zM5 8v12h14V8M12 17v-6m-3 3 3-3 3 3',
        git: 'M6 3v13m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6M18 2a3 3 0 1 0 0 6 3 3 0 1 0 0-6M18 8c0 6-12 2-12 8',
        folder: 'M3 7V4h6l2 3h10v13H3zM3 10h18', back: 'm15 18-6-6 6-6',
    }
    return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[kind]}/></svg>
}

function IconButton({ label, icon, onClick, disabled = false, pressed, agentId }: {
    label: string; icon: Parameters<typeof WorkspaceIcon>[0]['kind']; onClick: () => void; disabled?: boolean; pressed?: boolean; agentId?: string
}) {
    return <button type="button" className="hapi-icon-button" title={label} aria-label={label} onClick={onClick} disabled={disabled} aria-pressed={pressed} data-agent-id={agentId}><WorkspaceIcon kind={icon}/></button>
}

function WindowTabCloseButton({ label, onClose }: { label: string; onClose: () => void }) {
    return <button type="button" className="hapi-window-tab-close" title={label} aria-label={label} tabIndex={-1}
        onPointerDown={event => { event.stopPropagation() }}
        onClick={event => { event.stopPropagation(); onClose() }}><WorkspaceIcon kind="close"/></button>
}

export function Dialog({ title, children, close, t }: { title: string; children: ReactNode; close: () => void; t: WorkspaceTranslate }) {
    const ref = useRef<HTMLDialogElement>(null)
    const closeRef = useRef(close)
    closeRef.current = close
    useEffect(() => {
        const dialog = ref.current
        if (dialog && !dialog.open) dialog.showModal()
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
            if (!dialog?.open) return
            event.preventDefault(); event.stopPropagation(); closeRef.current()
        }
        document.addEventListener('keydown', onKeyDown)
        return () => { document.removeEventListener('keydown', onKeyDown); if (dialog?.open) dialog.close() }
    }, [])
    return <dialog ref={ref} className="hapi-dialog" aria-label={title} onCancel={event => { event.preventDefault(); close() }}>
        <header><h2>{title}</h2><IconButton label={t('dismiss')} icon="close" onClick={close}/></header>
        {children}
    </dialog>
}

function RenameDialog({ title, initial, save, close, t }: {
    title: string; initial: string; save: (value: string) => Promise<void> | void; close: () => void; t: WorkspaceTranslate
}) {
    const [value, setValue] = useState(initial)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState<string | null>(null), alive = useRef(true); useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
    return <Dialog title={title} close={close} t={t}><form onSubmit={event => {
        event.preventDefault()
        if (pending || !value.trim()) return
        setPending(true); setError(null)
        void Promise.resolve().then(() => save(value)).then(() => { if (alive.current) close() }, error => { if (alive.current) setError(error instanceof Error ? error.message : String(error)) }).finally(() => { if (alive.current) setPending(false) })
    }}>
        <label>{t('name')}<Input autoFocus maxLength={200} value={value} onChange={(event: import("react").ChangeEvent<HTMLInputElement>) => { setValue(event.currentTarget.value); if (error) setError(null) }} disabled={pending}/></label>
        {error && <p className="hapi-error" role="alert">{userErrorText(error, document.documentElement.lang || browserWorkspaceLanguage())}</p>}
        <div className="hapi-button-row"><Button variant="outline" size="sm" type="button" onClick={close}>{t('cancel')}</Button><Button variant="primary" size="sm" type="submit" disabled={pending || !value.trim()}>{t('save')}</Button></div>
    </form></Dialog>
}

function ResizeHandle({ boundary, controller, stage, t }: { boundary: SplitBoundary; controller: WorkspaceController; stage: HTMLDivElement | null; t: WorkspaceTranslate }) {
    const drag = useRef<{ pointerId: number; coordinate: number; pixels: number; left: number; right: number } | null>(null)
    const [previewRatio, setPreviewRatio] = useState<number | null>(null)
    const horizontal = boundary.axis === 'horizontal'
    const ratio = boundary.leftWeight / (boundary.leftWeight + boundary.rightWeight)
    const position = boundary.position + ((previewRatio ?? ratio) - ratio) * boundary.pairSize
    const style: CSSProperties = horizontal
        ? { left: `${position}%`, top: `${boundary.crossStart}%`, height: `${boundary.crossSize}%` }
        : { top: `${position}%`, left: `${boundary.crossStart}%`, width: `${boundary.crossSize}%` }
    const clampRatio = (value: number, pixels: number): number => {
        const minimum = horizontal && pixels > 0 ? Math.min(0.5, Math.max(0.08, MIN_PANE_WIDTH / pixels)) : 0.08
        return Math.max(minimum, Math.min(1 - minimum, value))
    }
    const pointerRatio = (event: ReactPointerEvent<HTMLDivElement>): number | null => {
        const current = drag.current
        if (!current || current.pointerId !== event.pointerId) return null
        const delta = ((horizontal ? event.clientX : event.clientY) - current.coordinate) / current.pixels
        return clampRatio(current.left / (current.left + current.right) + delta, current.pixels)
    }
    return <div className={`hapi-resize ${horizontal ? 'hapi-resize-horizontal' : 'hapi-resize-vertical'}`} style={style}
        role="separator" tabIndex={0} aria-label={t('resize')} aria-orientation={horizontal ? 'vertical' : 'horizontal'}
        aria-valuemin={8} aria-valuemax={92} aria-valuenow={Math.round((previewRatio ?? ratio) * 100)} title={t('resizeHelp')}
        onPointerDown={event => {
            if (event.button !== 0 || !stage) return
            const rect = stage.getBoundingClientRect()
            const pixels = (horizontal ? rect.width : rect.height) * boundary.pairSize / 100
            if (pixels <= 0) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            drag.current = { pointerId: event.pointerId, coordinate: horizontal ? event.clientX : event.clientY, pixels, left: boundary.leftWeight, right: boundary.rightWeight }
        }}
        onPointerMove={event => { if (drag.current?.pointerId === event.pointerId) setPreviewRatio(pointerRatio(event)) }}
        onPointerUp={event => {
            const value = pointerRatio(event)
            if (value === null) return
            const total = boundary.leftWeight + boundary.rightWeight
            drag.current = null
            setPreviewRatio(null)
            event.currentTarget.releasePointerCapture(event.pointerId)
            if (value !== ratio) controller.store.resize(boundary.splitId, boundary.boundary, total * value, total * (1 - value))
        }}
        onLostPointerCapture={() => { drag.current = null; setPreviewRatio(null) }}
        onDoubleClick={() => controller.store.resize(boundary.splitId, boundary.boundary, 1, 1)}
        onKeyDown={event => {
            const increase = horizontal ? event.key === 'ArrowRight' : event.key === 'ArrowDown'
            const decrease = horizontal ? event.key === 'ArrowLeft' : event.key === 'ArrowUp'
            if (!increase && !decrease) return
            event.preventDefault()
            const delta = (increase ? 1 : -1) * (event.shiftKey ? 0.1 : 0.02)
            const value = clampRatio(ratio + delta, (stage?.clientWidth ?? 0) * boundary.pairSize / 100)
            const total = boundary.leftWeight + boundary.rightWeight
            controller.store.resize(boundary.splitId, boundary.boundary, total * value, total * (1 - value))
        }}/>
}

class PaneContentBoundary extends Component<{ resetKey: string; sessionId: string; language: string; t: WorkspaceTranslate; close: () => void; children: ReactNode }, { error?: unknown }> {
    override state: { error?: unknown } = {}
    private readonly clearError = (): void => { this.setState({ error: undefined }) }
    static getDerivedStateFromError(error: unknown): { error: unknown } { return { error } }
    override componentDidUpdate(prev: { resetKey: string }): void {
        if (prev.resetKey !== this.props.resetKey && this.state.error !== undefined) this.setState({ error: undefined })
    }
    override render(): ReactNode {
        if (this.state.error !== undefined) {
            return <PaneOpenError
                lease={{ hostId: 'local', sessionId: this.props.sessionId, status: 'failed', error: userErrorText(this.state.error, this.props.language), retryable: true }}
                language={this.props.language} t={this.props.t} retry={this.clearError} close={this.props.close}/>
        }
        return this.props.children
    }
}

function WorkspacePane({ pane, window, focused, hidden, mobile, style, controller, bind, create, language, t }: {
    pane: PaneNode; window: WorkspaceWindow; focused: boolean; hidden: boolean; mobile: boolean; style: CSSProperties;
    controller: WorkspaceController; bind: (pane: PaneNode, visible: boolean) => ReactNode; create: () => void;
    language: string; t: WorkspaceTranslate
}) {
    const snapshot = controller.getSnapshot()
    const summary = pane.resource.kind !== 'empty' ? snapshot.catalog.byId[pane.resource.sessionId] : undefined
    const location = sessionLocation(summary)
    const lease = snapshot.leases.get(pane.id)
    const element = useRef<HTMLElement>(null)
    const lastVisibleSize = useRef<{ width: number; height: number } | null>(null)
    const drop = useWorkspacePaneDrop(controller, pane, hidden)
    useLayoutEffect(() => {
        const node = element.current
        if (!node) return
        node.inert = hidden
        if (hidden) return
        // ResizeObserver already carries the completed border-box layout. A
        // synchronous rect read here forces the entire Conversation to lay out
        // inside React's initial commit, before the browser can paint it.
        const observer = new ResizeObserver(entries => {
            const size = entries[0]?.borderBoxSize[0]
            if (size && size.inlineSize > 0 && size.blockSize > 0) {
                lastVisibleSize.current = { width: size.inlineSize, height: size.blockSize }
            }
        })
        observer.observe(node, { box: 'border-box' })
        return () => { observer.disconnect() }
    }, [hidden])
    const title = !summary && lease?.sourceResolution && !snapshot.sourcePaneTitles[pane.id] ? t('originalConversation')
        : paneTitle(pane, snapshot.catalog.byId, t('newPane'), snapshot.sourcePaneTitles)
    const target = pane.resource.kind === 'view' ? pane.resource.target : undefined
    const files = target && (target.type === 'tab' && target.kind === 'files' || 'address' in target && target.address === 'sidebar://files')
    const close = () => controller.store.closePane(pane.id)
    const activity = sessionActivity(summary)
    const zoomed = snapshot.layout.zoomed[window.id] === true && focused
    const rawPaneOffline = !hidden && pane.resource.kind === 'chat' && Boolean(summary) && activity.kind === 'offline' && (!lease || lease.status === 'opening')
    const showPaneOffline = useDebouncedOffline(rawPaneOffline)
    const promotePreviewOnInteract = () => {
        if (!hidden && window.preview) controller.store.keepWindow(window.id)
    }
    return <section ref={element} className={`hapi-pane${focused ? ' hapi-pane-focused' : ''}`} style={{ ...style, ...(hidden ? { display: 'none' } : {}) }}
        data-agent-id="dsh.web.pane" data-pane-id={pane.id} data-session-id={pane.resource.kind === 'chat' ? pane.resource.sessionId : ''} aria-hidden={hidden}
        data-hapi-pane-state={pane.resource.kind === 'empty' ? 'empty' : hidden && !lease?.reference ? 'deferred' : lease?.status ?? 'opening'}
        data-hapi-pane-visible={!hidden} aria-label={`${t('pane')}: ${title}`} tabIndex={focused && !hidden ? 0 : -1} {...drop.handlers}
        onFocusCapture={() => { if (!hidden) controller.store.focus(pane.id) }}
        onPointerDownCapture={() => { if (!hidden) controller.focusPane(pane.id) }}
        onInputCapture={promotePreviewOnInteract}
        onPasteCapture={promotePreviewOnInteract}
        onSubmitCapture={promotePreviewOnInteract}
        onClickCapture={event => {
            if (!window.preview || hidden) return
            const targetEl = event.target instanceof Element ? event.target : null
            if (targetEl?.closest('button[type="submit"], [data-agent-id*="send"], [data-agent-id*="submit"], [data-agent-id*="approve"], .hhpi-bg-tasks-dock button')) {
                controller.store.keepWindow(window.id)
            }
        }}>
        <header className="hapi-pane-header" data-hapi-pane-header={pane.id}>
            <div className="hapi-pane-heading" data-hapi-pane-drag title={[title, location.machineName, summary?.cwd, t('paneDrag')].filter(Boolean).join('\n')} draggable={!hidden}
                onDragStart={event => { event.stopPropagation(); writeWorkspaceDrag(event.dataTransfer, { kind: 'pane', paneId: pane.id }) }}>
                {summary && activity.kind !== 'idle' && <ActivityIcon kind={activity.kind} t={t} label/>}
                {pane.resource.kind === 'chat' && <TopicIcon title={title}/>}
                <span>{readableTitle(title, t, 200)}</span>
            </div>
            <div className="hapi-pane-toolbar" role="group" aria-label={t('paneActions')}>
                <IconButton label={t('newPane')} icon="add" agentId="dsh.web.pane.new" onClick={() => { controller.store.focus(pane.id); controller.splitForPicker('horizontal') }}/>
                <IconButton label={t(zoomed ? 'unzoom' : 'zoom')} icon="zoom" pressed={zoomed} agentId="dsh.web.pane.zoom"
                    onClick={() => { controller.store.focus(pane.id); controller.store.toggleZoom() }}/>
                <IconButton label={t('projectFiles')} icon="folder" disabled={pane.resource.kind === 'empty'} agentId="dsh.web.pane.files" onClick={() => {
                    if (pane.resource.kind === 'empty') return
                    controller.store.focus(pane.id)
                    controller.openTab('files', { sessionId: pane.resource.sessionId, beside: 'horizontal' }); const focusedId = controller.store.focusedPane().id; if (controller.getSnapshot().leases.get(focusedId)?.status === 'failed') controller.retryPane(focusedId)
                }}/>
                {pane.resource.kind==='chat' && (sourceProjection(summary) || (summary && isSourceSessionId(summary.sourceSessionId))) && <IconButton label={language.startsWith('zh')?'Git 改动与评审':'Git changes and reviews'} icon="git" agentId="dsh.web.pane.git" onClick={() => {
                    if(pane.resource.kind!=='chat')return
                    controller.store.focus(pane.id)
                    controller.openResource(forgeAddress(summary!.sourceSessionId), { sessionId: pane.resource.sessionId, beside: 'horizontal' })
                    controller.retryPane(controller.store.focusedPane().id)
                }}/>}
                <IconButton label={t('closePane')} icon="close" agentId="dsh.web.pane.close" onClick={() => controller.store.closePane(pane.id)}/>
                <PaneMenu pane={pane} window={window} controller={controller} t={t}/>
            </div>
        </header>
        <div className="hapi-pane-body">
            {showPaneOffline &&
                <div role="status" className="hapi-source-latest"><span>{t('sourceNotConnected')}</span>
                    <button type="button" data-agent-id="dsh.web.pane.retry" onClick={() => { void controller.refresh().catch(controller.report) }}>{t('retry')}</button>
                </div>}
            {pane.resource.kind === 'empty' ? <div className="hapi-empty"><WorkspaceIcon kind="grid" size={34}/><h2>{t('chooseSession')}</h2><p>{t('emptyHelp')}</p><button type="button" data-agent-id="dsh.web.pane.open-conversation" onClick={controller.requestSessionPicker}>{t('openConversation')}</button><button type="button" data-agent-id="dsh.web.pane.new-session" onClick={create}>{t('newSession')}</button>{!mobile && <kbd>Ctrl B → %</kbd>}</div>
                : lease?.status === 'failed' ? <PaneOpenError lease={lease} language={language} t={t} close={close} retry={() => controller.retryPane(pane.id)}/>
                : <PaneContentBoundary resetKey={`${pane.id}:${pane.resource.sessionId}`} sessionId={pane.resource.sessionId} language={language} t={t} close={close}>
                    {files && pane.resource.kind === 'view' ? <PaneFilesState key={pane.resource.viewId} visible={!hidden} chinese={language.startsWith('zh')} cwd={summary?.cwd} close={close}>
                        {bind(pane, !hidden)}
                    </PaneFilesState> : bind(pane, !hidden)}
                </PaneContentBoundary>}
        </div>
        {drop.position && <div className="hapi-dock-indicator" data-hapi-drop={drop.position} aria-hidden="true"/>}
    </section>
}

function PaneMenuItems({ pane, window, controller, t }: { pane: PaneNode; window: WorkspaceWindow; controller: WorkspaceController; t: WorkspaceTranslate }) {
    const layout = controller.getSnapshot().layout
    const windowNumberById = new Map(layout.windows.map((w, i) => [w.id, i + 1]))
    const row = pane.resource.kind === 'empty' ? undefined : controller.getSnapshot().catalog.byId[pane.resource.sessionId]
    const split = (axis: 'horizontal' | 'vertical'): void => { controller.store.focus(pane.id); controller.splitForPicker(axis) }
    return <>
        {pane.resource.kind !== 'empty' && <>
            <button type="button" onClick={() => { if (pane.resource.kind !== 'empty') { controller.store.focus(pane.id); controller.openTab('guide', { sessionId: pane.resource.sessionId, beside: 'horizontal' }) } }}>{t('pluginViewsBeside')}</button>
            <button type="button" onClick={() => { if (pane.resource.kind !== 'empty') { controller.store.focus(pane.id); controller.openTab('files', { sessionId: pane.resource.sessionId, beside: 'horizontal' }); const id = controller.store.focusedPane().id; if (controller.getSnapshot().leases.get(id)?.status === 'failed') controller.retryPane(id) } }}>{t('projectFiles')}</button>
            <button type="button" onClick={() => { if (pane.resource.kind !== 'empty') { controller.store.focus(pane.id); controller.openTab('terminal', { sessionId: pane.resource.sessionId, beside: 'vertical' }); const id = controller.store.focusedPane().id; if (controller.getSnapshot().leases.get(id)?.status === 'failed') controller.retryPane(id) } }}>{t('terminal')}</button>
        </>}
        <button type="button" onClick={() => { controller.store.focus(pane.id); controller.requestSessionPicker() }}>{t('openConversation')}</button>
        <button type="button" onClick={() => split('horizontal')}>{t('splitHorizontal')}</button>
        <button type="button" onClick={() => split('vertical')}>{t('splitVertical')}</button>
        <button type="button" onClick={() => { controller.store.focus(pane.id); controller.store.toggleZoom() }}>{t(layout.zoomed[window.id] ? 'unzoom' : 'zoom')}</button>
        {layout.windows.filter(other => other.id !== window.id).map(other => <button type="button" key={other.id} onClick={() => controller.store.movePane(pane.id, other.id)}>{t('moveTo')} · {windowAlias(other, windowNumberById.get(other.id) ?? 1)}</button>)}
        <button type="button" onClick={() => { try { controller.store.movePaneToNewWindow(pane.id) } catch (error) { controller.report(error) } }}>{t('moveToNewWindow')}</button>
        <button type="button" onClick={() => controller.store.closePane(pane.id)}>{t('closePane')}</button>
        {controller.getSnapshot().hasLayoutRecovery && <button type="button" onClick={controller.restoreLayoutRecovery}>{t('restoreBrowserLayout')}</button>}
    </>
}

function PaneMenu({ pane, window, controller, t }: { pane: PaneNode; window: WorkspaceWindow; controller: WorkspaceController; t: WorkspaceTranslate }) {
    return <details className="hapi-menu hapi-pane-menu"><summary title={t('actions')} aria-label={t('actions')}><WorkspaceIcon kind="more"/></summary><div className="hapi-menu-content">
        <div className="hapi-pane-status-slot" data-hapi-pane-status={pane.id}/>
        <PaneMenuItems pane={pane} window={window} controller={controller} t={t}/>
    </div></details>
}

export function WorkspaceRoot({ controller, language, t, preferences, prepareNavigation }: WorkspaceRootProps) {
    const workspaceRoot = useRef<HTMLDivElement>(null)
    const links = useWorkspaceLinks(preferences, prepareNavigation, controller.openPaneFile)
    const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
    const { layout } = snapshot
    const [stage, setStage] = useState<HTMLDivElement | null>(null)
    const [help, setHelp] = useState(false)
    const [switcher, setSwitcher] = useState(false)
    const [rename, setRename] = useState<WorkspaceWindow | null>(null)
    const [prefix, setPrefix] = useState(false)
    const [windowMenu, setWindowMenu] = useState<{ window: WorkspaceWindow; index: number; point: { x: number; y: number } } | null>(null)
    const windowMenuRef = useRef<HTMLDivElement>(null)
    const [windowMenuStyle, setWindowMenuStyle] = useState<CSSProperties>({ visibility: 'hidden' })
    const pressedWindow = useRef<{ window: WorkspaceWindow; index: number } | null>(null)
    const windowMenuTrigger = useRef<HTMLElement | null>(null)
    const windowPress = useMemo(() => new SidebarPress(point => {
        const target = pressedWindow.current
        if (target) setWindowMenu({ ...target, point })
    }), [])
    const mobile = useNarrowViewport()
    const visibleHeight = useWorkspaceViewport(workspaceRoot, mobile)
    const windowTabs = useRef<HTMLDivElement>(null)
    const windowTabsShell = useRef<HTMLDivElement>(null)
    const windowTabsThumb = useRef<HTMLDivElement>(null)
    const paneTabs = useRef<HTMLDivElement>(null)
    const active = controller.store.active()
    const activePane = controller.store.focusedPane()
    const activeTitle = activePane.resource.kind === 'empty' ? undefined : snapshot.catalog.byId[activePane.resource.sessionId]?.displayTitle
    useEffect(() => {
        const title = activeTitle ? `${activeTitle} · DeepSeek Harness` : 'DeepSeek Harness'
        if (document.title !== title) document.title = title
        const frame = requestAnimationFrame(() => {
            if (document.title !== title) document.title = title
        })
        return () => cancelAnimationFrame(frame)
    }, [activeTitle, layout.activeWindowId, activePane.id])
    useEffect(() => {
        if (!snapshot.pickingSession && !snapshot.creation) controller.store.pruneEmptyPanes()
    }, [controller, layout.revision, snapshot.pickingSession, snapshot.creation])
    useLayoutEffect(() => {
        const scrollHorizontally = (container: HTMLElement | null): void => {
            if (!container) return
            const selected = container.querySelector<HTMLElement>('[aria-selected="true"]')
            if (!selected) return
            const tab = selected.closest<HTMLElement>('.hapi-window-tab') ?? selected
            const box = container.getBoundingClientRect()
            const rect = tab.getBoundingClientRect()
            if (rect.left < box.left) container.scrollLeft += rect.left - box.left
            else if (rect.right > box.right) container.scrollLeft += rect.right - box.right
        }
        // ResizeObserver delivers the initial size before paint. Measuring here
        // as well forces the entire new workspace to lay out inside React's commit.
        const strip = windowTabs.current, panes = paneTabs.current
        if (typeof ResizeObserver !== 'function') {
            scrollHorizontally(strip)
            scrollHorizontally(panes)
            return
        }
        const observer = new ResizeObserver(entries => {
            for (const entry of entries) scrollHorizontally(entry.target as HTMLElement)
        })
        if (strip) observer.observe(strip)
        if (panes) observer.observe(panes)
        return () => observer.disconnect()
    }, [layout.activeWindowId, layout.focused[active.id], layout.windows.length, mobile])
    useEffect(() => () => windowPress.dispose(), [windowPress])
    useLayoutEffect(() => {
        const node = windowMenuRef.current
        if (!windowMenu || !node) return
        const viewport = window.visualViewport
        setWindowMenuStyle(sidebarMenuPosition(windowMenu.point, { width: node.offsetWidth, height: node.offsetHeight }, {
            left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0,
            width: viewport?.width ?? window.innerWidth, height: viewport?.height ?? window.innerHeight,
        }))
        const measure = (): void => {
            if (!windowMenuRef.current) return
            setWindowMenuStyle(sidebarMenuPosition(windowMenu.point, { width: windowMenuRef.current.offsetWidth, height: windowMenuRef.current.offsetHeight }, {
                left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0,
                width: viewport?.width ?? window.innerWidth, height: viewport?.height ?? window.innerHeight,
            }))
        }
        const resize = new ResizeObserver(measure); resize.observe(node)
        window.addEventListener('resize', measure)
        return () => { resize.disconnect(); window.removeEventListener('resize', measure) }
    }, [windowMenu])
    useEffect(() => {
        if (!windowMenu) return
        const close = (): void => setWindowMenu(null)
        const outside = (event: PointerEvent): void => { if (!(event.target instanceof Node) || !windowMenuRef.current?.contains(event.target)) close() }
        const escape = (event: KeyboardEvent): void => {
            if (event.key !== 'Escape') return
            event.preventDefault(); event.stopPropagation()
            setWindowMenu(null)
            requestAnimationFrame(() => { if (windowMenuTrigger.current?.isConnected) windowMenuTrigger.current.focus({ preventScroll: true }) })
        }
        document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', escape, true)
        return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', escape, true) }
    }, [windowMenu])
    useLayoutEffect(() => {
        if (!windowMenu || windowMenuStyle.visibility === 'hidden') return
        windowMenuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true })
    }, [windowMenu, windowMenuStyle.visibility])
    /** Pane the window menu acts on: that window's own focused pane, never the global active one. */
    const windowFocusedPaneId = (window: WorkspaceWindow): string => {
        const list = panes(window.root)
        const focused = layout.focused[window.id]
        return (focused && list.some(pane => pane.id === focused) ? focused : list[0]!.id)
    }
    const closeWindowMenu = (restoreFocus = false): void => {
        setWindowMenu(null)
        if (!restoreFocus) return
        requestAnimationFrame(() => { if (windowMenuTrigger.current?.isConnected) windowMenuTrigger.current.focus({ preventScroll: true }) })
    }
    const windowHandlers = (window: WorkspaceWindow, index: number) => ({
        onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
            if (!event.isPrimary || event.button !== 0) return
            pressedWindow.current = { window, index }
            windowPress.begin(event.pointerId, { x: event.clientX, y: event.clientY }, event.pointerType)
        },
        onPointerMove: (event: ReactPointerEvent<HTMLButtonElement>) => windowPress.move(event.pointerId, { x: event.clientX, y: event.clientY }),
        onPointerUp: (event: ReactPointerEvent<HTMLButtonElement>) => windowPress.end(event.pointerId),
        onPointerCancel: () => windowPress.cancel(),
        onPointerLeave: (event: ReactPointerEvent<HTMLButtonElement>) => { if (event.pointerType === 'mouse') windowPress.cancel() },
        onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {
            event.preventDefault(); event.stopPropagation()
            pressedWindow.current = { window, index }; windowMenuTrigger.current = event.currentTarget
            const bounds = event.currentTarget.getBoundingClientRect()
            windowPress.context(event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: bounds.left, y: bounds.bottom })
        },
        onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
            if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
            event.preventDefault(); event.stopPropagation()
            pressedWindow.current = { window, index }; windowMenuTrigger.current = event.currentTarget
            const bounds = event.currentTarget.getBoundingClientRect()
            windowPress.context({ x: bounds.left, y: bounds.bottom })
        },
        onClickCapture: (event: ReactMouseEvent<HTMLButtonElement>) => { if (windowPress.suppressClick(event.detail)) { event.preventDefault(); event.stopPropagation() } },
    })
    useEffect(() => {
        const node = windowTabs.current
        const shell = windowTabsShell.current
        const thumb = windowTabsThumb.current
        if (!node || !shell) return
        let amount = 0, lastAt = 0
        let hideTimer: ReturnType<typeof setTimeout> | undefined
        const syncMetrics = (): void => {
            const clientWidth = node.clientWidth
            const scrollWidth = node.scrollWidth, scrollLeft = node.scrollLeft
            const maxScroll = Math.max(0, scrollWidth - clientWidth)
            const overflow = maxScroll > 1
            shell.dataset.overflow = overflow ? 'true' : 'false'
            shell.dataset.scrollLeft = overflow && scrollLeft > 1 ? 'true' : 'false'
            shell.dataset.scrollRight = overflow && scrollLeft < maxScroll - 1 ? 'true' : 'false'
            if (thumb) {
                if (!overflow || clientWidth <= 0 || scrollWidth <= 0) {
                    thumb.style.width = '0px'
                    thumb.style.transform = 'translateX(0px)'
                } else {
                    const thumbWidth = Math.max(24, Math.min(clientWidth, Math.round((clientWidth / scrollWidth) * clientWidth)))
                    const maxOffset = Math.max(0, clientWidth - thumbWidth)
                    const offset = maxScroll > 0 ? Math.round((scrollLeft / maxScroll) * maxOffset) : 0
                    thumb.style.width = `${thumbWidth}px`
                    thumb.style.transform = `translateX(${offset}px)`
                }
            }
        }
        const wakeScrollbar = (): void => {
            shell.dataset.scrolling = 'true'
            if (hideTimer !== undefined) clearTimeout(hideTimer)
            hideTimer = setTimeout(() => { delete shell.dataset.scrolling }, 800)
        }
        const onScroll = (): void => { syncMetrics(); wakeScrollbar() }
        const wheel = (event: WheelEvent): void => {
            if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
            if (node.scrollWidth > node.clientWidth + 1) {
                event.preventDefault()
                node.scrollLeft += event.deltaY
                syncMetrics()
                wakeScrollbar()
                return
            }
            const now = performance.now()
            if (now - lastAt > 350) amount = 0
            amount += event.deltaY
            event.preventDefault()
            if (Math.abs(amount) >= 45 && now - lastAt > 180) {
                controller.cancelStartupFocus(); controller.store.cycleWindow(amount > 0 ? 1 : -1); lastAt = now; amount = 0
            }
        }
        let drag: { pointerId: number; startX: number; startScrollLeft: number; ratio: number } | null = null
        const onThumbDown = (event: PointerEvent): void => {
            if (!thumb || event.button !== 0) return
            const maxScroll = Math.max(0, node.scrollWidth - node.clientWidth)
            const thumbWidth = thumb.getBoundingClientRect().width
            const maxOffset = Math.max(1, node.clientWidth - thumbWidth)
            if (maxScroll <= 1) return
            event.preventDefault(); event.stopPropagation()
            thumb.setPointerCapture(event.pointerId)
            drag = { pointerId: event.pointerId, startX: event.clientX, startScrollLeft: node.scrollLeft, ratio: maxScroll / maxOffset }
            shell.dataset.dragging = 'true'
        }
        const onThumbMove = (event: PointerEvent): void => {
            if (!drag || event.pointerId !== drag.pointerId) return
            node.scrollLeft = drag.startScrollLeft + (event.clientX - drag.startX) * drag.ratio
            syncMetrics()
        }
        const onThumbEnd = (event: PointerEvent): void => {
            if (!drag || event.pointerId !== drag.pointerId) return
            drag = null
            delete shell.dataset.dragging
            wakeScrollbar()
        }
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(syncMetrics) : null
        if (observer) observer.observe(node)
        else syncMetrics()
        // One catalog refresh may update many titles and badges in a single frame.
        let frame: number | undefined
        const scheduleMetrics = (): void => {
            if (frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; syncMetrics() })
        }
        const mutObserver = typeof MutationObserver === 'function' ? new MutationObserver(scheduleMetrics) : null
        mutObserver?.observe(node, { childList: true, subtree: true, characterData: true })
        node.addEventListener('wheel', wheel, { passive: false })
        node.addEventListener('scroll', onScroll, { passive: true })
        thumb?.addEventListener('pointerdown', onThumbDown)
        thumb?.addEventListener('pointermove', onThumbMove)
        thumb?.addEventListener('pointerup', onThumbEnd)
        thumb?.addEventListener('pointercancel', onThumbEnd)
        return () => {
            if (hideTimer !== undefined) clearTimeout(hideTimer)
            observer?.disconnect()
            mutObserver?.disconnect()
            if (frame !== undefined) cancelAnimationFrame(frame)
            node.removeEventListener('wheel', wheel)
            node.removeEventListener('scroll', onScroll)
            thumb?.removeEventListener('pointerdown', onThumbDown)
            thumb?.removeEventListener('pointermove', onThumbMove)
            thumb?.removeEventListener('pointerup', onThumbEnd)
            thumb?.removeEventListener('pointercancel', onThumbEnd)
        }
    }, [controller, layout.windows.length, layout.activeWindowId, mobile])
    useEffect(() => {
        const keys = new PrefixKeys()
        let timeout: ReturnType<typeof setTimeout> | undefined
        const clear = (): void => { keys.clear(); setPrefix(false); if (timeout) clearTimeout(timeout) }
        const keydown = (event: KeyboardEvent): void => {
            if (event.isComposing || event.repeat) return
            const inDialog = event.target instanceof Element && event.target.closest('dialog[open], [role="dialog"]')
            const modalOpen = [...document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"][aria-modal="true"]')]
                .some(dialog => dialog.getClientRects().length > 0 && getComputedStyle(dialog).visibility !== 'hidden')
            if (inDialog || modalOpen) { clear(); return }
            const result = keys.key(event, performance.now())
            setPrefix(result.armed)
            if (timeout) clearTimeout(timeout)
            if (result.armed) timeout = setTimeout(clear, WORKSPACE_PREFIX_TIMEOUT_MS)
            if (result.consumed) { event.preventDefault(); event.stopImmediatePropagation() }
            if (result.command) {
                try {
                    controller.cancelStartupFocus()
                    if (result.command === 'splitHorizontal') controller.splitForPicker('horizontal')
                    else runWorkspaceCommand(controller.store, result.command, () => setHelp(true), () => setSwitcher(true), controller.requestSessionPicker)
                }
                catch (error) { controller.report(error) }
            }
        }
        window.addEventListener('keydown', keydown, true)
        window.addEventListener('blur', clear)
        return () => { window.removeEventListener('keydown', keydown, true); window.removeEventListener('blur', clear); if (timeout) clearTimeout(timeout) }
    }, [controller])
    const action = (operation: () => void): void => { try { operation() } catch (error) { controller.report(error) } }
    const bind = (pane: PaneNode, visible: boolean): ReactNode => {
        const lease = snapshot.leases.get(pane.id)
        // A parked pane has not requested a session yet. It has no pending
        // operation to announce: only visible, actively opening panes load.
        // Keep retained views mounted below so their draft and scroll survive.
        const reference = lease?.reference ?? lease?.previousReference
        if (!visible && !reference) return null
        if (!lease || !reference) return <div className="hapi-loading" role="status">{t(lease?.sourceResolution === 'loading' ? 'sourceLoading' : 'loading')}</div>
        if (pane.resource.kind === 'empty') return null
        const host = controller.host(lease.hostId)
        const focused = controller.store.focusedPane().id === pane.id
        const options = { paneId: pane.id, focused, visible }
        if (host?.renderPane) return host.renderPane(reference, pane.resource, options)
        return <div className="hapi-loading" role="status">{t('loading')}</div>
    }
    const shortcuts: Array<[string, WorkspaceKey]> = [
        ['%', 'splitHorizontal'], ['"', 'splitVertical'], ['c', 'newWindow'], ['n / p', 'nextWindow'],
        ['o', 'nextPane'], ['← ↑ → ↓ / h j k l', 'focusDirection'], ['w', 'windowList'], ['z', 'zoom'], ['x', 'closePane'], ['u', 'restoreWindow'], ['1…9', 'windowNumber'],
    ]
    return <div ref={workspaceRoot} style={visibleHeight === undefined ? undefined : { maxHeight: visibleHeight }} className={`hapi-workspace${mobile ? ' hapi-workspace-mobile' : ''}`} data-hapi-workspace="" data-agent-id="dsh.web.workspace" onClickCapture={links.capture}>
        {snapshot.notice && <div className="hapi-notice" role="alert"><span>{userErrorText(snapshot.notice, language)}</span><IconButton label={t('dismiss')} icon="close" onClick={controller.clearNotice}/></div>}
        <WorkspaceLinkNotice links={links} language={language}/>
        <div className="hapi-workspace-stage" ref={setStage}>
            {layout.windows.map(window => {
                const visible = window.id === layout.activeWindowId
                const focusedId = layout.focused[window.id]
                const zoomed = layout.zoomed[window.id]
                const singlePane = workspaceFocusesSinglePane(mobile, zoomed)
                const rectangles = paneRectangles(window.root)
                return <div className={`hapi-window${visible ? ' hapi-window-active' : ''}`} key={window.id} data-window-id={window.id} aria-hidden={!visible}>
                    {panes(window.root).map(pane => {
                        const rectangle = rectangles.find(item => item.id === pane.id)!
                        const focused = pane.id === focusedId
                        const position = singlePane && focused ? { left: 0, top: 0, width: 100, height: 100 } : rectangle
                        return <WorkspacePane mobile={mobile} key={pane.id} language={language} pane={pane} window={window} focused={focused} hidden={!visible || singlePane && !focused}
                            style={{ left: `${position.left}%`, top: `${position.top}%`, width: `${position.width}%`, height: `${position.height}%` }} controller={controller} bind={bind} create={() => controller.requestNewSession()} t={t}/>
                    })}
                    {!singlePane && splitBoundaries(window.root).map(boundary => <ResizeHandle key={`${boundary.splitId}:${boundary.boundary}`} boundary={boundary} controller={controller} stage={stage} t={t}/>)}
                </div>
            })}
        </div>
        <footer className="hapi-statusbar">
        {mobile && <button type="button" className="hapi-icon-button hapi-mobile-back" data-agent-id="dsh.web.mobile.back" title={t('backToConversations')} aria-label={t('backToConversations')}
            onClick={controller.requestSessionPicker}><WorkspaceIcon kind="back"/></button>}
        {mobile && panes(active.root).length > 1 && <nav className="hapi-mobile-pane-bar" aria-label={t('pane')}>
            <div className="hapi-pane-tabs" role="tablist" aria-label={t('pane')} ref={paneTabs}>
                {panes(active.root).map((pane, index) => {
                    const paneName = paneTitle(pane, snapshot.catalog.byId, t('newPane'), snapshot.sourcePaneTitles)
                    return <button type="button" role="tab" key={pane.id} aria-selected={pane.id === activePane.id} aria-label={paneName} onClick={() => controller.focusPane(pane.id)}
                        title={paneName}><span>P{index + 1}</span></button>
                })}
            </div>
            <button type="button" className="hapi-pane-add" aria-label={t('newPane')} onClick={() => { controller.splitForPicker('horizontal') }}>P+</button>
            <PaneMenu pane={activePane} window={active} controller={controller} t={t}/>
        </nav>}
            <div className="hapi-window-tabs-shell" ref={windowTabsShell} data-overflow="false" data-scroll-left="false" data-scroll-right="false">
                <div role="tablist" aria-label={t('window')} className="hapi-window-tabs" ref={windowTabs}>
                    {layout.windows.map((window, index) => {
                        const windowPanes = panes(window.root)
                        const paneCount = windowPanes.length
                        const resource = (windowPanes.find(p => p.id === layout.focused[window.id]) ?? windowPanes[0]!).resource
                        const hostName = resource.kind === 'chat' ? readableHost(snapshot.catalog.byId[resource.sessionId]?.hostLabel) : null
                        const paneName = windowTitle(window, layout.focused[window.id], snapshot.catalog.byId, t('newPane'), snapshot.sourcePaneTitles)
                        // Both identities stay visible: a renamed window leads, its focused
                        // pane's session name remains the secondary label (and vice versa).
                        const windowName = window.autoName === false ? readableTitle(windowAlias(window, index + 1), t, 32) : null
                        const sessionName = readableTitle(paneName, t, 40)
                        const label = windowName ?? sessionName
                        const status = windowActivity(window, snapshot.catalog.byId)
                        const hasStatus = status !== 'idle' && windowPanes.some(p => p.resource.kind === 'chat' && snapshot.catalog.byId[p.resource.sessionId])
                        const isActive = window.id === active.id
                        const isPreview = window.preview === true
                        const tabClass = [isActive ? 'hapi-window-tab-active' : '', isPreview ? 'hapi-window-tab-preview' : ''].filter(Boolean).join(' ')
                        const showClose = true
                        return <div key={window.id}
                            className={`hapi-window-tab${isActive ? ' hapi-window-tab-active' : ''}${isPreview ? ' hapi-window-tab-preview' : ''}${showClose ? ' hapi-window-tab-closable' : ''}`}
                            data-window-preview={isPreview ? 'true' : undefined}
                            onDragOver={event => { if (acceptsWorkspaceDrag(event.dataTransfer)) { event.preventDefault(); event.stopPropagation() } }}
                            onDrop={event => dropOnWorkspaceWindow(controller, window.id, event)}>
                            <button type="button" role="tab" aria-selected={isActive}
                                data-window-preview={isPreview ? 'true' : undefined}
                                className={tabClass} {...windowHandlers(window, index)}
                                onClick={event => { if (windowPress.suppressClick(event.detail)) return; controller.cancelStartupFocus(); controller.store.selectWindow(window.id) }}
                                onAuxClick={event => { if (event.button === 1) { event.preventDefault(); controller.store.closeWindow(window.id) } }}
                                onDoubleClick={() => { if (isPreview) controller.store.keepWindow(window.id); else setRename(window) }}
                                title={[windowName, paneName, hostName, hasStatus ? activityTitle(status, t) : null, isPreview ? t('previewTabHint') : null, paneCount > 1 ? t('paneCount', { n: paneCount }) : null].filter(Boolean).join('\n')}>
                                <span className="hapi-window-position">{index + 1}</span>
                                {hasStatus && <ActivityIcon kind={status} t={t}/>}
                                {resource.kind === 'chat' && <TopicIcon title={windowName ?? paneName}/>}
                                <span className="hapi-window-label">{label}</span>
                                {windowName && <span className="hapi-window-session">{sessionName}</span>}
                                {paneCount > 1 && <span className="hapi-window-count" aria-label={t('paneCount', { n: paneCount })}>{paneCount}</span>}
                            </button>
                            {showClose && <WindowTabCloseButton label={t('closeWindow')} onClose={() => controller.store.closeWindow(window.id)}/>}
                        </div>
                    })}
                </div>
                <div className="hapi-tabs-scrollbar" aria-hidden="true">
                    <div className="hapi-tabs-scrollbar-thumb" ref={windowTabsThumb}/>
                </div>
            </div>
            <div className="hapi-statusbar-actions">
                <IconButton label={t('newWindow')} icon="add" onClick={() => action(() => { controller.store.createWindow(); controller.requestSessionPicker() })}/>
                <details className="hapi-menu hapi-pane-actions" data-hapi-pane-actions="">
                    <summary title={t('paneActions')} aria-label={t('paneActions')}><WorkspaceIcon kind="more"/></summary>
                    <div className="hapi-menu-content">
                        {/* Stable targets also survive independent Conversation roots changing viewport. */}
                        {layout.windows.flatMap(window => panes(window.root)).map(pane => <div key={pane.id}
                            className="hapi-pane-status-slot" data-hapi-pane-mobile-status={pane.id}
                            style={mobile && pane.id === activePane.id ? undefined : { display: 'none' }}/>) }
                        <PaneMenuItems pane={activePane} window={active} controller={controller} t={t}/>
                    </div>
                </details>
            </div>
            <button type="button" className={`hapi-prefix${prefix ? ' hapi-prefix-active' : ''}`} onClick={() => setHelp(true)}>{t(prefix ? 'prefixReady' : 'prefix')}</button>
            <span className={`hapi-persistence hapi-persistence-${snapshot.persistence}`} title={t(snapshot.persistence)} aria-label={t(snapshot.persistence)}>●</span>
        </footer>
        {windowMenu && createPortal(<div ref={windowMenuRef} role="menu" aria-label={t('windowActions')} className="hapi-menu-content hapi-window-context" style={windowMenuStyle}
            onClick={event => { if (event.target instanceof Element && event.target.closest('button:not(:disabled)')) setWindowMenu(null) }}
            onKeyDown={event => {
                if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeWindowMenu(true); return }
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
                const items = [...(windowMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])]
                const index = items.indexOf(document.activeElement as HTMLElement)
                const next = event.key === 'ArrowDown' ? (index + 1) % items.length : event.key === 'ArrowUp' ? (index <= 0 ? items.length - 1 : index - 1)
                    : event.key === 'Home' ? 0 : items.length - 1
                if (items[next]) { event.preventDefault(); event.stopPropagation(); items[next]!.focus() }
            }}>
            <div className="hapi-session-menu-heading" role="presentation">{windowAlias(windowMenu.window, windowMenu.index + 1)} · {windowTitle(windowMenu.window, layout.focused[windowMenu.window.id], snapshot.catalog.byId, t('newPane'), snapshot.sourcePaneTitles)}</div>
            {windowMenu.window.preview && <button role="menuitem" type="button" onClick={() => { closeWindowMenu(true); controller.store.keepWindow(windowMenu.window.id) }}>{t('keepOpen')}</button>}
            <button role="menuitem" type="button" onClick={() => { closeWindowMenu(true); setRename(windowMenu.window) }}>{t('renameWindow')}</button>
            <button role="menuitem" type="button" onClick={() => { closeWindowMenu(); action(() => { controller.store.createWindow(); controller.requestSessionPicker() }) }}>{t('newWindow')}</button>
            <button role="menuitem" type="button" onClick={() => { closeWindowMenu(); controller.store.closeWindow(windowMenu.window.id) }}>{t('closeWindow')}</button>
            {controller.store.canRestoreWindow() && <button role="menuitem" type="button" onClick={() => { closeWindowMenu(); action(() => controller.store.restoreWindow()) }}>{t('restoreWindow')}</button>}
            <button role="menuitem" type="button" onClick={() => { closeWindowMenu(true); setSwitcher(true) }}>{t('windowList')}</button>
            <hr role="separator"/>
            {(() => {
                const windowNumberById = new Map(layout.windows.map((w, i) => [w.id, i + 1]))
                return layout.windows.filter(other => other.id !== windowMenu.window.id).map(other => <button role="menuitem" type="button" key={other.id}
                    onClick={() => { const paneId = windowFocusedPaneId(windowMenu.window); closeWindowMenu(true); controller.store.movePane(paneId, other.id) }}>{t('moveTo')} · {windowAlias(other, windowNumberById.get(other.id) ?? 1)}</button>)
            })()}
            <button role="menuitem" type="button" onClick={() => { const paneId = windowFocusedPaneId(windowMenu.window); closeWindowMenu(true); action(() => controller.store.movePaneToNewWindow(paneId)) }}>{t('moveToNewWindow')}</button>
        </div>, document.body)}
        {switcher && <Dialog title={t('windowList')} close={() => setSwitcher(false)} t={t}><div className="hapi-window-switcher">
            {layout.windows.map((window, index) => {
                const items = panes(window.root)
                const count = items.length
                const chat = (items.find(p => p.id === layout.focused[window.id]) ?? items[0]!).resource.kind === 'chat'
                const status = windowActivity(window, snapshot.catalog.byId)
                const paneName = windowTitle(window, layout.focused[window.id], snapshot.catalog.byId, t('newPane'), snapshot.sourcePaneTitles)
                const name = window.autoName === false ? windowAlias(window, index + 1) : readableTitle(paneName, t)
                return <button type="button" key={window.id} aria-current={window.id === active.id ? 'page' : undefined}
                    onClick={() => { controller.cancelStartupFocus(); controller.store.selectWindow(window.id); setSwitcher(false) }}>
                    <strong>W{index + 1}</strong>{chat && <TopicIcon title={name}/>}<span>{name}</span>
                    {chat && status !== 'idle' && <ActivityIcon kind={status} t={t} label/>}<small>{t('paneCount', { n: count })}</small></button>
            })}
        </div></Dialog>}
        {rename && <RenameDialog key={rename.id} title={t('renameWindow')} initial={rename.name} save={name => controller.store.renameWindow(rename.id, name)} close={() => setRename(null)} t={t}/>}
        {snapshot.creation && <Dialog title={t('newSession')} close={controller.closeNewSession} t={t}><SourceCreateDialog controller={controller} language={language}/></Dialog>}
        {help && <Dialog title={t('shortcuts')} close={() => setHelp(false)} t={t}><p>{t('shortcutHint')}</p><dl className="hapi-shortcuts">{shortcuts.map(([key, label]) => <div key={key}><dt><kbd>{key}</kbd></dt><dd>{t(label)}</dd></div>)}</dl><p>{t('closeHelp')}</p></Dialog>}
    </div>
}

export function SessionSidebar({ controller, wide, expandSidebar, useWorkspaces, t }: SessionSidebarProps) {
    // Lease readiness and layout-save acknowledgements do not change sidebar
    // rows. Retain its snapshot until a field consumed below actually changes;
    // otherwise every session bind rebuilds the entire virtualized sidebar.
    const sidebarSnapshot = useMemo(() => {
        let previous = controller.getSnapshot()
        let layout = previous.layout
        const destinationKey = () => JSON.stringify([layout.focused[layout.activeWindowId], [...sessionDestinations(layout)]])
        let key = destinationKey()
        return () => {
            const next = controller.getSnapshot()
            const discovery = next.catalogDiscovery, previousDiscovery = previous.catalogDiscovery
            const discoveryChanged = discovery.source !== previousDiscovery.source || discovery.sourceError !== previousDiscovery.sourceError
                || discovery.hosts.length !== previousDiscovery.hosts.length || discovery.hosts.some((host, index) => {
                    const before = previousDiscovery.hosts[index]
                    return !before || host.id !== before.id || host.phase !== before.phase || host.error !== before.error || host.label !== before.label
                })
            let destinationsChanged = false
            if (layout !== next.layout) {
                layout = next.layout
                const nextKey = destinationKey()
                destinationsChanged = nextKey !== key
                key = nextKey
            }
            if (next.catalog !== previous.catalog || destinationsChanged
                || next.pickingSession !== previous.pickingSession || next.machines !== previous.machines || discoveryChanged) previous = next
            return previous
        }
    }, [controller])
    const snapshot = useSyncExternalStore(controller.subscribe, sidebarSnapshot)
    const sidebar = useSyncExternalStore(controller.sidebar.subscribe, controller.sidebar.getSnapshot)
    const { engine, machine, mode, filter, collapsed, expanded, folderOrder, pinInProgressSessions, showActiveSessionsOnly, sessionPreviewLimit } = sidebar.preferences
    const collapsedSet = useMemo(() => new Set(collapsed), [collapsed])
    const workspaces = useWorkspaces(state => state)
    const mobile = useNarrowViewport()
    const showRows = wide || mobile && snapshot.pickingSession
    const [searchInput, setSearchInput] = useState('')
    const query = useDebouncedSidebarQuery(searchInput)
    const [searchExpanded, setSearchExpanded] = useState(false)
    const [archived, setArchived] = useState(false)
    const [optionsOpen, setOptionsOpen] = useState(false)
    const [dateFrom, setDateFrom] = useState(''), [dateThrough, setDateThrough] = useState('')
    const [bookmarks] = useState(() => new SidebarBookmarks())
    const [previewCounts, setPreviewCounts] = useState<ReadonlyMap<string, number>>(() => new Map())
    const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
    const scrollObserver = useRef<SidebarScrollObserver>(null)
    const onScrollRestored = useCallback((offset: number) => { scrollObserver.current?.observeScroll(offset) }, [])
    const [rename, setRename] = useState<{ id: string; title: string } | null>(null)
    const [exportRow, setExportRow] = useState<WorkspaceCatalogRow | null>(null)
    const [confirmDelete, setConfirmDelete] = useState<WorkspaceCatalogRow | null>(null)
    const language = document.documentElement.lang || browserWorkspaceLanguage()
    const input = useRef<HTMLInputElement>(null)
    const pickerBack = useRef<HTMLButtonElement>(null)
    const rows = useMemo(() => {
        if (!showRows) return []
        const ids = new Set<string>(snapshot.catalog.ids)
        if (archived) for (const row of Object.values(snapshot.catalog.byId)) if (row.archived) ids.add(row.id)
        return [...ids].map(id => snapshot.catalog.byId[id]).filter(row => row !== undefined)
    }, [snapshot.catalog, showRows, archived])
    // Track the unfiltered list so changing searches or views never manufactures arrivals.
    const previousOrder = useRef<JustNowOrder>(new Map())
    const [expiryTick, setExpiryTick] = useState(0)
    const { positions, nextExpiry } = useMemo(() => {
        void sidebar
        void expiryTick
        return justNowOrder(rows, previousOrder.current, row => controller.sidebar.unreadState(row.id, row.updatedAt))
    }, [rows, controller, sidebar, expiryTick])
    useLayoutEffect(() => {
        if (showRows) previousOrder.current = positions
    }, [positions, showRows])
    useEffect(() => {
        if (!Number.isFinite(nextExpiry)) return
        const timer = setTimeout(() => setExpiryTick(tick => tick + 1), Math.min(60_000, Math.max(0, nextExpiry - Date.now())))
        return () => clearTimeout(timer)
    }, [nextExpiry, expiryTick])
    const searchIndex = useMemo(() => buildSidebarSearchIndex(rows, query, sessionLocation), [rows, query])
    const activityDates = useMemo(() => new Set(showRows ? rows.map(row => localDayKey(sidebarTime(row))) : []), [rows, showRows])
    const hasQuery = Boolean(query.trim())
    const timeRange = useMemo(() => sidebarTimeRange(dateFrom, dateThrough), [dateFrom, dateThrough])
    const bookmarkScope = JSON.stringify([query.trim().toLocaleLowerCase(), engine, machine, filter, archived, dateFrom, dateThrough, showActiveSessionsOnly])
    const revealSidebar = useRef(expandSidebar)
    revealSidebar.current = expandSidebar
    const machineLabels = useMemo(() => new Map(snapshot.machines.map(machine => [machine.id, readableHost(machine.label) || readableHost(machine.host)])), [snapshot.machines])
    const { engines, machines } = useMemo(() => {
        const locations = rows.map(sessionLocation)
        return {
            engines: [...new Set(locations.flatMap(l => l.engine ? [l.engine] : []))].sort(),
            machines: [...new Map(locations.flatMap(l => {
                const id = l.machineId ?? l.machineName
                return id ? [[id, machineLabels.get(id) || readableHost(l.machineName) || readableHost(id) || t('machine')] as const] : []
            })).entries()].sort((a, b) => a[1].localeCompare(b[1])),
        }
    }, [rows, machineLabels, t])
    const archivedIds = useMemo(() => new Set<string>([...workspaces.archivedSessionIds, ...rows.filter(row => row.archived).map(row => row.id)]), [workspaces.archivedSessionIds, rows])
    const pinnedIds = useMemo(() => new Set<string>([...workspaces.pinnedSessionIds.filter(id => !isSourceSessionId(id)), ...rows.filter(row => row.pinned).map(row => row.id)]), [workspaces.pinnedSessionIds, rows])
    const globalPinnedIds = pinnedIds
    const selected = controller.store.focusedPane().resource
    const selectedId = selected.kind === 'empty' ? undefined : selected.sessionId
    const destinations = useMemo(() => sessionDestinations(snapshot.layout), [snapshot.layout])
    const { matching, matchingTree } = useMemo(() => {
        const filtered = filterSessions(rows, query, engine, machine, searchIndex).filter(row => (archived ? archivedIds.has(row.id) : !archivedIds.has(row.id)) && matchesSidebarTime(sidebarTime(row), timeRange))
        const ordered = hasQuery ? filtered : newestFirst(filtered)
        // A pinned child must be reachable even when its parent is collapsed.
        const visible = filter === 'unread' ? ordered.filter(row => !isSubagentRow(row)) : ordered
        const matchingTree = sidebarTree(visible.map(row => {
            if (!row.parentId || !pinnedIds.has(row.id)) return row
            const { parentId: _parent, ...root } = row
            return root
        }))
        return { matching: filtered, matchingTree }
    }, [rows, query, engine, machine, searchIndex, archived, archivedIds, timeRange, hasQuery, pinnedIds, filter])
    const branchFacts = useMemo(() => sidebarBranchFacts(matchingTree, selectedId), [matchingTree, selectedId])
    const { counts, tree } = useMemo(() => {
        void sidebar
        const scoped = showActiveSessionsOnly ? sidebarActiveRoots(matchingTree, branchFacts) : matchingTree
        let running = 0, attention = 0, unread = 0
        const filtered: SidebarBranch[] = []
        for (const branch of scoped) {
            const { row } = branch, activity = sessionActivity(row)
            const needsAttention = activityNeedsAttention(activity.kind) || Boolean(branchFacts.get(row.id)?.pending)
            const hasUnread = branchUnread(branch, controller.sidebar)
            if (activity.running) running++
            if (needsAttention) attention++
            if (hasUnread) unread++
            if (filter === 'all' || (filter === 'running' && activity.running) || (filter === 'attention' && needsAttention)
                || (filter === 'unread' && hasUnread)) filtered.push(branch)
        }
        return { counts: { all: scoped.length, running, attention, unread }, tree: filtered }
    }, [matchingTree, branchFacts, showActiveSessionsOnly, filter, sidebar, controller])
    const markMatchingRead = () => {
        const unread = projectSidebarRows(tree, () => true).map(({ branch }) => branch.row)
            .filter(row => controller.sidebar.isUnread(row.id, row.updatedAt) || (controller.sidebar.getSnapshot().readStatus[row.id] === 'error' && controller.sidebar.canMarkSeen(row.id)))
        controller.sidebar.markAllSeen(unread)
        controller.sidebar.requestAllSeen(unread)
    }
    const expandedIds = useMemo(() => new Set(expanded), [expanded])
    const showChildren = useCallback((branch: SidebarBranch): boolean => {
        const facts = branchFacts.get(branch.row.id)
        return filter === 'unread' || Boolean(query.trim()) || Boolean(timeRange) || expandedIds.has(branch.row.id)
            || facts?.pendingDescendant === true || facts?.selected === true && selectedId !== branch.row.id
    }, [branchFacts, query, timeRange, expandedIds, selectedId, filter])
    const recentRows = useMemo(() => {
        if (mode !== 'recent') return []
        let previousRootTime: number | undefined
        let hasPinned = false
        return [...tree].sort((a, b) => {
            const pin = Number(pinnedIds.has(b.row.id)) - Number(pinnedIds.has(a.row.id))
            if (pin || hasQuery) return pin
            const x = positions.get(a.row.id), y = positions.get(b.row.id)
            if (!x || !y || localDayKey(sidebarTime(a.row)) !== localDayKey(sidebarTime(b.row))) return 0
            return x.rank - y.rank
        }).flatMap(branch => {
            const time = sidebarTime(branch.row)
            return projectSidebarRows([branch], showChildren).map(item => {
                const followingDay = hasPinned || previousRootTime !== undefined
                const pinned = pinnedIds.has(branch.row.id)
                const heading = item.depth !== 0 ? null : pinned ? (hasPinned ? null : t('pinnedGroup'))
                    : sidebarDayLabel(time, previousRootTime, { today: t('today'), yesterday: t('yesterday') }, language || undefined)
                if (pinned) hasPinned = true
                else if (item.depth === 0) previousRootTime = time
                return { kind: 'display' as const, item, id: item.id, heading, followingDay, day: localDayKey(time) }
            })
        })
    }, [mode, tree, showChildren, t, language, pinnedIds, positions, hasQuery])
    const action = (id: string, kind: 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete' | 'fork'): void => {
        void controller.sessionAction(id, kind).catch(controller.report)
    }
    useEffect(() => {
        if (!snapshot.pickingSession) return
        if (!mobile) revealSidebar.current()
        setSearchExpanded(!mobile)
        const frame = requestAnimationFrame(() => {
            if (mobile) pickerBack.current?.focus({ preventScroll: true })
            else input.current?.focus()
            if (!mobile && input.current) controller.closeSessionPicker()
        })
        return () => { cancelAnimationFrame(frame) }
    }, [snapshot.pickingSession, mobile, wide, controller])
    useEffect(() => {
        if (!mobile || !snapshot.pickingSession) return
        const close = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') { event.preventDefault(); controller.closeSessionPicker() }
        }
        window.addEventListener('keydown', close)
        return () => { window.removeEventListener('keydown', close) }
    }, [mobile, snapshot.pickingSession, controller])
    const renderRow = ({ branch, depth, expanded: childrenVisible }: SidebarTreeRow): ReactNode => {
        const { row, children } = branch
        const title = readableTitle(row.displayTitle, t, 120)
        const facts = sidebarActionFacts(row)
        const location = sessionLocation(row)
        const tooltip = [row.title || row.displayTitle, row.cwd].filter(Boolean).join(' — ')
        const source = sourceProjection(row)
        const nativeActionsAvailable = !facts.source || Boolean(
            source?.codex
            || source?.agent
            || (source?.capabilities as { fork?: boolean } | undefined)?.fork
            || source?.capabilities?.send,
        )
        const activity = sessionActivity(row)
        const isSelected = selectedId === row.id
        const unread = controller.sidebar.isUnread(row.id, row.updatedAt)
        const destination = destinations.get(row.id)
        const pin = pinnedIds.has(row.id) ? 'unpin' : 'pin'
        const archive = archivedIds.has(row.id) ? 'unarchive' : 'archive'
        return <div key={row.id} className="hapi-session-branch" style={{ '--hapi-row-depth': Math.min(depth, 8) } as CSSProperties}>
            <article title={tooltip} onContextMenu={event => {
                if (event.defaultPrevented) return
                event.preventDefault()
                event.currentTarget.querySelector<HTMLElement>('.hapi-session-open')?.dispatchEvent(new MouseEvent('contextmenu', {
                    bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY,
                }))
            }} className={`hapi-session-row${isSelected ? ' hapi-session-selected' : ''}`} data-agent-id="dsh.web.session.row" data-session-row={row.id} data-session-view-anchor={`session:${row.id}`} data-unread={unread || undefined}>
                {children.length > 0 && <button type="button" className="hapi-tree-toggle" aria-label={`${t('subagents')} · ${title}`} aria-expanded={childrenVisible}
                    onClick={() => controller.sidebar.toggle('expanded', row.id)}>{childrenVisible ? '▾' : '▸'}<span>{children.length}</span></button>}
                <SidebarActionSurface rowId={row.id} title={title} label={t('actions')} icon={<WorkspaceIcon kind="more"/>} actions={<>
                    <button role="menuitem" type="button" onClick={() => controller.openSession(row.id, undefined, undefined, false, 'replace')}>{t('openCurrent')}</button>
                    <button role="menuitem" type="button" onClick={() => controller.openSession(row.id, undefined, undefined, false, 'permanent')}>{t('openNewWindow')}</button>
                    <button role="menuitem" type="button" onClick={() => controller.openSession(row.id, 'horizontal')}>{t('openBeside')}</button>
                    <button role="menuitem" type="button" onClick={() => controller.openSession(row.id, 'vertical')}>{t('openBelow')}</button>
                    <hr role="separator"/>
                    {facts.source && <SourceResumeMenu identity={sourceResumeIdentity(row)}
                        target={{ hostId: row.hostId, sessionId: row.sourceSessionId }} host={controller.host(row.hostId)}
                        application={controller.options.application} chinese={language.startsWith('zh')}/>}
                    {(!facts.source || controller.host(row.hostId)?.sourceActions) && <button role="menuitem" type="button" onClick={() => setRename({ id: row.id, title: isInternalIdentifier(row.displayTitle) ? '' : row.displayTitle })}>{t('rename')}</button>}
                    {!isSubagentRow(snapshot.catalog.byId[row.id]) && <button role="menuitem" type="button" onClick={() => {
                        if (unread) {
                            controller.sidebar.markSeen(row.id, row.updatedAt)
                            controller.sidebar.requestMarkSeen(row.id)
                        } else controller.sidebar.markUnread(row.id, row.updatedAt)
                    }}>{t(unread ? 'markRead' : 'markUnread')}</button>}
                    {<button role="menuitem" type="button" onClick={() => action(row.id, pin)}>{t(pin)}</button>}
                    {nativeActionsAvailable && <button role="menuitem" type="button" onClick={() => action(row.id, 'fork')}>{t('fork')}</button>}
                    <button role="menuitem" type="button" onClick={() => setExportRow(row)}>{t('exportSession')}</button>
                    {<button role="menuitem" type="button" onClick={() => action(row.id, archive)}>{t(archive)}</button>}
                    {(facts.source ? Boolean(controller.host(row.hostId)?.sourceActions?.delete) : Boolean(controller.host(row.hostId)?.navigation.deleteSession)) && <button role="menuitem" type="button" data-danger="true" onClick={() => setConfirmDelete(row)}>{t('deleteSession')}</button>}
                    <hr role="separator"/>
                    {facts.sourceId && <button role="menuitem" type="button" onClick={() => { void (navigator.clipboard?.writeText ? navigator.clipboard.writeText(facts.sourceId!) : Promise.reject(new Error(t('copyFailed')))).catch(controller.report) }}>{t('copySourceId')}</button>}
                    {facts.source && <button role="menuitem" type="button" disabled={!facts.nativeId} title={facts.nativeId ?? t('nativeIdUnavailable')} onClick={() => { if (facts.nativeId) void (navigator.clipboard?.writeText ? navigator.clipboard.writeText(facts.nativeId) : Promise.reject(new Error(t('copyFailed')))).catch(controller.report) }}>{t('copyNativeId')}</button>}
                    <button role="menuitem" type="button" onClick={() => { void (navigator.clipboard?.writeText ? navigator.clipboard.writeText(facts.displayId) : Promise.reject(new Error(t('copyFailed')))).catch(controller.report) }}>{t(facts.source ? 'copyDisplayId' : 'copyId')}</button>
                </>}>{handlers => <button {...handlers} type="button" className="hapi-session-open" data-agent-id="dsh.web.session.open" aria-label={[title, row.cwd?.split(/[\\/]/).filter(Boolean).at(-1), readableEngine(location.engine)].filter(Boolean).join(' · ')} aria-description={[activityTitle(activity.kind, t), unread ? t('unread') : null].filter(Boolean).join(' · ')} aria-haspopup="menu" aria-current={isSelected ? 'page' : undefined} onClick={event => {
                    const focusedPane = controller.store.focusedPane(), focused = focusedPane.resource
                    if (mobile && snapshot.pickingSession && !event.shiftKey && filter !== 'attention' && focused.kind === 'chat' && focused.sessionId === row.id && controller.getSnapshot().leases.get(focusedPane.id)?.status !== 'failed') {
                        controller.closeSessionPicker()
                    } else controller.openSession(row.id, event.shiftKey ? 'horizontal' : undefined, filter === 'attention' ? pendingTarget(row) : undefined, true)
                }} onDoubleClick={event => {
                    if (event.shiftKey) return
                    controller.openSession(row.id, undefined, filter === 'attention' ? pendingTarget(row) : undefined, true, 'permanent')
                }} title={tooltip}
                    onPointerEnter={() => controller.preloadSession(row.id)} onFocus={() => controller.preloadSession(row.id)}
                    draggable onDragStart={event => { event.stopPropagation(); writeWorkspaceDrag(event.dataTransfer, { kind: 'session', sessionId: row.id }) }}>
                    <div className="hapi-session-title"><TopicIcon title={title}/><span className="hapi-session-name">{pinnedIds.has(row.id) && '⌁ '}{title}</span>{unread && <UnreadIcon title={t('unread')}/>}<SessionTime at={row.updatedAt} t={t}/></div>
                    <div className="hapi-session-meta">
                        <ActivityIcon kind={activity.kind} t={t} label/>
                        <span className="hapi-ellipsis hapi-session-directory">{row.cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? t('unknownFolder')}</span>
                        <span aria-hidden="true">·</span><span className="hapi-session-engine">{readableEngine(location.engine)}</span>
                        {destination && <span className="hapi-session-destination" title={t('selected')}>{destination.label}</span>}
                        <span className="hapi-session-source-state"><ReadStateIndicator status={controller.sidebar.getSnapshot().readStatus[row.id]} chinese={language.startsWith('zh')}/><SessionRowState source={source} primary={activity.kind} t={t}/></span>
                    </div>
                </button>}</SidebarActionSurface>
                {!mobile && <div className="hapi-session-quick-actions">
                    {(['openBeside', pin, archive] as const).map((kind, position) => <button key={position} type="button" className="hapi-icon-button"
                        title={t(kind)} aria-label={t(kind)} onClick={event => {
                            event.stopPropagation()
                            if (kind === 'openBeside') controller.openSession(row.id, 'horizontal')
                            else action(row.id, kind)
                        }}><WorkspaceIcon kind={kind === 'openBeside' ? 'horizontal' : kind} size={15}/></button>)}
                </div>}
            </article>
        </div>
    }
    const renderBranch = (branch: SidebarBranch): ReactNode => projectSidebarRows([branch], showChildren).map(renderRow)
    const renderRecentRow = (item: typeof recentRows[number]): ReactNode => <>
        {item.heading && <div className="hapi-session-date" data-session-scroll-anchor={`day:${item.day}:${item.id}`} data-following-day={item.followingDay || undefined}>{item.heading}</div>}
        {renderRow(item.item)}
    </>
    const { pinned, buckets, groups, groupKeys } = useMemo(() => {
        if (mode === 'recent') return { pinned: [] as SidebarBranch[], buckets: sidebarActivityBuckets([], pinInProgressSessions, pinnedIds), groups: new Map<string, { path: string; machine: string; children: SidebarBranch[]; sourceRow: WorkspaceCatalogRow; updatedAt: number }>(), groupKeys: [] as string[] }
        const pinnedRows = tree.filter(({ row }) => globalPinnedIds.has(row.id))
        const unpinned = tree.filter(({ row }) => !globalPinnedIds.has(row.id))
        const activityBuckets = sidebarActivityBuckets(unpinned, pinInProgressSessions, pinnedIds)
        const floated = new Set(Object.values(activityBuckets).flat().map(branch => branch.row.id))
        const folderGroups = new Map<string, { path: string; machine: string; children: SidebarBranch[]; sourceRow: WorkspaceCatalogRow; updatedAt: number }>()
        for (const branch of unpinned) {
            const folder = sessionFolder(branch.row, machineLabels)
            const group = folderGroups.get(folder.key) ?? { ...folder, children: [], sourceRow: branch.row, updatedAt: 0 }
            if (!floated.has(branch.row.id)) {
                group.children.push(branch)
                group.updatedAt = Math.max(group.updatedAt, sidebarTime(branch.row))
            }
            folderGroups.set(folder.key, group)
        }
        const rank = (row: WorkspaceCatalogRow): number => sidebarSessionActive(row) ? sessionActivity(row).pending ? 0 : 1 : 2
        for (const group of folderGroups.values()) group.children.sort((left, right) => Number(pinnedIds.has(right.row.id)) - Number(pinnedIds.has(left.row.id))
            || (hasQuery ? compareSidebarSearch(left.row, right.row, searchIndex) : rank(left.row) - rank(right.row)) || sidebarTime(right.row) - sidebarTime(left.row))
        const orderedFolders = new Set(folderOrder)
        const remainingFolders = [...folderGroups.keys()].filter(key => !orderedFolders.has(key))
        if (!hasQuery) remainingFolders.sort((a, b) => folderGroups.get(b)!.updatedAt - folderGroups.get(a)!.updatedAt)
        const keys = [...folderOrder.filter(key => folderGroups.has(key)), ...remainingFolders]
        if (hasQuery) {
            const score = new Map([...folderGroups].map(([key, group]) => [key, Math.max(0, ...group.children.map(branch => searchIndex.scores.get(branch.row.id) ?? 0))]))
            keys.sort((left, right) => score.get(right)! - score.get(left)!)
        }
        return { pinned: pinnedRows, buckets: activityBuckets, groups: folderGroups, groupKeys: keys }
    }, [mode, tree, globalPinnedIds, pinInProgressSessions, pinnedIds, hasQuery, searchIndex, folderOrder, machineLabels])
    if (!showRows) return <div className="hapi-session-rail" data-agent-id="dsh.web.sidebar.rail"><IconButton label={t('showSidebar')} icon="sidebar" agentId="dsh.web.sidebar.expand" onClick={expandSidebar}/><span>{snapshot.catalog.ids.length}</span></div>
    const moveFolder = (key: string, delta: -1 | 1): void => {
        const index = groupKeys.indexOf(key), next = [...groupKeys]
        const target = index + delta
        if (index < 0 || target < 0 || target >= next.length) return
        ;[next[index], next[target]] = [next[target]!, next[index]!]
        controller.sidebar.change({ folderOrder: next })
    }
    const renderSection = (key: string, label: WorkspaceKey, sections: Array<{ label: WorkspaceKey; children: readonly SidebarBranch[] }>): ReactNode => {
        const total = sections.reduce((sum, section) => sum + section.children.length, 0)
        if (!total) return null
        const closed = collapsedSet.has(key) && !query.trim() && !timeRange
        return <section className="hapi-sidebar-section" data-sidebar-section={key} aria-label={t(label)}>
            <button type="button" aria-expanded={!closed} onClick={() => controller.sidebar.toggle('collapsed', key)} data-session-scroll-anchor={`section:${key}`}><span>{closed ? '▸' : '▾'}</span><strong>{t(label)}</strong><span>{total}</span></button>
            {!closed && sections.filter(section => section.children.length).map(section => <div key={section.label} role="group" aria-label={t(section.label)}>
                {sections.length > 1 && <div className="hapi-bucket-heading">{t(section.label)}</div>}{section.children.map(branch => renderBranch(branch))}
            </div>)}
        </section>
    }
    const body = <div className={`hapi-sidebar hapi-session-sidebar${mobile && snapshot.pickingSession ? ' hapi-session-picker' : ''}`} role="navigation" aria-label={t('sessions')} data-agent-id="dsh.web.sidebar">
        <header>
            {snapshot.pickingSession && <button ref={pickerBack} type="button" className="hapi-picker-back" data-agent-id="dsh.web.sidebar.back" title={t('backToWorkspace')} aria-label={t('backToWorkspace')}
                onClick={controller.closeSessionPicker}><WorkspaceIcon kind="back"/></button>}
            <strong>{t('sessions')}</strong><span className="hapi-sidebar-count" title={`${tree.length} ${t('sessions')}`}>{tree.length}</span>
            <button type="button" className="hapi-directory-create" data-agent-id="dsh.web.sidebar.new-chat" aria-label={t('newSession')} onClick={() => { controller.closeSessionPicker(); controller.requestNewSession() }}><WorkspaceIcon kind="add"/><span>{t('newSession')}</span></button>
            <IconButton label={t('sidebarOptions')} icon="more" agentId="dsh.web.sidebar.options" onClick={() => setOptionsOpen(true)}/>
        </header>
        <SidebarSearchControls persistent query={searchInput} onQueryChange={setSearchInput} start={dateFrom} end={dateThrough} onDatesChange={(start, end) => { setDateFrom(start); setDateThrough(end) }}
            activityDates={activityDates} expanded={searchExpanded} onExpandedChange={setSearchExpanded} inputRef={input} t={t}/>
        <SidebarScope mode={mode} onModeChange={next => { controller.sidebar.change({ mode: next }) }} filter={filter} counts={counts} onFilter={filter => controller.sidebar.change({ filter })}
            engines={engines} selectedEngine={engine} onEngineChange={engine => controller.sidebar.change({ engine })}
            onMarkAllRead={markMatchingRead} t={t}/>
        <div className="hapi-session-list" data-agent-id="dsh.web.session.list" aria-label={t('allChats')} ref={setScrollElement}>
            <SidebarScrollAnchor view={mode} scope={bookmarkScope} bookmarks={bookmarks} hasSessions={recentRows.length > 0} sessions={recentRows} onScrollRestored={onScrollRestored}>
            {!tree.length && <div className="hapi-list-empty" role="status">
                <p>{!snapshot.catalog.ids.length && snapshot.catalogDiscovery.sourceError
                    ? snapshot.catalogDiscovery.sourceError : snapshot.catalog.phase === 'ready' ? t('noSessions') : t('loading')}</p>
                {!snapshot.catalog.ids.length && snapshot.catalogDiscovery.sourceError && <IconButton label={t('refresh')} icon="refresh" onClick={() => { void controller.refresh().catch(controller.report) }}/>}
            </div>}
            {mode === 'recent' ? <SidebarWindow items={recentRows} scrollElement={scrollElement} scrollObserverRef={scrollObserver} selectedId={selectedId}
                narrow={mobile} renderItem={renderRecentRow} estimateSize={estimateRecentRowSize}/> : <>
                {renderSection('global-pinned', 'pinnedGroup', [{ label: 'pinnedGroup', children: pinned }])}
                {renderSection('in-progress', 'inProgressGroup', (['working', 'pending'] as SidebarActivityBucket[]).map(key => ({ label: key === 'working' ? 'running' : 'pendingGroup', children: buckets[key] })))}
                {renderSection('active', 'activeGroup', (['active', 'idle'] as SidebarActivityBucket[]).map(key => ({ label: key === 'active' ? 'activeGroup' : 'idleGroup', children: buckets[key] })))}
                {groupKeys.map((key, index) => {
                const group = groups.get(key)!, closed = collapsedSet.has(key) && !query.trim() && !timeRange
                const cap = Math.min(Math.max(sessionPreviewLimit, previewCounts.get(key) ?? sessionPreviewLimit), group.children.length)
                const shown = sidebarPreview(group.children, cap, branchFacts)
                const previousCap = previousSidebarPreview(cap, sessionPreviewLimit)
                const previousSize = sidebarPreview(group.children, previousCap, branchFacts).length
                const hiddenCount = group.children.length - shown.length
                const fewer = previousCap < cap && shown.length > previousSize
                return <section key={key} className="hapi-folder" data-folder={key}>
                    <header data-session-scroll-anchor={`folder:${key}`}><button type="button" aria-expanded={!closed} onClick={() => controller.sidebar.toggle('collapsed', key)} title={`${group.machine} · ${group.path}`}>
                        <span>{closed ? '▸' : '▾'}</span><span className="hapi-folder-name">{group.path.split(/[\\/]/).filter(Boolean).at(-1) || t('unknownFolder')}</span><small>{group.machine}</small><span>{group.children.length}</span></button>
                        <details className="hapi-menu"><summary aria-label={t('more')}><WorkspaceIcon kind="more"/></summary><div className="hapi-menu-content">
                            <button type="button" disabled={!group.path} onClick={() => controller.requestNewSessionInDirectory(group.sourceRow.id, group.path)}>{t('newHere')}</button>
                            <button type="button" disabled={!group.path} onClick={() => { void (navigator.clipboard?.writeText ? navigator.clipboard.writeText(group.path) : Promise.reject(new Error(t('copyFailed')))).catch(controller.report) }}>{t('copyDirectory')}</button>
                            <button type="button" disabled={index === 0} onClick={() => moveFolder(key, -1)}>{t('folderUp')}</button><button type="button" disabled={index === groupKeys.length - 1} onClick={() => moveFolder(key, 1)}>{t('folderDown')}</button>
                        </div></details>
                    </header>
                    {!closed && <>{shown.map(branch => renderBranch(branch))}
                        {(hiddenCount > 0 || fewer) && <div className="hapi-folder-preview-actions">
                            {hiddenCount > 0 && <button type="button" onClick={() => setPreviewCounts(previous => new Map(previous).set(key, nextSidebarPreview(Math.max(cap, shown.length), sessionPreviewLimit, group.children.length)))}>{t('showMoreSessions')} · {Math.min(sessionPreviewLimit, hiddenCount)}</button>}
                            {fewer && <button type="button" onClick={() => setPreviewCounts(previous => new Map(previous).set(key, previousCap))}>{t('showFewerSessions')} · {shown.length - previousSize}</button>}
                        </div>}
                    </>}
                </section>
            })}</>}
            </SidebarScrollAnchor>
        </div>
        {optionsOpen && <Dialog title={t('sidebarOptions')} close={() => setOptionsOpen(false)} t={t}>
        <div className="hapi-sidebar-toolbar">
            <IconButton label={t('refresh')} icon="refresh" onClick={() => { void controller.refresh().catch(controller.report) }}/>
            <button type="button" className="hapi-mark-all" disabled={!matching.some(row => controller.sidebar.isUnread(row.id, row.updatedAt) || (sidebar.readStatus[row.id] === 'error' && controller.sidebar.canMarkSeen(row.id)))}
                onClick={markMatchingRead} title={t('markAllRead')} aria-label={t('markAllRead')}>✓</button>
        </div>
        <div className="hapi-sidebar-options">
            <div className="hapi-session-filters">
                <select aria-label={t('engine')} value={engine} onChange={event => controller.sidebar.change({ engine: event.currentTarget.value })}><option value="">{t('allEngines')}</option>{engines.map(value => <option key={value} value={value}>{readableEngine(value)}</option>)}</select>
                <select aria-label={t('machine')} value={machine} onChange={event => controller.sidebar.change({ machine: event.currentTarget.value })}><option value="">{t('allMachines')}</option>{machines.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
            </div>
            <label><input type="checkbox" checked={pinInProgressSessions} onChange={event => controller.sidebar.change({ pinInProgressSessions: event.currentTarget.checked })}/>{t('floatActiveSessions')}</label>
            <label><input type="checkbox" checked={showActiveSessionsOnly} onChange={event => controller.sidebar.change({ showActiveSessionsOnly: event.currentTarget.checked })}/>{t('activeSessionsOnly')}</label>
            <label>{t('sessionPreviewLimit')}<input type="number" min={1} max={99} step={1} value={sessionPreviewLimit} onChange={event => { if (event.currentTarget.value && Number.isInteger(event.currentTarget.valueAsNumber)) controller.sidebar.change({ sessionPreviewLimit: event.currentTarget.valueAsNumber }) }}/></label>
        </div>
        <label className="hapi-archived-toggle"><input type="checkbox" checked={archived} onChange={event => setArchived(event.currentTarget.checked)}/>{t('showArchived')}</label>
        <div className="hapi-sidebar-native">
            <details><summary>{t('machines')} · {snapshot.machines.filter(machine => machine.online).length} / {snapshot.machines.length}</summary>
                {snapshot.catalogDiscovery.sourceError && <p role="status">{userErrorText(snapshot.catalogDiscovery.sourceError, language)}</p>}
                {snapshot.catalogDiscovery.hosts.filter(host => host.error).map(host => <p role="status" key={host.id}>{host.label}: {userErrorText(host.error, language)}</p>)}
                {(snapshot.catalogDiscovery.sourceError || snapshot.catalogDiscovery.hosts.some(host => host.error)) && <IconButton label={t('refresh')} icon="refresh" onClick={() => { void controller.refresh().catch(controller.report) }}/>}
                {snapshot.machines.map(machine => <MachineHealthRow key={machine.id} machine={machine} language={language}/>)}
            </details>
        </div>
        </Dialog>}
        {rename && <RenameDialog title={t('rename')} initial={rename.title} save={title => controller.renameSession(rename.id, title)} close={() => setRename(null)} t={t}/>}
        {exportRow && <Dialog title={t('exportSession')} close={() => setExportRow(null)} t={t}>
            <WorkspaceSourceExportPanel controller={controller} row={exportRow} language={language} onDownloaded={() => setExportRow(null)}/>
        </Dialog>}
        {confirmDelete && <Dialog title={t('deleteSession')} close={() => setConfirmDelete(null)} t={t}>
            <p>{language.startsWith('zh') ? `确认永久删除「${readableTitle(confirmDelete.displayTitle, t, 80)}」吗？此操作无法撤销。` : `Permanently delete "${readableTitle(confirmDelete.displayTitle, t, 80)}"? This action cannot be undone.`}</p>
            <div className="hapi-button-row">
                <button type="button" onClick={() => setConfirmDelete(null)}>{t('cancel')}</button>
                <button type="button" style={{ color: 'var(--hapi-danger)' }} onClick={() => { const id = confirmDelete.id; setConfirmDelete(null); action(id, 'delete') }}>{t('deleteSession')}</button>
            </div>
        </Dialog>}
    </div>
    return mobile && snapshot.pickingSession ? createPortal(<div className="hapi-mobile-session-layer" role="dialog" aria-modal="true" aria-label={t('allChats')}>{body}</div>, document.body) : body
}
